// @vitest-environment node
// task-p2-1359/2396 (subtarefa 4) — RealtimeStatusDriftReconciler em MySQL REAL
// (scratch, nunca a base do motor).
//
// Critérios de aceite provados aqui:
// - (a) tarefa concluída por UPDATE SQL direto (o caminho do trigger
//   trg_subtarefas_completion_net, que grava task_runtime_facts sem passar
//   pela fronteira) recebe `task.status.changed` no outbox em até 2 ciclos do
//   reconciliador, SEM duplicata;
// - (b) `motor_fix` sai do mapa (evento para o status real) quando o lease
//   monitor expira — sem reload;
// - (c) o reconciliador nunca emite quando o status publicado == derivado e
//   ciclos sem drift não gravam linha alguma (outbox e registro intactos);
// - (d) a fronteira alimenta o registro em TODA emissão canônica (executar →
//   realtime_task_status_state atualizado no mesmo commit) e o reconciliador
//   não re-emite o que a fronteira já publicou;
// - (e) espera de recurso com retryAt vencido é varrida (status dependente de
//   tempo, nível de fato persistido);
// - (f) single-instance: com o GET_LOCK da varredura ocupado (outra instância
//   blue/green), a passada é no-op (lockOcupado=true, zero queries de sweep).
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RealtimeMutationBoundary } from '../src/realtime/RealtimeMutationBoundary.js'
import { RealtimeStatusDriftReconciler } from '../src/realtime/RealtimeStatusDriftReconciler.js'
import {
  applyFeatureContextScratchSchema,
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  REALTIME_PROJECTION_SCRATCH_DDL,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()
// Lock exclusivo por run: GET_LOCK é global ao servidor MySQL; o sufixo evita
// colidir com varreduras de gates paralelos.
const LOCK_KEY = `test_drift_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`

let pool: Pool
let admin: import('mysql2/promise').Connection | undefined
let database = ''
let boundary: RealtimeMutationBoundary
let reconciler: RealtimeStatusDriftReconciler

async function seedTask(id: number, externalId: string, opts: {
  subtask?: string | null
  facts?: Record<string, unknown>
  monitorLeaseExpiresAt?: string | null
  resourceWaitKey?: string | null
  published?: string | null
} = {}): Promise<void> {
  await pool.query(
    `INSERT INTO tarefas (id, projeto_id, titulo, external_id, tipo, resource_wait_key)
     VALUES (?, 1, 'drift realtime', ?, 'desenvolvimento', ?)`,
    [id, externalId, opts.resourceWaitKey ?? null],
  )
  await pool.query(
    `INSERT INTO task_runtime_facts (tarefa_id, analysis_started_at, created_at, updated_at)
     VALUES (?, NOW(), NOW(), NOW())`, [id],
  )
  if (opts.subtask) {
    await pool.query(
      `INSERT INTO subtarefas (tarefa_id, seq, titulo, status, completion_kind, workspace_status)
       VALUES (?, 1, 'sub 1', ?, 'code_change', NULL)`, [id, opts.subtask],
    )
  }
  if (opts.monitorLeaseExpiresAt) {
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, phase, started_at, heartbeat_at, expires_at)
       VALUES (?, ?, 'monitor', NOW(), NOW(), ?)`, [`exec-drift-${id}`, id, opts.monitorLeaseExpiresAt],
    )
  }
  if (opts.published !== undefined && opts.published !== null) {
    await pool.query(
      'INSERT INTO realtime_task_status_state (task_id, last_status, updated_at) VALUES (?, ?, NOW())',
      [id, opts.published],
    )
  }
  for (const [column, value] of Object.entries(opts.facts ?? {})) {
    await pool.query(`UPDATE task_runtime_facts SET ${column} = ? WHERE tarefa_id = ?`, [value, id])
  }
}

async function statusEvents(taskId: number): Promise<Array<RowDataPacket & { previous_status: string | null; status: string | null; type: string }>> {
  const [rows] = await pool.query(
    `SELECT type, previous_status, status FROM realtime_event_outbox
      WHERE task_id = ? AND type = 'task.status.changed' ORDER BY per_task_seq`,
    [taskId],
  )
  return rows as Array<RowDataPacket & { previous_status: string | null; status: string | null; type: string }>
}

async function registryRow(taskId: number): Promise<RowDataPacket & { last_status: string; updated_at: Date } | undefined> {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT last_status, updated_at FROM realtime_task_status_state WHERE task_id = ?', [taskId],
  )
  return rows[0]
}

describe('RealtimeStatusDriftReconciler — MySQL real (task-p2-1359/2396)', () => {
  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyFeatureContextScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [...REALTIME_PROJECTION_SCRATCH_DDL])
    boundary = new RealtimeMutationBoundary(pool)
    reconciler = new RealtimeStatusDriftReconciler(pool, boundary, { lockKey: LOCK_KEY })
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('(a)+(c) conclusão por SQL direto (caminho do trigger) emite em ≤2 ciclos, sem duplicata; ciclo sem drift não grava linha', async () => {
    await seedTask(9901, 'task-drift-9901', { subtask: 'verifying', published: 'running' })
    const before = await statusEvents(9901)
    expect(before).toHaveLength(0)

    // Exatamente o que o trg_subtarefas_completion_net grava via SQL direto
    // (nenhum append de fronteira): última subtarefa verified + fatos terminal.
    await pool.query(`UPDATE subtarefas SET status = 'verified' WHERE tarefa_id = 9901`)
    await pool.query(
      `INSERT INTO task_runtime_facts (tarefa_id, terminal_status, terminal_at, integration_confirmed_at, created_at, updated_at)
       VALUES (9901, 'completed', NOW(), NOW(), NOW(), NOW())
       ON DUPLICATE KEY UPDATE terminal_status = 'completed', terminal_at = NOW(),
         integration_confirmed_at = NOW(), updated_at = NOW()`,
    )

    const primeiro = await reconciler.reconcile()
    expect(primeiro.emitidas).toBeGreaterThanOrEqual(1)
    let events = await statusEvents(9901)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ previous_status: 'running', status: 'completed' })
    const reg = await registryRow(9901)
    expect(String(reg?.last_status)).toBe('completed')

    // 2º ciclo: publicado == derivado ⇒ nenhum evento novo, nenhuma escrita
    // (também prova (c): linhas permanecem exatamente as mesmas).
    const snapshotOutbox = await pool.query('SELECT COUNT(*) AS n FROM realtime_event_outbox')
    const registryUpdatedAt = (await registryRow(9901))?.updated_at
    const segundo = await reconciler.reconcile()
    expect(segundo.emitidas).toBe(0)
    events = await statusEvents(9901)
    expect(events).toHaveLength(1)
    const afterOutbox = await pool.query('SELECT COUNT(*) AS n FROM realtime_event_outbox')
    expect(Number((afterOutbox[0] as RowDataPacket[])[0]?.n ?? (afterOutbox as unknown as RowDataPacket[])[0]?.n))
      .toBe(Number((snapshotOutbox[0] as RowDataPacket[])[0]?.n ?? (snapshotOutbox as unknown as RowDataPacket[])[0]?.n))
    expect((await registryRow(9901))?.updated_at.getTime()).toBe(registryUpdatedAt?.getTime())
  })

  it('(b) motor_fix sai do mapa quando o lease monitor expira (sem reload, sem duplicata)', async () => {
    await seedTask(9902, 'task-drift-9902', {
      subtask: 'running',
      published: 'motor_fix',
      monitorLeaseExpiresAt: new Date(Date.now() - 5_000).toISOString().slice(0, 19).replace('T', ' '),
    })

    const ciclo = await reconciler.reconcile()
    expect(ciclo.emitidas).toBeGreaterThanOrEqual(1)
    const events = await statusEvents(9902)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ previous_status: 'motor_fix', status: 'running' })
    expect(String((await registryRow(9902))?.last_status)).toBe('running')

    // Lease expirado permanece candidato? Não: publicado == derivado ⇒ silêncio.
    const segundo = await reconciler.reconcile()
    expect(segundo.emitidas).toBe(0)
    expect(await statusEvents(9902)).toHaveLength(1)
  })

  it('(d) fronteira alimenta o registro em toda emissão canônica e o reconciliador não re-emite', async () => {
    await seedTask(9903, 'task-drift-9903', { subtask: 'running' })
    await boundary.executar('task-drift-9903', {
      apply: async ({ connection }) => {
        await connection.query(`UPDATE subtarefas SET status = 'verified' WHERE tarefa_id = 9903`)
        await connection.query(
          `INSERT INTO task_runtime_facts (tarefa_id, terminal_status, integration_confirmed_at, created_at, updated_at)
           VALUES (9903, 'completed', NOW(), NOW(), NOW())
           ON DUPLICATE KEY UPDATE terminal_status = 'completed', integration_confirmed_at = NOW(), updated_at = NOW()`,
        )
      },
    })
    // Registro fiel logo após a emissão canônica (sem reconciliador).
    expect(String((await registryRow(9903))?.last_status)).toBe('completed')
    const eventosCanonicos = (await statusEvents(9903)).length
    expect(eventosCanonicos).toBeGreaterThanOrEqual(1)

    const ciclo = await reconciler.reconcile()
    expect(ciclo.emitidas).toBe(0)
    expect(await statusEvents(9903)).toHaveLength(eventosCanonicos)
  })

  it('(e) resource_wait com retryAt vencido é corrigido pela varredura', async () => {
    await seedTask(9904, 'task-drift-9904', {
      subtask: 'pending',
      resourceWaitKey: 'gpu-5090',
      published: 'paused',
      facts: { capacity_wait_retry_at: new Date(Date.now() - 60_000) },
    })
    const ciclo = await reconciler.reconcile()
    expect(ciclo.emitidas).toBeGreaterThanOrEqual(1)
    const events = await statusEvents(9904)
    expect(events.length).toBe(1)
    expect(events[0]?.previous_status).toBe('paused')
    // Com resource_wait_key ativo o derivado não é 'paused'; o valor exato vem
    // do resolver (ready p/ subtarefa pending) — o contrato é "saiu de paused".
    expect(String(events[0]?.status)).not.toBe('paused')
    expect(await reconciler.reconcile()).toMatchObject({ emitidas: 0 })
  })

  it('(f) GET_LOCK ocupado ⇒ varredura no-op (apenas a instância líder varre)', async () => {
    const holder: PoolConnection = await pool.getConnection()
    try {
      const [lockRows] = await holder.query<RowDataPacket[]>('SELECT GET_LOCK(?, 0) AS acquired', [LOCK_KEY])
      expect(Number(lockRows[0]?.acquired)).toBe(1) // prova que o lock é do servidor e está livre antes
      const resultado = await reconciler.reconcile()
      expect(resultado).toMatchObject({ lockOcupado: true, verificadas: 0, emitidas: 0 })
    } finally {
      await holder.query('SELECT RELEASE_LOCK(?)', [LOCK_KEY]).catch(() => undefined)
      holder.release()
    }
    // Liberado o lock, a varredura volta a operar (level-triggered).
    const depois = await reconciler.reconcile()
    expect(depois.lockOcupado).toBe(false)
  })
})
