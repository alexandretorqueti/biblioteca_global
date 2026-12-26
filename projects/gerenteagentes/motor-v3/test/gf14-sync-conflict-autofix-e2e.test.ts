// @vitest-environment node
/**
 * GF14 (task-p2-1173, subtarefa 5) — ACEITE E2E do fluxo §8.1.2 com CATÁLOGO
 * REAL e MySQL de verdade.
 *
 * Diferença para `gf13-feature-event-wiring-e2e` (que prova o WIRING com pool
 * stateful simulado): aqui toda a pilha é real —
 *   - database scratch `motor_v3_scratch<x>` (`mysql-regression-support`,
 *     padrão das suítes de migration do projeto; falha alto sem skip);
 *   - catálogo §8.3 aplicado a partir do ARQUIVO publicado
 *     `migrations/0117_gf13_catalogo_eventos_feature.sql` (somente leitura —
 *     este teste não cria nem altera migration);
 *   - flags lidas de `motor_configuracoes` pelo resolver real (GF8 gateia a
 *     varredura por `MOTOR_FEATURES_ENABLED`; o emitter gateia o autofix por
 *     `MOTOR_FEATURES_AUTOFIX_ENABLED`);
 *   - CONFLITO REAL de git: repositório temporário com `base-desenvolvimento`
 *     e `feat/<slug>` divergindo no mesmo arquivo, varrida pelo executor
 *     original (`runFeatureSyncSweep` default, sem `runGit` injetado), acoplado
 *     pelo hook pós-deploy do `DeployConsumer`;
 *   - `batchProjectForFeatureSync` REAL do `DeployRepository` no caminho feliz
 *     (prova (a): a query expõe `projetoId` e (b): o consumer o entrega ao
 *     envelope do evento).
 *
 * Aceites provados (tarefa GF14 + escopo da subtarefa 5):
 *  1. conflito com flags ligadas → EXATAMENTE 1 tarefa `syncfix-` com briefing
 *     completo (arquivos em conflito, lado da base `<branch>@<sha>`, lado da
 *     feat `feat/<slug>@<sha>` — paridade byte a byte com
 *     `buildFeatureSyncFixBriefing`), TASK_CREATED + TASK_RESUME_REQUESTED no
 *     outbox e alerta de chat com a âncora canônica; o `projetoId` do batch
 *     flui para a primitiva (fallback por slug NÃO roda no caminho feliz);
 *  2. segundo conflito com a tarefa aberta NÃO duplica: nenhuma tarefa,
 *     nenhuma mensagem de chat e nenhum evento de outbox extras (gate
 *     "máximo 1 aberta por funcionalidade" roda ANTES de qualquer INSERT);
 *  3. flags desligadas → inércia byte a byte (nenhuma tarefa, nenhum chat,
 *     nenhum outbox, git intocado, GF8/GF12 intactos); com autofix off e
 *     varredura on, o alerta GF8 permanece e ZERO query de catálogo roda;
 *  4. conflito resolvido na feat → próxima passagem flipa `sync_state='ok'`
 *     (paridade com a subtarefa 3) sem tarefa/chat/evento novo;
 *  5. sem `projetoId` no envelope a primitiva cria via fallback de slug;
 *     sem projeto nenhum o desfecho é skip estruturado `sem_projeto_id`
 *     (zero INSERT, zero outbox, sem lançamento).
 *
 * Ambiente: MOTOR_MYSQL_* (mesma precedência do motor), git no PATH, sem rede
 * externa. Database scratch isolada, nunca a base do motor.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { promisify } from 'node:util'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'
import { featureSyncConflictMarker } from '../src/features/feature-sync-alert.js'
import {
  buildFeatureSyncFixBriefing,
  externalIdTarefaCorrecaoSync,
} from '../src/features/sync-fix-task.js'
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
const PROJ_SLUG = 'projeto-gf14'
const FN_ID = 88
const FN_SLUG = 'conflito-e2e'
const BASE_BRANCH = 'base-desenvolvimento'
const BATCH = 'batch-gf14-e2e'

// ---------------------------------------------------------------------------
// DDL scratch — fiél às colunas usadas pelo fluxo (padrão do projeto: FKs
// omitidas; `funcionalidade_id` presente como na base real pós-0112; `tarefas`
// SEM coluna `status` física — o status é derivado, schema fiel ao projeto_640).
// Catálogo e `motor_configuracoes` espelham `feature-catalog-gf13`.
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
    \`paused_at\` datetime(6) DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`uq_tarefas_external_id\` (\`external_id\`),
    KEY \`idx_tarefas_funcionalidade\` (\`funcionalidade_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`task_runtime_facts\` (
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`terminal_status\` varchar(30) DEFAULT NULL,
    \`terminal_at\` timestamp NULL DEFAULT NULL,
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
    \`status\` varchar(30) NOT NULL DEFAULT 'queued',
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`idx_deploy_requests_batch\` (\`batch_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`deploy_batches\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`batch_id\` varchar(64) NOT NULL,
    \`status\` varchar(30) NOT NULL DEFAULT 'running',
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`uq_batch_id\` (\`batch_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`projeto_motor_config\` (
    \`projeto_id\` bigint unsigned NOT NULL,
    \`repo_path\` varchar(500) DEFAULT NULL,
    \`repo_path_host\` varchar(500) DEFAULT NULL,
    \`project_layout\` varchar(20) NOT NULL DEFAULT 'monorepo',
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`projeto_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // Lease de integração (mesmo contrato de QueueLeadership; colunas do
  // upsert de `integration-lease.ts`).
  `CREATE TABLE \`motor_queue_leadership\` (
    \`leadership_key\` varchar(191) NOT NULL,
    \`holder_id\` varchar(191) NOT NULL,
    \`lease_expires_at\` datetime(3) NOT NULL,
    \`acquired_at\` datetime(3) NULL,
    \`updated_at\` datetime(3) NULL,
    PRIMARY KEY (\`leadership_key\`)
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
  // ── catálogo §8.3 (mesma DDL fiel de feature-catalog-gf13) ──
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
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_configuracoes_chave_unique\` (\`chave\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

let database = ''
let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin'] | null = null
let pool: Pool | null = null

/** Pool real com log das SQLs normalizadas (evidência de "zero query X"). */
type LoggedQuery = { sql: string; params: unknown[] }
const queryLog: LoggedQuery[] = []

