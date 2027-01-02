import type { Pool, RowDataPacket } from 'mysql2/promise'
import { parseAnalystReply, type AnalysisOutcome } from '../analysis/AnalystReply.js'
import type { AnalystConsole, AnalystSession, ConsoleAnalystRunner } from '../analysis/ConsoleAnalystRunner.js'
import type { AnalysisExecutionLeaseRepository, TaskCoordinatorRepository, TaskSnapshot } from './TaskCoordinator.js'
import type { TaskEventSink } from './TaskEventRecorder.js'
import type { AnalysisRecoveryFailureSink } from './AnalysisFailureBlocker.js'
import type { MotorActivityGate } from '../queue/MotorActivityGate.js'
import { classifyFailureSignature, isBudgetFailureSignature } from '../shared/failureSignature.js'
import { isSessionTakeoverError } from '../shared/sessionTakeover.js'

interface RecoveryRow extends RowDataPacket {
  session_id: number; tarefa_id: number; task_external_id: string | null; session_key: string
  runtime_session_id: string | null; model: string; execution_order: number
  analysis_execution_id: string | null; analysis_attempt_id: string | null; model_attempt: number
  analysis_started_at: Date | string | null
}

/**
 * Linha retornada pela query de sessões órfãs sem claim.
 * Uma sessão é considerada órfã quando:
 * - status = 'active'
 * - E (analysis_started_at IS NULL OU analysis_execution_id divergente)
 * - E opened_at > 10 minutos atrás
 */
export interface OrphanSessionRow extends RowDataPacket {
  session_id: number
  tarefa_id: number
  task_external_id: string | null
  analysis_execution_id: string | null
}

export interface AnalysisSessionRecoveryConfig {
  publishTaskReady: (taskId: string, executionId: string, subtaskCount: number) => Promise<void>
  /**
   * Callback para disparar TASK_RESUME_REQUESTED quando uma sessão órfã é limpa
   * e a tarefa pode ser reanalisada (sem subtarefas, não bloqueada/pausada/terminal).
   */
  publishTaskResume?: (taskId: string, executionId: string) => Promise<void>
  taskEvents?: TaskEventSink
  /**
   * Bloqueio persistente da falha terminal de recuperação (incidente 1137):
   * sem ele, a tarefa ficava em limbo após `analysis_recovery_failed` — nem
   * analisada, nem bloqueada. Quando presente, `failRecovery` cria o bloqueio
   * `analysis_recovery_failed` (idempotente, com TASK_BLOCKED no monitor).
   */
  recoveryFailureBlocker?: AnalysisRecoveryFailureSink
  intervalMs?: number
  leaseTtlMs?: number
  /**
   * Gate de atividade do motor. Se presente, o reconciliador verifica isActive()
   * antes de iniciar cada ciclo; se motor.pausado (false), o ciclo é interrompido.
   */
  motorActivityGate?: MotorActivityGate
}

/**
 * Reconcilia análises interrompidas preservando a sessão do analista.
 * Nunca cria uma nova análise: primeiro consome um resultado já concluído;
 * caso não exista, pede continuidade na mesma session_key.
 */
