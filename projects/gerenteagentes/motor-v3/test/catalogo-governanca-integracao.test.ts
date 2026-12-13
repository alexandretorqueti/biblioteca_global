/**
 * catálogo-governança — validação integrada da AUDITORIA-CATALOGO-EVENTOS-REACOES
 * (task-p2-1279 / subtarefa 2153, 13/12/2026).
 *
 * Fecha o ciclo das correções D1/D2/D3/D4/D5/D6/D8 + higiene + os dois buracos
 * críticos descobertos na verificação integrada:
 *
 * 1. `motor_occurrences` SEM unique de escopo na base real → o
 *    `INSERT ... ON DUPLICATE KEY UPDATE` do EventClassifier nunca incrementava
 *    (probe projeto_640: 108 linhas / 54 escopos / MAX(count)=1) e TODAS as
 *    reações de occurrence ≥ 2 eram inalcançáveis. Migration 0133 adiciona a
 *    coluna gerada `subtarefa_key` (NULL→-1, pois NULLs não colidem em índice
 *    único MySQL) + dedupe agregador + UNIQUE (event_id, tarefa_id,
 *    subtarefa_key, generation).
 * 2. 15 dos 30 `GOVERNED_FAILURE_POINTS` não tinham chave
 *    `governed_failure_<point>` em `motor_configuracoes` — permanentemente
 *    não-ativáveis. Migration 0134 semeia as 15 com default '0'
 *    (behavioralmente idêntico à ausência: parseFlag(undefined)→false).
 *
 * Metodologia (exigência do aceite): MySQL REAL em scratch (falha ALTO sem
 * skip), DDL fiel `SHOW CREATE TABLE` da base real 2026-12-13 com a MESMA
 * redução de FKs do restante do suporte; o scratch começa na realidade
 * PRÉ-0133 (sem unique, como a produção de hoje) e a migration é aplicada
 * dentro do teste — prova de que a correção age sobre o defeito real, não
 * sobre um espelho idealizado.
 *
 * Cadeia E2E governada escolhida: E68_PROVIDER_CONFIG_UNRESOLVED (D1) — é o
 * ponto cujo writer (`recordProviderConfigUnresolvedBlock`) já porta a ponte
 * governada com skip condicionado a `governed && success && isTerminal`,
 * permitindo provar no MESMO chamador de produção: paridade flag-off (legado
 * byte a byte, zero ocorrências), bloqueio governado occ1 (sem dupla escrita)
 * e escaloc occ2 → `chat_notify` (inalcançável antes da 0133).
 */
import { readdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { drizzle } from 'drizzle-orm/mysql2'
import { CatalogLoader } from '../src/catalog/CatalogLoader.js'
import { EventClassifier } from '../src/classifier/index.js'
import { ActionExecutor } from '../src/executor/index.js'
import { EventLogger } from '../src/bus/EventLogger.js'
import { MessageBus } from '../src/bus/MessageBus.js'
import { MySqlEventLogger } from '../src/bus/MySqlEventLogger.js'
import * as schema from '../src/db/schema.js'
import { GovernedFailureHandler, type GovernedFailureResult } from '../src/governance/GovernedFailureHandler.js'
import { createGovernanceFlagResolver, GOVERNED_FAILURE_POINTS } from '../src/governance/RolloutPolicy.js'
import { registerAllPrimitives } from '../src/primitives/index.js'
import { registerDeployPrimitives } from '../src/primitives/deploy.js'
import { registerProviderBudgetPrimitives } from '../src/primitives/providerBudget.js'
import { recordProviderConfigUnresolvedBlock } from '../src/execution/ProviderConfigBlock.js'
import {
  applyCatalogScratchSchema,
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))

const TAGS = {
  t0129: '0129_motor_catalogo_higiene_eventos_mortos',
  t0130: '0130_motor_catalogo_terminal_e_deploy',
  t0131: '0131_motor_catalogo_provider_budget',
  t0132: '0132_motor_catalogo_setup_alertas',
  t0133: '0133_motor_occurrences_escopo_unico',
  t0134: '0134_motor_catalogo_flags_pontos_legado',
  t0135: '0135_motor_catalogo_higiene_reacoes_tumulo',
} as const

const POINTS = [...GOVERNED_FAILURE_POINTS]