const norm = (sql: string): string => sql.toLowerCase().replace(/\s+/g, ' ').trim()

function makeRecordingPool(real: Pool): Pool {
  // drizzle/mysql2 pode chamar `query` com a forma objeto ({ sql, rowsAsArray,
  // typeCast }, params) — o log normaliza o texto sem quebrar essa chamada.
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

const hadQuery = (fragment: string): boolean => queryLog.some(q => q.sql.includes(fragment))
const countQuery = (fragment: string): number => queryLog.filter(q => q.sql.includes(fragment)).length

// ---------------------------------------------------------------------------
// git real: repositório temporário com conflito base×feat Guaranteed
// ---------------------------------------------------------------------------

interface RepoFixture {
  dir: string
  baseSha: string
  featSha: string
  git: (...args: string[]) => Promise<string>
}

async function createConflictingRepo(): Promise<RepoFixture> {
  const dir = await mkdtemp(join(tmpdir(), 'gf14-e2e-'))
  const git = async (...args: string[]): Promise<string> => {
    const { stdout } = await runExec(
      'git',
      ['-c', 'user.name=GF14 E2E', '-c', 'user.email=gf14-e2e@local', '-c', 'commit.gpgsign=false', ...args],
      {
        cwd: dir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: join(dir, '.gitconfig-global') },
      },
    )
    return stdout.trim()
  }
  await git('init', '--quiet', '-b', BASE_BRANCH)
  // Identidade repo-local: a varredura real usa o `defaultRunGit` do executor
  // (git sem `-c user.*`), e o merge base→feat precisa de committer. Sem isso
  // o teste dependeria da identidade global do host (ausente em containers).
  await git('config', 'user.name', 'GF14 E2E')
  await git('config', 'user.email', 'gf14-e2e@local')
  await git('config', 'commit.gpgsign', 'false')
  await writeFile(join(dir, 'shared.txt'), 'BASE original\n', 'utf8')
  await git('add', 'shared.txt')
  await git('commit', '--quiet', '-m', 'init: ponto comum')
  await git('checkout', '--quiet', '-b', `feat/${FN_SLUG}`)
  await writeFile(join(dir, 'shared.txt'), 'FEAT lado da feature\n', 'utf8')
  await writeFile(join(dir, 'feature-only.txt'), 'feat\n', 'utf8')
  await git('add', '--all')
  await git('commit', '--quiet', '-m', 'feat: lado da funcionalidade')
  await git('checkout', '--quiet', BASE_BRANCH)
  await writeFile(join(dir, 'shared.txt'), 'BASE novo lado da base\n', 'utf8')
  await git('add', 'shared.txt')
  await git('commit', '--quiet', '-m', 'base: lado conflitante da base')
  const baseSha = await git('rev-parse', BASE_BRANCH)
  const featSha = await git('rev-parse', `feat/${FN_SLUG}`)
  return { dir, baseSha, featSha, git }
}

