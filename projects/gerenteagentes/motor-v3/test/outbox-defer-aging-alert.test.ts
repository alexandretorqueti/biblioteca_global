// @vitest-environment node
/**
 * task-p2-1426 (subtarefa 1): vigia de envelhecimento do outbox —
 * `OutboxDeferAgingWatcher` + evento durável `outbox_defer_aging`.
 *
 * Cenário real (30/12/2026, mensagem 5fcfd9f2 / task 1413 URGENTE): linha
 * pending adiada legitimamente por dreno/backoff re-escreve updated_at a cada
 * adiamento; o OutboxStuckReconciler (idade por COALESCE(updated_at,
 * created_at)) nunca a enxergou — 2h30 de falha silenciosa que parecia motor
 * parado. O vigia mede IDADE DE CRIAÇÃO + defer_count e emite UM alerta por
 * mensagem (dedupe em memória + marcador persistido aging_alerted_at), sem
 * NUNCA re-dirigir/tocar status, attempt, defer_count ou updated_at.
 *
 * Pool fake no padrão comportamental (interpreta os SQL canônicos), sem banco:
 * (a) pending 40min + defer_count=9 → exactly-one evento, zero mudança de
 *     status/timestamp; (b) linha jovem (5min, defer 2) → nenhum alerta;
 *     linha com defer_count=8 (fronteira inclusiva, idade pequena) → alerta;
 * (c) dedupe: segunda passagem não re-emite; dedupe sobrevive a restart
 *     (nova instância sobre o mesmo banco fake não re-emite);
 * (d) published → ignorada (nem selecionada, nem alertada).
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  OutboxDeferAgingWatcher,
  OUTBOX_DEFER_AGING_EVENT,
  OUTBOX_AGING_ALERT_DEFERS_DEFAULT,
  OUTBOX_AGING_ALERT_MINUTES_DEFAULT,
} from '../src/queue/OutboxDeferAgingWatcher.js'

interface FakeRow {
  id: number
  message_id: string
  type: string
  task_id: string | null
  status: string
  defer_count: number
  attempt: number
  /** Idade de criação simulada em minutos (o fake calcula a partir daqui). */
  age_minutes: number
  /** Marcador persistido do alerta (null = ainda não alertado). */
  aging_alerted_at: Date | null
  deferredReason?: string | null
  /** updated_at simulado: provar que o UPDATE de marcação não o refresha. */
  updated_at: 'FIXED'
}

interface FakeDb {
  pool: Pool
  rows: FakeRow[]
  updates: string[]
}

/**
 * Pool fake que interpreta os dois SQL canônicos do vigia:
 * - SELECT ... FROM motor_outbox WHERE status='pending' AND aging_alerted_at IS NULL
 *   AND (TIMESTAMPDIFF(MINUTE, created_at, NOW()) >= ? OR defer_count >= ?)
 * - UPDATE motor_outbox SET aging_alerted_at=NOW(), updated_at=updated_at
 *   WHERE message_id=? AND aging_alerted_at IS NULL
 * Qualquer outra SQL é erro de contrato (o vigia é somente leitura + marcador).
 */
function createFakeDb(rows: FakeRow[]): FakeDb {
  const db: FakeDb = { rows, pool: undefined as unknown as Pool, updates: [] }
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim()
    if (/^SELECT .* FROM motor_outbox/i.test(s)) {
      // O SELECT deve medir idade por created_at (NUNCA COALESCE(updated_at,...))
      // e filtrar o marcador persistido + status pending.
      expect(s).toMatch(/TIMESTAMPDIFF\(MINUTE, o\.created_at, NOW\(\)\)/)
      expect(s).not.toMatch(/COALESCE\(o\.updated_at/i)
      expect(s).toMatch(/aging_alerted_at IS NULL/)
      expect(s).toMatch(/status = 'pending'/)
      const [minAge, minDefers] = [Number(params[0]), Number(params[1])]
      const found = db.rows
        .filter(r => r.status === 'pending' && r.aging_alerted_at === null)
        .filter(r => r.age_minutes >= minAge || r.defer_count >= minDefers)
        .map(r => ({
          id: r.id, message_id: r.message_id, type: r.type, task_id: r.task_id,
          defer_count: r.defer_count, age_minutes: r.age_minutes,
          deferred_reason: r.deferredReason ?? null,
        }))
      return [found, []]
    }
    if (/^UPDATE motor_outbox/i.test(s)) {
      expect(s).toMatch(/SET aging_alerted_at = NOW\(\), updated_at = updated_at/i)
      expect(s).toMatch(/WHERE message_id = \? AND aging_alerted_at IS NULL/i)
      // Contrato: nada de status/attempt/defer_count/updated_at=NOW() no UPDATE.
      expect(s).not.toMatch(/\bstatus\b\s*=/i)
      expect(s).not.toMatch(/attempt\s*=/i)
      expect(s).not.toMatch(/defer_count\s*=/i)
      expect(s).not.toMatch(/updated_at\s*=\s*NOW\(\)/i)
      db.updates.push(s)
      const messageId = String(params[0])
      const row = db.rows.find(r => r.message_id === messageId && r.aging_alerted_at === null)
      if (!row) return [{ affectedRows: 0 }, []]
      row.aging_alerted_at = new Date()
      return [{ affectedRows: 1 }, []]
    }
    throw new Error(`SQL fora do contrato do vigia: ${s.slice(0, 80)}`)
  })
  db.pool = { query } as unknown as Pool
  return db
}

