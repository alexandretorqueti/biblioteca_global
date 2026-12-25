// @vitest-environment node
/**
 * T9 (task-p2-1214, subtarefa 1) — TESTE DE ACEITE do catálogo de governança
 * da revisão (§6 de docs/REVISAO-ANALISTA-SUBTAREFAS.md).
 *
 * Nota de numeração: a análise reservou "0119", mas `0119_motor_subtask_reviews.sql`
 * (T1) já estava publicado na base; a seed do catálogo §6 ocupa o `0120_...`
 * (decisão registrada no cabeçalho do arquivo — precedente da 0117). Este teste
 * aplica o arquivo real publicado e o registra no journal do projeto.
 *
 * Provas (critérios de aceite da subtarefa):
 * 1. A migration 0120 é SEED PURO: todo statement é SET/INSERT (nenhum DDL) e
 *    aplica sem erro num MySQL scratch (padrão `mysql-regression-support`,
 *    database isolada, falha alto sem skip);
 * 2. Contagens exatas: 6 eventos (category 'verificacao', scope 'subtarefa',
 *    priorities 66/67/68/69/71/72 — 70 ocupado por E07_WORKSPACE_INVALID),
 *    6 padrões exact/code, 4 primitivas descritivas novas, 6 ações novas
 *    (is_terminal=0, on_partial_failure='continue', eco `review_catalogo:<code>`),
 *    9 reações na ordem EXATA do §6 com a flag do ponto em params_json,
 *    4 flags novas com valor '0';
 * 3. Reexecução é idempotente: nenhuma linha duplicada (contagem antes/depois);
 * 4. Nenhuma linha existente é alterada/sobrescrita: fixtures do catálogo vigente
 *    (ação/primitivas chat_notify+log da 0117, evento E07, flags MOTOR_*) ficam
 *    byte-idênticas após a aplicação; INSERT IGNORE preserva valor de flag já
 *    existente; a reação 2 de review_low_confidence REUSA a ação chat_notify
 *    existente (mesmo id, nenhuma linha nova);
 * 5. Catálogo carregado pelo CatalogLoader REAL: cada evento §6 resolve pelo
 *    code canônico e suas reações vêm na ordem occurrence 1→2 com as ações
 *    esperadas (classificação/disparo é wiring das subtarefas seguintes da T9 —
 *    aqui aceita-se o lado catálogo: eventos, padrões, ações e reações).
 *
 * Ambiente: database scratch isolada (`motor_v3_scratch<char>`), nunca a base
 * do motor; sem rede externa; sem config do OpenClaw.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { drizzle } from 'drizzle-orm/mysql2'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { CatalogLoader } from '../src/catalog/CatalogLoader.js'
import * as schema from '../src/db/schema.js'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0120_review_catalogo_governance.sql', import.meta.url))
const env = resolveMotorMySqlEnv()

/** Ordem canônica do §6 (doc) — o contrato que este teste aceita. */
const EXPECTED_REACTIONS: Record<string, string[]> = {
  review_verdict_rejected: ['review_return_to_dev'],
  review_low_confidence: ['review_second_opinion', 'chat_notify'],
  review_citation_mismatch: ['review_second_opinion', 'audit_log'],
  review_divergent_opinions: ['chat_notify_divergence', 'audit_log'],
  review_chain_exhausted: ['review_fail_open'],
  review_outcome_regressed: ['calibration_record'],
}
const EVENT_FLAG: Record<string, string> = {
  review_verdict_rejected: 'MOTOR_REVIEW_REJECTION_ENABLED',
  review_low_confidence: 'MOTOR_REVIEW_SECOND_OPINION_ENABLED',
  review_citation_mismatch: 'MOTOR_REVIEW_SECOND_OPINION_ENABLED',
  review_divergent_opinions: 'MOTOR_REVIEW_ENABLED',
  review_chain_exhausted: 'MOTOR_REVIEW_ENABLED',
  review_outcome_regressed: 'MOTOR_REVIEW_OUTCOMES_ENABLED',
}
const EXPECTED_PRIORITIES: Record<string, number> = {
  review_verdict_rejected: 66,
  review_low_confidence: 67,
  review_citation_mismatch: 68,
  review_divergent_opinions: 69,
  review_chain_exhausted: 71,
  review_outcome_regressed: 72,
}
/** Composição canônica do §6 por ação nova (primitivas + eco `log`). */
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
const EVENT_CODES = Object.keys(EXPECTED_REACTIONS)
const NEW_ACTION_CODES = Object.keys(EXPECTED_PRIMITIVES)
const NEW_PRIMITIVES: Record<string, string> = {
  session_send: 'session',
  session_create: 'session',
  audit_log: 'db',
  feed_event: 'db',
}
const FLAG_KEYS = [
  'MOTOR_REVIEW_REJECTION_ENABLED',
  'MOTOR_REVIEW_SECOND_OPINION_ENABLED',
  'MOTOR_REVIEW_ENABLED',
  'MOTOR_REVIEW_OUTCOMES_ENABLED',
]

