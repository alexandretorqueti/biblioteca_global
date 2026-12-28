import type { Pool, RowDataPacket } from 'mysql2/promise'
import { insertOutboxMessage } from '../queue/index.js'
import { createTaskUnblockedMessage } from './TaskBlockedEvent.js'
import type { MonitorHumanNotifier } from './HumanNotifier.js'

/**
 * Auto-retomada de bloqueios por EXAUSTÃO DE MODELOS (tarefa recuperacao-de-
 * tarefa, subtarefa 2).
 *
 * Problema: quando a cadeia de modelos de uma subtarefa se esgota, o motor
 * grava `bloqueios.block_reason = 'worker_exhausted'` e espera ação humana.
 * Muitas vezes a causa é transitória (capacidade/cooldown/timeout do provider)
 * e a tarefa fica parada horas mesmo com o par de modelos livre de novo.
 *
 * Solução: reconciliador LEVEL-TRIGGERED — o estado vive no banco (linha em
 * `bloqueios`), não em memória; cada passagem reavalia a regra inteira, então
 * restart do processo é irrelevante. Depois de uma janela configurável
 * (`motor.auto_resume_exaustao_modelos.minutos`, default 60), o bloqueio é
 * resolvido com auditoria e o `TASK_UNBLOCKED` é emitido pelo outbox na MESMA
 * transação — exatamente o contrato do `ExternalResolutionHandler`.
 *
 * A retomada NÃO é reimplementada aqui: `TaskUnblockedConsumer` já trata
 * `worker_exhausted` (SUBTASK_TERMINAL_BLOCK_REASONS) devolvendo a subtarefa
 * para `pending`, limpando `resultado` e publicando
 * `TASK_READY_FOR_PROGRAMMING`.
 *
 * Precedência humana preservada: só linhas com `resolved_at IS NULL` são
 * candidatas e o UPDATE relê o bloqueio com `FOR UPDATE` dentro da transação —
 * resolução humana que chegue antes vence (o reconciliador vira no-op).
 */

export const AUTO_RESUME_EXHAUSTION_FLAG_KEY = 'motor.auto_resume_exaustao_modelos'
export const AUTO_RESUME_EXHAUSTION_WINDOW_KEY = 'motor.auto_resume_exaustao_modelos.minutos'
export const AUTO_RESUME_EXHAUSTION_RESOLVED_BY = 'auto_exaustao_modelos'
export const AUTO_RESUME_EXHAUSTION_DEFAULT_MINUTES = 60
export const AUTO_RESUME_EXHAUSTION_MIN_MINUTES = 1
export const AUTO_RESUME_EXHAUSTION_MAX_MINUTES = 1440
/** Motivo do bloqueio tratado por este reconciliador (único). */
export const AUTO_RESUME_EXHAUSTION_BLOCK_REASON = 'worker_exhausted'

interface ExpiredExhaustionBlockerRow extends RowDataPacket {
  block_id: number
  tarefa_id: number
  tarefa_external_id: string | null
  task_id: string
  subtarefa_id: number | null
  block_excerpt: string | null
  tentativas: number | null
}

export interface ModelExhaustionAutoResumeReconcilerConfig {
  /** Mensagem no chat da tarefa (best-effort — falha nunca desfaz o desbloqueio). */
  notifier?: Pick<MonitorHumanNotifier, 'notifyAutoResume'>
  intervalMs?: number
}

/** Reconcilia bloqueios `worker_exhausted` vencidos pela janela configurável. */
export class ModelExhaustionAutoResumeReconciler {
  private timer: NodeJS.Timeout | null = null
  private reconciling = false
  private readonly intervalMs: number

  constructor(
    private readonly pool: Pool,
    private readonly config: ModelExhaustionAutoResumeReconcilerConfig = {},
  ) {
    this.intervalMs = config.intervalMs ?? 60_000
  }

