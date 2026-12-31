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
 * Migration `0151_postdeploy_verifications_wall_limbo_terminal` (R5 — subtarefa
 * 4, tarefa "Hardening verificacao-pos-deploy: parede fisica nao e morte"):
 * estado terminal nomeado 'awaiting_human' no ENUM de
 * `motor_postdeploy_verifications.status` + backfill do backlog historico do
 * limbo (pending + veredito-portador-de-parede + retry_count >= 1).
 *
 * SUÍTE DE AMBIENTE: a metade MySQL roda contra servidor REAL do motor
 * (database scratch isolada; falha alto sem MySQL — sem skip silencioso),
 * mesmo padrão de `postdeploy-wall-budget-extends-migration-0150-mysql.test.ts`.
 * A metade estática (arquivo + journal) não depende de ambiente.
 *
 * O que a migration promete e este teste trava:
 *  - o ENUM passa a conter 'awaiting_human' AO FIM (aditivo — valores e ordem
 *    existentes preservados; default continua 'pending');
 *  - linhas pré-existentes sobrevivem intactas (nenhuma linha fora do limbo é
 *    tocada pelo backfill);
 *  - backfill: limbo pending+parede+retry>=1 → 'awaiting_human' com verdict_json
 *    PRESERVADO; linha nao-parede, linha retry=0 e linha com verdict_json de
 *    TEXTO INVÁLIDO (JSON_VALID falso — nao pode abortar a migration) ficam
 *    intocadas;
 *  - IDEMPOTÊNCIA: re-execução é no-op (MODIFY estrutural + UPDATE não encontra
 *    mais linhas pending do limbo);
 *  - journal registra 0151 exatamente uma vez, depois de 0150, idx==posição
 *    e `when` estritamente crescente — posição relativa, NÃO "ao FIM":
 *    migrations novas podem ser empilhadas depois desta sem quebrar o assert;
 *  - rollback documentado no cabeçalho restaura o ENUM sem 'awaiting_human'
 *    (re-pendurando as linhas antes, como o comentário prescreve).
 */

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0151_postdeploy_verifications_wall_limbo_terminal.sql', import.meta.url))
const JOURNAL_FILE = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
const BASE_TABLE_FILE = fileURLToPath(new URL('../../migrations/0082_postdeploy_verifications.sql', import.meta.url))
const TAG = '0151_postdeploy_verifications_wall_limbo_terminal'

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

async function applyMigration(pool: Pool): Promise<void> {
  for (const statement of await migrationStatements()) {
    await pool.query(statement)
  }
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
  // Estado PRÉ-0151: CREATE TABLE da 0082 + ALTERs estruturais 0138/0143
  // (ENUM com 'running'+'stale', sem 'awaiting_human') + dados do mundo real.
  const baseRaw = await readFile(BASE_TABLE_FILE, 'utf8')
  const createTable = baseRaw
    .split('--> statement-breakpoint')
    .map(stripSqlComments)
    .filter(s => s.length > 0 && s.toUpperCase().includes('CREATE TABLE'))
    .join(';\n')
  await pool.query(createTable)
  await pool.query(
    `ALTER TABLE motor_postdeploy_verifications
        MODIFY COLUMN status ENUM('pending','running','consistent','incongruent','inconclusive','failed','stale') NOT NULL DEFAULT 'pending'`,
  )
  // (1) limbo clássico: pending + veredito de parede + retry>=1 → backfill.
  await pool.query(
    `INSERT INTO motor_postdeploy_verifications (batch_id, status, verdict_json, retry_count)
     VALUES ('batch-limbo', 'pending', '{"wall":true,"signature":"output_limit"}', 1)`,
  )
  // (2) veredito do MODELO (sem assinatura de parede) — não pode ser tocada.
  await pool.query(
    `INSERT INTO motor_postdeploy_verifications (batch_id, status, verdict_json, retry_count)
     VALUES ('batch-model-verdict', 'pending', '{"status":"INCONGRUENTE","findings":[],"parseable":true}', 3)`,
  )
  // (3) pending + parede + retry_count=0 — limbo NÃO é este (caso legítimo de
  //     1ª rodada com veredito órfão; MANUAL_PROMOTION/HUMAN_REDO cobrem) — intocada.
  await pool.query(
    `INSERT INTO motor_postdeploy_verifications (batch_id, status, verdict_json, retry_count)
     VALUES ('batch-retry-zero', 'pending', '{"wall":true,"signature":"run_timeout"}', 0)`,
  )
  // (4) verdict_json TEXTO NÃO-JSON — JSON_VALID=0; a migration NÃO pode abortar.
  await pool.query(
    `INSERT INTO motor_postdeploy_verifications (batch_id, status, verdict_json, retry_count)
     VALUES ('batch-invalid-json', 'pending', 'resposta crua nao-json do worker', 2)`,
  )
  // (5) terminal histórica ('failed') — fora do predicate (status<>pending).
  await pool.query(
    `INSERT INTO motor_postdeploy_verifications (batch_id, status, verdict_json, retry_count)
     VALUES ('batch-failed', 'failed', '{"wall":true,"signature":"postdeploy_wall_exhausted"}', 5)`,
  )
})

