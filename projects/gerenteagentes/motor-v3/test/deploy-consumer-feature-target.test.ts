// @vitest-environment node
/**
 * GF5 (parte c) — `DeployConsumer.tryIntegrateOnVerified` com alvo na feat.
 *
 * Provas assertivas (espião/injeção, sem git real):
 * - tarefa COM `funcionalidade_id`: o lease usado é
 *   `project:<pslug>:integration:<slug>`, `ensureFeatureBranch` roda DENTRO do
 *   lease e ANTES do merge (base_branch da entidade), e `integrateCommitIntoBase`
 *   recebe `targetBranch='feat/<slug>'`; sucesso marca integração com o SHA do
 *   ALVO e publica `TASK_INTEGRATED_TO_BASE` com targetBranch/funcionalidadeId;
 * - tarefa SEM vínculo: a integração na base roda sob o lease de integração do
 *   projeto (`project::integration`, task-p2-1272/2117 — serializa com
 *   provisão/lote) e a chamada de `integrateCommitIntoBase` não carrega
 *   targetBranch; com a fila de held desligada, nenhum outro efeito colateral;
 * - conflito no alvo: roteamento `integration_conflict`/`DEPLOY_FAILED` com os
 *   dados do alvo, sem marcar integração;
 * - `lease_indisponivel`: nunca lança para o chamador (lote legado assume);
 * - o consumidor não move branch nenhum por conta própria (nunca executa
 *   `git branch`/`update-ref` fora do mecanismo delegado).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

type GitResult = { ok: boolean; stdout?: string }
let calls: string[][] = []
let seq: string[] = []
let gitHandler: (args: string[]) => GitResult = () => ({ ok: true, stdout: '' })

vi.mock('node:child_process', () => ({
  execFile: vi.fn((command: string, args: string[], _options: unknown, callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
    calls.push([command, ...args])
    if (command !== 'git') return callback(null, { stdout: '', stderr: '' })
    const result = gitHandler(args)
    if (result.ok) return callback(null, { stdout: result.stdout ?? '', stderr: '' })
    return callback(new Error(`git ${args.join(' ')}: ${result.stdout ?? 'falhou'}`), { stdout: result.stdout ?? '', stderr: '' })
  }),
}))

const ensureMock = vi.fn(async () => {
  seq.push('ensure')
  return { branch: 'feat/login-sso', sha: 'e'.repeat(40), created: true }
})
vi.mock('../src/features/feature-branch.js', () => ({
  ensureFeatureBranch: (input: unknown) => ensureMock(input),
}))

const integrateMock = vi.fn()
vi.mock('../src/deploy/IntegrateOnVerify.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  integrateCommitIntoBase: (opts: unknown) => { seq.push('integrate'); return integrateMock(opts) },
}))

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import type { QueueMessage } from '../src/queue/index.js'

const BASE = 'base-desenvolvimento'
const TASK_COMMIT = 'c'.repeat(40)
const TARGET_SHA = 'd'.repeat(40)
const BASE_SHA = 'a'.repeat(40)

function baseGitHandler(): Record<string, GitResult> {
  return {
    'rev-parse --show-toplevel': { ok: true, stdout: '/repo\n' },
    'symbolic-ref -q HEAD': { ok: true, stdout: 'refs/heads/int-branch\n' },
    'rev-parse HEAD': { ok: true, stdout: `${TASK_COMMIT}\n` },
  }
}

function makeRaw(withFeature: boolean) {
  return {
    taskId: 'task-1', databaseTaskId: 42, projectId: 1,
    repoPath: '/repo', projectLayout: 'monorepo' as const,
    repoPathHost: null, gitRemote: null,
    deployKind: 'blue-green-api' as const, deployScript: null,
    baseBranch: BASE, buildCommand: 'npm run build', testCommand: 'npm test',
    ...(withFeature
      ? { funcionalidadeId: 7, projectSlug: 'meu-projeto', funcionalidadeSlug: 'login-sso', funcionalidadeBaseBranch: 'base-entidade' }
      : { funcionalidadeId: null, projectSlug: null, funcionalidadeSlug: null, funcionalidadeBaseBranch: null }),
  }
}

const message = {
  messageId: 'msg-1', type: 'TEST_RUN_COMPLETED', correlationId: 'corr-1',
  causationId: 'cause-1', taskId: 'task-1', executionId: 'exec-1', attempt: 1,
  payload: { status: 'passed' },
} as unknown as QueueMessage

interface Harness {
  consumer: DeployConsumer
  leaseKeys: string[]
  taskEvents: { record: ReturnType<typeof vi.fn> }
  failureHandler: { handleFailure: ReturnType<typeof vi.fn> }
  repository: {
    isIntegrateOnVerifyEnabled: ReturnType<typeof vi.fn>
    getEligibleTask: ReturnType<typeof vi.fn>
    withIntegration: ReturnType<typeof vi.fn>
    withIntegrationLease: ReturnType<typeof vi.fn>
    markTaskIntegrated: ReturnType<typeof vi.fn>
  }
}

function createHarness(withFeature: boolean, leaseImpl?: (key: string, fn: () => Promise<unknown>) => Promise<unknown>): Harness {
  const leaseKeys: string[] = []
  const raw = makeRaw(withFeature)
  const repository = {
    isIntegrateOnVerifyEnabled: vi.fn(async () => true),
    isIntegrationQueueEnabled: vi.fn(async () => false),
    isDeployLocked: vi.fn(async () => false),
    holdIntegrationForTask: vi.fn(async () => undefined),
    getEligibleTask: vi.fn(async () => raw),
    withIntegration: vi.fn((context: object) => ({
      ...context, integrationCommit: '',
      integrationPath: '/repo/.int', integrationBranch: 'int-branch',
    })),
    withIntegrationLease: vi.fn(leaseImpl ?? (async (key: string, fn: () => Promise<unknown>) => {
      leaseKeys.push(key)
      seq.push('lease')
      try { return await fn() } finally { seq.push('lease-release') }
    })),
    markTaskIntegrated: vi.fn(async () => { seq.push('mark') }),
  }
  const taskEvents = { record: vi.fn(async () => undefined) }
  const failureHandler = { handleFailure: vi.fn(async () => undefined) }
  const consumer = new DeployConsumer(
    repository as never, {} as never, {} as never,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    failureHandler, undefined, undefined, taskEvents as never,
  )
  return { consumer, leaseKeys, taskEvents, failureHandler, repository }
}

const runTry = (consumer: DeployConsumer) =>
  (consumer as unknown as { tryIntegrateOnVerified(message: QueueMessage): Promise<void> }).tryIntegrateOnVerified(message)

beforeEach(() => {
  calls = []
  seq = []
  gitHandler = () => ({ ok: true, stdout: '' })
  ensureMock.mockClear()
  integrateMock.mockReset()
})

describe('GF5 — tryIntegrateOnVerified com vínculo de funcionalidade', () => {
  it('usa o lease escopado, garante a feat antes do merge e integra em feat/<slug>', async () => {
    gitHandler = args => baseGitHandler()[args.join(' ')] ?? { ok: true, stdout: '' }
    integrateMock.mockResolvedValue({
      ok: true, alreadyContained: false, targetCommit: TARGET_SHA, baseCommit: BASE_SHA,
    })
    const h = createHarness(true)

    await runTry(h.consumer)

    // chave do lease escopado por funcionalidade
    expect(h.leaseKeys).toEqual(['project:meu-projeto:integration:login-sso'])
    // ensureFeatureBranch dentro do lease e ANTES do merge, com a base_branch da entidade
    expect(ensureMock).toHaveBeenCalledTimes(1)
    expect(ensureMock).toHaveBeenCalledWith({
      repoPath: '/repo', repoPathHost: null, projectLayout: 'monorepo',
      baseBranch: 'base-entidade', slug: 'login-sso',
    })
    expect(seq).toEqual(['lease', 'ensure', 'integrate', 'mark', 'lease-release'])
    // alvo do merge = feat/<slug>; base nunca é nomeada como alvo
    const integrateArgs = integrateMock.mock.calls[0][0] as Record<string, unknown>
    expect(integrateArgs.targetBranch).toBe('feat/login-sso')
    expect(integrateArgs.integrationCommit).toBe(TASK_COMMIT)
    // sucesso: SHA resultante do ALVO marcado (não o da base) + evento legível pelo Mapa
    expect(h.repository.markTaskIntegrated).toHaveBeenCalledWith(42, TARGET_SHA)
    const evt = h.taskEvents.record.mock.calls.find(call => call[1] === 'TASK_INTEGRATED_TO_BASE')
    expect(evt).toBeTruthy()
    expect(evt![3]).toMatchObject({
      commit: TARGET_SHA, targetBranch: 'feat/login-sso', funcionalidadeId: 7, baseBranch: BASE,
    })
    // o consumidor não move refs por conta própria (mover branch é só da GF4)
    expect(calls.some(c => c[1] === 'branch' || c[1] === 'update-ref')).toBe(false)
  })

  it('conflito no alvo: integration_conflict/DEPLOY_FAILED com dados do alvo, sem marcar integração', async () => {
    gitHandler = args => baseGitHandler()[args.join(' ')] ?? { ok: true, stdout: '' }
    integrateMock.mockResolvedValue({
      ok: false, isMergeConflict: true, conflicts: ['a.txt'],
      targetBranch: 'feat/login-sso', targetCommit: TARGET_SHA, baseCommit: TARGET_SHA,
      mergeBaseCommit: 'f'.repeat(40), error: 'Conflito de merge ao integrar ccc em feat/login-sso: a.txt',
    })
    const h = createHarness(true)

    await runTry(h.consumer)

    const evt = h.taskEvents.record.mock.calls.find(call => call[1] === 'TASK_INTEGRATION_CONFLICT')
    expect(evt![3]).toMatchObject({
      conflicts: ['a.txt'], baseCommit: TARGET_SHA, targetBranch: 'feat/login-sso', funcionalidadeId: 7,
    })
    expect(h.failureHandler.handleFailure).toHaveBeenCalledWith(
      'integration_conflict',
      expect.objectContaining({ taskId: 'task-1' }),
      expect.objectContaining({ code: 'DEPLOY_FAILED' }),
    )
    expect(h.repository.markTaskIntegrated).not.toHaveBeenCalled()
    // liberação do lease também no conflito
    expect(seq).toContain('lease-release')
  })

  it('falha operacional no alvo: adia (warn), não bloqueia e libera o lease', async () => {
    gitHandler = args => baseGitHandler()[args.join(' ')] ?? { ok: true, stdout: '' }
    integrateMock.mockResolvedValue({ ok: false, isMergeConflict: false, targetBranch: 'feat/login-sso', error: 'push non-fast-forward' })
    const h = createHarness(true)

    await runTry(h.consumer)

    expect(h.failureHandler.handleFailure).not.toHaveBeenCalled()
    expect(h.repository.markTaskIntegrated).not.toHaveBeenCalled()
    expect(h.taskEvents.record.mock.calls.some(call => call[1] === 'TASK_INTEGRATED_TO_BASE')).toBe(false)
    expect(seq).toContain('lease-release')
  })

  it('lease indisponível → nada toca o git de merge, nunca lança para o chamador', async () => {
    gitHandler = args => baseGitHandler()[args.join(' ')] ?? { ok: true, stdout: '' }
    const h = createHarness(true, async () => { throw new Error('lease_indisponivel: lease de integração ocupado (k) após 20ms de espera') })

    await expect(runTry(h.consumer)).resolves.toBeUndefined()

    expect(integrateMock).not.toHaveBeenCalled()
    expect(ensureMock).not.toHaveBeenCalled()
    expect(h.repository.markTaskIntegrated).not.toHaveBeenCalled()
  })
})

describe('GF5 — tarefa sem vínculo', () => {
  it('integração na base roda sob o lease do projeto (chave `project::integration`); integrateCommitIntoBase sem targetBranch; payload histórico', async () => {
    gitHandler = args => baseGitHandler()[args.join(' ')] ?? { ok: true, stdout: '' }
    integrateMock.mockResolvedValue({
      ok: true, alreadyContained: false, targetCommit: TARGET_SHA, baseCommit: BASE_SHA,
    })
    const h = createHarness(false)

    await runTry(h.consumer)

    // task-p2-1272/2117: fechamento da lacuna do "lock natural do consumidor
    // único" — a integração base passou a rodar sob o lease de integração do
    // projeto, serializando com provisão/lote. A flag da fila desligada não
    // adiciona nenhum outro efeito colateral (sem lock query, sem fila).
    expect(h.repository.withIntegrationLease).toHaveBeenCalledTimes(1)
    expect(h.leaseKeys).toEqual(['project::integration'])
    expect(h.repository.isDeployLocked).not.toHaveBeenCalled()
    expect(h.repository.holdIntegrationForTask).not.toHaveBeenCalled()
    expect(ensureMock).not.toHaveBeenCalled()
    const integrateArgs = integrateMock.mock.calls[0][0] as Record<string, unknown>
    expect('targetBranch' in integrateArgs).toBe(false)
    expect(integrateArgs.baseBranch).toBe(BASE)
    expect(h.repository.markTaskIntegrated).toHaveBeenCalledWith(42, BASE_SHA)
    const evt = h.taskEvents.record.mock.calls.find(call => call[1] === 'TASK_INTEGRATED_TO_BASE')
    expect(evt![3]).toEqual({ commit: BASE_SHA, alreadyContained: false, baseBranch: BASE })
    expect(seq).toEqual(['lease', 'integrate', 'lease-release', 'mark'])
  })

  it('lease indisponível no caminho base: nada é integrado, verified não lança (lote legado assume)', async () => {
    gitHandler = args => baseGitHandler()[args.join(' ')] ?? { ok: true, stdout: '' }
    const h = createHarness(false, async () => { throw new Error('lease_indisponivel: lease de integração ocupado') })

    await expect(runTry(h.consumer)).resolves.toBeUndefined()

    expect(integrateMock).not.toHaveBeenCalled()
    expect(h.repository.markTaskIntegrated).not.toHaveBeenCalled()
  })
})
