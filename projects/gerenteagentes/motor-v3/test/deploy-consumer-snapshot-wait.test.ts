// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

// Mock node:child_process para evitar chamadas reais ao git no promote()/cleanup.
vi.mock('node:child_process', () => {
  const execFile = vi.fn((_cmd: string, _args: string[], _opts: unknown, cb?: Function) => {
    if (cb) cb(null, { stdout: '', stderr: '' })
  })
  return { default: { execFile }, execFile }
})

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import type { OperationLogEntry, OperationLogger } from '../src/commands/index.js'
import type { DeployBatch } from '../src/deploy/DeployRepository.js'
import { createQueueMessage } from '../src/queue/index.js'

/**
 * Subtarefa 3 (task-p2-1272/2119) — startPreparedBatch no modo snapshot.
 *
 * Contrato:
 * - Flag `motor.deploy.drain.integrationQueue` ATIVA: a espera de 10min
 *   (`waitForActiveExecutionsToComplete`) é PULADA — execuções DEV em voo não
 *   aguardam o batch; o log `deploy_wait_completed` sai como `skipped` com
 *   reasonCode `integration_queue_snapshot` (o chat da tarefa registra o
 *   motivo), e o fluxo segue (lock adquirido, promote/start, liberação,
 *   re-enqueue).
 * - A re-checagem sob o lock usa o MESMO predicado do claim
 *   (`pipelineDrainBlockers()` sem argumento): bloqueio verdadeiro
 *   (monitor/correção em voo) continua adiando o lote via
 *   `deferBatchForDrain` + retry com backoff — inclusive com a flag ligada.
 * - Flag desligada, ilegível (rejeita) ou método ausente no repositório:
 *   comportamento legado byte a byte (a espera de 600_000ms roda).
 */

function makeBatch(overrides: Partial<DeployBatch> = {}): DeployBatch {
  return {
    batchId: 'batch-snapshot-test',
    repoPath: '/repo',
    baseBranch: 'base-desenvolvimento',
    expectedCommit: 'abc1234567890',
    status: 'pending',
    remotePid: null,
    remoteStatusPath: null,
    startedAt: null,
    workspacePath: '/worktree/batch-snapshot-test',
    gateJobId: 1,
    ...overrides,
  }
}

function makeMessage() {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_DISPATCH_REQUESTED',
    taskId: '1272',
    executionId: 'deploy-snapshot-test',
    payload: { batchId: 'batch-snapshot-test' },
  })
}

function captureLogger() {
  const entries: OperationLogEntry[] = []
  const logger: OperationLogger = {
    async append(entry: OperationLogEntry): Promise<void> { entries.push(entry) },
  }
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
    ...overrides,
  }
}

function makeConsumer(repository: unknown, logger: OperationLogger) {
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
  )
  return { consumer, remote }
}

