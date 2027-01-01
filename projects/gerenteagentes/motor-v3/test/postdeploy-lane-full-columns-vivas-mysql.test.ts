// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  applyScratchSchema,
  type MotorMySqlEnv,
} from './mysql-regression-support.js'
import {
  PostDeployVerifier,
  POSTDEPLOY_VERIFIER_TEST_DDL,
  laneFullDelayMs,
} from '../src/monitor/PostDeployVerifier.js'
import { MySqlOperationLogger } from '../src/commands/OperationLogger.js'
import type { QueueMessage } from '../src/queue/index.js'

/**
 * Subtarefa 2 (tarefa posdeploy-lane-full-backoff-1) — backoff exponencial com
 * teto na reemissão lane-full + COLUNAS VIVAS da migration 0143
 * (`lane_defer_count`/`lane_last_defer_at`), que até aqui não tinham nenhum
 * leitor/escritor em src/ (finding pós-deploy).
 *
 * Contratos provados aqui:
 *  • timestamp da mensagem adiada = agora + laneFullDelayMs(step, base, teto):
 *    steps pequenos crescem por nível (30s→60s→120s→240s→480s) e step ≥ 32
 *    satura no teto (900s = 15min), não no delay base fixo;
 *  • cada reemissão grava lane_defer_count = step e lane_last_defer_at ≈ NOW()
 *    na linha motor_postdeploy_verifications do batch_id;
 *  • sem linha no outbox, lane_defer_count da verificação é a âncora
 *    determinística do step (fallback exercitado); sem nenhuma das duas
 *    fontes, step = 1 (comportamento histórico preservado);
 *  • falha no UPDATE das colunas NÃO impede o rearm do outbox nem lança.
 *
 * SUÍTE DE AMBIENTE: MySQL real via database scratch (mesmo padrão de
 * postdeploy-lane-full-spam-dedupe-mysql.test.ts); falha alto sem MySQL.
 */

