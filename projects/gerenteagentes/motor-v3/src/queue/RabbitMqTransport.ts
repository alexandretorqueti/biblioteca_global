import amqp, { type ChannelModel, type ConfirmChannel, type ConsumeMessage } from 'amqplib'
import type { QueueDelivery, QueueMessage, QueuePublishOptions } from './QueueMessage.js'
import type { QueueDeliveryHandler, QueueTransport } from './QueueTransport.js'

export interface RabbitMqTransportConfig {
  url: string
  exchange: string
  prefetch: number
  queue: string
  retryQueue: string
  deadLetterQueue: string
  retryDelayMs: number
  reconnectDelayMs?: number
  maxReconnectAttempts?: number
  /** Orçamento para o RabbitMQ ficar disponível durante o boot do Motor. */
  initialConnectTimeoutMs?: number
  initialConnectRetryDelayMs?: number
  initialConnectMaxRetryDelayMs?: number
}

/** RabbitMQ com prefetch 1 permite que um handler bloqueado segure a fila.
 * O mínimo é deliberado: filas de comando e de gates continuam separadas,
 * mas nenhuma delas pode voltar ao comportamento serial por configuração.
 */
export const MIN_RABBITMQ_PREFETCH = 4
export const DEFAULT_RABBITMQ_INITIAL_CONNECT_TIMEOUT_MS = 150_000
export const DEFAULT_RABBITMQ_INITIAL_CONNECT_RETRY_DELAY_MS = 1_000
export const DEFAULT_RABBITMQ_INITIAL_CONNECT_MAX_RETRY_DELAY_MS = 10_000

export function normalizeRabbitMqPrefetch(value: number | string | undefined, fallback = 5): number {
  const parsed = typeof value === 'string' ? Number(value) : value
  const candidate = Number.isFinite(parsed) ? Math.trunc(parsed as number) : Math.trunc(fallback)
  return Math.max(MIN_RABBITMQ_PREFETCH, candidate)
}

/** Decisão do visitor de DLQ: remover da fila ('ack') ou devolver ('retry'). */
export type DeadLetterVerdict = 'ack' | 'retry'

export interface DeadLetterVisit {
  message: QueueMessage
  /** Soma dos counts de x-death (quantas vezes o broker já matou a mensagem). */
  deathCount: number
}

/** Adaptador RabbitMQ com retry por TTL e fila de mensagens mortas. */
export class RabbitMqTransport implements QueueTransport {
  private connection: ChannelModel | null = null
  private channel: ConfirmChannel | null = null
  private reconnecting = false
  private reconnectAttempts = 0
  /** Incrementa a cada conexão estabelecida com sucesso. Proxy de "qual é a conexão atual". */
  private connectionGeneration = 0
  private consumers = new Map<string, QueueDeliveryHandler>()
  private connectPromise: Promise<void> | null = null

  constructor(private readonly config: RabbitMqTransportConfig) {}

  async connect(): Promise<void> {
    if (this.channel) return
    if (this.connectPromise) return this.connectPromise

    this.connectPromise = this.connectWithRetry().finally(() => {
      this.connectPromise = null
    })
    return this.connectPromise
  }

  private async connectWithRetry(): Promise<void> {
    const timeoutMs = this.config.initialConnectTimeoutMs ?? DEFAULT_RABBITMQ_INITIAL_CONNECT_TIMEOUT_MS
    const retryDelayMs = this.config.initialConnectRetryDelayMs ?? DEFAULT_RABBITMQ_INITIAL_CONNECT_RETRY_DELAY_MS
    const maxRetryDelayMs = this.config.initialConnectMaxRetryDelayMs ?? DEFAULT_RABBITMQ_INITIAL_CONNECT_MAX_RETRY_DELAY_MS
    const startedAt = Date.now()
    let attempt = 0

    while (true) {
      attempt++
      try {
        await this.connectOnce()
        this.reconnectAttempts = 0
        this.connectionGeneration++
        return
      } catch (error) {
        const elapsedMs = Date.now() - startedAt
        const remainingMs = timeoutMs - elapsedMs
        if (remainingMs <= 0) throw error

        const delayMs = Math.min(
          retryDelayMs * Math.pow(2, attempt - 1),
          maxRetryDelayMs,
          remainingMs,
        )
        console.warn(`[RabbitMqTransport] RabbitMQ indisponível no boot; nova tentativa em ${delayMs}ms (tentativa ${attempt})`)
        await new Promise<void>(resolve => setTimeout(resolve, delayMs))
      }
    }
  }

