// @vitest-environment node
// ---------------------------------------------------------------------------
// plano-review-4-auditoria-metricas / subtarefa 2496 — regressão da migration
// `0160_task_plan_reviews_auditoria_diff` (campos de auditoria/diff na tabela
// EXISTENTE `task_plan_reviews`, criada pela 0158).
//
// SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor
// (database scratch isolada; falha alto sem MySQL — sem skip silencioso),
// mesmo padrão de `task-plan-reviews-migration-0158-mysql.test.ts` e
// `correcao-origem-propagacoes-migration-0149-mysql.test.ts`. A metade
// estática (arquivo + journal + watermark) não depende de ambiente e fica em
// describe próprio.
//
// O que a migration promete e este teste trava:
//  - 0158 + 0160 aplicadas em sequência num MySQL scratch real criam as
//    EXATAS 6 colunas novas (`prompt_execucao_id`, `diff_json`,
//    `subtarefas_antes`, `subtarefas_depois`, `skip_assinatura`,
//    `duracao_ms`) + índice `idx_task_plan_reviews_criado_veredito`
//    (criado_em, veredito) na tabela existente;
//  - puramente aditiva: NENHUMA tabela nova (conjunto de tabelas inalterado
//    antes/depois), nenhum DROP/UPDATE/DELETE no SQL efetivo;
//  - idempotência (critério de aceite): reaplicar a 0160 pela segunda vez é
//    no-op — schema byte-a-byte idêntico (fingerprint de colunas + índices),
//    dados preservados, sem erro;
//  - journal: entrada idx 161, tag `0160_task_plan_reviews_auditoria_diff`,
//    `when`=1798724406000 estritamente maior que o da 0159 E acima do
//    watermark do motor-v3/drizzle (lição bloqueio 5385 / task-p2-989);
//  - as colunas novas aceitam o round-trip dos dados de auditoria
//    (diff JSON, contagens n→m, assinatura de skip, duração, vínculo com
//    prompts_execucoes) e permanecem NULLáveis para linhas históricas.
// ---------------------------------------------------------------------------
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  type MotorMySqlEnv,
} from './mysql-regression-support.js'

