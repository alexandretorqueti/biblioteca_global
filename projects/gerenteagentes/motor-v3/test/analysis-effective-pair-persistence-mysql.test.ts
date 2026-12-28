// @vitest-environment node
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { providerCapacityDecision } from '../src/execution/ProviderCapacity.js'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/MySqlTaskCoordinatorRepository.js'
import {
  createAnalystProviderModelMismatchAlert,
  type ProviderModelMismatchEvent,
} from '../src/analysis/ProviderModelMismatchAlert.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * task-p2-1381 subtarefa 2 — "Limites por provider": persistência do par
 * EFETIVO (provider/modelo) da sessão de análise.
 *
 * Um fallback legítimo (erro/429/cooldown) faz a sessão rodar modelo de outro
 * provider depois da reserva. Antes desta mudança `task_runtime_facts.provider`
 * e o lease continuavam no par reservado: `providerCapacityDecision` contava a
 * vaga sob o provider antigo (slot fantasma) e o provider REAL em execução
 * ficava sem contagem (limite violado — vários llama-cpu simultâneos).
 *
 * Cenários cobertos (aceites da subtarefa):
 *  (1) antes do fallback a vaga conta no provider reservado e o efetivo está livre;
 *  (2) `persistEffectiveAnalysisPair` grava o par efetivo no fato (UPDATE
 *      condicional único) e move o lease junto, devolvendo o par anterior;
 *  (3) depois, `providerCapacityDecision` conta a sessão sob o provider EFETIVO
 *      e o provider antigo LIBERA a vaga (sem slot fantasma);
 *  (4) sem dupla contagem: fato + lease da mesma tarefa contam exatamente 1 no
 *      provider efetivo (deduplicação por tarefa_id da UNIÃO íntegra);
 *  (5) execução desconhecida ou fato terminal → applied=false, nada muda
 *      (sem corrida com o claim: claim só casa analysis_execution_id IS NULL);
 *  (6) o alerta `provider_model_mismatch` continua emitido comparando reserva
 *      (parâmetro capturado antes da persistência) × par efetivo persistido.
 *
 * Ambiente: database scratch (`motor_v3_scratch*`), nunca a base do motor;
 * falha alto quando o MySQL não está disponível (padrão mysql-regression).
 */

const env = resolveMotorMySqlEnv()

// Mesma DDL complementar do precedente analysis-lease-capacity-count-mysql-regression
// (motor_active_executions não entra no schema scratch compartilhado).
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

// Fiel à migration 0087_motor_provider_limits.sql (mesma DDL do gate).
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

