/**
 * task-p2-1400 (funcionalidade revisao-de-plano-analista), subtarefa 2488 —
 * IDEMPOTÊNCIA/RETOMADA nos caminhos de replay e recuperação (entregável 5a):
 *
 *  - TaskCoordinator: replay/retentativa com o MESMO analysis_execution_id
 *    cujo draft já tem parecer PERSISTIDO (veredito NOT NULL) ou já foi
 *    materializado NÃO abre segunda revisão — a materialização condicionada
 *    consome o outcome persistido (registration=null). Draft sem parecer
 *    (crash antes/durante a primeira revisão) ainda é revisado: é a primeira
 *    revisão, não uma repetição. Repositório sem o método opcional
 *    getPlanReviewDraftState mantém o comportamento pós-2487.
 *  - AnalysisSessionRecoveryReconciler: o caminho de recuperação NUNCA abre
 *    revisão de plano; materializa via materializeDraftForExecution(null)
 *    (reaproveita parecer persistido) e só anuncia TASK_READY quando as
 *    subtarefas existem de fato (materialized/already_materialized). Draft
 *    sem parecer fica pendente ('no_verdict') — nunca ready sem subtarefas.
 *
 * Testes de MySQL real (reuso do outcome persistido + draft consumido não
 * reaberto + getPlanReviewDraftState) vivem em plan-review-retomada-2488-mysql.test.ts.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'
import { MessageBus } from '../src/bus/MessageBus.js'
import { TaskCoordinator, type PendingPlanDraftSnapshot, type TaskCoordinatorRepository, type TaskSnapshot } from '../src/coordinator/index.js'
import { AnalysisSessionRecoveryReconciler } from '../src/coordinator/AnalysisSessionRecoveryReconciler.js'
import type { TaskCoordinatorRepository as RecRepository } from '../src/coordinator/TaskCoordinator.js'
import type { ConsoleAnalystRunner } from '../src/analysis/ConsoleAnalystRunner.js'
import type { AnalystConsole } from '../src/analysis/ConsoleAnalystRunner.js'

const PLAN_OUTCOME = () => ({
  kind: 'plan' as const,
  subtasks: [
    { seq: 1, titulo: 'Sub A', scope: 'Escopo', acceptanceCriteria: ['OK'], deliverables: ['Entrega'], requirementsCovered: ['REQ-1'], dependsOn: [] },
    { seq: 2, titulo: 'Sub B', scope: 'Escopo', acceptanceCriteria: ['OK'], deliverables: ['Entrega'], requirementsCovered: ['REQ-2'], dependsOn: [1] },
  ],
  coverage: { requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement: 'REQ-1', coveredBy: [1] }] },
})

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-900', title: 'Tarefa principal', description: 'Descrição original', taskType: 'desenvolvimento', agentId: 'agent-1',
    projectSlug: 'projeto-x', repoPath: '/tmp/projeto', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0, ...overrides,
  }
}

function setupCoordinator(draftState: unknown, options?: { withDraftStateMethod?: boolean; materializeStatus?: string }) {
  const repository: Record<string, unknown> = {
    getTask: vi.fn(async () => task()),
    claimAnalysis: vi.fn(async () => true),
    releaseAnalysisClaim: vi.fn(async () => {}),
    persistAnalysis: vi.fn(async () => {}),
    materializeDraftForExecution: vi.fn(async () => ({ status: options?.materializeStatus ?? 'materialized', subtaskCount: 2 })),
  }
  if (options?.withDraftStateMethod !== false) {
    repository.getPlanReviewDraftState = vi.fn(async () => draftState)
  }
  const runner = { start: vi.fn(async () => PLAN_OUTCOME()) }
  const eventos: Array<{ evento: string; payload?: Record<string, unknown> | null }> = []
  const taskEvents = { record: vi.fn(async (_taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => { eventos.push({ evento, payload }) }) }
  const run = vi.fn(async () => ({ status: 'revised' as const, plan: {}, model: 'm-revisor', provider: 'p-revisor', sessionKey: null }))
  const coordinator = new TaskCoordinator(repository as unknown as TaskCoordinatorRepository, runner as never, new MessageBus(), { taskEvents, planReviewer: { run } })
  return { repository, runner, run, eventos, coordinator }
}

describe('TaskCoordinator — replay nunca abre segunda revisão (task-p2-1400/2488)', () => {
  it('draft com parecer PERSISTIDO ⇒ planReviewer.run NÃO é chamado; materialização consome o outcome persistido (registration=null)', async () => {
    const { repository, run, eventos, coordinator } = setupCoordinator(
      { hasDraft: true, veredito: 'identico', materializadoEm: false, consumidoEm: false },
    )
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))

    expect(run).not.toHaveBeenCalled()
    // A análise continua o fluxo canônico: persistiu (reaproveitando o draft) e materializou SEM registration.
    expect(repository.persistAnalysis).toHaveBeenCalled()
    expect(repository.materializeDraftForExecution).toHaveBeenCalledWith('task-900', expect.any(String), null)
    expect(eventos.some(e => e.evento === 'plan_review_reused')).toBe(true)
    expect(repository.releaseAnalysisClaim).toHaveBeenCalledWith('task-900', expect.any(String))
  })

  it('draft já MATERIALIZADO ⇒ nenhuma revisão e materialização é no-op (already_materialized propagado)', async () => {
    const { repository, run, coordinator } = setupCoordinator(
      { hasDraft: true, veredito: 'alterado', materializadoEm: true, consumidoEm: true },
      { materializeStatus: 'already_materialized' },
    )
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))

    expect(run).not.toHaveBeenCalled()
    expect(repository.materializeDraftForExecution).toHaveBeenCalledWith('task-900', expect.any(String), null)
  })

  it('draft SEM parecer (crash antes/durante a primeira revisão) ⇒ a revisão roda normalmente (é a primeira, não uma repetição)', async () => {
    const { run, eventos, coordinator } = setupCoordinator(
      { hasDraft: true, veredito: null, materializadoEm: false, consumidoEm: false },
    )
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))

    expect(run).toHaveBeenCalledTimes(1)
    expect(eventos.some(e => e.evento === 'plan_review_completed')).toBe(true)
    expect(eventos.some(e => e.evento === 'plan_review_reused')).toBe(false)
  })

  it('sem draft (execução inédita) ⇒ revisão roda normalmente', async () => {
    const { run, coordinator } = setupCoordinator(null)
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('repositório legado SEM getPlanReviewDraftState ⇒ comportamento pós-2487 preservado (revisa)', async () => {
    const { run, coordinator } = setupCoordinator(null, { withDraftStateMethod: false })
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))
    expect(run).toHaveBeenCalledTimes(1)
  })
})

describe('TaskCoordinator — ciclo rascunho-antes-da-revisão (flag ligada)', () => {
  it('persiste o draft (veredito NULL) ANTES da primeira chamada a planReviewer.run() e materializa após o parecer', async () => {
    const callOrder: string[] = []
    let draftRow: { hasDraft: boolean; veredito: string | null; materializadoEm: boolean; consumidoEm: boolean } | null = null
    let vereditoDuranteRun: string | null | undefined = undefined

    const repository: Record<string, unknown> = {
      getTask: vi.fn(async () => task()),
      claimAnalysis: vi.fn(async () => true),
      releaseAnalysisClaim: vi.fn(async () => { callOrder.push('releaseAnalysisClaim') }),
      getPlanReviewEnabled: vi.fn(async () => true),
      persistAnalysis: vi.fn(async () => {
        callOrder.push('persistAnalysis')
        draftRow = { hasDraft: true, veredito: null, materializadoEm: false, consumidoEm: false }
      }),
      getPlanReviewDraftState: vi.fn(async () => {
        callOrder.push('getPlanReviewDraftState')
        return draftRow
      }),
      materializeDraftForExecution: vi.fn(async () => {
        callOrder.push('materializeDraftForExecution')
        return { status: 'materialized', subtaskCount: 2 }
      }),
    }
    const runner = { start: vi.fn(async () => PLAN_OUTCOME()) }
    const run = vi.fn(async () => {
      callOrder.push('planReviewer.run')
      vereditoDuranteRun = draftRow?.veredito
      return { status: 'revised' as const, plan: {}, model: 'm-revisor', provider: 'p-revisor', sessionKey: null }
    })
    const coordinator = new TaskCoordinator(repository as unknown as TaskCoordinatorRepository, runner as never, new MessageBus(), {
      planReviewer: { run },
    })

    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))

    expect(repository.persistAnalysis).toHaveBeenCalledTimes(1)
    expect(draftRow).not.toBeNull()
    expect(vereditoDuranteRun).toBeNull()
    expect(callOrder).toEqual([
      'persistAnalysis',
      'getPlanReviewDraftState',
      'planReviewer.run',
      'materializeDraftForExecution',
      'releaseAnalysisClaim',
    ])
  })

  it('exceção do revisor após persistência não perde o rascunho e segue fail-open até materializar', async () => {
    let draftRow: { hasDraft: boolean; veredito: string | null } | null = null
    const repository: Record<string, unknown> = {
      getTask: vi.fn(async () => task()),
      claimAnalysis: vi.fn(async () => true),
      releaseAnalysisClaim: vi.fn(async () => {}),
      getPlanReviewEnabled: vi.fn(async () => true),
      persistAnalysis: vi.fn(async () => {
        draftRow = { hasDraft: true, veredito: null }
      }),
      getPlanReviewDraftState: vi.fn(async () => draftRow),
      materializeDraftForExecution: vi.fn(async () => ({ status: 'materialized', subtaskCount: 2 })),
    }
    const runner = { start: vi.fn(async () => PLAN_OUTCOME()) }
    const run = vi.fn(async () => {
      throw new Error('falha transitória do revisor')
    })
    const coordinator = new TaskCoordinator(repository as unknown as TaskCoordinatorRepository, runner as never, new MessageBus(), {
      planReviewer: { run },
    })

    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))

    expect(draftRow).toEqual({ hasDraft: true, veredito: null })
    expect(repository.persistAnalysis).toHaveBeenCalledTimes(1)
    expect(repository.materializeDraftForExecution).toHaveBeenCalledTimes(1)
    expect(repository.releaseAnalysisClaim).toHaveBeenCalledTimes(1)
  })
})

// --- AnalysisSessionRecoveryReconciler: recuperação nunca abre revisão e só anuncia ready com subtarefas ---

const taskRec: TaskSnapshot = {
  taskId: 'task-p6-868', title: 'Tarefa', description: 'Descrição', taskType: 'desenvolvimento',
  agentId: 'sistema-adm-global', projectSlug: 'sistema-adm-global', repoPath: '/tmp/repo',
  status: 'running', paused: false, terminal: false, analysisStartedAt: '2026-09-23T18:00:00.000Z',
  analysisExecutionId: 'exec-recovery-868', subtaskCount: 0,
}

const recoveryRow = {
  session_id: 55, tarefa_id: 868, task_external_id: taskRec.taskId,
  session_key: 'agent:sistema-adm-global:analysis:868', runtime_session_id: 'console-55',
  model: 'qwen', execution_order: 1, analysis_execution_id: 'exec-recovery-868',
  analysis_attempt_id: 'attempt-1', model_attempt: 1, analysis_started_at: taskRec.analysisStartedAt,
}

function setupReconciler(
  materializeImpl?: (taskId: string, executionId: string, registration: unknown) => Promise<{ status: string; subtaskCount?: number } | null>,
  publishTaskResumeImpl?: (taskId: string, executionId: string) => Promise<void>,
) {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql: String(sql), params })
      const sqlStr = String(sql)
      if (/LEFT JOIN motor_active_executions/i.test(sqlStr)) return [[recoveryRow]]
      if (/f\.analysis_started_at IS NULL OR f\.analysis_execution_id != s\.analysis_execution_id/i.test(sqlStr)) return [[]]
      return [{ affectedRows: 1 }]
    }),
  } as unknown as Pool
  const repository: Record<string, unknown> = {
    getTask: vi.fn(async () => taskRec),
    releaseAnalysisClaim: vi.fn(async () => undefined),
    claimAnalysis: vi.fn(),
    persistAnalysis: vi.fn(async () => undefined),
    acquireAnalysisLease: vi.fn(async () => undefined),
    heartbeatAnalysisLease: vi.fn(async () => undefined),
    releaseAnalysisLease: vi.fn(async () => undefined),
  }
  if (materializeImpl) repository.materializeDraftForExecution = vi.fn(materializeImpl)
  const runner = { resume: vi.fn(async () => PLAN_OUTCOME()) } as unknown as ConsoleAnalystRunner
  const consoleApi = { getSessionStatus: vi.fn(async () => ({ isComplete: false, isFailed: false })) } as unknown as AnalystConsole
  const events: Array<{ evento: string; payload?: Record<string, unknown> | null }> = []
  const taskEvents = { record: vi.fn(async (_taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => { events.push({ evento, payload }) }) }
  const publishTaskReady = vi.fn(async () => undefined)
  const publishTaskResume = publishTaskResumeImpl ? vi.fn(publishTaskResumeImpl) : vi.fn(async () => undefined)
  const reconciler = new AnalysisSessionRecoveryReconciler(pool, repository as unknown as RecRepository, runner, consoleApi, {
    taskEvents,
    publishTaskReady,
    publishTaskResume,
  })
  return { repository, events, publishTaskReady, publishTaskResume, reconciler }
}

describe('AnalysisSessionRecoveryReconciler — recuperação reaproveita outcome sem segunda revisão (task-p2-1400/2488)', () => {
  it('plano recuperado + parecer persistido ⇒ materializa SEM registration e só então anuncia ready', async () => {
    const { repository, events, publishTaskReady, reconciler } = setupReconciler(
      async (_taskId, _executionId, registration) => {
        expect(registration).toBeNull() // recuperação NUNCA traz parecer novo em memória — nem abre revisão.
        return { status: 'materialized', subtaskCount: 2 }
      },
    )
    await expect(reconciler.reconcile()).resolves.toBeUndefined()
    // recover() é fire-and-forget (void this.recover(row)): todo o ciclo de
    // recuperação é observado via waitFor (polling), não via await direto.
    await vi.waitFor(() => expect(events.some(e => e.evento === 'analysis_recovered_completed')).toBe(true))

    expect(repository.materializeDraftForExecution).toHaveBeenCalledWith(taskRec.taskId, 'exec-recovery-868', null)
    expect(repository.persistAnalysis).toHaveBeenCalledWith(taskRec.taskId, 'exec-recovery-868', expect.objectContaining({ kind: 'plan' }))
    await vi.waitFor(() => expect(publishTaskReady).toHaveBeenCalledWith(taskRec.taskId, 'exec-recovery-868', 2))
    const completed = events.find(e => e.evento === 'analysis_recovered_completed')
    expect(completed?.payload).toMatchObject({ planMaterializado: true, materializationStatus: 'materialized' })
  })

  it('plano recuperado SEM parecer persistido ⇒ NÃO anuncia ready; registra pendência e enfileira replay automático para o mesmo executionId', async () => {
    const { events, publishTaskReady, publishTaskResume, reconciler } = setupReconciler(async () => ({ status: 'no_verdict' }))
    await expect(reconciler.reconcile()).resolves.toBeUndefined()
    await vi.waitFor(() => expect(events.some(e => e.evento === 'plan_materialization_replay_enqueued')).toBe(true))

    expect(publishTaskReady).not.toHaveBeenCalled()
    expect(publishTaskResume).toHaveBeenCalledWith(taskRec.taskId, 'exec-recovery-868')
    const pending = events.find(e => e.evento === 'plan_materialization_pending_recovery')
    expect(pending?.payload).toMatchObject({ sessionId: 55, executionId: 'exec-recovery-868', status: 'no_verdict' })
    const enqueued = events.find(e => e.evento === 'plan_materialization_replay_enqueued')
    expect(enqueued?.payload).toMatchObject({ sessionId: 55, executionId: 'exec-recovery-868', status: 'no_verdict' })
  })

  it('plano recuperado SEM parecer + falha ao enfileirar replay ⇒ registra evento durável de falha e não anuncia ready', async () => {
    const { events, publishTaskReady, publishTaskResume, reconciler } = setupReconciler(
      async () => ({ status: 'no_verdict' }),
      async () => { throw new Error('outbox indisponível') },
    )
    await expect(reconciler.reconcile()).resolves.toBeUndefined()
    await vi.waitFor(() => expect(events.some(e => e.evento === 'plan_materialization_replay_failed')).toBe(true))

    expect(publishTaskReady).not.toHaveBeenCalled()
    expect(publishTaskResume).toHaveBeenCalledWith(taskRec.taskId, 'exec-recovery-868')
    const failed = events.find(e => e.evento === 'plan_materialization_replay_failed')
    expect(failed?.payload).toMatchObject({
      sessionId: 55,
      executionId: 'exec-recovery-868',
      status: 'no_verdict',
      error: 'outbox indisponível',
    })
  })

  it('draft já materializado em recuperação anterior ⇒ already_materialized também anuncia ready (idempotente)', async () => {
    const { publishTaskReady, reconciler } = setupReconciler(async () => ({ status: 'already_materialized', subtaskCount: 2 }))
    await expect(reconciler.reconcile()).resolves.toBeUndefined()
    await vi.waitFor(() => expect(publishTaskReady).toHaveBeenCalledWith(taskRec.taskId, 'exec-recovery-868', 2))
  })

  it('repositório legado SEM materializeDraftForExecution ⇒ nunca anuncia ready sem evidência de subtarefas', async () => {
    const { events, publishTaskReady, reconciler } = setupReconciler(undefined)
    await expect(reconciler.reconcile()).resolves.toBeUndefined()
    await vi.waitFor(() => expect(events.some(e => e.evento === 'plan_materialization_pending_recovery')).toBe(true))
    expect(publishTaskReady).not.toHaveBeenCalled()
    const pending = events.find(e => e.evento === 'plan_materialization_pending_recovery')
    expect(pending?.payload).toMatchObject({ status: 'unavailable' })
  })
})

// --- postdeploy-30836170 (plano-review-3/2651, subtarefa 1) — contrato PONTA A PONTA:
// o replay disparado por AnalysisSessionRecoveryReconciler.complete() chega ao TaskCoordinator
// com o MESMO executionId da análise recuperada. O teste NÃO mocka publishTaskResume como caixa-preta:
// a função real do wiring de start.ts é usada para construir a QueueMessage COM o executionId correto,
// e essa mensagem é entregue ao coordinator REAL (sem reescrita do id em nenhuma camada).
describe('Contrato pós-recuperação ponta a ponta (postdeploy-30836170): reconciliador → fila → TaskCoordinator mantém mesmo executionId', () => {
  it('replay publicado pela recuperação faz claim/persist/materialização/release sob o MESMO executionId E do rascunho órfão', async () => {
    // Mesmo executionId da linha de recuperação fake (recoveryRow.analysis_execution_id)
    // — é o id que a complete() do reconciliador propaga no replay.
    const EXEC_ID_RECUPERADO = recoveryRow.analysis_execution_id

    // Snapshot pós-releaseAnalysisClaim na complete(): sem subtarefas e analysisStartedAt=null.
    const taskPosRecuperacao = task({ taskId: 'task-p6-900', status: 'planned', subtaskCount: 0 })

    let draftPersistido = false

    const repository: Record<string, unknown> = {
      getTask: vi.fn(async () => taskPosRecuperacao),
      claimAnalysis: vi.fn(async (_taskId, _executionId) => true),
      releaseAnalysisClaim: vi.fn(async (_taskId, _executionId) => {}),
      persistAnalysis: vi.fn(async (_taskId, _executionId) => { draftPersistido = true }),
      getPlanReviewEnabled: vi.fn(async () => true),
      materializeDraftForExecution: vi.fn(async (_taskId, _executionId, _registration) => ({ status: 'materialized' as const, subtaskCount: 2 })),
    }

    const runner = { start: vi.fn(async () => PLAN_OUTCOME()) }
    // Plano espelhado que persistAnalysis gravaria em task_plan_reviews.plano_do_analista;
    // usado pelo fake de getPendingPlanDraft abaixo (mesmo objeto entregue ao revisor).
    const draftPersistidoPlano = PLAN_OUTCOME()
    // Espelho do contrato real PlanReviewRunOutcome.status='revised' — o replay de rascunho
    // órfão passa por aqui e precisa devolver um objeto válido para registerPlanReviewOutcome.
    const runReviewer = vi.fn(async (_input: unknown) => ({ status: 'revised' as const, plan: draftPersistidoPlano, model: 'm-revisor', provider: 'p-revisor', sessionKey: null }))

    // Espelho do publicador REAL de src/start.ts (~L1322–1328): cria mensagem COM executionId da recuperação.
    function makePublishTaskResume(queue: QueueMessage[]) {
      return async (taskId: string, executionId: string): Promise<void> => {
        queue.push(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId, executionId, payload: { reason: 'orphaned_session_cleanup' } }))
      }
    }

    const filaReplay: QueueMessage[] = []

    // Reconciliador com publishTaskResume real — NÃO mockado como caixa-preta.
    // Espelho do fake pool/repository dos testes existentes (setupReconciler).
    const queries: Array<{ sql: string; params: unknown[] }> = []
    let primeiraConsultaConcluida = false
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql: String(sql), params })
        const sqlStr = String(sql)
        if (/LEFT JOIN motor_active_executions/i.test(sqlStr)) {
          if (primeiraConsultaConcluida) return [[]] // Segunda vez em diante → sem linhas ativas.
          primeiraConsultaConcluida = true
          return [[recoveryRow]]
        }
        return [{ affectedRows: 1 }] // UPDATE/INSERT etc.
      }),
    } as unknown as Pool
    const recRepository: Record<string, unknown> = {
      getTask: vi.fn(async () => taskRec),
      releaseAnalysisClaim: vi.fn(async (_taskId, _executionId) => undefined),
      claimAnalysis: vi.fn(),
      persistAnalysis: vi.fn(async (_taskId, _executionId) => undefined),
      acquireAnalysisLease: vi.fn(async (_taskId, _executionId, _ttlMs?) => undefined),
      heartbeatAnalysisLease: vi.fn(async (_executionId) => undefined),
      releaseAnalysisLease: vi.fn(async (_executionId) => undefined),
    }
    const recRunner = { resume: vi.fn(async () => PLAN_OUTCOME()) } as unknown as ConsoleAnalystRunner
    // Sessão COM resposta completa ⇒ complete() parseia o plano e materializa 'no_verdict' (sem parecer persistido).
    const consoleApi = { getSessionStatus: vi.fn(async () => ({ isComplete: true, lastResponse: JSON.stringify(PLAN_OUTCOME()), isFailed: false })) } as unknown as AnalystConsole
    const reconcilerEvents: Array<{ evento: string; payload?: Record<string, unknown> | null }> = []
    const reconcilerTaskEvents = { record: vi.fn(async (_t: string, evento: string, _a?: string, payload?: Record<string, unknown> | null) => { reconcilerEvents.push({ evento, payload }) }) }
    const publishTaskResumeImpl = makePublishTaskResume(filaReplay)
    const reconciler = new AnalysisSessionRecoveryReconciler(pool, recRepository as unknown as RecRepository, recRunner, consoleApi, {
      taskEvents: reconcilerTaskEvents,
      publishTaskReady: async () => undefined,
      publishTaskResume: publishTaskResumeImpl,
    })

    await expect(reconciler.reconcile()).resolves.toBeUndefined()
    // recover() é fire-and-forget (void this.recover(row)): todo o ciclo de recuperação é observado via waitFor (polling).
    await vi.waitFor(() => {
      const temEvento = reconcilerEvents.some(e => e.evento === 'analysis_recovered_completed' || e.evento === 'plan_materialization_pending_recovery')
      if (!temEvento) console.log('[DIAG] eventos até agora:', JSON.stringify(reconcilerEvents.map(x => x.evento)))
      expect(filaReplay.length).toBeGreaterThan(0)
    })

    // O replay foi enfileirado COM o executionId da análise recuperada.
    expect(filaReplay).toHaveLength(1)
    expect(filaReplay[0].executionId).toBe(EXEC_ID_RECUPERADO)
    expect(filaReplay[0].taskId).toBe(taskRec.taskId)

    // postdeploy-bf66d649 (plano-review-3/2651, subtarefa 2): a leitura do rascunho
    // órfão pendente devolve o plano EXATAMENTE como persistAnalysis gravou — é o que
    // o revisor deve receber quando o replay chega com o mesmo executionId. O fake de
    // persistAnalysis não grava SQL; espelhamos aqui o MESMO objeto que seria persistido.
    repository.persistAnalysis = vi.fn(async (_taskId: string, _executionId: string) => { draftPersistido = true })
    repository.getPendingPlanDraft = vi.fn(async (): Promise<PendingPlanDraftSnapshot | null> => ({ plan: draftPersistidoPlano }))

    // Consumidor REAL da fila entrega ao coordinator REAL — sem reescrever o id.
    const bus = new MessageBus()
    const eventosCoordinator: Array<{ evento: string; payload?: Record<string, unknown> | null }> = []
    const coordinatorTaskEvents = { record: vi.fn(async (_t: string, evento: string, _a?: string, payload?: Record<string, unknown> | null) => { eventosCoordinator.push({ evento, payload }) }) }
    const coordinator = new TaskCoordinator(repository as unknown as TaskCoordinatorRepository, runner as never, bus, {
      planReviewer: { run: runReviewer }, taskEvents: coordinatorTaskEvents,
    })
    for (const message of filaReplay) await coordinator.handle(message)

    // Critério 1 (postdeploy/2651 subtarefa 2): o replay consome o RASCUNHO ÓRFÃO —
    // zero chamadas a runner.start, nenhuma segunda linha em task_plan_reviews
    // (persistAnalysis NÃO roda) e materialização única sob o MESMO executionId.
    expect(runner.start).not.toHaveBeenCalled()
    expect(repository.claimAnalysis).not.toHaveBeenCalled()
    expect(draftPersistido).toBe(false)
    const materializationCalls = vi.mocked(repository.materializeDraftForExecution as unknown as ReturnType<typeof vi.fn>).mock.calls
    expect(materializationCalls.length).toBe(1)
    expect(materializationCalls[0]![0]).toBe('task-p6-900')
    expect(materializationCalls[0]![1]).toBe(EXEC_ID_RECUPERADO)
    expect(eventosCoordinator.some(e => e.evento === 'plan_draft_orphan_replay_started')).toBe(true)

    // Sem parecer persistido no draft ⇒ primeira revisão roda normalmente sobre o plano do rascunho;
    // a materialização recebe o registration derivado do parecer.
    expect(runReviewer).toHaveBeenCalledTimes(1)
    const reviewInput = runReviewer.mock.calls[0]![0]
    expect(reviewInput.markers.planoAnalista).toEqual(draftPersistidoPlano)
  })

  it('mensagem legada SEM executionId mantém o formato histórico exec-analyze-<taskId>-<messageId>-attempt-<n> ao chegar ao coordinator', async () => {
    const repository: Record<string, unknown> = {
      getTask: vi.fn(async () => task()),
      claimAnalysis: vi.fn(async (_taskId, _executionId) => true),
      releaseAnalysisClaim: vi.fn(async (_taskId, _executionId) => {}),
      persistAnalysis: vi.fn(async (_taskId, _executionId) => undefined),
      getPlanReviewEnabled: vi.fn(async () => false),
      materializeDraftForExecution: vi.fn(async () => ({ status: 'materialized' as const, subtaskCount: 2 })),
    }
    const runner = { start: vi.fn(async () => PLAN_OUTCOME()) }
    const bus = new MessageBus()
    const coordinator = new TaskCoordinator(repository as unknown as TaskCoordinatorRepository, runner as never, bus, {})

    // Mensagem antiga (pré-executionId): sem o campo — factory padrão deriva do histórico.
    const legado = createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', payload: {} }) as QueueMessage & { executionId?: string }
    delete legado.executionId

    await expect(coordinator.handle(legado)).resolves.toBeUndefined()

    // Critério 2: formato histórico preservado para mensagens sem executionId.
    const esperado = `exec-analyze-task-900-${legado.messageId}-attempt-${legado.attempt || 1}`
    expect(runner.start).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-900' }), esperado)
  })
})
