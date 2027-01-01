// @vitest-environment node
import type { Pool } from 'mysql2/promise'
import type { Connection } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { createQueueMessage } from '../src/queue/QueueMessage.js'
import {
  DEPLOY_SWAP_LEASE_KEY,
  deployBatchLeaseHolderId,
} from '../src/deploy/BatchIntegrationWindow.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  REALTIME_PROJECTION_SCRATCH_DDL,
} from './mysql-regression-support.js'
import type { QueueMessage } from '../src/queue/index.js'

/**
 * Subtarefa 4 (task-p2-1272/2120) — Janela crítica do batch em MySQL REAL.
 *
 * Criterios de aceite provados aqui (base scratch, nunca a base do motor):
 * - AC1 concorrência: com o lease da chave de integração vivo nas mãos do
 *   batch, um segundo integrador (`withIntegrationLease`, caminho da subtarefa
 *   1) BLOQUEIA e morre em `lease_indisponivel` sem executar o merge; liberado
 *   o lease do batch, o mesmo integrador passa. `isBatchIntegrationWindowActive`
 *   reflete exatamente essa janela.
 * - AC2 swap: `global:deploy-swap` ativo apenas enquanto o batch o detém;
 *   `completeBatch` (sucesso), `deferBatchForDrain` (adiamento) e
 *   `blockBatchForMergeConflict` (falha) são chokepoints terminais que liberam
 *   TODOS os leases do holder na MESMA transação do fechamento.
 * - R7 stale: lease vivo de batch morto/ausente é detectado pela inspeção
 *   (`inspectLease` + `batchWindowOwnerStatus` = null), expirado pelo takeover
 *   (`forceExpireDeadBatchLease`) e a janela reabre para o novo holder.
 * - Gate: verified durante a janela do batch (lock de deploy LIVRE) vira
 *   `held` em `motor_held_integrations` na mesma transação — nunca merge
 *   concorrente com o snapshot; sem lease vivo, o verified segue o caminho
 *   histórico (nenhuma linha held).
 */

const env = resolveMotorMySqlEnv()

const BASE = 'base-desenvolvimento'
const REPO = '/srv/scratch/gerenteagentes'
const INTEG_KEY = 'projec…tion'
const COMMIT_A = 'a'.repeat(40)
const COMMIT_M = 'd'.repeat(40) // precisa ser hex: o gate valida /^[a-f0-9]{7,64}$/i

