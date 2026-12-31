import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { Pool } from 'mysql2/promise'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'

/** Evento durável gravado em `tarefa_eventos` quando uma linha envelhece no outbox. */
export const OUTBOX_DEFER_AGING_EVENT = 'outbox_defer_aging'

/** Limiares padrão exportados para o wiring no start.ts (task-p2-1426). */
export const OUTBOX_AGING_ALERT_MINUTES_DEFAULT = 30
export const OUTBOX_AGING_ALERT_DEFERS_DEFAULT = 8
export const OUTBOX_AGING_INTERVAL_MS_DEFAULT = 60_000

interface AgingRow extends RowDataPacket {
  id: number | string
  message_id: string
  type: string
  task_id: string | null
  defer_count: number | string
  age_minutes: number | string
  deferred_reason: string | null
}

export interface OutboxDeferAgingWatcherConfig {
  /** Idade de CRIAÇÃO (min) acima da qual a linha pending vira alerta. Default: 30. */
  alertAgeMinutes?: number
  /** defer_count a partir do qual a linha pending vira alerta (fronteira inclusiva). Default: 8. */
  alertDeferCount?: number
  /** Intervalo do ciclo periódico (ms). Default: 60 segundos. */
  intervalMs?: number
  /** Máximo de linhas avaliadas por ciclo. Default: 100. */
  cycleLimit?: number
}

export interface OutboxDeferAgingSummary {
  /** Linhas envelhecidas selecionadas pelo SELECT do ciclo. */
  aged: number
  /** Eventos efetivamente emitidos (com sucesso) neste ciclo. */
  alerted: number
}

/**
 * Vigia de envelhecimento do outbox (task-p2-1426, subtarefa 1).
 *
 * Cenário coberto (incidente 30/12/2026, mensagem 5fcfd9f2 / task 1413
 * URGENTE): adiamentos legítimos de dreno/backoff/lock
 * (`deferUntilMotorIsActive`, `deferUntilProcessingLeaseExpires`,
 * `requeueForDeployRetry`) gravam `updated_at = NOW()` junto do novo timestamp
 * futuro. O OutboxStuckReconciler mede idade por COALESCE(updated_at,
 * created_at), então uma linha re-adiada "para sempre" parece sempre jovem —
 * 2h30 sem nenhum alerta enquanto o projeto inteiro parecia parado.
 *
 * Este vigia mede a IDADE DE CRIAÇÃO (`created_at`) e o `defer_count`:
 * 1. SELECT apenas leitura de linhas `pending` ainda não alertadas
 *    (`aging_alerted_at IS NULL`) com idade >= limiar OU defer_count >= limiar;
 * 2. Para cada linha, grava o evento durável `outbox_defer_aging` via
 *    TaskEventSink (aparece no chat/timeline da tarefa);
 * 3. SOMENTE após gravação bem-sucedida, marca `aging_alerted_at = NOW()` —
 *    dedupe persistido que sobrevive a restart, somado ao Set em memória
 *    (dedupe dentro do processo).
 *
 * Invariantes:
 * - NUNCA re-dirige a linha: o adiamento é legítimo (dreno/lock/lease); a
 *   correção é VISIBILIDADE. Nada toca `status`, `attempt` ou `defer_count`.
 * - O UPDATE de marcação fixa `updated_at = updated_at` explicitamente porque
 *   a coluna tem ON UPDATE CURRENT_TIMESTAMP — um UPDATE "inocente"
 *   refresharia o timestamp e enganaria o OutboxStuckReconciler.
 * - Log estruturado uma única vez por linha (só quando o evento é emitido).
 */
export class OutboxDeferAgingWatcher {
  private readonly alertAgeMinutes: number
  private readonly alertDeferCount: number
  private readonly intervalMs: number
  private readonly cycleLimit: number
  private timer: NodeJS.Timeout | null = null
  /** Dedupe em memória no ciclo de vida do processo (o marcador persistido cobre restarts). */
  private readonly alertedMessageIds = new Set<string>()

