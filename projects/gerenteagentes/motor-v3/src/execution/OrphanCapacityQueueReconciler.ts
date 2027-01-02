import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import { planReviewProjectCapacityDecision } from '../review/PlanReviewExecutionLease.js'
import { createQueueMessage, insertOutboxMessage } from '../queue/index.js'
import { evaluateDeployDrain, isDeploySwapWindowActive, isDrainIntegrationQueueEnabled, DEPLOY_SWAP_WAIT_REASON } from '../deploy/DeployDrainPolicy.js'
import { providerCapacityDecision, derivePairProvider } from './ProviderCapacity.js'

// ---------------------------------------------------------------------------
// Row interfaces
// ---------------------------------------------------------------------------

interface OrphanSessionRow extends RowDataPacket {
  session_id: number
  subtarefa_id: number
  session_key: string
  runtime_session_id: string | null
  subtask_status: string
  task_id: number
  task_external_id: string | null
}

interface StaleQueueRow extends RowDataPacket {
  id: number
  tarefa_id: number
  task_external_id: string | null
  source_message_id: string
  status: string
  terminal_status: string | null
  paused_at: Date | string | null
  has_active_block: number | string
  has_pending_subtask: number | string
  has_running_subtask: number | string
  has_pending_outbox: number | string
}

interface CooldownWaitRow extends RowDataPacket {
  tarefa_id: number
  projeto_id: number
  task_external_id: string | null
  project_slug: string | null
  wait_since: Date | string | null
  requested_at: Date | string | null
  retry_at: Date | string | null
  alert_at: Date | string | null
  /** Motivo persistido na linha (task-p2-1272/2121: distingue `deploy_swap` de `deploy_drain`). */
  wait_reason?: string | null
}

type LimitWaitReasonCode = 'provider_limit' | 'global_limit' | 'project_limit'

/**
 * Motivo de espera da revisão (task-p2-1235/1992). O valor é o MESMO de
 * `REVIEW_CAPACITY_WAIT_REASON` em `src/review/SubtaskReviewRunner.ts` — o
 * reconciler não importa o módulo do runner (peso de carga/ciclo); o contrato
 * é fixado por teste. Em MySQL a coluna `capacity_wait_phase` é ENUM e só
 * aceita `'review'` a partir da migration 0125.
 */
const REVIEW_CAPACITY_WAIT_REASON_CODE = 'review_capacity_wait'

/**
 * Motivo de espera da revisão de plano (postdeploy-30836170 / subtarefa 2).
 * Mesmo valor de `PLAN_REVIEW_CAPACITY_WAIT_REASON` em `src/review/PlanReviewRunner.ts`.
 */
const PLAN_REVIEW_CAPACITY_WAIT_REASON_CODE = 'plan_review_capacity_wait'

interface LimitWaitRow extends RowDataPacket {
  tarefa_id: number
  projeto_id: number | null
  /** Slug do projeto (esperas de revisão de plano — reavaliação por escopo). */
  project_slug?: string | null
  task_external_id: string | null
  wait_since: Date | string | null
  requested_at: Date | string | null
  retry_at: Date | string | null
  alert_at: Date | string | null
  wait_phase: string | null
  wait_provider: string | null
  reason_code: string
  /** Escopo persistido da espera (`capacity_wait_limit_scope`). */
  limit_scope?: 'global' | 'project' | 'provider' | 'model' | null
  /** executionId da análise persistido no fato (contrato ST1 do resume). */
  analysis_execution_id?: string | null
  status?: string
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface OrphanCapacityQueueReconcilerConfig {
  intervalMs?: number
  taskEvents?: TaskEventSink
  /**
   * Limite (ms) de indisponibilidade prolongada de modelo DEV antes de emitir
   * um único alerta durável. Padrão: 30 minutos.
   */
  cooldownAlertMs?: number
}

export interface OrphanCleanupSummary {
  orphanSessionsClosed: number
  staleQueueEntriesRemoved: number
  duplicateCommandsSuppressed: number
  cooldownWaitsResumed: number
  cooldownAlertsEmitted: number
  limitWaitsResumed: number
  limitWaitAlertsEmitted: number
  /** Retomas level-triggered de esperas 'urgent_in_flight' (task-p2-1278/2155). */
  urgentWaitsResumed: number
}

/**
 * Reconcilia sessões DEV órfãs e entradas obsoletas na fila de capacidade.
 *
 * Complementa o `DevelopmentSessionRecoveryReconciler` (que cuida de sessões
 * com subtask `pending`/`running` órfãs de worker) e o `TaskExecutionReconciler`
 * (que reenfileira tarefas elegíveis). Este reconciliador fecha as pontas
 * soltas que nenhum dos dois cobre:
 *
 * 1. **Sessões órfãs por subtarefa terminal** — `motor_agent_sessions` ativa
 *    cuja subtarefa já está em estado terminal (`failed`, `verified`,
 *    `superseded`, `cancelled`). Sem essa limpeza, a sessão fica presa como
 *    `active` e conta contra os limites de capacidade.
 *
 * 2. **Fila de capacidade obsoleta** — `motor_execution_wait_queue` com
 *    entrada para tarefa terminal, pausada, bloqueada, sem subtarefa pendente
 *    elegível ou que já possui comando ativo no outbox. A entrada stale
 *    ocupa espaço na fila e pode liberar trabalho acima dos limites quando
 *    um `notifyCapacityReleased` a reanima.
 *
 * 3. **Deduplicação** — toda transição que gera comando (`TASK_READY_FOR_
 *    PROGRAMMING`) passa pela verificação de outbox/processing state, de
 *    forma que ciclos repetidos não produzam mensagens duplicadas.
 *
 * 4. **Espera por cooldown de modelo DEV** — reanima tarefas cuja espera tem
 *    motivo `model_cooldown` assim que um modelo volta a ficar elegível
 *    (retomada temporal: nenhuma liberação de vaga dispara esse gatilho) e
 *    emite um único alerta durável quando a indisponibilidade excede o limite
 *    configurado, sem transformar a espera temporária em falha.
 *
 * 5. **Espera por limite de capacidade (nivelada)** — reavalia periodicamente
 *    as esperas `provider_limit`/`global_limit`/`project_limit` contra a
 *    capacidade atual. Sem esta verificação, a retomada depende exclusivamente
 *    do evento de liberação de vaga (`wakeCapacityWaiters`); se o worker que
 *    ocupava a capacidade morre sem emitir evento (incidente de 2026-12-04),
 *    os waiters entram em starvation e o motor para a noite inteira. O wake é
 *    level-triggered: enquanto houver vaga e comando ausente, reemite.
 *
 * 6. **Espera por capacidade da REVISÃO (task-p2-1235/1992)** — rounds que
 *    estouram o teto de espera revisora (`review_capacity_wait`) eram
 *    fail-open visíveis apenas em `motor_subtask_reviews.warnings`. O
 *    fail-open agora também grava o waiter no domínio `capacity_wait_*` da
 *    tarefa dona (phase `'review'`), e `resumeCapacityLimitWaits` reavalia
 *    esses waiters no mesmo ciclo — ver `resumeReviewCapacityWaits` para a
 *    auditoria completa das superfícies de espera revisora.
 */
export class OrphanCapacityQueueReconciler {
  private readonly intervalMs: number
  private readonly cooldownAlertMs: number
  private timer: NodeJS.Timeout | null = null
  private previousDeployDrainActive: boolean | null = null

  constructor(
    private readonly pool: Pool,
    private readonly config: OrphanCapacityQueueReconcilerConfig = {},
  ) {
    this.intervalMs = config.intervalMs ?? 60_000
    this.cooldownAlertMs = config.cooldownAlertMs ?? 1_800_000
  }

