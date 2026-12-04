// @vitest-environment node
/**
 * GF12 (task-p2-1171, subtarefa 1) — regressão MySQL REAL da migration 0115
 * (`bloqueios.tarefa_id` nullable + índice de bloqueios ativos por funcionalidade).
 *
 * Provas (§8.2 do doc canônico, padrão scratch de mysql-regression-support):
 * 1. controle negativo: ANTES da migration, INSERT de bloqueio com `tarefa_id`
 *    NULL é rejeitado (ER_BAD_NULL_ERROR) — o teste falha alto se a migration
 *    perder o MODIFY;
 * 2. o ARQUIVO da migration aplica no MySQL sem erro (statements separados por
 *    `--> statement-breakpoint`, incluindo o breakpoint final ausente) e a FK
 *    física `bloqueios_tarefa_id_tarefas_id_fk` permanece válida com NULL;
 * 3. depois da migration: INSERT com `tarefa_id` NULL + `funcionalidade_id`
 *    preenchido é aceito;
 * 4. linhas NULL NÃO aparecem em consultas por tarefa (igualdade estrita
 *    `b.tarefa_id = ?` e o NOT EXISTS do `evaluateDrain`);
 * 5. o índice `bloqueios_funcionalidade_active_idx` (funcionalidade_id,
 *    resolved_at) fica visível no plano de leitura por funcionalidade ativa;
 * 6. o ROLLBACK documentado no cabeçalho do arquivo reverte sem erro — inclusive
 *    a armadilha real descoberta na base do motor: ao criar o índice composto, o
 *    InnoDB absorve/remove o índice interno da FK `fk_bloqueios_funcionalidade`
 *    (0112) por redundância de prefixo, e o DROP direto do composto falha 1553
 *    ("needed in a foreign key constraint"). A ordem documentada (recriar o
 *    índice simples da FK → DROP do composto → MODIFY NOT NULL) é provada aqui.
 *
 * Ambiente: database scratch isolada (`motor_v3_scratch<char>`), nunca a base
 * do motor; falha alto (sem skip) quando o MySQL não está disponível.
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

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0115_bloqueios_tarefa_nullable_gf12.sql', import.meta.url))

const env = resolveMotorMySqlEnv()

let database = ''
let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin'] | null = null
let pool: ReturnType<typeof createScratchPool> | null = null

/** DDL pré-0115 fiel ao estado da base do motor: tarefa_id NOT NULL com a FK
 *  física (a prova exige a FK presente — é ela que "continua válida para NULL")
 *  e a FK de funcionalidade da GF1 (0112) — é ela que absorve o índice composto
 *  no rollback. A FK de subtarefa segue omitida (mesma redução do
 *  MOTOR_SCRATCH_DDL). */
const PRE_MIGRATION_DDL = [
  `CREATE TABLE \`tarefas\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`titulo\` varchar(200) NOT NULL,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`funcionalidades\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`slug\` varchar(120) NOT NULL,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`bloqueios\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`subtarefa_id\` bigint unsigned DEFAULT NULL,
    \`funcionalidade_id\` bigint unsigned DEFAULT NULL,
    \`block_reason\` text,
    \`block_command\` text,
    \`block_exit_code\` int DEFAULT NULL,
    \`block_excerpt\` text,
    \`blocked_at\` timestamp NULL DEFAULT NULL,
    \`resolved_at\` timestamp NULL DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`bloqueios_subtarefa_id_subtarefas_id_fk\` (\`subtarefa_id\`),
    KEY \`bloqueios_active_task_idx\` (\`tarefa_id\`,\`resolved_at\`),
    CONSTRAINT \`bloqueios_tarefa_id_tarefas_id_fk\` FOREIGN KEY (\`tarefa_id\`) REFERENCES \`tarefas\` (\`id\`) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // GF1 (0112) real: FK adicionada via ALTER — o MySQL cria o índice interno
  // homônimo, que é o que o InnoDB absorve quando o composto da 0115 aparece.
  `ALTER TABLE \`bloqueios\`
    ADD CONSTRAINT \`fk_bloqueios_funcionalidade\` FOREIGN KEY (\`funcionalidade_id\`) REFERENCES \`funcionalidades\` (\`id\`) ON DELETE SET NULL`,
]

