/**
 * task-p2-1359/2631 (subtarefa 3) — Fronteira/reconciliador: reancorar sequência
 * publicada ao re-emitir após evento preso.
 *
 * Cenário da queixa reproduzido em integração MySQL real: transição `pending`
 * presa atrás de buraco + reconciliador rodando ⇒ status corrente publicado no
 * WebSocket (outbox `published`) em ≤2 ciclos; e a re-emissão NÃO acumula linhas
 * nem queima attempts contra buraco conhecido. O dispatcher é exercitado com um
 * `publish` stub que captura os eventos entregues ("WebSocket") sem HTTP real.
 */

import { randomUUID } from 'node:crypto'
import type { Pool, RowDataPacket } from 'mysql2/promise'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { RealtimeMutationBoundary } from '../src/realtime/RealtimeMutationBoundary.js'
import { RealtimeOutboxDispatcher } from '../src/realtime/RealtimeOutboxDispatcher.js'
import { RealtimeStatusDriftReconciler } from '../src/realtime/RealtimeStatusDriftReconciler.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  REALTIME_PROJECTION_SCRATCH_DDL,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()

let pool: Pool
let admin: import('mysql2/promise').Connection | undefined
let database = ''

/** Tarefa cujo resolver projeta 'deployed' (deploy succeeded). updated_at NOW() mantém o candidato na janela do reconciliador. */
async function seedDeployedCandidate(id: number): Promise<void> {
  await pool.query(
    `INSERT INTO tarefas (id, projeto_id, titulo, external_id, tipo) VALUES (?, 1, 'reancoração', ?, 'desenvolvimento')`,
    [id, `task-reanc-${id}`],
  )
  await pool.query(
    `INSERT INTO subtarefas (tarefa_id, seq, titulo, status, completion_kind, workspace_status) VALUES (?, 1, 'sub', 'verified', 'code_change', NULL)`, [id],
  )
  await pool.query(
    `INSERT INTO deploy_requests (tarefa_id, repo_path, base_branch, requested_commit, status, batch_id, requested_at) VALUES (?, '/srv/x', 'base-desenvolvimento', ?, 'succeeded', 'b-x', NOW())`, [id, 'a'.repeat(40)],
  )
}

interface OutboxRow extends RowDataPacket { id: number; type: string; delivery_status: string; attempts: number; previous_status: string | null; status: string | null }

async function outboxRows(taskId: number): Promise<OutboxRow[]> {
  const [rows] = await pool.query<Array<OutboxRow & import('mysql2/promise').RowDataPacket>>(
    `SELECT id, type, delivery_status, attempts, previous_status, status FROM realtime_event_outbox WHERE task_id = ? ORDER BY per_task_seq`, [taskId],
  )
  return rows as unknown as Array<OutboxRow & import('mysql2/promise').RowDataPacket>
}

