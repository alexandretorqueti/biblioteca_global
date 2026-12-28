import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'

/** Evento durável gravado em `tarefa_eventos` quando a presa é re-dirigida. */
export const OUTBOX_STUCK_REDRIIVEN_EVENT = 'outbox_stuck_redriven'

interface StuckRow extends RowDataPacket {
  id: number | string
  message_id: string
  type: string
  destination_queue: string | null
  task_id: string | null
}

export interface OutboxStuckReconcilerConfig {
  /** Idade mínima da mensagem para ser considerada presa (ms). Default: 5 minutos. */
  thresholdMs?: number
  /** Intervalo do ciclo periódico (ms). Default: 60 segundos. */
  intervalMs?: number
  /** Máximo de linhas re-dirigidas por ciclo. Default: 100. */
  cycleLimit?: number
}

export interface OutboxStuckSummary {
  stuck: number
  redriven: number
}

/** Callback executado pelo varredor após resetar uma linha presa para pending. */
export type RedriveCallback = (row: StuckRow) => Promise<void>

/** Comandos com gate humano que NUNCA são re-dirigidos automaticamente. */
const HUMAN_GATE_TYPES = new Set(['TASK_CANCEL_REQUESTED'])

/** Limiar padrão exportado para o wiring no start.ts e consumidores do contrato. */
export const OUTBOX_STUCK_THRESHOLD_MS_DEFAULT = 5 * 60_000

/** Nome do evento durável gravado em `tarefa_eventos` quando a presa é re-dirigida. */
export { OUTBOX_STUCK_REDRIIVEN_EVENT as OUTBOX_STUCK_EVENT }

/**
 * Varredor periódico de mensagens PRESAS no outbox (task-p2-1382, subtarefa 1).
 *
 * Cenário coberto: janela de instabilidade de motor/fila/Gateway deixa linhas
 * `pending` presas além do limiar (default 5 min) — o TASK_CREATED da tarefa
 * task-p2-1382 ficou 48min sem consumo e um resume 70min sem publicar porque o
 * `recoverAbandonedProcessing` do publisher só roda no boot. Pior: enquanto a
 * linha está pending ela AUTO-SUPRIME os resgates level-triggered
 * (`resume_already_pending` / `command_already_pending`) e a tarefa planejada
 * nunca entra em análise.
 *
 * Comportamento por ciclo:
 * 1. Seleciona linhas pending além do limiar, EXCLUINDO comandos com gate humano;
 * 2. Reseta para pending + dispara flush via callback (o publisher publica);
 * 3. Grava evento durável `outbox_stuck_redriven` em `tarefa_eventos`;
 * 4. NUNCA insere em `motor_execution_wait_queue` (lição do incidente 1185);
 * 5. Tarefas pausadas/bloqueadas/terminais não são re-dirigidas — gates humanos.
 */
