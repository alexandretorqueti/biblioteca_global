// @vitest-environment node
// ---------------------------------------------------------------------------
// Tolerância transitória na criação de sessão DEV — adiamento durável no
// consumidor (task-p2-1283, bloqueio 5308 / subtarefa 2159 da urgente 1281).
//
// `Console HTTP 503: Gateway connection closed` (e afins: 502/504, ECONN*) é
// falha de INFRAESTRUTURA no link console↔gateway, não de capacidade do
// modelo. O WorkerLauncher (subtarefa 2) devolve `transientCreateFailure` com
// a tentativa estornada; aqui (subtarefa 3) as DUAS lanes — normal e urgente
// — devem ADIAR a execução via cópia durável no outbox
// (`deferExecutionMessage`), sem finishExecution, sem SUBTASK_EXECUTION_FAILED,
// sem queima de tentativa, sem cooldown e sem bloqueio. Orçamento de adiamento
// esgotado → alerta durável + novo ciclo com backoff maior (nunca burn/bloqueio).
// ---------------------------------------------------------------------------
import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const BASE_REASON = 'development_session_create_transient'
const TRANSIENT_ERROR = 'Erro ao criar sessão: Console HTTP 503: {"code":"UNAVAILABLE","message":"Gateway connection closed"}'

const message: QueueMessage = {
  messageId: 'execute-transient-1', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-t-503',
  executionId: 'execution-transient-1', payload: { subtaskId: 2159, seq: 1 },
  timestamp: new Date().toISOString(), correlationId: 'corr-t1', causationId: 'ready-t1', attempt: 1,
}

const context = {
  taskId: 'task-t-503', databaseTaskId: 1281, projectId: 16, subtaskId: 2159, seq: 1,
  taskTitle: 'Relatório mensal', taskDescription: 'Gerar relatório', title: 'Gerar relatório mensal',
  scope: 'Relatórios', acceptanceCriteria: ['Relatório ok'], deliverables: ['Endpoint'],
  projectSlug: 'admin-global', repoPath: '/repo', baseBranch: 'base-desenvolvimento',
  buildCommand: 'npm run build', testCommand: 'npm test', agentId: 'admin-global',
  workspacePath: '/worktree', workspaceBranch: 'motor-v3/task/2159/a1', workspaceBaseCommit: 'abc',
  completionKind: 'code_change', generation: 1,
}

/** Resultado exato que o WorkerLauncher devolve na falha transitória (subtarefa 2). */
function transientResult(overrides: Record<string, unknown> = {}) {
  return {
    success: false,
    attempts: 0, // tentativa estornada pelo launcher — não queimada
    error: TRANSIENT_ERROR,
    transientCreateFailure: { error: TRANSIENT_ERROR, createAttempts: 4 },
    ...overrides,
  }
}

