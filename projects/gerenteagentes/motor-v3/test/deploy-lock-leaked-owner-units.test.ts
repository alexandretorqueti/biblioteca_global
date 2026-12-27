// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => {
  const execFile = vi.fn((_cmd: string, _args: string[], _opts: unknown, cb?: Function) => {
    if (cb) cb(null, { stdout: '', stderr: '' })
  })
  return { default: { execFile }, execFile }
})

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { HeldIntegrationQueueReconciler } from '../src/deploy/HeldIntegrationQueueReconciler.js'
import type { DeployBatch } from '../src/deploy/DeployRepository.js'
import type { OperationLogEntry, OperationLogger } from '../src/commands/index.js'
import { createQueueMessage } from '../src/queue/index.js'

/**
 * posdeploy-lease-morte-heartbeat-1 / subtarefa 5 (R4) — unidades da porta de
 * leitura da decisão:
 *  1. A recusa de lock em `startPreparedBatch` imprime o `locked_by` REAL
 *     (lido da linha via `getDeployLockOwner`), não só o batchId do
 *     reclamante — a digital do Fantasma do swap de 26/12 era exatamente
 *     "por outro batch (batchId=eu-mesmo)". Vale para o throw e para a
 *     trilha governada (`deploy_lock_busy`).
 *  2. `HeldIntegrationQueueReconciler.windowState` tenta o resgate
 *     (`releaseLeakedDeployLock`) antes de devolver `stale_lock`: liberou →
 *     janela reavaliada (swap abaixo ainda protege); não liberou / fake
 *     legado sem o método → comportamento histórico intacto. Dono vivo nunca
 *     chama o resgate.
 *
 * O contrato em MySQL real (terminal/ausente/graça/auditoria) é provado em
 * `deploy-lock-leaked-owner-mysql.test.ts`.
 */

function makeBatch(overrides: Partial<DeployBatch> = {}): DeployBatch {
  return {
    batchId: 'deploy-claimant-batch',
    repoPath: '/repo',
    baseBranch: 'base-desenvolvimento',
    expectedCommit: 'abc1234567890',
    status: 'pending',
    remotePid: null,
    remoteStatusPath: null,
    startedAt: null,
    workspacePath: '/worktree/batch',
    gateJobId: 1,
    ...overrides,
  } as DeployBatch
}

const logger: OperationLogger = { async append(_entry: OperationLogEntry): Promise<void> {} }

function makeConsumer(repository: unknown, governedFailureHandler?: unknown) {
  const remote = { assertReady: vi.fn(), start: vi.fn() } as never
  return new DeployConsumer(
    repository as never, {} as never, remote, logger, undefined,
    '/host/repo', 'deploy.sh', undefined, undefined, undefined,
    governedFailureHandler as never,
  )
}

describe('DeployConsumer — recusa de lock aponta o dono real (R4)', () => {
  it('erro e trilha governada contêm o locked_by real (urgente-1363), não o batchId do reclamante', async () => {
    const handleFailure = vi.fn().mockResolvedValue(undefined)
    const repository = {
      acquireDeployLock: vi.fn().mockResolvedValue(false),
      getDeployLockOwner: vi.fn().mockResolvedValue('urgente-1363'),
      releaseDeployLock: vi.fn().mockResolvedValue(undefined),
    }
    const consumer = makeConsumer(repository, { handleFailure })

    const message = createQueueMessage({
      type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: '1363',
      executionId: 'deploy-lock-owner-test', payload: { batchId: 'deploy-claimant-batch' },
    })
    await expect((consumer as any).startPreparedBatch(makeBatch(), message))
      .rejects.toThrow(/Lock de deploy já adquirido por outro batch \(batchId=deploy-claimant-batch; dono real do lock=urgente-1363\)/)

    expect(handleFailure).toHaveBeenCalledTimes(1)
    const detail = handleFailure.mock.calls[0]?.[2] as { message?: string }
    expect(detail?.message).toContain('dono real do lock=urgente-1363')
    expect(repository.releaseDeployLock).not.toHaveBeenCalled()
  })

  it('sem o método no repositório (fake legado) a mensagem degrada para desconhecido sem quebrar o throw', async () => {
    const repository = {
      acquireDeployLock: vi.fn().mockResolvedValue(false),
      releaseDeployLock: vi.fn().mockResolvedValue(undefined),
    }
    const consumer = makeConsumer(repository)
    const message = createQueueMessage({
      type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: '1363',
      executionId: 'deploy-lock-owner-test-2', payload: {},
    })
    await expect((consumer as any).startPreparedBatch(makeBatch(), message))
      .rejects.toThrow(/Lock de deploy já adquirido por outro batch.*dono real do lock=desconhecido/)
  })
})