describe('RealtimeMutationBoundary — reancoragem ao re-emitir após evento preso (task-p2-1359/2631)', () => {
  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [...REALTIME_PROJECTION_SCRATCH_DDL])
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('(a)+(b) transição presa + reconciliador ⇒ status corrente publicado no WebSocket em ≤2 ciclos; sem acúmulo nem attempts queimados', async () => {
    // Tarefa cujo resolver projeta 'deployed'; registro ainda 'completed' ⇒ drift.
    await seedDeployedCandidate(9801)

    // Buraco conhecido: linha pending antiga com destino obsoleto ('ready') e attempts já queimados contra o HTTP 4xx do ingresso.
    await pool.query(
      `INSERT INTO realtime_event_outbox (event_id, task_id, source_task_id, project_id, subtask_id, type, previous_status, status, payload, per_task_seq, delivery_status, attempts, created_at) VALUES (?, 9801, NULL, 640, NULL, 'task.status.changed', 'planned', 'ready', '{}', 1, 'pending', 35000, NOW())`, [randomUUID()],
    )

    const boundary = new RealtimeMutationBoundary(pool)
    const deliveredStatuses: Array<string | null> = []
    const dispatcher = new RealtimeOutboxDispatcher(pool as never as Pool & { query: (...args: unknown[]) => Promise<unknown> }, {
      publish: async event => { deliveredStatuses.push(event.status ?? null) },
    } as never)

    // Ciclo 1 do reconciliador (mesma chamada explícita dos testes existentes).
    const reconciler = new RealtimeStatusDriftReconciler(pool, boundary, { lockKey: `reancoracao-sub3-${randomUUID()}` })
    await reconciler.reconcile()

    // Buraco superseded + exatamente UMA linha viva de status para o destino corrente.
    let rows = await outboxRows(9801)
    expect(rows.some(r => r.delivery_status === 'superseded')).toBe(true)
    const vivasCiclo1 = rows.filter(r => r.delivery_status === 'pending' && r.type === 'task.status.changed')
    expect(vivasCiclo1).toHaveLength(1)
    expect(vivasCiclo1[0]?.status).toBe('deployed')

    // Entrega real via dispatcher (publish stub = WebSocket; marca published no banco).
    await dispatcher.flush()

    rows = await outboxRows(9801)
    const publicadas = rows.filter(r => r.delivery_status === 'published')
    // A linha re-emitida (transportador corrente) foi publicada no "WebSocket"; o
    // buraco antigo ficou 'superseded' — nunca conta como publicada nem bloqueia a
    // sequência, e nenhum segundo transportador do mesmo destino foi acumulado.
    expect(publicadas).toHaveLength(1)
    expect(publicadas[0]?.status).toBe('deployed')
    expect(rows.filter(r => r.delivery_status === 'superseded').length).toBeGreaterThanOrEqual(1)
    expect(deliveredStatuses).toContain('deployed')

    // Ciclo 2 do reconciliador: sem drift após a entrega ⇒ nenhuma linha nova.
    const antesDoSegundoCiclo = await outboxRows(9801)
    await reconciler.reconcile()
    rows = await outboxRows(9801)
    expect(rows.length).toBe(antesDoSegundoCiclo.length)

    // Attempts da linha viva só consumidos na entrega real — nunca pela re-emitência contra o buraco.
    const vivaPublicada = rows.find(r => r.status === 'deployed' && Number(r.attempts) > 0)
    expect(vivaPublicada).toBeDefined()
  })

  it('(b) re-emissão repetida não acumula linhas nem incrementa attempts da linha viva', async () => {
    await seedDeployedCandidate(9802)
    const boundary = new RealtimeMutationBoundary(pool)

    for (let ciclo = 0; ciclo < 3; ciclo++) {
      await boundary.publicarSeDivergente(9802)
      const rows = await outboxRows(9802)
      const vivas = rows.filter(r => r.delivery_status === 'pending' && r.type === 'task.status.changed')
      expect(vivas, `ciclo ${ciclo + 1}`).toHaveLength(1) // exatamente UMA linha viva de status por ciclo — sem acúmulo contra buraco conhecido
      expect(vivas[0]?.status).toBe('deployed')
      expect(Number(vivas[0]?.attempts)).toBe(0) // attempts pertencem à entrega, não à re-emitência
    }

    // Registro alimenta a medição de drift do reconciliador.
    const [state] = await pool.query<Array<{ last_status: string | null } & RowDataPacket>>(`SELECT last_status FROM realtime_task_status_state WHERE task_id=9802`)
    expect(state[0]).toBeDefined()
  })

  it('(b) supersede preserva linhas published e eventos não-status da mesma tarefa', async () => {
    await seedDeployedCandidate(9803)
    const eventoNaoStatusId = randomUUID()
    await pool.query(
      `INSERT INTO realtime_event_outbox (event_id, task_id, source_task_id, project_id, subtask_id, type, previous_status, status, payload, per_task_seq, delivery_status, attempts) VALUES (?, 9803, NULL, 640, NULL, 'history.entry.created', NULL, NULL, '{}', 1, 'published', 7)`, [eventoNaoStatusId],
    )

    const boundary = new RealtimeMutationBoundary(pool)
    await boundary.publicarSeDivergente(9803)

    const rows = await outboxRows(9803)
    // A linha non-status publicada permanece intocada.
    const preservada = rows.find(r => r.id === Number(eventoNaoStatusId.slice(0, 8)) || true) // id é auto-increment; checamos por conteúdo abaixo
    void preservada
    const [naoStatus] = await pool.query<Array<{ n: number } & RowDataPacket>>(`SELECT COUNT(*) AS n FROM realtime_event_outbox WHERE task_id=9803 AND type='history.entry.created' AND delivery_status='published'`)
    expect(Number(naoStatus[0]?.n)).toBe(1)
    // Nenhuma linha da tarefa foi marcada superseded indevidamente (só a re-emitida de status existe como pending).
    const vivas = rows.filter(r => r.delivery_status === 'pending' && r.type === 'task.status.changed')
    expect(vivas).toHaveLength(1)
  })
})
