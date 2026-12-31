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
})
