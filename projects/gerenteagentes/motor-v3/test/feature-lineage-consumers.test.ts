// @vitest-environment node
/**
 * GF6 — plugues de consumidor: SubtaskExecutionConsumer, TestRecoveryConsumer e
 * MonitorResolutionConsumer devem passar `feat/<slug>` como baseBranch efetivo
 * ao preparer quando `resolveTaskLineageBase` encontra vínculo; sem vínculo, o
 * argumento permanece idêntico ao histórico (sem `lineageFallbackBase`).
 */
import { describe, expect, it, vi } from 'vitest'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import { TestRecoveryConsumer } from '../src/testing/TestRecoveryConsumer.js'
import { MonitorResolutionConsumer } from '../src/monitor/MonitorResolutionConsumer.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const baseContext = {
  taskId: 'task-p2-1165', databaseTaskId: 1165, projectId: 2, subtaskId: 1715, seq: 1,
  taskTitle: 'GF6 linhagem', taskDescription: 'integração herda da feat', title: 'Plug de execução',
  scope: 'motor-v3', acceptanceCriteria: ['feat efetiva'], deliverables: ['código'],
  projectSlug: 'biblioteca-global', repoPath: '/repo/biblioteca-global',
  repoPathHost: '/home/alexandre/codigofonte/biblioteca-global', projectLayout: 'monorepo' as const,
  baseBranch: 'base-desenvolvimento', buildCommand: 'npm run build', testCommand: 'npm test',
  agentId: 'programador-senior', workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null,
  completionKind: 'code_change', generation: 1,
}

const linkedContext = { ...baseContext, funcionalidadeId: 71, funcionalidadeSlug: 'revisao-analista' }

const executionMessage: QueueMessage = {
  messageId: 'execute-gf6', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-p2-1165',
  executionId: 'exec-1', payload: { subtaskId: 1715, seq: 1 },
  timestamp: new Date().toISOString(), correlationId: 'corr-gf6', causationId: 'ready-gf6', attempt: 1,
}

function subtaskHarness(context: Record<string, unknown>, withLineage: boolean) {
  const repository = {
    getExecutionContext: vi.fn().mockResolvedValue(context),
    getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
    recordModelFailure: vi.fn().mockResolvedValue(undefined),
    recordWorkspace: vi.fn().mockResolvedValue(undefined),
    finishExecution: vi.fn().mockResolvedValue({ ...executionMessage, messageId: 'completed-gf6', type: 'SUBTASK_EXECUTION_COMPLETED' }),
  }
  const worktrees = {
    prepareIntegration: vi.fn().mockResolvedValue({
      path: '/integration', branch: 'motor-v3-work/integration-task-p2-1165', baseCommit: 'sha-base',
      integrationPath: '/integration', integrationBranch: 'motor-v3-work/integration-task-p2-1165',
      ...(withLineage
        ? {
          lineage: { status: 'up_to_date', baseRef: 'origin/feat/revisao-analista' },
          lineageRef: 'feat/revisao-analista',
        }
        : {}),
    }),
    prepare: vi.fn().mockResolvedValue({
      path: '/worktree', branch: 'motor-v3-work/subtask-task-p2-1165-1715-a1', baseCommit: 'sha-base',
      integrationPath: '/integration', integrationBranch: 'motor-v3-work/integration-task-p2-1165',
      ...(withLineage ? { lineageRef: 'feat/revisao-analista' } : {}),
    }),
  }
  const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, attempts: 1, postDevRunId: 92 }) }
  const logger = { append: vi.fn().mockResolvedValue(undefined) }
  const testGate = { request: vi.fn().mockResolvedValue({ id: 91, phase: 'baseline', status: 'passed', failures: [] }) }
  const consumer = new SubtaskExecutionConsumer(
    repository as never, worktrees as never, worker as never, {}, {}, logger, testGate as never,
  )
  return { repository, worktrees, worker, logger, consumer }
}

