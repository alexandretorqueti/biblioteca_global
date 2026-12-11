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
 * Subtarefa 3 (task-p2-1272/2119) — ambiente REAL: claimBatch por snapshot com
 * execuções DEV longas vivas.
 *
 * Cenário-alvo da tarefa (produção 2026-12-10, pedidos 600/601 atrás das
 * execuções 2094/2102): duas execuções DEV longas em voo (`motor_active_executions`
 * phase='development' + `subtarefas` 'running') + um `deploy_requests`
 * 'pending' → com a flag `motor.deploy.drain.integrationQueue` ativa o
 * claimBatch compõe e despacha o lote em ≤1 ciclo, SEM adiar por
 * `execucoes_ativas`; as execuções DEV permanecem 'running' intocadas. Com a
 * flag desligada, o mesmo estado ainda adiava (predicado legado).
 *
 * Gates que permanecem mesmo com a flag ligada (documentados em
 * DeployRepository.pipelineDrainBlockers): bloqueio com monitor trabalhando
 * (`blocos_pendentes_correcao`) e missão de monitor ativa
 * (`missoes_monitor_ativas`) — reproduzidos aqui com dados reais.
 *
 * Ambiente: database scratch (`motor_v3_scratch*`), nunca a base do motor;
 * falha alto quando o MySQL não está disponível (padrão dos demais
 * `*-mysql-regression`).
 */

const env = resolveMotorMySqlEnv()

const REPO = '/srv/scratch/gerenteagentes'
const BASE = 'base-desenvolvimento'
const COMMIT = 'a'.repeat(40)

// Fiel a SHOW CREATE da base real (lease de desenvolvimento/monitor), mesmo
//DDL usado nos testes irmãos de capacidade (task-p2-1239).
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
  KEY \`motor_active_executions_task_expiry_idx\` (\`tarefa_id\`,\`expires_at\`),
  KEY \`motor_active_executions_subtask_expiry_idx\` (\`subtarefa_id\`,\`expires_at\`),
  KEY \`motor_active_executions_provider_phase_idx\` (\`provider\`,\`phase\`,\`expires_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Fiel à migration 0056 (FKs removidas — padrão de redução do scratch).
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

// Fiel à migration 0027 (flag booleana json; coluna `chave` única).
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

// Fiel à migration 0059 no que o predicate usa (status pendente/processando).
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
     VALUES (?, 'boolean', CAST(? AS JSON), CAST(? AS JSON), 'booleano', 'teste snapshot drain')
     ON DUPLICATE KEY UPDATE valor = CAST(? AS JSON)`,
    [QUEUE_FLAG, on ? 'true' : 'false', on ? 'true' : 'false', on ? 'true' : 'false'],
  )
}

function dispatchMessage() {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_DISPATCH_REQUESTED',
    taskId: 'task-snapshot-deploy',
    executionId: 'exec-claim-snapshot',
    payload: { repository: REPO, baseBranch: BASE, expectedCommit: COMMIT },
  })
}