/** Os 15 pontos legado sem chave antes da 0134 (fonte: auditoria §4 + grep das 0117-0132). */
const MISSING_BEFORE_0134 = [
  'analysis_terminal', 'analysis_model_fallback', 'analysis_invalid_reply', 'analysis_timeout',
  'worker_exhausted', 'baseline_red', 'gate_result', 'monitor_recovery_failed',
  'deploy_dispatch_failed', 'deploy_failed', 'deploy_pre_gate_failed', 'promotion_conflict',
  'queue_invalid_message', 'queue_max_attempts', 'queue_unexpected_state',
]

async function migrationSql(tag: string): Promise<string> {
  return readFile(`${MIGRATIONS_DIR}/${tag}.sql`, 'utf8')
}

/** Statements na ordem do drizzle-kit (split por breakpoint; comentários removidos). */
async function migrationStatements(tag: string): Promise<string[]> {
  const sql = await migrationSql(tag)
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim())
    .filter(block => block.length > 0)
}

/** Tokens-identificador (5+ chars alfanuméricos/underscore) de um texto SQL. */
function identifierTokens(text: string): string[] {
  const found = new Set<string>()
  for (const m of text.matchAll(/'([A-Za-z0-9_]{5,})'/g)) found.add(m[1])
  return [...found]
}

/** Blocos INSERT de `motor_patterns` (até o próximo breakpoint) das seeds novas. */
function patternBlocks(sql: string): string[] {
  return sql
    .split('--> statement-breakpoint')
    .filter(block => /INSERT INTO `motor_patterns`/i.test(block))
}

/** Varre todos os .ts de src/ (leitura síncrona — metade estática). */
function sourceCorpus(): string {
  const texts: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = `${dir}/${entry.name}`
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.ts')) texts.push(readFileSync(full, 'utf8'))
    }
  }
  walk(SRC_DIR)
  return texts.join('\n')
}

// ───────────────────────── metade estática (sem MySQL) ─────────────────────────