export class AnalysisSessionRecoveryReconciler {
  private readonly inFlight = new Set<number>()
  private readonly lastObservedFingerprints = new Map<number, string>()
  private readonly wallResumeCounts = new Map<number, number>()
  /**
   * Takeovers auto-infligidos já vistos por sessão na lane de recuperação
   * (bloqueio 5490 / task 1499, 2027-01-01). O nudge de retomada só morre com
   * `EmbeddedAttemptSessionTakeoverError` quando o run ORIGINAL ainda estava
   * processando (`queued_behind_active_work`) e o describe não o expôs como
   * `hasActiveRun`: re-mensajar na hora reproduz o takeover e declarar falha
   * terminal queima a única tentativa. O ciclo seguinte do timer reavalia a
   * lane; o teto rígido impede loop eterno.
   */
  private readonly takeoverDefers = new Map<number, number>()
  private static readonly TAKEOVER_DEFER_LIMIT = 3
  /**
   * Sessões em que o reconciliador JÁ injetou o nudge de retomada (evento
   * `analysis_recovery_requested` emitido neste processo). Só para elas o
   * takeover reportado é auto-infligido e vira adiamento: um takeover
   * pré-existente (sem nudge nosso) mantém o contrato atual — bloqueio
   * terminal `recovery_session_failed` (incidente 1137 / bloqueio 5441).
   */
  private readonly recoveryNudgeSent = new Set<number>()
  /**
   * Sessões cuja impressão digital de atividade já foi observada ao menos uma
   * vez (bloqueio 5490, task 1499, 2027-01-01). O adiamento por
   * `fingerprint_progressed` exige DUAS leituras; sem esta porta, a PRIMEIRA
   * leitura de uma sessão que estava trabalhando (sessão 988: run original
   * processando há 25 min, `queueDepth=1 queued_behind_active_work`) não tinha
   * `previousFp` e o reconciliador injetava o nudge na hora — o Gateway
   * derrubava o run original com EmbeddedAttemptSessionTakeoverError e a única
   * tentativa de recuperação era queimada. Quando a sessão expõe atividade
   * (fingerprint), o primeiro ciclo só observa; o seguinte confirma se houve
   * progresso. Sessões sem atividade visível (o caso dos testes e das sessões
   * realmente paradas) seguem para o nudge na primeira leitura, como antes.
   */
  private readonly fingerprintObserved = new Set<number>()
  private timer: NodeJS.Timeout | null = null
  private readonly intervalMs: number
  private readonly leaseTtlMs: number
  private readonly leaseRepository?: AnalysisExecutionLeaseRepository
  private readonly motorActivityGate?: MotorActivityGate

  constructor(
    private readonly pool: Pool,
    private readonly repository: TaskCoordinatorRepository,
    private readonly runner: ConsoleAnalystRunner,
    private readonly consoleApi: AnalystConsole,
    private readonly config: AnalysisSessionRecoveryConfig,
  ) {
    this.intervalMs = config.intervalMs ?? 300_000
    this.leaseTtlMs = config.leaseTtlMs ?? 90_000
    this.leaseRepository = this.hasAnalysisLease(repository) ? repository : undefined
    this.motorActivityGate = config.motorActivityGate
  }

  start(): void {
    // `reconcile` já contém uma barreira de erro. A chamada explícita evita
    // que uma rejeição futura introduzida neste timer se transforme em uma
    // unhandled rejection e derrube o processo Node.
    this.timer = setInterval(() => void this.reconcile(), this.intervalMs)
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null }

  async reconcile(): Promise<void> {
    try {
      // Verificar se o motor está ativo antes de iniciar o ciclo
      if (this.motorActivityGate && !(await this.motorActivityGate.isActive())) {
        console.log('[Motor v3] Reconciliador de sessões de análise: motor pausado, ciclo ignorado')
        return
      }
      await this.reconcileOnce()
      await this.reconcileLateCompletedSessions()
    } catch (error) {
      // Falha de leitura/escrita do reconciliador é operacional; o próximo
      // intervalo deve poder tentar novamente sem parar o Motor.
      console.error('[Motor v3] Falha no ciclo de recuperação de sessões de análise:', this.errorMessage(error))
    }
  }

