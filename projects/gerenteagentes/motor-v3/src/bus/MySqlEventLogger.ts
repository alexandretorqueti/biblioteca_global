/**
 * MySqlEventLogger — sink de banco do EventLogger (auditoria D8, 13/12/2026).
 *
 * Fecha o ciclo de observabilidade do catálogo: a trilha de eventos do MessageBus
 * (antes apenas stdout/memória — "futuro tabela motor_event_log" no cabeçalho de
 * `bus/EventLogger.ts`) passa a ser persistida append-only em `motor_event_log`
 * (taskId/messageType/payload/created_at), permitindo consultar "o que
 * aconteceu" direto nas tabelas, complementando `motor_operation_log` e
 * `motor_occurrences` dos componentes governados.
 *
 * Contrato: implementa `LogSink` de `bus/EventLogger.ts` — NUNCA lança (falha de
 * sink é logada e engolida; o EventLogger já isola cada sink). Escritas são
 * fire-and-forget best-effort: o pipeline de mensagens jamais depende do sink.
 */

import type { Pool, ResultSetHeader } from 'mysql2/promise'
import type { LogEntry, LogSink } from '../bus/EventLogger.js'

export interface MySqlEventLoggerOptions {
  /** Pool mysql2 (ou compatível com `.query`). */
  pool: Pool
  /**
   * Máximo de entradas mantidas em buffer antes do flush (default 50). Um
   * insert por entrada é caro em volume alto; o flush agrupa em um único
   * `INSERT ... VALUES (...),(...)`.
   */
  batchSize?: number
  /** Intervalo do flush periódico em ms (default 5000). */
  flushIntervalMs?: number
  /**
   * Filtra o que persistir (default: tudo). Útil para desligar direções
   * ruidosas (`received`/`sent`) mantendo `event`/`action`.
   */
  shouldPersist?: (entry: LogEntry) => boolean
}

export class MySqlEventLogger {
  private readonly pool: Pool
  private readonly batchSize: number
  private readonly flushIntervalMs: number
  private readonly shouldPersist: (entry: LogEntry) => boolean
  private buffer: LogEntry[] = []
  private timer: NodeJS.Timeout | null = null
  private flushed = 0
  private failed = 0

  constructor(options: MySqlEventLoggerOptions) {
    this.pool = options.pool
    this.batchSize = Math.max(1, Math.floor(options.batchSize ?? 50))
    this.flushIntervalMs = Math.max(250, Math.floor(options.flushIntervalMs ?? 5000))
    this.shouldPersist = options.shouldPersist ?? (() => true)
  }

  /** Sink do EventLogger: enfileira a entrada; o flush é assíncrono/agrupado. */
  async append(entry: LogEntry): Promise<void> {
    try {
      if (!this.shouldPersist(entry)) return
      this.buffer.push(entry)
      if (this.buffer.length >= this.batchSize) await this.flush()
      else this.ensureTimer()
    } catch (error) {
      // Sink jamais lança (contrato LogSink + invariante de observabilidade).
      this.failed += 1
      console.warn('[MySqlEventLogger] falha ao enfileirar entrada:', error instanceof Error ? error.message : String(error))
    }
  }

  /** Compatibilidade com o alias `sink` usado em testes. */
  async sink(entry: LogEntry): Promise<void> {
    await this.append(entry)
  }

  private ensureTimer(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.flush().catch(() => { /* flush já loga e zera */ })
    }, this.flushIntervalMs)
    this.timer.unref?.()
  }

  /** Grava o buffer em `motor_event_log` (append-only). Nunca lança. */
  async flush(): Promise<number> {
    if (this.buffer.length === 0) return 0
    const batch = this.buffer
    this.buffer = []
    try {
      const values = batch.map(entry => [
        entry.direction,
        entry.messageType.slice(0, 200),
        entry.tarefaId,
        entry.subtarefaId,
        entry.model,
        entry.generation,
        entry.correlationId,
        JSON.stringify(entry.payload ?? {}),
        entry.createdAt,
      ])
      const placeholders = values.map(() => '(?,?,?,?,?,?,?,?,?)').join(',')
      await this.pool.query<ResultSetHeader>(
        `INSERT INTO motor_event_log
           (direction, message_type, tarefa_id, subtarefa_id, model, generation, correlation_id, payload_json, created_at)
         VALUES ${placeholders}`,
        values.flat(),
      )
      this.flushed += batch.length
      return batch.length
    } catch (error) {
      this.failed += batch.length
      console.warn(
        `[MySqlEventLogger] falha ao gravar ${batch.length} entrada(s) em motor_event_log:`,
        error instanceof Error ? error.message : String(error),
      )
      return 0
    }
  }

  /** Encerra o timer e dá flush final (chamado no shutdown do processo). */
  async close(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    await this.flush().catch(() => { /* close nunca lança */ })
  }

  /**
   * Fábrica usada pelo start.ts: cria o sink e expõe `append` no formato
   * `LogSink` ((entry) => void | Promise<void>) exigido pelo EventLogger.
   */
  asSink(): LogSink {
    return (entry: LogEntry) => this.append(entry)
  }

  /** Métricas do sink (para health check/testes). */
  stats(): { buffered: number; flushed: number; failed: number } {
    return { buffered: this.buffer.length, flushed: this.flushed, failed: this.failed }
  }
}

/**
 * Fábrica usada pelo start.ts: cria o sink e devolve o adapter `LogSink` já no
 * formato que o EventLogger consome (junto do stdout).
 */
export function createMySqlEventLoggerSink(pool: Pool, options: Omit<MySqlEventLoggerOptions, 'pool'> = {}): LogSink {
  return new MySqlEventLogger({ pool, ...options }).asSink()
}
