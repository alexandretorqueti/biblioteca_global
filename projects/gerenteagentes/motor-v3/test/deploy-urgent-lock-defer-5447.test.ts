// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => {
  const execFile = vi.fn((_cmd: string, _args: string[], _opts: unknown, cb?: Function) => {
    if (cb) cb(null, { stdout: '', stderr: '' })
  })
  return { default: { execFile }, execFile }
})

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import type { DeployBatch } from '../src/deploy/DeployRepository.js'
import type { OperationLogEntry, OperationLogger } from '../src/commands/index.js'
import { createQueueMessage } from '../src/queue/index.js'

/**
 * task-p2-1403 / bloqueios 5447-5449 (30/12) — recusa de lock por URGENTE VIVA
 * deixa de ser falha e passa a ser adiamento.
 *
 * Digital em produção: a lane urgente (`urgente-<taskId>`) segura o
 * motor_deploy_lock durante toda a sua vida, e a conclusão dela DEPENDE de um
 * batch deste mesmo motor. Com o portão de drenagem cego, o lote avulso da 1403
 * claimou, gastou o gate pre_deploy (~95s) e ardeu na recusa de lock 3× em
 * 15min: request → 'failed', bloqueio `deploy_failed`, tentativa queimada, até
 * external-resolution humana a cada ciclo.
 *
 * Contrato testado:
 *  1. `urgentLockOwnerActive`: dono `urgente-*` com lease development vivo →
 *     live=true; lock livre / dono avulso / lease morto ou inexistente →
 *     live=false; erro de leitura → fail-safe {live:false}.
 *  2. `pipelineDrainBlockers` acrescenta `urgente_lock_hold` apenas quando a
 *     urgente está viva (portão do claim — nem forma batch).
 *  3. `startPreparedBatch` com recusa de lock + urgente viva → defer
 *     (deferBatchForDrain + requests pendentes + requeue backoff + log
 *     estruturado) e NENHUMA falha governada / throw; urgente terminal ou
 *     fake legado sem o método → throw legado byte a byte (a recusa continua
 *     mecanismo de retry para os demais casos).
 */

const OWNER = 'urgente-posdeploy-bootscan-promote-running-750'

function makeRepoPool(opts: {
  lockOwner?: string | null
  live?: boolean
  fail?: boolean
  counts?: { fila_execucao?: number; dev_pendente?: number; blocos_abertos?: number; monitor_ativo?: number }
}) {
  return {
    query: vi.fn(async (sql: unknown) => {
      const text = String(sql)
      if (opts.fail && text.includes('CASE WHEN locked = 1 THEN locked_by')) throw new Error('mysql fora')
      if (text.includes('CASE WHEN locked = 1 THEN locked_by')) {
        return [[{ owner: opts.lockOwner ?? null }], []]
      }
      if (text.includes('FROM tarefas t') && text.includes('SELECT 1 AS one')) {
        return [opts.live ? [{ one: 1 }] : [], []]
      }
      if (text.includes('fila_execucao')) {
        return [[{
          fila_execucao: opts.counts?.fila_execucao ?? 0,
          dev_pendente: opts.counts?.dev_pendente ?? 0,
          blocos_abertos: opts.counts?.blocos_abertos ?? 0,
          monitor_ativo: opts.counts?.monitor_ativo ?? 0,
        }], []]
      }
      // flags de drenagem/queue desligadas no cenário (linha ausente = default)
      return [[], []]
    }),
    getConnection: vi.fn(),
  } as never
}

describe('DeployRepository.urgentLockOwnerActive — vivacidade da lane urgente (5447-5449)', () => {
  it('dono urgente com lease development vivo → live=true e owner devolvido', async () => {
    const repo = new DeployRepository(makeRepoPool({ lockOwner: OWNER, live: true }), '/tmp/wt')
    await expect(repo.urgentLockOwnerActive(900_000)).resolves.toEqual({ live: true, owner: OWNER })
  })

  it('lock livre (owner NULL) → live=false sem consultar lease', async () => {
    const pool = makeRepoPool({ lockOwner: null })
    const repo = new DeployRepository(pool, '/tmp/wt')
    await expect(repo.urgentLockOwnerActive(900_000)).resolves.toEqual({ live: false, owner: null })
    const leaseQuery = (pool.query as ReturnType<typeof vi.fn>).mock.calls
      .some(call => String(call[0]).includes('SELECT 1 AS one'))
    expect(leaseQuery).toBe(false)
  })

  it('dono avulso (batch/manual/deploy-batch) → live=false', async () => {
    for (const owner of ['deploy-50be8eea-ada1-4e1f-9d5a-a9dbf2340bd7', 'manual-merge-base', null]) {
      const repo = new DeployRepository(makeRepoPool({ lockOwner: owner, live: true }), '/tmp/wt')
      await expect(repo.urgentLockOwnerActive(900_000)).resolves.toMatchObject({ live: false })
    }
  })

  it('urgente SEM lease vivo (terminal/sem subtarefa) → live=false', async () => {
    const repo = new DeployRepository(makeRepoPool({ lockOwner: OWNER, live: false }), '/tmp/wt')
    await expect(repo.urgentLockOwnerActive(900_000)).resolves.toEqual({ live: false, owner: OWNER })
  })

  it('erro de leitura → fail-safe {live:false} (predicado legado intacto)', async () => {
    const repo = new DeployRepository(makeRepoPool({ lockOwner: OWNER, live: true, fail: true }), '/tmp/wt')
    await expect(repo.urgentLockOwnerActive(900_000)).resolves.toEqual({ live: false, owner: null })
  })
})

