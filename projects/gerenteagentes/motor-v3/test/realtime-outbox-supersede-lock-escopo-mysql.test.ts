// @vitest-environment node
/**
 * Regressão MySQL REAL — bloqueio 5541 (tarefa 1555, batch deploy-ccbdedca, gate 4560):
 * o lock do sweep supersederPorStatusCorrente() era um nome FIXO
 * ('gerenteagentes_realtime_outbox_supersede') e o namespace de GET_LOCK no MySQL é
 * SERVER-WIDE. Gates paralelos (cada um com sua scratch DB isolada) e workers vitest
 * do mesmo suíte colidiam no mesmo nome: o perdedor (timeout 0) pulava o sweep
 * silenciosamente → o gate pre_deploy falhou com `expected '' to contain
 * "NOT IN ('published', 'superseded', 'dead')"` (UPDATE não capturado) no teste
 * realtime-outbox-supersede-dead-mysql, enquanto o gate irmão do mesmo commit passava.
 *
 * Correção provada aqui contra MySQL REAL (scratch isolada — nunca projeto_640;
 * falha alto sem MySQL, sem skip):
 *   (a) um holder EXTERNO do nome legado server-wide NÃO impede o sweep na scratch
 *       (cenário exato do gate — falha deterministicamente se o nome voltar a ser fixo);
 *   (b) a exclusão mútua blue/green permanece: outra sessão segurando o lock
 *       escopado ao MESMO database ainda pula o sweep; liberado, o ciclo seguinte drena.
 */
import type { Connection, Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RealtimeOutboxDispatcher, MAX_LINE_ATTEMPTS_DEFAULT } from '../src/realtime/RealtimeOutboxDispatcher.js'
import { applyScratchDdlIdempotent, applyScratchSchema, createScratchDatabase, createScratchPool, dropScratchDatabase, resolveMotorMySqlEnv, REALTIME_PROJECTION_SCRATCH_DDL } from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()
const LEGACY_LOCK = 'gerenteagentes_realtime_outbox_supersede'
const JANELA_N = 5

/** Semeia tarefa com destino corrente derivável 'deployed' + 1 dead(seq1) + 1 obsoleta(seq2) + corrente(seq8, FORA da janela N=5 em relação ao dead). */
async function seedTarefa(pool: Pool): Promise<number> {
  const [ins] = await pool.query(
    `INSERT INTO tarefas (projeto_id, titulo, external_id) VALUES (640, ?, ?)`,
    ['bloqueio-5541', `task-5541-${Math.random().toString(36).slice(2, 10)}`],
  )
  const taskId = Number((ins as unknown as { insertId?: number }).insertId ?? NaN)
  expect(Number.isFinite(taskId)).toBe(true)
  await pool.query(
    `INSERT INTO deploy_requests (tarefa_id, repo_path, base_branch, requested_commit, status) VALUES (?, '/repo/x', 'base-desenvolvimento', 'd5ffec5d', 'succeeded')`,
    [taskId],
  )
  const linhas: Array<[number, string, string, string]> = [
    [1, '', 'planned', 'dead'],
    [2, 'running', 'blocked', 'pending'],
    [8, 'completed', 'deployed', 'pending'],
  ]
  for (const [seq, previous, status, delivery] of linhas) {
    await pool.query(
      `INSERT INTO realtime_event_outbox (event_id, task_id, source_task_id, project_id, subtask_id, type, previous_status, status, payload, per_task_seq, delivery_status, attempts) VALUES (?, ?, NULL, 640, NULL, 'task.status.changed', ?, ?, '{}', ?, ?, ?)`,
      [`evt-5541-${taskId}-seq${seq}`, taskId, previous, status, seq, delivery, delivery === 'dead' ? MAX_LINE_ATTEMPTS_DEFAULT + 5000 : 0],
    )
  }
  return taskId
}

