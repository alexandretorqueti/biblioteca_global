// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { DEPLOY_SWAP_LEASE_KEY } from '../src/deploy/BatchIntegrationWindow.js'
import type { OperationLogEntry, OperationLogger } from '../src/commands/index.js'
import type { DeployBatch } from '../src/deploy/DeployRepository.js'
import { createQueueMessage } from '../src/queue/index.js'

/**
 * Subtarefa 4 (task-p2-1272/2120) — janela crítica do batch contra GIT REAL.
 *
 * Prova dos dois critérios de integridade da base:
 * 1. portão duro ocupado (lease de integração/swap vivo de OUTRO batch) ⇒ o
 *    lote é adiado ANTES de qualquer escrita: o SHA de `origin/base` não muda,
 *    nenhum worktree de promoção é criado, nenhum push acontece;
 * 2. falha DEPOIS do promote (remote.start morre) ⇒ a base fica com o merge
 *    COMPLETO do snapshot (push único atômico — nunca base parcial) e o catch
 *    libera lock de deploy + leases da janela.
 *
 * Fixture: origin bare + clone com branch `base-desenvolvimento`; o commit do
 * lote (`expectedCommit`) vive numa branch de tarefa derivada da base.
 */

const BASE = 'base-desenvolvimento'
const INTEG_KEY = 'project::integration'

const tempDirs: string[] = []

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function buildRepo(): Promise<{ repo: string; origin: string; taskCommit: string }> {
  const origin = await makeTempDir('motor-window-origin-')
  git(['init', '--bare', '-b', BASE, origin], origin)
  const repo = await makeTempDir('motor-window-repo-')
  git(['clone', origin, repo], repo) // bare vazio: warning, exit 0 — a base nasce no próximo commit
  git(['config', 'user.email', 'motor@test.local'], repo)
  git(['config', 'user.name', 'Motor Test'], repo)
  git(['config', 'commit.gpgsign', 'false'], repo)
  git(['checkout', '-B', BASE], repo)
  execFileSync('bash', ['-c', 'echo base > README.md && git add README.md && git commit -m base'], { cwd: repo })
  git(['push', '-u', 'origin', BASE], repo)
  // Branch de tarefa com o commit do lote (derivada da base).
  git(['checkout', '-b', 'task/window'], repo)
  execFileSync('bash', ['-c', 'echo entrega > feat.txt && git add feat.txt && git commit -m entrega'], { cwd: repo })
  const taskCommit = git(['rev-parse', 'HEAD'], repo)
  git(['checkout', BASE], repo)
  return { repo, origin, taskCommit }
}

function captureLogger() {
  const entries: OperationLogEntry[] = []
  const logger: OperationLogger = { async append(e: OperationLogEntry) { entries.push(e) } }
  return { logger, entries }
}

function makeRepository(overrides: Record<string, unknown> = {}) {
  return {
    pipelineDrainBlockers: vi.fn().mockResolvedValue([]),
    acquireDeployLock: vi.fn().mockResolvedValue(true),
    releaseDeployLock: vi.fn().mockResolvedValue(undefined),
    waitForActiveExecutionsToComplete: vi.fn().mockResolvedValue({ completed: true, forced: false }),
    markRemoteStarted: vi.fn().mockResolvedValue(undefined),
    enqueuePendingDispatches: vi.fn().mockResolvedValue(0),
    deferBatchForDrain: vi.fn().mockResolvedValue(undefined),
    requeueForDeployRetry: vi.fn().mockResolvedValue(undefined),
    isIntegrationQueueEnabled: vi.fn().mockResolvedValue(true),
    batchIntegrationLeaseKeys: vi.fn().mockResolvedValue([INTEG_KEY]),
    tryAcquireLeaseOnce: vi.fn().mockResolvedValue(true),
    inspectLease: vi.fn().mockResolvedValue(null),
    batchWindowOwnerStatus: vi.fn().mockResolvedValue(null),
    forceExpireDeadBatchLease: vi.fn().mockResolvedValue(true),
    renewBatchLeases: vi.fn().mockResolvedValue(2),
    releaseBatchLeases: vi.fn().mockResolvedValue(1),
    ...overrides,
  }
}

function makeConsumer(repository: unknown, logger: OperationLogger) {
  const remote = {
    assertReady: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue({ pid: '1', statusPath: '/tmp/s', logPath: '/tmp/l' }),
  }
  const consumer = new DeployConsumer(
    repository as never, {} as never, remote as never, logger,
    undefined, '/host/repo', 'deploy.sh',
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    60_000, 0, undefined,
  )
  return { consumer, remote }
}

