import { describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import { IntegrationBaseSyncConflictError } from '../src/execution/GitWorktreePreparer.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const message: QueueMessage = {
  messageId: 'execute-1', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-p6-845',
  executionId: 'execution-1', payload: { subtaskId: 901, seq: 1 },
  timestamp: new Date().toISOString(), correlationId: 'corr-1', causationId: 'ready-1', attempt: 1,
}

const context = {
  taskId: 'task-p6-845', databaseTaskId: 845, projectId: 6, subtaskId: 901, seq: 1,
  taskTitle: 'Ajuste simples', taskDescription: 'Trocar uma letra', title: 'Corrigir texto', scope: 'Tela principal',
  acceptanceCriteria: ['Texto corrigido'], deliverables: ['Componente alterado'],
  projectSlug: 'admin-global', repoPath: '/repo', baseBranch: 'base-desenvolvimento',
  buildCommand: 'npm run build', testCommand: 'npm test', agentId: 'admin-global',
  workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null,
}

describe('SubtaskExecutionConsumer', () => {
  it('prepara o worktree, executa o programador e publica o resultado durável', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-1', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'motor-v3/task/901/a1', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, response: 'Feito ::DONE::', attempts: 1 }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(repository.recordWorkspace).toHaveBeenCalledWith(901, '/worktree', 'motor-v3/task/901/a1', 'abc')
    expect(worker.executeTask).toHaveBeenCalledWith(expect.objectContaining({
      taskId: 'task-p6-845', subtaskId: 901, worktreePath: '/worktree',
      buildCommand: 'npm run build', testCommand: 'npm test',
    }), expect.objectContaining({
      header: expect.stringContaining('Workspace autorizado: /worktree'), context: null,
    }), ['modelo-a'], expect.any(Function), undefined, false, expect.any(Number), false)
    expect(repository.finishExecution).toHaveBeenCalledWith(context, message, expect.objectContaining({ success: true }))
    expect(logger.append).toHaveBeenCalledTimes(4)
    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'completed', outcome: 'succeeded', result: expect.objectContaining({ nextMessageType: 'SUBTASK_EXECUTION_COMPLETED' }),
    }))
  })

  it('T8/ST3: expõe WorkerResult.review no log primitive (start_programmer) e no completed', async () => {
    const review = { verdict: 'aprovado' as const, rounds: 2, confidenceEffective: 88 }
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-1', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'motor-v3/task/901/a1', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, response: 'Feito ::DONE::', attempts: 2, review }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    const primitive = logger.append.mock.calls
      .map(call => call[0])
      .find(entry => entry.phase === 'primitive' && entry.primitiveCode === 'start_programmer')
    expect(primitive).toBeDefined()
    expect(primitive.result).toMatchObject({ review })
    const completed = logger.append.mock.calls
      .map(call => call[0])
      .find(entry => entry.phase === 'completed')
    expect(completed).toBeDefined()
    expect(completed.result).toMatchObject({ review })
  })

  it('T8/ST3: sem WorkerResult.review a trilha não ganha a chave (paridade com o fluxo atual)', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-1', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'motor-v3/task/901/a1', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, response: 'Feito ::DONE::', attempts: 1 }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    const primitive = logger.append.mock.calls
      .map(call => call[0])
      .find(entry => entry.phase === 'primitive' && entry.primitiveCode === 'start_programmer')
    expect(primitive.result).not.toHaveProperty('review')
    const completed = logger.append.mock.calls
      .map(call => call[0])
      .find(entry => entry.phase === 'completed')
    expect(completed.result).not.toHaveProperty('review')
  })

  it('b3678: ao reutilizar worktree, o DEV recebe a base persistida e nao o HEAD do re-preparo', async () => {
    // Reuso de worktree (retry pos-desbloqueio): o preparador devolve
    // baseCommit = HEAD atual da branch — que pode ser a propria entrega
    // commitada da subtarefa. Se esse valor for ao contexto, hasCommittedDelivery
    // se autocancela (head === base) e o gate requeima as tentativas (3678/1965).
    const reusedContext = {
      ...context,
      workspacePath: '/worktree',
      workspaceBranch: 'motor-v3/task/901/a1',
      workspaceBaseCommit: 'anchor-primeira-preparacao',
    }
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(reusedContext),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-1', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'motor-v3/task/901/a1', baseCommit: 'head-com-entrega' }) }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, response: 'Feito ::DONE::', attempts: 1 }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(worker.executeTask).toHaveBeenCalledWith(
      expect.objectContaining({ baseCommitSha: 'anchor-primeira-preparacao', worktreePath: '/worktree' }),
      expect.any(Object), ['modelo-a'], expect.any(Function), undefined, false, expect.any(Number), false,
    )
  })

  it('persiste o fallback legado como no_code_change após evidência validada', async () => {
    const legacyContext = { ...context, completionKind: null }
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(legacyContext),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      completeNoCodeExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'legacy-completed', type: 'SUBTASK_NO_CODE_COMPLETED' }),
      closeDevelopmentSession: vi.fn().mockResolvedValue(undefined),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'branch', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn().mockResolvedValue({
      success: true, response: 'npx vitest run: 12 passed ::DONE::', attempts: 1,
      noChangesNeeded: true, legacyNoCodeChange: true,
    }) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {})

    await consumer.handle(message)

    expect(worker.executeTask).toHaveBeenLastCalledWith(expect.any(Object), expect.any(Object), ['modelo-a'], expect.any(Function), undefined, false, expect.any(Number), true)
    expect(repository.completeNoCodeExecution).toHaveBeenCalledWith(legacyContext, message, 'npx vitest run: 12 passed ::DONE::', true)
  })

  it('registra rejeição idempotente quando a subtarefa não está mais running', async () => {
    const repository = { getExecutionContext: vi.fn().mockResolvedValue(null), getDevelopmentModelChain: vi.fn() }
    const worktrees = { prepare: vi.fn() }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(worktrees.prepare).not.toHaveBeenCalled()
    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({ reasonCode: 'subtask_not_running' }))
  })

  it('rejeita a mensagem quando já existe sessão concluída com sucesso recentemente', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      hasActiveDevelopmentSession: vi.fn().mockResolvedValue(false),
      hasRecentCompletedDevelopmentSession: vi.fn().mockResolvedValue(true),
      deferExecutionMessage: vi.fn().mockResolvedValue('deferred'),
      getDevelopmentModelChain: vi.fn(),
    }
    const worktrees = { prepare: vi.fn() }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(repository.hasRecentCompletedDevelopmentSession).toHaveBeenCalledWith(901)
    expect(worktrees.prepare).not.toHaveBeenCalled()
    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'rejected', outcome: 'skipped', reasonCode: 'development_session_already_completed',
    }))
    expect(repository.deferExecutionMessage).toHaveBeenCalledWith(
      message, 'development_session_already_completed', expect.objectContaining({
        delayMs: expect.any(Number), maxDefers: expect.any(Number),
      }),
    )
  })

  it('permite nova execução quando não há sessão concluída recentemente', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      hasActiveDevelopmentSession: vi.fn().mockResolvedValue(false),
      hasRecentCompletedDevelopmentSession: vi.fn().mockResolvedValue(false),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-no-recent', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'branch', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, response: '::DONE::', attempts: 1 }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(repository.hasRecentCompletedDevelopmentSession).toHaveBeenCalledWith(901)
    expect(worker.executeTask).toHaveBeenCalled()
    expect(repository.finishExecution).toHaveBeenCalledWith(context, message, expect.objectContaining({ success: true }))
  })

  it('descarta duplicata da própria execução em andamento (lease vivo, mesmo executionId)', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getLiveDevelopmentLease: vi.fn().mockResolvedValue({ executionId: 'execution-1', heartbeatAt: null }),
      hasActiveDevelopmentSession: vi.fn().mockResolvedValue(true),
      deferExecutionMessage: vi.fn().mockResolvedValue('deferred'),
      getDevelopmentModelChain: vi.fn(),
    }
    const worktrees = { prepare: vi.fn() }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(repository.hasActiveDevelopmentSession).not.toHaveBeenCalled()
    expect(repository.deferExecutionMessage).not.toHaveBeenCalled()
    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'rejected', outcome: 'skipped', reasonCode: 'duplicate_of_running_execution',
    }))
  })

  it('adia cópia quando o lease vivo pertence a outro executionId (caminho reconciliador preservado)', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getLiveDevelopmentLease: vi.fn().mockResolvedValue({ executionId: 'outra-execucao', heartbeatAt: null }),
      hasActiveDevelopmentSession: vi.fn().mockResolvedValue(true),
      deferExecutionMessage: vi.fn().mockResolvedValue('deferred'),
      getDevelopmentModelChain: vi.fn(),
    }
    const worktrees = { prepare: vi.fn() }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(repository.deferExecutionMessage).toHaveBeenCalledWith(
      message, 'development_session_recovery_owned', expect.objectContaining({ maxDefers: expect.any(Number) }),
    )
    expect(worker.executeTask).not.toHaveBeenCalled()
  })

  it('não termina a subtarefa quando os adiamentos esgotam com execução viva (incidente b3522/s1565)', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getLiveDevelopmentLease: vi.fn().mockResolvedValue({ executionId: 'outra-execucao', heartbeatAt: null }),
      hasActiveDevelopmentSession: vi.fn().mockResolvedValue(true),
      deferExecutionMessage: vi.fn().mockResolvedValue('exhausted'),
      getDevelopmentModelChain: vi.fn(),
    }
    const worktrees = { prepare: vi.fn() }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'rejected', outcome: 'skipped', reasonCode: 'conflict_exhausted_live_execution_active',
      result: expect.objectContaining({ reason: 'development_session_recovery_owned', leaseExecutionId: 'outra-execucao' }),
    }))
  })

  it('não terminaliza quando os adiamentos esgotam sem lease mas com sessão DEV adotada pelo reconciliador (bloqueio 5456/s2531)', async () => {
    // Swap de deploy mata o worker (lease some) e a reentrega em dobro esgota o
    // orçamento de 40 adiamentos enquanto o reconciliador conduz a sessão ativa
    // com runtime_session_id (agente ainda trabalhando). Terminalizar aqui
    // bloqueava uma subtarefa em recuperação legítima.
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getLiveDevelopmentLease: vi.fn().mockResolvedValue(null),
      hasActiveDevelopmentSession: vi.fn().mockResolvedValue(true),
      hasReconcilerOwnedDevelopmentSession: vi.fn().mockResolvedValue(true),
      deferExecutionMessage: vi.fn().mockResolvedValue('exhausted'),
      getDevelopmentModelChain: vi.fn(),
    }
    const worktrees = { prepare: vi.fn() }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await expect(consumer.handle(message)).resolves.toBeUndefined()

    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'rejected', outcome: 'skipped', reasonCode: 'conflict_exhausted_reconciler_owned_session',
      result: expect.objectContaining({ reason: 'development_session_recovery_owned' }),
    }))
  })

  it('mantém falha terminal quando os adiamentos esgotam sem execução viva', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getLiveDevelopmentLease: vi.fn().mockResolvedValue(null),
      hasActiveDevelopmentSession: vi.fn().mockResolvedValue(true),
      hasReconcilerOwnedDevelopmentSession: vi.fn().mockResolvedValue(false),
      deferExecutionMessage: vi.fn().mockResolvedValue('exhausted'),
      getDevelopmentModelChain: vi.fn(),
    }
    const worktrees = { prepare: vi.fn() }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await expect(consumer.handle(message)).rejects.toThrow(/adiamentos esgotados \(development_session_recovery_owned\)/)
  })

  it('adia pipeline gêmeo quando um lease aparece entre o recebimento e a partida do programador (task-p2-1175/s1710)', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getLiveDevelopmentLease: vi.fn()
        .mockResolvedValueOnce(null) // recebimento: nenhum worker vivo ainda
        .mockResolvedValueOnce({ executionId: 'exec-twin', heartbeatAt: null }), // antes do programador
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      deferExecutionMessage: vi.fn().mockResolvedValue('deferred'),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'branch', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(logger.append).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'rejected', outcome: 'skipped', reasonCode: 'duplicate_pipeline_before_worker',
      result: expect.objectContaining({ leaseExecutionId: 'exec-twin' }),
    }))
    expect(repository.deferExecutionMessage).toHaveBeenCalledWith(
      message, 'live_lease_conflict_before_worker',
      expect.objectContaining({ delayMs: expect.any(Number), maxDefers: expect.any(Number) }),
    )
  })

  it('descarta reentrega da própria execução quando o worker dela já partiu (mesmo executionId)', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getLiveDevelopmentLease: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ executionId: 'execution-1', heartbeatAt: null }),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      deferExecutionMessage: vi.fn(),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'branch', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(repository.deferExecutionMessage).not.toHaveBeenCalled()
    expect(logger.append).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'rejected', outcome: 'skipped', reasonCode: 'worker_already_running_for_execution',
    }))
  })

  it('separa a descrição longa do header enviado ao programador', async () => {
    const longContext = { ...context, taskDescription: 'D'.repeat(12_001) }
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(longContext),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-long', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'branch', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, attempts: 1 }) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {})

    await consumer.handle(message)

    expect(worker.executeTask).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      header: expect.not.stringContaining(longContext.taskDescription),
      context: `Descrição completa da missão:\n\n${longContext.taskDescription}`,
    }), expect.any(Array), expect.any(Function), undefined, false, expect.any(Number), false)
  })

  it('publica falha durável quando o programador esgota tentativas', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context), recordWorkspace: vi.fn(),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'failed-1', type: 'SUBTASK_EXECUTION_FAILED' }),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'branch', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: false, error: 'timeout', attempts: 3 }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(repository.finishExecution).toHaveBeenCalledWith(context, message, expect.objectContaining({ success: false, error: 'timeout' }))
    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'completed', outcome: 'failed' }))
  })

  it('entrega a sessão ativa ao reconciliador sem marcar a subtarefa como falha', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context), recordWorkspace: vi.fn(),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined), finishExecution: vi.fn(),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'branch', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn().mockImplementation(async (primitiveContext: Record<string, unknown>) => {
      primitiveContext.sessionId = 'sessao-ainda-ativa'
      primitiveContext.sessionKey = 'dev-modelo-a-task-p6-845-s901'
      return { success: false, sessionHandedOff: true, error: 'Timeout aguardando conclusão do run', attempts: 1 }
    }) }
    const adapter = { releaseLocalOwnership: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, adapter, {}, logger)

    await consumer.handle(message)

    expect(adapter.releaseLocalOwnership).toHaveBeenCalledWith('sessao-ainda-ativa')
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({ reasonCode: 'development_session_handed_off' }))
  })

  it('não deixa a subtarefa running quando a preparação do worktree falha', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'failed-prepare', type: 'SUBTASK_EXECUTION_FAILED' }),
    }
    const worktrees = { prepare: vi.fn().mockRejectedValue(new Error('spawn git ENOENT')) }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(repository.finishExecution).toHaveBeenCalledWith(context, message, expect.objectContaining({
      success: false, error: expect.stringContaining('spawn git ENOENT'),
    }))
    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'completed', outcome: 'failed' }))
  })

  it('falha de forma durável quando não existe modelo DEV disponível', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context), recordWorkspace: vi.fn(),
      getDevelopmentModelChain: vi.fn().mockResolvedValue([]),
      recordModelFailure: vi.fn(),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'failed-model', type: 'SUBTASK_EXECUTION_FAILED' }),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'branch', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(repository.finishExecution).toHaveBeenCalledWith(context, message, expect.objectContaining({
      success: false, attempts: 0, error: expect.stringContaining('Nenhum modelo DEV'),
    }))
    expect(logger.append).toHaveBeenCalledWith(expect.objectContaining({ reasonCode: 'no_development_model' }))
  })

  it('ausência permanente de configuração DEV falha terminal com diagnóstico explícito, sem worktree', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context), recordWorkspace: vi.fn(),
      getDevelopmentModelChain: vi.fn().mockResolvedValue([]),
      getDevelopmentModelAvailability: vi.fn().mockResolvedValue({ enabledCount: 0, availableCount: 0, nextAvailableAt: null }),
      parkSubtaskForModelCooldown: vi.fn(),
      recordModelFailure: vi.fn(),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'failed-config', type: 'SUBTASK_EXECUTION_FAILED' }),
    }
    const worktrees = { prepare: vi.fn(), prepareIntegration: vi.fn() }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    expect(repository.parkSubtaskForModelCooldown).not.toHaveBeenCalled()
    expect(worktrees.prepare).not.toHaveBeenCalled()
    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(repository.finishExecution).toHaveBeenCalledWith(context, message, expect.objectContaining({
      success: false, error: expect.stringContaining('configuração ausente'),
    }))
    expect(logger.append).toHaveBeenCalledWith(expect.objectContaining({ reasonCode: 'no_development_model' }))
  })

  it('cadeia DEV integralmente em cooldown vira espera durável de capacidade, não falha terminal', async () => {
    const nextAvailableAt = new Date(Date.now() + 5 * 60_000).toISOString()
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context), recordWorkspace: vi.fn(),
      getDevelopmentModelChain: vi.fn().mockResolvedValue([]),
      getDevelopmentModelAvailability: vi.fn().mockResolvedValue({ enabledCount: 2, availableCount: 0, nextAvailableAt }),
      parkSubtaskForModelCooldown: vi.fn().mockResolvedValue(true),
      recordModelFailure: vi.fn(),
      finishExecution: vi.fn(),
    }
    const worktrees = { prepare: vi.fn(), prepareIntegration: vi.fn() }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(message)

    // Sem falha terminal, sem worktree, sem sessão DEV: espera persistida com prazo
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(worktrees.prepare).not.toHaveBeenCalled()
    expect(worktrees.prepareIntegration).not.toHaveBeenCalled()
    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(repository.parkSubtaskForModelCooldown).toHaveBeenCalledWith(context, message, nextAvailableAt)
    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'rejected', outcome: 'skipped', reasonCode: 'dev_model_cooldown',
      result: expect.objectContaining({ queue: 'motor_execution_wait_queue', parked: true, nextAvailableAt }),
    }))
  })

  it('só encaminha a tarefa ao DEV depois de um baseline verde', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-baseline', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const worktrees = {
      prepareIntegration: vi.fn().mockResolvedValue({
        path: '/repo', branch: 'base-desenvolvimento', baseCommit: 'abc',
        integrationPath: '/repo', integrationBranch: 'base-desenvolvimento',
      }),
      prepare: vi.fn().mockResolvedValue({
      path: '/worktree', branch: 'motor-v3/task/901/a1', baseCommit: 'abc',
      integrationPath: '/repo', integrationBranch: 'base-desenvolvimento',
      }),
    }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, attempts: 1, postDevRunId: 52 }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const testGate = {
      request: vi.fn().mockResolvedValue({ id: 51, phase: 'baseline', status: 'passed', failures: [] }),
    }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger, testGate as never)

    await consumer.handle(message)

    expect(testGate.request).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'baseline', workspacePath: '/repo', branchName: 'base-desenvolvimento', commitSha: 'abc',
    }), message)
    expect(worker.executeTask).toHaveBeenCalledWith(expect.objectContaining({ baselineRunId: 51 }), expect.any(Object), ['modelo-a'], expect.any(Function), expect.any(Function), false, expect.any(Number), false)
    expect(repository.finishExecution).toHaveBeenCalledWith(context, message, expect.objectContaining({ success: true }))
    expect(logger.append).toHaveBeenCalledWith(expect.objectContaining({ primitiveCode: 'run_test_baseline', outcome: 'succeeded' }))
    expect(logger.append).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'completed' }))
  })

  it('reinstala as dependências antes do gate pós-desenvolvimento', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-environment', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const workspace = {
      path: '/worktree', branch: 'motor-v3/task/901/a1', baseCommit: 'abc',
      integrationPath: '/integration', integrationBranch: 'integration-task',
    }
    const worktrees = {
      prepareIntegration: vi.fn().mockResolvedValue({ ...workspace, path: '/integration' }),
      prepare: vi.fn().mockResolvedValue(workspace),
    }
    const environment = { prepare: vi.fn().mockResolvedValue(['.']) }
    const testGate = {
      request: vi.fn()
        .mockResolvedValueOnce({ id: 80, phase: 'baseline', status: 'passed', failures: [] })
        .mockResolvedValueOnce({
          id: 81, phase: 'post_dev', status: 'passed', failures: [], comparisonStatus: 'no_regression',
          newFailures: [], preExistingFailures: [], resolvedFailures: [],
        }),
    }
    const worker = {
      executeTask: vi.fn().mockImplementation(async (
        primitiveContext: Record<string, unknown>,
        _prompt: unknown,
        _models: unknown,
        _onFailure: unknown,
        gate: ((gateContext: Record<string, unknown>, phase: 'post_dev') => Promise<unknown>) | undefined,
      ) => {
        await gate?.(primitiveContext, 'post_dev')
        return { success: true, attempts: 1, postDevRunId: 81 }
      }),
    }
    const consumer = new SubtaskExecutionConsumer(
      repository as never, worktrees as never, worker as never, {}, {}, undefined,
      testGate as never, environment as never,
    )

    await consumer.handle(message)

    expect(environment.prepare).toHaveBeenCalledWith('/worktree')
    expect(testGate.request).toHaveBeenCalledTimes(2)
    expect(environment.prepare.mock.invocationCallOrder[1]).toBeLessThan(testGate.request.mock.invocationCallOrder[1])
  })

  it('reinstala as dependências antes do gate ao recuperar uma sessão concluída', async () => {
    const recoveredContext = {
      ...context,
      workspacePath: '/worktree-recovered',
      workspaceBranch: 'motor-v3/task/901/a1',
      workspaceBaseCommit: 'abc',
    }
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(recoveredContext),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-recovered-session', type: 'SUBTASK_EXECUTION_COMPLETED' }),
      closeDevelopmentSession: vi.fn().mockResolvedValue(undefined),
    }
    const environment = { prepare: vi.fn().mockResolvedValue(['.']) }
    const testGate = {
      request: vi.fn().mockResolvedValue({
        id: 82, phase: 'post_dev', status: 'passed', failures: [], comparisonStatus: 'no_regression',
        newFailures: [], preExistingFailures: [], resolvedFailures: [],
      }),
    }
    const worker = {
      recoverCompletedTask: vi.fn().mockImplementation(async (
        primitiveContext: Record<string, unknown>,
        _response: string,
        gate: ((gateContext: Record<string, unknown>, phase: 'post_dev') => Promise<unknown>) | undefined,
      ) => {
        await gate?.(primitiveContext, 'post_dev')
        return { success: true, attempts: 1, postDevRunId: 82 }
      }),
    }
    const consumer = new SubtaskExecutionConsumer(
      repository as never, {} as never, worker as never, {}, {}, undefined,
      testGate as never, environment as never,
    )

    await consumer.recoverCompletedSession({
      message, sessionId: 'session-recovered', sessionKey: 'dev-recovered', model: 'modelo-a',
      response: 'Feito ::DONE::', baselineRunId: 80,
    })

    expect(environment.prepare).toHaveBeenCalledWith('/worktree-recovered', { allowBaseWorkspace: undefined })
    expect(environment.prepare.mock.invocationCallOrder[0]).toBeLessThan(testGate.request.mock.invocationCallOrder[0])
  })

  it('bloqueia antes do DEV quando o baseline ambiental permanece vermelho', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      recordWorkspace: vi.fn(), getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      blockExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'blocked-1', type: 'SUBTASK_EXECUTION_BLOCKED' }),
    }
    const integration = {
      path: '/repo', branch: 'base-desenvolvimento', baseCommit: 'abc',
      integrationPath: '/repo', integrationBranch: 'base-desenvolvimento',
    }
    const worktrees = { prepareIntegration: vi.fn().mockResolvedValue(integration), prepare: vi.fn() }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const failure = { fingerprint: 'missing-package', suite: 'queue.test.ts', errorType: 'Error', normalizedMessage: "Cannot find package 'amqplib'", rawExcerpt: '', occurrenceCount: 1, classification: 'unclassified' }
    const testGate = { request: vi.fn().mockResolvedValue({ id: 60, phase: 'baseline', status: 'failed', failures: [failure] }) }
    const environment = { prepare: vi.fn().mockResolvedValue(['projects/gerenteagentes/motor-v3']) }
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue({ governed: true }) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger, testGate as never, environment as never, undefined, undefined, undefined, governedFailureHandler as never)

    await consumer.handle(message)

    expect(testGate.request).toHaveBeenCalledTimes(2)
    expect(worktrees.prepare).not.toHaveBeenCalled()
    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(repository.blockExecution).toHaveBeenCalledWith(context, message, expect.stringContaining('ambiente do baseline'))
    expect(governedFailureHandler.handleFailure).toHaveBeenCalledWith(
      'baseline_red',
      expect.objectContaining({ taskId: context.taskId, subtaskId: context.subtaskId }),
      expect.objectContaining({ code: 'BASELINE_RED' }),
    )
  })

  it('aciona o Monitor na integração e libera o DEV somente após recuperação verde', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined), recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-recovered', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const integration = {
      path: '/integration', branch: 'integration-task', baseCommit: 'abc',
      integrationPath: '/integration', integrationBranch: 'integration-task',
    }
    const worktrees = {
      prepareIntegration: vi.fn().mockResolvedValue(integration),
      prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'dev', baseCommit: 'fixed', integrationPath: '/integration', integrationBranch: 'integration-task' }),
    }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, attempts: 1 }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const failure = { fingerprint: 'real-test', suite: 'feature.test.ts', errorType: 'AssertionError', normalizedMessage: 'expected true', rawExcerpt: '', occurrenceCount: 1, classification: 'unclassified' }
    const testGate = { request: vi.fn().mockResolvedValue({ id: 70, phase: 'baseline', status: 'failed', failures: [failure] }) }
    const environment = { prepare: vi.fn().mockResolvedValue([]) }
    const recovery = { recover: vi.fn().mockResolvedValue({ success: true, baseline: { id: 71, phase: 'baseline', status: 'passed', failures: [] }, integrationCommit: 'fixed' }) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger, testGate as never, environment as never, recovery as never)

    await consumer.handle(message)

    expect(recovery.recover).toHaveBeenCalledWith(context, integration, expect.objectContaining({ id: 70 }), message)
    expect(worker.executeTask).toHaveBeenCalledWith(expect.objectContaining({ baselineRunId: 71, baseCommitSha: 'fixed' }), expect.any(Object), ['modelo-a'], expect.any(Function), expect.any(Function), false, expect.any(Number), false)
    expect(repository.finishExecution).toHaveBeenCalledWith(context, message, expect.objectContaining({ success: true }))
  })

  it('classifica regressão do gate no catálogo e preserva o rework', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined), recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'failed-gate', type: 'SUBTASK_EXECUTION_FAILED' }),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'dev', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const testGate = { request: vi.fn() }
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue({ governed: true }) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger, testGate as never, undefined, undefined, undefined, undefined, governedFailureHandler as never)
    const gateContext = {
      taskId: context.taskId, databaseTaskId: context.databaseTaskId, projectId: context.projectId,
      subtaskId: context.subtaskId, executionId: message.executionId, generation: 1,
      projectSlug: context.projectSlug, repoPath: context.repoPath, worktreePath: '/worktree', branchName: 'dev',
      baseCommitSha: 'abc', baselineRunId: 10, buildCommand: context.buildCommand, testCommand: context.testCommand,
      agentId: context.agentId, db: {}, consoleApi: {}, logger: console,
    }
    testGate.request.mockResolvedValue({ id: 11, comparisonStatus: 'regression', newFailures: [{ suite: 'new.test.ts', normalizedMessage: 'boom' }], preExistingFailures: [], resolvedFailures: [] })

    const result = await (consumer as any).runDifferentialGate(context, gateContext, 'rework', message)

    expect(result.success).toBe(false)
    expect(governedFailureHandler.handleFailure).toHaveBeenCalledWith(
      'gate_result', expect.objectContaining({ metadata: expect.objectContaining({ phase: 'rework', testRunId: 11 }) }),
      expect.objectContaining({ code: 'integration_gate_failed' }),
    )
  })

  it('bloqueia em preflight quando a base promovida conflita com a integração', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      blockExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'blocked-lineage', type: 'SUBTASK_EXECUTION_BLOCKED' }),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-lineage', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const worktrees = {
      prepareIntegration: vi.fn().mockRejectedValue(new IntegrationBaseSyncConflictError(
        'task-p6-845', 'motor-v3-work/integration-task-p6-845', 'origin/base-desenvolvimento',
        'CONFLICT (content): Merge conflict in database/schema.ts',
      )),
      prepare: vi.fn(),
    }
    const worker = { executeTask: vi.fn() }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const testGate = { request: vi.fn() }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger, testGate as never)

    await consumer.handle(message)

    // Não queima tentativa do programador: bloqueio acionável para o monitor.
    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(repository.blockExecution).toHaveBeenCalledWith(context, message, expect.stringContaining('conflitou'))
    expect(repository.blockExecution).toHaveBeenCalledWith(context, message, expect.stringContaining('database/schema.ts'))
    expect(logger.append).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'completed', outcome: 'failed', reasonCode: 'baseline_preflight_failed',
    }))
  })

  it('registra o sync da linhagem com a base promovida antes do baseline', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-lineage-ok', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const lineage = { status: 'merged', baseRef: 'origin/base-desenvolvimento', integrationCommit: 'novo', subtaskCommit: 'novo' } as const
    const worktrees = {
      prepareIntegration: vi.fn().mockResolvedValue({
        path: '/integration', branch: 'integration-task', baseCommit: 'novo',
        integrationPath: '/integration', integrationBranch: 'integration-task', lineage,
      }),
      prepare: vi.fn().mockResolvedValue({
        path: '/worktree', branch: 'motor-v3/task/901/a1', baseCommit: 'novo',
        integrationPath: '/integration', integrationBranch: 'integration-task',
      }),
    }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, attempts: 1, postDevRunId: 52 }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const testGate = { request: vi.fn().mockResolvedValue({ id: 51, phase: 'baseline', status: 'passed', failures: [] }) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger, testGate as never)

    await consumer.handle(message)

    expect(worktrees.prepareIntegration).toHaveBeenCalledWith(expect.objectContaining({ subtaskId: 901 }))
    expect(logger.append).toHaveBeenCalledWith(expect.objectContaining({
      primitiveCode: 'sync_task_lineage', outcome: 'succeeded', result: lineage,
    }))
    // O baseline roda sobre a integração já sincronizada.
    expect(testGate.request).toHaveBeenCalledWith(expect.objectContaining({ commitSha: 'novo', workspacePath: '/integration' }), message)
  })
})