  start(): void {
    this.timer = setInterval(() => void this.reconcile(), this.intervalMs)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  async reconcile(): Promise<OrphanCleanupSummary> {
    const summary: OrphanCleanupSummary = {
      orphanSessionsClosed: 0,
      staleQueueEntriesRemoved: 0,
      duplicateCommandsSuppressed: 0,
      cooldownWaitsResumed: 0,
      cooldownAlertsEmitted: 0,
      limitWaitsResumed: 0,
      limitWaitAlertsEmitted: 0,
      urgentWaitsResumed: 0,
    }
    try {
      summary.orphanSessionsClosed = await this.closeOrphanedTerminalSessions()
      const queueResult = await this.cleanStaleCapacityQueue()
      summary.staleQueueEntriesRemoved = queueResult.removed
      summary.duplicateCommandsSuppressed = queueResult.suppressed
      const cooldownResult = await this.resumeDevModelCooldownWaits()
      summary.cooldownWaitsResumed = cooldownResult.resumed
      summary.cooldownAlertsEmitted = cooldownResult.alerts
      const limitResult = await this.resumeCapacityLimitWaits()
      summary.limitWaitsResumed = limitResult.resumed
      summary.limitWaitAlertsEmitted = limitResult.alerts
      summary.urgentWaitsResumed = await this.resumeUrgentInFlightWaits()
      await this.observeDeployDrain()
      await this.resumeDeployDrainWaits()
    } catch (error) {
      console.error('[Motor v3] Falha no ciclo de reconciliação de órfãos e fila:', this.errorMessage(error))
    }
    return summary
  }

  // ---------------------------------------------------------------------------
  // 1. Sessões órfãs por subtarefa terminal
  // ---------------------------------------------------------------------------

  /**
   * Fecha sessões ativas cuja subtarefa já atingiu estado terminal.
   *
   * A transição é idempotente: o `UPDATE … WHERE status='active'` só afeta
   * linhas ainda não fechadas, então ciclos repetidos não re-fecham sessões
   * já tratadas. O `tarefa_contextos_execucao` correspondente também é
   * fechado para que o `DevelopmentSessionRecoveryReconciler` deixe de
   * enxergar a sessão no próximo ciclo.
   */
  private async closeOrphanedTerminalSessions(): Promise<number> {
    const [rows] = await this.pool.query<OrphanSessionRow[]>(`
      SELECT mas.id AS session_id, mas.subtarefa_id, mas.session_key,
             mas.runtime_session_id, s.status AS subtask_status,
             s.tarefa_id, t.external_id AS task_external_id
        FROM motor_agent_sessions mas
        INNER JOIN subtarefas s ON s.id = mas.subtarefa_id
        INNER JOIN tarefas t ON t.id = s.tarefa_id
       WHERE mas.status = 'active'
         AND s.status IN ('verified', 'superseded', 'cancelled', 'failed')
         AND NOT EXISTS (
           SELECT 1 FROM motor_agent_sessions mas2
            WHERE mas2.subtarefa_id = mas.subtarefa_id
              AND mas2.status = 'active'
              AND mas2.id != mas.id
              AND mas2.last_activity_at >= DATE_SUB(NOW(), INTERVAL 5 MINUTE)
         )
    `)
    let closed = 0
    for (const row of rows) {
      try {
        const closeReason = `orphan_subtask_${row.subtask_status}`
        const [result] = await this.pool.query<RowDataPacket[]>(
          `UPDATE motor_agent_sessions
              SET status = 'failed', close_reason = ?, closed_at = NOW(), last_activity_at = NOW()
            WHERE id = ? AND status = 'active'`,
          [closeReason, row.session_id],
        )
        const affected = Number((result as any).affectedRows ?? 0)
        if (affected > 0) {
          // Fecha também o contexto de execução correspondente.
          await this.pool.query(
            `UPDATE tarefa_contextos_execucao
                SET estado = 'closed', closed_at = NOW(), updated_at = NOW()
              WHERE subtarefa_id = ? AND sessao_chave = ? AND estado != 'closed'`,
            [row.subtarefa_id, row.session_key],
          )
          const taskId = String(row.task_external_id ?? row.tarefa_id)
          await this.record(taskId, 'orphan_session_closed', {
            sessionId: row.session_id,
            subtaskId: row.subtarefa_id,
            subtaskStatus: row.subtask_status,
            reason: closeReason,
          })
          closed++
        }
      } catch (error) {
        console.error(`[Motor v3] Falha ao fechar sessão órfã ${row.session_id}:`, this.errorMessage(error))
      }
    }
    return closed
  }

  // ---------------------------------------------------------------------------
  // 2. Fila de capacidade obsoleta
  // ---------------------------------------------------------------------------

  /**
   * Remove entradas obsoletas de `motor_execution_wait_queue`.
   *
   * Uma entrada é obsoleta quando qualquer uma das condições é verdadeira:
   * - A tarefa tem `terminal_status` preenchido (completed/failed/cancelled).
   * - A tarefa está pausada (`paused_at IS NOT NULL`).
   * - A tarefa possui bloqueio ativo (`bloqueios.resolved_at IS NULL`).
   * - Não existe subtarefa `pending` elegível (todas verificadas, em
   *   execução, ou com dependência não resolvida).
   * - Já existe comando `TASK_READY_FOR_PROGRAMMING` pendente no outbox
   *   (nesse caso, a entrada é removida mas nenhum comando novo é criado,
   *   pois o existente já cobrirá a demanda).
   *
   * A remoção é direta (`DELETE WHERE tarefa_id = ?`) e, por isso,
   * idempotente — se a entrada já foi removida por outro ciclo ou por uma
   * reserva de subtarefa, o DELETE simplesmente não afeta linhas.
   */
  private async cleanStaleCapacityQueue(): Promise<{ removed: number; suppressed: number }> {
    const [rows] = await this.pool.query<StaleQueueRow[]>(`
      SELECT q.id, q.tarefa_id,
             COALESCE(t.external_id, CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci) AS task_external_id,
             q.source_message_id,
             q.status,
             f.terminal_status,
             t.paused_at,
             EXISTS(SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL) AS has_active_block,
             (SELECT COUNT(*) FROM subtarefas s
               WHERE s.tarefa_id = t.id AND s.status = 'pending'
                 AND s.generation = (SELECT MAX(s2.generation) FROM subtarefas s2 WHERE s2.tarefa_id = s.tarefa_id)
                 AND NOT EXISTS (
                   SELECT 1 FROM subtarefas active WHERE active.tarefa_id = s.tarefa_id
                     AND active.status IN ('running', 'delivered', 'verifying')
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM subtarefas prev WHERE prev.tarefa_id = s.tarefa_id
                     AND prev.generation = s.generation AND prev.seq < s.seq
                     AND prev.status NOT IN ('verified', 'superseded')
                     AND prev.id != COALESCE(s.correction_for_subtask_id, -1)
                 )
             ) AS has_pending_subtask,
             (SELECT COUNT(*) FROM subtarefas s WHERE s.tarefa_id = t.id AND s.status = 'running') AS has_running_subtask,
             (SELECT COUNT(*) FROM motor_outbox o
               WHERE (o.task_id COLLATE utf8mb4_unicode_ci = COALESCE(t.external_id, CAST(t.id AS CHAR)) COLLATE utf8mb4_unicode_ci
                   OR o.task_id COLLATE utf8mb4_unicode_ci = CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci)
                 AND o.type = 'TASK_READY_FOR_PROGRAMMING'
                 AND (o.status = 'pending'
                   OR EXISTS (
                     SELECT 1 FROM motor_message_processing_state mps
                      WHERE mps.message_id COLLATE utf8mb4_unicode_ci = o.message_id COLLATE utf8mb4_unicode_ci
                        AND mps.status = 'processing'
                   ))
             ) AS has_pending_outbox
        FROM motor_execution_wait_queue q
        INNER JOIN tarefas t ON t.id = q.tarefa_id
        LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
       ORDER BY q.tarefa_id ASC
    `)

    let removed = 0
    let suppressed = 0
    for (const row of rows) {
      const dominated = await this.isStale(row)
      if (!dominated.stale) continue
      try {
        const [result] = await this.pool.query<RowDataPacket[]>(
          'DELETE FROM motor_execution_wait_queue WHERE tarefa_id = ?',
          [row.tarefa_id],
        )
        const affected = Number((result as any).affectedRows ?? 0)
        if (affected > 0) {
          removed++
          const taskId = String(row.task_external_id ?? row.tarefa_id)
          await this.record(taskId, 'stale_capacity_wait_removed', {
            tarefaId: row.tarefa_id,
            sourceMessageId: row.source_message_id,
            queueStatus: row.status,
            dominatedReason: dominated.reason,
          })
        }
        // Se a tarefa ainda tem subtarefa elegível e não tem comando
        // pendente, o `TaskExecutionReconciler` já publicará o comando
        // no próximo ciclo — não precisamos duplicar aqui. Se já tem
        // comando pendente, apenas removemos a entrada da fila.
        if (dominated.reason === 'duplicate_command') suppressed++
      } catch (error) {
        console.error(`[Motor v3] Falha ao limpar fila de capacidade para tarefa ${row.tarefa_id}:`, this.errorMessage(error))
      }
    }
    return { removed, suppressed }
  }

  /**
   * Classifica uma entrada da fila como obsoleta.
   * Retorna `{ stale: false }` quando a entrada ainda é válida.
   */
  private async isStale(row: StaleQueueRow): Promise<{ stale: boolean; reason?: string }> {
    // Terminal
    if (row.terminal_status && ['completed', 'failed', 'cancelled'].includes(String(row.terminal_status))) {
      return { stale: true, reason: 'terminal_task' }
    }
    // Pausada
    if (row.paused_at) {
      return { stale: true, reason: 'paused_task' }
    }
    // Bloqueada
    if (Number(row.has_active_block) > 0) {
      return { stale: true, reason: 'blocked_task' }
    }
    // Sem subtarefa pending elegível e sem subtarefa running
    if (Number(row.has_pending_subtask) === 0 && Number(row.has_running_subtask) === 0) {
      return { stale: true, reason: 'no_eligible_subtask' }
    }
    // Já possui comando pendente no outbox — a entrada da fila é redundante.
    if (Number(row.has_pending_outbox) > 0) {
      return { stale: true, reason: 'duplicate_command' }
    }
    return { stale: false }
  }

  // ---------------------------------------------------------------------------
  // 3. Espera de capacidade por cooldown de modelo DEV
  // ---------------------------------------------------------------------------

  /**
   * Retoma tarefas em espera por capacidade de modelo DEV assim que ao menos
   * um modelo habilitado sai do cooldown, e emite um único alerta durável
   * quando a indisponibilidade excede o limite configurado.
   *
   * A retomada NÃO transiciona a subtarefa para running: ela apenas reemite o
   * gatilho `TASK_READY_FOR_PROGRAMMING` (deduplicado contra outbox/processing
   * state), e o claim atômico em `reserveNextSubtask` continua sendo a única
   * transição para running — logo não existe execução concorrente. Se o
   * cooldown persistir na re-reserva, a espera é gravada novamente com novo
   * prazo (uma única entrada por tarefa, garantida pelo UNIQUE de
   * `motor_execution_wait_queue`).
   */
  private async resumeDevModelCooldownWaits(): Promise<{ resumed: number; alerts: number }> {
    const [rows] = await this.pool.query<CooldownWaitRow[]>(`
      SELECT q.tarefa_id, q.projeto_id, q.requested_at,
             COALESCE(t.external_id, CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci) AS task_external_id,
             pc.slug AS project_slug,
             f.capacity_wait_since AS wait_since,
             f.capacity_wait_retry_at AS retry_at,
             f.capacity_wait_alert_at AS alert_at
        FROM motor_execution_wait_queue q
        INNER JOIN tarefas t ON t.id = q.tarefa_id
        INNER JOIN task_runtime_facts f ON f.tarefa_id = t.id
        LEFT JOIN projetos_captados pc ON pc.id = t.projeto_id
       WHERE q.status = 'waiting'
         AND f.capacity_wait_reason_code = 'model_cooldown'
         AND f.terminal_status IS NULL
         AND t.paused_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL)
       ORDER BY (t.funcionalidade_id IS NULL) DESC, q.requested_at ASC, q.id ASC
    `)
    let resumed = 0
    let alerts = 0
    for (const row of rows) {
      try {
        const slug = String(row.project_slug ?? '')
        const eligible = slug ? await this.hasEligibleDevelopmentModel(slug) : false
        if (eligible) {
          if (await this.requeueCooldownWait(row)) resumed++
          continue
        }
        if (slug) await this.refreshCooldownRetryAt(row, slug)
        if (await this.maybeAlertProlongedCooldownWait(row)) alerts++
      } catch (error) {
        console.error(`[Motor v3] Falha ao retomar espera de cooldown da tarefa ${row.tarefa_id}:`, this.errorMessage(error))
      }
    }
    return { resumed, alerts }
  }

  // ---------------------------------------------------------------------------
  // 3b. Espera de capacidade por LIMITE — retomada level-triggered
  // ---------------------------------------------------------------------------

  /**
   * Reacorda waiters de `provider_limit`/`global_limit`/`project_limit` cuja
   * capacidade voltou a existir, sem depender do evento de liberação.
   *
   * O `wakeCapacityWaiters` é edge-triggered: só roda quando uma execução
   * terminal libera a vaga. Se o dono da capacidade morre sem emitir o evento
   * (incidente 2026-12-04: worker DEV morto 00:50, sem liberação, fila parada
   * ~9h), os waiters entram em starvation mesmo com a vaga livre. Esta
   * reavaliação periódica fecha o buraco: a cada ciclo, quem está parked por
   * limite é reconsultado contra a capacidade atual e o gatilho é reemitido
   * (deduplicado contra comando pendente no outbox).
   */
  private async resumeCapacityLimitWaits(): Promise<{ resumed: number; alerts: number }> {
    const result = { resumed: 0, alerts: 0 }
    let rows: LimitWaitRow[] = []
    try {
      ;[rows] = await this.pool.query<LimitWaitRow[]>(`
        SELECT q.tarefa_id, q.projeto_id, q.requested_at, q.status,
               COALESCE(t.external_id, CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci) AS task_external_id,
               f.capacity_wait_since AS wait_since,
               f.capacity_wait_retry_at AS retry_at,
               f.capacity_wait_alert_at AS alert_at,
               f.capacity_wait_phase AS wait_phase,
               f.capacity_wait_provider AS wait_provider,
               f.capacity_wait_reason_code AS reason_code
          FROM motor_execution_wait_queue q
          INNER JOIN tarefas t ON t.id = q.tarefa_id
          INNER JOIN task_runtime_facts f ON f.tarefa_id = q.tarefa_id
         WHERE q.status = 'waiting'
           AND f.capacity_wait_reason_code IN ('provider_limit', 'global_limit', 'project_limit')
           AND f.terminal_status IS NULL
           AND t.paused_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL)
           AND (f.capacity_wait_retry_at IS NULL OR f.capacity_wait_retry_at <= NOW())
         ORDER BY (t.funcionalidade_id IS NULL) DESC, q.requested_at ASC, q.id ASC
         LIMIT 100
      `)
    } catch (error) {
      console.error('[Motor v3] Falha ao listar esperas por limite de capacidade:', this.errorMessage(error))
      return result
    }
    for (const row of rows) {
      try {
        if (await this.hasCapacityForWait(row)) {
          if (await this.requeueCapacityWait(row, row.reason_code as LimitWaitReasonCode, 'capacity_limit_resumed')) {
            result.resumed++
            // Damping: se o claim re-parkar a tarefa (corrida por vaga), o
            // próximo ciclo só reavalia após a janela — evita ping-pong
            // wake/re-park a cada ciclo. Um novo park sobrescreve retry_at.
            await this.pool.query(
              `UPDATE task_runtime_facts
                  SET capacity_wait_retry_at = DATE_ADD(NOW(), INTERVAL 2 MINUTE), updated_at = NOW()
                WHERE tarefa_id = ?`,
              [row.tarefa_id],
            )
          }
          continue
        }
        if (await this.maybeAlertProlongedLimitWait(row)) result.alerts++
      } catch (error) {
        console.error(`[Motor v3] Falha ao reavaliar espera por limite da tarefa ${row.tarefa_id}:`, this.errorMessage(error))
      }
    }
    // Esperas de REVISÃO (task-p2-1235/1992): waiters sem linha no wait-queue,
    // selecionados direto dos facts da tarefa. Entram nos mesmos contadores —
    // `limitWaitsResumed`/`limitWaitAlertsEmitted` passam a incluir wake de
    // round revisor reavaliado level-triggered.
    const reviewResult = await this.resumeReviewCapacityWaits()
    result.resumed += reviewResult.resumed
    result.alerts += reviewResult.alerts
    const planReviewResult = await this.resumePlanReviewCapacityWaits()
    result.resumed += planReviewResult.resumed
    result.alerts += planReviewResult.alerts
    return result
  }

  /**
   * Espera "urgente em voo" (task-p2-1278/2155, item 5): retomada
   * level-triggered das tarefas retidas com motivo 'urgent_in_flight'. A
   * conclusão da urgente emite wake por borda (`wakeCapacityWaiters`), mas —
   * regra durável do incidente 2026-12-04 — retomada só por evento morre de
   * starvation se o publicador do evento morrer sem emitir. Este ciclo
   * reavalia contra o banco: sem urgente não-terminal no projeto, reemite o
   * gatilho canônico (dedup contra outbox/processing) com damping de 2 min,
   * exatamente como os resumes de limite. Enquanto a urgente vive, nenhum
   * wake é reemitido — a retenção é o comportamento desejado.
   */
  private async resumeUrgentInFlightWaits(): Promise<number> {
    let rows: LimitWaitRow[] = []
    try {
      ;[rows] = await this.pool.query<LimitWaitRow[]>(`
        SELECT q.tarefa_id, q.projeto_id, q.requested_at, q.status,
               COALESCE(t.external_id, CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci) AS task_external_id,
               f.capacity_wait_since AS wait_since,
               f.capacity_wait_retry_at AS retry_at,
               f.capacity_wait_alert_at AS alert_at,
               f.capacity_wait_phase AS wait_phase,
               f.capacity_wait_provider AS wait_provider,
               f.capacity_wait_reason_code AS reason_code
          FROM motor_execution_wait_queue q
          INNER JOIN tarefas t ON t.id = q.tarefa_id
          INNER JOIN task_runtime_facts f ON f.tarefa_id = q.tarefa_id
         WHERE q.status = 'waiting'
           AND f.capacity_wait_reason_code = 'urgent_in_flight'
           AND f.terminal_status IS NULL
           AND t.paused_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL)
           AND (f.capacity_wait_retry_at IS NULL OR f.capacity_wait_retry_at <= NOW())
           AND NOT EXISTS (
             SELECT 1
               FROM tarefas u
               LEFT JOIN task_runtime_facts uf ON uf.tarefa_id = u.id
              WHERE u.projeto_id = q.projeto_id
                AND u.urgente = 1
                AND u.paused_at IS NULL
                AND uf.terminal_status IS NULL
                AND NOT EXISTS (SELECT 1 FROM bloqueios b2 WHERE b2.tarefa_id = u.id AND b2.resolved_at IS NULL)
           )
         ORDER BY q.requested_at ASC, q.id ASC
         LIMIT 100
      `)
    } catch (error) {
      console.error('[Motor v3] Falha ao listar esperas de urgente em voo:', this.errorMessage(error))
      return 0
    }
    let resumed = 0
    for (const row of rows) {
      try {
        if (await this.requeueCapacityWait(row, 'urgent_in_flight', 'urgent_in_flight_resumed')) {
          resumed++
          // Damping padrão dos resumes: se outro claim re-parkar a tarefa
          // (urgente nova no intervalo), o próximo ciclo só reavalia após a
          // janela — evita ping-pong wake/re-park a cada ciclo.
          await this.pool.query(
            `UPDATE task_runtime_facts
                SET capacity_wait_retry_at = DATE_ADD(NOW(), INTERVAL 2 MINUTE), updated_at = NOW()
              WHERE tarefa_id = ?`,
            [row.tarefa_id],
          )
        }
      } catch (error) {
        console.error(`[Motor v3] Falha ao retomar espera de urgente da tarefa ${row.tarefa_id}:`, this.errorMessage(error))
      }
    }
    return resumed
  }

  // ---------------------------------------------------------------------------
  // 3c. Espera de capacidade da REVISÃO — retomada level-triggered
  //     (task-p2-1235/1992)
  // ---------------------------------------------------------------------------

  /**
   * Auditoria das superfícies persistidas de espera de revisão (onde a espera
   * revisora vive, e o que cada uma diz antes desta subtarefa):
   *
   * 1. `task_runtime_facts.capacity_wait_*` — `capacity_wait_phase` era ENUM
   *    `('analysis','development')` e nenhum escrevedor usava `'review'`; o
   *    motivo `review_capacity_wait` não existia aqui. DESDE ESTA SUBTAREFA o
   *    fail-open do round grava phase `'review'` + reason
   *    `'review_capacity_wait'` (`SubtaskReviewRunner.persistRound`, espelho
   *    de `recordCapacityWait` do claim) — migration 0125 amplia o ENUM. É a
   *    superfície-canônica de seleção deste método.
   * 2. `motor_execution_wait_queue` — só recebe linha quando um CLAIM/avanço
   *    para a tarefa por falta de cota (dev/analysis). A espera revisora é
   *    in-process (`SubtaskReviewRunner.acquireReviewCapacity`, com teto) e
   *    NUNCA criou entrada aqui — por isso a seleção abaixo parte dos facts
   *    da tarefa, sem exigir linha de fila (um eventual wake re-parkado pelo
   *    claim passará a ter fila normalmente).
   * 3. `motor_subtask_reviews.warnings` / veredito `'unavailable'` — evidência
   *    por round desde task-p2-1234/1981 (`pushRunnerWarning` + auditoria do
   *    wiring). Persistente e consultável, mas não marca a TAREFA como
   *    waiters: só dice que aquela rodada falhou aberta.
   * 4. `motor_active_executions` phase `'review'` — o lease da sessão revisora
   *    em si (domínio de capacidade, não de espera). Já é contado por
   *    `providerCapacityDecision` via `review_count` (0124) e varrido pelo
   *    `ActiveExecutionSweeper` (subtarefa 1 / task-p2-1235-1991).
   * 5. `OrphanWorkWakeReconciler.WORKER_LEASE_PHASES` — NÃO inclui `'review'`
   *    por domínio: o reconciler trata sessões de TRABALHO órfãs (dev/analise
   *    monitor), não rodadas revisoras. Auditado nesta subtarefa, sem mudança
   *    — a retomada de revisão vive aqui, no reconciler de capacidade.
   *
   * Com o waiter visível em (1), este passo reavalia contra o MESMO domínio
   * que conta leases `'review'` (critério (a): nenhuma contagem paralela) e
   * reemite o wake canônico (`TASK_READY_FOR_PROGRAMMING`, deduplicado contra
   * o outbox) com damping ~2min (`capacity_wait_retry_at`, padrão existente)
   * e alerta durável único após 30min (`capacity_wait_alert_at`). D2
   * preservado: o wake apenas reacorda o fluxo — nenhuma transição nova
   * tranca a subtarefa em espera indefinida.
   */
  private async resumeReviewCapacityWaits(): Promise<{ resumed: number; alerts: number }> {
    const result = { resumed: 0, alerts: 0 }
    let rows: LimitWaitRow[]
    try {
      const [rawRows] = await this.pool.query<LimitWaitRow[]>(`
        SELECT t.id AS tarefa_id, t.projeto_id, NULL AS requested_at, 'waiting' AS status,
               COALESCE(t.external_id, CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci) AS task_external_id,
               f.capacity_wait_since AS wait_since,
               f.capacity_wait_retry_at AS retry_at,
               f.capacity_wait_alert_at AS alert_at,
               f.capacity_wait_phase AS wait_phase,
               f.capacity_wait_provider AS wait_provider,
               f.capacity_wait_reason_code AS reason_code
          FROM task_runtime_facts f
          INNER JOIN tarefas t ON t.id = f.tarefa_id
         WHERE f.capacity_wait_phase = 'review'
           AND f.capacity_wait_reason_code = '${REVIEW_CAPACITY_WAIT_REASON_CODE}'
           AND f.terminal_status IS NULL
           AND t.paused_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL)
           AND (f.capacity_wait_retry_at IS NULL OR f.capacity_wait_retry_at <= NOW())
         ORDER BY f.capacity_wait_since ASC, t.id ASC
         LIMIT 100
      `)
      // Fakes/adaptadores podem devolver objeto em vez de tuple; lista não
      // iterável nunca derruba o ciclo (padrão defensivo dos passos de fila).
      rows = Array.isArray(rawRows) ? rawRows : []
    } catch (error) {
      console.error('[Motor v3] Falha ao listar esperas de capacidade da revisão:', this.errorMessage(error))
      return result
    }
    for (const row of rows) {
      try {
        if (await this.hasCapacityForWait(row)) {
          if (await this.requeueCapacityWait(row, REVIEW_CAPACITY_WAIT_REASON_CODE, 'review_capacity_resumed')) {
            result.resumed++
            // Damping no padrão existente: reavaliação seguinte só após a
            // janela; um novo fail-open sobrescreve retry_at (relógio/since
            // sobrevivem pelo guarda de reason igual no persistRound).
            await this.pool.query(
              `UPDATE task_runtime_facts
                  SET capacity_wait_retry_at = DATE_ADD(NOW(), INTERVAL 2 MINUTE), updated_at = NOW()
                WHERE tarefa_id = ?`,
              [row.tarefa_id],
            )
          }
          continue
        }
        if (await this.maybeAlertProlongedLimitWait(row)) result.alerts++
      } catch (error) {
        console.error(`[Motor v3] Falha ao reavaliar espera de capacidade da revisão da tarefa ${row.tarefa_id}:`, this.errorMessage(error))
      }
    }
    return result
  }

  /**
   * Esperas de capacidade da REVISÃO DE PLANO (postdeploy-bf66d649 / subtarefa 3,
   * pós-deploy de postdeploy-30836170): espelha `resumeReviewCapacityWaits` para
   * `capacity_wait_phase = 'plan_review'`, mas o wake é `TASK_RESUME_REQUESTED`
   * roteado ao TaskCoordinator com o MESMO `analysis_execution_id` persistido no
   * fato — contrato ST1: sem isso a retomada derivava um executionId novo por
   * mensagem e o draft órfão nunca era consumido. O desenvolvimento continua em
   * `requeueCapacityWait` (wake TASK_READY_FOR_PROGRAMMING). Escopo `project`
   * reavalia via `planReviewProjectCapacityDecision`; escopo provider mantém a
   * cadeia MONITOR. Dedupe contra resume pendente no outbox, alerta único após
   * 30min e limpeza segura de facts residuais (guarda fase/motivo + damping).
   */
  private async resumePlanReviewCapacityWaits(): Promise<{ resumed: number; alerts: number }> {
    const result = { resumed: 0, alerts: 0 }
    let rows: LimitWaitRow[]
    try {
      const [rawRows] = await this.pool.query<LimitWaitRow[]>(`
        SELECT t.id AS tarefa_id, t.projeto_id, NULL AS requested_at, 'waiting' AS status,
               proj.slug AS project_slug,
               COALESCE(t.external_id, CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci) AS task_external_id,
               f.capacity_wait_since AS wait_since,
               f.capacity_wait_retry_at AS retry_at,
               f.capacity_wait_alert_at AS alert_at,
               f.capacity_wait_phase AS wait_phase,
               f.capacity_wait_provider AS wait_provider,
               f.capacity_wait_limit_scope AS limit_scope,
               f.analysis_execution_id,
               f.capacity_wait_reason_code AS reason_code
          FROM task_runtime_facts f
          INNER JOIN tarefas t ON t.id = f.tarefa_id
          LEFT JOIN projetos_captados proj ON proj.id = t.projeto_id
         WHERE f.capacity_wait_phase = 'plan_review'
           AND f.capacity_wait_reason_code = '${PLAN_REVIEW_CAPACITY_WAIT_REASON_CODE}'
           AND f.terminal_status IS NULL
           AND t.paused_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL)
           AND (f.capacity_wait_retry_at IS NULL OR f.capacity_wait_retry_at <= NOW())
         ORDER BY f.capacity_wait_since ASC, t.id ASC
         LIMIT 100
      `)
      rows = Array.isArray(rawRows) ? rawRows : []
    } catch (error) {
      console.error('[Motor v3] Falha ao listar esperas de capacidade da revisão de plano:', this.errorMessage(error))
      return result
    }
    for (const row of rows) {
      try {
        // postdeploy-28183c12 / subtarefa 2: wake só vale para RESÍDUO pós-crash.
        // Com EXECUÇÃO VIVA da tarefa (lease não expirado em
        // `motor_active_executions`) o runner owns a própria vaga e é o dono da
        // limpeza do fact — acordar aqui seria redundante e arriscado. O guarda
        // NÃO casa por execution_id: a espera plan_review nasce com um executionId
        // de tentativa ANTERIOR ao crash/park (o fato preserva a identidade do run
        // morto), enquanto a análise viva renova leases sob NOVO executionId;
        // exigir igualdade nunca casaria e o guarda ficaria sempre vazio. Por isso
        // qualquer lease vivo da tarefa conta como execução ativa; sem identity,
        // idem (qualquer fase).
        const [activeRows] = await this.pool.query<Array<RowDataPacket & { total: number | string }>>(
          'SELECT COUNT(*) AS total FROM motor_active_executions ae WHERE ae.tarefa_id = ?',
          [row.tarefa_id],
        )
        if (Number(activeRows[0]?.total ?? 0) > 0) continue
        if (await this.hasCapacityForWait(row)) {
          if (await this.resumePlanReviewWake(row)) {
            result.resumed++
            // Limpa o fact plan_review residual com guarda de fase/motivo e
            // mantém o damping para evitar reavaliação imediata no mesmo ciclo.
            await this.pool.query(
              `UPDATE task_runtime_facts
                  SET capacity_wait_phase = NULL,
                      capacity_wait_reason_code = NULL,
                      capacity_wait_limit_scope = NULL,
                      capacity_wait_provider = NULL,
                      capacity_wait_since = NULL,
                      capacity_wait_retry_at = DATE_ADD(NOW(), INTERVAL 2 MINUTE),
                      capacity_wait_alert_at = NULL,
                      updated_at = NOW()
                WHERE tarefa_id = ?
                  AND capacity_wait_phase = 'plan_review'
                  AND capacity_wait_reason_code = ?`,
              [row.tarefa_id, PLAN_REVIEW_CAPACITY_WAIT_REASON_CODE],
            )
          }
          continue
        }
        if (await this.maybeAlertProlongedLimitWait(row)) result.alerts++
      } catch (error) {
        console.error(`[Motor v3] Falha ao reavaliar espera de capacidade da revisão de plano da tarefa ${row.tarefa_id}:`, this.errorMessage(error))
      }
    }
    return result
  }

  /**
   * Reavalia a capacidade do escopo da espera espelhando a SQL do próprio
   * claim (sem bloquear configuração): contagens de subtarefas DEV ativas ou
   * análises em andamento para global/project, e `providerCapacityDecision`
   * para provider. Um falso-positivo apenas causa um claim que re-parka a
   * espera (deduplicado); um falso-negativo é corrigido no próximo ciclo.
   */
  private async hasCapacityForWait(row: LimitWaitRow): Promise<boolean> {
    const waitPhase = String(row.wait_phase ?? 'development')
    // task-p2-1235/1992: waiters de revisão reavaliam contra o MESMO domínio
    // que conta leases 'review' — `providerCapacityDecision` já soma
    // `review_count` ao total do provider (migration 0124/task-p2-1234), então
    // não há contagem paralela aqui; apenas espelha a fase na decisão e usa a
    // cadeia correta (revisão pertence à cadeia ANALYST do projeto — D4).
    const isPlanReview = waitPhase === 'plan_review'
    const isReview = waitPhase === 'review'
    const isAnalysis = waitPhase === 'analysis'
    // postdeploy-bf66d649 / subtarefa 3: espera de revisão de plano com escopo
    // `project` reavalia pelo MESMO domínio que grava a espera — o contador DEV
    // global/project (`max_workers_per_project` sobre subtarefas) não modela a
    // lane plan-review; quem decide é `planReviewProjectCapacityDecision`
    // (leases vivos phase IN ('review','plan_review') + subtarefas ativas do
    // projeto). Sem slug resolvido ou sem escopo persistido mantém-se a cadeia
    // MONITOR abaixo (comportamento histórico).
    if (isPlanReview && row.limit_scope === 'project' && row.project_slug) {
      try {
        // Adapter mínimo: o contrato `PlanReviewLeaseDb.query` aceita
        // `params?: readonly unknown[]`, enquanto a sobrecarga do mysql2 Pool é
        // invariante quanto a readonly — sem o wrapper o tsc recusa o Pool.
        const leaseDb = { query: (sql: string, params?: readonly unknown[]) => this.pool.query(sql, params as never) }
        const decision = await planReviewProjectCapacityDecision(leaseDb, { projectSlug: String(row.project_slug) })
        return decision.available
      } catch (error) {
        console.warn(`[Motor v3] Falha ao reavaliar vaga do projeto da espera de revisão de plano da tarefa ${row.tarefa_id}:`, this.errorMessage(error))
        return false
      }
    }
    if (row.reason_code === 'global_limit' || row.reason_code === 'project_limit') {
      const [limitRows] = await this.pool.query<Array<RowDataPacket & { chave: string; limite: number | string }>>(
        `SELECT chave, CAST(JSON_UNQUOTE(valor) AS UNSIGNED) AS limite
           FROM motor_configuracoes
          WHERE chave IN ('motor.max_workers', 'motor.max_workers_per_project')`,
      )
      const limits = new Map(limitRows.map(limit => [limit.chave, Math.max(1, Number(limit.limite ?? 1))]))
      const limit = row.reason_code === 'project_limit'
        ? limits.get('motor.max_workers_per_project') ?? 1
        : limits.get('motor.max_workers') ?? 1
      const scoped = row.reason_code === 'project_limit'
      const countSql = isAnalysis
        ? `SELECT COUNT(*) AS total
             FROM task_runtime_facts f
             INNER JOIN tarefas active_task ON active_task.id = f.tarefa_id
            WHERE f.analysis_started_at IS NOT NULL
              AND f.analysis_execution_id IS NOT NULL
              AND f.terminal_status IS NULL
              ${scoped ? 'AND active_task.projeto_id = ?' : ''}`
        : `SELECT COUNT(*) AS total
             FROM subtarefas s
             INNER JOIN tarefas active_task ON active_task.id = s.tarefa_id
            WHERE active_task.tipo = 'desenvolvimento'
              AND s.status IN ('running', 'delivered', 'verifying')
              ${scoped ? 'AND active_task.projeto_id = ?' : ''}`
      const [countRows] = await this.pool.query<Array<RowDataPacket & { total: number | string }>>(
        countSql, scoped ? [row.projeto_id] : [],
      )
      return Number(countRows[0]?.total ?? 0) < limit
    }
    const provider = row.wait_provider ? String(row.wait_provider) : null
    if (row.projeto_id != null) {
      // Reavaliação contra a CADEIA INTEIRA (spec politica-capacidade-
      // provider.md): o claim moderno seleciona qualquer par com capacidade,
      // então acordar o waiter exige checar todos os provedores deriváveis da
      // cadeia (mais o provider registrado na espera, que pode ter saído da
      // cadeia). Antes só o primeiro par era consultado — waiter podia ficar
      // retido mesmo com o segundo par livre.
      const [modelRows] = await this.pool.query<Array<RowDataPacket & { model: string | null; provider: string | null }>>(
        `SELECT model, provider FROM project_model_selection
          WHERE project_slug = (SELECT slug FROM projetos_captados WHERE id = ?)
            AND tipo = ? AND enabled = 1 ORDER BY ordem ASC`,
        [row.projeto_id, isPlanReview ? 'MONITOR' : isReview || isAnalysis ? 'ANALYST' : 'DEV'],
      )
      const providers = new Set<string>()
      for (const modelRow of modelRows) {
        if (!String(modelRow.model ?? '').trim()) continue
        const derived = derivePairProvider(modelRow)
        if (derived) providers.add(derived)
      }
      if (provider) providers.add(provider)
      // Sem provider identificável na cadeia nem na espera não há cota
      // configurável — o claim decide (comportamento histórico).
      if (providers.size === 0) return true
      const connection = await this.pool.getConnection()
      try {
        for (const candidate of providers) {
          const decision = await providerCapacityDecision(
            connection, candidate, isPlanReview ? 'plan_review' : isReview ? 'review' : isAnalysis ? 'analysis' : 'development',
          )
          if (decision.available) return true
        }
        return false
      } finally {
        connection.release()
      }
    }
    // Projeto não resolvido (adaptador legado): sem cadeia — o claim decide.
    return true
  }

  /** Alerta único e durável para espera por limite prolongada (mesmo relógio do cooldown). */
  private async maybeAlertProlongedLimitWait(row: LimitWaitRow): Promise<boolean> {
    if (row.alert_at) return false
    const since = row.wait_since ?? row.requested_at
    if (!since) return false
    const waitedMs = Date.now() - new Date(since).getTime()
    if (!Number.isFinite(waitedMs) || waitedMs < this.cooldownAlertMs) return false
    const [result] = await this.pool.query<RowDataPacket[]>(
      `UPDATE task_runtime_facts
          SET capacity_wait_alert_at = NOW(), updated_at = NOW()
        WHERE tarefa_id = ?
          AND capacity_wait_reason_code IN ('provider_limit', 'global_limit', 'project_limit', 'review_capacity_wait', 'plan_review_capacity_wait', 'deploy_swap', 'urgent_in_flight')
          AND capacity_wait_alert_at IS NULL`,
      [row.tarefa_id],
    )
    if (Number((result as { affectedRows?: number | string }).affectedRows ?? 0) === 0) return false
    const taskId = String(row.task_external_id ?? row.tarefa_id)
    console.warn(`[Motor v3] Tarefa ${taskId} aguardando capacidade (${row.reason_code}) há ${Math.round(waitedMs / 60_000)} min`)
    await this.record(taskId, 'capacity_limit_wait_alert', {
      reasonCode: row.reason_code,
      waitedMs,
      phase: row.wait_phase ?? 'development',
      provider: row.wait_provider ?? null,
    })
    return true
  }

  private async observeDeployDrain(): Promise<void> {
    const decision = await evaluateDeployDrain(this.pool)
    if (this.previousDeployDrainActive === decision.active) return
    this.previousDeployDrainActive = decision.active
    console.log(JSON.stringify({ event: 'deploy_drain_active', ...decision }))
  }

  private async resumeDeployDrainWaits(): Promise<number> {
    // task-p2-1272/2121 — retomada LEVEL-TRIGGERED das esperas de dreno.
    // Modo fila (flag `motor.deploy.drain.integrationQueue` ativa): o wait
    // `'deploy_swap'` só é legítimo enquanto o lease `global:deploy-swap`
    // está vivo; swap-off reemite o wake (deduplicado contra comando pendente
    // no outbox — sem tempestade mesmo com ciclos consecutivos). Requests
    // pendentes fora da janela também retomam waits `'deploy_drain'`/herdados,
    // porque o claim do modo fila não os segura mais. Modo legado (flag off):
    // `evaluateDeployDrain` intacto como critério único.
    const queueEnabled = await isDrainIntegrationQueueEnabled(this.pool)
    if (queueEnabled) {
      if (await isDeploySwapWindowActive(this.pool)) {
        await this.observeSwapWindowWaits()
        return 0
      }
    } else {
      const decision = await evaluateDeployDrain(this.pool)
      if (decision.active) return 0
    }
    const [rows] = await this.pool.query<CooldownWaitRow[]>(`
      SELECT q.tarefa_id, q.projeto_id, q.requested_at,
             COALESCE(t.external_id, CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci) AS task_external_id,
             f.capacity_wait_since AS wait_since,
             f.capacity_wait_retry_at AS retry_at,
             f.capacity_wait_alert_at AS alert_at,
             f.capacity_wait_reason_code AS wait_reason
        FROM motor_execution_wait_queue q
        INNER JOIN tarefas t ON t.id = q.tarefa_id
        INNER JOIN task_runtime_facts f ON f.tarefa_id = q.tarefa_id
       WHERE q.status = 'waiting'
         AND f.capacity_wait_reason_code IN ('deploy_drain', '${DEPLOY_SWAP_WAIT_REASON}')
         AND f.terminal_status IS NULL
         AND t.paused_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL)
    `)
    let resumed = 0
    for (const row of rows) {
      const reasonCode = row.wait_reason === DEPLOY_SWAP_WAIT_REASON ? DEPLOY_SWAP_WAIT_REASON : 'deploy_drain'
      try {
        if (await this.requeueCapacityWait(
          row,
          reasonCode,
          reasonCode === DEPLOY_SWAP_WAIT_REASON ? 'deploy_swap_resumed' : 'deploy_drain_resumed',
        )) resumed++
      } catch (error) {
        console.error(`[Motor v3] Falha ao retomar ${reasonCode} da tarefa ${row.tarefa_id}:`, this.errorMessage(error))
      }
    }
    return resumed
  }

  /**
   * Janela de swap ativa: lista os waiters `'deploy_swap'` e aplica o alerta
   * durável único (mesmo padrão de damping de limite — `capacity_wait_alert_at`
   * em NULL e um só UPDATE atômico por tarefa). O registro sobrevive a ciclos
   * de swap porque `recordCapacityWait` preserva `capacity_wait_since`/`_alert_at`
   * quando o motivo se repete. Nunca depende de evento edge-triggered: a
   * retomada é a varredura acima.
   */
  private async observeSwapWindowWaits(): Promise<void> {
    const [rows] = await this.pool.query<CooldownWaitRow[]>(`
      SELECT q.tarefa_id, q.projeto_id, q.requested_at,
             COALESCE(t.external_id, CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci) AS task_external_id,
             f.capacity_wait_since AS wait_since,
             f.capacity_wait_retry_at AS retry_at,
             f.capacity_wait_alert_at AS alert_at,
             f.capacity_wait_phase AS wait_phase,
             f.capacity_wait_provider AS wait_provider,
             f.capacity_wait_reason_code AS reason_code
        FROM motor_execution_wait_queue q
        INNER JOIN tarefas t ON t.id = q.tarefa_id
        INNER JOIN task_runtime_facts f ON f.tarefa_id = q.tarefa_id
       WHERE q.status = 'waiting'
         AND f.capacity_wait_reason_code = '${DEPLOY_SWAP_WAIT_REASON}'
         AND f.terminal_status IS NULL
         AND t.paused_at IS NULL
    `)
    if (rows.length === 0) return
    let alerted = 0
    for (const row of rows) {
      try {
        if (await this.maybeAlertProlongedLimitWait(row as unknown as LimitWaitRow)) alerted++
      } catch (error) {
        console.error(`[Motor v3] Falha ao alertar espera de swap da tarefa ${row.tarefa_id}:`, this.errorMessage(error))
      }
    }
    console.log(JSON.stringify({ event: 'deploy_swap_holding_claims', waiters: rows.length, alerted }))
  }

  /** Existe ao menos um modelo DEV habilitado fora de cooldown para o projeto? */
  private async hasEligibleDevelopmentModel(projectSlug: string): Promise<boolean> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { available: number | string }>>(`
      SELECT EXISTS(
        SELECT 1 FROM project_model_selection sel
         WHERE sel.project_slug = ? AND sel.tipo = 'DEV' AND sel.enabled = 1
           AND NOT EXISTS (
             SELECT 1 FROM motor_model_cooldown cooldown
              WHERE cooldown.model COLLATE utf8mb4_unicode_ci = sel.model COLLATE utf8mb4_unicode_ci
                AND cooldown.until > NOW()
           )
      ) AS available
    `, [projectSlug])
    return Number(rows[0]?.available ?? 0) !== 0
  }

