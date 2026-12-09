// @vitest-environment node
import type { Pool, PoolConnection } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  providerCapacityDecision,
  selectProviderChainPair,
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
 * task-p2-1239 subtarefa 4 — regressão MySQL real da contagem de ANÁLISE no
 * gate de capacidade por provider (incidente 08/12/2026, tarefas 1234-1237).
 *
 * O gate reservava slots em providers diferentes mas contava apenas
 * `task_runtime_facts.analysis_started_at`: entre a reserva (lease vivo em
 * `motor_active_executions` phase='analysis') e o `started_at` — ou após um
 * `releaseAnalysisClaim`, que zera o fato e mantém o lease vivo — a vaga não
 * era contada e tarefas concorrentes esgotavam o mesmo provider sem o gate
 * perceber (prova: 1236/1237 com lease vivo e analysis_started_at NULL).
 *
 * Correção: `analysis_count` = UNIÃO deduplicada por tarefa de
 * (i) fatos de análise em curso (branch antiga) e (ii) leases vivos de
 * análise (`expires_at > NOW()`).
 *
 * Cenários cobertos (aceites da subtarefa):
 *  (A) janela fechada: lease vivo com started_at NULL conta → segunda
 *      reserva concorrente NÃO repete o provider esgotado (provider_limit);
 *  (B) sem dupla contagem: fato contado + lease vivo da MESMA tarefa = 1,
 *      e um segundo lease soma 1 ao total (limite 2 explode só no 2);
 *  (C) lease expirado não conta;
 *  (D) lease vivo sem fato algum conta;
 *  (E) fato terminal + lease vivo: conta 1 via lease (escolha conservadora
 *      documentada — o lease vence por TTL/heartbeat);
 *  (F) development_count/monitor_count inalterados pela mudança;
 *  (G) limite_execucao_total continua somando as três fases (lease de
 *      análise entra no total);
 *  (H) cenário do incidente: 3+ claims concorrentes com limite_analises=1
 *      por provider via `selectProviderChainPair` — cada um reserva um
 *      provider distinto; o quarto cai em `provider_limit`.
 *
 * Ambiente: database scratch (`motor_v3_scratch*`), nunca a base do motor;
 * falha alto quando o MySQL não está disponível (padrão mysql-regression).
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

// Fiel à migration 0087_motor_provider_limits.sql + 0123 (limite_revisoes, task-p2-1234).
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