  private async connectOnce(): Promise<void> {
    const connection = await amqp.connect(this.config.url)
    let channel: ConfirmChannel | null = null
    try {
      channel = await connection.createConfirmChannel()
      await channel.assertExchange(this.config.exchange, 'direct', { durable: true })
      await channel.prefetch(normalizeRabbitMqPrefetch(this.config.prefetch))

      this.connection = connection
      this.channel = channel

      // Listener de erro no canal — não crasha o motor, tenta reconectar
      channel.on('error', (error) => {
      console.error('[RabbitMqTransport] Canal fechado com erro:', error.message)
      this.scheduleReconnect()
    })

      // Listener de fechamento do canal
      channel.on('close', () => {
      console.warn('[RabbitMqTransport] Canal fechado pelo servidor')
      this.scheduleReconnect()
    })

      // Listener de erro na conexão
      connection.on('error', (error) => {
      console.error('[RabbitMqTransport] Conexão RabbitMQ com erro:', error.message)
    })

      // Listener de fechamento da conexão
      connection.on('close', () => {
      console.warn('[RabbitMqTransport] Conexão RabbitMQ fechada')
      this.scheduleReconnect()
    })

    } catch (error) {
      await channel?.close().catch(() => undefined)
      await connection.close().catch(() => undefined)
      throw error
    }
  }

  async publish(queue: string, message: QueueMessage, options: QueuePublishOptions = {}): Promise<void> {
    const channel = this.requireChannel()
    await this.ensureQueue(queue)
    const published = channel.publish(
      this.config.exchange,
      queue,
      Buffer.from(JSON.stringify(message), 'utf8'),
      {
        contentType: 'application/json',
        contentEncoding: 'utf-8',
        persistent: options.persistent ?? true,
        messageId: options.messageId ?? message.messageId,
        correlationId: options.correlationId ?? message.correlationId,
        headers: { causationId: options.causationId ?? message.causationId },
      },
    )
    if (!published) throw new Error(`RabbitMQ não aceitou a mensagem ${message.messageId}`)
    await channel.waitForConfirms()
  }

  async consume(queue: string, handler: QueueDeliveryHandler): Promise<void> {
    // Salva consumer para reconectar depois se necessário
    // Reconexões podem chamar consume novamente. A chave da fila torna o
    // registro idempotente e evita duas entregas para o mesmo handler.
    this.consumers.set(queue, handler)
    const channel = this.requireChannel()
    await this.ensureQueue(queue)
    await channel.consume(queue, async (raw: ConsumeMessage | null) => {
      if (!raw) return
      let message: QueueMessage
      try {
        message = JSON.parse(raw.content.toString('utf8')) as QueueMessage
      } catch (error) {
        console.error('[RabbitMqTransport] mensagem inválida:', error)
        channel.nack(raw, false, false)
        return
      }
      const attempt = this.retryAttempt(raw)
      try {
        await handler({
          message: { ...message, attempt: Math.max(message.attempt || 1, attempt) },
          attempt,
          redelivered: raw.fields.redelivered,
          raw,
        })
      } catch (error) {
        console.error('[RabbitMqTransport] erro no handler da mensagem:', error)
        // Não propaga erro — handler é responsável por fazer nack/deadLetter
      }
    }, { noAck: false })
  }

  ack(delivery: QueueDelivery): void {
    try {
      this.requireChannel().ack(delivery.raw as ConsumeMessage)
    } catch (error) {
      console.error('[RabbitMqTransport] erro ao fazer ack:', error)
      // Canal pode estar fechado — não propaga erro
    }
  }

  nack(delivery: QueueDelivery, requeue: boolean): void {
    try {
      this.requireChannel().nack(delivery.raw as ConsumeMessage, false, requeue)
    } catch (error) {
      console.error('[RabbitMqTransport] erro ao fazer nack:', error)
      // Canal pode estar fechado — não propaga erro
    }
  }

  async deadLetter(delivery: QueueDelivery, reason: string): Promise<void> {
    const raw = delivery.raw as ConsumeMessage
    const message = {
      ...delivery.message,
      payload: { ...delivery.message.payload, deadLetterReason: reason },
    }
    const published = this.requireChannel().publish(
      this.config.exchange,
      this.config.deadLetterQueue,
      Buffer.from(JSON.stringify(message), 'utf8'),
      {
        contentType: 'application/json',
        contentEncoding: 'utf-8',
        persistent: true,
        messageId: message.messageId,
        headers: { deadLetterReason: reason },
      },
    )
    if (!published) throw new Error(`RabbitMQ não aceitou a DLQ ${message.messageId}`)
    await this.requireChannel().waitForConfirms()
    this.requireChannel().ack(raw)
  }

  /**
   * Close tolerante a falha: o amqplib rejeita channel.close()/connection.close()
   * quando o broker já matou o canal (IllegalOperationError: "Channel closed").
   * No incidente de 30/11 isso lançava ANTES de `this.channel = null`, deixando o
   * canal morto no estado e repetindo a falha em todas as rodadas de reconexão.
   * O objetivo do close é limpar o estado — falhar no teardown de algo que já
   * morreu não pode impedir isso.
   */
  async close(): Promise<void> {
    try { await this.channel?.close() } catch { /* canal já morto pelo broker — ok */ }
    try { await this.connection?.close() } catch { /* conexão já morta — ok */ }
    this.channel = null
    this.connection = null
  }