function normalRepository(overrides: Record<string, unknown> = {}) {
  return {
    getExecutionContext: vi.fn(async () => context),
    getDevelopmentModelChain: vi.fn(async () => ['modelo-a']),
    recordModelFailure: vi.fn(async () => undefined),
    recordWorkspace: vi.fn(async () => undefined),
    getLiveDevelopmentLease: vi.fn(async () => null),
    heartbeatDevelopmentLease: vi.fn(async () => undefined),
    closeDevelopmentSession: vi.fn(async () => undefined),
    releaseDevelopmentLeaseAndWake: vi.fn(async () => ({ deleted: 1, woken: 0 })),
    deferExecutionMessage: vi.fn(async () => 'deferred' as const),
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

describe('SubtaskExecutionConsumer — adiamento transitório de criação de sessão (lane normal)', () => {
  it('503 persistente: adia via outbox sem finishExecution, sem queima de tentativa, sem cooldown, com alerta', async () => {
    const repository = normalRepository()
    const worker = { executeTask: vi.fn(async () => transientResult()), recoverCompletedTask: vi.fn() }
    const { consumer, logger, taskEvents } = buildConsumer(repository, worker)

    await consumer.handle(message)

    // Adiamento durável com reason novo, delay >= 30s e maxDefers via env (default 40)
    expect(repository.deferExecutionMessage).toHaveBeenCalledTimes(1)
    const [deferMessage, deferReason, deferOptions] = repository.deferExecutionMessage.mock.calls[0]
    expect(deferMessage).toBe(message)
    expect(deferReason).toBe(BASE_REASON)
    expect(deferOptions.maxDefers).toBe(40)
    expect(deferOptions.delayMs).toBeGreaterThanOrEqual(30_000)
    // Sem finishExecution → sem SUBTASK_EXECUTION_FAILED, sem incremento de
    // tentativa no banco, sem bloqueio (único caminho terminal da falha).
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(taskEvents.record).not.toHaveBeenCalledWith(expect.any(String), 'SUBTASK_EXECUTION_FAILED', expect.any(String), expect.anything())
    // Sem cooldown/promoção de modelo.
    expect(repository.recordModelFailure).not.toHaveBeenCalled()
    // Lease liberado (retomada level-triggered: a cópia adiada tem o mesmo
    // executionId e não pode cair no guard duplicate_of_running_execution).
    expect(repository.releaseDevelopmentLeaseAndWake).toHaveBeenCalledWith(2159)
    // Alerta durável: evento com subtaskId/executionId/error/createAttempts.
    expect(taskEvents.record).toHaveBeenCalledWith(
      'task-t-503', BASE_REASON, 'motor',
      expect.objectContaining({
        subtaskId: 2159, executionId: 'execution-transient-1',
        error: expect.stringContaining('503'), createAttempts: 4, outcome: 'deferred',
      }),
    )
    // Trilha da operação com reasonCode próprio.
    const last = logger.append.mock.calls.at(-1)![0] as Record<string, any>
    expect(last).toMatchObject({ phase: 'completed', outcome: 'executed', reasonCode: BASE_REASON })
    expect(last.result).toMatchObject({ deferred: true, deferReason: BASE_REASON, attempts: 0, createAttempts: 4 })
  })

  it('reentrega adiada transporta o ciclo: deferReason #c3 mantém o reason e amplia o backoff', async () => {
    const repository = normalRepository()
    const worker = { executeTask: vi.fn(async () => transientResult()), recoverCompletedTask: vi.fn() }
    const { consumer } = buildConsumer(repository, worker)
    const redelivered: QueueMessage = {
      ...message,
      payload: { ...message.payload, deferReason: `${BASE_REASON}#c3`, deferredFromMessageId: message.messageId },
    }

    await consumer.handle(redelivered)

    expect(repository.deferExecutionMessage).toHaveBeenCalledTimes(1)
    const [, reason, options] = repository.deferExecutionMessage.mock.calls[0]
    expect(reason).toBe(`${BASE_REASON}#c3`)
    expect(options.delayMs).toBe(120_000) // 30s * 2^(3-1)
    expect(repository.finishExecution).not.toHaveBeenCalled()
  })

  it('orçamento do ciclo esgotado: alerta durável + novo ciclo com backoff maior, sem burn/bloqueio', async () => {
    const repository = normalRepository({
      deferExecutionMessage: vi.fn(async (_m: QueueMessage, reason: string) => (reason === BASE_REASON ? 'exhausted' : 'deferred' as const)),
    })
    const worker = { executeTask: vi.fn(async () => transientResult()), recoverCompletedTask: vi.fn() }
    const { consumer, logger, taskEvents } = buildConsumer(repository, worker)

    await consumer.handle(message)

    // 1º call: ciclo 1 esgota; 2º call: novo ciclo #c2 com backoff maior.
    expect(repository.deferExecutionMessage).toHaveBeenCalledTimes(2)
    const [, firstReason, firstOptions] = repository.deferExecutionMessage.mock.calls[0]
    const [, nextReason, nextOptions] = repository.deferExecutionMessage.mock.calls[1]
    expect(firstReason).toBe(BASE_REASON)
    expect(nextReason).toBe(`${BASE_REASON}#c2`)
    expect(nextOptions.delayMs).toBeGreaterThan(firstOptions.delayMs)
    expect(nextOptions.delayMs).toBe(60_000)
    // Alerta durável de persistência do link + registro do adiamento efetivo.
    expect(taskEvents.record).toHaveBeenCalledWith(
      'task-t-503', `${BASE_REASON}_alert`, 'motor',
      expect.objectContaining({ subtaskId: 2159, executionId: 'execution-transient-1', cycle: 1, maxDefers: 40 }),
    )
    expect(taskEvents.record).toHaveBeenCalledWith(
      'task-t-503', BASE_REASON, 'motor',
      expect.objectContaining({ deferReason: `${BASE_REASON}#c2`, outcome: 'deferred', cycle: 2 }),
    )
    // Nunca queima tentativa, nunca bloqueia, nunca promove modelo.
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(repository.recordModelFailure).not.toHaveBeenCalled()
    const last = logger.append.mock.calls.at(-1)![0] as Record<string, any>
    expect(last).toMatchObject({ phase: 'completed', reasonCode: BASE_REASON })
    expect(last.result).toMatchObject({ deferred: true, cycle: 2, deferReason: `${BASE_REASON}#c2` })
  })

  it('erro NÃO transitório de criação (4xx) mantém o fluxo histórico: finishExecution com burn', async () => {
    const repository = normalRepository()
    const worker = {
      executeTask: vi.fn(async () => ({ success: false, attempts: 1, error: 'Erro ao criar sessão: Console HTTP 400: payload inválido' })),
      recoverCompletedTask: vi.fn(),
    }
    const { consumer, taskEvents } = buildConsumer(repository, worker)

    await consumer.handle(message)

    expect(repository.deferExecutionMessage).not.toHaveBeenCalled()
    expect(repository.finishExecution).toHaveBeenCalledWith(
      context, message,
      expect.objectContaining({ success: false, error: expect.stringContaining('HTTP 400') }),
    )
    expect(taskEvents.record).toHaveBeenCalledWith(
      'task-t-503', 'SUBTASK_EXECUTION_FAILED', 'motor',
      expect.objectContaining({ subtaskId: 2159, success: false }),
    )
  })
})

// ── Lane URGENTE (onde o incidente 5308 ocorreu) ────────────────────────────

async function createGitRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'create-transient-urgent-'))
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
    ...context,
    taskId: 'task-urg-transient', databaseTaskId: 1281, subtaskId: 2159,
    taskTitle: 'Hotfix crítico', title: 'URGENTE: Hotfix crítico',
    repoPath: work, workspacePath: work, workspaceBranch: 'base-desenvolvimento', workspaceBaseCommit: head,
    buildCommand: 'exit 0', testCommand: 'exit 0', urgente: true,
  }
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