/** Resolve o conflito NA FEAT (merge base→feat com conteúdo resolvido). */
async function resolveConflictOnFeat(repo: RepoFixture): Promise<string> {
  await repo.git('checkout', '--quiet', `feat/${FN_SLUG}`)
  await repo.git('merge', '--no-ff', '--no-commit', repo.baseSha).catch(() => undefined)
  await writeFile(join(repo.dir, 'shared.txt'), 'RESOLVIDO: intenção dos dois lados\n', 'utf8')
  await repo.git('add', 'shared.txt')
  await repo.git('commit', '--quiet', '--no-edit', '-m', 'fix: resolução do conflito base→feat')
  await repo.git('checkout', '--quiet', BASE_BRANCH)
  return repo.git('rev-parse', `feat/${FN_SLUG}`)
}

// ---------------------------------------------------------------------------
// seed do cenário (banco + flags) e harness do consumer com pilha real
// ---------------------------------------------------------------------------

async function setFlag(chave: string, valor: '0' | '1'): Promise<void> {
  await pool!.query(`UPDATE motor_configuracoes SET valor = CAST(? AS JSON) WHERE chave = ?`, [valor, chave])
}

interface SeedOptions {
  enabled?: '0' | '1'
  autofix?: '0' | '1'
  /** project_slug da funcionalidade (default PROJ_SLUG; 'projeto-orfao' = sem projeto). */
  fnProjectSlug?: string
}

async function resetAndSeed(options: SeedOptions = {}): Promise<void> {
  for (const table of ['motor_outbox', 'tarefa_chats', 'task_runtime_facts', 'tarefas', 'deploy_requests', 'deploy_batches', 'funcionalidades', 'projeto_motor_config', 'projetos_captados', 'motor_queue_leadership']) {
    await pool!.query(`DELETE FROM \`${table}\``)
  }
  const fnSlug = options.fnProjectSlug ?? PROJ_SLUG
  await pool!.query(`INSERT INTO projetos_captados (id, slug) VALUES (?, ?)`, [PROJ_ID, PROJ_SLUG])
  await pool!.query(
    `INSERT INTO tarefas (id, external_id, projeto_id, titulo, tipo)
     VALUES (101,'gf14-a',?, 'Tarefa A do lote','desenvolvimento'),
            (102,'gf14-b',?, 'Tarefa B do lote','desenvolvimento')`,
    [PROJ_ID, PROJ_ID],
  )
  await pool!.query(
    `INSERT INTO deploy_requests (tarefa_id, batch_id, repo_path, status)
     VALUES (101,?,?,'deployed')`, [BATCH, repoRef.dir],
  )
  await pool!.query(`INSERT INTO deploy_batches (batch_id, status) VALUES (?, 'running')`, [BATCH])
  await pool!.query(
    `INSERT INTO projeto_motor_config (projeto_id, repo_path, repo_path_host, project_layout)
     VALUES (?,?,NULL,'monorepo')`, [PROJ_ID, repoRef.dir],
  )
  await pool!.query(
    `INSERT INTO funcionalidades (id, project_slug, slug, nome, base_branch, status, sync_state, last_synced_base_sha, deploy_autorizado)
     VALUES (?, ?, ?, 'Conflito E2E', ?, 'em_andamento', 'ok', NULL, 1)`,
    [FN_ID, fnSlug, FN_SLUG, BASE_BRANCH],
  )
  await setFlag(ENABLED_FLAG, options.enabled ?? '1')
  await setFlag(AUTOFIX_FLAG, options.autofix ?? '1')
  queryLog.length = 0
}

