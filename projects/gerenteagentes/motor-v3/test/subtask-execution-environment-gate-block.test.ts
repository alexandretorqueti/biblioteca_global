// @vitest-environment node
// ---------------------------------------------------------------------------
// Regressão do bloqueio 5489 / subtarefa 2760 (tarefa fix-nocode-worktree-env-5489):
// o consumidor roteia `environmentGateFailure` (falha de AMBIENTE persistente no
// gate, já com preparo sob demanda + re-tentativa única esgotados) para BLOQUEIO
// durável com recomendação específica — sem finishExecution, sem
// SUBTASK_EXECUTION_FAILED, sem queima de tentativa, sem cooldown/promoção de
// modelo — nas DUAS lanes (normal e urgente; regra "gate corrigido num ponto,
// irmãos esquecidos"). Sessão fechada e lease liberado para não segurar
// capacidade. Espelha test/subtask-execution-create-transient-defer.test.ts.
// ---------------------------------------------------------------------------
import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const ENV_ERROR = 'Build/testes falharam (build): Command failed: Cannot find package vitest'

const message: QueueMessage = {
  messageId: 'execute-env-1', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-env-5489',
  executionId: 'execution-env-1', payload: { subtaskId: 2760, seq: 2 },
  timestamp: new Date().toISOString(), correlationId: 'corr-e1', causationId: 'ready-e1', attempt: 1,
}

const context = {
  taskId: 'task-env-5489', databaseTaskId: 1502, projectId: 640, subtaskId: 2760, seq: 2,
  taskTitle: 'run_build ambiental', taskDescription: 'Detectar falha ambiental', title: 'run_build ambiental',
  scope: 'motor-v3', acceptanceCriteria: ['Retry único'], deliverables: ['run_build com retry'],
  projectSlug: 'gerenteagentes', repoPath: '/repo', baseBranch: 'base-desenvolvimento',
  buildCommand: 'npm run build', testCommand: 'npm test', agentId: 'gerenteagentes',
  workspacePath: '/worktree', workspaceBranch: 'motor-v3-work/subtask-env-5489-2760-a1', workspaceBaseCommit: 'abc',
  completionKind: 'code_change', generation: 1,
}

/** Resultado exato que o WorkerLauncher devolve na falha ambiental persistente. */
function envGateResult(overrides: Record<string, unknown> = {}) {
  return {
    success: false,
    attempts: 0, // tentativa estornada pelo launcher — não queimada
    error: ENV_ERROR,
    hasChanges: true,
    buildPassed: false,
    environmentGateFailure: true,
    ...overrides,
  }
}

function repositoryDouble(overrides: Record<string, unknown> = {}) {
  return {
    getExecutionContext: vi.fn(async () => context),
    getDevelopmentModelChain: vi.fn(async () => ['modelo-a']),
    recordModelFailure: vi.fn(async () => undefined),
    recordWorkspace: vi.fn(async () => undefined),
    getLiveDevelopmentLease: vi.fn(async () => null),
    heartbeatDevelopmentLease: vi.fn(async () => undefined),
    closeDevelopmentSession: vi.fn(async () => undefined),
    releaseDevelopmentLeaseAndWake: vi.fn(async () => ({ deleted: 1, woken: 0 })),
    blockExecution: vi.fn(async () => ({ ...message, messageId: 'blocked-1', type: 'SUBTASK_EXECUTION_BLOCKED' })),
    finishExecution: vi.fn(async () => ({ ...message, messageId: 'failed-1', type: 'SUBTASK_EXECUTION_FAILED' })),
    ...overrides,
  }
}

function buildConsumer(repository: any, worker: any, options: { lock?: any } = {}) {
  const logger = { append: vi.fn(async () => undefined) }
  const worktrees = { prepare: vi.fn(async () => ({ path: '/worktree', branch: context.workspaceBranch, baseCommit: 'abc' })), prepareIntegration: vi.fn() }
  const taskEvents = { record: vi.fn(async () => undefined) }
  const consumer = new SubtaskExecutionConsumer(
    repository, worktrees, worker, {}, {}, logger,
    undefined, undefined, undefined, options.lock, undefined, undefined, taskEvents,
  )
  return { consumer, logger, taskEvents }
}

// ── Lane NORMAL ─────────────────────────────────────────────────────────────