  private async reconcileOnce(): Promise<void> {
    const [rows] = await this.pool.query<RecoveryRow[]>(`
      SELECT s.id AS session_id, s.tarefa_id, t.external_id AS task_external_id,
             s.session_key, s.runtime_session_id, s.model, s.execution_order,
             s.analysis_execution_id, s.analysis_attempt_id, s.model_attempt,
             f.analysis_started_at
        FROM analyst_task_sessions s
        INNER JOIN tarefas t ON t.id = s.tarefa_id
        LEFT JOIN task_runtime_facts f ON f.tarefa_id = s.tarefa_id
        LEFT JOIN motor_active_executions e
          ON e.execution_id = s.analysis_execution_id AND e.expires_at > NOW()
       -- A sessão só pode ser retomada quando ainda detém o claim da tarefa.
       -- Uma tentativa posterior pode ter falhado, liberado/substituído o claim
       -- e tornado esta sessão histórica; nesse caso persistir seu resultado
       -- seria incorreto e violaria o fencing da análise.
       WHERE s.status = 'active'
         AND f.analysis_started_at IS NOT NULL
         AND f.analysis_execution_id = s.analysis_execution_id
         AND e.execution_id IS NULL
       ORDER BY s.tarefa_id ASC, s.opened_at DESC, s.id DESC
    `)
    const seenTasks = new Set<number>()
    for (const row of rows) {
      // Só a sessão mais recente de cada tarefa pode ser retomada. As antigas
      // pertencem a tentativas substituídas pelo retry anterior.
      if (seenTasks.has(Number(row.tarefa_id))) {
        try {
          await this.supersede(row)
        } catch (error) {
          // Uma sessão histórica não pode impedir a recuperação das demais.
          console.error(`[Motor v3] Falha ao superar sessão histórica ${row.session_id}:`, this.errorMessage(error))
        }
        continue
      }
      seenTasks.add(Number(row.tarefa_id))
      if (!row.analysis_execution_id || !row.runtime_session_id || this.inFlight.has(Number(row.session_id))) continue
      this.inFlight.add(Number(row.session_id))
      void this.recover(row)
        .catch(error => this.failRecovery(row, error))
        .catch(error => {
          // `failRecovery` é deliberadamente defensivo, mas esta última
          // barreira protege o processo caso seu contrato mude no futuro.
          console.error(`[Motor v3] Falha ao tratar erro da recuperação da sessão ${row.session_id}:`, this.errorMessage(error))
        })
        .finally(() => this.inFlight.delete(Number(row.session_id)))
    }

    // Segunda fase: limpar sessões órfãs sem claim (analysis_started_at IS NULL
    // ou execution_id divergente). Essas sessões ficaram em limbo após restart
    // do motor e precisam ser marcadas como failed para que a tarefa possa ser
    // reanalisada.
    await this.reconcileOrphanSessions()
  }

  /**
   * Detecta e limpa sessões de análise órfãs que não têm claim correspondente.
   * Uma sessão é considerada órfã quando:
   * - status = 'active'
   * - E (analysis_started_at IS NULL OU analysis_execution_id divergente do claim)
   * - E opened_at > 10 minutos atrás (margem para evitar race com análise em andamento)
   *
   * Para cada sessão órfã:
   * 1. Marca como status='failed' com close_reason='orphaned_by_restart'
   * 2. Registra evento 'analysis_session_orphaned'
   * 3. Se a tarefa não tem subtarefas e não está bloqueada/pausada/terminal,
   *    dispara TASK_RESUME_REQUESTED via publishTaskResume para reanálise
   */
  private async reconcileOrphanSessions(): Promise<void> {
    const [rows] = await this.pool.query<OrphanSessionRow[]>(`
      SELECT s.id AS session_id, s.tarefa_id, t.external_id AS task_external_id,
             s.analysis_execution_id
        FROM analyst_task_sessions s
        INNER JOIN tarefas t ON t.id = s.tarefa_id
        LEFT JOIN task_runtime_facts f ON f.tarefa_id = s.tarefa_id
       WHERE s.status = 'active'
         AND (f.analysis_started_at IS NULL OR f.analysis_execution_id != s.analysis_execution_id)
         AND s.opened_at < NOW() - INTERVAL 10 MINUTE
       ORDER BY s.tarefa_id ASC, s.opened_at ASC
    `)

    for (const row of rows) {
      const taskId = String(row.task_external_id ?? row.tarefa_id)
      const executionId = row.analysis_execution_id ? String(row.analysis_execution_id) : `orphan-${row.session_id}`

      try {
        // 1. Marcar sessão como failed
        await this.pool.query(
          `UPDATE analyst_task_sessions
              SET status='failed', close_reason='orphaned_by_restart', closed_at=NOW(), last_activity_at=NOW()
            WHERE id=? AND status='active'`,
          [row.session_id],
        )

        // 2. Registrar evento de sessão órfã
        await this.record(taskId, 'analysis_session_orphaned', {
          sessionId: row.session_id,
          tarefaId: row.tarefa_id,
          executionId: row.analysis_execution_id,
          closeReason: 'orphaned_by_restart',
        })

        // 3. Verificar se a tarefa pode ser reanalisada
        const task = await this.repository.getTask(taskId)
        if (!task) continue

        // Não disparar reanálise se:
        // - tarefa tem subtarefas (já está em execução)
        // - tarefa está terminal (completed/failed/cancelled)
        // - tarefa está pausada
        // - tarefa está bloqueada (terminal status derivado)
        if (task.subtaskCount > 0 || task.terminal || task.paused) continue

        // Disparar TASK_RESUME_REQUESTED para reanálise
        if (this.config.publishTaskResume) {
          await this.config.publishTaskResume(taskId, executionId)
          await this.record(taskId, 'analysis_orphan_resume_requested', {
            sessionId: row.session_id,
            executionId,
          })
        }
      } catch (error) {
        // Falha no tratamento de uma sessão órfã não deve impedir as demais
        console.error(`[Motor v3] Falha ao limpar sessão órfã ${row.session_id} para task=${taskId}:`, this.errorMessage(error))
      }
    }
  }