  constructor(
    private readonly pool: Pool,
    config: OutboxDeferAgingWatcherConfig = {},
    /** Sink best-effort dos eventos duráveis (MySqlTaskEventRecorder compartilhado). */
    private readonly taskEvents?: TaskEventSink,
  ) {
    this.alertAgeMinutes = Math.max(1, config.alertAgeMinutes ?? OUTBOX_AGING_ALERT_MINUTES_DEFAULT)
    this.alertDeferCount = Math.max(1, config.alertDeferCount ?? OUTBOX_AGING_ALERT_DEFERS_DEFAULT)
    this.intervalMs = Math.max(1_000, config.intervalMs ?? OUTBOX_AGING_INTERVAL_MS_DEFAULT)
    this.cycleLimit = Math.max(1, config.cycleLimit ?? 100)
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.reconcile(), this.intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Uma passagem do vigia. Best-effort: erros de ciclo nunca derrubam o processo. */
  async reconcile(): Promise<OutboxDeferAgingSummary> {
    const summary: OutboxDeferAgingSummary = { aged: 0, alerted: 0 }
    try {
      const rows = await this.findAgedRows()
      summary.aged = rows.length
      for (const row of rows) {
        const messageId = String(row.message_id)
        if (this.alertedMessageIds.has(messageId)) continue
        const ageMinutes = Number(row.age_minutes ?? 0)
        const deferCount = Number(row.defer_count ?? 0)
        const payload = {
          messageId,
          type: String(row.type),
          taskId: row.task_id == null ? null : String(row.task_id),
          deferCount,
          ageMinutes,
          deferredReason: row.deferred_reason == null ? null : String(row.deferred_reason),
        }
        try {
          if (this.taskEvents && row.task_id) {
            await this.taskEvents.record(String(row.task_id), OUTBOX_DEFER_AGING_EVENT, 'motor', payload)
          }
        } catch (error) {
          // Sem evento gravado não há marcador: a próxima passagem tenta de novo.
          console.warn('[Motor v3] falha ao registrar outbox_defer_aging:', error instanceof Error ? error.message : String(error))
          continue
        }
        const marked = await this.markAlerted(messageId)
        // Marked=false significa que outra instância/iteração já marcou — dedupe
        // persistido venceu; marcamos em memória igualmente para evitar re-tentar.
        this.alertedMessageIds.add(messageId)
        if (marked) {
          summary.alerted++
          // Log estruturado UMA vez por linha, só quando o evento foi emitido.
          console.log(`[Motor v3][outbox_defer_aging] ${JSON.stringify(payload)}`)
        }
      }
    } catch (error) {
      console.error('[Motor v3] Falha no ciclo de outbox_defer_aging_watcher:', error instanceof Error ? error.message : String(error))
    }
    return summary
  }

  /**
   * Linhas pending envelhecidas ainda não alertadas. Somente leitura:
   * idade medida por created_at (nunca updated_at — re-adiamento legítimo
   * re-escreve updated_at e mascararia a idade real).
   */
  private async findAgedRows(): Promise<AgingRow[]> {
    const [rows] = await this.pool.query<AgingRow[]>(
      `SELECT o.id, o.message_id, o.type, o.task_id, o.defer_count,
              TIMESTAMPDIFF(MINUTE, o.created_at, NOW()) AS age_minutes,
              JSON_UNQUOTE(JSON_EXTRACT(o.payload_json, '$.deferredReason')) AS deferred_reason
         FROM motor_outbox o
        WHERE o.status = 'pending'
          AND o.aging_alerted_at IS NULL
          AND (TIMESTAMPDIFF(MINUTE, o.created_at, NOW()) >= ? OR o.defer_count >= ?)
        ORDER BY o.id ASC
        LIMIT ${this.cycleLimit}`,
      [this.alertAgeMinutes, this.alertDeferCount],
    )
    return rows ?? []
  }

  /**
   * Marca o alerta persistido. `updated_at = updated_at` é obrigatório: a
   * coluna tem ON UPDATE CURRENT_TIMESTAMP e um UPDATE inocente refresharia o
   * timestamp, enganando o filtro de idade do OutboxStuckReconciler.
   */
  private async markAlerted(messageId: string): Promise<boolean> {
    const [result] = await this.pool.query<ResultSetHeader>(
      `UPDATE motor_outbox SET aging_alerted_at = NOW(), updated_at = updated_at
        WHERE message_id = ? AND aging_alerted_at IS NULL
        LIMIT 1`,
      [messageId],
    )
    return Number(result?.affectedRows ?? 0) > 0
  }
}
