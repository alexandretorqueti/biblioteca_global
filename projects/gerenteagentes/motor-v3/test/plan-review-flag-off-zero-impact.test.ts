/**
 * task-p2-1403 (funcionalidade revisao-de-plano-analista), subtarefa 2517 —
 * REGRESSÃO DE ZERO EFEITO com a flag por projeto DESLIGADA (migration 0158,
 * `projeto_motor_config.plan_review_enabled` default 0).
 *
 * Critério de aceite travado aqui (entregável 1 / "flag desligada prova
 * ausência de efeitos colaterais"):
 *  - com flag=false, MESMO COM o PlanReviewRunner injetado e projeto definido,
 *    o coordinator: NÃO invoca o runner (espião zero chamadas), NÃO lê estado de
 *    draft, NÃO grava NENHUM evento plan_review_* (completed/skipped/reused),
 *    chama persistAnalysis com o argumento { planReviewEnabled: false } (ramo
 *    materialização direta) e NÃO chama materializeDraftForExecution;
 *  - flag=null (projeto sem linha de config ⇒ default 0) tem o MESMO efeito;
 *  - repositório SEM o método opcional getPlanReviewEnabled (fakes legados) ou
 *    leitura que LANÇA erro ⇒ comportamento vigente da feat preservado (gate
 *    conservador — nunca desliga a revisão por falha de leitura);
 *  - com flag=true o fluxo draft → runner → parecer permanece idêntico ao da
 *    feat atual (blocos 1–4: runner chamado 1×, evento plan_review_completed,
 *    persistAnalysis com 3 argumentos, materialização condicionada chamada);
 *  - a flag é lida UMA única vez por análise (sem cache: duas análises = duas
 *    leituras; cada leitura reflete o valor atual do banco);
 *  - AnalysisSessionRecoveryReconciler espelha o gate: flag=false materializa
 *    direto na persistAnalysis, pula a condicionada e anuncia TASK_READY com a
 *    contagem do analista (comportamento pré-funcionalidade da recuperação).
 */
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { createQueueMessage } from '../src/queue/index.js'
import { MessageBus } from '../src/bus/MessageBus.js'
import { TaskCoordinator, type TaskCoordinatorRepository, type TaskSnapshot } from '../src/coordinator/index.js'
import { AnalysisSessionRecoveryReconciler } from '../src/coordinator/AnalysisSessionRecoveryReconciler.js'
import type { TaskCoordinatorRepository as RecRepository } from '../src/coordinator/TaskCoordinator.js'
import type { ConsoleAnalystRunner } from '../src/analysis/ConsoleAnalystRunner.js'
import type { AnalystConsole } from '../src/analysis/ConsoleAnalystRunner.js'

const PLAN_OUTCOME = () => ({
  kind: 'plan' as const,
  subtasks: [
    { seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptanceCriteria: ['OK-A'], deliverables: ['Entrega A'], requirementsCovered: ['REQ-1'], dependsOn: [] },
    { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptanceCriteria: ['OK-B'], deliverables: ['Entrega B'], requirementsCovered: ['REQ-2'], dependsOn: [1] },
  ],
  coverage: { requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement: 'REQ-1', coveredBy: [1] }, { requirement: 'REQ-2', coveredBy: [2] }] },
})

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-900', title: 'Tarefa principal', description: 'Descrição original', taskType: 'desenvolvimento', agentId: 'agent-1',
    projectSlug: 'projeto-x', repoPath: '/tmp/projeto', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0, ...overrides,
  }
}

interface SetupOpts {
  /** Valor devolvido por getPlanReviewEnabled; 'absent' = repositório sem o método. */
  flag?: boolean | null | 'absent'
  /** make() = função que devolve o valor (permite flags diferentes por leitura). */
  flagImpl?: () => Promise<boolean | null>
  withDraftState?: boolean
}