describe('DeployConsumer.startPreparedBatch — modo snapshot (fila de integrações held)', () => {
  it('flag ON: pula a espera de 10min, loga skipped com motivo e o lote segue até o start remoto', async () => {
    const { logger, entries } = captureLogger()
    const repository = makeRepository({
      isIntegrationQueueEnabled: vi.fn().mockResolvedValue(true),
    })
    const { consumer, remote } = makeConsumer(repository, logger)
    const waitFor = repository.waitForActiveExecutionsToComplete as ReturnType<typeof vi.fn>
    const queueFlag = repository.isIntegrationQueueEnabled as ReturnType<typeof vi.fn>

    await (consumer as any).startPreparedBatch(makeBatch(), makeMessage())

    // A espera legado NUNCA roda no modo snapshot.
    expect(waitFor).not.toHaveBeenCalled()
    expect(queueFlag).toHaveBeenCalled()
    // O lote completa o fluxo atômico normal: lock → (sem espera) → start → release → enqueue.
    expect(repository.acquireDeployLock).toHaveBeenCalledWith('batch-snapshot-test', expect.any(String))
    expect(remote.start).toHaveBeenCalled()
    expect(repository.markRemoteStarted).toHaveBeenCalled()
    expect(repository.releaseDeployLock).toHaveBeenCalled()
    expect(repository.enqueuePendingDispatches).toHaveBeenCalled()

    // Observabilidade: o chat/operacao registra o motivo da espera pulada.
    const waitEntry = entries.find(e => e.phase === 'deploy_wait_completed')
    expect(waitEntry).toBeTruthy()
    expect(waitEntry!.outcome).toBe('skipped')
    expect((waitEntry as unknown as { reasonCode?: string }).reasonCode).toBe('integration_queue_snapshot')

    // Ordem: a re-checagem de drenagem (mesmo predicado do claim) acontece
    // antes da decisão de pular a espera, sob o lock já adquirido.
    const drainIdx = (repository.pipelineDrainBlockers as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!
    const startIdx = remote.start.mock.invocationCallOrder[0]!
    const releaseIdx = (repository.releaseDeployLock as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!
    expect(drainIdx).toBeLessThan(startIdx)
    expect(startIdx).toBeLessThan(releaseIdx)
  })

  it('flag ON NÃO dilui bloqueio verdadeiro: monitor ativo continua adiando o lote (sem espera, sem start)', async () => {
    const { logger, entries } = captureLogger()
    const repository = makeRepository({
      isIntegrationQueueEnabled: vi.fn().mockResolvedValue(true),
      pipelineDrainBlockers: vi.fn().mockResolvedValue(['missoes_monitor_ativas']),
    })
    const { consumer, remote } = makeConsumer(repository, logger)

    await (consumer as any).startPreparedBatch(makeBatch(), makeMessage())

    expect(repository.deferBatchForDrain).toHaveBeenCalledWith(
      'batch-snapshot-test',
      expect.stringContaining('pipeline_not_drained: missoes_monitor_ativas'),
    )
    expect(repository.requeueForDeployRetry).toHaveBeenCalled()
    expect(repository.waitForActiveExecutionsToComplete).not.toHaveBeenCalled()
    expect(remote.start).not.toHaveBeenCalled()
    const waitEntry = entries.find(e => e.phase === 'deploy_wait_completed')
    expect(waitEntry!.outcome).toBe('skipped')
    expect((waitEntry as unknown as { reasonCode?: string }).reasonCode).toBe('pipeline_not_drained')
  })

  it('flag OFF: espera legado de 600_000ms roda byte a byte', async () => {
    const { logger } = captureLogger()
    const repository = makeRepository({
      isIntegrationQueueEnabled: vi.fn().mockResolvedValue(false),
    })
    const { consumer } = makeConsumer(repository, logger)
    const waitFor = repository.waitForActiveExecutionsToComplete as ReturnType<typeof vi.fn>

    await (consumer as any).startPreparedBatch(makeBatch(), makeMessage())

    expect(waitFor).toHaveBeenCalledWith(600_000)
  })

  it('repositório sem o método (mock legado) ou flag ilegível (rejeita): fallback seguro = espera legado', async () => {
    const { logger } = captureLogger()
    // 1) método ausente (TypeError defensivo) → legado
    const legacyRepo = makeRepository()
    const { consumer: c1 } = makeConsumer(legacyRepo, logger)
    await (c1 as any).startPreparedBatch(makeBatch(), makeMessage())
    expect((legacyRepo.waitForActiveExecutionsToComplete as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(600_000)

    // 2) leitura da flag falha → legado
    const { logger: logger2 } = captureLogger()
    const failingRepo = makeRepository({
      isIntegrationQueueEnabled: vi.fn().mockRejectedValue(new Error('config ilegível')),
    })
    const { consumer: c2 } = makeConsumer(failingRepo, logger2)
    await (c2 as any).startPreparedBatch(makeBatch(), makeMessage())
    expect((failingRepo.waitForActiveExecutionsToComplete as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(600_000)
  })
})
