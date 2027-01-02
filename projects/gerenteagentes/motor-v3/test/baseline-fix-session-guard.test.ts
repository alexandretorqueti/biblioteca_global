// @vitest-environment node
// Bloqueio 5466 / subtarefa 2605 (2026-12-31): reentrega de SUBTASK_EXECUTION_REQUESTED
// com sessão 'baseline_fix' ativa (4291-equivalente) precisa ser adiada para o
// DevelopmentSessionRecoveryReconciler — nunca abrir execução paralela que rode
// baseline sobre a working tree suja e carimbe o commit limpo como verde.
import { describe, expect, it, vi } from 'vitest'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const message: QueueMessage = {
  messageId: 'execute-5466', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-p6-1430',
  executionId: 'execution-5466', payload: { subtaskId: 901, seq: 1 },
  timestamp: new Date().toISOString(), correlationId: 'corr-5466', causationId: 'ready-5466', attempt: 1,
}

const context = {
  taskId: 'task-p6-1430', databaseTaskId: 1430, projectId: 6, subtaskId: 901, seq: 1,
  taskTitle: 'Ajuste simples', taskDescription: 'Trocar uma letra', title: 'Corrigir texto', scope: 'Tela principal',
  acceptanceCriteria: ['Texto corrigido'], deliverables: ['Componente alterado'],
  projectSlug: 'admin-global', repoPath: '/repo', baseBranch: 'base-desenvolvimento',
  buildCommand: 'npm run build', testCommand: 'npm test', agentId: 'admin-global',
  workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null,
}

describe('guarda de sessão baseline_fix ativa no SubtaskExecutionConsumer (bloqueio 5466/s2605)', () => {
  it('reentrega com sessão baseline_fix ativa é adiada para o reconciliador, sem baseline/worktree/sessão DEV', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getLiveDevelopmentLease: vi.fn().mockResolvedValue(null),
      hasActiveDevelopmentSession: vi.fn().mockResolvedValue(false),
      hasActiveBaselineFixSession: vi.fn().mockResolvedValue(true),
      hasRecentCompletedDevelopmentSession: vi.fn().mockResolvedValue(false),
      deferExecutionMessage: vi.fn().mockResolvedValue('deferred'),
      getDevelopmentModelChain: vi.fn(),
    }
    const worktrees = { prepare: vi.fn(), prepareIntegration: vi.fn() }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(repository.hasActiveBaselineFixSession).toHaveBeenCalledWith(901)
    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'rejected', outcome: 'skipped', subtaskId: 901,
      reasonCode: 'baseline_fix_session_recovery_owned',
    }))
    expect(repository.deferExecutionMessage).toHaveBeenCalledWith(
      message, 'baseline_fix_session_recovery_owned',
      expect.objectContaining({ delayMs: expect.any(Number), maxDefers: expect.any(Number) }),
    )
    // Zero baseline, zero integração, zero worktree, zero sessão DEV paralela.
    expect(worktrees.prepareIntegration).not.toHaveBeenCalled()
    expect(worktrees.prepare).not.toHaveBeenCalled()
    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(repository.getDevelopmentModelChain).not.toHaveBeenCalled()
  })

  it('reentrada do reconciliador (payload.recoveredSession) com baseline_fix ativa NÃO se auto-bloqueia e segue para o DEV', async () => {
    // recoverBaselineFixSession reentra em handle() com recoveredSession=true
    // já sobre o commit limpo pós-persistBaselineCorrection; a sessão
    // baseline_fix ainda só fecha depois (close 'baseline_fix_recovered'), então
    // a guarda precisa permitir explicitamente esse caminho legítimo.
    const recoveredMessage: QueueMessage = {
      ...message, messageId: 'recover-5466', executionId: 'recover-exec-5466',
      payload: { subtaskId: 901, seq: 1, recoveredSession: true },
    }
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getLiveDevelopmentLease: vi.fn().mockResolvedValue(null),
      hasActiveDevelopmentSession: vi.fn().mockResolvedValue(false),
      hasActiveBaselineFixSession: vi.fn().mockResolvedValue(true),
      hasRecentCompletedDevelopmentSession: vi.fn().mockResolvedValue(false),
      deferExecutionMessage: vi.fn().mockResolvedValue('deferred'),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...recoveredMessage, messageId: 'completed-5466', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'branch', baseCommit: 'abc' }), prepareIntegration: vi.fn() }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, response: '::DONE::', attempts: 1 }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(recoveredMessage)

    expect(repository.deferExecutionMessage).not.toHaveBeenCalled()
    expect(worker.executeTask).toHaveBeenCalled()
    expect(repository.finishExecution).toHaveBeenCalledWith(context, recoveredMessage, expect.objectContaining({ success: true }))
  })

  it('adiamentos esgotados com baseline_fix vinculada NÃO terminalizam (reconciliador é o dono)', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getLiveDevelopmentLease: vi.fn().mockResolvedValue(null),
      hasActiveDevelopmentSession: vi.fn().mockResolvedValue(false),
      hasActiveBaselineFixSession: vi.fn().mockResolvedValue(true),
      hasReconcilerOwnedDevelopmentSession: vi.fn().mockResolvedValue(false),
      deferExecutionMessage: vi.fn().mockResolvedValue('exhausted'),
      getDevelopmentModelChain: vi.fn(),
    }
    const worktrees = { prepare: vi.fn(), prepareIntegration: vi.fn() }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await expect(consumer.handle(message)).resolves.toBeUndefined()

    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'rejected', outcome: 'skipped',
      reasonCode: 'conflict_exhausted_baseline_fix_owned',
      result: expect.objectContaining({ reason: 'baseline_fix_session_recovery_owned' }),
    }))
    expect(worker.executeTask).not.toHaveBeenCalled()
  })

  it('sem sessão baseline_fix ativa o fluxo segue intacto (sem regressão no caminho histórico)', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getLiveDevelopmentLease: vi.fn().mockResolvedValue(null),
      hasActiveDevelopmentSession: vi.fn().mockResolvedValue(false),
      hasActiveBaselineFixSession: vi.fn().mockResolvedValue(false),
      hasRecentCompletedDevelopmentSession: vi.fn().mockResolvedValue(false),
      deferExecutionMessage: vi.fn(),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-ok', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'branch', baseCommit: 'abc' }), prepareIntegration: vi.fn() }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, response: '::DONE::', attempts: 1 }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(repository.deferExecutionMessage).not.toHaveBeenCalled()
    expect(worker.executeTask).toHaveBeenCalled()
  })
})

