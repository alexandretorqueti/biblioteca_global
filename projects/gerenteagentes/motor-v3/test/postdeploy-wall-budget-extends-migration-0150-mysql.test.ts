// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * Migration `0150_postdeploy_wall_budget_extends` (R1 — tarefa hardening
 * verificacao-pos-deploy: "parede física não é morte — esperar sessão ativa e
 * evoluindo"): regressão de apply/revert da coluna de contagem
 * `budget_extends` em `motor_postdeploy_verifications`.
 *
 * SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor
 * (database scratch isolada; falha alto sem MySQL — sem skip silencioso),
 * mesmo padrão de `postdeploy-lane-migration-0139-mysql.test.ts`. A metade
 * estática (arquivo + journal) não depende de ambiente.
 *
 * O que a migration promete e este teste trava:
 *  - `budget_extends` int unsigned NOT NULL DEFAULT 0 criada na tabela
 *    (guard information_schema via __bg_ensure_column_0150);
 *  - linha pré-existente sobrevive à migration com budget_extends=0 (a
 *    migration NÃO faz UPDATE/DELETE em nenhuma linha);
 *  - IDEMPOTÊNCIA: re-execução é no-op (ADD COLUMN guardado);
 *  - journal registra 0150 exatamente uma vez, ao FIM, idx==posição e `when`
 *    estritamente crescente;
 *  - rollback documentado no cabeçalho (DROP COLUMN) restaura o estado
 *    pré-migration.
 */

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0150_postdeploy_wall_budget_extends.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const BASE_TABLE_FILE = fileURLToPath(new URL('../../migrations/0082_postdeploy_verifications.sql', import.meta.url))
const TAG = '0150_postdeploy_wall_budget_extends'

function stripSqlComments(chunk: string): string {
  return chunk
    .split('\n')
    .filter(line => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim()
}

/** Statements da migration (breakpoints + comentários removidos), na ordem. */
async function migrationStatements(): Promise<string[]> {
  const raw = await readFile(MIGRATION_FILE, 'utf8')
  return raw
    .split('--> statement-breakpoint')
    .map(stripSqlComments)
    .filter(s => s.length > 0)
}

const env = resolveMotorMySqlEnv()
let scratchDb = ''
let admin: Connection | null = null
let pool: Pool | null = null

beforeAll(async () => {
  const created = await createScratchDatabase(env)
  scratchDb = created.database
  admin = created.admin
  pool = createScratchPool(env, scratchDb)
  // Estado PRÉ-0150: tabela base da 0082 (sem budget_extends) + uma linha
  // existente (sobrevivência do dado atravessando a migration).
  const baseRaw = await readFile(BASE_TABLE_FILE, 'utf8')
  const createTable = baseRaw
    .split('--> statement-breakpoint')
    .map(stripSqlComments)
    .filter(s => s.length > 0 && s.toUpperCase().includes('CREATE TABLE'))
    .join(';\n')
  await pool.query(createTable)
  await pool.query(
    `INSERT INTO motor_postdeploy_verifications (batch_id, status, verdict_json, retry_count)
     VALUES ('batch-pre-0150', 'pending', NULL, 0)`,
  )
})

afterAll(async () => {
  if (pool) await pool.end().catch(() => {})
  if (admin && scratchDb) await dropScratchDatabase(admin, scratchDb).catch(() => {})
})

describe('migration 0150 — estática (arquivo + journal)', () => {
  it('arquivo da migration existe com o helper idempotente __bg_ensure_column_0150', async () => {
    const statements = await migrationStatements()
    expect(statements.length).toBeGreaterThan(0)
    const joined = statements.join('\n')
    expect(joined).toContain('__bg_ensure_column_0150')
    expect(joined).toContain('budget_extends')
    expect(joined.toUpperCase()).toContain('INFORMATION_SCHEMA.COLUMNS')
    // Rollback documentado no cabeçalho (comentário — fora dos statements).
    const raw = await readFile(MIGRATION_FILE, 'utf8')
    expect(raw).toContain('ROLLBACK DOCUMENTADO')
    expect(raw).toContain('DROP COLUMN `budget_extends`')
  })

  it('journal registra 0150 exatamente uma vez, em ordem, idx==posição e when crescente', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as { entries: Array<{ idx: number; tag: string; when: number }> }
    const hits = journal.entries.filter(e => e.tag === TAG)
    expect(hits).toHaveLength(1)
    const position = journal.entries.findIndex(e => e.tag === TAG)
    // Generalizado pela migration 0151 (R5 — subtarefa 4, terminal do limbo):
    // assim como o teste da 0149 foi generalizado quando a 0150 chegou,
    // exigir "ao FIM" aqui quebraria a cada migration nova. A posição relativa
    // continua travada: idx==posição para TODAS as entradas (forEach abaixo) +
    // `when` estritamente crescente sobre a entrada anterior — nenhuma
    // reordenação é possível sem violar uma das duas.
    expect(position).toBeGreaterThan(0)
    expect(hits[0]!.idx).toBe(position)
    const prev = journal.entries[position - 1]
    expect(hits[0]!.when).toBeGreaterThan(prev.when)
    journal.entries.forEach((e, i) => expect(e.idx).toBe(i))
  })
})

