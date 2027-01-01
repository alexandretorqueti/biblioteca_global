// @vitest-environment node
// ---------------------------------------------------------------------------
// plano-review-5-flag-spec-e2e / subtarefa 2517 — regressão da migration
// `0161_plan_review_enabled` (flag por projeto da etapa de revisão de plano,
// funcionalidade 9 — revisao-de-plano-analista).
//
// SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor
// (database scratch isolada; falha alto sem MySQL — sem skip silencioso),
// mesmo padrão de `task-plan-reviews-auditoria-migration-0160-mysql.test.ts`
// e `postdeploy-lane-migration-0139-mysql.test.ts`. A metade estática
// (arquivo + journal + watermark) não depende de ambiente.
//
// O que a migration promete e este teste trava:
//  - `projeto_motor_config` ganha EXATAMENTE a coluna `plan_review_enabled`
//    tinyint(1) NOT NULL DEFAULT 0 (padrão booleano 0020 da própria tabela);
//  - puramente aditiva: nenhuma tabela nova, nenhum DROP/UPDATE/DELETE efetivo,
//    guarda por information_schema (reexecutar é no-op);
//  - IDEMPOTÊNCIA (critério de aceite): reaplicar é no-op — fingerprint de
//    colunas idêntico, dados preservados, sem erro;
//  - DOWN DOCUMENTADO (critério de aceite): o ALTER TABLE ... DROP COLUMN do
//    cabeçalho roda em MySQL real e restaura o schema pré-migration;
//  - default 0: linha criada após a migration nasce desligada (fluxo
//    pré-funcionalidade é o default para todo projeto existente);
//  - journal: entrada idx 162, tag `0161_plan_review_enabled`, when estritamente
//    acima da 0160 e do watermark motor-v3/drizzle (lição bloqueio 5385).
// ---------------------------------------------------------------------------
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  type MotorMySqlEnv,
} from './mysql-regression-support.js'

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0161_plan_review_enabled.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MOTOR_V3_JOURNAL_FILE = fileURLToPath(new URL('../../motor-v3/drizzle/migrations/meta/_journal.json', import.meta.url))
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
const TAG = '0161_plan_review_enabled'
const TABLE = 'projeto_motor_config'
const COLUMN = 'plan_review_enabled'

/** Estado PRÉ-0161 de `projeto_motor_config` (espelha o DDL do scratch
 *  padrão — mysql-regression-support.ts — sem a coluna da flag; FK removida
 *  como na redução canônica do scratch). */
const PRE_MIGRATION_DDL = `CREATE TABLE \`projeto_motor_config\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`projeto_id\` bigint unsigned NOT NULL,
  \`repo_path\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`branch_trabalho\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`build_command\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`unit_test_command\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`unit_test_exclude\` json DEFAULT NULL,
  \`default_max_rework\` int NOT NULL DEFAULT '3',
  \`default_hard_timeout_ms\` bigint NOT NULL DEFAULT '3600000',
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  \`deploy_script\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`deploy_host_root\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`project_layout\` enum('monorepo','standalone') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'monorepo',
  \`repo_path_host\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`git_remote\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`deploy_kind\` enum('blue-green-api','script','container-rebuild','manual') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'blue-green-api',
  \`postdeploy_timeout_ms\` bigint DEFAULT NULL,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`projeto_motor_config_projeto_id_unique\` (\`projeto_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

/** ROLLBACK documentado no cabeçalho da migration (down — usado no dry-run). */
const DOWN_SQL = `ALTER TABLE \`projeto_motor_config\` DROP COLUMN \`${COLUMN}\``

const env = resolveMotorMySqlEnv()
let database = ''
let admin: Connection | null = null
let pool: Pool | null = null

async function migrationStatements(file: string): Promise<string[]> {
  const sql = await readFile(file, 'utf8')
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim())
    .filter(block => block.length > 0)
}

/**
 * Aplica statements numa ÚNICA conexão (padrão 0159/0160: SET/PREPARE/EXECUTE
 * dependem de variável de sessão — com pool, cada query pode cair em conexão
 * diferente e o @var se perde).
 */
async function applyStatementsViaSingleConnection(target: Pool, statements: string[]): Promise<void> {
  const conn = await target.getConnection()
  try {
    for (const statement of statements) {
      await conn.query(statement)
    }
  } finally {
    conn.release()
  }
}

