/**
 * MySqlEventLogger — sink de banco para o EventLogger (D8 da auditoria do
 * catálogo de eventos, task-p2-1279 / subtarefa 2148).
 *
 * Fecha o ciclo de observabilidade do catálogo: cada mensagem que passa pelo
 * MessageBus (directions sent/received/event/action) ganha uma linha
 * APPEND-ONLY em `motor_event_log` — a trilha persistida que permite
 * "consultar as tabelas para saber o que aconteceu" sem depender de stdout.
 *
 * Garantias de projeto (na ordem de importância):
 * 1. NUNCA quebra o bus: o sink captura TODAS as falhas internas (MySQL fora,
 *    tabela ausente, payload não serializável) e apenas contabiliza avisos.
 *    O `EventLogger.onMessage` já protege cada sink com try/catch, mas o
 *    supressor de spam aqui evita um console.error por mensagem durante uma
 *    indisponibilidade prolongada do banco (padrão da classe "loops de erro
 *    silenciosos/zumbis" — MEMORY 2026-12-04/07).
 * 2. APPEND-ONLY: apenas INSERT; nenhuma UPDATE/DELETE, nenhum DDL. A tabela
 *    já existe no schema (src/db/schema.ts) e no bootstrap.
 * 3. Linhas limitadas: payloads enormes (transcripts de sessão) são
 *    substituídos por um marcador `{truncated, chars, preview}` e campos
 *    VARCHAR são cortados no tamanho da coluna — MySQL em modo estrito
 *    transformaria estouro em erro por mensagem (limites são em BYTES;
 *    o corte usa o guardado UTF-8 do `utf8Truncate`, mesma regra da
 *    classe do incidente da subtarefa 1902).
 *
 * Retenção: a tabela cresce indefinidamente por design (o log de mensagens é
 * de alto volume). Não há expurgo embutido — a limpeza é operação de
 * manutenção (DELETE por created_at), nunca deste sink.
 */
import type { Pool } from 'mysql2/promise'
import type { LogEntry, LogSink } from './EventLogger.js'
import { truncateResultadoUtf8 } from '../shared/utf8Truncate.js'

export interface MySqlEventLoggerOptions {
  /** Teto (em chars UTF-16) do JSON serializado do payload; acima, vira preview. */
  maxPayloadChars?: number
  /** A partir de N falhas consecutivas, espaça os avisos (1, N, N·2, N·3...). */
  warnEveryConsecutiveFailures?: number
  /** Permite observar as contagens em testes/diagnóstico sem estado global. */
  onWarning?: (message: string, error: unknown) => void
}

/** Limites de coluna (utf8mb4) de `motor_event_log` — corte defensivo. */
const COLUMN_LIMITS = {
  direction: 8,
  messageType: 200,
  tarefaId: 100,
  model: 200,
  correlationId: 200,
} as const

const DEFAULT_MAX_PAYLOAD_CHARS = 50_000
const DEFAULT_WARN_EVERY = 100

export class MySqlEventLogger {
  readonly maxPayloadChars: number
  private consecutiveFailures = 0
  private totalFailures = 0
  private totalWritten = 0

  constructor(
    private readonly pool: Pool,
    private readonly options: MySqlEventLoggerOptions = {},
  ) {
    this.maxPayloadChars = options.maxPayloadChars ?? DEFAULT_MAX_PAYLOAD_CHARS
  }

  /** Contadores para diagnóstico exposto (nunca usados para decisão de rota). */
  stats(): { written: number; failures: number; consecutiveFailures: number } {
    return {
      written: this.totalWritten,
      failures: this.totalFailures,
      consecutiveFailures: this.consecutiveFailures,
    }
  }

  /**
   * Adaptador `LogSink` pronto para `EventLogger.addSink`. Mantém `this`
   * ligado e nunca propaga rejeição ao middleware do bus.
   */
  readonly sink: LogSink = (entry: LogEntry) => this.write(entry)

  async write(entry: LogEntry): Promise<void> {
    try {
      const payloadJson = this.serializePayload(entry.payload)
      await this.pool.query(
        `INSERT INTO motor_event_log
          (direction, message_type, tarefa_id, subtarefa_id, model, generation, correlation_id, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          this.clip(entry.direction, COLUMN_LIMITS.direction),
          this.clip(entry.messageType, COLUMN_LIMITS.messageType),
          entry.tarefaId != null ? this.clip(entry.tarefaId, COLUMN_LIMITS.tarefaId) : null,
          entry.subtarefaId ?? null,
          entry.model != null ? this.clip(entry.model, COLUMN_LIMITS.model) : null,
          Number.isInteger(entry.generation) ? entry.generation : null,
          entry.correlationId != null ? this.clip(entry.correlationId, COLUMN_LIMITS.correlationId) : null,
          payloadJson,
          entry.createdAt instanceof Date && !Number.isNaN(entry.createdAt.getTime())
            ? entry.createdAt
            : new Date(),
        ],
      )
      this.consecutiveFailures = 0
      this.totalWritten += 1
    } catch (error) {
      this.totalFailures += 1
      const at = this.consecutiveFailures
      this.consecutiveFailures += 1
      const every = Math.max(1, this.options.warnEveryConsecutiveFailures ?? DEFAULT_WARN_EVERY)
      // Primeira falha do surto sempre avisa; depois apenas a cada `every`
      // falhas consecutivas — sem silenciar permanentemente.
      if (at === 0 || at % every === 0) {
        const message =
          `[MySqlEventLogger] sink de motor_event_log falhou (falhas consecutivas: ${this.consecutiveFailures}): ` +
          `${error instanceof Error ? error.message : String(error)}`
        if (this.options.onWarning) this.options.onWarning(message, error)
        else console.warn(message)
      }
    }
  }

  /**
   * Serializa o payload para a coluna JSON com teto de tamanho. Payloads que
   * não sobreviveriam (circular, BigInt, função) viram marcador estruturado;
   * nunca lançam.
   */
  private serializePayload(payload: Record<string, any> | undefined | null): string | null {
    if (payload == null) return null
    let serialized: string
    try {
      serialized = JSON.stringify(payload)
    } catch (error) {
      try {
        return JSON.stringify({
          serializationError: error instanceof Error ? error.message : String(error),
          keys: Object.keys(payload as object).slice(0, 50),
        })
      } catch {
        return null
      }
    }
    if (serialized == null) return null // payloads que serializam para undefined
    if (serialized.length <= this.maxPayloadChars) return serialized
    // Preserva início + FIM (marcadores de protocolo como ::DONE:: vivem na
    // última linha do payload; cortar só o início os destruiria).
    return JSON.stringify({
      truncated: true,
      chars: serialized.length,
      preview: truncateResultadoUtf8(serialized, Math.floor(this.maxPayloadChars * 0.9)),
    })
  }

  /** Corte defensivo por BYTES (limite do MySQL é byte-based), preservando UTF-8. */
  private clip(value: string, maxBytes: number): string {
    if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
    return truncateResultadoUtf8(value, maxBytes) ?? ''
  }
}
