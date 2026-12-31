// @vitest-environment node
/**
 * task-p2-1279 (subtarefa 2149) — regressão da migration `0129_motor_catalogo_higiene_eventos_mortos`.
 *
 * Higiene do catálogo (auditoria 13/12/2026 §4 → §7): os 19 eventos da família de
 * planejamento da 0075 (28/09/2026) sem reação efetiva, sem emissão no código e sem
 * histórico em `motor_occurrences` são DESATIVADOS (eventos + patterns + marcador no
 * name). A família governada E36–E42 (ids 58–64) passa a ser a única dona desses
 * prefixos no espaço ativo; E49/E50/E53 (reações ativas da 0106,awaiting emissão D4a)
 * e as famílias vivas (E58–E61, feature_*, review_*, E01–E35) NÃO são tocadas.
 *
 * SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor (database
 * scratch isolada; falha alto sem MySQL — sem skip silencioso), mesmo padrão de
 * `motor-held-integrations-migration-0126-mysql.test.ts` / `review-catalog-integration.test.ts`.
 * A metade estática (arquivo + journal) não depende de ambiente e fica em describe
 * próprio.
 *
 * O que a migration promete e este teste trava:
 *  - puramente UPDATE (nenhum INSERT/DELETE/DDL) e idempotente (todas as guards);
 *  - desativa exatamente os 19 códigos-túmulo e NENHUM código vivo (lista de
 *    preservação hardcoded no teste contra o texto dos statements);
 *  - dano prévio real: ANTES da migration o EventClassifier toca a família morta
 *    (polui `motor_occurrences` com evento que jamais terá ação) — prova da classe;
 *  - DEPOIS: CatalogLoader real ignora os túmulos; a cadeia viva E49 (pattern
 *    exact/code + reação occ1 A06_RETRY) continua classificando normalmente;
 *  - reexecução é no-op (nome/marcador não duplica); rollback documentado restaura.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { drizzle } from 'drizzle-orm/mysql2'
import { CatalogLoader } from '../src/catalog/CatalogLoader.js'
import { EventClassifier } from '../src/classifier/index.js'
import * as schema from '../src/db/schema.js'
import {
  applyCatalogScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0129_motor_catalogo_higiene_eventos_mortos.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const TAG = '0129_motor_catalogo_higiene_eventos_mortos'
const MARKER = ' [higiene 13/12/2026: planejamento 0075 nunca conectado]'

/** Os 19 túmulos da 0075 desativados pela higiene. */
const DEAD_CODES = [
  'E36_VERIFICATION_TERMINAL_FAILURE',
  'E37_QUEUE_INVALID_MESSAGE',
  'E38_QUEUE_UNEXPECTED_PROCESSING_STATE',
  'E39_ANALYSIS_TERMINAL_FAILURE',
  'E40_DEVELOPMENT_SESSION_LOST',
  'E41_DEVELOPMENT_SESSION_LOOP',
  'E42_DEVELOPMENT_PROTOCOL_EXHAUSTED',
  'E43_DEVELOPMENT_ORPHAN_EXECUTION',
  'E44_TEST_GATE_ORPHAN_JOB',
  'E45_TEST_GATE_EXECUTION_FAILURE',
  'E46_BASELINE_PREEXISTING_FAILURE',
  'E47_TEST_RECOVERY_EXHAUSTED',
  'E48_OUTBOX_PUBLISH_FAILURE',
  'E51_WORKSPACE_ENVIRONMENT_FAILURE',
  'E52_GIT_INTEGRATION_FAILURE',
  'E54_ANALYSIS_SESSION_ORPHAN',
  'E55_WORKER_TIMEOUT',
  'E56_INVALID_SUBTASK_COMMAND',
  'E57_UNHANDLED_TERMINAL_MESSAGE_FAILURE',
]

/** Famílias vivas/intocáveis: governada (E36–E42 reais), 0106 deploy, November, GF13, E01. */
const KEEP_CODES = [
  'E01_CONTEXT_OVERFLOW',
  'E49_DEPLOY_INVARIANT_FAILURE',
  'E50_DEPLOY_REMOTE_FAILURE',
  'E53_DEPLOY_LOCK_BUSY',
  'E36_DEPLOY_FAILED',
  'E37_WORKER_EXHAUSTED',
  'E38_QUEUE_DLQ',
  'E39_BASELINE_RED',
  'E40_PROMOTION_CONFLICT',
  'E41_ANALYSIS_FAILED',
  'E42_INVALID_DELIVERY_WRONG_CHECKOUT',
  'E58_DEPLOY_MEMBER_CONFLICT',
  'E59_DEPLOY_FAILED_DUPLICATE',
  'E60_DEPLOY_WORKER_INFRA_FAILURE',
  'E61_ANALYSIS_TIMEOUT',
  'feature_sync_conflict',
]

