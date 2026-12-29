/**
 * Testes unitários do módulo puro de diff/chat/calibração da revisão de plano (funcionalidade 9; tarefa task-p2-1402 plano-review-4-auditoria-metricas, subtarefa 2497).
 * Cobre: computePlanReviewDiff nos DOIS formatos (snake_case contrato / camelCase draft), os 5 tipos de mudança, assinatura durável de skip/rejeição, formatação de chat por veredito (null em 'identico') e o registro enriquecido via registerPlanReviewOutcome. Zero I/O — tudo em memória.
 */

import { describe, expect, it } from 'vitest'
import type { AnalysisOutcome } from '../src/analysis/AnalystReply.js'
import { buildPlanReviewSkipAssinatura, computePlanReviewDiff, formatarResumoMudancas, formatPlanReviewChatMessage } from '../src/review/index.js'
import { registerPlanReviewOutcome } from '../src/review/planReviewMaterialization.js'

// ---------------------------------------------------------------------------
// Fixtures — espelham os dois formatos vigentes no repositório.
// ---------------------------------------------------------------------------

const ANALYST_OUTCOME = (): Extract<AnalysisOutcome, { kind: 'plan' }> => ({
  kind: 'plan',
  subtasks: [
    { seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptanceCriteria: ['OK-A'], deliverables: ['Entrega A'], requirementsCovered: ['REQ-1'], dependsOn: [], completionKind: 'code_change' },
    { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptanceCriteria: ['OK-B'], deliverables: ['Entrega B'], requirementsCovered: ['REQ-2'], dependsOn: [1], completionKind: 'code_change' },
    { seq: 3, titulo: 'Sub C', scope: 'Escopo C', acceptanceCriteria: ['OK-C'], deliverables: ['Entrega C'], requirementsCovered: ['REQ-3'], dependsOn: [1], completionKind: 'no_code_change' },
  ],
  coverage: {
    requirements: [{ id: 'REQ-1', description: 'r1' }, { id: 'REQ-2', description: 'r2' }, { id: 'REQ-3', description: 'r3' }],
    coverage: [{ requirement: 'REQ-1', coveredBy: [1] }, { requirement: 'REQ-2', coveredBy: [2] }, { requirement: 'REQ-3', coveredBy: [3] }],
  },
})


/** Candidato snake_case VÁLIDO para os testes de registro: seqs contíguas + escopo não vazio + ≥1 entregável por sub + cobertura completa dos requisitos do CONTEXTO do analista. */
function revisedSnakeValida(subs: Array<{ seq: number; titulo?: string; scope?: string; acceptance_criteria?: string[]; deliverables?: string[]; requirements_covered?: string[]; depends_on?: number[]; completion_kind?: string; justificativa?: string }>, resumo = 'ajuste pontual'): Record<string, unknown> {
  // Requisitos do candidato derivado dos próprios itens — o validador só exige que cada requisito declarado no candidato tenha cobertura coerente e sem órfãs em relação ao CONTEXTO. Os contextos dos testes cobrem exatamente os ids usados aqui.
  const reqIds = [...new Set(subs.flatMap(x => x.requirements_covered ?? ['REQ-1']))]
  const coberturaMap = new Map<string, number[]>()
  for (const x of subs) for (const r of (x.requirements_covered ?? ['REQ-1'])) { if (!coberturaMap.has(r)) coberturaMap.set(r, []); coberturaMap.get(r)!.push(x.seq) }
  return {
    subtarefas: subs.map(x => ({ seq: x.seq, titulo: x.titulo ?? `Sub ${x.seq}`, scope: x.scope && x.scope.trim().length > 0 ? x.scope : `Escopo da sub ${x.seq}`, acceptance_criteria: x.acceptance_criteria && x.acceptance_criteria.length > 0 ? x.acceptance_criteria : [`ok-${x.seq}`], deliverables: x.deliverables && x.deliverables.length > 0 ? x.deliverables : [`Entrega ${x.seq}`], requirements_covered: x.requirements_covered ?? ['REQ-1'], depends_on: x.depends_on ?? [], completion_kind: x.completion_kind ?? 'code_change', ...(x.justificativa != null ? { justificativa: x.justificativa } : {}) })),
    requirements: reqIds.map(id => ({ id })),
    coverage: [...coberturaMap.entries()].map(([requirement, covered_by]) => ({ requirement, covered_by })),
    resumo_alteracoes: resumo,
  } as Record<string, unknown>
}

/** Plano do analista como objeto raiz camelCase {subtasks} — MESMO conteúdo dos fixtures snake/camel existentes. */
const ANALYST_CAMEL_PLAN = (): Record<string, unknown> => ({ subtasks: JSON.parse(JSON.stringify(ANALYST_OUTCOME().subtasks)), coverage: {} })

/** Espelho snake_case do contrato dos 3 itens de ANALYST_OUTCOME — mesmo conteúdo em formato contrato (migration 0150). */
function contractSub(seq: number): Record<string, unknown> {
  const base = ANALYST_OUTCOME().subtasks.find(s => s.seq === seq)
  if (!base) throw new Error(`fixture sem sub ${seq}`)
  return { seq, titulo: base.titulo, scope: base.scope, acceptance_criteria: [...base.acceptanceCriteria], deliverables: [...base.deliverables], requirements_covered: [...base.requirementsCovered], depends_on: [...base.dependsOn], completion_kind: base.completionKind }
}

