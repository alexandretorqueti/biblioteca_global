// @vitest-environment node
// ---------------------------------------------------------------------------
// Tolerância transitória na criação de sessão da lane de BASELINE/PREFLIGHT
// (bloqueio 5370, subtarefa 2366 da tarefa cockpit-v2-migracao-1 — 2026-12-24).
//
// `Console HTTP 503: {"code":"UNAVAILABLE","message":"Gateway connection closed"}`
// ao abrir a sessão do baseline_fix é falha de INFRAESTRUTURA no link
// console↔gateway (o container do OpenClaw reiniciou), não baseline vermelho
// nem falha do modelo. A lane DEV já adiava (task-p2-1283/bloqueio 5308); o
// preflight, irmão esquecido, bloqueava a subtarefa com
// `baseline_preflight_failed` e queimava a rodada.
//
// Aqui: `BaselinePreflightRecovery.recover()` propaga o sinal transitório e o
// consumidor ADIA a execução via cópia durável no outbox
// (`deferExecutionMessage`) — sem `blockExecution`, sem `finishExecution`, sem
// SUBTASK_EXECUTION_FAILED, sem cooldown; orçamento esgotado → alerta durável
// + novo ciclo com backoff maior.
// ---------------------------------------------------------------------------
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import { BaselinePreflightRecovery } from '../src/testing/BaselinePreflightRecovery.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const execFileAsync = promisify(execFile)
const temporaryRepositories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRepositories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const BASE_REASON = 'baseline_session_create_transient'
const TRANSIENT_ERROR = 'Erro ao criar sessão: Console HTTP 503: {"error":{"code":"UNAVAILABLE","message":"Gateway connection closed"}}'

const message: QueueMessage = {
  messageId: 'execute-baseline-transient-1', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'cockpit-v2-migracao-1',
  executionId: 'exec-subtask-cockpit-v2-migracao-1-2366-1', payload: { subtaskId: 2366, seq: 1 },
  timestamp: new Date().toISOString(), correlationId: 'corr-b1', causationId: 'ready-b1', attempt: 1,
}

const context = {
  taskId: 'cockpit-v2-migracao-1', databaseTaskId: 1354, projectId: 640, subtaskId: 2366, seq: 1,
  taskTitle: 'Mapa de Agentes 2', taskDescription: 'Adotar layout do cockpit por camadas', title: 'Camada 1',
  scope: 'tokens do cockpit', acceptanceCriteria: ['tokens extraídos'], deliverables: ['shell MUI'],
  projectSlug: 'gerenteagentes', repoPath: '/repo', baseBranch: 'base-desenvolvimento',
  buildCommand: 'npm run build', testCommand: 'npm test', agentId: 'gerenteagentes',
  workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null,
  completionKind: 'code_change', generation: 1,
}

const integration = {
  path: '/integration', branch: 'motor-v3-work/integration-cockpit-v2-migracao-1', baseCommit: 'abc',
  integrationPath: '/integration', integrationBranch: 'motor-v3-work/integration-cockpit-v2-migracao-1',
}

const failure = {
  fingerprint: 'real-test', suite: 'scratch.test.ts', errorType: 'AssertionError',
  normalizedMessage: 'expected undefined to be defined', rawExcerpt: '', occurrenceCount: 1, classification: 'unclassified',
}

function repository(overrides: Record<string, unknown> = {}) {
  return {
    getExecutionContext: vi.fn(async () => context),
    getDevelopmentModelChain: vi.fn(async () => ['modelo-a']),
    recordModelFailure: vi.fn(async () => undefined),
    recordWorkspace: vi.fn(async () => undefined),
    deferExecutionMessage: vi.fn(async () => 'deferred' as const),
    blockExecution: vi.fn(async () => ({ ...message, messageId: 'blocked-1', type: 'SUBTASK_EXECUTION_BLOCKED' })),
    finishExecution: vi.fn(async () => ({ ...message, messageId: 'failed-1', type: 'SUBTASK_EXECUTION_FAILED' })),
    ...overrides,
  }
}

function buildConsumer(
  repo: any,
  recoveryResult: Record<string, unknown>,
) {
  const logger = { append: vi.fn(async () => undefined) }
  const taskEvents = { record: vi.fn(async () => undefined) }
  const worktrees = {
    prepareIntegration: vi.fn(async () => integration),
    prepare: vi.fn(async () => ({ path: '/worktree', branch: 'dev', baseCommit: 'abc' })),
  }
  const worker = { executeTask: vi.fn(async () => ({ success: true, attempts: 1 })) }
  const testGate = { request: vi.fn(async () => ({ id: 3192, phase: 'baseline', status: 'failed', failures: [failure] })) }
  const environment = { prepare: vi.fn(async () => []) }
  const recovery = { recover: vi.fn(async () => recoveryResult) }
  const consumer = new SubtaskExecutionConsumer(
    repo, worktrees as never, worker as never, {}, {}, logger as never,
    testGate as never, environment as never, recovery as never,
    undefined, undefined, undefined, taskEvents as never,
  )
  return { consumer, logger, taskEvents, testGate, recovery, worker, worktrees }
}

const transientRecovery = {
  success: false,
  error: TRANSIENT_ERROR,
  transientCreateFailure: { error: TRANSIENT_ERROR, createAttempts: 4 },
}

