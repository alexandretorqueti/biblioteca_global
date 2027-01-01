/**
 * Regressão MySQL REAL do gate de capacidade pré-start da escalada
 * (task-p2-1240 subtarefa 2 — paridade claim/escalada; 6ª recorrência da classe
 * "contar por uma porta, usar por outra").
 *
 * O que este arquivo prova contra um MySQL real (base scratch isolada, nunca a
 * de produção):
 *  A) escalada aponta para provider no limite → `decideEscalationCapacity`
 *     devolve `provider_hold` ANTES de qualquer sessão do destino e o park do
 *     consumidor persiste a retomada: subtarefa pending + provider NULL, wait
 *     `provider_limit` (motor_execution_wait_queue + task_runtime_facts), lease
 *     DEV removida, wake reemitido, nenhum FAILED publicado, nenhuma sessão do
 *     provider de destino criada;
 *  B) cota livre no destino → troca efetiva atualiza lease (motor_active_
 *     executions.model/provider) + `subtarefas.provider` ANTES do start (a
 *     evidência é capturada DENTRO da chamada de createSession do modelo novo)
 *     e emite o evento de auditoria `provider_model_mismatch` (reservado ×
 *     efetivo);
 *  C) legado sem hook (mensagem antiga sem reservedModel/provider) e cadeia sem
 *     linha em motor_provider_limits → gate não retém nada e a execução segue;
 *  D) same-provider (candidato com provider == contado) → `decide` nunca é
 *     consultado e a contagem não dobra (nenhuma segunda lease/row de wait).
 *
 * Molde de ambiente: `mysql-regression-support.ts` (env MOTOR_MYSQL_ e MYSQL_* →
 * defaults do compose; database scratch `motor_v3_scratch<char>`; falha ALTO
 * sem MySQL — sem skip silencioso). As primitivas do launcher são mock (o LA
 * OpenClaw real não pertence ao teste); TUDO que toca o MySQL é o repositório
 * real da subtarefa 1 (decide/park/chain/lease/wake) rodando contra a schema.
 *
 * Divergências documentadas da schema real (projeto_640, dump 2026-12-09):
 *  - `motor_provider_limits` recebe `limite_revisoes` (a base real ainda NÃO
 *    tem a coluna — ela pertence ao lineage task-p2-1234, já mergeado NESTE
 *    HEAD via 321169c7; quando o 1234 for para a base, a migração da coluna é
 *    pré-requisito do deploy, senão todo gate de capacidade quebra com
 *    ER_BAD_FIELD_ERROR — registrado no relatório da subtarefa);
 *  - FOREIGN KEYs removidas (mesma redução canônica do suporte);
 *  - `subtarefas` recebe por ALTER idempotente (helper `applyScratchDdlIdempotent`)
 *    as colunas que o caminho de escalada lê (provider/completion_kind/
 *    workspace_status);
 *  - `tarefas.funcionalidade_id` NÃO é mais adicionada aqui: desde fe7c46fe a
 *    coluna já vem no MOTOR_SCRATCH_DDL (sincronizado com a base real) — o ALTER
 *    duplicado era a causa do ER_DUP_FIELDNAME que reprovou o gate pre_deploy do
 *    batch deploy-f437788d. `limite_revisoes`/`motor_provider_limits` permanecem
 *    coerentes com o CREATE local deste teste (a coluna ainda pertence apenas ao
 *    lineage task-p2-1234).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'

import { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { EscalationCapacityHook } from '../src/worker-launcher/WorkerLauncher.js'
import type { PrimitiveContext } from '../src/primitives/types.js'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import type { SubtaskExecutionContext } from '../src/execution/DevelopmentExecutionRepository.js'
import { derivePairProvider } from '../src/execution/ProviderCapacity.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  applyScratchSchema,
  applyScratchDdlIdempotent,
  resolveMotorMySqlEnv,
  type MotorMySqlEnv,
} from './mysql-regression-support'

// Primitivas do launcher (OpenClaw/LA) são mock por arquivo — o WorkerLauncher
// as importa do módulo de primitivas; o MySQL é real em tudo que importa.
vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

const ADDITIONAL_DDL: readonly string[] = [
  // Colunas que o caminho de escalada lê/em subtarefas (base do suporte é
  // reduzida ao batchSelect histórico). Aplicadas via helper idempotente —
  // `funcionalidade_id` em `tarefas` NÃO figura aqui: desde a sincronização do
  // MOTOR_SCRATCH_DDL com a base real (fe7c46fe) a coluna já é criada pelo
  // suporte, e o ALTER duplicado derrubava o beforeAll com ER_DUP_FIELDNAME.
  `ALTER TABLE \`subtarefas\`
     ADD COLUMN \`provider\` varchar(100) NULL,
     ADD COLUMN \`completion_kind\` varchar(64) NULL,
     ADD COLUMN \`workspace_status\` varchar(32) NULL`,

  `CREATE TABLE IF NOT EXISTS \`motor_provider_limits\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`provider\` varchar(100) NOT NULL,
    \`limite_execucao_total\` int unsigned DEFAULT NULL,
    \`limite_analises\` int unsigned DEFAULT NULL,
    \`limite_desenvolvimento\` int unsigned DEFAULT NULL,
    \`limite_revisoes\` int unsigned DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_provider_limits_provider_uq\` (\`provider\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS \`project_model_selection\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`project_slug\` varchar(128) NOT NULL,
    \`tipo\` enum('DEV','ANALYST','MONITOR') NOT NULL,
    \`ordem\` int NOT NULL,
    \`provider\` varchar(200) NOT NULL,
    \`model\` varchar(200) NOT NULL,
    \`enabled\` tinyint(1) NOT NULL DEFAULT '1',
    \`created_at\` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`uq_project_model_selection\` (\`project_slug\`,\`tipo\`,\`ordem\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS \`motor_model_cooldown\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`model\` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
    \`reason\` varchar(100) NOT NULL,
    \`until\` timestamp NOT NULL,
    \`occurrences\` int NOT NULL DEFAULT '1',
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`motor_model_cooldown_model_until_idx\` (\`model\`,\`until\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS \`motor_active_executions\` (
    \`execution_id\` varchar(200) NOT NULL,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`subtarefa_id\` bigint unsigned DEFAULT NULL,
    \`phase\` varchar(20) NOT NULL,
    \`provider\` varchar(100) DEFAULT NULL,
    \`model\` varchar(200) DEFAULT NULL,
    \`started_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`heartbeat_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`expires_at\` timestamp NOT NULL,
    PRIMARY KEY (\`execution_id\`),
    KEY \`motor_active_executions_task_expiry_idx\` (\`tarefa_id\`,\`expires_at\`),
    KEY \`motor_active_executions_subtask_expiry_idx\` (\`subtarefa_id\`,\`expires_at\`),
    KEY \`motor_active_executions_provider_phase_idx\` (\`provider\`,\`phase\`,\`expires_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS \`motor_execution_wait_queue\` (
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
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS \`motor_agent_sessions\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`subtarefa_id\` bigint unsigned NOT NULL,
    \`agent_id\` varchar(100) NOT NULL,
    \`model\` varchar(200) NOT NULL,
    \`session_key\` varchar(300) NOT NULL,
    \`runtime_session_id\` varchar(300) DEFAULT NULL,
    \`status\` varchar(30) NOT NULL DEFAULT 'active',
    \`purpose\` varchar(30) NOT NULL DEFAULT 'development',
    \`opened_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`last_activity_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`no_progress_touch_count\` int unsigned NOT NULL DEFAULT '0',
    \`completion_nudge_count\` int unsigned NOT NULL DEFAULT '0',
    \`completion_nudged_at\` timestamp NULL DEFAULT NULL,
    \`approved_at\` timestamp NULL DEFAULT NULL,
    \`closed_at\` timestamp NULL DEFAULT NULL,
    \`close_reason\` varchar(100) DEFAULT NULL,
    \`tool_result_chars_total\` bigint unsigned DEFAULT NULL,
    \`estimated_prompt_tokens_max\` bigint unsigned DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_agent_sessions_key_unique\` (\`session_key\`),
    KEY \`motor_agent_sessions_subtask_status_idx\` (\`subtarefa_id\`,\`status\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS \`realtime_event_outbox\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`event_id\` varchar(36) NOT NULL,
    \`task_id\` bigint unsigned NOT NULL,
    \`source_task_id\` varchar(64) DEFAULT NULL,
    \`project_id\` bigint unsigned NOT NULL,
    \`subtask_id\` bigint unsigned DEFAULT NULL,
    \`type\` varchar(100) NOT NULL,
    \`previous_status\` varchar(40) DEFAULT NULL,
    \`status\` varchar(40) DEFAULT NULL,
    \`payload\` json NOT NULL,
    \`per_task_seq\` bigint unsigned NOT NULL,
    \`delivery_status\` enum('pending','published','failed','dead','superseded') NOT NULL DEFAULT 'pending',
    \`attempts\` int NOT NULL DEFAULT '0',
    \`last_error\` text,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`published_at\` timestamp NULL DEFAULT NULL,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`realtime_event_outbox_event_id_uq\` (\`event_id\`),
    KEY \`realtime_event_outbox_task_order_idx\` (\`task_id\`,\`per_task_seq\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS \`tarefa_contextos_execucao\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`subtarefa_id\` bigint unsigned DEFAULT NULL,
    \`fase\` enum('analysis','development','baseline_fix') NOT NULL,
    \`sessao_chave\` varchar(200) NOT NULL,
    \`agent_id\` varchar(200) NOT NULL,
    \`modelo\` varchar(160) DEFAULT NULL,
    \`worktree_path\` varchar(1000) DEFAULT NULL,
    \`branch_name\` varchar(255) DEFAULT NULL,
    \`estado\` enum('active','checkpoint_requested','awaiting_human','ready_to_resume','closed') NOT NULL DEFAULT 'active',
    \`last_run_id\` varchar(200) DEFAULT NULL,
    \`last_checkpoint_at\` timestamp NULL DEFAULT NULL,
    \`resumo_contexto\` text,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    \`closed_at\` timestamp NULL DEFAULT NULL,
    PRIMARY KEY (\`id\`),
    KEY \`tarefa_contextos_execucao_tarefa_fase_idx\` (\`tarefa_id\`,\`fase\`,\`subtarefa_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

let env: MotorMySqlEnv
let admin: Connection
let database = ''
let pool: Pool
let repo: MySqlDevelopmentExecutionRepository

beforeAll(async () => {
  env = resolveMotorMySqlEnv()
  const scratch = await createScratchDatabase(env)
  admin = scratch.admin
  database = scratch.database
  pool = createScratchPool(env, database)
  await applyScratchSchema(pool)
  await applyScratchDdlIdempotent(pool, ADDITIONAL_DDL)
  repo = new MySqlDevelopmentExecutionRepository(pool)
}, 180_000)

afterAll(async () => {
  await pool?.end().catch(() => undefined)
  if (admin && database) await dropScratchDatabase(admin, database)
})

// ── helpers ────────────────────────────────────────────────────────────────

let scenarioSeq = 0

async function seedScenario(input: {
  /** Pares da cadeia DEV: [model, provider] em ordem. */
  chain: Array<{ model: string; provider: string }>
  /** Limites DEV por provider (motor_provider_limits; ausente = sem linha). */
  limits?: Array<{ provider: string; limiteDesenvolvimento: number | null }>
  /** Subtarefas IRMÃs running em outros providers (ocupação de cota). */
  siblingRunning?: Array<{ provider: string }>
  providerProprio: string
  modelProprio: string
}) {
  const n = ++scenarioSeq
  const slug = `esc-slug-${n}`
  const externalId = `task-p2-esc-${n}`
  const executionId = `exec-esc-${n}`
  const [taskInsert] = await pool.query<ResultSetHeader>(
    `INSERT INTO tarefas (projeto_id, titulo, descricao, external_id, project_slug, tipo, auto_start)
     VALUES (640, ?, ?, ?, ?, 'desenvolvimento', 0)`,
    [`Tarefa de escalada ${n}`, 'seed de regressão', externalId, slug],
  )
  const taskId = Number(taskInsert.insertId)
  const [ownInsert] = await pool.query<ResultSetHeader>(
    `INSERT INTO subtarefas (tarefa_id, seq, titulo, status, provider, completion_kind)
     VALUES (?, 1, 'subtarefa própria', 'running', ?, 'code_change')`,
    [taskId, input.providerProprio],
  )
  const subtaskId = Number(ownInsert.insertId)
  for (const sibling of input.siblingRunning ?? []) {
    await pool.query(
      `INSERT INTO subtarefas (tarefa_id, seq, titulo, status, provider, completion_kind)
       VALUES (?, 100, 'ocupando cota', 'running', ?, 'code_change')`,
      [taskId, sibling.provider],
    )
  }
  for (const [i, pair] of input.chain.entries()) {
    await pool.query(
      `INSERT INTO project_model_selection (project_slug, tipo, ordem, provider, model, enabled)
       VALUES (?, 'DEV', ?, ?, ?, 1)`,
      [slug, i + 1, pair.provider, pair.model],
    )
  }
  for (const limit of input.limits ?? []) {
    await pool.query(
      `INSERT INTO motor_provider_limits (provider, limite_execucao_total, limite_desenvolvimento)
       VALUES (?, NULL, ?)`,
      [limit.provider, limit.limiteDesenvolvimento],
    )
  }
  await repo.registerDevelopmentLease({
    executionId, taskDatabaseId: taskId, subtaskId, ttlMs: 120_000,
    model: input.modelProprio, provider: input.providerProprio,
  })
  return { n, slug, externalId, taskId, subtaskId, executionId }
}