describe('DeployRepository.pipelineDrainBlockers — portão urgente_lock_hold no claim', () => {
  it('urgente viva → blocker urgente_lock_hold mesmo com pipeline drenado e flag de fila ligada', async () => {
    const pool = makeRepoPool({ lockOwner: OWNER, live: true })
    // fila de integrações LIGADA: os gates de monitor zerados — só a urgente segura
    pool.query = vi.fn(async (sql: unknown, params?: unknown) => {
      const text = String(sql)
      if (text.includes('chave = ?') && String((params as unknown[])?.[0] ?? '').includes('integrationQueue')) {
        return [[{ valor: true }], []]
      }
      if (text.includes('CASE WHEN locked = 1 THEN locked_by')) return [[{ owner: OWNER }], []]
      if (text.includes('SELECT 1 AS one')) return [[{ one: 1 }], []]
      if (text.includes('fila_execucao')) return [[{ fila_execucao: 0, dev_pendente: 0, blocos_abertos: 0, monitor_ativo: 0 }], []]
      return [[], []]
    }) as never
    const repo = new DeployRepository(pool, '/tmp/wt')
    const blockers = await repo.pipelineDrainBlockers(true)
    expect(blockers).toEqual(['urgente_lock_hold'])
    const clearance = await repo.deployClearance({ urgentPending: false })
    expect(clearance.clear).toBe(false)
  })

  it('urgente terminal → predicado legado (sem blocker novo)', async () => {
    const repo = new DeployRepository(makeRepoPool({ lockOwner: OWNER, live: false }), '/tmp/wt')
    expect(await repo.pipelineDrainBlockers(true)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// startPreparedBatch — adiamento vs throw legado
// ---------------------------------------------------------------------------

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

function makeMessage() {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-p2-1403',
    executionId: 'urgent-lock-guard-test', payload: { batchId: 'deploy-claimant-batch' },
  })
}

describe('DeployConsumer.startPreparedBatch — urgente viva adia, nunca falha (5447-5449)', () => {
  it('lock recusado + urgente viva → defer + requeue + diagnóstico; sem throw e sem trilha governada', async () => {
    const handleFailure = vi.fn().mockResolvedValue(undefined)
    const repository = {
      acquireDeployLock: vi.fn().mockResolvedValue(false),
      getDeployLockOwner: vi.fn().mockResolvedValue(OWNER),
      urgentLockActive: vi.fn().mockResolvedValue({ live: true, owner: OWNER }),
      releaseDeployLock: vi.fn().mockResolvedValue(undefined),
      deferBatchForDrain: vi.fn().mockResolvedValue(undefined),
      requeueForDeployRetry: vi.fn().mockResolvedValue(undefined),
      isIntegrationQueueEnabled: vi.fn().mockResolvedValue(false),
    }
    const message = makeMessage()
    const consumer = makeConsumer(repository, { handleFailure })

    await expect((consumer as any).startPreparedBatch(makeBatch(), message)).resolves.toBeUndefined()

    expect(repository.deferBatchForDrain).toHaveBeenCalledWith(
      'deploy-claimant-batch', expect.stringContaining('urgente_lock_hold:'),
    )
    expect(repository.requeueForDeployRetry).toHaveBeenCalledWith(message, 'urgente_lock_hold')
    // o pedido NÃO morreu: nenhum bloqueio governado, nenhum throw, lock alheio intacto
    expect(handleFailure).not.toHaveBeenCalled()
    expect(repository.releaseDeployLock).not.toHaveBeenCalled()
  })

  it('lock recusado + urgente TERMINAL → throw legado byte a byte (recusa continua retry)', async () => {
    const repository = {
      acquireDeployLock: vi.fn().mockResolvedValue(false),
      getDeployLockOwner: vi.fn().mockResolvedValue(OWNER),
      urgentLockActive: vi.fn().mockResolvedValue({ live: false, owner: OWNER }),
      releaseDeployLock: vi.fn().mockResolvedValue(undefined),
      deferBatchForDrain: vi.fn().mockResolvedValue(undefined),
    }
    const consumer = makeConsumer(repository)
    await expect((consumer as any).startPreparedBatch(makeBatch(), makeMessage()))
      .rejects.toThrow(/Lock de deploy já adquirido por outro batch/)
    expect(repository.deferBatchForDrain).not.toHaveBeenCalled()
  })

  it('fake legado sem urgentLockActive → recusa continua no caminho legado (throw)', async () => {
    const repository = {
      acquireDeployLock: vi.fn().mockResolvedValue(false),
      getDeployLockOwner: vi.fn().mockResolvedValue(OWNER),
      releaseDeployLock: vi.fn().mockResolvedValue(undefined),
    }
    const consumer = makeConsumer(repository)
    await expect((consumer as any).startPreparedBatch(makeBatch(), makeMessage()))
      .rejects.toThrow(/Lock de deploy já adquirido por outro batch/)
  })

  it('leitura de vivacidade quebra → fail-safe legado (throw, nunca deployar contra o lock)', async () => {
    const repository = {
      acquireDeployLock: vi.fn().mockResolvedValue(false),
      getDeployLockOwner: vi.fn().mockResolvedValue(OWNER),
      urgentLockActive: vi.fn().mockRejectedValue(new Error('mysql fora')),
      releaseDeployLock: vi.fn().mockResolvedValue(undefined),
      deferBatchForDrain: vi.fn().mockResolvedValue(undefined),
    }
    const consumer = makeConsumer(repository)
    await expect((consumer as any).startPreparedBatch(makeBatch(), makeMessage()))
      .rejects.toThrow(/Lock de deploy já adquirido por outro batch/)
    expect(repository.deferBatchForDrain).not.toHaveBeenCalled()
  })
})