/** Statements na ordem do drizzle-kit (split por breakpoint; comentários removidos). */
async function migrationStatements(): Promise<string[]> {
  const sql = await readFile(MIGRATION_FILE, 'utf8')
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim())
    .filter(block => block.length > 0)
}

// ───────────────────────────── metade estática (sem MySQL) ─────────────────────────────

describe('migration 0129 — integridade do arquivo e do journal (sem MySQL)', () => {
  it('1. statements: SET NAMES + exatamente 3 UPDATEs; nada destrutivo, tudo guardado', async () => {
    const statements = await migrationStatements()
    expect(statements[0]).toMatch(/^SET NAMES utf8mb4/i)
    const updates = statements.slice(1)
    expect(updates).toHaveLength(3)
    for (const st of updates) {
      expect(st).toMatch(/^UPDATE `motor_(events|patterns)`/i)
      expect(st).not.toMatch(/\b(INSERT|DELETE|DROP|ALTER|TRUNCATE|CREATE|RENAME)\b/i)
      // idempotência por guard em cada UPDATE
      expect(st).toMatch(/AND (p\.)?`active` = 1|`name` NOT LIKE/)
    }
    expect(updates[1]).toMatch(/^UPDATE `motor_patterns` p\s+JOIN `motor_events` e ON e\.id = p\.event_id/i)
    expect(updates[2]).toContain('CONCAT')
    expect(updates[2]).toContain('NOT LIKE')
  })

  it('2. os 19 túmulos aparecem nos 3 UPDATEs; nenhum código vivo aparece em statement', async () => {
    const updates = (await migrationStatements()).slice(1)
    const all = updates.join('\n')
    for (const code of DEAD_CODES) {
      for (const st of updates) expect(st).toContain(`'${code}'`)
    }
    expect(DEAD_CODES).toHaveLength(19)
    // Os vivos jamais podem ser listados nos IN() dos statements (o cabeçalho os
    // menciona apenas em comentário — os statements já vêm sem comentários).
    for (const code of KEEP_CODES) {
      expect(all).not.toContain(`'${code}'`)
    }
  })

  it('3. rollback (down) documentado no cabeçalho restaura eventos, patterns e names', async () => {
    const sql = await readFile(MIGRATION_FILE, 'utf8')
    expect(sql).toMatch(/ROLLBACK \(down\)/i)
    expect(sql).toMatch(/SET `active` = 1,[\s\S]*REPLACE\(`name`/)
    expect(sql).toMatch(/UPDATE `motor_patterns` p JOIN `motor_events` e ON e\.id = p\.event_id SET p\.active = 1/)
  })

  it('4. journal: tag = nome do arquivo, idx/when estritamente crescentes, breakpoints true', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8'))
    const entries: Array<{ idx: number; when: number; tag: string; breakpoints: boolean }> = journal.entries
    const pos = entries.findIndex(e => e.tag === TAG)
    expect(pos).toBeGreaterThan(0)
    const entry = entries[pos]
    expect(entry.breakpoints).toBe(true)
    expect(entry.idx).toBe(entries[pos - 1].idx + 1)
    expect(entry.when).toBeGreaterThan(entries[pos - 1].when)
    expect(entries.filter(e => e.tag === TAG)).toHaveLength(1)
  })
})

// ───────────────────────────── metade MySQL (scratch real) ─────────────────────────────

const env = resolveMotorMySqlEnv()
let database = ''
let admin: Connection | null = null
let pool: Pool | null = null

async function q<T extends RowDataPacket[]>(sql: string, params?: unknown[]): Promise<T> {
  const [rows] = await pool!.query<T>(sql, params)
  return rows
}

async function activeCodes(table: 'motor_events' | 'motor_patterns'): Promise<Set<string>> {
  const rows = await q<RowDataPacket[]>(
    table === 'motor_events'
      ? 'SELECT code FROM motor_events WHERE active = 1'
      : 'SELECT e.code FROM motor_patterns p JOIN motor_events e ON e.id = p.event_id WHERE p.active = 1',
  )
  return new Set(rows.map(r => String(r.code)))
}

async function applyMigration(): Promise<void> {
  for (const st of await migrationStatements()) {
    if (/^SET NAMES/i.test(st)) continue
    await pool!.query(st)
  }
}

