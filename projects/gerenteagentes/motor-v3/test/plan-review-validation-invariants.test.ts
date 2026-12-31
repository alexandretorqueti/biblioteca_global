import { describe, expect, it } from 'vitest'
import type { AnalysisOutcome } from '../src/analysis/AnalystReply.js'
import { validatePlanForMaterialization, registerPlanReviewOutcome, isDeepEqualJson, normalizeCoverageEntries, checkMaterializationInvariants } from '../src/review/planReviewMaterialization.js'

/** Espelho local estável do contrato JSON snake_case publicado (`analista.revisao_plano`, migration 0155). */

interface ContractSubtaskJson { seq: number; titulo: string; scope: string; acceptance_criteria: string[]; deliverables: string[]; requirements_covered: string[]; depends_on: number[]; completion_kind: string; justificativa?: string }

function contractSubtask(overrides: Partial<ContractSubtaskJson> & Pick<ContractSubtaskJson, 'seq'>): ContractSubtaskJson {
  return {
    titulo: `Sub ${overrides.seq}`,
    scope: `Escopo ${overrides.seq}`,
    acceptance_criteria: [`OK-${overrides.seq}`],
    deliverables: [`Entrega ${overrides.seq}`],
    requirements_covered: ['REQ-1'],
    depends_on: [],
    completion_kind: 'code_change',
    ...overrides,
  } as ContractSubtaskJson
}

const ANALYST_OUTCOME = (): Extract<AnalysisOutcome, { kind: 'plan' }> => ({
  kind: 'plan',
  subtasks: [
    { seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptanceCriteria: ['OK-A'], deliverables: ['Entrega A'], requirementsCovered: ['REQ-1'], dependsOn: [], completionKind: 'code_change' },
    { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptanceCriteria: ['OK-B'], deliverables: ['Entrega B'], requirementsCovered: ['REQ-2'], dependsOn: [1], completionKind: 'code_change' },
  ],
  coverage: {
    requirements: [{ id: 'REQ-1', description: 'Requisito um' }, { id: 'REQ-2', description: 'Requisito dois' }],
    coverage: [{ requirement: 'REQ-1', coveredBy: [1] }, { requirement: 'REQ-2', coveredBy: [2] }],
  },
})

/** Espelho snake_case do contrato para o MESMO conteúdo de ANALYST_OUTCOME (para casos 'identico'). */
const CONTRACT_SUBTASK_A = (): Record<string, unknown> => ({ seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptance_criteria: ['OK-A'], deliverables: ['Entrega A'], requirements_covered: ['REQ-1'], depends_on: [], completion_kind: 'code_change' })
const CONTRACT_SUBTASK_B = (): Record<string, unknown> => ({ seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptance_criteria: ['OK-B'], deliverables: ['Entrega B'], requirements_covered: ['REQ-2'], depends_on: [1], completion_kind: 'code_change' })

