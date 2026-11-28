// @vitest-environment node
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import { MySqlDevelopmentExecutionRepository, type SubtaskExecutionContext } from '../src/execution/DevelopmentExecutionRepository.js'
import type { LoopAbortSignal } from '../src/execution/ReadLoopGuard.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

// ---------------------------------------------------------------------------
// task-p2-1151 — integração do guardrail: WorkerLauncher devolve o sinal de
// abort SEM registrar falha de modelo; SubtaskExecutionConsumer requeue a
// subtarefa sem consumir tentativa (cap de requeues → bloqueio) via transação
// única do repositório. Nada aqui injeta mensagem na sessão (incidente 1137).
// ---------------------------------------------------------------------------

vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

const abortSignal: LoopAbortSignal = {
  reason: 're_read_loop', count: 6, path: '/worktree/src/big.ts',
  message: "Guardrail anti-releitura: 6ª leitura do mesmo arquivo '/worktree/src/big.ts' neste run.",
}

describe('WorkerLauncher — loopAbort do guardrail', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>
  let mockContext: PrimitiveContext

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js')
    mockContext = {
      taskId: 'task-p2-1151', subtaskId: 1646, executionId: 'exec-1', generation: 1,
      projectSlug: 'gerenteagentes', repoPath: '/repo',
      worktreePath: '/worktree', branchName: 'motor-v3/1151/1646/a1', agentId: 'programador',
      db: {}, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }
  })

  it('devolve o sinal após o wait SEM falha de modelo e sem validar build na sessão abortada', async () => {
    mocks.createSession.handler.mockImplementation(async (context: PrimitiveContext) => {
      context.sessionId = 'sess-9'
      context.sessionKey = 'agent:programador:dev-1151'
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'parou ::DONE::' } })
    const startRun = vi.fn()
    const consumeAbortSignal = vi.fn().mockReturnValue(abortSignal)
    const launcher = new WorkerLauncher({
      maxAttempts: 3, timeoutMs: 1000, sandboxRoot: '/tmp/sandbox',
      loopGuards: { startRun, consumeAbortSignal },
    })

    const result = await launcher.executeTask(mockContext, { header: 'faça', context: null } as never, ['modelo-a'], vi.fn())

    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ sessionId: 'sess-9', sessionKey: 'agent:programador:dev-1151' }),
      workspacePath: '/worktree', subtaskId: 1646,
    }))
    expect(result.loopAbort).toMatchObject({ reason: 're_read_loop', path: '/worktree/src/big.ts' })
    expect(result.success).toBe(false)
    // o run abortado NÃO vira falha de modelo nem passa pelas fases de gate
    expect(mocks.parseReply.handler).not.toHaveBeenCalled()
    expect(mocks.verifyGit.handler).not.toHaveBeenCalled()
    expect(mocks.runBuild.handler).not.toHaveBeenCalled()
    expect(mockContext.generation).toBe(1) // tentativa não consumida pela via de falha
  })

  it('sem sinal do guardrail o fluxo é o normal (regressão)', async () => {
    mocks.createSession.handler.mockImplementation(async (context: PrimitiveContext) => {
      context.sessionId = 'sess-10'
      context.sessionKey = 'agent:programador:dev-1152'
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'ok ::DONE::' } })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true })
    const launcher = new WorkerLauncher({
      maxAttempts: 3, timeoutMs: 1000, sandboxRoot: '/tmp/sandbox',
      loopGuards: { startRun: vi.fn(), consumeAbortSignal: vi.fn().mockReturnValue(null) },
    })

    const result = await launcher.executeTask(mockContext, { header: 'faça', context: null } as never, ['modelo-a'], vi.fn())

    expect(result.loopAbort).toBeUndefined()
    expect(result.success).toBe(true)
  })
})

