import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import { TaskExecutionReconciler } from './TaskExecutionReconciler.js'

/**
 * Nome do evento durável de repostagem e do alerta de loop. `tarefa_eventos.evento`
 * tem `varchar(40)` e o recorder aplica `slice(0, 40)` — ambos cabem inteiros.
 */
const WAKE_EVENT = 'wake_orphan_reissued'
const LOOP_ALERT_EVENT = 'wake_orphan_reissue_loop'

/** Fases de worker com lease em `motor_active_executions` (mesma SQL do ActiveExecutionSweeper). */
const WORKER_LEASE_PHASES_SQL = "phase IN ('analysis', 'development')"

/** Tipos de comando cuja repostagem mais recente serve de causação (rastreabilidade). */
const LAST_COMMAND_TYPE_PREDICATE = "o.type IN ('TASK_READY_FOR_PROGRAMMING', 'TASK_RESUME_REQUESTED', 'TASK_ENQUEUED')"

interface OrphanWorkCandidateRow extends RowDataPacket {
  id: number
  task_key: string
  phase: 'development' | 'analysis'
  last_activity_at: Date | string | null
}

export interface OrphanWorkWakeReconcilerConfig {
  /** Intervalo do ciclo periódico. Default: 60 segundos. */
  intervalMs?: number
  /** Ociosidade mínima (ms) da tarefa para entrar como candidata. Default: 10 minutos. */
  idleMs?: number
  /** Janela (ms) de damping por (tarefa, fase) entre repostagens. Default: 2 minutos. */
  dampingMs?: number
  /** Máximo de candidatas por ciclo. Default: 50. */
  cycleLimit?: number
  /**
   * task-p2-1382 (subtarefa 1): limiar de presa do outbox repassado ao
   * TaskExecutionReconciler — mensagem pending além do limiar não suprime o
   * wake. Default: 5 minutos (OUTBOX_STUCK_THRESHOLD_MS_DEFAULT).
   */
  outboxStuckThresholdMs?: number
  taskEvents?: TaskEventSink
}

export interface OrphanWorkWakeSummary {
  candidatas: number
  repostadas: number
  ignoradas: number
  suprimidasDamping: number
}

/**
 * Wake nivelado (level-triggered) de tarefas ociosas com trabalho acionável
 * invisíveis à fila de capacidade.
 *
 * Os caminhos de rejeição de claim já parkem corretamente na
 * `motor_execution_wait_queue` (`deploy_drain`, limites de capacidade), e o
 * `OrphanCapacityQueueReconciler` reavalia quem ESTÁ na fila. A lacuna coberta
 * aqui é a tarefa que tem trabalho acionável e NÃO tem linha `waiting` na fila:
 * sem lease vivo, sem bloqueio, não pausada, não terminada — e sem comando no
 * outbox que o claim consuma. Essa tarefa fica invisível a todos os
 * reconciliadores existentes (que varrem somente a wait queue) e nunca é
 * reavaliada sem intervenção humana (incidente da tarde de 2026-12-04: tarefa
 * 1185 com subtarefas 1794/1795 `pending`, `reason` NULL, sem lease e sem
 * fila; única saída era `POST /api/motor/task/:id/enqueue` manual).
 *
 * Comportamento por ciclo:
 *
 * 1. Seleciona candidatas ociosas há mais de `idleMs` com trabalho acionável:
 *    subtarefa `pending` da geração atual sem lease vivo, ou (nenhuma
 *    subtarefa AND nenhuma sessão de análise ativa AND análise ainda não
 *    iniciada AND sem clarificação pendente) — sessões de análise existentes
 *    são cobertura do `AnalysisClaimReconciler`/`AnalysisSessionRecoveryReconciler`,
 *    não daqui.
 * 2. Republica via `TaskExecutionReconciler.reconcileTask(taskId, 'orphan_work_wake',
 *    { causationId })` — mesma função do enqueue manual, com deduplicação de
 *    comando pendente embutida (`hasUnfinishedCommand`). A correlação NUNCA é
 *    herdada (regra do incidente 1070): `causationId` apenas aponta para o
 *    último comando anterior; a raiz da mensagem nova é própria.
 * 3. NUNCA insere em `motor_execution_wait_queue` — waiters fantasma quebram
 *    o gate de deploy drain (incidente da manhã de 2026-12-04).
 * 4. Damping por (tarefa, fase): pulada se houver `wake_orphan_reissued` do
 *    mesmo phase nos últimos `dampingMs`.
 * 5. Telemetria: um JSON `orphan_work_wake_cycle` por ciclo; 3+ repostagens no
 *    mesmo dia para a mesma tarefa emitem um único alerta durável
 *    `wake_orphan_reissue_loop` (sinal de loop de rejeição).
 *
 * Roda apenas no líder (instanciado em `startDurableServices`, chamado por
 * `QueueLeadership.onAcquired`); não usa lock próprio além da liderança.
 * Padrão de lifecycle/guarda seguido de `ActiveExecutionSweeper` e
 * `OrphanCapacityQueueReconciler`.
 */
