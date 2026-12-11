// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

// Mock node:child_process: removeComposedWorktree/promote usam git real — nos
// caminhos testados o defer retorna antes de qualquer efeito remoto.
vi.mock('node:child_process', () => {
  const execFile = vi.fn((_cmd: string, _args: string[], _opts: unknown, cb?: (err: unknown, res: unknown) => void) => {
    if (cb) cb(null, { stdout: '', stderr: '' })
  })
  return { default: { execFile }, execFile }
})

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { DevelopmentExecutionConsumer } from '../src/execution/DevelopmentExecutionConsumer.js'
import { DEPLOY_DRAIN_MODE_EVENT } from '../src/deploy/DeployDiagnostics.js'
import type { OperationLogEntry, OperationLogger } from '../src/commands/index.js'
import type { DeployBatch } from '../src/deploy/DeployRepository.js'
import { createQueueMessage } from '../src/queue/index.js'

/**
 * task-p2-1272/2122 — reflexo canônico no chat da tarefa dos motivos de
 * dreno produzidos pelas subtarefas 1-5:
 * - `DEPLOY_DRAIN_MODE` nos três pontos de defer do batch
 *   (`pipeline_not_drained`, `integration_window_busy`, `block_promote_stale_base`
 *     — os dois primeiros cobertos aqui no nível consumer);
 * - `DEPLOY_DRAIN_MODE` (action `claim_held`) quando o claim DEV é segurado
 *   pelo portão de swap/dreno — motivo vindo do FATO retornado pelo reserve;
 * - `TASK_INTEGRATION_HELD` espelhado para o hold gravado na MESMA transação
 *   do gate pre_deploy (`continueAfterPreDeployGate`, subtarefa 1), que não
 *   passa pelo `recordHeldIntegration`.
 */

const BATCH_ID = 'drain-mode-test'
const TASK_ID = '1272'
const BASE = 'base-desenvolvimento'

function makeBatch(overrides: Partial<DeployBatch> = {}): DeployBatch {
  return {
    batchId: BATCH_ID,
    repoPath: '/repo',
    baseBranch: BASE,
    expectedCommit: 'abc1234567890',
    status: 'pending',
    remotePid: null,
    remoteStatusPath: null,
    startedAt: null,
    workspacePath: `/worktree/${BATCH_ID}`,
    gateJobId: 1,
    ...overrides,
  }
}

function makeMessage(type = 'DEPLOY_BATCH_DISPATCH_REQUESTED') {
  return createQueueMessage({
    type,
    taskId: TASK_ID,
    executionId: `deploy-${type}-test`,
    payload: { batchId: BATCH_ID },
  })
}

function captureLogger() {
  const entries: OperationLogEntry[] = []
  const logger: OperationLogger = {
    async append(entry: OperationLogEntry): Promise<void> { entries.push(entry) },
  }
  return { logger, entries }
}

function makeConsumer(repository: unknown, opts: { taskEvents?: unknown } = {}) {
  const remote = {
    assertReady: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue({ pid: '1', statusPath: '/tmp/s', logPath: '/tmp/l' }),
  }
  const consumer = new DeployConsumer(
    repository as never,
    {} as never, // gate
    remote as never,
    undefined, // logger
    undefined, // commandPolicies
    '/host/repo',
    'deploy.sh',
    undefined, // timeoutMs
    undefined, // worktrees
    undefined, // operationState
    undefined, // governedFailureHandler
    undefined, // githubKnownHostsPath
    undefined, // githubPreflightTimeoutMs
    opts.taskEvents as never, // taskEvents (posição 14)
    undefined, // reconcileRetrySeconds
    undefined, // featureSweep
    60_000, // batchWindowTtlMs
    0, // batchWindowAcquireWaitMs
    undefined, // windowAlert
  )
  return { consumer, remote }
}

