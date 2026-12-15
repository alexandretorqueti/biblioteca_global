// @vitest-environment node
// ---------------------------------------------------------------------------
// Modo urgente (Fase B) — lane direta no diretório-base.
//
// Cobre o contrato decidido com o Alexandre em 2026-12-12:
// (1) commit de TUDO no diretório-base (git add -A), (2) gate mínimo
// obrigatório build+typecheck, (3) lock única `urgente-<taskId>` com entrada
// reentrante para a própria tarefa e barreira para os demais fluxos.
// Os testes usam repositórios git reais em /tmp com remote bare local — o
// push é verificado de ponta a ponta sem rede.
// ---------------------------------------------------------------------------
import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const message: QueueMessage = {
  messageId: 'urgent-exec-1', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-urg-1',
  executionId: 'execution-urgent-1', payload: { subtaskId: 901, seq: 1 },
  timestamp: new Date().toISOString(), correlationId: 'corr-u1', causationId: 'ready-u1', attempt: 1,
}

async function createGitRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'urgent-lane-'))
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

function urgentContext(work: string, head: string) {
  return {
    taskId: 'task-urg-1', databaseTaskId: 701, projectId: 6, subtaskId: 901, seq: 1,
    taskTitle: 'Hotfix crítico', taskDescription: 'Corrigir agora', title: 'URGENTE: Hotfix crítico',
    scope: 'Hotfix direto na base', acceptanceCriteria: ['Hotfix commitado e pushado'], deliverables: ['Commit na base'],
    projectSlug: 'projeto', repoPath: work, baseBranch: 'base-desenvolvimento',
    buildCommand: 'exit 0', testCommand: 'exit 0', agentId: 'agent-1',
    workspacePath: work, workspaceBranch: 'base-desenvolvimento', workspaceBaseCommit: head,
    completionKind: 'code_change', urgente: true, generation: 1,
  }
}

function repositoryDouble(context: ReturnType<typeof urgentContext>) {
  return {
    getExecutionContext: vi.fn(async () => context),
    getDevelopmentModelChain: vi.fn(async () => ['modelo-a']),
    recordModelFailure: vi.fn(async () => undefined),
    recordWorkspace: vi.fn(async () => undefined),
    getLiveDevelopmentLease: vi.fn(async () => null),
    heartbeatDevelopmentLease: vi.fn(async () => undefined),
    finishExecution: vi.fn(async () => ({ ...message, messageId: 'failed-1', type: 'SUBTASK_EXECUTION_FAILED' })),
    completeUrgentExecution: vi.fn(async () => ({
      verified: message,
      next: { ...message, messageId: 'deploy-1', type: 'DEPLOY_REQUESTED' },
    })),
    closeDevelopmentSession: vi.fn(async () => undefined),
    clearReadLoopIncidents: vi.fn(async () => undefined),
  }
}