function mkContext(s: Awaited<ReturnType<typeof seedScenario>>): PrimitiveContext {
  return {
    taskId: s.externalId,
    subtaskId: s.subtaskId,
    executionId: s.executionId,
    generation: 1,
    projectSlug: s.slug,
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/worktree',
    branchName: `motor-v3/${s.externalId}/sub-${s.subtaskId}/a1`,
    agentId: 'test-agent',
    db: {},
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as PrimitiveContext
}

function mkMessage(s: Awaited<ReturnType<typeof seedScenario>>): QueueMessage {
  return {
    messageId: `msg-esc-${s.n}`,
    type: 'SUBTASK_EXECUTION_REQUESTED',
    taskId: s.externalId,
    executionId: s.executionId,
    payload: { subtaskId: s.subtaskId },
    timestamp: new Date().toISOString(),
    attempt: 1,
  }
}

async function buildHook(
  s: Awaited<ReturnType<typeof seedScenario>>,
  context: PrimitiveContext,
  countedProvider: string,
  opts: { decideCalls?: string[] } = {},
): Promise<EscalationCapacityHook> {
  const pairs = await repo.getDevelopmentModelChainPairs(s.slug)
  const pairRoutes = new Map(pairs.map(pair => [pair.model, pair.provider]))
  return {
    countedProvider,
    providerOf: model => pairRoutes.get(model) ?? derivePairProvider({ model }),
    decide: async (ctx, candidate, subChain, counted) => {
      opts.decideCalls?.push(`${candidate}:${subChain.join('>')}:${counted}`)
      return repo.decideEscalationCapacity({
        databaseTaskId: s.taskId,
        taskId: s.externalId,
        subtaskId: s.subtaskId,
        executionId: s.executionId,
        projectSlug: s.slug,
        candidate,
        subChain,
        countedProvider: counted,
        source: mkMessage(s),
      })
    },
  }
}

type Mocks = Record<string, { handler: ReturnType<typeof vi.fn> }>
let mocks: Mocks

beforeEach(async () => {
  vi.clearAllMocks()
  mocks = await import('../src/primitives/index.js') as unknown as Mocks
})

/** Falha "comum" do modelo 1: run erro (sem cooldown, sem reuso de sessão). */
function failModel(models: string[]) {
  mocks.createSession.handler.mockImplementation(async (context: PrimitiveContext) => {
    context.sessionId = `sess-${String(context.model ?? 'x')}`
    context.sessionKey = `dev-${String(context.model ?? 'x')}`
    return { success: true }
  })
  mocks.sendMessage.handler.mockResolvedValue({ success: true })
  mocks.waitForCompletion.handler.mockImplementation(async (context: PrimitiveContext) => {
    if (models.includes(String(context.model))) return { success: false, error: 'boom simulado no modelo' }
    return { success: true, data: { response: 'Feito ::DONE::' } }
  })
  mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true, noChangesNeeded: false } })
  mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
  mocks.runBuild.handler.mockResolvedValue({ success: true })
}

