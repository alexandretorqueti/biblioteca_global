// @vitest-environment node
/**
 * task-p2-1272 / subtarefa 1 — fila de integrações held (dreno com fila de
 * integração), camada consumer + repositório (espiões, sem git/MySQL real; o
 * schema da migration 0126 é provado em `motor-held-integrations-migration-0126-mysql.test.ts`).
 *
 * O que este arquivo trava:
 *  1. `DeployConsumer.tryIntegrateOnVerified` com a flag
 *     `motor.deploy.drain.integrationQueue` ATIVA e o lock de deploy TOMADO:
 *     grava o item `held` (idempotente por tarefa), registra o evento de chat
 *     `TASK_INTEGRATION_HELD`, NÃO integra nada na base (nenhum
 *     `integrateCommitIntoBase`, nenhum `markTaskIntegrated`) e NÃO falha o
 *     verified (nem bloqueio, nem throw).
 *  2. Flag DESLIGADA/ausente: zero efeitos colaterais novos — nenhuma
 *     consulta de lock, nenhuma linha na fila, nenhum evento HELD; o fluxo
 *     legado de integração segue (agora sob o lease do projeto, provado no
 *     arquivo `deploy-consumer-feature-target.test.ts`).
 *  3. Falha de leitura do lock = não-held (fallback seguro documentado): a
 *     integração histórica continua responsável.
 *  4. Falha ao persistir a fila não impede o evento de chat nem o verified.
 *  5. `DeployRepository.continueAfterPreDeployGate`: com flag ativa e lock
 *     tomado, a linha `held` é gravada na MESMA transação de aceitação do
 *     verified (antes do commit), com commit de integração válido vindo de
 *     `task_runtime_facts`; sha inválido/ausente não entra na fila.
 *  6. `holdIntegration` trunca o motivo por BYTES (regra 2026-12-07 — coluna
 *     TEXT do MySQL mede-se em bytes, nunca `.length`) via
 *     `truncateResultadoUtf8`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { DRAIN_INTEGRATION_QUEUE_FLAG } from '../src/deploy/IntegrateOnVerify.js'
import type { QueueMessage } from '../src/queue/index.js'

let integrateMock: ReturnType<typeof vi.fn>
let ensureMock: ReturnType<typeof vi.fn>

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

vi.mock('../src/features/feature-branch.js', () => ({
  ensureFeatureBranch: () => ensureMock(),
}))

vi.mock('../src/deploy/IntegrateOnVerify.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  integrateCommitIntoBase: () => { integrateMock(); return Promise.resolve({ ok: true, alreadyContained: false, baseCommit: 'a'.repeat(40) }) },
}))

const BASE = 'base-desenvolvimento'
const TASK_COMMIT = 'c'.repeat(40)

function makeRaw(overrides: Record<string, unknown> = {}) {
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

const message = {
  messageId: 'msg-1', type: 'TEST_RUN_COMPLETED', correlationId: 'corr-1',
  causationId: 'cause-1', taskId: 'task-1', executionId: 'exec-1', attempt: 1,
  payload: { status: 'passed', subtaskId: 2117 },
} as unknown as QueueMessage

function createConsumer(raw: object, opts: {
  queueEnabled?: boolean
  deployLocked?: boolean | 'error'
  holdError?: Error
} = {}) {
  const repository = {
    isIntegrateOnVerifyEnabled: vi.fn(async () => true),
    isIntegrationQueueEnabled: vi.fn(async () => opts.queueEnabled ?? false),
    isDeployLocked: vi.fn(async () => {
      if (opts.deployLocked === 'error') throw new Error('mysql down')
      return opts.deployLocked ?? false
    }),
    holdIntegrationForTask: vi.fn(opts.holdError ? async () => { throw opts.holdError } : async () => undefined),
    getEligibleTask: vi.fn(async () => raw),
    withIntegration: vi.fn((context: object) => ({
      ...context, integrationCommit: '',
      integrationPath: '/repo/.int', integrationBranch: 'int-branch',
    })),
    withIntegrationLease: vi.fn(async (key: string, fn: () => Promise<unknown>) => fn()),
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
  (consumer as unknown as { tryIntegrateOnVerified(message: QueueMessage): Promise<void> }).tryIntegrateOnVerified(message)

beforeEach(() => {
  integrateMock = vi.fn()
  ensureMock = vi.fn(async () => ({ branch: 'feat/x', sha: 'e'.repeat(40), created: true }))
})

describe('C1 — verified com lock tomado → held (não falha, nada vai para a base)', () => {
  it('grava fila + evento TASK_INTEGRATION_HELD; zero git de integração; verified íntegro', async () => {
    const { consumer, repository, taskEvents, failureHandler } = createConsumer(makeRaw(), { queueEnabled: true, deployLocked: true })

    await expect(runTry(consumer)).resolves.toBeUndefined()

    expect(repository.holdIntegrationForTask).toHaveBeenCalledTimes(1)
    expect(repository.holdIntegrationForTask.mock.calls[0][0]).toMatchObject({
      tarefaId: 42, subtarefaId: 2117, integracaoCommit: TASK_COMMIT, branchAlvo: BASE,
    })
    const evt = taskEvents.record.mock.calls.find(call => call[1] === 'TASK_INTEGRATION_HELD')
    expect(evt, 'evento de chat TASK_INTEGRATION_HELD').toBeTruthy()
    expect(evt![3]).toMatchObject({ commit: TASK_COMMIT, baseBranch: BASE, reason: 'integration_lock_held_by_batch' })
    // nada empurrado para a base: nem merge, nem marcação, nem bloqueio
    expect(integrateMock).not.toHaveBeenCalled()
    expect(repository.withIntegrationLease).not.toHaveBeenCalled()
    expect(repository.markTaskIntegrated).not.toHaveBeenCalled()
    expect(failureHandler.handleFailure).not.toHaveBeenCalled()
  })

  it('lock livre (flag ativa) → integração normal sob lease, fila intocada', async () => {
    const { consumer, repository, taskEvents } = createConsumer(makeRaw(), { queueEnabled: true, deployLocked: false })

    await runTry(consumer)

    expect(repository.holdIntegrationForTask).not.toHaveBeenCalled()
    expect(taskEvents.record.mock.calls.some(call => call[1] === 'TASK_INTEGRATION_HELD')).toBe(false)
    expect(repository.withIntegrationLease).toHaveBeenCalledTimes(1)
    expect(integrateMock).toHaveBeenCalledTimes(1)
  })

  it('layout standalone → chave de lease do repo (resolvida), mesma regra de held por lock', async () => {
    const { consumer, repository } = createConsumer(makeRaw({ projectLayout: 'standalone', gitRemote: 'origin' }), { queueEnabled: true, deployLocked: false })
    await runTry(consumer)
    expect(repository.withIntegrationLease.mock.calls[0][0]).toBe('repo:/repo')
  })
})

describe('C2 — flag desligada/ausente = legado sem efeito colateral', () => {
  it('flag off: nenhuma consulta de lock, nenhuma linha na fila, nenhum evento HELD', async () => {
    const { consumer, repository, taskEvents } = createConsumer(makeRaw(), { queueEnabled: false, deployLocked: true })

    await runTry(consumer)

    expect(repository.isDeployLocked).not.toHaveBeenCalled()
    expect(repository.holdIntegrationForTask).not.toHaveBeenCalled()
    expect(taskEvents.record.mock.calls.some(call => call[1] === 'TASK_INTEGRATION_HELD')).toBe(false)
    // o fluxo de integração em si permanece o do dia (sob lease do projeto)
    expect(integrateMock).toHaveBeenCalledTimes(1)
  })

  it('erro ao ler o lock = não-held (fallback seguro): integração histórica assume', async () => {
    const { consumer, repository } = createConsumer(makeRaw(), { queueEnabled: true, deployLocked: 'error' })

    await runTry(consumer)

    expect(repository.holdIntegrationForTask).not.toHaveBeenCalled()
    expect(integrateMock).toHaveBeenCalledTimes(1)
  })

  it('falha ao persistir a fila não impede o evento de chat nem derruba o verified', async () => {
    const { consumer, taskEvents } = createConsumer(makeRaw(), {
      queueEnabled: true, deployLocked: true, holdError: new Error('motor_held_integrations indisponível'),
    })

    await expect(runTry(consumer)).resolves.toBeUndefined()

    const evt = taskEvents.record.mock.calls.find(call => call[1] === 'TASK_INTEGRATION_HELD')
    expect(evt, 'evento registrado mesmo com persistência falha').toBeTruthy()
    expect(integrateMock).not.toHaveBeenCalled()
  })
})

/* ──────────────────────────────────────────────────────────────────────────
 * C3/C4 — DeployRepository: transação de aceitação do verified.
 * ────────────────────────────────────────────────────────────────────────── */