describe('SubtaskExecutionConsumer — transitório de criação de sessão no baseline/preflight', () => {
  it('503 no preflight: adia via outbox, não bloqueia, não queima tentativa nem esfria modelo', async () => {
    const repo = repository()
    const { consumer, logger, taskEvents, recovery } = buildConsumer(repo, transientRecovery)

    await consumer.handle(message)

    expect(recovery.recover).toHaveBeenCalledTimes(1)
    expect(repo.deferExecutionMessage).toHaveBeenCalledTimes(1)
    const [deferMessage, deferReason, deferOptions] = repo.deferExecutionMessage.mock.calls[0]
    expect(deferMessage).toBe(message)
    expect(deferReason).toBe(BASE_REASON)
    expect(deferOptions.maxDefers).toBe(40)
    expect(deferOptions.delayMs).toBeGreaterThanOrEqual(30_000)
    // Sem bloqueio e sem falha terminal — o único caminho antigo era blockExecution.
    expect(repo.blockExecution).not.toHaveBeenCalled()
    expect(repo.finishExecution).not.toHaveBeenCalled()
    expect(repo.recordModelFailure).not.toHaveBeenCalled()
    // Alerta durável + trilha com reasonCode próprio da lane de baseline.
    expect(taskEvents.record).toHaveBeenCalledWith(
      'cockpit-v2-migracao-1', BASE_REASON, 'motor',
      expect.objectContaining({
        subtaskId: 2366, executionId: message.executionId,
        error: expect.stringContaining('503'), createAttempts: 4, outcome: 'deferred',
      }),
    )
    const last = logger.append.mock.calls.at(-1)![0] as Record<string, any>
    expect(last).toMatchObject({ phase: 'completed', outcome: 'executed', reasonCode: BASE_REASON })
    expect(last.result).toMatchObject({ deferred: true, deferReason: BASE_REASON, createAttempts: 4 })
  }, 60_000)

  it('reentrega adiada transporta o ciclo: #c3 mantém o reason e amplia o backoff', async () => {
    const repo = repository()
    const { consumer } = buildConsumer(repo, transientRecovery)
    const redelivered: QueueMessage = {
      ...message,
      payload: { ...message.payload, deferReason: `${BASE_REASON}#c3`, deferredFromMessageId: message.messageId },
    }

    await consumer.handle(redelivered)

    expect(repo.deferExecutionMessage).toHaveBeenCalledTimes(1)
    const [, reason, options] = repo.deferExecutionMessage.mock.calls[0]
    expect(reason).toBe(`${BASE_REASON}#c3`)
    expect(options.delayMs).toBe(120_000) // 30s * 2^(3-1)
    expect(repo.blockExecution).not.toHaveBeenCalled()
  }, 60_000)

  it('orçamento do ciclo esgotado: alerta durável + novo ciclo, sem bloqueio', async () => {
    const repo = repository({
      deferExecutionMessage: vi.fn(async (_m: QueueMessage, reason: string) => (reason === BASE_REASON ? 'exhausted' : 'deferred' as const)),
    })
    const { consumer, taskEvents } = buildConsumer(repo, transientRecovery)

    await consumer.handle(message)

    expect(repo.deferExecutionMessage).toHaveBeenCalledTimes(2)
    expect(repo.deferExecutionMessage.mock.calls[1][1]).toBe(`${BASE_REASON}#c2`)
    expect(repo.deferExecutionMessage.mock.calls[1][2].delayMs).toBe(60_000)
    expect(taskEvents.record).toHaveBeenCalledWith(
      'cockpit-v2-migracao-1', `${BASE_REASON}_alert`, 'motor',
      expect.objectContaining({ subtaskId: 2366, cycle: 1, maxDefers: 40 }),
    )
    expect(repo.blockExecution).not.toHaveBeenCalled()
    expect(repo.finishExecution).not.toHaveBeenCalled()
  }, 60_000)

  it('BaselinePreflightRecovery.recover() propaga o sinal transitório (quem produz = quem consome)', async () => {
    const repoPath = await mkdtemp(join(tmpdir(), 'baseline-transient-propagation-'))
    temporaryRepositories.push(repoPath)
    await execFileAsync('git', ['init'], { cwd: repoPath })
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (/FROM project_model_selection/.test(sql)) return [[{ model: 'modelo-a' }]]
        return [[]]
      }),
    }
    const worker = { executeTask: vi.fn(async () => ({ success: false, attempts: 0, error: TRANSIENT_ERROR, transientCreateFailure: { error: TRANSIENT_ERROR, createAttempts: 4 } })) }
    const recovery = new BaselinePreflightRecovery(pool as never, worker as never, {}, {}, { request: vi.fn() } as never)

    const result = await recovery.recover(context as never, { ...integration, integrationPath: repoPath } as never,
      { id: 3192, phase: 'baseline', status: 'failed', failures: [failure] } as never, message)

    expect(result.success).toBe(false)
    expect(result.transientCreateFailure).toMatchObject({ error: TRANSIENT_ERROR, createAttempts: 4 })
  }, 60_000)

  it('baseline genuinamente vermelho segue bloqueando no preflight (não é transitório)', async () => {
    const repo = repository()
    const { consumer } = buildConsumer(repo, { success: false, error: 'Monitor não deixou o baseline verde' })

    await consumer.handle(message)

    expect(repo.deferExecutionMessage).not.toHaveBeenCalled()
    expect(repo.blockExecution).toHaveBeenCalledTimes(1)
    expect(repo.finishExecution).not.toHaveBeenCalled()
  }, 60_000)
})