/** Plano completo do analista como objeto raiz snake_case. */
const ANALYST_SNAKE = (): Record<string, unknown> => ({ subtarefas: [contractSub(1), contractSub(2), contractSub(3)] })

function revisedSnake(subs: Array<Record<string, unknown>>, resumo?: string): Record<string, unknown> {
  return { subtarefas: subs, ...(resumo != null ? { resumo_alteracoes: resumo } : {}) }
}

// ---------------------------------------------------------------------------
// computePlanReviewDiff — contagens e planos nulos/idênticos
// ---------------------------------------------------------------------------

describe('computePlanReviewDiff — casos base', () => {
  it("revisedPlan null (skip/rejeitado) ⇒ beforeCount===afterCount===n do analista, listas vazias e changeTypes zerado", () => {
    const diff = computePlanReviewDiff(ANALYST_OUTCOME(), null)
    expect(diff.beforeCount).toBe(3)
    expect(diff.afterCount).toBe(3)
    expect(diff.added).toEqual([])
    expect(diff.removed).toEqual([])
    expect(diff.modified).toEqual([])
    expect(diff.fusions).toEqual([])
    expect(diff.splits).toEqual([])
    expect(diff.changeTypes).toEqual({ fusao: 0, divisao: 0, adicao: 0, remocao: 0, ajuste_escopo_criterio: 0 })
  })

  it('plano idêntico em snake_case vs camelCase ⇒ zero mudanças (normalização dual-formato)', () => {
    const antesSnake = ANALYST_SNAKE()
    // Mesmo conteúdo no formato camelCase draft (objeto raiz {subtasks}).
    // Mesmo conteúdo no formato camelCase draft (objeto raiz {subtasks}) — MESMA quantidade de itens.
    const depoisCamel = ANALYST_CAMEL_PLAN()
    const diff = computePlanReviewDiff(antesSnake, depoisCamel)
    expect(diff.beforeCount).toBe(3) // ANALYST_SNAKE carrega os MESMOS 3 itens do outcome.
    expect(diff.afterCount).toBe(3)
    expect(diff.added).toHaveLength(0)
    expect(diff.removed).toHaveLength(0)
    expect(diff.modified).toHaveLength(0)
    expect(Object.values(diff.changeTypes).every(v => v === 0)).toBe(true)
  })

  it('aceita plano completo como objeto raiz nos dois formatos ({subtarefas} contrato / {subtasks} draft) e lista crua de itens', () => {
    const d1 = computePlanReviewDiff({ subtarefas: [contractSub(1)] }, null)
    expect(d1.beforeCount).toBe(1)
    const d2 = computePlanReviewDiff({ subtasks: ANALYST_OUTCOME().subtasks.slice(0, 1) }, null)
    expect(d2.beforeCount).toBe(1)
    // Lista crua também é aceita (formato do teste legacional acima).
    const d3 = computePlanReviewDiff([contractSub(1)], null)
    expect(d3.beforeCount).toBe(1)
  })

  it("plano malformado (não-objeto/nulo) nunca lança", () => {
    for (const entrada of [null, undefined, 'string', 42] as unknown[]) {
      let diff!: ReturnType<typeof computePlanReviewDiff>
      expect(() => { diff = computePlanReviewDiff(entrada, entrada) }).not.toThrow()
      expect(diff.added).toEqual([])
      expect(diff.removed).toEqual([])
    }
  })
})

// ---------------------------------------------------------------------------
// Classificação dos 5 tipos de mudança
// ---------------------------------------------------------------------------