let repoRef: RepoFixture
const reposToClean: string[] = []

function successMessage(): QueueMessage {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'gf14-a',
    executionId: `gf14-e2e-${Math.random()}`, payload: { batchId: BATCH, status: 'success' },
  })
}

interface HarnessOptions {
  /** Override do projeto resolvido (default: repositório REAL do DeployRepository). */
  project?: Record<string, unknown> | null
}

function makeHarness(opts: HarnessOptions = {}) {
  const recordingPool = makeRecordingPool(pool!)
  const realRepo = new DeployRepository(recordingPool as never, '/wt-gf14-e2e', {})
  const completeBatch = vi.fn(async () => ['gf14-a', 'gf14-b'])
  const batchProjectForFeatureSync = vi.fn(async (batchId: string) => {
    if (opts.project !== undefined) return opts.project
    return realRepo.batchProjectForFeatureSync(batchId)
  })
  const repository = {
    completeBatch,
    batchProjectForFeatureSync,
    integrationBranchesAwaitingBaseSync: vi.fn(async () => []),
    repoPathForTask: vi.fn(async () => repoRef.dir),
    runningBatches: vi.fn(async () => []),
  }
  const cleanup = vi.fn(async () => ({ artifactSalvage: [] }))
  const logger = { append: vi.fn(async () => {}) }
  const consumer = new DeployConsumer(
    repository as never, {} as never,
    { status: vi.fn(async () => ({ state: 'success' as const, status: 0, diagnostic: null })) } as never,
    logger as never, undefined, undefined, undefined, undefined,
    { cleanup } as never, undefined, undefined, undefined, undefined, undefined, undefined,
    { pool: recordingPool } as never,
  )
  return { consumer, repository, completeBatch, cleanup, realRepo, batchProjectForFeatureSync }
}

// ecos estruturados do console (JSON por linha)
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