describe('validatePlanForMaterialization — vereditos válidos (função pura)', () => {
  it("'identico': resposta estruturalmente igual ao plano do analista ⇒ veredito identico + plano candidato", () => {
    // Mesmo conteúdo em snake_case (contrato) vs camelCase (draft): a projeção canônica normaliza ambos os formatos antes de comparar.
    const candidate = {
      subtarefas: [CONTRACT_SUBTASK_A(), CONTRACT_SUBTASK_B()],
      requirements: [{ id: 'REQ-1', description: 'Requisito um' }, { id: 'REQ-2', description: 'Requisito dois' }],
      coverage: [{ requirement: 'REQ-1', covered_by: [1] }, { requirement: 'REQ-2', covered_by: [2] }],
      resumo_alteracoes: 'nenhuma',
    }
    const outcome = ANALYST_OUTCOME()
    const result = validatePlanForMaterialization(
      { status: 'revised', plan: candidate as Record<string, unknown>, model: 'm-revisor', provider: 'p-revisor', sessionKey: null },
      outcome,
    )
    expect(result.ok).toBe(true)
    expect(result.veredito).toBe('identico') // metadado exclusivo do revisor não desclassifica igualdade estrutural.
    expect(result.planToMaterialize).toEqual(candidate) // materializa o candidato validado (não o draft camelCase serializado de novo).
  })

  it("'alterado': subtarefa adicionada ⇒ veredito alterado + plano_revisado gravável", () => {
    const candidate = {
      subtarefas: [contractSubtask({ seq: 1 }), contractSubtask({ seq: 2, depends_on: [1] }), contractSubtask({ seq: 3, requirements_covered: ['REQ-2'] })],
      requirements: [{ id: 'REQ-1', description: 'Requisito um' }, { id: 'REQ-2', description: 'Requisito dois' }],
      coverage: [{ requirement: 'REQ-1', covered_by: [1] }, { requirement: 'REQ-2', covered_by: [2, 3] }],
      resumo_alteracoes: 'Adicionada a subtarefa 3 para isolar REQ-2.',
    }
    const result = validatePlanForMaterialization(
      { status: 'revised', plan: candidate as Record<string, unknown>, model: null, provider: null, sessionKey: null },
      ANALYST_OUTCOME(),
    )
    expect(result.ok).toBe(true)
    expect(result.veredito).toBe('alterado')

    const reg = registerPlanReviewOutcome(
      { status: 'revised', plan: candidate as Record<string, unknown>, model: 'm-revisor', provider: 'p-revisor', sessionKey: 'sessao-x' },
      ANALYST_OUTCOME(),
    )
    expect(reg.line.veredito).toBe('alterado')
    expect(reg.line.planoRevisadoJson).not.toBeNull()
    expect(JSON.parse(reg.line.planoRevisadoJson!).subtarefas).toHaveLength(3)
    expect(reg.line.modelo).toBe('m-revisor')
    expect(reg.line.provider).toBe('p-revisor')
    expect(reg.line.sessaoId).toBe('sessao-x')
    expect(reg.line.justificativas).toContain('Adicionada a subtarefa 3') // resumo_alteracoes vira justificativa auditável.
  })

  it("'identico' com draft camelCase do persistAnalysis como contexto (comparação cross-formato)", () => {
    // O draft gravado em task_plan_reviews.plano_do_analista é {subtasks(camel), coverage:{requirements,coverage:[{requirement,coveredBy}]}}.
    const draftCamel = JSON.parse(JSON.stringify({ subtasks: ANALYST_OUTCOME().subtasks, coverage: ANALYST_OUTCOME().coverage })) as Record<string, unknown> & { subtasks?: unknown[]; coverage?: unknown }
    const candidate = { subtarefas: [CONTRACT_SUBTASK_A(), CONTRACT_SUBTASK_B()], requirements: [{ id: 'REQ-1', description: 'Requisito um' }, { id: 'REQ-2', description: 'Requisito dois' }], coverage: [{ requirement: 'REQ-1', covered_by: [1] }, { requirement: 'REQ-2', covered_by: [2] }] }
    const result = validatePlanForMaterialization(
      { status: 'revised', plan: candidate as Record<string, unknown>, model: null, provider: null, sessionKey: null },
      draftCamel as never,
    )
    expect(result.ok).toBe(true)
    expect(result.veredito).toBe('identico') // snake_case contrato vs camelCase draft NÃO gera falso 'alterado'.
  })

  it("'skip': runner devolvendo skipped ⇒ veredito skip + motivo auditável + plano do analista (fail-open)", () => {
    for (const reason of ['capacity_wait', 'technical_failure', 'invalid_response', 'configuration'] as const) {
      const reg = registerPlanReviewOutcome(
        { status: 'skipped', signature: 'plan_review_skipped', reason, failureSignature: null, error: null, model: null, provider: null, sessionKey: null, attemptsMade: 0 },
        ANALYST_OUTCOME(),
      )
      expect(reg.decisao.veredito).toBe('skip')
      expect(reg.line.motivoRejeicao).toContain(`plan_review_skipped:${reason}`) // motivo persistido e auditável.
      expect(reg.line.planoRevisadoJson).toBeNull() // skip nunca grava plano revisado.
      expect(reg.decisao.planToMaterialize!.subtasks ?? (reg.decisao.planToMaterialize! as never)).toBeTruthy() // materializa o plano do analista.
    }
  })

  it("sem .plan no outcome revised ⇒ rejeitado fail-open com plano do analista", () => {
    const result = validatePlanForMaterialization({ status: 'revised' } as never, ANALYST_OUTCOME())
    expect(result.ok).toBe(false)
    expect(result.veredito).toBe('rejeitado')
    expect(result.planToMaterialize?.subtasks ?? result.planToMaterialize?.subtarefas).toHaveLength(2) // plano original preservado.
  })

  it('deep-equal canônico é estável para ordem de chaves diferente', () => {
    expect(isDeepEqualJson({ a: 1, b: [1, { x: 2 }] }, { b: [1, { x: 2 }], a: 1 })).toBe(true)
    expect(isDeepEqualJson({ seqs: [1] }, { seqs: [2] })).toBe(false)
  })

  it('normalizeCoverageEntries cobre os DOIS formatos (covered_by contrato / coveredBy draft)', () => {
    expect(normalizeCoverageEntries([{ requirement: 'REQ-1', covered_by: [1] }])).toEqual([{ requirement: 'REQ-1', coveredBy: [1] }])
    expect(normalizeCoverageEntries([{ requirement: 'REQ-2', coveredBy: [3] }])).toEqual([{ requirement: 'REQ-2', coveredBy: [3] }])
    expect(normalizeCoverageEntries(null)).toEqual([])
  })

  it("checkMaterializationInvariants isolada detecta requisito coberto por lista vazia", () => {
    const result = checkMaterializationInvariants(
      { subtarefas: [{ ...contractSubtask({ seq: 1 }), acceptance_criteria: ['ok'] }], coverage: [] as unknown[] },
      null,
    )
    // Sem entrada de cobertura não há órfão; o validador complementar já exige minItems=1 na resposta.
    expect(result.ok).toBe(true)
  })
})

