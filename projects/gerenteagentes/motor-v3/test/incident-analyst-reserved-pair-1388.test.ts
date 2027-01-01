// @vitest-environment node
/**
 * Regressão do incidente 28/12 (tarefa fix-analyst-reserva-pre-claim, subtarefa 3):
 * a ordem 1 da cadeia ANALYST (llama-cpu-qwen4, limite_analises=1) está SATURADA;
 * o claim precisa reservar o próximo par LIVRE (deepseek/deepseek-v4-flash) e a
 * sessão de análise precisa abrir com EXATAMENTE esse modelo — não com a cabeça
 * da cadeia. Cobre o caminho MySQL real (claim → reserved_model no fato) ligado
 * ao runner (resolver de pares + ordem da cadeia) e a guarda de coerência
 * par (provider, model) persistido sem mistura.
 */
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/MySqlTaskCoordinatorRepository.js'
import {
  createAnalystModelChainPairResolver,
  loadAnalystChainPairs,
  orderChainPairsFromReserved,
} from '../src/analysis/AnalystModelChain.js'
import { ConsoleAnalystRunner } from '../src/analysis/ConsoleAnalystRunner.js'
import { derivePairProvider, providerCapacityDecision } from '../src/execution/ProviderCapacity.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()

const MOTOR_ACTIVE_EXECUTIONS_DDL = `CREATE TABLE \`motor_active_executions\` (
  \`execution_id\` varchar(128) NOT NULL,
  \`tarefa_id\` int NOT NULL,
  \`subtarefa_id\` int DEFAULT NULL,
  \`phase\` varchar(32) NOT NULL,
  \`provider\` varchar(64) DEFAULT NULL,
  \`model\` varchar(128) DEFAULT NULL,
  \`started_at\` datetime NOT NULL,
  \`heartbeat_at\` datetime DEFAULT NULL,
  \`expires_at\` datetime DEFAULT NULL,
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

const MOTOR_MODEL_COOLDOWN_DDL = `CREATE TABLE \`motor_model_cooldown\` (
  \`id\` int NOT NULL AUTO_INCREMENT,
  \`model\` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  \`reason\` varchar(100) NOT NULL,
  \`until\` timestamp NOT NULL,
  \`occurrences\` int NOT NULL DEFAULT '1',
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  KEY \`motor_model_cooldown_model_until_idx\` (\`model\`,\`until\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const REALTIME_EVENT_OUTBOX_DDL = `CREATE TABLE \`realtime_event_outbox\` (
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
  UNIQUE KEY \`realtime_event_outbox_event_id_uq\` (\`event_id\`),
  KEY \`realtime_event_outbox_task_order_idx\` (\`task_id\`,\`per_task_seq\`),
  KEY \`realtime_event_outbox_pending_idx\` (\`delivery_status\`,\`task_id\`,\`per_task_seq\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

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

const PROJECT_MODEL_SELECTION_DDL = `CREATE TABLE \`project_model_selection\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`project_slug\` varchar(128) NOT NULL,
  \`tipo\` varchar(32) NOT NULL,
  \`model\` varchar(200) NOT NULL,
  \`provider\` varchar(100) DEFAULT NULL,
  \`ordem\` int NOT NULL DEFAULT 1,
  \`enabled\` tinyint(1) NOT NULL DEFAULT 1,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uq_project_model_selection\` (\`project_slug\`,\`tipo\`,\`ordem\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const PROJETOS_CAPTADOS_DDL = `CREATE TABLE \`projetos_captados\` (
  \`id\` int NOT NULL AUTO_INCREMENT,
  \`nome\` varchar(200) DEFAULT NULL,
  \`slug\` varchar(128) NOT NULL,
  \`agente_id\` int DEFAULT NULL,
  \`setup_status\` varchar(32) DEFAULT 'pending',
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

/** Cadeia ANALYST do projeto 640 (nomes puros; provider na coluna do par). */
const CHAIN_PAIRS = [
  { model: 'qwen4-35b-a3b-cpu', provider: 'llama-cpu-qwen4' },
  { model: 'deepseek-v4-flash', provider: 'deepseek' },
]

function consoleApiMirroringFirstModel() {
  let statusCalls = 0
  const PLAN = JSON.stringify({
    subtarefas: [{ seq: 1, titulo: 'S', scope: 'E', acceptance_criteria: ['OK'], deliverables: ['D'], requirements_covered: ['REQ-1'], depends_on: [] }],
    requirements: [{ id: 'REQ-1', description: 'R' }], coverage: [{ requirement_id: 'REQ-1', subtasks: [1] }],
  })
  return {
    createSession: vi.fn(async () => ({ sessionId: `s-${Math.random()}`, sessionKey: 'k', agentId: 'a' })),
    sendMessage: vi.fn(async () => {}),
    getSessionStatus: vi.fn().mockImplementation(async () => {
      const n = statusCalls++
      return { isComplete: true, lastResponse: n % 2 === 0 ? 'CONTEXTO_RECEBIDO' : PLAN }
    }),
  } as any
}

describe('incidente 28/12 — claim reserva o par livre e a sessão abre com o modelo reservado', () => {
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
    await applyScratchDdlIdempotent(pool, [
      MOTOR_ACTIVE_EXECUTIONS_DDL, MOTOR_PROVIDER_LIMITS_DDL, MOTOR_MODEL_COOLDOWN_DDL,
      PROJECT_MODEL_SELECTION_DDL, PROJETOS_CAPTADOS_DDL, MOTOR_CONFIGURACOES_DDL, REALTIME_EVENT_OUTBOX_DDL,
    ])
    connection = await pool.getConnection()
    repository = new MySqlTaskCoordinatorRepository(pool)
    await connection.query(`INSERT INTO projetos_captados (id, nome, slug, agente_id, setup_status) VALUES (640, 'Gerente de Agentes', 'gerenteagentes', 1, 'verified')`)
    await connection.query(
      `INSERT INTO project_model_selection (project_slug, tipo, model, provider, ordem, enabled) VALUES
       ('gerenteagentes', 'ANALYST', 'qwen4-35b-a3b-cpu', 'llama-cpu-qwen4', 1, 1),
       ('gerenteagentes', 'ANALYST', 'deepseek-v4-flash', 'deepseek', 2, 1)` as any,
    )
  })

  afterAll(async () => {
    connection?.release?.()
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('(1) ordem 1 satura (limite 1 + sessão viva) e o claim reserva o par da ordem 2; fato grava o modelo reservado', async () => {
    await connection.query(
      `INSERT INTO motor_provider_limits (provider, limite_execucao_total, limite_analises) VALUES
       ('llama-cpu-qwen4', NULL, 1), ('deepseek', NULL, 1)
       ON DUPLICATE KEY UPDATE limite_analises = VALUES(limite_analises)`,
    )
    // Limites globais/projeto explícitos: sem isso o claim cai em capacity_waiting
    // por limite global (motor_configuracoes vazia) antes de chegar ao provider.
    await connection.query(
      `INSERT INTO motor_configuracoes (chave, tipo, valor, valor_padrao, regra_validacao, descricao) VALUES
       ('motor.max_workers', 'number', CAST('5' AS JSON), CAST('1' AS JSON), 'numero', 'teste 1388'),
       ('motor.max_workers_per_project', 'number', CAST('5' AS JSON), CAST('1' AS JSON), 'numero', 'teste 1388'),
       ('deploy_drain_threshold_minutes', 'number', CAST('0' AS JSON), CAST('0' AS JSON), 'numero', 'teste 1388'),
       ('motor.deploy.drain.integrationQueue', 'number', CAST('0' AS JSON), CAST('0' AS JSON), 'numero', 'teste 1388')
       ON DUPLICATE KEY UPDATE valor = VALUES(valor)`,
    )
    await connection.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (701, 640, 'tarefa 701', 'task-1388-2459-a')`,
    )
    await connection.query(
      `INSERT INTO task_runtime_facts (tarefa_id, provider, reserved_model, analysis_started_at, analysis_execution_id, terminal_status)
       VALUES (701, 'llama-cpu-qwen4', 'qwen4-35b-a3b-cpu', NOW(), 'exec-busy', NULL)`,
    )
    await connection.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES ('exec-busy', 700, NULL, 'analysis', 'llama-cpu-qwen4', 'qwen4-35b-a3b-cpu', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 90 SECOND))`,
    )

    await connection.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (702, 640, 'tarefa 702', 'task-1388-2459-b')`,
    )
    const claim = await repository.claimAnalysis('702', 'exec-fresh')
    expect(claim).not.toBe(false)
    const reservation = claim as Exclude<typeof claim, boolean | 'capacity_waiting' | 'provider_limit_held'>
    expect(reservation.provider).toBe('deepseek')
    expect(reservation.reservedModel).toBe('deepseek-v4-flash')

    const [facts] = await connection.query<Array<RowDataPacket & { provider: string | null; reserved_model: string | null }>>(
      `SELECT provider, reserved_model FROM task_runtime_facts WHERE analysis_execution_id = 'exec-fresh' LIMIT 1`,
    )
    expect(facts[0].provider).toBe('deepseek')
    expect(facts[0].reserved_model).toBe('deepseek-v4-flash')
  })

  it('(2) a sessão de análise abre com EXATAMENTE o modelo reservado (não a cabeça da cadeia saturada)', async () => {
    const pairs = await loadAnalystChainPairs(pool, 'gerenteagentes')
    expect(pairs).toEqual(CHAIN_PAIRS)

    const ordered = orderChainPairsFromReserved(pairs, 'deepseek-v4-flash')
    expect(ordered[0]).toEqual({ model: 'deepseek-v4-flash', provider: 'deepseek' })

    const api = consoleApiMirroringFirstModel()
    const runner = new ConsoleAnalystRunner(api, {
      workspacePreflight: false, pollIntervalMs: 0,
      modelChainPairResolver: createAnalystModelChainPairResolver(pool),
      promptResolver: { resolve: async () => ({ text: 'prompt', contractText: '', contractSchema: undefined }) },
    })

    await runner.start({
      taskId: '702', title: 'Análise', description: 'Hardening', taskType: 'desenvolvimento',
      agentId: 'a', projectSlug: 'gerenteagentes', repoPath: '/repo', status: 'planned', paused: false,
      terminal: false, analysisStartedAt: null, subtaskCount: 0,
      reservedProvider: 'deepseek', reservedModel: 'deepseek-v4-flash',
    }, 'exec-fresh')

    const sessionInput = api.createSession.mock.calls[0]?.[0]
    expect(sessionInput.model).toBe('deepseek-v4-flash')
    expect(sessionInput.key).toContain('analysis-deepseek-v4-flash-')
    expect(JSON.stringify(sessionInput)).not.toContain('qwen4-35b-a3b-cpu')
  })

  it('(3) guarda de coerência: o par persistido nunca mistura provider de um com model de outro', async () => {
    const byModel = new Map([
      ['qwen4-35b-a3b-cpu', 'llama-cpu-qwen4'],
      ['deepseek-v4-flash', 'deepseek'],
    ])
    const pairs = CHAIN_PAIRS.map(pair => ({
      model: pair.model,
      provider: derivePairProvider({ model: pair.model, provider: pair.provider as string | null }),
    }))
    for (const pair of pairs) {
      expect(pair.provider).toBe(byModel.get(pair.model))
    }
    // O par EFETIVO (deepseek) é quem conta: o claim anterior já ocupou a única
    // vaga de análise dele, então a decisão AGORA é limitScope='provider' com
    // limitValue=1 — prova viva de que a contagem segue o par efetivo (antes o
    // slot ficava fantasma no provider reservado e este provider nunca contava).
    const decision = await providerCapacityDecision(connection, 'deepseek', 'analysis')
    expect(decision.available).toBe(false)
    expect(decision.limitScope).toBe('provider')
    expect(decision.limitValue).toBe(1)
    // Prova negativa: nome puro sem a coluna provider não deriva provider — é o
    // que causava o slot fantasma (sessão rodando fora da contagem).
    expect(derivePairProvider({ model: 'deepseek-v4-flash', provider: null })).toBeNull()
  })
})