describe('SubtaskExecutionConsumer — adiamento transitório de criação de sessão (lane urgente)', () => {
  const urgentMessage: QueueMessage = { ...message, taskId: 'task-urg-transient', messageId: 'urgent-exec-t1' }

  it('503 na urgente (2159/5308): adia via outbox sem finishExecution, libera a lock, com alerta', async () => {
    const repo = await createGitRepo()
    const urgent = urgentContext(repo.work, repo.head)
    const repository = normalRepository({ getExecutionContext: vi.fn(async () => urgent) })
    const worker = { executeTask: vi.fn(async () => transientResult()), recoverCompletedTask: vi.fn() }
    const lock = lockDouble()
    const { consumer, logger, taskEvents } = buildConsumer(repository, worker, { lock })

    await consumer.handle(urgentMessage)

    expect(worker.executeTask).toHaveBeenCalled()
    expect(repository.deferExecutionMessage).toHaveBeenCalledTimes(1)
    const [, reason, options] = repository.deferExecutionMessage.mock.calls[0]
    expect(reason).toBe(BASE_REASON)
    expect(options.delayMs).toBeGreaterThanOrEqual(30_000)
    expect(options.maxDefers).toBe(40)
    // Sem caminho terminal na lane urgente.
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(taskEvents.record).not.toHaveBeenCalledWith(expect.any(String), 'SUBTASK_EXECUTION_FAILED', expect.any(String), expect.anything())
    expect(repository.recordModelFailure).not.toHaveBeenCalled()
    // A urgente adiada NÃO segura a lock da base (reentrega readquire).
    expect(lock.currentOwner()).toBeNull()
    expect(lock.requeueForDeployRetry).not.toHaveBeenCalled()
    // Alerta marcado como urgente na trilha.
    expect(taskEvents.record).toHaveBeenCalledWith(
      'task-urg-transient', BASE_REASON, 'motor',
      expect.objectContaining({ subtaskId: 2159, urgente: true, outcome: 'deferred' }),
    )
    const last = logger.append.mock.calls.at(-1)![0] as Record<string, any>
    expect(last).toMatchObject({ phase: 'completed', reasonCode: BASE_REASON })
    expect(last.result).toMatchObject({ deferred: true, urgente: true })
    // Nada foi publicado na base.
    const remoteHead = String(execFileSync('git', ['--git-dir', repo.remote, 'rev-parse', 'refs/heads/base-desenvolvimento'])).trim()
    expect(remoteHead).toBe(repo.head)
  })

  it('orçamento esgotado na urgente: alerta durável + novo ciclo, sem burn/bloqueio', async () => {
    const repo = await createGitRepo()
    const urgent = urgentContext(repo.work, repo.head)
    const repository = normalRepository({
      getExecutionContext: vi.fn(async () => urgent),
      deferExecutionMessage: vi.fn(async (_m: QueueMessage, reason: string) => (reason === BASE_REASON ? 'exhausted' : 'deferred' as const)),
    })
    const worker = { executeTask: vi.fn(async () => transientResult()), recoverCompletedTask: vi.fn() }
    const lock = lockDouble()
    const { consumer, taskEvents } = buildConsumer(repository, worker, { lock })

    await consumer.handle(urgentMessage)

    expect(repository.deferExecutionMessage).toHaveBeenCalledTimes(2)
    const [, nextReason, nextOptions] = repository.deferExecutionMessage.mock.calls[1]
    expect(nextReason).toBe(`${BASE_REASON}#c2`)
    expect(nextOptions.delayMs).toBe(60_000)
    expect(taskEvents.record).toHaveBeenCalledWith(
      'task-urg-transient', `${BASE_REASON}_alert`, 'motor',
      expect.objectContaining({ subtaskId: 2159, urgente: true }),
    )
    expect(repository.finishExecution).not.toHaveBeenCalled()
    expect(repository.recordModelFailure).not.toHaveBeenCalled()
    expect(lock.currentOwner()).toBeNull()
  })

  it('4xx na urgente mantém o fluxo histórico de falha (finishExecution/burn)', async () => {
    const repo = await createGitRepo()
    const urgent = urgentContext(repo.work, repo.head)
    const repository = normalRepository({ getExecutionContext: vi.fn(async () => urgent) })
    const worker = {
      executeTask: vi.fn(async () => ({ success: false, attempts: 1, error: 'Erro ao criar sessão: Console HTTP 400: payload inválido' })),
      recoverCompletedTask: vi.fn(),
    }
    const lock = lockDouble()
    const { consumer, taskEvents } = buildConsumer(repository, worker, { lock })

    await consumer.handle(urgentMessage)

    expect(repository.deferExecutionMessage).not.toHaveBeenCalled()
    expect(repository.finishExecution).toHaveBeenCalledWith(
      expect.objectContaining({ subtaskId: 2159 }), urgentMessage,
      expect.objectContaining({ success: false, error: expect.stringContaining('HTTP 400') }),
    )
    expect(taskEvents.record).toHaveBeenCalledWith(
      'task-urg-transient', 'SUBTASK_EXECUTION_FAILED', 'motor',
      expect.objectContaining({ subtaskId: 2159, urgente: true, success: false }),
    )
  })
})
