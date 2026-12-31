// @vitest-environment node
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * Tarefa "Revisão da Incongruente" (subtarefa 2476/1) — regressão da migration
 * `0149_tarefas_correcao_origem_e_propagacoes_consistencia`.
 *
 * SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor
 * (database scratch isolada; falha alto sem MySQL — sem skip silencioso),
 * mesmo padrão de `reversoes-registradas-migration-0144-mysql.test.ts` e
 * `postdeploy-lane-migration-0139-mysql.test.ts`. A metade estática (arquivo +
 * journal + watermark) não depende de ambiente e fica em describe próprio.
 *
 * O que a migration promete e este teste trava:
 *  - (a) `tarefas.correcao_origem_tarefa_id` bigint unsigned NULL (linhas
 *    existentes não são afetadas), FK física → tarefas(id) ON DELETE SET NULL
 *    (precedente 0140/depends_on_task_id da 0000), índice dedicado;
 *  - (b) tabela nova `motor_postdeploy_propagacoes_consistencia` com UNIQUE KEY
 *    (origem_task_id, verificacao_batch_id) — idempotência de propagação: o
 *    mesmo par é rejeitado em duplicidade; reexecução do CREATE TABLE é no-op;
 *  - journal registra 0149 exatamente uma vez após 0148, idx==posição, `when`
 *    estritamente crescente e MAIOR que o watermark compartilhado de
 *    __drizzle_migrations (última entrada de motor-v3/drizzle — lição do
 *    bloqueio 5385 / incidente task-p2-989: quando <= watermark o drizzle-kit
 *    PULARIA a migration em silêncio);
 *  - rollback documentado executa limpo (restaura estado pré-migration);
 *  - 2 statements com breakpoints corretos (gate MigrationStatementBreakpoint):
 *    ALTER (coluna + índice + FK no mesmo statement) e CREATE TABLE.
 */

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0149_tarefas_correcao_origem_e_propagacoes_consistencia.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MOTOR_V3_JOURNAL_FILE = fileURLToPath(new URL('../../motor-v3/drizzle/migrations/meta/_journal.json', import.meta.url))
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
const TAG = '0149_tarefas_correcao_origem_e_propagacoes_consistencia'
const PROP_TABLE = 'motor_postdeploy_propagacoes_consistencia'

const env = resolveMotorMySqlEnv()
let database = ''
let admin: Connection | null = null
let pool: Pool | null = null

async function migrationStatements(): Promise<string[]> {
  const sql = await readFile(MIGRATION_FILE, 'utf8')
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim())
    .filter(block => block.length > 0)
}