async function rows<T = RowDataPacket>(sql: string, params: unknown[]): Promise<T[]> {
  const [r] = await pool.query<RowDataPacket[]>(sql, params as never[])
  return r as unknown as T[]
}

// ── Cenário A: escalada para provider no limite fica RETIDA (park) ─────────

describe('gate de escalada — park provider_limit (sem sessão no destino, sem FAILED)', () => {
  it('provider no limite → provider_hold pré-start; park persiste wait, remove lease e reacorda sem publicar falha', async () => {
    const s = await seedScenario({
      chain: [{ model: 'm1-esc-a', provider: 'prova-a' }, { model: 'm2-esc-a', provider: 'provb-a' }],
      limits: [{ provider: 'prova-a', limiteDesenvolvimento: 1 }, { provider: 'provb-a', limiteDesenvolvimento: 1 }],
      siblingRunning: [{ provider: 'provb-a' }], // satura provb-a (count=1, limite=1)
      providerProprio: 'prova-a',
      modelProprio: 'm1-esc-a',
    })
    const context = mkContext(s)
    const decideCalls: string[] = []
    const hook = await buildHook(s, context, 'prova-a', { decideCalls })
    failModel(['m1-esc-a']) // primeira falha no modelo 1

    const launcher = new WorkerLauncher({ maxAttempts: 3, timeoutMs: 30_000, sandboxRoot: '/tmp/sandbox', maxNoAnswerNudges: 0 })
    const result = await launcher.executeTask(
      context, 'Implementar X', ['m1-esc-a', 'm2-esc-a'], undefined,
      undefined, false, undefined, false, null, undefined, hook,
    )

    // O gate segura a escalada ANTES de abrir sessão no destino: só m1 teve sessão.
    expect(result.success).toBe(false)
    expect(result.providerHold).toEqual({ reason: 'provider_limit', provider: 'provb-a', limitValue: 1 })
    expect(decideCalls).toEqual(['m2-esc-a:m2-esc-a:prova-a'])
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)

    // Park do consumidor (handleProviderHold → primitiva real do repositório).
    const execContext = {
      databaseTaskId: s.taskId, subtaskId: s.subtaskId, taskId: s.externalId,
    } as unknown as SubtaskExecutionContext
    const parked = await repo.parkSubtaskForProviderCapacityWait(execContext, mkMessage(s), 'provb-a', 1)
    expect(parked).toBe(true)

    // ── Verificações por SELECT (critério de aceite) ──
    const [sub] = await rows<RowDataPacket>(
      'SELECT status, provider FROM subtarefas WHERE id = ?', [s.subtaskId],
    )
    expect(String(sub.status)).toBe('pending')
    expect(sub.provider).toBeNull()

    const [wait] = await rows<RowDataPacket>(
      'SELECT status, wake_count FROM motor_execution_wait_queue WHERE tarefa_id = ?', [s.taskId],
    )
    expect(wait).toBeTruthy()
    expect(String(wait.status)).toBe('waiting')

    const [fact] = await rows<RowDataPacket>(
      `SELECT capacity_wait_phase, capacity_wait_reason_code, capacity_wait_limit_scope,
              capacity_wait_limit_value, capacity_wait_provider, capacity_wait_since
         FROM task_runtime_facts WHERE tarefa_id = ?`,
      [s.taskId],
    )
    expect(String(fact.capacity_wait_phase)).toBe('development')
    expect(String(fact.capacity_wait_reason_code)).toBe('provider_limit')
    expect(String(fact.capacity_wait_limit_scope)).toBe('provider')
    expect(Number(fact.capacity_wait_limit_value)).toBe(1)
    expect(String(fact.capacity_wait_provider)).toBe('provb-a')
    expect(fact.capacity_wait_since).toBeTruthy()

    const leases = await rows(
      `SELECT execution_id FROM motor_active_executions
        WHERE subtarefa_id = ? AND phase = 'development'`,
      [s.subtaskId],
    )
    expect(leases).toHaveLength(0) // lease removido → cota prova-a liberada

    const sessions = await rows(
      'SELECT id FROM motor_agent_sessions WHERE subtarefa_id = ?', [s.subtaskId],
    )
    expect(sessions).toHaveLength(0) // nenhuma sessão persistida no destino

    const failed = await rows(
      `SELECT id FROM motor_outbox
        WHERE task_id = ? AND (type LIKE '%FAILED%' OR type LIKE '%BLOCK%')`,
      [s.externalId],
    )
    expect(failed).toHaveLength(0) // park não publica falha

    const wakes = await rows(
      `SELECT task_id FROM motor_outbox WHERE type = 'TASK_READY_FOR_PROGRAMMING' AND task_id = ?`,
      [s.externalId],
    )
    expect(wakes.length).toBeGreaterThanOrEqual(1) // retomada level-triggered reemitida

    // Idempotência do park: subtarefa já pending → false, nada muda.
    const reparked = await repo.parkSubtaskForProviderCapacityWait(execContext, mkMessage(s), 'provb-a', 1)
    expect(reparked).toBe(false)
  })
})

