// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { MySqlDevelopmentExecutionRepository, type SubtaskExecutionContext } from '../src/execution/DevelopmentExecutionRepository.js'
import { recommendedActionForBlockReason } from '../src/execution/blockerChatAlert.js'
import { REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON } from '../src/shared/reviewAttemptsBudget.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

// ---------------------------------------------------------------------------
// task-p2-1236 (subtarefa 3) — roteamento do bloqueio durável
// `review_attempts_exhausted` no repositório de execução e alerta de chat.
//
// Política: reprovação de revisão tem orçamento DEDICADO de rodadas
// (reviewMaxAttempts). Esgotado o teto, o WorkerLauncher devolve falha única
// cujo erro é prefixado pela constante canônica (e/ou `review.blockReason`);
// persistTerminalFailureBlocker deve produzir blockReason específico — distinto
// de 'worker_exhausted' e 'subtask_terminal_failure' — com motivo legível
// trazendo rodadas/veredito, recommendedAction próprio e alerta de chat com
// texto de REVISÃO (nunca o de "tentativas de execução do programador").
// A falha terminal comum continua roteada exatamente como antes (não-regressão)
// e a guarda de subtarefa corretiva / idempotência do bloqueio único permanece.
// ---------------------------------------------------------------------------

const context: SubtaskExecutionContext = {
  taskId: 'task-p2-1236', databaseTaskId: 1236, projectId: 2, subtaskId: 1977, seq: 3,
  taskTitle: 'Orçamento de revisão', taskDescription: '', title: 'Roteamento do bloqueio', scope: 'motor-v3',
  acceptanceCriteria: [], deliverables: [], projectSlug: 'gerenteagentes', repoPath: '/repo',
  baseBranch: 'base-desenvolvimento', buildCommand: 'npm run build', testCommand: 'npm test',
  agentId: 'gerenteagentes', workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null,
  completionKind: 'code_change', generation: 1,
}

const source: QueueMessage = {
  messageId: 'execute-1977', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: context.taskId,
  executionId: 'exec-1977', payload: { subtaskId: 1977 }, timestamp: new Date().toISOString(), attempt: 1,
}

/** Erro canônico do WorkerLauncher no esgotamento do orçamento de revisão (subtarefa 2). */
const REVIEW_EXHAUSTED_ERROR = [
  `${REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON}: o revisor reprovou a entrega em 2 rodada(s) de reprovação`,
  '(teto dedicado reviewMaxAttempts=2; rodadas totais de revisão: 2; modelo: deepseek/deepseek-v4-pro).',
  'Veredito pendente: reprovado — critérios 2 e 3 não atendidos.',
  'Motivos: teste ausente | diff fora do escopo',
].join(' ')

const REVIEW_SUMMARY = {
  verdict: 'reprovado' as const,
  rounds: 2,
  rejections: 2,
  reviewMaxAttempts: 2,
  blockReason: REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON,
}

interface QueryEntry { sql: string; params: unknown[] }

function makePool(opts: {
  blockInsertAffectedRows?: number
  chatInsertAffectedRows?: number
  hasCorrective?: boolean
} = {}) {
  const queries: QueryEntry[] = []
  const { blockInsertAffectedRows = 1, chatInsertAffectedRows = 1, hasCorrective = false } = opts
  const query = vi.fn().mockImplementation((sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, ' ').trim()
    queries.push({ sql: normalized, params })
    if (normalized.startsWith('UPDATE subtarefas SET status = ?')) return [{ affectedRows: 1 }]
    if (normalized.includes('correction_for_subtask_id')) return [hasCorrective ? [{ id: 1999 }] : []]
    if (normalized.startsWith('INSERT INTO bloqueios')) return [{ affectedRows: blockInsertAffectedRows }]
    if (normalized.startsWith('SELECT id FROM bloqueios')) return [[{ id: 88 }]]
    if (normalized.startsWith('INSERT INTO motor_outbox')) return [{ affectedRows: 1 }]
    if (normalized.startsWith('INSERT INTO tarefa_chats')) return [{ affectedRows: chatInsertAffectedRows, insertId: 666 }]
    if (normalized.includes('FROM motor_execution_wait_queue')) return [[]]
    return [[]]
  })
  const connection = { beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), query }
  return { pool: { getConnection: vi.fn().mockResolvedValue(connection) } as never, queries, connection }
}

function findChatInsert(queries: QueryEntry[]): QueryEntry | undefined {
  return queries.find(q => q.sql.startsWith('INSERT INTO tarefa_chats'))
}