describe('migration 0149 — arquivo, journal e watermark (sem MySQL)', () => {
  it('1. dois statements separados por breakpoint: ALTER (coluna+índice+FK) → CREATE TABLE', async () => {
    const sql = await readFile(MIGRATION_FILE, 'utf8')
    const statements = await migrationStatements()
    expect(statements).toHaveLength(2)
    expect(sql).toContain('--> statement-breakpoint')
    expect(statements[0]).toMatch(/^ALTER TABLE `tarefas`\s+ADD COLUMN `correcao_origem_tarefa_id` bigint unsigned NULL/)
    expect(statements[0]).toMatch(/ADD INDEX `idx_tarefas_correcao_origem` \(`correcao_origem_tarefa_id`\)/)
    expect(statements[0]).toMatch(/ADD CONSTRAINT `fk_tarefas_correcao_origem` FOREIGN KEY \(`correcao_origem_tarefa_id`\) REFERENCES `tarefas`\(`id`\) ON DELETE SET NULL/)
    expect(statements[1]).toMatch(/^CREATE TABLE IF NOT EXISTS `motor_postdeploy_propagacoes_consistencia`/)
    // Puramente aditiva: nenhum DROP/UPDATE/DELETEStatement destrutivo no SQL efetivo
    // (a cláusula de referência `ON DELETE SET NULL` da FK é aditiva e permitida;
    // o rollback vive em comentário).
    for (const st of statements) {
      expect(st.replace(/ON\s+DELETE\s+SET\s+NULL/gi, '')).not.toMatch(/\bDROP\b|\bUPDATE\b|\bDELETE\b/i)
    }
  })

  it('2. journal registra 0149 uma única vez após 0148, idx==posição e when estritamente crescente', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; version: string; when: number }>
    }
    const entries = journal.entries
    const mine = entries.filter(e => e.tag === TAG)
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ idx: entries.indexOf(mine[0]), tag: TAG })
    const prev = entries[entries.indexOf(mine[0]) - 1]
    expect(prev.tag).toBe('0148_auto_resume_exaustao_modelos')
    expect(mine[0].when).toBeGreaterThan(prev.when)
    expect(entries.every((e, i) => i === 0 || e.when > entries[i - 1].when)).toBe(true)
    expect(entries.every((e, i) => e.idx === i)).toBe(true)

    const files = await readdir(MIGRATIONS_DIR)
    expect(files.filter(f => f.startsWith('0149_'))).toEqual([`${TAG}.sql`])
    for (const entry of entries.slice(-5)) {
      expect(files.some(f => f === `${entry.tag}.sql`), `arquivo da migration ${entry.tag}`).toBe(true)
    }
  })

  it('3. when acima do watermark compartilhado de __drizzle_migrations (lição 5385/989)', async () => {
    // Os dois folders (migrations do projeto e motor-v3/drizzle) compartilham a
    // MESMA tabela __drizzle_migrations no banco do projeto; o drizzle-kit só
    // aplica entradas com when > MAX(created_at). A nova entrada precisa superar
    // o maior when conhecido de qualquer folder que alimenta o mesmo banco.
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as { entries: Array<{ tag: string; when: number }> }
    const motorV3Journal = JSON.parse(await readFile(MOTOR_V3_JOURNAL_FILE, 'utf8')) as { entries: Array<{ tag: string; when: number }> }
    // Generalizado pela migration 0150 (R1 hardening verificacao-pos-deploy):
    // a exigência vale para a entrada MAIS NOVA do folder do projeto (o topo do
    // watermark muda a cada migration nova — lição 5385/989 continua valendo:
    // superar o maior `when` do folder irmão e ser o topo do conjunto conhecido).
    const mine = journal.entries[journal.entries.length - 1]!
    const maxWatermark = Math.max(
      ...journal.entries.map(e => e.when),
      ...motorV3Journal.entries.map(e => e.when),
    )
    // (o próprio entry está incluído no max — ele deve ser o topo do conjunto
    // conhecido do folder do projeto; a exigência real é superar o folder irmão)
    const motorV3Max = Math.max(...motorV3Journal.entries.map(e => e.when))
    expect(mine.when).toBeGreaterThan(motorV3Max)
    expect(mine.when).toBe(maxWatermark)
  })
})