describe('SubtaskExecutionConsumer — linhagem feat (GF6)', () => {
  it('tarefa vinculada: prepareIntegration e prepare recebem feat/<slug> com fallback da base da entidade', async () => {
    const env = subtaskHarness(linkedContext, true)
    await env.consumer.handle(executionMessage)

    expect(env.worktrees.prepareIntegration).toHaveBeenCalledWith(expect.objectContaining({
      taskId: 'task-p2-1165', repoPath: '/repo/biblioteca-global', subtaskId: 1715,
      baseBranch: 'feat/revisao-analista', lineageFallbackBase: 'base-desenvolvimento',
    }))
    expect(env.worktrees.prepare).toHaveBeenCalledWith(expect.objectContaining({
      taskId: 'task-p2-1165', subtaskId: 1715,
      baseBranch: 'feat/revisao-analista', lineageFallbackBase: 'base-desenvolvimento',
    }))
    // O log do primitive registra o ref de linhagem usado.
    expect(env.logger.append).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'primitive', primitiveCode: 'prepare_integration_worktree',
      result: expect.objectContaining({ lineageRef: 'feat/revisao-analista' }),
    }))
    expect(env.logger.append).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'primitive', primitiveCode: 'sync_task_lineage',
      result: expect.objectContaining({ baseRef: 'origin/feat/revisao-analista' }),
    }))
  })

  it('tarefa sem vínculo: argumentos ao preparer idênticos ao histórico (sem lineageFallbackBase)', async () => {
    const env = subtaskHarness(baseContext, false)
    await env.consumer.handle(executionMessage)

    const integrationArgs = env.worktrees.prepareIntegration.mock.calls[0][0] as Record<string, unknown>
    expect(integrationArgs.baseBranch).toBe('base-desenvolvimento')
    expect(integrationArgs).not.toHaveProperty('lineageFallbackBase')
    const prepareArgs = env.worktrees.prepare.mock.calls[0][0] as Record<string, unknown>
    expect(prepareArgs.baseBranch).toBe('base-desenvolvimento')
    expect(prepareArgs).not.toHaveProperty('lineageFallbackBase')
    // Sem lineageRef no resultado mockado, o log não ganha a chave nova.
    const integrationLog = env.logger.append.mock.calls
      .map(call => call[0] as { primitiveCode?: string; result?: Record<string, unknown> })
      .find(entry => entry.primitiveCode === 'prepare_integration_worktree')
    expect(integrationLog?.result).not.toHaveProperty('lineageRef')
  })
})

describe('MonitorResolutionConsumer — linhagem feat (GF6)', () => {
  const blockerRow = {
    id: 45, tarefa_id: 1165, subtarefa_id: null,
    block_reason: 'deploy_failed', block_command: 'motor-v3:deploy:batch-1', block_excerpt: 'x',
  }

  function monitorHarness(contextRow: Record<string, unknown>) {
    const row = (extra: Record<string, unknown> = {}) => [[{ affectedRows: 1, insertId: 1, ...extra }], []]
    const pool = {
      query: vi.fn(async (sql: string) => {
        const normalized = String(sql).replace(/\s+/g, ' ')
        if (normalized.includes('FROM bloqueios b')) return [[blockerRow], []]
        if (normalized.includes('FROM tarefas t') && normalized.includes('projetos_captados')) return [[contextRow], []]
        if (normalized.includes('project_model_selection')) return [[{ model: 'gpt-5.6-sol' }], []]
        if (normalized.includes('FROM subtarefas')) return [[{ workspace_branch: 'motor-v3-work/subtask-x' }], []]
        return row()
      }),
      getConnection: vi.fn(async () => ({
        beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {},
        query: async () => row({ insertId: 1 }),
      })),
    } as never
    const prepareIntegration = vi.fn(async () => ({
      path: '/integration', branch: 'motor-v3-work/integration-task-x', baseCommit: 'sha',
      integrationPath: '/integration', integrationBranch: 'motor-v3-work/integration-task-x',
    }))
    const worker = { executeTask: vi.fn(async () => ({
      success: true, model: 'gpt-5.6-sol', attempts: 1,
      response: ['STATUS: RESOLVIDO', 'ORIGEM: MOTOR', '', 'CAUSA:', 'Causa.', '', 'MENSAGEM_CHAT:', 'Mensagem.'].join('\n'),
    })) }
    const prompts = { resolve: vi.fn(async () => ({
      text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1,
    })) }
    const eventsSink = { record: vi.fn(async () => {}) }
    const notifier = { notify: vi.fn(async () => {}) }
    const consumer = new MonitorResolutionConsumer(pool, { prepareIntegration } as never, worker as never, prompts as never, eventsSink as never, undefined, undefined, notifier as never)
    return { consumer, prepareIntegration }
  }

  const monitorMessage = {
    messageId: 'blocked-gf6', type: 'TASK_BLOCKED', taskId: 'task-p2-1165', executionId: 'exec-1',
    payload: { blockReason: 'deploy_failed', databaseTaskId: 1165 },
    timestamp: new Date().toISOString(), correlationId: 'corr-gf6', causationId: 'ready-gf6', attempt: 1,
  } as QueueMessage

  it('tarefa vinculada: prepareIntegration recebe feat/<slug> e o fallback da base', async () => {
    const env = monitorHarness({
      database_task_id: 1165, task_id: 'task-p2-1165', titulo: 'GF6', projeto_id: 2,
      project_slug: 'biblioteca-global', repo_path: '/repo/biblioteca-global',
      branch_trabalho: 'base-desenvolvimento', funcionalidade_id: 71, funcionalidade_slug: 'revisao-analista',
      build_command: 'npm run build', unit_test_command: 'npm test', agent_id: 'agent', paused_at: null,
    })
    await env.consumer.handle(monitorMessage)
    expect(env.prepareIntegration).toHaveBeenCalledWith({
      taskId: 'task-p2-1165', repoPath: '/repo/biblioteca-global',
      baseBranch: 'feat/revisao-analista', lineageFallbackBase: 'base-desenvolvimento',
    })
  })

  it('tarefa sem vínculo: chamada idêntica ao formato histórico (três chaves)', async () => {
    const env = monitorHarness({
      database_task_id: 1165, task_id: 'task-p2-1165', titulo: 'GF6', projeto_id: 2,
      project_slug: 'biblioteca-global', repo_path: '/repo/biblioteca-global',
      branch_trabalho: 'base-desenvolvimento', funcionalidade_id: null, funcionalidade_slug: null,
      build_command: 'npm run build', unit_test_command: 'npm test', agent_id: 'agent', paused_at: null,
    })
    await env.consumer.handle(monitorMessage)
    expect(env.prepareIntegration).toHaveBeenCalledWith({
      taskId: 'task-p2-1165', repoPath: '/repo/biblioteca-global', baseBranch: 'base-desenvolvimento',
    })
  })
})

