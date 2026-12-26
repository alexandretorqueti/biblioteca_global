/**
 * GF15 (task-p2-1174, subtarefa 3) — E2E análogo ao da GF14 para
 * `feature_deploy_failed_code` (§8.2/§9): MySQL scratch REAL com catálogo 0117
 * aplicado + git REAL (merge M na base) + pilha real do `DeployRepository`
 * (completeBatch → `failBlockBatchAtomically` → `emitFeatureEvent` →
 * ActionExecutor/primitivas reais). Zero skip silencioso: sem MOTOR_MYSQL_*
 * alcançável o `createScratchDatabase` falha e reporta o erro ambiental.
 *
 * Aceites cobertos:
 * (A) falha definitiva classe CÓDIGO de lote VINCULADO, flags
 *     MOTOR_FEATURES_ENABLED+MOTOR_FEATURES_AUTOFIX_ENABLED ligadas →
 *     exatamente 1 tarefa `deployfix-<batchId>` com briefing (diagnóstico do
 *     deploy + merge M + instruções fix-forward), TASK_CREATED/
 *     TASK_RESUME_REQUESTED no outbox, `deploy_autorizado` revogada, bloqueio
 *     `feature_deploy_failed_code` da funcionalidade e chat ancorado em
 *     `markerAlertaFalhaDeployBloco`; falha seguinte em NOVO batch com a
 *     tarefa ainda aberta → nenhuma tarefa nova (portão ST2 na chamada direta
 *     + reação de catálogo ST1 respondendo `open_fix_task_exists`, sem outbox
 *     duplicado);
 * (B) worker_exhausted na tarefa deployfix → hook `createFeatureFixExhaustedHook`
 *     (GF14) → evento `feature_fix_exhausted` → `feature_block` com dedup por
 *     `block_command='motor-v3:feature:<funcId>'` + chat
 *     `[motor-v3:feature-fix-exhausted:<func>...]`; esgotamento duplicado → 1
 *     única linha de bloqueio fix_exhausted; funcionalidade segue bloqueada
 *     para decisão humana (§8.2.5);
 * (C) flags desligadas → caminho GF12 byte a byte (mesmos efeitos diretos) com
 *     ZERO query de catálogo (espelho feature-flags-inert-gf13).
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { externalIdTarefaCorrecaoDeploy, markerAlertaFalhaDeployBloco } from '../src/deploy/block-failure.js'
import { createFeatureFixExhaustedHook } from '../src/features/feature-fix-exhausted.js'
import { featureFixExhaustedMarker } from '../src/features/feature-event-emitter.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  REALTIME_PROJECTION_SCRATCH_DDL,
} from './mysql-regression-support.js'

const runExec = promisify(execFile)
const MIGRATION_FILE = new URL('../../migrations/0117_gf13_catalogo_eventos_feature.sql', import.meta.url)
const env = resolveMotorMySqlEnv()

const AUTOFIX_FLAG = 'MOTOR_FEATURES_AUTOFIX_ENABLED'
const ENABLED_FLAG = 'MOTOR_FEATURES_ENABLED'

const PROJ_ID = 77
const PROJ_SLUG = 'projeto-gf15'
const FN_ID = 88
const FN_SLUG = 'deploy-falha-e2e'
const BASE_BRANCH = 'base-desenvolvimento'
const BATCH1 = 'batch-gf15-1'
const BATCH2 = 'batch-gf15-2'
const FIX1_EXTERNAL_ID = externalIdTarefaCorrecaoDeploy(BATCH1)
const FIX2_EXTERNAL_ID = externalIdTarefaCorrecaoDeploy(BATCH2)
const CODE_REASON = 'Gate pre_deploy do commit composto falhou (vitest): 2 testes vermelho no suite do bloco'
const EXHAUST_REASON = 'worker_exhausted: 2 tentativas esgotadas sem ::DONE:: na tarefa de correção'

// ---------------------------------------------------------------------------
// DDL scratch — base do gf14-sync-conflict-autofix-e2e estendida com as
// tabelas/colunas do caminho de falha de lote vinculado (bloqueios com
// funcionalidade_id — migration 0115; deploy_batches.funcionalidade_id/
// expected_commit — GF11; task_runtime_facts.merge_commit_sha — GF11/GF12;
// motor_deploy_lock — lock do batch). Padrão do projeto: FKs omitidas.
// ---------------------------------------------------------------------------

const SCRATCH_DDL: readonly string[] = [
  `CREATE TABLE \`projetos_captados\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`slug\` varchar(100) NOT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`uq_projetos_slug\` (\`slug\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`tarefas\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`projeto_id\` bigint unsigned NOT NULL,
    \`titulo\` varchar(200) NOT NULL,
    \`descricao\` text,
    \`external_id\` varchar(64) DEFAULT NULL,
    \`tipo\` enum('desenvolvimento','automacao','verificacao') NOT NULL DEFAULT 'desenvolvimento',
    \`funcionalidade_id\` bigint unsigned DEFAULT NULL,
    \`auto_start\` tinyint(1) NOT NULL DEFAULT '0',
    -- Coluna da base real (task-p2-1278/2156): insertPendingDispatches le
    -- MAX(t.urgente) para priorizar o dispatch do lote urgente.
    \`urgente\` tinyint(1) NOT NULL DEFAULT '0',
    \`paused_at\` datetime(6) DEFAULT NULL,
    -- Coluna da base real (task-p2-1359/2394): DerivedTaskStatusResolver lê
    -- t.resource_wait_key para distinguir pausa comum de espera de recurso.
    \`resource_wait_key\` varchar(255) DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`uq_tarefas_external_id\` (\`external_id\`),
    KEY \`idx_tarefas_funcionalidade\` (\`funcionalidade_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`task_runtime_facts\` (
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`terminal_status\` varchar(30) DEFAULT NULL,
    \`merge_commit_sha\` char(40) DEFAULT NULL,
    \`terminal_at\` timestamp NULL DEFAULT NULL,
    -- task-p2-1359/2394: colunas lidas pelo DerivedTaskStatusResolver no
    -- completeBatch (captura do status derivado antes/depois dos fatos).
    \`analysis_started_at\` timestamp NULL DEFAULT NULL,
    \`clarification_pending_at\` timestamp NULL DEFAULT NULL,
    \`integration_confirmed_at\` timestamp NULL DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`tarefa_id\`),
    KEY \`task_runtime_facts_terminal_idx\` (\`terminal_status\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // Espelho de migrations/0112_funcionalidades_gf1.sql (colunas do executor).
  `CREATE TABLE \`funcionalidades\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`project_slug\` varchar(100) NOT NULL,
    \`slug\` varchar(120) NOT NULL,
    \`nome\` varchar(200) NOT NULL,
    \`descricao\` text NULL,
    \`base_branch\` varchar(200) NOT NULL DEFAULT 'base-desenvolvimento',
    \`status\` varchar(20) NOT NULL DEFAULT 'em_andamento',
    \`sync_state\` varchar(20) NOT NULL DEFAULT 'ok',
    \`last_synced_base_sha\` char(40) NULL,
    \`deploy_autorizado\` tinyint(1) NOT NULL DEFAULT 0,
    \`autorizado_por\` varchar(100) NULL,
    \`autorizado_em\` timestamp NULL,
    \`ambiente_teste_url\` varchar(300) NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`uq_projeto_slug\` (\`project_slug\`, \`slug\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`tarefa_chats\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`role\` varchar(20) NOT NULL,
    \`texto\` longtext NOT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`idx_tarefa_chats_tarefa\` (\`tarefa_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`deploy_requests\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`batch_id\` varchar(64) DEFAULT NULL,
    \`repo_path\` varchar(500) DEFAULT NULL,
    \`base_branch\` varchar(200) DEFAULT NULL,
    \`requested_commit\` char(40) DEFAULT NULL,
    \`funcionalidade_id\` bigint unsigned DEFAULT NULL,
    \`status\` varchar(30) NOT NULL DEFAULT 'queued',
    \`last_error\` varchar(500) DEFAULT NULL,
    \`requested_at\` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
    \`started_at\` timestamp NULL DEFAULT NULL,
    \`finished_at\` timestamp NULL DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`idx_deploy_requests_batch\` (\`batch_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`deploy_batches\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`batch_id\` varchar(64) NOT NULL,
    \`status\` varchar(30) NOT NULL DEFAULT 'running',
    \`funcionalidade_id\` bigint unsigned DEFAULT NULL,
    \`expected_commit\` char(40) DEFAULT NULL,
    \`last_error\` varchar(500) DEFAULT NULL,
    \`started_at\` timestamp NULL DEFAULT NULL,
    \`finished_at\` timestamp NULL DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`uq_batch_id\` (\`batch_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`bloqueios\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned DEFAULT NULL,
    \`subtarefa_id\` bigint unsigned DEFAULT NULL,
    \`funcionalidade_id\` bigint unsigned DEFAULT NULL,
    \`block_reason\` varchar(60) NOT NULL,
    \`block_command\` varchar(191) DEFAULT NULL,
    \`block_excerpt\` text,
    \`blocked_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`resolved_at\` timestamp NULL DEFAULT NULL,
    PRIMARY KEY (\`id\`),
    KEY \`idx_bloqueios_tarefa\` (\`tarefa_id\`),
    KEY \`idx_bloqueios_funcionalidade\` (\`funcionalidade_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_deploy_lock\` (
    \`id\` int NOT NULL,
    \`locked\` tinyint(1) NOT NULL DEFAULT 0,
    \`locked_at\` timestamp NULL DEFAULT NULL,
    \`locked_by\` varchar(64) DEFAULT NULL,
    \`reason\` varchar(191) DEFAULT NULL,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_outbox\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`message_id\` varchar(64) NOT NULL,
    \`type\` varchar(100) NOT NULL,
    \`destination_queue\` varchar(100) NOT NULL DEFAULT 'motor.commands',
    \`task_id\` varchar(100) DEFAULT NULL,
    \`execution_id\` varchar(100) DEFAULT NULL,
    \`payload_json\` json NOT NULL,
    \`timestamp\` datetime DEFAULT NULL,
    \`correlation_id\` varchar(100) DEFAULT NULL,
    \`causation_id\` varchar(100) DEFAULT NULL,
    \`status\` varchar(30) NOT NULL DEFAULT 'pending',
    \`attempt\` int NOT NULL DEFAULT 0,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`uq_outbox_message_id\` (\`message_id\`),
    KEY \`idx_outbox_task\` (\`task_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // ── catálogo §8.3 (mesma DDL fiel de feature-catalog-gf13/gf14) ──
  `CREATE TABLE \`motor_events\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`code\` varchar(100) NOT NULL,
    \`name\` varchar(255) NOT NULL,
    \`category\` enum('erro','verificacao','conclusao','estado','humano','infra') NOT NULL,
    \`scope\` enum('global','projeto','tarefa','subtarefa') NOT NULL DEFAULT 'subtarefa',
    \`priority\` int NOT NULL DEFAULT 100,
    \`active\` tinyint NOT NULL DEFAULT 1,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_events_code_unique\` (\`code\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_patterns\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`event_id\` int NOT NULL,
    \`pattern\` text NOT NULL,
    \`match_type\` enum('regex','contains','exact') NOT NULL DEFAULT 'contains',
    \`match_target\` enum('code','message','stack','action_result') NOT NULL DEFAULT 'message',
    \`active\` tinyint NOT NULL DEFAULT 1,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`motor_patterns_event_idx\` (\`event_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_primitives\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`code\` varchar(100) NOT NULL,
    \`name\` varchar(255) NOT NULL,
    \`domain\` enum('session','model','git','db','queue','control') NOT NULL,
    \`description\` text,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_primitives_code_unique\` (\`code\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_actions\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`code\` varchar(100) NOT NULL,
    \`name\` varchar(255) NOT NULL,
    \`description\` text,
    \`primitives_json\` json NOT NULL,
    \`on_partial_failure\` enum('continue','compensate','mark_dirty') NOT NULL DEFAULT 'continue',
    \`compensation_action_id\` int DEFAULT NULL,
    \`is_terminal\` tinyint NOT NULL DEFAULT 0,
    \`version\` int NOT NULL DEFAULT 1,
    \`active\` tinyint NOT NULL DEFAULT 1,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_actions_code_unique\` (\`code\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_reactions\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`event_id\` int NOT NULL,
    \`occurrence\` int NOT NULL,
    \`action_id\` int NOT NULL,
    \`params_json\` json DEFAULT NULL,
    \`condition_json\` json DEFAULT NULL,
    \`version\` int NOT NULL DEFAULT 1,
    \`active\` tinyint NOT NULL DEFAULT 1,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`motor_reactions_event_idx\` (\`event_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_configuracoes\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`chave\` varchar(150) NOT NULL,
    \`tipo\` enum('number','string','boolean') NOT NULL,
    \`valor\` json NOT NULL,
    \`valor_padrao\` json NOT NULL,
    \`regra_validacao\` varchar(500) NOT NULL,
    \`descricao\` text NOT NULL,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_configuracoes_chave_unique\` (\`chave\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

let database = ''
let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin'] | null = null
let pool: Pool | null = null

/** Pool real com log das SQLs normalizadas (evidência de "zero query de catálogo"). */
type LoggedQuery = { sql: string; params: unknown[] }
const queryLog: LoggedQuery[] = []