describe('SubtaskExecutionConsumer — verificação pós-conclusão external_operation', () => {
  async function runExternal(response: string, worktreePath: string, notifier = { notify: vi.fn().mockResolvedValue(undefined) }) {
    const externalContext = { ...context, completionKind: 'external_operation', workspacePath: worktreePath }
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(externalContext),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      completeNoCodeExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'delivered-1', type: 'SUBTASK_NO_CODE_COMPLETED' }),
      closeDevelopmentSession: vi.fn().mockResolvedValue(undefined),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: worktreePath, branch: 'branch', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, response, attempts: 1 }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const events: Array<{ taskId: string; event: string; payload: Record<string, unknown> }> = []
    const taskEvents = { record: vi.fn(async (taskId: string, event: string, _actor: string, payload?: Record<string, unknown> | null) => {
      events.push({ taskId, event, payload: payload ?? {} })
    }) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger, undefined, undefined, undefined, undefined, undefined, undefined, taskEvents as never, notifier as never)
    await consumer.handle(message)
    return { repository, logger, notifier, events }
  }

  it('alerta caminho ausente sem reverter a conclusão entregue', async () => {
    const worktree = await mkdtemp(join(tmpdir(), 'motor-external-check-'))
    try {
      const { repository, logger, notifier, events } = await runExternal(
        'O que foi feito: gerei o runbook.\nComo verificar: veja runbook.md\n::DONE::', worktree,
      )
      expect(repository.completeNoCodeExecution).toHaveBeenCalled()
      expect(notifier.notify).toHaveBeenCalledWith(expect.objectContaining({
        taskId: message.taskId, blockReason: 'external_operation_missing_artifact',
        summary: expect.stringContaining('runbook.md'),
      }))
      expect(logger.append).toHaveBeenCalledWith(expect.objectContaining({
        reasonCode: 'external_operation_missing_artifact',
        result: expect.objectContaining({ missingPaths: ['runbook.md'] }),
      }))
      expect(events).toContainEqual(expect.objectContaining({ event: 'subtask.external_artifact_alert' }))
    } finally { await rm(worktree, { recursive: true, force: true }) }
  })

  it('não alerta arquivo existente nem resposta sem caminho', async () => {
    const worktree = await mkdtemp(join(tmpdir(), 'motor-external-check-'))
    try {
      execFileSync('git', ['init', '-q', worktree])
      execFileSync('git', ['-C', worktree, 'config', 'user.email', 'motor@test.local'])
      execFileSync('git', ['-C', worktree, 'config', 'user.name', 'Motor Test'])
      await writeFile(join(worktree, 'runbook.md'), '# ok')
      execFileSync('git', ['-C', worktree, 'add', 'runbook.md'])
      execFileSync('git', ['-C', worktree, 'commit', '-qm', 'runbook'])
      const existing = await runExternal('O que foi feito: gerei o runbook.\nComo verificar: veja runbook.md\n::DONE::', worktree)
      const noPath = await runExternal('O que foi feito: operação concluída.\nComo verificar: consulte o painel.\n::DONE::', worktree)
      expect(existing.notifier.notify).not.toHaveBeenCalled()
      expect(noPath.notifier.notify).not.toHaveBeenCalled()
    } finally { await rm(worktree, { recursive: true, force: true }) }
  })

  it('alerta arquivo untracked no worktree como não persistente', async () => {
    const worktree = await mkdtemp(join(tmpdir(), 'motor-external-check-'))
    try {
      execFileSync('git', ['init', '-q', worktree])
      execFileSync('git', ['-C', worktree, 'config', 'user.email', 'motor@test.local'])
      execFileSync('git', ['-C', worktree, 'config', 'user.name', 'Motor Test'])
      await writeFile(join(worktree, 'tracked.txt'), 'base\n')
      execFileSync('git', ['-C', worktree, 'add', 'tracked.txt'])
      execFileSync('git', ['-C', worktree, 'commit', '-qm', 'base'])
      await writeFile(join(worktree, 'runbook.md'), '# apenas no worktree')
      const { repository, logger, notifier, events } = await runExternal(
        'O que foi feito: gerei o runbook.\nComo verificar: veja runbook.md\n::DONE::', worktree,
      )
      expect(repository.completeNoCodeExecution).toHaveBeenCalled()
      expect(notifier.notify).toHaveBeenCalledWith(expect.objectContaining({
        blockReason: 'external_operation_non_persistent_artifact',
      }))
      expect(logger.append).toHaveBeenCalledWith(expect.objectContaining({
        reasonCode: 'external_operation_non_persistent_artifact',
        result: expect.objectContaining({ nonPersistentPaths: ['runbook.md'] }),
      }))
      expect(events).toContainEqual(expect.objectContaining({
        event: 'subtask.external_artifact_alert',
        payload: expect.objectContaining({ reasonCode: 'external_operation_non_persistent_artifact' }),
      }))
    } finally { await rm(worktree, { recursive: true, force: true }) }
  })

  it('registra erro de fs e preserva a conclusão', async () => {
    const { repository, logger } = await runExternal(
      'O que foi feito: operação concluída.\nComo verificar: veja runbook.md\n::DONE::', null as never,
    )
    expect(repository.completeNoCodeExecution).toHaveBeenCalled()
    expect(logger.append).toHaveBeenCalledWith(expect.objectContaining({ reasonCode: 'external_operation_artifact_check_failed' }))
  })

  // ── Gate de capacidade na escalada (task-p2-1240): resultado providerHold ──
  const holdMessage: QueueMessage = {
    ...message,
    messageId: 'execute-hold-1',
    payload: { ...message.payload, reservedModel: 'vllm/qwen4', reservedProvider: 'vllm' },
  }
  const holdBase = () => ({
    getExecutionContext: vi.fn().mockResolvedValue(context),
    getDevelopmentModelChain: vi.fn().mockResolvedValue(['vllm/qwen4']),
    getDevelopmentModelChainPairs: vi.fn().mockResolvedValue([{ model: 'vllm/qwen4', provider: 'vllm' }]),
    recordModelFailure: vi.fn().mockResolvedValue(undefined),
    recordWorkspace: vi.fn().mockResolvedValue(undefined),
    decideEscalationCapacity: vi.fn(),
    parkSubtaskForProviderCapacityWait: vi.fn().mockResolvedValue(true),
    closeDevelopmentSession: vi.fn().mockResolvedValue(undefined),
    finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-hold-1', type: 'SUBTASK_EXECUTION_COMPLETED' }),
  })

  it('providerHold provider_limit: parka com wait provider_limit, sem publicar falha e sem fechar execução', async () => {
    const repository = holdBase()
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'b', baseCommit: 'abc' }) }
    const worker = {
      executeTask: vi.fn().mockResolvedValue({
        success: false, attempts: 1, model: 'alibaba/x',
        error: 'Sem cota no provider de destino da escalada (alibaba); subtarefa retida em espera de capacidade',
        providerHold: { reason: 'provider_limit', provider: 'alibaba', limitValue: 2 },
      }),
    }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(holdMessage)

    // O hook é injetado na 11ª posição com a semente contada da mensagem.
    expect(worker.executeTask.mock.calls[0][10]).toMatchObject({ countedProvider: 'vllm' })
    expect(repository.parkSubtaskForProviderCapacityWait).toHaveBeenCalledWith(
      expect.objectContaining({ subtaskId: 901 }), holdMessage, 'alibaba', 2,
    )
    // Hold NÃO é falha: sem SUBTASK_EXECUTION_FAILED, sem finishExecution.
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(repository.recordModelFailure).not.toHaveBeenCalled()
    expect(logger.append).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'completed', outcome: 'executed', reasonCode: 'provider_limit',
      result: expect.objectContaining({ queue: 'motor_execution_wait_queue', parked: true, provider: 'alibaba', limitValue: 2 }),
    }))
  })

  it('providerHold unresolved_provider: não parka (bloqueio durável é da transação da decisão) e loga o motivo', async () => {
    const repository = holdBase()
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'b', baseCommit: 'abc' }) }
    const worker = {
      executeTask: vi.fn().mockResolvedValue({
        success: false, attempts: 0, model: 'sem-provider',
        error: 'Escalada bloqueada: provider não derivável na cadeia (bloqueio durável registrado na transação da decisão)',
        providerHold: { reason: 'unresolved_provider' },
      }),
    }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(holdMessage)

    expect(repository.parkSubtaskForProviderCapacityWait).not.toHaveBeenCalled()
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(logger.append).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'completed', outcome: 'executed', reasonCode: 'provider_config_unresolved',
      result: expect.objectContaining({ blocked: true, parked: true }),
    }))
  })

  it('legado: repositório sem métodos de gate não constrói o hook e o executeTask mantém a aridade original', async () => {
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['modelo-a']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...message, messageId: 'completed-1', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'b', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, response: 'Feito ::DONE::', attempts: 1 }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)

    await consumer.handle(holdMessage)

    // Sem capacidade de decisão no repositório: mesma chamada de sempre (8 args).
    expect(worker.executeTask.mock.calls[0]).toHaveLength(8)
    expect(repository.finishExecution).toHaveBeenCalled()
  })
})
// @vitest-environment node