describe('migration 0149 — contra MySQL real (suíte de ambiente)', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    // Estado PRÉ-migration: tarefas vem do MOTOR_SCRATCH_DDL (sem a coluna nova).
    await applyScratchSchema(pool)
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, descricao, external_id)
       VALUES (1, 1, 'Tarefa original', 'origem', 'task-orig'),
              (2, 1, 'Tarefa existente sem correção', 'nao afetada', 'task-antiga')`,
    )
    for (const statement of await migrationStatements()) {
      await pool.query(statement)
    }
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('4. coluna correcao_origem_tarefa_id: bigint unsigned NULL, AFTER depends_on_task_id', async () => {
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, ORDINAL_POSITION AS pos
        FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'tarefas' AND COLUMN_NAME = 'correcao_origem_tarefa_id'`,
      [database],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: 'correcao_origem_tarefa_id', type: 'bigint unsigned', nullable: 'YES' })
    const [deps] = await pool!.query<RowDataPacket[]>(
      `SELECT ORDINAL_POSITION AS pos FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'tarefas' AND COLUMN_NAME = 'depends_on_task_id'`,
      [database],
    )
    expect(Number(rows[0].pos)).toBe(Number(deps[0].pos) + 1)
  })

  it('5. FK física → tarefas(id) ON DELETE SET NULL + índice dedicado', async () => {
    const [fks] = await pool!.query<Array<RowDataPacket & { fkname: string; referenced: string; onDelete: string }>>(
      `SELECT rc.CONSTRAINT_NAME AS fkname, kcu.REFERENCED_TABLE_NAME AS referenced,
              rc.DELETE_RULE AS onDelete
        FROM information_schema.referential_constraints rc
        JOIN information_schema.key_column_usage kcu
          ON kcu.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA AND kcu.CONSTRAINT_NAME = rc.CONSTRAINT_NAME
        WHERE rc.CONSTRAINT_SCHEMA = ? AND rc.CONSTRAINT_NAME = 'fk_tarefas_correcao_origem'`,
      [database],
    )
    expect(fks).toHaveLength(1)
    expect(fks[0]).toMatchObject({ referenced: 'tarefas', onDelete: 'SET NULL' })

    const [idx] = await pool!.query<RowDataPacket[]>(
      `SELECT INDEX_NAME AS name, COLUMN_NAME AS col FROM information_schema.statistics
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'tarefas' AND INDEX_NAME = 'idx_tarefas_correcao_origem'`,
      [database],
    )
    expect(idx.map(r => [r.name, r.col])).toEqual([['idx_tarefas_correcao_origem', 'correcao_origem_tarefa_id']])
  })

  it('6. NULL aceito (linhas existentes não afetadas), FK válida aceita, FK inexistente rejeitada', async () => {
    // Linhas pré-migration permanecem NULL (aceite: tarefas existentes não são afetadas).
    const [existing] = await pool!.query<RowDataPacket[]>(
      `SELECT correcao_origem_tarefa_id AS origem FROM tarefas WHERE id IN (1, 2)`,
      [database],
    )
    expect(existing.map(r => r.origem)).toEqual([null, null])

    // FK válida: tarefa-correção apontando para a original.
    await pool!.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id, correcao_origem_tarefa_id)
       VALUES (3, 1, 'Tarefa corretiva da 1', 'task-fix-1', 1)`,
    )
    await expect(
      pool!.query(
        `INSERT INTO tarefas (id, projeto_id, titulo, external_id, correcao_origem_tarefa_id)
         VALUES (4, 1, 'Correção de tarefa inexistente', 'task-fix-404', 99999)`,
      ),
    ).rejects.toMatchObject({ code: 'ER_NO_REFERENCED_ROW_2' })
  })

  it('7. apagar a tarefa original SET NULL na correção (nunca cascateia a correção)', async () => {
    await pool!.query(`DELETE FROM tarefas WHERE id = 1`)
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT correcao_origem_tarefa_id AS origem FROM tarefas WHERE id = 3`,
      [database],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].origem).toBeNull()
  })

  it('8. tabela de propagação: colunas exatas, InnoDB/utf8mb4_unicode_ci, UNIQUE (origem_task_id, verificacao_batch_id)', async () => {
    const [tables] = await pool!.query<RowDataPacket[]>(
      `SELECT ENGINE, TABLE_COLLATION FROM information_schema.tables WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, PROP_TABLE],
    )
    expect(tables[0]).toMatchObject({ ENGINE: 'InnoDB', TABLE_COLLATION: 'utf8mb4_unicode_ci' })

    const [cols] = await pool!.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable
        FROM information_schema.columns WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [database, PROP_TABLE],
    )
    expect(cols.map(r => [r.name, r.type, r.nullable])).toEqual([
      ['id', 'bigint unsigned', 'NO'],
      ['origem_verification_batch_id', 'varchar(255)', 'NO'],
      ['origem_task_id', 'bigint unsigned', 'NO'],
      ['propagada_por_external_id', 'varchar(64)', 'YES'],
      ['verificacao_batch_id', 'varchar(255)', 'NO'],
      ['created_at', 'datetime', 'NO'],
    ])

    const [indexes] = await pool!.query<RowDataPacket[]>(
      `SELECT INDEX_NAME AS name, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS seq
        FROM information_schema.statistics WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      [database, PROP_TABLE],
    )
    const unique = indexes.filter(r => Number(r.nonUnique) === 0 && r.name !== 'PRIMARY')
    expect(unique.map(r => [r.name, r.col, Number(r.seq)])).toEqual([
      ['uk_propagacao_origem_verif', 'origem_task_id', 1],
      ['uk_propagacao_origem_verif', 'verificacao_batch_id', 2],
    ])
    // Sem FK física (referência lógica — precedente 0119/0136/0144): o registro
    // de propagação sobrevive ao ciclo de vida da tarefa.
    const [fks] = await pool!.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME AS name FROM information_schema.referential_constraints
        WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, PROP_TABLE],
    )
    expect(fks).toHaveLength(0)
  })

  it('9. idempotência: duplicar o par (origem_task_id, verificacao_batch_id) é rejeitado; batch diferente é aceito', async () => {
    await pool!.query(
      `INSERT INTO ${PROP_TABLE} (origem_verification_batch_id, origem_task_id, propagada_por_external_id, verificacao_batch_id)
       VALUES ('deploy-100', 3, 'task-correcao-a', 'verify-200')`,
    )
    await expect(
      pool!.query(
        `INSERT INTO ${PROP_TABLE} (origem_verification_batch_id, origem_task_id, verificacao_batch_id)
         VALUES ('deploy-100-reprocessado', 3, 'verify-200')`,
      ),
    ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' })
    // Mesmo par de tarefas em OUTRO lote de verificação é legítimo.
    await pool!.query(
      `INSERT INTO ${PROP_TABLE} (origem_verification_batch_id, origem_task_id, verificacao_batch_id)
       VALUES ('deploy-101', 3, 'verify-201')`,
    )
    const [rows] = await pool!.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${PROP_TABLE}`)
    expect(Number(rows[0].n)).toBe(2)
  })

  it('10. reexecução do CREATE TABLE é no-op e não duplica dados nem linhas', async () => {
    const statements = await migrationStatements()
    await pool!.query(statements[1]!) // IF NOT EXISTS: segunda aplicação silenciosa
    const [tables] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.tables WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, PROP_TABLE],
    )
    expect(Number(tables[0].n)).toBe(1)
    const [rows] = await pool!.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${PROP_TABLE}`)
    expect(Number(rows[0].n)).toBe(2)
  })

  it('11. rollback documentado executa limpo e restaura o estado pré-migration', async () => {
    await pool!.query(`DROP TABLE IF EXISTS \`${PROP_TABLE}\``)
    await pool!.query(`ALTER TABLE \`tarefas\` DROP FOREIGN KEY \`fk_tarefas_correcao_origem\``)
    await pool!.query(`DROP INDEX \`idx_tarefas_correcao_origem\` ON \`tarefas\``)
    await pool!.query(`ALTER TABLE \`tarefas\` DROP COLUMN \`correcao_origem_tarefa_id\``)

    const [cols] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'tarefas' AND COLUMN_NAME = 'correcao_origem_tarefa_id'`,
      [database],
    )
    expect(Number(cols[0].n)).toBe(0)
    const [tables] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.tables WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, PROP_TABLE],
    )
    expect(Number(tables[0].n)).toBe(0)
    // Tarefas remanescentes intactas após o rollback.
    const [tasks] = await pool!.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM tarefas`)
    expect(Number(tasks[0].n)).toBe(2)
  })
})