let database = ''
let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin'] | null = null
let pool: Pool | null = null

/** DDL fiel às colunas do `src/db/schema.ts` — mesmas reduções documentadas do
 *  scratch do projeto (FKs omitidas; a ordem de criação e os INSERTs da seed
 *  não dependem delas). Espelho do harness de feature-catalog-gf13. */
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

/** Fixtures do catálogo VIGENTE (o que a base real já tem antes da 0120):
 *  primitivas chat_notify/log, ação chat_notify da 0117, evento inicial E07
 *  (priority 70 — ocupado, por isso a seed usa 66-69/71-72) e flags MOTOR_*
 *  preexistentes (incl. o gate global da T8, que esta seed NÃO toca). */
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

/** Snapshot integral de uma tabela (ordem por id) para prova de não-mutação. */
async function snapshotTable(table: string): Promise<string> {
  const [rows] = await pool!.query<RowDataPacket[]>(`SELECT * FROM \`${table}\` ORDER BY id`)
  return JSON.stringify(rows)
}

const TABLES = ['motor_events', 'motor_patterns', 'motor_primitives', 'motor_actions', 'motor_reactions', 'motor_configuracoes']

async function snapshotAll(): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const table of TABLES) out[table] = await snapshotTable(table)
  return out
}

function newLoader(): CatalogLoader {
  return new CatalogLoader(drizzle(pool!, { schema, mode: 'default' }))
}

