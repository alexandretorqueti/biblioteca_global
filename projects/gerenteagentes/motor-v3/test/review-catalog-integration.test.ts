// @vitest-environment node
/**
 * T9 (task-p2-1214, subtarefa 4) — TESTE DE INTEGRAÇÃO do catálogo de governança
 * da revisão (§6 de projects/gerenteagentes/docs/REVISAO-ANALISTA-SUBTAREFAS.md).
 *
 * Espelha `test/feature-catalog-gf13.test.ts` (aceite do catálogo §8.3) com o
 * padrão `test/mysql-regression-support.ts`: database scratch isolada
 * (`motor_v3_scratch<char>`), NUNCA a base do motor, e falha alto sem skip
 * quando o MySQL não está disponível. O arquivo de seed é resolvido por GLOB
 * `*_review_catalogo*.sql` (o número pode ser renumerado pelo journal — a
 * análise reservou 0119, publicado foi 0120; ver decisão 1 do cabeçalho da
 * migration).
 *
 * Diferença estrutural vs GF13 (contrato do emissor): o §6 usa o modelo
 * PROGRESSIVO do `EventClassifier` (occurrence 1→ação A, 2→ação B, ocorrência
 * além da última reação cai no fallback à última — B13), não a cascata ordenada.
 * Por isso este scratch cria também `motor_occurrences`, e a prova de progressão
 * emite o MESMO evento em sequência num escopo (task, subtask, generation).
 *
 * ⚠️ Desvio documentado do `MOTOR_CATALOG_SCRATCH_DDL` (fidelidade deliberada):
 * a base real do motor (projeto_640, probe read-only 07/12/2026) NÃO possui
 * índice único em (event_id, tarefa_id, subtarefa_id, generation) em
 * `motor_occurrences` — as 49 linhas da base têm `count=1`, ou seja, o
 * `INSERT ... ON DUPLICATE KEY UPDATE` do EventClassifier NUNCA incrementa em
 * produção e a progressão de occurrence do §6 fica inatingível. O índice é o
 * próprio contrato B13 em que o classifier foi escrito; este scratch o cria
 * (e a prova 2.0 o exige presente) para validar a progressão projetada.
 * A ausência na base real é um GAP de infraestrutura anterior à T9, registrado
 * aqui como evidência para a tarefa de wiring/deploy — nada nesta subtarefa
 * altera schema de produção.
 *
 * Provas (critérios de aceite da subtarefa):
 * 1. Seed PURO: o glob resolve exatamente 1 arquivo; todo statement é SET/INSERT
 *    (nenhum DDL) e o arquivo aplica no MySQL sem erro (beforeAll);
 * 2. `CatalogLoader` REAL carrega: os 6 eventos §6 (verificacao/subtarefa,
 *    priorities 66/67/68/69/71/72 — 70 ocupado por E07, decisão 3 da seed),
 *    6 padrões exact/code, as 6 ações novas (primitivas §6 + eco `log`,
 *    `on_partial_failure='continue'`, `is_terminal=0`), as 9 reações na ordem
 *    EXATA do §6 (com flag+policy em params_json) e as 4 flags com valor '0';
 * 3. Idempotência: reexecutar a migration não duplica linha alguma e o
 *    INSERT IGNORE não sobrescreve flag já ligada (rollout preservado);
 * 4. Para CADA evento, com a flag correta LIGADA no banco (resolver REAL do
 *    `createGovernanceFlagResolver` lendo `motor_configuracoes`, construído pelo
 *    próprio emissor), `emitReviewEvent` classifica pelo code canônico (catálogo
 *    real via `EventClassifier`) e dispara a ação esperada — provado com spy no
 *    executor (efeitos das primitivas NÃO executam): verdict_rejected→
 *    review_return_to_dev; low_confidence occ1→review_second_opinion, occ2→
 *    chat_notify; citation_mismatch occ1→review_second_opinion, occ2→audit_log;
 *    divergent_opinions occ1→chat_notify_divergence, occ2→audit_log;
 *    chain_exhausted→review_fail_open; outcome_regressed→calibration_record;
 *    e occurrence repetida de verdict_rejected cai no fallback à ÚLTIMA reação
 *    (review_return_to_dev — D1: sem teto próprio, orçamento do motor);
 * 5. Gate por flag CORRETA: evento emitido com a(s) outra(s) flag(s) ligada(s)
 *    e a própria desligada permanece `flag_desativada` (zero occurrence);
 * 6. Zero colisão com o catálogo vigente: fixtures preexistentes (chat_notify/
 *    log da 0117, E07 priority 70, flags MOTOR_*) ficam byte-idênticas; codes e
 *    priorities únicos no catálogo resultante; a reação 2 de low_confidence
 *    reusa o MESMO id da ação chat_notify; `validateCatalogPrimitives()` com
 *    ZERO divergência para as ações novas (executor real + registry real);
 * 7. Inércia: com as flags '0' do seed, `emitReviewEvent` não executa nenhuma
 *    ação (gate ANTES de qualquer query de catálogo — loader espiado nunca é
 *    chamado; zero linhas em `motor_occurrences`).
 *
 * Ambiente: database scratch isolada; sem rede externa; sem config do OpenClaw.
 */
import { readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { drizzle } from 'drizzle-orm/mysql2'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { CatalogLoader } from '../src/catalog/CatalogLoader.js'
import { EventClassifier } from '../src/classifier/EventClassifier.js'
import * as schema from '../src/db/schema.js'
import { ActionExecutor } from '../src/executor/ActionExecutor.js'
import { registerAllPrimitives } from '../src/primitives/index.js'
import {
  emitReviewEvent,
  REVIEW_EVENT_FLAG_KEYS,
  type ReviewEventEmissionResult,
  type ReviewEventQueryable,
} from '../src/review/review-event-emitter.js'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

// ── Glob do seed (NUNCA hardcodear o número — pode ser renumerado) ──────────
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
function resolveSeedFile(): string {
  const matches = readdirSync(MIGRATIONS_DIR)
    .filter(f => f.includes('_review_catalogo') && f.endsWith('.sql'))
    .sort()
  if (matches.length !== 1) {
    throw new Error(
      `glob "*_review_catalogo*.sql" deve resolver exatamente 1 migration do catálogo §6; ` +
      `encontrados ${matches.length}: ${JSON.stringify(matches)}`,
    )
  }
  return join(MIGRATIONS_DIR, matches[0]!)
}
const MIGRATION_FILE = resolveSeedFile()
const env = resolveMotorMySqlEnv()

// ── Contratos do §6 (doc canônica) — o que este teste aceita ────────────────
const EXPECTED_REACTIONS: Record<string, string[]> = {
  review_verdict_rejected: ['review_return_to_dev'],
  review_low_confidence: ['review_second_opinion', 'chat_notify'],
  review_citation_mismatch: ['review_second_opinion', 'audit_log'],
  review_divergent_opinions: ['chat_notify_divergence', 'audit_log'],
  review_chain_exhausted: ['review_fail_open'],
  review_outcome_regressed: ['calibration_record'],
}
const EXPECTED_PRIORITIES: Record<string, number> = {
  review_verdict_rejected: 66,
  review_low_confidence: 67,
  review_citation_mismatch: 68,
  review_divergent_opinions: 69,
  review_chain_exhausted: 71,
  review_outcome_regressed: 72,
}
/** Composição canônica do §6 por ação nova (primitivas do ponto + eco `log`). */
const EXPECTED_PRIMITIVES: Record<string, string[]> = {
  review_return_to_dev: ['session_send', 'chat_notify', 'audit_log', 'log'],
  review_second_opinion: ['session_create', 'audit_log', 'log'],
  chat_notify_divergence: ['chat_notify', 'log'],
  audit_log: ['audit_log', 'log'],
  review_fail_open: ['audit_log', 'chat_notify', 'feed_event', 'log'],
  calibration_record: ['audit_log', 'log'],
}
const EXPECTED_ECHO_LEVEL: Record<string, string> = {
  review_return_to_dev: 'warn',
  review_second_opinion: 'warn',
  chat_notify_divergence: 'info',
  audit_log: 'info',
  review_fail_open: 'warn',
  calibration_record: 'info',
}
/** policies semânticas semeadas em params_json (ordem da tabela (e) da seed). */
const EXPECTED_POLICIES: Record<string, string> = {
  'review_verdict_rejected:1': 'return_with_corrective_context',
  'review_low_confidence:1': 'second_opinion_next_chain_model',
  'review_low_confidence:2': 'human_alert',
  'review_citation_mismatch:1': 'second_opinion_ghost_citations',
  'review_citation_mismatch:2': 'audit_ghost_citations',
  'review_divergent_opinions:1': 'human_alert_both_sides',
  'review_divergent_opinions:2': 'audit_divergence',
  'review_chain_exhausted:1': 'fail_open_subtask_continues',
  'review_outcome_regressed:1': 'record_outcome_no_autocorrection',
}
const EVENT_CODES = Object.keys(EXPECTED_REACTIONS)
const NEW_ACTION_CODES = Object.keys(EXPECTED_PRIMITIVES)
const NEW_PRIMITIVES = ['session_send', 'session_create', 'audit_log', 'feed_event']
const FLAG_KEYS = [
  'MOTOR_REVIEW_REJECTION_ENABLED',
  'MOTOR_REVIEW_SECOND_OPINION_ENABLED',
  'MOTOR_REVIEW_ENABLED',
  'MOTOR_REVIEW_OUTCOMES_ENABLED',
]

let database = ''
let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin'] | null = null
let pool: Pool | null = null
let fixtureSnapshot: Record<string, unknown> | null = null

/** DDL fiel às colunas do `src/db/schema.ts`, com as MESMAS reduções
 *  documentadas do scratch do projeto (FKs omitidas), espelho de
 *  feature-catalog-gf13, + `motor_occurrences` com o índice único de escopo
 *  B13 (ver nota de desvio no cabeçalho — pré-condição do modelo progressivo
 *  que a prova 4 exige). */
const CATALOG_DDL = [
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
  // Espelho fiel de migrations/0027_motor_configuracoes.sql (chave UNIQUE é o
  // que dá a idempotência do INSERT IGNORE da seed).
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
  // Colunas fiéis a schema.ts/motor-v3 drizzle 0000; + índice único de escopo
  // B13 (NOTA DE DESVIO no cabeçalho: a base real não o possui — sem ele o
  // modelo progressivo do §6 não progride além da occurrence 1).
  `CREATE TABLE \`motor_occurrences\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`event_id\` int NOT NULL,
    \`tarefa_id\` varchar(100) NOT NULL,
    \`subtarefa_id\` int DEFAULT NULL,
    \`generation\` int NOT NULL DEFAULT 1,
    \`count\` int NOT NULL DEFAULT 1,
    \`last_occurred_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`motor_occurrences_event_idx\` (\`event_id\`),
    UNIQUE KEY \`motor_occurrences_scope_unique\` (\`event_id\`,\`tarefa_id\`,\`subtarefa_id\`,\`generation\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

/** Remove comentários de linha e normaliza um statement para inspeção. */
function stripSqlComments(statement: string): string {
  return statement
    .split('\n')
    .filter(line => !line.trim().startsWith('--'))
    .join('\n')
    .trim()
}

async function migrationStatements(): Promise<string[]> {
  const raw = await readFile(MIGRATION_FILE, 'utf8')
  return raw
    .split('--> statement-breakpoint')
    .map(s => s.trim())
    .filter(s => stripSqlComments(s).length > 0)
}

async function applyMigration(): Promise<void> {
  for (const statement of await migrationStatements()) {
    await pool!.query(statement)
  }
}

async function countRows(table: string, where = ''): Promise<number> {
  const [rows] = await pool!.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM \`${table}\`${where ? ` WHERE ${where}` : ''}`,
  )
  return Number(rows[0]?.n ?? -1)
}

