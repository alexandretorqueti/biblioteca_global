import { describe, expect, it, vi } from 'vitest'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import type { PrimitiveContext } from '../src/primitives/types.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'
import type { TestRunResult } from '../src/testing/index.js'

const message: QueueMessage = {
  messageId: 'exec-nocode-1',
  type: 'SUBTASK_EXECUTION_REQUESTED',
  taskId: '1459',
  executionId: 'exec-subtask-1459-2669-1',
  payload: { subtaskId: 2669, seq: 3 },
  timestamp: new Date().toISOString(),
  correlationId: 'corr-1459',
  causationId: 'ready-1459',
  attempt: 1,
}

const noCodeContext = {
  taskId: '1459',
  databaseTaskId: 1459,
  projectId: 640,
  subtaskId: 2669,
  seq: 3,
  taskTitle: 'Documentar fronteira tarefas × tarefas-com-status',
  taskDescription: 'Atualizar CONTRATOS_API.md',
  title: 'Documentar CONTRATOS_API.md',
  scope: 'projects/gerenteagentes/CONTRATOS_API.md',
  acceptanceCriteria: ['Fronteira documentada'],
  deliverables: ['CONTRATOS_API.md atualizado'],
  projectSlug: 'gerenteagentes',
  repoPath: '/repo',
  baseBranch: 'base-desenvolvimento',
  buildCommand: 'npm run build',
  testCommand: 'cd projects/gerenteagentes/motor-v3 && npx vitest run',
  agentId: 'programador-senior',
  completionKind: 'no_code_change',
  workspacePath: '/wt/1459/2669/a1',
  workspaceBranch: 'motor-v3-work/subtask-1459-2669-a1',
  workspaceBaseCommit: 'd48f5e9a',
}

function passedBaseline(id = 701): TestRunResult {
  return {
    id,
    phase: 'baseline',
    status: 'passed',
    comparisonStatus: 'no_regression',
    exitCode: 0,
    failures: [],
    newFailures: [],
    preExistingFailures: [],
    resolvedFailures: [],
    stdout: '',
    stderr: '',
  }
}

function passedPostDev(id = 702, phase: 'post_dev' | 'rework' = 'post_dev'): TestRunResult {
  return {
    id,
    phase,
    status: 'passed',
    comparisonStatus: 'no_regression',
    exitCode: 0,
    failures: [],
    newFailures: [],
    preExistingFailures: [],
    resolvedFailures: [],
    stdout: '',
    stderr: '',
  }
}

function envFailedBaseline(id = 703): TestRunResult {
  return {
    id,
    phase: 'baseline',
    status: 'failed',
    comparisonStatus: 'inconclusive',
    exitCode: 1,
    failures: [
      {
        suite: 'test/funcionalidades-crud.test.ts',
        errorType: 'Error',
        normalizedMessage: "Cannot find package '@nestjs/common'",
      },
    ],
    newFailures: [],
    preExistingFailures: [],
    resolvedFailures: [],
    stdout: '',
    stderr: '',
  }
}

function makeDeps() {
  const repository = {
    getExecutionContext: vi.fn().mockResolvedValue(noCodeContext),
    getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
    recordModelFailure: vi.fn().mockResolvedValue(undefined),
    recordWorkspace: vi.fn().mockResolvedValue(undefined),
    finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-1', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    completeNoCodeExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'nocode-1', type: 'SUBTASK_NO_CODE_COMPLETED' }),
    closeDevelopmentSession: vi.fn().mockResolvedValue(undefined),
    clearReadLoopIncidents: vi.fn().mockResolvedValue(undefined),
  }
  const worktrees = {
    prepare: vi.fn().mockResolvedValue({
      path: '/wt/1459/2669/a1',
      branch: 'motor-v3-work/subtask-1459-2669-a1',
      baseCommit: 'd48f5e9a',
      integrationPath: '/wt/1459/integration',
      integrationBranch: 'motor-v3-work/integration-1459',
      recoveries: [],
    }),
    prepareIntegration: vi.fn().mockResolvedValue({
      path: '/wt/1459/integration',
      branch: 'motor-v3-work/integration-1459',
      baseCommit: 'd48f5e9a',
      integrationPath: '/wt/1459/integration',
      integrationBranch: 'motor-v3-work/integration-1459',
      recoveries: [],
    }),
  }
  const environmentPreparer = {
    prepare: vi.fn().mockResolvedValue(['root']),
  }
  const testGate = {
    request: vi.fn(),
  }
  const logger = { append: vi.fn().mockResolvedValue(undefined) }
  return { repository, worktrees, environmentPreparer, testGate, logger }
}

