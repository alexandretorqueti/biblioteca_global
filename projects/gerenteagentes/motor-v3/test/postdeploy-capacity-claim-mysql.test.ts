// @vitest-environment node
import type { Pool, PoolConnection } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  providerCapacityDecision,
  selectProviderChainPair,
  type ProviderChainPair,
} from '../src/execution/ProviderCapacity.js'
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
 * 2026-12-15) — prova funcional de capacidade: provider saturado no
 * `limite_execucao_total` COM lease de auditoria pós-deploy
 * (`phase='postdeploy_monitor'`) vivo → o gate de capacidade permanece
 * DISPONÍVEL para claim DEV/ANALYSIS (a auditoria saiu de `monitor_count` e
 * do total). O Monitor clássico (lease `phase='monitor'`) continua contado em
 * `monitor_count` e no total — bloqueio preservado byte a byte.
 *
 * Complementa (sem substituir) os testes estáticos de
 * `postdeploy-lane-capacity-isolation.test.ts` e os cenários de lane/dreno de
 * `postdeploy-lane-capacity-mysql.test.ts`: aqui a decisão de capacidade é
 * exercida contra MySQL REAL com o mesmo DDL da base (migration 0087).
 *
 * SUÍTE DE AMBIENTE: database scratch isolada; falha alto sem MySQL.
 */

const env = resolveMotorMySqlEnv()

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
  PRIMARY KEY (\`execution_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const MOTOR_PROVIDER_LIMITS_DDL = `CREATE TABLE \`motor_provider_limits\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`provider\` varchar(100) NOT NULL,
  \`limite_execucao_total\` int unsigned NULL,
  \`limite_analises\` int unsigned NULL,
  \`limite_desenvolvimento\` int unsigned NULL,
  \`limite_revisoes\` int unsigned NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`motor_provider_limits_provider_uq\` (\`provider\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

describe('Subtarefa 3 — pós-deploy fora da cota: claim DEV segue com auditoria em voo (MySQL real)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool
  let connection: PoolConnection

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [
      MOTOR_ACTIVE_EXECUTIONS_DDL,
      MOTOR_PROVIDER_LIMITS_DDL,
      // Fiel à base real: `subtarefas.provider` (development_count do gate).
      'ALTER TABLE `subtarefas` ADD COLUMN `provider` varchar(100) NULL AFTER `status`',
    ])
    connection = await pool.getConnection()
  })

  afterAll(async () => {
    connection?.release?.()
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  async function setTotalLimit(provider: string, total: number | null): Promise<void> {
    await pool.query(
      `INSERT INTO motor_provider_limits (provider, limite_execucao_total)
       VALUES (?, ?) ON DUPLICATE KEY UPDATE limite_execucao_total = VALUES(limite_execucao_total)`,
      [provider, total],
    )
  }

  async function insertLease(
    executionId: string,
    phase: 'monitor' | 'postdeploy_monitor',
    provider = 'vllm',
  ): Promise<void> {
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES (?, 1, NULL, ?, ?, 'test-model', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 20 MINUTE))`,
      [executionId, phase, provider],
    )
  }

  it('limite total=1 + lease postdeploy_monitor vivo → decisão DISPONÍVEL para development e analysis', async () => {
    await pool.query(`DELETE FROM motor_active_executions`)
    await setTotalLimit('vllm', 1)
    await insertLease('lease-pd-cap', 'postdeploy_monitor')
    try {
      await connection.beginTransaction()
      const development = await providerCapacityDecision(connection, 'vllm', 'development')
      const analysis = await providerCapacityDecision(connection, 'vllm', 'analysis')
      await connection.rollback()
      expect(development.available).toBe(true)
      expect(analysis.available).toBe(true)
    } finally {
      await pool.query(`DELETE FROM motor_active_executions WHERE execution_id='lease-pd-cap'`)
      await setTotalLimit('vllm', null)
    }
  })

  it('limite total=1 + lease monitor escritor vivo → decisão BLOQUEADA (comportamento preservado)', async () => {
    await pool.query(`DELETE FROM motor_active_executions`)
    await setTotalLimit('vllm', 1)
    await insertLease('lease-mon-cap', 'monitor')
    try {
      await connection.beginTransaction()
      const development = await providerCapacityDecision(connection, 'vllm', 'development')
      await connection.rollback()
      expect(development.available).toBe(false)
      expect(development.limitScope).toBe('provider')
      expect(development.limitValue).toBe(1)
    } finally {
      await pool.query(`DELETE FROM motor_active_executions WHERE execution_id='lease-mon-cap'`)
      await setTotalLimit('vllm', null)
    }
  })

  it('cadeia de modelos do gate: postdeploy fora da contagem → cadeia devolve provider_limit só pelo DEV em voo', async () => {
    // A cadeia DEV/ANALYSIS não muda com a subtarefa; a prova aqui é que a
    // contagem usada pela cadeia ignora o lease postdeploy: com total=1 e um
    // DEV real em voo (subtarefa 'running' com provider — é o que o gate lê em
    // development_count), a cadeia devolve provider_limit; o lease
    // postdeploy NÃO entra na conta (sem ele o resultado é idêntico).
    await pool.query(`DELETE FROM motor_active_executions`)
    await setTotalLimit('vllm', 1)
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (2, 1, 'tarefa-dev-cap', 'task-dev-cap')`,
    )
    await pool.query(
      `INSERT INTO subtarefas (id, tarefa_id, seq, titulo, status) VALUES (21, 2, 1, 'dev em voo', 'running')`,
    )
    try {
      await connection.beginTransaction()
      await pool.query(`UPDATE subtarefas SET provider='vllm' WHERE id=21`)
      const chain: ProviderChainPair[] = [{ model: 'test-model', provider: 'vllm' }]
      const semPostdeploy = await selectProviderChainPair(connection, chain, 'development')
      await connection.rollback()
      expect(semPostdeploy.kind).toBe('provider_limit')

      await connection.beginTransaction()
      await insertLease('lease-pd-cadeia', 'postdeploy_monitor')
      await pool.query(`UPDATE subtarefas SET provider='vllm' WHERE id=21`)
      const comPostdeploy = await selectProviderChainPair(connection, chain, 'development')
      await connection.rollback()
      expect(comPostdeploy).toEqual(semPostdeploy)
    } finally {
      await pool.query(`DELETE FROM motor_active_executions WHERE execution_id='lease-pd-cadeia'`)
      await pool.query(`DELETE FROM subtarefas WHERE id=21`)
      await pool.query(`DELETE FROM tarefas WHERE id=2`)
      await setTotalLimit('vllm', null)
    }
  })

  it('sem linha de limite para o provider → decisão irrestrita (auditável: auditoria nunca consulta limites)', async () => {
    await pool.query(`DELETE FROM motor_active_executions`)
    await setTotalLimit('vllm', null)
    await pool.query(`DELETE FROM motor_provider_limits WHERE provider='provider-sem-limite'`)
    await connection.beginTransaction()
    const decision = await providerCapacityDecision(connection, 'provider-sem-limite', 'development')
    await connection.rollback()
    expect(decision.available).toBe(true)
    expect(decision.limitScope).toBeNull()
  })
})