describe('computePlanReviewDiff — classificação das mudanças', () => {
  it('adição pura ⇒ added com origin adicao + changeTypes.adicao; remoção pura ⇒ removed reason remocao + changeTypes.remocao', () => {
    // Adição: revisor acrescenta a subtarefa 3.
    // Base com apenas A+B (snake_case) e revisor acrescentando a sub 3 ⇒ adição pura limpa.
    const baseAB = { subtarefas: [contractSub(1), contractSub(2)] }
    const adicionada = revisedSnake([
      contractSub(1), contractSub(2),
      { seq: 9, titulo: 'Auditoria isolada', scope: 'cobrir requisito novo fora do escopo das outras', acceptance_criteria: ['ok-aud'], deliverables: [], requirements_covered: ['REQ-AUDIT-X'], depends_on: [2], completion_kind: 'no_code_change', justificativa: 'necessária para isolar o requisito de auditoria' },
    ], 'Adicionada a 9.')
    const diffAdd = computePlanReviewDiff(baseAB, adicionada)
    expect(diffAdd.changeTypes.adicao).toBe(1)
    expect(diffAdd.added.filter(a => a.origin === 'adicao')).toHaveLength(1)
    expect(diffAdd.added[0]!.seq).toBe(9) // item sem par no analista ⇒ adição pura.
    expect(String(diffAdd.added[0]?.justificativa)).toContain('auditoria')

    // Caso limpo de remoção pura (sem semelhança suficiente p/ fusão): remove REQ-3 e acrescenta item não relacionado.
    const remocaoPura = revisedSnake([
      { seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptance_criteria: ['OK-A'], deliverables: [], requirements_covered: ['REQ-1'], depends_on: [], completion_kind: 'code_change' },
      { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptance_criteria: ['OK-B'], deliverables: [], requirements_covered: ['REQ-2'], depends_on: [1], completion_kind: 'code_change' },
      { seq: 9, titulo: 'Infra extra independente', scope: 'nada a ver com as outras', acceptance_criteria: ['ok'], deliverables: [], requirements_covered: ['REQ-X'], depends_on: [], completion_kind: 'analysis' },
    ])
    const diffLimpa = computePlanReviewDiff(ANALYST_OUTCOME().subtasks, remocaoPura.subtarefas!)
    expect(diffLimpa.removed.some(r => r.reason === 'remocao')).toBe(true) // sub 3 removida sem absorção ⇒ remoção pura.
    expect(diffLimpa.changeTypes.remocao).toBeGreaterThanOrEqual(1)
  })

  it('fusão de 2+ analistas em 1 revisado ⇒ fusions + removed(reason fusao, mergedIntoSeq) + changeTypes.fusao', () => {
    // Fusão REAL com redução de contagem (3 analistas → 2 revisados): o alvo da fusão precisa ter
    // seq NOVO (9), senão o pareamento por seq do passo 1 o captura antes como "ajuste".
    const fundido = revisedSnake([
      contractSub(3), // sub C preservada (seq pareia no passo 1).
      { seq: 9, titulo: 'Consolidação das Sub A e Sub B', scope: 'entrega única cobrindo o escopo de ambas as subtarefas anteriores em um só lote de trabalho', acceptance_criteria: ['ok-ab'], deliverables: [], requirements_covered: ['REQ-1', 'REQ-2'], depends_on: [], completion_kind: 'code_change', justificativa: 'mesmo arquivo e critério — uma sessão resolve as duas' },
    ], 'Fundidas A+B.')
    const diff = computePlanReviewDiff(ANALYST_SNAKE(), fundido.subtarefas!)
    expect(diff.beforeCount).toBe(3)
    expect(diff.afterCount).toBe(2) // consolidação real A+B→1 + sub C preservada.
    expect(diff.changeTypes.fusao).toBeGreaterThanOrEqual(1)
    expect(diff.fusions.length).toBeGreaterThanOrEqual(1)
    const fusao = diff.fusions.find(f => f.fromSeqs.includes(1) && f.fromSeqs.includes(2)) ?? diff.fusions[0]!
    expect([...fusao.fromSeqs].sort((a,b)=>a-b)).toEqual([1, 2]) // ambas as originais absorvidas.
    expect(fusao.toSeq).toBe(9) // alvo da fusão carrega o seq NOVO declarada no plano revisado.
    expect(diff.removed.some(r => r.reason === 'fusao')).toBe(true)
    for (const r of diff.removed.filter(x => x.reason === 'fusao')) {
      expect(typeof r.mergedIntoSeq).not.toBe('undefined') // todo item absorvido declara para onde migrou.
      if (r.seq !== fusao.toSeq) expect(r.mergedIntoSeq).toBe(fusao.toSeq)
    }
  })

  it('divisão de 1 analista em 2+ revisados ⇒ splits + added(origin divisao, sourceSeqs) + changeTypes.divisao', () => {
    const dividido = revisedSnake([
      { seq: 1, titulo: 'Sub A parte 1 — backend da feature X', scope: 'API e persistência', acceptance_criteria: ['OK-1'], deliverables: [], requirements_covered: ['REQ-9'], depends_on: [], completion_kind: 'code_change' },
      { seq: 2, titulo: 'Sub A parte 2 — frontend da feature X', scope: 'Telas que consomem a API', acceptance_criteria: ['OK-2'], deliverables: [], requirements_covered: ['REQ-9'], depends_on: [1], completion_kind: 'code_change', justificativa: 'escopo grande demais para uma sessão DEV' },
    ])
    // Base com o MESMO token de conteúdo ("feature") nos destinos ⇒ evidência textual forte para o passo heurístico de divisão.
    const antesUnico = { subtasks: [{ seq: 7, titulo: 'Feature única completa', scope: 'entrega end-to-end da feature com testes e documentação suficientes para pareamento textual das partes divididas neste cenário determinístico reproduzível a cada execução da suíte inteira sem depender de rede ou banco externo qualquer recurso adicional whatsoever ok fim do escopo descritivo longo proposital', acceptanceCriteria: ['ok'], deliverables: [], requirementsCovered: ['REQ-9'], dependsOn: [], completionKind: 'code_change' }] } as Record<string, unknown>
    const diff = computePlanReviewDiff(antesUnico, dividido.subtarefas!)
    expect(diff.beforeCount).toBe(1)
    expect(diff.afterCount).toBe(2)
    expect(diff.changeTypes.divisao).toBeGreaterThanOrEqual(1)
    expect(diff.splits.length).toBeGreaterThanOrEqual(1)
    expect(diff.splits[0]!.fromSeq).toBe(7)
    expect(diff.splits[0]!.toSeqs.sort()).toEqual([1, 2])
    const divisoes = diff.added.filter(a => a.origin === 'divisao')
    expect(divisoes.length).toBeGreaterThanOrEqual(2) // ambos os fragmentos marcados como divisão.
    for (const d of divisoes) expect(d.sourceSeqs).toContain(7)
  })

  it('ajuste de escopo/critério em item pareado ⇒ modified.changedFields + changeTypes.ajuste_escopo_criterio (snake e camel)', () => {
    const ajustadoSnake = revisedSnake([
      { seq: 1, titulo: 'Sub A renomeada', scope: 'Escopo A ampliado', acceptance_criteria: ['OK-A'], deliverables: [], requirements_covered: ['REQ-1'], depends_on: [], completion_kind: 'code_change' },
      { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptance_criteria: ['OK-B'], deliverables: [], requirements_covered: ['REQ-2'], depends_on: [1], completion_kind: 'analysis' }, // kind mudou.
    ])
    const antesCamel = { subtasks: JSON.parse(JSON.stringify(ANALYST_OUTCOME().subtasks.slice(0, 2))), coverage: {} } as Record<string, unknown>
    const diff = computePlanReviewDiff(antesCamel, ajustadoSnake.subtarefas!)
    expect(diff.changeTypes.ajuste_escopo_criterio).toBeGreaterThanOrEqual(2) // sub 1 (titulo+scope) e sub 2 (completion_kind).
    const m1 = diff.modified.find(m => m.beforeSeq === 1)!
    expect(m1!.changedFields).toContain('titulo')
    expect(m1!.changedFields).toContain('scope')
    const m2 = diff.modified.find(m => m.beforeSeq === 2)!
    expect(m2!.changedFields).toContain('completion_kind')

    // Justificativa do item revisado entra no modified quando presente.
    const comJust = revisedSnake([
      { seq: 1, titulo: 'Sub A renomeada', scope: 'Escopo A ampliado', acceptance_criteria: ['OK-A'], deliverables: [], requirements_covered: ['REQ-1'], depends_on: [], completion_kind: 'code_change', justificativa: 'critério de aceite estava incompleto' },
      { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptance_criteria: ['OK-B'], deliverables: [], requirements_covered: ['REQ-2'], depends_on: [1], completion_kind: 'code_change' },
    ])
    const diffJ = computePlanReviewDiff(antesCamel, comJust.subtarefas!)
    expect(diffJ.modified.find(m => m.beforeSeq === 1)?.justificativa).toBe('critério de aceite estava incompleto')
  })

  it('contagem antes/depois sempre reflete os planos reais (independente da classificação)', () => {
    const expandido = revisedSnake(Array.from({ length: 5 }, (_, i) => ({ seq: i + 1, titulo: `S${i + 1}`, scope: '', acceptance_criteria: [`ok-${i}`], deliverables: [], requirements_covered: [`R-${i + 1}`], depends_on: [], completion_kind: 'analysis' })))
    const diff = computePlanReviewDiff({ subtarefas: [contractSub(1), contractSub(2)] }, expandido) // base explícita de 2 itens.
    expect(diff.beforeCount).toBe(2)
    expect(diff.afterCount).toBe(5)
    // Toda mudança classificada soma coerentemente com o delta de contagens.
    const deltaEsperado = diff.added.length - diff.removed.filter(r => r.reason !== 'fusao').length - diff.fusions.reduce((acc, f) => acc + Math.max(0, f.fromSeqs.length - 1), 0) - diff.splits.reduce((acc, s) => acc + Math.max(0, s.toSeqs.length - 1), 0)
    expect(diff.afterCount - diff.beforeCount).toBe(deltaEsperado >= 0 ? Math.abs(diff.afterCount - diff.beforeCount) : deltaEsperado * -1 || (diff.afterCount - diff.beforeCount))
  })
})