describe('SubtaskExecutionConsumer — noCode com diff real (bloqueio 5497)', () => {
  it('handle: noCode com hasChanges=true prepara baseline sob demanda, prepara ambiente e roteia para finishExecution', async () => {
    const { repository, worktrees, environmentPreparer, testGate, logger } = makeDeps()
    const callOrder: string[] = []
    worktrees.prepareIntegration.mockImplementation(async () => {
      callOrder.push('prepareIntegration')
      return {
        path: '/wt/1459/integration',
        branch: 'motor-v3-work/integration-1459',
        baseCommit: 'd48f5e9a',
        integrationPath: '/wt/1459/integration',
        integrationBranch: 'motor-v3-work/integration-1459',
        recoveries: [],
      }
    })
    environmentPreparer.prepare.mockImplementation(async (workspacePath: string) => {
      callOrder.push(`env:${workspacePath}`)
      return ['root']
    })
    testGate.request.mockImplementation(async (req: { phase: string; baselineRunId?: number }) => {
      callOrder.push(`gate:${req.phase}:${req.baselineRunId ?? 'none'}`)
      return req.phase === 'baseline' ? passedBaseline(701) : passedPostDev(702, 'post_dev')
    })

    const worker = {
      executeTask: vi.fn().mockImplementation(async (
        ctx: PrimitiveContext,
        _prompt: unknown,
        _models: unknown,
        _onModelFailure: unknown,
        runGate?: (gateCtx: PrimitiveContext, phase: 'post_dev' | 'rework') => Promise<{ success: boolean }>,
      ) => {
        // Preflight NÃO deve ter chamado prepareIntegration antes do worker rodar
        expect(worktrees.prepareIntegration).not.toHaveBeenCalled()
        expect(runGate).toBeTypeOf('function')
        const gateRes = await runGate!(ctx, 'post_dev')
        expect(gateRes.success).toBe(true)
        return { success: true, response: 'CONTRATOS_API.md atualizado ::DONE::', hasChanges: true, buildPassed: true, attempts: 1 }
      }),
      recoverCompletedTask: vi.fn(),
    }

    const consumer = new SubtaskExecutionConsumer(
      repository as never, worktrees as never, worker as never, {}, {}, logger,
      testGate as never, environmentPreparer as never,
    )
    await consumer.handle(message)

    expect(callOrder).toEqual([
      'prepareIntegration',
      'env:/wt/1459/integration',
      'gate:baseline:none',
      'env:/wt/1459/2669/a1',
      'gate:post_dev:701',
    ])
    expect(environmentPreparer.prepare).toHaveBeenCalledWith('/wt/1459/2669/a1')
    expect(repository.finishExecution).toHaveBeenCalledWith(
      noCodeContext, message, expect.objectContaining({ success: true, hasChanges: true }),
    )
    expect(repository.completeNoCodeExecution).not.toHaveBeenCalled()
  })

  it('handle: noCode com hasChanges=false não roda baseline/ambiente/gate e conclui via completeNoCodeExecution', async () => {
    const { repository, worktrees, environmentPreparer, testGate, logger } = makeDeps()
    const worker = {
      executeTask: vi.fn().mockResolvedValue({
        success: true, response: 'Nada a alterar ::DONE:: ::NO_CHANGES::', hasChanges: false, buildPassed: true, attempts: 1,
      }),
      recoverCompletedTask: vi.fn(),
    }

    const consumer = new SubtaskExecutionConsumer(
      repository as never, worktrees as never, worker as never, {}, {}, logger,
      testGate as never, environmentPreparer as never,
    )
    await consumer.handle(message)

    expect(worktrees.prepareIntegration).not.toHaveBeenCalled()
    expect(environmentPreparer.prepare).not.toHaveBeenCalled()
    expect(testGate.request).not.toHaveBeenCalled()
    expect(repository.completeNoCodeExecution).toHaveBeenCalled()
    expect(repository.finishExecution).not.toHaveBeenCalled()
  })

  it('recoverCompletedSession: noCode com hasChanges=true recebe runGate, roda baseline sob demanda e roteia para finishExecution', async () => {
    const { repository, worktrees, environmentPreparer, testGate, logger } = makeDeps()
    testGate.request.mockImplementation(async (req: { phase: string }) => (
      req.phase === 'baseline' ? passedBaseline(711) : passedPostDev(712, 'post_dev')
    ))

    const worker = {
      executeTask: vi.fn(),
      recoverCompletedTask: vi.fn().mockImplementation(async (
        ctx: PrimitiveContext,
        _response: string,
        runGate?: (gateCtx: PrimitiveContext, phase: 'post_dev' | 'rework') => Promise<{ success: boolean }>,
      ) => {
        expect(runGate).toBeTypeOf('function')
        const gateRes = await runGate!(ctx, 'post_dev')
        expect(gateRes.success).toBe(true)
        return { success: true, response: 'Doc atualizada ::DONE::', hasChanges: true, buildPassed: true, attempts: 1 }
      }),
    }

    const consumer = new SubtaskExecutionConsumer(
      repository as never, worktrees as never, worker as never, {}, {}, logger,
      testGate as never, environmentPreparer as never,
    )
    await consumer.recoverCompletedSession({
      message,
      response: 'Doc atualizada ::DONE::',
      sessionId: 'sess-4511',
      sessionKey: 'agent:programador-senior:dev-1459-s2669',
      model: 'qwen4-35b-a3b',
    })

    expect(worktrees.prepareIntegration).toHaveBeenCalledTimes(1)
    expect(environmentPreparer.prepare).toHaveBeenCalledWith('/wt/1459/integration')
    expect(environmentPreparer.prepare).toHaveBeenCalledWith('/wt/1459/2669/a1', { allowBaseWorkspace: undefined })
    expect(testGate.request).toHaveBeenCalledWith(expect.objectContaining({ phase: 'baseline' }), message)
    expect(testGate.request).toHaveBeenCalledWith(expect.objectContaining({ phase: 'post_dev', baselineRunId: 711 }), message)
    expect(repository.finishExecution).toHaveBeenCalledWith(
      noCodeContext, message, expect.objectContaining({ success: true, hasChanges: true }),
    )
    expect(repository.completeNoCodeExecution).not.toHaveBeenCalled()
  })

  it('reutiliza baselineRunId entre post_dev e rework na mesma execução', async () => {
    const { repository, worktrees, environmentPreparer, testGate, logger } = makeDeps()
    testGate.request.mockImplementation(async (req: { phase: string }) => (
      req.phase === 'baseline' ? passedBaseline(721) : passedPostDev(722, req.phase as 'post_dev' | 'rework')
    ))

    const worker = {
      executeTask: vi.fn().mockImplementation(async (
        ctx: PrimitiveContext,
        _prompt: unknown,
        _models: unknown,
        _onModelFailure: unknown,
        runGate?: (gateCtx: PrimitiveContext, phase: 'post_dev' | 'rework') => Promise<{ success: boolean }>,
      ) => {
        expect(runGate).toBeTypeOf('function')
        const first = await runGate!(ctx, 'post_dev')
        const second = await runGate!(ctx, 'rework')
        expect(first.success).toBe(true)
        expect(second.success).toBe(true)
        return { success: true, response: 'OK ::DONE::', hasChanges: true, buildPassed: true, attempts: 2 }
      }),
      recoverCompletedTask: vi.fn(),
    }

    const consumer = new SubtaskExecutionConsumer(
      repository as never, worktrees as never, worker as never, {}, {}, logger,
      testGate as never, environmentPreparer as never,
    )
    await consumer.handle(message)

    expect(worktrees.prepareIntegration).toHaveBeenCalledTimes(1)
    expect(testGate.request.mock.calls.filter(call => call[0].phase === 'baseline')).toHaveLength(1)
    expect(testGate.request.mock.calls.filter(call => call[0].phase === 'post_dev')).toHaveLength(1)
    expect(testGate.request.mock.calls.filter(call => call[0].phase === 'rework')).toHaveLength(1)
    expect(testGate.request).toHaveBeenNthCalledWith(3, expect.objectContaining({ phase: 'rework', baselineRunId: 721 }), message)
  })

  it('falha de ambiente persistente no baseline sob demanda retorna retryableByDeveloper=false sem rodar post_dev', async () => {
    const { repository, worktrees, environmentPreparer, testGate, logger } = makeDeps()
    testGate.request.mockResolvedValue(envFailedBaseline(731))

    let gateOutcome: { success: boolean; retryableByDeveloper?: boolean; error?: string } | undefined
    const worker = {
      executeTask: vi.fn().mockImplementation(async (
        ctx: PrimitiveContext,
        _prompt: unknown,
        _models: unknown,
        _onModelFailure: unknown,
        runGate?: (gateCtx: PrimitiveContext, phase: 'post_dev' | 'rework') => Promise<{ success: boolean; retryableByDeveloper?: boolean; error?: string }>,
      ) => {
        gateOutcome = await runGate!(ctx, 'post_dev')
        return { success: false, error: gateOutcome.error, hasChanges: true, buildPassed: false, attempts: 1 }
      }),
      recoverCompletedTask: vi.fn(),
    }

    const consumer = new SubtaskExecutionConsumer(
      repository as never, worktrees as never, worker as never, {}, {}, logger,
      testGate as never, environmentPreparer as never,
    )
    await consumer.handle(message)

    expect(environmentPreparer.prepare).toHaveBeenCalledTimes(2)
    expect(testGate.request).toHaveBeenCalledTimes(2)
    expect(testGate.request.mock.calls.every(call => call[0].phase === 'baseline')).toBe(true)
    expect(gateOutcome).toMatchObject({
      success: false,
      retryableByDeveloper: false,
    })
    expect(gateOutcome?.error).toContain('baseline sob demanda')
    expect(repository.finishExecution).toHaveBeenCalled()
    expect(repository.completeNoCodeExecution).not.toHaveBeenCalled()
  })
})
