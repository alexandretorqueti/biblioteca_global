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
 * Tarefa "Monitor pos-deploy: fila propria, fora dos limites de modelo e
 * nunca trava deploy" (subtarefa 2202, 2026-12-15) — regressão da migration
 * `0139_postdeploy_lane`.
 *
 * SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor
 * (database scratch isolada; falha alto sem MySQL — sem skip silencioso),
 * mesmo padrão de `postdeploy-done-protocol-migration-0137-mysql.test.ts`.
 * A metade estática (arquivo + journal) não depende de ambiente e fica em
 * describe próprio para continuar verificando mesmo se o MySQL estiver fora.
 *
 * O que a migration promete e este teste trava:
 *  - (a) ENUM de `project_model_selection.tipo` ganha 'POSTDEPLOY' ao FIM
 *    (aditivo: DEV/ANALYST/MONITOR preservados na mesma ordem);
 *  - (b) `projeto_motor_config.postdeploy_timeout_ms` bigint NULL-ável
 *    (NULL = default do Motor);
 *  - `global_model_selection.tipo` PERMANECE com exatamente 3 tipos
 *    ('DEV','ANALYST','MONITOR') — a configuração global não conhece
 *    POSTDEPLOY e a propagação saveGlobalModelSelection (DELETE/INSERT dos 3
 *    tipos) não toca linhas POSTDEPLOY;
 *  - RETROCOMPATIBILIDADE: projeto existente sem nenhuma linha POSTDEPLOY
 *    sobrevive à migration (nenhuma linha nova é exigida/criada);
 *  - IDEMPOTÊNCIA: re-execução é no-op (MODIFY com o mesmo enum é aceito pelo
 *    MySQL; ADD COLUMN é guardado por information_schema — padrão 0013);
 *  - journal registra 0139 exatamente uma vez após 0138, idx==posição e when
 *    estritamente crescente;
 *  - rollback documentado no cabeçalho (DROP COLUMN + enum shrink) restaura o
 *    estado pré-migration.
 */

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0139_postdeploy_lane.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
const TAG = '0139_postdeploy_lane'

/** DDL das duas tabelas tocadas (derivado de 0066/0067/0010/0073/0104; FKs
 *  removidas — mesma redução documentada do scratch padrão). Espelha o estado
 *  PÓS-0138 (ENUM global de 3 tipos, config sem postdeploy_timeout_ms). */
const PRE_MIGRATION_DDL: readonly string[] = [
  `CREATE TABLE \`project_model_selection\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`project_slug\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`tipo\` enum('DEV','ANALYST','MONITOR') COLLATE utf8mb4_unicode_ci NOT NULL,
    \`ordem\` int NOT NULL,
    \`provider\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`model\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`enabled\` boolean NOT NULL DEFAULT true,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`project_model_selection_project_tipo_ordem_unique\` (\`project_slug\`, \`tipo\`, \`ordem\`),
    KEY \`project_model_selection_project_tipo_idx\` (\`project_slug\`, \`tipo\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`global_model_selection\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tipo\` enum('DEV','ANALYST','MONITOR') NOT NULL,
    \`ordem\` int NOT NULL,
    \`provider\` varchar(100) NOT NULL,
    \`model\` varchar(200) NOT NULL,
    \`enabled\` boolean NOT NULL DEFAULT true,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`global_model_selection_tipo_ordem_unique\` (\`tipo\`, \`ordem\`),
    KEY \`global_model_selection_tipo_enabled_idx\` (\`tipo\`, \`enabled\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`projeto_motor_config\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`projeto_id\` bigint unsigned NOT NULL,
    \`repo_path\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`branch_trabalho\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`build_command\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`unit_test_command\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`unit_test_exclude\` json DEFAULT NULL,
    \`default_max_rework\` int NOT NULL DEFAULT '3',
    \`default_hard_timeout_ms\` bigint NOT NULL DEFAULT '3600000',
    \`deploy_script\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`deploy_host_root\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`project_layout\` enum('monorepo','standalone') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'monorepo',
    \`repo_path_host\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`git_remote\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`deploy_kind\` enum('blue-green-api','script','container-rebuild','manual') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'blue-green-api',
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`projeto_motor_config_projeto_id_unique\` (\`projeto_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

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

async function applyMigration(): Promise<void> {
  for (const st of await migrationStatements()) {
    await pool!.query(st)
  }
}

async function q<T extends RowDataPacket[]>(sql: string, params?: unknown[]): Promise<T> {
  const [rows] = await pool!.query<T>(sql, params)
  return rows
}

async function enumValues(table: string, column: string): Promise<string[]> {
  const rows = await q<RowDataPacket[]>(
    `SELECT COLUMN_TYPE FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = SCHEMA() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column],
  )
  const match = String(rows[0]!.COLUMN_TYPE).match(/^enum\((.*)\)$/i)
  expect(match, `COLUMN_TYPE de ${table}.${column}`).not.toBeNull()
  return (match![1] as string).split(',').map(v => v.trim().replace(/^'|'$/g, ''))
}

