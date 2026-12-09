// @vitest-environment node
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/MySqlTaskCoordinatorRepository.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * Incidente block 3672 (fix-vitrine-web-base-url-https-1, 07/12) — regressão
 * contra MySQL REAL do lease de análise.
 *
 * A política de capacidade por cadeia (merge 539b4e1b) fez o
 * `acquireAnalysisLease` gravar o provider do claim no lease: a statement virou
 * `INSERT INTO motor_active_executions (..., provider, ...) SELECT ..., f.provider, ...
 *  FROM tarefas t INNER JOIN task_runtime_facts f ... ON DUPLICATE KEY UPDATE
 *  ..., provider = COALESCE(VALUES(provider), provider)`.
 *
 * Em `INSERT ... SELECT` com JOIN o MySQL resolve os nomes do
 * ON DUPLICATE KEY UPDATE também contra o field list do SELECT. Como tanto
 * `motor_active_executions` quanto `task_runtime_facts` têm coluna `provider`,
 * a referência sem qualificação colide e a statement inteira morre em
 * ER_NON_UNIQ_ERROR 1052 ("Column 'provider' in field list is ambiguous") ANTES
 * de qualquer execução — toda retomada de análise falhava 3x e bloqueava a
 * tarefa (`analysis_failed`). Unit tests com DB fake nunca veem isso; só MySQL
 * real reproduz.
 *
 * (A) `acquireAnalysisLease` (método real) funciona no schema fiel: insere o
 *     lease com o provider da fato e sobrevive ao re-exec (caminho ON DUPLICATE).
 * (B) Semântica COALESCE preservada: VALUES(provider) NULL não apaga provider
 *     já gravado; VALUES(provider) presente substitui.
 * (C) Prova de mutação: a variante antiga (sem qualificar `provider`) falha
 *     exatamente com o erro 1052 do incidente.
 *
 * Ambiente: database scratch (`motor_v3_scratch*`), nunca a base do motor;
 * falha alto quando o MySQL não está disponível (mesmo padrão dos demais
 * testes `*-mysql-regression`).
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
  PRIMARY KEY (\`execution_id\`),
  KEY \`motor_active_executions_task_expiry_idx\` (\`tarefa_id\`,\`expires_at\`),
  KEY \`motor_active_executions_subtask_expiry_idx\` (\`subtarefa_id\`,\`expires_at\`),
  KEY \`motor_active_executions_provider_phase_idx\` (\`provider\`,\`phase\`,\`expires_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const LEGACY_AMBIGUOUS_SQL = `INSERT INTO motor_active_executions
  (execution_id, tarefa_id, subtarefa_id, phase, provider, started_at, heartbeat_at, expires_at)
SELECT 'exec-legacy-prova', t.id, NULL, 'analysis', f.provider, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 90 SECOND)
  FROM tarefas t
  INNER JOIN task_runtime_facts f ON f.tarefa_id = t.id
 WHERE t.external_id = 'task-prova-3672'
 LIMIT 1
 ON DUPLICATE KEY UPDATE heartbeat_at = NOW(), expires_at = VALUES(expires_at), phase = 'analysis',
   provider = COALESCE(VALUES(provider), provider)`

describe('acquireAnalysisLease — regressão MySQL real (provider ambíguo, block 3672)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool
  let repository: MySqlTaskCoordinatorRepository

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    // DDL complementar idempotente (mesmo padrão do gate de escalada):
    // `motor_active_executions` pode convergir ao suporte em sincronizações
    // futuras da schema; sem ER_TABLE_EXISTS, falha continua ALTA no demais.
    await applyScratchDdlIdempotent(pool, [MOTOR_ACTIVE_EXECUTIONS_DDL])

    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (9301, 1, 'Retomada de análise', 'task-prova-3672')`,
    )
    await pool.query(
      `INSERT INTO task_runtime_facts (tarefa_id, analysis_started_at, analysis_execution_id, provider)
       VALUES (9301, NOW(), 'exec-prova-3672-attempt-1', 'alibaba')`,
    )
    repository = new MySqlTaskCoordinatorRepository(pool)
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('(A) adquire o lease com o provider da fato e sobrevive ao re-exec (ON DUPLICATE)', async () => {
    await expect(repository.acquireAnalysisLease('task-prova-3672', 'exec-prova-3672-attempt-1', 90_000))
      .resolves.toBeUndefined()

    const [rows] = await pool.query<Array<{ provider: string | null; phase: string }>>(
      `SELECT provider, phase FROM motor_active_executions WHERE execution_id = 'exec-prova-3672-attempt-1'`,
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].phase).toBe('analysis')
    expect(rows[0].provider).toBe('alibaba')

    // Re-execução do MESMO lease: é o caminho ON DUPLICATE KEY UPDATE — o do
    // incidente. Com a referência ambígua o MySQL morria em 1052 aqui.
    await expect(repository.acquireAnalysisLease('task-prova-3672', 'exec-prova-3672-attempt-1', 90_000))
      .resolves.toBeUndefined()
  })

  it('(B) COALESCE preservado: VALUES(provider) NULL não apaga; presente substitui', async () => {
    // Fato sem provider: lease novo nasce com NULL e o re-exec mantém NULL.
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (9302, 1, 'Sem provider', 'task-prova-3672-b')`,
    )
    await pool.query(
      `INSERT INTO task_runtime_facts (tarefa_id, analysis_started_at, analysis_execution_id, provider)
       VALUES (9302, NOW(), 'exec-prova-3672-b', NULL)`,
    )
    await repository.acquireAnalysisLease('task-prova-3672-b', 'exec-prova-3672-b', 90_000)
    const [nullRows] = await pool.query<Array<{ provider: string | null }>>(
      `SELECT provider FROM motor_active_executions WHERE execution_id = 'exec-prova-3672-b'`,
    )
    expect(nullRows[0]?.provider).toBeNull()

    // Fato ganha provider depois: re-exec atualiza (COALESCE VALUES → motor).
    await pool.query(`UPDATE task_runtime_facts SET provider = 'vllm' WHERE tarefa_id = 9302`)
    await repository.acquireAnalysisLease('task-prova-3672-b', 'exec-prova-3672-b', 90_000)
    const [updated] = await pool.query<Array<{ provider: string | null }>>(
      `SELECT provider FROM motor_active_executions WHERE execution_id = 'exec-prova-3672-b'`,
    )
    expect(updated[0]?.provider).toBe('vllm')

    // E com VALUES NULL em lease que já tinha provider, o provider permanece.
    await pool.query(`UPDATE task_runtime_facts SET provider = NULL WHERE tarefa_id = 9302`)
    await repository.acquireAnalysisLease('task-prova-3672-b', 'exec-prova-3672-b', 90_000)
    const [kept] = await pool.query<Array<{ provider: string | null }>>(
      `SELECT provider FROM motor_active_executions WHERE execution_id = 'exec-prova-3672-b'`,
    )
    expect(kept[0]?.provider).toBe('vllm')
  })

  it('(C) prova de mutação: a variante antiga (sem qualificar) morre em 1052', async () => {
    await expect(pool.query(LEGACY_AMBIGUOUS_SQL)).rejects.toMatchObject({
      code: 'ER_NON_UNIQ_ERROR',
      sqlMessage: expect.stringContaining("Column 'provider' in field list is ambiguous"),
    })
  })
})
