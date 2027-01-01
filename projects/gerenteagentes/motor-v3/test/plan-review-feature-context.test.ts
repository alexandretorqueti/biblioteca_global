import { describe, expect, it, vi } from 'vitest'
import { createQueueMessage } from '../src/queue/index.js'
import { MessageBus } from '../src/bus/MessageBus.js'
import { TaskCoordinator, type TaskCoordinatorRepository, type TaskSnapshot } from '../src/coordinator/index.js'
import { renderPlanReviewMarkers, type PlanReviewPromptMarkers } from '../src/review/PlanReviewPromptResolver.js'

const TEMPLATE = 'Título: {tarefa_titulo}\nDescrição: {tarefa_descricao}\nContexto: {contexto_funcionalidade}\nPlano: {plano_analista}'

const PLAN_OUTCOME = () => ({
  kind: 'plan' as const,
  subtasks: [{ seq: 1, titulo: 'Subtarefa', scope: 'Escopo', acceptanceCriteria: ['OK'], deliverables: ['Entrega'], requirementsCovered: ['REQ-1'], dependsOn: [] }],
  coverage: { requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement: 'REQ-1', coveredBy: [1] }] },
})

function makeTask(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-ctx-1',
    title: 'Tarefa principal',
    description: 'Descrição original',
    taskType: 'desenvolvimento',
    agentId: 'agent-1',
    projectSlug: 'gerenteagentes',
    repoPath: '/tmp/projeto',
    status: 'planned',
    paused: false,
    terminal: false,
    analysisStartedAt: null,
    subtaskCount: 0,
    ...overrides,
  }
}

function setup(getTaskFeatureContext?: (taskId: string) => Promise<string | null>) {
  let capturedMarkers: PlanReviewPromptMarkers | null = null
  const repository: TaskCoordinatorRepository = {
    getTask: vi.fn(async () => makeTask()),
    claimAnalysis: vi.fn(async () => true),
    releaseAnalysisClaim: vi.fn(async () => {}),
    persistAnalysis: vi.fn(async () => {}),
    getPlanReviewEnabled: vi.fn(async () => true),
    ...(getTaskFeatureContext ? { getTaskFeatureContext: vi.fn(getTaskFeatureContext) } : {}),
  }
  const runner = { start: vi.fn(async () => PLAN_OUTCOME()) }
  const planReviewer = {
    run: vi.fn(async (input: { markers: PlanReviewPromptMarkers }) => {
      capturedMarkers = input.markers
      return { status: 'skipped' as const, signature: 'plan_review_skipped' as const, reason: 'technical_failure' as const, failureSignature: null, error: 'test' }
    }),
  }
  const coordinator = new TaskCoordinator(repository, runner as never, new MessageBus(), { planReviewer })
  return { coordinator, repository, planReviewer, getCapturedMarkers: () => capturedMarkers }
}

describe('TaskCoordinator planReviewer contextoFuncionalidade', () => {
  it('popula contextoFuncionalidade nos markers quando a tarefa tem funcionalidade vinculada', async () => {
    const { coordinator, planReviewer, getCapturedMarkers } = setup(
      async () => 'Revisão do plano (revisao-de-plano-analista): Garante revisão antes da materialização.',
    )

    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-ctx-1', executionId: 'source-exec', payload: {} }))

    expect(planReviewer.run).toHaveBeenCalledTimes(1)
    const markers = getCapturedMarkers()
    expect(markers).not.toBeNull()
    expect(markers?.contextoFuncionalidade).toBe(
      'Revisão do plano (revisao-de-plano-analista): Garante revisão antes da materialização.',
    )

    const rendered = renderPlanReviewMarkers(TEMPLATE, markers!)
    expect(rendered).toContain('Revisão do plano (revisao-de-plano-analista): Garante revisão antes da materialização.')
    expect(rendered).not.toContain('[SEM_VALOR:contexto_funcionalidade]')
  })

  it('omite contextoFuncionalidade e mantém [SEM_VALOR:contexto_funcionalidade] quando a tarefa não tem contexto', async () => {
    const { coordinator, planReviewer, getCapturedMarkers } = setup(async () => null)

    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-ctx-1', executionId: 'source-exec', payload: {} }))

    expect(planReviewer.run).toHaveBeenCalledTimes(1)
    const markers = getCapturedMarkers()
    expect(markers).not.toBeNull()
    expect('contextoFuncionalidade' in (markers ?? {})).toBe(false)

    const rendered = renderPlanReviewMarkers(TEMPLATE, markers!)
    expect(rendered).toContain('[SEM_VALOR:contexto_funcionalidade]')
  })
})