afterAll(async () => {
  if (pool) await pool.end().catch(() => {})
  if (admin && scratchDb) await dropScratchDatabase(admin, scratchDb).catch(() => {})
})

describe('migration 0151 — estática (arquivo + journal)', () => {
  it('arquivo existe com ALTER do ENUM (aditivo ao fim) + backfill guardado por JSON_VALID', async () => {
    const statements = await migrationStatements()
    expect(statements.length).toBe(2)
    const alter = statements[0]!
    expect(alter.toUpperCase()).toContain('ALTER TABLE')
    expect(alter).toContain("'awaiting_human'")
    // Aditivo ao FIM: a ordem anterior preservada termina em 'stale' antes do novo.
    expect(alter.indexOf("'stale'")).toBeLessThan(alter.indexOf("'awaiting_human'"))
    const backfill = statements[1]!
    expect(backfill.toUpperCase()).toContain('UPDATE')
    expect(backfill).toContain("'pending'")
    expect(backfill).toContain("'awaiting_human'")
    expect(backfill.toUpperCase()).toContain('JSON_VALID')
    expect(backfill).toContain("'output_limit'")
    expect(backfill).toContain("'context_compaction'")
    expect(backfill).toContain("'run_timeout'")
    expect(backfill).toContain("'postdeploy_wall_exhausted'")
    // Rollback documentado no cabeçalho (comentário — fora dos statements).
    const raw = await readFile(MIGRATION_FILE, 'utf8')
    expect(raw).toContain('ROLLBACK DOCUMENTADO')
    expect(raw).toContain("SET `status` = 'pending'")
  })

  it('journal registra 0151 exatamente uma vez, após 0150, idx==posição e when crescente', async () => {
    const journal = JSON.parse(await readFile(JOURNAL_FILE, 'utf8')) as { entries: Array<{ idx: number; tag: string; when: number }> }
    const hits = journal.entries.filter(e => e.tag === TAG)
    expect(hits).toHaveLength(1)
    const position = journal.entries.findIndex(e => e.tag === TAG)
    // Generalizado (R5 — merge base→feat): assim como o teste da 0149 foi
    // generalizado quando a 0150 chegou e o da 0150 quando a 0151 chegou,
    // exigir "ao FIM" quebraria a cada migration nova empilhada depois.
    // A posição relativa continua travada: 0151 existe, vem DEPOIS de
    // 0150_postdeploy_wall_budget_extends, idx==posição para TODAS as
    // entradas (forEach abaixo) + `when` estritamente crescente sobre a
    // entrada anterior — nenhuma reordenação é possível sem violar um assert.
    expect(position).toBeGreaterThan(-1)
    expect(hits[0]!.idx).toBe(position)
    const prevPos = journal.entries.findIndex(e => e.tag === '0150_postdeploy_wall_budget_extends')
    expect(prevPos).toBeGreaterThan(-1)
    expect(position).toBeGreaterThan(prevPos)
    const prev = journal.entries[position - 1]
    expect(hits[0]!.when).toBeGreaterThan(prev.when)
    journal.entries.forEach((e, i) => expect(e.idx).toBe(i))
  })
})

