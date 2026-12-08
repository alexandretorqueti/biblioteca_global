// @vitest-environment node
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * task-p2-1236 (subtarefa 4) — regressão da migration `0123_review_attempts_budget`.
 *
 * SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor
 * (database scratch isolada; falha alto sem MySQL — sem skip silencioso),
 * mesmo padrão de `bloqueios-tarefa-nullable-gf12.test.ts` e
 * `review-calibration-v8-mysql.test.ts`. A metade estática (arquivo + journal)
 * não depende de ambiente e fica em describe próprio para continuar
 * verificando mesmo se o MySQL estiver fora.
 *
 * O que a migration promete e este teste trava:
 *  - tabela NOVA puramente aditiva (`motor_subtask_review_attempts`), statement
 *    único, sem breakpoint necessário (precedente 0119) — zero impacto em
 *    dados existentes;
 *  - uma linha por rodada de revisão: id auto-increment, subtarefa_id lógico
 *    SEM FK física (decisão 2 do cabeçalho), execution_id, round, model
 *    nullable, outcome varchar(20) NOT NULL ('approved'|'rejected'|'unavailable'
 *    — sem ENUM, decisão 4), feedback text nullable, created_at default agora;
 *  - PRIMARY (id) + KEY não-única idx_subtarefa; sem UNIQUE (deduplicação é do
 *    loader/consumidor, não do schema);
 *  - InnoDB utf8mb4_unicode_ci;
 *  - journal registrou 0123 (número livre após 0122_analysis_reserved_model —
 *    decisão 1 do cabeçalho) exatamente uma vez;
 *  - rollback documentado (DROP TABLE IF EXISTS) funciona e é idempotente.
 */

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0123_review_attempts_budget.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
const TABLE = 'motor_subtask_review_attempts'

const env = resolveMotorMySqlEnv()
let database = ''
let admin: Connection | null = null
let pool: Pool | null = null

async function migrationSql(): Promise<string> {
  return readFile(MIGRATION_FILE, 'utf8')
}

/** Statements na ordem em que o drizzle-kit os enviaria (split por breakpoint;
 *  arquivo sem breakpoint no fim — mesmo helper de leitura do teste da 0115). */
async function migrationStatements(): Promise<string[]> {
  const sql = await migrationSql()
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim()) // remove comentários de linha
    .filter(block => block.length > 0)
}

describe('migration 0123 — integridade do arquivo e do journal (sem MySQL)', () => {
  it('1. statement único CREATE TABLE da tabela nova, sem breakpoint (precedente 0119)', async () => {
    const sql = await migrationSql()
    const statements = await migrationStatements()

    expect(statements).toHaveLength(1)
    expect(sql).not.toContain('--> statement-breakpoint')
    expect(statements[0]).toMatch(/^CREATE TABLE `motor_subtask_review_attempts`/)
    // Puramente aditiva (no SQL efetivo; o cabeçalho documenta o rollback em comentário):
    // nada de ALTER/DROP/UPDATE/DELETE tocando dados ou tabelas existentes.
    expect(statements[0]).not.toMatch(/\bALTER\b|\bDROP\b|\bUPDATE\b|\bDELETE\b/i)
    expect((statements[0].match(/CREATE TABLE/g) ?? []).length).toBe(1)
  })

  it('2. journal registra 0123_review_attempts_budget uma única vez após o 0122 existente', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; version: number }>
    }
    const entries = journal.entries
    const mine = entries.filter(e => e.tag === '0123_review_attempts_budget')

    expect(mine).toHaveLength(1)
    // Invariante de consistência: o idx do entry coincide com sua posição no array.
    // (Originalmente `entries.length - 1`: em 2026-12-08 a task-p2-1234 promo
    // 0123_motor_provider_limits_revisoes para 0124_motor_provider_limits_revisoes
    // no merge da integração, passando a ocupar a última posição; a assertividade
    // de unicidade/ordem do 0123 abaixo continua garantindo a decisão 1 do cabeçalho.)
    expect(mine[0]).toMatchObject({ idx: entries.indexOf(mine[0]), tag: '0123_review_attempts_budget' })
    // Decisão 1 do cabeçalho: 0122 já pertencia a analysis_reserved_model; o
    // número novo é o primeiro livre (0123) — nenhum outro arquivo 0123_ na pasta.
    expect(entries.find(e => e.tag.startsWith('0122_'))?.tag).toBe('0122_analysis_reserved_model')
    const files = await readdir(MIGRATIONS_DIR)
    expect(files.filter(f => f.startsWith('0123_'))).toEqual(['0123_review_attempts_budget.sql'])
    // Todo entry do journal tem arquivo correspondente (invariante global do drizzle-kit).
    for (const entry of entries.slice(-5)) {
      expect(files.some(f => f === `${entry.tag}.sql`), `arquivo da migration ${entry.tag}`).toBe(true)
    }
  })
})