/** Seed "produção atual": projeto sem NENHUMA linha POSTDEPLOY. */
async function seedProjetosSemPostdeploy(): Promise<void> {
  await pool!.query(
    `INSERT INTO \`project_model_selection\` (\`project_slug\`, \`tipo\`, \`ordem\`, \`provider\`, \`model\`, \`enabled\`) VALUES
      ('biblioteca-global', 'DEV', 1, 'alibaba', 'qwen3.8-flash', true),
      ('biblioteca-global', 'ANALYST', 1, 'alibaba', 'qwen3.8-flash', true),
      ('biblioteca-global', 'MONITOR', 1, 'vllm', 'qwen4-35b-a3b', true),
      ('openclaw-console', 'DEV', 1, 'alibaba', 'qwen3.8-flash', true)`,
  )
  await pool!.query(
    `INSERT INTO \`global_model_selection\` (\`tipo\`, \`ordem\`, \`provider\`, \`model\`, \`enabled\`) VALUES
      ('DEV', 1, 'alibaba', 'qwen3.8-flash', true),
      ('ANALYST', 1, 'alibaba', 'qwen3.8-flash', true),
      ('MONITOR', 1, 'vllm', 'qwen4-35b-a3b', true)`,
  )
  await pool!.query(
    `INSERT INTO \`projeto_motor_config\` (\`projeto_id\`, \`repo_path\`, \`branch_trabalho\`, \`build_command\`, \`unit_test_command\`)
     VALUES (1, '/data/workspace/x', 'base-desenvolvimento', 'npm run build', 'npm run test')`,
  )
}

// ───────────────────────────── metade estática (sem MySQL) ─────────────────────────────

describe(`migration 0139 — integridade do arquivo e do journal (sem MySQL)`, () => {
  it('1. ENUM aditivo ao fim + ADD COLUMN guardado por information_schema', async () => {
    const statements = await migrationStatements()
    // (a) ALTER MODIFY do ENUM de project_model_selection
    const alterEnum = statements.find(st => /^ALTER TABLE `project_model_selection`/i.test(st))
    expect(alterEnum, 'statement do ENUM de project_model_selection').toBeDefined()
    expect(alterEnum).toMatch(/MODIFY COLUMN `tipo` ENUM\('DEV', 'ANALYST', 'MONITOR', 'POSTDEPLOY'\) NOT NULL/)
    // (b) ADD COLUMN guardado (padrão 0013: PROCEDURE + information_schema)
    const ensureColumn = statements.find(st => /^CREATE PROCEDURE `__bg_ensure_column_0139`/i.test(st))
    expect(ensureColumn, 'procedure de ADD COLUMN idempotente').toBeDefined()
    expect(ensureColumn).toMatch(/information_schema\.columns/)
    const call = statements.find(st => /^CALL `__bg_ensure_column_0139`/i.test(st))
    expect(call, 'CALL da coluna postdeploy_timeout_ms').toBeDefined()
    expect(call).toContain("'projeto_motor_config'")
    expect(call).toContain("'postdeploy_timeout_ms'")
    expect(call).toMatch(/bigint NULL/)
    // Limpeza da procedure no fim.
    const dropProc = statements.find(st => /^DROP PROCEDURE `__bg_ensure_column_0139`/i.test(st))
    expect(dropProc, 'DROP da procedure').toBeDefined()
    // Nada destrutivo fora do ENUM aditivo e da limpeza da própria procedure:
    // sem DROP/TRUNCATE de tabela, sem DELETE de dados, sem enum shrink.
    for (const st of statements) {
      expect(st).not.toMatch(/\bDROP\s+TABLE\b/i)
      expect(st).not.toMatch(/\bTRUNCATE\b/i)
      expect(st).not.toMatch(/\bDELETE\s+FROM\b/i)
    }
  })

  it('2. journal registra 0139 uma única vez após 0138 (idx==posição, when crescente)', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; version: string; when: number }>
    }
    const entries = journal.entries
    const mine = entries.filter(e => e.tag === TAG)
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ idx: entries.indexOf(mine[0]), tag: TAG })
    const prev = entries[entries.indexOf(mine[0]) - 1]
    expect(prev.tag).toBe('0138_postdeploy_verifications_running_status')
    expect(mine[0].when).toBeGreaterThan(prev.when)
    expect(entries.every((e, i) => i === 0 || e.when > entries[i - 1].when)).toBe(true)
    expect(entries.every((e, i) => e.idx === i)).toBe(true)

    const files = await readdir(MIGRATIONS_DIR)
    expect(files.filter(f => f.startsWith('0139_'))).toEqual([`${TAG}.sql`])
    for (const entry of entries.slice(-5)) {
      expect(files.some(f => f === `${entry.tag}.sql`), `arquivo da migration ${entry.tag}`).toBe(true)
    }
  })

  it('3. rollback documentado no cabeçalho restaura o estado pré-migration', async () => {
    const sql = await migrationSql()
    expect(sql).toMatch(/ROLLBACK DOCUMENTADO/i)
    expect(sql).toContain('DROP COLUMN `postdeploy_timeout_ms`')
    expect(sql).toContain("ENUM('DEV','ANALYST','MONITOR')")
  })
})

