// @vitest-environment node
// ---------------------------------------------------------------------------
// Regressão pós-deploy (task-p2-1440 / batch deploy-8cae434d):
// O abort preventivo no WorkerLauncher extraía `abortSession` desanexado
// (`const maybeAbort = context.consoleApi?.abortSession; await maybeAbort(id)`),
// perdendo o binding de `this` em runtime ESM strict. Com WorkerConsoleAdapter
// real (instância de classe que acessa `this.consoleApi`), isso disparava
// TypeError silenciosamente engolido pelo catch ⇒ abortOk sempre false.
// ---------------------------------------------------------------------------
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { WorkerConsoleAdapter } from '../src/execution/WorkerConsoleAdapter.js'

vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

class ClassConsoleApiStub {
  private readonly innerApi: { aborted: boolean }
  readonly abortedIds: string[] = []

  constructor(aborted: boolean) {
    this.innerApi = { aborted }
  }

  async getSessionStatus(_id: string) {
    return { isComplete: false, isFailed: false, laneBusy: true }
  }

  async abortSession(sessionId: string): Promise<{ aborted: boolean }> {
    // Acessa `this` de propósito (mesmo padrão de WorkerConsoleAdapter.abortSession)
    if (!this.innerApi) throw new TypeError("Cannot read properties of undefined (reading 'innerApi')")
    this.abortedIds.push(sessionId)
    return { aborted: this.innerApi.aborted }
  }
}

describe('WorkerLauncher — binding de this em abortSession (regressão pós-deploy 1440)', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>
  let onModelFailure: ReturnType<typeof vi.fn>

  function buildContext(consoleApi: unknown, sessionId = 'rt-binding-prev') {
    return {
      taskId: 'task-1440-binding',
      databaseTaskId: 1440,
      subtaskId: 2672,
      executionId: 'exec-binding',
      generation: 1,
      sessionKind: 'dev',
      projectSlug: 'gerenteagentes',
      repoPath: '/repo',
      worktreePath: '/wt',
      branchName: 'integration',
      agentId: 'dev-agent',
      db: {},
      sessionId,
      consoleApi,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as any
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js') as unknown as Record<string, { handler: ReturnType<typeof vi.fn> }>
    onModelFailure = vi.fn().mockResolvedValue(undefined)

    mocks.createSession.handler.mockImplementation(async (ctx: any) => {
      ctx.sessionId = 'runtime-new-after-abort'
      ctx.sessionKey = 'dev-key-new'
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: '::DONE::' } })
    mocks.parseReply.handler.mockResolvedValue({
      success: true,
      data: { hasDoneMarker: true, response: '::DONE::' },
    })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true, data: { passed: true } })
  })

  async function buildLauncher() {
    const mod = await import('../src/worker-launcher/WorkerLauncher.js') as any
    return new mod.WorkerLauncher({ maxAttempts: 2, timeoutMs: 120_000, sandboxRoot: '/tmp/sandbox' })
  }

  it('(a1) stub de classe usando `this` com aborted===true ⇒ abortOk, cria nova sessão e não retorna sessionHandedOff', async () => {
    const consoleApi = new ClassConsoleApiStub(true)
    const releaseLocalOwnership = vi.fn()
    const launcher = await buildLauncher()
    Object.assign(launcher.config, { releaseLocalOwnership })

    const result = await launcher.executeTask(buildContext(consoleApi), 'Corrigir binding', ['m-escalado'], onModelFailure)

    expect(consoleApi.abortedIds).toEqual(['rt-binding-prev'])
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    expect(result.sessionHandedOff).toBeUndefined()
    expect(releaseLocalOwnership).not.toHaveBeenCalled()
  })

  it('(a2) stub de classe usando `this` com aborted===false ⇒ fallback seguro sessionHandedOff:true sem nova sessão', async () => {
    const consoleApi = new ClassConsoleApiStub(false)
    const releaseLocalOwnership = vi.fn()
    const launcher = await buildLauncher()
    Object.assign(launcher.config, { releaseLocalOwnership })

    const result = await launcher.executeTask(buildContext(consoleApi), 'Corrigir binding', ['m-escalado'], onModelFailure)

    expect(consoleApi.abortedIds).toEqual(['rt-binding-prev'])
    expect(mocks.createSession.handler).not.toHaveBeenCalled()
    expect(result.success).toBe(false)
    expect(result.sessionHandedOff).toBe(true)
    expect(releaseLocalOwnership).toHaveBeenCalledWith('rt-binding-prev')
  })

  it('(b) trava da classe de bug: chamada desanexada de WorkerConsoleAdapter.abortSession é segura (arrow property) e chamada de membro funciona', async () => {
    const innerConsole = {
      abortSession: vi.fn(async () => ({ aborted: true })),
    }
    const adapter = new WorkerConsoleAdapter(innerConsole as any)

    // Chamada de membro ligada ao receptor funciona:
    await expect(adapter.abortSession('rt-ok')).resolves.toEqual({ aborted: true })
    expect(innerConsole.abortSession).toHaveBeenCalledTimes(1)

    // pós-2674: `abortSession` é arrow property — desanexar preserva o binding
    // de `this` e não lança TypeError (a trava real do launcher é o `.call(api)`
    // genérico, coberto por (a1)/(a2) com stub de classe que acessa `this`).
    const detached = adapter.abortSession
    await expect(detached('rt-detached')).resolves.toEqual({ aborted: true })
    expect(innerConsole.abortSession).toHaveBeenCalledTimes(2)
  })
})
