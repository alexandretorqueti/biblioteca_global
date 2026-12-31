// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  validatePlanReviewResponse,
  PLAN_REVIEW_MAX_SUBTASKS,
  PLAN_REVIEW_MIN_SUBTASKS,
  PLAN_REVIEW_COMPLETION_KINDS,
} from '../src/review/planReviewResponse.js'

/**
 * Validação complementar do contrato `analista.revisao_plano`
 * (funcionalidade 9 — revisao-de-plano-analista, subtarefa 2470).
 *
 * Cobre as restrições que o validador estrutural do motor
 * (`validateJsonSchema` em analysis/AnalystReply.ts — subconjunto sem
 * maxItems/minimum/ordem) e o JSON Schema draft-07 não expressam:
 * ordem dos seqs, dependências retroativas, ciclos e a cota 1..20.
 */

interface SubtaskStub {
  seq: number
  titulo?: string
  scope?: string
  acceptance_criteria?: string[]
  deliverables?: string[]
  requirements_covered?: string[]
  depends_on?: number[]
  completion_kind?: string
  justificativa?: string
}

function subtarefa(seq: number, overrides: Partial<SubtaskStub> = {}): SubtaskStub {
  return {
    seq,
    titulo: `Subtarefa ${seq}`,
    scope: `Escopo da subtarefa ${seq}.`,
    acceptance_criteria: [`Critério verificável da ${seq}`],
    deliverables: [`Entrega ${seq}`],
    requirements_covered: ['REQ-F-001'],
    depends_on: [],
    completion_kind: 'code_change',
    ...overrides,
  }
}

function plano(subtarefas: SubtaskStub[]): Record<string, unknown> {
  return {
    subtarefas,
    requirements: [{ id: 'REQ-F-001', description: 'Requisito de exemplo' }],
    coverage: [{ requirement: 'REQ-F-001', covered_by: subtarefas.map((s) => s.seq) }],
    estrategia: { invariantes: ['Nada quebrado'], artefatos_compartilhados: ['contrato'], ordem_de_execucao: subtarefas.map((s) => s.seq) },
    resumo_alteracoes: 'nenhuma',
  }
}

describe('validatePlanReviewResponse — cotas de tamanho', () => {
  it('plano com 1 subtarefa válida passa', () => {
    const result = validatePlanReviewResponse(plano([subtarefa(1)]))
    expect(result.ok).toBe(true)
    expect(result.issues).toEqual([])
  })

  it(`plano com ${PLAN_REVIEW_MAX_SUBTASKS} subtarefas válidas passa`, () => {
    const subtarefas = Array.from({ length: PLAN_REVIEW_MAX_SUBTASKS }, (_, i) =>
      subtarefa(i + 1, { depends_on: i > 0 ? [i] : [] }),
    )
    expect(validatePlanReviewResponse(plano(subtarefas)).ok).toBe(true)
  })

  it(`lista vazia de subtarefas é rejeitada (mínimo ${PLAN_REVIEW_MIN_SUBTASKS})`, () => {
    const result = validatePlanReviewResponse(plano([]))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.path === '$.subtarefas' && issue.message.includes(String(PLAN_REVIEW_MIN_SUBTASKS)))).toBe(true)
  })

  it(`plano com ${PLAN_REVIEW_MAX_SUBTASKS + 1} subtarefas é rejeitado (máximo ${PLAN_REVIEW_MAX_SUBTASKS})`, () => {
    const subtarefas = Array.from({ length: PLAN_REVIEW_MAX_SUBTASKS + 1 }, (_, i) => subtarefa(i + 1))
    const result = validatePlanReviewResponse(plano(subtarefas))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes('máximo'))).toBe(true)
  })
})

describe('validatePlanReviewResponse — ordem dos seqs', () => {
  it('seq fora de ordem [2,1] é rejeitado', () => {
    const result = validatePlanReviewResponse(plano([subtarefa(2), subtarefa(1)]))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes('fora de ordem'))).toBe(true)
  })

  it('seq com buraco [1,3] sem 2 é rejeitado', () => {
    const result = validatePlanReviewResponse(plano([subtarefa(1), subtarefa(3)]))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes('fora de ordem'))).toBe(true)
  })

  it('seq duplicado é rejeitado', () => {
    const result = validatePlanReviewResponse(plano([subtarefa(1), subtarefa(1)]))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes('duplicado'))).toBe(true)
  })

  it('seq zero/negativo é rejeitado', () => {
    const result = validatePlanReviewResponse(plano([subtarefa(0)]))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.path === '$.subtarefas[0].seq')).toBe(true)
  })
})

describe('validatePlanReviewResponse — depends_on retroativo', () => {
  it('dependência para frente (seq=1 depende de 2) é rejeitada', () => {
    const result = validatePlanReviewResponse(plano([subtarefa(1, { depends_on: [2] }), subtarefa(2)]))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes('dependência inválida'))).toBe(true)
  })

  it('auto-dependência (seq=2 depende de 2) é rejeitada', () => {
    const result = validatePlanReviewResponse(plano([subtarefa(1), subtarefa(2, { depends_on: [2] })]))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes('dependência inválida'))).toBe(true)
  })

  it('depends_on referencia seq inexistente é rejeitado', () => {
    const result = validatePlanReviewResponse(plano([subtarefa(1), subtarefa(3, { depends_on: [2] })]))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes('inexistente'))).toBe(true)
  })

  it('depends_on apontando para seq anteriores passa', () => {
    const subtarefas = [subtarefa(1), subtarefa(2, { depends_on: [1] }), subtarefa(3, { depends_on: [1, 2] })]
    expect(validatePlanReviewResponse(plano(subtarefas)).ok).toBe(true)
  })
})