const norm = (sql: string): string => sql.toLowerCase().replace(/\s+/g, ' ').trim()

function makeRecordingPool(real: Pool): Pool {
  const sqlText = (sql: unknown): string =>
    typeof sql === 'string' ? sql : String((sql as { sql?: unknown } | null)?.sql ?? '')
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return async (sql: unknown, params?: unknown) => {
          queryLog.push({ sql: norm(sqlText(sql)), params: Array.isArray(params) ? [...(params as unknown[])] : params === undefined ? [] : [params] })
          return target.query(sql as never, params as never)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as unknown as Pool
}

const countQuery = (fragment: string): number => queryLog.filter(q => q.sql.includes(fragment)).length

// ---------------------------------------------------------------------------
// git real: base com o merge --no-ff da feat (fix-forward §8.2.4). O merge
// commit M resultante é o `expected_commit` do lote — a falha de deploy NÃO
// pode desfazê-lo.
// ---------------------------------------------------------------------------

interface RepoFixture {
  dir: string
  baseSha: string
  featSha: string
  mergeSha: string
  git: (...args: string[]) => Promise<string>
}

async function createMergedRepo(): Promise<RepoFixture> {
  const dir = await mkdtemp(join(tmpdir(), 'gf15-e2e-'))
  const git = async (...args: string[]): Promise<string> => {
    const { stdout } = await runExec(
      'git',
      ['-c', 'user.name=GF15 E2E', '-c', 'user.email=gf15-e2e@local', '-c', 'commit.gpgsign=false', ...args],
      {
        cwd: dir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: join(dir, '.gitconfig-global') },
      },
    )
    return stdout.trim()
  }
  await git('init', '--quiet', '-b', BASE_BRANCH)
  await git('config', 'user.name', 'GF15 E2E')
  await git('config', 'user.email', 'gf15-e2e@local')
  await git('config', 'commit.gpgsign', 'false')
  await writeFile(join(dir, 'shared.txt'), 'BASE original\n', 'utf8')
  await git('add', 'shared.txt')
  await git('commit', '--quiet', '-m', 'init: ponto comum')
  await git('checkout', '--quiet', '-b', `feat/${FN_SLUG}`)
  await writeFile(join(dir, 'feature.txt'), 'feat implementada\n', 'utf8')
  await git('add', '--all')
  await git('commit', '--quiet', '-m', 'feat: implementação da funcionalidade')
  const featSha = await git('rev-parse', `feat/${FN_SLUG}`)
  await git('checkout', '--quiet', BASE_BRANCH)
  await git('merge', '--quiet', '--no-ff', '-m', `merge: feat/${FN_SLUG} no bloco`, `feat/${FN_SLUG}`)
  const mergeSha = await git('rev-parse', 'HEAD')
  const baseSha = mergeSha
  return { dir, baseSha, featSha, mergeSha, git }
}