describe('TestRecoveryConsumer — linhagem feat (GF6)', () => {
  function recoveryHarness(row: Record<string, unknown>) {
    const pool = {
      query: vi.fn(async (sql: string) => {
        const normalized = String(sql).replace(/\s+/g, ' ')
        if (normalized.includes('FROM test_recovery_attempts r')) return [[row], []]
        if (normalized.includes('project_model_selection')) return [[{ model: 'monitor-a' }], []]
        return [[{ affectedRows: 1, insertId: 77 }], []]
      }),
      getConnection: vi.fn(async () => ({
        beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {},
        query: async () => [[{ affectedRows: 1, insertId: 77 }], []],
      })),
    } as never
    const prepare = vi.fn(async () => ({
      path: '/recovery-wt', branch: 'motor-v3-work/integration-recovery', baseCommit: 'sha',
      integrationPath: '/recovery-wt', integrationBranch: 'motor-v3-work/integration-recovery',
    }))
    const worker = { executeTask: vi.fn(async () => ({ success: false, error: 'monitor esgotou tentativas' })) }
    const testGate = { request: vi.fn() }
    const consumer = new TestRecoveryConsumer(pool, { prepare } as never, worker as never, {}, {}, testGate as never)
    return { consumer, prepare, pool }
  }

  const recoveryMessage = {
    messageId: 'recovery-gf6', type: 'TEST_BASELINE_RECOVERY_REQUESTED', taskId: 'task-p2-1165',
    executionId: 'exec-r', payload: { recoveryId: 301 },
    timestamp: new Date().toISOString(), correlationId: 'corr-r', causationId: 'ready-r', attempt: 1,
  } as QueueMessage

  const recoveryRow = {
    recovery_id: 301, project_id: 2, task_database_id: 1165, task_id: 'task-p2-1165',
    task_title: 'GF6', project_slug: 'biblioteca-global', repo_path: '/repo/biblioteca-global',
    branch_trabalho: 'base-desenvolvimento', build_command: 'npm run build', unit_test_command: 'npm test',
    agent_id: 'agent', source_test_run_id: 555, failures_text: 'suite: falha',
  }

  it('recuperação de tarefa vinculada: prepare recebe feat/<slug> e o fallback da base', async () => {
    const env = recoveryHarness({ ...recoveryRow, funcionalidade_id: 71, funcionalidade_slug: 'revisao-analista' })
    await env.consumer.handle(recoveryMessage)
    expect(env.prepare).toHaveBeenCalledWith({
      taskId: 'task-p2-1165-test-recovery-301', subtaskId: 301, repoPath: '/repo/biblioteca-global',
      baseBranch: 'feat/revisao-analista', lineageFallbackBase: 'base-desenvolvimento',
    })
  })

  it('recuperação sem vínculo: argumentos idênticos ao histórico', async () => {
    const env = recoveryHarness({ ...recoveryRow, funcionalidade_id: null, funcionalidade_slug: null })
    await env.consumer.handle(recoveryMessage)
    expect(env.prepare).toHaveBeenCalledWith({
      taskId: 'task-p2-1165-test-recovery-301', subtaskId: 301, repoPath: '/repo/biblioteca-global',
      baseBranch: 'base-desenvolvimento',
    })
  })
})