async function insertEvent(code: string, priority: number, category = 'erro'): Promise<number> {
  const [res] = await pool!.query<ResultSetHeader>(
    'INSERT INTO motor_events (code, name, category, scope, priority, active) VALUES (?, ?, ?, ?, ?, 1)',
    [code, `nome-${code}`, category, 'subtarefa', priority],
  )
  return res.insertId
}

async function insertPattern(eventId: number, pattern: string, matchType: 'exact' | 'contains', target: 'code' | 'message'): Promise<void> {
  await pool!.query(
    'INSERT INTO motor_patterns (event_id, pattern, match_type, match_target, active) VALUES (?, ?, ?, ?, 1)',
    [eventId, pattern, matchType, target],
  )
}

async function insertReaction(eventId: number, occurrence: number, actionCode: string, active: boolean): Promise<void> {
  const actionRows = await q<RowDataPacket[]>('SELECT id FROM motor_actions WHERE code = ?', [actionCode])
  await pool!.query(
    'INSERT INTO motor_reactions (event_id, occurrence, action_id, params_json, active) VALUES (?, ?, ?, ?, ?)',
    [eventId, occurrence, Number(actionRows[0].id), JSON.stringify({ motivo: 'fixture' }), active ? 1 : 0],
  )
}

beforeAll(async () => {
  const created = await createScratchDatabase(env)
  database = created.database
  admin = created.admin
  pool = createScratchPool(env, database)
  await applyCatalogScratchSchema(pool)

  // Ações: vivas (política 0106/governada) e as inativas da 0075 (A23/A24/A25).
  for (const [code, active] of [
    ['A06_RETRY', 1], ['A03_BLOCK', 1], ['A18_RECOVER_WORKSPACE', 1], ['A14_PROMOTE', 1],
    ['A23_BLOCK_VERIFICATION_SUBTASK', 0], ['A24_RECORD_UNHANDLED_TERMINAL_FAILURE', 0],
    ['A25_BLOCK_TASK_AFTER_ANALYSIS_FAILURE', 0],
  ] as Array<[string, number]>) {
    await pool.query(
      'INSERT INTO motor_actions (code, name, primitives_json, on_partial_failure, is_terminal, active) VALUES (?, ?, ?, ?, 0, ?)',
      [code, code, JSON.stringify(['log']), 'continue', active],
    )
  }

  // Os 19 túmulos com pattern exact/code espelhando a produção (lowercase do código).
  let prio = 10
  for (const code of DEAD_CODES) {
    const id = await insertEvent(code, prio++)
    await insertPattern(id, code.replace(/^E\d+_(?=.)/, '').toLowerCase(), 'exact', 'code')
  }
  // Reações INATIVAS (nunca efetivas) exatamente como a 0075 semeou.
  const deadId = async (code: string) => Number((await q<RowDataPacket[]>('SELECT id FROM motor_events WHERE code = ?', [code]))[0].id)
  await insertReaction(await deadId('E36_VERIFICATION_TERMINAL_FAILURE'), 1, 'A23_BLOCK_VERIFICATION_SUBTASK', false)
  await insertReaction(await deadId('E39_ANALYSIS_TERMINAL_FAILURE'), 1, 'A25_BLOCK_TASK_AFTER_ANALYSIS_FAILURE', false)
  await insertReaction(await deadId('E57_UNHANDLED_TERMINAL_MESSAGE_FAILURE'), 1, 'A24_RECORD_UNHANDLED_TERMINAL_FAILURE', false)

  // Famílias vivas (preservadas): E01, 0106 (E49/E50/E53 com reações ATIVAS),
  // governada E36–E42 (ids 58+) e uma feature GF13.
  const e01 = await insertEvent('E01_CONTEXT_OVERFLOW', 100, 'erro')
  await insertPattern(e01, 'context', 'contains', 'message')
  const e49 = await insertEvent('E49_DEPLOY_INVARIANT_FAILURE', 25, 'verificacao')
  await insertPattern(e49, 'deploy_invariant_failure', 'exact', 'code')
  await insertReaction(e49, 1, 'A06_RETRY', true)
  await insertReaction(e49, 2, 'A03_BLOCK', true)
  const e50 = await insertEvent('E50_DEPLOY_REMOTE_FAILURE', 26, 'infra')
  await insertPattern(e50, 'deploy_remote_failure', 'exact', 'code')
  await insertReaction(e50, 1, 'A06_RETRY', true)
  const e53 = await insertEvent('E53_DEPLOY_LOCK_BUSY', 41, 'estado')
  await insertPattern(e53, 'deploy_lock_busy', 'exact', 'code')
  await insertReaction(e53, 1, 'A06_RETRY', true)
  const eDeploy = await insertEvent('E36_DEPLOY_FAILED', 410)
  await insertPattern(eDeploy, 'script blue-green', 'contains', 'message')
  await insertReaction(eDeploy, 1, 'A06_RETRY', true)
  await insertReaction(eDeploy, 2, 'A03_BLOCK', true)
  const eAnalysis = await insertEvent('E41_ANALYSIS_FAILED', 460)
  await insertPattern(eAnalysis, 'ANALYSIS_FAILED', 'contains', 'code')
  await insertReaction(eAnalysis, 1, 'A06_RETRY', true)
  const eFeature = await insertEvent('feature_sync_conflict', 62, 'conclusao')
  await insertPattern(eFeature, 'feature_sync_conflict', 'exact', 'code')
  await insertReaction(eFeature, 1, 'A06_RETRY', true)

  // Restante da lista de preservação (sem semântica especial no fixture — só
  // garantir que a higiene não os toca): E37–E42 governados, E59–E61.
  let keepPrio = 500
  const alreadySeeded = new Set([
    'E01_CONTEXT_OVERFLOW', 'E49_DEPLOY_INVARIANT_FAILURE', 'E50_DEPLOY_REMOTE_FAILURE',
    'E53_DEPLOY_LOCK_BUSY', 'E36_DEPLOY_FAILED', 'E41_ANALYSIS_FAILED', 'feature_sync_conflict',
  ])
  for (const code of KEEP_CODES) {
    if (alreadySeeded.has(code)) continue
    const id = await insertEvent(code, keepPrio++)
    await insertPattern(id, code.includes('ANALYSIS_FAILED') ? code : code.toLowerCase(), 'exact', 'code')
    await insertReaction(id, 1, 'A06_RETRY', true)
  }
  // 120s → 300s (postdeploy-14a1ea47, subtarefa 2438): sob contenção de DDL de gates
  // paralelos o hook (createScratchDatabase + ~80 INSERTs) ultrapassa 120s e o vitest
  // mata o beforeAll com "Hook timed out" — mesmo caso dos irmãos
  // active-execution-sweeper/feature-context-data (300_000) e a razão declarada do
  // hookTimeout=300_000 no vitest.config: o hook precisa sobreviver à espera de slot.
  // Sem skip: MySQL indisponível continua falhando alto, só ganha folga de agendamento.
}, 300_000)

