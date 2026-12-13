// @vitest-environment node
// ---------------------------------------------------------------------------
// task-p2-1278 / subtarefa 2 — (c) integração na base bloqueada sob lock
// `urgente-*` INDEPENDENTE da flag motor.deploy.drain.integrationQueue.
// Companheiro do `urgent-dev-drain-2156.test.ts` (o mock de child_process é
// por arquivo; aqui não há git real — só espiões, como no harness de
// `deploy-held-integrations-queue.test.ts`).
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

vi.mock('node:child_process', () => ({
  execFile: vi.fn((command: string, args: string[], _options: unknown, callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
    if (command !== 'git') return callback(null, { stdout: '', stderr: '' })
    const table: Record<string, string> = {
      'rev-parse --show-toplevel': '/repo\n',
      'symbolic-ref -q HEAD': 'refs/heads/int-branch\n',
      'rev-parse HEAD': `${'c'.repeat(40)}\n`,
    }
    callback(null, { stdout: table[args.join(' ')] ?? '', stderr: '' })
  }),
}))

vi.mock('../src/deploy/IntegrateOnVerify.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  integrateCommitIntoBase: () => { integrateMock(); return Promise.resolve({ ok: true, alreadyContained: false, baseCommit: 'a'.repeat(40) }) },
}))

let integrateMock: ReturnType<typeof vi.fn>

const BASE = 'base-desenvolvimento'
const TASK_COMMIT = 'c'.repeat(40)

function makeDeployRaw(overrides: Record<string, unknown> = {}) {
  return {
    taskId: 'task-1', databaseTaskId: 42, projectId: 1,
    repoPath: '/repo', projectLayout: 'monorepo' as const,
    repoPathHost: null, gitRemote: null,
    deployKind: 'blue-green-api' as const, deployScript: null,
    baseBranch: BASE, buildCommand: 'npm run build', testCommand: 'npm test',
    funcionalidadeId: null, projectSlug: null, funcionalidadeSlug: null, funcionalidadeBaseBranch: null,
    ...overrides,
  }
}

const deployMessage = {
  messageId: 'msg-1', type: 'TEST_RUN_COMPLETED', correlationId: 'corr-1', causationId: 'cause-1',
  taskId: 'task-1', executionId: 'exec-1', attempt: 1,
  payload: { status: 'passed', subtaskId: 2117 },
} as unknown as QueueMessage

function createDeployConsumer(raw: object, opts: {
  queueEnabled?: boolean
  lockOwner?: string | null
} = {}) {
  const repository = {
    isIntegrateOnVerifyEnabled: vi.fn(async () => true),
    isIntegrationQueueEnabled: vi.fn(async () => opts.queueEnabled ?? false),
    isDeployLocked: vi.fn(async () => (opts.lockOwner ?? null) !== null),
    getDeployLockOwner: vi.fn(async () => opts.lockOwner ?? null),
    holdIntegrationForTask: vi.fn(async () => undefined),
    getEligibleTask: vi.fn(async () => raw),
    withIntegration: vi.fn((context: object) => ({
      ...context, integrationCommit: '',
      integrationPath: '/repo/.int', integrationBranch: 'int-branch',
    })),
    withIntegrationLease: vi.fn(async (_key: string, fn: () => Promise<unknown>) => fn()),
    markTaskIntegrated: vi.fn(async () => undefined),
  }
  const taskEvents = { record: vi.fn(async () => undefined) }
  const failureHandler = { handleFailure: vi.fn(async () => undefined) }
  const consumer = new DeployConsumer(
    repository as never, {} as never, {} as never,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    failureHandler, undefined, undefined, taskEvents as never,
  )
  return { consumer, repository, taskEvents, failureHandler }
}

const runTry = (consumer: DeployConsumer) =>
  (consumer as unknown as { tryIntegrateOnVerified(message: QueueMessage): Promise<void> }).tryIntegrateOnVerified(deployMessage)

beforeEach(() => {
  integrateMock = vi.fn()
})

