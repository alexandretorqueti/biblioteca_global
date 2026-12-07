// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Mock de node:child_process com roteador de respostas por comando git. O
// promote de bloco (subtarefa 4) é decidido por origem/base × primeiro pai de
// M — cada cenário controla exatamente esses fatos.
interface GitState {
  originRef: string
  localBase: string
  firstParent: string
  workspaceHead: string
  isAncestorOk: boolean
  pushes: Array<{ args: string[]; cwd: unknown }>
  calls: Array<{ command: string; args: string[]; cwd: unknown }>
}
let gitState: GitState

vi.mock('node:child_process', () => {
  const execFile = vi.fn((command: string, args: string[], options: unknown, callback: Function) => {
    const opts = (options ?? {}) as { cwd?: unknown }
    const state = gitState
    state.calls.push({ command, args, cwd: opts.cwd })
    const done = (stdout = '') => callback(null, { stdout, stderr: '' })
    const fail = () => callback(new Error('git fail'), { stdout: '', stderr: '' })
    if (command !== 'git') return done()
    const target = String(args[args.length - 1] ?? '')
    switch (args[0]) {
      case 'rev-parse':
        if (args.includes('--show-toplevel')) return done('/repo\n')
        if (target.endsWith('^1')) return done(state.firstParent)
        if (target === 'HEAD') return done(state.workspaceHead)
        if (target.startsWith('origin/') || target.startsWith('refs/remotes/origin/')) return done(state.originRef)
        if (target === 'base-desenvolvimento') return done(state.localBase)
        return done()
      case 'merge-base':
        return state.isAncestorOk ? done() : fail()
      case 'push':
        state.pushes.push({ args, cwd: opts.cwd })
        return done()
      case 'symbolic-ref':
        return done('base-desenvolvimento\n')
      case 'ls-remote':
        return done('HEAD\n')
      default:
        return done()
    }
  })
  return { default: { execFile }, execFile }
})

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import type { DeployBatch } from '../src/deploy/DeployRepository.js'
import { createQueueMessage } from '../src/queue/index.js'

/**
 * GF11 (subtarefa 4) — `promoteBlockMerge` no `startPreparedBatch` (mock):
 * (1) base inalterada desde o compose → exatamente 1 push de M e 1 chamada de
 *     remote.start (expectedCommit=M); `recordBatchMergeCommit` recebe M;
 * (2) base avançada entre compose e promote → NENHUM push, pedidos voltam a
 *     pending (`deferBatchForDrain`) e dispatch reagendado
 *     (`requeueForDeployRetry`, backoff 30s·2^n, padrão pipeline_not_drained)
 *     com log estruturado `block_promote_stale_base`;
 * (3) M já na base → idempotente (0 push, record/start seguem);
 * (4) roteamento: lote sem vínculo nunca passa pelo caminho de bloco (o
 *     promote legado com segundo merge permanece byte a byte).
 *
 * Critério transversal: o deploy de bloco NUNCA adquire o lease de integração
 * da feat (`withIntegrationLease`) — serialização delegada ao
 * `motor_deploy_lock` + re-checagem de drenagem (decisão documentada em
 * `promoteBlockMerge`).
 */

const MERGE_COMMIT = 'd'.repeat(40)
const FIRST_PARENT = 'f'.repeat(40)
const NEW_BASE = 'a'.repeat(40)

function freshState(overrides: Partial<GitState> = {}): GitState {
  gitState = {
    originRef: FIRST_PARENT,
    localBase: FIRST_PARENT,
    firstParent: FIRST_PARENT,
    workspaceHead: MERGE_COMMIT,
    isAncestorOk: false,
    pushes: [],
    calls: [],
    ...overrides,
  }
  return gitState
}

