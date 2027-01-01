// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyScratchDdlIdempotent, applyScratchSchema, createScratchDatabase, createScratchPool, dropScratchDatabase, resolveMotorMySqlEnv, REALTIME_PROJECTION_SCRATCH_DDL } from './mysql-regression-support.js'
import { MAX_LINE_ATTEMPTS_DEFAULT } from '../src/realtime/RealtimeOutboxDispatcher.js'

/**
 * task-p2-1359 (subtarefa 3) — regressão da migration de remediação do backlog existente em `realtime_event_outbox`
 * (`motor-v3/drizzle/migrations/0020_remediate_realtime_event_outbox_dead_letter.sql`).
 *
 * SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor (database scratch isolada; falha alto sem MySQL — sem skip silencioso), mesmo padrão de `correcao-origem-propagacoes-migration-0149-mysql.test.ts`. A metade estática (arquivo + journal + watermark compartilhado) não depende de ambiente e fica em describe próprio.
 *
 * O que a migration promete e este teste trava:
 *  - data-only UPDATE idempotente: linhas `failed` com attempts >= teto promovem a `dead` E saem da seleção do despachante; reexecução sobre estado já saneado é no-op (WHERE delivery_status='failed');
 *  - linhas 'pending' NÃO são tocadas (as ~92 com attempts=0 devem fluir sozinhas após os fixes das subtarefas 1 e 2); 'published'/'dead'/'superseded' intactos;
 *  - contagens antes/depois documentadas na entrega (aqui validadas programaticamente na scratch);
 *  - o limiar usado pela remediação casa com MAX_LINE_ATTEMPTS_DEFAULT do dispatcher (mesma definição de "esgotada" usada por marcarLinhaComoFailed → dead).
 */

const MIGRATION_FILE = fileURLToPath(new URL('../drizzle/migrations/0020_remediate_realtime_event_outbox_dead_letter.sql', import.meta.url))
const V3_JOURNAL_FILE = fileURLToPath(new URL('../drizzle/migrations/meta/_journal.json', import.meta.url))
const PROJ_JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const TAG = '0020_remediate_realtime_event_outbox_dead_letter'
const env = resolveMotorMySqlEnv()

let database = ''
let admin: Connection | null = null
let pool: Pool | null = null

async function migrationStatements(): Promise<string[]> {
  const sql = await readFile(MIGRATION_FILE, 'utf8')
  return sql.split('--> statement-breakpoint').map(block => block.replace(/^\s*--.*$/gm, '').trim()).filter(block => block.length > 0)
}