  private async recover(row: RecoveryRow): Promise<void> {
    const taskId = String(row.task_external_id ?? row.tarefa_id)
    const task = await this.repository.getTask(taskId)
    if (!task || task.terminal || task.paused || task.subtaskCount > 0) return
    const executionId = String(row.analysis_execution_id)
    let heartbeat: NodeJS.Timeout | undefined
    try {
      if (this.leaseRepository) {
        await this.leaseRepository.acquireAnalysisLease(taskId, executionId, this.leaseTtlMs)
        heartbeat = this.armLeaseHeartbeat(executionId)
      }
      const session: AnalystSession = { sessionId: String(row.runtime_session_id), sessionKey: String(row.session_key), agentId: task.agentId }
      const status = await this.consoleApi.getSessionStatus(session)
      if (status.isComplete && status.lastResponse) {
        try {
          await this.complete(row, task, parseAnalystReply(status.lastResponse))
          return
        } catch (error) {
          // A sessão terminou mas a resposta não é um plano válido; a correção
          // ocorre na própria sessão abaixo, com o contrato atual.
          console.warn(`[Motor v3] Resultado recuperado inválido da sessão ${row.session_id}:`, this.errorMessage(error))
        }
      }
      // Incidente 1137 (2026-11-27): lane ocupada = run ainda em execução na
      // sessão. Enviar mensagem de retomada nesse momento provoca
      // EmbeddedAttemptSessionTakeoverError em agente congestionado e mata a
      // recuperação. O ciclo é adiado sem fechar a sessão, sem liberar o claim
      // e sem registrar analysis_recovery_failed (tentativa não queimada); o
      // backoff é o próprio timer do reconciliador
      // (MOTOR_ANALYSIS_RECOVERY_INTERVAL_MS), que reavaliará a lane no próximo
      // ciclo. A falha reportada junto com lane ocupada pode ser obsoleta do
      // run anterior: por isso o adiamento também precede o tratamento de
      // `isFailed`.
      if (status.laneBusy === true) {
        await this.record(taskId, 'analysis_recovery_deferred_lane_busy', {
          sessionId: row.session_id,
          executionId: row.analysis_execution_id,
          reason: 'console_run_active',
        })
        return
      }
      const currentFp = typeof status.activity?.fingerprint === 'string' && status.activity.fingerprint.length > 0
        ? status.activity.fingerprint
        : undefined
      const previousFp = this.lastObservedFingerprints.get(Number(row.session_id))
      if (currentFp !== undefined) this.lastObservedFingerprints.set(Number(row.session_id), currentFp)
      if (!status.isComplete && !status.isFailed && currentFp !== undefined && previousFp !== undefined && currentFp !== previousFp) {
        await this.record(taskId, 'analysis_recovery_deferred_active_progress', {
          sessionId: row.session_id,
          executionId: row.analysis_execution_id,
          reason: 'fingerprint_progressed',
        })
        return
      }
      // Primeira leitura de uma sessão COM atividade visível: ainda não há
      // como afirmar que a lane está livre (bloqueio 5490). Observa e deixa o
      // próximo ciclo decidir; sessões sem atividade nenhuma não passam por
      // aqui e mantêm o nudge imediato.
      if (!status.isComplete && !status.isFailed && currentFp !== undefined && !this.fingerprintObserved.has(Number(row.session_id))) {
        this.fingerprintObserved.add(Number(row.session_id))
        await this.record(taskId, 'analysis_recovery_deferred_lane_busy', {
          sessionId: row.session_id,
          executionId: row.analysis_execution_id,
          reason: 'awaiting_liveness_evidence',
        })
        return
      }
      if (status.isFailed) {
        const failedSignature = classifyFailureSignature({ text: status.error })
        const resumes = this.wallResumeCounts.get(Number(row.session_id)) ?? 0
        // bloqueio 5490 (task 1499): takeover na lane de recuperação é parede
        // auto-infligida — a mensagem de retomada caiu em sessão cujo run
        // original ainda processava. Adiar (sem fechar sessão, sem liberar
        // claim, sem queimar tentativa) e deixar o timer reavaliar; só depois
        // do teto a falha vira terminal.
        const takeoverDefers = this.takeoverDefers.get(Number(row.session_id)) ?? 0
        // Só o takeover AUTO-INFLIGIDO (posterior ao nudge que nós mesmos
        // enviamos nesta sessão) é adiado: takeover pré-existente, sem nudge
        // nosso, mantém o contrato do incidente 1137 (bloqueio terminal
        // `recovery_session_failed`).
        const selfInflicted = this.recoveryNudgeSent.has(Number(row.session_id))
        if (selfInflicted && isSessionTakeoverError(status.error) && takeoverDefers < AnalysisSessionRecoveryReconciler.TAKEOVER_DEFER_LIMIT) {
          this.takeoverDefers.set(Number(row.session_id), takeoverDefers + 1)
          await this.record(taskId, 'analysis_recovery_deferred_lane_busy', {
            sessionId: row.session_id,
            executionId: row.analysis_execution_id,
            reason: 'takeover_self_inflicted',
            attempt: takeoverDefers + 1,
          })
          return
        }
        // task-p2-1439: takeover agora é parede no classificador compartilhado, mas
        // na LANE DE RECUPERAÇÃO o incidente 1137 mantém a semântica própria: um
        // takeover reportado pelo Console sem laneBusy é a morte da sessão de
        // recuperação — re-mensajar aqui reproduz o loop do incidente. Vai direto
        // para o bloqueio honesto terminal (recovery_session_failed). A auditoria
        // ampla dos consumidores do sinal fica na subtarefa 3 (desvio 6).
        const classicWall = isBudgetFailureSignature(failedSignature)
          && failedSignature !== 'run_interrupted_with_partial_output'
        if (classicWall && resumes < 2) {
          this.wallResumeCounts.set(Number(row.session_id), resumes + 1)
          await this.record(taskId, 'analysis_recovery_budget_resume', {
            sessionId: row.session_id,
            executionId: row.analysis_execution_id,
            signature: failedSignature,
            attempt: resumes + 1,
          })
        } else {
          await this.failRecovery(row, new Error(status.error ?? 'Console informou falha'), 'recovery_session_failed')
          return
        }
      }
      await this.record(taskId, 'analysis_recovery_requested', { sessionId: row.session_id, executionId: row.analysis_execution_id })
      this.recoveryNudgeSent.add(Number(row.session_id))
      const outcome = await this.runner.resume(task, executionId, session, {
        taskId, executionId, analysisAttemptId: String(row.analysis_attempt_id ?? `recovery-${row.session_id}`), modelAttempt: Number(row.model_attempt || 1), model: String(row.model), phase: 'recovery',
      })
      await this.complete(row, task, outcome)
    } finally {
      if (heartbeat) clearInterval(heartbeat)
      if (this.leaseRepository) {
        await this.leaseRepository.releaseAnalysisLease(executionId).catch(error => {
          console.warn(`[Motor v3] Falha ao remover lease da recuperação ${row.session_id}:`, this.errorMessage(error))
        })
      }
    }
  }