describe('validatePlanReviewResponse — ciclo explícito (DFS)', () => {
  it('ciclo 1→2→1 é detectado explicitamente', () => {
    // A regra "depends_on < seq" já reprova cada aresta individualmente; a
    // detecção por DFS precisa existir independentemente (defesa em
    // profundidade — o contrato é produzido por um modelo de linguagem).
    const subtarefas = [subtarefa(1, { depends_on: [2] }), subtarefa(2, { depends_on: [1] })]
    const result = validatePlanReviewResponse(plano(subtarefas))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes('ciclo'))).toBe(true)
  })

  it('ciclo de três nós é detectado', () => {
    const subtarefas = [
      subtarefa(1, { depends_on: [3] }),
      subtarefa(2, { depends_on: [1] }),
      subtarefa(3, { depends_on: [2] }),
    ]
    const result = validatePlanReviewResponse(plano(subtarefas))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes('ciclo'))).toBe(true)
  })
})

describe('validatePlanReviewResponse — completion_kind', () => {
  it('aceita os 4 valores permitidos', () => {
    expect(PLAN_REVIEW_COMPLETION_KINDS).toEqual(['code_change', 'analysis', 'no_code_change', 'external_operation'])
    for (const kind of PLAN_REVIEW_COMPLETION_KINDS) {
      const result = validatePlanReviewResponse(plano([subtarefa(1, { completion_kind: kind })]))
      expect(result.ok).toBe(true)
    }
  })

  it('valor desconhecido é rejeitado', () => {
    const result = validatePlanReviewResponse(plano([subtarefa(1, { completion_kind: 'refactor' })]))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes('completion_kind'))).toBe(true)
  })

  it('completion_kind ausente é rejeitado (obrigatório)', () => {
    const semKind = subtarefa(1)
    delete semKind.completion_kind
    const result = validatePlanReviewResponse(plano([semKind]))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes('obrigatório'))).toBe(true)
  })
})

describe('validatePlanReviewResponse — entradas malformadas nunca lançam', () => {
  it('não-objeto, lista e null geram issues em vez de exceção', () => {
    for (const entrada of [null, undefined, 'string', [1, 2], 42]) {
      expect(() => validatePlanReviewResponse(entrada)).not.toThrow()
      expect(validatePlanReviewResponse(entrada).ok).toBe(false)
    }
  })

  it('subtarefa não-objeto dentro da lista é reportada sem lançar', () => {
    const result = validatePlanReviewResponse(plano(['não sou uma subtarefa' as unknown as SubtaskStub]))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes('objeto'))).toBe(true)
  })

  it('justificativa não-string é reportada', () => {
    const result = validatePlanReviewResponse(plano([subtarefa(1, { justificativa: 7 as unknown as string })]))
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes('justificativa'))).toBe(true)
  })
})

describe('validatePlanReviewResponse — plano completo do exemplo do catálogo', () => {
  it('o exemplo canônico do contrato passa (espelhado do catálogo)', () => {
    // Espelho do `example` em src/prompts/output-contract-catalog.ts
    // (chave analista.revisao_plano) — mantém o validador e o catálogo honestos.
    const exemplo = {
      subtarefas: [
        {
          seq: 1,
          titulo: 'Criar migration do contrato de revisão',
          scope: 'Adicionar migration idempotente registrando o contrato analista.revisao_plano em prompts_contratos/prompts_contratos_versoes.',
          acceptance_criteria: ['Migration aplicada sem erro', 'Reexecução do seed não duplica versão'],
          deliverables: ['migration 0149'],
          requirements_covered: ['REQ-F-001'],
          depends_on: [],
          completion_kind: 'code_change',
        },
        {
          seq: 2,
          titulo: 'Validar revisão ponta a ponta',
          scope: 'Executar a sessão de revisão com plano de exemplo e conferir o JSON devolvido contra o contrato.',
          acceptance_criteria: ['Plano devolvido valida no contrato', 'Plano correto é devolvido sem alterações'],
          deliverables: ['teste de contrato'],
          requirements_covered: ['REQ-F-001'],
          depends_on: [1],
          completion_kind: 'analysis',
          justificativa: 'Dividida do item anterior para isolar a validação do contrato.',
        },
      ],
      requirements: [{ id: 'REQ-F-001', description: 'Contrato de saída da revisão de plano publicado e validado' }],
      coverage: [{ requirement: 'REQ-F-001', covered_by: [1, 2] }],
      estrategia: {
        invariantes: ['Contrato analista.plano_ou_perguntas permanece inalterado'],
        artefatos_compartilhados: ['output-contract-catalog.ts'],
        ordem_de_execucao: [1, 2],
      },
      resumo_alteracoes: 'Plano devolvido sem alterações: o revisor confirmou o plano do analista.',
    }
    const result = validatePlanReviewResponse(exemplo)
    expect(result.ok).toBe(true)
    expect(result.issues).toEqual([])
  })
})