describe(`migration ${TAG} — arquivo e journal (sem MySQL)`, () => {
  it('1. data-only UPDATE único; não toca pending/published/dead/superseded', async () => {
    const statements = await migrationStatements()
    expect(statements).toHaveLength(1) // DDL/UPDATE único: sem breakpoint necessário (precedente 0158/0162 v3)
    expect(statements[0]).toMatch(/^UPDATE `realtime_event_outbox`/)
    for (const st of statements) {
      expect(st).not.toMatch(/\bDROP\b|\bALTER\b|\bDELETE\b/i) // puramente destrutivo de estado: só flip failed→dead
      expect(st).toContain("SET `delivery_status` = 'dead'")
      expect(st).toContain("`delivery_status` = 'failed'")     // alvo restrito a linhas já falhadas
      expect(st).toMatch(/attempts`\s*>=\s*\d+/i)               // limiar explícito documentado no SQL
    }
  })

  it('2. journal registra a tag uma única vez, idx==posição e when estritamente crescente', async () => {
    const journal = JSON.parse(await readFile(V3_JOURNAL_FILE, 'utf8')) as { entries: Array<{ idx: number; tag: string; version: string; when: number }> }
    const hits = journal.entries.filter(e => e.tag === TAG)
    expect(hits).toHaveLength(1)
    const mine = hits[0]!
    expect(mine.idx).toBe(journal.entries.indexOf(mine))       // idx == posição no array (contrato do compose/merge)
    expect(entriesStrictlyCrescent(journal)).toBe(true)        // monotonicidade intra-folder (gate MigrationJournalIntegrity + lição 5385/989)
  })

  it('3. quando acima do watermark compartilhado de __drizzle_migrations (lição 5385/989)', async () => {
    // Os dois folders alimentam o MESMO banco/__drizzle_migrations; o migrator aplica só entradas com when > MAX(created_at). A entrada nova precisa superar todo o histórico aplicado real sem furar o topo do folder irmão (o teste da migration 0149 trava exatamente esse limite cross-folder).
    const v3 = JSON.parse(await readFile(V3_JOURNAL_FILE, 'utf8')) as { entries: Array<{ tag: string; when: number }> }
    const proj = JSON.parse(await readFile(PROJ_JOURNAL_FILE, 'utf8')) as { entries: Array<{ tag: string; when: number }> }
    const mine = v3.entries.find(e => e.tag === TAG)!
    expect(mine.when).toBeGreaterThan(Math.max(...v3.entries.filter(e => e.tag !== TAG).map(e => e.when))) // supera a linha do tempo própria anterior
    expect(mine.when).toBeLessThanOrEqual(Math.max(...proj.entries.map(e => e.when)))                       // não ultrapassa o topo do folder irmão (asserção cross-folder da 0149)
  })

  it('4. limiar casa com MAX_LINE_ATTEMPTS_DEFAULT do dispatcher (mesma definição de esgotada)', async () => {
    const sql = (await readFile(MIGRATION_FILE, 'utf8')).replace(/\n/g, ' ')
    const m = /attempts` >= (\d+)/i.exec(sql)!                 // o SQL escreve `attempts` >= N literalmente; sem \s para não casar com a coluna attempts=0 no WHERE pendente... 
    expect(Number(m[1])).toBe(MAX_LINE_ATTEMPTS_DEFAULT)        // mesma definição usada por marcarLinhaComoFailed → dead (subtarefa 1)
  })
})

describe(`migration ${TAG} — contra MySQL real (suíte de ambiente)`, () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    // [monitor-5509] `realtime_event_outbox` (e o ALTER de `next_attempt_at`) NÃO vivem no MOTOR_SCRATCH_DDL —
    // vivem no REALTIME_PROJECTION_SCRATCH_DDL (mesma disciplina de block-wait-cancel/deploy-realtime-status).
    // Sem este apply, o seed falha com "Table 'motor_v3_scratchX.realtime_event_outbox' doesn't exist" (gate pre_deploy 4213).
    await applyScratchDdlIdempotent(pool, [...REALTIME_PROJECTION_SCRATCH_DDL]) // enum já inclui dead/superseded; ALTER next_attempt_at é aditivo e tolerado por idempotência
  })
  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  async function seedBacklog(): Promise<void> {
    await pool!.query(
      `INSERT INTO \`realtime_event_outbox\` (\`event_id\`, \`task_id\`, \`source_task_id\`, \`project_id\`, \`subtask_id\`, \`type\`, \`previous_status\`, \`status\`, \`payload\`, \`per_task_seq\`, \`delivery_status\`, \`attempts\`) VALUES
        ('evt-failed-alto',   900, 'task-x', 7, NULL, 'task.status.changed', 'completed',     'deployed',       '{}', 1, 'failed',   654298), -- retry storm clássico: acima do teto → deve virar dead
        ('evt-failed-exato',  900, 'task-x', 7, NULL, 'task.status.changed', 'running',       'blocked',        '{}', 2, 'failed',   20),     -- no limiar exato → também vira dead (>=)
        ('evt-failed-abaixo', 901, 'task-y', 7, NULL, 'task.status.changed', 'pending_review','reviewing',      '{}', 1, 'failed',   3),      -- abaixo do teto → permanece failed (ainda há orçamento de retry)
        ('evt-pending-zeroa', 901, 'task-y', 7, NULL, 'task.status.changed', NULL,            'pending_review', '{}', 2, 'pending',  0),      -- as ~92 linhas legítimas: NÃO tocar
        ('evt-published-antiga', 902, 'task-z', 7, NULL, 'task.status.changed', 'queued',      'running',        '{}',   3, 'published',1),
        ('evt-dead-preexistente', 903, 'task-w', 7, NULL, 'task.status.changed','running','blocked','{}',4,'dead',5),
        ('evt-superseded-antiga', 904, 'task-v', 7, NULL, 'task.status.changed','completed','deployed','{}',5,'superseded',6)`,
    )
    await pool!.query(`UPDATE \`realtime_event_outbox\` SET \`payload\` = '{}' WHERE \`event_id\` LIKE '%oldia%'`)
    await pool!.query(`UPDATE \`realtime_event_outbox\` SET \`next_attempt_at\` = NOW() - INTERVAL 1 DAY WHERE \`delivery_status\` IN ('failed') AND attempts >= 20`) // simula cadência vencida do retry storm
  }

  async function contagens(): Promise<Record<string, number>> {
    const [rows] = await pool!.query<RowDataPacket[]>(
      `SELECT delivery_status AS status, COUNT(*) AS n FROM \`realtime_event_outbox\` GROUP BY delivery_status ORDER BY delivery_status`,
    )
    return Object.fromEntries(rows.map(r => [String(r['status']), Number(r['n'])])) as Record<string, number>
  }

  it('5. contagens antes/depois: failed acima do teto → dead; pending/published intactos', async () => {
    // seed determinístico do backlog (contagens documentadas na entrega)
    await seedBacklog()
    const antes = await contagens()
    expect(antes).toMatchObject({ dead: 1, failed: 3, pending: 1, published: 1, superseded: 1 }) // snapshot determinístico do backlog semeado (a evidência real das ~92 pendentes vem da entrega)

    for (const statement of await migrationStatements()) {
      await pool!.query(statement)
    }

    const depois = await contagens()
    expect(depois.dead).toBe((antes.dead ?? 0) + 2)          // evt-failed-alto + evt-failed-exato promoveram a dead (>= teto de MAX_LINE_ATTEMPTS_DEFAULT=20)
    expect(depois.failed).toBe(antes.failed! - 2)            // só saíram do failed as duas acima do teto; evt-failed-abaixo permanece com orçamento de retry restante
    expect(depois.pending).toBe(antes.pending)               // as linhas legítimas NÃO foram tocadas — fluirão sozinhas após os fixes das irmãs
    expect(depois.published).toBe(antes.published)           // idempotência sobre estados terminais/legítimos vizinhos
    expect(depois.superseded).toBe(antes.superseded)

    // next_attempt_at limpa nas promovidas (sai da cadência de retry); last_error preserva rastro para auditoria.
    const [promovidas] = await pool!.query<RowDataPacket[]>(
      `SELECT \`next_attempt_at\` AS na, \`last_error\` AS le FROM \`realtime_event_outbox\` WHERE \`event_id\` IN ('evt-failed-alto','evt-failed-exato')`,
    )
    for (const row of promovidas as RowDataPacket[]) {
      expect(row['na']).toBeNull()                          // fora da seleção por cadência do dispatcher
      expect(String(row['le'] ?? '')).toContain('[remediacao-backlog') // trilha de auditoria visível no próprio registro
    }
  })

  it('6. reexecução é no-op: segunda passagem não muda nenhuma contagem', async () => {
    const antes = await contagens()
    for (const statement of await migrationStatements()) {
      await pool!.query(statement)
    }
    const depois = await contagens()
    expect(depois).toEqual(antes)                            // idempotente por construção (WHERE delivery_status='failed' + attempts>=teto já saneado)
  })

  it('7. evento abaixo do teto continua selecionável pelo dispatcher (não vira dead)', async () => {
    const [restantes] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM \`realtime_event_outbox\` WHERE \`delivery_status\` = 'failed' AND \`attempts\` < 20`,
    )
    expect(Number((restantes[0] as RowDataPacket)['n'])).toBeGreaterThanOrEqual(1) // evt-failed-abaixo segue vivo na fila com orçamento restante — o remédio não engole retry legítimo em andamento
  })
})

function entriesStrictlyCrescent(journal: { entries: Array<{ when: number }> }): boolean {
  return journal.entries.every((e, i) => i === 0 || e.when > journal.entries[i - 1].when)
}
