// @vitest-environment node
/**
 * Regressão — sink MySqlEventLogger (auditoria D8, 13/12/2026) e roteador
 * governado de setup (D6). Cobre: append-only em motor_event_log, buffering
 * por lote, never-throws, adapter LogSink e o no-op/best-effort do
 * GovernedSetupRouter.
 */
import { describe, expect, it, vi } from 'vitest'
import { EventLogger, type LogEntry } from '../src/bus/EventLogger.js'
import { MessageBus } from '../src/bus/MessageBus.js'
import { MySqlEventLogger, createMySqlEventLoggerSink } from '../src/bus/MySqlEventLogger.js'
import { routeSetupGovernedEvent } from '../src/setup/GovernedSetupRouter.js'

function entry(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    direction: 'event',
    messageType: 'TASK_BLOCKED',
    tarefaId: 'task-p2-1043',
    subtarefaId: 1403,
    model: 'qwen4-35b-a3b',
    generation: 1,
    correlationId: 'corr-1',
    payload: { blockReason: 'subtask_terminal_failure' },
    createdAt: new Date('2026-12-13T12:00:00Z'),
    ...overrides,
  }
}

describe('MySqlEventLogger (D8)', () => {
  it('persiste entradas em motor_event_log (append-only) ao atingir o lote', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      query: vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
        queries.push({ sql, params: params ?? [] })
        return [{ affectedRows: 1 }]
      }),
    }
    const logger = new MySqlEventLogger({ pool, batchSize: 2 })
    await logger.append(entry())
    expect(queries.length).toBe(0) // ainda no buffer
    await logger.append(entry({ messageType: 'TASK_UNBLOCKED' }))
    expect(queries.length).toBe(1) // flush no segundo
    expect(queries[0].sql).toContain('INSERT INTO motor_event_log')
    expect(queries[0].params).toHaveLength(18) // 2 entradas × 9 colunas
    expect(logger.stats().flushed).toBe(2)
    await logger.close()
  })

  it('never-throws: falha de DB vira warning e stats.failed', async () => {
    const pool = { query: vi.fn().mockRejectedValue(new Error('DB connection lost')) }
    const logger = new MySqlEventLogger({ pool, batchSize: 1 })
    await expect(logger.append(entry())).resolves.toBeUndefined()
    expect(logger.stats().failed).toBe(1)
    expect(logger.stats().buffered).toBe(0)
  })

  it('flush periódico grava o que ficou no buffer', async () => {
    vi.useFakeTimers()
    try {
      const queries: Array<{ sql: string; params: unknown[] }> = []
      const pool = {
        query: vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
          queries.push({ sql, params: params ?? [] })
          return [{ affectedRows: 1 }]
        }),
      }
      const logger = new MySqlEventLogger({ pool, batchSize: 100, flushIntervalMs: 1000 })
      await logger.append(entry())
      expect(queries.length).toBe(0)
      await vi.advanceTimersByTimeAsync(1000)
      expect(queries.length).toBe(1)
      await logger.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('createMySqlEventLoggerSink devolve adapter LogSink plugável no EventLogger', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      query: vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
        queries.push({ sql, params: params ?? [] })
        return [{ affectedRows: 1 }]
      }),
    }
    const bus = new MessageBus()
    const logger = new EventLogger([])
    logger.addSink(createMySqlEventLoggerSink(pool, { batchSize: 1 }))
    bus.use(logger)
    await bus.send({
      messageId: 'm1', type: 'TEST_EVENT', taskId: 'task-1', subtaskId: 2,
      payload: {}, timestamp: Date.now(), attempt: 1,
    } as any)
    expect(queries.some(q => q.sql.includes('INSERT INTO motor_event_log'))).toBe(true)
  })
})

describe('GovernedSetupRouter (D6)', () => {
  it('sem handler → no-op silencioso', async () => {
    await expect(routeSetupGovernedEvent(undefined, 'setup_gate_recovered', {
      taskId: 'setup-x', reason: 'r',
    })).resolves.toBeUndefined()
  })

  it('roteia o evento pelo handler com point/code canônicos', async () => {
    const handleFailure = vi.fn().mockResolvedValue({ governed: true, action: { success: true } })
    await routeSetupGovernedEvent({ handleFailure } as any, 'setup_blocked', {
      taskId: 'setup-x', databaseTaskId: 42, slug: 'x', reason: 'estagnado',
      metadata: { status: 'blocked' },
    })
    expect(handleFailure).toHaveBeenCalledTimes(1)
    const [point, context, error] = handleFailure.mock.calls[0]
    expect(point).toBe('setup_blocked')
    expect(context.taskId).toBe('setup-x')
    expect(context.metadata.cause).toBe('estagnado')
    expect(context.metadata.status).toBe('blocked')
    expect(error).toEqual({ code: 'setup_blocked', message: 'estagnado' })
  })

  it('never-throws: falha do handler vira warning, jamais propaga', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handleFailure = vi.fn().mockRejectedValue(new Error('catálogo indisponível'))
    await expect(routeSetupGovernedEvent({ handleFailure } as any, 'setup_reconciled', {
      taskId: 'setup-x', reason: 'r',
    })).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