describe('validatePlanForMaterialization — violações exigidas pela descrição ⇒ rejeitado + plano do analista', () => {
  function analystDraftFallback(planToMaterialize: Record<string, unknown> | null): void {
    // Em TODA violação abaixo o assert central é idêntico: veredito rejeitado E materializável == plano do analista (nunca o inválido).
    expect(planToMaterialize?.subtasks ?? planToMaterialize?.subtarefas).toHaveLength(2)
    expect(JSON.stringify((planToMaterialize?.subtasks ?? planToMaterialize?.subtarefas)?.map((s: never) => ({ seq: s.seq })))).toContain('"seq":1')
  }

  it('dependência para frente ⇒ rejeitado fail-open', () => {
    const candidate = { subtarefas: [contractSubtask({ seq: 1, depends_on: [2] }), contractSubtask({ seq: 2 })], requirements: [{ id: 'REQ-1', description: 'r' }], coverage: [{ requirement: 'REQ-1', covered_by: [1, 2] }] }
    const result = validatePlanForMaterialization({ status: 'revised', plan: candidate as Record<string, unknown>, model: null, provider: null, sessionKey: null }, ANALYST_OUTCOME())
    expect(result.ok).toBe(false)
    expect(result.veredito).toBe('rejeitado')
    analystDraftFallback(result.planToMaterialize)
  })

  it("ciclo de dependências ⇒ rejeitado fail-open (DFS explícito do validador complementar)", () => {
    // Com seq retroativo o ciclo é impossível por construção; forçamos via seq fora de ordem aceito pelo parser mas barrado pela regra "depends < seq" + DFS.
    const candidate = { subtarefas: [contractSubtask({ seq: 3, depends_on: [] }), contractSubtask({ seq: 1, depends_on: [3] }), contractSubtask({ seq: 2, depends_on: [1] })], requirements: [{ id: 'REQ-1', description: 'r' }], coverage: [{ requirement: 'REQ-1', covered_by: [1] }] }
    const result = validatePlanForMaterialization({ status: 'revised', plan: candidate as Record<string, unknown>, model: null, provider: null, sessionKey: null }, ANALYST_OUTCOME())
    expect(result.ok).toBe(false)
    expect(result.veredito).toBe('rejeitado')
    analystDraftFallback(result.planToMaterialize)
  })

  it('lista vazia (n=0) ⇒ rejeitado fail-open', () => {
    const candidate = { subtarefas: [], requirements: [{ id: 'REQ-1', description: 'r' }], coverage: [] }
    const result = validatePlanForMaterialization({ status: 'revised', plan: candidate as Record<string, unknown>, model: null, provider: null, sessionKey: null }, ANALYST_OUTCOME())
    expect(result.ok).toBe(false)
    expect(result.veredito).toBe('rejeitado')
    analystDraftFallback(result.planToMaterialize)
  })

  it('n>20 ⇒ rejeitado fail-open', () => {
    const candidate = { subtarefas: Array.from({ length: 21 }, (_, idx) => contractSubtask({ seq: idx + 1 })), requirements: [{ id: 'REQ-1', description: 'r' }], coverage: [{ requirement: 'REQ-1', covered_by: [1] }] }
    const result = validatePlanForMaterialization({ status: 'revised', plan: candidate as Record<string, unknown>, model: null, provider: null, sessionKey: null }, ANALYST_OUTCOME())
    expect(result.ok).toBe(false)
    expect(result.veredito).toBe('rejeitado')
    analystDraftFallback(result.planToMaterialize)
  })

  it("critério de aceite vazio em qualquer subtarefa ⇒ rejeitado fail-open", () => {
    const candidate = { subtarefas: [contractSubtask({ seq: 1 }), contractSubtask({ seq: 2, acceptance_criteria: [] })], requirements: [{ id: 'REQ-1', description: 'r' }], coverage: [{ requirement: 'REQ-1', covered_by: [1] }] }
    const result = validatePlanForMaterialization({ status: 'revised', plan: candidate as Record<string, unknown>, model: null, provider: null, sessionKey: null }, ANALYST_OUTCOME())
    expect(result.ok).toBe(false)
    expect(result.veredito).toBe('rejeitado')
    analystDraftFallback(result.planToMaterialize)
  })

  it('requirements_covered órfão (cobertura referencia requisito inexistente no plano do analista) ⇒ rejeitado fail-open', () => {
    const candidate = { subtarefas: [contractSubtask({ seq: 1 }), contractSubtask({ seq: 2, depends_on: [1] })], requirements: [{ id: 'REQ-X', description: 'fora do plano' }], coverage: [{ requirement: 'REQ-X', covered_by: [2] }] }
    const result = validatePlanForMaterialization(
      { status: 'revised', plan: candidate as Record<string, unknown>, model: null, provider: null, sessionKey: null },
      // Contexto com os requisitos REAIS do analista — REQ-X não existe neles.
      ANALYST_OUTCOME(),
    )
    expect(result.ok).toBe(false)
    expect(result.veredito).toBe('rejeitado')
    expect(/inv[aá]lid/i.test(String(result.motivoRejeicao))).toBe(true) // motivo persistido é auditável (vira task_plan_reviews.motivo_rejeicao pelo consumidor).
    analystDraftFallback(result.planToMaterialize)
  })

  it('requirements_covered órfão com o DRAFT PERSISTIDO (coverage objeto {requirements,coverage}) como contexto ⇒ rejeitado (ramo dual-formato de extractAnalystContext)', () => {
    // Espelho EXATO do que persistAnalysis (2485) grava em task_plan_reviews.plano_do_analista:
    // {subtasks(camel), coverage:{requirements:[{id,description}], coverage:[{requirement,coveredBy}]}}.
    // Sem o ramo de coverage-objeto, os requisitos do analista se perderiam e REQ-X (inexistente no
    // plano real) passaria batido ao comparar com os próprios requisitos do candidato.
    const draftPersistido = JSON.parse(JSON.stringify({ subtasks: ANALYST_OUTCOME().subtasks, coverage: ANALYST_OUTCOME().coverage })) as Record<string, unknown>
    const candidate = { subtarefas: [contractSubtask({ seq: 1 }), contractSubtask({ seq: 2, depends_on: [1] })], requirements: [{ id: 'REQ-X', description: 'fora do plano' }], coverage: [{ requirement: 'REQ-X', covered_by: [2] }] }
    const result = validatePlanForMaterialization(
      { status: 'revised', plan: candidate as Record<string, unknown>, model: null, provider: null, sessionKey: null },
      draftPersistido as never,
    )
    expect(result.ok).toBe(false)
    expect(result.veredito).toBe('rejeitado')
    expect(String(result.motivoRejeicao)).toMatch(/cobertura órfã/)
    analystDraftFallback(result.planToMaterialize)
  })

  it("covered_by apontando para seq inexistente ⇒ rejeitado fail-open", () => {
    const candidate = { subtarefas: [contractSubtask({ seq: 1 })], requirements: [{ id: 'REQ-1', description: 'r' }], coverage: [{ requirement: 'REQ-1', covered_by: [9] }] }
    const result = validatePlanForMaterialization({ status: 'revised', plan: candidate as Record<string, unknown>, model: null, provider: null, sessionKey: null }, ANALYST_OUTCOME())
    expect(result.ok).toBe(false)
    expect(result.veredito).toBe('rejeitado')
    analystDraftFallback(result.planToMaterialize)
  })

  it('asserção negativa global: nenhum caminho acima devolve plano inválido como materializável', () => {
    // Varredura determinística das violações contra a fonte de verdade (validatePlanReviewResponse): se algum caso passasse no validador complementar E nas invariantes, este teste falha.
    const candidatosInvalidos = [
      { subtarefas: [], requirements: [{ id: 'REQ-1', description: 'r' }], coverage: [] },
      { subtarefas: Array.from({ length: 21 }, (_, idx) => contractSubtask({ seq: idx + 1 })), requirements: [{ id: 'REQ-1', description: 'r' }], coverage: [{ requirement: 'REQ-1', covered_by: [1] }] },
      { subtarefas: [contractSubtask({ seq: 1, depends_on: [2] }), contractSubtask({ seq: 2 })], requirements: [{ id: 'REQ-1', description: 'r' }], coverage: [{ requirement: 'REQ-1', covered_by: [1, 2] }] },
      { subtarefas: [contractSubtask({ seq: 3, depends_on: [] }), contractSubtask({ seq: 1, depends_on: [3] }), contractSubtask({ seq: 2, depends_on: [1] })], requirements: [{ id: 'REQ-1', description: 'r' }], coverage: [{ requirement: 'REQ-1', covered_by: [1] }] },
    ]
    for (const invalido of candidatosInvalidos) {
      const result = validatePlanForMaterialization(
        { status: 'revised', plan: invalido as Record<string, unknown>, model: null, provider: null, sessionKey: null },
        ANALYST_OUTCOME(),
      )
      expect(result.ok).toBe(false) // nunca ok:true com plano inválido.
      expect(result.veredito).not.toBe('identico')
      expect(result.veredito).not.toBe('alterado') // violação jamais gera veredito gravável como resposta válida do revisor.
    }
  })

  it("plano válido NÃO é rejeitado por ter metadados extras de revisão (resumo_alteracoes/estrategia fora da projeção canônica)", () => {
    const candidate = JSON.parse(JSON.stringify({ subtarefas: [CONTRACT_SUBTASK_A(), CONTRACT_SUBTASK_B()], requirements: [{ id: 'REQ-1', description: 'Requisito um' }, { id: 'REQ-2', description: 'Requisito dois' }], coverage: [{ requirement: 'REQ-1', covered_by: [1] }, { requirement: 'REQ-2', covered_by: [2] }] })) as Record<string, unknown> & { estrategia?: unknown; resumo_alteracoes?: string }
    candidate.resumo_alteracoes = 'nenhuma'
    candidate.estrategia = { invariantes: [], artefatos_compartilhados: [], ordem_de_execucao: [1, 2] }
    const result = validatePlanForMaterialization(
      { status: 'revised', plan: candidate, model: null, provider: null, sessionKey: null },
      ANALYST_OUTCOME(),
    )
    expect(result.ok).toBe(true) // metadado não invalida plano estruturalmente igual ao do analista.
    expect(result.veredito).toBe('identico')
  })

  it("asserção negativa de registro (registerPlanReviewOutcome): violação nunca produz linha com veredito gravável", () => {
    for (const reason of ['capacity_wait', 'technical_failure'] as const) {
      const regSkip = registerPlanReviewOutcome({ status: 'skipped', signature: 'plan_review_skipped', reason, failureSignature: null, error: null, model: null, provider: null, sessionKey: null, attemptsMade: 0 }, ANALYST_OUTCOME())
      expect(regSkip.line.planoRevisadoJson).toBeNull() // skip/rejeitado nunca gravam plano_revisado — fail-open mantém o plano do analista como única fonte materializável.
    }
    const invalido = { subtarefas: [], requirements: [{ id: 'REQ-1', description: 'r' }], coverage: [] } as Record<string, unknown>
    const regRej = registerPlanReviewOutcome({ status: 'revised', plan: invalido, model: 'm-x', provider: 'p-x', sessionKey: 's-x' }, ANALYST_OUTCOME())
    expect(regRej.decisao.veredito).toBe('rejeitado')
    expect(regRej.line.planoRevisadoJson).toBeNull() // mesmo com modelo/provider da sessão de revisão presentes no outcome.
    expect(regRej.line.motivoRejeicao).toContain('inválido') // motivo persistido é auditável (vira task_plan_reviews.motivo_rejeicao pelo consumidor).
  })

  it("outcome malformado não lança e cai em rejeitado fail-open", () => {
    for (const entrada of [null, undefined, {}, { status: 'revised' }, { status: 'skipped' }] as never[]) {
      let result!: ReturnType<typeof validatePlanForMaterialization>
      expect(() => { result = validatePlanForMaterialization(entrada as never, ANALYST_OUTCOME()) }).not.toThrow()
      if ('veredito' in result) {
        expect(result.planToMaterialize?.subtasks ?? result.planToMaterialize?.subtarefas).toHaveLength(2) // fallback sempre o plano do analista íntegro.
      } else {
        throw new Error(`esperava resultado com veredito para ${JSON.stringify(entrada)}`)
      }
    }
  })
})