  /**
   * Profundidade atual de uma fila (observabilidade de DLQ). Usa um canal
   * temporário: checkQueue em fila inexistente (404) fecha o canal, e o canal
   * principal é compartilhado com o consumo. Retorna null quando não é possível
   * medir (desconectado/fila ausente) — nunca lança.
   */
  async queueDepth(queue: string): Promise<number | null> {
    if (!this.connection) return null
    let probe: Awaited<ReturnType<ChannelModel['createChannel']>> | null = null
    try {
      probe = await this.connection.createChannel()
      const result = await probe.checkQueue(queue)
      return result.messageCount
    } catch {
      return null
    } finally {
      await probe?.close().catch(() => undefined)
    }
  }

  /**
   * Percorre até `max` mensagens de uma fila (uso previsto: DLQs) com
   * `basic.get` em canal temporário — mesmo padrão de `queueDepth`, não
   * interfere no consumo principal. O visitor decide o destino de cada
   * mensagem: 'ack' (remove da fila) ou 'retry' (devolve e INTERROMPE o
   * ciclo — falha de infraestrutura não deve varrer o resto da fila).
   * Mensagem com JSON ilegível nunca é descartada: volta para a fila e o
   * ciclo encerra (cabeça-de-fila envenenada fica visível em log).
   */
  async visitDeadLetters(
    queue: string,
    max: number,
    visitor: (visit: DeadLetterVisit) => Promise<DeadLetterVerdict>,
  ): Promise<{ acked: number; retried: number }> {
    const outcome = { acked: 0, retried: 0 }
    if (!this.connection) return outcome
    let probe: Awaited<ReturnType<ChannelModel['createChannel']>> | null = null
    try {
      probe = await this.connection.createChannel()
      for (let i = 0; i < Math.max(1, Math.trunc(max)); i++) {
        const raw = await probe.get(queue, { noAck: false })
        if (!raw) break
        let message: QueueMessage
        try {
          message = JSON.parse(raw.content.toString('utf8')) as QueueMessage
        } catch (error) {
          console.error(`[RabbitMqTransport] ${queue}: mensagem ilegível mantida na fila:`, error instanceof Error ? error.message : error)
          probe.nack(raw, false, true)
          outcome.retried += 1
          break
        }
        const deaths = raw.properties.headers?.['x-death']
        const deathCount = Array.isArray(deaths)
          ? deaths.reduce<number>((sum, death) => sum + Number((death as { count?: unknown })?.count ?? 0), 0)
          : 0
        let verdict: DeadLetterVerdict
        try {
          verdict = await visitor({ message, deathCount })
        } catch (error) {
          verdict = 'retry'
          console.error(`[RabbitMqTransport] ${queue}: visitor falhou, mensagem devolvida:`, error instanceof Error ? error.message : error)
        }
        if (verdict === 'ack') {
          probe.ack(raw)
          outcome.acked += 1
        } else {
          probe.nack(raw, false, true)
          outcome.retried += 1
          break
        }
      }
    } catch (error) {
      console.error(`[RabbitMqTransport] visita à fila ${queue} falhou:`, error instanceof Error ? error.message : error)
    } finally {
      await probe?.close().catch(() => undefined)
    }
    return outcome
  }

  private requireChannel(): ConfirmChannel {
    if (!this.channel) throw new Error('RabbitMqTransport não conectado')
    return this.channel
  }