describe('SubtaskExecutionConsumer — falha ambiental persistente no gate (lane normal)', () => {
  it('bloqueia com recomendação específica, sem finishExecution/burn/cooldown; sessão fechada e lease liberado', async () => {
    const repository = repositoryDouble()
    const worker = { executeTask: vi.fn(async () => envGateResult()), recoverCompletedTask: vi.fn() }
    const { consumer, logger, taskEvents } = buildConsumer(repository, worker)

    await consumer.handle(message)

    // Bloqueio durável com reasonCode/phase próprios + recomendação no motivo.
    expect(repository.blockExecution).toHaveBeenCalledTimes(1)
    const [blockContext, blockMessage, reason, options] = repository.blockExecution.mock.calls[0]
    expect(blockContext).toMatchObject({ subtaskId: 2760 })
    expect(blockMessage).toBe(message)
    expect(reason).toContain('Cannot find package')
    expect(reason).toContain('Recomendação')
    expect(options).toEqual({ blockReason: 'environment_gate_failed', phase: 'development_gate' })
    // Sem caminho terminal de falha comum: nada de SUBTASK_EXECUTION_FAILED/burn.
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(repository.recordModelFailure).not.toHaveBeenCalled()
    // Sessão fechada + lease liberado (não segurar capacidade — precedente zumbi 1902).
    expect(repository.closeDevelopmentSession).toHaveBeenCalled()
    expect(repository.releaseDevelopmentLeaseAndWake).toHaveBeenCalledWith(2760)
    // Evento + trilha com reasonCode próprio.
    expect(taskEvents.record).toHaveBeenCalledWith(
      'task-env-5489', 'SUBTASK_EXECUTION_BLOCKED', 'motor',
      expect.objectContaining({ subtaskId: 2760, success: false, environmentGateFailure: true }),
    )
    const last = logger.append.mock.calls.at(-1)![0] as Record<string, any>
    expect(last).toMatchObject({ phase: 'completed', outcome: 'failed', reasonCode: 'environment_gate_failed' })
    expect(last.result).toMatchObject({ nextMessageType: 'SUBTASK_EXECUTION_BLOCKED', attempts: 0 })
  })

  it('falha de código SEM a flag mantém o fluxo histórico (finishExecution/burn)', async () => {
    const repository = repositoryDouble()
    const worker = {
      executeTask: vi.fn(async () => ({ success: false, attempts: 1, error: 'Build/testes falharam (test): erro de compilacao', hasChanges: true, buildPassed: false })),
      recoverCompletedTask: vi.fn(),
    }
    const { consumer } = buildConsumer(repository, worker)

    await consumer.handle(message)

    expect(repository.blockExecution).not.toHaveBeenCalled()
    expect(repository.finishExecution).toHaveBeenCalledWith(
      context, message,
      expect.objectContaining({ success: false, error: expect.stringContaining('erro de compilacao') }),
    )
  })
})

// ── Lane URGENTE (irmã — mesma classe de roteamento) ────────────────────────

async function createGitRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'env-gate-urgent-'))
  const remote = join(dir, 'origin.git')
  const work = join(dir, 'work')
  execFileSync('git', ['init', '--bare', '-q', remote])
  execFileSync('git', ['init', '-q', work])
  const git = (args: string[]) => execFileSync('git', args, { cwd: work })
  git(['config', 'user.email', 'teste@local'])
  git(['config', 'user.name', 'Teste'])
  git(['remote', 'add', 'origin', remote])
  await writeFile(join(work, 'README.md'), 'base\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'baseline'])
  git(['branch', '-M', 'base-desenvolvimento'])
  git(['push', '-q', '-u', 'origin', 'base-desenvolvimento'])
  const head = String(git(['rev-parse', 'HEAD'])).trim()
  return { dir, work, remote, head }
}

function lockDouble() {
  let owner: string | null = null
  return {
    isDeployLocked: vi.fn(async () => owner !== null),
    requeueForDeployRetry: vi.fn(async () => undefined),
    acquireDeployLock: vi.fn(async (next: string) => {
      if (owner && owner !== next) return false
      owner = next
      return true
    }),
    releaseDeployLock: vi.fn(async (expected: string) => {
      if (owner === expected) owner = null
    }),
    getDeployLockOwner: vi.fn(async () => owner),
    currentOwner: () => owner,
  }
}

describe('SubtaskExecutionConsumer — falha ambiental persistente no gate (lane urgente)', () => {
  const urgentMessage: QueueMessage = { ...message, taskId: 'task-urg-env', messageId: 'urgent-exec-e1' }

  it('bloqueia com recomendação, libera a lock urgente, sem finishExecution/burn', async () => {
    const repo = await createGitRepo()
    const urgent = {
      ...context,
      taskId: 'task-urg-env', taskTitle: 'Hotfix crítico', title: 'URGENTE: Hotfix crítico',
      repoPath: repo.work, workspacePath: repo.work, workspaceBranch: 'base-desenvolvimento', workspaceBaseCommit: repo.head,
      buildCommand: 'exit 0', testCommand: 'exit 0', urgente: true,
    }
    const repository = repositoryDouble({ getExecutionContext: vi.fn(async () => urgent) })
    const worker = { executeTask: vi.fn(async () => envGateResult()), recoverCompletedTask: vi.fn() }
    const lock = lockDouble()
    const { consumer, logger } = buildConsumer(repository, worker, { lock })

    await consumer.handle(urgentMessage)

    expect(worker.executeTask).toHaveBeenCalled()
    expect(repository.blockExecution).toHaveBeenCalledTimes(1)
    const [, , reason, options] = repository.blockExecution.mock.calls[0]
    expect(reason).toContain('Recomendação')
    expect(options).toEqual({ blockReason: 'environment_gate_failed', phase: 'development_gate' })
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(repository.recordModelFailure).not.toHaveBeenCalled()
    // A urgente bloqueada NÃO segura a lock da base.
    expect(lock.currentOwner()).toBeNull()
    const last = logger.append.mock.calls.at(-1)![0] as Record<string, any>
    expect(last).toMatchObject({ phase: 'completed', outcome: 'failed', reasonCode: 'environment_gate_failed' })
    // Nada foi publicado na base.
    const remoteHead = String(execFileSync('git', ['--git-dir', repo.remote, 'rev-parse', 'refs/heads/base-desenvolvimento'])).trim()
    expect(remoteHead).toBe(repo.head)
  })
})
