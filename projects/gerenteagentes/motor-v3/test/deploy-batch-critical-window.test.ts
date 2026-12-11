// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

// Mock node:child_process para evitar chamadas reais ao git no promote()/cleanup.
vi.mock('node:child_process', () => {
  const execFile = vi.fn((_cmd: string, _args: string[], _opts: unknown, cb?: (err: unknown, res: unknown) => void) => {
    if (cb) cb(null, { stdout: '', stderr: '' })
  })
  return { default: { execFile }, execFile }
})

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { DRAIN_INTEGRATION_QUEUE_FLAG } from '../src/deploy/IntegrateOnVerify.js'
import {
  BATCH_WINDOW_ALERT_DAMPING_MS,
  DEPLOY_SWAP_LEASE_KEY,
  deployBatchLeaseHolderId,
} from '../src/deploy/BatchIntegrationWindow.js'
import type { OperationLogEntry, OperationLogger } from '../src/commands/index.js'
import type { DeployBatch } from '../src/deploy/DeployRepository.js'
import type { QueueMessage } from '../src/queue/index.js'
import { createQueueMessage } from '../src/queue/index.js'

/**
 * Subtarefa 4 (task-p2-1272/2120) — janela crítica do batch de deploy.
 *
 * Contrato coberto aqui (nível consumer/repository com fakes):
 * - o lote adquire TODAS as chaves de integração dos membros + o lease global
 *   de swap (`global:deploy-swap`) ANTES de qualquer escrita na base, com
 *   holder `deploy-batch:<batchId>` e TTL do construtor;
 * - holder vivo legítimo de outro lote ⇒ portão duro ADIA o batch
 *   (`deferBatchForDrain` + requeue/backoff) sem tocar `remote` e sem liberar
 *   manualmente o lock de deploy (o chokepoint faz isso na mesma transação);
 * - holder morto/ausente (R7) ⇒ alerta persistente com damping + takeover +
 *   fallback legado de espera no passo 2 (nunca deploy pela metade);
 * - falha no meio da janela ⇒ catch libera lock E leases do batch;
 * - o swap é renovado após `markRemoteStarted` e a janela NÃO é liberada
 *   antes do chokepoint terminal (`completeBatch` — coberto no MySQL real);
 * - flag desligada ou repositório sem os métodos (mocks legados) = fluxo
 *   legado byte a byte, sem nenhuma chamada nova;
 * - `integrationHeldByBatch` (decisão da subtarefa 1) passa a considerar o
 *   lease vivo de batch mesmo com o lock de deploy livre;
 * - `continueAfterPreDeployGate` enfileira `held` quando há lease vivo de
 *   batch mesmo com `motor_deploy_lock.locked=0` (probe da janela); tabela de
 *   leases ilegível = decisão legada (só o lock).
 */

const HOLDER_BATCH = 'batch-window-test'
const HOLDER_ID = deployBatchLeaseHolderId(HOLDER_BATCH)
const INTEG_KEY = 'project::integration'
const BASE = 'base-desenvolvimento'
const TASK_COMMIT = 'c'.repeat(40)

function makeBatch(overrides: Partial<DeployBatch> = {}): DeployBatch {
  return {
    batchId: HOLDER_BATCH,
    repoPath: '/repo',
    baseBranch: BASE,
    expectedCommit: 'abc1234567890',
    status: 'pending',
    remotePid: null,
    remoteStatusPath: null,
    startedAt: null,
    workspacePath: '/worktree/batch-window-test',
    gateJobId: 1,
    ...overrides,
  }
}

function makeMessage() {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_DISPATCH_REQUESTED',
    taskId: '1272',
    executionId: 'deploy-window-test',
    payload: { batchId: HOLDER_BATCH },
  })
}

function captureLogger() {
  const entries: OperationLogEntry[] = []
  const logger: OperationLogger = {
    async append(entry: OperationLogEntry): Promise<void> { entries.push(entry) },
  }
  return { logger, entries }
}