describe('SubtaskExecutionConsumer — run abortado pelo guardrail', () => {
  const message: QueueMessage = {
    messageId: 'execute-1646', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-p2-1151',
    executionId: 'exec-1646', payload: { subtaskId: 1646, seq: 1 },
    timestamp: new Date().toISOString(), attempt: 1,
  }
  const execution: SubtaskExecutionContext = {
    taskId: 'task-p2-1151', databaseTaskId: 1151, projectId: 2, subtaskId: 1646, seq: 1,
    taskTitle: 'Guardrail', taskDescription: '', title: 'Implementar', scope: 'motor-v3',
    acceptanceCriteria: [], deliverables: [], projectSlug: 'gerenteagentes', repoPath: '/repo',
    baseBranch: 'base-desenvolvimento', buildCommand: 'npm run build', testCommand: 'npm test',
    agentId: 'gerenteagentes', workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null,
    completionKind: 'code_change', generation: 1,
  }
  const workerContext = { sessionKey: 'agent:programador:dev-1151', sessionId: 'sess-9' }

  function harness(opts: { action: 'requeued' | 'blocked' }) {
    const nextMessage: QueueMessage = {
      messageId: 'requeue-1', type: 'TASK_READY_FOR_PROGRAMMING', taskId: execution.taskId,
      executionId: 'exec-loop-requeue-1', payload: { subtaskId: 1646 }, timestamp: new Date().toISOString(), attempt: 1,
    }
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(execution),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn(),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn(),
      closeDevelopmentSession: vi.fn(),
      clearReadLoopIncidents: vi.fn(),
      handleLoopAbortedExecution: vi.fn().mockResolvedValue(
        opts.action === 'requeued'
          ? { action: 'requeued', nextMessage, requeueCount: 1 }
          : { action: 'blocked', nextMessage: { ...nextMessage, type: 'SUBTASK_EXECUTION_BLOCKED' }, requeueCount: 3 },
      ),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'b', baseCommit: 'abc' }) }
    const worker = {
      executeTask: vi.fn().mockImplementation(async (context: Record<string, unknown>) => {
        Object.assign(context, workerContext)
        return { success: false, attempts: 1, error: abortSignal.message, loopAbort: abortSignal }
      }),
    }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const loopGuards = { snapshot: vi.fn().mockReturnValue({ toolResultCharsTotal: 90_000, estimatedPromptTokensMax: null }), finalizeRun: vi.fn() }
    const consumer = new SubtaskExecutionConsumer(
      repository as never, worktrees as never, worker as never, {}, {}, logger,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, loopGuards as never,
    )
    return { repository, consumer, logger, loopGuards, worker }
  }

  it('requeue sem consumir tentativa: nada de recordModelFailure/finishExecution', async () => {
    const { repository, consumer, logger, loopGuards, worker } = harness({ action: 'requeued' })

    await consumer.handle(message)

    // (d) disciplina de leitura reforçada no prompt inicial montado (buildHardcodedPrompt)
    const promptSent = worker.executeTask.mock.calls[0]?.[1] as { header: string }
    expect(promptSent.header).toContain('Siga a disciplina de leitura de código do seu AGENTS.md')

    expect(repository.handleLoopAbortedExecution).toHaveBeenCalledWith(
      execution, message, abortSignal, expect.objectContaining({ toolResultCharsTotal: 90_000 }),
    )
    expect(repository.recordModelFailure).not.toHaveBeenCalled()
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(repository.closeDevelopmentSession).not.toHaveBeenCalled()
    expect(loopGuards.finalizeRun).toHaveBeenCalledWith('agent:programador:dev-1151')
    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'completed', outcome: 'executed', reasonCode: 're_read_loop',
      result: expect.objectContaining({ acao: 'requeued', requeueCount: 1, nextMessageType: 'TASK_READY_FOR_PROGRAMMING' }),
    }))
  })

  it('bloqueio ao estourar o teto: log com outcome failed e sem finishExecution', async () => {
    const { repository, consumer, logger } = harness({ action: 'blocked' })

    await consumer.handle(message)

    expect(repository.handleLoopAbortedExecution).toHaveBeenCalled()
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'completed', outcome: 'failed', result: expect.objectContaining({ acao: 'blocked' }),
    }))
  })
})