function findBlockerInsert(queries: QueryEntry[]): QueryEntry | undefined {
  return queries.find(q => q.sql.startsWith('INSERT INTO bloqueios'))
}

function findMonitorOutbox(queries: QueryEntry[]): QueryEntry | undefined {
  return queries.find(q => q.sql.startsWith('INSERT INTO motor_outbox') && q.params.includes('motor.monitor'))
}

describe('persistTerminalFailureBlocker — motivo durável review_attempts_exhausted (task-p2-1236)', () => {
  it('esgotamento de revisão produz blockReason específico com veredito/rodadas no excerpt e alerta de revisão no chat', async () => {
    const fake = makePool()
    const repository = new MySqlDevelopmentExecutionRepository(fake.pool)

    await repository.finishExecution(context, source, {
      success: false, attempts: 1, error: REVIEW_EXHAUSTED_ERROR, review: REVIEW_SUMMARY,
    })

    const blocker = findBlockerInsert(fake.queries)
    expect(blocker).toBeDefined()
    // Motivo distinto de 'worker_exhausted' e de 'subtask_terminal_failure'.
    expect(blocker!.params).toEqual(expect.arrayContaining([1236, 1977, REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON, 'SUBTASK_EXECUTION_FAILED']))
    expect(blocker!.params).not.toContain('worker_exhausted')
    expect(blocker!.params).not.toContain('subtask_terminal_failure')

    const excerpt = JSON.parse(blocker!.params[4] as string)
    expect(excerpt.error).toContain('review_attempts_exhausted')
    expect(excerpt.error).toContain('Veredito pendente: reprovado')
    expect(excerpt.error).toContain('2 rodada(s) de reprovação')
    expect(excerpt.review).toMatchObject({ verdict: 'reprovado', rounds: 2, rejections: 2, reviewMaxAttempts: 2 })
    expect(typeof excerpt.recommendedAction).toBe('string')
    expect(excerpt.recommendedAction).toContain('revisão')
    expect(excerpt.recommendedAction).toContain('Mapa de agentes')
    expect(excerpt.recommendedAction).not.toBe(recommendedActionForBlockReason('worker_exhausted'))

    // TASK_BLOCKED com sufixo próprio (idempotência do executionId do monitor).
    const monitorOutbox = findMonitorOutbox(fake.queries)
    expect(monitorOutbox?.params).toEqual(expect.arrayContaining([
      'TASK_BLOCKED', context.taskId, expect.stringContaining('review-attempts-exhausted-block'),
    ]))

    // Alerta no chat: texto específico de revisão, nunca o do programador.
    const chat = findChatInsert(fake.queries)
    expect(chat).toBeDefined()
    const texto = String(chat!.params[1])
    expect(texto).toContain('orçamento de rodadas de revisão esgotado')
    expect(texto).toContain('Veredito pendente: reprovado')
    expect(texto).toContain('[motor-v3:block:88]')
    expect(texto).not.toContain('O programador esgotou as tentativas de execução')

    expect(fake.connection.commit).toHaveBeenCalledOnce()
  })

  it('reconhecimento pela constante no prefixo do erro mesmo sem sumário review (substring estável, não regex genérica)', async () => {
    const fake = makePool()
    const repository = new MySqlDevelopmentExecutionRepository(fake.pool)

    await repository.finishExecution(context, source, {
      success: false, attempts: 2, error: REVIEW_EXHAUSTED_ERROR,
    })

    const blocker = findBlockerInsert(fake.queries)
    expect(blocker!.params).toEqual(expect.arrayContaining([REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON]))
    const excerpt = JSON.parse(blocker!.params[4] as string)
    expect(excerpt).not.toHaveProperty('review') // sem sumário, segue com o erro legível
  })

  it('reconhecimento via review.blockReason mesmo sem texto de erro: motivo específico e causa legível de fallback', async () => {
    const fake = makePool()
    const repository = new MySqlDevelopmentExecutionRepository(fake.pool)

    await repository.finishExecution(context, source, {
      success: false, attempts: 1, review: REVIEW_SUMMARY,
    })

    const blocker = findBlockerInsert(fake.queries)
    expect(blocker!.params).toEqual(expect.arrayContaining([REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON]))
    const excerpt = JSON.parse(blocker!.params[4] as string)
    expect(excerpt.error).toContain('orçamento de rodadas de revisão do analista com veredito reprovado pendente')
    expect(excerpt.review).toMatchObject({ rounds: 2, reviewMaxAttempts: 2 })
  })

  it('guarda de corretiva preservada: subtarefa de correção ativa impede bloqueio duplicado também na revisão', async () => {
    const fake = makePool({ hasCorrective: true })
    const repository = new MySqlDevelopmentExecutionRepository(fake.pool)

    await repository.finishExecution(context, source, {
      success: false, attempts: 1, error: REVIEW_EXHAUSTED_ERROR, review: REVIEW_SUMMARY,
    })

    expect(findBlockerInsert(fake.queries)).toBeUndefined()
    expect(findChatInsert(fake.queries)).toBeUndefined()
  })

  it('idempotência: redelivery do mesmo esgotamento não duplica bloqueio, TASK_BLOCKED nem alerta (bloqueio único)', async () => {
    const fake = makePool({ blockInsertAffectedRows: 0 })
    const repository = new MySqlDevelopmentExecutionRepository(fake.pool)

    await repository.finishExecution(context, source, {
      success: false, attempts: 1, error: REVIEW_EXHAUSTED_ERROR, review: REVIEW_SUMMARY,
    })

    expect(findBlockerInsert(fake.queries)).toBeDefined()
    expect(findMonitorOutbox(fake.queries)).toBeUndefined()
    expect(findChatInsert(fake.queries)).toBeUndefined()
    expect(fake.connection.commit).toHaveBeenCalledOnce()
  })
})