describe('claimBatch por snapshot com fila de integrações held (MySQL real, task-p2-1272/2119)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool
  let repo: DeployRepository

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

    // Projeto com comandos de gate (claimBatch exige build/test do pmc).
    await pool.query(
      `INSERT INTO projeto_motor_config (projeto_id, repo_path, branch_trabalho, build_command, unit_test_command)
       VALUES (1, ?, ?, 'npm run build', 'npm test')`, [REPO, BASE],
    )
    // 9501/9502: tarefas-monstro em DEV longo (CPU); 9503: tarefa do deploy;
    // 9504: tarefa normal com subtarefa pendente (trabalho acionável legado).
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES
        (9501, 1, 'monstro-1', 'task-monstro-1'),
        (9502, 1, 'monstro-2', 'task-monstro-2'),
        (9503, 1, 'pedido-deploy', 'task-snapshot-deploy'),
        (9504, 1, 'normal-pendente', 'task-normal-4')`,
    )
    await pool.query(
      `INSERT INTO subtarefas (id, tarefa_id, seq, titulo, status) VALUES
        (95011, 9501, 1, 'dev longa 1', 'running'),
        (95021, 9502, 1, 'dev longa 2', 'running'),
        (95041, 9504, 1, 'dev pendente', 'pending')`,
    )
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, started_at, heartbeat_at, expires_at) VALUES
        ('exec-dev-2094', 9501, 95011, 'development', 'llama-cpu-125b', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 6 HOUR)),
        ('exec-dev-2102', 9502, 95021, 'development', 'alibaba', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 6 HOUR))`,
    )
    // Fila de espera de execução (trabalho acionável no predicado legado).
    await pool.query(
      `INSERT INTO motor_execution_wait_queue (tarefa_id, projeto_id, source_message_id, status)
       VALUES (9504, 1, 'msg-queue-9504', 'waiting')`,
    )
    // Pedido de deploy pendente (o caso confirmado em produção 2026-12-10).
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status, funcionalidade_id)
       VALUES (9503, ?, ?, ?, 'pending', NULL)`, [REPO, COMMIT, BASE],
    )
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  async function resetClaimedBatch(): Promise<void> {
    await pool.query(
      `UPDATE deploy_requests SET status='pending', batch_id=NULL, started_at=NULL, last_error=NULL, finished_at=NULL WHERE tarefa_id=9503`,
    )
    await pool.query(`UPDATE deploy_batches SET status='failed', last_error='reset-teste', finished_at=NOW() WHERE status IN ('pending','running')`)
  }

  it('(flag OFF) predicado legado adia o claim com DEVs em voo — regressão byte a byte', async () => {
    await setQueueFlag(pool, false)
    const clearance = await repo.deployClearance()
    expect(clearance.clear).toBe(false)
    expect(clearance.blockers).toEqual([
      'execucoes_ativas',
      'tarefas_aguardando_execucao',
      'subtarefas_pendentes_desenvolvimento',
    ])
    expect(await repo.claimBatch(dispatchMessage())).toBeNull()
    const [rows] = await pool.query<Array<{ status: string; batch_id: string | null }>>(
      `SELECT status, batch_id FROM deploy_requests WHERE tarefa_id=9503`)
    expect(rows[0]).toMatchObject({ status: 'pending', batch_id: null })
  })

  it('(flag ON) claimBatch compõe e despacha em ≤1 ciclo sem esperar as execuções DEV', async () => {
    await setQueueFlag(pool, true)
    const clearance = await repo.deployClearance()
    expect(clearance).toEqual({ clear: true, blockers: [] })

    const claimed = await repo.claimBatch(dispatchMessage())
    expect(claimed).not.toBeNull()
    expect(claimed!.batch.batchId).toMatch(/^deploy-/)
    expect(claimed!.members.map(m => m.taskId)).toEqual(['task-snapshot-deploy'])

    // O lote nasceu 'pending' e o pedido saiu de 'pending' → dispatch aceito.
    const [reqs] = await pool.query<Array<{ status: string; batch_id: string }>>(
      `SELECT status, batch_id FROM deploy_requests WHERE tarefa_id=9503`)
    expect(reqs[0]).toMatchObject({ status: 'running' })
    expect(reqs[0]!.batch_id).toBe(claimed!.batch.batchId)
    const [batches] = await pool.query<Array<{ status: string }>>(
      `SELECT status FROM deploy_batches WHERE batch_id=?`, [claimed!.batch.batchId])
    expect(batches[0]?.status).toBe('pending')

    // As execuções DEV continuaram 'running', intocadas (critério de aceite).
    const [subs] = await pool.query<Array<{ id: number; status: string }>>(
      `SELECT id, status FROM subtarefas WHERE id IN (95011, 95021) ORDER BY id`)
    expect(subs.map(s => s.status)).toEqual(['running', 'running'])
    const [leases] = await pool.query<Array<{ total: number }>>(
      `SELECT COUNT(*) AS total FROM motor_active_executions WHERE phase='development' AND execution_id IN ('exec-dev-2094','exec-dev-2102')`)
    expect(Number(leases[0]!.total)).toBe(2)
  })

  it('(flag ON) bloqueio com monitor trabalhando continua adiando o lote', async () => {
    await resetClaimedBatch()
    // Missão de monitor ativa corrigindo a tarefa 9501 com bloqueio aberto.
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, started_at, heartbeat_at, expires_at)
       VALUES ('exec-mon-9501', 9501, NULL, 'monitor', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 1 HOUR))`,
    )
    await pool.query(
      `INSERT INTO bloqueios (tarefa_id, block_reason, blocked_at, resolved_at)
       VALUES (9501, 'falha-teste-snapshot', NOW(), NULL)`,
    )
    const blockers = await repo.pipelineDrainBlockers()
    expect(blockers).toEqual(['blocos_pendentes_correcao', 'missoes_monitor_ativas'])
    expect(await repo.claimBatch(dispatchMessage())).toBeNull()
    const [reqs] = await pool.query<Array<{ status: string }>>(
      `SELECT status FROM deploy_requests WHERE tarefa_id=9503`)
    expect(reqs[0]?.status).toBe('pending')

    // Limpa a missão/bloqueio para o próximo caso.
    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id='exec-mon-9501'`)
    await pool.query(`UPDATE bloqueios SET resolved_at=NOW() WHERE tarefa_id=9501`)
  })

  it('(flag ON) trabalho acionável legado (fila + subtarefas pendentes) sozinho não adia mais', async () => {
    await resetClaimedBatch()
    // Sem os DEVs em voo: só fila de execução + subtarefa pendente (cenário em
    // que o legado bloquearia por tarefas_aguardando_execucao +
    // subtarefas_pendentes_desenvolvimento).
    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id IN ('exec-dev-2094','exec-dev-2102')`)
    await pool.query(`UPDATE subtarefas SET status='verified' WHERE id IN (95011, 95021)`)
    const clearance = await repo.deployClearance()
    expect(clearance).toEqual({ clear: true, blockers: [] })
    const claimed = await repo.claimBatch(dispatchMessage())
    expect(claimed).not.toBeNull()

    // Regressão do mesmo estado com a flag desligada: os dois contadores
    // acionáveis voltam a adiar (predicado legado preservado).
    await resetClaimedBatch()
    await setQueueFlag(pool, false)
    const legacy = await repo.deployClearance()
    expect(legacy.blockers).toEqual(['tarefas_aguardando_execucao', 'subtarefas_pendentes_desenvolvimento'])
    expect(await repo.claimBatch(dispatchMessage())).toBeNull()
  })
})