export class OrphanWorkWakeReconciler {
  private readonly intervalMs: number
  private readonly idleMs: number
  private readonly dampingMs: number
  private readonly cycleLimit: number
  private readonly taskReconciler: TaskExecutionReconciler
  private timer: NodeJS.Timeout | null = null
  private reconciling = false

  constructor(
    private readonly pool: Pool,
    private readonly config: OrphanWorkWakeReconcilerConfig = {},
  ) {
    this.intervalMs = config.intervalMs ?? 60_000
    this.idleMs = Math.max(0, config.idleMs ?? 600_000)
    this.dampingMs = Math.max(0, config.dampingMs ?? 120_000)
    this.cycleLimit = Math.max(1, Math.floor(config.cycleLimit ?? 50))
    this.taskReconciler = new TaskExecutionReconciler(pool, {
      stuckThresholdMs: config.outboxStuckThresholdMs,
    })
  }

  /** Inicia o timer periódico (idempotente; timer unref não impede o exit do processo). */
  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.reconcile(), this.intervalMs)
    this.timer.unref()
  }

  /** Para o timer. Duplo stop é seguro. */
  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /**
   * Uma passagem de wake nivelado. Guarda anti-reentrância: um ciclo em
   * andamento (ex.: passada do boot) não sobrepõe o do timer. Falhas de banco
   * são logadas sem derrubar o processo nem o timer.
   */
  async reconcile(): Promise<OrphanWorkWakeSummary> {
    const summary: OrphanWorkWakeSummary = {
      candidatas: 0,
      repostadas: 0,
      ignoradas: 0,
      suprimidasDamping: 0,
    }
    if (this.reconciling) return summary
    this.reconciling = true
    try {
      const candidates = await this.findCandidates()
      summary.candidatas = candidates.length
      for (const row of candidates) {
        try {
          if (await this.hasRecentReissue(row)) {
            summary.suprimidasDamping++
            continue
          }
          const causationId = await this.lastCommandMessageId(row.id, row.task_key)
          const result = await this.taskReconciler.reconcileTask(
            row.task_key,
            'orphan_work_wake',
            causationId ? { causationId } : undefined,
          )
          if (!result.enqueued) {
            // Inelegível no reconcileTask (lease saudável concorrente, comando
            // já pendente, bloqueio surgido no interim) — sem evento, sem wake.
            summary.ignoradas++
            continue
          }
          summary.repostadas++
          const newMessageId = await this.lastCommandMessageId(row.id, row.task_key)
          const ageMs = this.ageMs(row.last_activity_at)
          await this.record(row.task_key, WAKE_EVENT, {
            phase: row.phase,
            motivo: 'fila_vazia_trabalho_acionavel',
            ageMs,
            messageId: newMessageId,
            causationId: causationId ?? null,
            commandType: result.type,
          })
          await this.maybeAlertReissueLoop(row)
        } catch (error) {
          summary.ignoradas++
          console.error(`[Motor v3] Falha ao reavaliar trabalho órfão da tarefa ${row.task_key}:`, this.errorMessage(error))
        }
      }
    } catch (error) {
      console.error('[Motor v3] Falha no ciclo de wake de trabalho órfão:', this.errorMessage(error))
    } finally {
      this.reconciling = false
    }
    console.log(JSON.stringify({ event: 'orphan_work_wake_cycle', ...summary }))
    return summary
  }

  // ---------------------------------------------------------------------------
  // 1. Candidatas: ociosas, sem fila, sem lease vivo, com trabalho acionável
  // ---------------------------------------------------------------------------

  /**
   * Seleciona em uma única query as tarefas com trabalho acionável invisíveis
   * à fila. `f.terminal_status IS NULL` no `LEFT JOIN` trata ausência de fato
   * como não-terminal.
   *
   * Relógio de ociosidade: quando não há linha em `task_runtime_facts`
   * (estado normal antes do primeiro claim/cancel/merge/completion — a linha só
   * nasce nesses eventos), o `GREATEST(f.updated_at, ...)` resultaria NULL e a
   * tarefa planejada SEM subtarefas ficaria excluída da varredura para sempre,
   * invisível a todos os reconciliadores. O fallback é `t.updated_at`, sempre
   * preenchido nos INSERT/UPDATE da tarefa (`ON UPDATE CURRENT_TIMESTAMP`).
   *
   * Fase: `development` quando existe subtarefa `pending` da geração atual;
   * `analysis` quando a tarefa ainda não tem subtarefas e não possui sessão de
   * análise ativa nem análise iniciada/clarificação pendente (cobertura de
   * sessão existente é dos reconciliadores de análise — não duplicar).
   */
  private async findCandidates(): Promise<OrphanWorkCandidateRow[]> {
    const idleMinutes = Math.max(1, Math.ceil(this.idleMs / 60_000))
    const [rows] = await this.pool.query<OrphanWorkCandidateRow[]>(`
      SELECT t.id,
             COALESCE(
               t.external_id,
               CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci
             ) AS task_key,
             CASE WHEN EXISTS (
               SELECT 1 FROM subtarefas gp
                WHERE gp.tarefa_id = t.id
                  AND gp.status = 'pending'
                  AND gp.generation = (
                    SELECT MAX(gp2.generation) FROM subtarefas gp2 WHERE gp2.tarefa_id = t.id
                  )
             ) THEN 'development' ELSE 'analysis' END AS phase,
             COALESCE(
               GREATEST(
                 f.updated_at,
                 COALESCE((SELECT MAX(su.updated_at) FROM subtarefas su WHERE su.tarefa_id = t.id), f.updated_at)
               ),
               t.updated_at
             ) AS last_activity_at
        FROM tarefas t
        LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
       WHERE t.paused_at IS NULL
         AND f.terminal_status IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM bloqueios b
            WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM motor_execution_wait_queue q
            WHERE q.tarefa_id = t.id AND q.status = 'waiting'
         )
         AND NOT EXISTS (
           SELECT 1 FROM motor_active_executions e
            WHERE e.tarefa_id = t.id
              AND ${WORKER_LEASE_PHASES_SQL}
              AND e.expires_at > NOW()
         )
         AND (
           EXISTS (
             SELECT 1 FROM subtarefas wp
              WHERE wp.tarefa_id = t.id
                AND wp.status = 'pending'
                AND wp.generation = (
                  SELECT MAX(wp2.generation) FROM subtarefas wp2 WHERE wp2.tarefa_id = t.id
                )
           )
           OR (
             NOT EXISTS (SELECT 1 FROM subtarefas wn WHERE wn.tarefa_id = t.id)
             AND NOT EXISTS (
               SELECT 1 FROM analyst_task_sessions ats
                WHERE ats.tarefa_id = t.id AND ats.status = 'active'
             )
             AND f.analysis_started_at IS NULL
             AND f.clarification_pending_at IS NULL
           )
         )
         AND COALESCE(
           GREATEST(
             f.updated_at,
             COALESCE((SELECT MAX(su2.updated_at) FROM subtarefas su2 WHERE su2.tarefa_id = t.id), f.updated_at)
           ),
           t.updated_at
         ) < DATE_SUB(NOW(), INTERVAL ? MINUTE)
       ORDER BY (t.funcionalidade_id IS NULL) DESC, last_activity_at ASC
       LIMIT ${this.cycleLimit}
    `, [idleMinutes])
    return rows
  }

  // ---------------------------------------------------------------------------
  // 2. Damping por (tarefa, fase)
  // ---------------------------------------------------------------------------

  /**
   * Suprime repostagens da mesma (tarefa, fase) dentro da janela de damping —
   * evita ping-pong quando o comando publicado é rejeitado em loop. O estado de
   * controle vive em `tarefa_eventos` (sem migration, sem tabela nova).
   */
  private async hasRecentReissue(row: OrphanWorkCandidateRow): Promise<boolean> {
    const dampingSeconds = Math.ceil(this.dampingMs / 1000)
    const [rows] = await this.pool.query<RowDataPacket[]>(`
      SELECT 1
        FROM tarefa_eventos
       WHERE tarefa_id = ?
         AND evento = '${WAKE_EVENT}'
         AND created_at > DATE_SUB(NOW(), INTERVAL ? SECOND)
         AND JSON_EXTRACT(payload, '$.phase') = ?
       LIMIT 1
    `, [row.id, dampingSeconds, row.phase])
    return rows.length > 0
  }

  // ---------------------------------------------------------------------------
  // 3. Causação e idade
  // ---------------------------------------------------------------------------

  /**
   * messageId do comando mais recente da tarefa no outbox (qualquer um dos
   * tipos de wake). Usado como `causationId` da repostagem — aponta para a
   * mensagem antiga sem herdar a correlação dela (regra do incidente 1070).
   */
  private async lastCommandMessageId(taskId: number, taskKey: string): Promise<string | null> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { message_id: string }>>(`
      SELECT o.message_id
        FROM motor_outbox o
       WHERE ${LAST_COMMAND_TYPE_PREDICATE}
         AND (
           o.task_id COLLATE utf8mb4_unicode_ci = ? COLLATE utf8mb4_unicode_ci
           OR o.task_id COLLATE utf8mb4_unicode_ci = CAST(? AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci
         )
       ORDER BY o.id DESC
       LIMIT 1
    `, [taskKey, taskId])
    return rows[0]?.message_id ? String(rows[0].message_id) : null
  }

  private ageMs(lastActivityAt: Date | string | null): number {
    if (!lastActivityAt) return 0
    const time = new Date(lastActivityAt).getTime()
    if (!Number.isFinite(time)) return 0
    return Math.max(0, Date.now() - time)
  }

  // ---------------------------------------------------------------------------
  // 4. Alerta de loop de rejeição (3+ repostagens no mesmo dia)
  // ---------------------------------------------------------------------------

  /**
   * Após gravar o evento de repostagem, conta os `wake_orphan_reissued` do dia
   * para a tarefa. Na terceira (ou posterior), grava um único
   * `wake_orphan_reissue_loop` — idempotente por `NOT EXISTS` no mesmo dia —
   * e loga alerta. Loop de repostagem é sintoma de rejeição recorrente do
   * claim (capacidade/cooldown voltando a parkar) e precisa de atenção.
   */
  private async maybeAlertReissueLoop(row: OrphanWorkCandidateRow): Promise<void> {
    const [countRows] = await this.pool.query<Array<RowDataPacket & { total: number | string }>>(`
      SELECT COUNT(*) AS total
        FROM tarefa_eventos
       WHERE tarefa_id = ?
         AND evento = '${WAKE_EVENT}'
         AND DATE(created_at) = CURDATE()
    `, [row.id])
    if (Number(countRows[0]?.total ?? 0) < 3) return
    const [existing] = await this.pool.query<RowDataPacket[]>(`
      SELECT 1
        FROM tarefa_eventos
       WHERE tarefa_id = ?
         AND evento = '${LOOP_ALERT_EVENT}'
         AND DATE(created_at) = CURDATE()
       LIMIT 1
    `, [row.id])
    if (existing.length > 0) return
    console.warn(`[Motor v3] Tarefa ${row.task_key} teve ${countRows[0]?.total ?? 0} repostagens de wake hoje (fase ${row.phase}) — possível loop de rejeição`)
    await this.record(row.task_key, LOOP_ALERT_EVENT, {
      phase: row.phase,
      reissuesToday: Number(countRows[0]?.total ?? 0),
      motivo: 'reissue_loop_detectado',
    })
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private async record(taskId: string, event: string, payload: Record<string, unknown>): Promise<void> {
    try { await this.config.taskEvents?.record(taskId, event, 'motor', payload) }
    catch (error) { console.warn(`[Motor v3] Falha ao registrar ${event}:`, this.errorMessage(error)) }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }
}
