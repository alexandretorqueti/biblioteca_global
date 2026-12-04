// @vitest-environment node
/**
 * GF17 (task-p2-1176, subtarefa 2) — regressão MySQL REAL da migration 0116
 * (`funcionalidades`: colunas de estado do ambiente de testes por funcionalidade).
 *
 * Provas (§7/§9 GF17 do doc canônico, padrão scratch de mysql-regression-support):
 * 1. o ARQUIVO da migration aplica no MySQL sem erro (statement único; o split por
 *    `--> statement-breakpoint` produz exatamente 1 bloco);
 * 2. as 7 colunas novas nascem NULL-able com default NULL, tipos exatos do escopo
 *    (varchar(20)/int/int/varchar(120)/char(40)/timestamp/timestamp) e posição
 *    contígua logo após `ambiente_teste_url` (antes de `created_at`);
 * 3. zero impacto em linhas existentes: `ambiente_teste_url` intocado (mesmo tipo),
 *    toggle `deploy_autorizado` e demais valores preservados, colunas novas NULL;
 * 4. `ambiente_teste_updated_at` NÃO é timestamp auto (sem
 *    DEFAULT_GENERATED/on update): escrever noutro campo não o mexe;
 * 5. coerência schema.ts ↔ migration (drizzle check do projeto): cada coluna nova
 *    existe na tabela drizzle com nome físico e dataType equivalentes, e o journal
 *    registra 0116 com `when` monotônico (gate MigrationJournalIntegrity);
 * 6. o ROLLBACK documentado no cabeçalho do arquivo (extraído DOS COMENTÁRIOS, não
 *    reescrito à mão) reverte sem erro: colunas somem, `funcionalidades` volta ao
 *    estado da 0112 com os dados intactos.
 *
 * Ambiente: database scratch isolada (`motor_v3_scratch<char>`), nunca a base do
 * motor; falha alto (sem skip) quando o MySQL não está disponível.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RowDataPacket } from 'mysql2/promise'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'
import { inspectProjectMigrationJournal } from '../src/migrations/MigrationJournalIntegrity.js'
import { funcionalidades } from '../../schema'

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0116_funcionalidades_ambiente_teste.sql', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))

const env = resolveMotorMySqlEnv()

let database = ''
let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin'] | null = null
let pool: ReturnType<typeof createScratchPool> | null = null

/** Estado da tabela `funcionalidades` IMEDIATAMENTE ANTES da 0116 = 0112
 *  (DDL fiel, sem FKs — nenhuma tabela é referenciada por esta). */