// ── Cenário B: cota livre → troca efetiva ANTES do start + auditoria ──────

describe('gate de escalada — troca efetiva com cota livre (quem conta = quem usa)', () => {
  it('atualiza lease + subtarefas.provider antes do createSession do destino e emite provider_model_mismatch', async () => {
    const s = await seedScenario({
      chain: [{ model: 'm1-esc-b', provider: 'prova-b' }, { model: 'm2-esc-b', provider: 'provc-b' }],
      limits: [{ provider: 'prova-b', limiteDesenvolvimento: 1 }, { provider: 'provc-b', limiteDesenvolvimento: 1 }],
      providerProprio: 'prova-b',
      modelProprio: 'm1-esc-b',
    })
    const context = mkContext(s)
    const hook = await buildHook(s, context, 'prova-b')
    failModel(['m1-esc-b'])

    // Evidência "ANTES do start": no instante do createSession do destino a
    // transação da decisão já gravou lease e subtarefa — capturada in-loco.
    const observedAtStart: Array<{ leaseModel: string | null; leaseProvider: string | null; subProvider: string | null }> = []
    mocks.createSession.handler.mockImplementation(async (ctx: PrimitiveContext) => {
      if (ctx.model === 'm2-esc-b') {
        const [lease] = await rows<RowDataPacket>(
          'SELECT model, provider FROM motor_active_executions WHERE execution_id = ?', [s.executionId],
        )
        const [sub] = await rows<RowDataPacket>('SELECT provider FROM subtarefas WHERE id = ?', [s.subtaskId])
        observedAtStart.push({
          leaseModel: String(lease.model), leaseProvider: String(lease.provider), subProvider: String(sub.provider),
        })
      }
      ctx.sessionId = `sess-${String(ctx.model)}`
      ctx.sessionKey = `dev-${String(ctx.model)}`
      return { success: true }
    })

    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warns.push(args.map(String).join(' '))
    })
    try {
      const launcher = new WorkerLauncher({ maxAttempts: 3, timeoutMs: 30_000, sandboxRoot: '/tmp/sandbox', maxNoAnswerNudges: 0 })
      const result = await launcher.executeTask(
        context, 'Implementar X', ['m1-esc-b', 'm2-esc-b'], undefined,
        undefined, false, undefined, false, null, undefined, hook,
      )

      expect(result.success).toBe(true)
      expect(result.model).toBe('m2-esc-b')
      // Zero janela entre contar e usar: no start do destino, troca já persistida.
      expect(observedAtStart).toHaveLength(1)
      expect(observedAtStart[0]).toEqual({ leaseModel: 'm2-esc-b', leaseProvider: 'provc-b', subProvider: 'provc-b' })

      // Auditoria canônica provider_model_mismatch (reservado × efetivo).
      const mismatch = warns
        .map(line => { try { return JSON.parse(line) } catch { return null } })
        .filter(Boolean)
        .find(e => e.event === 'provider_model_mismatch')
      expect(mismatch).toBeTruthy()
      expect(mismatch).toMatchObject({
        phase: 'development',
        taskId: s.externalId,
        subtaskId: s.subtaskId,
        executionId: s.executionId,
        reservedProvider: 'prova-b',
        effectiveModel: 'm2-esc-b',
        effectiveProvider: 'provc-b',
      })

      // Estado final conferido por SELECT.
      const [lease] = await rows<RowDataPacket>(
        'SELECT model, provider FROM motor_active_executions WHERE execution_id = ?', [s.executionId],
      )
      expect(String(lease.model)).toBe('m2-esc-b')
      expect(String(lease.provider)).toBe('provc-b')
      const [sub] = await rows<RowDataPacket>('SELECT status, provider FROM subtarefas WHERE id = ?', [s.subtaskId])
      expect(String(sub.status)).toBe('running') // sem park: execução seguiu
      expect(String(sub.provider)).toBe('provc-b')
      const waits = await rows('SELECT id FROM motor_execution_wait_queue WHERE tarefa_id = ?', [s.taskId])
      expect(waits).toHaveLength(0)
    } finally {
      spy.mockRestore()
    }
  })
})