function makeBatch(overrides: Partial<DeployBatch> = {}): DeployBatch {
  return {
    batchId: 'batch-block-promote',
    repoPath: '/repo',
    baseBranch: 'base-desenvolvimento',
    expectedCommit: MERGE_COMMIT,
    status: 'pending',
    remotePid: null,
    remoteStatusPath: null,
    startedAt: null,
    workspacePath: '/repo/.motor-v3-deploy-batch-block-promote',
    gateJobId: 11,
    funcionalidadeId: 7,
    ...overrides,
  }
}

function makeMessage() {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_DISPATCH_REQUESTED',
    taskId: '1170',
    executionId: 'deploy-block-promote-test',
    payload: { batchId: 'batch-block-promote' },
  })
}

function captureLogger() {
  const entries: Array<Record<string, unknown>> = []
  const logger = { append: async (entry: Record<string, unknown>) => { entries.push(entry) } } as never
  return { logger, entries }
}

function captureConsole() {
  const events: Array<Record<string, unknown>> = []
  const push = (arg: unknown) => {
    if (typeof arg !== 'string') return
    try {
      const parsed = JSON.parse(arg)
      if (parsed && typeof parsed === 'object' && typeof parsed.event === 'string') events.push(parsed)
    } catch { /* log não-JSON: ignora */ }
  }
  const spies = [
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => args.forEach(push)),
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => args.forEach(push)),
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => args.forEach(push)),
  ]
  return {
    events,
    find: (event: string) => events.find(entry => entry.event === event),
    has: (event: string) => events.some(entry => entry.event === event),
    restore: () => spies.forEach(spy => spy.mockRestore()),
  }
}

function makeHarness(batch: DeployBatch) {
  const repository = {
    // Flag ligada + vínculo presente → mesmo predicado do dispatch de bloco.
    blockComposeFeatureSlug: vi.fn().mockResolvedValue('revisao-analista'),
    // Lease de integração da feat (GF5): o deploy de bloco NÃO pode chamá-lo.
    withIntegrationLease: vi.fn(),
    pipelineDrainBlockers: vi.fn().mockResolvedValue([]),
    acquireDeployLock: vi.fn().mockResolvedValue(true),
    releaseDeployLock: vi.fn().mockResolvedValue(undefined),
    waitForActiveExecutionsToComplete: vi.fn().mockResolvedValue({ completed: true, forced: false }),
    deferBatchForDrain: vi.fn().mockResolvedValue(undefined),
    requeueForDeployRetry: vi.fn().mockResolvedValue(undefined),
    recordBatchMergeCommit: vi.fn().mockResolvedValue(undefined),
    markRemoteStarted: vi.fn().mockResolvedValue(undefined),
    completeBatch: vi.fn().mockResolvedValue([]),
    enqueuePendingDispatches: vi.fn().mockResolvedValue(0),
    blockBatchForMergeConflict: vi.fn().mockResolvedValue(undefined),
  }
  const remote = {
    assertReady: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue({ pid: '900', statusPath: '/tmp/status', logPath: '/tmp/log' }),
    startScript: vi.fn(),
    startContainerRebuild: vi.fn(),
  }
  const { logger, entries } = captureLogger()
  const consumer = new DeployConsumer(
    repository as never,
    {} as never,
    remote as never,
    logger,
    undefined,
    '/host/repo',
    'deploy.sh',
  )
  return { consumer, repository, remote, entries, batch, message: makeMessage() }
}