// ---------------------------------------------------------------------------
// Reconciler: windowState × releaseLeakedDeployLock
// ---------------------------------------------------------------------------

const LEAKED_BATCH = 'deploy-11111111-2222-3333-4444-555555555555'

function makePool(opts: {
  lockRow: { locked: number; locked_by: string | null; locked_age_s: number | null } | null
  batchStatus: string | null
  swap?: boolean
}) {
  return {
    query: async (sql: string) => {
      if (sql.includes('TIMESTAMPDIFF(SECOND, locked_at')) return [[opts.lockRow ?? []]]
      if (sql.includes('status FROM deploy_batches')) {
        return [opts.batchStatus === null ? [] : [{ status: opts.batchStatus }]]
      }
      if (sql.includes('remote_pid IS NOT NULL')) return [opts.swap ? [{ one: 1 }] : []]
      throw new Error(`TEST_UNEXPECTED_QUERY: ${sql.slice(0, 80)}`)
    },
  } as never
}

function makeReconciler(pool: never, repository: Record<string, unknown>) {
  return new HeldIntegrationQueueReconciler(pool, {
    repository: {
      isIntegrationQueueEnabled: async () => true,
      withIntegrationLease: async <T,>(_key: string, fn: () => Promise<T>) => fn(),
      markTaskIntegrated: async () => {},
      ...repository,
    },
    intervalMs: 60_000,
    staleLockGraceMs: 120_000,
  })
}

describe('HeldIntegrationQueueReconciler — janela usa o resgate antes de stale_lock (R4)', () => {
  const staleLockRow = { locked: 1, locked_by: LEAKED_BATCH, locked_age_s: 900 }

  it('batch terminal + resgate liberou → janela reavaliada (free), não stale_lock', async () => {
    const releaseLeakedDeployLock = vi.fn().mockResolvedValue({
      released: true, lockedBy: LEAKED_BATCH, ownerStatus: 'failed', ageSeconds: 900,
    })
    const reconciler = makeReconciler(
      makePool({ lockRow: staleLockRow, batchStatus: 'failed' }),
      { releaseLeakedDeployLock },
    )
    await expect((reconciler as any).windowState()).resolves.toBe('free')
    expect(releaseLeakedDeployLock).toHaveBeenCalledTimes(1)
    expect(releaseLeakedDeployLock.mock.calls[0]?.[0]).toMatchObject({ source: 'held_integration_cycle' })
  })

  it('resgate não liberou (non_batch_owner) → stale_lock histórico (alerta, nunca integra)', async () => {
    const releaseLeakedDeployLock = vi.fn().mockResolvedValue({
      released: false, lockedBy: 'manual-merge-x', ownerStatus: null, ageSeconds: 600,
      skipReason: 'non_batch_owner',
    })
    const reconciler = makeReconciler(
      makePool({ lockRow: { locked: 1, locked_by: 'manual-merge-x', locked_age_s: 600 }, batchStatus: null }),
      { releaseLeakedDeployLock },
    )
    await expect((reconciler as any).windowState()).resolves.toBe('stale_lock')
  })

  it('fake legado sem releaseLeakedDeployLock → comportamento histórico intacto (stale_lock)', async () => {
    const reconciler = makeReconciler(
      makePool({ lockRow: staleLockRow, batchStatus: 'succeeded' }), {},
    )
    await expect((reconciler as any).windowState()).resolves.toBe('stale_lock')
  })

  it('dono VIVO (batch running) → janela batch e o resgate NUNCA é chamado', async () => {
    const releaseLeakedDeployLock = vi.fn()
    const reconciler = makeReconciler(
      makePool({ lockRow: { locked: 1, locked_by: LEAKED_BATCH, locked_age_s: 60 }, batchStatus: 'running' }),
      { releaseLeakedDeployLock },
    )
    await expect((reconciler as any).windowState()).resolves.toBe('batch')
    expect(releaseLeakedDeployLock).not.toHaveBeenCalled()
  })

  it('resgate liberou mas há swap em curso → janela swap (blue-green não é cortado)', async () => {
    const releaseLeakedDeployLock = vi.fn().mockResolvedValue({
      released: true, lockedBy: LEAKED_BATCH, ownerStatus: 'failed', ageSeconds: 900,
    })
    const reconciler = makeReconciler(
      makePool({ lockRow: staleLockRow, batchStatus: 'failed', swap: true }),
      { releaseLeakedDeployLock },
    )
    await expect((reconciler as any).windowState()).resolves.toBe('swap')
  })
})