function setup(opts: SetupOpts = {}) {
  const repository: Record<string, unknown> = {
    getTask: vi.fn(async () => task()),
    claimAnalysis: vi.fn(async () => true),
    releaseAnalysisClaim: vi.fn(async () => {}),
    persistAnalysis: vi.fn(async () => {}),
    materializeDraftForExecution: vi.fn(async () => ({ status: 'materialized', subtaskCount: 2 })),
    getPlanReviewDraftState: vi.fn(async () => null),
  }
  if (opts.flag !== 'absent') {
    repository.getPlanReviewEnabled = vi.fn(opts.flagImpl ?? (async () => opts.flag ?? false))
  }
  if (opts.withDraftState === false) delete repository.getPlanReviewDraftState
  const runner = { start: vi.fn(async () => PLAN_OUTCOME()) }
  const eventos: Array<{ evento: string; payload?: Record<string, unknown> | null }> = []
  const taskEvents = { record: vi.fn(async (_taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => { eventos.push({ evento, payload }) }) }
  const run = vi.fn(async () => ({ status: 'revised' as const, plan: {}, model: 'm-revisor', provider: 'p-revisor', sessionKey: null }))
  const coordinator = new TaskCoordinator(repository as unknown as TaskCoordinatorRepository, runner as never, new MessageBus(), {
    taskEvents, planReviewer: { run },
  })
  return { repository, runner, run, eventos, coordinator }
}

const REVIEW_EVENTS = ['plan_review_completed', 'plan_review_skipped', 'plan_review_reused']

describe('TaskCoordinator — flag plan_review_enabled desligada = zero efeito (task-p2-1403/2517)', () => {
  it('flag=false ⇒ runner NUNCA invocado, nenhum evento plan_review_*, persistAnalysis com {planReviewEnabled:false}, condicionada NUNCA chamada', async () => {
    const { repository, run, eventos, coordinator } = setup({ flag: false })

    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))

    // (a) runner nunca invocado — o espião de zero chamadas é o critério central.
    expect(run).not.toHaveBeenCalled()
    // (b) nenhuma leitura de draft (a única consumidora é o gate de replay da revisão).
    expect(repository.getPlanReviewDraftState).not.toHaveBeenCalled()
    // (c) zero eventos plan_review_* (completed/skipped/reused).
    expect(eventos.filter(e => REVIEW_EVENTS.includes(e.evento))).toHaveLength(0)
    // (d) materialização direta: persistAnalysis recebe o opts de flag desligada e a
    // condicionada não é chamada (o INSERT das subtarefas vive na própria transação).
    expect(repository.persistAnalysis).toHaveBeenCalledWith('task-900', expect.any(String), expect.objectContaining({ kind: 'plan' }), { planReviewEnabled: false })
    expect(repository.materializeDraftForExecution).not.toHaveBeenCalled()
    // (e) fluxo de conclusão intacto: claim liberado, TASK_READY anunciado com a contagem.
    expect(repository.releaseAnalysisClaim).toHaveBeenCalledWith('task-900', expect.any(String))
    const completed = eventos.find(e => e.evento === 'analysis_completed')
    expect(completed).toBeDefined()
    expect(completed!.payload).toMatchObject({ subtaskCount: 2 })
    // (f) flag lida exatamente UMA vez por análise (sem reler por subtarefa/evento).
    expect(repository.getPlanReviewEnabled).toHaveBeenCalledTimes(1)
    expect(repository.getPlanReviewEnabled).toHaveBeenCalledWith('projeto-x')
  })

  it('flag=null (projeto sem linha de config ⇒ default 0) ⇒ MESMO caminho desligado', async () => {
    const { repository, run, eventos, coordinator } = setup({ flag: null })
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))
    expect(run).not.toHaveBeenCalled()
    expect(eventos.filter(e => REVIEW_EVENTS.includes(e.evento))).toHaveLength(0)
    expect(repository.persistAnalysis).toHaveBeenCalledWith('task-900', expect.any(String), expect.anything(), { planReviewEnabled: false })
    expect(repository.materializeDraftForExecution).not.toHaveBeenCalled()
  })

  it('sem projeto (projectSlug nulo) ⇒ flag nem é lida; comportamento legado intacto', async () => {
    const repository: Record<string, unknown> = {
      getTask: vi.fn(async () => task({ projectSlug: null })),
      claimAnalysis: vi.fn(async () => true),
      releaseAnalysisClaim: vi.fn(async () => {}),
      persistAnalysis: vi.fn(async () => {}),
      getPlanReviewEnabled: vi.fn(async () => true),
    }
    const runner = { start: vi.fn(async () => PLAN_OUTCOME()) }
    const run = vi.fn(async () => ({ status: 'revised' as const, plan: {}, model: null, provider: null, sessionKey: null }))
    const coordinator = new TaskCoordinator(repository as unknown as TaskCoordinatorRepository, runner as never, new MessageBus(), { planReviewer: { run } })
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))
    expect(repository.getPlanReviewEnabled).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    // Sem gate aplicável, a chamada permanece a de 3 argumentos (idêntica a hoje).
    expect(repository.persistAnalysis).toHaveBeenCalledWith('task-900', expect.any(String), expect.objectContaining({ kind: 'plan' }))
    const calls = vi.mocked(repository.persistAnalysis as ReturnType<typeof vi.fn>).mock.calls
    expect(calls[0]).toHaveLength(3)
  })

  it('repositório legado SEM getPlanReviewEnabled ⇒ fluxo vigente da feat preservado (revisão roda)', async () => {
    const { repository, run, eventos, coordinator } = setup({ flag: 'absent' })
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))
    expect(run).toHaveBeenCalledTimes(1)
    expect(eventos.some(e => e.evento === 'plan_review_completed')).toBe(true)
    expect(repository.persistAnalysis).toHaveBeenCalledWith('task-900', expect.any(String), expect.anything())
    expect(repository.materializeDraftForExecution).toHaveBeenCalled()
  })

  it('leitura da flag QUEBRADA (lança) ⇒ conservador: NUNCA desliga por falha de leitura — fluxo da feat segue', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { repository, run, eventos, coordinator } = setup({ flagImpl: async () => { throw new Error('boom-flag') } })
      await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))
      expect(run).toHaveBeenCalledTimes(1)
      expect(eventos.some(e => e.evento === 'plan_review_completed')).toBe(true)
      expect(repository.persistAnalysis).toHaveBeenCalledWith('task-900', expect.any(String), expect.anything())
    } finally {
      warn.mockRestore()
    }
  })

  it('flag=true ⇒ blocos 1–4 da feat inalterados: runner 1×, plan_review_completed, persist 3 args, condicionada chamada', async () => {
    const { repository, run, eventos, coordinator } = setup({ flag: true })
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))
    expect(run).toHaveBeenCalledTimes(1)
    expect(eventos.some(e => e.evento === 'plan_review_completed')).toBe(true)
    expect(repository.persistAnalysis).toHaveBeenCalledWith('task-900', expect.any(String), expect.anything())
    const calls = vi.mocked(repository.persistAnalysis as ReturnType<typeof vi.fn>).mock.calls
    expect(calls[0]).toHaveLength(3) // sem opts — caminho vigente
    expect(repository.materializeDraftForExecution).toHaveBeenCalledWith('task-900', expect.any(String), expect.anything())
  })

  it('sem cache: ligar/desligar entre análises vale imediatamente (duas execuções = duas leituras)', async () => {
    let ligado = false
    const { repository, run, coordinator } = setup({ flagImpl: async () => ligado })

    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'exec-1', payload: {} }))
    expect(run).not.toHaveBeenCalled()

    ligado = true
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'exec-2', payload: {} }))
    expect(run).toHaveBeenCalledTimes(1)
    expect(repository.getPlanReviewEnabled).toHaveBeenCalledTimes(2)

    ligado = false
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'exec-3', payload: {} }))
    expect(run).toHaveBeenCalledTimes(1) // não cresceu — desligou sem redeploy
    expect(repository.getPlanReviewEnabled).toHaveBeenCalledTimes(3)
  })
})

