import { describe, expect, it, vi } from 'vitest'
import { OutboxPublisher } from '../src/queue/OutboxPublisher.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

/**
 * Bloqueios 5424/5425 (2026-12-29, tarefas 1392/1397): a outbox inflava o
 * `attempt` do envelope porque a coluna `motor_outbox.attempt` conta TENTATIVAS
 * DE PUBLICAÇÃO (incrementada também a cada falha, com sucesso, e pelos
 * reconciliadores de reset), enquanto a contagem de tentativas de PROCESSAMENTO
 * é do broker (redelivery/x-death → delivery.attempt). N falhas de publish numa
 * janela de instabilidade Rabbit ("Channel closed" / PRECONDITION_FAILED)
 * faziam a PRIMEIRA entrega real ao QueueConsumer chegar com attempt>N,
 * estourando maxAttempts antes de qualquer handler: DLQ + bloqueio terminal
 * falso (subtarefas 2488/2489 bloqueadas com tentativas=1 e zero sessões DEV).
 *
 * Regra validada: o envelope publicado deve SEMPRE carregar attempt=1 — a
 * inflação de tentativa de processamento só pode vir do broker.
 */

interface FakeRow {
  message_id: string
  type: string
  destination_queue: string
  task_id: string
  execution_id: string
  payload_json: string
  timestamp: Date
  attempt: number
  status: string
  last_error: string | null
}

function makePoolFake(row: FakeRow) {
  return {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('UPDATE motor_message_processing_state')) return [{ affectedRows: 0 }, []]
      if (sql.includes('SELECT message_id')) {
        return [row.status === 'pending' ? [{
          message_id: row.message_id, type: row.type, destination_queue: row.destination_queue,
          task_id: row.task_id, execution_id: row.execution_id, payload_json: row.payload_json,
          timestamp: row.timestamp, correlation_id: null, causation_id: null, attempt: row.attempt,
        }] : [], []]
      }
      if (sql.includes("SET status = 'published'")) {
        row.status = 'published'
        row.attempt += 1
        row.last_error = null
        return [{ affectedRows: 1 }, []]
      }
      if (sql.includes('SET attempt = attempt + 1, last_error')) {
        row.attempt += 1
        row.last_error = String(params?.[0] ?? '')
        return [{ affectedRows: 1 }, []]
      }
      throw new Error(`SQL inesperado: ${sql.slice(0, 120)}`)
    }),
  } as any
}

describe('OutboxPublisher — attempt do envelope não é inflado pela outbox', () => {
  it('após falhas consecutivas de publish, a mensagem entregue ao consumidor tem attempt=1', async () => {
    const row: FakeRow = {
      message_id: 'msg-5424', type: 'SUBTASK_EXECUTION_REQUESTED',
      destination_queue: 'motor.commands', task_id: 'task-1392',
      execution_id: 'exec-2488', payload_json: JSON.stringify({ subtaskId: 2488 }),
      timestamp: new Date(), attempt: 0, status: 'pending', last_error: null,
    }
    const pool = makePoolFake(row)
    const published: QueueMessage[] = []
    let failuresLeft = 3 // simula a janela Rabbit: 3 falhas "Channel closed" antes de conseguir
    const transport = {
      connect: vi.fn(async () => {}),
      publish: vi.fn(async (_queue: string, message: QueueMessage) => {
        if (failuresLeft > 0) {
          failuresLeft -= 1
          throw new Error('IllegalOperationError: Channel closed')
        }
        published.push(message)
      }),
    } as any

    const publisher = new OutboxPublisher(pool, transport, 'motor.commands')
    await publisher.start()
    // 4 passadas: 3 falhas (attempt da linha 0→3) + 1 sucesso com row.attempt=3
    await publisher.flush()
    await publisher.flush()
    await publisher.flush()
    await publisher.flush()
    await publisher.stop()

    expect(published).toHaveLength(1)
    // REGRESSÃO: antes do fix isto era 4 (Number(row.attempt=3)+1) — com
    // maxAttempts=3 o QueueConsumer mandaria direto para DLQ sem processar.
    expect(published[0].attempt).toBe(1)
    // A linha da outbox continua contando as tentativas de publicação (auditoria).
    expect(row.attempt).toBe(4)
    expect(row.status).toBe('published')
  })

  it('primeira publicação bem-sucedida mantém attempt=1 (paridade com o comportamento anterior)', async () => {
    const row: FakeRow = {
      message_id: 'msg-happy', type: 'TASK_RESUME_REQUESTED',
      destination_queue: 'motor.commands', task_id: 'task-1',
      execution_id: 'exec-1', payload_json: '{}',
      timestamp: new Date(), attempt: 0, status: 'pending', last_error: null,
    }
    const pool = makePoolFake(row)
    const published: QueueMessage[] = []
    const transport = {
      connect: vi.fn(async () => {}),
      publish: vi.fn(async (_q: string, m: QueueMessage) => { published.push(m) }),
    } as any
    const publisher = new OutboxPublisher(pool, transport, 'motor.commands')
    await publisher.start()
    await publisher.flush()
    await publisher.stop()
    expect(published).toHaveLength(1)
    expect(published[0].attempt).toBe(1)
  })
})