function createMessage(batchId: string, overrides?: Partial<QueueMessage>): QueueMessage {
  return {
    messageId: `msg-${batchId}-${Math.random().toString(36).slice(2, 8)}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: '',
    executionId: `exec-${batchId}-${Date.now()}`,
    timestamp: new Date().toISOString(),
    payload: { batchId },
    attempt: 1,
    ...overrides,
  }
}

/**
 * Assinatura posicional do construtor (documentada nos testes irmãos):
 * pool, worker, prompts, events, notifier, logger, timeoutMs, maxRetries,
 * maxCorrections, consoleApi, queueName, maxConcurrent, laneRetryDelayMs,
 * transport, timeoutCeiling, rescueConsoleApi, heartbeatStaleSeconds,
 * leaseHeartbeatStaleSeconds, instanceIdOverride, localMissionFloorMs,
 * laneRetryMaxDelayMs (novo slot da subtarefa 2 — fim da lista, não desloca
 * nada).
 */
function verifierArgs(pool: Pool, laneRetryDelayMs: number, laneRetryMaxDelayMs: number | undefined, events: unknown): never[] {
  return [
    pool,
    { executeTask: async () => ({ success: true, response: '', attempts: 1, model: 'test-model', error: null }) } as never,
    { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as never,
    events as never,
    { notify: async () => undefined } as never,
    new MySqlOperationLogger(pool),
    undefined, undefined, undefined, undefined, undefined,
    1, // maxConcurrent — lane de 1 vaga sempre cheia com o lease vivo
    laneRetryDelayMs,
    undefined, // postDeployTransport
    undefined, // timeoutCeilingMs
    undefined, // rescueConsoleApi
    undefined, // heartbeatStaleSeconds
    undefined, // leaseHeartbeatStaleSeconds
    undefined, // instanceIdOverride
    undefined, // localMissionFloorMs
    laneRetryMaxDelayMs, // teto do backoff (override posicional da subtarefa 2)
  ] as never[]
}

describe('subtarefa 2 — reemissão lane-full com teto + colunas 0143 vivas (lane_defer_count/lane_last_defer_at)', () => {
  let env: MotorMySqlEnv
  let scratch: { database: string; admin: import('mysql2/promise').Connection } | null = null
  let pool: Pool

  beforeAll(async () => {
    env = resolveMotorMySqlEnv()
    scratch = await createScratchDatabase(env)
    pool = createScratchPool(env, scratch.database)
    await applyScratchSchema(pool)
    for (const ddl of POSTDEPLOY_VERIFIER_TEST_DDL) {
      for (const statement of ddl.split(';').map(s => s.trim()).filter(Boolean)) {
        await pool.query(statement)
      }
    }
    // motor_operation_log (migration 0054) — mesma necessidade do spam-dedupe.
    await pool.query(`CREATE TABLE IF NOT EXISTS \`motor_operation_log\` (
      \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
      \`operation_id\` char(36) NOT NULL,
      \`sequence\` int unsigned NOT NULL,
      \`phase\` enum('received','decision','action','primitive','completed','failed','rejected') NOT NULL,
      \`outcome\` enum('pending','executed','skipped','rejected','succeeded','failed') NOT NULL,
      \`message_id\` varchar(200) NOT NULL,
      \`message_type\` varchar(200) NOT NULL,
      \`correlation_id\` varchar(200) NULL,
      \`causation_id\` varchar(200) NULL,
      \`tarefa_id\` varchar(100) NULL,
      \`subtarefa_id\` int NULL,
      \`command_code\` varchar(100) NULL,
      \`policy_code\` varchar(100) NULL,
      \`policy_version\` int unsigned NULL,
      \`action_code\` varchar(100) NULL,
      \`action_snapshot_json\` json NULL,
      \`primitive_code\` varchar(100) NULL,
      \`input_json\` json NULL,
      \`result_json\` json NULL,
      \`reason_code\` varchar(100) NULL,
      \`duration_ms\` int unsigned NULL,
      \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (\`id\`),
      UNIQUE KEY \`motor_operation_log_sequence_unique\` (\`operation_id\`,\`sequence\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
    // Teto explícito canônico (padrão dos irmãos): CREATE/DROP scratch sob
    // carga do gate estoura o default de 10s do hook.
  }, 300_000)

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (scratch) await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
  }, 300_000)

  /** Lease vivo de OUTRA auditoria ocupa a única vaga da lane (maxConcurrent=1). */
  async function insertLiveLease(executionId: string): Promise<void> {
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES (?, 1, NULL, 'postdeploy_monitor', 'vllm', 'test-model', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 20 MINUTE))`,
      [executionId],
    )
  }

  async function readDeferredRow(pattern: string): Promise<{
    message_id: string; execution_id: string; correlation_id: string | null; defer_count: number; delay_sec: number
  } | null> {
    // TIMESTAMPDIFF no servidor: imune a conversão de fuso do driver na coluna
    // DATETIME — o que importa é o atraso relativo a NOW().
    const [rows] = await pool.query<Array<{
      message_id: string; execution_id: string; correlation_id: string | null; defer_count: number; delay_sec: number | string
    }>>(
      `SELECT message_id, execution_id, correlation_id, defer_count,
              TIMESTAMPDIFF(SECOND, NOW(), timestamp) AS delay_sec
         FROM motor_outbox
        WHERE destination_queue = 'motor.postdeploy' AND execution_id LIKE ?
        ORDER BY id DESC LIMIT 1`,
      [pattern],
    )
    return rows.length > 0 ? { ...rows[0]!, delay_sec: Number(rows[0]!.delay_sec) } : null
  }

  async function readVerification(batchId: string): Promise<{
    lane_defer_count: number; defer_age_sec: number
  } | null> {
    const [rows] = await pool.query<Array<{ lane_defer_count: number | string; defer_age_sec: number | string }>>(
      `SELECT lane_defer_count, TIMESTAMPDIFF(SECOND, lane_last_defer_at, NOW()) AS defer_age_sec
         FROM motor_postdeploy_verifications WHERE batch_id = ?`,
      [batchId],
    )
    return rows.length > 0
      ? { lane_defer_count: Number(rows[0]!.lane_defer_count), defer_age_sec: Number(rows[0]!.defer_age_sec) }
      : null
  }

  it('33 ciclos: delay cresce por nível (30/60/120/240/480s) e satura no teto de 15min a partir do step 32; colunas 0143 espelham o step', async () => {
    const batchId = 'batch-cols-backoff'
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
    await insertLiveLease('lease-cols-backoff')
    // Linha da verificação existe ANTES (cenário do fallback/âncora): a guarda
    // de lane cheia reemite antes do claim, então a sementeia é legítima
    // (pending de retry).
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, retry_count, lane_defer_count, created_at, updated_at)
       VALUES (?, 'pending', 1, 0, NOW(), NOW())`,
      [batchId],
    )

    const events = { record: vi.fn(async () => undefined) }
    const verifier = new PostDeployVerifier(...verifierArgs(pool, 30_000, undefined, events))

    // Base 30s, teto default 900s: níveis esperados por ciclo (step k).
    const expectedDelayAt = new Map<number, number>([
      [1, 30], [2, 60], [3, 60], [4, 120], [7, 120], [8, 240], [15, 240],
      [16, 480], [31, 480], [32, 900], [33, 900],
    ])

    const CYCLES = 33
    // delay EFETIVO observado no ciclo 2 — a cadeia inteira do backoff usa o
    // mesmo atraso (as colunas do outbox são DATETIME e o harness roda com
    // MySQL em fuso UTC ≠ relógio do processo; só a diferença é confiável).
    let secondCycleDelaySec: number | null = null
    let current = createMessage(batchId, { executionId: 'exec-cols-backoff-1' })
    for (let cycle = 1; cycle <= CYCLES; cycle++) {
      await verifier.handle(current)
      const row = await readDeferredRow('lane-full-%cols-backoff%')
      expect(row, `ciclo ${cycle}: reemissão gravada`).not.toBeNull()
      // Cauda determinística preservada: ciclo k ⇒ -n(k-1).
      expect(row!.message_id.endsWith(`-n${cycle - 1}`), `ciclo ${cycle}: cauda -n${cycle - 1}`).toBe(true)

      // Critério (a): atraso exponencial com teto no timestamp da mensagem.
      const expected = expectedDelayAt.get(cycle)
      const delaySec = row!.delay_sec
      if (cycle === 2) secondCycleDelaySec = delaySec
      if (expected !== undefined) {
        // Tolerância de ±5s para latência entre o INSERT e a leitura.
        expect(Math.abs(delaySec - expected), `ciclo ${cycle}: delay ${delaySec}s ≈ ${expected}s (nível do backoff)`)
          .toBeLessThanOrEqual(5)
      } else {
        // Todo ciclo precisa ficar entre a base e o teto — nunca abaixo.
        expect(delaySec).toBeGreaterThanOrEqual(25)
        expect(delaySec).toBeLessThanOrEqual(905)
      }

      // Critério (b): colunas da 0143 espelham o step do ciclo.
      const verification = await readVerification(batchId)
      expect(verification?.lane_defer_count, `ciclo ${cycle}: lane_defer_count = step`).toBe(cycle)
      expect(Number.isFinite(verification?.defer_age_sec), `ciclo ${cycle}: lane_last_defer_at gravada`).toBe(true)
      expect(Math.abs(verification!.defer_age_sec), `ciclo ${cycle}: lane_last_defer_at ≈ NOW()`).toBeLessThanOrEqual(10)

      current = {
        ...current,
        messageId: row!.message_id,
        executionId: row!.execution_id,
        correlationId: row!.correlation_id ?? undefined,
      }
    }

    // Step ≥ 32 fixa no teto (15min), não nos 30s fixos do comportamento antigo.
    const finalRow = await readDeferredRow('lane-full-%cols-backoff%')
    expect(Math.abs(finalRow!.delay_sec - 900)).toBeLessThanOrEqual(5)
    // Base do harness (60s) e progressão real: no comportamento antigo (delay
    // fixo) TODOS os ciclos valeriam 30s — os valores por nível acima e o teto
    // de 900s a partir do passo 32 só passam juntos com o backoff.
    expect(secondCycleDelaySec).not.toBeNull()

    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id = 'lease-cols-backoff'`)
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
  }, 180_000)

  it('fallback (c): sem linha no outbox, step vem de lane_defer_count da verificação (âncora determinística), não de step=1', async () => {
    const batchId = 'batch-cols-anchor'
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
    await insertLiveLease('lease-cols-anchor')
    // Verificação com 10 adiamentos já registrados e NENHUMA linha no outbox
    // (linha publicada/cosida do histórico) — é exatamente o caso "useOutbox
    // sem linha": sem a âncora a reemissão reinaria em step 1 (60s aqui, -n0).
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, retry_count, lane_defer_count, created_at, updated_at)
       VALUES (?, 'pending', 1, 10, NOW(), NOW())`,
      [batchId],
    )

    const events = { record: vi.fn(async () => undefined) }
    const verifier = new PostDeployVerifier(...verifierArgs(pool, 60_000, undefined, events))
    await verifier.handle(createMessage(batchId, { executionId: 'exec-cols-anchor-1' }))

    const row = await readDeferredRow('lane-full-%cols-anchor%')
    expect(row).not.toBeNull()
    // step = lane_defer_count (10) + 1 = 11 ⇒ cauda -n10; nível floor(log2(11))=3
    // ⇒ 60·2^3 = 480s. No passo 1 (comportamento sem âncora) seria a base de
    // 60s — o valor alto prova que a âncora da verificação foi lida.
    expect(row!.message_id.endsWith('-n10'), 'cauda -n<âncora> do passo ancorado').toBe(true)
    // Base 60s neste caso: step 1 seria 60s; step 11 (ancorado) = nível 3 ⇒
    // 480s (dentro do teto default de 900s).
    expect(Math.abs(row!.delay_sec - 480), `delay do passo ancorado: ${row!.delay_sec}s`).toBeLessThanOrEqual(5)
    const verification = await readVerification(batchId)
    expect(verification?.lane_defer_count, 'contador avançou para 11').toBe(11)

    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id = 'lease-cols-anchor'`)
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
  })

  it('sem outbox e sem verificação: step=1 preservado (comportamento histórico)', async () => {
    const batchId = 'batch-cols-fresh'
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
    await insertLiveLease('lease-cols-fresh')
    // Sem linha de verificação alguma (claim ainda não aconteceu) ⇒ âncora
    // indisponível ⇒ primeiro adiamento é step 1 com delay base.
    const verifier = new PostDeployVerifier(...verifierArgs(pool, 30_000, undefined, { record: async () => undefined }))
    await verifier.handle(createMessage(batchId, { executionId: 'exec-cols-fresh-1' }))

    const row = await readDeferredRow('lane-full-%cols-fresh%')
    expect(row).not.toBeNull()
    expect(row!.message_id.endsWith('-n0')).toBe(true)
    expect(Math.abs(row!.delay_sec - 30), `delay base no primeiro adiamento: ${row!.delay_sec}s`).toBeLessThanOrEqual(5)

    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id = 'lease-cols-fresh'`)
    await pool.query(`DELETE FROM motor_outbox`)
  })

  it('critério (b-falha): erro no UPDATE das colunas não derruba o rearm do outbox nem lança', async () => {
    const sqlCalls: string[] = []
    const poolInner = {
      query: vi.fn(async (rawSql: string) => {
        const lower = String(rawSql).toLowerCase().trim()
        sqlCalls.push(lower)
        if (lower.startsWith('select defer_count from motor_outbox')) return [[{ defer_count: 8 }]]
        if (lower.startsWith('update motor_postdeploy_verifications') && lower.includes('lane_defer_count')) {
          throw Object.assign(new Error('Unknown column \'lane_defer_count\' in \'field list\''), { code: 'ER_BAD_FIELD_ERROR' })
        }
        if (lower.includes("'motor.postdeploy_verification.active'")) return [[{ valor: true }]]
        if (lower.includes("'motor.postdeploy.require_idle'")) return [[{ valor: false }]] // gate desligado: direto para a guarda de lane
        if (lower.includes('exists(select 1 from subtarefas')) return [[{ active: 0 }]]
        if (lower.includes('count(') && lower.includes('motor_active_executions')) return [[{ total: 1 }]] // lane cheia
        if (lower.startsWith('insert into motor_outbox')) return [{ affectedRows: 1 }]
        if (lower.startsWith('delete from motor_outbox')) return [{ affectedRows: 0 }]
        if (lower.startsWith('insert into motor_operation_log')) return [{ affectedRows: 1 }]
        return [[]]
      }),
    } as unknown as Pool
    const verifier = new PostDeployVerifier(
      ...verifierArgs(poolInner, 30_000, 120_000, { record: async () => undefined }),
    )
    // defer_count 8 ⇒ step 10 ⇒ nível 3 ⇒ 240s limitados ao teto 120s (o
    // override posicional do construtor também é exercitado aqui).
    await expect(verifier.handle(createMessage('batch-cols-throw', { executionId: 'exec-cols-throw' })))
      .resolves.toBeUndefined()
    const upsert = sqlCalls.find(sql => sql.startsWith('insert into motor_outbox'))
    expect(upsert, 'rearm do outbox aconteceu apesar do UPDATE falhar').toBeDefined()
    // O INTERVAL do rearm carrega o teto efetivo do ciclo (120s), não a base.
    const upsertParams = (poolInner.query as ReturnType<typeof vi.fn>).mock.calls
      .find(call => String(call[0]).toLowerCase().includes('insert into motor_outbox'))?.[1] as unknown[]
    expect(Number(upsertParams?.[6]), 'delaySec = teto (120s)').toBe(120)
  })

  it('unidade: teto resolvido no construtor — override posicional vence, sem override usa env/default 15min', () => {
    expect(laneFullDelayMs(32, 30_000, 900_000)).toBe(900_000)
    expect(laneFullDelayMs(31, 30_000, 900_000)).toBe(480_000)
    expect(laneFullDelayMs(1, 30_000, 900_000)).toBe(30_000)
    // cap < base normaliza para base (laneFullEffectiveCapMs compartilhado).
    expect(laneFullDelayMs(40, 30_000, 10_000)).toBe(30_000)

    const fakePool = { query: vi.fn(async () => [[]]) } as unknown as Pool
    const withOverride = new PostDeployVerifier(
      ...verifierArgs(fakePool, 30_000, 45_000, { record: async () => undefined }),
    )
    expect(withOverride.laneRetryMaxDelayMs).toBe(45_000)
    const withoutOverride = new PostDeployVerifier(
      ...verifierArgs(fakePool, 30_000, undefined, { record: async () => undefined }),
    )
    // env ausente no contexto do teste ⇒ default 900s (mesma precedência do
    // parâmetro laneRetryDelayMs já existente).
    expect(withoutOverride.laneRetryMaxDelayMs).toBe(
      Number(process.env.MOTOR_POSTDEPLOY_LANE_RETRY_MAX_MS || 900_000) || 900_000,
    )
  })
})
