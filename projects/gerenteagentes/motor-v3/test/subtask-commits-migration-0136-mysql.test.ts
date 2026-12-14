// @vitest-environment node
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * task postdeploy-consoleapi-fix-1 (subtarefa 2161) — regressão da migration
 * `0136_motor_subtask_commits`.
 *
 * SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor
 * (database scratch isolada; falha alto sem MySQL — sem skip silencioso),
 * mesmo padrão de `review-attempts-budget-migration-0123-mysql.test.ts`.
 * A metade estática (arquivo + journal) não depende de ambiente e fica em
 * describe próprio para continuar verificando mesmo se o MySQL estiver fora.
 *
 * O que a migration promete e este teste trava:
 *  - tabela NOVA puramente aditiva (`motor_subtask_commits`), statement único,
 *    idempotente por `CREATE TABLE IF NOT EXISTS` (aceite da subtarefa), sem
 *    breakpoint necessário (precedente 0119/0123);
 *  - colunas exatamente as consultadas pelo PostDeployVerifier.buildContext:
 *    id, subtarefa_id, commit_sha, commit_message, files_changed, insertions,
 *    deletions, committed_at — com defaults 0 nas contagens e timestamp default
 *    em committed_at (ordenação nunca vê NULL);
 *  - PRIMARY (id) + KEY composto (subtarefa_id, committed_at) — cobre o padrão
 *    de leitura `WHERE subtarefa_id IN (...) ORDER BY committed_at DESC LIMIT 20`;
 *  - SEM FK física em subtarefa_id (decisão 2 do cabeçalho; precedente 0119) e
 *    sem UNIQUE em commit_sha (dedup é do gravador, não do schema);
 *  - journal registra 0136_motor_subtask_commits exatamente uma vez, após o
 *    0135 existente, com idx==posição e when estritamente crescente;
 *  - reexecução do DDL é no-op (idempotência) e o rollback documentado
 *    (DROP TABLE IF EXISTS) funciona e é idempotente.
 */

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0136_motor_subtask_commits.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
const TABLE = 'motor_subtask_commits'
const TAG = '0136_motor_subtask_commits'

const env = resolveMotorMySqlEnv()
let database = ''
let admin: import('mysql2/promise').Connection | null = null
let pool: Pool | null = null

async function migrationSql(): Promise<string> {
  return readFile(MIGRATION_FILE, 'utf8')
}

/** Statements na ordem em que o drizzle-kit os enviaria (split por breakpoint;
 *  arquivo único sem breakpoint — mesmo helper de leitura do teste da 0123). */
async function migrationStatements(): Promise<string[]> {
  const sql = await migrationSql()
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim()) // remove comentários de linha
    .filter(block => block.length > 0)
}

describe('migration 0136 — integridade do arquivo e do journal (sem MySQL)', () => {
  it('1. statement único CREATE TABLE IF NOT EXISTS, sem breakpoint (idempotente por DDL)', async () => {
    const sql = await migrationSql()
    const statements = await migrationStatements()

    expect(statements).toHaveLength(1)
    expect(sql).not.toContain('--> statement-breakpoint')
    // Aceite da subtarefa: formato idempotente.
    expect(statements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS `motor_subtask_commits`/)
    // Puramente aditiva (no SQL efetivo; o cabeçalho documenta o rollback em comentário):
    // nada de ALTER/DROP/UPDATE/DELETE tocando dados ou tabelas existentes.
    expect(statements[0]).not.toMatch(/\bALTER\b|\bDROP\b|\bUPDATE\b|\bDELETE\b/i)
    expect((statements[0].match(/CREATE TABLE/g) ?? []).length).toBe(1)
  })

  it('2. journal registra 0136_motor_subtask_commits uma única vez após o 0135', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; version: string; when: number }>
    }
    const entries = journal.entries
    const mine = entries.filter(e => e.tag === TAG)

    expect(mine).toHaveLength(1)
    // Invariante de consistência: o idx do entry coincide com sua posição no array.
    expect(mine[0]).toMatchObject({ idx: entries.indexOf(mine[0]), tag: TAG })
    // Decisão 1 do cabeçalho: 0135 é o predecessor imediato; nenhum outro arquivo 0136_ na pasta.
    const prev = entries[entries.indexOf(mine[0]) - 1]
    expect(prev.tag).toBe('0135_motor_catalogo_higiene_reacoes_tumulo')
    // when crescente (invariante global do gate MigrationJournalIntegrity).
    expect(mine[0].when).toBeGreaterThan(prev.when)
    expect(entries.every((e, i) => i === 0 || e.when > entries[i - 1].when)).toBe(true)
    expect(entries.every((e, i) => e.idx === i)).toBe(true)

    const files = await readdir(MIGRATIONS_DIR)
    expect(files.filter(f => f.startsWith('0136_'))).toEqual([`${TAG}.sql`])
    // Todo entry do journal tem arquivo correspondente (invariante global do drizzle-kit).
    for (const entry of entries.slice(-5)) {
      expect(files.some(f => f === `${entry.tag}.sql`), `arquivo da migration ${entry.tag}`).toBe(true)
    }
  })
})