// ───────────────────────── metade MySQL real (suíte de ambiente) ─────────────────────────

describe(`migration 0139 — lane POSTDEPLOY contra MySQL real (scratch)`, () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    for (const ddl of PRE_MIGRATION_DDL) {
      await pool.query(ddl)
    }
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('4. estado pré-migration: enums de 3 tipos e config sem a coluna nova', async () => {
    expect(await enumValues('project_model_selection', 'tipo')).toEqual(['DEV', 'ANALYST', 'MONITOR'])
    expect(await enumValues('global_model_selection', 'tipo')).toEqual(['DEV', 'ANALYST', 'MONITOR'])
    const cols = await q<RowDataPacket[]>(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = SCHEMA() AND TABLE_NAME = 'projeto_motor_config' AND COLUMN_NAME = 'postdeploy_timeout_ms'`,
    )
    expect(cols).toHaveLength(0)
  })

  it('5. aplica limpo: ENUM ganha POSTDEPLOY ao fim; coluna nova bigint NULL; dados preservados', async () => {
    await seedProjetosSemPostdeploy()
    await applyMigration()

    // (a) ENUM aditivo ao fim — ordem original preservada.
    expect(await enumValues('project_model_selection', 'tipo'))
      .toEqual(['DEV', 'ANALYST', 'MONITOR', 'POSTDEPLOY'])
    // (b) Coluna nova existe, bigint, NULL-ável, sem default (NULL = default do Motor).
    const colunas = await q<RowDataPacket[]>(
      `SELECT DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = SCHEMA() AND TABLE_NAME = 'projeto_motor_config' AND COLUMN_NAME = 'postdeploy_timeout_ms'`,
    )
    expect(colunas).toHaveLength(1)
    expect(String(colunas[0]!.DATA_TYPE)).toBe('bigint')
    expect(String(colunas[0]!.IS_NULLABLE)).toBe('YES')
    expect(colunas[0]!.COLUMN_DEFAULT).toBeNull()

    // Retrocompatibilidade: projeto SEM linha POSTDEPLOY sobrevive intacto.
    const antes = await q<RowDataPacket[]>('SELECT * FROM `project_model_selection` ORDER BY id')
    expect(antes).toHaveLength(4)
    const configs = await q<RowDataPacket[]>('SELECT * FROM `projeto_motor_config` WHERE projeto_id = 1')
    expect(configs[0]!.postdeploy_timeout_ms).toBeNull() // NULL = default do Motor

    // A nova lane aceita linhas POSTDEPLOY (cadeia opcional — inserção não exigida).
    await pool!.query(
      `INSERT INTO \`project_model_selection\` (\`project_slug\`, \`tipo\`, \`ordem\`, \`provider\`, \`model\`, \`enabled\`)
       VALUES ('biblioteca-global', 'POSTDEPLOY', 1, 'vllm-4090', 'qwen4-35b-a3b', true)`,
    )
    const pds = await q<RowDataPacket[]>(
      `SELECT provider, model FROM \`project_model_selection\` WHERE project_slug = 'biblioteca-global' AND tipo = 'POSTDEPLOY'`,
    )
    expect(pds[0]!.provider).toBe('vllm-4090')
  })

  it('6. global_model_selection permanece com exatamente 3 tipos', async () => {
    expect(await enumValues('global_model_selection', 'tipo')).toEqual(['DEV', 'ANALYST', 'MONITOR'])
    // INSERT de POSTDEPLOY no global é REJEITADO (o chão de dados confirma: a
    // configuração global não conhece a lane — propagação saveGlobalModelSelection
    // continua DELETE/INSERT apenas dos 3 tipos).
    await expect(
      pool!.query(
        `INSERT INTO \`global_model_selection\` (\`tipo\`, \`ordem\`, \`provider\`, \`model\`) VALUES ('POSTDEPLOY', 1, 'x', 'y')`,
      ),
    ).rejects.toMatchObject({ code: 'WARN_DATA_TRUNCATED' }) // 'POSTDEPLOY' fora do enum de 3 → truncamento rejeitado (strict mode)
  })

  it('7. re-execução é no-op: enums estáveis, coluna não duplica, dados intactos', async () => {
    const antesSel = await q<RowDataPacket[]>('SELECT * FROM `project_model_selection` ORDER BY id')
    const antesCfg = await q<RowDataPacket[]>('SELECT * FROM `projeto_motor_config` ORDER BY id')

    await applyMigration()
    await applyMigration()

    expect(await enumValues('project_model_selection', 'tipo'))
      .toEqual(['DEV', 'ANALYST', 'MONITOR', 'POSTDEPLOY'])
    expect(await enumValues('global_model_selection', 'tipo')).toEqual(['DEV', 'ANALYST', 'MONITOR'])
    const depoisSel = await q<RowDataPacket[]>('SELECT * FROM `project_model_selection` ORDER BY id')
    const depoisCfg = await q<RowDataPacket[]>('SELECT * FROM `projeto_motor_config` ORDER BY id')
    expect(depoisSel).toEqual(antesSel)
    expect(depoisCfg).toEqual(antesCfg)
    const colunas = await q<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = SCHEMA() AND TABLE_NAME = 'projeto_motor_config' AND COLUMN_NAME = 'postdeploy_timeout_ms'`,
    )
    expect(Number(colunas[0]!.n)).toBe(1)
    // Procedure temporária de limpeza (não sobrevive à migration).
    const procs = await q<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.ROUTINES
        WHERE ROUTINE_SCHEMA = SCHEMA() AND ROUTINE_NAME = '__bg_ensure_column_0139'`,
    )
    expect(Number(procs[0]!.n)).toBe(0)
  })

  it('8. timeout por projeto configurável e legível (bigint, sem default forçado)', async () => {
    await pool!.query('UPDATE `projeto_motor_config` SET postdeploy_timeout_ms = 1800000 WHERE projeto_id = 1')
    const configs = await q<RowDataPacket[]>('SELECT postdeploy_timeout_ms FROM `projeto_motor_config` WHERE projeto_id = 1')
    expect(Number(configs[0]!.postdeploy_timeout_ms)).toBe(1800000)
  })

  it('9. rollback documentado: DROP COLUMN + enum shrink (após remover POSTDEPLOY) restaura o estado', async () => {
    // Rollback só é possível sem linhas POSTDEPLOY (MySQL recusa enum shrink
    // com dados) — exatamente o que o cabeçalho documenta.
    await pool!.query(`DELETE FROM \`project_model_selection\` WHERE tipo = 'POSTDEPLOY'`)
    await pool!.query('ALTER TABLE `projeto_motor_config` DROP COLUMN `postdeploy_timeout_ms`')
    await pool!.query(
      `ALTER TABLE \`project_model_selection\` MODIFY COLUMN \`tipo\` ENUM('DEV','ANALYST','MONITOR') NOT NULL`,
    )
    expect(await enumValues('project_model_selection', 'tipo')).toEqual(['DEV', 'ANALYST', 'MONITOR'])
    const cols = await q<RowDataPacket[]>(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = SCHEMA() AND TABLE_NAME = 'projeto_motor_config' AND COLUMN_NAME = 'postdeploy_timeout_ms'`,
    )
    expect(cols).toHaveLength(0)
    // Dados originais (3 tipos) preservados pelo rollback.
    const sel = await q<RowDataPacket[]>('SELECT * FROM `project_model_selection` ORDER BY id')
    expect(sel).toHaveLength(4)
  })
})