describe('DeployConsumer — DEPLOY_DRAIN_MODE no chat da tarefa (task-p2-1272/2122)', () => {
  it('pipeline_not_drained sob o lock ⇒ evento com modo vigente e blockers listados', async () => {
    const taskEvents = { record: vi.fn().mockResolvedValue(undefined) }
    const repository = {
      acquireDeployLock: vi.fn().mockResolvedValue(true),
      pipelineDrainBlockers: vi.fn().mockResolvedValue(['missoes_monitor_ativas']),
      deferBatchForDrain: vi.fn().mockResolvedValue(undefined),
      requeueForDeployRetry: vi.fn().mockResolvedValue(undefined),
      isIntegrationQueueEnabled: vi.fn().mockResolvedValue(true),
      releaseDeployLock: vi.fn().mockResolvedValue(undefined),
    }
    const { consumer, remote } = makeConsumer(repository, { taskEvents })

    await (consumer as any).startPreparedBatch(makeBatch(), makeMessage())

    expect(repository.deferBatchForDrain).toHaveBeenCalled()
    expect(remote.start).not.toHaveBeenCalled()
    expect(taskEvents.record).toHaveBeenCalledWith(TASK_ID, DEPLOY_DRAIN_MODE_EVENT, 'motor', {
      mode: 'integration-queue',
      action: 'batch_deferred',
      reasonCode: 'pipeline_not_drained',
      batchId: BATCH_ID,
      blockers: ['missoes_monitor_ativas'],
    })
  })

  it('flag desligada ⇒ mesmo defer rotulado legacy-drain (fallback seguro documentado)', async () => {
    const taskEvents = { record: vi.fn().mockResolvedValue(undefined) }
    const repository = {
      acquireDeployLock: vi.fn().mockResolvedValue(true),
      pipelineDrainBlockers: vi.fn().mockResolvedValue(['subtarefas_pendentes_desenvolvimento']),
      deferBatchForDrain: vi.fn().mockResolvedValue(undefined),
      requeueForDeployRetry: vi.fn().mockResolvedValue(undefined),
      isIntegrationQueueEnabled: vi.fn().mockResolvedValue(false),
      releaseDeployLock: vi.fn().mockResolvedValue(undefined),
    }
    const { consumer } = makeConsumer(repository, { taskEvents })

    await (consumer as any).startPreparedBatch(makeBatch(), makeMessage())

    const event = taskEvents.record.mock.calls.find(call => call[1] === DEPLOY_DRAIN_MODE_EVENT)
    expect(event?.[3]).toMatchObject({ mode: 'legacy-drain', reasonCode: 'pipeline_not_drained' })
  })

  it('lease de janela ocupado por outro batch ⇒ defer swap-window com a chave disputada', async () => {
    const taskEvents = { record: vi.fn().mockResolvedValue(undefined) }
    const repository = {
      acquireDeployLock: vi.fn().mockResolvedValue(true),
      pipelineDrainBlockers: vi.fn().mockResolvedValue([]),
      isIntegrationQueueEnabled: vi.fn().mockResolvedValue(true),
      batchIntegrationLeaseKeys: vi.fn().mockResolvedValue(['project:biblioteca:integration:' + BASE]),
      tryAcquireLeaseOnce: vi.fn().mockResolvedValue(false),
      inspectLease: vi.fn().mockResolvedValue({ holderId: 'deploy-batch:other', live: true }),
      batchWindowOwnerStatus: vi.fn().mockResolvedValue('running'),
      deferBatchForDrain: vi.fn().mockResolvedValue(undefined),
      requeueForDeployRetry: vi.fn().mockResolvedValue(undefined),
      releaseBatchLeases: vi.fn().mockResolvedValue(0),
      releaseDeployLock: vi.fn().mockResolvedValue(undefined),
    }
    const { consumer, remote } = makeConsumer(repository, { taskEvents })

    await (consumer as any).startPreparedBatch(makeBatch(), makeMessage())

    expect(remote.start).not.toHaveBeenCalled()
    expect(repository.deferBatchForDrain).toHaveBeenCalledWith(BATCH_ID, 'integration_window_busy')
    const event = taskEvents.record.mock.calls.find(call => call[1] === DEPLOY_DRAIN_MODE_EVENT)
    expect(event?.[3]).toMatchObject({
      mode: 'swap-window', action: 'batch_deferred', reasonCode: 'integration_window_busy',
    })
    expect(String(event?.[3]?.leaseKey ?? '')).toContain(BASE)
  })

  it('hold do gate pre_deploy (subtarefa 1) espelhado como TASK_INTEGRATION_HELD pós-commit', async () => {
    const taskEvents = { record: vi.fn().mockResolvedValue(undefined) }
    const repository = {
      continueAfterPreDeployGate: vi.fn().mockResolvedValue({ accepted: true }),
      enqueuePendingDispatches: vi.fn().mockResolvedValue(0),
      findHeldIntegrationForTask: vi.fn().mockResolvedValue({
        integracaoCommit: 'e'.repeat(40), motivo: 'lock de integração tomado por batch no gate pre_deploy (tarefa 1272)',
      }),
      findPendingBatchByGateJob: vi.fn().mockResolvedValue(null),
    }
    const { consumer } = makeConsumer(repository, { taskEvents })
    // O ramo sem lote composto segue para a integração-imediata — coberta pela
    // subtarefa 1; aqui interessa só o espelho do hold, então o stub isola.
    ;(consumer as any).tryIntegrateOnVerified = vi.fn().mockResolvedValue(undefined)

    const message = createQueueMessage({
      type: 'TEST_RUN_COMPLETED', taskId: TASK_ID, executionId: 'gate-test',
      payload: { phase: 'pre_deploy', testRunId: 7, jobId: 9, status: 'passed' },
    })
    await (consumer as any).afterGate(message)

    expect(repository.findHeldIntegrationForTask).toHaveBeenCalledWith(TASK_ID)
    const heldEvent = taskEvents.record.mock.calls.find(call => call[1] === 'TASK_INTEGRATION_HELD')
    expect(heldEvent?.[3]).toMatchObject({
      commit: 'e'.repeat(40),
      reason: 'integration_lock_held_by_batch_pre_deploy_gate',
    })
  })

  it('leitura de hold indisponível = silêncio (gate jamais derruba por observabilidade)', async () => {
    const taskEvents = { record: vi.fn().mockResolvedValue(undefined) }
    const repository = {
      continueAfterPreDeployGate: vi.fn().mockResolvedValue({ accepted: true }),
      enqueuePendingDispatches: vi.fn().mockResolvedValue(0),
      findHeldIntegrationForTask: vi.fn().mockRejectedValue(new Error('tabela ilegível')),
      findPendingBatchByGateJob: vi.fn().mockResolvedValue(null),
    }
    const { consumer } = makeConsumer(repository, { taskEvents })
    ;(consumer as any).tryIntegrateOnVerified = vi.fn().mockResolvedValue(undefined)

    const message = createQueueMessage({
      type: 'TEST_RUN_COMPLETED', taskId: TASK_ID, executionId: 'gate-test',
      payload: { phase: 'pre_deploy', testRunId: 7, jobId: 9, status: 'passed' },
    })
    await expect((consumer as any).afterGate(message)).resolves.toBeUndefined()
    expect(taskEvents.record.mock.calls.some(call => call[1] === 'TASK_INTEGRATION_HELD')).toBe(false)
  })
})

