// @vitest-environment node
/**
 * task-p2-1387 (bug A — subtarefa 1): o snapshot de `getTask` é lido ANTES do
 * claim e traz `reservedProvider`/`reservedModel` NULL/stale. O claim é quem
 * reserva o par via `selectProviderChainPair` e grava em
 * `task_runtime_facts.provider`/`reserved_model`. Sem propagar esse par para o
 * `analysisTask` entregue ao runner (start e resumeClarification), a cadeia
 * ANALYST cai de volta na ordem 1 (modelo saturado) e o re-check de capacidade
 * cross-provider (`isCrossProviderFallback`) nunca roda.
 *
 * Precedência: par do claim > snapshot de getTask. Único ordenador de cadeia
 * continua sendo `orderChainFromReserved` (analysis/AnalystModelChain.ts) — o
 * coordenador apenas entrega a reserva.
 */
import { describe, expect, it, vi } from 'vitest'
import { MessageBus } from '../src/bus/MessageBus.js'
import { TaskCoordinator, type TaskCoordinatorRepository, type TaskSnapshot } from '../src/coordinator/index.js'
import { createAnalystModelChainResolver } from '../src/analysis/AnalystModelChain.js'
import { createQueueMessage } from '../src/queue/index.js'

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  // Snapshot lido ANTES do claim: reserva ausente/NULL (estado real do bug).
  return {
    taskId: 'task-1', title: 'Tarefa', description: 'Descrição', taskType: 'desenvolvimento', agentId: 'agent-1',
    projectSlug: 'gerenteagentes', repoPath: '/tmp/projeto', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0,
    ...overrides,
  }
}

const PLAN_OUTCOME = {
  kind: 'plan' as const,
  subtasks: [{ seq: 1, titulo: 'Sub', scope: 'Escopo', acceptanceCriteria: ['OK'], deliverables: ['Entrega'], requirementsCovered: ['REQ-1'], dependsOn: [] }],
  coverage: { requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement: 'REQ-1', coveredBy: [1] }] },
}

function setup(snapshot: TaskSnapshot | null = task(), claimed: unknown = true) {
  const bus = new MessageBus()
  const repository: TaskCoordinatorRepository = {
    getTask: vi.fn(async () => snapshot),
    claimAnalysis: vi.fn(async () => claimed as any),
    releaseAnalysisClaim: vi.fn(async () => {}),
    persistAnalysis: vi.fn(async () => {}),
  }
  const runner = { start: vi.fn(async () => PLAN_OUTCOME) }
  const coordinator = new TaskCoordinator(repository, runner, bus, {})
  return { bus, repository, runner, coordinator }
}

/** Cadeia ANALYST com ordem 1 saturada (llama-cpu-qwen4, limite 1) e ordem 2 livre. */
const ANALYST_CHAIN = ['qwen4-35b-a3b-cpu', 'deepseek-v4-flash', 'qwen4-35b-a3b-cpu']

describe('bug A — claim de análise propaga o par reservado ao runner', () => {
  it('(a) reserva na ordem 2 com a ordem 1 saturada: o primeiro candidato efetivo é o modelo RESERVADO e o task do runner carrega o par', async () => {
    const { coordinator, runner } = setup(task({ reservedProvider: null, reservedModel: null }), {
      provider: 'deepseek', reservedModel: 'deepseek-v4-flash',
    })

    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-1', executionId: 'src', payload: {} }))

    const delivered = runner.start.mock.calls[0]?.[0] as TaskSnapshot | undefined
    expect(delivered).toBeDefined()
    // Par do claim (nunca o snapshot stale/NULL).
    expect(delivered!.reservedProvider).toBe('deepseek')
    expect(delivered!.reservedModel).toBe('deepseek-v4-flash')

    // O único ordenador de cadeia (orderChainFromReserved sobre reservedModel)
    // devolve o modelo reservado como primeiro candidato efetivo.
    const resolve = createAnalystModelChainResolver({ query: vi.fn(async () => [ANALYST_CHAIN.map(model => ({ model })), []]) } as any)
    const chain = await resolve(delivered!)
    expect(chain[0]).toBe('deepseek-v4-flash')
    expect(chain[0]).not.toBe('qwen4-35b-a3b-cpu')
  })

  it('par do claim tem precedência sobre o snapshot de getTask (nunca o snapshot stale)', async () => {
    const { coordinator, runner } = setup(
      task({ reservedProvider: 'llama-cpu-qwen4', reservedModel: 'qwen4-35b-a3b-cpu' }),
      { provider: 'deepseek', reservedModel: 'deepseek-v4-flash' },
    )

    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-1', executionId: 'src', payload: {} }))

    expect(runner.start).toHaveBeenCalledWith(
      expect.objectContaining({ reservedProvider: 'deepseek', reservedModel: 'deepseek-v4-flash' }),
      expect.any(String),
    )
  })

  it('claim booleano legado (true) preserva o comportamento antigo: snapshot intacto', async () => {
    const { coordinator, runner } = setup(task({ reservedProvider: 'llama', reservedModel: 'modelo-x' }), true)

    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-1', executionId: 'src', payload: {} }))

    expect(runner.start).toHaveBeenCalledWith(
      expect.objectContaining({ reservedProvider: 'llama', reservedModel: 'modelo-x' }),
      expect.any(String),
    )
  })

  it('retomada por clarificação também recebe o par do claim (resumeClarification)', async () => {
    const { coordinator, runner } = setup(task({ reservedProvider: null, reservedModel: null }), {
      provider: 'deepseek', reservedModel: 'deepseek-v4-flash',
    })
    const resumeClarification = vi.fn(async () => PLAN_OUTCOME)
    ;(runner as any).resumeClarification = resumeClarification

    const checkpoints = {
      findPendingClarificationCheckpoint: vi.fn(async () => null),
      insertClarificationCheckpoint: vi.fn(async () => ({ id: 1 })),
      consumeClarificationCheckpoint: vi.fn(async () => {}),
      supersedePendingClarificationCheckpoints: vi.fn(async () => {}),
    }
    ;(coordinator as any).checkpoints = checkpoints

    await coordinator.handle(createQueueMessage({
      type: 'TASK_RESUME_REQUESTED', taskId: 'task-1', executionId: 'src',
      payload: { reason: 'clarification_response' },
    }))

    // Com checkpoint ausente o coordinator cai em runner.start — em ambos os
    // caminhos o par do claim precisa estar no task entregue.
    const delivered = (runner.start.mock.calls[0]?.[0] ?? resumeClarification.mock.calls[0]?.[0]) as TaskSnapshot | undefined
    expect(delivered).toBeDefined()
    expect(delivered!.reservedProvider).toBe('deepseek')
    expect(delivered!.reservedModel).toBe('deepseek-v4-flash')
  })

  it('claim recusado (false) não entrega par ao runner nem executa análise', async () => {
    const { coordinator, runner } = setup(task(), false)

    await coordinator.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-1', executionId: 'src', payload: {} }))

    expect(runner.start).not.toHaveBeenCalled()
  })
})