  private async complete(row: RecoveryRow, task: TaskSnapshot, outcome: AnalysisOutcome): Promise<void> {
    const executionId = String(row.analysis_execution_id)
    // task-p2-1403/2517 — mesma flag por projeto do caminho canônico (leitura única
    // por análise aqui no start da conclusão, sem cache). false/null ⇒ materialização
    // direta na persistAnalysis (comportamento pré-funcionalidade) e nenhuma
    // materialização condicionada. Método ausente (fakes) ⇒ fluxo vigente da feat.
    let planReviewOff = false
    if (outcome.kind === 'plan' && typeof this.repository.getPlanReviewEnabled === 'function') {
      try {
        const flag = task.projectSlug ? await this.repository.getPlanReviewEnabled(task.projectSlug) : undefined
        planReviewOff = flag === false || flag === null
      } catch (error) {
        console.warn(`[Motor v3] Falha ao ler plan_review_enabled na recuperação ${row.session_id}:`, this.errorMessage(error))
      }
    }
    if (planReviewOff) {
      await this.repository.persistAnalysis(task.taskId, executionId, outcome, { planReviewEnabled: false })
    } else {
      await this.repository.persistAnalysis(task.taskId, executionId, outcome)
    }
    await this.repository.releaseAnalysisClaim(task.taskId, executionId)
    if (outcome.kind === 'questions') {
      // A sessão fica aberta aguardando a resposta do usuário; o checkpoint
      // persistido pelo persistAnalysis permite a retomada incremental na
      // mesma sessão (task-p2-1040).
      await this.pool.query(`UPDATE analyst_task_sessions SET status='awaiting_clarification', close_reason=NULL, closed_at=NULL, last_activity_at=NOW() WHERE id=? AND status='active'`, [row.session_id])
    } else {
      await this.pool.query(`UPDATE analyst_task_sessions SET status='completed', close_reason='analysis_recovered', closed_at=NOW(), last_activity_at=NOW() WHERE id=? AND status='active'`, [row.session_id])
    }
    if (outcome.kind === 'plan') {
      // task-p2-1400/2488 — a recuperação de análise NÃO abre revisão de plano
      // (escopo da subtarefa 5): reaproveita o outcome persistido chamando a
      // materialização condicionada SEM registration — o parecer já gravado na
      // linha (se existir, ex.: crash entre revisão e materialização) é a fonte
      // da verdade; draft sem parecer fica pendente ('no_verdict') e NÃO
      // anuncia ready (subtarefas ainda não existem). A conclusão pertence ao
      // caminho canônico: reentrega da mensagem de análise com o MESMO
      // executionId (TaskCoordinator — que pula revisão se o parecer já foi
      // gravado) ou uma nova análise. Nunca se abre segunda revisão aqui.
      let materialization: { status: string; subtaskCount?: number } | null = null
      try {
        // task-p2-1403/2517 — flag desligada: as subtarefas já nasceram da persistAnalysis
        // (caminho pré-funcionalidade); chamar a condicionada seria query extra sem efeito.
        materialization = planReviewOff
          ? null
          : (await this.repository.materializeDraftForExecution?.(task.taskId, executionId, null)) ?? null
      } catch (error) {
        console.warn(`[Motor v3] Materialização condicionada falhou na recuperação ${row.session_id}:`, this.errorMessage(error))
      }
      const materialized = materialization != null
        && (materialization.status === 'materialized' || materialization.status === 'already_materialized')
      await this.record(task.taskId, 'analysis_recovered_completed', {
        sessionId: row.session_id, executionId, subtaskCount: outcome.subtasks.length,
        planMaterializado: planReviewOff ? true : materialized,
        materializationStatus: planReviewOff ? 'direct_flag_off' : (materialization?.status ?? 'unavailable'),
      })
      if (materialized) {
        await this.config.publishTaskReady(task.taskId, executionId, materialization?.subtaskCount ?? outcome.subtasks.length)
      } else if (planReviewOff) {
        // Flag desligada (migration 0161): materialização direta já ocorreu na
        // persistAnalysis — anunciar ready com a contagem do plano do analista,
        // exatamente como o comportamento pré-funcionalidade desta subtarefa.
        await this.config.publishTaskReady(task.taskId, executionId, outcome.subtasks.length)
        return
      } else {
        // Janela draft→materialização: sem parecer persistido não há o que
        // materializar condicionalmente — registrar a pendência e disparar o
        // caminho canônico (replay com o MESMO executionId) para evitar que o
        // draft fique órfão. O TaskCoordinator pula a revisão se houver parecer
        // e revisa o rascunho se ainda não houver. Nunca anunciar ready aqui
        // sem subtarefas materializadas.
        const status = materialization?.status ?? 'unavailable'
        await this.record(task.taskId, 'plan_materialization_pending_recovery', {
          sessionId: row.session_id, executionId,
          status,
          note: 'draft sem parecer persistido — replay automático enfileirado para o caminho canônico (plano-review-3/2651)',
        })
        if (this.config.publishTaskResume) {
          try {
            await this.config.publishTaskResume(task.taskId, executionId)
            await this.record(task.taskId, 'plan_materialization_replay_enqueued', {
              sessionId: row.session_id, executionId, status,
            })
          } catch (error) {
            const message = this.errorMessage(error)
            console.warn(`[Motor v3] Falha ao enfileirar replay de revisão pós-recuperação ${row.session_id}:`, message)
            await this.record(task.taskId, 'plan_materialization_replay_failed', {
              sessionId: row.session_id, executionId, status, error: message,
            })
          }
        }
      }
    } else if (outcome.kind === 'questions') {
      await this.record(task.taskId, 'analysis_recovered_clarification', { sessionId: row.session_id, executionId, questionCount: outcome.questions.length })
    } else {
      await this.record(task.taskId, 'verification_recovered_completed', { sessionId: row.session_id, executionId, verdict: outcome.verdict })
    }
  }