describe('DevelopmentExecutionRepository.handleLoopAbortedExecution — transação', () => {
  interface QueryEntry { sql: string; params: unknown[] }

  function makePool(opts: { subtaskStatus?: string; requeueCount?: number } = {}) {
    const queries: QueryEntry[] = []
    const query = vi.fn().mockImplementation((sqlText: string, params: unknown[] = []) => {
      const normalized = sqlText.replace(/\s+/g, ' ').trim()
      queries.push({ sql: normalized, params })
      if (normalized.startsWith('SELECT id, seq, status FROM subtarefas')) {
        return [[{ id: 1646, seq: 1, status: opts.subtaskStatus ?? 'running' }]]
      }
      if (normalized.startsWith('SELECT requeue_count FROM motor_read_loop_incidents')) {
        return [[{ requeue_count: opts.requeueCount ?? 1 }]]
      }
      if (normalized.startsWith('INSERT INTO bloqueios')) return [{ affectedRows: 1 }]
      if (normalized.startsWith('SELECT id FROM bloqueios')) return [[{ id: 88 }]]
      if (normalized.startsWith('INSERT INTO motor_outbox')) return [{ affectedRows: 1 }]
      return [[]]
    })
    const connection = { beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), query }
    return { pool: { getConnection: vi.fn().mockResolvedValue(connection), query } as never, queries, connection }
  }

  const execution: SubtaskExecutionContext = {
    taskId: 'task-p2-1151', databaseTaskId: 1151, projectId: 2, subtaskId: 1646, seq: 1,
    taskTitle: 'Guardrail', taskDescription: '', title: 'Implementar', scope: 'motor-v3',
    acceptanceCriteria: [], deliverables: [], projectSlug: 'gerenteagentes', repoPath: '/repo',
    baseBranch: 'base-desenvolvimento', buildCommand: 'npm run build', testCommand: 'npm test',
    agentId: 'gerenteagentes', workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null,
    completionKind: 'code_change', generation: 1,
  }
  const source: QueueMessage = {
    messageId: 'execute-1646', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: execution.taskId,
    executionId: 'exec-1646', payload: { subtaskId: 1646 }, timestamp: new Date().toISOString(), attempt: 1,
  }

  it('1º incidente: fecha sessão com métricas, incrementa contador e requeue TASK_READY_FOR_PROGRAMMING com raiz própria', async () => {
    const fake = makePool({ requeueCount: 1 })
    const repository = new MySqlDevelopmentExecutionRepository(fake.pool)

    const outcome = await repository.handleLoopAbortedExecution(
      execution, source,
      { reason: 're_read_loop', count: 6, path: '/worktree/src/big.ts', message: 'diag' },
      { toolResultCharsTotal: 220_000, estimatedPromptTokensMax: 41_000 },
    )

    expect(outcome.action).toBe('requeued')
    expect(outcome.nextMessage.type).toBe('TASK_READY_FOR_PROGRAMMING')
    expect(outcome.nextMessage.causationId).toBe(source.messageId)
    // regra incidente 1070: raiz própria — NUNCA herda correlationId da mensagem-fonte
    expect(outcome.nextMessage.correlationId).toBeUndefined()
    expect(outcome.nextMessage.payload).toMatchObject({
      subtaskId: 1646, alvo: '/worktree/src/big.ts', contagem: 6, reason: 're_read_loop_requeued', requeueCount: 1, maxRequeues: 2,
    })
    const sessionClose = fake.queries.find(q => q.sql.includes('UPDATE motor_agent_sessions'))
    expect(sessionClose?.sql).toContain('tool_result_chars_total=COALESCE(?, tool_result_chars_total)')
    expect(sessionClose?.params).toEqual(expect.arrayContaining(['re_read_loop', 220_000, 41_000, 1646]))
    expect(fake.queries.some(q => q.sql.startsWith('INSERT INTO motor_read_loop_incidents'))).toBe(true)
    const requeueUpdate = fake.queries.find(q => q.sql.startsWith('UPDATE subtarefas SET status='))
    expect(String(requeueUpdate?.params[0])).toContain('[read-loop-guard]')
    expect(String(requeueUpdate?.params[0])).toContain('/worktree/src/big.ts')
    expect(fake.queries.some(q => q.sql.startsWith('INSERT INTO motor_outbox') && String(q.params[1]).includes('TASK_READY_FOR_PROGRAMMING'))).toBe(true)
    // sem bloqueio e sem falha de modelo nesta via
    expect(fake.queries.some(q => q.sql.startsWith('INSERT INTO bloqueios'))).toBe(false)
    expect(fake.connection.commit).toHaveBeenCalledOnce()
  })

  it('incidente além do teto (2): bloqueia com diagnóstico + SUBTASK_EXECUTION_BLOCKED, sem requeue', async () => {
    const fake = makePool({ requeueCount: 3 })
    const repository = new MySqlDevelopmentExecutionRepository(fake.pool)

    const outcome = await repository.handleLoopAbortedExecution(
      execution, source,
      { reason: 're_read_loop', count: 6, path: '/worktree/src/big.ts', message: 'diag' },
      { toolResultCharsTotal: 500, estimatedPromptTokensMax: null },
    )

    expect(outcome.action).toBe('blocked')
    expect(outcome.requeueCount).toBe(3)
    const blockUpdate = fake.queries.find(q => q.sql.startsWith('UPDATE subtarefas SET status='))
    expect(blockUpdate?.sql).toContain("status='blocked'")
    expect(blockUpdate?.params).toContain(1646)
    expect(String(blockUpdate?.params[0])).toContain('Teto de 2 requeues consecutivos atingido')
    expect(fake.queries.some(q => q.sql.startsWith('INSERT INTO bloqueios') && (q.params as unknown[]).includes('read_loop_exhausted'))).toBe(true)
    expect(fake.queries.some(q => q.sql.startsWith('INSERT INTO motor_outbox') && String(q.params[1]).includes('SUBTASK_EXECUTION_BLOCKED'))).toBe(true)
    expect(fake.connection.commit).toHaveBeenCalledOnce()
  })

  it('tool_loop usa motivo/alvo próprios (fingerprint) e bloqueio tool_loop_exhausted no teto', async () => {
    const fake = makePool({ requeueCount: 3 })
    const repository = new MySqlDevelopmentExecutionRepository(fake.pool)

    const outcome = await repository.handleLoopAbortedExecution(
      execution, source,
      { reason: 'tool_loop', count: 5, toolName: 'bash', fingerprint: 'fp-123', message: 'diag' },
      null,
    )

    expect(outcome.action).toBe('blocked')
    const incidentInsert = fake.queries.find(q => q.sql.startsWith('INSERT INTO motor_read_loop_incidents'))
    expect(incidentInsert?.params.slice(0, 3)).toEqual([1646, 'tool_loop', 'fp-123'])
    expect(fake.queries.some(q => q.sql.startsWith('INSERT INTO bloqueios') && (q.params as unknown[]).includes('tool_loop_exhausted'))).toBe(true)
  })

  it('redelivery com subtarefa fora de running é ignorada (rollback, sem contador)', async () => {
    const fake = makePool({ subtaskStatus: 'completed' })
    const repository = new MySqlDevelopmentExecutionRepository(fake.pool)

    const outcome = await repository.handleLoopAbortedExecution(
      execution, source,
      { reason: 're_read_loop', count: 6, path: '/x.ts', message: 'diag' }, null,
    )

    expect(outcome.action).toBe('skipped')
    expect(fake.connection.rollback).toHaveBeenCalledOnce()
    expect(fake.queries.some(q => q.sql.startsWith('INSERT INTO motor_read_loop_incidents'))).toBe(false)
    expect(fake.queries.some(q => q.sql.startsWith('INSERT INTO motor_outbox'))).toBe(false)
  })

  it('conclusão bem-sucedida zera os incidentes consecutivos', async () => {
    const fake = makePool()
    const repository = new MySqlDevelopmentExecutionRepository(fake.pool)

    await repository.clearReadLoopIncidents(1646)

    const del = fake.queries.find(q => q.sql.startsWith('DELETE FROM motor_read_loop_incidents'))
    expect(del?.params).toEqual([1646])
  })
})