function makeWindowRepository(overrides: Record<string, unknown> = {}) {
  return {
    pipelineDrainBlockers: vi.fn().mockResolvedValue([]),
    acquireDeployLock: vi.fn().mockResolvedValue(true),
    releaseDeployLock: vi.fn().mockResolvedValue(undefined),
    waitForActiveExecutionsToComplete: vi.fn().mockResolvedValue({ completed: true, forced: false }),
    markRemoteStarted: vi.fn().mockResolvedValue(undefined),
    enqueuePendingDispatches: vi.fn().mockResolvedValue(0),
    deferBatchForDrain: vi.fn().mockResolvedValue(undefined),
    requeueForDeployRetry: vi.fn().mockResolvedValue(undefined),
    // — superfície da janela crítica (subtarefa 4) —
    isIntegrationQueueEnabled: vi.fn().mockResolvedValue(true),
    batchIntegrationLeaseKeys: vi.fn().mockResolvedValue([INTEG_KEY]),
    tryAcquireLeaseOnce: vi.fn().mockResolvedValue(true),
    inspectLease: vi.fn().mockResolvedValue(null),
    batchWindowOwnerStatus: vi.fn().mockResolvedValue(null),
    forceExpireDeadBatchLease: vi.fn().mockResolvedValue(true),
    renewBatchLeases: vi.fn().mockResolvedValue(2),
    releaseBatchLeases: vi.fn().mockResolvedValue(1),
    isBatchIntegrationWindowActive: vi.fn().mockResolvedValue(false),
    ...overrides,
  }
}

function makeWindowConsumer(
  repository: unknown,
  logger: OperationLogger,
  opts: { ttlMs?: number; waitMs?: number; alert?: { send: ReturnType<typeof vi.fn> } } = {},
) {
  const remote = {
    assertReady: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue({ pid: '12345', statusPath: '/tmp/status', logPath: '/tmp/log' }),
  }
  const consumer = new DeployConsumer(
    repository as never,
    {} as never, // gate
    remote as never,
    logger,
    undefined, // commandPolicies
    '/host/repo', // hostRepoRoot
    'deploy.sh', // script
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    opts.ttlMs ?? 60_000, // batchWindowTtlMs
    opts.waitMs ?? 0, // batchWindowAcquireWaitMs (0 = teste rápido; produção: 30s)
    opts.alert as never, // windowAlert
  )
  return { consumer, remote }
}

