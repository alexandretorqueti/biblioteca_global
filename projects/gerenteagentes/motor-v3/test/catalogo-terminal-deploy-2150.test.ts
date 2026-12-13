import { describe, expect, it, vi } from 'vitest'
import {
  createGovernedTerminalFailureHandler,
  createGovernedAnalysisRecoveryBlocker,
} from '../src/queue/GovernedTerminalFailureBridge.js'
import type { TerminalFailureContext } from '../src/queue/TerminalFailureHandler.js'
import { createDeployPrimitives } from '../src/primitives/deploy.js'
import { DeployRepository } from '../src/deploy/DeployRepository.js'

/**
 * AUDITORIA-CATALOGO-EVENTOS-REACOES §3/§7 (task-p2-1279, subtarefa 2150).
 * D3/D5: pontes governadas — paridade com flag desligada e skip somente quando
 * a ação terminal do catálogo foi executada com sucesso (precedente
 * TaskCoordinator.handleGovernedFailure). D4a: primitivas nomeadas de deploy e
 * roteamento no DeployRepository com o guard `governedRouted`.
 */

function terminalContext(type: string): TerminalFailureContext {
  return {
    message: {
      messageId: 'm-1',
      type,
      taskId: 'task-77',
      executionId: 'exec-77',
      attempt: 2,
      payload: { subtaskId: 321 },
    } as never,
    attempt: 2,
    reason: 'subtask_terminal_failure',
    error: new Error('sessao encerrada sem ::DONE::'),
  }
}

const terminalSuccess = { governed: true, action: { success: true }, classification: { action: { isTerminal: true } } }
const nonTerminal = { governed: true, action: { success: true }, classification: { action: { isTerminal: false } } }
const notGoverned = { governed: false }

describe('D3 — ponte de terminalidade de subtarefa (E62/E63)', () => {
  it('sem handler governado delega 100% ao blocker legado (paridade da flag desligada)', async () => {
    const blocker = { handle: vi.fn() }
    const handler = createGovernedTerminalFailureHandler({ blocker })
    const context = terminalContext('SUBTASK_VERIFICATION_REQUESTED')
    await handler(context)
    expect(blocker.handle).toHaveBeenCalledWith(context)
  })

  it('flag desligada (governed:false) roda o blocker legado exatamente uma vez', async () => {
    const blocker = { handle: vi.fn() }
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue(notGoverned) }
    const handler = createGovernedTerminalFailureHandler({ governedFailureHandler, blocker })
    await handler(terminalContext('SUBTASK_VERIFICATION_REQUESTED'))
    expect(governedFailureHandler.handleFailure).toHaveBeenCalledWith(
      'verification_terminal_failure',
      expect.objectContaining({ taskId: 'task-77', subtaskId: 321, executionId: 'exec-77', generation: 2 }),
      expect.objectContaining({ code: 'VERIFICATION_TERMINAL_FAILURE' }),
    )
    expect(blocker.handle).toHaveBeenCalledTimes(1)
  })

  it('execução de subtarefa usa o ponto/código E63 (SUBTASK_TERMINAL_FAILURE)', async () => {
    const blocker = { handle: vi.fn() }
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue(notGoverned) }
    const handler = createGovernedTerminalFailureHandler({ governedFailureHandler, blocker })
    await handler(terminalContext('SUBTASK_EXECUTION_REQUESTED'))
    expect(governedFailureHandler.handleFailure).toHaveBeenCalledWith(
      'subtask_terminal_failure',
      expect.anything(),
      expect.objectContaining({ code: 'SUBTASK_TERMINAL_FAILURE' }),
    )
  })

  it('ação terminal executada dispensa o bloqueio direto duplicado', async () => {
    const blocker = { handle: vi.fn() }
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue(terminalSuccess) }
    const handler = createGovernedTerminalFailureHandler({ governedFailureHandler, blocker })
    await handler(terminalContext('SUBTASK_VERIFICATION_REQUESTED'))
    expect(blocker.handle).not.toHaveBeenCalled()
  })

  it('reação não terminal (retry) mantém o blocker como fallback', async () => {
    const blocker = { handle: vi.fn() }
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue(nonTerminal) }
    const handler = createGovernedTerminalFailureHandler({ governedFailureHandler, blocker })
    await handler(terminalContext('SUBTASK_EXECUTION_REQUESTED'))
    expect(blocker.handle).toHaveBeenCalledTimes(1)
  })

  it('erro no roteamento nunca perde o bloqueio legado (best-effort)', async () => {
    const blocker = { handle: vi.fn() }
    const warn = vi.fn()
    const governedFailureHandler = { handleFailure: vi.fn().mockRejectedValue(new Error('banco fora')) }
    const handler = createGovernedTerminalFailureHandler({ governedFailureHandler, blocker, logger: { warn } })
    await expect(handler(terminalContext('SUBTASK_EXECUTION_REQUESTED'))).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    expect(blocker.handle).toHaveBeenCalledTimes(1)
  })
})