export class OutboxStuckReconciler {
  private readonly thresholdMs: number
  private readonly intervalMs: number
  private readonly cycleLimit: number
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly pool: Pool,
    config: OutboxStuckReconcilerConfig = {},
    /** Sink best-effort dos eventos duráveis (MySqlTaskEventRecorder). */
    private readonly taskEvents?: { record(taskId: string, event: string, source: string, payload?: unknown): Promise<unknown> },
    /** Callback pós-reset: tipicamente `() => outboxPublisher.flush()` por fila. */
    private readonly onRedrive?: RedriveCallback,
  ) {
    this.thresholdMs = Math.max(0, config.thresholdMs ?? OUTBOX_STUCK_THRESHOLD_MS_DEFAULT)
    this.intervalMs = Math.max(1_000, config.intervalMs ?? 60_000)
    this.cycleLimit = Math.max(1, config.cycleLimit ?? 100)
  }

  get stuckThresholdMs(): number { return this.thresholdMs }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.reconcile(), this.intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Uma passagem do varredor. Retorna contagem de linhas re-dirigidas. */
  async reconcile(): Promise<OutboxStuckSummary> {
    const summary: OutboxStuckSummary = { stuck: 0, redriven: 0 }
    try {
      const rows = await this.findStuckRows()
      summary.stuck = rows.length
      for (const row of rows) {
        // Gate humano explícito no tipo do comando: cancelamento nunca é auto-re-dirigido.
        if (HUMAN_GATE_TYPES.has(String(row.type))) continue
        // Gate humano por estado da tarefa: pausada/bloqueada/terminal não retomam sozinhas.
        if (await this.isHumanGateBlocked(row)) continue
        const reset = await this.resetToPending(row)
        if (!reset) continue
        summary.redriven++
        await this.recordRedriveEvent(row).catch(error => console.warn('[Motor v3] falha ao registrar outbox_stuck_redriven:', error instanceof Error ? error.message : String(error)))
        if (this.onRedrive) await this.onRedrive(row).catch(() => {})
      }
    } catch (error) {
      console.error('[Motor v3] Falha no ciclo de outbox_stuck_reconciler:', error instanceof Error ? error.message : String(error))
    }
    return summary
  }

  /** Linhas pending além do limiar, excluídas as já pertencentes a gate humano. */
  private async findStuckRows(): Promise<StuckRow[]> {
    const thresholdSec = Math.floor(this.thresholdMs / 1000)
    const [rows] = await this.pool.query<StuckRow[]>(`SELECT o.id, o.message_id, o.type, o.destination_queue, o.task_id FROM motor_outbox o WHERE o.status = 'pending' AND TIMESTAMPDIFF(SECOND, COALESCE(o.updated_at, o.created_at), NOW()) >= ? ORDER BY o.id ASC LIMIT ${this.cycleLimit}`, [thresholdSec])
    return rows ?? []
  }

  /** Tarefa com gate humano ativo (pausada/bloqueada/terminal) não é re-dirigida automaticamente. */
  private async isHumanGateBlocked(row: StuckRow): Promise<boolean> {
    if (!row.task_id) return false
    try {
      const numeric = /^\d+$/.test(String(row.task_id))
      const [taskRows] = await this.pool.query<Array<RowDataPacket & { paused_at: unknown; terminal_status: string | null }>>(`SELECT t.paused_at, f.terminal_status FROM tarefas t LEFT JOIN task_runtime_facts f ON f.tarefa_id=t.id WHERE ${numeric ? '(t.external_id=? OR CAST(t.id AS CHAR)=?)' : 't.external_id=?'} LIMIT 1`, numeric ? [String(row.task_id), String(row.task_id)] : [String(row.task_id)])
      const task = taskRows[0]
      if (!task) return false // tarefa não encontrada → deixa o publisher tentar normalmente
      if (task.paused_at != null) return true // pausa é sinal humano — sem re-drive automático
      if (task.terminal_status != null && !['cancelled', 'failed'].includes(String(task.terminal_status).toLowerCase())) return true // estado terminal de pipeline encerrado
      return false
    } catch {
      return false // falha na verificação do gate → não bloqueia a fila genérica (o comando em si ainda passa pelas guardas canônicas ao ser consumido)
    }
  }

  /** Reseta para pending com updated_at=NOW() e retorna true se uma linha foi afetada. */
  private async resetToPending(row: StuckRow): Promise<boolean> {
    const [result] = await this.pool.query<ResultSetHeader>(`UPDATE motor_outbox SET status='pending', attempt=attempt+1, last_error=NULL, updated_at=NOW() WHERE message_id=? AND status='pending' LIMIT 1`, [row.message_id])
    return Number(result?.affectedRows ?? 0) > 0
  }

  /** Evento durável `outbox_stuck_redriven` em tarefa_eventos (best-effort). */
  private async recordRedriveEvent(row: StuckRow): Promise<void> {
    if (!this.taskEvents || !row.task_id) return
    await this.taskEvents.record(String(row.task_id), OUTBOX_STUCK_REDRIIVEN_EVENT, 'motor', { messageId: row.message_id, type: row.type, destinationQueue: row.destination_queue })
  }
}