const PRE_MIGRATION_DDL = [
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
    UNIQUE KEY \`uq_projeto_slug\` (\`project_slug\`,\`slug\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

const NEW_COLUMNS = [
  { name: 'ambiente_teste_status', dataType: 'varchar', maxLen: 20 },
  { name: 'ambiente_teste_porta_api', dataType: 'int', maxLen: null },
  { name: 'ambiente_teste_porta_front', dataType: 'int', maxLen: null },
  { name: 'ambiente_teste_compose_project', dataType: 'varchar', maxLen: 120 },
  { name: 'ambiente_teste_commit', dataType: 'char', maxLen: 40 },
  { name: 'ambiente_teste_teardown_apos', dataType: 'timestamp', maxLen: null },
  { name: 'ambiente_teste_updated_at', dataType: 'timestamp', maxLen: null },
] as const

/** Statements da migration na mesma ordem em que o drizzle-kit os envia
 *  (split por `--> statement-breakpoint`; statement único, sem breakpoint final). */
async function migrationStatements(): Promise<string[]> {
  const sql = await readFile(MIGRATION_FILE, 'utf8')
  const statements = sql
    .split('--> statement-breakpoint')
    .map(block => block.trim())
    .filter(block => block.length > 0)
  expect(statements.length, '0116 deve ter exatamente 1 statement (ALTER ADD COLUMN)').toBe(1)
  return statements
}

/** Extrai o ROLLBACK documentado no cabeçalho do arquivo (linhas SQL indentadas
 *  após `-- Rollback (down):`), provando o texto documentado — não uma cópia. */
async function documentedDownStatements(): Promise<string[]> {
  const sql = await readFile(MIGRATION_FILE, 'utf8')
  const lines = sql.split('\n')
  const start = lines.findIndex(line => /^--\s*Rollback \(down\)/.test(line))
  expect(start, 'cabeçalho deve documentar Rollback (down)').toBeGreaterThan(-1)
  const sqlLines: string[] = []
  for (const line of lines.slice(start + 1)) {
    const match = line.match(/^--\s{2,}(.*)$/)
    if (!match) break
    sqlLines.push(match[1])
  }
  const statement = sqlLines.join('\n').trim()
  expect(statement, 'down documentado deve ser um ALTER terminado em ";"').toMatch(/;\s*$/)
  expect(statement).toMatch(/^ALTER TABLE `funcionalidades`\s+DROP COLUMN/)
  return [statement]
}

describe('migration 0116 — funcionalidades: estado do ambiente de testes (GF17)', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    for (const ddl of PRE_MIGRATION_DDL) await pool.query(ddl)
    // Linhas de controle: uma com toggle de autorização GF10 + URL de ambiente
    // preenchida (a existente que NÃO pode ser tocada) e uma crua.
    await pool.query(
      `INSERT INTO funcionalidades (id, project_slug, slug, nome, deploy_autorizado, autorizado_por, ambiente_teste_url)
       VALUES (1, 'gestao-de-tarefas-global', 'gf17-piloto', 'Ambiente de testes', 1, 'alexandre', 'https://teste.example/gf17')`,
    )
    await pool.query(
      `INSERT INTO funcionalidades (id, project_slug, slug, nome)
       VALUES (2, 'biblioteca-global', 'sem-ambiente', 'Sem ambiente')`,
    )
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('1+2. migration aplica sem erro; 7 colunas NULL-able default NULL com tipos e posição do escopo', async () => {
    expect(pool).toBeTruthy()
    for (const statement of await migrationStatements()) {
      await pool!.query(statement)
    }

    const [cols] = await pool!.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME AS name, ORDINAL_POSITION AS pos, IS_NULLABLE AS nullable,
              COLUMN_DEFAULT AS defaultVal, DATA_TYPE AS dataType, CHARACTER_MAXIMUM_LENGTH AS maxLen, EXTRA AS extra
         FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'funcionalidades'
        ORDER BY ORDINAL_POSITION`,
      [database],
    )
    const byName = new Map(cols.map(row => [row.name as string, row]))

    // Estado pré-0116 preservado: ambiente_teste_url continua varchar(300) NULL.
    const urlCol = byName.get('ambiente_teste_url')
    expect(urlCol, 'ambiente_teste_url não pode ter sido alterada').toMatchObject({
      nullable: 'YES', dataType: 'varchar', maxLen: 300,
    })

    for (const expected of NEW_COLUMNS) {
      const col = byName.get(expected.name)
      expect(col, `coluna ${expected.name} deve existir`).toBeTruthy()
      expect(col!.nullable, `${expected.name} deve ser NULL-able`).toBe('YES')
      expect(col!.defaultVal, `${expected.name} deve ter default NULL`).toBeNull()
      expect(col!.dataType, `${expected.name} tipo`).toBe(expected.dataType)
      expect(col!.maxLen, `${expected.name} comprimento`).toBe(expected.maxLen)
    }

    // Posição contígua: logo após ambiente_teste_url, antes de created_at.
    const urlPos = Number(byName.get('ambiente_teste_url')!.pos)
    NEW_COLUMNS.forEach((expected, index) => {
      expect(Number(byName.get(expected.name)!.pos), `${expected.name} posição`).toBe(urlPos + 1 + index)
    })
    expect(Number(byName.get('created_at')!.pos)).toBe(urlPos + NEW_COLUMNS.length + 1)
  })

  it('3. zero impacto em linhas existentes (deploy_autorizado/GF10 e dados preservados)', async () => {
    expect(pool).toBeTruthy()
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT id, deploy_autorizado, autorizado_por, ambiente_teste_url, ambiente_teste_status,
              ambiente_teste_porta_api, ambiente_teste_porta_front, ambiente_teste_compose_project,
              ambiente_teste_commit, ambiente_teste_teardown_apos, ambiente_teste_updated_at
         FROM funcionalidades ORDER BY id`,
    )
    expect(rows.length).toBe(2)
    expect(rows[0]).toMatchObject({
      id: 1,
      deploy_autorizado: 1,
      autorizado_por: 'alexandre',
      ambiente_teste_url: 'https://teste.example/gf17',
    })
    for (const expected of NEW_COLUMNS) {
      expect(rows[0][expected.name], `linha 1 ${expected.name}`).toBeNull()
      expect(rows[1][expected.name], `linha 2 ${expected.name}`).toBeNull()
    }
  })

  it('4. ambiente_teste_updated_at não é timestamp auto (sem DEFAULT_GENERATED/on update)', async () => {
    expect(pool).toBeTruthy()
    const [cols] = await pool!.query<RowDataPacket[]>(
      `SELECT EXTRA AS extra FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'funcionalidades' AND COLUMN_NAME = 'ambiente_teste_updated_at'`,
      [database],
    )
    expect(String(cols[0]?.extra)).not.toMatch(/DEFAULT_GENERATED|on update/i)

    // Escrever noutro campo NÃO toca em ambiente_teste_updated_at.
    await pool!.query(`UPDATE funcionalidades SET ambiente_teste_status = 'subindo' WHERE id = 2`)
    await pool!.query(`UPDATE funcionalidades SET nome = 'Sem ambiente (renomeada)' WHERE id = 2`)
    const [row] = await pool!.query<RowDataPacket[]>(
      `SELECT ambiente_teste_status AS status, ambiente_teste_updated_at AS upd FROM funcionalidades WHERE id = 2`,
    )
    expect(row[0]?.status).toBe('subindo')
    expect(row[0]?.upd).toBeNull()
  })

  it('5. coerência schema.ts ↔ migration e journal (drizzle check do projeto)', async () => {
    // 5a. cada coluna nova existe na tabela drizzle com nome físico e tipo equivalentes.
    const table = funcionalidades as unknown as Record<string, { name: string; dataType: string } | undefined>
    const expectedDrizzle: Array<[string, string, string]> = [
      ['ambienteTesteStatus', 'ambiente_teste_status', 'string'],
      ['ambienteTestePortaApi', 'ambiente_teste_porta_api', 'number'],
      ['ambienteTestePortaFront', 'ambiente_teste_porta_front', 'number'],
      ['ambienteTesteComposeProject', 'ambiente_teste_compose_project', 'string'],
      ['ambienteTesteCommit', 'ambiente_teste_commit', 'string'],
      ['ambienteTesteTeardownApos', 'ambiente_teste_teardown_apos', 'date'],
      ['ambienteTesteUpdatedAt', 'ambiente_teste_updated_at', 'date'],
    ]
    for (const [prop, physical, dataType] of expectedDrizzle) {
      const column = table[prop]
      expect(column, `schema.ts: funcionalidades.${prop}`).toBeTruthy()
      expect(column!.name, `schema.ts: ${prop} → coluna física`).toBe(physical)
      expect(column!.dataType, `schema.ts: ${prop} dataType`).toBe(dataType)
    }

    // 5b. gate de journal do projeto: 0116 registrado com tag exata e when monotônico.
    const inspection = await inspectProjectMigrationJournal(REPO_ROOT, 'gerenteagentes')
    expect(inspection.issue ?? 'ok', `journal: ${inspection.issue}`).toBe('ok')
    expect(inspection.orphaned).toEqual([])
    expect(inspection.monotonicityViolations).toEqual([])
    const journalPath = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as { entries: Array<{ tag: string; when: number }> }
    expect(journal.entries.map(entry => entry.tag)).toContain('0116_funcionalidades_ambiente_teste')
  })

  it('6. rollback documentado no cabeçalho reverte sem erro (remove só as colunas novas)', async () => {
    expect(pool).toBeTruthy()
    for (const statement of await documentedDownStatements()) {
      await pool!.query(statement)
    }
    const [cols] = await pool!.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME AS name FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'funcionalidades'
          AND COLUMN_NAME IN ('ambiente_teste_status','ambiente_teste_porta_api','ambiente_teste_porta_front',
                              'ambiente_teste_compose_project','ambiente_teste_commit',
                              'ambiente_teste_teardown_apos','ambiente_teste_updated_at')`,
      [database],
    )
    expect(cols.length, 'todas as 7 colunas devem sumir no down').toBe(0)

    // Tabela volta ao estado 0112 com os dados intactos.
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT id, deploy_autorizado, ambiente_teste_url FROM funcionalidades ORDER BY id`,
    )
    expect(rows.length).toBe(2)
    expect(rows[0]).toMatchObject({ id: 1, deploy_autorizado: 1, ambiente_teste_url: 'https://teste.example/gf17' })
    const [urlCol] = await pool!.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME AS name FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'funcionalidades' AND COLUMN_NAME = 'ambiente_teste_url'`,
      [database],
    )
    expect(urlCol.length, 'ambiente_teste_url permanece').toBe(1)
  })
})