describe('review-catalog-t9 — catálogo §6 (migration 0120 + CatalogLoader real)', () => {
  let preExistingSnapshot: Record<string, string> = {}

  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    for (const ddl of CATALOG_DDL) await pool.query(ddl)
    await seedExistingCatalogFixture()
    preExistingSnapshot = await snapshotAll()
    await applyMigration()
  }, 180_000)

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('1. statements da 0120: só SET/INSERT (nenhum DDL), na ordem do arquivo; aplica sem erro (beforeAll)', async () => {
    const statements = await migrationStatements()
    // 1 (SET NAMES) + 6 eventos + 4 primitivas + 6 ações + 1 patterns + 1 reactions + 1 flags
    expect(statements, 'seed §6 deve ter exatamente 20 statements').toHaveLength(20)
    for (const statement of statements) {
      const clean = stripSqlComments(statement)
      expect(/^(SET NAMES|INSERT)/i.test(clean), `statement não-INSERT/SET no seed: ${clean.slice(0, 60)}`).toBe(true)
      expect(/\b(CREATE|ALTER|DROP|TRUNCATE|RENAME)\b/i.test(clean), `DDL proibido no seed: ${clean.slice(0, 60)}`).toBe(false)
    }
  })

  it('2. CatalogLoader real carrega os 6 eventos §6 (verificacao/subtarefa, priorities livres, ativos)', async () => {
    const catalog = await newLoader().load()
    for (const code of EVENT_CODES) {
      const event = catalog.events.find(e => e.code === code)
      expect(event, `evento ${code} ausente do catálogo`).toBeDefined()
      expect(event!.category).toBe('verificacao')
      expect(event!.scope).toBe('subtarefa')
      expect(event!.priority).toBe(EXPECTED_PRIORITIES[code])
      expect(event!.active).toBe(true)
      expect(event!.name.trim().length).toBeGreaterThan(0)
    }
    expect(catalog.events.filter(e => e.code.startsWith('review_')).map(e => e.code).sort())
      .toEqual([...EVENT_CODES].sort())
    expect(await countRows('motor_events', "`code` LIKE 'review\\_%'")).toBe(6)
  })

  it('3. cada evento §6 tem 1 padrão exact/code com o code canônico', async () => {
    const loader = newLoader()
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

  it('4. as 4 primitivas descritivas novas (domains do §6); chat_notify/log NÃO reinseridas', async () => {
    for (const [code, domain] of Object.entries(NEW_PRIMITIVES)) {
      const [rows] = await pool!.query<RowDataPacket[]>(
        'SELECT domain, name, description FROM motor_primitives WHERE code = ?', [code],
      )
      expect(rows, `primitiva ${code} ausente`).toHaveLength(1)
      expect(rows[0]!.domain).toBe(domain)
      expect(String(rows[0]!.description ?? '').trim().length).toBeGreaterThan(0)
    }
    expect(await countRows('motor_primitives', "`code` = 'chat_notify'")).toBe(1)
    expect(await countRows('motor_primitives', "`code` = 'log'")).toBe(1)
    expect(await countRows('motor_primitives')).toBe(6) // 2 fixture + 4 novas
  })

  it('5. as 6 ações novas: composição §6 + eco log review_catalogo:<code>, continue, não-terminal', async () => {
    const catalog = await newLoader().load()
    for (const code of NEW_ACTION_CODES) {
      const action = catalog.actions.find(a => a.code === code)
      expect(action, `ação ${code} ausente`).toBeDefined()
      expect(action!.active).toBe(true)
      expect(action!.isTerminal, `${code} NÃO pode ser terminal (D1)`).toBe(false)
      expect(action!.onPartialFailure).toBe('continue')
      const primitives = action!.primitives as Array<{ primitive: string; params?: Record<string, unknown> }>
      expect(primitives.map(p => p.primitive), `composição de ${code}`).toEqual(EXPECTED_PRIMITIVES[code])
      const echo = primitives[primitives.length - 1]!
      expect(echo.primitive).toBe('log')
      expect(echo.params).toEqual({ level: EXPECTED_ECHO_LEVEL[code], message: `review_catalogo:${code}` })
    }
    expect(await countRows('motor_actions', "`code` IN ('review_return_to_dev','review_second_opinion','chat_notify_divergence','audit_log','review_fail_open','calibration_record')")).toBe(6)
  })

  it('6. as 9 reações do §6 na ordem exata (occurrence 1→2, flag do ponto em params); chat_notify REUSADA', async () => {
    const loader = newLoader()
    await loader.load()
    const [chatNotifyRows] = await pool!.query<RowDataPacket[]>(
      "SELECT id FROM motor_actions WHERE code = 'chat_notify'",
    )
    const existingChatNotifyId = Number(chatNotifyRows[0]!.id)
    let total = 0
    for (const code of EVENT_CODES) {
      const event = await loader.getEventByCode(code)
      const reactions = await loader.getReactionsForEvent(event!.id)
      expect(reactions, `reações de ${code}`).toHaveLength(EXPECTED_REACTIONS[code].length)
      const observed = await Promise.all(reactions.map(async r => {
        const action = await loader.getActionById(r.actionId)
        expect(r.active).toBe(true)
        expect((r.params as Record<string, unknown> | undefined)?.flag, `flag de ${code}`).toBe(EVENT_FLAG[code])
        expect(typeof (r.params as Record<string, unknown> | undefined)?.policy).toBe('string')
        if (code === 'review_low_confidence' && r.occurrence === 2) {
          expect(r.actionId, 'reação 2 de low_confidence REUSA a ação chat_notify existente').toBe(existingChatNotifyId)
        }
        return action?.code
      }))
      expect(observed, `ordem de reações de ${code}`).toEqual(EXPECTED_REACTIONS[code])
      reactions.forEach((r, i) => expect(r.occurrence).toBe(i + 1))
      total += reactions.length
    }
    expect(total, 'catálogo §6 tem exatamente 9 reações').toBe(9)
  })

  it('7. as 4 flags nascem desligadas (0); MOTOR_REVIEW_ENABLED documenta a distinção com o gate da T8', async () => {
    const [rows] = await pool!.query<RowDataPacket[]>(
      'SELECT chave, tipo, valor, valor_padrao, descricao FROM motor_configuracoes WHERE chave IN (?, ?, ?, ?)',
      FLAG_KEYS,
    )
    expect(rows).toHaveLength(4)
    for (const row of rows) {
      expect(row.tipo).toBe('boolean')
      expect(String(row.valor), `flag ${row.chave} deve nascer desligada`).toBe('0')
      expect(String(row.valor_padrao)).toBe('0')
      expect(String(row.descricao)).toContain('MOTOR_SUBTASK_REVIEW_ENABLED')
    }
    const reviewEnabled = rows.find(r => r.chave === 'MOTOR_REVIEW_ENABLED')!
    expect(String(reviewEnabled.descricao)).toContain('NÃO se confunde')
  })

  it('8. nenhuma linha existente foi alterada/sobrescrita pela aplicação (fixtures byte-idênticas)', async () => {
    // As fixtures continuam presentes e inalteradas dentro do snapshot atual.
    for (const table of TABLES) {
      const [rows] = await pool!.query<RowDataPacket[]>(`SELECT * FROM \`${table}\` ORDER BY id`)
      const pre = JSON.parse(preExistingSnapshot[table]!) as RowDataPacket[]
      for (const preRow of pre) {
        const current = rows.find(r => r.id === preRow.id)
        expect(current, `${table}: linha existente id=${preRow.id} desapareceu`).toBeDefined()
        expect(JSON.stringify(current), `${table}: linha existente id=${preRow.id} foi alterada`).toBe(JSON.stringify(preRow))
      }
    }
    // O gate global da T8 permanece ligado (INSERT IGNORE não o toca).
    const [gate] = await pool!.query<RowDataPacket[]>(
      "SELECT valor FROM motor_configuracoes WHERE chave = 'MOTOR_SUBTASK_REVIEW_ENABLED'",
    )
    expect(String(gate[0]!.valor)).toBe('1')
  })

  it('9. reexecução é idempotente: contagens antes/depois iguais e nenhum duplicado', async () => {
    const before = await snapshotAll()
    const countsBefore = {
      events: await countRows('motor_events'),
      patterns: await countRows('motor_patterns'),
      primitives: await countRows('motor_primitives'),
      actions: await countRows('motor_actions'),
      reactions: await countRows('motor_reactions'),
      flags: await countRows('motor_configuracoes'),
    }
    await applyMigration()
    const countsAfter = {
      events: await countRows('motor_events'),
      patterns: await countRows('motor_patterns'),
      primitives: await countRows('motor_primitives'),
      actions: await countRows('motor_actions'),
      reactions: await countRows('motor_reactions'),
      flags: await countRows('motor_configuracoes'),
    }
    expect(countsAfter).toEqual(countsBefore)
    expect(countsAfter.events).toBe(7) // 1 fixture + 6
    expect(countsAfter.patterns).toBe(6)
    expect(countsAfter.primitives).toBe(6) // 2 fixture + 4
    expect(countsAfter.actions).toBe(7) // 1 fixture + 6
    expect(countsAfter.reactions).toBe(9)
    expect(countsAfter.flags).toBe(6) // 2 fixture + 4
    expect(await snapshotAll()).toEqual(before)
  })

  it('10. INSERT IGNORE preserva valor de flag já existente (rollout não é revertido pela seed)', async () => {
    await pool!.query(
      "UPDATE motor_configuracoes SET valor = CAST('1' AS JSON) WHERE chave = 'MOTOR_REVIEW_REJECTION_ENABLED'",
    )
    await applyMigration()
    const [rows] = await pool!.query<RowDataPacket[]>(
      "SELECT valor FROM motor_configuracoes WHERE chave = 'MOTOR_REVIEW_REJECTION_ENABLED'",
    )
    expect(String(rows[0]!.valor), 'seed não pode sobrescrever flag existente').toBe('1')
    expect(await countRows('motor_configuracoes', "`chave` = 'MOTOR_REVIEW_REJECTION_ENABLED'")).toBe(1)
  })
})
