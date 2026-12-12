// @vitest-environment node
// ---------------------------------------------------------------------------
// Modo urgente (Fase B) — ramificação do TaskCoordinator (plano sintético sem
// análise) e varredura de lock órfã no ActiveExecutionSweeper.
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import { MessageBus } from '../src/bus/MessageBus.js'
import {
  TaskCoordinator,
  type TaskCoordinatorRepository,
  type TaskSnapshot,
} from '../src/coordinator/index.js'
import { ActiveExecutionSweeper } from '../src/monitor/ActiveExecutionSweeper.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-1', title: 'Tarefa', description: 'Descrição', taskType: 'desenvolvimento', agentId: 'agent-1',
    projectSlug: 'projeto', repoPath: '/tmp/projeto', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0, ...overrides,
  }
}

function command(): QueueMessage {
  return createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-1', executionId: 'source-exec', payload: {} })
}

const planOutcome = {
  kind: 'plan' as const,
  subtasks: [{ seq: 1, titulo: 'Subtarefa', scope: 'Escopo', acceptanceCriteria: ['OK'], deliverables: ['Entrega'], requirementsCovered: ['REQ-1'], dependsOn: [] }],
  coverage: { requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement: 'REQ-1', coveredBy: [1] }] },
}

function setupCoordinator(snapshot: TaskSnapshot | null, repositoryOverrides: Partial<TaskCoordinatorRepository> = {}) {
  const bus = new MessageBus()
  const repository: TaskCoordinatorRepository = {
    getTask: vi.fn(async () => snapshot),
    claimAnalysis: vi.fn(async () => true),
    releaseAnalysisClaim: vi.fn(async () => {}),
    persistAnalysis: vi.fn(async () => {}),
    ...repositoryOverrides,
  }
  const runner = { start: vi.fn(async () => planOutcome) }
  const coordinator = new TaskCoordinator(repository, runner, bus, {})
  return { bus, repository, runner, coordinator }
}

describe('TaskCoordinator — lane urgente', () => {
  it('urgente pula a análise: cria plano sintético único e emite TASK_READY com motivo urgent_direct', async () => {
    const ensureUrgentPlan = vi.fn(async () => ({ subtaskCount: 1, created: true }))
    const { coordinator, repository, runner, bus } = setupCoordinator(task({ urgente: true }), { ensureUrgentPlan })
    const ready = vi.fn()
    bus.on('EVENT_TASK_READY_FOR_PROGRAMMING', ready)

    await coordinator.handle(command())

    expect(repository.claimAnalysis).not.toHaveBeenCalled()
    expect(runner.start).not.toHaveBeenCalled()
    expect(ensureUrgentPlan).toHaveBeenCalledWith('task-1')
    expect(ready).toHaveBeenCalled()
    const emitted = ready.mock.calls[0][0] as { payload: Record<string, unknown> }
    expect(emitted.payload).toMatchObject({ reason: 'urgent_direct', subtaskCount: 1, urgente: true })
  })

  it('reentrega urgente com plano existente cai no caminho idempotente plan_exists (sem duplicar subtarefa)', async () => {
    const ensureUrgentPlan = vi.fn(async () => ({ subtaskCount: 1, created: false }))
    const { coordinator, bus } = setupCoordinator(task({ urgente: true, subtaskCount: 1 }), { ensureUrgentPlan })
    const ready = vi.fn()
    bus.on('EVENT_TASK_READY_FOR_PROGRAMMING', ready)

    await coordinator.handle(command())

    expect(ensureUrgentPlan).not.toHaveBeenCalled()
    const emitted = ready.mock.calls[0][0] as { payload: Record<string, unknown> }
    expect(emitted.payload).toMatchObject({ reason: 'plan_exists' })
  })

  it('urgente com motor sem capacidade ensureUrgentPlan falha explicitamente (nunca cai na análise)', async () => {
    const { coordinator, runner } = setupCoordinator(task({ urgente: true }))
    await expect(coordinator.handle(command())).rejects.toThrow(/ensureUrgentPlan/)
    expect(runner.start).not.toHaveBeenCalled()
  })

  it('tarefa não urgente nunca toca a lane urgente', async () => {
    const ensureUrgentPlan = vi.fn(async () => ({ subtaskCount: 1, created: true }))
    const { coordinator, repository } = setupCoordinator(task({ urgente: false }), { ensureUrgentPlan })

    await coordinator.handle(command())

    expect(ensureUrgentPlan).not.toHaveBeenCalled()
    expect(repository.claimAnalysis).toHaveBeenCalled()
  })
})

describe('ActiveExecutionSweeper — lock urgente órfã', () => {
  function poolFake(options: { urgentReleased?: number } = {}) {
    const sqls: Array<{ sql: string; params?: unknown[] }> = []
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      sqls.push({ sql, params })
      if (sql.includes('UPDATE motor_deploy_lock')) return [{ affectedRows: options.urgentReleased ?? 0 }]
      if (sql.includes('DELETE FROM motor_active_executions')) return [{ affectedRows: 0 }]
      if (sql.includes('COUNT(*) AS remaining')) return [[{ remaining: 0 }]]
      return [[]]
    }) as any
    const conn = {
      query,
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
    }
    return { pool: { query, getConnection: vi.fn(async () => conn) } as any, sqls }
  }

  it('emite a varredura da lock urgente com join tolerante a external_id/id e janela de graça', async () => {
    const { pool, sqls } = poolFake()
    const sweeper = new ActiveExecutionSweeper(pool, {})
    await sweeper.reconcile()

    const urgentSweep = sqls.find(entry => entry.sql.includes('UPDATE motor_deploy_lock'))
    expect(urgentSweep).toBeDefined()
    expect(urgentSweep!.sql).toContain("l.locked_by LIKE 'urgente-%'")
    expect(urgentSweep!.sql).toContain('SUBSTRING(l.locked_by, 9)')
    expect(urgentSweep!.sql).toContain('CAST(t.id AS CHAR)')
    expect(urgentSweep!.sql).toContain("s.status = 'running'")
    expect(urgentSweep!.params).toEqual([120])
  })

  it('urgentLockGraceMs=0 desliga a varredura (escape hatch operacional)', async () => {
    const { pool, sqls } = poolFake()
    const sweeper = new ActiveExecutionSweeper(pool, { urgentLockGraceMs: 0 })
    await sweeper.reconcile()

    expect(sqls.some(entry => entry.sql.includes('UPDATE motor_deploy_lock'))).toBe(false)
  })
})