async function contagens(pool: Pool, taskId: number): Promise<Record<string, number>> {
  const [rows] = await pool.query<Array<{ delivery_status: string; n: number | string }>>(
    `SELECT delivery_status, COUNT(*) AS n FROM realtime_event_outbox WHERE task_id = ? GROUP BY delivery_status`, [taskId],
  )
  return Object.fromEntries(rows.map(r => [r.delivery_status, Number(r.n)])) as Record<string, number>
}

function novoDispatcher(pool: Pool): RealtimeOutboxDispatcher {
  return new RealtimeOutboxDispatcher(pool as never, { publish: async () => {}, disorderWindowN: JANELA_N, now: () => Date.now() })
}

describe('realtime outbox — lock do supersede escopado por database (bloqueio 5541) MySQL real', () => {
  let database = ''
  let admin: Connection | null = null
  let pool: Pool | null = null

  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [...REALTIME_PROJECTION_SCRATCH_DDL])
  })

  afterAll(async () => {
    if (admin) await admin.query(`SELECT RELEASE_LOCK(?)`, [`${LEGACY_LOCK}:${database}`]).catch(() => undefined)
    if (admin) await admin.query(`SELECT RELEASE_LOCK(?)`, [LEGACY_LOCK]).catch(() => undefined)
    if (pool) await pool.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('(a) holder externo do nome legado server-wide NÃO impede o sweep na scratch (cenário exato do gate 4560)', async () => {
    expect(pool).not.toBeNull()
    expect(admin).not.toBeNull()
    // Outra sessão (como um gate paralelo) segura o nome LEGADO fixo no servidor.
    const [got] = await admin!.query<Array<{ got: number }>>(`SELECT GET_LOCK(?, 0) AS got`, [LEGACY_LOCK])
    expect(Number(got[0]!.got)).toBe(1)

    const taskId = await seedTarefa(pool!)
    await novoDispatcher(pool!).flush()

    // O sweep rodou MESMO com o nome legado ocupado: obsoleta superseded, corrente publicada, dead intacta.
    const c = await contagens(pool!, taskId)
    expect(c.superseded ?? 0).toBe(1)
    expect(c.published ?? 0).toBe(1)
    expect(c.dead ?? 0).toBe(1)
    expect(c.pending ?? 0).toBe(0)

    // E não roubou/liberou o lock alheio: o holder legado continua dono do nome antigo.
    const [holder] = await admin!.query<Array<{ holder: number | null }>>(`SELECT IS_USED_LOCK(?) AS holder`, [LEGACY_LOCK])
    expect(Number(holder[0]!.holder)).toBe(admin!.threadId)

    await admin!.query(`SELECT RELEASE_LOCK(?)`, [LEGACY_LOCK])
  })

  it('(b) exclusão blue/green preservada: lock do MESMO database held por outra sessão ainda pula o sweep; liberado, drena', async () => {
    expect(pool).not.toBeNull()
    expect(admin).not.toBeNull()
    const lockPerDb = `${LEGACY_LOCK}:${database}`
    const [got] = await admin!.query<Array<{ got: number }>>(`SELECT GET_LOCK(?, 0) AS got`, [lockPerDb])
    expect(Number(got[0]!.got)).toBe(1)

    const taskId = await seedTarefa(pool!)
    await novoDispatcher(pool!).flush()
    // Sweep pulado (lock do mesmo db ocupado): backlog intacto — a obsoleta pending(seq2) trava a corrente(seq8) sem supersede.
    const antes = await contagens(pool!, taskId)
    expect(antes.superseded ?? 0).toBe(0)
    expect(antes.published ?? 0).toBe(0)
    expect(antes.pending ?? 0).toBe(2)
    expect(antes.dead ?? 0).toBe(1)

    // Libera na MESMA sessão que adquiriu e o ciclo seguinte drena normalmente.
    await admin!.query(`SELECT RELEASE_LOCK(?)`, [lockPerDb])
    await novoDispatcher(pool!).flush()
    const depois = await contagens(pool!, taskId)
    expect(depois.superseded ?? 0).toBe(1)
    expect(depois.published ?? 0).toBe(1)
    expect(depois.pending ?? 0).toBe(0)
    expect(depois.dead ?? 0).toBe(1)
  })
})
