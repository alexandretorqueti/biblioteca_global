/**
 * task-p2-1398 subtarefa 3 — revisor de plano OPCIONAL no coordinator.
 * Garante que o resultado da revisão é registrado sem alterar a sequência do
 * caminho DEV/ANALYST atual e que qualquer falha vira fail-open com a
 * assinatura durável `plan_review_skipped` (a tarefa nunca pendura).
 */
import { describe, expect, it, vi } from 'vitest'
import { createQueueMessage } from '../src/queue/index.js'
import { MessageBus } from '../src/bus/MessageBus.js'
import { TaskCoordinator, type PendingPlanDraftSnapshot, type TaskCoordinatorRepository, type TaskSnapshot } from '../src/coordinator/index.js'
import { PlanReviewRunner } from '../src/review/PlanReviewRunner.js'

const PLAN_OUTCOME = () => ({
  kind: 'plan' as const,
  subtasks: [{ seq: 1, titulo: 'Subtarefa', scope: 'Escopo', acceptanceCriteria: ['OK'], deliverables: ['Entrega'], requirementsCovered: ['REQ-1'], dependsOn: [] }],
  coverage: { requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement: 'REQ-1', coveredBy: [1] }] },
})

/** Espelho do plano persistido em task_plan_reviews.plano_do_analista (formato canônico do banco). */
const DRAFT_ORFAO_PLAN = {
  subtasks: [
    { seq: 3, titulo: 'Sub órfã A', scope: 'Escopo', acceptanceCriteria: ['OK'], deliverables: ['Entrega'], requirementsCovered: ['REQ-9'], dependsOn: [] },
    { seq: 4, titulo: 'Sub órfã B', scope: 'Escopo', acceptanceCriteria: ['OK'], deliverables: ['Entrega'], requirementsCovered: ['REQ-9'], dependsOn: [3] },
  ],
  coverage: { requirements: [{ id: 'REQ-9', description: 'Req do rascunho' }], coverage: [{ requirement: 'REQ-9', coveredBy: [3, 4] }] },
}

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-900', title: 'Tarefa principal', description: 'Descrição original', taskType: 'desenvolvimento', agentId: 'agent-1',
    projectSlug: 'projeto-x', repoPath: '/tmp/projeto', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0, ...overrides,
  }
}

function setup(snapshot?: TaskSnapshot) {
  const repository = {
    getTask: vi.fn(async () => snapshot ?? task()),
    claimAnalysis: vi.fn(async () => true),
    releaseAnalysisClaim: vi.fn(async () => {}),
    persistAnalysis: vi.fn(async () => {}),
  } as unknown as TaskCoordinatorRepository
  const runner = { start: vi.fn(async () => PLAN_OUTCOME()) }
  return { repository, runner }
}

