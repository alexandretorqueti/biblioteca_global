// postdeploy-e7252fef-1359-high-1798669359816 (subtarefa 1):
// Limite de tentativas, backoff exponencial e estado terminal 'dead' (dead-letter)
// no RealtimeOutboxDispatcher.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  RealtimeOutboxDispatcher,
  computeOutboxBackoffMs,
} from '../src/realtime/RealtimeOutboxDispatcher.js'

interface FakeRow {
  event_id: string
  task_id: number
  source_task_id: string | null
  project_id: number
  subtask_id: number | null
  type: 'task.status.changed'
  previous_status: string | null
  status: string | null
  payload: string
  per_task_seq: number
  delivery_status: 'pending' | 'published' | 'failed' | 'dead'
  attempts: number
  last_error: string | null
  next_attempt_at: Date | null
  created_at: Date
}

function makeRow(overrides: Partial<FakeRow> = {}): FakeRow {
  return {
    event_id: overrides.event_id ?? 'evt-1',
    task_id: overrides.task_id ?? 1337,
    source_task_id: overrides.source_task_id ?? 'task-1337',
    project_id: overrides.project_id ?? 640,
    subtask_id: overrides.subtask_id ?? null,
    type: overrides.type ?? 'task.status.changed',
    previous_status: overrides.previous_status ?? 'running',
    status: overrides.status ?? 'completed',
    payload: overrides.payload ?? JSON.stringify({ previousStatus: 'running', status: 'completed' }),
    per_task_seq: overrides.per_task_seq ?? 1,
    delivery_status: overrides.delivery_status ?? 'pending',
    attempts: overrides.attempts ?? 0,
    last_error: overrides.last_error ?? null,
    next_attempt_at: overrides.next_attempt_at ?? null,
    created_at: overrides.created_at ?? new Date('2026-12-22T15:00:00.000Z'),
  }
}

function createFakePool(rows: FakeRow[]) {
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM realtime_event_outbox o')) {
      const now = params[0] instanceof Date ? params[0].getTime() : Date.now()
      const selected = rows.filter(r => {
        if (r.delivery_status !== 'pending' && r.delivery_status !== 'failed') return false
        if (r.next_attempt_at && r.next_attempt_at.getTime() > now) return false
        return true
      })
      return [selected.map(r => ({ ...r }))]
    }
    if (sql.includes("delivery_status = 'dead'")) {
      const [lastError, eventId] = params as [string, string]
      const row = rows.find(r => r.event_id === eventId)
      if (row) {
        row.delivery_status = 'dead'
        row.attempts += 1
        row.last_error = lastError
        row.next_attempt_at = null
      }
      return [{ affectedRows: row ? 1 : 0 }]
    }
    if (sql.includes("delivery_status = 'failed'")) {
      const [lastError, nextAttemptAt, eventId] = params as [string, Date, string]
      const row = rows.find(r => r.event_id === eventId)
      if (row) {
        row.delivery_status = 'failed'
        row.attempts += 1
        row.last_error = lastError
        row.next_attempt_at = nextAttemptAt
      }
      return [{ affectedRows: row ? 1 : 0 }]
    }
    if (sql.includes("delivery_status = 'published'")) {
      const [eventId] = params as [string]
      const row = rows.find(r => r.event_id === eventId)
      if (row && (row.delivery_status === 'pending' || row.delivery_status === 'failed')) {
        row.delivery_status = 'published'
        row.attempts += 1
        row.last_error = null
      }
      return [{ affectedRows: row ? 1 : 0 }]
    }
    return [[], undefined]
  })
  return { pool: { query } as never, query }
}