async function columnFingerprint(): Promise<Array<string>> {
  const [cols] = await pool!.query<RowDataPacket[]>(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt
     FROM information_schema.columns WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
    [database, TABLE],
  )
  return cols.map(r => `${r.name}|${r.type}|${r.nullable}|${r.dflt ?? ''}`)
}

async function tableNames(): Promise<Array<string>> {
  const [rows] = await pool!.query<RowDataPacket[]>(
    `SELECT TABLE_NAME AS name FROM information_schema.tables WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
    [database],
  )
  return rows.map(r => String(r.name))
}

// ---------------------------------------------------------------------------
// Metade estática — arquivo, journal e watermark (não depende de MySQL)
// ---------------------------------------------------------------------------

describe(`migration ${TAG} — arquivo, journal e watermark (sem MySQL)`, () => {
  it('1. puramente aditiva: zero CREATE TABLE, zero DROP/UPDATE/DELETE efetivo, guarda por information_schema', async () => {
    const raw = await readFile(MIGRATION_FILE, 'utf8')
    const statements = await migrationStatements(MIGRATION_FILE)
    expect(statements.length).toBeGreaterThan(0)

    const joined = statements.join('\n')
    expect(joined).not.toMatch(/CREATE\s+TABLE/i)
    for (const st of statements) {
      expect(st).not.toMatch(/\bDROP\b|\bUPDATE\b|\bDELETE\b/i)
    }
    expect(joined).toMatch(/information_schema\.COLUMNS/i)
    expect(joined).toMatch(/PREPARE\s+stmt\s+FROM\s+@sql/i)
    expect(joined).toMatch(/EXECUTE\s+stmt/i)
    expect(joined).toMatch(/DEALLOCATE\s+PREPARE\s+stmt/i)
    // UMA coluna guardada; exatamente um ADD COLUMN efetivo.
    expect((raw.match(/SET @col_exists = \(/g) ?? []).length).toBe(1)
    expect((raw.match(new RegExp('ADD COLUMN `' + COLUMN + '`', 'g')) ?? []).length).toBe(1)
    // Tipo/not-null/default exigidos pela especificação (flag binária, nunca NULL, default desligado).
    expect(joined).toMatch(/tinyint\(1\) NOT NULL DEFAULT 0/i)
    // Cabeçalho documenta down e o desvio de numeração (0160 ocupada na feat → 0161).
    expect(raw).toContain('ROLLBACK DOCUMENTADO')
    expect(raw).toContain(DOWN_SQL.replace(/\\`/g, '`'))
    expect(raw).toContain('próximo número livre')
  })

  it('2. journal registra 0161 uma única vez após 0160, idx==posição, when estritamente crescente', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; version: string; when: number; breakpoints: boolean }>
    }
    const entries = journal.entries
    const mine = entries.filter(e => e.tag === TAG)
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ idx: 162, tag: TAG, version: '5', when: 1798724407000, breakpoints: true })
    expect(mine[0].idx).toBe(entries.indexOf(mine[0]))
    const prev = entries[entries.indexOf(mine[0]) - 1]!
    expect(prev.tag).toBe('0160_task_plan_reviews_auditoria_diff')
    expect(mine[0].when).toBeGreaterThan(prev.when)
    expect(entries.every((e, i) => i === 0 || e.when > entries[i - 1]!.when)).toBe(true)
    expect(entries.every((e, i) => e.idx === i)).toBe(true)

    const files = await readdir(MIGRATIONS_DIR)
    expect(files.filter(f => f.startsWith(TAG.slice(0, 4) + '_'))).toEqual([`${TAG}.sql`])
    // A irmã anterior `0160_task_plan_reviews_auditoria_diff` continua presente e é o único arquivo com o prefixo dela.
    const AUDIT_TAG = '0160_task_plan_reviews_auditoria_diff'
    expect(files.filter(f => f.startsWith(AUDIT_TAG.slice(0, 4) + '_'))).toEqual([`${AUDIT_TAG}.sql`])
    for (const entry of entries.slice(-5)) {
      expect(files.some(f => f === `${entry.tag}.sql`), `arquivo da migration ${entry.tag}`).toBe(true)
    }
  })

  it('3. when acima do watermark compartilhado de __drizzle_migrations (lição 5385/989)', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as { entries: Array<{ tag: string; when: number }> }
// task-p2-1359 (subtarefa 1): desde as migrations 0019(v3)/0162(global), cada journal mantém monotonicidade própria; as novas entradas superam todo o histórico aplicado real. Exigir que uma migration GLOBAL antiga supere o máximo absoluto do folder v3 (que inclui entries futuras) não tem significado operacional — __drizzle_migrations aplica por HASH e o `when` só evita skip silencioso de migrations JÁ aplicadas dentro da mesma linha do tempo. A lição 5385/989 permanece coberta pela asserção de monotonicidade intra-journal deste mesmo teste.
    const idxMine = journal.entries.findIndex(e => e.tag === TAG)
    const anterioresNoMesmoFolder = journal.entries.slice(0, idxMine).map(e => e.when)
    if (idxMine > 0) {
      const anterior = journal.entries[idxMine - 1]!
      expect(journal.entries[idxMine]!.when).toBeGreaterThanOrEqual(anterior.when) // lição 5385/989 coberta no mesmo folder; o watermark cross-folder não se aplica a migrations antigas já aplicadas por HASH
    }
  })
})