describe('catálogo-governança — integridade das migrations 0129–0135 (sem MySQL)', () => {
  it('1. journal: 0129–0135 presentes, idx e when crescentes, tag = filename', async () => {
    const journalRaw = await readFile(`${MIGRATIONS_DIR}/meta/_journal.json`, 'utf8')
    const journal = JSON.parse(journalRaw) as { entries: Array<{ idx: number; when: number; tag: string }> }
    const tags = Object.values(TAGS)
    for (const tag of tags) {
      expect(journal.entries.filter(e => e.tag === tag)).toHaveLength(1)
    }
    const relevant = journal.entries.filter(e => tags.includes(e.tag))
    expect(relevant).toHaveLength(7)
    for (let i = 1; i < relevant.length; i++) {
      expect(relevant[i].idx).toBeGreaterThan(relevant[i - 1].idx)
      expect(relevant[i].when).toBeGreaterThan(relevant[i - 1].when)
    }
    for (const entry of relevant) {
      // cada arquivo existe no disco
      const exists = readdirSync(MIGRATIONS_DIR).includes(`${entry.tag}.sql`)
      expect(exists, `arquivo da migration ${entry.tag}`).toBe(true)
    }
  })

  it('2. flags: 30/30 pontos governados têm chave; 0134 adiciona exatamente as 15 faltantes', async () => {
    const files = readdirSync(MIGRATIONS_DIR)
    const allSql = await Promise.all(
      ['0130', '0131', '0132', '0134'].flatMap(prefix =>
        files.filter(f => f.startsWith(prefix) && f.endsWith('.sql')).map(f => readFile(`${MIGRATIONS_DIR}/${f}`, 'utf8')),
      ),
    )
    const keysByMigration = allSql
    const union = new Set<string>()
    for (const sql of keysByMigration) {
      for (const m of sql.matchAll(/governed_failure_([a-z0-9_]+)/g)) union.add(m[1])
    }
    // cobertura total
    for (const point of POINTS) expect(union.has(point), `faltou flag do ponto ${point}`).toBe(true)
    expect(POINTS).toHaveLength(30)
    // nenhuma chave órfã (fora da lista canônica)
    for (const point of union) expect(POINTS.includes(point as typeof POINTS[number]), `flag órfã ${point}`).toBe(true)
    // 0134 = exatamente as 15 faltantes
    const sql0134 = await migrationSql(TAGS.t0134)
    const keys0134 = [...sql0134.matchAll(/governed_failure_([a-z0-9_]+)/g)].map(m => m[1])
    expect([...new Set(keys0134)].sort()).toEqual([...MISSING_BEFORE_0134].sort())
    // default desligado em todas (behavioralmente idêntico à ausência)
    const inserts = sql0134.split('--> statement-breakpoint').join(' ')
    for (const point of MISSING_BEFORE_0134) {
      const rowRe = new RegExp(`\\('governed_failure_${point}',\\s*'boolean',\\s*'0',\\s*'0'`)
      expect(inserts, `flag ${point} deve nascer '0'/'0'`).toMatch(rowRe)
    }
  })

  it('3. 0133: contrato do padrão procedimento-guardado (3 statements, guarda dupla, down)', async () => {
    const raw = await migrationSql(TAGS.t0133)
    const statements = await migrationStatements(TAGS.t0133)
    expect(statements).toHaveLength(3) // CREATE PROCEDURE | CALL | DROP
    expect(statements[0]).toMatch(/^CREATE PROCEDURE `bg_migration_0133`\(\)\nBEGIN/)
    expect(statements[1]).toBe('CALL `bg_migration_0133`()')
    expect(statements[2]).toBe('DROP PROCEDURE `bg_migration_0133`')
    // NENHUM breakpoint dentro de BEGIN...END (regra 0003 — split não pode fatiar o corpo)
    const body = statements[0]
    expect(body).not.toContain('statement-breakpoint')
    expect(body.split('\n').filter(l => /^\s*-->/.test(l))).toHaveLength(0)
    // guardas idempotentes por information_schema
    expect(body).toContain("information_schema.columns")
    expect(body).toContain("information_schema.statistics")
    // semântica do dedupe agregador + coluna gerada + unique
    expect(body).toMatch(/SUM\(`count`\)/)
    expect(body).toMatch(/MIN\(id\) AS keep_id/)
    expect(body).toMatch(/o\.id <> d\.keep_id/)
    expect(body).toMatch(/GENERATED ALWAYS AS \(IFNULL\(`subtarefa_id`, -1\)\) STORED/)
    expect(body).toMatch(/ADD UNIQUE KEY `motor_occurrences_scope_unique` \(`event_id`, `tarefa_id`, `subtarefa_key`, `generation`\)/)
    // rollback documentado
    expect(raw).toMatch(/DROP INDEX `motor_occurrences_scope_unique`/)
    expect(raw).toMatch(/DROP COLUMN `subtarefa_key`/)
  })

  it('4. emissores: todo padrão exact/code semeado (0130–0132) existe como literal em src', async () => {
    const corpus = sourceCorpus()
    expect(corpus.length).toBeGreaterThan(100_000)

    const SQL_WORDS = new Set(['event_code', 'pattern', 'action_code', 'motor_patterns', 'event_id', 'match_type', 'match_target'])
    const checked: string[] = []
    for (const tag of [TAGS.t0130, TAGS.t0131, TAGS.t0132]) {
      const sql = await migrationSql(tag)
      for (const block of patternBlocks(sql)) {
        if (!/'exact'/.test(block)) continue // só padrões por código — os de mensagem são observacionais
        for (const token of identifierTokens(block)) {
          if (SQL_WORDS.has(token)) continue
          if (/^E\d\d_/.test(token)) continue // código do EVENTO (o que roteia é o pattern/pattern do próximo bloco)
          checked.push(token)
          expect(corpus, `padrão '${token}' (seed ${tag}) sem emissor em src/`).toContain(token)
        }
      }
    }
    expect(checked.length).toBeGreaterThanOrEqual(8) // E62–E72 cobertos
    // sanidade canônica da D1/D2
    expect(corpus).toContain('PROVIDER_CONFIG_UNRESOLVED')
    expect(corpus).toContain('DEVELOPMENT_BUDGET_EXHAUSTED')
  })
})

// ───────────────────────── metade MySQL (scratch real) ─────────────────────────

const env = resolveMotorMySqlEnv()
let database = ''
let admin: import('mysql2/promise').Connection | null = null
let pool: Pool | null = null

async function q<T extends RowDataPacket[]>(sql: string, params?: unknown[]): Promise<T> {
  const [rows] = await pool!.query<T>(sql, params)
  return rows
}

async function count(sql: string, params?: unknown[]): Promise<number> {
  const rows = await q<RowDataPacket[]>(sql, params)
  return Number(rows[0]?.c ?? 0)
}

async function applyMigrationStatements(tag: string): Promise<void> {
  for (const st of await migrationStatements(tag)) {
    if (/^SET NAMES/i.test(st)) continue
    await pool!.query(st)
  }
}