async function setFlag(chave: string, valor: '0' | '1'): Promise<void> {
  await pool!.query(
    `UPDATE motor_configuracoes SET valor = CAST(? AS JSON) WHERE chave = ?`,
    [valor, chave],
  )
}

async function setAllFlags(valor: '0' | '1'): Promise<void> {
  for (const chave of FLAG_KEYS) await setFlag(chave, valor)
}

/** Fixtures do catálogo VIGENTE (o que a base real já tem antes da seed §6):
 *  primitivas chat_notify/log, ação chat_notify da 0117 (REUSADA pela reação 2
 *  de review_low_confidence), evento inicial E07 (priority 70 — ocupado, decisão
 *  3 da seed) e flags MOTOR_* preexistentes (incl. o gate global da T8, que a
 *  seed NÃO toca). */
async function seedExistingCatalogFixture(): Promise<void> {
  await pool!.query(
    `INSERT INTO motor_primitives (code, name, domain, description) VALUES
     ('chat_notify', 'Notificar no chat da tarefa com dedup por âncora', 'db', 'fixture 0117'),
     ('log', 'Registrar log estruturado', 'control', 'fixture seed inicial')`,
  )
  await pool!.query(
    `INSERT INTO motor_actions (code, name, description, primitives_json, on_partial_failure, is_terminal, active)
     VALUES ('chat_notify', 'Notificar no chat e ecoar', 'fixture 0117',
       JSON_ARRAY(
         JSON_OBJECT('primitive', 'chat_notify'),
         JSON_OBJECT('primitive', 'log', 'params', JSON_OBJECT('level', 'info', 'message', 'gf13_catalogo:chat_notify'))
       ), 'continue', 0, 1)`,
  )
  await pool!.query(
    `INSERT INTO motor_events (code, name, category, scope, priority, active)
     VALUES ('E07_WORKSPACE_INVALID', 'Workspace Inválido', 'erro', 'subtarefa', 70, 1)`,
  )
  await pool!.query(
    `INSERT INTO motor_configuracoes (chave, tipo, valor, valor_padrao, regra_validacao, descricao) VALUES
     ('MOTOR_SUBTASK_REVIEW_ENABLED', 'boolean', '1', '0', 'booleano', 'gate global da revisão (T8/D3) — fixture'),
     ('MOTOR_FEATURES_ENABLED', 'boolean', '0', '0', 'booleano', 'fixture 0117')`,
  )
}

/** Fotografia byte-idêntica (todas as colunas) das linhas preexistentes. */
async function snapshotFixtures(): Promise<Record<string, unknown>> {
  const q = async (sqlText: string) => (await pool!.query<RowDataPacket[]>(sqlText))[0]
  return {
    events: await q('SELECT * FROM motor_events WHERE code = \'E07_WORKSPACE_INVALID\''),
    actions: await q('SELECT * FROM motor_actions WHERE code = \'chat_notify\''),
    primitives: await q('SELECT * FROM motor_primitives WHERE code IN (\'chat_notify\',\'log\') ORDER BY code'),
    configs: await q('SELECT * FROM motor_configuracoes WHERE chave IN (\'MOTOR_SUBTASK_REVIEW_ENABLED\',\'MOTOR_FEATURES_ENABLED\') ORDER BY chave'),
  }
}

/** Loader real envolvido com spies (prova que a classificação passou pelo
 *  catálogo do banco; cobre exatamente os métodos consumidos pelo
 *  `EventClassifier.classify`). */
function instrumentLoader(real: CatalogLoader) {
  return {
    load: vi.fn(() => real.load()),
    getEventByCode: vi.fn((code: string) => real.getEventByCode(code)),
    getPatternsForEvent: vi.fn((eventId: number) => real.getPatternsForEvent(eventId)),
    getReactionsForEvent: vi.fn((eventId: number) => real.getReactionsForEvent(eventId)),
    getActionById: vi.fn((id: number) => real.getActionById(id)),
  }
}

function silentLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

interface EmitScope { taskId: string; subtaskId: number }
interface EmitCase {
  result: ReviewEventEmissionResult
  execute: ReturnType<typeof vi.fn>
  spyLoader: ReturnType<typeof instrumentLoader>
  logger: ReturnType<typeof silentLogger>
  actionIdToCode: Map<number, string>
}

/**
 * Emissão contra o estado REAL do banco:
 * - flagResolver NÃO é injetado → o emissor constrói o
 *   `createGovernanceFlagResolver(pool)` (leitura viva de `motor_configuracoes`);
 * - classificador é o `EventClassifier` REAL sobre o `CatalogLoader` REAL
 *   (patents/reações/occurrences vêm do catálogo semeado pela migration);
 * - único fake é o executor (spy): devolve ActionResult sucesso sem executar
 *   os efeitos das primitivas — a identidade da ação executada (actionId →
 *   code do catálogo) é exatamente o que se aceita.
 */
