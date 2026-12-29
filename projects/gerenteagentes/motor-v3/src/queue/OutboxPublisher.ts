import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { classifyMotorErrorDetail } from './ErrorTaxonomy.js'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import type { QueueMessage } from './QueueMessage.js'
import type { QueueTransport } from './QueueTransport.js'

/**
 * Limiar padrão (ms) acima do qual uma mensagem `pending` é considerada
 * PRESA e ganha o evento/alerta durável de stuck (task-p2-1382, subtarefa 1).
 * O varredor periódico de presa (`OutboxStuckReconciler`) usa o mesmo valor.
 */
export const OUTBOX_STUCK_DEFAULT_THRESHOLD_MS = 5 * 60_000

/** Eventos duráveis gravados em `tarefa_eventos` quando a publicação trava. */
export const OUTBOX_STUCK_EVENT = 'outbox_stuck_redriven'
export const OUTBOX_PUBLISH_ALERT_EVENT = 'outbox_publish_alert'

/** Opções do publisher (task-p2-1382, subtarefa 1). */
export interface OutboxPublisherOptions {
  /** Sink best-effort dos eventos duráveis de stuck/alerta da fila. */
  taskEvents?: TaskEventSink
  /** Falhas consecutivas que disparam o alerta durável `outbox_publish_alert`. Default: 5. */
  publishAlertThreshold?: number
}

interface OutboxRow extends RowDataPacket {
  message_id: string
  type: string
  destination_queue: string | null
  task_id: string
  execution_id: string
  payload_json: string | Record<string, unknown>
  timestamp: Date | string
  correlation_id: string | null
  causation_id: string | null
  attempt: number
}

