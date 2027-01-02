import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { AnalystConsole, AnalystSession } from '../analysis/ConsoleAnalystRunner.js'
import {
  BUDGET_SIGNATURES,
  classifyFailureSignature,
  isBudgetFailureSignature,
  budgetResumeLines,
  failureSignatureLabel,
  type FailureSignature,
} from '../shared/failureSignature.js'
import {
  LOCAL_MISSION_MIN_BUDGET_ENV,
  isLocalModelRef,
  isLocalProvider,
  resolveLocalMissionBudgetFloorMs,
} from '../shared/localMissionBudget.js'
import { createQueueMessage, type QueueMessage } from '../queue/QueueMessage.js'
import type { GovernedFailureBridgeLike } from '../queue/GovernedTerminalFailureBridge.js'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import type { MySqlDevelopmentExecutionRepository } from './DevelopmentExecutionRepository.js'
import type { SubtaskExecutionConsumer } from './SubtaskExecutionConsumer.js'
import type { WorkerConsoleAdapter } from './WorkerConsoleAdapter.js'

interface RecoveryRow extends RowDataPacket {
  session_id: number
  tarefa_id: number
  task_external_id: string | null
  subtarefa_id: number
  session_key: string
  runtime_session_id: string | null
  agent_id: string
  model: string
  subtask_provider?: string | null
  purpose: 'development' | 'baseline_fix'
  execution_id: string | null
  last_activity_at: Date | string | null
  development_lease_alive: number | boolean
  baseline_run_id: number | null
  subtask_status: string
  completion_nudge_count: number | string
  completion_nudged_at: Date | string | null
  budget_resume_count: number | string
  no_progress_touch_count: number | string
  last_failure_signature?: string | null
}

export interface DevelopmentSessionRecoveryConfig {
  intervalMs?: number
  staleMinutes?: number
  loopRepeatThreshold?: number
  maxCompletionNudges?: number
  completionNudgeCooldownMs?: number
  /**
   * Teto de retomadas por parede de orçamento (contexto/saída/timeout) sem
   * consumir o protocolo de conclusão nem promover modelo (subtarefa 2134,
   * 2026-12-12). Env `MOTOR_BUDGET_RESUMES`, default 2.
   */
  budgetResumeLimit?: number
  maxNoProgressTouches?: number
  noProgressAlertThreshold?: number
  /** TTL (ms) da lease DEV re-adotada quando running sem lease mas sessão viva. */
  leaseTtlMs?: number
  taskEvents?: TaskEventSink
  /**
   * D2 (subtarefa 2151): ponte do catálogo governado para o esgotamento de
   * orçamento por parede (E69). Opcional — ausente/desligada mantém o caminho
   * legado exato (blockIncompleteDevelopmentSession direto).
   */
  governedFailureHandler?: GovernedFailureBridgeLike
}

/**
 * D2 (AUDITORIA-CATALOGO-EVENTOS-REACOES §3, subtarefa 2151): emite
 * `development_budget_exhausted` (E69, seed 0131) e devolve true quando o
 * catálogo assumiu o bloqueio (`governed && action.success && isTerminal` —
 * idioma de GovernedTerminalFailureBridge/TaskCoordinator). A primitiva
 * `dev_budget_block` reentra no método existente do repositório (idempotente por
 * status 'running'), então recorrência da reação — ou falha dela, que com
 * `mark_dirty` devolve success:false e religa o legado — nunca duplica nem perde
 * o bloqueio. Erro no roteamento é sempre trilha: o legado decide.
 */
export interface BudgetExhaustedRoutingInput {
  handler: GovernedFailureBridgeLike
  pool: Pool
  row: Pick<RecoveryRow, 'tarefa_id' | 'subtarefa_id' | 'execution_id' | 'budget_resume_count' | 'completion_nudge_count'>
  taskId: string
  message: string
  signature: FailureSignature
  budgetResumeLimit: number
}

export async function routeDevelopmentBudgetExhausted(input: BudgetExhaustedRoutingInput): Promise<boolean> {
  const { handler, row, taskId, message, signature, budgetResumeLimit } = input
  try {
    const subtaskId = Number(row.subtarefa_id)
    const result = await handler.handleFailure(
      'development_budget_exhausted',
      {
        taskId,
        subtaskId: Number.isInteger(subtaskId) ? subtaskId : null,
        executionId: String(row.execution_id),
        generation: 1,
        pool: input.pool,
        metadata: {
          databaseTaskId: Number(row.tarefa_id),
          taskId,
          subtaskId,
          executionId: String(row.execution_id),
          blockMessage: message,
          signature,
          marker: `dev-budget-exhausted-${subtaskId}`,
          mensagem: message,
        },
      },
      {
        code: 'DEVELOPMENT_BUDGET_EXHAUSTED',
        // Texto determinístico SEM evidência crua: é o que o classifier casa;
        // a evidência completa vive só em metadata (bloqueio/chat).
        message: `Sessão DEV esgotou ${budgetResumeLimit} retomada(s) por parede de orçamento (assinatura ${signature}); subtarefa ${subtaskId}; intervenção necessária.`,
        actionResult: JSON.stringify({
          signature,
          budgetResumes: Number(row.budget_resume_count ?? 0),
          protocolNudges: Number(row.completion_nudge_count ?? 0),
        }),
      },
    )
    return Boolean(
      result?.governed && result?.action?.success && result?.classification?.action?.isTerminal,
    )
  } catch {
    return false
  }
}

