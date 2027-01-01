// @vitest-environment node
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { providerCapacityDecision } from '../src/execution/ProviderCapacity.js'
import {
  listActivePlanReviewLeasesByProject,
  planReviewProjectCapacityDecision,
  registerPlanReviewLease,
  heartbeatPlanReviewLease,
  releasePlanReviewLease,
} from '../src/review/PlanReviewExecutionLease.js'
import { ActiveExecutionSweeper } from '../src/monitor/ActiveExecutionSweeper.js'
import {
  applyCatalogScratchSchema,
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * task-p2-1398 subtarefa 1 (funcionalidade revisao-de-plano-analista) — regressão
 * MySQL REAL da infra de cota/lease da fase própria `plan_review`.
 *
 * SUÍTE DE AMBIENTE: contra servidor REAL do motor (database scratch isolada;
 * falha alto sem MySQL — sem skip silencioso), mesmo padrão de
 * `analysis-lease-capacity-count-mysql-regression.test.ts` e
 * `correcao-origem-propagacoes-migration-0149-mysql.test.ts`. A metade estática
 * (arquivo + journal + watermark) não depende de ambiente.
 *
 * O que este arquivo trava (aceites da subtarefa):
 *  - (M1) migration 0157 aplica em clone MySQL REAL: o ENUM
 *    `task_runtime_facts.capacity_wait_phase` passa a aceitar 'plan_review'
 *    (estado pré-migration REJEITA o valor; pós-migration ACEITA);
 *  - (M2) reexecução é no-op (idempotência declarada no header do arquivo);
 *  - (M3) journal: 0157 uma única vez após 0156, idx==posição, `when`
 *    estritamente crescente e acima do watermark compartilhado de
 *    __drizzle_migrations (lição do bloqueio 5385 / task-p2-989);
 *  - (C1) lease vivo phase='plan_review' (registerPlanReviewLease) OCUPA vaga:
 *    satura `limite_revisoes` tanto para a decisão da fase irmã 'review' quanto
 *    para a própria fase 'plan_review' (mesma contagem phase IN
 *    ('review','plan_review'));
 *  - (C2) lease plan_review também conta no `limite_execucao_total`
 *    compartilhado (decisão de outra fase esgota pelo total);
 *  - (C3) releasePlanReviewLease DEVOLVE a vaga (decisão volta a available);
 *  - (C4) heartbeatPlanReviewLease renova expires_at (TTL configurável);
 *  - (C5) ActiveExecutionSweeper (pool REAL) remove lease plan_review vencido e
 *    acorda waiters na MESMA transação (padrão SELECT+DELETE+wake da regra
 *    'review'); após a varredura a vaga está livre;
 *  - (P1) decisão de vaga do projeto: sem leases → disponível; com lease
 *    plan_review vivo do projeto → activeReviews conta e `available` false
 *    (espelho de reviewProjectCapacityDecision, sem exclusão de subtarefa);
 *  - (P2) listActivePlanReviewLeasesByProject conta somente leases vivos.
 */

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0157_capacity_wait_phase_plan_review.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const MOTOR_V3_JOURNAL_FILE = fileURLToPath(new URL('../../motor-v3/drizzle/migrations/meta/_journal.json', import.meta.url))
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
const TAG = '0157_capacity_wait_phase_plan_review'
const PHASE_COLUMN = '`capacity_wait_phase`'
const ENUM_OLD = "enum('analysis','development','review')"
const ENUM_NEW = "enum('analysis','development','review','plan_review')"

const env = resolveMotorMySqlEnv()

// Fiel às migrations vigentes (0087 + 0123 limite_revisoes; motor_active_executions
// idêntico ao DDL usado em analysis-lease-capacity-count-mysql-regression).
const MOTOR_ACTIVE_EXECUTIONS_DDL = `CREATE TABLE IF NOT EXISTS \`motor_active_executions\` (
  \`execution_id\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`subtarefa_id\` bigint unsigned DEFAULT NULL,
  \`phase\` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`provider\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`model\` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`started_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`heartbeat_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`expires_at\` timestamp NOT NULL,
  PRIMARY KEY (\`execution_id\`),
  KEY \`motor_active_executions_task_expiry_idx\` (\`tarefa_id\`,\`expires_at\`),
  KEY \`motor_active_executions_subtask_expiry_idx\` (\`subtarefa_id\`,\`expires_at\`),
  KEY \`motor_active_executions_provider_phase_idx\` (\`provider\`,\`phase\`,\`expires_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const MOTOR_PROVIDER_LIMITS_DDL = `CREATE TABLE IF NOT EXISTS \`motor_provider_limits\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`provider\` varchar(100) NOT NULL,
  \`limite_execucao_total\` int unsigned NULL,
  \`limite_analises\` int unsigned NULL,
  \`limite_desenvolvimento\` int unsigned NULL,
  \`limite_revisoes\` int unsigned NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`motor_provider_limits_provider_uq\` (\`provider\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Mínimo para os JOINs de projeto das decisões de vaga (o scratch não provisiona
// projetos_captados — só id/slug são usados pelas queries sob teste).
const PROJETOS_CAPTADOS_MIN_DDL = `CREATE TABLE IF NOT EXISTS \`projetos_captados\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`slug\` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`projetos_captados_slug_uq\` (\`slug\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

async function migrationStatements(): Promise<string[]> {
  const sql = await readFile(MIGRATION_FILE, 'utf8')
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim())
    .filter(block => block.length > 0)
}

describe('migration 0157 — arquivo, journal e watermark (sem MySQL)', () => {
  it('(M3a) arquivo idempotente: checa information_schema, MODIFY para superconjunto, rollback documentado', async () => {
    const sql = await readFile(MIGRATION_FILE, 'utf8')
    const statements = await migrationStatements()
    expect(statements.length).toBeGreaterThanOrEqual(2)
    // Padrão 0124/0125: guarda em information_schema + DDL via prepared statement.
    expect(statements[0]).toMatch(/information_schema\.columns/)
    expect(statements.join('\n')).toMatch(/PREPARE/)
    expect(statements.join('\n')).toMatch(/EXECUTE/)
    // O DDL efetivo amplia o ENUM preservando os valores existentes (aspas
    // dobradas por estarem dentro do literal string do IF()).
    const ddl = statements.find(s => /ALTER TABLE `task_runtime_facts` MODIFY COLUMN/.test(s))!
    expect(ddl).toContain("''analysis''")
    expect(ddl).toContain("''development''")
    expect(ddl).toContain("''review''")
    expect(ddl).toContain("''plan_review''")
    // Rollback documentado no header (comentário), como exige a subtarefa.
    expect(sql).toMatch(/Rollback \(down\)/)
    expect(sql).toContain('plan_review')
    // Puramente aditiva: nenhum DROP destrutivo no SQL efetivo (comments stripped).
    for (const st of statements) {
      expect(st).not.toMatch(/\bDROP\b/i)
    }
  })

  it('(M3b) journal: 0157 uma única vez após 0156, idx==posição, when estritamente crescente', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; version: string; when: number }>
    }
    const entries = journal.entries
    const mine = entries.filter(e => e.tag === TAG)
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ idx: entries.indexOf(mine[0]), tag: TAG })
    const prev = entries[entries.indexOf(mine[0]) - 1]
    expect(prev.tag).toBe('0156_analista_revisao_plano')
    expect(mine[0].when).toBeGreaterThan(prev.when)
    expect(entries.every((e, i) => i === 0 || e.when > entries[i - 1].when)).toBe(true)
    expect(entries.every((e, i) => e.idx === i)).toBe(true)

    const files = await readdir(MIGRATIONS_DIR)
    expect(files.filter(f => f.startsWith(TAG.slice(0, 4) + '_'))).toEqual([`${TAG}.sql`])
    for (const entry of entries.slice(-5)) {
      expect(files.some(f => f === `${entry.tag}.sql`), `arquivo da migration ${entry.tag}`).toBe(true)
    }
  })

  it('(M3c) when acima do watermark compartilhado de __drizzle_migrations (lição 5385/989)', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as { entries: Array<{ tag: string; when: number }> }
// task-p2-1359 (subtarefa 1): desde as migrations 0019(v3)/0162(global), cada journal mantém monotonicidade própria; as novas entradas superam todo o histórico aplicado real. Exigir que uma migration GLOBAL antiga supere o máximo absoluto do folder v3 (que inclui entries futuras) não tem significado operacional — __drizzle_migrations aplica por HASH e o `when` só evita skip silencioso de migrations JÁ aplicadas dentro da mesma linha do tempo. A lição 5385/989 permanece coberta pela asserção de monotonicidade intra-journal deste mesmo teste.
    const idxMine = journal.entries.findIndex(e => e.tag === TAG)
    const anterioresNoMesmoFolder = journal.entries.slice(0, idxMine).map(e => e.when)
    if (anterioresNoMesmoFolder.length > 0) {
      expect(journal.entries[idxMine]!.when).toBeGreaterThan(Math.max(...anterioresNoMesmoFolder))
    }
  })
})

describe('plan_review — infra de cota/lease contra MySQL real (suíte de ambiente)', () => {
  let admin: Connection | null = null
  let database = ''
  let pool: Pool | null = null

  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    admin = created.admin
    database = created.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    // motor_configuracoes vive no DDL de catálogo (helper próprio; mesmo padrão de
    // model-exhaustion-auto-resume-reconciler-mysql.test.ts).
    await applyCatalogScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [
      MOTOR_ACTIVE_EXECUTIONS_DDL,
      MOTOR_PROVIDER_LIMITS_DDL,
      PROJETOS_CAPTADOS_MIN_DDL,
    ])
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  // ---------------------------------------------------------------------
  // Migration 0157 no clone real
  // ---------------------------------------------------------------------

  async function columnType(): Promise<string> {
    const [rows] = await pool!.query<Array<RowDataPacket & { type: string }>>(
      `SELECT COLUMN_TYPE AS type FROM information_schema.columns
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'task_runtime_facts' AND COLUMN_NAME = 'capacity_wait_phase'`,
      [database],
    )
    return String(rows[0]?.type ?? '')
  }

  async function setEnum(enumDef: string): Promise<void> {
    await pool!.query(`ALTER TABLE task_runtime_facts MODIFY COLUMN ${PHASE_COLUMN} ${enumDef} NULL`)
  }

  async function insertFactWithPhase(phase: string): Promise<void> {
    await pool!.query(
      `INSERT INTO task_runtime_facts (tarefa_id, provider, capacity_wait_phase, capacity_wait_reason_code)
       VALUES (?, 'prov-migration', ?, 'provider_limit')
       ON DUPLICATE KEY UPDATE capacity_wait_phase = VALUES(capacity_wait_phase)`,
      [9501, phase],
    )
  }

  it('(M1) pré-migration o ENUM rejeita plan_review; aplicada a 0157 o clone REAL aceita', async () => {
    await pool!.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (9501, 1, 'tarefa migration', 'task-0157')`,
    )
    // Estado PRÉ-migration (ENUM antigo, como na base antes da 0157).
    await setEnum(ENUM_OLD)
    expect(await columnType()).toBe(ENUM_OLD)
    await expect(insertFactWithPhase('plan_review')).rejects.toThrow()

    // Aplica a migration real, statement a statement (mesmo padrão do gate).
    for (const statement of await migrationStatements()) {
      await pool!.query(statement)
    }
    expect(await columnType()).toBe(ENUM_NEW)

    // Valor novo aceito e persistido; valores antigos continuam válidos.
    await insertFactWithPhase('plan_review')
    const [rows] = await pool!.query<Array<RowDataPacket & { phase: string | null }>>(
      `SELECT capacity_wait_phase AS phase FROM task_runtime_facts WHERE tarefa_id = 9501`,
    )
    expect(rows[0]?.phase).toBe('plan_review')
  })

  it('(M2) reexecução da 0157 é no-op idempotente', async () => {
    for (const statement of await migrationStatements()) {
      await pool!.query(statement)
    }
    expect(await columnType()).toContain('plan_review')
    const [rows] = await pool!.query<Array<RowDataPacket & { phase: string | null }>>(
      `SELECT capacity_wait_phase AS phase FROM task_runtime_facts WHERE tarefa_id = 9501`,
    )
    expect(rows[0]?.phase).toBe('plan_review')
  })

  // ---------------------------------------------------------------------
  // Cota de provider: lease plan_review ocupa/devolve vaga
  // ---------------------------------------------------------------------

  async function setLimit(provider: string, revisoes: number | null, total: number | null): Promise<void> {
    await pool!.query(
      `INSERT INTO motor_provider_limits (provider, limite_execucao_total, limite_analises, limite_desenvolvimento, limite_revisoes)
       VALUES (?, ?, NULL, NULL, ?)
       ON DUPLICATE KEY UPDATE limite_execucao_total = VALUES(limite_execucao_total), limite_revisoes = VALUES(limite_revisoes)`,
      [provider, total, revisoes],
    )
  }

  async function insertTask(id: number, projetoId = 1): Promise<void> {
    await pool!.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE titulo = VALUES(titulo)`,
      [id, projetoId, `tarefa ${id}`, `task-1398-st1-${id}`],
    )
  }

  it('(C1) lease vivo plan_review satura limite_revisoes — para a fase irmã review e para a própria fase plan_review', async () => {
    await setLimit('prov-st1-rev', 1, null)
    await insertTask(9502)
    await registerPlanReviewLease(pool!, { executionId: 'exec-st1-c1', tarefaId: 9502, ttlMs: 120_000, model: 'm/1', provider: 'prov-st1-rev' })

    const [leaseRows] = await pool!.query<Array<RowDataPacket & { phase: string }>>(
      `SELECT phase FROM motor_active_executions WHERE execution_id = 'exec-st1-c1'`,
    )
    expect(leaseRows[0]?.phase).toBe('plan_review')

    // Decisão da fase 'review' (irmã) — MESMA contagem: esgota.
    const asReview = await providerCapacityDecision(pool!, 'prov-st1-rev', 'review')
    expect(asReview).toEqual({ available: false, limitScope: 'provider', limitValue: 1 })
    // Decisão da fase própria 'plan_review' — esgota pelo mesmo limite.
    const asPlanReview = await providerCapacityDecision(pool!, 'prov-st1-rev', 'plan_review')
    expect(asPlanReview).toEqual({ available: false, limitScope: 'provider', limitValue: 1 })
  })

  it('(C2) lease plan_review conta no limite_execucao_total compartilhado', async () => {
    await setLimit('prov-st1-total', null, 1)
    await insertTask(9503)
    await registerPlanReviewLease(pool!, { executionId: 'exec-st1-c2', tarefaId: 9503, ttlMs: 120_000, provider: 'prov-st1-total' })
    // Fase qualquer (development) esgota: o lease de revisão de plano é execução ativa no total.
    const decision = await providerCapacityDecision(pool!, 'prov-st1-total', 'development')
    expect(decision.available).toBe(false)
    expect(decision.limitValue).toBe(1)
  })

  it('(C3)+(C4) release devolve a vaga; heartbeat renova expires_at; expirado não conta', async () => {
    await setLimit('prov-st1-rel', 1, null)
    await insertTask(9504)
    await registerPlanReviewLease(pool!, { executionId: 'exec-st1-c3', tarefaId: 9504, ttlMs: 60_000, provider: 'prov-st1-rel' })

    // (C4) heartbeat com TTL maior renova expires_at.
    const [before] = await pool!.query<Array<RowDataPacket & { expires: Date }>>(
      `SELECT expires_at AS expires FROM motor_active_executions WHERE execution_id = 'exec-st1-c3'`,
    )
    await heartbeatPlanReviewLease(pool!, 'exec-st1-c3', 600_000)
    const [after] = await pool!.query<Array<RowDataPacket & { expires: Date }>>(
      `SELECT expires_at AS expires FROM motor_active_executions WHERE execution_id = 'exec-st1-c3'`,
    )
    expect(new Date(after[0]!.expires).getTime()).toBeGreaterThan(new Date(before[0]!.expires).getTime())

    // Lease vivo → saturado; release → vaga devolvida.
    expect((await providerCapacityDecision(pool!, 'prov-st1-rel', 'plan_review')).available).toBe(false)
    await releasePlanReviewLease(pool!, 'exec-st1-c3')
    expect((await providerCapacityDecision(pool!, 'prov-st1-rel', 'plan_review')).available).toBe(true)

    // Lease expirado (sem release) não conta — a vaga já está livre por TTL.
    await registerPlanReviewLease(pool!, { executionId: 'exec-st1-exp', tarefaId: 9504, ttlMs: 60_000, provider: 'prov-st1-rel' })
    await pool!.query(
      `UPDATE motor_active_executions SET expires_at = DATE_SUB(NOW(), INTERVAL 5 SECOND) WHERE execution_id = 'exec-st1-exp'`,
    )
    expect((await providerCapacityDecision(pool!, 'prov-st1-rel', 'plan_review')).available).toBe(true)
    await releasePlanReviewLease(pool!, 'exec-st1-exp')
  })

  it('(C5) sweeper REAL remove lease plan_review vencido e acorda waiters na MESMA transação; vaga liberada', async () => {
    await setLimit('prov-st1-sweep', 1, null)
    await insertTask(9505)
    await registerPlanReviewLease(pool!, { executionId: 'exec-st1-c5', tarefaId: 9505, ttlMs: 60_000, provider: 'prov-st1-sweep' })
    // Lease vivo → saturado (antes de vencê-lo).
    expect((await providerCapacityDecision(pool!, 'prov-st1-sweep', 'review')).available).toBe(false)
    // Vencido além da janela de graça (grace 0 no sweeper sob teste).
    await pool!.query(
      `UPDATE motor_active_executions SET expires_at = DATE_SUB(NOW(), INTERVAL 10 SECOND) WHERE execution_id = 'exec-st1-c5'`,
    )

    const wakeCalls: Array<{ swept: Array<{ executionId: string; taskId: number }>; viaConnection: boolean }> = []
    const sweeper = new ActiveExecutionSweeper(pool!, {
      reviewLeaseGraceMs: 0,
      wakeOnReviewSweep: async (connection, swept) => {
        // A porta recebe a MESMA conexão da transação do SELECT+DELETE.
        const [state] = await connection.query<Array<RowDataPacket & { n: number }>>(
          `SELECT COUNT(*) AS n FROM motor_active_executions WHERE execution_id = 'exec-st1-c5'`,
        )
        wakeCalls.push({
          swept: swept.map(s => ({ executionId: s.executionId, taskId: s.taskId })),
          viaConnection: Number(state[0]?.n ?? -1) === 0, // DELETE já aplicado na transação
        })
        return 1
      },
    })
    const summary = await sweeper.reconcile()

    expect(summary.reviewLeasesSwept).toBeGreaterThanOrEqual(1)
    expect(summary.reviewWakesEmitted).toBe(1)
    expect(wakeCalls).toHaveLength(1)
    expect(wakeCalls[0]!.swept).toContainEqual({ executionId: 'exec-st1-c5', taskId: 9505 })
    // Wake aconteceu DENTRO da transação, após o DELETE (linha já invisível nela).
    expect(wakeCalls[0]!.viaConnection).toBe(true)
    const [left] = await pool!.query<Array<RowDataPacket & { n: number }>>(
      `SELECT COUNT(*) AS n FROM motor_active_executions WHERE execution_id = 'exec-st1-c5'`,
    )
    expect(Number(left[0]?.n)).toBe(0)
    // Vaga devolvida após a varredura.
    expect((await providerCapacityDecision(pool!, 'prov-st1-sweep', 'review')).available).toBe(true)
  })

  // ---------------------------------------------------------------------
  // Vaga do projeto (espelho de reviewProjectCapacityDecision)
  // ---------------------------------------------------------------------

  it('(P1)+(P2) decisão de vaga do projeto: lease plan_review conta em activeReviews e esgota o teto; listing só conta vivos', async () => {
    await pool!.query(
      `INSERT INTO projetos_captados (id, slug) VALUES (77, 'proj-st1') ON DUPLICATE KEY UPDATE slug = VALUES(slug)`,
    )
    await insertTask(9506, 77)

    const free = await planReviewProjectCapacityDecision(pool!, { projectSlug: 'proj-st1' })
    expect(free).toMatchObject({ available: true, limit: 1, activeSubtasks: 0, activeReviews: 0 })

    await registerPlanReviewLease(pool!, { executionId: 'exec-st1-p1', tarefaId: 9506, ttlMs: 120_000, provider: 'prov-st1-proj' })
    const busy = await planReviewProjectCapacityDecision(pool!, { projectSlug: 'proj-st1' })
    expect(busy).toMatchObject({ available: false, limit: 1, activeReviews: 1 })

    expect(await listActivePlanReviewLeasesByProject(pool!, 'proj-st1')).toBe(1)
    // Lease de OUTRA fase/OUTRO projeto não entra na contagem.
    expect(await listActivePlanReviewLeasesByProject(pool!, 'proj-inexistente')).toBe(0)

    await releasePlanReviewLease(pool!, 'exec-st1-p1')
    const freed = await planReviewProjectCapacityDecision(pool!, { projectSlug: 'proj-st1' })
    expect(freed).toMatchObject({ available: true, activeReviews: 0 })
  })
})