  /**
   * Aproveita sessões de análise fechadas tardiamente como `failed` quando o
   * Console confirma resposta válida concluída ou run ainda ativo.
   */
  private async reconcileLateCompletedSessions(): Promise<void> {
    let rows: RecoveryRow[]
    try {
      const [result] = await this.pool.query<RecoveryRow[]>(`
        SELECT s.id AS session_id, s.tarefa_id, t.external_id AS task_external_id,
               s.session_key, s.runtime_session_id, s.model, s.execution_order,
               s.analysis_execution_id, s.analysis_attempt_id, s.model_attempt,
               f.analysis_started_at
          FROM analyst_task_sessions s
          INNER JOIN tarefas t ON t.id = s.tarefa_id
          LEFT JOIN task_runtime_facts f ON f.tarefa_id = s.tarefa_id
         WHERE s.status = 'failed'
           AND s.closed_at >= DATE_SUB(NOW(), INTERVAL 2 HOUR)
           AND s.runtime_session_id IS NOT NULL
           AND s.analysis_execution_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM analyst_task_sessions s2
              WHERE s2.tarefa_id = s.tarefa_id AND s2.status = 'active'
           )
         ORDER BY s.tarefa_id ASC, s.closed_at DESC, s.id DESC
      `)
      rows = Array.isArray(result) ? result : []
    } catch {
      return
    }
    const seenTasks = new Set<number>()
    for (const row of rows) {
      if (!row || row.tarefa_id == null || !row.runtime_session_id || !row.analysis_execution_id) continue
      const numericTaskId = Number(row.tarefa_id)
      const sessionId = Number(row.session_id)
      if (seenTasks.has(numericTaskId) || this.inFlight.has(sessionId)) continue
      seenTasks.add(numericTaskId)
      this.inFlight.add(sessionId)
      try {
        const taskId = String(row.task_external_id ?? row.tarefa_id)
        const task = await this.repository.getTask(taskId)
        if (!task || task.terminal || task.paused || task.subtaskCount > 0) continue
        const session: AnalystSession = {
          sessionId: String(row.runtime_session_id),
          sessionKey: String(row.session_key),
          agentId: task.agentId,
        }
        let status: Awaited<ReturnType<AnalystConsole['getSessionStatus']>>
        try {
          status = await this.consoleApi.getSessionStatus(session)
        } catch {
          continue
        }
        if (status.isComplete && status.lastResponse) {
          let outcome: AnalysisOutcome
          try {
            outcome = parseAnalystReply(status.lastResponse)
          } catch {
            continue
          }
          await this.pool.query(
            `UPDATE analyst_task_sessions SET status='active', close_reason=NULL, closed_at=NULL, last_activity_at=NOW() WHERE id=? AND status='failed'`,
            [sessionId],
          )
          await this.complete(row, task, outcome)
          await this.pool.query(
            `UPDATE analyst_task_sessions SET close_reason='analysis_late_done_recovered' WHERE id=? AND status='completed'`,
            [sessionId],
          )
          await this.record(task.taskId, 'analysis_late_session_recovered', {
            sessionId,
            executionId: row.analysis_execution_id,
          })
        } else if (status.laneBusy === true) {
          await this.pool.query(
            `UPDATE analyst_task_sessions SET status='active', close_reason=NULL, closed_at=NULL, last_activity_at=NOW() WHERE id=? AND status='failed'`,
            [sessionId],
          )
          await this.record(task.taskId, 'analysis_late_session_reopened_alive', {
            sessionId,
            executionId: row.analysis_execution_id,
          })
        }
      } catch (error) {
        console.error(`[Motor v3] Falha ao aproveitar sessão de análise fechada ${sessionId}:`, this.errorMessage(error))
      } finally {
        this.inFlight.delete(sessionId)
      }
    }
  }