describe('verified normal sob lock urgente (task-p2-1278/2156) — held independente da flag', () => {
  it('(c) flag OFF + lock `urgente-*`: NÃO integra na base; vira held com motivo urgente', async () => {
    const { consumer, repository, taskEvents, failureHandler } =
      createDeployConsumer(makeDeployRaw(), { queueEnabled: false, lockOwner: 'urgente-1278' })

    await expect(runTry(consumer)).resolves.toBeUndefined()

    expect(repository.holdIntegrationForTask).toHaveBeenCalledTimes(1)
    expect(repository.holdIntegrationForTask.mock.calls[0][0]).toMatchObject({
      tarefaId: 42, subtarefaId: 2117, integracaoCommit: TASK_COMMIT, branchAlvo: BASE,
    })
    expect(String(repository.holdIntegrationForTask.mock.calls[0][0].motivo)).toContain('lane urgente')
    const evt = taskEvents.record.mock.calls.find(call => call[1] === 'TASK_INTEGRATION_HELD')
    expect(evt, 'evento de chat TASK_INTEGRATION_HELD').toBeTruthy()
    expect(evt![3]).toMatchObject({ reason: 'integration_lock_held_by_urgent', commit: TASK_COMMIT })
    // zero escrita na base: nenhum merge, nenhuma marcação, nenhum bloqueio
    expect(integrateMock).not.toHaveBeenCalled()
    expect(repository.withIntegrationLease).not.toHaveBeenCalled()
    expect(repository.markTaskIntegrated).not.toHaveBeenCalled()
    expect(failureHandler.handleFailure).not.toHaveBeenCalled()
  })

  it('(c) flag ON + lock `urgente-*`: dono urgente decide antes da flag (motivo urgente, não batch)', async () => {
    const { consumer, repository, taskEvents } =
      createDeployConsumer(makeDeployRaw(), { queueEnabled: true, lockOwner: 'urgente-1278' })

    await runTry(consumer)

    expect(repository.holdIntegrationForTask).toHaveBeenCalledTimes(1)
    const evt = taskEvents.record.mock.calls.find(call => call[1] === 'TASK_INTEGRATION_HELD')
    expect(evt![3]).toMatchObject({ reason: 'integration_lock_held_by_urgent' })
    expect(integrateMock).not.toHaveBeenCalled()
  })

  it('(c) flag OFF + lock de LOTE: fluxo legado byte a byte (integra; nada de fila/evento)', async () => {
    const { consumer, repository, taskEvents } =
      createDeployConsumer(makeDeployRaw(), { queueEnabled: false, lockOwner: 'batch-uuid-1' })

    await runTry(consumer)

    expect(repository.holdIntegrationForTask).not.toHaveBeenCalled()
    expect(taskEvents.record.mock.calls.some(call => call[1] === 'TASK_INTEGRATION_HELD')).toBe(false)
    expect(integrateMock).toHaveBeenCalledTimes(1)
  })

  it('(c) flag OFF + lock livre: legado integra normalmente (gate urgente não deixa lock órfão aqui)', async () => {
    const { consumer, repository } = createDeployConsumer(makeDeployRaw(), { queueEnabled: false, lockOwner: null })

    await runTry(consumer)

    expect(repository.holdIntegrationForTask).not.toHaveBeenCalled()
    expect(integrateMock).toHaveBeenCalledTimes(1)
    expect(repository.markTaskIntegrated).toHaveBeenCalledTimes(1)
  })

  it('(c) repositório legado sem getDeployLockOwner (double antigo): comportamento pré-fix', async () => {
    const { consumer, repository } = createDeployConsumer(makeDeployRaw(), { queueEnabled: false })
    delete (repository as Record<string, unknown>).getDeployLockOwner

    await runTry(consumer)

    expect(repository.holdIntegrationForTask).not.toHaveBeenCalled()
    expect(integrateMock).toHaveBeenCalledTimes(1)
  })
})