// Fiel à migration 0103 (lease global do motor).
const LEADERSHIP_DDL = `CREATE TABLE IF NOT EXISTS \`motor_queue_leadership\` (
  \`leadership_key\` varchar(100) NOT NULL,
  \`holder_id\` varchar(255) NOT NULL,
  \`lease_expires_at\` timestamp(3) NOT NULL,
  \`acquired_at\` timestamp(3) NOT NULL,
  \`updated_at\` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (\`leadership_key\`),
  KEY \`motor_queue_leadership_expiry_idx\` (\`lease_expires_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Fiel à migration 0126 (fila de integrações held).
const HELD_INTEGRATIONS_DDL = `CREATE TABLE IF NOT EXISTS \`motor_held_integrations\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`subtarefa_id\` bigint unsigned NULL,
  \`integracao_commit\` varchar(64) NOT NULL,
  \`branch_alvo\` varchar(255) NOT NULL,
  \`base_commit_esperada\` varchar(64) NOT NULL,
  \`status\` enum('held','applied','failed') NOT NULL DEFAULT 'held',
  \`motivo\` text NULL,
  \`aplicada_em\` timestamp NULL DEFAULT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`motor_held_integrations_tarefa_unique\` (\`tarefa_id\`),
  KEY \`motor_held_integrations_status_idx\` (\`status\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Reduções mínimas (mesmo padrão de remoção de FKs do scratch) das tabelas
// tocadas pelos chokepoints exercitados: gate (test_runs/test_failures),
// conflito de promote (analises + chat + realtime outbox).
const EXTRA_DDL = [
  `CREATE TABLE \`test_runs\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`phase\` varchar(40) NOT NULL,
    \`status\` varchar(20) NOT NULL,
    \`commit_sha\` varchar(64) NOT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`test_failures\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`test_run_id\` bigint unsigned NOT NULL,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`promotion_conflict_analyses\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`bloqueio_id\` bigint unsigned NULL,
    \`fingerprint\` varchar(120) NOT NULL,
    \`base_branch\` varchar(200) NOT NULL,
    \`task_branch\` varchar(200) NOT NULL,
    \`base_commit\` varchar(64) NULL,
    \`task_commit\` varchar(64) NULL,
    \`merge_base_commit\` varchar(64) NULL,
    \`conflict_files_json\` json NULL,
    \`evidence_json\` json NULL,
    \`status\` varchar(20) NOT NULL DEFAULT 'pending',
    \`confidence\` varchar(20) NULL,
    \`recommendation\` varchar(60) NULL,
    \`started_at\` timestamp NULL,
    \`resolved_at\` timestamp NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`tarefa_chats\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`subtarefa_id\` bigint unsigned NULL,
    \`role\` varchar(20) NOT NULL,
    \`texto\` mediumtext NOT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`realtime_event_outbox\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`event_id\` varchar(36) NOT NULL,
    \`task_id\` bigint unsigned NOT NULL,
    \`source_task_id\` varchar(64) NULL,
    \`project_id\` bigint unsigned NOT NULL,
    \`subtask_id\` bigint unsigned NULL,
    \`type\` varchar(100) NOT NULL,
    \`previous_status\` varchar(40) NULL,
    \`status\` varchar(40) NULL,
    \`payload\` json NOT NULL,
    \`per_task_seq\` bigint unsigned NOT NULL,
    \`delivery_status\` enum('pending','published','failed','dead','superseded') NOT NULL DEFAULT 'pending',
    \`attempts\` int NOT NULL DEFAULT 0,
    \`last_error\` text NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`published_at\` timestamp NULL,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`realtime_event_outbox_event_id_uq\` (\`event_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

let pool: Pool
let admin: Connection | undefined
let database = ''

async function liveLeaseCount(holder: string): Promise<number> {
  const [rows] = await pool.query<Array<{ total: number | string }>>(
    `SELECT COUNT(*) AS total FROM motor_queue_leadership WHERE holder_id=? AND lease_expires_at > NOW(3)`,
    [holder],
  )
  return Number(rows[0]?.total ?? 0)
}

async function seedBatch(batchId: string, status: 'pending' | 'running', taskId: number, opts: { old?: boolean } = {}): Promise<void> {
  await pool.query(
    `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, gate_job_id, created_at, updated_at)
     VALUES (?,?,?,?,?,NULL,${opts.old ? "DATE_SUB(NOW(), INTERVAL 45 MINUTE)" : 'NOW()'},NOW())`,
    [batchId, REPO, BASE, COMMIT_A, status],
  )
  await pool.query(
    `INSERT INTO deploy_requests (tarefa_id, repo_path, base_branch, requested_commit, status, batch_id, requested_at, started_at)
     VALUES (?,?,?,?,${status === 'running' ? "'running'" : "'pending'"},?,NOW(),${status === 'running' ? 'NOW()' : 'NULL'})`,
    [taskId, REPO, BASE, COMMIT_A, batchId],
  )
}

const source = (executionId: string): QueueMessage => createQueueMessage({
  type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-1272', executionId, payload: { batchId: 'seed' },
})

describe('deploy batch critical window — MySQL real (task-p2-1272/2120)', () => {
  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [LEADERSHIP_DDL, HELD_INTEGRATIONS_DDL, ...EXTRA_DDL])
    // task-p2-1359/2394: contexto de execução lido pelo DerivedTaskStatusResolver
    // no append realtime do completeBatch (demais tabelas já no EXTRA_DDL).
    await applyScratchDdlIdempotent(pool, [...REALTIME_PROJECTION_SCRATCH_DDL])
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('AC1: lease vivo do batch bloqueia o segundo integrador (held-by-lease) e libera na sequência canônica', async () => {
    const repo = new DeployRepository(pool, '/tmp/scratch-worktrees', { flagResolver: async () => true })
    const holder = deployBatchLeaseHolderId('b-ac1')
    await expect(repo.tryAcquireLeaseOnce(INTEG_KEY, holder, 5 * 60_000)).resolves.toBe(true)
    await expect(repo.tryAcquireLeaseOnce(DEPLOY_SWAP_LEASE_KEY, holder, 5 * 60_000)).resolves.toBe(true)
    await expect(repo.isBatchIntegrationWindowActive()).resolves.toBe(true)
    await expect(repo.isDeploySwapWindowActive()).resolves.toBe(true)

    let secondRan = false
    await expect(repo.withIntegrationLease(INTEG_KEY, async () => { secondRan = true }, {
      instanceId: 'integrador-concorrente', leaseWaitTimeoutMs: 400, leaseRetryDelayMs: 100,
    })).rejects.toThrow(/lease_indisponivel/)
    expect(secondRan).toBe(false) // nenhum merge concorrente com o snapshot

    expect(await repo.releaseBatchLeases(holder)).toBe(2)
    await expect(repo.isBatchIntegrationWindowActive()).resolves.toBe(false)
    await expect(repo.isDeploySwapWindowActive()).resolves.toBe(false)
    await expect(repo.withIntegrationLease(INTEG_KEY, async () => 'aplicado', { instanceId: 'integrador-concorrente' })).resolves.toBe('aplicado')
  })

  it('AC2 sucesso: completeBatch (finalize) libera integração + swap de forma idempotente (pós-commit)', async () => {
    await pool.query(`INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (9602, 1, 'lote finalize', 'task-win-9602')`)
    await seedBatch('b-finalize', 'running', 9602)
    const repo = new DeployRepository(pool, '/tmp/scratch-worktrees', { flagResolver: async () => true })
    const holder = deployBatchLeaseHolderId('b-finalize')
    await expect(repo.tryAcquireLeaseOnce(INTEG_KEY, holder, 5 * 60_000)).resolves.toBe(true)
    await expect(repo.tryAcquireLeaseOnce(DEPLOY_SWAP_LEASE_KEY, holder, 5 * 60_000)).resolves.toBe(true)
    expect(await liveLeaseCount(holder)).toBe(2)

    await repo.completeBatch('b-finalize', true, null, source('exec-finalize'))

    expect(await liveLeaseCount(holder)).toBe(0)
    const [rows] = await pool.query<Array<{ status: string }>>('SELECT status FROM deploy_batches WHERE batch_id=?', ['b-finalize'])
    expect(rows[0]?.status).toBe('succeeded')
  })

  it('AC2 defer: deferBatchForDrain devolve o pedido E expira os leases do lote (sem vazamento)', async () => {
    await pool.query(`INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (9603, 1, 'lote defer', 'task-win-9603')`)
    await seedBatch('b-defer', 'running', 9603)
    const repo = new DeployRepository(pool, '/tmp/scratch-worktrees', { flagResolver: async () => true })
    const holder = deployBatchLeaseHolderId('b-defer')
    await expect(repo.tryAcquireLeaseOnce(INTEG_KEY, holder, 5 * 60_000)).resolves.toBe(true)
    await expect(repo.tryAcquireLeaseOnce(DEPLOY_SWAP_LEASE_KEY, holder, 5 * 60_000)).resolves.toBe(true)
    // lock de deploy tomado pelo próprio lote (cenário real do defer).
    await pool.query(`INSERT INTO motor_deploy_lock (id, locked, locked_by, reason) VALUES (1, TRUE, 'b-defer', 'batch') ON DUPLICATE KEY UPDATE locked=TRUE, locked_by='b-defer'`)

    await repo.deferBatchForDrain('b-defer', 'integration_window_busy')

    expect(await liveLeaseCount(holder)).toBe(0)
    const [lock] = await pool.query<Array<{ locked: number | string }>>('SELECT locked FROM motor_deploy_lock WHERE id=1')
    expect(Number(lock[0]?.locked)).toBe(0)
    const [req] = await pool.query<Array<{ status: string; batch_id: string | null }>>('SELECT status,batch_id FROM deploy_requests WHERE tarefa_id=9603')
    expect(req[0]?.status).toBe('pending')
    expect(req[0]?.batch_id).toBeNull()
  })

  it('AC2 falha: blockBatchForMergeConflict (terminal) nunca deixa lease de janela vivo', async () => {
    await pool.query(`INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (9604, 1, 'lote conflito', 'task-win-9604')`)
    await seedBatch('b-conflict', 'running', 9604)
    const repo = new DeployRepository(pool, '/tmp/scratch-worktrees', { flagResolver: async () => true })
    const holder = deployBatchLeaseHolderId('b-conflict')
    await expect(repo.tryAcquireLeaseOnce(INTEG_KEY, holder, 5 * 60_000)).resolves.toBe(true)
    await expect(repo.tryAcquireLeaseOnce(DEPLOY_SWAP_LEASE_KEY, holder, 5 * 60_000)).resolves.toBe(true)

    await repo.blockBatchForMergeConflict('b-conflict', {
      baseBranch: BASE, taskBranch: 'task/9604', baseCommit: COMMIT_A, taskCommit: COMMIT_M,
      mergeBaseCommit: COMMIT_A, conflictFiles: ['src/a.ts'],
    } as never, source('exec-conflict'))

    expect(await liveLeaseCount(holder)).toBe(0)
    const [rows] = await pool.query<Array<{ status: string }>>('SELECT status FROM deploy_batches WHERE batch_id=?', ['b-conflict'])
    expect(rows[0]?.status).toBe('failed')
  })

  it('R7 stale: holder de lote inexistente é detectado, expirado pelo takeover e a janela reabre', async () => {
    const repo = new DeployRepository(pool, '/tmp/scratch-worktrees', { flagResolver: async () => false })
    const ghostHolder = deployBatchLeaseHolderId('ghost-sem-lote')
    await pool.query(
      `INSERT INTO motor_queue_leadership (leadership_key, holder_id, lease_expires_at, acquired_at, updated_at)
       VALUES (?,?,DATE_ADD(NOW(3), INTERVAL 300 SECOND),NOW(3),NOW(3))
       ON DUPLICATE KEY UPDATE holder_id=VALUES(holder_id), lease_expires_at=VALUES(lease_expires_at)`,
      [INTEG_KEY, ghostHolder],
    )
    await expect(repo.inspectLease(INTEG_KEY)).resolves.toEqual({ holderId: ghostHolder, live: true })
    await expect(repo.batchWindowOwnerStatus('ghost-sem-lote')).resolves.toBeNull() // lote não existe ⇒ morto
    await expect(repo.isBatchIntegrationWindowActive()).resolves.toBe(true) // janela fantasma ainda ativa

    await expect(repo.forceExpireDeadBatchLease(INTEG_KEY, ghostHolder)).resolves.toBe(true)
    await expect(repo.isBatchIntegrationWindowActive()).resolves.toBe(false)

    // takeover legítimo: o novo batch adquire e a janela volta a existir sob dono vivo.
    const newHolder = deployBatchLeaseHolderId('b-post-stale')
    await expect(repo.tryAcquireLeaseOnce(INTEG_KEY, newHolder, 5 * 60_000)).resolves.toBe(true)
    await expect(repo.inspectLease(INTEG_KEY)).resolves.toEqual({ holderId: newHolder, live: true })
    await expect(repo.isBatchIntegrationWindowActive()).resolves.toBe(true)
    expect(await repo.releaseBatchLeases(newHolder)).toBe(1)
    expect(await liveLeaseCount(ghostHolder)).toBe(0)
  })

  it('gate com dados reais: verified durante a janela vira held (lock livre); sem lease, segue legado', async () => {
    await pool.query(`INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (9606, 1, 'gate janela', 'task-win-gate')`)
    await pool.query(`INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (9607, 1, 'gate legado', 'task-win-legacy')`)
    for (const [tid] of [[9606, 'task-win-gate'], [9607, 'task-win-legacy']] as Array<[number, string]>) {
      await pool.query(
        `INSERT INTO deploy_requests (tarefa_id, repo_path, base_branch, requested_commit, status, requested_at)
         VALUES (?,?,?,?,'pending',NOW())`,
        [tid, REPO, BASE, COMMIT_A],
      )
      await pool.query(
        `INSERT INTO task_runtime_facts (tarefa_id, integration_commit_sha) VALUES (?,?)
         ON DUPLICATE KEY UPDATE integration_commit_sha=VALUES(integration_commit_sha)`,
        [tid, COMMIT_M],
      )
    }
    await pool.query(`INSERT INTO motor_deploy_lock (id, locked) VALUES (1, FALSE) ON DUPLICATE KEY UPDATE locked=FALSE`)
    const [run1] = await pool.query(
      `INSERT INTO test_runs (phase, status, commit_sha) VALUES ('pre_deploy','passed',?)`, [COMMIT_A])
    const [run2] = await pool.query(
      `INSERT INTO test_runs (phase, status, commit_sha) VALUES ('pre_deploy','passed',?)`, [COMMIT_A])
    const runId1 = Number((run1 as unknown as { insertId: number }).insertId)
    const runId2 = Number((run2 as unknown as { insertId: number }).insertId)
    expect(Number.isFinite(runId1) && runId1 > 0 && Number.isFinite(runId2) && runId2 > 0).toBe(true)

    const repo = new DeployRepository(pool, '/tmp/scratch-worktrees', { flagResolver: async () => true })
    // janela do batch aberta SEM o lock de deploy (lease é o sinal novo da subtarefa 4):
    const holder = deployBatchLeaseHolderId('b-gate-live')
    await expect(repo.tryAcquireLeaseOnce(INTEG_KEY, holder, 5 * 60_000)).resolves.toBe(true)

    await expect(repo.continueAfterPreDeployGate('task-win-gate', runId1, source('exec-gate')))
      .resolves.toEqual({ accepted: true })
    const [held] = await pool.query<Array<{ status: string; integracao_commit: string; branch_alvo: string }>>(
      'SELECT status, integracao_commit, branch_alvo FROM motor_held_integrations WHERE tarefa_id=9606')
    expect(held[0]?.status).toBe('held') // não mergeou durante o snapshot
    expect(held[0]?.integracao_commit).toBe(COMMIT_M)
    expect(held[0]?.branch_alvo).toBe(BASE)

    // controle: sem lease vivo, o verified NÃO enfileira held (comportamento histórico).
    expect(await repo.releaseBatchLeases(holder)).toBe(1)
    await expect(repo.continueAfterPreDeployGate('task-win-legacy', runId2, source('exec-legacy')))
      .resolves.toEqual({ accepted: true })
    const [none] = await pool.query<Array<{ total: number | string }>>(
      'SELECT COUNT(*) AS total FROM motor_held_integrations WHERE tarefa_id=9607')
    expect(Number(none[0]?.total)).toBe(0)
  })

  it('lote órfão reconciliado fecha a janela (escolha de dados: lease não sobrevive ao dono)', async () => {
    await pool.query(`INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (9608, 1, 'lote órfão', 'task-win-orfao')`)
    await seedBatch('b-orphan', 'pending', 9608, { old: true })
    const repo = new DeployRepository(pool, '/tmp/scratch-worktrees', { flagResolver: async () => true })
    const holder = deployBatchLeaseHolderId('b-orphan')
    await expect(repo.tryAcquireLeaseOnce(INTEG_KEY, holder, 5 * 60_000)).resolves.toBe(true)

    expect(await repo.reconcileOrphanPendingBatches()).toBeGreaterThanOrEqual(1)
    expect(await liveLeaseCount(holder)).toBe(0)
  })

  it('flag DESLIGADA (ou wiring antigo): chokepoints não emitem nenhuma query de lease', async () => {
    // R4/legado byte a byte: com a flag desligada (ou repositório do contrato
    // antigo, sem flagResolver explícito), os chokepoints terminais não podem
    // adicionar UMA query sequer ao fluxo — fakes posicionais de testes
    // antigos e snapshots SQL sequenciais continuam válidos.
    const sqls: string[] = []
    const recordingQuery = async (sql: string) => { sqls.push(String(sql)); return [{ affectedRows: 1 }, []] }
    const conn = {
      beginTransaction: async () => undefined,
      commit: async () => undefined,
      rollback: async () => undefined,
      release: () => undefined,
      query: recordingQuery,
    }
    const fakePool = { getConnection: async () => conn, query: recordingQuery } as never

    const offRepo = new DeployRepository(fakePool, '/tmp/x', { flagResolver: async () => false })
    const legacyRepo = new DeployRepository(fakePool, '/tmp/x')
    for (const repo of [offRepo, legacyRepo]) {
      await repo.completeBatch('b-off', true, null, source('exec-off')).catch(() => undefined)
      await repo.deferBatchForDrain('b-off', 'r').catch(() => undefined)
      await repo.blockBatchForMergeConflict('b-off', { baseBranch: 'base', taskBranch: 'tb', baseCommit: 'a'.repeat(40), taskCommit: 'b'.repeat(40), mergeBaseCommit: 'c'.repeat(40), conflictFiles: ['x'] } as never, source('exec-off')).catch(() => undefined)
      await repo.reconcileOrphanPendingBatches().catch(() => undefined)
    }
    expect(sqls.filter(sql => /motor_queue_leadership/i.test(sql))).toEqual([])
  })
})