describe('SQL das guardas de sessão (semântica dos chamadores preservada)', () => {
  function makePool(options: { baselineFixCount?: number; activeDevCount?: number } = {}) {
    const queryFn = vi.fn().mockImplementation((sql: string) => {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      if (normalized.includes("mas.purpose='baseline_fix'") && normalized.includes("mas.status='active'")) {
        return [[{ total: options.baselineFixCount ?? 0 }]]
      }
      if (normalized.includes("mas.purpose='development'") && normalized.includes("mas.status='active'")) {
        return [[{ total: options.activeDevCount ?? 0 }]]
      }
      return [{}]
    })
    return { pool: { query: queryFn, getConnection: vi.fn(), end: vi.fn() }, queries: queryFn.mock.calls }
  }

  it('hasActiveBaselineFixSession consulta purpose baseline_fix ativo com vínculo runtime_session_id', async () => {
    const { pool, queries } = makePool({ baselineFixCount: 1 })
    const repository = new MySqlDevelopmentExecutionRepository(pool as never)

    await expect(repository.hasActiveBaselineFixSession(901)).resolves.toBe(true)

    const sql = String(queries[0]?.[0]).replace(/\s+/g, ' ')
    expect(sql).toContain("mas.status='active'")
    expect(sql).toContain("mas.purpose='baseline_fix'")
    expect(sql).toContain('mas.runtime_session_id IS NOT NULL')
    // Não pode aceitar lease vivo como prova (sessão órfã sem vínculo não trava o fluxo).
    expect(sql).not.toContain('motor_active_executions')
  })

  it('hasActiveDevelopmentSession mantém a semântica histórica (só purpose development)', async () => {
    const { pool, queries } = makePool({ activeDevCount: 1 })
    const repository = new MySqlDevelopmentExecutionRepository(pool as never)

    await expect(repository.hasActiveDevelopmentSession(901)).resolves.toBe(true)

    const sql = String(queries[0]?.[0]).replace(/\s+/g, ' ')
    expect(sql).toContain("mas.purpose='development'")
    expect(sql).not.toContain("mas.purpose IN ('development', 'baseline_fix')")
    expect(sql).not.toContain("mas.purpose='baseline_fix'")
  })
})