/** DDL fiel (projeto_640, SHOW CREATE 2026-12-13) com FK reduzida como no suporte. */
const EXTRA_SCRATCH_DDL = [
  `CREATE TABLE \`tarefa_chats\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`role\` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`texto\` text COLLATE utf8mb4_unicode_ci NOT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT (now()),
    \`external_id\` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    PRIMARY KEY (\`id\`),
    KEY \`tarefa_chats_tarefa_id_tarefas_id_fk\` (\`tarefa_id\`),
    KEY \`idx_tarefa_chats_external_id\` (\`external_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_configuracoes\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`chave\` varchar(150) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`tipo\` enum('number','string','boolean') COLLATE utf8mb4_unicode_ci NOT NULL,
    \`valor\` json NOT NULL,
    \`valor_padrao\` json NOT NULL,
    \`regra_validacao\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`descricao\` text COLLATE utf8mb4_unicode_ci NOT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_configuracoes_chave_unique\` (\`chave\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_primitives\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`code\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`name\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`domain\` enum('session','model','git','db','queue','control') COLLATE utf8mb4_unicode_ci NOT NULL,
    \`description\` text COLLATE utf8mb4_unicode_ci,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_primitives_code_unique\` (\`code\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_event_log\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`direction\` enum('sent','received','event','action') COLLATE utf8mb4_unicode_ci NOT NULL,
    \`message_type\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`tarefa_id\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`subtarefa_id\` int DEFAULT NULL,
    \`model\` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`generation\` int DEFAULT NULL,
    \`correlation_id\` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`payload_json\` json DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

beforeAll(async () => {
  const created = await createScratchDatabase(env)
  database = created.database
  admin = created.admin
  pool = createScratchPool(env, database)

  // Núcleo operacional (tarefas/bloqueios/outbox/subtarefas) + catálogo PRÉ-0133
  // (o scratch reproduz a base real de HOJE, sem unique — a migração age aqui).
  await applyScratchSchema(pool)
  await applyCatalogScratchSchema(pool)
  await applyScratchDdlIdempotent(pool, EXTRA_SCRATCH_DDL)

  // Ações-baseline que as seeds 0130–0132 referenciam por JOIN (formato 0117/0106):
  // em produção já existem; no scratch são semeadas com primitivas registráveis.
  const baselineActions: Array<[string, unknown[], number]> = [
    ['A06_RETRY', [{ primitive: 'log', params: { level: 'warn', message: 'retry' } }], 0],
    ['A03_BLOCK', [{ primitive: 'block_task' }, { primitive: 'log', params: { level: 'warn', message: 'block' } }], 0],
    ['chat_notify', [{ primitive: 'chat_notify' }, { primitive: 'log', params: { level: 'info', message: 'alerta' } }], 0],
  ]
  for (const [code, primitives, terminal] of baselineActions) {
    await pool.query(
      `INSERT INTO motor_actions (code, name, primitives_json, on_partial_failure, is_terminal, active)
       VALUES (?, ?, ?, 'continue', ?, 1)`,
      [code, `baseline-${code}`, JSON.stringify(primitives), terminal],
    )
  }

  // Trio morto da higiene (0129 opera sobre ele) com reações ATIVAS pré-túmulo.
  for (const deadCode of ['E36_VERIFICATION_TERMINAL_FAILURE', 'E39_ANALYSIS_TERMINAL_FAILURE', 'E37_QUEUE_INVALID_MESSAGE']) {
    const [res] = await pool.query<ResultSetHeader>(
      'INSERT INTO motor_events (code, name, category, scope, priority, active) VALUES (?, ?, ?, ?, ?, 1)',
      [deadCode, `morto-${deadCode}`, 'erro', 'subtarefa', 300 + deadCode.length],
    )
    await pool.query(
      'INSERT INTO motor_patterns (event_id, pattern, match_type, match_target, active) VALUES (?, ?, ?, ?, 1)',
      [res.insertId, deadCode.replace(/^E\d+_/,'').toLowerCase(), 'exact', 'code'],
    )
    const [action] = await q<Array<RowDataPacket & { id: number }>>(
      'SELECT id FROM motor_actions WHERE code = ?', ['A06_RETRY'],
    )
    await pool.query(
      'INSERT INTO motor_reactions (event_id, occurrence, action_id, params_json, active) VALUES (?, 1, ?, ?, 1)',
      [res.insertId, action.id, JSON.stringify({ motivo: 'pre-tumulo' })],
    )
  }

  // Aplica a frota na ordem canônica, SEGURANDO a 0133 para dentro do teste.
  for (const tag of [TAGS.t0129, TAGS.t0130, TAGS.t0131, TAGS.t0132, TAGS.t0134]) {
    await applyMigrationStatements(tag)
  }
}, 180_000)

afterAll(async () => {
  if (pool) await pool.end().catch(() => undefined)
  if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
})

describe('catálogo-governança — cadeia E2E contra MySQL real (scratch pré/pós-0133)', () => {
  const E68_CODE = 'E68_PROVIDER_CONFIG_UNRESOLVED'
  const errorE68 = { code: 'PROVIDER_CONFIG_UNRESOLVED', message: 'Modelo habilitado na cadeia sem provider derivável: m1' }

  let classifier: EventClassifier
  let handler: GovernedFailureHandler
  let governedResults: GovernedFailureResult[] = []

  async function occRows(tarefa: string, withKey = true): Promise<Array<RowDataPacket & { id: number; subtarefa_key?: number; count: number }>> {
    // `subtarefa_key` só existe após a 0133 — o teste 0 (pré-0133) usa withKey=false.
    const keyCol = withKey ? ', o.subtarefa_key' : ''
    return q(
      `SELECT o.id${keyCol}, o.\`count\` FROM motor_occurrences o
        JOIN motor_events e ON e.id = o.event_id
       WHERE e.code = ? AND o.tarefa_id = ? ORDER BY o.id`,
      [E68_CODE, tarefa],
    )
  }

  beforeAll(() => {
    const db = drizzle(pool!, { schema, mode: 'default' })
    const loader = new CatalogLoader(db)
    const executor = new ActionExecutor(db, loader)
    registerAllPrimitives(executor)
    registerDeployPrimitives(executor, { getRepository: () => null })
    registerProviderBudgetPrimitives(executor, { pool: pool!, getRepository: () => null })
    classifier = new EventClassifier(db, loader)
    handler = new GovernedFailureHandler(classifier, executor, {
      flagResolver: createGovernanceFlagResolver(pool!),
    })
    // Espião: a ponte é chamada PELO WRITER (params.governedFailure); capturamos
    // o resultado que o roteamento interno viu sem alterar o objeto do contrato.
    const orig = handler.handleFailure.bind(handler)
    handler.handleFailure = async (point, context, error) => {
      const r = await orig(point, context, error)
      governedResults.push(r)
      return r
    }
  })

  it('0. pré-correção (base real de hoje): occurrence ≥2 é INALCANÇÁVEL sem a 0133', async () => {
    // índice único não existe ainda no scratch (espelho fiel do SHOW INDEX real)
    const idx = await q<RowDataPacket[]>(
      `SHOW INDEX FROM motor_occurrences WHERE Non_unique = 0 AND Column_name = 'event_id'`,
    )
    expect(idx).toHaveLength(0)

    const first = await classifier.classify('task-antes-0133', null, 1, errorE68)
    const second = await classifier.classify('task-antes-0133', null, 1, errorE68)
    expect(first?.event.code).toBe(E68_CODE)
    expect(second?.event.code).toBe(E68_CODE)
    // O BUG: segunda falha no MESMO escopo continua occurrence 1 → sempre A03/BLOCK,
    // jamais a escalada para chat_notify.
    expect(first?.occurrence).toBe(1)
    expect(second?.occurrence).toBe(1)
    const rows = await occRows('task-antes-0133', false)
    expect(rows).toHaveLength(2)
    expect(rows.every(r => Number(r.count) === 1)).toBe(true)
  })

  it('1. migration 0133 aplica no MySQL real e transforma a tabela (guards + dedupe)', async () => {
    await applyMigrationStatements(TAGS.t0133)

    const cols = await q<RowDataPacket[]>(`SHOW COLUMNS FROM motor_occurrences LIKE 'subtarefa_key'`)
    expect(cols).toHaveLength(1)
    expect(String(cols[0].Extra)).toBe('STORED GENERATED')

    const unique = await q<RowDataPacket[]>(
      `SHOW INDEX FROM motor_occurrences WHERE Key_name = 'motor_occurrences_scope_unique'`,
    )
    expect(unique.map(r => String(r.Column_name))).toEqual(['event_id', 'tarefa_id', 'subtarefa_key', 'generation'])

    // O dedupe agregou exatamente o cenário do teste 0: duas linhas → remetente count=2.
    const rows = await occRows('task-antes-0133')
    expect(rows).toHaveLength(1)
    expect(Number(rows[0].count)).toBe(2)
    expect(Number(rows[0].subtarefa_key)).toBe(-1) // NULL entrou no índice como -1

    // Re-execução não toca nada (guardas information_schema).
    await applyMigrationStatements(TAGS.t0133)
    const again = await occRows('task-antes-0133')
    expect(again).toHaveLength(1)
    expect(Number(again[0].count)).toBe(2)
  })

  it('2. flag OFF: paridade com o legado — writer grava bloqueio e o catálogo nem é tocado', async () => {
    await pool!.query('INSERT INTO tarefas (id, projeto_id, titulo) VALUES (401, 1, ?), (402, 1, ?)', ['t401', 't402'])
    const flagsOff = await q<RowDataPacket[]>(
      `SELECT chave, valor FROM motor_configuracoes WHERE chave IN (?, ?)`,
      ['governed_failure_provider_config_unresolved', 'governed_failure_development_budget_exhausted'],
    )
    expect(flagsOff.length).toBe(2) // chaves existem (0131) com default desligado

    const conn: PoolConnection = await pool!.getConnection()
    try {
      const blocked = await recordProviderConfigUnresolvedBlock(conn, null, {
        databaseTaskId: 401,
        taskId: 'task-401',
        phase: 'development',
        models: ['m-sem-provider'],
        pool: pool!,
        governedFailure: handler,
      })
      expect(blocked).toBe(true)
      expect(governedResults).toHaveLength(1)
      expect(governedResults[0].governed).toBe(false) // flag '0' → ramo legado exato

      expect(await count('SELECT COUNT(*) c FROM bloqueios WHERE tarefa_id = 401')).toBe(1)
      expect(await count('SELECT COUNT(*) c FROM motor_outbox')).toBeGreaterThanOrEqual(1)
      expect(await count("SELECT COUNT(*) c FROM tarefa_chats WHERE tarefa_id = 401")).toBe(1)
      // O caminho legado NÃO classifica: zero rastros de ocorrência para a tarefa.
      expect(await occRows('task-401')).toHaveLength(0)
    } finally {
      conn.release()
    }
  })

  it('3. flag ON (occ1): política de tabela bloqueia via primitiva, SEM dupla escrita', async () => {
    await pool!.query("UPDATE motor_configuracoes SET valor = '1' WHERE chave = 'governed_failure_provider_config_unresolved'")
    const conn: PoolConnection = await pool!.getConnection()
    try {
      const blocked = await recordProviderConfigUnresolvedBlock(conn, null, {
        databaseTaskId: 402,
        taskId: 'task-402',
        phase: 'development',
        models: ['m-sem-provider'],
        pool: pool!,
        governedFailure: handler,
      })
      expect(blocked).toBe(true)
      const seen = governedResults[governedResults.length - 1]
      expect(seen.governed).toBe(true)
      expect(seen.classification?.event.code).toBe(E68_CODE)
      expect(seen.classification?.occurrence).toBe(1)
      expect(seen.action?.actionCode).toBe('A_PROVIDER_CONFIG_BLOCK')
      expect(seen.action?.success).toBe(true)
      expect(seen.classification?.action.isTerminal).toBeTruthy()

      // Roteada e terminal → legado pulado; a PRIMITIVA reentrou no writer com a
      // MESMA conexão: exatamente um bloqueio/outbox/alerta, e nenhum duplicado.
      expect(await count('SELECT COUNT(*) c FROM bloqueios WHERE tarefa_id = 402')).toBe(1)
      expect(await count("SELECT COUNT(*) c FROM tarefa_chats WHERE tarefa_id = 402")).toBe(1)
      // A trilha governada existe AGORA (com unique): uma linha, count=1.
      const rows = await occRows('task-402')
      expect(rows).toHaveLength(1)
      expect(Number(rows[0].count)).toBe(1)
    } finally {
      conn.release()
    }
  })

  it('4. flag ON (occ2): escalation chat_notify ALCANÇADA — o que a base real nunca conseguiu', async () => {
    const conn: PoolConnection = await pool!.getConnection()
    try {
      const second = await recordProviderConfigUnresolvedBlock(conn, null, {
        databaseTaskId: 402,
        taskId: 'task-402',
        phase: 'development',
        models: ['m-sem-provider'],
        pool: pool!,
        governedFailure: handler,
      })
      const seen = governedResults[governedResults.length - 1]
      expect(seen.classification?.occurrence).toBe(2) // ON DUPLICATE incrementou
      expect(seen.action?.actionCode).toBe('chat_notify')
      expect(seen.action?.success).toBe(true)
      expect(seen.classification?.action.isTerminal).toBeFalsy()
      // não-terminal → legado roda e DEDUPLICA (bloqueio único continua único)
      expect(second).toBe(false)
      expect(await count('SELECT COUNT(*) c FROM bloqueios WHERE tarefa_id = 402')).toBe(1)

      const rows = await occRows('task-402')
      expect(rows).toHaveLength(1)
      expect(Number(rows[0].count)).toBe(2)

      // Alerta humano do catálogo: o chat_notify gravou a mensagem (id 3).
      // O marcador 'provider-config-unresolved-402' está no metadata mas o texto
      // gravado é a mensagem completa. Verificamos pela mensagem canônica.
      const chats = await q<RowDataPacket[]>(
        "SELECT texto FROM tarefa_chats WHERE tarefa_id = 402 AND texto LIKE '%Cadeia de modelos com provider não derivável%'",
      )
      expect(chats).toHaveLength(1)
    } finally {
      conn.release()
    }
  })

  it('5. escopo com subtarefa: unique separa (101 × 102) sem colidir com o escopo NULL', async () => {
    await classifier.classify('task-sub', 101, 1, errorE68)
    await classifier.classify('task-sub', 101, 1, errorE68)
    await classifier.classify('task-sub', 102, 1, errorE68)
    const rows = await occRows('task-sub')
    expect(rows).toHaveLength(2)
    const byKey = new Map(rows.map(r => [Number(r.subtarefa_key), Number(r.count)]))
    expect(byKey.get(101)).toBe(2)
    expect(byKey.get(102)).toBe(1)
    // geração distinta = escopo distinto (mesma subtarefa, novo ciclo)
    await classifier.classify('task-sub', 101, 2, errorE68)
    const gen2 = await q<RowDataPacket[]>(
      `SELECT o.generation, o.subtarefa_key, o.\`count\` FROM motor_occurrences o
        JOIN motor_events e ON e.id = o.event_id
       WHERE e.code = ? AND o.tarefa_id = 'task-sub' AND o.generation = 2`,
      [E68_CODE],
    )
    expect(gen2).toHaveLength(1)
    expect(Number(gen2[0].count)).toBe(1)
  })

  it('6. D8: trilha de eventos do bus chega ao motor_event_log (sink best-effort)', async () => {
    const logger = new EventLogger()
    logger.addSink(new MySqlEventLogger(pool!).sink)
    const bus = new MessageBus()
    bus.use(logger)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // O bus notifica o middleware em 'sent' (pré-dispatch) e 'received' (pós-dispatch):
    // cada emit gera 2 linhas append-only. 2 emits → 4 linhas; o filtro por
    // message_type cobre ambas as direções do MESMO evento.
    await bus.emit('CATALOG_INTEGRATION_PROBE', { taskId: 'task-d8', payload: { origem: 'subtarefa-2153' } })
    await bus.emit('CATALOG_INTEGRATION_PROBE', { taskId: 'task-d8', payload: { origem: 'subtarefa-2153' } })
    let rows = await q<RowDataPacket[]>(
      "SELECT id FROM motor_event_log WHERE message_type = 'EVENT_CATALOG_INTEGRATION_PROBE'",
    )
    expect(rows).toHaveLength(4) // 2 emits × (sent + received)
    // sink nunca derruba o bus quando a tabela morre (isolamento de falha)
    await pool!.query('RENAME TABLE motor_event_log TO motor_event_log_off')
    await expect(bus.emit('CATALOG_INTEGRATION_PROBE', { taskId: 'task-d8' })).resolves.toBeUndefined()
    await pool!.query('RENAME TABLE motor_event_log_off TO motor_event_log')
    expect(warnSpy.mock.calls.some(c => String(c[0]).includes('MySqlEventLogger'))).toBe(true)
    warnSpy.mockRestore()
    rows = await q<RowDataPacket[]>(
      "SELECT id FROM motor_event_log WHERE message_type = 'EVENT_CATALOG_INTEGRATION_PROBE'",
    )
    expect(rows).toHaveLength(4) // a linha do emit com tabela morta não foi gravada (sink falhou)
  })

  it('7. idempotência da frota completa (0129→0135 reaplicadas): nada muda, nada quebra', async () => {
    const snapshot = async () => ({
      events: await count('SELECT COUNT(*) c FROM motor_events'),
      patterns: await count('SELECT COUNT(*) c FROM motor_patterns'),
      actions: await count('SELECT COUNT(*) c FROM motor_actions'),
      reactions: await count('SELECT COUNT(*) c FROM motor_reactions'),
      occurrences: await count('SELECT COUNT(*) c FROM motor_occurrences'),
      sumCount: await count('SELECT COALESCE(SUM(`count`),0) c FROM motor_occurrences'),
      flags: await count("SELECT COUNT(*) c FROM motor_configuracoes WHERE chave LIKE 'governed_failure_%'"),
      primitives: await count('SELECT COUNT(*) c FROM motor_primitives'),
    })
    const before = await snapshot()
    for (const tag of Object.values(TAGS)) await applyMigrationStatements(tag)
    const after = await snapshot()
    expect(after).toEqual(before)
    // flags permanecem com seus VALORES (INSERT IGNORE não reseta a que ligamos)
    const flagRows = await q<RowDataPacket[]>(
      "SELECT valor FROM motor_configuracoes WHERE chave = 'governed_failure_provider_config_unresolved'",
    )
    expect(String(flagRows[0].valor)).toBe('1')
  })

  it('8. consistência do catálogo: zero órfãos, zero túmulo ativo, 30/30 flags, sem escopo duplicado', async () => {
    expect(await count(
      'SELECT COUNT(*) c FROM motor_patterns p LEFT JOIN motor_events e ON e.id = p.event_id WHERE e.id IS NULL',
    )).toBe(0)
    expect(await count(
      'SELECT COUNT(*) c FROM motor_reactions r LEFT JOIN motor_actions a ON a.id = r.action_id WHERE a.id IS NULL',
    )).toBe(0)
    expect(await count(
      'SELECT COUNT(*) c FROM motor_reactions r JOIN motor_events e ON e.id = r.event_id WHERE r.active = 1 AND e.active = 0',
    )).toBe(0) // 0135 garante: nenhuma reação ativa aponta para evento desativado
    // túmulos da 0129 seguem desativados (evento + padrão + reação-candidata da 0075)
    expect(await count(
      "SELECT COUNT(*) c FROM motor_events WHERE code IN ('E36_VERIFICATION_TERMINAL_FAILURE','E39_ANALYSIS_TERMINAL_FAILURE','E37_QUEUE_INVALID_MESSAGE') AND active = 1",
    )).toBe(0)
    // a higiene da 0135 desativou as reações-candidato da 0075 sobre os túmulos
    expect(await count(
      `SELECT COUNT(*) c FROM motor_reactions r
        JOIN motor_events e ON e.id = r.event_id
       WHERE e.code IN ('E36_VERIFICATION_TERMINAL_FAILURE','E39_ANALYSIS_TERMINAL_FAILURE','E57_UNHANDLED_TERMINAL_MESSAGE_FAILURE')
         AND r.active = 1`,
    )).toBe(0)
    // cada evento novo das seeds 0130–0132 tem reação ativa (nada "meio-registrado")
    const novos = await q<RowDataPacket[]>(
      `SELECT e.code FROM motor_events e
        WHERE e.code REGEXP '^E(6[2-9]|7[0-2])_' AND e.active = 1
          AND NOT EXISTS (SELECT 1 FROM motor_reactions r WHERE r.event_id = e.id AND r.active = 1)`,
    )
    expect(novos).toHaveLength(0)
    // 30/30 flags presentes no banco (não apenas nos arquivos)
    const flagRows = await q<RowDataPacket[]>(
      "SELECT chave FROM motor_configuracoes WHERE chave LIKE 'governed_failure_%'",
    )
    const chaves = new Set(flagRows.map(r => String(r.chave).replace(/^governed_failure_/, '')))
    for (const point of POINTS) expect(chaves.has(point), `flag ausente no banco: ${point}`).toBe(true)
    // o índice único cumpre o contrato: nenhum escopo com duas linhas
    expect(await count(
      `SELECT COUNT(*) c FROM (
         SELECT event_id, tarefa_id, IFNULL(subtarefa_id,-1) k, generation
           FROM motor_occurrences GROUP BY event_id, tarefa_id, k, generation HAVING COUNT(*) > 1
       ) d`,
    )).toBe(0)
  })

  it('9. boot-parity: validateCatalogPrimitives sem divergência com as primitivas registradas', async () => {
    const db = drizzle(pool!, { schema, mode: 'default' })
    const loader = new CatalogLoader(db)
    const executor = new ActionExecutor(db, loader)
    registerAllPrimitives(executor)
    registerDeployPrimitives(executor, { getRepository: () => null })
    registerProviderBudgetPrimitives(executor, { pool: pool!, getRepository: () => null })
    const divergences = await executor.validateCatalogPrimitives()
    expect(divergences).toEqual([])
  })
})
