// @vitest-environment node
/**
 * task-p2-1272 (subtarefa 1) — regressão da migration `0126_motor_held_integrations`.
 *
 * SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor
 * (database scratch isolada; falha alto sem MySQL — sem skip silencioso),
 * mesmo padrão de `review-attempts-budget-migration-0123-mysql.test.ts`.
 * A metade estática (arquivo + journal) não depende de ambiente e fica em
 * describe próprio para continuar verificando mesmo se o MySQL estiver fora.
 *
 * O que a migration promete e este teste trava:
 *  - tabela NOVA puramente aditiva (`motor_held_integrations`): fila de
 *    integrações held do dreno com fila de integração;
 *  - idempotência POR TAREFA: UNIQUE(tarefa_id) — a gravação é INSERT IGNORE
 *    e reexecução do mesmo verified não duplica nem sobrescreve;
 *  - FK física para `tarefas(id)` ON DELETE CASCADE (precedente 0029 —
 *    a fila não sobrevive à tarefa); exige stub de `tarefas` no scratch;
 *  - status enum('held','applied','failed') NOT NULL DEFAULT 'held';
 *  - `motor_configuracoes` recebe `motor.deploy.drain.integrationQueue`
 *    via INSERT IGNORE com valor 0 (fail-safe: ausente/ilegível/0 = legado);
 *  - reexecução completa da migration é no-op (IF NOT EXISTS + INSERT IGNORE);
 *  - rollback documentado (DROP TABLE IF EXISTS) funciona e é idempotente.
 */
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

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0126_motor_held_integrations.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
const TABLE = 'motor_held_integrations'
const FLAG = 'motor.deploy.drain.integrationQueue'

const env = resolveMotorMySqlEnv()
let database = ''
let admin: Connection | null = null
let pool: Pool | null = null

async function migrationSql(): Promise<string> {
  return readFile(MIGRATION_FILE, 'utf8')
}

/** Statements na ordem do drizzle-kit (split por breakpoint; comentários removidos). */
async function migrationStatements(): Promise<string[]> {
  const sql = await migrationSql()
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim())
    .filter(block => block.length > 0)
}

describe('migration 0126 — integridade do arquivo e do journal (sem MySQL)', () => {
  it('1. dois statements: CREATE TABLE da fila + INSERT IGNORE da flag; nada destrutivo', async () => {
    const statements = await migrationStatements()
    expect(statements).toHaveLength(2)
    expect(statements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS `motor_held_integrations`/)
    expect(statements[1]).toMatch(/^INSERT IGNORE INTO `motor_configuracoes`/)
    expect(statements[0]).toContain("CONSTRAINT `motor_held_integrations_tarefa_unique` UNIQUE(`tarefa_id`)")
    expect(statements[0]).toMatch(/enum\('held','applied','failed'\)/)
    expect(statements[0]).toContain('DEFAULT \'held\'')
    expect(statements[0]).toContain('REFERENCES `tarefas`(`id`) ON DELETE CASCADE')
    expect(statements[1]).toContain(FLAG)
    // Puramente aditiva (no SQL efetivo): rollback existe apenas como comentário de cabeçalho.
    for (const st of statements) {
      expect(st).toMatch(/^(CREATE|INSERT)\b/i)
      expect(st).not.toMatch(/\b(DROP|ALTER|TRUNCATE|RENAME)\b/i)
      expect(st).not.toMatch(/\bDELETE\s+FROM\b/i)
      expect(st).not.toMatch(/\bUPDATE\s+\w+\s+SET\b/i)
    }
    const sql = await migrationSql()
    expect(sql).toMatch(/Rollback \(down\):[\s\S]*DROP TABLE IF EXISTS/i)
  })

  it('2. journal registra 0126_motor_held_integrations uma única vez após o 0125, com idx == posição e when monotônico', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; version: number; when: number }>
    }
    const entries = journal.entries
    const mine = entries.filter(e => e.tag === '0126_motor_held_integrations')
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ idx: entries.indexOf(mine[0]), tag: '0126_motor_held_integrations' })
    // Número livre: 0125 pertencia a capacity_wait_phase_review; nenhum outro arquivo 0126_ existe.
    expect(entries.find(e => e.tag.startsWith('0125_'))?.tag).toBe('0125_capacity_wait_phase_review')
    const files = await readdir(MIGRATIONS_DIR)
    expect(files.filter(f => f.startsWith('0126_'))).toEqual(['0126_motor_held_integrations.sql'])
    // Todo entry do tail do journal tem arquivo correspondente (invariante global do drizzle-kit).
    for (const entry of entries.slice(-5)) {
      expect(files.some(f => f === `${entry.tag}.sql`), `arquivo da migration ${entry.tag}`).toBe(true)
    }
    // `when` monotônico (gate de monotonicidade do motor): o entry novo é o maior.
    const whens = entries.map(e => e.when)
    expect(whens).toEqual([...whens].sort((a, b) => a - b))
  })
})