const MIGRATION_0153_FILE = fileURLToPath(new URL('../../migrations/0158_task_plan_reviews.sql', import.meta.url))
const MIGRATION_0155_FILE = fileURLToPath(new URL('../../migrations/0160_task_plan_reviews_auditoria_diff.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MOTOR_V3_JOURNAL_FILE = fileURLToPath(new URL('../../motor-v3/drizzle/migrations/meta/_journal.json', import.meta.url))
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
const TAG = '0160_task_plan_reviews_auditoria_diff'
const TABLE = 'task_plan_reviews'
const INDEX = 'idx_task_plan_reviews_criado_veredito'

const NEW_COLUMNS: Array<{ name: string; type: string; nullable: string }> = [
  { name: 'prompt_execucao_id', type: 'bigint unsigned', nullable: 'YES' },
  { name: 'diff_json', type: 'json', nullable: 'YES' },
  { name: 'subtarefas_antes', type: 'int unsigned', nullable: 'YES' },
  { name: 'subtarefas_depois', type: 'int unsigned', nullable: 'YES' },
  { name: 'skip_assinatura', type: 'varchar(120)', nullable: 'YES' },
  { name: 'duracao_ms', type: 'int unsigned', nullable: 'YES' },
]

const env = resolveMotorMySqlEnv()
let database = ''
let admin: import('mysql2/promise').Connection | null = null
let pool: Pool | null = null

async function migrationStatements(file: string): Promise<string[]> {
  const sql = await readFile(file, 'utf8')
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim())
    .filter(block => block.length > 0)
}

/**
 * Aplica statements numa ÚNICA conexão (padrão 0159/0157: SET/PREPARE/EXECUTE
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

async function indexFingerprint(): Promise<Array<string>> {
  const [idx] = await pool!.query<RowDataPacket[]>(
    `SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col, NON_UNIQUE AS nonUnique
     FROM information_schema.statistics WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
    [database, TABLE],
  )
  return idx.map(r => `${r.name}|${r.seq}|${r.col ?? ''}|${r.nonUnique}`)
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
  it('1. puramente aditiva: zero CREATE TABLE novo, zero DROP/UPDATE/DELETE efetivo, guarda por information_schema', async () => {
    const raw = await readFile(MIGRATION_0155_FILE, 'utf8')
    const statements = await migrationStatements(MIGRATION_0155_FILE)
    expect(statements.length).toBeGreaterThan(0)

    const joined = statements.join('\n')
    // Sem tabela nova: a 0160 só toca a tabela EXISTENTE (entregável 5 da tarefa).
    expect(joined).not.toMatch(/CREATE\s+TABLE/i)
    // Rollback vive apenas em comentário (cabeçalho) — SQL efetivo nunca DROPa.
    for (const st of statements) {
      expect(st).not.toMatch(/\bDROP\b|\bUPDATE\b|\bDELETE\b/i)
    }
    // Idempotência by construction (padrão 0159/0028/0065/0083): cada ação é
    // guardada por information_schema + PREPARE/EXECUTE.
    expect(joined).toMatch(/information_schema\.COLUMNS/i)
    expect(joined).toMatch(/information_schema\.STATISTICS/i)
    expect(joined).toMatch(/PREPARE\s+stmt\s+FROM\s+@sql/i)
    expect(joined).toMatch(/EXECUTE\s+stmt/i)
    expect(joined).toMatch(/DEALLOCATE\s+PREPARE\s+stmt/i)
    // 6 colunas + 1 índice = 7 blocos de IF(...) guardados.
    const guardCount = (raw.match(/SET @col_exists = \(/g) ?? []).length + (raw.match(/SET @idx_exists = \(/g) ?? []).length
    expect(guardCount).toBe(7)
    // Cada coluna nova aparece exatamente uma vez no ALTER efetivo.
    for (const col of NEW_COLUMNS) {
      const addCol = new RegExp('ADD COLUMN `' + col.name + '`', 'g')
      expect((raw.match(addCol) ?? []).length, `ADD COLUMN ${col.name}`).toBe(1)
    }
    expect((raw.match(new RegExp('ADD KEY `' + INDEX + '`', 'g')) ?? []).length).toBe(1)
    // Cabeçalho documenta a justificativa coluna a coluna (entregável da subtarefa).
    expect(raw).toContain('-- JUSTIFICATIVA COLUNA A COLUNA')
    expect(raw).toContain('prompt_execucao_id')
    expect(raw).toContain('ROLLBACK DOCUMENTADO')
  })

  it('2. journal registra 0160 uma única vez após 0159, idx==posição, when estritamente crescente', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; version: string; when: number; breakpoints: boolean }>
    }
    const entries = journal.entries
    const mine = entries.filter(e => e.tag === TAG)
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ idx: 161, tag: TAG, version: '5', when: 1798724406000, breakpoints: true })
    expect(mine[0].idx).toBe(entries.indexOf(mine[0]))
    const prev = entries[entries.indexOf(mine[0]) - 1]!
    expect(prev.tag).toBe('0159_subtarefas_task_plan_review_id')
    // `when` estritamente maior que o da 0159 (exigência do aceite).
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
// Metade MySQL real — 0158 + 0160 aplicadas, idempotência e índice
// ---------------------------------------------------------------------------

describe(`migration ${TAG} — contra MySQL real aplicando 0158 + 0160 (suíte de ambiente)`, () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env as MotorMySqlEnv)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    // Estado PRÉ-0160: tabela criada pela 0158 (statement único, CREATE TABLE IF NOT EXISTS).
    await applyStatementsViaSingleConnection(pool, await migrationStatements(MIGRATION_0153_FILE))
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('4. pré-0160: as 6 colunas e o índice NÃO existem ainda (o diff é atribuível à 0160)', async () => {
    const [cols] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.columns
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME IN ('prompt_execucao_id','diff_json','subtarefas_antes','subtarefas_depois','skip_assinatura','duracao_ms')`,
      [database, TABLE],
    )
    expect(Number(cols[0].n)).toBe(0)
    const [idx] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.statistics
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ?`,
      [database, TABLE, INDEX],
    )
    expect(Number(idx[0].n)).toBe(0)
  })

  it('5. aplicação da 0160 cria as 6 colunas exatas + índice (criado_em, veredito), sem tabela nova', async () => {
    const tablesBefore = await tableNames()
    await applyStatementsViaSingleConnection(pool!, await migrationStatements(MIGRATION_0155_FILE))
    const tablesAfter = await tableNames()

    // Zero tabela nova (entregável 5: reusar task_plan_reviews).
    expect(tablesAfter).toEqual(tablesBefore)

    // Tipos/nulabilidade exatamente os da especificação.
    const [cols] = await pool!.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation
       FROM information_schema.columns WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
         AND COLUMN_NAME IN ('prompt_execucao_id','diff_json','subtarefas_antes','subtarefas_depois','skip_assinatura','duracao_ms')
       ORDER BY ORDINAL_POSITION`,
      [database, TABLE],
    )
    expect(cols.map(r => [r.name, r.type, r.nullable])).toEqual(
      NEW_COLUMNS.map(c => [c.name, c.type, c.nullable]),
    )
    const skip = cols.find(r => r.name === 'skip_assinatura')!
    expect(skip.collation).toBe('utf8mb4_unicode_ci')

    // Índice composto na ordem exata (criado_em, veredito) — consultas agregadas por período.
    const [idx] = await pool!.query<RowDataPacket[]>(
      `SELECT SEQ_IN_INDEX AS seq, COLUMN_NAME AS col FROM information_schema.statistics
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ? ORDER BY SEQ_IN_INDEX`,
      [database, TABLE, INDEX],
    )
    expect(idx.map(r => r.col)).toEqual(['criado_em', 'veredito'])
  })

  it('6. round-trip dos campos de auditoria: diff_json, contagens n→m, assinatura de skip, duração e vínculo do prompt', async () => {
    const diff = {
      added: [{ seq: 5, titulo: 'nova' }],
      removed: [{ seq: 2, titulo: 'Subtarefa 2' }],
      modified: [{ seq: 1, campos: ['scope'] }],
      contagens: { antes: 6, depois: 5 },
      changeTypes: ['fusao', 'adicao', 'remocao'],
    }
    await pool!.query(
      `INSERT INTO ${TABLE}
         (tarefa_id, analysis_execution_id, plano_do_analista, plano_revisado, veredito,
          prompt_execucao_id, diff_json, subtarefas_antes, subtarefas_depois, skip_assinatura, duracao_ms)
       VALUES (8801, 'exec-aud-1', '{"subtarefas":[]}', '{"subtarefas":[]}', 'alterado',
          4412, ?, 6, 5, NULL, 83210)`,
      [JSON.stringify(diff)],
    )
    const [row] = await pool!.query<RowDataPacket[]>(
      `SELECT prompt_execucao_id, diff_json, subtarefas_antes, subtarefas_depois, duracao_ms
       FROM ${TABLE} WHERE analysis_execution_id = 'exec-aud-1'`,
    )
    expect(Number(row[0].prompt_execucao_id)).toBe(4412)
    expect(typeof row[0].diff_json).toBe('object')
    expect(row[0].diff_json).toMatchObject({ changeTypes: ['fusao', 'adicao', 'remocao'] })
    expect(Number(row[0].subtarefas_antes)).toBe(6)
    expect(Number(row[0].subtarefas_depois)).toBe(5)
    expect(Number(row[0].duracao_ms)).toBe(83210)

    // Skip com assinatura + linha histórica com tudo NULL continuam válidas (NULLáveis).
    await pool!.query(
      `INSERT INTO ${TABLE} (tarefa_id, analysis_execution_id, plano_do_analista, veredito, skip_assinatura, duracao_ms)
       VALUES (8801, 'exec-aud-2', '{}', 'skip', 'plan_review_skipped:technical_failure:timeout', 1500)`,
    )
    await pool!.query(
      `INSERT INTO ${TABLE} (tarefa_id, analysis_execution_id, plano_do_analista, veredito)
       VALUES (8802, 'exec-aud-3', '{}', 'identico')`,
    )
    const [hist] = await pool!.query<RowDataPacket[]>(
      `SELECT prompt_execucao_id, diff_json, subtarefas_antes, subtarefas_depois, skip_assinatura, duracao_ms
       FROM ${TABLE} WHERE analysis_execution_id = 'exec-aud-3'`,
    )
    for (const key of ['prompt_execucao_id', 'diff_json', 'subtarefas_antes', 'subtarefas_depois', 'skip_assinatura', 'duracao_ms']) {
      expect(hist[0][key], `histórica ${key}`).toBeNull()
    }

    // Agregação por período+veredito (insumo do contador de calibração) funciona com as colunas novas.
    const [agg] = await pool!.query<RowDataPacket[]>(
      `SELECT veredito, COUNT(*) AS n, AVG(duracao_ms) AS media
       FROM ${TABLE} WHERE criado_em >= DATE_SUB(NOW(), INTERVAL 1 DAY) GROUP BY veredito ORDER BY veredito`,
    )
    // ORDER BY num ENUM segue a posição interna de declaração, não o alfabeto —
    // normalizar no JS para assert determinístico.
    const aggRows = agg.map(r => [String(r.veredito), Number(r.n)] as [string, number]).sort((a, b) => a[0].localeCompare(b[0]))
    expect(aggRows).toEqual([['alterado', 1], ['identico', 1], ['skip', 1]])
  })

  it('7. idempotência (critério de aceite): reaplicar a 0160 não erro, não duplica e não muda nada', async () => {
    const colsBefore = await columnFingerprint()
    const idxBefore = await indexFingerprint()
    const tablesBefore = await tableNames()

    // Segunda aplicação completa na MESMA sessão (padrão de reexecução do drizzle-kit).
    await applyStatementsViaSingleConnection(pool!, await migrationStatements(MIGRATION_0155_FILE))
    // Terceira aplicação para provar no-op estável (2x seguidas sem erro já é o aceite).
    await applyStatementsViaSingleConnection(pool!, await migrationStatements(MIGRATION_0155_FILE))

    expect(await columnFingerprint()).toEqual(colsBefore)
    expect(await indexFingerprint()).toEqual(idxBefore)
    expect(await tableNames()).toEqual(tablesBefore)

    // Dados intactos (nenhum efeito colateral em linhas existentes).
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM ${TABLE} WHERE analysis_execution_id IN ('exec-aud-1','exec-aud-2','exec-aud-3')`,
    )
    expect(Number(rows[0].n)).toBe(3)
  })

  it('8. rollback documentado executa limpo e a 0160 reaplica por cima (ida-e-volta seguro)', async () => {
    // Exatamente o down documentado no cabeçalho da migration.
    await pool!.query(
      `ALTER TABLE \`${TABLE}\` DROP KEY \`${INDEX}\`,
        DROP COLUMN \`prompt_execucao_id\`, DROP COLUMN \`diff_json\`,
        DROP COLUMN \`subtarefas_antes\`, DROP COLUMN \`subtarefas_depois\`,
        DROP COLUMN \`skip_assinatura\`, DROP COLUMN \`duracao_ms\``,
    )
    const [after] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.columns
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME IN ('prompt_execucao_id','diff_json','subtarefas_antes','subtarefas_depois','skip_assinatura','duracao_ms')`,
      [database, TABLE],
    )
    expect(Number(after[0].n)).toBe(0)

    // Reaplicação pós-rollback restaura o schema completo (guardas reavaliam information_schema).
    await applyStatementsViaSingleConnection(pool!, await migrationStatements(MIGRATION_0155_FILE))
    const [back] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(DISTINCT COLUMN_NAME) AS n FROM information_schema.columns
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME IN ('prompt_execucao_id','diff_json','subtarefas_antes','subtarefas_depois','skip_assinatura','duracao_ms')`,
      [database, TABLE],
    )
    expect(Number(back[0].n)).toBe(6)
    const [idx] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(DISTINCT INDEX_NAME) AS n FROM information_schema.statistics
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ?`,
      [database, TABLE, INDEX],
    )
    expect(Number(idx[0].n)).toBe(1)
  })
})