/** Reconcilia sessões DEV persistidas que perderam o worker durante restart. */
export class DevelopmentSessionRecoveryReconciler {
  private readonly inFlight = new Set<number>()
  private readonly lastObservedFingerprints = new Map<number, string>()
  private readonly wallFingerprints = new Map<number, string>()
  private readonly intervalMs: number
  private readonly staleMinutes: number
  private readonly loopRepeatThreshold: number
  private readonly maxCompletionNudges: number
  private readonly completionNudgeCooldownSeconds: number
  private readonly budgetResumeLimit: number
  private readonly maxNoProgressTouches: number
  private readonly noProgressAlertThreshold: number
  private readonly leaseTtlMs: number
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly pool: Pool,
    private readonly repository: MySqlDevelopmentExecutionRepository,
    private readonly consumer: Pick<SubtaskExecutionConsumer, 'recoverCompletedSession'>,
    private readonly consoleApi: AnalystConsole,
    private readonly consoleAdapter: WorkerConsoleAdapter,
    private readonly config: DevelopmentSessionRecoveryConfig = {},
  ) {
    this.intervalMs = config.intervalMs ?? 30_000
    this.staleMinutes = config.staleMinutes ?? 35
    this.loopRepeatThreshold = config.loopRepeatThreshold ?? 5
    this.maxCompletionNudges = config.maxCompletionNudges ?? 2
    this.completionNudgeCooldownSeconds = Math.max(1, Math.round((config.completionNudgeCooldownMs ?? 300_000) / 1000))
    this.budgetResumeLimit = Math.max(1, Math.floor(config.budgetResumeLimit ?? Number(process.env.MOTOR_BUDGET_RESUMES ?? 2)))
    this.maxNoProgressTouches = Math.max(1, Math.floor(config.maxNoProgressTouches ?? 30))
    this.noProgressAlertThreshold = Math.min(
      this.maxNoProgressTouches,
      Math.max(1, Math.floor(config.noProgressAlertThreshold ?? 5)),
    )
    this.leaseTtlMs = Math.max(10_000, Math.floor(config.leaseTtlMs ?? Number(process.env.MOTOR_DEVELOPMENT_LEASE_TTL_MS || 120_000)))
  }

  start(): void {
    this.timer = setInterval(() => void this.reconcile(), this.intervalMs)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  async reconcile(): Promise<void> {
    try {
      const [rows] = await this.pool.query<RecoveryRow[]>(`
        SELECT mas.id AS session_id, s.tarefa_id, t.external_id AS task_external_id,
               mas.subtarefa_id, mas.session_key, mas.runtime_session_id,
               mas.agent_id, mas.model, s.provider AS subtask_provider, mas.purpose, ctx.last_run_id AS execution_id, s.status AS subtask_status,
               mas.last_activity_at,
               EXISTS (
                 SELECT 1 FROM motor_active_executions e
                  WHERE e.subtarefa_id = s.id AND e.phase = 'development'
                    AND e.expires_at > NOW()
               ) AS development_lease_alive,
               mas.completion_nudge_count, mas.completion_nudged_at, mas.budget_resume_count,
               mas.no_progress_touch_count, mas.last_failure_signature,
               (SELECT tr.id FROM test_runs tr
                 WHERE tr.tarefa_id = s.tarefa_id AND tr.subtarefa_id = s.id AND tr.phase = 'baseline'
                 ORDER BY tr.finished_at DESC, tr.id DESC LIMIT 1) AS baseline_run_id
          FROM motor_agent_sessions mas
          INNER JOIN subtarefas s ON s.id = mas.subtarefa_id
          INNER JOIN tarefas t ON t.id = s.tarefa_id
          LEFT JOIN tarefa_contextos_execucao ctx
            ON ctx.subtarefa_id = s.id AND ctx.sessao_chave = mas.session_key
           AND ctx.fase = mas.purpose AND ctx.estado != 'closed'
         WHERE mas.status = 'active'
           AND mas.purpose IN ('development', 'baseline_fix')
           AND (s.status IN ('pending', 'running')
             OR (s.status = 'failed' AND s.resultado LIKE '%Timeout global do worker%'))
         ORDER BY mas.subtarefa_id, mas.opened_at DESC, mas.id DESC
      `)
      const seen = new Set<number>()
      const recoveries: Promise<void>[] = []
      for (const row of rows) {
        if (seen.has(Number(row.subtarefa_id))) continue
        seen.add(Number(row.subtarefa_id))
        // Uma sessão ativa sem runtime/execução vinculados não pode ser
        // recuperada pelo Console. Sem esta guarda ela também bloqueia o
        // NOT EXISTS de reconcileRunningWithoutSession(), deixando a
        // subtarefa em uma zona morta indefinidamente.
        const lastActivity = row.last_activity_at ? new Date(row.last_activity_at).getTime() : NaN
        const isStale = Number.isFinite(lastActivity)
          && Date.now() - lastActivity >= this.staleMinutes * 60_000
        if ((!row.runtime_session_id || !row.execution_id) && isStale && !Boolean(row.development_lease_alive)) {
          const taskId = String(row.task_external_id ?? row.tarefa_id)
          await this.close(row, 'failed', 'development_orphan_session')
          await this.record(taskId, 'development_orphan_session_closed', {
            sessionId: row.session_id, subtaskId: row.subtarefa_id,
            reason: 'development_orphan_session', lastActivityAt: row.last_activity_at,
          })
          // O fechamento torna a sessão invisível ao reconciliador de
          // subtarefas running logo abaixo, que emite exatamente uma
          // SUBTASK_EXECUTION_REQUESTED usando sua guarda de in-flight.
          continue
        }
        if (!row.runtime_session_id || !row.execution_id || this.inFlight.has(Number(row.session_id))) continue
        if (this.consoleAdapter.isLocallyOwned(String(row.runtime_session_id))) continue
        this.inFlight.add(Number(row.session_id))
        recoveries.push(this.recover(row)
          .catch(error => console.error(`[Motor v3] Falha ao recuperar sessão DEV ${row.session_id}:`, this.errorMessage(error)))
          .finally(() => this.inFlight.delete(Number(row.session_id))))
      }
      await Promise.all(recoveries)
      await this.reconcileRunningWithoutSession()
      await this.reconcileLateCompletedSessions()
    } catch (error) {
      console.error('[Motor v3] Falha no ciclo de recuperação de sessões DEV:', this.errorMessage(error))
    }
  }

  /**
   * Rede de segurança para execuções antigas que caíram antes de persistir a
   * sessão (caso da tarefa 905). A janela é maior que o timeout normal do
   * worker para não disputar com uma preparação/baseline legítima.
   */
  private async reconcileRunningWithoutSession(): Promise<void> {
    const [rows] = await this.pool.query<Array<RowDataPacket & {
      tarefa_id: number; task_external_id: string | null; subtarefa_id: number
    }>>(
      `SELECT s.tarefa_id, t.external_id AS task_external_id, s.id AS subtarefa_id
         FROM subtarefas s
         INNER JOIN tarefas t ON t.id=s.tarefa_id
        WHERE s.status='running'
          AND s.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)
          AND NOT EXISTS (
            SELECT 1 FROM motor_agent_sessions mas
             WHERE mas.subtarefa_id=s.id AND mas.status='active'
          )
          AND NOT EXISTS (
            SELECT 1 FROM motor_message_processing_state mps
             WHERE (mps.task_id = t.external_id COLLATE utf8mb4_unicode_ci
                 OR mps.task_id = CAST(t.id AS CHAR) COLLATE utf8mb4_unicode_ci)
               AND mps.message_type='SUBTASK_EXECUTION_REQUESTED'
               AND mps.status='processing'
               AND mps.started_at >= DATE_SUB(NOW(), INTERVAL ? MINUTE)
          )`,
      [this.staleMinutes, this.staleMinutes],
    )
    for (const row of rows) {
      const taskId = String(row.task_external_id ?? row.tarefa_id)
      const executionId = `orphan-dev-${row.subtarefa_id}`
      try {
        await this.repository.requeueInterruptedExecution(
          taskId, Number(row.subtarefa_id), executionId, 'running_without_persisted_session',
        )
        await this.record(taskId, 'development_orphan_requeued', {
          subtaskId: row.subtarefa_id, reason: 'running_without_persisted_session',
        })
      } catch (error) {
        console.error(`[Motor v3] Falha ao reenfileirar DEV órfão ${row.subtarefa_id}:`, this.errorMessage(error))
      }
    }
  }

  private async recover(row: RecoveryRow): Promise<void> {
    const taskId = String(row.task_external_id ?? row.tarefa_id)
    if (row.subtask_status === 'pending') {
      const claimed = await this.repository.claimPendingExecutionForRecovery(Number(row.subtarefa_id))
      if (!claimed) return
      row.subtask_status = 'running'
      await this.record(taskId, 'development_pending_session_reclaimed', {
        sessionId: row.session_id, subtaskId: row.subtarefa_id, executionId: row.execution_id,
      })
    }
    const session: AnalystSession = {
      sessionId: String(row.runtime_session_id),
      sessionKey: String(row.session_key),
      agentId: String(row.agent_id),
    }
    this.consoleAdapter.attachSession(session)
    let status: Awaited<ReturnType<AnalystConsole['getSessionStatus']>>
    try {
      status = await this.consoleApi.getSessionStatus(session)
    } catch (error) {
      // Indisponibilidade transitória do Console não invalida o checkpoint.
      if (!/\b404\b|not found|não encontrad/i.test(this.errorMessage(error))) throw error
      if (row.subtask_status === 'running') await this.requeue(row, taskId, 'development_session_missing')
      else await this.close(row, 'failed', 'legacy_development_session_missing')
      return
    }
    // Bloqueio 5441 (2026-12-30): NUNCA declarar morta, retomar ou bloquear uma
    // sessão que está trabalhando. `laneBusy === true` ou progresso real
    // (sinal explícito novo ou mudança de `activity.fingerprint`) vencem tanto
    // `isFailed` obsoleto quanto `last_failure_signature`/`lastRunError` velho,
    // limpando a assinatura de parede persistida.
    const activityMeta = status.activity as (typeof status.activity & {
      hasNewActivity?: boolean
      isNew?: boolean
      newActivity?: boolean
    }) | undefined
    const explicitNewActivity = activityMeta?.hasNewActivity ?? activityMeta?.isNew ?? activityMeta?.newActivity
    const currentFp = typeof activityMeta?.fingerprint === 'string' && activityMeta.fingerprint.length > 0
      ? activityMeta.fingerprint
      : undefined
    const previousFp = this.lastObservedFingerprints.get(row.session_id)
    const wallFp = this.wallFingerprints.get(row.session_id)
    const hasPersistedWall = BUDGET_SIGNATURES.has(String(row.last_failure_signature ?? ''))
    const fingerprintProgressed = currentFp !== undefined && (
      (previousFp !== undefined && currentFp !== previousFp)
      || (hasPersistedWall && currentFp !== wallFp)
    )
    if (status.laneBusy === true) {
      if (currentFp !== undefined) this.lastObservedFingerprints.set(row.session_id, currentFp)
      this.wallFingerprints.delete(row.session_id)
      if (row.last_failure_signature) {
        await this.record(taskId, 'development_session_activity_cleared_wall', {
          sessionId: row.session_id,
          subtaskId: row.subtarefa_id,
          clearedSignature: row.last_failure_signature,
          reason: 'lane_busy',
        })
      }
      await this.readoptDevelopmentLease(row, taskId, 'lane_busy')
      await this.resetNoProgress(row.session_id)
      await this.touch(row.session_id)
      return
    }
    if (!status.isComplete && !status.isFailed) {
      if (currentFp !== undefined) this.lastObservedFingerprints.set(row.session_id, currentFp)
      if (explicitNewActivity === true || fingerprintProgressed) {
        const reason = explicitNewActivity === true ? 'explicit_new_activity' : 'fingerprint_progressed'
        this.wallFingerprints.delete(row.session_id)
        if (row.last_failure_signature) {
          await this.record(taskId, 'development_session_activity_cleared_wall', {
            sessionId: row.session_id,
            subtaskId: row.subtarefa_id,
            clearedSignature: row.last_failure_signature,
            reason,
          })
        }
        await this.readoptDevelopmentLease(row, taskId, reason)
        await this.resetNoProgress(row.session_id)
        await this.touch(row.session_id)
        return
      }
    }
    if (status.isFailed) {
      // Parede de orçamento registrada como falha do run (ex.: 'request timed
      // out'): a sessão preserva contexto/worktree — retomar na MESMA sessão
      // com orçamento próprio, em vez de requeue com outro modelo
      // (subtarefa 2134, 2026-12-12).
      const failedSignature = classifyFailureSignature({ text: status.error })
      if (isBudgetFailureSignature(failedSignature) && row.subtask_status === 'running') {
        await this.requestBudgetResume(row, taskId, session, failedSignature, status.error ?? undefined)
        return
      }
      if (row.subtask_status === 'running') await this.requeue(row, taskId, `development_session_failed:${status.error ?? 'unknown'}`)
      else await this.close(row, 'failed', 'legacy_development_session_failed')
      return
    }
    if (row.subtask_status === 'failed') {
      const reopened = await this.repository.reopenTimedOutExecutionForRecovery(taskId, Number(row.subtarefa_id))
      if (!reopened) return
      await this.record(taskId, 'development_legacy_timeout_reopened', {
        sessionId: row.session_id, subtaskId: row.subtarefa_id, executionId: row.execution_id,
      })
    }
    if (!status.isComplete && (status.activity?.repeatedToolCalls ?? 0) >= this.loopRepeatThreshold) {
      await this.handleLoop(row, taskId, session, status.activity?.fingerprint, status.activity?.repeatedToolCalls ?? 0)
      return
    }
    // Incidente zumbi DEV 2026-12-19: parede de orçamento detectável ANTES do
    // caminho cego. `lastRunError` pode vir do describe atual; a assinatura já
    // persistida em motor_agent_sessions cobre o caso em que o run morreu sem
    // expor evidência nesta consulta (precheck midturn não persiste mensagem).
    if (!status.isComplete && row.subtask_status === 'running') {
      // A coluna persiste o ENUM da classificação; quando presente é fato
      // estruturado (precedência sobre heurística de texto).
      const persisted = BUDGET_SIGNATURES.has(String(row.last_failure_signature ?? ''))
        ? (String(row.last_failure_signature) as FailureSignature)
        : undefined
      const wallSignature = persisted
        ?? classifyFailureSignature({ text: status.lastRunError })
      if (isBudgetFailureSignature(wallSignature)) {
        await this.requestBudgetResume(
          row, taskId, session, wallSignature,
          status.lastRunError || failureSignatureLabel(wallSignature),
        )
        return
      }
    }
    if (!status.isComplete) {
      if (this.hasNewAgentActivity(status)) {
        await this.resetNoProgress(row.session_id)
        await this.touch(row.session_id)
      } else {
        await this.handleNoProgress(row, taskId)
      }
      return
    }

    if (!status.lastResponse || !/::DONE::/i.test(status.lastResponse)) {
      // Classificação determinística antes de acusar violação de protocolo:
      // parede de orçamento (compactação, stop=length visível via
      // finishReason, timeout do Gateway em lastRunError) pertence à mesma
      // sessão com contador próprio — não queima os nudges de protocolo nem
      // promove modelo (subtarefa 2134, 2026-12-12).
      const signature = classifyFailureSignature({
        text: status.lastResponse ?? status.lastRunError ?? undefined,
        finishReason: status.finishReason,
      })
      if (isBudgetFailureSignature(signature)) {
        await this.requestBudgetResume(row, taskId, session, signature, status.lastRunError ?? status.lastResponse ?? undefined)
        return
      }
      await this.requestCompletionProtocol(row, taskId, session, status.lastResponse ? 'missing_done_marker' : 'missing_final_response', signature)
      return
    }

    const message: QueueMessage = createQueueMessage({
      type: 'SUBTASK_EXECUTION_REQUESTED',
      taskId,
      executionId: String(row.execution_id),
      payload: { subtaskId: Number(row.subtarefa_id), recoveredSession: true },
    })
    if (row.purpose === 'baseline_fix') {
      const baselineConsumer = this.consumer as typeof this.consumer & { recoverBaselineFixSession?: (input: { message: QueueMessage; response: string }) => Promise<void> }
      if (!baselineConsumer.recoverBaselineFixSession) throw new Error('Consumidor não suporta recuperação baseline_fix')
      await this.record(taskId, 'baseline_fix_session_recovery_completed', {
        sessionId: row.session_id, subtaskId: row.subtarefa_id, executionId: row.execution_id,
      })
      await baselineConsumer.recoverBaselineFixSession({ message, response: status.lastResponse })
      await this.close(row, 'completed', 'baseline_fix_recovered')
      return
    }
    await this.record(taskId, 'development_session_recovery_completed', {
      sessionId: row.session_id,
      subtaskId: row.subtarefa_id,
      executionId: row.execution_id,
    })
    await this.consumer.recoverCompletedSession({
      message,
      sessionId: session.sessionId,
      sessionKey: session.sessionKey,
      model: String(row.model),
      response: status.lastResponse,
      ...(row.baseline_run_id ? { baselineRunId: Number(row.baseline_run_id) } : {}),
    })
    await this.close(row, 'completed', 'development_recovered')
  }

  /**
   * Uma sessão que parou sem resposta final não perdeu seu contexto nem seu
   * worktree. Reativa exatamente a mesma conversa e limita os lembretes
   * persistidos para que reinícios concorrentes não criem um loop infinito.
   */
  private async requestCompletionProtocol(
    row: RecoveryRow,
    taskId: string,
    session: AnalystSession,
    reason: 'missing_done_marker' | 'missing_final_response',
    signature?: FailureSignature,
  ): Promise<void> {
    if (Number(row.completion_nudge_count ?? 0) >= this.maxCompletionNudges) {
      const message = `Sessão DEV encerrada ${this.maxCompletionNudges} vez(es) sem ::DONE:: (${reason}${signature ? `; última assinatura: ${failureSignatureLabel(signature)}` : ''}); intervenção humana necessária.`
      await this.repository.blockIncompleteDevelopmentSession(taskId, Number(row.subtarefa_id), String(row.execution_id), message)
      await this.close(row, 'failed', 'development_completion_protocol_exhausted')
      await this.record(taskId, 'development_completion_protocol_exhausted', {
        sessionId: row.session_id, subtaskId: row.subtarefa_id, reason, attempts: Number(row.completion_nudge_count),
        ...(signature ? { signature } : {}),
      })
      return
    }
    const [claim] = await this.pool.query<ResultSetHeader>(
      `UPDATE motor_agent_sessions
          SET completion_nudge_count=completion_nudge_count+1,
              completion_nudged_at=NOW(), last_activity_at=NOW()
        WHERE id=? AND status='active'
          AND completion_nudge_count < ?
          AND (completion_nudged_at IS NULL OR completion_nudged_at <= DATE_SUB(NOW(), INTERVAL ? SECOND))`,
      [row.session_id, this.maxCompletionNudges, this.completionNudgeCooldownSeconds],
    )
    if (claim.affectedRows !== 1) {
      await this.touch(row.session_id)
      return
    }
    try {
      await this.consoleAdapter.sendMessage({
        sessionId: session.sessionId,
        message: [
          'Você ainda não concluiu a tarefa. Por favor, continue nesta mesma sessão até terminar.',
          'A execução anterior foi encerrada sem o protocolo de conclusão.',
          'Revise o trabalho já realizado neste mesmo worktree, conclua as validações necessárias e responda com um resumo final.',
          'Inclua obrigatoriamente o marcador ::DONE:: na resposta final.',
        ].join('\n'),
      })
      await this.record(taskId, 'development_completion_protocol_requested', {
        sessionId: row.session_id, subtaskId: row.subtarefa_id, reason,
        attempt: Number(row.completion_nudge_count) + 1,
      })
    } catch (error) {
      // A reserva evita duplicidade; em falha de transporte devolvemos a
      // tentativa para que o próximo ciclo possa tentar a mesma sessão.
      await this.pool.query(
        `UPDATE motor_agent_sessions
            SET completion_nudge_count=GREATEST(completion_nudge_count-1, 0), completion_nudged_at=NULL
          WHERE id=? AND status='active'`,
        [row.session_id],
      )
      throw error
    }
  }

  /**
   * Retomada por parede de orçamento (subtarefa 2134, 2026-12-12): o run parou
   * por contexto/compactação, limite de saída ou timeout do Gateway — o
   * trabalho e o contexto sobreviveram na sessão. Não confunde com o
   * protocolo de conclusão: contador próprio (`budget_resume_count`,
   * migration 0127) com o mesmo cooldown, mensagem com a remediação
   * específica da parede, e esgotamento vira bloqueio HONESTO (diagnóstico da
   * parede + evidência) para triagem do monitor — não acusação genérica de
   * "sem ::DONE::".
   */
  private async requestBudgetResume(
    row: RecoveryRow,
    taskId: string,
    session: AnalystSession,
    signature: FailureSignature,
    evidence?: string,
  ): Promise<void> {
    if (Number(row.budget_resume_count ?? 0) >= this.budgetResumeLimit) {
      const message = `Sessão DEV esgotou ${this.budgetResumeLimit} retomada(s) por parede de orçamento (${failureSignatureLabel(signature)}); última evidência: ${String(evidence ?? 'sem mensagem').replace(/\s+/g, ' ').slice(0, 240)}; intervenção necessária.`
      // D2 (AUDITORIA-CATALOGO §3, subtarefa 2151): a consequência vira política
      // de tabela (E69_DEVELOPMENT_BUDGET_EXHAUSTED, seed 0131) quando roteada.
      // O skip só ocorre com `governed && action.success && isTerminal`; qualquer
      // outro resultado mantém o bloqueio legado abaixo, byte a byte. O
      // block_reason gravado permanece `development_completion_protocol_exhausted`
      // (compartilhado com o esgotamento de protocolo) para não quebrar o roteio
      // de retomada do TaskUnblockedConsumer (SUBTASK_TERMINAL_BLOCK_REASONS).
      const routed = await this.routeBudgetExhausted(row, taskId, message, signature)
      if (!routed) {
        await this.repository.blockIncompleteDevelopmentSession(taskId, Number(row.subtarefa_id), String(row.execution_id), message)
      }
      await this.close(row, 'failed', 'development_budget_exhausted')
      await this.record(taskId, 'development_budget_exhausted', {
        sessionId: row.session_id, subtaskId: row.subtarefa_id, signature,
        budgetResumes: Number(row.budget_resume_count), protocolNudges: Number(row.completion_nudge_count ?? 0),
      })
      return
    }
    const [claim] = await this.pool.query<ResultSetHeader>(
      `UPDATE motor_agent_sessions
          SET budget_resume_count=budget_resume_count+1,
              budget_resumed_at=NOW(),
              last_failure_signature=?,
              last_activity_at=NOW()
        WHERE id=? AND status='active'
          AND budget_resume_count < ?
          AND (budget_resumed_at IS NULL OR budget_resumed_at <= DATE_SUB(NOW(), INTERVAL ? SECOND))`,
      [signature, row.session_id, this.budgetResumeLimit, this.completionNudgeCooldownSeconds],
    )
    if (claim.affectedRows !== 1) {
      await this.touch(row.session_id)
      return
    }
    try {
      this.wallFingerprints.set(row.session_id, this.lastObservedFingerprints.get(row.session_id) ?? '')
      await this.consoleAdapter.sendMessage({
        sessionId: session.sessionId,
        message: [
          'Você ainda não terminou a tarefa. Por favor, continue nesta mesma sessão de onde parou.',
          `A execução anterior foi encerrada por uma limitação de infraestrutura (${failureSignatureLabel(signature)}), não por escolha sua.`,
          ...budgetResumeLines(signature),
          'Retome o trabalho já realizado neste mesmo worktree, conclua as validações necessárias e responda com um resumo final.',
          'Inclua obrigatoriamente o marcador ::DONE:: na resposta final.',
        ].join('\n'),
      })
      await this.record(taskId, 'development_budget_resume', {
        sessionId: row.session_id, subtaskId: row.subtarefa_id, signature,
        attempt: Number(row.budget_resume_count) + 1,
      })
    } catch (error) {
      // Mesma semântica do protocolo: a reserva evita duplicidade; em falha de
      // transporte devolve o contador para o próximo ciclo tentar a mesma sessão.
      await this.pool.query(
        `UPDATE motor_agent_sessions
            SET budget_resume_count=GREATEST(budget_resume_count-1, 0), budget_resumed_at=NULL
          WHERE id=? AND status='active'`,
        [row.session_id],
      )
      throw error
    }
  }

  /**
   * D2 (subtarefa 2151): emite `development_budget_exhausted` (E69) e devolve
   * true quando o catálogo assumiu o bloqueio (`governed && action.success &&
   * isTerminal`). Ver `routeDevelopmentBudgetExhausted`.
   */
  private async routeBudgetExhausted(
    row: RecoveryRow,
    taskId: string,
    message: string,
    signature: FailureSignature,
  ): Promise<boolean> {
    const handler = this.config.governedFailureHandler
    if (!handler) return false
    return routeDevelopmentBudgetExhausted({
      handler,
      pool: this.pool,
      row,
      taskId,
      message,
      signature,
      budgetResumeLimit: this.budgetResumeLimit,
    })
  }

  private async handleLoop(row: RecoveryRow, taskId: string, session: AnalystSession, fingerprint: string | undefined, repetitions: number): Promise<void> {
    if (!this.consoleApi.abortSession) {
      await this.record(taskId, 'development_session_loop_suspected', {
        sessionId: row.session_id, subtaskId: row.subtarefa_id, fingerprint, repetitions, action: 'attention_only',
      })
      await this.touch(row.session_id)
      return
    }
    const aborted = await this.consoleApi.abortSession(session)
    if (!aborted.aborted) {
      await this.record(taskId, 'development_session_loop_suspected', {
        sessionId: row.session_id, subtaskId: row.subtarefa_id, fingerprint, repetitions,
        action: 'abort_failed', error: aborted.error,
      })
      await this.touch(row.session_id)
      return
    }
    const reason = `development_session_loop_detected:${fingerprint ?? 'unknown'}:repetitions=${repetitions}`.slice(0, 100)
    await this.requeue(row, taskId, reason)
    await this.record(taskId, 'development_session_loop_requeued', {
      sessionId: row.session_id, subtaskId: row.subtarefa_id, fingerprint, repetitions,
    })
  }

  /**
   * O Console precisa informar explicitamente que a atividade observada é
   * posterior ao marcador do envio. Quando o adaptador ainda não fornece
   * esse booleano, a presença de `activity` é o contrato legado de atividade
   * observada; falhas terminais sem atividade continuam sem renovar lease.
   * Os aliases mantêm compatibilidade com as formas usadas pelos adaptadores.
   */
  private hasNewAgentActivity(status: Awaited<ReturnType<AnalystConsole['getSessionStatus']>>): boolean {
    const activity = status.activity as (typeof status.activity & {
      hasNewActivity?: boolean
      isNew?: boolean
      newActivity?: boolean
    }) | undefined
    const explicit = activity?.hasNewActivity ?? activity?.isNew ?? activity?.newActivity
    return explicit === undefined ? activity !== undefined : explicit
  }

  private effectiveNoProgressLimit(row: RecoveryRow): number {
    const isLocalModel =
      isLocalProvider(row.subtask_provider ?? null)
      || isLocalModelRef(row.model)
      || /-(?:cpu|q4|q8|35b|125b)\b/i.test(String(row.model ?? ''))
    if (!isLocalModel) return this.maxNoProgressTouches
    // Deriva a folga de inatividade do piso único de missão local (default 3h ⇒
    // 1/4 = 45 min = 90 ciclos de 30s) sem criar constante paralela de piso.
    const floorMs = resolveLocalMissionBudgetFloorMs(process.env[LOCAL_MISSION_MIN_BUDGET_ENV])
    const localCyclesFromFloor = Math.max(1, Math.ceil((floorMs / 4) / Math.max(1, this.intervalMs)))
    return Math.max(this.maxNoProgressTouches * 3, localCyclesFromFloor)
  }

  private async handleNoProgress(row: RecoveryRow, taskId: string): Promise<void> {
    const count = Number(row.no_progress_touch_count ?? 0) + 1
    await this.pool.query(
      `UPDATE motor_agent_sessions
          SET no_progress_touch_count=no_progress_touch_count+1
        WHERE id=? AND status='active'`,
      [row.session_id],
    )

    const effectiveLimit = this.effectiveNoProgressLimit(row)

    if (count >= this.noProgressAlertThreshold) {
      const payload = { sessionId: row.session_id, subtaskId: row.subtarefa_id, count }
      console.warn(`[Motor v3] Sessão DEV ${row.session_id} sem progresso por ${count}/${effectiveLimit} ciclos`)
      if (count === this.noProgressAlertThreshold) {
        await this.record(taskId, 'development_session_touch_no_progress', payload)
      }
    }

    if (count < effectiveLimit) return

    // Antes de re-enfileirar (o que pode abrir outra sessão no mesmo worktree),
    // exige abort confirmado no Gateway quando o console suporta abortSession.
    // Se o abort falhar, RETÉM a sessão em vez de duplicar execução concorrente.
    if (this.consoleApi.abortSession && row.runtime_session_id) {
      const aborted = await this.consoleApi.abortSession({
        sessionId: String(row.runtime_session_id),
        sessionKey: String(row.session_key),
        agentId: String(row.agent_id),
      })
      if (!aborted.aborted) {
        await this.record(taskId, 'development_session_no_progress_abort_failed', {
          sessionId: row.session_id,
          subtaskId: row.subtarefa_id,
          count,
          effectiveLimit,
          error: aborted.error,
        })
        await this.touch(row.session_id)
        return
      }
    }

    const reason = `development_session_no_progress_limit:${effectiveLimit}`
    await this.requeue(row, taskId, reason)
  }

  private async resetNoProgress(sessionId: number): Promise<void> {
    await this.pool.query(
      `UPDATE motor_agent_sessions SET no_progress_touch_count=0, last_failure_signature=NULL
        WHERE id=? AND status='active'`,
      [sessionId],
    )
  }

  /**
   * Aproveita sessões DEV fechadas tardiamente como `failed` (ex.: bloqueio
   * 5441) quando o Console confirma que a sessão ainda está viva ou já
   * concluiu com `::DONE::` depois do fechamento.
   */
  private async reconcileLateCompletedSessions(): Promise<void> {
    let rows: RecoveryRow[]
    try {
      const [result] = await this.pool.query<RecoveryRow[]>(`
        SELECT mas.id AS session_id, s.tarefa_id, t.external_id AS task_external_id,
               mas.subtarefa_id, mas.session_key, mas.runtime_session_id,
               mas.agent_id, mas.model, s.provider AS subtask_provider, mas.purpose, ctx.last_run_id AS execution_id, s.status AS subtask_status,
               mas.last_activity_at,
               0 AS development_lease_alive,
               mas.completion_nudge_count, mas.completion_nudged_at, mas.budget_resume_count,
               mas.no_progress_touch_count, mas.last_failure_signature,
               (SELECT tr.id FROM test_runs tr
                 WHERE tr.tarefa_id = s.tarefa_id AND tr.subtarefa_id = s.id AND tr.phase = 'baseline'
                 ORDER BY tr.finished_at DESC, tr.id DESC LIMIT 1) AS baseline_run_id
          FROM motor_agent_sessions mas
          INNER JOIN subtarefas s ON s.id = mas.subtarefa_id
          INNER JOIN tarefas t ON t.id = s.tarefa_id
          LEFT JOIN tarefa_contextos_execucao ctx
            ON ctx.subtarefa_id = s.id AND ctx.sessao_chave = mas.session_key
           AND ctx.fase = mas.purpose
         WHERE mas.status = 'failed'
           AND mas.purpose IN ('development', 'baseline_fix')
           AND mas.close_reason IN ('development_budget_exhausted', 'development_completion_protocol_exhausted', 'development_session_failed')
           AND mas.closed_at >= DATE_SUB(NOW(), INTERVAL 2 HOUR)
           AND s.status IN ('pending', 'running')
           AND mas.runtime_session_id IS NOT NULL
           AND ctx.last_run_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM motor_agent_sessions mas2
              WHERE mas2.subtarefa_id = mas.subtarefa_id AND mas2.status = 'active'
           )
         ORDER BY mas.subtarefa_id, mas.closed_at DESC, mas.id DESC
      `)
      rows = Array.isArray(result) ? result : []
    } catch {
      return
    }
    const seen = new Set<number>()
    for (const row of rows) {
      if (!row || row.subtarefa_id == null || !row.runtime_session_id || !row.execution_id) continue
      const subtaskId = Number(row.subtarefa_id)
      const sessionId = Number(row.session_id)
      if (seen.has(subtaskId) || this.inFlight.has(sessionId)) continue
      if (this.consoleAdapter.isLocallyOwned(String(row.runtime_session_id))) continue
      seen.add(subtaskId)
      this.inFlight.add(sessionId)
      try {
        const taskId = String(row.task_external_id ?? row.tarefa_id)
        const session: AnalystSession = {
          sessionId: String(row.runtime_session_id),
          sessionKey: String(row.session_key),
          agentId: String(row.agent_id),
        }
        this.consoleAdapter.attachSession(session)
        let status: Awaited<ReturnType<AnalystConsole['getSessionStatus']>>
        try {
          status = await this.consoleApi.getSessionStatus(session)
        } catch {
          continue
        }
        if (status.isComplete && status.lastResponse && /::DONE::/i.test(status.lastResponse)) {
          if (row.subtask_status === 'pending') {
            const claimed = await this.repository.claimPendingExecutionForRecovery(subtaskId)
            if (!claimed) continue
            row.subtask_status = 'running'
          }
          const message: QueueMessage = createQueueMessage({
            type: 'SUBTASK_EXECUTION_REQUESTED',
            taskId,
            executionId: String(row.execution_id),
            payload: { subtaskId, recoveredSession: true },
          })
          if (row.purpose === 'baseline_fix') {
            const baselineConsumer = this.consumer as typeof this.consumer & { recoverBaselineFixSession?: (input: { message: QueueMessage; response: string }) => Promise<void> }
            if (!baselineConsumer.recoverBaselineFixSession) continue
            await baselineConsumer.recoverBaselineFixSession({ message, response: status.lastResponse })
          } else {
            await this.consumer.recoverCompletedSession({
              message,
              sessionId: session.sessionId,
              sessionKey: session.sessionKey,
              model: String(row.model),
              response: status.lastResponse,
              ...(row.baseline_run_id ? { baselineRunId: Number(row.baseline_run_id) } : {}),
            })
          }
          await this.pool.query(
            `UPDATE motor_agent_sessions
                SET status='completed', close_reason='development_late_done_recovered', closed_at=NOW(), last_activity_at=NOW()
              WHERE id=? AND status='failed'`,
            [sessionId],
          )
          await this.record(taskId, 'development_late_session_recovered', {
            sessionId, subtaskId, executionId: row.execution_id,
          })
        } else if (status.laneBusy === true) {
          await this.pool.query(
            `UPDATE motor_agent_sessions
                SET status='active', close_reason=NULL, closed_at=NULL, last_failure_signature=NULL, last_activity_at=NOW()
              WHERE id=? AND status='failed'`,
            [sessionId],
          )
          await this.pool.query(
            `UPDATE tarefa_contextos_execucao
                SET estado='open', closed_at=NULL, updated_at=NOW()
              WHERE subtarefa_id=? AND sessao_chave=? AND estado='closed'`,
            [subtaskId, row.session_key],
          )
          await this.record(taskId, 'development_late_session_reopened_alive', {
            sessionId, subtaskId, executionId: row.execution_id,
          })
        }
      } catch (error) {
        console.error(`[Motor v3] Falha ao aproveitar sessão DEV fechada ${sessionId}:`, this.errorMessage(error))
      } finally {
        this.inFlight.delete(sessionId)
      }
    }
  }

  private async requeue(row: RecoveryRow, taskId: string, reason: string): Promise<void> {
    await this.close(row, 'failed', reason.slice(0, 100))
    await this.repository.requeueInterruptedExecution(taskId, Number(row.subtarefa_id), String(row.execution_id), reason)
    await this.record(taskId, 'development_session_requeued', {
      sessionId: row.session_id, subtaskId: row.subtarefa_id, executionId: row.execution_id, reason,
    })
  }

  private async close(row: RecoveryRow, status: 'completed' | 'failed', reason: string): Promise<void> {
    await this.pool.query(
      `UPDATE motor_agent_sessions SET status=?, close_reason=?, closed_at=NOW(), last_activity_at=NOW()
        WHERE id=? AND status='active'`,
      [status, reason, row.session_id],
    )
    await this.pool.query(
      `UPDATE tarefa_contextos_execucao SET estado='closed', closed_at=NOW(), updated_at=NOW()
        WHERE subtarefa_id=? AND sessao_chave=? AND estado!='closed'`,
      [row.subtarefa_id, row.session_key],
    )
    // Incidente 2026-12-04: sessão fechada por falha/exaustão de protocolo
    // deixava o lease 'development' vivo-zumbi em motor_active_executions e
    // nenhum evento de liberação acordava os waiters de capacidade. Fecha
    // qualquer close (inclusive os canônicos, onde o DELETE é no-op) libera o
    // lease remanescente e reemite o wake, deduplicado por comando pendente.
    try {
      await this.repository.releaseDevelopmentLeaseAndWake(Number(row.subtarefa_id))
    } catch (error) {
      console.warn(
        `[Motor v3] Falha ao liberar lease de desenvolvimento no fechamento da sessão ${row.session_id}:`,
        this.errorMessage(error),
      )
    }
  }

  /**
   * Re-adota a lease DEV em `motor_active_executions` quando a subtarefa está
   * `running` sem lease viva, mas a sessão OpenClaw segue ativa com progresso
   * real (caso pós-swap blue-green / tarefa 1410, subtarefa 2515).
   * Não altera nada quando `development_lease_alive` já é verdadeiro.
   */
  private async readoptDevelopmentLease(row: RecoveryRow, taskId: string, reason: string): Promise<void> {
    if (row.subtask_status !== 'running' || Boolean(row.development_lease_alive)) return
    if (!row.execution_id || typeof this.repository.registerDevelopmentLease !== 'function') return
    await this.repository.registerDevelopmentLease({
      executionId: String(row.execution_id),
      taskDatabaseId: Number(row.tarefa_id),
      subtaskId: Number(row.subtarefa_id),
      ttlMs: this.leaseTtlMs,
      model: row.model ?? null,
      provider: row.subtask_provider ?? null,
    })
    await this.record(taskId, 'development_lease_readopted', {
      sessionId: row.session_id,
      subtaskId: row.subtarefa_id,
      executionId: row.execution_id,
      sessionKey: row.session_key,
      runtimeSessionId: row.runtime_session_id,
      model: row.model ?? null,
      provider: row.subtask_provider ?? null,
      reason,
    })
  }

  private async touch(sessionId: number): Promise<void> {
    await this.pool.query('UPDATE motor_agent_sessions SET last_activity_at=NOW() WHERE id=? AND status=\'active\'', [sessionId])
    const ttlSeconds = Math.max(1, Math.ceil(Number(process.env.MOTOR_DEVELOPMENT_LEASE_TTL_MS || 120000) / 1000))
    await this.pool.query(
      `UPDATE motor_active_executions e
          INNER JOIN motor_agent_sessions s ON s.subtarefa_id=e.subtarefa_id
         SET e.heartbeat_at=NOW(), e.expires_at=DATE_ADD(NOW(), INTERVAL ? SECOND)
       WHERE s.id=? AND s.status='active' AND e.phase='development'`,
      [ttlSeconds, sessionId],
    )
  }

  private async record(taskId: string, event: string, payload: Record<string, unknown>): Promise<void> {
    try { await this.config.taskEvents?.record(taskId, event, 'motor', payload) }
    catch (error) { console.warn(`[Motor v3] Falha ao registrar ${event}:`, this.errorMessage(error)) }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }
}