async function emitWithRealCatalog(eventCode: string, scope: EmitScope): Promise<EmitCase> {
  const db = drizzle(pool!, { schema, mode: 'default' })
  // Loader separado só para o mapa id→code (não contamina os spies do loader
  // que o classificador usa).
  const mapCatalog = await new CatalogLoader(db).load()
  const actionIdToCode = new Map(mapCatalog.actions.map(a => [a.id, a.code]))
  const spyLoader = instrumentLoader(new CatalogLoader(db))
  const classifier = new EventClassifier(db, spyLoader as unknown as CatalogLoader)
  const execute = vi.fn(async (actionId: number) => {
    const actionCode = actionIdToCode.get(actionId) ?? `action_${actionId}`
    return { actionCode, success: true, primitivesExecuted: [actionCode, 'log'], compensated: false }
  })
  const logger = silentLogger()
  const result = await emitReviewEvent({
    eventCode,
    taskId: scope.taskId,
    subtaskId: scope.subtaskId,
    payload: { message: `aceite t9 integração catálogo §6 (${eventCode})`, diagnostico: 'diagnóstico do aceite' },
    deps: {
      pool: pool as unknown as ReviewEventQueryable,
      classifier,
      executor: { execute },
      logger,
    },
  })
  return { result, execute, spyLoader, logger, actionIdToCode }
}

function scopeFor(code: string, prefix: string): EmitScope {
  return { taskId: `${prefix}:${code}`, subtaskId: 100 + EVENT_CODES.indexOf(code) }
}

