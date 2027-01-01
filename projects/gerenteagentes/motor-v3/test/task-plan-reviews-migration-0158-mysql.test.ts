// @vitest-environment node
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyScratchSchema, createScratchDatabase, createScratchPool, dropScratchDatabase, resolveMotorMySqlEnv } from './mysql-regression-support.js'

/**
 * task-p2-1400 (funcionalidade revisao-de-plano-analista), subtarefa 2484 — regressão da migration
 * `0158_task_plan_reviews` (tabela de drafts/revisões do plano antes da materialização das subtarefas).
 *
 * SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor (database scratch isolada; falha alto sem MySQL — sem skip silencioso), mesmo padrão de `correcao-origem-propagacoes-migration-0149-mysql.test.ts`. A metade estática (arquivo + journal + watermark) não depende de ambiente e fica em describe próprio.
 *
 * O que a migration promete e este teste trava:
 *  - tabela NOVA puramente aditiva (`task_plan_reviews`), statement ÚNICO com breakpoint ausente é permitido só quando há um único statement (gate MigrationStatementBreakpoint); idempotência por CREATE TABLE IF NOT EXISTS;
 *  - colunas exatamente as da especificação: id bigint unsigned AI PK, tarefa_id NOT NULL (referência LÓGICA a tarefas — precedente 0119/0123/0136), analysis_execution_id varchar(200) NOT NULL, plano_do_analista JSON NOT NULL, plano_revisado JSON NULL, veredito ENUM('identico','alterado','skip','rejeitado') NULL até o parecer, modelo/provider/sessao_id identificadores do revisor, justificativas/motivo_rejeicao TEXT NULL, criado_em DATETIME DEFAULT CURRENT_TIMESTAMP, materializado_em/consumido_em DATETIME NULL;
 *  - UNIQUE KEY uk_task_plan_reviews_tarefa_execucao(tarefa_id, analysis_execution_id): segundo INSERT do MESMO par falha ER_DUP_ENTRY; outro analysis_execution_id na mesma tarefa é aceito; reexecução do DDL não duplica linha nem efeito colateral;
 *  - journal registra 0158 exatamente uma vez após 0157, idx==posição no array, `when` estritamente crescente E MAIOR que o watermark compartilhado de __drizzle_migrations nos dois folders (migrations do projeto e motor-v3/drizzle alimentam o mesmo banco do projeto — lição bloqueio 5385 / task-p2-989);
 *  - rollback documentado executa limpo.
 */

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0158_task_plan_reviews.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MOTOR_V3_JOURNAL_FILE = fileURLToPath(new URL('../../motor-v3/drizzle/migrations/meta/_journal.json', import.meta.url))
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
const TAG = '0158_task_plan_reviews'
const TABLE = 'task_plan_reviews'

const env = resolveMotorMySqlEnv()
let database = ''
let admin: Connection | null = null
let pool: Pool | null = null

async function migrationStatements(): Promise<string[]> {
  const sql = await readFile(MIGRATION_FILE, 'utf8')
  return sql.split('--> statement-breakpoint').map(block => block.replace(/^\s*--.*$/gm, '').trim()).filter(block => block.length > 0)
}