describe('migration 0136 — schema contra MySQL real (suíte de ambiente)', () => {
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

  it('4. colunas exatas as consultadas pelo PostDeployVerifier (nomes, tipos, nulabilidade)', async () => {
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
              EXTRA AS extra, COLUMN_DEFAULT AS dflt
        FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [database, TABLE],
    )
    expect(rows.map(r => [r.name, r.type, r.nullable])).toEqual([
      ['id', 'bigint unsigned', 'NO'],
      ['subtarefa_id', 'bigint unsigned', 'NO'],
      ['commit_sha', 'varchar(64)', 'NO'],
      ['commit_message', 'text', 'YES'],
      ['files_changed', 'int', 'NO'],
      ['insertions', 'int', 'NO'],
      ['deletions', 'int', 'NO'],
      ['committed_at', 'timestamp', 'NO'],
    ])
    const byName = Object.fromEntries(rows.map(r => [r.name as string, r]))
    expect(String(byName.id.extra)).toContain('auto_increment')
    // Decisão 5 do cabeçalho: contagens NOT NULL com default 0; committed_at default now.
    expect(Number(byName.files_changed.dflt)).toBe(0)
    expect(Number(byName.insertions.dflt)).toBe(0)
    expect(Number(byName.deletions.dflt)).toBe(0)
    expect(String(byName.committed_at.extra)).toContain('DEFAULT_GENERATED')
  })

  it('5. índices: PRIMARY(id) + KEY composto (subtarefa_id, committed_at); sem UNIQUE e sem FK física', async () => {
    const [indexes] = await pool!.query<RowDataPacket[]>(
      `SELECT INDEX_NAME AS name, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS seq
        FROM information_schema.statistics
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      [database, TABLE],
    )
    expect(indexes.map(r => [r.name, r.col, Number(r.seq)])).toEqual([
      ['motor_subtask_commits_subtarefa_committed_idx', 'subtarefa_id', 1],
      ['motor_subtask_commits_subtarefa_committed_idx', 'committed_at', 2],
      ['PRIMARY', 'id', 1],
    ])
    expect(indexes.every(r => Number(r.nonUnique) === 1 || r.name === 'PRIMARY')).toBe(true)

    const [fks] = await pool!.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME AS name FROM information_schema.referential_constraints
        WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, TABLE],
    )
    expect(fks).toHaveLength(0) // decisão 2: referência lógica, sem FK destrutiva
  })

  it('6. idempotência: reexecutar o DDL não erro e não duplica a tabela', async () => {
    for (const statement of await migrationStatements()) {
      await pool!.query(statement) // segunda aplicação: no-op silencioso (IF NOT EXISTS)
    }
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.tables
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, TABLE],
    )
    expect(Number(rows[0].n)).toBe(1)
  })

  it('7. NOT NULL estrutural: omissão de coluna obrigatória e NULL explícito são rejeitados', async () => {
    await expect(
      pool!.query(`INSERT INTO ${TABLE} (commit_sha) VALUES ('abc')`),
    ).rejects.toMatchObject({ code: 'ER_NO_DEFAULT_FOR_FIELD' })
    await expect(
      pool!.query(`INSERT INTO ${TABLE} (subtarefa_id) VALUES (1)`),
    ).rejects.toMatchObject({ code: 'ER_NO_DEFAULT_FOR_FIELD' })
    await expect(
      pool!.query(`INSERT INTO ${TABLE} (subtarefa_id, commit_sha) VALUES (NULL, 'abc')`),
    ).rejects.toMatchObject({ code: 'ER_BAD_NULL_ERROR' })
    await expect(
      pool!.query(`INSERT INTO ${TABLE} (subtarefa_id, commit_sha) VALUES (1, NULL)`),
    ).rejects.toMatchObject({ code: 'ER_BAD_NULL_ERROR' })
  })

  it('8. leitura no formato exato do PostDeployVerifier.buildContext (subtarefa_id IN subquery, ORDER BY committed_at DESC, LIMIT 20)', async () => {
    // Stub mínimo de `subtarefas`/`tarefas` para reproduzir a subquery literal do
    // verificador (o scratch não provisiona as tabelas de planejamento).
    await pool!.query(
      `CREATE TABLE IF NOT EXISTS \`tarefas\` (\`id\` bigint unsigned AUTO_INCREMENT NOT NULL, PRIMARY KEY(\`id\`))
       DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
    )
    await pool!.query(
      `CREATE TABLE IF NOT EXISTS \`subtarefas\` (\`id\` bigint unsigned AUTO_INCREMENT NOT NULL, \`tarefa_id\` bigint unsigned NOT NULL, PRIMARY KEY(\`id\`))
       DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
    )
    const [taskRes] = await pool!.query<RowDataPacket[]>(`INSERT INTO \`tarefas\` () VALUES ()`)
    const [subRes] = await pool!.query<RowDataPacket[]>(
      `INSERT INTO \`subtarefas\` (tarefa_id) VALUES (?)`,
      [taskRes.insertId],
    )
    const subId = subRes.insertId

    // Defaults: linha mínima só com as duas NOT NULL sem default.
    await pool!.query(
      `INSERT INTO ${TABLE} (subtarefa_id, commit_sha) VALUES (?, ?)`,
      [subId, 'f'.repeat(40)],
    )
    await pool!.query(
      `INSERT INTO ${TABLE} (subtarefa_id, commit_sha, commit_message, files_changed, insertions, deletions, committed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [subId, 'a'.repeat(40), 'feat: primeira entrega', 3, 120, 5, '2026-12-14 10:00:00'],
    )
    await pool!.query(
      `INSERT INTO ${TABLE} (subtarefa_id, commit_sha, commit_message, files_changed, insertions, deletions, committed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [subId, 'b'.repeat(40), 'fix: ajuste do gate', 1, 4, 2, '2026-12-14 11:00:00'],
    )

    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT commit_sha, commit_message, files_changed, insertions, deletions
         FROM ${TABLE}
        WHERE subtarefa_id IN (SELECT id FROM \`subtarefas\` WHERE tarefa_id = ?)
        ORDER BY committed_at DESC
        LIMIT 20`,
      [taskRes.insertId],
    )
    // Ordem do verificador: mais recente primeiro (a linha mínima usa now(),
    // posterior aos dois timestamps fixos de 10:00/11:00).
    expect(rows.map(r => r.commit_sha.slice(0, 1))).toEqual(['f', 'b', 'a'])
    const featRow = rows.find(r => r.commit_sha.startsWith('a'))!
    expect(featRow).toMatchObject({ commit_message: 'feat: primeira entrega', files_changed: 3, insertions: 120, deletions: 5 })
    // Linha mínima: defaults 0/0/0 e committed_at não-nulo no banco.
    const [min] = await pool!.query<RowDataPacket[]>(
      `SELECT files_changed, insertions, deletions, committed_at FROM ${TABLE} WHERE commit_sha = ?`,
      ['f'.repeat(40)],
    )
    expect(min[0]).toMatchObject({ files_changed: 0, insertions: 0, deletions: 0 })
    expect(min[0].committed_at).toBeInstanceOf(Date)
  })

  it('9. rollback documentado: DROP TABLE IF EXISTS funciona e é idempotente', async () => {
    await pool!.query(`DROP TABLE IF EXISTS ${TABLE}`)
    await pool!.query(`DROP TABLE IF EXISTS ${TABLE}`) // segunda aplicação: no-op
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.tables
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, TABLE],
    )
    expect(Number(rows[0].n)).toBe(0)
  })
})
