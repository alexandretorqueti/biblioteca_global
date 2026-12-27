// @vitest-environment node
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * posdeploy-lease-morte-heartbeat-1 / subtarefa 5 (R4) — lock de deploy
 * vazada por batch morto: resgate com auditoria + dono real na recusa.
 *
 * Caso evidenciado 26/12: o fantasma do swap das 19:55Z travou
 * `motor_deploy_lock` com `locked_by` de lote morto e o deploy da task 1363
 * ficou bloqueado ~1h20 (request 688 failed).
 *
 * Criterios de aceite provados aqui (base scratch, nunca a base do motor):
 * - (aceite d) `locked_by` apontando `deploy_batches` TERMINAL (failed/
 *   succeeded) ou linha AUSENTE no formato `deploy-<uuid>` → destravado por
 *   `releaseLeakedDeployLock` com auditoria em `motor_operation_log` na mesma
 *   transação (fase `deploy_lock_released`, reason_code
 *   `leaked_lock_dead_owner`, dono real + idade no input_json);
 * - Dono VIVO (batch `running`): lock permanece intocada, `skipReason=
 *   live_owner`, e a recusa de aquisição por outro batch continua (fluxo
 *   atual de promote/retry preservado); zero auditoria;
 * - Dono não-batch (`manual-merge-*`, `urgente-*`): NUNCA liberado por este
 *   caminho (protocolo de merge na base + sweeper próprio da urgente);
 * - Graça: lock recém-adquirida (idade < grace) não é liberada, mesmo com
 *   batch terminal (corrida claim×varredura).
 */

const env = resolveMotorMySqlEnv()