// ---------------------------------------------------------------------------
// seed do cenário (banco + flags + git) e captura de ecos estruturados
// ---------------------------------------------------------------------------

async function setFlag(chave: string, valor: '0' | '1'): Promise<void> {
  await pool!.query(`UPDATE motor_configuracoes SET valor = CAST(? AS JSON) WHERE chave = ?`, [valor, chave])
}

interface SeedOptions {
  enabled?: '0' | '1'
  autofix?: '0' | '1'
}

async function resetAndSeed(options: SeedOptions = {}): Promise<void> {
  for (const table of ['motor_outbox', 'tarefa_chats', 'bloqueios', 'task_runtime_facts', 'tarefas', 'deploy_requests', 'deploy_batches', 'motor_deploy_lock', 'funcionalidades', 'projetos_captados']) {
    await pool!.query(`DELETE FROM \`${table}\``)
  }
  await pool!.query(`INSERT INTO projetos_captados (id, slug) VALUES (?, ?)`, [PROJ_ID, PROJ_SLUG])
  await pool!.query(
    `INSERT INTO tarefas (id, external_id, projeto_id, titulo, tipo, funcionalidade_id)
     VALUES (101,'gf15-a',?, 'Tarefa A do bloco','desenvolvimento',?),
            (102,'gf15-b',?, 'Tarefa B do bloco','desenvolvimento',?)`,
    [PROJ_ID, FN_ID, PROJ_ID, FN_ID],
  )
  await pool!.query(
    `INSERT INTO deploy_requests (tarefa_id, batch_id, repo_path, base_branch, requested_commit, status)
     VALUES (101,?,?,?,?,'running'),
            (102,?,?,?,?,'running')`,
    [BATCH1, repoRef.dir, BASE_BRANCH, repoRef.featSha, BATCH1, repoRef.dir, BASE_BRANCH, repoRef.featSha],
  )
  await pool!.query(
    `INSERT INTO deploy_batches (batch_id, status, funcionalidade_id, expected_commit)
     VALUES (?, 'running', ?, ?)`,
    [BATCH1, FN_ID, repoRef.mergeSha],
  )
  await pool!.query(`INSERT INTO motor_deploy_lock (id, locked, locked_by) VALUES (1, 1, ?)`, [BATCH1])
  await pool!.query(
    `INSERT INTO funcionalidades (id, project_slug, slug, nome, base_branch, status, sync_state, deploy_autorizado)
     VALUES (?, ?, ?, 'Falha de deploy E2E', ?, 'em_andamento', 'ok', 1)`,
    [FN_ID, PROJ_SLUG, FN_SLUG, BASE_BRANCH],
  )
  await setFlag(ENABLED_FLAG, options.enabled ?? '1')
  await setFlag(AUTOFIX_FLAG, options.autofix ?? '1')
  queryLog.length = 0
}