describe('D5 — ponte da falha terminal de recuperação de análise (E64)', () => {
  const info = { sessionId: 10, executionId: 'analyst-exec-1', closeReason: 'analysis_recovery_failed', error: 'recovery falhou' }

  it('sem handler governado cai direto no AnalysisFailureBlocker', async () => {
    const blocker = { blockForAnalysisRecoveryFailure: vi.fn() }
    const sink = createGovernedAnalysisRecoveryBlocker({ blocker })
    await sink.blockForAnalysisRecoveryFailure('task-9', info)
    expect(blocker.blockForAnalysisRecoveryFailure).toHaveBeenCalledWith('task-9', info)
  })

  it('flag ligada + ação terminal: catálogo executa, bloqueio direto não se repete', async () => {
    const blocker = { blockForAnalysisRecoveryFailure: vi.fn() }
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue(terminalSuccess) }
    const sink = createGovernedAnalysisRecoveryBlocker({ governedFailureHandler, blocker })
    await sink.blockForAnalysisRecoveryFailure('task-9', info)
    expect(governedFailureHandler.handleFailure).toHaveBeenCalledWith(
      'analysis_terminal_failure',
      expect.objectContaining({ taskId: 'task-9', executionId: 'analyst-exec-1' }),
      expect.objectContaining({ code: 'ANALYSIS_TERMINAL_FAILURE' }),
    )
    expect(blocker.blockForAnalysisRecoveryFailure).not.toHaveBeenCalled()
  })

  it('sem classificação/ação malsucedida o fallback bloqueia como hoje', async () => {
    const blocker = { blockForAnalysisRecoveryFailure: vi.fn() }
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue({ governed: true, action: { success: false }, classification: { action: { isTerminal: true } } }) }
    const sink = createGovernedAnalysisRecoveryBlocker({ governedFailureHandler, blocker })
    await sink.blockForAnalysisRecoveryFailure('task-9', info)
    expect(blocker.blockForAnalysisRecoveryFailure).toHaveBeenCalledTimes(1)
  })
})