describe('migration 0126 — schema contra MySQL real (suíte de ambiente)', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    // Pais da FK e da flag (o scratch não provisiona o schema histórico):
    // stub mínimo de `tarefas` (id bigint unsigned PK — mesmo tipo de tarefa_id)
    // e `motor_configuracoes` fiel a 0027 (chave UNIQUE, colunas do INSERT).
    await pool.query(`CREATE TABLE \`tarefas\` (\`id\` bigint unsigned NOT NULL, PRIMARY KEY (\`id\`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
    await pool.query(`CREATE TABLE \`motor_configuracoes\` (
      \`id\` bigint unsigned AUTO_INCREMENT NOT NULL,
      \`chave\` varchar(150) NOT NULL,
      \`tipo\` enum('number','string','boolean') NOT NULL,
      \`valor\` json NOT NULL,
      \`valor_padrao\` json NOT NULL,
      \`regra_validacao\` varchar(500) NOT NULL,
      \`descricao\` text NOT NULL,
      \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
      \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (\`id\`), UNIQUE (\`chave\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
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

  it('4. colunas exatas: nomes, tipos, nulabilidade e defaults', async () => {
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
              COLUMN_DEFAULT AS dflt, EXTRA AS extra
        FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [database, TABLE],
    )
    expect(rows.map(r => [r.name, r.type, r.nullable])).toEqual([
      ['id', 'bigint unsigned', 'NO'],
      ['tarefa_id', 'bigint unsigned', 'NO'],
      ['subtarefa_id', 'bigint unsigned', 'YES'],
      ['integracao_commit', 'varchar(64)', 'NO'],
      ['branch_alvo', 'varchar(255)', 'NO'],
      ['base_commit_esperada', 'varchar(64)', 'NO'],
      ['status', "enum('held','applied','failed')", 'NO'],
      ['motivo', 'text', 'YES'],
      ['aplicada_em', 'timestamp', 'YES'],
      ['created_at', 'timestamp', 'NO'],
      ['updated_at', 'timestamp', 'NO'],
    ])
    const byName = Object.fromEntries(rows.map(r => [r.name as string, r]))
    expect(String(byName.id.extra)).toContain('auto_increment')
    expect(String(byName.status.dflt)).toBe('held')
    expect(String(byName.created_at.extra)).toContain('DEFAULT_GENERATED')
  })

  it('5. índices: PRIMARY(id) + UNIQUE(tarefa_id) + KEY(status); FK física CASCADE para tarefas', async () => {
    const [indexes] = await pool!.query<RowDataPacket[]>(
      `SELECT INDEX_NAME AS name, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique
        FROM information_schema.statistics
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      [database, TABLE],
    )
    // ORDER BY INDEX_NAME: no MySQL 8 deste ambiente a PK nomeada aparece antes
    // de 'PRIMARY' na colação (a consulta física do nome é coberta pelo bloco FK).
    expect(new Set(indexes.map((r: { name: string }) => r.name))).toEqual(new Set([
      'PRIMARY', 'motor_held_integrations_status_idx', 'motor_held_integrations_tarefa_unique',
    ]))
    expect(indexes).toHaveLength(3)
    expect(indexes).toEqual(expect.arrayContaining([
      { name: 'PRIMARY', col: 'id', nonUnique: 0 },
      { name: 'motor_held_integrations_status_idx', col: 'status', nonUnique: 1 },
      { name: 'motor_held_integrations_tarefa_unique', col: 'tarefa_id', nonUnique: 0 },
    ]))

    const [fks] = await pool!.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME AS name, REFERENCED_TABLE_NAME AS ref, DELETE_RULE AS del
        FROM information_schema.referential_constraints
        WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, TABLE],
    )
    expect(fks).toEqual([{ name: 'motor_held_integrations_tarefa_fk', ref: 'tarefas', del: 'CASCADE' }])
  })

  it('6. FK exigida: tarefa inexistente é rejeitada; tarefa existente aceita linha held com default', async () => {
    await expect(pool!.query(
      `INSERT INTO ${TABLE} (tarefa_id, integracao_commit, branch_alvo, base_commit_esperada, motivo)
       VALUES (999999, REPEAT('a',40), 'base-desenvolvimento', REPEAT('b',40), 'x')`,
    )).rejects.toMatchObject({ code: 'ER_NO_REFERENCED_ROW_2' })

    await pool!.query(`INSERT INTO \`tarefas\` (id) VALUES (1201), (1202)`)
    await pool!.query(
      `INSERT INTO ${TABLE} (tarefa_id, subtarefa_id, integracao_commit, branch_alvo, base_commit_esperada, motivo)
       VALUES (1201, 2117, REPEAT('a',40), 'base-desenvolvimento', REPEAT('b',40), 'lock tomado por batch')`,
    )
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT status, aplicada_em FROM ${TABLE} WHERE tarefa_id = 1201`,
    )
    expect(rows[0]).toMatchObject({ status: 'held', aplicada_em: null })
  })

  it('7. idempotência por tarefa: INSERT IGNORE repetido não duplica nem sobrescreve (mesmo status aplicado preservado)', async () => {
    // Segunda escrita da MESMA tarefa (reentrega do verified) → no-op.
    await pool!.query(
      `INSERT IGNORE INTO ${TABLE} (tarefa_id, subtarefa_id, integracao_commit, branch_alvo, base_commit_esperada, status, motivo)
       VALUES (1201, 2117, REPEAT('z',40), 'outra-branch', REPEAT('y',40), 'failed', 'reentrega')`,
    )
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM ${TABLE} WHERE tarefa_id = 1201`,
    )
    expect(Number(rows[0].n)).toBe(1)
    const [kept] = await pool!.query<RowDataPacket[]>(
      `SELECT status, branch_alvo FROM ${TABLE} WHERE tarefa_id = 1201`,
    )
    expect(kept[0]).toMatchObject({ status: 'held', branch_alvo: 'base-desenvolvimento' })
    // UNIQUE físico também sem IGNORE.
    await expect(pool!.query(
      `INSERT INTO ${TABLE} (tarefa_id, integracao_commit, branch_alvo, base_commit_esperada)
       VALUES (1201, REPEAT('c',40), 'base-desenvolvimento', REPEAT('d',40))`,
    )).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' })
  })

  it('8. status fechado: valor fora do enum é rejeitado; applied grava aplicada_em', async () => {
    // MySQL 8 em strict mode rejeita com WARN_DATA_TRUNCATED escalado
    // ("Data truncated for column 'status'"); versões antigas usam
    // ER_INVALID_ENUM_VALUE. Ambos fecham a fronteira do enum.
    await expect(pool!.query(
      `INSERT INTO ${TABLE} (tarefa_id, integracao_commit, branch_alvo, base_commit_esperada, status)
       VALUES (1202, REPEAT('a',40), 'base', REPEAT('b',40), 'queued')`,
    )).rejects.toMatchObject({ code: expect.stringMatching(/^(ER_INVALID_ENUM_VALUE|WARN_DATA_TRUNCATED)$/) })

    await pool!.query(
      `INSERT INTO ${TABLE} (tarefa_id, integracao_commit, branch_alvo, base_commit_esperada)
       VALUES (1202, REPEAT('a',40), 'base', REPEAT('b',40))`,
    )
    await pool!.query(`UPDATE ${TABLE} SET status='applied', aplicada_em=NOW() WHERE tarefa_id=1202`)
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT aplicada_em FROM ${TABLE} WHERE tarefa_id = 1202`,
    )
    expect(rows[0].aplicada_em).toBeInstanceOf(Date)
  })

  it('9. flag versionada fail-safe: linha existe, tipo boolean, valor 0 (desligada) e única', async () => {
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT tipo, valor, valor_padrao FROM motor_configuracoes WHERE chave = ?`, [FLAG],
    )
    expect(rows).toHaveLength(1)
    const valor = typeof rows[0].valor === 'object' ? JSON.stringify(rows[0].valor) : rows[0].valor
    expect(String(valor)).toBe('0')
    expect(rows[0].tipo).toBe('boolean')
    // Reexecução do statement de seed não duplica (INSERT IGNORE + UNIQUE chave).
    const statements = await migrationStatements()
    await pool!.query(statements[1]!)
    const [again] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM motor_configuracoes WHERE chave = ?`, [FLAG],
    )
    expect(Number(again[0].n)).toBe(1)
  })

  it('10. reexecução completa da migration é no-op (IF NOT EXISTS + INSERT IGNORE)', async () => {
    for (const statement of await migrationStatements()) {
      await pool!.query(statement)
    }
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM ${TABLE}`,
    )
    expect(Number(rows[0].n)).toBe(2) // linhas de teste sobrevivem ao re-apply
  })

  it('11. CASCADE: encerrar a tarefa remove o item held órfão', async () => {
    await pool!.query(`DELETE FROM tarefas WHERE id = 1201`)
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM ${TABLE} WHERE tarefa_id = 1201`,
    )
    expect(Number(rows[0].n)).toBe(0)
  })

  it('12. rollback documentado: DROP TABLE IF EXISTS funciona e é idempotente', async () => {
    await pool!.query(`DROP TABLE IF EXISTS \`${TABLE}\``)
    await pool!.query(`DROP TABLE IF EXISTS \`${TABLE}\``)
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.tables WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, TABLE],
    )
    expect(Number(rows[0].n)).toBe(0)
  })
})