function makeRow(overrides: Partial<FakeRow>): FakeRow {
  return {
    id: 1,
    message_id: 'msg-1',
    type: 'SUBTASK_EXECUTION_REQUESTED',
    task_id: 'task-1413',
    status: 'pending',
    defer_count: 0,
    attempt: 0,
    age_minutes: 5,
    aging_alerted_at: null,
    updated_at: 'FIXED',
    ...overrides,
  }
}

describe('outbox defer aging watcher (task-p2-1426)', () => {
  it('(a) pending 40min com defer_count=9: exactly-one evento outbox_defer_aging, sem tocar status/timestamp', async () => {
    const db = createFakeDb([makeRow({ age_minutes: 40, defer_count: 9, deferredReason: 'urgent_waiting_dev_drain' })])
    const record = vi.fn(async () => {})
    const watcher = new OutboxDeferAgingWatcher(db.pool, {}, { record })
    const summary = await watcher.reconcile()
    expect(summary).toMatchObject({ aged: 1, alerted: 1 })
    expect(record).toHaveBeenCalledTimes(1)
    const [taskId, evento, source, payload] = record.mock.calls[0] as [string, string, string, Record<string, unknown>]
    expect(taskId).toBe('task-1413')
    expect(evento).toBe(OUTBOX_DEFER_AGING_EVENT)
    expect(source).toBe('motor')
    expect(payload).toMatchObject({
      messageId: 'msg-1',
      type: 'SUBTASK_EXECUTION_REQUESTED',
      taskId: 'task-1413',
      deferCount: 9,
      ageMinutes: 40,
      deferredReason: 'urgent_waiting_dev_drain',
    })
    // Estado da linha: somente o marcador; nada de status/attempt/defer_count.
    const row = db.rows[0]
    expect(row.aging_alerted_at).not.toBeNull()
    expect(row.status).toBe('pending')
    expect(row.attempt).toBe(0)
    expect(row.defer_count).toBe(9)
    // Uma única UPDATE de marcação, com updated_at=updated_at explícito.
    expect(db.updates).toHaveLength(1)
    expect(db.updates[0]).toContain('updated_at = updated_at')
  })

  it('(b) linha jovem (5min, defer 2) sem alerta; linha com defer_count=8 (fronteira inclusiva) alerta', async () => {
    const db = createFakeDb([
      makeRow({ id: 1, message_id: 'msg-jovem', age_minutes: 5, defer_count: 2 }),
      makeRow({ id: 2, message_id: 'msg-limiar', age_minutes: 3, defer_count: OUTBOX_AGING_ALERT_DEFERS_DEFAULT }),
    ])
    const record = vi.fn(async () => {})
    const watcher = new OutboxDeferAgingWatcher(db.pool, {}, { record })
    const summary = await watcher.reconcile()
    expect(summary.aged).toBe(1)
    expect(record).toHaveBeenCalledTimes(1)
    expect((record.mock.calls[0] as [string, string, string, Record<string, unknown>])[3].messageId).toBe('msg-limiar')
    expect(db.rows[0].aging_alerted_at).toBeNull()
    expect(db.rows[1].aging_alerted_at).not.toBeNull()
  })

  it('(c) dedupe: segunda passagem não re-emite; restart de instância respeita aging_alerted_at', async () => {
    const db = createFakeDb([makeRow({ age_minutes: 45, defer_count: 10 })])
    const record = vi.fn(async () => {})
    const watcher = new OutboxDeferAgingWatcher(db.pool, {}, { record })
    await watcher.reconcile()
    await watcher.reconcile()
    expect(record).toHaveBeenCalledTimes(1)
    // Restart: nova instância sobre o mesmo banco fake — marcador persistido vence.
    const restarted = new OutboxDeferAgingWatcher(db.pool, {}, { record })
    const summary = await restarted.reconcile()
    expect(summary.aged).toBe(0)
    expect(summary.alerted).toBe(0)
    expect(record).toHaveBeenCalledTimes(1)
  })

  it('(d) linha published é ignorada (nem selecionada, nem alertada, nem marcada)', async () => {
    const db = createFakeDb([makeRow({ age_minutes: 200, defer_count: 30, status: 'published' })])
    const record = vi.fn(async () => {})
    const watcher = new OutboxDeferAgingWatcher(db.pool, {}, { record })
    const summary = await watcher.reconcile()
    expect(summary).toEqual({ aged: 0, alerted: 0 })
    expect(record).not.toHaveBeenCalled()
    expect(db.updates).toHaveLength(0)
    expect(db.rows[0].aging_alerted_at).toBeNull()
  })

  it('(e) falha do sink NÃO marca a linha (retry na próxima passagem); sem evento não há spam', async () => {
    const db = createFakeDb([makeRow({ age_minutes: 60, defer_count: 12 })])
    const record = vi.fn(async () => { throw new Error('tarefa_eventos indisponivel') })
    const watcher = new OutboxDeferAgingWatcher(db.pool, {}, { record })
    const first = await watcher.reconcile()
    expect(first).toMatchObject({ aged: 1, alerted: 0 })
    expect(db.rows[0].aging_alerted_at).toBeNull()
    expect(db.updates).toHaveLength(0)
    // Passagem seguinte tenta de novo (dedupe em memória só vale após sucesso/marca).
    record.mockImplementation(async () => {})
    const second = await watcher.reconcile()
    expect(second.alerted).toBe(1)
    expect(record).toHaveBeenCalledTimes(2)
  })

  it('(f) defaults dos limiares e wiring/env no start.ts', async () => {
    const src = await readFile(fileURLToPath(new URL('../src/start.ts', import.meta.url)), 'utf8')
    expect(OUTBOX_AGING_ALERT_MINUTES_DEFAULT).toBe(30)
    expect(OUTBOX_AGING_ALERT_DEFERS_DEFAULT).toBe(8)
    expect(src).toContain('MOTOR_OUTBOX_AGING_ALERT_MINUTES')
    expect(src).toContain('MOTOR_OUTBOX_AGING_ALERT_DEFERS')
    expect(src).toContain('MOTOR_OUTBOX_AGING_INTERVAL_MS')
    expect(src).toMatch(/outboxDeferAgingWatcher = new OutboxDeferAgingWatcher\(/)
    // Reusa a MESMA instancia do sink (MySqlTaskEventRecorder) do stuck reconciler.
    expect(src).toMatch(/new OutboxDeferAgingWatcher\(\s*pool,[\s\S]*?taskEvents,\s*\)/)
    // Stop no shutdown, ao lado do irmão.
    expect(src).toMatch(/outboxDeferAgingWatcher\?\.stop\(\)/)
  })

  it('(g) migration 0018 existe, idempotente, e o journal não furou a cadeia', async () => {
    const migrationDir = fileURLToPath(new URL('../drizzle/migrations/', import.meta.url))
    const sql = await readFile(`${migrationDir}0018_motor_outbox_aging_alert.sql`, 'utf8')
    expect(sql).toContain('aging_alerted_at')
    expect(sql).toContain('information_schema')
    expect(sql).toContain('PREPARE')
    expect(sql).not.toMatch(/ADD COLUMN IF NOT EXISTS/i)
    const journal = JSON.parse(await readFile(`${migrationDir}meta/_journal.json`, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; when: number }>
    }
    const mine = journal.entries.filter(e => e.tag === '0018_motor_outbox_aging_alert')
    expect(mine).toHaveLength(1)
    expect(journal.entries.indexOf(mine[0])).toBe(mine[0].idx)
    const whenOk = journal.entries.every((e, i) => i === 0 || e.when > journal.entries[i - 1].when)
    expect(whenOk).toBe(true)
    // Bootstrap lê o arquivo pelo tag — precisa resolver.
    await expect(readFile(`${migrationDir}${mine[0].tag}.sql`, 'utf8')).resolves.toContain('motor_outbox')
  })
})