interface Captured { order: string[]; inserts: unknown[][] }

function fakeGateConnection(captured: Captured, opts: { locked?: number; factSha?: string | null; taskId?: number }) {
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
      if (s.includes('FROM motor_deploy_lock')) return [[{ locked: opts.locked ?? 0 }], []]
      if (s.startsWith('SELECT id FROM tarefas')) return [[{ id: opts.taskId ?? 42 }], []]
      if (s.startsWith('SELECT integration_commit_sha')) return [[{ integration_commit_sha: opts.factSha ?? null }], []]
      if (s.startsWith('INSERT IGNORE INTO motor_held_integrations')) { captured.order.push('hold'); captured.inserts.push([s, values]) ; return [{ affectedRows: 1 }, []] }
      throw new Error(`query não esperada no fake: ${s.slice(0, 80)}`)
    },
  }
  const pool = { async getConnection() { return connection } }
  return pool as never
}

const gateSource = {
  messageId: 'msg-gate', type: 'TEST_RUN_COMPLETED', correlationId: 'c', causationId: '',
  taskId: 'task-1', executionId: 'e1', attempt: 1, payload: {},
} as unknown as QueueMessage

describe('C3 — continueAfterPreDeployGate enfileira na MESMA transação (flag ativa + lock tomado)', () => {
  it('flag ativa & locked=1: INSERT IGNORE antes do commit; aceita o verified', async () => {
    const captured: Captured = { order: [], inserts: [] }
    const repo = new DeployRepository(fakeGateConnection(captured, { locked: 1, factSha: TASK_COMMIT }), '/wt', {
      flagResolver: async (key) => key === DRAIN_INTEGRATION_QUEUE_FLAG,
    })

    const result = await repo.continueAfterPreDeployGate('task-1', 7, gateSource)

    expect(result).toEqual({ accepted: true })
    expect(captured.order).toContain('hold')
    expect(captured.order.indexOf('hold')).toBeLessThan(captured.order.indexOf('commit'))
    expect(captured.inserts[0]![1]).toEqual([42, null, TASK_COMMIT, BASE, 'b'.repeat(40), 'lock de integração tomado por batch no gate pre_deploy (tarefa task-1)'])
  })

  it('flag desligada → ZERO queries extras (legado byte a byte: outbox + commit, sem lock/fila)', async () => {
    const captured: Captured = { order: [], inserts: [] }
    const repo = new DeployRepository(fakeGateConnection(captured, { locked: 1, factSha: TASK_COMMIT }), '/wt', {
      flagResolver: async () => false,
    })

    const result = await repo.continueAfterPreDeployGate('task-1', 7, gateSource)

    expect(result).toEqual({ accepted: true })
    expect(captured.inserts).toHaveLength(0)
    expect(captured.order).toEqual(['begin', 'outbox', 'commit', 'release'])
  })

  it('flag ativa mas lock livre (locked=0) → nada enfileirado', async () => {
    const captured: Captured = { order: [], inserts: [] }
    const repo = new DeployRepository(fakeGateConnection(captured, { locked: 0, factSha: TASK_COMMIT }), '/wt', {
      flagResolver: async () => true,
    })

    await repo.continueAfterPreDeployGate('task-1', 7, gateSource)
    expect(captured.inserts).toHaveLength(0)
    expect(captured.order).not.toContain('hold')
  })

  it('flag ativa, lock tomado e sha de integração ausente/inválido → fila não recebe lixo', async () => {
    for (const factSha of [null, '', 'not-a-sha']) {
      const captured: Captured = { order: [], inserts: [] }
      const repo = new DeployRepository(fakeGateConnection(captured, { locked: 1, factSha }), '/wt', {
        flagResolver: async () => true,
      })
      await repo.continueAfterPreDeployGate('task-1', 7, gateSource)
      expect(captured.inserts, `sha ${JSON.stringify(factSha)}`).toHaveLength(0)
    }
  })
})

describe('C4 — truncamento de motivo por BYTES (regra 2026-12-07)', () => {
  it('motivo multibyte acima do teto é cortado em fronteira UTF-8 válida com ≤4000 bytes', async () => {
    const captured: Captured = { order: [], inserts: [] }
    const connection = { async query(sql: string, values?: unknown[]) { captured.inserts.push([sql, values]); return [{ affectedRows: 1 }, []] } }
    const repo = new DeployRepository({} as never, '/wt')
    const motivo = 'çãé😀'.repeat(2_000) // >4000 bytes em UTF-8

    await repo.holdIntegration(connection as never, {
      tarefaId: 1, integracaoCommit: TASK_COMMIT, branchAlvo: BASE, baseCommitEsperada: 'b'.repeat(40), motivo,
    })

    const stored = String(captured.inserts[0]![1]![5])
    expect(Buffer.byteLength(stored, 'utf8')).toBeLessThanOrEqual(4_000)
    expect(Buffer.from(stored, 'utf8').toString('utf8')).toBe(stored) // sem surrogate partido
    expect(stored.length).toBeLessThan(motivo.length)
  })
})