/** Move os requests (reatribuição do lote 2 — pós-requeue do lote 1). */
async function rebatchToTwo(): Promise<void> {
  await pool!.query(`UPDATE deploy_requests SET batch_id=?, status='running', funcionalidade_id=NULL WHERE tarefa_id IN (101,102)`, [BATCH2])
  await pool!.query(
    `INSERT INTO deploy_batches (batch_id, status, funcionalidade_id, expected_commit)
     VALUES (?, 'running', ?, ?)`,
    [BATCH2, FN_ID, repoRef.mergeSha],
  )
}

let repoRef: RepoFixture
const reposToClean: string[] = []

function failureMessage(batchId: string): QueueMessage {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'gf15-a',
    executionId: `gf15-e2e-${batchId}-${Math.random()}`,
    payload: { batchId, status: 'failed', reason: CODE_REASON },
  })
}

// ecos estruturados: console.log (DeployRepository) + logger injetado (emissor
// e primitivas reais rodam com deps.logger capturando).
interface Echo { event: string; [key: string]: unknown }
let echoes: Echo[] = []
let consoleSpies: Array<{ mockRestore: () => void }> = []

function captureConsole() {
  echoes = []
  const push = (...args: unknown[]) => {
    const raw = args.map(a => (typeof a === 'string' ? a : '')).join(' ')
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && typeof (parsed as Echo).event === 'string') echoes.push(parsed as Echo)
    } catch { /* linha não-JSON fora do escopo */ }
  }
  consoleSpies = [
    vi.spyOn(console, 'log').mockImplementation(push),
    vi.spyOn(console, 'warn').mockImplementation(push),
    vi.spyOn(console, 'error').mockImplementation(push),
  ]
}