describe('migration 0123 — schema contra MySQL real (suíte de ambiente)', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    for (const statement of await migrationStatements()) {
      await pool.query(statement)
    }
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('3. tabela criada com engine/charset do padrão do projeto', async () => {
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT ENGINE, TABLE_COLLATION FROM information_schema.tables
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, TABLE],
    )
    expect(rows[0]).toMatchObject({ ENGINE: 'InnoDB', TABLE_COLLATION: 'utf8mb4_unicode_ci' })
  })

  it('4. colunas exatas: nomes, tipos, nulabilidade e auto-increment', async () => {
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
              EXTRA AS extra, CHARACTER_MAXIMUM_LENGTH AS maxlen
        FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [database, TABLE],
    )
    expect(rows.map(r => [r.name, r.type, r.nullable])).toEqual([
      ['id', 'bigint unsigned', 'NO'],
      ['subtarefa_id', 'bigint unsigned', 'NO'],
      ['execution_id', 'varchar(100)', 'NO'],
      ['round', 'int', 'NO'],
      ['model', 'varchar(200)', 'YES'],
      ['outcome', 'varchar(20)', 'NO'],
      ['feedback', 'text', 'YES'],
      ['created_at', 'timestamp', 'NO'],
    ])
    const byName = Object.fromEntries(rows.map(r => [r.name as string, r]))
    expect(String(byName.id.extra)).toContain('auto_increment')
    expect(byName.subtarefa_id.maxlen).toBeNull()
    expect(byName.created_at.extra).toBe('DEFAULT_GENERATED')
  })

  it('5. índices: PRIMARY(id) + KEY não-única idx_subtarefa; UNIQUE extra é proibido; sem FK física', async () => {
    const [indexes] = await pool!.query<RowDataPacket[]>(
      `SELECT INDEX_NAME AS name, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique
        FROM information_schema.statistics
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      [database, TABLE],
    )
    expect(indexes).toEqual([
      { name: 'idx_subtarefa', col: 'subtarefa_id', nonUnique: 1 },
      { name: 'PRIMARY', col: 'id', nonUnique: 0 },
    ])

    const [fks] = await pool!.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME AS name FROM information_schema.referential_constraints
        WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, TABLE],
    )
    expect(fks).toHaveLength(0) // decisão 2: referência lógica, sem FK destrutiva
  })

  it('6. gravação real: três outcomes lógicos, created_at default, auto-increment e leitura por rodada', async () => {
    await pool!.query(
      `INSERT INTO ${TABLE} (subtarefa_id, execution_id, round, model, outcome, feedback)
       VALUES (1978, 'exec-a', 1, 'alibaba/qwen3.8-flash', 'rejected', 'falta evidência de build'),
              (1978, 'exec-a', 2, 'alibaba/qwen3.8-flash', 'approved', NULL)`,
    )
    // Linha sem model (nullable) e outcome 'unavailable' (fail-open D2 persistido).
    await pool!.query(
      `INSERT INTO ${TABLE} (subtarefa_id, execution_id, round, outcome) VALUES (1979, 'exec-b', 1, 'unavailable')`,
    )

    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT round, outcome, model, created_at FROM ${TABLE}
        WHERE subtarefa_id = 1978 ORDER BY round, id`,
    )
    expect(rows.map(r => [r.round, r.outcome])).toEqual([[1, 'rejected'], [2, 'approved']])
    expect(rows[0].model).toBe('alibaba/qwen3.8-flash')
    // Default (now()) na hora do servidor (janela de 2 min é folga p/ relógio).
    const ageMin = Math.abs(Date.now() - new Date(rows[0].created_at).getTime()) / 60_000
    expect(ageMin).toBeLessThan(2)

    const [ids] = await pool!.query<RowDataPacket[]>(`SELECT id FROM ${TABLE} ORDER BY id`)
    expect(ids.length).toBe(3)
    expect(Number(ids[2].id) > Number(ids[1].id)).toBe(true)

    const [nulados] = await pool!.query<RowDataPacket[]>(
      `SELECT model, feedback FROM ${TABLE} WHERE subtarefa_id = 1979`,
    )
    expect(nulados[0]).toEqual({ model: null, feedback: null })
  })

  it('7. NOT NULL estrutural: omissão de coluna obrigatória e NULL explícito são ambos rejeitados', async () => {
    // Omissão (sem default) → ER_NO_DEFAULT_FOR_FIELD.
    const omissoes = [
      `INSERT INTO ${TABLE} (execution_id, round, outcome) VALUES ('x', 1, 'approved')`,
      `INSERT INTO ${TABLE} (subtarefa_id, round, outcome) VALUES (1, 1, 'approved')`,
      `INSERT INTO ${TABLE} (subtarefa_id, execution_id, outcome) VALUES (1, 'x', 'approved')`,
      `INSERT INTO ${TABLE} (subtarefa_id, execution_id, round) VALUES (1, 'x', 1)`,
    ]
    for (const sql of omissoes) {
      await expect(pool!.query(sql)).rejects.toMatchObject({ code: 'ER_NO_DEFAULT_FOR_FIELD' })
    }
    // NULL explícito → ER_BAD_NULL_ERROR (same class as the 0115 regression).
    await expect(
      pool!.query(`INSERT INTO ${TABLE} (subtarefa_id, execution_id, round, outcome) VALUES (NULL, 'x', 1, 'approved')`),
    ).rejects.toMatchObject({ code: 'ER_BAD_NULL_ERROR' })
    await expect(
      pool!.query(`INSERT INTO ${TABLE} (subtarefa_id, execution_id, round, outcome) VALUES (1, 'x', 1, NULL)`),
    ).rejects.toMatchObject({ code: 'ER_BAD_NULL_ERROR' })
  })

  it('8. boundary do outcome: varchar(20) — 20 chars passa; 21 cai no regime strict do servidor', async () => {
    const [modeRows] = await pool!.query<RowDataPacket[]>(`SELECT @@sql_mode AS mode`)
    const strict = String(modeRows[0].mode).includes('STRICT_TRANS_TABLES')

    await pool!.query(
      `INSERT INTO ${TABLE} (subtarefa_id, execution_id, round, outcome) VALUES (1980, 'exec-c', 1, ?)`,
      ['x'.repeat(20)],
    )
    const long = 'x'.repeat(21)
    const attempt = pool!.query(
      `INSERT INTO ${TABLE} (subtarefa_id, execution_id, round, outcome) VALUES (1980, 'exec-c', 2, ?)`,
      [long],
    )
    if (strict) {
      await expect(attempt).rejects.toMatchObject({ code: 'ER_DATA_TOO_LONG' })
    } else {
      // Servidor não-strict: truncation silenciosa ainda preserva o boundary físico de 20.
      await attempt
      const [rows] = await pool!.query<RowDataPacket[]>(
        `SELECT outcome FROM ${TABLE} WHERE subtarefa_id = 1980 AND round = 2`,
      )
      expect(String(rows[0].outcome)).toHaveLength(20)
    }

    // A coluna está declarada com 20 chars mesmo assim (regime não muda o schema).
    const [cols] = await pool!.query<RowDataPacket[]>(
      `SELECT CHARACTER_MAXIMUM_LENGTH AS maxlen FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = 'outcome'`,
      [database, TABLE],
    )
    expect(Number(cols[0].maxlen)).toBe(20)
  })

  it('9. log por rodada sem UNIQUE: duas linhas para a mesma (subtarefa, round) são aceitas (dedup é do consumidor)', async () => {
    await pool!.query(
      `INSERT INTO ${TABLE} (subtarefa_id, execution_id, round, outcome) VALUES (1981, 'exec-d', 1, 'rejected')`,
    )
    await pool!.query(
      `INSERT INTO ${TABLE} (subtarefa_id, execution_id, round, outcome) VALUES (1981, 'exec-e', 1, 'rejected')`,
    )
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM ${TABLE} WHERE subtarefa_id = 1981 AND round = 1`,
    )
    expect(Number(rows[0].n)).toBe(2)
  })

  it('10. feedback text aceita payload multibyte grande (redação PT-BR do revisor round-trip)', async () => {
    const feedback = 'Acentuação e emoji 🤖 — '.repeat(2_000) // ~80 KB? não: ~34 KB em UTF-8
    expect(Buffer.byteLength(feedback, 'utf8')).toBeLessThan(65_535)
    await pool!.query(
      `INSERT INTO ${TABLE} (subtarefa_id, execution_id, round, outcome, feedback) VALUES (1982, 'exec-f', 1, 'rejected', ?)`,
      [feedback],
    )
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT feedback FROM ${TABLE} WHERE subtarefa_id = 1982`,
    )
    expect(rows[0].feedback).toBe(feedback)
  })

  it('11. rollback documentado no cabeçalho: DROP TABLE IF EXISTS limpa e é idempotente', async () => {
    await expect(pool!.query(`DROP TABLE IF EXISTS ${TABLE}`)).resolves.toBeTruthy()
    const [after] = await pool!.query<RowDataPacket[]>(
      `SELECT TABLE_NAME FROM information_schema.tables WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, TABLE],
    )
    expect(after).toHaveLength(0)
    await expect(pool!.query(`DROP TABLE IF EXISTS ${TABLE}`)).resolves.toBeTruthy()
  })
})