describe('DeployConsumer.startPreparedBatch — promote do bloco (mock)', () => {
  beforeEach(() => { freshState() })

  it('base inalterada: exatamente 1 push de M, 1 remote.start com expectedCommit=M e recordBatchMergeCommit(M)', async () => {
    const state = freshState()
    const harness = makeHarness(makeBatch())
    const console_ = captureConsole()
    try {
      await (harness.consumer as any).startPreparedBatch(harness.batch, harness.message)

      // 1 push, e é o do merge único M a partir do worktree composto (HEAD:M).
      expect(state.pushes).toHaveLength(1)
      expect(state.pushes[0]!.args).toEqual(['push', 'origin', `HEAD:${harness.batch.baseBranch}`])
      expect(state.pushes[0]!.cwd).toBe(harness.batch.workspacePath)

      // O SHA gravado para rollback (§8.2 item 4) é exatamente M.
      expect(harness.repository.recordBatchMergeCommit).toHaveBeenCalledTimes(1)
      expect(harness.repository.recordBatchMergeCommit).toHaveBeenCalledWith(harness.batch.batchId, MERGE_COMMIT)

      // Blue-green como 1 item do bloco: uma única chamada, com expectedCommit=M.
      expect(harness.remote.start).toHaveBeenCalledTimes(1)
      expect(harness.remote.start.mock.calls[0]![0]).toMatchObject({
        batchId: harness.batch.batchId, expectedCommit: MERGE_COMMIT,
      })
      expect(harness.repository.markRemoteStarted).toHaveBeenCalledTimes(1)

      // Nunca segundo merge nem merge de promoção legado: nada de
      // `merge --no-ff --no-commit <M>`; o avanço local é fast-forward puro.
      expect(state.calls.some(call => call.args.join(' ') === `merge --no-ff --no-commit ${MERGE_COMMIT}`)).toBe(false)
      expect(state.calls.some(call => call.args[0] === 'merge' && call.args[1] === '--ff-only' && call.args[2] === MERGE_COMMIT)).toBe(true)

      // Serialização delegada (sem lease de integração da feat).
      expect(harness.repository.withIntegrationLease).not.toHaveBeenCalled()

      // Rodou sob motor_deploy_lock, liberado após o start; sem adiamento.
      expect(harness.repository.acquireDeployLock).toHaveBeenCalledTimes(1)
      expect(harness.repository.releaseDeployLock).toHaveBeenCalledTimes(1)
      expect(harness.repository.deferBatchForDrain).not.toHaveBeenCalled()
      expect(harness.repository.requeueForDeployRetry).not.toHaveBeenCalled()

      // O push só acontece DEPOIS da re-checagem de drenagem sob o lock.
      const drainIdx = harness.repository.pipelineDrainBlockers.mock.invocationCallOrder[0]!
      const pushIdx = state.calls.findIndex(call => call.args[0] === 'push')
      expect(drainIdx).toBeLessThan(state.calls.length)
      expect(pushIdx).toBeGreaterThan(-1)

      // Log estruturado de sucesso do promote de bloco.
      expect(console_.find('block_promote_merged')).toMatchObject({
        batchId: harness.batch.batchId, mergeCommit: MERGE_COMMIT, pushRemote: 'origin', fromWorkspace: true,
      })
    } finally {
      console_.restore()
    }
  })

  it('base avançada entre compose e promote: sem push, pedidos a pending, dispatch reagendado (block_promote_stale_base)', async () => {
    const state = freshState({ originRef: NEW_BASE, isAncestorOk: false })
    const harness = makeHarness(makeBatch())
    const console_ = captureConsole()
    try {
      await (harness.consumer as any).startPreparedBatch(harness.batch, harness.message)

      // NENHUM push — a base avançada não é tocada pelo lote.
      expect(state.pushes).toHaveLength(0)
      expect(harness.repository.recordBatchMergeCommit).not.toHaveBeenCalled()
      expect(harness.remote.start).not.toHaveBeenCalled()
      expect(harness.repository.markRemoteStarted).not.toHaveBeenCalled()

      // Padrão pipeline_not_drained: defer (requests→pending + lock liberado na
      // mesma transação) + requeue com backoff 30s·2^n. Sem release duplo de lock
      // e sem throwing: o lote apenas não deploya neste ciclo.
      expect(harness.repository.deferBatchForDrain).toHaveBeenCalledTimes(1)
      expect(String(harness.repository.deferBatchForDrain.mock.calls[0]![1])).toContain('block_promote_stale_base')
      expect(harness.repository.requeueForDeployRetry).toHaveBeenCalledTimes(1)
      expect(harness.repository.requeueForDeployRetry.mock.calls[0]![1]).toBe('block_promote_stale_base')
      expect(harness.repository.releaseDeployLock).not.toHaveBeenCalled()
      // GF12 (§8.2.1): adiamento por base avançada é falha TRANSITÓRIA — nunca
      // passa por completeBatch(false). Sem revogação de deploy_autorizado e sem
      // bloqueio da funcionalidade (o caminho definitivo vive na transação de
      // completeBatch; batch/funcionalidade ficam intocados neste ciclo).
      expect(harness.repository.completeBatch).not.toHaveBeenCalled()

      // Log estruturado com os dois lados da divergência.
      expect(console_.find('block_promote_stale_base')).toMatchObject({
        batchId: harness.batch.batchId,
        mergeCommit: MERGE_COMMIT,
        expectedFirstParent: FIRST_PARENT,
        remoteBase: NEW_BASE,
      })
      const skipped = harness.entries.find(entry => entry.reasonCode === 'block_promote_stale_base')
      expect(skipped).toBeDefined()
      expect(skipped).toMatchObject({ outcome: 'skipped', primitiveCode: 'promote_block_merge' })
    } finally {
      console_.restore()
    }
  })

  it('M já contido em origin/base (reexecução pós-crash): idempotente — 0 push, record e start seguem', async () => {
    const state = freshState({ originRef: NEW_BASE, isAncestorOk: true })
    const harness = makeHarness(makeBatch())
    const console_ = captureConsole()
    try {
      await (harness.consumer as any).startPreparedBatch(harness.batch, harness.message)
      expect(state.pushes).toHaveLength(0)
      expect(console_.has('block_promote_already_on_base')).toBe(true)
      expect(harness.repository.recordBatchMergeCommit).toHaveBeenCalledWith(harness.batch.batchId, MERGE_COMMIT)
      expect(harness.remote.start).toHaveBeenCalledTimes(1)
      expect(harness.repository.deferBatchForDrain).not.toHaveBeenCalled()
      expect(harness.repository.withIntegrationLease).not.toHaveBeenCalled()
    } finally {
      console_.restore()
    }
  })

  it('lote sem vínculo (funcionalidade_id NULL): promote legado intacto — sem slug, sem caminho de bloco', async () => {
    const state = freshState({ firstParent: '' })
    const harness = makeHarness(makeBatch({ funcionalidadeId: null }))
    try {
      await (harness.consumer as any).startPreparedBatch(harness.batch, harness.message)

      // Nenhum acesso ao resolvedor de bloco; o legado rodou o promote histórico
      // (segundo merge --no-ff --no-commit na base, byte a byte como hoje).
      expect(harness.repository.blockComposeFeatureSlug).not.toHaveBeenCalled()
      expect(state.calls.some(call => call.args.join(' ') === `merge --no-ff --no-commit ${MERGE_COMMIT}`)).toBe(true)
      expect(state.pushes).toHaveLength(1)
      expect(harness.remote.start).toHaveBeenCalledTimes(1)
      expect(harness.repository.withIntegrationLease).not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
    }
  })
})

describe('DeployConsumer.resolveOriginBaseCommit — imune à corrida do FETCH_HEAD (0e989d68)', () => {
  beforeEach(() => { freshState() })

  it('resolve pela ref rastreada por-branch e NUNCA lê FETCH_HEAD (global, sobrescrevível por fetch concorrente)', async () => {
    const state = freshState({ originRef: NEW_BASE })
    const harness = makeHarness(makeBatch())
    const resolved = await (harness.consumer as any).resolveOriginBaseCommit('/repo', 'base-desenvolvimento', 'batch-race')
    expect(resolved).toBe(NEW_BASE)
    expect(state.calls.some(call => call.args.includes('FETCH_HEAD'))).toBe(false)
    expect(state.calls.some(call => call.args.join(' ') === 'rev-parse --verify refs/remotes/origin/base-desenvolvimento')).toBe(true)
  })
})