describe('DevelopmentExecutionConsumer — claim retido por swap/dreno no chat (2122)', () => {
  function makeDevConsumer(reserved: unknown, taskEvents: unknown) {
    return new DevelopmentExecutionConsumer(
      { reserveNextSubtask: vi.fn().mockResolvedValue(reserved) } as never,
      undefined, // operationLogger
      undefined, // deployLock
      taskEvents as never,
    )
  }

  const devMessage = createQueueMessage({
    type: 'TASK_READY_FOR_PROGRAMMING', taskId: 'task-p2-1241', executionId: 'dev-claim-test', payload: {},
  })

  it('reason deploy_swap ⇒ DEPLOY_DRAIN_MODE swap-window/claim_held no chat', async () => {
    const taskEvents = { record: vi.fn().mockResolvedValue(undefined) }
    const consumer = makeDevConsumer({ kind: 'capacity_waiting', reason: 'deploy_swap' }, taskEvents)

    await consumer.handle(devMessage)

    expect(taskEvents.record).toHaveBeenCalledWith('task-p2-1241', DEPLOY_DRAIN_MODE_EVENT, 'motor', {
      mode: 'swap-window', action: 'claim_held', reasonCode: 'deploy_swap', phase: 'development',
    })
  })

  it('reason deploy_drain ⇒ modo legacy-drain (legado identificável no chat)', async () => {
    const taskEvents = { record: vi.fn().mockResolvedValue(undefined) }
    const consumer = makeDevConsumer({ kind: 'capacity_waiting', reason: 'deploy_drain' }, taskEvents)

    await consumer.handle(devMessage)

    expect(taskEvents.record.mock.calls[0]?.[3]).toMatchObject({ mode: 'legacy-drain', reasonCode: 'deploy_drain' })
  })

  it('outros motivos de capacidade NÃO ganham o evento (escopo: só dreno/swap)', async () => {
    const taskEvents = { record: vi.fn().mockResolvedValue(undefined) }
    const consumer = makeDevConsumer({ kind: 'capacity_waiting', reason: 'provider_limit' }, taskEvents)

    await consumer.handle(devMessage)

    expect(taskEvents.record).not.toHaveBeenCalled()
  })

  it('sem sink injetado (construção legada de 3 argumentos) = comportamento intocado', async () => {
    const reserved = { kind: 'capacity_waiting', reason: 'deploy_swap' }
    const repository = { reserveNextSubtask: vi.fn().mockResolvedValue(reserved) }
    const consumer = new DevelopmentExecutionConsumer(repository as never, undefined, undefined)
    await expect(consumer.handle(devMessage)).resolves.toBeUndefined()
    expect(repository.reserveNextSubtask).toHaveBeenCalled()
  })
})