  private async supersede(row: RecoveryRow): Promise<void> {
    await this.pool.query(`UPDATE analyst_task_sessions SET status='superseded', close_reason='superseded_by_newer_recovery_session', closed_at=NOW(), last_activity_at=NOW() WHERE id=? AND status='active'`, [row.session_id])
  }

  /**
   * Fecha somente a sessão que falhou e libera o claim com fencing pelo
   * executionId. Não reenfileira a tarefa: ela fica disponível para uma nova
   * ação explícita do usuário, nunca para retry automático do reconciliador.
   */
  private async failRecovery(row: RecoveryRow, error: unknown, closeReason = 'analysis_recovery_failed'): Promise<void> {
    const taskId = String(row.task_external_id ?? row.tarefa_id)
    const message = this.errorMessage(error)
    console.error(`[Motor v3] Recuperação da sessão ${row.session_id} falhou para task=${taskId}:`, message)

    try {
      await this.pool.query(
        `UPDATE analyst_task_sessions
            SET status='failed', close_reason=?, closed_at=NOW(), last_activity_at=NOW()
          WHERE id=? AND status='active'`,
        [closeReason, row.session_id],
      )
    } catch (closeError) {
      console.error(`[Motor v3] Falha ao fechar sessão de recuperação ${row.session_id}:`, this.errorMessage(closeError))
    }

    if (row.analysis_execution_id) {
      try {
        // O UPDATE do repositório exige o mesmo executionId; portanto uma
        // tentativa mais nova jamais perde seu claim por causa desta falha.
        await this.repository.releaseAnalysisClaim(taskId, String(row.analysis_execution_id))
      } catch (releaseError) {
        console.error(`[Motor v3] Falha ao liberar claim da recuperação ${row.session_id}:`, this.errorMessage(releaseError))
      }
    }

    await this.record(taskId, 'analysis_recovery_failed', {
      sessionId: row.session_id,
      executionId: row.analysis_execution_id,
      closeReason,
      error: message.slice(0, 1800),
    })

    // Incidente 1137 (2026-11-27): a falha terminal de recuperação precisa
    // virar bloqueio visível/resolúvel (estação Atenção) em vez de limbo.
    // O evento acima é registrado independentemente; a criação do bloqueio é
    // defensiva — falhar aqui não pode derrubar o ciclo do reconciliador.
    if (this.config.recoveryFailureBlocker) {
      try {
        await this.config.recoveryFailureBlocker.blockForAnalysisRecoveryFailure(taskId, {
          sessionId: row.session_id,
          executionId: row.analysis_execution_id ?? null,
          closeReason,
          error: message,
        })
      } catch (blockError) {
        console.error(`[Motor v3] Falha ao criar bloqueio de recovery_failed para task=${taskId}:`, this.errorMessage(blockError))
      }
    }
  }