describe('persistEffectiveAnalysisPair — contagem segue o provider REAL (task-p2-1381/st2)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool
  let connection: PoolConnection
  let repository: MySqlTaskCoordinatorRepository

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [MOTOR_ACTIVE_EXECUTIONS_DDL, MOTOR_PROVIDER_LIMITS_DDL])
    connection = await pool.getConnection()
    repository = new MySqlTaskCoordinatorRepository(pool)
  })

  afterAll(async () => {
    connection?.release?.()
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  async function setLimit(provider: string, analises: number | null): Promise<void> {
    await connection.query(
      `INSERT INTO motor_provider_limits (provider, limite_execucao_total, limite_analises)
       VALUES (?, NULL, ?)
       ON DUPLICATE KEY UPDATE limite_analises = VALUES(limite_analises)`,
      [provider, analises],
    )
  }

  /** Reserva no jeito que o gate deixa: fato reservado + lease semeado. */
  async function seedReservedAnalysis(tarefaId: number, executionId: string, provider: string, model: string): Promise<void> {
    await connection.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (?, 1, ?, ?)`,
      [tarefaId, `tarefa ${tarefaId}`, `task-1381-st2-${tarefaId}`],
    )
    await connection.query(
      `INSERT INTO task_runtime_facts (tarefa_id, provider, reserved_model, analysis_started_at, analysis_execution_id, terminal_status)
       VALUES (?, ?, ?, NOW(), ?, NULL)`,
      [tarefaId, provider, model, executionId],
    )
    await connection.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES (?, ?, NULL, 'analysis', ?, ?, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 90 SECOND))`,
      [executionId, tarefaId, provider, model],
    )
  }

  async function factRow(executionId: string): Promise<RowDataPacket & { provider: string | null; reserved_model: string | null }> {
    const [rows] = await connection.query<Array<RowDataPacket & { provider: string | null; reserved_model: string | null }>>(
      `SELECT f.provider, f.reserved_model FROM task_runtime_facts f
        INNER JOIN tarefas t ON t.id = f.tarefa_id
        WHERE f.analysis_execution_id = ? LIMIT 1`,
      [executionId],
    )
    return rows[0]
  }

  it('(1)-(4) fallback cross-provider: contagem migra do reservado para o efetivo, vaga antiga liberada, sem dupla contagem', async () => {
    await setLimit('pv-res', 1)
    await setLimit('pv-efe', 1)
    await seedReservedAnalysis(9501, 'exec-9501', 'pv-res', 'pv-res/model-a')

    // (1) Antes do fallback: a vaga conta no provider RESERVADO; o efetivo está livre.
    expect(await providerCapacityDecision(connection, 'pv-res', 'analysis'))
      .toEqual({ available: false, limitScope: 'provider', limitValue: 1 })
    expect((await providerCapacityDecision(connection, 'pv-efe', 'analysis')).available).toBe(true)

    // (2) Sessão roda modelo de outro provider (fallback) → persiste o par efetivo.
    const result = await repository.persistEffectiveAnalysisPair('exec-9501', 'pv-efe', 'pv-efe/model-b')
    expect(result).toEqual({ applied: true, previousProvider: 'pv-res', previousModel: 'pv-res/model-a' })

    // Fato e lease carregam agora o par efetivo.
    const fact = await factRow('exec-9501')
    expect(fact.provider).toBe('pv-efe')
    expect(fact.reserved_model).toBe('pv-efe/model-b')
    const [leases] = await connection.query<Array<RowDataPacket & { provider: string | null; model: string | null }>>(
      `SELECT provider, model FROM motor_active_executions WHERE execution_id = 'exec-9501'`,
    )
    expect(leases[0]).toMatchObject({ provider: 'pv-efe', model: 'pv-efe/model-b' })

    // (3) Depois do fallback: providerCapacityDecision conta a sessão sob o
    // provider EFETIVO (limite 1 → esgotado) e o provider ANTIGO libera a vaga.
    expect(await providerCapacityDecision(connection, 'pv-efe', 'analysis'))
      .toEqual({ available: false, limitScope: 'provider', limitValue: 1 })
    expect((await providerCapacityDecision(connection, 'pv-res', 'analysis')).available).toBe(true)

    // (4) Sem dupla contagem: fato + lease da MESMA tarefa no pv-efe contam
    // exatamente 1 — com limite 2 a vaga continua disponível (< 2).
    await setLimit('pv-efe', 2)
    expect((await providerCapacityDecision(connection, 'pv-efe', 'analysis')).available).toBe(true)
  })

  it('(5) execução desconhecida → applied=false e nada é gravado', async () => {
    const result = await repository.persistEffectiveAnalysisPair('exec-inexistente', 'pv-x', 'pv-x/model')
    expect(result).toEqual({ applied: false, previousProvider: null, previousModel: null })
  })

  it('(5b) fato terminal não é reescrito (claim/release já encerraram a análise)', async () => {
    await seedReservedAnalysis(9502, 'exec-9502', 'pv-res2', 'pv-res2/model-a')
    await connection.query(
      `UPDATE task_runtime_facts SET terminal_status = 'completed' WHERE analysis_execution_id = 'exec-9502'`,
    )
    const result = await repository.persistEffectiveAnalysisPair('exec-9502', 'pv-efe2', 'pv-efe2/model')
    expect(result.applied).toBe(false)
    const fact = await factRow('exec-9502')
    expect(fact.provider).toBe('pv-res2')
  })

  it('(6) alerta provider_model_mismatch: reserva × par efetivo persistido continua emitido', async () => {
    await seedReservedAnalysis(9503, 'exec-9503', 'pv-res3', 'pv-res3/model-a')
    const events: ProviderModelMismatchEvent[] = []
    const alert = createAnalystProviderModelMismatchAlert(pool, e => events.push(e))

    const persisted = await repository.persistEffectiveAnalysisPair('exec-9503', 'pv-efe3', 'pv-efe3/model-b')
    // Comparando reserva (capturada antes) × par efetivo persistido → emite.
    const event = await alert({
      taskId: 'task-1381-st2-9503',
      executionId: 'exec-9503',
      tarefaId: 9503,
      effectiveModel: 'pv-efe3/model-b',
      reservedProvider: persisted.previousProvider,
    })
    expect(event).toMatchObject({ reservedProvider: 'pv-res3', effectiveProvider: 'pv-efe3' })
    expect(events).toHaveLength(1)

    // Sem o parâmetro, a releitura do fato (já efetivo) NÃO veria divergência —
    // prova de que o parâmetro capturado é o que preserva a observabilidade.
    events.length = 0
    expect(await alert({
      taskId: 'task-1381-st2-9503',
      executionId: 'exec-9503',
      tarefaId: 9503,
      effectiveModel: 'pv-efe3/model-b',
    })).toBeNull()
    expect(events).toHaveLength(0)
  })
})
