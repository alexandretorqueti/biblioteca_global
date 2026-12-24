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
  stripLaneFullTail,
  isLaneFullVisibleStep,
  laneFullBackoffLevel,
} from '../src/monitor/PostDeployVerifier.js'
import { MySqlOperationLogger } from '../src/commands/OperationLogger.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { QueueMessage } from '../src/queue/index.js'

/**
 * Subtarefa 5 (tarefa posdeploy-lane-full-backoff-1) — REDUÇÃO DE SPAM do
 * adiamento lane-full. Diagnóstico do gerente (23/12/2026, deploy c913c9b8):
 * loop de reemissão a cada ~5s gravava linha NOVA em motor_operation_log +
 * motor_outbox SEM informação nova (centenas de linhas/hora), porque a cauda
 * histórica era Date.now()+random — única por definição.
 *
 * Contratos provados aqui:
 *  • motor_outbox: UMA linha por batch+fase, rearmada via ON DUPLICATE KEY
 *    (chave type+task_id+correlation_id da 0094) com defer_count +1 por
 *    ciclo — sem crescimento ilimitado por reemissão redundante;
 *  • motor_operation_log/tarefa_eventos: registro apenas em mudança de
 *    estado visível — primeiro adiamento e cada mudança de nível de backoff
 *    (potências de 2 do contador) ⇒ N ciclos produzem O(log N) linhas;
 *  • transição forçada (extraTokens — exaustão/stale) ganha chave própria,
 *    registro imediato e limpa o adiamento pendente antigo do MESMO batch;
 *  • utilitários puros (stripLaneFullTail / isLaneFullVisibleStep /
 *    laneFullBackoffLevel).
 *
 * SUÍTE DE AMBIENTE: MySQL real via database scratch (mesmo padrão de
 * postdeploy-lane-capacity-mysql.test.ts); falha alto sem MySQL.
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

describe('subtarefa 5 — adiamento lane-full sem spam (outbox rearmado + auditoria por estado visível)', () => {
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
    // padrão do postdeploy-running-stale-heartbeat-mysql.test.ts).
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
    // Teto explícito ≥240s (padrão canônico, baseline-fix f7f972ad): CREATE
    // DATABASE scratch + schema sob carga do gate (MySQL compartilhado)
    // estoura o hookTimeout global de 60s do pacote.
  }, 240_000)

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (scratch) await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
    // Mesmo teto do beforeAll: DROP em banco com FKs pode demorar sob carga.
  }, 240_000)

  function buildVerifier(opts: {
    laneRetryDelayMs?: number
    events?: { record: ReturnType<typeof vi.fn> }
  } = {}): PostDeployVerifier {
    const worker = { executeTask: async () => ({ success: true, response: '', attempts: 1, model: 'test-model', error: null }) } as never
    const prompts = { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as never
    const events = (opts.events ?? { record: async () => undefined }) as unknown as TaskEventSink
    return new PostDeployVerifier(
      pool,
      worker,
      prompts,
      events,
      { notify: async () => undefined } as never,
      new MySqlOperationLogger(pool),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      1,
      opts.laneRetryDelayMs,
    )
  }

  /** Lease vivo de OUTRA auditoria ocupa a única vaga da lane (maxConcurrent=1). */
  async function insertLiveLease(executionId: string): Promise<void> {
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES (?, 1, NULL, 'postdeploy_monitor', 'vllm', 'test-model', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 20 MINUTE))`,
      [executionId],
    )
  }

  async function readDeferredRows(pattern: string): Promise<Array<{
    message_id: string; execution_id: string; correlation_id: string | null; defer_count: number; status: string
  }>> {
    const [rows] = await pool.query<Array<{
      message_id: string; execution_id: string; correlation_id: string | null; defer_count: number; status: string
    }>>(
      `SELECT message_id, execution_id, correlation_id, defer_count, status FROM motor_outbox
        WHERE destination_queue = 'motor.postdeploy' AND execution_id LIKE ?
        ORDER BY id ASC`,
      [pattern],
    )
    return rows
  }

  async function laneFullLogRows(): Promise<Array<{ result_json: unknown }>> {
    const [rows] = await pool.query<Array<{ result_json: unknown }>>(
      `SELECT result_json FROM motor_operation_log
        WHERE reason_code = 'postdeploy_lane_full' ORDER BY id ASC`,
    )
    return rows
  }

  /** mysql2 devolve colunas JSON já parseadas; testesunitários de fake podem ser string. */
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

  it('12 ciclos lane-full do MESMO batch: 1 linha no outbox (rearm, defer_count 11) e 4 linhas no operation_log (passos 1,2,4,8)', async () => {
    const batchId = 'batch-spam-1'
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
    await insertLiveLease('lease-spam')

    const events = { record: vi.fn(async () => undefined) }
    const verifier = buildVerifier({ laneRetryDelayMs: 60_000, events })

    const CYCLES = 12
    let current = createMessage(batchId, { executionId: 'exec-spam-1' })
    for (let cycle = 1; cycle <= CYCLES; cycle++) {
      await verifier.handle(current)
      const rows = await readDeferredRows('lane-full-%spam-1%')
      // Nunca mais de UMA linha de adiamento por batch+fase — mesmo durante
      // o ciclo redundante (a segunda escrita é rearm da mesma linha).
      expect(rows.length, `ciclo ${cycle}: exatamente uma linha de adiamento`).toBe(1)
      // Cauda do passo avança deterministicamente: ciclo k ⇒ -n(k-1).
      expect(rows[0]!.message_id.endsWith(`-n${cycle - 1}`)).toBe(true)
      expect(Number(rows[0]!.defer_count)).toBe(cycle - 1)
      current = await feedBackDeferredRow(current, rows[0]!)
    }

    // Critério de aceite: N ciclos ⇒ O(log N) linhas no motor_operation_log,
    // uma por mudança de nível visível (potências de 2: 1, 2, 4, 8).
    const logRows = await laneFullLogRows()
    expect(logRows.length).toBe(4)
    const steps = logRows.map(r => Number(asResult(r).deferCount))
    expect(steps).toEqual([1, 2, 4, 8])
    const first = asResult(logRows[0])
    expect(first.firstDefer).toBe(true)
    expect(first.backoffLevel).toBe(0)
    const last = asResult(logRows[3])
    expect(last.backoffLevel).toBe(3) // floor(log2(8)) — terceiro salto de nível
    expect(last.firstDefer).toBeUndefined()

    // tarefa_eventos acompanha o mesmo gating (payload com informação nova).
    const recordCalls = (events.record as ReturnType<typeof vi.fn>).mock.calls
      .filter(call => call[1] === 'postdeploy_lane_full')
    expect(recordCalls.length).toBe(4)
    expect(recordCalls.map(call => Number((call[3] as { deferCount: number }).deferCount))).toEqual([1, 2, 4, 8])

    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id = 'lease-spam'`)
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
  })

  it('transição visível (extraTokens de exaustão) cria chave própria com registro imediato e limpa o pending antigo do batch', async () => {
    const batchId = 'batch-spam-2'
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await insertLiveLease('lease-spam-2')
    const events = { record: vi.fn(async () => undefined) }
    const verifier = buildVerifier({ laneRetryDelayMs: 60_000, events })
    const reemit = (verifier as unknown as {
      reemitLaneFull(message: QueueMessage, state?: { extraTokens?: string[] }): Promise<void>
    }).reemitLaneFull.bind(verifier)

    // Dois ciclos estáveis (passos 1 e 2 visíveis; o restante do gating não é
    // o foco deste caso — importa a CHAVE).
    let current = createMessage(batchId, { executionId: 'exec-spam-2' })
    await verifier.handle(current)
    let rows = await readDeferredRows('lane-full-%spam-2%')
    expect(rows.length).toBe(1)
    const stableCorrelation = rows[0]!.correlation_id
    current = await feedBackDeferredRow(current, rows[0]!)

    // Transição: exaustão do backoff (blockReason 'postdeploy_lane_stuck' da
    // subtarefa de adiamento com teto) chega via extraTokens — conteúdo
    // DIFERE ⇒ nova chave, registro forçado, pending antigo do mesmo batch
    // removido (a cadeia viva é a linha recém-criada).
    await reemit(current, { extraTokens: ['lane_stuck'] })
    rows = await readDeferredRows('lane-full-%spam-2%')
    expect(rows.length).toBe(1)
    expect(rows[0]!.correlation_id).not.toBe(stableCorrelation)
    expect(rows[0]!.correlation_id?.startsWith(`${LANE_FULL_PREFIX}i`)).toBe(true)

    const logRows = await laneFullLogRows()
    const stuckRows = logRows.filter(r => {
      const parsed = asResult(r) as { transition?: string }
      return parsed.transition === 'lane_stuck'
    })
    expect(stuckRows.length).toBe(1)

    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id = 'lease-spam-2'`)
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
  })

  describe('utilitários puros (subtarefa 5)', () => {
    it('stripLaneFullTail remove caudas de adiamento encadeadas sem tocar na base', () => {
      expect(stripLaneFullTail('exec-b1-123')).toBe('exec-b1-123')
      expect(stripLaneFullTail('exec-b1-123-d0a1b2c34-n0')).toBe('exec-b1-123')
      // resíduo de cadeias antigas (reemit sobre reemit) também consolida:
      expect(stripLaneFullTail('exec-b1-d0a1b2c34-n1-d0a1b2c34-n2')).toBe('exec-b1')
      // cauda parecida mas não-no-formato permanece (não mutila ids alheios):
      expect(stripLaneFullTail('exec-b1-d12345-n2')).toBe('exec-b1-d12345-n2')
    })

    it('isLaneFullVisibleStep: primeiro adiamento e potências de 2 (mudança de nível)', () => {
      expect(isLaneFullVisibleStep(0)).toBe(false)
      expect(isLaneFullVisibleStep(-4)).toBe(false)
      expect(isLaneFullVisibleStep(1)).toBe(true)
      expect(isLaneFullVisibleStep(2)).toBe(true)
      expect(isLaneFullVisibleStep(3)).toBe(false)
      expect(isLaneFullVisibleStep(4)).toBe(true)
      expect(isLaneFullVisibleStep(5)).toBe(false)
      expect(isLaneFullVisibleStep(8)).toBe(true)
      expect(isLaneFullVisibleStep(16)).toBe(true)
      expect(isLaneFullVisibleStep(1024)).toBe(true)
      // Em N ciclos, no máximo ⌊log2 N⌋+1 linhas — O(log N).
      const visible = Array.from({ length: 1000 }, (_, i) => i + 1).filter(isLaneFullVisibleStep)
      expect(visible.length).toBeLessThanOrEqual(10)
    })

    it('laneFullBackoffLevel: floor(log2(step)), 0 no primeiro adiamento', () => {
      expect(laneFullBackoffLevel(1)).toBe(0)
      expect(laneFullBackoffLevel(2)).toBe(1)
      expect(laneFullBackoffLevel(3)).toBe(1)
      expect(laneFullBackoffLevel(4)).toBe(2)
      expect(laneFullBackoffLevel(7)).toBe(2)
      expect(laneFullBackoffLevel(8)).toBe(3)
      expect(laneFullBackoffLevel(0)).toBe(0)
    })
  })
})