describe('migration 0150 — MySQL real (apply/revert)', () => {
  it('apply cria budget_extends (NOT NULL DEFAULT 0) e preserva a linha pré-existente', async () => {
    for (const statement of await migrationStatements()) {
      await pool!.query(statement)
    }
    const [columns] = await pool!.query<Array<{ COLUMN_NAME: string; COLUMN_TYPE: string; IS_NULLABLE: string; COLUMN_DEFAULT: string | null }>>(
      `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
         FROM information_schema.columns
        WHERE table_schema = DATABASE()
          AND table_name = 'motor_postdeploy_verifications'
          AND column_name = 'budget_extends'`,
    )
    expect(columns).toHaveLength(1)
    expect(columns[0]!.COLUMN_TYPE).toBe('int unsigned')
    expect(columns[0]!.IS_NULLABLE).toBe('NO')
    expect(String(columns[0]!.COLUMN_DEFAULT)).toBe('0')

    const [rows] = await pool!.query<Array<{ batch_id: string; budget_extends: number }>>(
      `SELECT batch_id, budget_extends FROM motor_postdeploy_verifications WHERE batch_id = 'batch-pre-0150'`,
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]!.budget_extends).toBe(0)
  })

  it('re-execução é no-op (idempotência do guard information_schema)', async () => {
    for (const statement of await migrationStatements()) {
      await pool!.query(statement)
    }
    const [rows] = await pool!.query<Array<{ budget_extends: number }>>(
      `SELECT budget_extends FROM motor_postdeploy_verifications WHERE batch_id = 'batch-pre-0150'`,
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]!.budget_extends).toBe(0)
  })

  it('rollback documentado (DROP COLUMN) restaura o estado pré-migration', async () => {
    await pool!.query(`ALTER TABLE \`motor_postdeploy_verifications\` DROP COLUMN \`budget_extends\``)
    const [columns] = await pool!.query<Array<{ COLUMN_NAME: string }>>(
      `SELECT COLUMN_NAME FROM information_schema.columns
        WHERE table_schema = DATABASE()
          AND table_name = 'motor_postdeploy_verifications'
          AND column_name = 'budget_extends'`,
    )
    expect(columns).toHaveLength(0)
    // Dado pré-existente intacto após o revert.
    const [rows] = await pool!.query<Array<{ batch_id: string }>>(
      `SELECT batch_id FROM motor_postdeploy_verifications WHERE batch_id = 'batch-pre-0150'`,
    )
    expect(rows).toHaveLength(1)
  })
})