describe('DeployConsumer.startPreparedBatch — janela crítica do batch (task-p2-1272/2120)', () => {
  it('adquire todas as chaves dos membros e o swap ANTES do remote.start, renova pós-start e não libera antes do chokepoint', async () => {
    const { logger, entries } = captureLogger()
    const repository = makeWindowRepository({
      batchIntegrationLeaseKeys: vi.fn().mockResolvedValue([INTEG_KEY, 'project:featslug:integration']),
    })
    const { consumer, remote } = makeWindowConsumer(repository, logger, { ttlMs: 45_000 })

    await (consumer as any).startPreparedBatch(makeBatch(), makeMessage())

    // Chaves na ordem: membros → swap global (todas sob o holder do batch, TTL do construtor).
    const acquire = repository.tryAcquireLeaseOnce as ReturnType<typeof vi.fn>
    expect(acquire.mock.calls.map(c => c[0])).toEqual([INTEG_KEY, 'project:featslug:integration', DEPLOY_SWAP_LEASE_KEY])
    for (const call of acquire.mock.calls) {
      expect(call[1]).toBe(HOLDER_ID)
      expect(call[2]).toBe(45_000)
    }
    expect(repository.batchIntegrationLeaseKeys).toHaveBeenCalledWith(HOLDER_BATCH)

    // Ordem temporal: janela adquire antes do start remoto; renovação do TTL
    // depois de markRemoteStarted; nenhuma liberação antes do chokepoint.
    const lastAcquireIdx = acquire.mock.invocationCallOrder.at(-1)!
    const startIdx = remote.start.mock.invocationCallOrder[0]!
    const renewIdx = (repository.renewBatchLeases as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!
    const markIdx = (repository.markRemoteStarted as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!
    expect(lastAcquireIdx).toBeLessThan(startIdx)
    expect(markIdx).toBeLessThan(renewIdx)
    expect(repository.renewBatchLeases).toHaveBeenCalledWith(HOLDER_ID, 45_000)
    expect(repository.releaseBatchLeases).not.toHaveBeenCalled()

    // Modo snapshot preservado: espera legado não roda; fluxo terminal segue.
    expect(repository.waitForActiveExecutionsToComplete).not.toHaveBeenCalled()
    expect(repository.releaseDeployLock).toHaveBeenCalled()
    expect(repository.enqueuePendingDispatches).toHaveBeenCalled()
    const waitEntry = entries.find(e => e.phase === 'deploy_wait_completed')
    expect(waitEntry!.outcome).toBe('skipped')
    expect((waitEntry as unknown as { reasonCode?: string }).reasonCode).toBe('integration_queue_snapshot')
  })

  it('holder VIVO de outro batch ⇒ portão duro adia sem promover e sem tocar o remote (jamais base parcial)', async () => {
    const { logger, entries } = captureLogger()
    const repository = makeWindowRepository({
      tryAcquireLeaseOnce: vi.fn().mockResolvedValue(false),
      inspectLease: vi.fn().mockResolvedValue({ holderId: 'deploy-batch:other-batch', live: true }),
      batchWindowOwnerStatus: vi.fn().mockResolvedValue('running'),
    })
    const { consumer, remote } = makeWindowConsumer(repository, logger)

    await (consumer as any).startPreparedBatch(makeBatch(), makeMessage())

    expect(repository.deferBatchForDrain).toHaveBeenCalledWith(HOLDER_BATCH, 'integration_window_busy')
    expect(repository.requeueForDeployRetry).toHaveBeenCalledWith(expect.anything(), 'integration_window_busy')
    // Nada escreveu na base nem iniciou deploy:
    expect(remote.assertReady).not.toHaveBeenCalled()
    expect(remote.start).not.toHaveBeenCalled()
    expect(repository.markRemoteStarted).not.toHaveBeenCalled()
    // O lock de deploy NÃO é liberado manualmente: `deferBatchForDrain` é o
    // chokepoint que libera lock + leases na mesma transação.
    expect(repository.releaseDeployLock).not.toHaveBeenCalled()
    const waitEntry = entries.find(e => e.phase === 'deploy_wait_completed')
    expect(waitEntry!.outcome).toBe('skipped')
    expect((waitEntry as unknown as { reasonCode?: string }).reasonCode).toBe('integration_window_busy')
  })

  it('R7: holder de batch morto/ausente ⇒ alerta persistente + takeover + fallback legado de espera (nunca deploy pela metade)', async () => {
    const { logger, entries } = captureLogger()
    let integAttempts = 0
    const repository = makeWindowRepository({
      tryAcquireLeaseOnce: vi.fn().mockImplementation(async (key: string) => {
        if (key === INTEG_KEY) {
          integAttempts += 1
          return integAttempts > 1 // 1ª tentativa ocupado pelo ghost; após takeover adquire
        }
        return true
      }),
      inspectLease: vi.fn().mockResolvedValue({ holderId: 'deploy-batch:ghost-batch', live: true }),
      batchWindowOwnerStatus: vi.fn().mockResolvedValue('failed'),
      forceExpireDeadBatchLease: vi.fn().mockResolvedValue(true),
    })
    const alert = { send: vi.fn().mockResolvedValue(undefined) }
    const { consumer, remote } = makeWindowConsumer(repository, logger, { alert })

    await (consumer as any).startPreparedBatch(makeBatch(), makeMessage())

    expect(repository.forceExpireDeadBatchLease).toHaveBeenCalledWith(INTEG_KEY, 'deploy-batch:ghost-batch')
    expect(alert.send).toHaveBeenCalledTimes(1) // R7 persistente, com damping
    // Fallback legado: a espera de 10min VOLTA a rodar apesar da flag ligada.
    expect(repository.waitForActiveExecutionsToComplete).toHaveBeenCalledWith(600_000)
    const waitEntry = entries.find(e => e.phase === 'deploy_wait_completed')
    expect(waitEntry!.outcome).toBe('succeeded')
    expect((waitEntry as unknown as { reasonCode?: string }).reasonCode).toBe('batch_window_stale_fallback_legado')
    // E o lote seguiu (takeover, não travou):
    expect(remote.start).toHaveBeenCalled()
  })

  it('falha no meio da janela (remote.start rejeita) ⇒ catch libera lock E leases do batch e propaga', async () => {
    const { logger } = captureLogger()
    const repository = makeWindowRepository()
    const { consumer, remote } = makeWindowConsumer(repository, logger)
    remote.start.mockRejectedValue(new Error('script subiu e morreu'))

    await expect((consumer as any).startPreparedBatch(makeBatch(), makeMessage())).rejects.toThrow('script subiu e morreu')

    expect(repository.releaseDeployLock).toHaveBeenCalledWith(HOLDER_BATCH)
    expect(repository.releaseBatchLeases).toHaveBeenCalledWith(HOLDER_ID)
    expect(repository.renewBatchLeases).not.toHaveBeenCalled()
  })

  it('flag DESLIGADA: zero chamadas de janela — espera legado roda byte a byte', async () => {
    const { logger } = captureLogger()
    const repository = makeWindowRepository({
      isIntegrationQueueEnabled: vi.fn().mockResolvedValue(false),
    })
    const { consumer } = makeWindowConsumer(repository, logger)

    await (consumer as any).startPreparedBatch(makeBatch(), makeMessage())

    expect(repository.tryAcquireLeaseOnce).not.toHaveBeenCalled()
    expect(repository.batchIntegrationLeaseKeys).not.toHaveBeenCalled()
    expect(repository.renewBatchLeases).not.toHaveBeenCalled()
    expect(repository.waitForActiveExecutionsToComplete).toHaveBeenCalledWith(600_000)
  })

  it('repositório legado sem os métodos (flag ON) ⇒ janela é pulada sem erro e o modo snapshot permanece', async () => {
    const { logger } = captureLogger()
    const repository = makeWindowRepository()
    for (const key of ['tryAcquireLeaseOnce', 'inspectLease', 'batchIntegrationLeaseKeys', 'releaseBatchLeases']) {
      delete (repository as Record<string, unknown>)[key]
    }
    const { consumer, remote } = makeWindowConsumer(repository, logger)

    await (consumer as any).startPreparedBatch(makeBatch(), makeMessage())

    expect(remote.start).toHaveBeenCalled()
    expect(consumer && (consumer as any).batchWindowRepository()).toBeNull()
    // Snapshot (flag ON) não espera; janela ausente apenas não existe.
    expect(repository.waitForActiveExecutionsToComplete).not.toHaveBeenCalled()
  })
})

describe('DeployConsumer — decisão held e renovação (superfície da subtarefa 4)', () => {
  it('integrationHeldByBatch: lease vivo de batch conta mesmo com lock de deploy livre', async () => {
    const { logger } = captureLogger()
    // flag ON + lock livre + janela ativa → held
    const repository = makeWindowRepository({
      isDeployLocked: vi.fn().mockResolvedValue(false),
      isBatchIntegrationWindowActive: vi.fn().mockResolvedValue(true),
    })
    const { consumer } = makeWindowConsumer(repository, logger)
    await expect((consumer as any).integrationHeldByBatch()).resolves.toBe(true)

    // flag ON + lock tomado → held SEM precisar consultar o lease (decisão legada basta)
    const lockedRepo = makeWindowRepository({
      isDeployLocked: vi.fn().mockResolvedValue(true),
    })
    const { consumer: c2 } = makeWindowConsumer(lockedRepo, logger)
    await expect((c2 as any).integrationHeldByBatch()).resolves.toBe(true)
    expect(lockedRepo.isBatchIntegrationWindowActive).not.toHaveBeenCalled()

    // flag ON + lock livre + janela inativa → não-held
    const freeRepo = makeWindowRepository({
      isDeployLocked: vi.fn().mockResolvedValue(false),
      isBatchIntegrationWindowActive: vi.fn().mockResolvedValue(false),
    })
    const { consumer: c3 } = makeWindowConsumer(freeRepo, logger)
    await expect((c3 as any).integrationHeldByBatch()).resolves.toBe(false)

    // repositório legado sem o método → decisão legada (lock), sem erro
    const legacyRepo = makeWindowRepository({ isDeployLocked: vi.fn().mockResolvedValue(false) })
    delete (legacyRepo as Record<string, unknown>).isBatchIntegrationWindowActive
    const { consumer: c4 } = makeWindowConsumer(legacyRepo, logger)
    await expect((c4 as any).integrationHeldByBatch()).resolves.toBe(false)
  })

  it('renovação com 0 linhas (janela perdida) ⇒ alerta R7 com damping; renovação ok ⇒ silêncio', async () => {
    const { logger } = captureLogger()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const alert = { send: vi.fn().mockResolvedValue(undefined) }
      const repository = makeWindowRepository({ renewBatchLeases: vi.fn().mockResolvedValue(0) })
      const { consumer } = makeWindowConsumer(repository, logger, { alert })

      await (consumer as any).renewBatchWindowLeases('b-perdido')
      await (consumer as any).renewBatchWindowLeases('b-perdido')

      expect(repository.renewBatchLeases).toHaveBeenCalledWith(deployBatchLeaseHolderId('b-perdido'), 60_000)
      const events = warn.mock.calls.map(c => String(c[0]))
      expect(events.some(e => e.includes('batch_window_lease_lost_on_renew'))).toBe(true)
      // Damping: um único alerta "persistente" por janela BATCH_WINDOW_ALERT_DAMPING_MS.
      expect(alert.send).toHaveBeenCalledTimes(1)
      expect(BATCH_WINDOW_ALERT_DAMPING_MS).toBeGreaterThanOrEqual(30 * 60_000)

      // 2 linhas renovadas → nenhum alerta.
      const okAlert = { send: vi.fn() }
      const okRepo = makeWindowRepository({ renewBatchLeases: vi.fn().mockResolvedValue(2) })
      const { consumer: okConsumer } = makeWindowConsumer(okRepo, logger, { alert: okAlert })
      warn.mockClear()
      await (okConsumer as any).renewBatchWindowLeases('b-vivo')
      expect(okAlert.send).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('aquisição soft no compose: lease ocupado NÃO trava o compose (só registra); erro de leitura idem', async () => {
    const { logger } = captureLogger()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const repository = makeWindowRepository({
        batchIntegrationLeaseKeys: vi.fn().mockResolvedValue([INTEG_KEY, 'k2']),
        tryAcquireLeaseOnce: vi.fn().mockImplementation(async (key: string) => key === INTEG_KEY),
        inspectLease: vi.fn().mockResolvedValue(null),
      })
      const { consumer } = makeWindowConsumer(repository, logger)

      await (consumer as any).acquireBatchIntegrationLeasesSoft(makeBatch())

      // INTEG_KEY adquire (1); 'k2' falha e a re-confirmação imediata da linha
      // morta (infra inoperante — R4) faz 2 tentativas antes do skip seguro.
      expect(repository.tryAcquireLeaseOnce).toHaveBeenCalledTimes(3)
      expect(events(warn).some(e => e.includes('batch_integration_lease_busy_at_compose'))).toBe(true)
      // Sem defer, sem requeue — compose segue (o portão duro re-adquire).
      expect(repository.deferBatchForDrain).not.toHaveBeenCalled()
      expect(repository.requeueForDeployRetry).not.toHaveBeenCalled()

      // batchIntegrationLeaseKeys lança → soft não adquire nada e não propaga erro.
      warn.mockClear()
      const throwRepo = makeWindowRepository({ batchIntegrationLeaseKeys: vi.fn().mockRejectedValue(new Error('db fora')) })
      const { consumer: throwConsumer } = makeWindowConsumer(throwRepo, logger)
      await (throwConsumer as any).acquireBatchIntegrationLeasesSoft(makeBatch())
      expect(throwRepo.tryAcquireLeaseOnce).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('DeployRepository — superfície da janela crítica (fakes de pool)', () => {
  const rowsResult = (rows: unknown[]) => [rows, []]
  const headerResult = (affectedRows: number) => [{ affectedRows }, []]

  function fakePool(handlers: Array<{ match: (s: string) => boolean; result: () => unknown }>) {
    const queries: Array<{ sql: string; values?: unknown[] }> = []
    const pool = {
      async query(sql: string, values?: unknown[]) {
        queries.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), values })
        const norm = String(sql).replace(/\s+/g, ' ').trim()
        for (const h of handlers) if (h.match(norm)) return h.result()
        throw new Error(`query não esperada no fake: ${norm.slice(0, 90)}`)
      },
    }
    return { pool: pool as never, queries }
  }

  it('batchIntegrationLeaseKeys deriva as MESMAS chaves da subtarefa 1 (monorepo sem slug = project::integration; standalone = repo:<caminho>)', async () => {
    const { pool, queries } = fakePool([
      {
        match: s => s.startsWith('SELECT DISTINCT COALESCE(pmc.project_layout'),
        result: () => rowsResult([
          { project_layout: 'monorepo', repo_path: '/home/alexandre/codigofonte/biblioteca-global', project_slug: null },
          { project_layout: 'standalone', repo_path: '/srv/app', project_slug: 'appx' },
          { project_layout: 'monorepo', repo_path: '/home/alexandre/codigofonte/biblioteca-global', project_slug: 'global' },
        ]),
      },
    ])
    const repo = new DeployRepository(pool, '/wt')
    const keys = await repo.batchIntegrationLeaseKeys('b1')
    expect(keys).toEqual(['project::integration', 'repo:/srv/app', 'project:global:integration'])
    expect(queries[0]!.values).toEqual(['b1'])
  })

  it('batchIntegrationLeaseKeys: erro de leitura ⇒ [] (portão duro do swap segue válido)', async () => {
    const pool = { async query() { throw new Error('mysql fora') } }
    const repo = new DeployRepository(pool as never, '/wt')
    await expect(repo.batchIntegrationLeaseKeys('b1')).resolves.toEqual([])
  })

  it('tryAcquireLeaseOnce usa o contrato canônico do lease (upsert assume expirado/próprio holder; false para holder alheio vivo)', async () => {
    let selectHolder = HOLDER_ID
    const { pool, queries } = fakePool([
      { match: s => s.startsWith('INSERT INTO motor_queue_leadership'), result: () => headerResult(1) },
      { match: s => s.startsWith('SELECT holder_id FROM motor_queue_leadership'), result: () => rowsResult([{ holder_id: selectHolder }]) },
    ])
    const repo = new DeployRepository(pool, '/wt')
    await expect(repo.tryAcquireLeaseOnce(INTEG_KEY, HOLDER_ID, 60_000)).resolves.toBe(true)
    selectHolder = 'integrador-xyz' // outro dono permaneceu ⇒ não adquirido
    await expect(repo.tryAcquireLeaseOnce(INTEG_KEY, HOLDER_ID, 60_000)).resolves.toBe(false)
    const insert = queries.find(q => q.sql.startsWith('INSERT INTO motor_queue_leadership'))!
    expect(insert.values).toEqual([INTEG_KEY, HOLDER_ID, 60, 60])
  })

  it('releaseBatchLeases expira só leases VIVOS do holder (nunca hold alheio); renewBatchLeases idem com novo TTL', async () => {
    const { pool, queries } = fakePool([
      { match: s => s.startsWith('UPDATE motor_queue_leadership'), result: () => headerResult(2) },
    ])
    const repo = new DeployRepository(pool, '/wt')
    await expect(repo.releaseBatchLeases(HOLDER_ID)).resolves.toBe(2)
    await expect(repo.renewBatchLeases(HOLDER_ID, 90_001)).resolves.toBe(2)
    const release = queries[0]!
    expect(release.sql).toContain('WHERE holder_id = ? AND lease_expires_at > NOW(3)')
    expect(release.sql).toContain('SET lease_expires_at = NOW(3)')
    expect(release.values).toEqual([HOLDER_ID])
    const renew = queries[1]!
    expect(renew.sql).toContain('DATE_ADD(NOW(3), INTERVAL ? SECOND)')
    expect(renew.values).toEqual([91, HOLDER_ID]) // ceil(90001/1000)
  })

  it('inspectLease/batchWindowOwnerStatus/forceExpireDeadBatchLease: falha segura (null/false), live mapeado', async () => {
    const ok = fakePool([
      { match: s => s.startsWith('SELECT holder_id, (lease_expires_at'), result: () => rowsResult([{ holder_id: 'deploy-batch:ghost', live: 1 }]) },
      { match: s => s.startsWith('SELECT status FROM deploy_batches'), result: () => rowsResult([{ status: 'failed' }]) },
      { match: s => s.startsWith('UPDATE motor_queue_leadership'), result: () => headerResult(1) },
    ])
    const repo = new DeployRepository(ok.pool, '/wt')
    await expect(repo.inspectLease(INTEG_KEY)).resolves.toEqual({ holderId: 'deploy-batch:ghost', live: true })
    await expect(repo.batchWindowOwnerStatus('ghost')).resolves.toBe('failed')
    await expect(repo.forceExpireDeadBatchLease(INTEG_KEY, 'deploy-batch:ghost')).resolves.toBe(true)

    // pool que lança em tudo: inspeção/owner degradam para null (batch ausente); forceExpire propaga para o chamador tratar.
    const dead = new DeployRepository({ async query() { throw new Error('db fora') } } as never, '/wt')
    await expect(dead.inspectLease(INTEG_KEY)).resolves.toBeNull()
    await expect(dead.batchWindowOwnerStatus('x')).resolves.toBeNull()
  })

  it('isBatchIntegrationWindowActive / isDeploySwapWindowActive: lease vivo do prefixo batch ⇒ true; erro ⇒ false', async () => {
    const alive = fakePool([
      { match: s => s.includes("holder_id LIKE 'deploy-batch:%'"), result: () => rowsResult([{ one: 1 }]) },
    ])
    const repo = new DeployRepository(alive.pool, '/wt')
    await expect(repo.isBatchIntegrationWindowActive()).resolves.toBe(true)
    await expect(repo.isDeploySwapWindowActive()).resolves.toBe(true)
    const swapQuery = alive.queries[1]!
    expect(swapQuery.sql).toContain('leadership_key = ?')
    expect(swapQuery.values).toEqual([DEPLOY_SWAP_LEASE_KEY])

    const empty = new DeployRepository({ async query() { return [[], []] } } as never, '/wt')
    await expect(empty.isBatchIntegrationWindowActive()).resolves.toBe(false)
    const broken = new DeployRepository({ async query() { throw new Error('sem tabela') } } as never, '/wt')
    await expect(broken.isBatchIntegrationWindowActive()).resolves.toBe(false)
    await expect(broken.isDeploySwapWindowActive()).resolves.toBe(false)
  })

  it('continueAfterPreDeployGate: lock livre + lease vivo de batch ⇒ held enfileirado na MESMA transação; tabela ilegível ⇒ legado', async () => {
    interface Captured { order: string[]; inserts: Array<[string, unknown[]]> }
    const build = (leaseMode: 'alive' | 'free' | 'throws') => {
      const captured: Captured = { order: [], inserts: [] }
      const connection = {
        async beginTransaction() { captured.order.push('begin') },
        async commit() { captured.order.push('commit') },
        async rollback() { captured.order.push('rollback') },
        release() { captured.order.push('release') },
        async query(sql: string, values?: unknown[]) {
          const s = String(sql).replace(/\s+/g, ' ').trim()
          if (s.startsWith('SELECT tr.status')) return [[{ status: 'passed', commit_sha: 'b'.repeat(40), failures: 0 }], []]
          if (s.startsWith('SELECT dr.repo_path')) return [[{ repo_path: '/repo', base_branch: BASE, requested_commit: 'b'.repeat(40) }], []]
          if (s.startsWith('INSERT INTO motor_outbox')) { captured.order.push('outbox'); return [{ insertId: 99 }, []] }
          if (s.includes('FROM motor_deploy_lock')) return [[{ locked: 0 }], []]
          if (s.includes("holder_id LIKE 'deploy-batch:%'")) {
            if (leaseMode === 'throws') throw new Error('tabela ausente')
            return leaseMode === 'alive' ? [[{ one: 1 }], []] : [[], []]
          }
          if (s.startsWith('SELECT id FROM tarefas')) return [[{ id: 42 }], []]
          if (s.startsWith('SELECT integration_commit_sha')) return [[{ integration_commit_sha: TASK_COMMIT }], []]
          if (s.startsWith('INSERT IGNORE INTO motor_held_integrations')) { captured.order.push('hold'); captured.inserts.push([s, values ?? []]); return [{ affectedRows: 1 }, []] }
          throw new Error(`query não esperada no fake: ${s.slice(0, 80)}`)
        },
      }
      const pool = { async getConnection() { return connection } }
      return { captured, repo: new DeployRepository(pool as never, '/wt', { flagResolver: async (k: string) => k === DRAIN_INTEGRATION_QUEUE_FLAG }) }
    }
    const source = {
      messageId: 'msg-window', type: 'TEST_RUN_COMPLETED', correlationId: 'c', causationId: '',
      taskId: 'task-1', executionId: 'e1', attempt: 1, payload: {},
    } as unknown as QueueMessage

    // lease vivo de batch (lock livre) → held na mesma transação, antes do commit.
    const busy = build('alive')
    await expect(busy.repo.continueAfterPreDeployGate('task-1', 7, source)).resolves.toEqual({ accepted: true })
    expect(busy.captured.order).toContain('hold')
    expect(busy.captured.order.indexOf('hold')).toBeLessThan(busy.captured.order.indexOf('commit'))

    // nenhum lease vivo → nada enfileirado (legado).
    const free = build('free')
    await free.repo.continueAfterPreDeployGate('task-1', 7, source)
    expect(free.captured.order).not.toContain('hold')

    // tabela de leases ilegível → decisão histórica (só lock); verified NÃO trava.
    const broken = build('throws')
    await expect(broken.repo.continueAfterPreDeployGate('task-1', 7, source)).resolves.toEqual({ accepted: true })
    expect(broken.captured.order).not.toContain('hold')
  })
})

function events(spy: ReturnType<typeof vi.spyOn>): string[] {
  return spy.mock.calls.map(c => String(c[0]))
}