describe('janela crítica com repositório git real (task-p2-1272/2120)', () => {
  it('lease da janela ocupado por batch vivo ⇒ defer SEM tocar a base (nenhum push, nenhum worktree de promoção)', async () => {
    const { repo, origin, taskCommit } = await buildRepo()
    const baseShaBefore = git(['rev-parse', `refs/heads/${BASE}`], repo)
    const { logger } = captureLogger()
    const repository = makeRepository({
      tryAcquireLeaseOnce: vi.fn().mockResolvedValue(false),
      inspectLease: vi.fn().mockResolvedValue({ holderId: 'deploy-batch:other-vivo', live: true }),
      batchWindowOwnerStatus: vi.fn().mockResolvedValue('running'),
    })
    const { consumer, remote } = makeConsumer(repository, logger)
    const batch: DeployBatch = {
      batchId: 'batch-window-realgit', repoPath: repo, baseBranch: BASE, expectedCommit: taskCommit,
      status: 'pending', remotePid: null, remoteStatusPath: null, startedAt: null,
      workspacePath: join(repo, '.composed-wt'), gateJobId: 1,
    }
    const message = createQueueMessage({
      type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: '1272', executionId: 'exec-window-realgit',
      payload: { batchId: batch.batchId },
    })

    await (consumer as any).startPreparedBatch(batch, message)

    expect(repository.deferBatchForDrain).toHaveBeenCalledWith(batch.batchId, 'integration_window_busy')
    expect(repository.requeueForDeployRetry).toHaveBeenCalled()
    expect(remote.start).not.toHaveBeenCalled()
    // GIT REAL: a base local e a remota não mudaram; nada foi promovido.
    expect(git(['rev-parse', `refs/heads/${BASE}`], repo)).toBe(baseShaBefore)
    expect(git(['ls-remote', origin, `refs/heads/${BASE}`], repo).split(/\s+/)[0]).toBe(baseShaBefore)
    expect(existsSync(join(repo, `.motor-v3-deploy-${taskCommit.slice(0, 12)}`))).toBe(false)
  })

  it('falha após o promote ⇒ base com merge COMPLETO (push atômico, nunca parcial) + catch libera lock e leases', async () => {
    const { repo, origin, taskCommit } = await buildRepo()
    const baseShaBefore = git(['rev-parse', `refs/heads/${BASE}`], repo)
    const { logger } = captureLogger()
    const repository = makeRepository()
    const { consumer, remote } = makeConsumer(repository, logger)
    remote.start.mockRejectedValue(new Error('ssh caiu no meio da janela'))
    const batch: DeployBatch = {
      batchId: 'batch-window-realgit-2', repoPath: repo, baseBranch: BASE, expectedCommit: taskCommit,
      status: 'pending', remotePid: null, remoteStatusPath: null, startedAt: null,
      workspacePath: join(repo, '.composed-wt'), gateJobId: 1,
    }
    const message = createQueueMessage({
      type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: '1272', executionId: 'exec-window-realgit-2',
      payload: { batchId: batch.batchId },
    })

    await expect((consumer as any).startPreparedBatch(batch, message)).rejects.toThrow('ssh caiu no meio da janela')

    // A base promovida contém a entrega inteira do snapshot — o push do
    // promote é único/atômico; falha posterior NUNCA deixa base parcial.
    const remoteSha = git(['ls-remote', origin, `refs/heads/${BASE}`], repo).split(/\s+/)[0]
    expect(remoteSha).not.toBe(baseShaBefore)
    git(['fetch', 'origin', BASE], repo)
    expect(() => git(['merge-base', '--is-ancestor', taskCommit, `refs/remotes/origin/${BASE}`], repo)).not.toThrow()

    // Fechamento da janela no caminho de falha: lock + leases liberados.
    expect(repository.releaseDeployLock).toHaveBeenCalledWith(batch.batchId)
    expect(repository.releaseBatchLeases).toHaveBeenCalledWith('deploy-batch:batch-window-realgit-2')

    // Aquisições corretas ANTES do promote: chave do membro + swap global.
    const acquire = repository.tryAcquireLeaseOnce as ReturnType<typeof vi.fn>
    expect(acquire.mock.calls.map(c => c[0])).toEqual([INTEG_KEY, DEPLOY_SWAP_LEASE_KEY])
  })
})
