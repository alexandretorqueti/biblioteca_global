// postdeploy-e7252fef-1359-high-1798669359816 (subtarefa 2):
// Seleção sem head-of-line blocking: linhas terminais ('dead' ou 'failed' com attempts >= maxAttempts)
// não bloqueiam eventos subsequentes da mesma tarefa; linhas vivas ('pending' ou 'failed' abaixo do teto)
// continuam bloqueando para preservar a ordem por per_task_seq.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RealtimeOutboxDispatcher } from '../src/realtime/RealtimeOutboxDispatcher.js'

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
    task_id: overrides.task_id ?? 1409,
    source_task_id: overrides.source_task_id ?? 'task-1409',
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
    created_at: overrides.created_at ?? new Date('2026-12-30T02:36:00.000Z'),
  }
}

/** Simula exatamente a cláusula WHERE + NOT EXISTS + ORDER BY do RealtimeOutboxDispatcher. */
function createAntiJoinFakePool(rows: FakeRow[]) {
  const selectCalls: Array<{ sql: string; params: unknown[] }> = []
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM realtime_event_outbox o')) {
      selectCalls.push({ sql, params })
      const now = params[0] instanceof Date ? params[0].getTime() : Date.now()
      const maxAttempts = typeof params[1] === 'number' ? params[1] : Number.POSITIVE_INFINITY
      const selected = rows
        .filter(o => {
          if (o.delivery_status !== 'pending' && o.delivery_status !== 'failed') return false
          if (o.next_attempt_at && o.next_attempt_at.getTime() > now) return false
          if (o.task_id !== 0) {
            const hasBlockingEarlier = rows.some(
              earlier =>
                earlier.task_id === o.task_id &&
                earlier.per_task_seq < o.per_task_seq &&
                (earlier.delivery_status === 'pending' ||
                  (earlier.delivery_status === 'failed' && earlier.attempts < maxAttempts)),
            )
            if (hasBlockingEarlier) return false
          }
          return true
        })
        .sort((a, b) => a.task_id - b.task_id || a.per_task_seq - b.per_task_seq)
      return [selected.map(r => ({ ...r }))]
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
  return { pool: { query } as never, query, selectCalls }
}

describe('RealtimeOutboxDispatcher — seleção sem head-of-line blocking', () => {
  const originalEnv = process.env.MOTOR_OUTBOX_MAX_ATTEMPTS

  beforeEach(() => {
    delete process.env.MOTOR_OUTBOX_MAX_ATTEMPTS
  })

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.MOTOR_OUTBOX_MAX_ATTEMPTS
    else process.env.MOTOR_OUTBOX_MAX_ATTEMPTS = originalEnv
  })

  it('usa anti-join que ignora linhas terminais, preserva ORDER BY e passa maxAttempts', async () => {
    const { pool, selectCalls } = createAntiJoinFakePool([])
    const dispatcher = new RealtimeOutboxDispatcher(pool, {
      publish: async () => {},
      maxAttempts: 7,
    })

    await dispatcher.flush()

    expect(selectCalls).toHaveLength(1)
    const { sql, params } = selectCalls[0]!
    expect(sql).not.toContain("earlier.delivery_status <> 'published'")
    expect(sql).toContain("earlier.delivery_status = 'pending'")
    expect(sql).toContain("earlier.delivery_status = 'failed' AND earlier.attempts < ?")
    expect(sql).toContain('ORDER BY o.task_id ASC, o.per_task_seq ASC')
    expect(params[1]).toBe(7)
  })

  it('linha dead anterior não bloqueia entrega do evento posterior completed→deployed da task 1409', async () => {
    const rows: FakeRow[] = [
      makeRow({
        event_id: 'evt-1409-dead',
        task_id: 1409,
        per_task_seq: 1,
        delivery_status: 'dead',
        attempts: 10,
        last_error: 'Ingresso realtime recusou: HTTP 429',
      }),
      makeRow({
        event_id: 'evt-1409-deployed',
        task_id: 1409,
        per_task_seq: 2,
        previous_status: 'completed',
        status: 'deployed',
        payload: JSON.stringify({ previousStatus: 'completed', status: 'deployed' }),
        delivery_status: 'pending',
        attempts: 0,
      }),
    ]
    const { pool } = createAntiJoinFakePool(rows)
    const publishedIds: string[] = []
    const dispatcher = new RealtimeOutboxDispatcher(pool, {
      maxAttempts: 10,
      publish: async (event) => {
        publishedIds.push(event.eventId)
      },
    })

    await dispatcher.flush()

    expect(publishedIds).toEqual(['evt-1409-deployed'])
    expect(rows[0]!.delivery_status).toBe('dead')
    expect(rows[1]!.delivery_status).toBe('published')
  })

  it('linha failed viva (attempts < maxAttempts) continua bloqueando evento posterior da mesma tarefa', async () => {
    const now = Date.parse('2027-01-01T08:00:00.000Z')
    const rows: FakeRow[] = [
      makeRow({
        event_id: 'evt-1409-failed-live',
        task_id: 1409,
        per_task_seq: 1,
        delivery_status: 'failed',
        attempts: 3,
        next_attempt_at: new Date(now + 60_000), // em backoff: ainda viva, mas não elegível neste ciclo
      }),
      makeRow({
        event_id: 'evt-1409-deployed',
        task_id: 1409,
        per_task_seq: 2,
        previous_status: 'completed',
        status: 'deployed',
        delivery_status: 'pending',
        attempts: 0,
      }),
    ]
    const { pool } = createAntiJoinFakePool(rows)
    const publish = vi.fn(async () => {})
    const dispatcher = new RealtimeOutboxDispatcher(pool, {
      maxAttempts: 10,
      now: () => now,
      publish,
    })

    await dispatcher.flush()

    expect(publish).not.toHaveBeenCalled()
    expect(rows[0]!.delivery_status).toBe('failed')
    expect(rows[1]!.delivery_status).toBe('pending')
  })

  it('linha failed já no teto (attempts >= MOTOR_OUTBOX_MAX_ATTEMPTS) não bloqueia evento posterior', async () => {
    process.env.MOTOR_OUTBOX_MAX_ATTEMPTS = '5'
    const rows: FakeRow[] = [
      makeRow({
        event_id: 'evt-1415-failed-exhausted',
        task_id: 1415,
        per_task_seq: 1,
        delivery_status: 'failed',
        attempts: 5,
        next_attempt_at: new Date('2099-01-01T00:00:00.000Z'),
      }),
      makeRow({
        event_id: 'evt-1415-next',
        task_id: 1415,
        per_task_seq: 2,
        previous_status: 'completed',
        status: 'deployed',
        delivery_status: 'pending',
        attempts: 0,
      }),
    ]
    const { pool, selectCalls } = createAntiJoinFakePool(rows)
    const publishedIds: string[] = []
    const dispatcher = new RealtimeOutboxDispatcher(pool, {
      publish: async (event) => {
        publishedIds.push(event.eventId)
      },
    })

    await dispatcher.flush()

    expect(selectCalls[0]!.params[1]).toBe(5)
    expect(publishedIds).toEqual(['evt-1415-next'])
    expect(rows[1]!.delivery_status).toBe('published')
  })
})