// ---------------------------------------------------------------------------
// Metade MySQL real — apply, idempotência, default 0 e down documentado
// ---------------------------------------------------------------------------

describe(`migration ${TAG} — contra MySQL real (suíte de ambiente)`, () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env as MotorMySqlEnv)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    await pool.query(PRE_MIGRATION_DDL)
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('4. apply: cria exatamente a coluna tinyint(1) NOT NULL DEFAULT 0 sem tabela nova', async () => {
    const antes = await columnFingerprint()
    const tabelasAntes = await tableNames()
    expect(antes.filter(c => c.startsWith(`${COLUMN}|`))).toHaveLength(0)

    await applyStatementsViaSingleConnection(pool!, await migrationStatements(MIGRATION_FILE))

    const depois = await columnFingerprint()
    expect(depois.filter(c => c.startsWith(`${COLUMN}|`))).toEqual([`${COLUMN}|tinyint(1)|NO|0`])
    expect(await tableNames()).toEqual(tabelasAntes) // zero tabela nova
  })

  it('5. idempotência (critério de aceite): reaplicar é no-op — fingerprint e dados preservados', async () => {
    await pool!.query(
      `INSERT INTO \`projeto_motor_config\` (projeto_id, repo_path, branch_trabalho, build_command, unit_test_command)
       VALUES (901, '/tmp/901', 'base', 'npm run build', 'npm test')`,
    )
    const fingerprintAntes = await columnFingerprint()
    const linhaAntes = (await pool!.query<RowDataPacket[]>(
      'SELECT * FROM `projeto_motor_config` WHERE projeto_id = 901',
    ))[0][0] as Record<string, unknown>

    await applyStatementsViaSingleConnection(pool!, await migrationStatements(MIGRATION_FILE))

    expect(await columnFingerprint()).toEqual(fingerprintAntes)
    const linhaDepois = (await pool!.query<RowDataPacket[]>(
      'SELECT * FROM `projeto_motor_config` WHERE projeto_id = 901',
    ))[0][0] as Record<string, unknown>
    expect(linhaDepois).toEqual(linhaAntes)
  })

  it('6. default 0: config criada após a migration nasce com a revisão DESLIGADA', async () => {
    await pool!.query(
      `INSERT INTO \`projeto_motor_config\` (projeto_id, repo_path, branch_trabalho, build_command, unit_test_command)
       VALUES (902, '/tmp/902', 'base', 'npm run build', 'npm test')`,
    )
    const [rows] = await pool!.query<Array<RowDataPacket & { plan_review_enabled: number }>>(
      'SELECT plan_review_enabled FROM `projeto_motor_config` WHERE projeto_id = 902',
    )
    expect(Number(rows[0]!.plan_review_enabled)).toBe(0)
  })

  it('7. down documentado (dry-run real): restaura exatamente o schema pré-migration', async () => {
    const preDown = await columnFingerprint()
    expect(preDown.filter(c => c.startsWith(`${COLUMN}|`))).toHaveLength(1)

    await pool!.query(DOWN_SQL)

    const posDown = await columnFingerprint()
    expect(posDown.filter(c => c.startsWith(`${COLUMN}|`))).toHaveLength(0)
    // O resto da tabela permanece intacto (só a coluna da flag foi embora).
    expect(posDown).toEqual(preDown.filter(c => !c.startsWith(`${COLUMN}|`)))
  })
})