// ── Cenário C: legado — sem hook e sem linha de limite ────────────────────

describe('gate de escalada — legado preserve comportamento histórico', () => {
  it('mensagem antiga sem provider (sem hook): loop roda a cadeia inteira sem tocar gate/wait', async () => {
    const s = await seedScenario({
      chain: [{ model: 'm1-esc-c1', provider: 'provc1' }, { model: 'm2-esc-c1', provider: 'provc2' }],
      providerProprio: 'provc1',
      modelProprio: 'm1-esc-c1',
    })
    const context = mkContext(s)
    failModel(['m1-esc-c1'])

    const launcher = new WorkerLauncher({ maxAttempts: 3, timeoutMs: 30_000, sandboxRoot: '/tmp/sandbox', maxNoAnswerNudges: 0 })
    // executeTask sem o 11º argumento — precedente byte-idêntico (mensagens
    // antigas sem reservedModel → o consumidor não constrói hook).
    const result = await launcher.executeTask(
      context, 'Implementar X', ['m1-esc-c1', 'm2-esc-c1'], undefined,
      undefined, false, undefined, false, null, undefined, undefined,
    )

    expect(result.success).toBe(true)
    expect(result.model).toBe('m2-esc-c1')
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(2)
    const waits = await rows('SELECT id FROM motor_execution_wait_queue WHERE tarefa_id = ?', [s.taskId])
    expect(waits).toHaveLength(0)
    const [lease] = await rows<RowDataPacket>(
      'SELECT provider FROM motor_active_executions WHERE execution_id = ?', [s.executionId],
    )
    expect(String(lease.provider)).toBe('provc1') // intocado: gate não existiu
  })

  it('cadeia sem linha em motor_provider_limits: gate permite (selected), execução segue sem park', async () => {
    const s = await seedScenario({
      chain: [{ model: 'm1-esc-c2', provider: 'provx' }, { model: 'm2-esc-c2', provider: 'provy' }],
      // sem `limits`: nenhum registro em motor_provider_limits
      providerProprio: 'provx',
      modelProprio: 'm1-esc-c2',
    })
    const context = mkContext(s)
    const hook = await buildHook(s, context, 'provx')
    failModel(['m1-esc-c2'])
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.map(String).join(' ')) })
    try {
      const launcher = new WorkerLauncher({ maxAttempts: 3, timeoutMs: 30_000, sandboxRoot: '/tmp/sandbox', maxNoAnswerNudges: 0 })
      const result = await launcher.executeTask(
        context, 'Implementar X', ['m1-esc-c2', 'm2-esc-c2'], undefined,
        undefined, false, undefined, false, null, undefined, hook,
      )
      expect(result.success).toBe(true)
      expect(result.providerHold).toBeUndefined()
      expect(mocks.createSession.handler).toHaveBeenCalledTimes(2)
      const waits = await rows('SELECT id FROM motor_execution_wait_queue WHERE tarefa_id = ?', [s.taskId])
      expect(waits).toHaveLength(0)
      const [sub] = await rows<RowDataPacket>('SELECT status, provider FROM subtarefas WHERE id = ?', [s.subtaskId])
      expect(String(sub.status)).toBe('running')
      expect(String(sub.provider)).toBe('provy') // sem cota = sem teto: troca permitida
    } finally {
      spy.mockRestore()
    }
  })
})