describe('providerCapacityDecision — análise conta leases vivos (task-p2-1239/st4)', () => {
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
    // Mesmo padrão do gate de escalada: DDL complementar idempotente contra o
    // suporte compartilhado (sem ER_DUP_FIELDNAME se o scratch já trouxer a
    // coluna; falha continua ALTA para qualquer outro erro).
    await applyScratchDdlIdempotent(pool, [
      MOTOR_ACTIVE_EXECUTIONS_DDL,
      MOTOR_PROVIDER_LIMITS_DDL,
      // Fiel à migration 0088: `subtarefas.provider` existe na base real; o DDL
      // mínimo do scratch é reduzido, então a coluna do gate de development é
      // adicionada aqui (F).
      'ALTER TABLE `subtarefas` ADD COLUMN `provider` varchar(100) NULL AFTER `status`',
    ])
    connection = await pool.getConnection()
  })

  afterAll(async () => {
    connection?.release?.()
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  async function setLimit(provider: string, analises: number | null, total: number | null, desenvolvimento: number | null = null): Promise<void> {
    await connection.query(
      `INSERT INTO motor_provider_limits (provider, limite_execucao_total, limite_analises, limite_desenvolvimento)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE limite_execucao_total = VALUES(limite_execucao_total),
         limite_analises = VALUES(limite_analises), limite_desenvolvimento = VALUES(limite_desenvolvimento)`,
      [provider, total, analises, desenvolvimento],
    )
  }

  async function insertTask(id: number): Promise<void> {
    await connection.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (?, 1, ?, ?)`,
      [id, `tarefa ${id}`, `task-1239-st4-${id}`],
    )
  }

  async function insertFact(tarefaId: number, opts: {
    provider: string | null
    startedAt?: 'NOW()' | 'NULL'
    executionId?: string | null
    terminal?: string | null
  }): Promise<void> {
    await insertTask(tarefaId)
    await connection.query(
      `INSERT INTO task_runtime_facts (tarefa_id, provider, analysis_started_at, analysis_execution_id, terminal_status)
       VALUES (?, ?, ${opts.startedAt ?? 'NOW()'}, ?, ?)`,
      [tarefaId, opts.provider, opts.executionId ?? `exec-${tarefaId}`, opts.terminal ?? null],
    )
  }

  async function insertLease(executionId: string, tarefaId: number, provider: string, opts: {
    phase?: string
    expires?: string
  } = {}): Promise<void> {
    await connection.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, started_at, heartbeat_at, expires_at)
       VALUES (?, ?, NULL, ?, ?, NOW(), NOW(), ${opts.expires ?? 'DATE_ADD(NOW(), INTERVAL 90 SECOND)'})`,
      [executionId, tarefaId, opts.phase ?? 'analysis', provider],
    )
  }

  it('(A) janela reserva→started_at: lease vivo com started_at NULL conta e o provider esgotado não é liberado', async () => {
    await setLimit('prov-janela', 1, null)
    // Fato do jeito que o incidente via: provider gravado, started_at/execution NULL
    // (liberado por retry), lease da MESMA vaga ainda vivo.
    await insertFact(9401, { provider: 'prov-janela', startedAt: 'NULL', executionId: null })
    await insertLease('exec-9401-live', 9401, 'prov-janela')

    const decision = await providerCapacityDecision(connection, 'prov-janela', 'analysis')
    expect(decision).toEqual({ available: false, limitScope: 'provider', limitValue: 1 })
  })

  it('(B) sem dupla contagem: fato + lease vivo da mesma tarefa contam 1; segundo lease soma', async () => {
    await setLimit('prov-dup', 2, null)
    await insertFact(9402, { provider: 'prov-dup', startedAt: 'NOW()', executionId: 'exec-9402' })
    await insertLease('exec-9402', 9402, 'prov-dup')
    expect((await providerCapacityDecision(connection, 'prov-dup', 'analysis')).available).toBe(true)

    // Segunda tarefa com lease vivo no mesmo provider → 2 vagas → esgota.
    await insertLease('exec-9403', 9403, 'prov-dup')
    const saturated = await providerCapacityDecision(connection, 'prov-dup', 'analysis')
    expect(saturated).toEqual({ available: false, limitScope: 'provider', limitValue: 2 })
  })

  it('(C) lease expirado não conta', async () => {
    await setLimit('prov-exp', 1, null)
    await insertLease('exec-9404-old', 9404, 'prov-exp', { expires: 'DATE_SUB(NOW(), INTERVAL 5 SECOND)' })
    expect((await providerCapacityDecision(connection, 'prov-exp', 'analysis')).available).toBe(true)
  })

  it('(D) lease vivo sem fato na tarefa conta (vaga sempre visível ao gate)', async () => {
    await setLimit('prov-semfato', 1, null)
    await insertLease('exec-9405-only', 9405, 'prov-semfato')
    expect((await providerCapacityDecision(connection, 'prov-semfato', 'analysis')).available).toBe(false)
  })

  it('(E) fato terminal + lease vivo: conta 1 via lease (conservador, documentado)', async () => {
    await setLimit('prov-term', 1, null)
    await insertFact(9406, { provider: 'prov-term', startedAt: 'NOW()', executionId: 'exec-9406', terminal: 'completed' })
    await insertLease('exec-9406', 9406, 'prov-term')
    expect((await providerCapacityDecision(connection, 'prov-term', 'analysis')).available).toBe(false)
  })

  it('(F) development_count e monitor_count inalterados pela UNIÃO de análise', async () => {
    await setLimit('prov-dev', 5, null, 1)
    await insertTask(9407)
    await connection.query(
      `INSERT INTO subtarefas (tarefa_id, seq, titulo, status, provider) VALUES (9407, 1, 'dev', 'running', 'prov-dev')`,
    )
    // development vê a subtarefa (limite 1 → saturado)...
    const dev = await providerCapacityDecision(connection, 'prov-dev', 'development')
    expect(dev).toEqual({ available: false, limitScope: 'provider', limitValue: 1 })
    // ...e análise, com limite 5 e nenhuma vaga de análise, continua livre.
    expect((await providerCapacityDecision(connection, 'prov-dev', 'analysis')).available).toBe(true)

    await setLimit('prov-mon', 5, null, null)
    await insertLease('exec-monitor-live', 9408, 'prov-mon', { phase: 'monitor' })
    const mon = await providerCapacityDecision(connection, 'prov-mon', 'monitor')
    expect(mon.available).toBe(true) // monitor não tem limite próprio no gate (fase monitor usa total)
    const [monRows] = await connection.query<Array<{ monitor_count: number | string }>>(
      `SELECT
         (SELECT COUNT(*) FROM motor_active_executions e
           WHERE e.provider = 'prov-mon' AND e.phase IN ('monitor', 'postdeploy_monitor') AND e.expires_at > NOW()) AS monitor_count`,
    )
    expect(Number(monRows[0]?.monitor_count ?? 0)).toBe(1)
    // lease de monitor não entra na contagem de ANÁLISE (só phase='analysis').
    expect((await providerCapacityDecision(connection, 'prov-mon', 'analysis')).available).toBe(true)
  })

  it('(G) limite_execucao_total soma as três fases (lease de análise incluso)', async () => {
    await setLimit('prov-total', null, 2, 1)
    await insertTask(9409)
    await connection.query(
      `INSERT INTO subtarefas (tarefa_id, seq, titulo, status, provider) VALUES (9409, 1, 'dev', 'running', 'prov-total')`,
    )
    await insertLease('exec-9410-analysis', 9410, 'prov-total')
    const decision = await providerCapacityDecision(connection, 'prov-total', 'analysis')
    expect(decision).toEqual({ available: false, limitScope: 'provider', limitValue: 2 })
  })

  it('(H) incidente 08/12: 3+ claims concorrentes com limite_analises=1 reservam providers distintos; 4º cai em provider_limit', async () => {
    await setLimit('pv-a', 1, null)
    await setLimit('pv-b', 1, null)
    await setLimit('pv-c', 1, null)
    const chain = [
      { model: 'pv-a/qwen4-35b-a3b', provider: null },
      { model: 'pv-b/deepseek-v4', provider: null },
      { model: 'pv-c/alibaba-qwen', provider: null },
    ]

    // Claim 1: cabeça da cadeia livre → pv-a. Reserva = lease vivo (o claim
    // grava provider no fato e o worker abre o lease; aqui só o lease importa
    // para a contagem concorrente).
    const first = await selectProviderChainPair(connection, chain, 'analysis')
    expect(first).toEqual({ kind: 'selected', model: 'pv-a/qwen4-35b-a3b', provider: 'pv-a' })
    await insertLease('exec-h1', 9421, 'pv-a')

    // Claim 2 concorrente ANTES de qualquer analysis_started_at em pv-a:
    // pv-a está saturado pelo lease vivo → troca para pv-b.
    const second = await selectProviderChainPair(connection, chain, 'analysis')
    expect(second).toEqual({ kind: 'selected', model: 'pv-b/deepseek-v4', provider: 'pv-b' })
    await insertLease('exec-h2', 9422, 'pv-b')

    // Claim 3 → pv-c.
    const third = await selectProviderChainPair(connection, chain, 'analysis')
    expect(third).toEqual({ kind: 'selected', model: 'pv-c/alibaba-qwen', provider: 'pv-c' })
    await insertLease('exec-h3', 9423, 'pv-c')

    // Claim 4: todos os providers da cadeia esgotados por leases vivos →
    // espera recuperável provider_limit (nunca dispatch cego no pv-a lotado).
    const fourth = await selectProviderChainPair(connection, chain, 'analysis')
    expect(fourth.kind).toBe('provider_limit')
  })
})