// --- postdeploy-bf66d649 (plano-review-3/2651, subtarefa 2): rascunho órfão pendente.
describe('TaskCoordinator — retomada com rascunho órfão pendente (postdeploy-30836170/2651)', () => {
  function setupOrphan(options?: { draftPlan?: PendingPlanDraftSnapshot | null; materializeStatus?: string }) {
    const eventos: Array<{ evento: string; payload?: Record<string, unknown> | null }> = []
    const taskEvents = { record: vi.fn(async (_taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => { eventos.push({ evento, payload }) }) }
    const repository = {
      getTask: vi.fn(async () => task()),
      claimAnalysis: vi.fn(async () => true),
      releaseAnalysisClaim: vi.fn(async () => {}),
      persistAnalysis: vi.fn(async () => {}),
      getPendingPlanDraft: vi.fn(async (): Promise<PendingPlanDraftSnapshot | null> => options?.draftPlan === undefined
        ? { plan: DRAFT_ORFAO_PLAN }
        : options.draftPlan),
      materializeDraftForExecution: vi.fn(async (_taskId: string, _executionId: string, _registration?: unknown) => ({ status: options?.materializeStatus ?? 'materialized' as const, subtaskCount: 2 })),
      getPlanReviewEnabled: vi.fn(async () => true),
    }
    const runner = { start: vi.fn(async () => PLAN_OUTCOME()) }
    // Espelho do contrato real PlanReviewRunOutcome.status='revised' (runner em src/review).
    const runReviewer = vi.fn(async () => ({ status: 'revised' as const, plan: PLAN_OUTCOME(), model: 'm-revisor', provider: 'p-revisor', sessionKey: null }))
    return { repository, runner, runReviewer, eventos, taskEvents }
  }

  it('rascunho órfão pendente ⇒ ZERO chamadas a runner.start; revisão + materialização usam o plano do rascunho; nenhuma segunda linha de draft', async () => {
    const { repository, runner, runReviewer, eventos, taskEvents } = setupOrphan()
    const coordinator = new TaskCoordinator(repository, runner as never, new MessageBus(), { taskEvents: taskEvents as never, planReviewer: { run: runReviewer } })
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'exec-recuperado', payload: {} }))

    // Critério central da subtarefa 2651: o replay NÃO reanalisa nem cria nova linha.
    expect(runner.start).not.toHaveBeenCalled()
    expect(repository.persistAnalysis).not.toHaveBeenCalled()
    // Uma única linha em task_plan_reviews é tocada (a existente): a materialização
    // recebe registration derivado do parecer sobre o plano DO RASCUNHO.
    const materializationCalls = vi.mocked(repository.materializeDraftForExecution!).mock.calls
    expect(materializationCalls).toHaveLength(1)
    expect(materializationCalls[0]![0]).toBe('task-900')
    expect(materializationCalls[0]![1]).toBe('exec-recuperado')
    const registration = materializationCalls[0]![2] as { decisao?: { veredito?: string }; line?: { subtarefasDepois?: number } } | null
    expect(registration?.line?.subtarefasDepois).toBeGreaterThanOrEqual(DRAFT_ORFAO_PLAN.subtasks.length)
    // O revisor recebeu EXATAMENTE o plano persistido no rascunho.
    expect(runReviewer).toHaveBeenCalledTimes(1)
    const input = runReviewer.mock.calls[0]![0]
    // O revisor recebe EXATAMENTE o plano persistido no rascunho (não o outcome do runner de análise).
    expect(input.markers.planoAnalista).toEqual(DRAFT_ORFAO_PLAN)
    expect(eventos.some(e => e.evento === 'plan_draft_orphan_replay_started')).toBe(true)
  })

  it('sem rascunho pendente ⇒ análise completa do zero + evento durável plan_draft_resume_fallback', async () => {
    const { repository, runner, runReviewer, eventos, taskEvents } = setupOrphan({ draftPlan: null })
    const coordinator = new TaskCoordinator(repository, runner as never, new MessageBus(), { taskEvents: taskEvents as never, planReviewer: { run: runReviewer } })
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'exec-novo', payload: {} }))

    // Sem rascunho utilizável ⇒ fluxo histórico completo (runner.start é chamado);
    // o revisor também roda normalmente sobre o outcome da análise — a asserção
    // correta é que houve fallback + runner.start, não ausência de revisão.
    expect(runner.start).toHaveBeenCalledTimes(1)
    expect(runReviewer).toHaveBeenCalledTimes(1)
    expect(eventos.some(e => e.evento === 'plan_draft_resume_fallback')).toBe(true)
  })
})