describe('review-catalog-integration — catálogo §6 real (seed glob + CatalogLoader + EventClassifier + flagResolver reais)', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    for (const ddl of CATALOG_DDL) await pool.query(ddl)
    await seedExistingCatalogFixture()
    fixtureSnapshot = await snapshotFixtures()
    await applyMigration()
  }, 180_000)

  afterAll(async () => {
    await setAllFlags('0').catch(() => undefined)
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  /* ──────────────────────────────────────────────────────────────────────
   * 1. Seed puro: glob resolve 1 arquivo; só SET/INSERT; aplica sem erro.
   * ────────────────────────────────────────────────────────────────────── */
  it('1. glob "*_review_catalogo*.sql" resolve 1 seed puro (só SET/INSERT, nenhum DDL) que aplica no MySQL', async () => {
    expect(basename(MIGRATION_FILE)).toMatch(/^\d+_review_catalogo.*\.sql$/)
    const statements = await migrationStatements()
    // 1 (SET NAMES) + 6 eventos + 4 primitivas + 6 ações + 1 patterns + 1 reactions + 1 flags
    expect(statements, `seed §6 (${basename(MIGRATION_FILE)}) deve ter exatamente 20 statements`).toHaveLength(20)
    for (const statement of statements) {
      const clean = stripSqlComments(statement)
      expect(/^(SET NAMES|INSERT)/i.test(clean), `statement não-INSERT/SET no seed: ${clean.slice(0, 60)}`).toBe(true)
      expect(/\b(CREATE|ALTER|DROP|TRUNCATE|RENAME)\b/i.test(clean), `DDL proibido no seed: ${clean.slice(0, 60)}`).toBe(false)
    }
    // Aplicação sem erro já ocorreu no beforeAll (a contagem abaixo a comprova).
    expect(await countRows('motor_events', "`code` LIKE 'review\\_%'")).toBe(6)
  })

  it('2.0 o scratch possui o índice único de escopo B13 (NOTA DE DESVIO do cabeçalho: falta na base real)', async () => {
    const [idx] = await pool!.query<RowDataPacket[]>(
      `SHOW INDEX FROM motor_occurrences WHERE Key_name = 'motor_occurrences_scope_unique'`,
    )
    expect(idx.map(r => String(r.Column_name))).toEqual([
      'event_id', 'tarefa_id', 'subtarefa_id', 'generation',
    ])
  })

  /* ──────────────────────────────────────────────────────────────────────
   * 2. Conteúdo do catálogo via CatalogLoader REAL.
   * ────────────────────────────────────────────────────────────────────── */
  it('2.1 CatalogLoader real carrega os 6 eventos §6 (verificacao/subtarefa, priorities livres 66-69/71-72, ativos)', async () => {
    const loader = new CatalogLoader(drizzle(pool!, { schema, mode: 'default' }))
    const catalog = await loader.load()
    for (const code of EVENT_CODES) {
      const event = catalog.events.find(e => e.code === code)
      expect(event, `evento ${code} ausente do catálogo`).toBeDefined()
      expect(event!.category).toBe('verificacao')
      expect(event!.scope).toBe('subtarefa')
      expect(event!.priority).toBe(EXPECTED_PRIORITIES[code])
      expect(event!.active).toBe(true)
      expect(event!.name.trim().length).toBeGreaterThan(0)
    }
    // O conjunto de eventos novos do seed é EXATAMENTE o §6 (nada a mais).
    expect(catalog.events.filter(e => e.code.startsWith('review_')).map(e => e.code).sort())
      .toEqual([...EVENT_CODES].sort())
  })

  it('2.2 cada evento §6 tem 1 padrão exact/code com o code canônico (6 patterns no total)', async () => {
    const loader = new CatalogLoader(drizzle(pool!, { schema, mode: 'default' }))
    await loader.load()
    for (const code of EVENT_CODES) {
      const event = await loader.getEventByCode(code)
      expect(event, `getEventByCode(${code}) não resolve`).toBeDefined()
      const patterns = await loader.getPatternsForEvent(event!.id)
      expect(patterns, `${code} deve ter exatamente 1 padrão`).toHaveLength(1)
      expect(patterns[0]!.pattern).toBe(code)
      expect(patterns[0]!.matchType).toBe('exact')
      expect(patterns[0]!.matchTarget).toBe('code')
      expect(patterns[0]!.active).toBe(true)
    }
    expect(await countRows('motor_patterns', "`pattern` LIKE 'review\\_%'")).toBe(6)
  })

  it('2.3 as 6 ações novas: primitivas §6 + eco log review_catalogo:<code>, continue, is_terminal 0, ativas', async () => {
    const loader = new CatalogLoader(drizzle(pool!, { schema, mode: 'default' }))
    const catalog = await loader.load()
    for (const code of NEW_ACTION_CODES) {
      const action = catalog.actions.find(a => a.code === code)
      expect(action, `ação ${code} ausente`).toBeDefined()
      expect(action!.active).toBe(true)
      expect(action!.isTerminal, `D1: ${code} não pode ser terminal`).toBe(false)
      expect(action!.onPartialFailure).toBe('continue')
      const primitives = action!.primitives as Array<{ primitive: string; params?: Record<string, unknown> }>
      expect(primitives.map(p => p.primitive), `composição de ${code}`).toEqual(EXPECTED_PRIMITIVES[code])
      const echo = primitives[primitives.length - 1]!
      expect(echo.primitive).toBe('log')
      expect(echo.params, `eco de ${code}`).toEqual({ level: EXPECTED_ECHO_LEVEL[code], message: `review_catalogo:${code}` })
    }
    // Primitivas descritivas novas do §6 no banco; chat_notify/log vigentes NÃO reinseridas.
    expect(await countRows('motor_primitives', "`code` IN ('session_send','session_create','audit_log','feed_event')")).toBe(4)
    expect(await countRows('motor_primitives', "`code` = 'chat_notify'")).toBe(1)
    expect(await countRows('motor_primitives', "`code` = 'log'")).toBe(1)
  })

  it('2.4 as 9 reações do §6 na ordem exata (occurrence 1→2, flag+policy em params_json, sem condição)', async () => {
    const loader = new CatalogLoader(drizzle(pool!, { schema, mode: 'default' }))
    await loader.load()
    let total = 0
    for (const code of EVENT_CODES) {
      const event = await loader.getEventByCode(code)
      const reactions = await loader.getReactionsForEvent(event!.id)
      expect(reactions, `reações de ${code}`).toHaveLength(EXPECTED_REACTIONS[code].length)
      const observed = await Promise.all(reactions.map(async r => {
        const action = await loader.getActionById(r.actionId)
        expect(r.active).toBe(true)
        expect(r.condition ?? null, `${code} occurrence ${r.occurrence} não deve ter condição`).toBeNull()
        const params = r.params as Record<string, unknown>
        // params_json registra o gate do PONTO (§6) e a policy semântica.
        expect(params.flag).toBe(REVIEW_EVENT_FLAG_KEYS[code])
        expect(params.policy).toBe(EXPECTED_POLICIES[`${code}:${r.occurrence}`])
        return action?.code
      }))
      expect(observed, `ordem de reações de ${code}`).toEqual(EXPECTED_REACTIONS[code])
      reactions.forEach((r, i) => expect(r.occurrence).toBe(i + 1))
      total += reactions.length
    }
    expect(total, 'catálogo §6 tem exatamente 9 reações').toBe(9)
  })

  it('2.5 as 4 flags do §6 nascem desligadas (valor e valor_padrao "0", tipo boolean)', async () => {
    const [flagRows] = await pool!.query<RowDataPacket[]>(
      `SELECT chave, tipo, valor, valor_padrao FROM motor_configuracoes WHERE chave IN (?,?,?,?)`,
      FLAG_KEYS,
    )
    expect(flagRows).toHaveLength(4)
    for (const row of flagRows) {
      expect(row.tipo).toBe('boolean')
      expect(String(row.valor), `flag ${row.chave} deve nascer desligada`).toBe('0')
      expect(String(row.valor_padrao)).toBe('0')
    }
  })

  /* ──────────────────────────────────────────────────────────────────────
   * 3. Idempotência da migration.
   * ────────────────────────────────────────────────────────────────────── */
  it('3. reexecução da migration é idempotente (NOT EXISTS/INSERT IGNORE; flag já ligada não é sobrescrita)', async () => {
    const snapshot = async () => ({
      events: await countRows('motor_events', "`code` LIKE 'review\\_%'"),
      patterns: await countRows('motor_patterns', "`pattern` LIKE 'review\\_%'"),
      primitives: await countRows('motor_primitives', "`code` IN ('session_send','session_create','audit_log','feed_event')"),
      actions: await countRows('motor_actions', '`code` IN (' + NEW_ACTION_CODES.map(c => `'${c}'`).join(',') + ')'),
      reactions: await countRows('motor_reactions', '`event_id` IN (SELECT id FROM motor_events WHERE code LIKE \'review\\_%\')'),
      flags: await countRows('motor_configuracoes', `chave IN (${FLAG_KEYS.map(k => `'${k}'`).join(',')})`),
    })
    const before = await snapshot()
    expect(before.events).toBe(6)
    expect(before.patterns).toBe(6)
    expect(before.primitives).toBe(4)
    expect(before.actions).toBe(6)
    expect(before.reactions).toBe(9)
    expect(before.flags).toBe(4)

    // Rollout em andamento: flag ligada ANTES de uma reexecução não pode ser
    // revertida pela seed (INSERT IGNORE).
    await setFlag('MOTOR_REVIEW_ENABLED', '1')
    await applyMigration()
    const [kept] = await pool!.query<RowDataPacket[]>(
      `SELECT CAST(valor AS CHAR) v FROM motor_configuracoes WHERE chave = 'MOTOR_REVIEW_ENABLED'`,
    )
    expect(String(kept[0]!.v)).toBe('1')

    const after = await snapshot()
    expect(after).toEqual(before)
    await setFlag('MOTOR_REVIEW_ENABLED', '0')
  })

  /* ──────────────────────────────────────────────────────────────────────
   * 4. Emissão por evento: flag correta ligada no banco → classifica pelo
   *    code canônico e dispara a ação esperada (progressão de occurrence).
   * ────────────────────────────────────────────────────────────────────── */
  describe('4. emitReviewEvent com a flag governante LIGADA no banco — catálogo real, classification real, executor espiado', () => {
    /** Estado canônico do seed para os casos seguintes: tudo desligado. */
    async function resetFlags(): Promise<void> {
      await setAllFlags('0')
    }

    /** Liga só a flag que governa o evento; devolve o resultado da 1ª emissão. */
    async function emitFirst(code: string, scope: EmitScope): Promise<EmitCase> {
      await resetFlags()
      await setFlag(REVIEW_EVENT_FLAG_KEYS[code]!, '1')
      return emitWithRealCatalog(code, scope)
    }

    function assertEmittedAction(c: EmitCase, code: string, occurrence: number, expectedAction: string, expectedReactionId: number) {
      expect(c.result.emitted, `${code} occ${occurrence} deveria emitir com a flag ligada`).toBe(true)
      if (c.result.emitted !== true) return
      expect(c.result.eventCode).toBe(code)
      expect(c.result.flagKey).toBe(REVIEW_EVENT_FLAG_KEYS[code])
      expect(c.result.occurrence).toBe(occurrence)
      expect(c.result.reactionId).toBe(expectedReactionId)
      // Identidade da ação: veio do catálogo real (actionId) e foi a esperada.
      expect(c.execute).toHaveBeenCalledTimes(1)
      const executedActionId = Number(c.execute.mock.calls[0]![0])
      expect(executedActionId).toBe(c.result.actionId)
      expect(c.actionIdToCode.get(executedActionId)).toBe(expectedAction)
      expect(c.result.actionCode).toBe(expectedAction)
      // Classificação passou pelo catálogo do banco (patterns/reações reais).
      expect(c.spyLoader.load).toHaveBeenCalled()
      expect(c.spyLoader.getPatternsForEvent).toHaveBeenCalled()
      expect(c.spyLoader.getReactionsForEvent).toHaveBeenCalled()
      expect(c.spyLoader.getActionById).toHaveBeenCalledWith(executedActionId)
      // Ponte GF13 item 4: metadata do contexto transporta a identidade.
      const context = c.execute.mock.calls[0]![1] as { metadata?: Record<string, unknown> }
      expect(context.metadata).toMatchObject({
        eventCode: code,
        occurrence,
        actionCode: expectedAction,
        source: 't9-review-event-emitter',
      })
      // Eco estruturado do emissor com a flag governante.
      const emittedEcho = c.logger.info.mock.calls.find(call => call[0] === 'review_event_emitted')
      expect(emittedEcho, 'eco review_event_emitted ausente').toBeTruthy()
      expect(emittedEcho![1]).toMatchObject({ eventCode: code, flag: REVIEW_EVENT_FLAG_KEYS[code], occurrence, actionCode: expectedAction })
    }

    afterAll(async () => {
      await resetFlags().catch(() => undefined)
    })

    it('4.1 review_verdict_rejected: occ1→review_return_to_dev; occ2/occ3 repetidas caem no fallback à ÚLTIMA reação (D1, sem teto próprio)', async () => {
      const code = 'review_verdict_rejected'
      const scope = scopeFor(code, 't9-emit')
      const catalog = await new CatalogLoader(drizzle(pool!, { schema, mode: 'default' })).load()
      const eventId = catalog.events.find(e => e.code === code)!.id
      const reactions = catalog.reactions.filter(r => r.eventId === eventId).sort((a, b) => a.occurrence - b.occurrence)
      expect(reactions).toHaveLength(1)
      const onlyReactionId = reactions[0]!.id

      const first = await emitFirst(code, scope)
      assertEmittedAction(first, code, 1, 'review_return_to_dev', onlyReactionId)

      // Occurrence repetida: sem reação própria → fallback à última existente
      // (a ÚNICA reação) — a ação continua review_return_to_dev, occurrence
      // avança (orçamento do motor, não teto do catálogo).
      const second = await emitWithRealCatalog(code, scope)
      assertEmittedAction(second, code, 2, 'review_return_to_dev', onlyReactionId)
      const third = await emitWithRealCatalog(code, scope)
      assertEmittedAction(third, code, 3, 'review_return_to_dev', onlyReactionId)
    })

    it('4.2 review_low_confidence: occ1→review_second_opinion; occ2→chat_notify (ação VIGENTE da 0117 reusada)', async () => {
      const code = 'review_low_confidence'
      const scope = scopeFor(code, 't9-emit')
      const catalog = await new CatalogLoader(drizzle(pool!, { schema, mode: 'default' })).load()
      const eventId = catalog.events.find(e => e.code === code)!.id
      const reactions = catalog.reactions.filter(r => r.eventId === eventId).sort((a, b) => a.occurrence - b.occurrence)
      const chatNotifyActionId = catalog.actions.find(a => a.code === 'chat_notify')!.id

      const first = await emitFirst(code, scope)
      assertEmittedAction(first, code, 1, 'review_second_opinion', reactions[0]!.id)

      const second = await emitWithRealCatalog(code, scope)
      assertEmittedAction(second, code, 2, 'chat_notify', reactions[1]!.id)
      // A reação 2 REUSA o id da ação chat_notify preexistente (nenhuma linha nova).
      expect(second.result.emitted === true && second.result.actionId).toBe(chatNotifyActionId)
    })

    it('4.3 review_citation_mismatch: occ1→review_second_opinion; occ2→audit_log', async () => {
      const code = 'review_citation_mismatch'
      const scope = scopeFor(code, 't9-emit')
      const catalog = await new CatalogLoader(drizzle(pool!, { schema, mode: 'default' })).load()
      const eventId = catalog.events.find(e => e.code === code)!.id
      const reactions = catalog.reactions.filter(r => r.eventId === eventId).sort((a, b) => a.occurrence - b.occurrence)

      const first = await emitFirst(code, scope)
      assertEmittedAction(first, code, 1, 'review_second_opinion', reactions[0]!.id)

      const second = await emitWithRealCatalog(code, scope)
      assertEmittedAction(second, code, 2, 'audit_log', reactions[1]!.id)
    })

    it('4.4 review_divergent_opinions: occ1→chat_notify_divergence; occ2→audit_log', async () => {
      const code = 'review_divergent_opinions'
      const scope = scopeFor(code, 't9-emit')
      const catalog = await new CatalogLoader(drizzle(pool!, { schema, mode: 'default' })).load()
      const eventId = catalog.events.find(e => e.code === code)!.id
      const reactions = catalog.reactions.filter(r => r.eventId === eventId).sort((a, b) => a.occurrence - b.occurrence)

      const first = await emitFirst(code, scope)
      assertEmittedAction(first, code, 1, 'chat_notify_divergence', reactions[0]!.id)

      const second = await emitWithRealCatalog(code, scope)
      assertEmittedAction(second, code, 2, 'audit_log', reactions[1]!.id)
    })

    it('4.5 review_chain_exhausted: occ1→review_fail_open (D2 — subtarefa segue, ação não-terminal)', async () => {
      const code = 'review_chain_exhausted'
      const scope = scopeFor(code, 't9-emit')
      const catalog = await new CatalogLoader(drizzle(pool!, { schema, mode: 'default' })).load()
      const eventId = catalog.events.find(e => e.code === code)!.id
      const reactions = catalog.reactions.filter(r => r.eventId === eventId)
      expect(reactions).toHaveLength(1)

      const first = await emitFirst(code, scope)
      assertEmittedAction(first, code, 1, 'review_fail_open', reactions[0]!.id)
    })

    it('4.6 review_outcome_regressed: occ1→calibration_record (v1 sem ação corretiva)', async () => {
      const code = 'review_outcome_regressed'
      const scope = scopeFor(code, 't9-emit')
      const catalog = await new CatalogLoader(drizzle(pool!, { schema, mode: 'default' })).load()
      const eventId = catalog.events.find(e => e.code === code)!.id
      const reactions = catalog.reactions.filter(r => r.eventId === eventId)
      expect(reactions).toHaveLength(1)

      const first = await emitFirst(code, scope)
      assertEmittedAction(first, code, 1, 'calibration_record', reactions[0]!.id)
    })
  })

  /* ──────────────────────────────────────────────────────────────────────
   * 5. Gate por flag CORRETA: a flag do OUTRO ponto não solta o evento.
   * ────────────────────────────────────────────────────────────────────── */
  it('5. gate por flag correta: com apenas a(s) outra(s) flag(s) ligada(s), todo evento §6 permanece flag_desativada (zero occurrence)', async () => {
    for (const code of EVENT_CODES) {
      const ownFlag = REVIEW_EVENT_FLAG_KEYS[code]!
      // LIGAS todas as OUTRAS flags; a própria fica '0'.
      for (const flag of FLAG_KEYS) await setFlag(flag, flag === ownFlag ? '0' : '1')

      const scope: EmitScope = { taskId: `t9-gate:${code}`, subtaskId: 500 + EVENT_CODES.indexOf(code) }
      const c = await emitWithRealCatalog(code, scope)
      expect(c.result, `${code} com a flag errada ligada não deveria emitir`).toEqual({ emitted: false, skipped: 'flag_desativada' })
      expect(c.execute).not.toHaveBeenCalled()
      // Gate ANTES da classificação: nenhum contador de occurrence foi criado.
      const [occ] = await pool!.query<RowDataPacket[]>(
        'SELECT COUNT(*) n FROM motor_occurrences WHERE tarefa_id = ? AND subtarefa_id = ?',
        [scope.taskId, scope.subtaskId],
      )
      expect(Number(occ[0]!.n), `${code} não pode ter incrementado occurrence com a flag errada`).toBe(0)
      const skipEcho = c.logger.info.mock.calls.find(call => call[0] === 'review_event_skipped')
      expect(skipEcho, `eco review_event_skipped ausente para ${code}`).toBeTruthy()
      expect(skipEcho![1]).toMatchObject({ eventCode: code, reason: 'flag_desativada', flag: ownFlag })
    }
    await setAllFlags('0')
  })

  /* ──────────────────────────────────────────────────────────────────────
   * 6. Zero colisão com o catálogo vigente + validateCatalogPrimitives.
   * ────────────────────────────────────────────────────────────────────── */
  it('6.1 fixtures preexistentes permanecem byte-idênticas após as duas aplicações da seed', async () => {
    const now = await snapshotFixtures()
    expect(JSON.stringify(now)).toBe(JSON.stringify(fixtureSnapshot))
    // A ação chat_notify vigente não foi duplicada nem recriada.
    expect(await countRows('motor_actions', "`code` = 'chat_notify'")).toBe(1)
    // MOTOR_SUBTASK_REVIEW_ENABLED (gate global T8) segue '1' — a seed não o toca.
    const [gate] = await pool!.query<RowDataPacket[]>(
      `SELECT CAST(valor AS CHAR) v FROM motor_configuracoes WHERE chave = 'MOTOR_SUBTASK_REVIEW_ENABLED'`,
    )
    expect(String(gate[0]!.v)).toBe('1')
  })

  it('6.2 codes únicos e prioridades sem colisão: seed usa 66/67/68/69/71/72 e não toca a 70 (E07); livres em 66-71 as que o §6 ocupa exceto a 70 ocupada (decisão 3)', async () => {
    const [dupCodes] = await pool!.query<RowDataPacket[]>(
      'SELECT code, COUNT(*) n FROM motor_events GROUP BY code HAVING COUNT(*) > 1',
    )
    expect(dupCodes, 'codes duplicados em motor_events').toEqual([])
    const [dupActionCodes] = await pool!.query<RowDataPacket[]>(
      'SELECT code, COUNT(*) n FROM motor_actions GROUP BY code HAVING COUNT(*) > 1',
    )
    expect(dupActionCodes, 'codes duplicados em motor_actions').toEqual([])
    const [dupPrimitiveCodes] = await pool!.query<RowDataPacket[]>(
      'SELECT code, COUNT(*) n FROM motor_primitives GROUP BY code HAVING COUNT(*) > 1',
    )
    expect(dupPrimitiveCodes, 'codes duplicados em motor_primitives').toEqual([])
    const [dupPriorities] = await pool!.query<RowDataPacket[]>(
      'SELECT priority, COUNT(*) n FROM motor_events GROUP BY priority HAVING COUNT(*) > 1',
    )
    expect(dupPriorities, 'priorities colidindo em motor_events').toEqual([])
    // 70 continua do E07; o §6 ocupa exatamente 66,67,68,69,71,72.
    const [e07] = await pool!.query<RowDataPacket[]>(
      'SELECT priority FROM motor_events WHERE code = \'E07_WORKSPACE_INVALID\'',
    )
    expect(Number(e07[0]!.priority)).toBe(70)
    const [reviewPriorities] = await pool!.query<RowDataPacket[]>(
      "SELECT priority FROM motor_events WHERE code LIKE 'review\\_%' ORDER BY priority",
    )
    expect(reviewPriorities.map(r => Number(r.priority))).toEqual([66, 67, 68, 69, 71, 72])
  })

  it('6.3 validateCatalogPrimitives() (executor + registry REAIS) sem divergência para as 6 ações novas', async () => {
    const db = drizzle(pool!, { schema, mode: 'default' })
    const loader = new CatalogLoader(db)
    const executor = new ActionExecutor(db, loader)
    registerAllPrimitives(executor)
    const divergences = await executor.validateCatalogPrimitives()
    expect(
      divergences.filter(d => NEW_ACTION_CODES.includes(d.actionCode)).map(d => `${d.actionCode}:${d.primitive}`),
      'ações novas referenciando primitivas não registradas',
    ).toEqual([])
    // Na scratch completa (fixtures vigentes + seed) também nada diverge.
    expect(divergences).toEqual([])
  })

  /* ──────────────────────────────────────────────────────────────────────
   * 7. Inércia com as flags '0' do seed.
   * ────────────────────────────────────────────────────────────────────── */
  it('7. inércia: com as flags "0" do seed, emitReviewEvent não executa nenhuma ação e não consulta o catálogo (gate antes de qualquer query)', async () => {
    await setAllFlags('0')
    for (const code of EVENT_CODES) {
      const scope: EmitScope = { taskId: `t9-inercia:${code}`, subtaskId: 700 + EVENT_CODES.indexOf(code) }
      const c = await emitWithRealCatalog(code, scope)
      expect(c.result, `${code} deve permanecer inerte com a flag '0'`).toEqual({ emitted: false, skipped: 'flag_desativada' })
      expect(c.execute, `flag '0' não pode executar ação de ${code}`).not.toHaveBeenCalled()
      // O gate opera ANTES de qualquer query de catálogo/classificação.
      expect(c.spyLoader.load, `${code} não pode ter lido o catálogo`).not.toHaveBeenCalled()
      const [occ] = await pool!.query<RowDataPacket[]>(
        'SELECT COUNT(*) n FROM motor_occurrences WHERE tarefa_id = ? AND subtarefa_id = ?',
        [scope.taskId, scope.subtaskId],
      )
      expect(Number(occ[0]!.n), `${code} não pode ter criado occurrence inerte`).toBe(0)
    }
    // Estado final: catálogo exatamente como o seed publicou (nenhuma deriva).
    expect(await countRows('motor_events', "`code` LIKE 'review\\_%'")).toBe(6)
    expect(await countRows('motor_reactions', '`event_id` IN (SELECT id FROM motor_events WHERE code LIKE \'review\\_%\')')).toBe(9)
  })
})
