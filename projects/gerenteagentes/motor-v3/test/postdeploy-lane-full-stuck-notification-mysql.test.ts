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
  LANE_FULL_PREFIX,
} from '../src/monitor/PostDeployVerifier.js'
import { MySqlOperationLogger } from '../src/commands/OperationLogger.js'
import type { QueueMessage } from '../src/queue/index.js'

/**
 * Subtarefa 3 (tarefa posdeploy-lane-full-backoff-1) — PRODUTOR da notificação
 * `postdeploy_lane_stuck` na exaustão do backoff. Antes desta subtarefa a
 * string 'lane_stuck' só existia em comentários e em simulação de teste com
 * `extraTokens` injetados manualmente; nenhum chamador de produção a emitia.
 *
 * Contratos provados aqui (tudo via `handle()` com lane ocupada — o produtor
 * é interno a `reemitLaneFull`, nenhum caller precisa injetar extraTokens):
 *  • na PRIMEIRA reemissão exausta do ciclo (transição step-1 não exausto →
 *    step exausto) o token 'lane_stuck' entra no estado: cauda `-d` própria,
 *    UMA linha extra em motor_operation_log com transition='lane_stuck' e UM
 *    evento 'postdeploy_lane_stuck' na tarefa do batch;
 *  • reemissões exaustas subsequentes do MESMO ciclo (step maior) NÃO repetem
 *    log/evento de stuck — a cauda `-d` fica estável com o token incluído e o
 *    rearm continua na mesma linha do outbox;
 *  • o rearm em exaustão mantém status 'pending' com timestamp ≈ agora+teto
 *    (a lane nunca para de reemitir — continua viva);
 *  • o step continua progredindo após a transição (a leitura da linha viva
 *    considera a variante exausta da chave — sem âncora a contagem reiniciaria
 *    e o anúncio poderia repetir).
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
 * laneRetryMaxDelayMs.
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
    laneRetryMaxDelayMs, // teto do backoff
  ] as never[]
}

describe('subtarefa 3 — produtor de postdeploy_lane_stuck na exaustão do backoff (transição única, sem repetição)', () => {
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
    // motor_operation_log (migration 0054) não faz parte do scratch canônico:
    // criado aqui para contar as linhas de auditoria do adiamento (mesmo
    // padrão do postdeploy-lane-full-spam-dedupe-mysql.test.ts).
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
    // Teto explícito ≥300s (padrão canônico): CREATE DATABASE scratch + schema
    // sob carga do gate (MySQL compartilhado) estoura o hookTimeout global.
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

  async function readDeferredRows(pattern: string): Promise<Array<{
    message_id: string; execution_id: string; correlation_id: string | null; defer_count: number; status: string; delay_sec: number
  }>> {
    const [rows] = await pool.query<Array<{
      message_id: string; execution_id: string; correlation_id: string | null; defer_count: number; status: string; delay_sec: number | string
    }>>(
      `SELECT message_id, execution_id, correlation_id, defer_count, status,
              TIMESTAMPDIFF(SECOND, NOW(), timestamp) AS delay_sec
         FROM motor_outbox
        WHERE destination_queue = 'motor.postdeploy' AND execution_id LIKE ?
        ORDER BY id ASC`,
      [pattern],
    )
    return rows.map(r => ({ ...r, delay_sec: Number(r.delay_sec) }))
  }

  async function laneFullLogRows(): Promise<Array<{ result_json: unknown }>> {
    const [rows] = await pool.query<Array<{ result_json: unknown }>>(
      `SELECT result_json FROM motor_operation_log
        WHERE reason_code = 'postdeploy_lane_full' ORDER BY id ASC`,
    )
    return rows
  }

  function asResult(row: { result_json: unknown } | undefined): Record<string, unknown> {
    const value = row?.result_json
    if (value == null) return {}
    if (typeof value === 'string') return JSON.parse(value) as Record<string, unknown>
    return value as Record<string, unknown>
  }

  /** Entrega a fila viva de volta ao verifier: replicar o OutboxPublisher. */
  async function feedBackDeferredRow(current: QueueMessage, row: {
    message_id: string; execution_id: string; correlation_id: string | null
  }): Promise<QueueMessage> {
    return {
      ...current,
      messageId: row.message_id,
      executionId: row.execution_id,
      correlationId: row.correlation_id ?? undefined,
    }
  }

  it('ciclo completo base=1s/teto=2s até step 8: stuck anunciado UMA vez (step 2), log+evento únicos, rearm vivo no teto sem repetição', async () => {
    const batchId = 'batch-stuck-1'
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
    await insertLiveLease('lease-stuck-1')

    const events = { record: vi.fn(async () => undefined) }
    // base 1s, teto 2s: step 1 → 1s (não exausto); step ≥ 2 → 2s (exausto).
    const verifier = new PostDeployVerifier(...verifierArgs(pool, 1_000, 2_000, events))

    const CYCLES = 8
    let current = createMessage(batchId, { executionId: 'exec-stuck-1' })
    let stuckCycle: number | null = null
    let plainCorrelation: string | null = null
    let stuckCorrelation: string | null = null
    for (let cycle = 1; cycle <= CYCLES; cycle++) {
      await verifier.handle(current)
      const rows = await readDeferredRows('lane-full-%stuck-1%')
      // SEMPRE uma única linha viva (a transição de chave limpa a relíquia).
      expect(rows.length, `ciclo ${cycle}: exatamente uma linha de adiamento`).toBe(1)
      const row = rows[0]!
      if (cycle === 1) plainCorrelation = row.correlation_id
      if (row.correlation_id !== plainCorrelation) {
        stuckCorrelation ??= row.correlation_id
        stuckCycle ??= cycle
      }
      // A cadeia viva é sempre a linha do ciclo (cauda -n(k-1)).
      expect(row.message_id.endsWith(`-n${cycle - 1}`), `ciclo ${cycle}: cauda -n${cycle - 1}`).toBe(true)
      expect(Number(row.defer_count), `ciclo ${cycle}: defer_count = step-1`).toBe(cycle - 1)
      current = await feedBackDeferredRow(current, row)

      const stuckCalls = (events.record as ReturnType<typeof vi.fn>).mock.calls
        .filter(call => call[1] === 'postdeploy_lane_stuck')
      const stuckLogs = (await laneFullLogRows()).filter(r => asResult(r).transition === 'lane_stuck')
      if (cycle < 2) {
        // Antes da exaustão: nada de stuck.
        expect(stuckCalls.length).toBe(0)
        expect(stuckLogs.length).toBe(0)
      } else {
        // Depois: exatamente UM anúncio, invariante em todos os ciclos.
        expect(stuckCalls.length, `ciclo ${cycle}: um único evento de stuck`).toBe(1)
        expect(stuckLogs.length, `ciclo ${cycle}: uma única linha de log de stuck`).toBe(1)
      }
    }

    // Transição exatamente no primeiro ciclo exausto (step 2 do ciclo ⇒ ciclo 2).
    expect(stuckCycle, 'stuck anunciado na primeira reemissão exausta').toBe(2)
    expect(stuckCorrelation).not.toBeNull()
    expect(stuckCorrelation).not.toBe(plainCorrelation)

    // Critério 3: rearm em exaustão mantém pending com timestamp ≈ agora+teto
    // (2s) — a lane continua viva, nunca para de reemitir.
    const finalRows = await readDeferredRows('lane-full-%stuck-1%')
    expect(finalRows.length).toBe(1)
    expect(finalRows[0]!.status).toBe('pending')
    expect(finalRows[0]!.delay_sec).toBeGreaterThanOrEqual(1)
    expect(finalRows[0]!.delay_sec).toBeLessThanOrEqual(7)

    // Payload do evento canônico (tarefa do batch).
    const stuckCall = (events.record as ReturnType<typeof vi.fn>).mock.calls
      .find(call => call[1] === 'postdeploy_lane_stuck')!
    expect(stuckCall[0]).toBe(`batch:${batchId}`)
    const stuckPayload = stuckCall[3] as Record<string, unknown>
    expect(Number(stuckPayload.deferCount)).toBe(2)
    expect(Number(stuckPayload.capMs)).toBe(2_000)
    expect(Number(stuckPayload.delayMs)).toBe(2_000)

    // O gating histórico continua: eventos 'postdeploy_lane_full' apenas em
    // passos visíveis (potências de 2: 1,2,4,8) — o anúncio extra de stuck não
    // contamina o dedupe por nível.
    const laneFullCalls = (events.record as ReturnType<typeof vi.fn>).mock.calls
      .filter(call => call[1] === 'postdeploy_lane_full')
    expect(laneFullCalls.map(call => Number((call[3] as { deferCount: number }).deferCount))).toEqual([1, 2, 4, 8])

    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id = 'lease-stuck-1'`)
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
  }, 180_000)

  it('âncora exausta (lane_defer_count=31, sem linha no outbox): step 32 anuncia stuck; ciclo seguinte continua 33 sem repetir e sem resetar o contador', async () => {
    const batchId = 'batch-stuck-2'
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
    await insertLiveLease('lease-stuck-2')
    // 31 adiamentos já registrados e NENHUMA linha no outbox (publicada/colhida):
    // a âncora da verificação (subtarefa 2) dá step 32 — exatamente o degrau em
    // que base 30s/teto 15min satura (900s).
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, retry_count, lane_defer_count, created_at, updated_at)
       VALUES (?, 'pending', 1, 31, NOW(), NOW())`,
      [batchId],
    )

    const events = { record: vi.fn(async () => undefined) }
    const verifier = new PostDeployVerifier(...verifierArgs(pool, 30_000, 900_000, events))

    let current = createMessage(batchId, { executionId: 'exec-stuck-2' })
    await verifier.handle(current)
    let rows = await readDeferredRows('lane-full-%stuck-2%')
    expect(rows.length).toBe(1)
    expect(rows[0]!.correlation_id?.startsWith(`${LANE_FULL_PREFIX}i`)).toBe(true)
    expect(Number(rows[0]!.defer_count)).toBe(31) // step 32 - 1
    // Em exaustão: pending com atraso no teto (15min ± tolerância de leitura).
    expect(rows[0]!.status).toBe('pending')
    expect(Math.abs(rows[0]!.delay_sec - 900)).toBeLessThanOrEqual(5)
    const stuckCalls1 = (events.record as ReturnType<typeof vi.fn>).mock.calls
      .filter(call => call[1] === 'postdeploy_lane_stuck')
    expect(stuckCalls1.length).toBe(1)
    const stuckCorrelation = rows[0]!.correlation_id
    const firstLogRows = await laneFullLogRows()
    const stuckLogs1 = firstLogRows.filter(r => asResult(r).transition === 'lane_stuck')
    expect(stuckLogs1.length).toBe(1)
    expect(Number(asResult(stuckLogs1[0]).deferCount)).toBe(32)

    // Ciclo seguinte: a linha viva está na VARIANTE exausta da chave — a leitura
    // precisa considerá-la (senão o step reinicia via âncora e a mensagem fica
    // presa em ping-pong de chaves com re-anúncio a cada ciclo).
    current = await feedBackDeferredRow(current, rows[0]!)
    await verifier.handle(current)
    rows = await readDeferredRows('lane-full-%stuck-2%')
    expect(rows.length).toBe(1)
    expect(rows[0]!.correlation_id).toBe(stuckCorrelation) // cauda -d estável
    expect(Number(rows[0]!.defer_count)).toBe(32) // step 33 — progressão, não reset
    expect(rows[0]!.status).toBe('pending')
    expect(Math.abs(rows[0]!.delay_sec - 900)).toBeLessThanOrEqual(5)
    const stuckCalls2 = (events.record as ReturnType<typeof vi.fn>).mock.calls
      .filter(call => call[1] === 'postdeploy_lane_stuck')
    expect(stuckCalls2.length, 'reemissão exausta subsequente não repete o evento').toBe(1)
    const stuckLogs2 = (await laneFullLogRows()).filter(r => asResult(r).transition === 'lane_stuck')
    expect(stuckLogs2.length, 'reemissão exausta subsequente não repete a linha de log').toBe(1)

    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id = 'lease-stuck-2'`)
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
  }, 180_000)

  it('tokens do chamador preservados: extraTokens explícitos continuam forçando transição e o stuck entra junto em exaustão sem duplicar anúncios', async () => {
    const batchId = 'batch-stuck-3'
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
    await insertLiveLease('lease-stuck-3')

    const events = { record: vi.fn(async () => undefined) }
    const verifier = new PostDeployVerifier(...verifierArgs(pool, 1_000, 2_000, events))
    const reemit = (verifier as unknown as {
      reemitLaneFull(message: QueueMessage, state?: { reasonCode?: string; extraTokens?: string[] }): Promise<void>
    }).reemitLaneFull.bind(verifier)

    // Pré-exaustão com token do chamador: transição forçada normal, SEM stuck.
    const message = createMessage(batchId, { executionId: 'exec-stuck-3' })
    await reemit(message, { reasonCode: 'postdeploy_lane_full', extraTokens: ['stale_owner'] })
    let rows = await readDeferredRows('lane-full-%stuck-3%')
    expect(rows.length).toBe(1)
    const plainCorrelation = rows[0]!.correlation_id
    let stuckCalls = (events.record as ReturnType<typeof vi.fn>).mock.calls
      .filter(call => call[1] === 'postdeploy_lane_stuck')
    expect(stuckCalls.length).toBe(0)

    // Ciclo exausto (defer_count 0 ⇒ step 2 ≥ teto): transição única de stuck;
    // a chave incorpora os dois tokens (ordem canônica da assinatura).
    await reemit(message, { reasonCode: 'postdeploy_lane_full', extraTokens: ['stale_owner'] })
    rows = await readDeferredRows('lane-full-%stuck-3%')
    expect(rows.length).toBe(1)
    expect(rows[0]!.correlation_id).not.toBe(plainCorrelation)
    const stuckCorrelation = rows[0]!.correlation_id
    stuckCalls = (events.record as ReturnType<typeof vi.fn>).mock.calls
      .filter(call => call[1] === 'postdeploy_lane_stuck')
    expect(stuckCalls.length).toBe(1)
    const transitionRows = (await laneFullLogRows())
      .map(r => asResult(r).transition)
      .filter(Boolean)
    expect(transitionRows).toContain('stale_owner+lane_stuck')

    // Terceiro ciclo: continua exausto com a MESMA cauda -d (stable), sem novo
    // anúncio de stuck; o token do chamador sozinho não força repetição.
    await reemit(message, { reasonCode: 'postdeploy_lane_full', extraTokens: ['stale_owner'] })
    rows = await readDeferredRows('lane-full-%stuck-3%')
    expect(rows.length).toBe(1)
    expect(rows[0]!.correlation_id).toBe(stuckCorrelation)
    stuckCalls = (events.record as ReturnType<typeof vi.fn>).mock.calls
      .filter(call => call[1] === 'postdeploy_lane_stuck')
    expect(stuckCalls.length, 'stuck não re-anuncia em ciclos exaustos do mesmo estado').toBe(1)

    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id = 'lease-stuck-3'`)
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
  }, 180_000)
})
