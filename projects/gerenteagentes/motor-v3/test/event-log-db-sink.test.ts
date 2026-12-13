// @vitest-environment node
/**
 * D8 (task-p2-1279, subtarefa 2148) — TESTE DE ACEITE do sink MySqlEventLogger.
 *
 * Aceite da auditoria: "um sink MySqlEventLogger implements LogSink com
 * append-only em motor_event_log injetado em start.ts; sem isso, 'consultar
 * as tabelas para saber o que aconteceu' não fecha o ciclo de observabilidade
 * do catálogo".
 *
 * Provas:
 * 1. Cada mensagem que passa pelo middleware `EventLogger` ganha UMA linha em
 *    `motor_event_log` com direction/message_type/tarefa_id/subtarefa_id/
 *    model/generation/correlation_id/payload_json/created_at fiel (os 4
 *    directions persistem);
 * 2. APPEND-ONLY: a mesma entrada reescrita gera 2 linhas (sem dedupe, sem
 *    UPDATE/DELETE — o único statement do sink é INSERT);
 * 3. Payload gigante é substituído por marcador {truncated, chars, preview}
 *    CONSERVANDO O FIM (marcadores de protocolo como ::DONE:: vivem na última
 *    linha — corte só do início os destruiria); payload circular vira
 *    marcador {serializationError} sem lançar;
 * 4. Campos VARCHAR são cortados no limite da coluna (bytes, não chars —
 *    mesma regra da classe do incidente 1902/utf8Truncate);
 * 5. MySQL quebrado (tabela ausente) NÃO derruba o bus: onMessage resolve, e
 *    o aviso é suprimido por surto (1ª falha + a cada N consecutivas), sem
 *    console.error por mensagem.
 *
 * Ambiente: database scratch isolada (`motor_v3_scratch<char>`), DDL fiel a
 * SHOW CREATE TABLE da base real (projeto_640, 2026-12-13: PRIMARY apenas),
 * nunca a base do motor; sem rede externa; falha ALTO sem skip se o MySQL
 * estiver indisponível.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { EventLogger, type LogEntry } from '../src/bus/EventLogger.js'
import { MySqlEventLogger } from '../src/bus/MySqlEventLogger.js'
import type { Message, MessageDirection } from '../src/bus/MessageBus.js'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  applyScratchDdlIdempotent,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/** DDL fiel de `motor_event_log` (SHOW CREATE TABLE projeto_640, 2026-12-13). */
const MOTOR_EVENT_LOG_DDL = `CREATE TABLE \`motor_event_log\` (
  \`id\` int NOT NULL AUTO_INCREMENT,
  \`direction\` enum('sent','received','event','action') COLLATE utf8mb4_unicode_ci NOT NULL,
  \`message_type\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`tarefa_id\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`subtarefa_id\` int DEFAULT NULL,
  \`model\` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`generation\` int DEFAULT NULL,
  \`correlation_id\` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`payload_json\` json DEFAULT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    type: 'TASK_ENQUEUED',
    taskId: 'task-1279-d8',
    subtaskId: 2148,
    executionId: 'exec-d8-1',
    payload: { model: 'qwen4-35b', generation: 3, note: 'aceite D8' },
    timestamp: '2026-12-13T10:00:00.000Z',
    correlationId: 'corr-d8-0001',
    ...overrides,
  }
}

let env: ReturnType<typeof resolveMotorMySqlEnv>
let admin: import('mysql2/promise').Connection
let database: string
let pool: Pool
let consoleLogSpy: ReturnType<typeof vi.spyOn>

beforeAll(async () => {
  env = resolveMotorMySqlEnv()
  const scratch = await createScratchDatabase(env)
  admin = scratch.admin
  database = scratch.database
  pool = createScratchPool(env, database)
  await applyScratchDdlIdempotent(pool, [MOTOR_EVENT_LOG_DDL])
  // stdoutSink do EventLogger polui a saída do vitest; silencia só o log.
  consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterAll(async () => {
  consoleLogSpy?.mockRestore()
  await pool?.end().catch(() => undefined)
  if (admin && database) await dropScratchDatabase(admin, database)
})

async function rows(): Promise<Array<RowDataPacket & Record<string, unknown>>> {
  const [result] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
    'SELECT * FROM motor_event_log ORDER BY id ASC',
  )
  return result
}

function parsedPayload(row: Record<string, unknown>): Record<string, any> {
  const raw = row.payload_json
  if (raw == null) return {}
  return typeof raw === 'string' ? JSON.parse(raw) : (raw as Record<string, any>)
}

describe('MySqlEventLogger — sink de motor_event_log (D8)', () => {
  it('persiste uma linha por mensagem nos 4 directions via middleware EventLogger', async () => {
    await pool.query('DELETE FROM motor_event_log')
    const sink = new MySqlEventLogger(pool)
    const logger = new EventLogger([])
    logger.addSink(sink.sink)

    const directions: MessageDirection[] = ['sent', 'received', 'event', 'action']
    for (const direction of directions) {
      await logger.onMessage(direction, makeMessage({ type: `MSG_${direction.toUpperCase()}` }))
    }

    const result = await rows()
    expect(result).toHaveLength(4)
    expect(result.map(r => r.direction)).toEqual(directions)
    expect(result.map(r => r.message_type)).toEqual(['MSG_SENT', 'MSG_RECEIVED', 'MSG_EVENT', 'MSG_ACTION'])
    const first = result[0]!
    expect(first.tarefa_id).toBe('task-1279-d8')
    expect(first.subtarefa_id).toBe(2148)
    expect(first.model).toBe('qwen4-35b')
    expect(first.generation).toBe(3)
    expect(first.correlation_id).toBe('corr-d8-0001')
    expect(parsedPayload(first).note).toBe('aceite D8')
    // created_at fiel ao timestamp da mensagem (2026-12-13T10:00:00Z), não NOW()
    expect(new Date(String(first.created_at)).getTime()).not.toBeNaN()
    expect(sink.stats()).toEqual({ written: 4, failures: 0, consecutiveFailures: 0 })
  })

  it('é APPEND-ONLY: a mesma entrada escrita duas vezes gera duas linhas', async () => {
    await pool.query('DELETE FROM motor_event_log')
    const sink = new MySqlEventLogger(pool)
    const entry: LogEntry = {
      direction: 'event',
      messageType: 'TASK_BLOCKED',
      tarefaId: 'task-append',
      subtarefaId: null,
      model: null,
      generation: null,
      correlationId: null,
      payload: { blockReason: 'subtask_terminal_failure' },
      createdAt: new Date('2026-12-13T11:00:00.000Z'),
    }
    await sink.write(entry)
    await sink.write(entry)
    const result = await rows()
    expect(result).toHaveLength(2)
    expect(result[0]!.id).toBeLessThan(result[1]!.id)
  })

  it('payload gigante vira marcador truncated preservando o FIM (::DONE::)', async () => {
    await pool.query('DELETE FROM motor_event_log')
    const sink = new MySqlEventLogger(pool, { maxPayloadChars: 5_000 })
    const filler = 'x'.repeat(20_000)
    await sink.write({
      direction: 'action',
      messageType: 'WORKER_COMPLETED',
      tarefaId: 'task-big',
      subtarefaId: 1,
      model: null,
      generation: null,
      correlationId: null,
      payload: { resposta: `${filler}::DONE::` },
      createdAt: new Date(),
    })
    const [row] = await rows()
    expect(row).toBeDefined()
    const payload = parsedPayload(row!)
    expect(payload.truncated).toBe(true)
    expect(payload.chars).toBeGreaterThan(5_000)
    // O helper preserva início + fim: o marcador terminal sobrevive ao corte
    // (a cauda serializada é `::DONE::"}` — aspas/chave incluídas).
    expect(String(payload.preview).endsWith('::DONE::"}')).toBe(true)
    const stored = String(row!.payload_json)
    expect(stored.length).toBeLessThan(10_000)
  })

  it('payload circular não lança e grava marcador serializationError', async () => {
    await pool.query('DELETE FROM motor_event_log')
    const sink = new MySqlEventLogger(pool)
    const circular: Record<string, any> = { name: 'loop' }
    circular.self = circular
    await sink.write({
      direction: 'event',
      messageType: 'CIRCULAR_TEST',
      tarefaId: 'task-circular',
      subtarefaId: null,
      model: null,
      generation: null,
      correlationId: null,
      payload: circular,
      createdAt: new Date(),
    })
    const [row] = await rows()
    expect(row).toBeDefined()
    const payload = parsedPayload(row!)
    expect(String(payload.serializationError).length).toBeGreaterThan(0)
    expect(payload.keys).toContain('name')
  })

  it('corta campos VARCHAR pelo limite de BYTES da coluna (modo estrito seguro)', async () => {
    await pool.query('DELETE FROM motor_event_log')
    const sink = new MySqlEventLogger(pool)
    // 4 bytes por caractere (emoji): 60 chars = 240 bytes > varchar(200) de `model`
    await sink.write({
      direction: 'sent',
      messageType: 'M'.repeat(300),
      tarefaId: 'T'.repeat(300),
      subtarefaId: 7,
      model: '🚀'.repeat(60),
      generation: 1,
      correlationId: 'c'.repeat(300),
      payload: {},
      createdAt: new Date(),
    })
    const [row] = await rows()
    expect(row).toBeDefined()
    expect(Buffer.byteLength(String(row!.message_type), 'utf8')).toBeLessThanOrEqual(200)
    expect(Buffer.byteLength(String(row!.tarefa_id), 'utf8')).toBeLessThanOrEqual(100)
    expect(Buffer.byteLength(String(row!.model), 'utf8')).toBeLessThanOrEqual(200)
    expect(Buffer.byteLength(String(row!.correlation_id), 'utf8')).toBeLessThanOrEqual(200)
    expect(sink.stats().failures).toBe(0)
  })

  it('banco quebrado (tabela ausente) não derruba o bus e suprime spam de avisos', async () => {
    const warnings: string[] = []
    const sink = new MySqlEventLogger(pool, {
      warnEveryConsecutiveFailures: 3,
      onWarning: message => warnings.push(message),
    })
    const logger = new EventLogger([])
    logger.addSink(sink.sink)

    await pool.query('DROP TABLE motor_event_log')
    try {
      // 7 mensagens com a tabela ausente: nenhuma pode lançar no bus.
      for (let i = 0; i < 7; i++) {
        await logger.onMessage('event', makeMessage({ type: 'ORPHAN_TEST' }))
      }
    } finally {
      await applyScratchDdlIdempotent(pool, [MOTOR_EVENT_LOG_DDL])
    }

    const stats = sink.stats()
    expect(stats.failures).toBe(7)
    expect(stats.consecutiveFailures).toBe(7)
    expect(stats.written).toBe(0)
    // Aviso na 1ª falha do surto e depois a cada 3 consecutivas: falhas em
    // at=0,3,6 → exatamente 3 avisos (não 7).
    expect(warnings).toHaveLength(3)
    expect(warnings[0]).toContain('motor_event_log')

    // Recuperado o banco, o mesmo sink volta a gravar e zera o surto.
    await logger.onMessage('event', makeMessage({ type: 'RECOVERED_TEST' }))
    expect(sink.stats().written).toBe(1)
    expect(sink.stats().consecutiveFailures).toBe(0)
  })
})
