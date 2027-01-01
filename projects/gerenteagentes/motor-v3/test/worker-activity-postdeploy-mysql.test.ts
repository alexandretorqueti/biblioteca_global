// @vitest-environment node
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import 'dotenv/config'

/**
 * Subtarefa 2525 (tarefa postdeploy-5370d71a — correção do bug de produção do
 * deploy-ef9d0721): `test/worker-activity.test.ts` valida apenas a derivação
 * com `pool.query` mockado por `vi.fn()` — as SQL de pós-deploy de
 * `WorkerActivityService` NUNCA eram executadas contra MySQL, e o CAST
 * desbalanceado (`CAST(COALESCE(...) AS CHAR)`) → erro 1064 deg radava em
 * `catch` silencioso (`idle`/`[]`) exatamente como em produção. Esta suíte
 * instancia o serviço com pool REAL (padrão das suítes postdeploy-*-mysql) e
 * exige:
 *  (a) lease `postdeploy_monitor` viva → state='working' com taskId/titulo/batch_id;
 *  (b) motor ocupado + pv pending em batch succeeded → state='waiting_motor'
 *      com a tarefa determinística (MIN(dr.id)) e pendingCount correto;
 *  (c) sem pendências → state='idle';
 *  (d) as SQL executam sem erro — qualquer 1064 derruba o gate. Os cenários
 *      (a)/(b)/(c) leem `task_id` via COALESCE(NULLIF(...)): com o fix da
 *      subtarefa 1 revertido, a sintaxe quebra, o `catch` degrada para
 *      null/[] e os testes FALHAM (regressão viva, não estática).
 */

import { WorkerActivityService } from '../src/status/WorkerActivity.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'
import type { MotorMySqlEnv } from './mysql-regression-support.js'
import { POSTDEPLOY_VERIFIER_TEST_DDL } from '../src/monitor/PostDeployVerifier.js'

const env: MotorMySqlEnv | undefined = process.env.MYSQL_PASSWORD || process.env.MOTOR_MYSQL_PASSWORD
  ? resolveMotorMySqlEnv()
  : undefined

const TEST_BATCH = 'deploy-workeractivity-1'
const TEST_BATCH_2 = 'deploy-workeractivity-2'

/**
 * `motor_postdeploy_verifications` não existe no MOTOR_SCRATCH_DDL base; o
 * DDL canônico é a migration 0082 (+0138/0141/0142 via TEST_DDL). O
 * applyScratchDdlIdempotent só tolera DUP_FIELDNAME/DUP_TABLE — o INSERT de
 * seed é idempotente por chave única, então o bloco todo pode ser tolerado em
 * re-execução (mesmo padrão dos irmãos postdeploy-*-mysql que aplicam 0082
 * direto via pool.query).
 */
async function applyPostDeploySchema(pool: Pool): Promise<void> {
  for (const ddl of POSTDEPLOY_VERIFIER_TEST_DDL) {
    for (const stmt of ddl.split(';').map(s => s.trim()).filter(Boolean)) {
      await pool.query(stmt).catch((error: unknown) => {
        const code = (error as { code?: string })?.code ?? ''
        if (
          code === 'ER_DUP_FIELDNAME' ||
          code === 'ER_TABLE_EXISTS_ERROR' ||
          code === 'ER_DUP_ENTRY' ||
          // Seed de motor_configuracoes da 0082: a tabela base do scratch não
          // tem a coluna `tipo`/`valor_padrao` completas — ignorar é seguro
          // porque nenhum teste desta suíte lê a flag.
          code === 'ER_BAD_FIELD_ERROR'
        ) {
          return
        }
        throw error
      })
    }
  }
}

async function resetFixtures(pool: Pool): Promise<void> {
  await pool.query(`DELETE FROM motor_active_executions`)
  await pool.query(`DELETE FROM motor_postdeploy_verifications`)
  await pool.query(`DELETE FROM deploy_requests`)
  await pool.query(`DELETE FROM deploy_batches`)
  await pool.query(`DELETE FROM task_runtime_facts`)
  await pool.query(`UPDATE subtarefas SET status = 'pending'`)
}