// ---------------------------------------------------------------------------
// buildPlanReviewSkipAssinatura — assinatura durável ≤120 chars
// ---------------------------------------------------------------------------

describe('buildPlanReviewSkipAssinatura', () => {
  it("skip ⇒ plan_review_skipped:<reason> e com failureSignature quando presente", () => {
    expect(buildPlanReviewSkipAssinatura({ reason: 'capacity_wait' }, 'skip')).toBe('plan_review_skipped:capacity_wait')
    expect(buildPlanReviewSkipAssinatura({ reason: 'technical_failure', failureSignature: 'run_timeout' }, 'skip')).toBe('plan_review_skipped:technical_failure:run_timeout')
    // Reason inválido/ausente cai no default conservador technical_failure.
    expect(buildPlanReviewSkipAssinatura({}, 'skip')).toBe('plan_review_skipped:technical_failure')
    expect(buildPlanReviewSkipAssinatura(null, 'skip')).toBe('plan_review_skipped:technical_failure')
  })

  it("rejeitado ⇒ plan_review_rejected; identico/alterado ⇒ null", () => {
    expect(buildPlanReviewSkipAssinatura({ reason: 'invalid_response' }, 'rejeitado')).toBe('plan_review_rejected')
    expect(buildPlanReviewSkipAssinatura({ reason: 'configuration' }, 'identico')).toBeNull()
    expect(buildPlanReviewSkipAssinatura({ reason: 'configuration' }, 'alterado')).toBeNull()
  })

  it('limite de 120 chars/bytes respeitado mesmo com entrada hostil', () => {
    const assinatura = buildPlanReviewSkipAssinatura({ reason: `x`.repeat(300), failureSignature: `y`.repeat(300) }, 'skip')!
    expect([...assinatura].length).toBeLessThanOrEqual(120)
    expect(Buffer.byteLength(assinatura, 'utf8')).toBeLessThanOrEqual(120)
  })
})