  private async ensureQueue(queue: string): Promise<void> {
    const channel = this.requireChannel()
    if (queue === this.config.queue) {
      await channel.assertQueue(queue, {
        durable: true,
        arguments: {
          'x-dead-letter-exchange': this.config.exchange,
          'x-dead-letter-routing-key': this.config.retryQueue,
        },
      })
      await channel.assertQueue(this.config.retryQueue, {
        durable: true,
        arguments: {
          'x-message-ttl': this.config.retryDelayMs,
          'x-dead-letter-exchange': this.config.exchange,
          'x-dead-letter-routing-key': this.config.queue,
        },
      })
      await channel.assertQueue(this.config.deadLetterQueue, { durable: true })
      await channel.bindQueue(this.config.retryQueue, this.config.exchange, this.config.retryQueue)
      await channel.bindQueue(this.config.deadLetterQueue, this.config.exchange, this.config.deadLetterQueue)
    } else {
      // Publicação cruzada (ex.: TASK_BLOCKED em motor.monitor a partir do
      // transport de commands/outbox): declarar com a MESMA topologia DLX
      // padronizada do ramo de consumo. Assert plain contra fila que já tem
      // x-dead-letter-exchange fecha o canal com 406 PRECONDITION_FAILED —
      // incidente 2026-10-07: após o consumer da task-p2-949 recriar
      // motor.monitor com DLX, o canal do publisher (green e blue) morreu na
      // primeira publicação, matando junto consumers e batch de deploy.
      await channel.assertQueue(queue, {
        durable: true,
        arguments: {
          'x-dead-letter-exchange': this.config.exchange,
          'x-dead-letter-routing-key': `${queue}.retry`,
        },
      })
      await channel.assertQueue(`${queue}.retry`, {
        durable: true,
        arguments: {
          'x-message-ttl': this.config.retryDelayMs,
          'x-dead-letter-exchange': this.config.exchange,
          'x-dead-letter-routing-key': queue,
        },
      })
      await channel.assertQueue(`${queue}.dlq`, { durable: true })
      await channel.bindQueue(`${queue}.retry`, this.config.exchange, `${queue}.retry`)
      await channel.bindQueue(`${queue}.dlq`, this.config.exchange, `${queue}.dlq`)
    }
    await channel.bindQueue(queue, this.config.exchange, queue)
  }

  private retryAttempt(raw: ConsumeMessage): number {
    const deaths = raw.properties.headers?.['x-death']
    if (!Array.isArray(deaths)) return 1
    const retryCount = deaths
      .filter(entry => entry && entry.queue === this.config.retryQueue)
      .reduce((total, entry) => total + Number(entry.count ?? 0), 0)
    return retryCount + 1
  }

  /**
   * Agenda reconexão automática após falha do canal.
   * Usa exponential backoff para evitar spam de reconexões.
   */
  private scheduleReconnect(): void {
    // Guard: não agenda reconexão se já há uma em andamento.
    if (this.reconnecting) return

    const maxAttempts = this.config.maxReconnectAttempts ?? 10

    if (this.reconnectAttempts >= maxAttempts) {
      // Não para para sempre: agenda uma nova rodada após 60s.
      // (Correção do incidente 1159: o motor esgotava as 10 tentativas e
      // nunca mais tentava, mesmo com o broker disponível.)
      console.error(
        `[RabbitMqTransport] máximo de tentativas de reconexão atingido (${maxAttempts}); aguardando 60s para nova rodada`,
      )
      setTimeout(() => {
        this.reconnectAttempts = 0
        this.scheduleReconnect()
      }, 60_000)
      return
    }

    this.reconnecting = true
    this.reconnectAttempts++
    // Geração da conexão vigente no momento do agendamento. Uma rodada só é
    // desnecessária se uma conexão NOVA foi estabelecida depois do agendamento
    // (ghost round). NUNCA usar `this.channel != null` como proxy de saúde:
    // quando o broker cai, o canal morto continua não-nulo até o close() da
    // própria rodada — um guard por canal abortaria toda reconexão legítima.
    const generationAtSchedule = this.connectionGeneration
    const delay = this.config.reconnectDelayMs ?? 5000
    const backoff = Math.min(delay * Math.pow(2, this.reconnectAttempts - 1), 60000)

    console.warn(`[RabbitMqTransport] reconectando em ${backoff}ms (tentativa ${this.reconnectAttempts}/${maxAttempts})`)

    setTimeout(async () => {
      // Ghost round (incidente 1159): listener 'close' do canal antigo disparou
      // DEPOIS de uma reconexão bem-sucedida. Se a geração mudou, já existe uma
      // conexão nova — aborta sem tocar nela.
      if (this.connectionGeneration !== generationAtSchedule) {
        this.reconnecting = false
        return
      }

      try {
        console.log('[RabbitMqTransport] iniciando reconexão...')

        // Remove listeners do canal/conexão antigos para evitar que
        // listeners fantasma disparem mais reconexões.
        this.channel?.removeAllListeners?.()
        this.connection?.removeAllListeners?.()

        await this.close()

        // Re-checa após o close (outra conexão pode ter sido estabelecida no intervalo)
        if (this.connectionGeneration !== generationAtSchedule) {
          this.reconnecting = false
          return
        }

        await this.connect()

        // Re-registra todos os consumers
        for (const [queue, handler] of this.consumers) {
          console.log(`[RabbitMqTransport] re-registrando consumer na fila ${queue}`)
          await this.consume(queue, handler)
        }

        console.log('[RabbitMqTransport] reconexão bem-sucedida')
        this.reconnecting = false
      } catch (error) {
        console.error('[RabbitMqTransport] falha na reconexão:', error)
        this.reconnecting = false
        this.scheduleReconnect() // Tenta novamente
      }
      // Sem finally: reconnecting só é liberado explicitamente no sucesso
      // ou na falha (que agenda nova tentativa).
    }, backoff)
  }
}