describe('D4a — primitivas nomeadas do deploy', () => {
  function fakeRepository() {
    return {
      blockTask: vi.fn(),
      hasActiveBloqueio: vi.fn().mockResolvedValue(false),
      blockBatchForMergeConflict: vi.fn(),
      isolateGateFailureMembers: vi.fn().mockResolvedValue({ isolated: 1, recomposed: 2 }),
    }
  }

  it('deploy_block_task dedupa bloqueio ativo já gravado pela transação do lote', async () => {
    const repository = fakeRepository()
    repository.hasActiveBloqueio = vi.fn().mockResolvedValue(true)
    const [deployBlockTask] = createDeployPrimitives({ getRepository: () => repository })
    const result = await deployBlockTask.handler({
      taskId: 'task-1', subtaskId: null, executionId: 'exec-1', generation: 1,
      metadata: {
        blockReason: 'deploy_failed',
        blockDetail: 'Lote falhou',
        blockedTasks: [
          { taskId: 'task-1', databaseTaskId: 101 },
          { taskId: 'task-2', databaseTaskId: 102 },
        ],
      },
    })
    expect(result.success).toBe(true)
    expect(repository.hasActiveBloqueio).toHaveBeenCalledWith(101, 'deploy_failed')
    expect(repository.hasActiveBloqueio).toHaveBeenCalledWith(102, 'deploy_failed')
    expect(repository.blockTask).not.toHaveBeenCalled()
    expect(result.data).toEqual({ blocked: [], deduped: ['task-1', 'task-2'], reason: 'deploy_failed' })
  })

  it('deploy_block_task bloqueia quando não há trilha ativa e rejeita repositório ausente', async () => {
    const repository = fakeRepository()
    const [deployBlockTask] = createDeployPrimitives({ getRepository: () => repository })
    const result = await deployBlockTask.handler({
      taskId: 'task-3', subtaskId: null, executionId: 'exec-3', generation: 1,
      metadata: { blockedTasks: [{ taskId: 'task-3', databaseTaskId: null }] },
    })
    expect(result.success).toBe(true)
    expect(repository.blockTask).toHaveBeenCalledWith('task-3', 'deploy_batch_blocked', 'Falha definitiva no lote de deploy')

    const [orphan] = createDeployPrimitives({ getRepository: () => null })
    const offline = await orphan.handler({ taskId: 'task-3', subtaskId: null, executionId: 'exec-3', generation: 1 })
    expect(offline.success).toBe(false)
  })

  it('deploy_block_batch reentra no repositório com governedRouted (sem loop de emissão)', async () => {
    const repository = fakeRepository()
    const [, deployBlockBatch] = createDeployPrimitives({ getRepository: () => repository })
    const source = { messageId: 'm-1', type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-1', executionId: 'exec-1', attempt: 1, payload: {} }
    const conflictData = { baseBranch: 'base', taskBranch: 'motor-v2/x', baseCommit: 'a', taskCommit: 'b', mergeBaseCommit: 'c', conflictFiles: ['src/a.ts'], command: 'git merge' }
    const result = await deployBlockBatch.handler({
      taskId: 'task-1', subtaskId: null, executionId: 'exec-1', generation: 1,
      metadata: { batchId: 'batch-9', conflictData, source },
    })
    expect(result.success).toBe(true)
    expect(repository.blockBatchForMergeConflict).toHaveBeenCalledWith('batch-9', conflictData, source, { governedRouted: true })

    const missing = await deployBlockBatch.handler({ taskId: 'task-1', subtaskId: null, executionId: 'e', generation: 1, metadata: {} })
    expect(missing.success).toBe(false)
  })

  it('deploy_isolate_gate_members repassa isolationParams com governedRouted', async () => {
    const repository = fakeRepository()
    const [, , deployIsolateGateMembers] = createDeployPrimitives({ getRepository: () => repository })
    const isolationParams = {
      batchId: 'batch-9',
      culprits: [{ databaseTaskId: 5, taskId: 'task-5' }],
      reason: 'gate',
      excerpt: 'evidencia',
      evidence: [],
      source: { messageId: 'm', type: 'x', taskId: 'task-5', executionId: 'e', attempt: 1, payload: {} },
    }
    const result = await deployIsolateGateMembers.handler({
      taskId: 'task-5', subtaskId: null, executionId: 'exec-5', generation: 1,
      metadata: { isolationParams },
    })
    expect(result.success).toBe(true)
    expect(result.data).toEqual(expect.objectContaining({ batchId: 'batch-9', isolated: 1, recomposed: 2 }))
    expect(repository.isolateGateFailureMembers).toHaveBeenCalledWith(expect.objectContaining({ batchId: 'batch-9', governedRouted: true }))
  })
})

describe('D4a — DeployRepository roteia antes de gravar (guard governedRouted)', () => {
  function stubConnection() {
    const queries: string[] = []
    return {
      queries,
      connection: {
        query: async (sql: string) => {
          queries.push(String(sql))
          // SELECTs voltam sem linhas (loops ficam vazios); escritas voltam header.
          if (/^\s*SELECT/i.test(String(sql))) return [[], []]
          return [{ affectedRows: 1, insertId: 1, changedRows: 1 }, []]
        },
        beginTransaction: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {},
      },
    }
  }

  function repositoryWith(handlerResult: unknown) {
    const { connection, queries } = stubConnection()
    const pool = {
      getConnection: async () => connection,
      query: async () => [[]],
    } as never
    const governedFailure = { handleFailure: vi.fn().mockResolvedValue(handlerResult) }
    const repository = new DeployRepository(pool, '/tmp/wt', { governedFailure })
    return { repository, queries, governedFailure }
  }

  const source = { messageId: 'm-1', type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-1', executionId: 'exec-1', attempt: 1, payload: {} } as never
  const conflictData = { baseBranch: 'base', taskBranch: 'motor-v2/x', baseCommit: 'a', taskCommit: 'b', mergeBaseCommit: 'c', conflictFiles: ['src/a.ts'], command: 'git merge' }

  it('ação terminal do catálogo pula a gravação direta do conflito de merge', async () => {
    const { repository, queries } = repositoryWith(terminalSuccess)
    await repository.blockBatchForMergeConflict('batch-9', conflictData, source)
    expect(queries).toHaveLength(0)
  })

  it('flag desligada grava pelo caminho legado sem alterar queries', async () => {
    const { repository, queries, governedFailure } = repositoryWith(notGoverned)
    await repository.blockBatchForMergeConflict('batch-9', conflictData, source)
    expect(governedFailure.handleFailure).toHaveBeenCalledWith(
      'deploy_member_conflict',
      expect.objectContaining({ taskId: 'task-1', executionId: 'exec-1' }),
      expect.objectContaining({ code: 'deploy_member_conflict' }),
    )
    expect(queries.length).toBeGreaterThan(0)
  })

  it('reentrada governada (primitiva) não reemite o evento', async () => {
    const { repository, governedFailure } = repositoryWith(terminalSuccess)
    await repository.blockBatchForMergeConflict('batch-9', conflictData, source, { governedRouted: true })
    expect(governedFailure.handleFailure).not.toHaveBeenCalled()
  })

  it('isolamento de membros com ação terminal devolve o resultado sem duplicar a escrita', async () => {
    const { repository, queries } = repositoryWith(terminalSuccess)
    const outcome = await repository.isolateGateFailureMembers({
      batchId: 'batch-9',
      culprits: [{ databaseTaskId: 5, taskId: 'task-5' }],
      reason: 'gate falhou',
      excerpt: 'evidencia',
      evidence: [],
      source,
    })
    expect(outcome).toEqual({ isolated: 1, recomposed: 0 })
    expect(queries).toHaveLength(0)
  })
})