describe('não-regressão do roteamento existente (tarefa 1043)', () => {
  it('worker_exhausted genérico continua roteado como antes, inclusive com último erro citando revisão', async () => {
    const fake = makePool()
    const repository = new MySqlDevelopmentExecutionRepository(fake.pool)

    await repository.finishExecution(context, source, {
      success: false, attempts: 3,
      error: 'Esgotado número máximo de tentativas (3): Revisão do analista reprovou a entrega (rodada 1)',
    })

    const blocker = findBlockerInsert(fake.queries)
    expect(blocker!.params).toEqual(expect.arrayContaining(['worker_exhausted']))
    expect(blocker!.params).not.toContain(REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON)
    const monitorOutbox = findMonitorOutbox(fake.queries)
    expect(monitorOutbox?.params).toEqual(expect.arrayContaining([
      expect.stringContaining('worker-exhausted-block'),
    ]))
    const texto = String(findChatInsert(fake.queries)!.params[1])
    expect(texto).toContain('tentativas de execução desta subtarefa')
    expect(texto).not.toContain('orçamento de rodadas de revisão esgotado')
  })

  it("falha terminal comum continua 'subtask_terminal_failure' (comportamento intacto)", async () => {
    const fake = makePool()
    const repository = new MySqlDevelopmentExecutionRepository(fake.pool)

    await repository.finishExecution(context, source, {
      success: false, attempts: 1, error: 'timeout do worker ao concluir a sessão',
    })

    const blocker = findBlockerInsert(fake.queries)
    expect(blocker!.params).toEqual(expect.arrayContaining(['subtask_terminal_failure']))
    expect(findMonitorOutbox(fake.queries)?.params).toEqual(expect.arrayContaining([
      expect.stringContaining('terminal-block'),
    ]))
  })

  it('a regex de esgotamento genérico não colide com o motivo novo: mensagem de revisão não casa com isExhaustedWorkerFailure', () => {
    // Espelho exato da âncora de isExhaustedWorkerFailure (DevelopmentExecutionRepository).
    const genericExhaustion = /^Esgotado n(?:ú|u)mero m[aá]ximo de tentativas\b/i
    expect(genericExhaustion.test(REVIEW_EXHAUSTED_ERROR)).toBe(false)
    expect(genericExhaustion.test('Esgotado número máximo de tentativas (3): falha qualquer')).toBe(true)
  })
})

describe('recommendedActionForBlockReason — caso review_attempts_exhausted', () => {
  it('orienta revisão do bloqueio no Mapa de agentes com o contexto da reprovação, distinto do genérico', () => {
    const action = recommendedActionForBlockReason(REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON)
    expect(action).toContain('reprovou')
    expect(action).toContain('orçamento dedicado de rodadas de revisão')
    expect(action).toContain('Mapa de agentes')
    expect(action).toContain('NÃO é esgotamento das tentativas de execução do programador')
    expect(action).not.toBe(recommendedActionForBlockReason('worker_exhausted'))
    expect(action).not.toBe(recommendedActionForBlockReason('subtask_terminal_failure'))
  })
})
