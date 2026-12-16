import type { Pool, PoolConnection } from 'mysql2/promise'
import { createQueueMessage, type QueueMessage } from './QueueMessage.js'

/**
 * Inserção transacional no outbox, reutilizável por qualquer consumidor.
 *
 * Aceita `Pool` ou `PoolConnection` para permitir que a mensagem seja
 * gravada na MESMA transação do fato de negócio (atomicidade fato+evento).
 * O `OutboxPublisher` publica depois sem polling adicional.
 */
export async function insertOutboxMessage(
  queryable: Pool | PoolConnection,
  message: QueueMessage,
  destinationQueue = 'motor.commands',
  options?: { respectMessageTimestamp?: boolean },
): Promise<void> {
  // `respectMessageTimestamp` (subtarefa 3 — lane pós-deploy): o OutboxPublisher
  // só publica linhas com `timestamp <= NOW()`. Quando a mensagem carrega um
  // timestamp FUTURO (reemissão adiada de lane cheia), é preciso GRAVAR o
  // timestamp da mensagem em vez de NOW() — senão a linha nasce madura e é
  // publicada imediatamente, perdendo o delay da lane. Sem a opção, o
  // comportamento é byte-idêntico ao anterior (NOW()).
  const timestampValue = options?.respectMessageTimestamp
    ? toMysqlInsertDateTime(message.timestamp)
    : null
  await queryable.query(
    timestampValue
      ? `INSERT INTO motor_outbox (message_id,type,destination_queue,task_id,execution_id,payload_json,timestamp,correlation_id,causation_id,status,attempt)
         VALUES (?,?, ?,?,?,?, ?,?,?,'pending',0)
         ON DUPLICATE KEY UPDATE message_id = message_id`
      : `INSERT INTO motor_outbox (message_id,type,destination_queue,task_id,execution_id,payload_json,timestamp,correlation_id,causation_id,status,attempt)
         VALUES (?,?, ?,?,?,?,NOW(),?,?,'pending',0)
         ON DUPLICATE KEY UPDATE message_id = message_id`,
    timestampValue
      ? [message.messageId, message.type, destinationQueue, message.taskId, message.executionId,
        JSON.stringify(message.payload), timestampValue, message.correlationId ?? message.messageId, message.causationId ?? null]
      : [message.messageId, message.type, destinationQueue, message.taskId, message.executionId,
        JSON.stringify(message.payload), message.correlationId ?? message.messageId, message.causationId ?? null],
  )
}

/** Converte o timestamp serializável da mensagem para DATETIME naive-UTC do MySQL (mesmo contrato do OutboxPublisher). */
function toMysqlInsertDateTime(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Timestamp inválido para o outbox: ${String(value)}`)
  }
  return date.toISOString().slice(0, 19).replace('T', ' ')
}

/**
 * Persistência durável independente de liderança da fila.
 *
 * Para endpoints de callback que precisam responder 202 apenas quando a
 * mensagem está de fato gravada no outbox (`motor_outbox`). Não exige
 * `OutboxPublisher` ativo (slot não-líder/boot): o `QueueConsumer` do líder
 * publica a linha pendente normalmente. O contrato de mensagem é o mesmo do
 * `dispatchCommand` do start.ts (taskId/executionId carregam batch/status).
 */
export async function insertOutboxDurable(
  pool: Pool,
  input: { type: string; taskId: string; executionId: string; payload: Record<string, unknown> },
): Promise<QueueMessage> {
  const message = createQueueMessage(input)
  await insertOutboxMessage(pool, message, 'motor.commands')
  return message
}