describe('migration 0151 — MySQL real (apply/backfill/idempotência/revert)', () => {
  it('apply: ENUM ganha awaiting_human e o backfill terminaliza SOMENTE o limbo', async () => {
    await applyMigration(pool!)

    const [columns] = await pool!.query<Array<{ COLUMN_TYPE: string }>>(
      `SELECT COLUMN_TYPE FROM information_schema.columns
        WHERE table_schema = DATABASE()
          AND table_name = 'motor_postdeploy_verifications'
          AND column_name = 'status'`,
    )
    expect(columns).toHaveLength(1)
    expect(columns[0]!.COLUMN_TYPE).toContain('awaiting_human')
    expect(columns[0]!.COLUMN_TYPE).toContain('stale') // ordem aditiva preservada

    const [rows] = await pool!.query<Array<{ batch_id: string; status: string; verdict_json: string | null; retry_count: number }>>(
      `SELECT batch_id, status, verdict_json, retry_count FROM motor_postdeploy_verifications ORDER BY batch_id`,
    )
    const byId = new Map(rows.map(r => [r.batch_id, r]))
    // (1) limbo → terminal nomeado, evidência preservada.
    expect(byId.get('batch-limbo')!.status).toBe('awaiting_human')
    expect(JSON.parse(byId.get('batch-limbo')!.verdict_json as string).signature).toBe('output_limit')
    expect(byId.get('batch-limbo')!.retry_count).toBe(1)
    // (2) veredito do modelo: intocada.
    expect(byId.get('batch-model-verdict')!.status).toBe('pending')
    // (3) retry_count=0: intocada (limbo exige retries esgotados).
    expect(byId.get('batch-retry-zero')!.status).toBe('pending')
    // (4) JSON inválido: intocada e migration NÃO abortou.
    expect(byId.get('batch-invalid-json')!.status).toBe('pending')
    // (5) terminal histórica: intocada.
    expect(byId.get('batch-failed')!.status).toBe('failed')
  })

  it('re-execução é no-op (idempotência: MODIFY estrutural + UPDATE sem alvos)', async () => {
    await applyMigration(pool!)
    const [rows] = await pool!.query<Array<{ batch_id: string; status: string }>>(
      `SELECT batch_id, status FROM motor_postdeploy_verifications ORDER BY batch_id`,
    )
    const byId = new Map(rows.map(r => [r.batch_id, r]))
    expect(byId.get('batch-limbo')!.status).toBe('awaiting_human')
    expect(byId.get('batch-model-verdict')!.status).toBe('pending')
    expect(byId.get('batch-retry-zero')!.status).toBe('pending')
    expect(byId.get('batch-invalid-json')!.status).toBe('pending')
    expect(byId.get('batch-failed')!.status).toBe('failed')
  })

  it('novo valor é gravável pelo código pós-apply (CAS pending→awaiting_human casa)', async () => {
    await pool!.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, verdict_json, retry_count)
       VALUES ('batch-codigo', 'pending', '{"wall":true,"signature":"context_compaction"}', 4)`,
    )
    const [upd] = await pool!.query(
      `UPDATE motor_postdeploy_verifications
          SET status = 'awaiting_human'
        WHERE batch_id = 'batch-codigo' AND status = 'pending' AND retry_count >= 1`,
    )
    // mysql2/promise devolve ResultSetHeader (objeto, não array) para UPDATE.
    expect((upd as unknown as { affectedRows?: number }).affectedRows).toBe(1)
  })

  it('rollback documentado (re-pendura terminais + ENUM sem awaiting_human) restaura o estado pré-migration', async () => {
    await pool!.query(`UPDATE motor_postdeploy_verifications SET status = 'pending' WHERE status = 'awaiting_human'`)
    await pool!.query(
      `ALTER TABLE motor_postdeploy_verifications
          MODIFY COLUMN status ENUM('pending','running','consistent','incongruent','inconclusive','failed','stale') NOT NULL DEFAULT 'pending'`,
    )
    const [columns] = await pool!.query<Array<{ COLUMN_TYPE: string }>>(
      `SELECT COLUMN_TYPE FROM information_schema.columns
        WHERE table_schema = DATABASE()
          AND table_name = 'motor_postdeploy_verifications'
          AND column_name = 'status'`,
    )
    expect(columns[0]!.COLUMN_TYPE).not.toContain('awaiting_human')
    const [rows] = await pool!.query<Array<{ batch_id: string; status: string }>>(
      `SELECT batch_id, status FROM motor_postdeploy_verifications WHERE batch_id IN ('batch-limbo','batch-codigo')`,
    )
    expect(rows).toHaveLength(2)
    expect(rows.every(r => r.status === 'pending')).toBe(true)
  })
})