/** Logger injetado via featureEventDeps: ecos do emissor/primitivas viram echoes. */
function makeEchoLogger() {
  const note = (event: string, record?: unknown): void => {
    if (record && typeof record === 'object' && 'event' in (record as Record<string, unknown>)) {
      echoes.push(record as Echo)
      return
    }
    echoes.push({ event, ...((record && typeof record === 'object' ? record : {}) as Record<string, unknown>) })
  }
  return {
    info: (...args: unknown[]) => note(String(args[0] ?? ''), args[1]),
    warn: (...args: unknown[]) => note(String(args[0] ?? ''), args[1]),
    error: (...args: unknown[]) => note(String(args[0] ?? ''), args[1]),
  }
}

const echoesOf = (event: string): Echo[] => echoes.filter(e => e.event === event)

async function rows(sql: string, params: unknown[] = []): Promise<RowDataPacket[]> {
  const [r] = await pool!.query<RowDataPacket[]>(sql, params)
  return r
}

function payloadOf(row: RowDataPacket): Record<string, unknown> {
  const raw = row.payload_json
  if (typeof raw === 'string') return JSON.parse(raw) as Record<string, unknown>
  return (raw ?? {}) as Record<string, unknown>
}

function makeRepository() {
  const recordingPool = makeRecordingPool(pool!)
  const repository = new DeployRepository(recordingPool as never, '/wt-gf15-e2e', {
    featureEventDeps: { logger: makeEchoLogger() },
  })
  return { repository, recordingPool }
}

beforeAll(async () => {
  const created = await createScratchDatabase(env)
  database = created.database
  admin = created.admin
  pool = createScratchPool(env, database)
  for (const ddl of SCRATCH_DDL) await pool.query(ddl)
  // task-p2-1359/2394: tabela de projeção realtime (resolver + outbox) — o
  // completeBatch agora resolve o status derivado na transação; schema própria
  // deste arquivo precisa das tabelas (IF NOT EXISTS, sem colidir).
  for (const ddl of REALTIME_PROJECTION_SCRATCH_DDL) await pool.query(ddl)
  // Catálogo REAL: o arquivo publicado 0117 (aqui somente leitura).
  const raw = await readFile(MIGRATION_FILE, 'utf8')
  const statements = raw.split('--> statement-breakpoint').map(s => s.trim()).filter(s =>
    s.split('\n').filter(l => !l.trim().startsWith('--')).join('\n').trim().length > 0,
  )
  for (const statement of statements) await pool.query(statement)
}, 120_000)

