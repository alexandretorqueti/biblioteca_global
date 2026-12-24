// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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
  MOTOR_OUTBOX_ID_MAX_BYTES,
  LANE_FULL_PREFIX,
  stripLaneFullPrefix,
} from '../src/monitor/PostDeployVerifier.js'
import { truncateIdUtf8 } from '../src/shared/utf8Truncate.js'
import type { QueueMessage } from '../src/queue/index.js'

/**
 * Regressão do incidente 2026-12-17 (biblioteca-green-api-1 02:51Z):
 * PostDeployVerifier.reemitLaneFull → insertRetryOutbox estourava a coluna
 * motor_outbox.message_id varchar(200) quando a lane pós-deploy continuava
 * cheia: o sufixo 'lane-full-<id>' ACUMULAVA a cada retry
 * ('lane-full-lane-full-...') até ultrapassar 200 bytes →
 * 'Error: Data too long for column message_id at row 1'. Efeito: lotes que
 * caíam em lane cheia perdiam a retomada adiada (a mensagem nunca voltava à
 * fila motor.postdeploy) e viravam zumbis na tela 'Verificações pós deploy'.
 *
 * Correção (opção "idempotente/sem acúmulo" da descrição da tarefa):
 * (1) o prefixo 'lane-full-' é REMOVIDO do execution_id antes de compor o
 *     novo id (stripLaneFullPrefix + stripLaneFullTail) — retries
 *     consecutivos não empilham prefixo nem cauda;
 * (2) message_id/execution_id/correlation_id/causation_id da mensagem adiada
 *     passam pelo truncate por bytes (truncateIdUtf8, mesmo padrão do
 *     truncateResultadoUtf8); subtarefa 5 substituiu a cauda volátil
 *     (Date.now+random) pela chave de idempotência `lane-full-i<batch>-d<estado>`:
 *     conteúdo equivalente ⇒ MESMA linha no outbox (REARMADA via ON DUPLICATE
 *     KEY sobre a chave única type+task_id+correlation_id da 0094, com
 *     defer_count +1 e cauda `-n<passo>` fresca para o dedupe do consumidor);
 *     transições visíveis (motivo/extraTokens) produzem `d<estado>` diferente.
 *
 * Critérios da subtarefa 5 cobertos aqui: após N ciclos lane-full do MESMO
 * batch existe UMA ÚNICA linha de adiamento no outbox (sem acúmulo por ciclo);
 * nenhum id empilha prefixo 'lane-full-' nem estoura varchar(200) (proteção do
 * incidente 17/12 preservada mesmo com id-semente já no teto).
 *
 * SUÍTE DE AMBIENTE: MySQL real via database scratch isolada; falha alto sem
 * MySQL (mesmo padrão de postdeploy-lane-capacity-mysql.test.ts).
 */

const CYCLES = 4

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
 * Extrai a última reemissão lane-full a partir da linha NOVA do outbox (a
 * reemissão é gravada antes do handle() retornar — contrato da lane). Em
 * reemissões já adiadas, a linha NOVA é a última correspondente (a anterior
 * já existia no outbox); por isso a busca ordena por id DESC.
 *
 * O padrão é o MARCADOR do teste (`lane-full-<marker>-%`): o truncate preserva
 * prefixo + cauda e corta o meio, então a base completa não fica mais contígua
 * no id — o marcador no início é a âncora estável entre ciclos.
 */
async function readLatestDeferredId(pool: Pool, pattern: string): Promise<{ messageId: string; executionId: string; correlationId: string | null; causationId: string | null } | null> {
  // O truncate agora preserva prefixo + cauda e corta o MEIO, então a base
  // completa não está mais contígua no id. Busca pelo padrão específico do
  // teste (marcador + prefixo) — o ORDER BY id DESC garante a última reemissão.
  const [rows] = await pool.query<Array<{ message_id: string; execution_id: string; correlation_id: string | null; causation_id: string | null }>>(
    `SELECT message_id, execution_id, correlation_id, causation_id FROM motor_outbox
      WHERE destination_queue = 'motor.postdeploy' AND execution_id LIKE ?
      ORDER BY id DESC LIMIT 1`,
    [pattern],
  )
  const row = rows[0]
  if (!row) return null
  return { messageId: row.message_id, executionId: row.execution_id, correlationId: row.correlation_id, causationId: row.causation_id }
}