// --- AnalysisSessionRecoveryReconciler: mesmo gate no caminho de recuperação ---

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

function setupReconciler(flag: boolean | null | 'absent') {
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
    materializeDraftForExecution: vi.fn(async () => ({ status: 'no_draft' })),
    acquireAnalysisLease: vi.fn(async () => undefined),
    heartbeatAnalysisLease: vi.fn(async () => undefined),
    releaseAnalysisLease: vi.fn(async () => undefined),
  }
  if (flag !== 'absent') repository.getPlanReviewEnabled = vi.fn(async () => flag)
  const runner = { resume: vi.fn(async () => PLAN_OUTCOME()) } as unknown as ConsoleAnalystRunner
  const consoleApi = { getSessionStatus: vi.fn(async () => ({ isComplete: false, isFailed: false })) } as unknown as AnalystConsole
  const events: Array<{ evento: string; payload?: Record<string, unknown> | null }> = []
  const taskEvents = { record: vi.fn(async (_taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => { events.push({ evento, payload }) }) }
  const publishTaskReady = vi.fn(async () => undefined)
  const reconciler = new AnalysisSessionRecoveryReconciler(pool, repository as unknown as RecRepository, runner, consoleApi, {
    taskEvents,
    publishTaskReady,
  } as never)
  return { repository, queries, events, publishTaskReady, reconciler }
}