// ── Cenário D: same-provider — gate não é consultado, contagem não dobra ──

describe('gate de escalada — candidato no mesmo provider contado', () => {
  it('providerOf == countedProvider: decide nunca roda, segunda sessão abre direto e nenhuma lease a mais surge', async () => {
    const s = await seedScenario({
      chain: [{ model: 'm1-esc-d', provider: 'provd' }, { model: 'm2-esc-d', provider: 'provd' }],
      limits: [{ provider: 'provd', limiteDesenvolvimento: 2 }],
      providerProprio: 'provd',
      modelProprio: 'm1-esc-d',
    })
    const context = mkContext(s)
    const decideCalls: string[] = []
    const hook = await buildHook(s, context, 'provd', { decideCalls })
    failModel(['m1-esc-d'])

    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.map(String).join(' ')) })
    try {
      const launcher = new WorkerLauncher({ maxAttempts: 3, timeoutMs: 30_000, sandboxRoot: '/tmp/sandbox', maxNoAnswerNudges: 0 })
      const result = await launcher.executeTask(
        context, 'Implementar X', ['m1-esc-d', 'm2-esc-d'], undefined,
        undefined, false, undefined, false, null, undefined, hook,
      )

      expect(result.success).toBe(true)
      expect(result.model).toBe('m2-esc-d')
      expect(decideCalls).toHaveLength(0) // same-provider: gate nem consulta
      expect(mocks.createSession.handler).toHaveBeenCalledTimes(2)
      expect(warns.some(line => line.includes('provider_model_mismatch'))).toBe(false)

      const leases = await rows(
        `SELECT execution_id FROM motor_active_executions
          WHERE subtarefa_id = ? AND phase = 'development'`,
        [s.subtaskId],
      )
      expect(leases).toHaveLength(1) // contagem não dobra: a mesma execução, mesma lease
      const [sub] = await rows<RowDataPacket>('SELECT provider FROM subtarefas WHERE id = ?', [s.subtaskId])
      expect(String(sub.provider)).toBe('provd')
      const waits = await rows('SELECT id FROM motor_execution_wait_queue WHERE tarefa_id = ?', [s.taskId])
      expect(waits).toHaveLength(0)
    } finally {
      spy.mockRestore()
    }
  })
})
