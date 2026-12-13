// @vitest-environment node
/**
 * Regressão — roteamento governado nos pontos de detecção da auditoria
 * "Catálogo de Eventos e Reações" (13/12/2026, correções D1/D2/D3/D5).
 *
 * Contrato central: com a flag desligada (default) o caminho legado é a
 * autoridade byte a byte; com handler governado + ação terminal de sucesso, o
 * caminho governado substitui o legado SEM duplicar efeito (idempotência das
 * primitivas + fallback explícito).
 */
import { describe, expect, it, vi } from 'vitest'
import { SubtaskTerminalFailureBlocker } from '../src/execution/SubtaskTerminalFailureBlocker.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

function terminalMessage(overrides: Partial<QueueMessage> = {}): QueueMessage {
  return {
    messageId: 'msg-terminal-1',
    type: 'SUBTASK_EXECUTION_REQUESTED',
    taskId: 'task-p1-939',
    executionId: 'exec-123',
    payload: { subtaskId: 42 },
    timestamp: new Date().toISOString(),
    attempt: 3,
    ...overrides,
  } as QueueMessage
}

function mockPool() {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  const connection = {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
    query: vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
      queries.push({ sql, params: params ?? [] })
      if (/INSERT INTO bloqueios/i.test(sql)) return [{ affectedRows: 1, insertId: 99 }]
      if (/UPDATE subtarefas/i.test(sql)) return [{ affectedRows: 1 }]
      if (/SELECT b\.id, b\.tarefa_id/i.test(sql)) return [[{ id: 99, tarefa_id: 640 }]]
      if (/INSERT INTO motor_outbox/i.test(sql)) return [{ affectedRows: 1 }]
      if (/INSERT INTO tarefa_chats/i.test(sql)) return [{ affectedRows: 1, insertId: 900 }]
      return [{}]
    }),
  }
  return {
    queries,
    pool: { getConnection: vi.fn().mockResolvedValue(connection), query: vi.fn().mockResolvedValue([[]]) } as never,
    connection,
  }
}

function governedHandler(result: Record<string, unknown> = { governed: true, action: { success: true } }) {
  return { handleFailure: vi.fn().mockResolvedValue(result) } as any
}

describe('D3 — SubtaskTerminalFailureBlocker roteado pelo catálogo', () => {
  it('sem handler governado → bloqueio legado byte a byte (comportamento histórico)', async () => {
    const { pool, queries } = mockPool()
    const blocker = new SubtaskTerminalFailureBlocker(pool)
    await blocker.handle({
      message: terminalMessage(), attempt: 3, reason: 'max-attempts-exceeded',
      error: new Error('MigrationJournalIntegrityError: migrations sem tag no journal'),
    })
    expect(queries.some(q => /INSERT INTO bloqueios/.test(q.sql))).toBe(true)
    expect(queries.some(q => /UPDATE subtarefas SET status='blocked'/.test(q.sql))).toBe(true)
  })

  it('handler governado com ação terminal de sucesso → NÃO executa o bloqueio legado', async () => {
    const { pool, queries } = mockPool()
    const handler = governedHandler()
    const blocker = new SubtaskTerminalFailureBlocker(pool, undefined, handler)
    await blocker.handle({
      message: terminalMessage(), attempt: 3, reason: 'max-attempts-exceeded',
      error: new Error('MigrationJournalIntegrityError: migrations sem tag no journal'),
    })
    expect(handler.handleFailure).toHaveBeenCalledTimes(1)
    const [point, context, error] = handler.handleFailure.mock.calls[0]
    expect(point).toBe('subtask_terminal_failure')
    expect(context.subtaskId).toBe(42)
    expect(error.code).toBe('VERIFICATION_TERMINAL_FAILURE')
    // Legado suprimido: nenhum INSERT de bloqueio/substatus.
    expect(queries.some(q => /INSERT INTO bloqueios/.test(q.sql))).toBe(false)
    expect(queries.some(q => /UPDATE subtarefas/.test(q.sql))).toBe(false)
  })

  it('verificação usa point dedicado e reason dedicado', async () => {
    const { pool } = mockPool()
    const handler = governedHandler()
    const blocker = new SubtaskTerminalFailureBlocker(pool, undefined, handler)
    await blocker.handle({
      message: terminalMessage({ type: 'SUBTASK_VERIFICATION_REQUESTED' }),
      attempt: 3, reason: 'max-attempts-exceeded', error: new Error('falha terminal'),
    })
    const [point, context] = handler.handleFailure.mock.calls[0]
    expect(point).toBe('verification_terminal_failure')
    expect(context.metadata.blockReason).toBe('subtask_verification_failed')
  })

  it('handler governado sem sucesso (governed=false) → fallback legado executado', async () => {
    const { pool, queries } = mockPool()
    const handler = governedHandler({ governed: false })
    const blocker = new SubtaskTerminalFailureBlocker(pool, undefined, handler)
    await blocker.handle({
      message: terminalMessage(), attempt: 3, reason: 'max-attempts-exceeded',
      error: new Error('MigrationJournalIntegrityError: migrations sem tag no journal'),
    })
    expect(queries.some(q => /INSERT INTO bloqueios/.test(q.sql))).toBe(true)
  })

  it('handler governado que LANÇA → fallback legado executado (never breaks the pipeline)', async () => {
    const { pool, queries } = mockPool()
    const handler = { handleFailure: vi.fn().mockRejectedValue(new Error('catálogo indisponível')) } as any
    const blocker = new SubtaskTerminalFailureBlocker(pool, undefined, handler)
    await blocker.handle({
      message: terminalMessage(), attempt: 3, reason: 'max-attempts-exceeded',
      error: new Error('MigrationJournalIntegrityError: migrations sem tag no journal'),
    })
    expect(queries.some(q => /INSERT INTO bloqueios/.test(q.sql))).toBe(true)
  })
})
