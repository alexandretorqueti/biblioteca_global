/**
 * task-p2-1398 subtarefa 3 — revisor de plano OPCIONAL no coordinator.
 * Garante que o resultado da revisão é registrado sem alterar a sequência do
 * caminho DEV/ANALYST atual e que qualquer falha vira fail-open com a
 * assinatura durável `plan_review_skipped` (a tarefa nunca pendura).
 */
import { describe, expect, it, vi } from 'vitest'
import { createQueueMessage } from '../src/queue/index.js'
import { MessageBus } from '../src/bus/MessageBus.js'
import { TaskCoordinator, type TaskCoordinatorRepository, type TaskSnapshot } from '../src/coordinator/index.js'
import { PlanReviewRunner } from '../src/review/PlanReviewRunner.js'

const PLAN_OUTCOME = () => ({
  kind: 'plan' as const,
  subtasks: [{ seq: 1, titulo: 'Subtarefa', scope: 'Escopo', acceptanceCriteria: ['OK'], deliverables: ['Entrega'], requirementsCovered: ['REQ-1'], dependsOn: [] }],
  coverage: { requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement: 'REQ-1', coveredBy: [1] }] },
})

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-900', title: 'Tarefa principal', description: 'Descrição original', taskType: 'desenvolvimento', agentId: 'agent-1',
    projectSlug: 'projeto-x', repoPath: '/tmp/projeto', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0, ...overrides,
  }
}

function setup(snapshot?: TaskSnapshot) {
  const repository: TaskCoordinatorRepository = {
    getTask: vi.fn(async () => snapshot ?? task()),
    claimAnalysis: vi.fn(async () => true),
    releaseAnalysisClaim: vi.fn(async () => {}),
    persistAnalysis: vi.fn(async () => {}),
  }
  const runner = { start: vi.fn(async () => PLAN_OUTCOME()) }
  return { repository, runner }
}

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