/** Statements da migration na mesma ordem em que o drizzle-kit os envia
 *  (split por `--> statement-breakpoint`; o arquivo não termina com breakpoint). */
async function migrationStatements(): Promise<string[]> {
  const sql = await readFile(MIGRATION_FILE, 'utf8')
  const statements = sql
    .split('--> statement-breakpoint')
    .map(block => block.trim())
    .filter(block => block.length > 0)
  expect(statements.length, '0115 deve ter exatamente 2 statements (MODIFY + CREATE INDEX)').toBe(2)
  return statements
}

describe('migration 0115 — bloqueios.tarefa_id nullable + índice ativo por funcionalidade (GF12)', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    for (const ddl of PRE_MIGRATION_DDL) await pool.query(ddl)
    await pool.query(`INSERT INTO tarefas (id, titulo) VALUES (1, 'tarefa com bloqueio'), (2, 'tarefa sem bloqueio')`)
    await pool.query(`INSERT INTO funcionalidades (id, slug) VALUES (77, 'gf12-piloto')`)
    await pool.query(
      `INSERT INTO bloqueios (tarefa_id, block_reason, blocked_at) VALUES (1, 'deploy_failed', NOW())`,
    )
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('1. antes da migration, tarefa_id NULL é rejeitado (controle negativo)', async () => {
    expect(pool).toBeTruthy()
    await expect(
      pool!.query(
        `INSERT INTO bloqueios (tarefa_id, funcionalidade_id, block_reason, blocked_at)
         VALUES (NULL, 77, 'feature_deploy_failed_code', NOW())`,
      ),
    ).rejects.toMatchObject({ code: 'ER_BAD_NULL_ERROR' })
  })

  it('2+3. migration aplica sem erro e INSERT de bloqueio de funcionalidade (tarefa_id NULL) é aceito', async () => {
    expect(pool).toBeTruthy()
    for (const statement of await migrationStatements()) {
      await pool!.query(statement)
    }

    const [cols] = await pool!.query<RowDataPacket[]>(
      `SELECT IS_NULLABLE AS nullable FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'bloqueios' AND COLUMN_NAME = 'tarefa_id'`,
      [database],
    )
    expect(cols[0]?.nullable).toBe('YES')

    // A FK física permanece registrada após o MODIFY.
    const [fks] = await pool!.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME AS name FROM information_schema.table_constraints
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'bloqueios' AND CONSTRAINT_TYPE = 'FOREIGN KEY'
        ORDER BY CONSTRAINT_NAME`,
      [database],
    )
    expect(fks.map(row => row.name)).toEqual(
      expect.arrayContaining(['bloqueios_tarefa_id_tarefas_id_fk', 'fk_bloqueios_funcionalidade']),
    )

    await pool!.query(
      `INSERT INTO bloqueios (tarefa_id, funcionalidade_id, block_reason, blocked_at)
       VALUES (NULL, 77, 'feature_deploy_failed_code', NOW())`,
    )
    const [count] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS c FROM bloqueios WHERE funcionalidade_id = 77 AND tarefa_id IS NULL`,
    )
    expect(Number(count[0]?.c)).toBe(1)
  })

  it('4. linha NULL não aparece em consultas por tarefa_id (igualdade estrita e NOT EXISTS do evaluateDrain)', async () => {
    expect(pool).toBeTruthy()
    const [byTask] = await pool!.query<RowDataPacket[]>(
      `SELECT id FROM bloqueios WHERE tarefa_id = 1`,
    )
    // Só o bloqueio original da tarefa 1; o bloqueio do bloco (NULL) não aparece.
    expect(byTask.length).toBe(1)

    // NOT EXISTS do DeployDrainPolicy para uma tarefa SEM bloqueio próprio: o
    // bloqueio de funcionalidade ativo NÃO a bloqueia.
    const [drain] = await pool!.query<RowDataPacket[]>(
      `SELECT NOT EXISTS(
         SELECT 1 FROM bloqueios b
          WHERE b.tarefa_id = 2 AND b.resolved_at IS NULL
       ) AS drain_ok`,
    )
    expect(Number(drain[0]?.drain_ok)).toBe(1)

    // Leituras por igualdade `b.tarefa_id = ?` nunca devolvem linhas NULL.
    const [eq] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS c FROM bloqueios b WHERE b.tarefa_id = ?`,
      [1],
    )
    expect(Number(eq[0]?.c)).toBe(1)
  })

  it('5. índice bloqueios_funcionalidade_active_idx existe e é usado por leitura ativa do bloco', async () => {
    expect(pool).toBeTruthy()
    const [idx] = await pool!.query<RowDataPacket[]>(
      `SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col
         FROM information_schema.statistics
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'bloqueios' AND INDEX_NAME = 'bloqueios_funcionalidade_active_idx'
        ORDER BY SEQ_IN_INDEX`,
      [database],
    )
    expect(idx.map(row => row.col)).toEqual(['funcionalidade_id', 'resolved_at'])

    const [planned] = await pool!.query<RowDataPacket[]>(
      `EXPLAIN SELECT id FROM bloqueios WHERE funcionalidade_id = 77 AND resolved_at IS NULL`,
    )
    const used = planned.some(row => row.key === 'bloqueios_funcionalidade_active_idx')
    expect(used, `plano deveria usar o índice novo; keys=${planned.map(r => r.key).join(',')}`).toBe(true)
  })

  it('6. rollback documentado reverte sem erro (ordem correta — armadilha 1553 provada)', async () => {
    expect(pool).toBeTruthy()
    // Pré-requisito do MODIFY down (documentado no cabeçalho do arquivo):
    // expurgar as linhas de bloqueio de funcionalidade.
    await pool!.query(`DELETE FROM bloqueios WHERE tarefa_id IS NULL`)

    // Armadilha descoberta na base do motor: ao criar o composto, o InnoDB
    // removeu o índice interno da FK `fk_bloqueios_funcionalidade` por
    // redundância de prefixo — o DROP direto do composto falha 1553.
    let dropDirectErr: unknown = null
    try {
      await pool!.query(`DROP INDEX \`bloqueios_funcionalidade_active_idx\` ON \`bloqueios\``)
    } catch (error) {
      dropDirectErr = error
    }
    const err = dropDirectErr as { errno?: number; message?: string } | null
    expect(err?.errno, 'DROP direto do composto deveria falhar com 1553 (FK absorveu o índice)').toBe(1553)
    expect(String(err?.message)).toMatch(/needed in a foreign key constraint/i)

    // Ordem documentada no cabeçalho: recriar o índice simples da FK → DROP do
    // composto → MODIFY NOT NULL.
    await pool!.query(`ALTER TABLE \`bloqueios\` ADD INDEX \`fk_bloqueios_funcionalidade\` (\`funcionalidade_id\`)`)
    await pool!.query(`DROP INDEX \`bloqueios_funcionalidade_active_idx\` ON \`bloqueios\``)
    await pool!.query(`ALTER TABLE \`bloqueios\` MODIFY \`tarefa_id\` bigint unsigned NOT NULL`)

    const [cols] = await pool!.query<RowDataPacket[]>(
      `SELECT IS_NULLABLE AS nullable FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'bloqueios' AND COLUMN_NAME = 'tarefa_id'`,
      [database],
    )
    expect(cols[0]?.nullable).toBe('NO')
    const [idx] = await pool!.query<RowDataPacket[]>(
      `SELECT INDEX_NAME AS name FROM information_schema.statistics
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'bloqueios' AND INDEX_NAME = 'bloqueios_funcionalidade_active_idx'`,
      [database],
    )
    expect(idx.length).toBe(0)

    // Controle: após o rollback, NULL volta a ser rejeitado.
    await expect(
      pool!.query(
        `INSERT INTO bloqueios (tarefa_id, funcionalidade_id, block_reason) VALUES (NULL, 77, 'x')`,
      ),
    ).rejects.toMatchObject({ code: 'ER_BAD_NULL_ERROR' })
  })
})