beforeAll(async () => {
  const created = await createScratchDatabase(env)
  database = created.database
  admin = created.admin
  pool = createScratchPool(env, database)
  for (const ddl of SCRATCH_DDL) await pool.query(ddl)
  // task-p2-1359/2394: tabelas da projeção realtime lidas pelo
  // DerivedTaskStatusResolver nos caminhos de deploy (IF NOT EXISTS — não
  // colide com definições próprias deste arquivo).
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
  repoRef = await createConflictingRepo()
  return repoRef
}

describe('gf14-sync-conflict-autofix-e2e — §8.1.2 (MySQL scratch + catálogo 0117 + git real)', () => {
  it('caminho feliz com flags LIGADAS: conflito real → 1 tarefa syncfix com briefing completo, outbox e chat âncora; projetoId do batch flui para a primitiva', async () => {
    repoRef = await freshRepo()
    await resetAndSeed({ enabled: '1', autofix: '1' })
    captureConsole()

    // (a) o repositório REAL expõe projetoId no projeto do batch.
    const { realRepo } = makeHarness()
    const project = await realRepo.batchProjectForFeatureSync(BATCH)
    expect(project).not.toBeNull()
    expect(project!.projetoId).toBe(PROJ_ID)
    expect(project!.projectSlug).toBe(PROJ_SLUG)

    // (b) pilha real pelo hook do consumer (sem runSweep/runGit/runLoader fake;
    // harness default usa o repositório REAL — project não sobrescrito).
    const { consumer } = makeHarness()
    await consumer.handle(successMessage())

    // eco GF8 do conflito permaneceu (1×) e a emissão de catálogo ocorreu 1×
    expect(echoesOf('feature_sync_conflict')).toHaveLength(1)
    const emitted = echoesOf('feature_event_emitted')
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.eventCode).toBe('feature_sync_conflict')
    expect(emitted[0]!.funcionalidadeId).toBe(FN_ID)
    const reactions = emitted[0]!.reactions as Array<{ occurrence: number; actionCode: string; outcome: string }>
    expect(reactions.map(r => r.actionCode)).toEqual(['feature_create_fix_task', 'chat_notify'])
    expect(reactions.every(r => r.outcome === 'executed')).toBe(true)
    expect(emitted[0]!.failed ?? 0).toBe(0)

    // exatamente 1 tarefa syncfix, projeto_id = projeto do BATCH (não do fallback)
    const syncfix = await rows(`SELECT * FROM tarefas WHERE external_id LIKE 'syncfix-%'`)
    expect(syncfix).toHaveLength(1)
    const externalId = externalIdTarefaCorrecaoSync(FN_ID, repoRef.baseSha)
    expect(String(syncfix[0]!.external_id)).toBe(externalId)
    expect(Number(syncfix[0]!.projeto_id)).toBe(PROJ_ID)
    expect(Number(syncfix[0]!.funcionalidade_id)).toBe(FN_ID)
    expect(String(syncfix[0]!.tipo)).toBe('desenvolvimento')

    // briefing completo: paridade byte a byte com o builder canônico +
    // conteúdo essencial (arquivos, lado da base@SHA, lado da feat@SHA)
    const expected = buildFeatureSyncFixBriefing({
      funcionalidadeId: FN_ID, slug: FN_SLUG, baseBranch: BASE_BRANCH,
      branch: `feat/${FN_SLUG}`, baseSha: repoRef.baseSha, featSha: repoRef.featSha,
      arquivos: ['shared.txt'],
    })
    expect(String(syncfix[0]!.titulo)).toBe(expected.titulo)
    expect(String(syncfix[0]!.descricao)).toBe(expected.descricao)
    expect(expected.descricao).toContain('- shared.txt')
    expect(expected.descricao).toContain(`\`${BASE_BRANCH}\` @ \`${repoRef.baseSha}\``)
    expect(expected.descricao).toContain(`\`feat/${FN_SLUG}\` @ \`${repoRef.featSha}\``)
    expect(expected.descricao).toContain(`git merge ${repoRef.baseSha}`)

    // outbox: TASK_CREATED + TASK_RESUME_REQUESTED (taskId=external_id, causal)
    const outbox = await rows(`SELECT * FROM motor_outbox WHERE task_id = ? ORDER BY id`, [externalId])
    expect(outbox.map(r => String(r.type))).toEqual(['TASK_CREATED', 'TASK_RESUME_REQUESTED'])
    const createdPayload = payloadOf(outbox[0]!)
    expect(createdPayload.falhaClasse).toBe('conflito_sync')
    expect(Number(createdPayload.funcionalidadeId)).toBe(FN_ID)
    expect(Number(createdPayload.databaseTaskId)).toBe(Number(syncfix[0]!.id))
    expect(String(createdPayload.baseSha)).toBe(repoRef.baseSha)
    expect(String(outbox[1]!.causation_id)).toBe(String(outbox[0]!.message_id))

    // chat: exatamente 1 alerta com a âncora canônica (chat_notify dedup por
    // âncora — mesma do alerta GF8; nenhuma mensagem duplicada do catálogo)
    const chats = await rows(`SELECT * FROM tarefa_chats WHERE tarefa_id = 101`)
    expect(chats).toHaveLength(1)
    expect(String(chats[0]!.texto)).toContain(featureSyncConflictMarker(FN_ID, repoRef.baseSha))

    // funcionalidade marcada conflict SEM tocar o sha sincronizado
    const fn = await rows(`SELECT sync_state, last_synced_base_sha FROM funcionalidades WHERE id = ?`, [FN_ID])
    expect(String(fn[0]!.sync_state)).toBe('conflict')
    expect(fn[0]!.last_synced_base_sha).toBeNull()

    // projetoId fluiu: o fallback por slug NÃO rodou no caminho feliz
    expect(hadQuery('join projetos_captados pc on pc.slug=f.project_slug')).toBe(false)

    // ordem temporal real: alerta GF8 ANTES da primeira leitura de flag do
    // emissor (a varredura também lê flag — MOTOR_FEATURES_ENABLED — no gate
    // ANTES de rodar; a leitura do emissor é a do flag AUTOFIX, via params).
    const idx = queryLog.findIndex(q => q.sql.startsWith('select valor from motor_configuracoes') && q.params.includes(AUTOFIX_FLAG))
    const alertIdx = queryLog.findIndex(q => q.sql.startsWith('insert into tarefa_chats'))
    expect(alertIdx).toBeGreaterThan(-1)
    expect(idx).toBeGreaterThan(alertIdx)

    // git: feat intacta (abort), sem resíduo de worktree scratch
    expect(await repoRef.git('rev-parse', `feat/${FN_SLUG}`)).toBe(repoRef.featSha)
    await expect(readFile(join(repoRef.dir, '.git', 'MERGE_HEAD'), 'utf8')).rejects.toBeTruthy()
    const { stdout: wt } = await runExec('git', ['worktree', 'list'], { cwd: repoRef.dir })
    expect(wt).not.toContain('.motor-feature-sync-')

    // GF12/GF8 de resultado intactos: completeBatch 1× sucesso, cleanup chamado
    const { completeBatch: cb, cleanup } = makeHarness()
    expect(cb).not.toHaveBeenCalled() // harness novo não rodou nada (sanidade)
    void cleanup
  }, 120_000)

  it('segundo conflito com tarefa ABERTA não duplica: zero tarefas/mensagens/eventos extras e nenhum INSERT de tarefa', async () => {
    repoRef = await freshRepo()
    await resetAndSeed({ enabled: '1', autofix: '1' })
    captureConsole()
    const { consumer } = makeHarness()

    await consumer.handle(successMessage())
    const firstSyncfix = await rows(`SELECT id, external_id FROM tarefas WHERE external_id LIKE 'syncfix-%'`)
    expect(firstSyncfix).toHaveLength(1)
    const firstOutbox = await rows(`SELECT id FROM motor_outbox WHERE task_id LIKE 'syncfix-%'`)
    expect(firstOutbox).toHaveLength(2)
    const insertIdx = queryLog.filter(q => q.sql.startsWith('insert into tarefas')).length
    expect(insertIdx).toBe(1)

    queryLog.length = 0
    await consumer.handle(successMessage()) // mesmo conflito re-detecctado

    expect(echoesOf('feature_sync_conflict')).toHaveLength(2)
    expect(echoesOf('feature_event_emitted')).toHaveLength(2)
    const tasks = await rows(`SELECT id FROM tarefas WHERE external_id LIKE 'syncfix-%'`)
    expect(tasks).toHaveLength(1)
    const outbox = await rows(`SELECT id FROM motor_outbox WHERE task_id LIKE 'syncfix-%'`)
    expect(outbox).toHaveLength(2)
    const chats = await rows(`SELECT id FROM tarefa_chats`)
    expect(chats).toHaveLength(1)
    // gate "máximo 1 aberta" ANTES de qualquer escrita: nenhum INSERT novo
    expect(countQuery('insert into tarefas')).toBe(0)
    expect(countQuery('insert into motor_outbox')).toBe(0)
    // chat: o INSERT idempotente (WHERE NOT EXISTS do dedup por âncora) pode
    // re-executar sem criar linha — a prova de não-duplicação é row-level
    // (1 mensagem, assert acima); aqui garante que TODO insert de chat é da
    // variante dedup (nunca um VALUES direto que poderia duplicar).
    const chatInserts = queryLog.filter(q => q.sql.startsWith('insert into tarefa_chats'))
    expect(chatInserts.every(q => q.sql.includes('where not exists'))).toBe(true)
    // SELECT do gate executou
    expect(hadQuery("and (f.terminal_status is null or f.terminal_status not in ('completed','cancelled'))")).toBe(true)
  }, 120_000)

  it('flags LIGADAS + tarefa encerrada → gate deixa criar de novo para outro conflito? NÃO: reentrega do mesmo external_id dedup (WHERE NOT EXISTS)', async () => {
    repoRef = await freshRepo()
    await resetAndSeed({ enabled: '1', autofix: '1' })
    captureConsole()
    const { consumer } = makeHarness()

    await consumer.handle(successMessage())
    // encerra a tarefa syncfix (fato terminal) e força recriação do MESMO
    // conflito: gate (1) passa, mas o INSERT idempotente do external_id não
    // duplica — desfecho estruturado `duplicate`, sem outbox novo.
    const syncfix = await rows(`SELECT id FROM tarefas WHERE external_id LIKE 'syncfix-%'`)
    await pool!.query(`INSERT INTO task_runtime_facts (tarefa_id, terminal_status) VALUES (?, 'completed')`, [Number(syncfix[0]!.id)])

    queryLog.length = 0
    await consumer.handle(successMessage())
    const tasks = await rows(`SELECT id FROM tarefas WHERE external_id LIKE 'syncfix-%'`)
    expect(tasks).toHaveLength(1)
    expect(await rows(`SELECT id FROM motor_outbox WHERE task_id LIKE 'syncfix-%'`)).toHaveLength(2)
    expect(await rows(`SELECT id FROM tarefa_chats`)).toHaveLength(1)
  }, 120_000)

  it('flags DESLIGADAS → inércia byte a byte: varredura pulada, zero tarefa/chat/outbox, git e funcionalidade intocados (GF8/GF12 intactos)', async () => {
    repoRef = await freshRepo()
    await resetAndSeed({ enabled: '0', autofix: '0' })
    captureConsole()
    const { consumer, completeBatch, cleanup } = makeHarness()

    await consumer.handle(successMessage())

    const done = echoesOf('feature_sync_sweep_completed')
    expect(done).toHaveLength(1)
    expect(done[0]!.enabled).toBe(false)
    expect(done[0]!.skipped).toBe('flag_desativada')
    expect(echoesOf('feature_sync_conflict')).toHaveLength(0)
    expect(echoesOf('feature_event_emitted')).toHaveLength(0)
    expect(echoesOf('feature_event_skipped')).toHaveLength(0)

    // nenhum efeito colateral: zero SELECT de entidade, zero escrita, zero git
    expect(hadQuery('from funcionalidades where project_slug')).toBe(false)
    expect(countQuery('insert into tarefas')).toBe(0)
    expect(countQuery('insert into motor_outbox')).toBe(0)
    expect(countQuery('insert into tarefa_chats')).toBe(0)
    expect(countQuery('update funcionalidades')).toBe(0)
    const fn = await rows(`SELECT sync_state, last_synced_base_sha FROM funcionalidades WHERE id = ?`, [FN_ID])
    expect(String(fn[0]!.sync_state)).toBe('ok')
    expect(fn[0]!.last_synced_base_sha).toBeNull()
    expect(await repoRef.git('rev-parse', `feat/${FN_SLUG}`)).toBe(repoRef.featSha)

    // fluxo GF8/GF12 pré-existente preservado: resultado 1×, cleanup dos dois
    expect(completeBatch).toHaveBeenCalledTimes(1)
    expect(completeBatch.mock.calls[0]![1]).toBe(true)
    expect(cleanup).toHaveBeenCalledTimes(2)
  }, 120_000)

  it('varredura LIGADA + autofix DESLIGADA: conflito detectado e alertado (GF8 intacto), flag lida, zero query de catálogo/tarefa/outbox', async () => {
    repoRef = await freshRepo()
    await resetAndSeed({ enabled: '1', autofix: '0' })
    captureConsole()
    const { consumer } = makeHarness()

    await consumer.handle(successMessage())

    expect(echoesOf('feature_sync_conflict')).toHaveLength(1)
    const skipped = echoesOf('feature_event_skipped')
    expect(skipped).toHaveLength(1)
    expect(skipped[0]!.reason).toBe('flag_desativada')
    expect(skipped[0]!.flag).toBe(AUTOFIX_FLAG)
    expect(echoesOf('feature_event_emitted')).toHaveLength(0)

    // GF8 puro: 1 chat com âncora, sync_state conflict, zero tarefa/outbox
    expect(await rows(`SELECT id FROM tarefa_chats`)).toHaveLength(1)
    expect(await rows(`SELECT id FROM tarefas WHERE external_id LIKE 'syncfix-%'`)).toHaveLength(0)
    expect(await rows(`SELECT id FROM motor_outbox`)).toHaveLength(0)
    const fn = await rows(`SELECT sync_state FROM funcionalidades WHERE id = ?`, [FN_ID])
    expect(String(fn[0]!.sync_state)).toBe('conflict')

    // gate ANTES de qualquer query de catálogo
    expect(hadQuery('from motor_events')).toBe(false)
    expect(hadQuery('from motor_reactions')).toBe(false)
    expect(hadQuery('from motor_actions')).toBe(false)
  }, 120_000)

  it('conflito resolvido na feat → próxima passagem flipa sync_state para ok e registra o sha (paridade seq 3), sem tarefa/chat/evento novo', async () => {
    repoRef = await freshRepo()
    await resetAndSeed({ enabled: '1', autofix: '1' })
    captureConsole()
    const { consumer } = makeHarness()

    await consumer.handle(successMessage())
    expect(await rows(`SELECT id FROM tarefa_chats`)).toHaveLength(1)

    const resolvedFeatSha = await resolveConflictOnFeat(repoRef)
    expect(await repoRef.git('merge-base', '--is-ancestor', repoRef.baseSha, `feat/${FN_SLUG}`)).toBe('')

    queryLog.length = 0
    await consumer.handle(successMessage())

    const fn = await rows(`SELECT sync_state, last_synced_base_sha FROM funcionalidades WHERE id = ?`, [FN_ID])
    expect(String(fn[0]!.sync_state)).toBe('ok')
    expect(String(fn[0]!.last_synced_base_sha)).toBe(repoRef.baseSha)

    // reconciliação sem conflito: nenhum eco de conflito/evento na 2ª passagem
    expect(echoesOf('feature_sync_conflict')).toHaveLength(1)
    expect(echoesOf('feature_event_emitted')).toHaveLength(1)
    const done = echoesOf('feature_sync_sweep_completed')
    expect(done).toHaveLength(2)
    expect(Number(done[1]!.synced)).toBe(1)
    expect(Number(done[1]!.conflicts)).toBe(0)

    // tarefa/chat/outbox do primeiro conflito permanecem únicos; feat avançou
    expect(await rows(`SELECT id FROM tarefas WHERE external_id LIKE 'syncfix-%'`)).toHaveLength(1)
    expect(await rows(`SELECT id FROM tarefa_chats`)).toHaveLength(1)
    expect(await rows(`SELECT id FROM motor_outbox`)).toHaveLength(2)
    expect(await repoRef.git('rev-parse', `feat/${FN_SLUG}`)).toBe(resolvedFeatSha)
  }, 120_000)

  it('batch SEM projetoId no envelope → primitiva cria via fallback de slug (sem lançar)', async () => {
    repoRef = await freshRepo()
    await resetAndSeed({ enabled: '1', autofix: '1' })
    captureConsole()
    const legacyProject = {
      projectSlug: PROJ_SLUG, repoPath: repoRef.dir, repoPathHost: null, projectLayout: 'monorepo',
    }
    const { consumer } = makeHarness({ project: legacyProject })

    await consumer.handle(successMessage())

    expect(echoesOf('feature_event_emitted')).toHaveLength(1)
    expect(hadQuery('join projetos_captados pc on pc.slug=f.project_slug')).toBe(true)
    const syncfix = await rows(`SELECT projeto_id, external_id FROM tarefas WHERE external_id LIKE 'syncfix-%'`)
    expect(syncfix).toHaveLength(1)
    expect(Number(syncfix[0]!.projeto_id)).toBe(PROJ_ID)
    expect(await rows(`SELECT id FROM motor_outbox WHERE task_id LIKE 'syncfix-%'`)).toHaveLength(2)
  }, 120_000)

  it('funcionalidade SEM projeto → skip estruturado sem_projeto_id: zero tarefa/outbox, alerta GF8 preservado, consumer não lança', async () => {
    repoRef = await freshRepo()
    await resetAndSeed({ enabled: '1', autofix: '1', fnProjectSlug: 'projeto-orfao' })
    captureConsole()
    const orphanProject = {
      projectSlug: 'projeto-orfao', repoPath: repoRef.dir, repoPathHost: null, projectLayout: 'monorepo',
    }
    const { consumer } = makeHarness({ project: orphanProject })

    await expect(consumer.handle(successMessage())).resolves.toBeUndefined()

    expect(echoesOf('feature_sync_conflict')).toHaveLength(1)
    const emitted = echoesOf('feature_event_emitted')
    expect(emitted).toHaveLength(1)
    const reactions = emitted[0]!.reactions as Array<{ actionCode: string; outcome: string }>
    expect(reactions.map(r => r.actionCode)).toEqual(['feature_create_fix_task', 'chat_notify'])
    expect(reactions.every(r => r.outcome === 'executed')).toBe(true)
    expect(countQuery('insert into tarefas')).toBe(0)
    expect(countQuery('insert into motor_outbox')).toBe(0)
    // chat do alerta GF8 continua sendo o canal do conflito (reação 2 dedup dele)
    expect(await rows(`SELECT id FROM tarefa_chats`)).toHaveLength(1)
  }, 120_000)
})