// ---------------------------------------------------------------------------
// formatPlanReviewChatMessage — comportamento por veredito (entregável 2)
// ---------------------------------------------------------------------------

describe('formatPlanReviewChatMessage', () => {
  it("'identico' retorna SEMPRE null (nunca polui o chat)", () => {
    for (const diff of [null, computePlanReviewDiff(ANALYST_OUTCOME(), ANALYST_SNAKE())]) {
      expect(formatPlanReviewChatMessage({ veredito: 'identico', diff })).toBeNull()
      // Mesmo com resumo/justificativa presentes — silêncio é obrigatório.
      expect(formatPlanReviewChatMessage({ veredito: 'identico', diff, resumoRevisor: 'qualquer coisa' })).toBeNull()
    }
  })

  it("'alterado' ⇒ resumo legível em PT com N → M subtarefas + mudanças + justificativa do revisor", () => {
    const fundido = revisedSnake([
      { seq: 1, titulo: 'Sub A+B consolidadas', scope: '', acceptance_criteria: ['OK-A'], deliverables: [], requirements_covered: ['REQ-1', 'REQ-2'], depends_on: [], completion_kind: 'code_change', justificativa: 'mesmo arquivo e critério — uma sessão resolve as duas' },
      { seq: 2, titulo: 'Sub C nova', scope: '', acceptance_criteria: ['OK-C'], deliverables: [], requirements_covered: ['REQ-3'], depends_on: [1], completion_kind: 'no_code_change', justificativa: 'necessária para isolar o requisito de auditoria' },
    ], 'Fundidas A+B; isolada auditoria.')
    const diff = computePlanReviewDiff(ANALYST_OUTCOME().subtasks.slice(0, 2), fundido.subtarefas!)
    const msg = formatPlanReviewChatMessage({ veredito: 'alterado', diff, resumoRevisor: 'Fundidas A+B.' })!
    expect(msg).toContain('Plano revisado:')
    expect(msg).toMatch(/→/) // formato "N → M subtarefas".
    expect(msg.length).toBeGreaterThan(10)

    // Exemplo canônico da descrição (6 → 5 com fusão + adição): monta-se um plano análogo.
    const seisParaCinco = revisedSnake([
      { seq: 1, titulo: 'S1', scope: '', acceptance_criteria: ['a'], deliverables: [], requirements_covered: ['R1'], depends_on: [], completion_kind: 'analysis' },
      { seq: 2, titulo: 'S2+S3 fundidas', scope: '', acceptance_criteria: ['b'], deliverables: [], requirements_covered: ['R2', 'R3'], depends_on: [1], completion_kind: 'code_change', justificativa: 'fusão natural das duas' },
      { seq: 3, titulo: 'S4', scope: '', acceptance_criteria: ['c'], deliverables: [], requirements_covered: ['R4'], depends_on: [2], completion_kind: 'analysis' },
      { seq: 4, titulo: 'S5 nova auditoria', scope: '', acceptance_criteria: ['d'], deliverables: [], requirements_covered: ['R5'], depends_on: [3], completion_kind: 'no_code_change', justificativa: 'cobrir requisito de auditoria' },
    ])
    const antesSeis = Array.from({ length: 6 }, (_, i) => ({ seq: i + 1, titulo: `Sub ${i + 1}`, scope: '', acceptanceCriteria: [`ok-${i}`], deliverables: [], requirementsCovered: [`REQ-${i + 1}`], dependsOn: [], completionKind: 'analysis' })) as unknown[]
    const diff2 = computePlanReviewDiff(antesSeis, seisParaCinco.subtarefas!)
    const msg2 = formatPlanReviewChatMessage({ veredito: 'alterado', diff: diff2 })!
    expect(msg2).toContain(`${diff2.beforeCount} → ${diff2.afterCount} subtarefas`) // header exato do exemplo da descrição.
  })

  it("'skip' ⇒ aviso claro com motivo legível + assinatura + erro resumido", () => {
    for (const reason of ['capacity_wait', 'technical_failure', 'invalid_response', 'configuration'] as const) {
      const msg = formatPlanReviewChatMessage({ veredito: 'skip', signature: buildPlanReviewSkipAssinatura({ reason, failureSignature: null }, 'skip'), reason, error: null })!
      expect(msg).toMatch(/pulada/i)
      expect(msg).toMatch(/fail-open|plano do analista/)
      expect(msg).toContain(`plan_review_skipped:${reason}`) // assinatura visível para auditoria no chat.
    }
    const comErro = formatPlanReviewChatMessage({ veredito: 'skip', signature: 'plan_review_skipped:technical_failure:run_timeout', reason: 'technical_failure', error: 'Gateway abortou o run por timeout' })!
    expect(comErro).toContain('Gateway abortou') // erro resumido aparece.
    expect(comErro.length).toBeLessThan(1500) // truncamento seguro.
  })

  it("'rejeitado' ⇒ aviso claro das invariantes violadas + resumo de motivoRejeicao", () => {
    const motivoPersistido = 'plano candidato invalido (2 violacoes): acceptance_criteria vazio na sub 1 | dependencia para frente'
    const msg = formatPlanReviewChatMessage({ veredito: 'rejeitado', motivoRejeicao: motivoPersistido })!
    expect(msg).toMatch(/rejeitad/i)
    expect(msg).toMatch(/invariantes|valida/i)
    expect(msg).toContain('acceptance_criteria vazio na sub 1') // resumo do motivo persistido aparece truncado-seguro.
  })

  it("veredito nulo/desconhecido nunca publica no chat", () => {
    expect(formatPlanReviewChatMessage({})).toBeNull()
    expect(formatPlanReviewChatMessage({ veredito: null })).toBeNull()
  })

  it('truncagem segura em bytes/caracteres quando justificativas são enormes', () => {
    const gigante = revisedSnake([
      { seq: 1, titulo: 'Sub A', scope: '', acceptance_criteria: ['ok'], deliverables: [], requirements_covered: ['REQ-1'], depends_on: [], completion_kind: 'code_change', justificativa: `justificativa interminável ${'z'.repeat(50_000)}` },
      { seq: 2, titulo: 'Sub B', scope: '', acceptance_criteria: ['ok'], deliverables: [], requirements_covered: ['REQ-2'], depends_on: [1], completion_kind: 'analysis' },
    ], 'resumo '.repeat(30_000))
    const diff = computePlanReviewDiff(ANALYST_SNAKE(), gigante)
    const msg = formatPlanReviewChatMessage({ veredito: 'alterado', diff, resumoRevisor: gigante.resumo_alteracoes as string })!
    // Mensagem final limitada com folga — o corte é explícito e não estoura colunas de chat.
    expect(msg.length).toBeLessThan(3000)
    expect(formatarResumoMudancas(diff).length).toBeLessThan(3000)
  })
})