describe('TaskCoordinator — revisor de plano opcional (task-p2-1398 subtarefa 3)', () => {
  it('sem planReviewer o fluxo permanece idêntico ao atual (nenhuma chamada extra)', async () => {
    const { repository, runner } = setup()
    const coordinator = new TaskCoordinator(repository, runner as never, new MessageBus(), {})
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))
    expect(runner.start).toHaveBeenCalledTimes(1)
    expect(repository.persistAnalysis).toHaveBeenCalledWith('task-900', expect.any(String), expect.objectContaining({ kind: 'plan' }))
  })

  it('revisado → registra plan_review_completed; persistência continua com o plano do analista (não revisado)', async () => {
    const { repository, runner } = setup()
    const eventos: Array<{ evento: string; payload?: Record<string, unknown> | null }> = []
    const taskEvents = { record: vi.fn(async (_taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => { eventos.push({ evento, payload }) }) }
    const run = vi.fn(async () => ({ status: 'revised' as const, plan: {}, model: 'm-revisor', provider: 'p-revisor', sessionKey: null }))
    const coordinator = new TaskCoordinator(repository, runner as never, new MessageBus(), { taskEvents, planReviewer: { run } })
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))

    expect(run).toHaveBeenCalledTimes(1)
    const input = run.mock.calls[0]![0]
    expect(input.projectSlug).toBe('projeto-x')
    expect(input.markers.planoAnalista).toMatchObject({ subtasks: PLAN_OUTCOME().subtasks })
    // persistência inalterada e com o plano ORIGINAL do analista (não o revisado):
    expect(repository.persistAnalysis).toHaveBeenCalledWith('task-900', expect.any(String), expect.objectContaining({ kind: 'plan' }))
    const persisted = vi.mocked(repository.persistAnalysis).mock.calls[0]![2]
    expect(persisted).toEqual(expect.objectContaining({ kind: 'plan' }))
    if ('subtasks' in persisted && Array.isArray((persisted as { subtasks?: unknown[] }).subtasks)) {
      expect((persisted as { subtasks: unknown[] }).subtasks).toHaveLength(PLAN_OUTCOME().subtasks.length)
    }
    expect(eventos.some(e => e.evento === 'plan_review_completed')).toBe(true)
  })

  it('runner devolvendo skipped registra plan_review_skipped com assinatura durável e a tarefa segue', async () => {
    const { repository, runner } = setup()
    const eventos: Array<{ evento: string; payload?: Record<string, unknown> | null }> = []
    const taskEvents = { record: vi.fn(async (_taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => { eventos.push({ evento, payload }) }) }
    const run = vi.fn(async () => ({ status: 'skipped' as const, signature: 'plan_review_skipped' as const, reason: 'technical_failure' as const, failureSignature: null, error: 'parede de contexto' }))
    const coordinator = new TaskCoordinator(repository, runner as never, new MessageBus(), { taskEvents, planReviewer: { run } })
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))

    expect(run).toHaveBeenCalledTimes(1)
    expect(eventos.some(e => e.evento === 'plan_review_skipped')).toBe(true)
    // persistência + materialização inalteradas apesar do skip (fail-open):
    expect(repository.persistAnalysis).toHaveBeenCalled()
    expect(repository.releaseAnalysisClaim).toHaveBeenCalledWith('task-900', expect.any(String))
  })

  it('exceção inesperada do revisor vira fail-open com assinatura canônica — nunca derruba o fluxo', async () => {
    const { repository, runner } = setup()
    const eventos: Array<{ evento: string; payload?: Record<string, unknown> | null }> = []
    const taskEvents = { record: vi.fn(async (_taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => { eventos.push({ evento, payload }) }) }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const run = vi.fn(async () => { throw new Error('boom-revisor') })
    try {
      const coordinator = new TaskCoordinator(repository, runner as never, new MessageBus(), { taskEvents, planReviewer: { run } })
      await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))

      const skipEvent = eventos.find(e => e.evento === 'plan_review_skipped')
      expect(skipEvent).toBeDefined()
      expect((skipEvent!.payload ?? {}).signature).toBe('plan_review_skipped')
      // fluxo continua íntegro: persistiu e liberou o claim da análise.
      expect(repository.persistAnalysis).toHaveBeenCalled()
      expect(repository.releaseAnalysisClaim).toHaveBeenCalledWith('task-900', expect.any(String))
    } finally {
      warn.mockRestore()
    }
  })

  it('sem projeto (projectSlug nulo) não chama o revisor mesmo com runner injetado', async () => {
    const { repository, runner } = setup(task({ projectSlug: null }))
    const run = vi.fn(async () => ({ status: 'revised' as const, plan: {}, model: null, provider: null, sessionKey: null }))
    const coordinator = new TaskCoordinator(repository, runner as never, new MessageBus(), { planReviewer: { run } })
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-900', executionId: 'source-exec', payload: {} }))

    expect(run).not.toHaveBeenCalled()
    expect(repository.persistAnalysis).toHaveBeenCalled()
  })

  it('integração TaskCoordinator → PlanReviewRunner real com external_id não-numérico resolve tarefa_id no lease', async () => {
    const { repository, runner: analystRunner } = setup(task({ taskId: 'task-p19-1448' }))
    const eventos: Array<{ evento: string; payload?: Record<string, unknown> | null }> = []
    const taskEvents = { record: vi.fn(async (_taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => { eventos.push({ evento, payload }) }) }
    const dbCalls: Array<{ sql: string; params: readonly unknown[] }> = []
    const db = {
      query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
        dbCalls.push({ sql, params })
        const normalized = sql.replace(/\s+/g, ' ').trim()
        if (normalized.includes('SELECT id FROM tarefas')) return [[{ id: 1448 }], []]
        if (normalized.includes('project_model_selection')) return [[{ model: 'm1', provider: 'vllm' }], []]
        if (normalized.includes('FROM motor_provider_limits')) return [[{ limite_execucao_total: null, limite_analises: null, limite_desenvolvimento: null, limite_revisoes: 1 }], []]
        if (normalized.includes('AS review_count') || normalized.includes('AS analysis_count')) {
          return [[{ analysis_count: 0, development_count: 0, monitor_count: 0, review_count: 0 }], []]
        }
        if (normalized.includes('AS active_subtasks')) return [[{ active_subtasks: 0, active_reviews: 0 }], []]
        if (normalized.includes('motor_configuracoes')) return [[], []]
        return [{ affectedRows: 1, insertId: 1 }, []]
      }),
    }
    const planReviewer = new PlanReviewRunner({
      consoleApi: {
        createSession: vi.fn(async input => ({ sessionId: 'sess-1', sessionKey: input.key, agentId: input.agentId })),
        sendMessage: vi.fn(async () => {}),
        getSessionStatus: vi.fn(async () => ({
          isComplete: true,
          lastResponse: JSON.stringify({
            subtarefas: [{
              seq: 1,
              titulo: 'Subtarefa 1',
              scope: 'Escopo.',
              acceptance_criteria: ['OK'],
              deliverables: ['Entrega'],
              requirements_covered: ['REQ-1'],
              depends_on: [],
              completion_kind: 'code_change',
            }],
          }),
        })),
      },
      db: db as never,
      promptResolver: { resolve: vi.fn(async () => ({ text: 'REVISE', promptId: 1, versionId: 1, executionRowId: 1 })) },
      capacityPort: { connection: vi.fn(async () => ({ query: db.query, release: vi.fn() }) as never) },
      config: { pollIntervalMs: 1, timeoutMs: 5_000, attemptsPerModel: 1, capacityWaitCeilingMs: 500, capacityRetryIntervalMs: 10 },
    })

    const coordinator = new TaskCoordinator(repository, analystRunner as never, new MessageBus(), { taskEvents, planReviewer })
    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-p19-1448', executionId: 'source-exec', payload: {} }))

    const leaseInsert = dbCalls.find(call =>
      call.sql.includes('INSERT INTO motor_active_executions') && call.sql.includes("'plan_review'"))
    expect(leaseInsert).toBeDefined()
    expect(leaseInsert?.params[1]).toBe(1448)
    expect(eventos.some(e => e.evento === 'plan_review_completed')).toBe(true)
    expect(repository.persistAnalysis).toHaveBeenCalledWith('task-p19-1448', expect.any(String), expect.objectContaining({ kind: 'plan' }))
  })
})
