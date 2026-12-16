// @vitest-environment node
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { createQueueMessage } from '../src/queue/QueueMessage.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * Subtarefa 3 (tarefa monitor-posdeploy-leitura, decisão do Alexandre
 * 2026-12-15) — prova funcional de DRENO: auditoria pós-deploy em voo
 * (`motor_active_executions` phase='postdeploy_monitor', lease ativo) NÃO
 * impede compor/promover batch; o Monitor clássico (phase='monitor') continua
 * bloqueando (`missoes_monitor_ativas`); `blocos_pendentes_correcao` fica
 * intocado.
 *
 * Padrão do irmão `deploy-snapshot-claim-mysql.test.ts` (claimBatch por
 * snapshot com a flag `motor.deploy.drain.integrationQueue` ativa): sem o
 * gate de swap/claims concorrentes, o estado é limpo e o predicado de dreno
 * é exercido contra MySQL REAL.
 *
 * Ambiente: database scratch (`motor_v3_scratch*`), nunca a base do motor;
 * falha alto quando o MySQL não está disponível.
 */

const env = resolveMotorMySqlEnv()

const REPO = '/srv/scratch/gerenteagentes'
const BASE = 'base-desenvolvimento'
const COMMIT = 'b'.repeat(40)

const MOTOR_ACTIVE_EXECUTIONS_DDL = `CREATE TABLE \`motor_active_executions\` (
  \`execution_id\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`subtarefa_id\` bigint unsigned DEFAULT NULL,
  \`phase\` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`provider\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`model\` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`started_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`heartbeat_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`expires_at\` timestamp NOT NULL,
  PRIMARY KEY (\`execution_id\`),
  KEY \`motor_active_executions_task_expiry_idx\` (\`tarefa_id\`,\`expires_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Fiel à migration 0056 (fila de esperas; FKs removidas — padrão do scratch).
const WAIT_QUEUE_DDL = `CREATE TABLE \`motor_execution_wait_queue\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`projeto_id\` bigint unsigned NOT NULL,
  \`source_message_id\` varchar(100) NOT NULL,
  \`requested_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`last_woken_at\` timestamp NULL DEFAULT NULL,
  \`wake_count\` int unsigned NOT NULL DEFAULT '0',
  \`status\` enum('waiting','cancelled') NOT NULL DEFAULT 'waiting',
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`motor_execution_wait_queue_tarefa_unique\` (\`tarefa_id\`),
  KEY \`idx_motor_execution_wait_queue_status_requested\` (\`status\`,\`requested_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Fiel à migration 0027 (flag booleana em coluna json; chave única).
const MOTOR_CONFIGURACOES_DDL = `CREATE TABLE \`motor_configuracoes\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`chave\` varchar(150) NOT NULL,
  \`tipo\` enum('number','string','boolean') NOT NULL,
  \`valor\` json NOT NULL,
  \`valor_padrao\` json NOT NULL,
  \`regra_validacao\` varchar(500) NOT NULL,
  \`descricao\` text NOT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`motor_configuracoes_chave_unique\` (\`chave\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Fiel à migration 0059 no que o predicado usa (status pendente/processando).
const TEST_GATE_JOBS_DDL = `CREATE TABLE \`test_gate_jobs\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`request_message_id\` varchar(100) NOT NULL,
  \`completion_message_id\` varchar(100) DEFAULT NULL,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`subtarefa_id\` bigint unsigned DEFAULT NULL,
  \`phase\` enum('baseline','post_dev','rework','monitor_recovery','pre_deploy') NOT NULL,
  \`status\` enum('pending','processing','completed','failed') NOT NULL DEFAULT 'pending',
  \`input_json\` json NOT NULL,
  \`test_run_id\` bigint unsigned DEFAULT NULL,
  \`result_json\` json DEFAULT NULL,
  \`error_message\` text,
  \`started_at\` datetime(3) DEFAULT NULL,
  \`finished_at\` datetime(3) DEFAULT NULL,
  \`created_at\` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  \`updated_at\` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uq_test_gate_jobs_request\` (\`request_message_id\`),
  KEY \`idx_test_gate_jobs_status\` (\`status\`,\`created_at\`),
  KEY \`idx_test_gate_jobs_task\` (\`tarefa_id\`,\`created_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const QUEUE_FLAG = 'motor.deploy.drain.integrationQueue'

async function setQueueFlag(pool: Pool, on: boolean): Promise<void> {
  await pool.query(
    `INSERT INTO motor_configuracoes (chave, tipo, valor, valor_padrao, regra_validacao, descricao)
     VALUES (?, 'boolean', CAST(? AS JSON), CAST(? AS JSON), 'booleano', 'teste dreno pós-deploy 2204')
     ON DUPLICATE KEY UPDATE valor = CAST(? AS JSON)`,
    [QUEUE_FLAG, on ? 'true' : 'false', on ? 'true' : 'false', on ? 'true' : 'false'],
  )
}

function dispatchMessage() {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_DISPATCH_REQUESTED',
    taskId: 'task-dreno-pd',
    executionId: 'exec-claim-dreno-pd',
    payload: { repository: REPO, baseBranch: BASE, expectedCommit: COMMIT },
  })
}

let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
let database: string
let pool: Pool
let repo: DeployRepository

async function insertPostDeployLease(executionId: string): Promise<void> {
  await pool.query(
    `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
     VALUES (?, 9601, NULL, 'postdeploy_monitor', 'vllm', 'test-model', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 20 MINUTE))`,
    [executionId],
  )
}

describe('Subtarefa 3 — dreno: auditoria pós-deploy em voo não trava o deploy (MySQL real)', () => {

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [
      MOTOR_ACTIVE_EXECUTIONS_DDL,
      WAIT_QUEUE_DDL,
      MOTOR_CONFIGURACOES_DDL,
      TEST_GATE_JOBS_DDL,
    ])
    repo = new DeployRepository(pool, '/tmp/scratch-worktrees')

    await pool.query(
      `INSERT INTO projeto_motor_config (projeto_id, repo_path, branch_trabalho, build_command, unit_test_command)
       VALUES (1, ?, ?, 'npm run build', 'npm test')`, [REPO, BASE],
    )
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES
        (9601, 1, 'tarefa-deploy', 'task-dreno-pd')`,
    )
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status)
       VALUES (9601, ?, ?, ?, 'pending')`, [REPO, COMMIT, BASE],
    )
    await setQueueFlag(pool, true)
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  async function resetClaimedBatch(): Promise<void> {
    await pool.query(
      `UPDATE deploy_requests SET status='pending', batch_id=NULL, started_at=NULL, last_error=NULL, finished_at=NULL WHERE tarefa_id=9601`,
    )
    await pool.query(`UPDATE deploy_batches SET status='failed', last_error='reset-teste', finished_at=NOW() WHERE status IN ('pending','running')`)
  }

  it('lease postdeploy_monitor vivo (auditoria em voo) → dreno limpo e lote composto/promovido', async () => {
    await pool.query(`DELETE FROM motor_active_executions`)
    await insertPostDeployLease('lease-pd-dreno')
    // Auditoria em voo não entra em NENHUM contador: pipeline drenado.
    expect(await repo.isMotorIdle()).toBe(true)
    expect(await repo.pipelineDrainBlockers(true)).toEqual([])
    expect(await repo.deployClearance()).toEqual({ clear: true, blockers: [] })

    const claimed = await repo.claimBatch(dispatchMessage())
    expect(claimed).not.toBeNull()
    expect(claimed!.batch.batchId).toMatch(/^deploy-/)

    const [reqs] = await pool.query<Array<{ status: string; batch_id: string }>>(
      `SELECT status, batch_id FROM deploy_requests WHERE tarefa_id=9601`)
    expect(reqs[0]).toMatchObject({ status: 'running' })
    expect(reqs[0]!.batch_id).toBe(claimed!.batch.batchId)

    // O lease da auditoria continua vivo e intocado (a composição do lote não
    // o consome nem o remove).
    const [leases] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_active_executions WHERE execution_id='lease-pd-dreno' AND phase='postdeploy_monitor' AND expires_at > NOW()`)
    expect(Number(leases[0]!.total)).toBe(1)

    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id='lease-pd-dreno'`)
    await resetClaimedBatch()
  })

  it('lease monitor escritor vivo → missoes_monitor_ativas bloqueia e lote NÃO é composto', async () => {
    await pool.query(`DELETE FROM motor_active_executions`)
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, started_at, heartbeat_at, expires_at)
       VALUES ('lease-mon-dreno', 9601, NULL, 'monitor', 'vllm', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 1 HOUR))`,
    )
    expect(await repo.pipelineDrainBlockers(true)).toContain('missoes_monitor_ativas')
    expect((await repo.deployClearance()).clear).toBe(false)
    expect(await repo.claimBatch(dispatchMessage())).toBeNull()
    const [reqs] = await pool.query<Array<{ status: string }>>(
      `SELECT status FROM deploy_requests WHERE tarefa_id=9601`)
    expect(reqs[0]?.status).toBe('pending')
    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id='lease-mon-dreno'`)
  })

  it('blocos_pendentes_correcao intocado: bloqueio aberto + monitor trabalhando continua bloqueando', async () => {
    await pool.query(`DELETE FROM motor_active_executions`)
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, started_at, heartbeat_at, expires_at)
       VALUES ('lease-mon-bloco', 9601, NULL, 'monitor', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 1 HOUR))`,
    )
    await pool.query(
      `INSERT INTO bloqueios (tarefa_id, block_reason, blocked_at, resolved_at)
       VALUES (9601, 'falha-teste-dreno-pd', NOW(), NULL)`,
    )
    const blockers = await repo.pipelineDrainBlockers(true)
    expect(blockers).toEqual(['blocos_pendentes_correcao', 'missoes_monitor_ativas'])
    // Troca do monitor escritor pela auditoria pós-deploy na MESMA tarefa:
    // blocos_abertos só conta bloqueio com monitor TRABALHANDO (phase='monitor',
    // proteção anti-deadlock do incidente 1181) — sem missão escritora o
    // bloqueio aberto deixa de bloquear o dreno (comportamento pré-existente,
    // NÃO alterado pela subtarefa).
    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id='lease-mon-bloco'`)
    await insertPostDeployLease('lease-pd-bloco')
    const blockers2 = await repo.pipelineDrainBlockers(true)
    expect(blockers2).toEqual([])
    // Restaurando o monitor escritor: o bloco volta a contar (intocado).
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, started_at, heartbeat_at, expires_at)
       VALUES ('lease-mon-bloco2', 9601, NULL, 'monitor', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 1 HOUR))`,
    )
    const blockers3 = await repo.pipelineDrainBlockers(true)
    expect(blockers3).toEqual(['blocos_pendentes_correcao', 'missoes_monitor_ativas'])
    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id IN ('lease-pd-bloco','lease-mon-bloco2')`)
    await pool.query(`UPDATE bloqueios SET resolved_at=NOW() WHERE tarefa_id=9601`)
    expect(await repo.pipelineDrainBlockers(true)).toEqual([])
  })
})