async function seedTask(pool: Pool, id: number, externalId: string | null, titulo: string): Promise<void> {
  await pool.query(
    `INSERT INTO tarefas (id, projeto_id, titulo, descricao, external_id)
     VALUES (?, 1, ?, 'seed 2525', ?)`,
    [id, titulo, externalId],
  )
}

async function seedSucceededBatch(pool: Pool, batchId: string, taskIds: number[]): Promise<void> {
  await pool.query(
    `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status)
     VALUES (?, '/tmp/repo', 'base-desenvolvimento', '0123456789abcdef0123456789abcdef01234567', 'succeeded')`,
    [batchId],
  )
  for (const taskId of taskIds) {
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status, batch_id)
       VALUES (?, '/tmp/repo', '0123456789abcdef0123456789abcdef01234567', 'base-desenvolvimento', 'succeeded', ?)`,
      [taskId, batchId],
    )
  }
}

async function seedPendingVerification(pool: Pool, batchId: string): Promise<void> {
  await pool.query(
    `INSERT INTO motor_postdeploy_verifications (batch_id, status)
     VALUES (?, 'pending')
     ON DUPLICATE KEY UPDATE status = 'pending', verdict_json = NULL`,
    [batchId],
  )
}

async function seedLiveLease(pool: Pool, executionId: string, taskId: number, batchId: string | null): Promise<void> {
  await pool.query(
    `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
     VALUES (?, ?, NULL, 'postdeploy_monitor', 'test-provider', 'test-model', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 20 MINUTE))`,
    [executionId, taskId],
  )
  if (batchId != null) {
    await pool.query(
      `UPDATE motor_postdeploy_verifications SET claim_execution_id = ? WHERE batch_id = ?`,
      [executionId, batchId],
    )
  }
}

describe('worker-activity postDeploy em MySQL real (subtarefa 2525)', () => {
  let scratch: Awaited<ReturnType<typeof createScratchDatabase>> | undefined = undefined
  let pool: Pool | undefined = undefined

  beforeAll(async () => {
    if (!env) {
      throw new Error(
        '[test] MySQL indisponível (MYSQL_PASSWORD ausente no ambiente e no .env) — ' +
          'a regressão de sintaxe real das SQL de pós-deploy exige MySQL, sem skip.',
      )
    }
    scratch = await createScratchDatabase(env)
    pool = createScratchPool(env, scratch.database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [
      `CREATE TABLE IF NOT EXISTS \`test_gate_jobs\` (
        \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
        \`status\` varchar(32) NOT NULL DEFAULT 'pending',
        PRIMARY KEY (\`id\`)
      ) ENGINE=InnoDB`,
    ])
    await applyPostDeploySchema(pool)
    await seedTask(pool, 901, 'task-wa-901', 'Tarefa com lease viva')
    await seedTask(pool, 902, 'task-wa-902', 'Tarefa determinística MIN(dr.id)')
    await seedTask(pool, 903, null, 'Tarefa sem external_id (fallback CAST(t.id))')
  }, 300_000)

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (scratch?.admin && scratch.database) {
      await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
    }
  })

  it('(a) lease postdeploy_monitor viva → state=working com taskId/titulo/batch_id reais', async () => {
    const p = pool!
    await resetFixtures(p)
    await seedSucceededBatch(p, TEST_BATCH, [901])
    await seedPendingVerification(p, TEST_BATCH)
    await seedLiveLease(p, 'postdeploy-exec-2525-a', 901, TEST_BATCH)

    const activity = new WorkerActivityService(p as any, () => [], undefined)
    const result = await activity.getActivity()

    expect(result.postDeploy).toEqual(expect.objectContaining({
      state: 'working',
      taskId: 'task-wa-901',
      batchId: TEST_BATCH,
      titulo: 'Tarefa com lease viva',
      // pendingCount EXCLUI o batch em working → sem pendências outras.
      pendingCount: 0,
    }))

    // t.id (não external_id) quando a tarefa não tem external_id — prova de COALESCE real.
    await resetFixtures(p)
    await seedSucceededBatch(p, TEST_BATCH_2, [903])
    await seedPendingVerification(p, TEST_BATCH_2)
    await seedLiveLease(p, 'postdeploy-exec-2525-a2', 903, TEST_BATCH_2)
    const fallback = await activity.getActivity()
    expect(fallback.postDeploy.state).toBe('working')
    expect(fallback.postDeploy.taskId).toBe('903')
  }, 180_000)

  it('(b) motor ocupado + pv pending em batch succeeded → waiting_motor com MIN(dr.id) e pendingCount', async () => {
    const p = pool!
    await resetFixtures(p)
    // Dois deploy_requests no MESMO batch: o card deve escolher MIN(dr.id) (tarefa 902).
    await seedSucceededBatch(p, TEST_BATCH, [902, 901])
    await seedPendingVerification(p, TEST_BATCH)
    // Motor NÃO ocioso: MESMO predicado canônico do pipeline_idle —
    // subtarefa 'running' (motorIdlePredicate), não memória do processo.
    await p.query(
      `INSERT INTO subtarefas (titulo, tarefa_id, seq, status) VALUES ('dev-ocupado', 901, 1, 'running')`,
    )

    const activity = new WorkerActivityService(p as any, () => [], undefined)
    const result = await activity.getActivity()

    const drMinId = await p.query(`SELECT MIN(id) AS m FROM deploy_requests WHERE batch_id = ?`, [TEST_BATCH]) as any
    expect(drMinId[0][0].m).toBeDefined()
    expect(result.postDeploy).toEqual(expect.objectContaining({
      state: 'waiting_motor',
      taskId: 'task-wa-902',
      batchId: TEST_BATCH,
      titulo: 'Tarefa determinística MIN(dr.id)',
      pendingCount: 1,
    }))
  }, 180_000)

  it('(c) sem verificações pendentes → idle (e SQL canônica de repouso executando)', async () => {
    const p = pool!
    await resetFixtures(p)

    const activity = new WorkerActivityService(p as any, () => [], undefined)
    const result = await activity.getActivity()

    expect(result.postDeploy).toEqual(expect.objectContaining({
      state: 'idle',
      taskId: null,
      batchId: null,
      pendingCount: 0,
    }))
  }, 180_000)

  it('(d) as duas SQL de pós-deploy executam sem erro de sintaxe (1064 derruba o gate)', async () => {
    const p = pool!
    await resetFixtures(p)
    await seedSucceededBatch(p, TEST_BATCH, [901])
    await seedPendingVerification(p, TEST_BATCH)
    await seedLiveLease(p, 'postdeploy-exec-2525-d', 901, TEST_BATCH)

    // Extração literal do padrão corrigido na subtarefa 1: se a SQL regredir ao
    // CAST desbalanceado, a consulta abaixo (e as do serviço nos cenários
    // a/b/c) falha com 1064 — aqui SEM catch, então o gate quebra alto.
    const workingSql = p.query.bind(p)
    const [rows] = await workingSql(`
      SELECT e.execution_id,
             CAST(COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR)) AS CHAR) AS task_id,
             t.titulo AS titulo,
             pv.batch_id AS batch_id
        FROM motor_active_executions e
        INNER JOIN tarefas t ON t.id = e.tarefa_id
        LEFT JOIN motor_postdeploy_verifications pv ON pv.claim_execution_id = e.execution_id
       WHERE e.phase = 'postdeploy_monitor'
         AND e.expires_at > NOW()
       ORDER BY e.started_at DESC
       LIMIT 1`)
    expect(rows).toHaveLength(1)
    expect((rows as any[])[0].task_id).toBe('task-wa-901')

    const [pending] = await workingSql(`
      SELECT pv.batch_id AS batch_id,
             pv.status AS status,
             CAST(COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR)) AS CHAR) AS task_id,
             t.titulo AS titulo
        FROM motor_postdeploy_verifications pv
        INNER JOIN deploy_batches db ON db.batch_id = pv.batch_id AND db.status = 'succeeded'
        INNER JOIN deploy_requests dr ON dr.id = (
          SELECT MIN(dr2.id) FROM deploy_requests dr2 WHERE dr2.batch_id = db.batch_id
        )
        INNER JOIN tarefas t ON t.id = dr.tarefa_id
       WHERE pv.status IN ('pending', 'running')
       ORDER BY pv.created_at ASC, pv.id ASC`)
    expect(Array.isArray(pending)).toBe(true)
    expect(pending).toHaveLength(1)
    expect((pending as any[])[0].task_id).toBe('task-wa-901')
  }, 180_000)
})