/** Converte o timestamp serializável da mensagem para DATETIME do MySQL. */
function toMysqlDateTime(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Timestamp inválido para o outbox: ${String(value)}`)
  }
  return date.toISOString().slice(0, 19).replace('T', ' ')
}

/** Publica mensagens persistidas sem polling periódico. */
export class OutboxPublisher {
  private started = false
  private flushing = false
  private pollTimer: NodeJS.Timeout | null = null
  /** Falhas consecutivas de publicação no destino — passada sem falha zera o contador. */
  private consecutiveFailures = 0
  /** Dedupe em memória dos alertas `outbox_publish_alert` já emitidos nesta execução. */
  private readonly alertedDedupe = new Set<string>()

  constructor(
    private readonly pool: Pool,
    private readonly transport: QueueTransport,
    private readonly queue: string,
    private readonly destinationQueue: string = queue,
    /** task-p2-1382 (subtarefa 1): sink best-effort dos eventos duráveis e limiar do alerta N-falhas. */
    private readonly options?: OutboxPublisherOptions,
  ) {}

  async start(): Promise<void> {
    await this.transport.connect()
    this.started = true
    const recovered = await this.recoverAbandonedProcessing()
    if (recovered > 0) console.warn(`[OutboxPublisher] ${recovered} mensagem(ns) abandonada(s) recuperada(s) para reprocessamento`)
    await this.flush()
    // A API e o Motor compartilham o outbox, mas não o mesmo objeto em
    // memória. O polling garante que mensagens inseridas pela API sejam
    // publicadas sem depender de outro comando HTTP ou de um reinício.
    this.pollTimer = setInterval(() => {
      void this.flush().catch(error => console.error('[OutboxPublisher] falha no polling:', error))
    }, 1_000)
    this.pollTimer.unref()
  }

  async stop(): Promise<void> {
    this.started = false
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
  }

  /** Reabre claims perdidos por reinício e republica sua mensagem pelo outbox. */
  private async recoverAbandonedProcessing(): Promise<number> {
    const [result] = await this.pool.query<ResultSetHeader>(
      `UPDATE motor_message_processing_state state
       INNER JOIN motor_outbox outbox
         ON outbox.message_id COLLATE utf8mb4_unicode_ci = state.message_id
       SET state.status = 'pending',
           state.started_at = NULL,
           state.completed_at = NULL,
           state.timeout_at = NULL,
           state.error_message = 'Recuperada após reinício do Motor',
           outbox.status = 'pending',
           outbox.last_error = 'Republicada após recuperação de processamento abandonado',
           outbox.updated_at = NOW()
       WHERE state.status = 'processing'
         AND state.started_at < DATE_SUB(NOW(), INTERVAL 300 SECOND)`,
    )
    return result.affectedRows
  }

  async enqueue(message: QueueMessage, destinationQueue = this.destinationQueue): Promise<void> {
    await this.pool.query<ResultSetHeader>(
      `INSERT INTO motor_outbox
        (message_id, type, destination_queue, task_id, execution_id, payload_json, timestamp, correlation_id, causation_id, status, attempt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0)
       ON DUPLICATE KEY UPDATE message_id = message_id`,
      [message.messageId, message.type, destinationQueue, message.taskId, message.executionId,
        JSON.stringify(message.payload), toMysqlDateTime(message.timestamp), message.correlationId ?? message.messageId,
        message.causationId ?? null],
    )
    if (this.started) await this.flush()
  }

  async flush(): Promise<void> {
    if (!this.started || this.flushing) return
    this.flushing = true
    try {
      const [rows] = await this.pool.query<OutboxRow[]>(
        `SELECT message_id, type, destination_queue, task_id, execution_id, payload_json, timestamp,
                correlation_id, causation_id, attempt
           FROM motor_outbox WHERE status = 'pending' AND destination_queue = ? AND timestamp <= NOW() ORDER BY id ASC LIMIT 100`,
        [this.destinationQueue],
      )
      let passFailures = 0
      for (const row of rows) {
        if (!(await this.publishRow(row))) continue
        passFailures++
      }
      // Contador de falhas CONSECUTIVAS do destino (incrementado em publishRow):
      // passada sem falha → zera; com falha → preserva o histórico anterior.
      if (passFailures === 0) this.consecutiveFailures = 0
    } finally {
      this.flushing = false
    }
  }

  /** Retorna `true` quando a publicação desta linha FALHOU. */
  private async publishRow(row: OutboxRow): Promise<boolean> {
    const message: QueueMessage = {
      messageId: row.message_id,
      type: row.type,
      taskId: row.task_id,
      executionId: row.execution_id,
      payload: typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json,
      timestamp: new Date(row.timestamp).toISOString(),
      ...(row.correlation_id ? { correlationId: row.correlation_id } : {}),
      ...(row.causation_id ? { causationId: row.causation_id } : {}),
      // A contagem de TENTATIVAS DE PROCESSAMENTO é do broker (redelivery/x-death →
      // `delivery.attempt` no QueueConsumer), nunca da outbox. A coluna `attempt` do
      // motor_outbox incrementa a CADA tentativa de PUBLICAÇÃO (sucesso ou falha) —
      // usá-la no envelope infla o contador: uma janela de instabilidade Rabbit
      // ("Channel closed") com N falhas de publish fazia a primeira entrega real ao
      // consumidor chegar com attempt=N+1 > maxAttempts, DLQ + bloqueio terminal falso
      // sem o handler nunca ter rodado (incidente bloqueios 5424/5425, 2026-12-29 —
      // subtarefas 2488/2489 bloqueadas com tentativas=1 e zero sessões).
      attempt: 1,
    }
    try {
      await this.transport.publish(row.destination_queue ?? this.queue, message, { messageId: message.messageId, persistent: true })
      await this.pool.query(
        `UPDATE motor_outbox SET status = 'published', published_at = NOW(), attempt = attempt + 1,
                last_error = NULL, updated_at = NOW()
           WHERE message_id = ? AND status = 'pending'`, [message.messageId],
      )
    } catch (error) {
      // A falha fica CLASSIFICADA na linha (kind via ErrorTaxonomy + mensagem):
      // o erro antes só ia para console.log e a coluna last_error ficava sem
      // evidência auditável do motivo da presa.
      const detail = classifyMotorErrorDetail(error)
      const errorMessage = `[${detail.kind}] ${error instanceof Error ? error.message : String(error)}`.slice(0, 4000)
      await this.pool.query(
        `UPDATE motor_outbox SET attempt = attempt + 1, last_error = ?, updated_at = NOW()
           WHERE message_id = ? AND status = 'pending'`,
        [errorMessage, message.messageId],
      )
      console.error(`[OutboxPublisher] publicação pendente ${message.messageId}:`, error)
      // Incrementa ANTES do alerta para que o limiar N-falhas veja o contador
      // vivo desta passada (não o residual da anterior).
      this.consecutiveFailures++
      await this.maybeAlertPublishFailure(row, detail.kind, errorMessage)
      return true
    }
    return false
  }

  /**
   * Alerta durável após N falhas consecutivas de publicação (task-p2-1382,
   * subtarefa 1): evento `outbox_publish_alert` em `tarefa_eventos` quando o
   * contador atinge/excede o limiar — uma única vez por mensagem presa e
   * limiar (dedupe em memória; re-disparo no próximo processo é aceitável:
   * publisher travado >limiar já gera alerta novo a cada ciclo do varredor).
   */
  private async maybeAlertPublishFailure(
    row: OutboxRow,
    kind: string,
    lastError: string,
  ): Promise<void> {
    const threshold = Math.max(1, this.options?.publishAlertThreshold ?? 5)
    if (!this.options?.taskEvents) return
    if (this.consecutiveFailures < threshold) return
    // Dedupe por (mensagem, faixa de falhas consecutivas): não repete o mesmo
    // alerta enquanto a falha continuar na mesma magnitude.
    const dedupeKey = `${row.message_id}:${Math.floor(this.consecutiveFailures / threshold)}`
    if (this.alertedDedupe.has(dedupeKey)) return
    this.alertedDedupe.add(dedupeKey)
    try {
      await this.options.taskEvents.record(row.task_id, OUTBOX_PUBLISH_ALERT_EVENT, 'motor', {
        messageId: row.message_id,
        type: row.type,
        destinationQueue: row.destination_queue,
        consecutiveFailures: this.consecutiveFailures,
        errorKind: kind,
        lastError,
      })
    } catch (error) {
      console.warn(`[OutboxPublisher] falha ao registrar ${OUTBOX_PUBLISH_ALERT_EVENT}:`, error instanceof Error ? error.message : String(error))
    }
  }
}
