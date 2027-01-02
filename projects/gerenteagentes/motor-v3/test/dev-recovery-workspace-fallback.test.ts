import { describe, expect, it, vi } from 'vitest'

/** task-p2-1425 / subtarefa 2599 — fallback canônico de workspace na recuperação de sessão DEV. */

const message = { messageId: 'execute-1', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-p6-845', executionId: 'execution-1', payload: { subtaskId: 901, seq: 1 }, timestamp: new Date().toISOString(), correlationId: 'corr-1', causationId: 'ready-1', attempt: 1 } as any

const contextBase = {
  taskId: 'task-p6-845', databaseTaskId: 845, projectId: 6, subtaskId: 901, seq: 1,
  taskTitle: '', taskDescription: '', title: '', scope: '', acceptanceCriteria: [], deliverables: [],
  projectSlug: 'admin-global', repoPath: '/repo', baseBranch: 'base-desenvolvimento',
  buildCommand: 'npm run build', testCommand: 'npm test', agentId: 'admin-global',
}

describe('recoverCompletedSession — rota canônica de workspace (tarefa 1425)', () => {
  async function makeConsumer(repositoryExtra?: Record<string, unknown>) {
    const mod = await import('../src/execution/SubtaskExecutionConsumer.js')
    const worker = { recoverCompletedTask: vi.fn().mockResolvedValue({ success: true, attempts: 1 }) }
    // Construtor posicional real; o repositório é injetado na posição 0.
    const consumer = new (mod.SubtaskExecutionConsumer as any)(repositoryExtra ?? {}, {} as never, worker as never, {}, {}, undefined)
    return { consumer, worker }
  }

  it('(a) resolve worktree da tabela de contextos quando subtarefas.workspace_* é NULL e registra a origem no log', async () => {
    const getExecutionContext = vi.fn().mockResolvedValue({ ...contextBase, workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null })
    const getRecoveryWorkspaceFallback = vi.fn().mockResolvedValue({ sourceContextId: 77, worktreePath: '/wt/901/a1', branchName: 'motor-v3/t-2599/a1' })
    const finishExecution = vi.fn().mockResolvedValue({ ...message, messageId: 'completed-fallback', type: 'SUBTASK_EXECUTION_COMPLETED' })
    const closeDevelopmentSession = vi.fn().mockResolvedValue(undefined)
    const operationLogger = { append: vi.fn().mockResolvedValue(undefined) }

    const { consumer, worker } = await makeConsumer({ getExecutionContext, getRecoveryWorkspaceFallback, finishExecution, closeDevelopmentSession })
    ;(consumer as any).operationLogger = operationLogger
    // Marco-base vem do merge-base (única fonte determinística fora de subtarefas);
    // no duplo não há git real, então a derivação é simulada no próprio método.
    const resolveRecoveryBaseCommit = vi.fn().mockResolvedValue('cafef00dmockbase')
    ;(consumer as any).resolveRecoveryBaseCommit = resolveRecoveryBaseCommit

    await consumer.recoverCompletedSession({ message, sessionId: 'session-recovered', sessionKey: 'dev-recovered', model: 'modelo-a', response: '::DONE::' })

    expect(getRecoveryWorkspaceFallback).toHaveBeenCalledWith('task-p6-845', 901)
    expect(resolveRecoveryBaseCommit).toHaveBeenCalledWith('/wt/901/a1', 'base-desenvolvimento')
    expect(worker.recoverCompletedTask.mock.calls[0][0]).toMatchObject({ worktreePath: '/wt/901/a1', branchName: 'motor-v3/t-2599/a1', baseCommitSha: 'cafef00dmockbase' })
    // Origem do fallback via campo aberto `result` (JSON livre) — sem migration.
    const entries = operationLogger.append.mock.calls.map(c => c[0]) as Array<Record<string, unknown>>
    const fallbackLog = entries.find(e => e.reasonCode === 'development_session_recovered_workspace_fallback')
    expect(fallbackLog).toBeDefined()
    expect((fallbackLog!.result as Record<string, unknown>).sourceContextId).toBe(77)
  })

  it('(c) workspace persistido em subtarefas vence — fallback nem é consultado', async () => {
    const recoveredContext = { ...contextBase, workspacePath: '/worktree-recovered', workspaceBranch: 'motor-v3/task/901/a1', workspaceBaseCommit: 'abc' }
    const getExecutionContext = vi.fn().mockResolvedValue(recoveredContext)
    const getRecoveryWorkspaceFallback = vi.fn()
    const finishExecution = vi.fn().mockResolvedValue({ ...message, messageId: 'completed-c', type: 'SUBTASK_EXECUTION_COMPLETED' })

    const { consumer, worker } = await makeConsumer({ getExecutionContext, getRecoveryWorkspaceFallback, finishExecution })

    await consumer.recoverCompletedSession({ message, sessionId: 'session-recovered', sessionKey: 'dev-recovered', model: 'modelo-a', response: '::DONE::' })

    expect(getRecoveryWorkspaceFallback).not.toHaveBeenCalled()
    expect(worker.recoverCompletedTask.mock.calls[0][0]).toMatchObject({ worktreePath: '/worktree-recovered', branchName: 'motor-v3/task/901/a1' })
  })

  it('(d) sem worktree em lugar nenhum mantém o erro canônico idêntico e não inventa valores', async () => {
    const getExecutionContext = vi.fn().mockResolvedValue({ ...contextBase, workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null })
    const getRecoveryWorkspaceFallback = vi.fn().mockResolvedValue(null)
    const { consumer } = await makeConsumer({ getExecutionContext, getRecoveryWorkspaceFallback })

    await expect(consumer.recoverCompletedSession({ message, sessionId: 's', sessionKey: 'k', model: 'm', response: '::DONE::' }))
      .rejects.toThrow('Subtarefa 901 sem worktree persistido para recuperação')
  })

  it('(e) fallback EXCLUSIVO da recuperação — claim normal (handle) nunca consulta getRecoveryWorkspaceFallback', async () => {
    const fs = await import('node:fs/promises')
    const src = await fs.readFile(new URL('../src/execution/SubtaskExecutionConsumer.ts', import.meta.url), 'utf8')
    const handleStart = src.indexOf('async handle(message:')
    const recoverStart = src.indexOf('async recoverCompletedSession(input:')
    expect(handleStart).toBeGreaterThan(-1)
    expect(recoverStart).toBeGreaterThan(handleStart)
    // Do início do claim até o início da recuperação não existe referência ao fallback.
    expect(src.slice(handleStart, recoverStart)).not.toContain('getRecoveryWorkspaceFallback')
  })

  it('(f) doubles legados sem o método novo continuam funcionando (guard typeof)', async () => {
    const recoveredContext = { ...contextBase, workspacePath: '/worktree-legacy', workspaceBranch: 'b', workspaceBaseCommit: 'abc' }
    const repository = { getExecutionContext: vi.fn().mockResolvedValue(recoveredContext), finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-legacy-double', type: 'SUBTASK_EXECUTION_COMPLETED' }), closeDevelopmentSession: vi.fn() }

    const mod = await import('../src/execution/SubtaskExecutionConsumer.js')
    const worker = { recoverCompletedTask: vi.fn().mockResolvedValue({ success: true, attempts: 1 }) }
    const consumer = new mod.SubtaskExecutionConsumer(repository as never, {} as never, worker as never, {}, {}, undefined)

    await consumer.recoverCompletedSession({ message, sessionId: 's', sessionKey: 'k', model: 'm', response: '::DONE::' })
    // Sem erro de "não é função": o guard typeof impede a chamada em doubles antigos.
    expect(worker.recoverCompletedTask).toHaveBeenCalled()
  })
})
