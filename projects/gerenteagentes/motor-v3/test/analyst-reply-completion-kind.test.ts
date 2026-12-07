import { describe, expect, it } from 'vitest'
import { parseAnalystReply } from '../src/analysis/AnalystReply.js'

describe('parseAnalystReply completion_kind', () => {
  it('retorna parecer estruturado direto para verificacao clara', () => {
    expect(parseAnalystReply(JSON.stringify({
      kind: 'verification', verdict: 'Confirmado', summary: 'Fluxo validado sem alteracoes.', evidence: ['Leitura do contrato'],
    }), undefined, 'verificacao')).toEqual({
      kind: 'verification', verdict: 'Confirmado', summary: 'Fluxo validado sem alteracoes.', evidence: ['Leitura do contrato'],
    })
  })

  it('recusa plano para verificacao clara', () => {
    expect(() => parseAnalystReply(JSON.stringify({
      subtarefas: [{ seq: 1, titulo: 'Verificar', scope: 'Conferir', acceptance_criteria: ['OK'], deliverables: ['Parecer'], requirements_covered: ['REQ-1'], depends_on: [], completion_kind: 'analysis' }],
      requirements: [{ id: 'REQ-1', description: 'Verificar' }], coverage: [{ requirement: 'REQ-1', covered_by: [1] }],
    }), undefined, 'verificacao')).toThrow('resultado direto')
  })

  it('preserva subtarefa analítica sem alteração de código', () => {
    const result = parseAnalystReply(JSON.stringify({
      subtarefas: [{
        seq: 1, titulo: 'Analisar fluxo', scope: 'Inspecionar e relatar',
        acceptance_criteria: ['Relatório objetivo'], deliverables: ['Diagnóstico'],
        requirements_covered: ['REQ-1'], depends_on: [], completion_kind: 'analysis',
      }],
      requirements: [{ id: 'REQ-1', description: 'Produzir análise' }],
      coverage: [{ requirement: 'REQ-1', covered_by: [1] }],
    }))
    expect(result.kind).toBe('plan')
    if (result.kind === 'plan') expect(result.subtasks[0]?.completionKind).toBe('analysis')
  })

  it('aproveita o JSON final quando a análise contém prosa e objetos de código antes dele', () => {
    const response = [
      'Análise concluída. O componente usa `${saudacao}, ${usuario?.nome}`.',
      '```json',
      JSON.stringify({
        subtarefas: [{
          seq: 1, titulo: 'Corrigir sessão', scope: 'Preservar usuário autenticado',
          acceptance_criteria: ['Nome exibido'], deliverables: ['Código'],
          requirements_covered: ['REQ-1'], depends_on: [],
        }],
        requirements: [{ id: 'REQ-1', description: 'Exibir nome real' }],
        coverage: [{ requirement: 'REQ-1', covered_by: [1] }],
      }),
      '```',
    ].join('\n')

    expect(parseAnalystReply(response)).toMatchObject({ kind: 'plan', subtasks: [{ titulo: 'Corrigir sessão' }] })
  })

  it('infere analysis para validação sem completion_kind, tolerando caixa e acentuação', () => {
    const result = parseAnalystReply(JSON.stringify({
      subtarefas: [{
        seq: 1, titulo: 'VÁLIDAR migração', scope: 'Conferir a consistência da execução',
        acceptance_criteria: ['Migração consistente'], deliverables: ['Evidência'],
        requirements_covered: ['REQ-1'], depends_on: [],
      }],
      requirements: [{ id: 'REQ-1', description: 'Validar migração' }],
      coverage: [{ requirement: 'REQ-1', covered_by: [1] }],
    }))
    expect(result).toMatchObject({ kind: 'plan', subtasks: [{ completionKind: 'analysis', completionKindInference: { reason: expect.stringContaining('verbo de validação') } }] })
  })

  it('infere code_change para implementação sem completion_kind', () => {
    const result = parseAnalystReply(JSON.stringify({
      subtarefas: [{
        seq: 1, titulo: 'Implementar classificação', scope: 'Alterar a normalização do plano',
        acceptance_criteria: ['Classificação aplicada'], deliverables: ['Código'],
        requirements_covered: ['REQ-1'], depends_on: [],
      }],
      requirements: [{ id: 'REQ-1', description: 'Classificar plano' }],
      coverage: [{ requirement: 'REQ-1', covered_by: [1] }],
    }))
    expect(result).toMatchObject({ kind: 'plan', subtasks: [{ completionKind: 'code_change', completionKindInference: { reason: expect.stringContaining('verbo de alteração') } }] })
  })

  it('infere code_change quando o scope mistura criação de código e validação (regressão 1902/task-p2-1206)', () => {
    // Caso real: o analista omitiu completion_kind; o scope de DEV continha
    // "conferir"/"validar apply/revert" e a heurística antiga classificava como
    // 'analysis' (noCode) → ambiente não preparado → falha falsa de testes e
    // entrega sem integração. Verbos de alteração devem preceder os de validação.
    const result = parseAnalystReply(JSON.stringify({
      subtarefas: [{
        seq: 1,
        titulo: 'Migration motor_subtask_reviews (§5) + journal + schema.ts + apply/revert local',
        scope: '(1) Criar projects/gerenteagentes/migrations/0119_motor_subtask_reviews.sql; conferir ls migrations + _journal.json no momento de implementar. (2) Adicionar a tabela ao schema.ts. (3) Validar apply/revert local e testar o boot.',
        acceptance_criteria: ['Migration aplica e reverte'], deliverables: ['Migration', 'schema.ts'],
        requirements_covered: ['REQ-1'], depends_on: [],
      }],
      requirements: [{ id: 'REQ-1', description: 'Persistência da revisão' }],
      coverage: [{ requirement: 'REQ-1', covered_by: [1] }],
    }))
    expect(result).toMatchObject({ kind: 'plan', subtasks: [{ completionKind: 'code_change', completionKindInference: { reason: expect.stringContaining('verbo de alteração') } }] })
  })

  it('mantém analysis para validação pura mesmo citando artefatos de código', () => {
    const result = parseAnalystReply(JSON.stringify({
      subtarefas: [{
        seq: 1, titulo: 'Verificar migration aplicada', scope: 'Conferir se a tabela motor_subtask_reviews existe no banco e reportar',
        acceptance_criteria: ['Parecer objetivo'], deliverables: ['Evidência'],
        requirements_covered: ['REQ-1'], depends_on: [],
      }],
      requirements: [{ id: 'REQ-1', description: 'Verificar aplicação' }],
      coverage: [{ requirement: 'REQ-1', covered_by: [1] }],
    }))
    expect(result).toMatchObject({ kind: 'plan', subtasks: [{ completionKind: 'analysis', completionKindInference: { reason: expect.stringContaining('verbo de validação') } }] })
  })

  it('usa o ramo padrão (sem verbos) quando não há sinal de validação nem de alteração', () => {
    const result = parseAnalystReply(JSON.stringify({
      subtarefas: [{
        seq: 1, titulo: 'Relatório de cobertura', scope: 'Inspecionar e relatar o estado atual',
        acceptance_criteria: ['Relatório'], deliverables: ['Diagnóstico'],
        requirements_covered: ['REQ-1'], depends_on: [],
      }],
      requirements: [{ id: 'REQ-1', description: 'Relatar estado' }],
      coverage: [{ requirement: 'REQ-1', covered_by: [1] }],
    }))
    expect(result).toMatchObject({ kind: 'plan', subtasks: [{ completionKind: 'code_change', completionKindInference: { reason: expect.stringContaining('não contêm') } }] })
  })
})
// @vitest-environment node