afterAll(async () => {
  if (pool) await pool.end().catch(() => undefined)
  if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
})

describe('migration 0129 — higiene do catálogo contra MySQL real (scratch)', () => {
  it('0. dano prévio (linha base): família morta é alcançável e POLUI motor_occurrences', async () => {
    const db = drizzle(pool!, { schema, mode: 'default' })
    const classifier = new EventClassifier(db, new CatalogLoader(db))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await classifier.classify('task-hygiene', null, 1, {
      code: 'queue_invalid_message', message: 'Envelope de mensagem inválido',
    })
    expect(result).toBeNull() // 0 reações → continue → null
    expect(warn.mock.calls.some(c => String(c[0]).includes('has no reactions defined'))).toBe(true)
    const rows = await q<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM motor_occurrences o JOIN motor_events e ON e.id = o.event_id WHERE e.code = ?',
      ['E37_QUEUE_INVALID_MESSAGE'],
    )
    expect(Number(rows[0].n)).toBe(1) // contador de um evento que nunca terá ação
    warn.mockRestore()
  })

  it('1. migration aplica no MySQL real sem erro', async () => {
    await applyMigration()
  })

  it('2. os 19 túmulos: eventos+patterns desativados e name marcado exatamente uma vez', async () => {
    const events = await q<RowDataPacket[]>('SELECT code, active, name FROM motor_events')
    for (const code of DEAD_CODES) {
      const row = events.find(e => e.code === code)!
      expect(row.active, code).toBe(0)
      expect(row.name, code).toBe(`nome-${code}${MARKER}`) // marker único (sem duplicar)
    }
    const livePatterns = await activeCodes('motor_patterns')
    for (const code of DEAD_CODES) expect(livePatterns.has(code), code).toBe(false)
  })

  it('3. vivos intocados: events, patterns e reações dos keep codes preservam ativo/contagem', async () => {
    const liveEvents = await activeCodes('motor_events')
    for (const code of KEEP_CODES) expect(liveEvents.has(code), code).toBe(true)
    const livePatterns = await activeCodes('motor_patterns')
    for (const code of ['E49_DEPLOY_INVARIANT_FAILURE', 'E36_DEPLOY_FAILED', 'E01_CONTEXT_OVERFLOW', 'feature_sync_conflict']) {
      expect(livePatterns.has(code), code).toBe(true)
    }
    // Reações: as inativas da 0075 continuam inativas (a higiene não as ativou nem removeu);
    // as ativas das famílias vivas continuam ativas.
    const reactions = await q<RowDataPacket[]>(
      `SELECT e.code AS event_code, SUM(r.active = 1) AS ativas, COUNT(*) AS total
         FROM motor_reactions r JOIN motor_events e ON e.id = r.event_id GROUP BY e.code`,
    )
    const byCode = new Map(reactions.map(r => [String(r.event_code), r]))
    expect(Number(byCode.get('E36_VERIFICATION_TERMINAL_FAILURE')?.ativas)).toBe(0)
    expect(Number(byCode.get('E36_VERIFICATION_TERMINAL_FAILURE')?.total)).toBe(1)
    expect(Number(byCode.get('E49_DEPLOY_INVARIANT_FAILURE')?.ativas)).toBe(2)
    expect(Number(byCode.get('E36_DEPLOY_FAILED')?.ativas)).toBe(2)
  })

  it('4. CatalogLoader real: carga exclui os 19 e mantém os vivos', async () => {
    const db = drizzle(pool!, { schema, mode: 'default' })
    const catalog = await new CatalogLoader(db).load()
    const codes = new Set(catalog.events.map(e => e.code))
    for (const code of DEAD_CODES) expect(codes.has(code), code).toBe(false)
    for (const code of KEEP_CODES) expect(codes.has(code), code).toBe(true)
  })

  it('5. classifier pós-higiene: túmulos não geram ocorrência; cadeia viva E49 continua governando', async () => {
    const db = drizzle(pool!, { schema, mode: 'default' })
    const loader = new CatalogLoader(db)
    const classifier = new EventClassifier(db, loader)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const before = await q<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM motor_occurrences o JOIN motor_events e ON e.id = o.event_id WHERE e.code = ?',
      ['E37_QUEUE_INVALID_MESSAGE'],
    )
    const miss = await classifier.classify('task-hygiene-2', null, 1, {
      code: 'queue_invalid_message', message: 'Envelope de mensagem inválido',
    })
    const after = await q<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM motor_occurrences o JOIN motor_events e ON e.id = o.event_id WHERE e.code = ?',
      ['E37_QUEUE_INVALID_MESSAGE'],
    )
    expect(miss).toBeNull()
    expect(Number(after[0].n)).toBe(Number(before[0].n)) // zero pollution of new occurrences
    expect(warn.mock.calls.some(c => String(c[0]).includes('has no reactions defined'))).toBe(false)

    const hit = await classifier.classify('task-hygiene-2', null, 1, {
      code: 'deploy_invariant_failure', message: 'invariante violada no lote',
    })
    expect(hit).not.toBeNull()
    expect(hit!.event.code).toBe('E49_DEPLOY_INVARIANT_FAILURE')
    expect(hit!.action.code).toBe('A06_RETRY')
    warn.mockRestore()
  })

  it('6. reexecução completa é no-op (idempotência por guard)', async () => {
    const snapshot = await q<RowDataPacket[]>('SELECT code, active, name FROM motor_events ORDER BY code')
    await applyMigration()
    await applyMigration()
    const after = await q<RowDataPacket[]>('SELECT code, active, name FROM motor_events ORDER BY code')
    expect(after).toEqual(snapshot)
    const livePatterns = await activeCodes('motor_patterns')
    expect([...livePatterns].sort()).toEqual([...KEEP_CODES].sort()) // exatamente os vivos
  })

  it('7. rollback documentado restaura o estado pré-higiene', async () => {
    const list = DEAD_CODES.map(c => `'${c}'`).join(',')
    await pool!.query(
      `UPDATE motor_events SET active = 1, name = REPLACE(name, '${MARKER}', '') WHERE code IN (${list})`,
    )
    await pool!.query(
      `UPDATE motor_patterns p JOIN motor_events e ON e.id = p.event_id SET p.active = 1 WHERE e.code IN (${list})`,
    )
    const events = await q<RowDataPacket[]>('SELECT code, active, name FROM motor_events')
    for (const code of DEAD_CODES) {
      const row = events.find(e => e.code === code)!
      expect(row.active, code).toBe(1)
      expect(row.name, code).toBe(`nome-${code}`)
    }
    const livePatterns = await activeCodes('motor_patterns')
    for (const code of DEAD_CODES) expect(livePatterns.has(code), code).toBe(true)
  })
})