describe('AnalysisSessionRecoveryReconciler — mesmo gate da flag (task-p2-1403/2517)', () => {
  it('flag=false ⇒ persistAnalysis com {planReviewEnabled:false}, condicionada NUNCA chamada, TASK_READY com a contagem do analista', async () => {
    const { repository, events, publishTaskReady, reconciler } = setupReconciler(false)
    await reconciler.reconcile()
    await vi.waitFor(() => expect(events.some(e => e.evento === 'analysis_recovered_completed')).toBe(true))

    expect(repository.persistAnalysis).toHaveBeenCalledWith(
      taskRec.taskId, 'exec-recovery-868', expect.objectContaining({ kind: 'plan' }), { planReviewEnabled: false },
    )
    expect(repository.materializeDraftForExecution).not.toHaveBeenCalled()
    // Anúncio canônico pré-funcionalidade: ready com a contagem do plano do analista.
    await vi.waitFor(() => expect(publishTaskReady).toHaveBeenCalledWith(taskRec.taskId, 'exec-recovery-868', 2))
    const completed = events.find(e => e.evento === 'analysis_recovered_completed')
    expect(completed).toBeDefined()
    expect(completed!.payload).toMatchObject({ planMaterializado: true, materializationStatus: 'direct_flag_off' })
    expect(events.filter(e => e.evento === 'plan_materialization_pending_recovery')).toHaveLength(0)
  })

  it('flag=true ⇒ comportamento vigente da feat na recuperação (condicionada chamada, pronto só se materializou)', async () => {
    const { repository, events, publishTaskReady, reconciler } = setupReconciler(true)
    await reconciler.reconcile()
    await vi.waitFor(() => expect(events.some(e => e.evento === 'analysis_recovered_completed')).toBe(true))
    const calls = vi.mocked(repository.persistAnalysis as ReturnType<typeof vi.fn>).mock.calls
    expect(calls[0]).toHaveLength(3)
    expect(repository.materializeDraftForExecution).toHaveBeenCalledWith(taskRec.taskId, 'exec-recovery-868', null)
    // 'no_draft' (fixture) ⇒ NÃO anuncia ready — exatamente como a feat atual.
    expect(publishTaskReady).not.toHaveBeenCalled()
  })

  it('repositório sem getPlanReviewEnabled ⇒ vigente da feat preservado na recuperação', async () => {
    const { repository, events, reconciler } = setupReconciler('absent')
    await reconciler.reconcile()
    await vi.waitFor(() => expect(events.some(e => e.evento === 'analysis_recovered_completed')).toBe(true))
    const calls = vi.mocked(repository.persistAnalysis as ReturnType<typeof vi.fn>).mock.calls
    expect(calls[0]).toHaveLength(3)
    expect(repository.materializeDraftForExecution).toHaveBeenCalled()
  })
})