  /**
   * Reemite o gatilho de programação em transação, deduplicando contra o
   * outbox e o estado de processamento. Idempotente: ciclos repetidos com o
   * comando ainda pendente não produzem nova mensagem.
   */
  private async requeueCooldownWait(row: CooldownWaitRow): Promise<boolean> {
    return this.requeueCapacityWait(row, 'model_cooldown', 'dev_model_cooldown_resumed')
  }

  private async requeueCapacityWait(
    row: CooldownWaitRow | LimitWaitRow,
    reasonCode: 'model_cooldown' | 'deploy_drain' | 'deploy_swap' | 'urgent_in_flight' | LimitWaitReasonCode | 'review_capacity_wait' | 'plan_review_capacity_wait',
    event: string,
  ): Promise<boolean> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [taskRows] = await connection.query<Array<RowDataPacket & {
        id: number; external_id: string | null; paused_at: unknown; terminal_status: unknown
      }>>(`
        SELECT t.id, t.external_id, t.paused_at, f.terminal_status
          FROM tarefas t
          LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
         WHERE t.id = ?
         LIMIT 1 FOR UPDATE
      `, [row.tarefa_id])
      const task = taskRows[0]
      if (!task || task.paused_at || task.terminal_status) {
        await connection.rollback()
        return false
      }
      if (await this.hasUnfinishedReadyCommand(connection, task)) {
        await connection.rollback()
        return false
      }
      const taskId = String(task.external_id ?? task.id)
      const message = createQueueMessage({
        type: 'TASK_READY_FOR_PROGRAMMING',
        taskId,
        executionId: `exec-cooldown-${task.id}-${Date.now()}`,
        payload: {
          reason: reasonCode === 'model_cooldown'
            ? 'dev_model_cooldown_expired'
            : reasonCode === 'deploy_drain'
              ? 'deploy_drain_released'
              : reasonCode === DEPLOY_SWAP_WAIT_REASON
                ? 'deploy_swap_released'
                : reasonCode === 'urgent_in_flight'
                  ? 'urgent_released'
                  : 'capacity_available',
          recovered: true,
        },
      })
      await insertOutboxMessage(connection, message)
      await connection.query(
        `UPDATE motor_execution_wait_queue
            SET wake_count = wake_count + 1, last_woken_at = NOW()
          WHERE tarefa_id = ?`,
        [row.tarefa_id],
      )
      await connection.commit()
      await this.record(taskId, event, {
        reasonCode,
        messageId: message.messageId,
        queueStatus: row.status,
      })
      return true
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  private async hasUnfinishedReadyCommand(
    connection: PoolConnection,
    task: { id: number; external_id: string | null },
  ): Promise<boolean> {
    const [rows] = await connection.query<Array<RowDataPacket & { total: number | string }>>(`
      SELECT COUNT(*) AS total
        FROM motor_outbox o
       WHERE o.type = 'TASK_READY_FOR_PROGRAMMING'
         AND (o.task_id COLLATE utf8mb4_unicode_ci = COALESCE(?, CAST(? AS CHAR CHARACTER SET utf8mb4)) COLLATE utf8mb4_unicode_ci
           OR o.task_id COLLATE utf8mb4_unicode_ci = CAST(? AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci)
         AND (
           o.status = 'pending'
           OR EXISTS (
             SELECT 1 FROM motor_message_processing_state mps
              WHERE mps.message_id COLLATE utf8mb4_unicode_ci = o.message_id COLLATE utf8mb4_unicode_ci
                AND mps.status = 'processing'
           )
         )
    `, [task.external_id, task.id, task.id])
    return Number(rows[0]?.total ?? 0) > 0
  }