  private async record(taskId: string, event: string, payload: Record<string, unknown>): Promise<void> {
    try { await this.config.taskEvents?.record(taskId, event, 'motor', payload) }
    catch (error) { console.warn(`[Motor v3] Falha ao registrar ${event}:`, error instanceof Error ? error.message : String(error)) }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  private armLeaseHeartbeat(executionId: string): NodeJS.Timeout {
    const intervalMs = Math.max(1_000, Math.min(30_000, Math.floor(this.leaseTtlMs / 3)))
    const heartbeat = setInterval(() => {
      void this.leaseRepository?.heartbeatAnalysisLease(executionId, this.leaseTtlMs).catch(error => {
        console.warn(`[Motor v3] Falha ao renovar lease da recuperação ${executionId}:`, this.errorMessage(error))
      })
    }, intervalMs)
    heartbeat.unref?.()
    return heartbeat
  }

  private hasAnalysisLease(repository: TaskCoordinatorRepository): repository is TaskCoordinatorRepository & AnalysisExecutionLeaseRepository {
    return typeof (repository as Partial<AnalysisExecutionLeaseRepository>).acquireAnalysisLease === 'function'
      && typeof (repository as Partial<AnalysisExecutionLeaseRepository>).heartbeatAnalysisLease === 'function'
      && typeof (repository as Partial<AnalysisExecutionLeaseRepository>).releaseAnalysisLease === 'function'
  }
}