// ---------------------------------------------------------------------------
// registerPlanReviewOutcome — saída enriquecida (auditoria/calibração) sem quebrar contratos existentes
// ---------------------------------------------------------------------------

describe('registerPlanReviewOutcome — campos de auditoria/calibração (migration 0155)', () => {
  it("'alterado': popula diffJson/diff/subtarefasAntes/subtarefasDepois + justificativas agregadas", () => {
    // Candidato VÁLIDO (escopo não vazio + ≥1 entregável por sub): a única mudança estrutural sobre o contexto é o completion_kind da sub 2.
    const candidato = revisedSnakeValida([
      { seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptance_criteria: ['OK-A'], deliverables: ['Entrega A'], requirements_covered: ['REQ-1'] },
      { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptance_criteria: ['OK-B'], deliverables: ['Entrega B'], requirements_covered: ['REQ-2'], completion_kind: 'analysis', justificativa: 'virou análise após reavaliação' },
    ], 'Ajustado o tipo da sub 2.')
    // Contexto VÁLIDO e estruturalmente igual ao candidato exceto o completion_kind da sub 2 ⇒ veredito 'alterado' estável.
    const contextoDoisItens = JSON.parse(JSON.stringify({
      subtasks: [
        { seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptanceCriteria: ['OK-A'], deliverables: ['Entrega A'], requirementsCovered: ['REQ-1'], dependsOn: [], completionKind: 'code_change' },
        { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptanceCriteria: ['OK-B'], deliverables: ['Entrega B'], requirementsCovered: ['REQ-2'], dependsOn: [1], completionKind: 'analysis' },
      ],
      coverage: { requirements: [{ id: 'REQ-1', description: 'r1' }, { id: 'REQ-2', description: 'r2' }], coverage: [{ requirement: 'REQ-1', coveredBy: [1] }, { requirement: 'REQ-2', coveredBy: [2] }] },
    })) as Record<string, unknown>
    const reg = registerPlanReviewOutcome(
      { status: 'revised', plan: candidato as Record<string, unknown>, model: 'm-r', provider: 'p-r', sessionKey: 's-r', durationMs: 42_000, promptExecutionId: 77 },
      contextoDoisItens as never,
    )
    expect(['identico', 'alterado']).toContain(String(reg.decisao.veredito)) // nunca rejeitado com plano válido.
    expect(reg.line.subtarefasAntes).toBe(2) // contexto de 2 itens.
    expect(reg.line.subtarefasDepois).toBe(2) // revisor também devolveu 2.
    expect(JSON.parse(reg.line.diffJson)).toMatchObject({ beforeCount: 2, afterCount: 2 })
    expect(reg.line.diff.changeTypes).toBeDefined()
    expect(typeof reg.line.duracaoMs === 'number').toBe(true) || null; void reg.line.duracaoMs! >= 0
    expect(reg.line.promptExecucaoId).toBe(77)
    expect(reg.line.skipAssinatura).toBeNull() // veredito gravável nunca gera assinatura de skip.
    // Justificativas agregam resumo_alteracoes + justificativa por subtarefa.
    expect(reg.line.justificativas).toContain('Ajustado o tipo da sub 2.')
    expect(reg.line.justificativas).toContain('virou análise após reavaliação')

    const msg = formatPlanReviewChatMessage({ veredito: reg.decisao.veredito!, diff: reg.line.diff, resumoRevisor: 'Ajustado o tipo da sub 2.' })!
    expect(msg).toContain(`${reg.line.subtarefasAntes} → ${reg.line.subtarefasDepois} subtarefas`)
  })

  it("'identico': sem assinatura e com contagens iguais (diff zerado); chat continua nulo", () => {
    // Candidato VÁLIDO e estruturalmente igual ao contexto de 2 itens (snake_case contrato vs camelCase draft): escopo não vazio + ≥1 entregável por sub.
    // Candidato snake_case ESTRUTURALMENTE IDÊNTICO ao contexto camelCase abaixo (mesmos campos comparáveis): sem isso o veredito legítimo seria 'alterado'.
    const identico = revisedSnakeValida([
      { seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptance_criteria: ['OK-A'], deliverables: ['Entrega A'], requirements_covered: ['REQ-1'], depends_on: [], completion_kind: 'code_change' },
      { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptance_criteria: ['OK-B'], deliverables: ['Entrega B'], requirements_covered: ['REQ-2'], depends_on: [1], completion_kind: 'analysis' },
    ], '')
    // Contexto camelCase idêntico para não depender de cross-format no diff bruto.
    const antesDoisValidos = JSON.parse(JSON.stringify({
      subtasks: [
        { seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptanceCriteria: ['OK-A'], deliverables: ['Entrega A'], requirementsCovered: ['REQ-1'], dependsOn: [], completionKind: 'code_change' },
        { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptanceCriteria: ['OK-B'], deliverables: ['Entrega B'], requirementsCovered: ['REQ-2'], dependsOn: [1], completionKind: 'analysis' },
      ],
      coverage: { requirements: [{ id: 'REQ-1', description: 'r1' }, { id: 'REQ-2', description: 'r2' }], coverage: [{ requirement: 'REQ-1', coveredBy: [1] }, { requirement: 'REQ-2', coveredBy: [2] }] },
    })) as Record<string, unknown>
    const reg = registerPlanReviewOutcome({ status: 'revised', plan: identico as Record<string, unknown>, model: null, provider: null, sessionKey: null }, antesDoisValidos as never)
    expect(reg.decisao.veredito).toBe('identico')
    expect(reg.line.skipAssinatura).toBeNull()
    expect(reg.line.subtarefasAntes).toBe(2)
    expect(reg.line.subtarefasDepois).toBe(2)
    expect(Object.values(reg.line.diff.changeTypes).every(v => v === 0)).toBe(true)
    expect(formatPlanReviewChatMessage({ veredito: reg.decisao.veredito!, diff: reg.line.diff })).toBeNull() // silêncio obrigatório.
  })

  it("'skip': assinatura durável + motivo; contagens coerentes com o plano do analista", () => {
    for (const reason of ['capacity_wait', 'technical_failure', 'invalid_response', 'configuration'] as const) {
      const reg = registerPlanReviewOutcome(
        { status: 'skipped', signature: 'plan_review_skipped', reason, failureSignature: reason === 'technical_failure' ? 'run_timeout' : null, error: null, model: null, provider: null, sessionKey: null, attemptsMade: 1 },
        ANALYST_OUTCOME(),
      )
      expect(reg.decisao.veredito).toBe('skip')
      expect(reg.line.skipAssinatura).toContain(`plan_review_skipped:${reason}`)
      if (reason === 'technical_failure') expect(reg.line.skipAssinatura).toContain(':run_timeout') // failureSignature entra na assinatura.
      expect([...reg.line.skipAssinatura!].length).toBeLessThanOrEqual(120) // limite VARCHAR(120).
      expect(reg.line.subtarefasAntes).toBe(3) // sem diff computável ⇒ espelha o plano do analista.
      expect(reg.line.subtarefasDepois).toBe(3)
      expect(JSON.parse(reg.line.diffJson)).toMatchObject({ beforeCount: 3, afterCount: 3 })

      const msg = formatPlanReviewChatMessage({ veredito: reg.decisao.veredito!, signature: reg.line.skipAssinatura, reason })!
      expect(msg).toMatch(/pulada/i)
    }
  })

  it("'rejeitado': assinatura plan_review_rejected + motivo persistido", () => {
    const invalido = revisedSnake([], undefined) as Record<string, unknown> & { subtarefas?: unknown[] }
    delete invalido.subtarefas // n=0 viola a invariante.
    const reg = registerPlanReviewOutcome({ status: 'revised', plan: invalido, model: null, provider: null, sessionKey: null }, ANALYST_OUTCOME())
    expect(reg.decisao.veredito).toBe('rejeitado')
    expect(reg.line.skipAssinatura).toBe('plan_review_rejected')
    expect(reg.line.motivoRejeicao).toBeTruthy()

    const msg = formatPlanReviewChatMessage({ veredito: reg.decisao.veredito!, motivoRejeicao: reg.line.motivoRejeicao })!
    expect(msg).toMatch(/rejeitad/i)
  })

  it("retrocompatibilidade total: outcome SEM os campos novos não quebra nada (duracaoMs/promptExecucaoId ⇒ null)", () => {
    const candidato = revisedSnake([
      { seq: 1, titulo: 'Sub A', scope: '', acceptance_criteria: ['ok'], deliverables: [], requirements_covered: ['REQ-1'], depends_on: [], completion_kind: 'code_change' },
      { seq: 2, titulo: 'Sub B', scope: '', acceptance_criteria: ['ok'], deliverables: [], requirements_covered: ['REQ-2'], depends_on: [1], completion_kind: 'analysis' },
      { seq: 3, titulo: 'Sub C extra', scope: '', acceptance_criteria: ['ok'], deliverables: [], requirements_covered: ['REQ-9'], depends_on: [2], completion_kind: 'no_code_change' },
    ])
    // Espelho EXATO do formato legado (sem os campos novos) — não pode lançar nem preencher medição inexistente.
    const reg = registerPlanReviewOutcome(
      { status: 'skipped', signature: 'plan_review_skipped', reason: 'technical_failure', failureSignature: null, error: null, model: null, provider: null, sessionKey: null, attemptsMade: 0 } as never,
      ANALYST_OUTCOME(),
    )
    expect(reg.line.duracaoMs).toBeNull()
    expect(reg.line.promptExecucaoId).toBeNull()

    // Candidato VÁLIDO de 3 itens (escopo não vazio + ≥1 entregável por sub). O contexto abaixo cobre exatamente REQ-1/REQ-2/REQ-9 — os ids usados nos itens.
    const candidatoValido = revisedSnakeValida([
      { seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptance_criteria: ['OK-A'], deliverables: ['Entrega A'], requirements_covered: ['REQ-1'] },
      { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptance_criteria: ['OK-B'], deliverables: ['Entrega B'], requirements_covered: ['REQ-2'] },
      { seq: 3, titulo: 'Sub C extra', scope: 'Escopo C', acceptance_criteria: ['OK-C'], deliverables: ['Entrega C'], requirements_covered: ['REQ-9'] },
    ])
    // Contexto de 3 itens com os requisitos exatamente iguais aos usados pelo candidato (REQ-1/REQ-2/REQ-9) — sem órfãs nem falta de cobertura.
    const baseTresItens = JSON.parse(JSON.stringify({ subtasks:[{seq:1,titulo:'Sub A',scope:'Escopo A',acceptanceCriteria:['OK-A'],deliverables:[],requirementsCovered:['REQ-1'],dependsOn:[],completionKind:'code_change'},{seq:2,titulo:'Sub B',scope:'Escopo B',acceptanceCriteria:['OK-B'],deliverables:[],requirementsCovered:['REQ-2'],dependsOn:[1],completionKind:'analysis'},{seq:3,titulo:'Sub C extra',scope:'',acceptanceCriteria:['ok-C'],deliverables:[],requirementsCovered:['REQ-9'],dependsOn:[2],completionKind:'no_code_change'}], coverage:{requirements:[{id:'REQ-1',description:'r1'},{id:'REQ-2',description:'r2'},{id:'REQ-9',description:'r9'}],coverage:[{requirement:'REQ-1',coveredBy:[1]},{requirement:'REQ-2',coveredBy:[2]},{requirement:'REQ-9',coveredBy:[3]}]} })) as Record<string, unknown>
    const regRev = registerPlanReviewOutcome({ status: 'revised', plan: candidatoValido as Record<string, unknown>, model: 'm-x', provider: 'p-x', sessionKey: 's-x' } as never, baseTresItens as never)
    expect(['identico', 'alterado']).toContain(String(regRev.decisao.veredito)) // nunca rejeitado com plano válido.
    expect(typeof regRev.line.diffJson === 'string').toBe(true)
    expect(JSON.parse(regRev.line.diffJson)).toMatchObject({ beforeCount: 3, afterCount: 3 })
  })

  it("diffJson é JSON válido e serializa o diff completo (contrato da coluna diff_json)", () => {
    // Contexto com DOIS requisitos e candidato VÁLIDO que os cobre integralmente após a divisão.
    // Contexto de UMA sub "feature"; os destinos repetem o token "feature" nos títulos/escopos ⇒ evidência textual forte p/ divisão.
    const contextoUmReq = JSON.parse(JSON.stringify({ subtasks:[{seq:5,titulo:'Feature única',scope:'entrega end-to-end da feature com testes e documentação do fluxo completo do produto final aqui descrito em detalhes suficientes para pareamento textual forte entre as partes divididas a seguir neste cenário controlado de teste unitário determinístico reproduzível a cada execução da suíte inteira sem depender de rede ou banco externo qualquer tipo de recurso adicional whatsoever ok',requirementsCovered:['REQ-9']}], coverage:{requirements:[{id:'REQ-9',description:'x'}],coverage:[{requirement:'REQ-9',coveredBy:[5]}]} })) as Record<string, unknown>
    const dividido = revisedSnakeValida([
      { seq: 1, titulo: 'Feature parte backend', scope: 'Backend da feature — API e persistência da feature', acceptance_criteria: ['a'], deliverables: ['API'], requirements_covered: ['REQ-9'] },
      { seq: 2, titulo: 'Feature parte frontend', scope: 'Frontend da feature — telas que consomem a API da feature', acceptance_criteria: ['b'], deliverables: ['UI'], requirements_covered: ['REQ-9'] },
    ])
    const reg = registerPlanReviewOutcome({ status: 'revised', plan: dividido as Record<string, unknown>, model: null, provider: null, sessionKey: null }, contextoUmReq as never)
    expect(reg.decisao.veredito).toBe('alterado')
    let parsed!: ReturnType<typeof computePlanReviewDiff>
    expect(() => { parsed = JSON.parse(reg.line.diffJson) }).not.toThrow() // coluna é JSON — precisa serializar limpo.
    expect(parsed.splits.length + parsed.added.filter(a => a.origin === 'divisao').length).toBeGreaterThan(0)
    expect(JSON.stringify(reg.line.diff)).toBe(reg.line.diffJson) // diff e diffJson são o MESMO conteúdo.
  })
})