  /**
   * Wake da retomada de uma espera de revisão de plano (postdeploy-bf66d649 /
   * subtarefa 3): publica `TASK_RESUME_REQUESTED` no outbox roteado ao
   * TaskCoordinator — NÃO `requeueCapacityWait`, cujo wake hardcoded é
   * TASK_READY_FOR_PROGRAMMING com executionId sintético (`exec-cooldown-*`) e
   * cairia em `DevelopmentExecutionConsumer.no_eligible_subtask`. O contrato ST1
   * exige o MESMO `analysis_execution_id` persistido no fato: a fábrica padrão do
   * coordinator honra `message.executionId` e o replay do rascunho órfão só casa
   * quando a identidade bate.
   *
   * postdeploy-28183c12 / subtarefa 2: SEM identity E SEM subtasks, emite
   * TASK_RESUME_REQUESTED com executionId vazio — é o re-drive canônico da fase de
   * análise para tarefa pré-materialização (TaskCoordinator só aceita comandos de
   * análise via ANALYSIS_COMMANDS; TASK_READY_FOR_PROGRAMMING cairia em
   * DevelopmentExecutionConsumer.no_eligible_subtask = wasted wake). O coordinator
   * decide o estado da própria sessão ao receber o resume (retoma draft órfão ou
   * reinicia análise) — nunca fica vazio/sem dono por aqui. Com SUBTASKS a identidade
   * persistida é obrigatória para casar o replay do rascunho (contrato ST1).
   * Dedupe contra um resume pendente/em processamento no outbox evita tempestade.
   */
  private async resumePlanReviewWake(row: LimitWaitRow): Promise<boolean> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [taskRows] = await connection.query<Array<RowDataPacket & {
        id: number; external_id: string | null; paused_at: unknown; terminal_status: unknown
      }>>(`
        SELECT t.id, t.external_id, t.paused_at, f.terminal_status
          FROM tarefas t
          LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
         WHERE t.id = ?
         LIMIT 1 FOR UPDATE
      `, [row.tarefa_id])
      const task = taskRows[0]
      if (!task || task.paused_at || task.terminal_status) {
        await connection.rollback()
        return false
      }
      if (await this.hasPendingResumeCommand(connection, task)) {
        // Resume já pendente/em processamento para esta tarefa: o próximo ciclo
        // reavalia level-triggered quando ele consumir ou falhar.
        await connection.rollback()
        return false
      }
      let executionId = row.analysis_execution_id ? String(row.analysis_execution_id).trim() : ''
      if (!executionId) {
        // postdeploy-28183c12 / subtarefa 2 (defeito B): espera plan_review sem
        // identity persistida E sem subtasks é o caso canônico de pré-
        // materialização — PlanReviewRunner.run() roda ANTES de
        // persistAnalysis()/materializeDraftForExecution(), então a tarefa tem 0
        // subtarefas. O re-drive correto dessa fase é TASK_RESUME_REQUESTED com
        // executionId vazio; TaskCoordinator decide o estado da sessão ao receber.
        const [countRows] = await connection.query<Array<RowDataPacket & { total: number | string }>>(`
          SELECT COUNT(*) AS total FROM subtarefas WHERE tarefa_id = ? LIMIT 1
        `, [row.tarefa_id])
        const hasSubtasks = Number(countRows[0]?.total ?? 0) > 0
        if (hasSubtasks) {
          // Com subtasks materializadas, identidade ausente não permite casar o
          // replay do rascunho órfão (contrato ST1) — wake suprimido + alerta.
          await connection.rollback()
          console.warn(`[Motor v3] Espera plan_review da tarefa ${row.task_external_id ?? row.tarefa_id} sem analysis_execution_id e COM subtasks — wake suprimido (alerta registrado)`)
          await this.record(String(row.task_external_id ?? row.tarefa_id), 'plan_review_resume_suppressed_no_identity', {
            reasonCode: PLAN_REVIEW_CAPACITY_WAIT_REASON_CODE,
            taskIdNumeric: row.tarefa_id,
          })
          return false
        }
      }
      const taskId = String(task.external_id ?? task.id)
      const message = createQueueMessage({
        type: 'TASK_RESUME_REQUESTED',
        taskId,
        executionId,
        payload: {
          reason: 'orphaned_session_cleanup',
          recovered: true,
          waitReason: PLAN_REVIEW_CAPACITY_WAIT_REASON_CODE,
        },
      })
      await insertOutboxMessage(connection, message)
      await connection.query(
        `UPDATE motor_execution_wait_queue
            SET wake_count = wake_count + 1, last_woken_at = NOW()
          WHERE tarefa_id = ?`,
        [row.tarefa_id],
      )
      await connection.commit()
      await this.record(taskId, 'plan_review_capacity_resumed', {
        reasonCode: PLAN_REVIEW_CAPACITY_WAIT_REASON_CODE,
        messageId: message.messageId,
        queueStatus: row.status,
        executionId: executionId || null,
      })
      return true
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /** Dedupe do resume de plan-review: comando pendente ou em processamento no outbox. */
  private async hasPendingResumeCommand(
    connection: PoolConnection,
    task: { id: number; external_id: string | null },
  ): Promise<boolean> {
    const [rows] = await connection.query<Array<RowDataPacket & { total: number | string }>>(`
      SELECT COUNT(*) AS total
        FROM motor_outbox o
       WHERE o.type = 'TASK_RESUME_REQUESTED'
         AND (o.task_id COLLATE utf8mb4_unicode_ci = COALESCE(?, CAST(? AS CHAR CHARACTER SET utf8mb4)) COLLATE utf8mb4_unicode_ci
           OR o.task_id COLLATE utf8mb4_unicode_ci = CAST(? AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci)
         AND (
           o.status = 'pending'
           OR EXISTS (
             SELECT 1 FROM motor_message_processing_state mps
              WHERE mps.message_id COLLATE utf8mb4_unicode_ci = o.message_id COLLATE utf8mb4_unicode_ci
                AND mps.status = 'processing'
           )
         )
    `, [task.external_id, task.id, task.id])
    return Number(rows[0]?.total ?? 0) > 0
  }

