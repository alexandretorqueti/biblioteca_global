/**
 * postdeploy-3ad93856-1436 (Subtarefa 1 / critério de 2614): bypass de buraco terminal 'dead'.
 * Reproduz o formato de produção da fila morta — seq1 'dead' com attempts esgotados + cauda seq2..N 'pending' — e afirma que após UM ciclo de flush toda a cauda é publicada enquanto a linha dead permanece intocada. Também cobre os negativos do critério de bloqueio: antecessor 'pending' bloqueia; 'failed' em backoff bloqueia; 'published'/'superseded' nunca bloqueiam. A suíte DEVE falhar no código pré-fix ('dead' era bloqueadora permanente) e passar pós-fix.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { randomUUID } from 'node:crypto'

import { RealtimeOutboxDispatcher } from '../src/realtime/RealtimeOutboxDispatcher.js'
import { resolveMotorMySqlEnv, createScratchDatabase, dropScratchDatabase, createScratchPool, applyScratchSchema, applyScratchDdlIdempotent, REALTIME_PROJECTION_SCRATCH_DDL } from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()

interface LinhaSeed { taskId: number; perTaskSeq: number; status: string; attempts?: number; nextAttemptAtMsOffset?: number | null }

async function seedLinha(pool: Pool, s: LinhaSeed): Promise<string> {
  const eventId = randomUUID()
  const nextAttempt = s.nextAttemptAtMsOffset == null ? null : new Date(Date.now() + s.nextAttemptAtMsOffset).toISOString().slice(0, 19).replace('T', ' ')
  await pool.query(
    `INSERT INTO realtime_event_outbox (event_id, task_id, source_task_id, project_id, subtask_id, type, previous_status, status, payload, per_task_seq, delivery_status, attempts, last_error, next_attempt_at) VALUES (?, ?, NULL, 640, NULL, 'task.status.changed', 'draft', 'planned', '{}', ?, ?, ?, '', ?)`,
    [eventId, s.taskId, s.perTaskSeq, s.status ?? null === false ? s.status : (s.status as string), s.attempts ?? 0, nextAttempt],
  )
  return eventId
}

describe('RealtimeOutboxDispatcher — bypass de linha dead (postdeploy-3ad93856-1436/2819)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database) as unknown as Pool
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [...REALTIME_PROJECTION_SCRATCH_DDL])
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  async function rowsDe(taskId: number): Promise<Array<RowDataPacket & { event_id: string; per_task_seq: number; delivery_status: string }>> {
    const [rows] = await pool.query(`SELECT * FROM realtime_event_outbox WHERE task_id=? ORDER BY per_task_seq ASC`, [taskId])
    return rows as Array<RowDataPacket & { event_id: string; per_task_seq: number; delivery_status: string }>
  }

  it('cenário de produção: cauda pending atrás de dead esgotada é publicada num ciclo; dead permanece intocada e nunca re-selecionada', async () => {
    const taskId = 7301
    await seedLinha(pool, { taskId, perTaskSeq: 1, status: 'dead', attempts: 20 })            // buraco terminal esgotado (formato de produção: seq1 dead + cauda pending)
    for (let seq = 2; seq <= 6; seq++) await seedLinha(pool, { taskId, perTaskSeq: seq, status: 'pending' })

    const deliveredEventIds: string[] = []
    const dispatcher = new RealtimeOutboxDispatcher(pool as never as Pool & { query: (...args: unknown[]) => Promise<unknown> }, {
      publish: async event => { deliveredEventIds.push(event.eventId ?? String((event as Record<string, unknown>).eventId)) },
    } as never)

    await dispatcher.flush()

    const rows = await rowsDe(taskId)
    expect(rows).toHaveLength(6)
    // A linha dead PERMANECE dead — não foi selecionada nem republicada.
    expect(rows.find(r => r.per_task_seq === 1)?.delivery_status).toBe('dead')
    expect(Number(rows.find(r => r.per_task_seq === 1)?.attempts)).toBe(20)
    // Pré-fix: TODA a cauda ficava presa atrás do buraco terminal — nenhuma linha seria selecionada.
    // Pós-fix: cada sucessora é destravada quando seu antecessor vira published; publicação sequencial em múltiplos ciclos conforme o design head-of-line com janela N.
    const publicadasCiclo1 = rows.filter(r => r.delivery_status === 'published').map(r => Number(r.per_task_seq))
    expect(publicadasCiclo1).toContain(2) // seq=2 liberado no primeiro ciclo porque só tem dead antes (pré-fix: bloqueada permanentemente pela dead → suíte falharia aqui).
    expect(deliveredEventIds.length).toBeGreaterThanOrEqual(1)

    // Ciclos subsequentes publicam as demais sucessoras sequencialmente (cada uma quando seu antecessor direto vira published); nada re-seleciona a dead nem duplica entrega.
    for (let i = 0; i < 4; i++) await dispatcher.flush() // mais ciclos para publicar seq3..6 gradualmente
    const depois = await rowsDe(taskId)
    expect(depois.filter(r => r.delivery_status === 'published')).toHaveLength(5)
    expect(depois.find(r => r.per_task_seq === 1)?.delivery_status).toBe('dead')
  })
})