function lockDouble(initialOwner: string | null = null) {
  let owner = initialOwner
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

function buildConsumer(repository: any, worker: any, lock: any) {
  const logger = { append: vi.fn(async () => undefined) }
  const worktrees = { prepare: vi.fn(), prepareIntegration: vi.fn() }
  const consumer = new SubtaskExecutionConsumer(
    repository, worktrees, worker, {}, {}, logger, undefined, undefined, undefined, lock,
  )
  return { consumer, logger, worktrees }
}

function remoteHead(remote: string): string {
  return String(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/base-desenvolvimento'])).trim()
}

/** Simula o promote de OUTRA tarefa no origin enquanto a sessão urgente roda (b5309). */
async function advanceRemote(repo: { dir: string; remote: string }, file: string, content: string): Promise<string> {
  const other = join(repo.dir, 'other')
  execFileSync('git', ['clone', '-q', '--branch', 'base-desenvolvimento', repo.remote, other])
  const git = (args: string[]) => execFileSync('git', args, { cwd: other })
  git(['config', 'user.email', 'outro@local'])
  git(['config', 'user.name', 'Outro'])
  await writeFile(join(other, file), content)
  git(['add', '-A'])
  git(['commit', '-qm', 'promote de outra tarefa'])
  git(['push', '-q', 'origin', 'base-desenvolvimento'])
  return String(git(['rev-parse', 'HEAD'])).trim()
}

describe('SubtaskExecutionConsumer — lane urgente (Fase B)', () => {
  it('feliz: trava lock própria, executa sem worktree, roda gate, commita tudo e pusha na base', async () => {
    const repo = await createGitRepo()
    const context = urgentContext(repo.work, repo.head)
    const repository = repositoryDouble(context)
    const lock = lockDouble()
    const worker = {
      executeTask: vi.fn(async () => {
        await writeFile(join(repo.work, 'hotfix.ts'), 'export const x = 1\n')
        return { success: true, response: 'Pronto ::DONE::', attempts: 1 }
      }),
      recoverCompletedTask: vi.fn(),
    }
    const { consumer, logger, worktrees } = buildConsumer(repository, worker, lock)

    await consumer.handle(message)

    // workspace = diretório-base (nenhum worktree preparado)
    expect(worktrees.prepare).not.toHaveBeenCalled()
    expect(worktrees.prepareIntegration).not.toHaveBeenCalled()
    expect(lock.acquireDeployLock).toHaveBeenCalledWith('urgente-task-urg-1', expect.any(String))
    expect(repository.recordWorkspace).toHaveBeenCalledWith(901, repo.work, 'base-desenvolvimento', repo.head)
    const prompt = worker.executeTask.mock.calls[0][1] as { header: string }
    expect(prompt.header).toContain('MODO URGENTE')
    expect(prompt.header).toContain(repo.work)
    expect(repository.completeUrgentExecution).toHaveBeenCalledWith(
      context, message, expect.objectContaining({ commitSha: expect.any(String) }),
    )
    expect(repository.finishExecution).not.toHaveBeenCalled()
    // o push chegou ao remote com o commit novo da base
    expect(remoteHead(repo.remote)).not.toBe(repo.head)
    expect(remoteHead(repo.remote)).toBe(String(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.work })).trim())
    // lock liberada ao concluir
    expect(lock.currentOwner()).toBeNull()
    const last = logger.append.mock.calls.at(-1)![0] as Record<string, any>
    expect(last).toMatchObject({ phase: 'completed', outcome: 'succeeded', reasonCode: 'urgent_delivered' })
  })

  it('gate de qualidade falhou: subtarefa morre `failed` com evidência, sem push', async () => {
    const repo = await createGitRepo()
    const context = { ...urgentContext(repo.work, repo.head), buildCommand: 'echo "boom de build" 1>&2; exit 1' }
    const repository = repositoryDouble(context)
    const lock = lockDouble()
    const worker = {
      executeTask: vi.fn(async () => {
        await writeFile(join(repo.work, 'quebrado.ts'), 'invalido\n')
        return { success: true, response: 'Pronto ::DONE::', attempts: 1 }
      }),
      recoverCompletedTask: vi.fn(),
    }
    const { consumer, logger } = buildConsumer(repository, worker, lock)

    await consumer.handle(message)

    expect(repository.completeUrgentExecution).not.toHaveBeenCalled()
    expect(repository.finishExecution).toHaveBeenCalledWith(
      expect.objectContaining({ subtaskId: 901 }), message,
      expect.objectContaining({ success: false, error: expect.stringContaining('Gate de qualidade') }),
    )
    // nada foi publicado na base
    expect(remoteHead(repo.remote)).toBe(repo.head)
    expect(lock.currentOwner()).toBeNull()
    const gateEntry = logger.append.mock.calls
      .map(call => call[0] as Record<string, any>)
      .find(entry => entry.primitiveCode === 'urgent_quality_gate')
    expect(gateEntry).toMatchObject({ outcome: 'failed' })
  })

  it('sessão bem-sucedida sem alteração nem commit novo: falha honesta `urgent_no_changes`', async () => {
    const repo = await createGitRepo()
    const context = urgentContext(repo.work, repo.head)
    const repository = repositoryDouble(context)
    const lock = lockDouble()
    const worker = {
      executeTask: vi.fn(async () => ({ success: true, response: 'Nada a fazer ::DONE::', attempts: 1 })),
      recoverCompletedTask: vi.fn(),
    }
    const { consumer, logger } = buildConsumer(repository, worker, lock)

    await consumer.handle(message)

    expect(repository.completeUrgentExecution).not.toHaveBeenCalled()
    expect(repository.finishExecution).toHaveBeenCalledWith(
      expect.anything(), message,
      expect.objectContaining({ success: false, error: expect.stringContaining('não produziu alteração') }),
    )
    const last = logger.append.mock.calls.at(-1)![0] as Record<string, any>
    expect(last).toMatchObject({ reasonCode: 'urgent_no_changes' })
    expect(lock.currentOwner()).toBeNull()
  })

  it('lock ocupada por batch externo: requeue no gate de entrada, nada executa', async () => {
    const repo = await createGitRepo()
    const repository = repositoryDouble(urgentContext(repo.work, repo.head))
    const lock = lockDouble('batch-deploy-9')
    const worker = { executeTask: vi.fn(), recoverCompletedTask: vi.fn() }
    const { consumer } = buildConsumer(repository, worker, lock)

    await consumer.handle(message)

    expect(lock.requeueForDeployRetry).toHaveBeenCalledWith(message, 'deploy_in_progress')
    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(repository.completeUrgentExecution).not.toHaveBeenCalled()
    expect(lock.currentOwner()).toBe('batch-deploy-9')
  })

  it('reentrega com a própria lock (dono `urgente-<taskId>`) passa pelo gate e reentra por acquire reentrante', async () => {
    const repo = await createGitRepo()
    const context = urgentContext(repo.work, repo.head)
    const repository = repositoryDouble(context)
    const lock = lockDouble('urgente-task-urg-1')
    const worker = {
      executeTask: vi.fn(async () => {
        await writeFile(join(repo.work, 'reentregue.ts'), 'x\n')
        return { success: true, response: 'Pronto ::DONE::', attempts: 1 }
      }),
      recoverCompletedTask: vi.fn(),
    }
    const { consumer } = buildConsumer(repository, worker, lock)

    await consumer.handle(message)

    expect(lock.requeueForDeployRetry).not.toHaveBeenCalled()
    expect(worker.executeTask).toHaveBeenCalled()
    expect(repository.completeUrgentExecution).toHaveBeenCalled()
    expect(lock.currentOwner()).toBeNull()
  })

  it('handoff de sessão: lock PERMANECE com a urgente (reconciler herda o ciclo)', async () => {
    const repo = await createGitRepo()
    const repository = repositoryDouble(urgentContext(repo.work, repo.head))
    const lock = lockDouble()
    const worker = {
      executeTask: vi.fn(async () => ({ success: false, sessionHandedOff: true, attempts: 1, error: 'timeout global do gateway' })),
      recoverCompletedTask: vi.fn(),
    }
    const { consumer, logger } = buildConsumer(repository, worker, lock)

    await consumer.handle(message)

    expect(repository.completeUrgentExecution).not.toHaveBeenCalled()
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(lock.currentOwner()).toBe('urgente-task-urg-1')
    const last = logger.append.mock.calls.at(-1)![0] as Record<string, any>
    expect(last).toMatchObject({ reasonCode: 'development_session_handed_off' })
  })

  it('recuperação de sessão urgente concluída: reentra pela lock e finaliza com gate+push', async () => {
    const repo = await createGitRepo()
    const context = urgentContext(repo.work, repo.head)
    const repository = repositoryDouble(context)
    const lock = lockDouble()
    // a sessão morreu após alterar o diretório — o motor recupera e publica
    await writeFile(join(repo.work, 'legado-da-sessao.ts'), 'export const y = 2\n')
    const worker = {
      executeTask: vi.fn(),
      recoverCompletedTask: vi.fn(async () => ({ success: true, response: 'Concluído ::DONE::', attempts: 1 })),
    }
    const { consumer } = buildConsumer(repository, worker, lock)

    await consumer.recoverCompletedSession({
      message, sessionId: 'sess-1', sessionKey: 'agent:dev:conv-1', model: 'modelo-a', response: 'Concluído ::DONE::',
    })

    expect(lock.acquireDeployLock).toHaveBeenCalledWith('urgente-task-urg-1', expect.any(String))
    expect(repository.completeUrgentExecution).toHaveBeenCalled()
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(remoteHead(repo.remote)).not.toBe(repo.head)
    expect(lock.currentOwner()).toBeNull()
  })

  it('recuperação com lock nas mãos de um batch: lança para o reconciler tentar depois', async () => {
    const repo = await createGitRepo()
    const context = urgentContext(repo.work, repo.head)
    const repository = repositoryDouble(context)
    const lock = lockDouble('batch-deploy-9')
    const worker = {
      executeTask: vi.fn(),
      recoverCompletedTask: vi.fn(async () => ({ success: true, response: 'Concluído ::DONE::', attempts: 1 })),
    }
    const { consumer } = buildConsumer(repository, worker, lock)

    await expect(consumer.recoverCompletedSession({
      message, sessionId: 'sess-1', sessionKey: 'agent:dev:conv-1', model: 'modelo-a', response: 'Concluído ::DONE::',
    })).rejects.toThrow(/urgent lock ocupado durante recuperação/)

    expect(repository.completeUrgentExecution).not.toHaveBeenCalled()
    expect(lock.currentOwner()).toBe('batch-deploy-9')
  })

  it('sem capacidade de lock (double legado): falha explícita, nunca cai no fluxo normal', async () => {
    const repo = await createGitRepo()
    const repository = repositoryDouble(urgentContext(repo.work, repo.head))
    const legacyLock = {
      isDeployLocked: async () => false,
      requeueForDeployRetry: vi.fn(async () => undefined),
    }
    const worker = { executeTask: vi.fn(), recoverCompletedTask: vi.fn() }
    const { consumer } = buildConsumer(repository, worker, legacyLock)

    await consumer.handle(message)

    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(repository.finishExecution).toHaveBeenCalledWith(
      expect.anything(), message, expect.objectContaining({ success: false }),
    )
  })

  it('b5309: origin avançou durante a sessão — finalização rebasa a entrega sobre o tip remoto e pusha', async () => {
    const repo = await createGitRepo()
    const context = urgentContext(repo.work, repo.head)
    const repository = repositoryDouble(context)
    const lock = lockDouble()
    let remoteTip = ''
    const worker = {
      executeTask: vi.fn(async () => {
        await writeFile(join(repo.work, 'hotfix.ts'), 'export const x = 1\n')
        remoteTip = await advanceRemote(repo, 'promovido.ts', 'export const y = 2\n')
        return { success: true, response: 'Pronto ::DONE::', attempts: 1 }
      }),
      recoverCompletedTask: vi.fn(),
    }
    const { consumer } = buildConsumer(repository, worker, lock)

    await consumer.handle(message)

    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(repository.completeUrgentExecution).toHaveBeenCalled()
    const head = String(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.work })).trim()
    expect(remoteHead(repo.remote)).toBe(head)
    // a entrega foi rebased sobre o tip remoto, não sobre a base obsoleta
    expect(String(execFileSync('git', ['rev-parse', 'HEAD~1'], { cwd: repo.work })).trim()).toBe(remoteTip)
    const tree = String(execFileSync('git', ['--git-dir', repo.remote, 'ls-tree', '--name-only', 'refs/heads/base-desenvolvimento']))
    expect(tree).toContain('hotfix.ts')
    expect(tree).toContain('promovido.ts')
    expect(lock.currentOwner()).toBeNull()
  })

  it('b5309: entrega já publicada no remoto (commit manual) — ff sem duplicar commit', async () => {
    const repo = await createGitRepo()
    const context = urgentContext(repo.work, repo.head)
    const repository = repositoryDouble(context)
    const lock = lockDouble()
    const worker = {
      executeTask: vi.fn(async () => {
        await writeFile(join(repo.work, 'hotfix.ts'), 'export const x = 1\n')
        const git = (args: string[]) => execFileSync('git', args, { cwd: repo.work })
        git(['add', '-A'])
        git(['commit', '-qm', 'publicação manual da entrega'])
        git(['push', '-q', 'origin', 'HEAD:base-desenvolvimento'])
        await advanceRemote(repo, 'promovido.ts', 'export const y = 2\n')
        return { success: true, response: 'Pronto ::DONE::', attempts: 1 }
      }),
      recoverCompletedTask: vi.fn(),
    }
    const { consumer } = buildConsumer(repository, worker, lock)

    await consumer.handle(message)

    expect(repository.finishExecution).not.toHaveBeenCalled()
    const head = String(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.work })).trim()
    expect(remoteHead(repo.remote)).toBe(head)
    // exatamente 3 commits: baseline + entrega manual + promote (sem duplicata)
    const count = String(execFileSync('git', ['--git-dir', repo.remote, 'rev-list', '--count', 'refs/heads/base-desenvolvimento'])).trim()
    expect(count).toBe('3')
    expect(repository.completeUrgentExecution).toHaveBeenCalledWith(
      context, message, expect.objectContaining({ commitSha: head }),
    )
  })

  it('b5309: conflito com o tip remoto — falha honesta, rebase abortado e commit local preservado', async () => {
    const repo = await createGitRepo()
    const context = urgentContext(repo.work, repo.head)
    const repository = repositoryDouble(context)
    const lock = lockDouble()
    const worker = {
      executeTask: vi.fn(async () => {
        await writeFile(join(repo.work, 'README.md'), 'versão urgente\n')
        await advanceRemote(repo, 'README.md', 'versão remota\n')
        return { success: true, response: 'Pronto ::DONE::', attempts: 1 }
      }),
      recoverCompletedTask: vi.fn(),
    }
    const { consumer } = buildConsumer(repository, worker, lock)

    await consumer.handle(message)

    expect(repository.completeUrgentExecution).not.toHaveBeenCalled()
    expect(repository.finishExecution).toHaveBeenCalledWith(
      expect.anything(), message,
      expect.objectContaining({ success: false, error: expect.stringContaining('Conflito ao sincronizar') }),
    )
    // rebase abortado: árvore limpa e commit urgente local preservado
    expect(String(execFileSync('git', ['status', '--porcelain'], { cwd: repo.work })).trim()).toBe('')
    expect(String(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: repo.work })).trim()).toContain('motor(urgente)')
    expect(remoteHead(repo.remote)).not.toBe(String(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.work })).trim())
    expect(lock.currentOwner()).toBeNull()
  })
})