// Fiel às migrations 0054 + 0071 (destino canônico da auditoria).
const OPERATION_LOG_DDL = `CREATE TABLE IF NOT EXISTS \`motor_operation_log\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`operation_id\` char(36) NOT NULL,
  \`sequence\` int unsigned NOT NULL,
  \`phase\` ENUM('received', 'decision', 'action', 'primitive', 'completed', 'failed', 'rejected',
    'deploy_lock_acquired', 'deploy_wait_completed', 'forced_pause_for_deploy', 'deploy_lock_released') NOT NULL,
  \`outcome\` enum('pending','executed','skipped','rejected','succeeded','failed') NOT NULL,
  \`message_id\` varchar(200) NOT NULL,
  \`message_type\` varchar(200) NOT NULL,
  \`correlation_id\` varchar(200) NULL,
  \`causation_id\` varchar(200) NULL,
  \`tarefa_id\` varchar(100) NULL,
  \`subtarefa_id\` int NULL,
  \`command_code\` varchar(100) NULL,
  \`policy_code\` varchar(100) NULL,
  \`policy_version\` int unsigned NULL,
  \`action_code\` varchar(100) NULL,
  \`action_snapshot_json\` json NULL,
  \`primitive_code\` varchar(100) NULL,
  \`input_json\` json NULL,
  \`result_json\` json NULL,
  \`reason_code\` varchar(100) NULL,
  \`duration_ms\` int unsigned NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`motor_operation_log_sequence_unique\` (\`operation_id\`,\`sequence\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const REPO = '/srv/scratch/gerenteagentes'
const BASE = 'base-desenvolvimento'
const COMMIT_A = 'a'.repeat(40)

let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin'] | undefined
let database = ''
let pool: Pool

async function resetState(): Promise<void> {
  await pool.query('DELETE FROM motor_operation_log')
  await pool.query('DELETE FROM motor_deploy_lock')
  await pool.query('DELETE FROM deploy_batches')
}

async function seedLock(lockedBy: string, ageMinutes: number | null): Promise<void> {
  await pool.query(
    `INSERT INTO motor_deploy_lock (id, locked, locked_at, locked_by, reason)
     VALUES (1, TRUE, ${ageMinutes === null ? 'NOW()' : `DATE_SUB(NOW(), INTERVAL ${ageMinutes} MINUTE)`}, ?, 'Deploy batch vazado')`,
    [lockedBy],
  )
}

async function seedBatch(batchId: string, status: 'pending' | 'running' | 'succeeded' | 'failed'): Promise<void> {
  await pool.query(
    `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, gate_job_id, created_at, updated_at)
     VALUES (?,?,?,?,?,NULL,DATE_SUB(NOW(), INTERVAL 60 MINUTE),NOW())`,
    [batchId, REPO, BASE, COMMIT_A, status],
  )
}

async function readLock(): Promise<{ locked: number; lockedBy: string | null } | null> {
  const [rows] = await pool.query<Array<{ locked: number | string; locked_by: string | null }>>(
    'SELECT locked, locked_by FROM motor_deploy_lock WHERE id = 1',
  )
  const row = rows[0]
  if (!row) return null
  return { locked: Number(row.locked), lockedBy: row.locked_by ?? null }
}

async function readAudit(): Promise<Array<Record<string, unknown>>> {
  const [rows] = await pool.query<Array<Record<string, unknown>>>(
    `SELECT phase, outcome, message_id, message_type, reason_code, input_json, result_json
       FROM motor_operation_log WHERE reason_code = 'leaked_lock_dead_owner'`,
  )
  return rows
}

const DEAD_BATCH = 'deploy-11111111-2222-3333-4444-555555555555'
const MISSING_BATCH = 'deploy-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

describe('deploy lock leaked owner — MySQL real (posdeploy-lease-morte-heartbeat-1/2419)', () => {
  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [OPERATION_LOG_DDL])
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('aceite d: locked_by de batch TERMINAL é liberada no sweep com auditoria do dono real e da idade', async () => {
    await resetState()
    await seedBatch(DEAD_BATCH, 'failed')
    await seedLock(DEAD_BATCH, 30)
    const repo = new DeployRepository(pool, '/tmp/scratch-worktrees')

    const outcome = await repo.releaseLeakedDeployLock({ source: 'boot_sweep' })
    expect(outcome).toMatchObject({
      released: true, lockedBy: DEAD_BATCH, ownerStatus: 'failed',
    })
    expect(outcome.ageSeconds).toBeGreaterThanOrEqual(1790)

    const lock = await readLock()
    expect(Number(lock?.locked)).toBe(0)
    expect(lock?.lockedBy).toBeNull()

    const audit = await readAudit()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      phase: 'deploy_lock_released', outcome: 'succeeded',
      message_type: 'deploy_lock_leaked_release',
      reason_code: 'leaked_lock_dead_owner',
      message_id: 'motor:boot_sweep',
    })
    const input = typeof audit[0]?.input_json === 'string'
      ? JSON.parse(audit[0] as unknown as string)
      : audit[0]?.input_json as Record<string, unknown>
    expect(input.lockedBy).toBe(DEAD_BATCH)
    expect(input.ownerStatus).toBe('failed')
    expect(Number(input.ageSeconds)).toBeGreaterThanOrEqual(1790)

    // Idempotência: segunda passada com lock livre não libera nem audita de novo.
    const second = await repo.releaseLeakedDeployLock({ source: 'boot_sweep' })
    expect(second.released).toBe(false)
    expect(second.skipReason).toBe('lock_free')
    expect(await readAudit()).toHaveLength(1)
  })

  it('batch AUSENTE em formato deploy-<uuid> é tratada como dono morto (linha perdida no crash)', async () => {
    await resetState()
    await seedLock(MISSING_BATCH, 45)
    const repo = new DeployRepository(pool, '/tmp/scratch-worktrees')

    const outcome = await repo.releaseLeakedDeployLock({ source: 'held_integration_cycle' })
    expect(outcome).toMatchObject({ released: true, lockedBy: MISSING_BATCH, ownerStatus: null })
    const lock = await readLock()
    expect(Number(lock?.locked)).toBe(0)
    expect(await readAudit()).toHaveLength(1)
  })

  it('dono VIVO (batch running): lock intocada, sem auditoria, e a recusa de aquisição continua (fluxo atual)', async () => {
    await resetState()
    const liveBatch = 'deploy-99999999-8888-7777-6666-555555555555'
    await seedBatch(liveBatch, 'running')
    await seedLock(liveBatch, 90)
    const repo = new DeployRepository(pool, '/tmp/scratch-worktrees')

    const outcome = await repo.releaseLeakedDeployLock({ source: 'boot_sweep' })
    expect(outcome).toMatchObject({ released: false, skipReason: 'live_owner', lockedBy: liveBatch })
    const lock = await readLock()
    expect(Number(lock?.locked)).toBe(1)
    expect(lock?.lockedBy).toBe(liveBatch)
    expect(await readAudit()).toHaveLength(0)

    // Fluxo atual preservado: outro batch não adquire enquanto o dono vive.
    await expect(repo.acquireDeployLock('deploy-outro-qualquer', 'tentativa')).resolves.toBe(false)
    // E o dono real permanece reentrante (contrato histórico).
    await expect(repo.acquireDeployLock(liveBatch, 're-adquire')).resolves.toBe(true)
    await repo.releaseDeployLock(liveBatch)
  })

  it('donos NÃO-BATCH (manual-merge-*, urgente-*) nunca são liberados por este caminho', async () => {
    await resetState()
    await seedLock('manual-merge-capacidade-provider', 600)
    const repo = new DeployRepository(pool, '/tmp/scratch-worktrees')

    const outcome = await repo.releaseLeakedDeployLock({ source: 'boot_sweep' })
    expect(outcome).toMatchObject({ released: false, skipReason: 'non_batch_owner' })
    const lock = await readLock()
    expect(Number(lock?.locked)).toBe(1)
    expect(lock?.lockedBy).toBe('manual-merge-capacidade-provider')
    expect(await readAudit()).toHaveLength(0)

    await pool.query('DELETE FROM motor_deploy_lock')
    await seedLock('urgente-1363', 600)
    const urgent = await repo.releaseLeakedDeployLock({ source: 'boot_sweep' })
    expect(urgent).toMatchObject({ released: false, skipReason: 'non_batch_owner' })
    expect((await readLock())?.lockedBy).toBe('urgente-1363')
  })

  it('graça: lock recém-tomada com batch já terminal NÃO é liberada antes da janela de corrida do claim', async () => {
    await resetState()
    await seedBatch(DEAD_BATCH, 'succeeded')
    await seedLock(DEAD_BATCH, null) // locked_at = NOW()
    const repo = new DeployRepository(pool, '/tmp/scratch-worktrees')

    const outcome = await repo.releaseLeakedDeployLock({ graceMs: 120_000, source: 'boot_sweep' })
    expect(outcome).toMatchObject({ released: false, skipReason: 'grace_period' })
    expect((await readLock())?.lockedBy).toBe(DEAD_BATCH)
    expect(await readAudit()).toHaveLength(0)
  })
})