afterAll(async () => {
  if (pool) await pool.end().catch(() => undefined)
  if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  for (const dir of reposToClean) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

afterEach(() => {
  consoleSpies.forEach(s => s.mockRestore())
  consoleSpies = []
})

async function freshRepo(): Promise<RepoFixture> {
  if (repoRef?.dir) reposToClean.push(repoRef.dir)
  repoRef = await createMergedRepo()
  return repoRef
}

describe('gf15-deploy-failed-autofix-e2e — §8.2/§9 (MySQL scratch + catálogo 0117 + git real)', () => {
  it('(A) flags LIGADAS: falha código → 1 deployfix com briefing (diagnóstico+M+fix-forward), outbox, revogação, bloqueio e chat âncora; NOVO batch com tarefa aberta não empilha (portão ST2 + reação ST1 open_fix_task_exists)', async () => {
    repoRef = await freshRepo()
    await resetAndSeed({ enabled: '1', autofix: '1' })
    captureConsole()
    const { repository } = makeRepository()

    const taskIds = await repository.completeBatch(BATCH1, false, CODE_REASON, failureMessage(BATCH1))
    expect(taskIds.sort()).toEqual(['gf15-a', 'gf15-b'])

    // ── exatamente 1 tarefa deployfix com briefing completo ──
    const fixTasks = await rows(`SELECT * FROM tarefas WHERE external_id LIKE 'deployfix-%'`)
    expect(fixTasks).toHaveLength(1)
    const fix = fixTasks[0]!
    expect(String(fix.external_id)).toBe(FIX1_EXTERNAL_ID)
    expect(Number(fix.projeto_id)).toBe(PROJ_ID)
    expect(Number(fix.funcionalidade_id)).toBe(FN_ID)
    expect(String(fix.tipo)).toBe('desenvolvimento')
    // status é DERIVADO (DerivedTaskStatusResolver) — não há coluna física em
    // `tarefas`; tarefa nova sem subtarefas/facts ⇒ 'planned'. Guarda contra a
    // coluna fantasma que existia neste DDL scratch (incidente task-p2-1207).
    expect(fix).not.toHaveProperty('status')
    expect(String(fix.titulo)).toBe(`Correção do deploy do bloco: ${CODE_REASON.split('\n')[0]!.slice(0, 120)}`)
    const descricao = String(fix.descricao ?? '')
    expect(descricao).toContain(CODE_REASON) // diagnóstico do deploy
    expect(descricao).toContain(`**Merge commit (M):** ${repoRef.mergeSha}`) // merge M
    expect(descricao).toContain('fix-forward') // instrução fix-forward §8.2.4
    expect(descricao).toContain('NÃO faça revert do merge na base')
    expect(descricao).toContain('RE-AUTORIZAÇÃO')
    expect(descricao).toContain(`feat/${FN_SLUG}`)

    // ── outbox: TASK_CREATED + TASK_RESUME_REQUESTED exatamente uma vez ──
    const fixEvents = await rows(
      `SELECT type, task_id, execution_id, payload_json FROM motor_outbox WHERE task_id = ? ORDER BY id`,
      [FIX1_EXTERNAL_ID],
    )
    expect(fixEvents.map(e => String(e.type))).toEqual(['TASK_CREATED', 'TASK_RESUME_REQUESTED'])
    expect(String(fixEvents[0]!.execution_id)).toBe(`deployfix-${BATCH1}`)
    expect(payloadOf(fixEvents[0]!).actor).toBe('motor-v3-deploy-failure')
    expect(payloadOf(fixEvents[0]!).databaseTaskId).toBe(Number(fix.id))
    // TASK_BLOCKED por tarefa é suprimido no lote vinculado (bloqueio é da entidade)
    expect(await rows(`SELECT id FROM motor_outbox WHERE type='TASK_BLOCKED'`)).toHaveLength(0)

    // ── revogação + bloqueio da FUNCIONALIDADE + requests RETIDOS na MESMA
    // transação (§8.2.5 novo): aguardando_bloco com rótulo canônico + diagnóstico
    // — nunca mais 'pending' despachável (loop 574/576) ──
    const fnRows = await rows(`SELECT deploy_autorizado FROM funcionalidades WHERE id=?`, [FN_ID])
    expect(Number(fnRows[0]!.deploy_autorizado)).toBe(0)
    const blocks = await rows(
      `SELECT * FROM bloqueios WHERE funcionalidade_id=? AND block_reason='feature_deploy_failed_code'`,
      [FN_ID],
    )
    expect(blocks).toHaveLength(1)
    expect(blocks[0]!.tarefa_id).toBeNull()
    expect(String(blocks[0]!.block_command)).toBe(`motor-v3:deploy:${BATCH1}`)
    expect(await rows(`SELECT id FROM bloqueios WHERE tarefa_id IN (101,102)`)).toHaveLength(0)
    const reqs = await rows(`SELECT status, batch_id, last_error FROM deploy_requests WHERE tarefa_id=101`)
    expect(String(reqs[0]!.status)).toBe('aguardando_bloco')
    expect(String(reqs[0]!.last_error)).toMatch(/^aguardando_bloco:autorizacao_pendente/)
    expect(String(reqs[0]!.last_error)).toContain('deploy_bloco_codigo:')
    expect(reqs[0]!.batch_id).toBeNull()

    // ── chat ancorado em markerAlertaFalhaDeployBloco, 1× por tarefa membro ──
    const marker1 = markerAlertaFalhaDeployBloco(FN_ID, BATCH1)
    const chats = await rows(`SELECT tarefa_id, texto FROM tarefa_chats WHERE texto LIKE ?`, [`%${marker1}%`])
    expect(chats).toHaveLength(2)
    expect(chats.map(c => Number(c.tarefa_id)).sort()).toEqual([101, 102])

    // ── fix-forward no git REAL: a base mantém o merge M após a falha ──
    expect(await repoRef.git('merge-base', '--is-ancestor', `feat/${FN_SLUG}`, BASE_BRANCH)).toBe('')
    expect(await repoRef.git('rev-parse', BASE_BRANCH)).toBe(repoRef.mergeSha)

    // ── ecos: chamada direta (1×, sem skip) + reação de catálogo sem duplicação ──
    const direct = echoesOf('feature_deploy_failed_code')
    expect(direct).toHaveLength(1)
    expect(direct[0]!.funcionalidadeId).toBe(FN_ID)
    expect(direct[0]!.batchId).toBe(BATCH1)
    expect(direct[0]!.fixTaskExternalId).toBe(FIX1_EXTERNAL_ID)
    expect(direct[0]!.skipped).toBeUndefined()
    const emitted = echoesOf('feature_event_emitted').filter(e => e.eventCode === 'feature_deploy_failed_code')
    expect(emitted).toHaveLength(1)
    const reactions = emitted[0]!.reactions as Array<{ occurrence: number; actionCode: string; outcome: string }>
    expect(reactions.map(r => [r.occurrence, r.actionCode, r.outcome])).toEqual([
      [1, 'feature_revoke_authorization', 'executed'],
      [2, 'feature_create_fix_task', 'executed'],
      [3, 'chat_notify', 'executed'],
    ])
    expect(emitted[0]!.failed ?? 0).toBe(0)
    // O ramal GF15 da primitiva (metadata.eventCode/classe chegando via
    // envelope) responde open_fix_task_exists — zero escrita duplicada.
    const primDedup = echoesOf('gf15_feature_primitive:feature_create_fix_task deploy dedup')
    expect(primDedup).toHaveLength(1)
    expect(primDedup[0]!.skipped).toBe('open_fix_task_exists')
    expect(primDedup[0]!.existingExternalId).toBe(FIX1_EXTERNAL_ID)

    // ── falha seguinte em NOVO batch, tarefa deployfix ainda ABERTA ──
    await rebatchToTwo()
    echoes = []
    await repository.completeBatch(BATCH2, false, CODE_REASON, failureMessage(BATCH2))

    // portão ST2 na chamada direta: nenhum INSERT, nenhum evento de tarefa
    const fixTasks2 = await rows(`SELECT id, external_id FROM tarefas WHERE external_id LIKE 'deployfix-%'`)
    expect(fixTasks2).toHaveLength(1)
    expect(String(fixTasks2[0]!.external_id)).toBe(FIX1_EXTERNAL_ID)
    expect(await rows(`SELECT id FROM motor_outbox WHERE task_id = ?`, [FIX2_EXTERNAL_ID])).toHaveLength(0)

    const direct2 = echoesOf('feature_deploy_failed_code')
    expect(direct2).toHaveLength(1)
    expect(direct2[0]!.skipped).toBe('open_fix_task_exists')
    expect(direct2[0]!.existingTaskId).toBe(Number(fix.id))
    expect(direct2[0]!.fixTaskExternalId).toBe(FIX1_EXTERNAL_ID)

    // reação de catálogo ST1: mesma resposta, sem outbox duplicado
    const emitted2 = echoesOf('feature_event_emitted').filter(e => e.eventCode === 'feature_deploy_failed_code')
    expect(emitted2).toHaveLength(1)
    const reactions2 = emitted2[0]!.reactions as Array<{ actionCode: string; outcome: string }>
    expect(reactions2.map(r => [r.actionCode, r.outcome])).toEqual([
      ['feature_revoke_authorization', 'executed'],
      ['feature_create_fix_task', 'executed'],
      ['chat_notify', 'executed'],
    ])
    expect(echoesOf('gf15_feature_primitive:feature_create_fix_task deploy dedup')).toHaveLength(1)
    expect(await rows(`SELECT id FROM tarefas WHERE external_id LIKE 'deployfix-%'`)).toHaveLength(1)

    // GF12 preservada no lote novo: bloqueio próprio por batch + alerta novo
    expect(await rows(`SELECT id FROM bloqueios WHERE block_command=?`, [`motor-v3:deploy:${BATCH2}`])).toHaveLength(1)
    expect(await rows(`SELECT id FROM tarefa_chats WHERE texto LIKE ?`, [`%${markerAlertaFalhaDeployBloco(FN_ID, BATCH2)}%`])).toHaveLength(2)
  })

  it('(B) worker_exhausted na deployfix → feature_fix_exhausted → feature_block motor-v3:feature:<func> (dedup: esgotamento duplicado = 1 linha) + chat ancorado; funcionalidade segue bloqueada', async () => {
    repoRef = await freshRepo()
    await resetAndSeed({ enabled: '1', autofix: '1' })
    captureConsole()
    const { repository, recordingPool } = makeRepository()

    // abre a tarefa de correção pelo caminho oficial (falha código do lote 1)
    await repository.completeBatch(BATCH1, false, CODE_REASON, failureMessage(BATCH1))
    const fix = (await rows(`SELECT id, external_id FROM tarefas WHERE external_id = ?`, [FIX1_EXTERNAL_ID]))[0]
    expect(fix).toBeTruthy()
    echoes = []

    const hook = createFeatureFixExhaustedHook({
      pool: recordingPool as never,
      emitter: { logger: makeEchoLogger() },
    })
    const out = await hook({
      context: { taskId: FIX1_EXTERNAL_ID, databaseTaskId: Number(fix!.id) } as never,
      errorMessage: EXHAUST_REASON,
    })
    expect(out.ran).toBe(true)

    // bloqueio DA FUNCIONALIDADE (tarefa NULL), command canônico por entidade
    const exhaustedBlocks = await rows(
      `SELECT * FROM bloqueios WHERE block_reason='feature_fix_exhausted'`,
    )
    expect(exhaustedBlocks).toHaveLength(1)
    expect(exhaustedBlocks[0]!.tarefa_id).toBeNull()
    expect(Number(exhaustedBlocks[0]!.funcionalidade_id)).toBe(FN_ID)
    expect(String(exhaustedBlocks[0]!.block_command)).toBe(`motor-v3:feature:${FN_ID}`)

    // emissão governada: feature_block → chat_notify na ordem 1→2
    const emitted = echoesOf('feature_event_emitted').filter(e => e.eventCode === 'feature_fix_exhausted')
    expect(emitted).toHaveLength(1)
    expect((emitted[0]!.reactions as Array<{ actionCode: string; outcome: string }>).map(r => [r.actionCode, r.outcome])).toEqual([
      ['feature_block', 'executed'],
      ['chat_notify', 'executed'],
    ])

    // alerta ancorado na âncora da família fix_exhausted, no chat da deployfix
    const anchor = `[motor-v3:feature-fix-exhausted:${FN_ID}`
    const exhaustedChats = await rows(`SELECT tarefa_id, texto FROM tarefa_chats WHERE texto LIKE ?`, [`%${anchor}%`])
    expect(exhaustedChats).toHaveLength(1)
    expect(Number(exhaustedChats[0]!.tarefa_id)).toBe(Number(fix!.id))
    expect(String(exhaustedChats[0]!.texto)).toContain(featureFixExhaustedMarker(FN_ID, BATCH1))
    expect(String(exhaustedChats[0]!.texto)).toContain(EXHAUST_REASON)

    // funcionalidade segue bloqueada para decisão humana (§8.2.5): autorização
    // revogada + bloqueio ativo (deploy e fix_exhausted convivem, 1 linha cada)
    const fn = (await rows(`SELECT deploy_autorizado FROM funcionalidades WHERE id=?`, [FN_ID]))[0]
    expect(Number(fn!.deploy_autorizado)).toBe(0)

    // esgotamento duplicado → dedup por block_command: 1 única linha
    const outDup = await hook({
      context: { taskId: FIX1_EXTERNAL_ID, databaseTaskId: Number(fix!.id) } as never,
      errorMessage: EXHAUST_REASON,
    })
    expect(outDup.ran).toBe(true)
    expect(await rows(`SELECT id FROM bloqueios WHERE block_reason='feature_fix_exhausted'`)).toHaveLength(1)
    expect(await rows(`SELECT id FROM bloqueios WHERE block_command=?`, [`motor-v3:feature:${FN_ID}`])).toHaveLength(1)
    expect(await rows(`SELECT id FROM tarefa_chats WHERE texto LIKE ?`, [`%${anchor}%`])).toHaveLength(1)
    expect(echoesOf('gf13_feature_primitive:feature_block dedup')).toHaveLength(1)
  })

  it('(C) flags DESLIGADAS → caminho GF12 byte a byte, zero query de catálogo (emissor e hook inertes)', async () => {
    repoRef = await freshRepo()
    await resetAndSeed({ enabled: '0', autofix: '0' })
    captureConsole()
    const { repository, recordingPool } = makeRepository()

    const taskIds = await repository.completeBatch(BATCH1, false, CODE_REASON, failureMessage(BATCH1))
    expect(taskIds.sort()).toEqual(['gf15-a', 'gf15-b'])

    // efeitos diretos GF12 intactos, com flags off
    const fixTasks = await rows(`SELECT * FROM tarefas WHERE external_id LIKE 'deployfix-%'`)
    expect(fixTasks).toHaveLength(1)
    expect(String(fixTasks[0]!.external_id)).toBe(FIX1_EXTERNAL_ID)
    expect(String(fixTasks[0]!.descricao ?? '')).toContain(`**Merge commit (M):** ${repoRef.mergeSha}`)
    expect(await rows(`SELECT id FROM motor_outbox WHERE task_id=?`, [FIX1_EXTERNAL_ID])).toHaveLength(2)
    const blocks = await rows(`SELECT * FROM bloqueios WHERE funcionalidade_id=?`, [FN_ID])
    expect(blocks).toHaveLength(1)
    expect(String(blocks[0]!.block_reason)).toBe('feature_deploy_failed_code')
    const fn = (await rows(`SELECT deploy_autorizado FROM funcionalidades WHERE id=?`, [FN_ID]))[0]
    expect(Number(fn!.deploy_autorizado)).toBe(0)
    expect(await rows(`SELECT id FROM tarefa_chats WHERE texto LIKE ?`, [`%${markerAlertaFalhaDeployBloco(FN_ID, BATCH1)}%`])).toHaveLength(2)

    // eco estruturado GF12 permaneceu; emissor entrou apenas no gate de flag
    expect(echoesOf('feature_deploy_failed_code')).toHaveLength(1)
    const skipped = echoesOf('feature_event_skipped').filter(e => e.eventCode === 'feature_deploy_failed_code')
    expect(skipped).toHaveLength(1)
    expect(skipped[0]!.reason).toBe('flag_desativada')

    // hook com flag off: ran true (consulta canônica) mas zero efeito de catálogo
    const hook = createFeatureFixExhaustedHook({
      pool: recordingPool as never,
      emitter: { logger: makeEchoLogger() },
    })
    const out = await hook({
      context: { taskId: FIX1_EXTERNAL_ID, databaseTaskId: Number(fixTasks[0]!.id) } as never,
      errorMessage: EXHAUST_REASON,
    })
    expect(out.ran).toBe(true)
    const skippedHook = echoesOf('feature_event_skipped').filter(e => e.eventCode === 'feature_fix_exhausted')
    expect(skippedHook).toHaveLength(1)
    expect(skippedHook[0]!.reason).toBe('flag_desativada')
    expect(await rows(`SELECT id FROM bloqueios WHERE block_reason='feature_fix_exhausted'`)).toHaveLength(0)

    // prova central: NENHUMA query nas tabelas de catálogo (só o gate de flag)
    expect(countQuery('from motor_events')).toBe(0)
    expect(countQuery('from motor_reactions')).toBe(0)
    expect(countQuery('from motor_actions')).toBe(0)
    expect(countQuery('from motor_patterns')).toBe(0)
    expect(countQuery('from motor_primitives')).toBe(0)
  })
})