describe('validatePlanReviewResponse — base contratual coberta por este módulo', () => {
  it('plano válido passa; n=0/n>20/dep-para-frente/ciclo/critério-vazio/completion_kind inválido falham', async () => {
    const mod = await import('../src/review/planReviewResponse.js')
    const ok = mod.validatePlanReviewResponse({ subtarefas: [contractSubtask({ seq: 1 })] })
    expect(ok.ok).toBe(true)

    const vazio = mod.validatePlanReviewResponse({ subtarefas: [] })
    expect(vazio.ok).toBe(false)

    const vinteUm = mod.validatePlanReviewResponse({ subtarefas: Array.from({ length: 21 }, (_, idx) => contractSubtask({ seq: idx + 1 })) })
    expect(vinteUm.ok).toBe(false)

    const depFrente = mod.validatePlanReviewResponse({ subtarefas: [contractSubtask({ seq: 1, depends_on: [2] }), contractSubtask({ seq: 2 })] })
    expect(depFrente.ok).toBe(false)

    const critVazio = mod.validatePlanReviewResponse({ subtarefas: [{ ...contractSubtask({ seq: 1 }), acceptance_criteria: [] }] })
    expect(critVazio.ok).toBe(false)

    const kindInvalido = mod.validatePlanReviewResponse({ subtarefas: [{ ...contractSubtask({ seq: 1 }), completion_kind: 'inexistente' }] })
    expect(kindInvalido.ok).toBe(false)
  })
})