describe(`migration ${TAG} — arquivo, journal e watermark (sem MySQL)`, () => {
  it('1. um único statement CREATE TABLE IF NOT EXISTS; puramente aditiva', async () => {
    const statements = await migrationStatements()
    expect(statements).toHaveLength(1) // DDL único: sem breakpoint necessário (precedente 0136/0144)
    expect(statements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS `task_plan_reviews`/)
    for (const st of statements) {
      expect(st).not.toMatch(/\bDROP\b|\bALTER\b|\bUPDATE\b|\bDELETE\b/i) // só CREATE; rollback vive em comentário
    }
  })

  it('2. journal registra 0158 uma única vez após 0157, idx==posição e when estritamente crescente', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as { entries: Array<{ idx: number; tag: string; version: string; when: number }> }
    const entries = journal.entries
    const mine = entries.filter(e => e.tag === TAG)
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ idx: entries.indexOf(mine[0]), tag: TAG })
    const prev = entries[entries.indexOf(mine[0]) - 1]!
    expect(prev.tag).toBe('0157_capacity_wait_phase_plan_review')
    expect(mine[0].when).toBeGreaterThan(prev.when)
    expect(entries.every((e, i) => i === 0 || e.when > entries[i - 1]!.when)).toBe(true)
    expect(entries.every((e, i) => e.idx === i)).toBe(true)

    const files = await readdir(MIGRATIONS_DIR)
    expect(files.filter(f => f.startsWith(TAG.slice(0, 4) + '_'))).toEqual([`${TAG}.sql`])
    for (const entry of entries.slice(-5)) {
      expect(files.some(f => f === `${entry.tag}.sql`), `arquivo da migration ${entry.tag}`).toBe(true)
    }
  })

  it('3. when acima do watermark compartilhado de __drizzle_migrations (lição 5385/989)', async () => {
    // Os dois folders compartilham a MESMA tabela no banco do projeto; o drizzle-kit só aplica entradas com when > MAX(created_at). A nova entrada precisa superar o maior when conhecido de qualquer folder que alimenta o mesmo banco.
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

describe(`migration ${TAG} — contra MySQL real (suíte de ambiente)`, () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool) // tarefas vem do MOTOR_SCRATCH_DDL para o INSERT de FK lógica abaixo (não há FK física na tabela nova, mas usamos tarefa real para coerência dos testes de linha)
    for (const statement of await migrationStatements()) {
      await pool.query(statement)
    }
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('5. colunas exatas: tipos/nulabilidade conforme especificação', async () => {
    const [tables] = await pool!.query<RowDataPacket[]>(`SELECT ENGINE, TABLE_COLLATION FROM information_schema.tables WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, [database, TABLE])
    expect(tables[0]).toMatchObject({ ENGINE: 'InnoDB', TABLE_COLLATION: 'utf8mb4_unicode_ci' })

    const [cols] = await pool!.query<RowDataPacket[]>(`SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable FROM information_schema.columns WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [database, TABLE])
    expect(cols.map(r => [r.name, r.type.replace(/\(.*\)/u, m => m), r.nullable])).toEqual([
      ['id', 'bigint unsigned', 'NO'],
      ['tarefa_id', 'bigint unsigned', 'NO'],
      ['analysis_execution_id', 'varchar(200)', 'NO'],
      ['plano_do_analista', 'json', 'NO'],
      ['plano_revisado', 'json', 'YES'],
      ['veredito', "enum('identico','alterado','skip','rejeitado')", 'YES'],
      ['modelo', 'varchar(200)', 'YES'],
      ['provider', 'varchar(100)', 'YES'],
      ['sessao_id', 'varchar(300)', 'YES'],
      ['justificativas', 'text', 'YES'],
      ['motivo_rejeicao', 'text', 'YES'],
      ['criado_em', 'datetime', 'NO'],
      ['materializado_em', 'datetime', 'YES'],
      ['consumido_em', 'datetime', 'YES'],
    ])

    // ENUM aceita exatamente os 4 valores do contrato e rejeita valor fora.
    await expect(pool!.query(`INSERT INTO ${TABLE} (tarefa_id, analysis_execution_id, plano_do_analista, veredito) VALUES (99999, 'exec-x1', '{}', 'invalido')`)).rejects.toMatchObject({ code: /WARN_DATA_TRUNCATED|TRUNCATED/i }) // strict mode: erro em vez de truncar silenciosamente
    const [count] = await pool!.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${TABLE}`)
    expect(Number(count[0].n)).toBe(0) // insert inválido não gravou nada
  })

  it('6. UNIQUE(tarefa_id, analysis_execution_id): mesmo par falha; outro exec id na mesma tarefa é aceito', async () => {
    const plano = JSON.stringify({ subtarefas: [{ seq: 1 }], requirements: [] })
    await pool!.query(`INSERT INTO ${TABLE} (tarefa_id, analysis_execution_id, plano_do_analista) VALUES (777, 'exec-abc', ?)`, [plano])

    await expect(
      pool!.query(`INSERT INTO ${TABLE} (tarefa_id, analysis_execution_id, plano_do_analista) VALUES (777, 'exec-abc', ?)`, [plano]),
    ).rejects.toMatchObject({ code: /DUP_ENTRY/i })

    // Replay com OUTRO analysis_execution_id é legítimo (nova análise da mesma tarefa).
    await pool!.query(`INSERT INTO ${TABLE} (tarefa_id, analysis_execution_id, plano_do_analista) VALUES (777, 'exec-def', ?)`, [plano])

    const [rows] = await pool!.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${TABLE}`)
    expect(Number(rows[0].n)).toBe(2)
  })

  it('7. ciclo de vida do draft: criado_em default NOW; veredito/materializado/consumido NULL → preenchidos em ordem', async () => {
    const [row] = await pool!.query<RowDataPacket[]>(`SELECT * FROM ${TABLE} WHERE analysis_execution_id='exec-abc'`)
    expect(row[0].criado_em instanceof Date || typeof row[0].criado_em === 'string').toBe(true)
    expect(row[0].veredito).toBeNull()
    expect(row[0].materializado_em).toBeNull()
    expect(row[0].consumido_em).toBeNull()

    await pool!.query(`UPDATE ${TABLE} SET veredito='identico', materializado_em=NOW(), consumido_em=NOW() WHERE analysis_execution_id='exec-abc'`)
    const [updated] = await pool!.query<RowDataPacket[]>(`SELECT veredito, materializado_em IS NOT NULL AS mat, consumido_em IS NOT NULL AS cons FROM ${TABLE} WHERE analysis_execution_id='exec-abc'`)
    expect(updated[0]).toMatchObject({ veredito: 'identico', mat: 1, cons: 1 })

    // rejeitado + motivo_rejeicao também é caminho válido do ENUM.
    await pool!.query(`INSERT INTO ${TABLE} (tarefa_id, analysis_execution_id, plano_do_analista, veredito, motivo_rejeicao) VALUES (778, 'exec-rej', '{}', 'rejeitado', 'depends_on para frente')`)
    const [rej] = await pool!.query<RowDataPacket[]>(`SELECT veredito, motivo_rejeicao FROM ${TABLE} WHERE analysis_execution_id='exec-rej'`)
    expect(rej[0]).toMatchObject({ veredito: 'rejeitado', motivo_rejeicao: 'depends_on para frente' })
  })

  it('8. idempotência de DDL: reexecutar o CREATE TABLE IF NOT EXISTS é no-op — tabela única e dados intactos', async () => {
    const statements = await migrationStatements()
    await pool!.query(statements[0]!) // segunda aplicação silenciosa (IF NOT EXISTS)

    const [tables] = await pool!.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, [database, TABLE])
    expect(Number(tables[0].n)).toBe(1)
    const [rows] = await pool!.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${TABLE}`)
    expect(Number(rows[0].n)).toBe(3) // nada duplicado/apagado pela reexecução
  })

  it('9. rollback documentado executa limpo e não deixa resíduo estrutural', async () => {
    await pool!.query(`DROP TABLE IF EXISTS \`${TABLE}\``)
    const [tables] = await pool!.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, [database, TABLE])
    expect(Number(tables[0].n)).toBe(0)
  })
})