  /** Mantém o prazo previsto de nova elegibilidade sincronizado com o cooldown vigente. */
  private async refreshCooldownRetryAt(row: CooldownWaitRow, projectSlug: string): Promise<void> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { next_available_at: Date | string | null }>>(`
      SELECT MIN(cooldown.until) AS next_available_at
        FROM motor_model_cooldown cooldown
       WHERE cooldown.until > NOW()
         AND EXISTS (
           SELECT 1 FROM project_model_selection sel
            WHERE sel.project_slug = ? AND sel.tipo = 'DEV' AND sel.enabled = 1
              AND sel.model COLLATE utf8mb4_unicode_ci = cooldown.model COLLATE utf8mb4_unicode_ci
         )
    `, [projectSlug])
    const next = rows[0]?.next_available_at ? new Date(rows[0].next_available_at) : null
    await this.pool.query(
      `UPDATE task_runtime_facts
          SET capacity_wait_retry_at = ?, updated_at = NOW()
        WHERE tarefa_id = ?
          AND capacity_wait_reason_code = 'model_cooldown'
          AND NOT (capacity_wait_retry_at <=> ?)`,
      [next, row.tarefa_id, next],
    )
  }

  /**
   * Alerta único e durável para indisponibilidade prolongada: o controle fica
   * em `capacity_wait_alert_at` e o UPDATE condicional (`IS NULL`) torna a
   * emissão idempotente mesmo entre instâncias/ciclos concorrentes.
   */
  private async maybeAlertProlongedCooldownWait(row: CooldownWaitRow): Promise<boolean> {
    if (row.alert_at) return false
    const since = row.wait_since ?? row.requested_at
    if (!since) return false
    const waitedMs = Date.now() - new Date(since).getTime()
    if (!Number.isFinite(waitedMs) || waitedMs < this.cooldownAlertMs) return false
    const [result] = await this.pool.query<RowDataPacket[]>(
      `UPDATE task_runtime_facts
          SET capacity_wait_alert_at = NOW(), updated_at = NOW()
        WHERE tarefa_id = ?
          AND capacity_wait_reason_code = 'model_cooldown'
          AND capacity_wait_alert_at IS NULL`,
      [row.tarefa_id],
    )
    if (Number((result as { affectedRows?: number | string }).affectedRows ?? 0) === 0) return false
    const taskId = String(row.task_external_id ?? row.tarefa_id)
    const payload = {
      reasonCode: 'model_cooldown',
      waitedMs,
      limitMs: this.cooldownAlertMs,
      retryAt: row.retry_at ? new Date(row.retry_at).toISOString() : null,
    }
    console.warn(`[Motor v3] Tarefa ${taskId} aguardando modelo DEV há ${Math.round(waitedMs / 60_000)} min (limite ${Math.round(this.cooldownAlertMs / 60_000)} min); próxima elegibilidade prevista: ${payload.retryAt ?? 'desconhecida'}`)
    await this.record(taskId, 'dev_model_capacity_alert', payload)
    return true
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