describe('reemitLaneFull — ids ≤ 200 bytes sem acúmulo de prefixo lane-full (regressão 2026-12-17)', () => {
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
    // Teto explícito ≥240s (padrão canônico, baseline-fix f7f972ad): CREATE
    // DATABASE scratch + schema sob carga do gate (MySQL compartilhado)
    // estoura o hookTimeout global de 60s do pacote.
    // 240s → 300s (baseline cockpit-v2-migracao-1, 2026-12-24): alinhado ao
    // hookTimeout global — 240s estourou no gate completo (hook timed out).
  }, 300_000)

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (scratch) await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
    // Mesmo teto do beforeAll: DROP em banco com FKs pode demorar sob carga.
  }, 300_000)

  function buildVerifier(opts: { laneRetryDelayMs?: number } = {}): PostDeployVerifier {
    const worker = { executeTask: async () => ({ success: true, response: '', attempts: 1, model: 'test-model', error: null }) } as never
    const prompts = { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as never
    return new PostDeployVerifier(
      pool,
      worker,
      prompts,
      { record: async () => undefined } as never,
      { notify: async () => undefined } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      opts.laneRetryDelayMs,
    )
  }

  /** Insere lease vivo de auditoria para OCUPAR a lane (maxConcurrent=1). */
  async function insertLiveLease(executionId: string): Promise<void> {
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES (?, 1, NULL, 'postdeploy_monitor', 'vllm', 'test-model', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 20 MINUTE))`,
      [executionId],
    )
  }

  describe('helper truncateIdUtf8 (unitário)', () => {
    it('preserva valores ≤ 200 bytes e mantém prefixo + cauda acima do teto sem partir UTF-8', () => {
      expect(truncateIdUtf8(null, 200)).toBeNull()
      const curto = `${LANE_FULL_PREFIX}${'a'.repeat(150)}`
      expect(truncateIdUtf8(curto, 200)).toBe(curto)
      // Multibyte no miolo: o corte nunca divide sequência UTF-8; prefixo e
      // cauda (unicidade) são preservados, o meio é cortado.
      const longo = `${LANE_FULL_PREFIX}${'xáéíóãoç'.repeat(30)}-cauda-única-9f3a2b`
      const cortado = truncateIdUtf8(longo, 200)!
      expect(Buffer.byteLength(cortado, 'utf8')).toBeLessThanOrEqual(200)
      expect(cortado.startsWith(LANE_FULL_PREFIX)).toBe(true) // prefixo intacto
      expect(cortado.endsWith('-cauda-única-9f3a2b')).toBe(true) // cauda intacta
    })
  })

  describe('stripLaneFullPrefix (unitário)', () => {
    it('remove UM prefixo lane-full e deixa ids sem prefixo intactos', () => {
      expect(stripLaneFullPrefix(`${LANE_FULL_PREFIX}exec-b1-123`)).toBe('exec-b1-123')
      expect(stripLaneFullPrefix(`${LANE_FULL_PREFIX}${LANE_FULL_PREFIX}exec-b1`)).toBe(`${LANE_FULL_PREFIX}exec-b1`)
      expect(stripLaneFullPrefix('exec-b1-123')).toBe('exec-b1-123')
    })
  })

  it(`cadeia de ${CYCLES} ciclos lane-full consecutivos grava linha ≤ ${MOTOR_OUTBOX_ID_MAX_BYTES} bytes sem erro`, async () => {
    const batchId = 'batch-overflow-1'
    // execution_id de entrada já próximo do teto: 4 ciclos de acúmulo
    // (pré-fix) ultrapassariam 200 bytes já no 2º ciclo. O marcador 'ovf1'
    // distingue as linhas deste teste das de outros testes lane-full.
    const seedExecutionId = `${LANE_FULL_PREFIX}ovf1-${'e'.repeat(176)}`
    expect(seedExecutionId.length).toBeGreaterThan(180)

    // Limpa resíduo de runs anteriores no scratch (a linha pending de outro
    // teste impediria o claim e desviaria o fluxo). A base do id embute o
    // execution_id original (marcador 'ovf1' na semente), então o padrão
    // 'lane-full-ovf1-%' continua sendo a âncora de limpeza (subtarefa 5).
    const cleanupIds = async (): Promise<void> => {
      await pool.query(`DELETE FROM motor_outbox WHERE execution_id LIKE ?`, [`lane-full-ovf1-%`])
      await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
    }
    await cleanupIds()

    let firstCorrelationId = ''
    let previousDeferredId = ''
    const verifier = buildVerifier({ laneRetryDelayMs: 60_000 })
    // Lease vivo de OUTRA auditoria ocupa a única vaga da lane (maxConcurrent
    // default=1): todo handle() cai na guarda de lane cheia → reemissão.
    await insertLiveLease('lease-overflow')

    let current = createMessage(batchId, { executionId: seedExecutionId })

    for (let cycle = 1; cycle <= CYCLES; cycle++) {
      await verifier.handle(current)
      const row = await readLatestDeferredId(pool, `lane-full-ovf1-%`)
      expect(row, `ciclo ${cycle}: reemissão gravada no outbox`).not.toBeNull()

      // Critério central: nenhum dos 4 ids excede o teto da coluna.
      for (const [campo, valor] of Object.entries(row) as Array<[string, string | null]>) {
        expect(Buffer.byteLength(valor ?? '', 'utf8'), `ciclo ${cycle}: ${campo} ≤ ${MOTOR_OUTBOX_ID_MAX_BYTES} bytes`)
          .toBeLessThanOrEqual(MOTOR_OUTBOX_ID_MAX_BYTES)
      }
      // Prefixo preservado (evidência de auditoria).
      expect(row!.executionId.startsWith(LANE_FULL_PREFIX)).toBe(true)
      // Subtarefa 5 — deduplicação real por batch+fase: a CHAVE LÓGICA
      // (correlation_id) é estável entre ciclos equivalentes, então existe
      // UMA linha rearmada; a identidade do ciclo (message_id) carrega cauda
      // `-n<passo>` FRESCA por ciclo — necessária porque o dedupe do
      // consumidor é por message_id, e linhas publicadas ficam no outbox
      // (histórico) — ids idênticos fariam a retomada legítima ser engolida.
      if (cycle > 1) {
        expect(row!.correlationId).toBe(firstCorrelationId)
        expect(row!.messageId).not.toBe(previousDeferredId)
        expect(row!.messageId.endsWith(`-n${cycle - 1}`)).toBe(true)
      } else {
        firstCorrelationId = row!.correlationId ?? ''
        expect(row!.messageId.endsWith('-n0')).toBe(true)
      }
      previousDeferredId = row!.messageId
      // Sem acúmulo: o id NÃO contém prefixo duplicado (pré-fix acumularia
      // 'lane-full-lane-full-...' a cada ciclo).
      expect(row!.executionId.indexOf(LANE_FULL_PREFIX, LANE_FULL_PREFIX.length)).toBe(-1)
      // Mensagem da cadeia seguinte é a reemissão gravada (reemit sobre reemit).
      current = {
        ...current,
        messageId: row!.messageId,
        executionId: row!.executionId,
        correlationId: row!.correlationId ?? undefined,
      }
    }

    // Subtarefa 5 da tarefa posdeploy-lane-full-backoff-1 — SEM ACÚMULO:
    // a cadeia inteira carrega o MESMO batchId ⇒ MESMA chave lógica ⇒ os
    // ${CYCLES} ciclos rearmam UMA ÚNICA linha no motor_outbox (ON DUPLICATE
    // KEY UPDATE: timestamp futuro renovado, status 'pending', defer_count +1)
    // — antes da correção cada ciclo gerava uma linha NOVA (cauda
    // Date.now+random única por definição) e o loop lane-cheia inundava
    // motor_outbox + motor_operation_log (incidente c913c9b8, 23/12).
    const [countRows] = await pool.query<Array<{ total: number | string; defer_count: number | string }>>(
      `SELECT COUNT(*) AS total, MAX(defer_count) AS defer_count FROM motor_outbox
        WHERE destination_queue = 'motor.postdeploy' AND execution_id LIKE ?`,
      ['lane-full-ovf1-%'],
    )
    expect(Number(countRows[0]?.total ?? 0)).toBe(1)
    // Após 4 ciclos a linha está com defer_count = 3 (um incremento por
    // reemissão redundante; o primeiro ciclo INSERT-a com 0).
    expect(Number(countRows[0]?.defer_count ?? -1)).toBe(CYCLES - 1)

    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id = 'lease-overflow'`)
    await cleanupIds()
  })

})