  /**
   * Uma passagem é idempotente e level-triggered: bloqueios já resolvidos,
   * flag desligada ou janela ainda não vencida não produzem efeito.
   */
  async reconcile(): Promise<number> {
    if (this.reconciling) return 0
    this.reconciling = true
    try {
      const windowMinutes = await this.resolveWindowMinutes()
      if (windowMinutes == null) return 0

      const [rows] = await this.pool.query<ExpiredExhaustionBlockerRow[]>(
        `SELECT b.id AS block_id, b.tarefa_id, b.subtarefa_id, b.block_excerpt,
                t.external_id AS tarefa_external_id,
                COALESCE(t.external_id, CAST(t.id AS CHAR)) AS task_id,
                s.tentativas
           FROM bloqueios b
          INNER JOIN tarefas t ON t.id = b.tarefa_id
           LEFT JOIN subtarefas s ON s.id = b.subtarefa_id
          WHERE b.resolved_at IS NULL
            AND b.block_reason = ?
            AND b.blocked_at IS NOT NULL
            AND b.blocked_at <= DATE_SUB(NOW(), INTERVAL ? MINUTE)
          ORDER BY b.id`,
        [AUTO_RESUME_EXHAUSTION_BLOCK_REASON, windowMinutes],
      )

      let resolved = 0
      for (const row of rows) {
        if (await this.resolveBlocker(row, windowMinutes)) resolved += 1
      }
      if (resolved > 0) {
        console.log(
          `[ModelExhaustionAutoResumeReconciler] ${resolved} bloqueio(s) worker_exhausted resolvido(s) após ${windowMinutes} min`,
        )
      }
      return resolved
    } catch (error) {
      console.error(
        '[ModelExhaustionAutoResumeReconciler] falha na reconciliação:',
        error instanceof Error ? error.message : error,
      )
      return 0
    } finally {
      this.reconciling = false
    }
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

  /** Flag desligada ⇒ `null` (sem auto-resolução). Janela inválida cai no default. */
  private async resolveWindowMinutes(): Promise<number | null> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { chave: string; valor: unknown }>>(
      'SELECT chave, valor FROM motor_configuracoes WHERE chave IN (?, ?)',
      [AUTO_RESUME_EXHAUSTION_FLAG_KEY, AUTO_RESUME_EXHAUSTION_WINDOW_KEY],
    )
    let flagValue: unknown
    let windowValue: unknown
    for (const row of rows) {
      if (row.chave === AUTO_RESUME_EXHAUSTION_FLAG_KEY) flagValue = row.valor
      if (row.chave === AUTO_RESUME_EXHAUSTION_WINDOW_KEY) windowValue = row.valor
    }
    // Ausente = valor_padrao da seed ('true'); desligada/0/false = não age.
    if (!isEnabled(flagValue)) return null
    const parsed = Number(windowValue)
    return Number.isInteger(parsed)
      && parsed >= AUTO_RESUME_EXHAUSTION_MIN_MINUTES
      && parsed <= AUTO_RESUME_EXHAUSTION_MAX_MINUTES
      ? parsed
      : AUTO_RESUME_EXHAUSTION_DEFAULT_MINUTES
  }

  /**
   * Resolve UM bloqueio: UPDATE auditado + TASK_UNBLOCKED no outbox + evento de
   * auditoria, tudo na mesma transação (mesmo contrato do
   * ExternalResolutionHandler). Retorna `false` quando a linha já foi resolvida
   * por outro caminho (precedência humana).
   */
  private async resolveBlocker(row: ExpiredExhaustionBlockerRow, windowMinutes: number): Promise<boolean> {
    const blockId = Number(row.block_id)
    const databaseTaskId = Number(row.tarefa_id)
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()

      const [lockedRows] = await connection.query<Array<RowDataPacket & { id: number }>>(
        `SELECT id FROM bloqueios WHERE id = ? AND resolved_at IS NULL FOR UPDATE`,
        [blockId],
      )
      if (!lockedRows[0]) {
        await connection.rollback()
        return false
      }

      await connection.query(
        `UPDATE bloqueios SET resolved_at = NOW(), resolved_by = ?
          WHERE id = ? AND resolved_at IS NULL`,
        [AUTO_RESUME_EXHAUSTION_RESOLVED_BY, blockId],
      )

      const subtaskId = row.subtarefa_id == null ? null : Number(row.subtarefa_id)
      const tentativas = Number(row.tentativas ?? 0)
      const unblocked = createTaskUnblockedMessage({
        taskId: row.task_id,
        executionId: `auto-resume-exaustao-${row.task_id}-${blockId}-${Date.now()}`,
        payload: {
          blockId,
          // Motivo ORIGINAL: é por ele que o TaskUnblockedConsumer despacha a
          // retomada (worker_exhausted → reabre a subtarefa terminal).
          blockReason: AUTO_RESUME_EXHAUSTION_BLOCK_REASON,
          databaseTaskId,
          subtaskId,
          resolvedBy: 'motor',
          verdictOrigin: `auto_exaustao_modelos:${windowMinutes}min`.slice(0, 255),
        },
      })
      await insertOutboxMessage(connection, unblocked)

      await connection.query(
        `INSERT INTO tarefa_eventos (tarefa_id, tarefa_external_id, evento, ator, origem, payload)
         VALUES (?, ?, 'model_exhaustion_auto_resume', ?, 'motor', ?)`,
        [
          databaseTaskId,
          row.tarefa_external_id,
          AUTO_RESUME_EXHAUSTION_RESOLVED_BY.slice(0, 255),
          JSON.stringify({
            blockId,
            subtaskId,
            windowMinutes,
            tentativas,
            resolvedBy: AUTO_RESUME_EXHAUSTION_RESOLVED_BY,
            messageId: unblocked.messageId,
          }),
        ],
      )

      await connection.commit()

      // Notificação humana no chat da tarefa: melhor-esforço, DEPOIS do commit.
      if (this.config.notifier?.notifyAutoResume) {
        try {
          await this.config.notifier.notifyAutoResume({
            taskId: row.task_id,
            blockId,
            windowMinutes,
            tentativas,
            subtaskId,
          })
        } catch (error) {
          console.warn(
            '[ModelExhaustionAutoResumeReconciler] falha ao notificar o chat da tarefa:',
            error instanceof Error ? error.message : error,
          )
        }
      }
      return true
    } catch (error) {
      await connection.rollback()
      console.error(
        `[ModelExhaustionAutoResumeReconciler] falha ao resolver bloqueio ${blockId}:`,
        error instanceof Error ? error.message : error,
      )
      return false
    } finally {
      connection.release()
    }
  }
}

/** Mesma leitura permissiva do `motor.monitor.active`; ausente = padrão ligado. */
function isEnabled(value: unknown): boolean {
  if (value == null) return true
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  const text = String(value).trim().toLowerCase()
  return text === 'true' || text === '1'
}