describe('RealtimeOutboxDispatcher — dead-letter, teto e backoff exponencial', () => {
  const originalEnv = process.env.MOTOR_OUTBOX_MAX_ATTEMPTS
  let spyConsole: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    delete process.env.MOTOR_OUTBOX_MAX_ATTEMPTS
    spyConsole = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.MOTOR_OUTBOX_MAX_ATTEMPTS
    else process.env.MOTOR_OUTBOX_MAX_ATTEMPTS = originalEnv
    spyConsole.mockRestore()
  })

  it('calcula backoff exponencial crescente com teto e sem overflow', () => {
    expect(computeOutboxBackoffMs(1, 1_000, 10_000)).toBe(1_000)
    expect(computeOutboxBackoffMs(2, 1_000, 10_000)).toBe(2_000)
    expect(computeOutboxBackoffMs(3, 1_000, 10_000)).toBe(4_000)
    expect(computeOutboxBackoffMs(4, 1_000, 10_000)).toBe(8_000)
    expect(computeOutboxBackoffMs(5, 1_000, 10_000)).toBe(10_000)
    expect(computeOutboxBackoffMs(654_298, 1_000, 300_000)).toBe(300_000)
  })

  it('respeita backoff exponencial entre retries, transiciona para dead no teto e nunca reenvia dead', async () => {
    let nowMs = 1_000_000
    const row = makeRow({ event_id: 'evt-retry', attempts: 0 })
    const { pool } = createFakePool([row])
    const publish = vi.fn(async () => {
      throw new Error('Ingresso realtime recusou evt-retry: HTTP 429')
    })

    const dispatcher = new RealtimeOutboxDispatcher(pool, {
      publish,
      maxAttempts: 3,
      retryBackoffBaseMs: 1_000,
      retryBackoffMaxMs: 30_000,
      now: () => nowMs,
    })

    // Tentativa 1: failed, next_attempt_at = now + 1000ms
    await dispatcher.flush()
    expect(publish).toHaveBeenCalledTimes(1)
    expect(row.delivery_status).toBe('failed')
    expect(row.attempts).toBe(1)
    expect(row.next_attempt_at?.getTime()).toBe(nowMs + 1_000)

    // Antes do backoff vencer: não reenvia
    nowMs += 999
    await dispatcher.flush()
    expect(publish).toHaveBeenCalledTimes(1)

    // Tentativa 2: failed, next_attempt_at = now + 2000ms
    nowMs += 1
    await dispatcher.flush()
    expect(publish).toHaveBeenCalledTimes(2)
    expect(row.delivery_status).toBe('failed')
    expect(row.attempts).toBe(2)
    expect(row.next_attempt_at?.getTime()).toBe(nowMs + 2_000)

    // Antes do 2º backoff vencer: não reenvia
    nowMs += 1_999
    await dispatcher.flush()
    expect(publish).toHaveBeenCalledTimes(2)

    // Tentativa 3 (teto = 3): transiciona para dead preservando last_error
    nowMs += 1
    await dispatcher.flush()
    expect(publish).toHaveBeenCalledTimes(3)
    expect(row.delivery_status).toBe('dead')
    expect(row.attempts).toBe(3)
    expect(row.last_error).toContain('HTTP 429')
    expect(row.next_attempt_at).toBeNull()

    // Mesmo muito depois, linha dead nunca é reenviada
    nowMs += 999_999
    await dispatcher.flush()
    expect(publish).toHaveBeenCalledTimes(3)
  })

  it('usa MOTOR_OUTBOX_MAX_ATTEMPTS do ambiente quando não passado na config', async () => {
    process.env.MOTOR_OUTBOX_MAX_ATTEMPTS = '2'
    let nowMs = 5_000
    const row = makeRow({ event_id: 'evt-env', attempts: 1, delivery_status: 'failed' })
    const { pool } = createFakePool([row])
    const publish = vi.fn(async () => {
      throw new Error('HTTP 500')
    })

    const dispatcher = new RealtimeOutboxDispatcher(pool, {
      publish,
      now: () => nowMs,
    })

    await dispatcher.flush()
    expect(row.delivery_status).toBe('dead')
    expect(row.attempts).toBe(2)
    expect(row.last_error).toBe('HTTP 500')
  })

  it('cenário real: linha com attempts > 650.000 vira dead imediatamente sem overflow', async () => {
    const row = makeRow({
      event_id: 'evt-storm',
      attempts: 654_298,
      delivery_status: 'failed',
      last_error: 'Ingresso realtime recusou evt-storm: HTTP 429',
    })
    const { pool } = createFakePool([row])
    const publish = vi.fn(async () => {
      throw new Error('Ingresso realtime recusou evt-storm: HTTP 429')
    })

    const dispatcher = new RealtimeOutboxDispatcher(pool, { publish })
    await dispatcher.flush()

    expect(publish).toHaveBeenCalledTimes(1)
    expect(row.delivery_status).toBe('dead')
    expect(row.attempts).toBe(654_299)
    expect(row.last_error).toContain('HTTP 429')
    expect(row.next_attempt_at).toBeNull()
  })

  it('nunca toca em linhas published nem dead na seleção do outbox', async () => {
    const published = makeRow({ event_id: 'evt-pub', delivery_status: 'published', attempts: 1, last_error: null })
    const dead = makeRow({ event_id: 'evt-dead', delivery_status: 'dead', attempts: 10, last_error: 'HTTP 400' })
    const { pool, query } = createFakePool([published, dead])
    const publish = vi.fn(async () => {})

    const dispatcher = new RealtimeOutboxDispatcher(pool, { publish })
    await dispatcher.flush()

    expect(publish).not.toHaveBeenCalled()
    expect(published.delivery_status).toBe('published')
    expect(dead.delivery_status).toBe('dead')
    const selectCall = query.mock.calls.find(c => String(c[0]).includes('FROM realtime_event_outbox o'))
    expect(String(selectCall?.[0])).toContain("delivery_status IN ('pending', 'failed')")
    expect(String(selectCall?.[0])).toContain('next_attempt_at IS NULL OR o.next_attempt_at <= ?')
  })
})
