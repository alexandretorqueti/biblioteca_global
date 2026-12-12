// @vitest-environment node
// Regressão do incidente da subtarefa 2134 (task-p16-1269, 2026-12-12):
// paredes de orçamento (compactação, stop=length, timeout do Gateway) não
// podem consumir a cadeia de modelos — a retomada é na MESMA sessão.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

const COMPACTION_WARNING = '⚠️ Auto-compaction could not recover this turn. I kept this conversation mapped to the current session.'

describe('WorkerLauncher — retomada por parede de orçamento (subtarefa 2134)', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>
  let mockContext: PrimitiveContext
  let onModelFailure: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js')
    onModelFailure = vi.fn().mockResolvedValue(undefined)

    // createSession "real": publica sessão reutilizável no contexto.
    let seq = 0
    mocks.createSession.handler.mockImplementation(async (ctx: PrimitiveContext) => {
      seq++
      ctx.sessionId = `runtime-${seq}`
      ctx.sessionKey = `dev-key-${seq}`
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.parseReply.handler.mockImplementation(async (_ctx, params: { response: string }) => ({
      success: true,
      data: { hasDoneMarker: /::DONE::/.test(params.response ?? ''), response: params.response },
    }))
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true, data: { passed: true } })

    mockContext = {
      taskId: 'task-p16-1269',
      subtaskId: 2134,
      executionId: 'exec-2134',
      generation: 1,
      projectSlug: 'test-project',
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      branchName: 'motor-v3/task/2134/a1',
      agentId: 'test-agent',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as PrimitiveContext
  })

  function buildLauncher(overrides: Record<string, unknown> = {}) {
    return new WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 1000,
      sandboxRoot: '/tmp/sandbox',
      handoffSessionOnTimeout: true,
      ...overrides,
    })
  }

  it('compactação não recuperada: continua na MESMA sessão sem promover modelo', async () => {
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({ success: true, data: { response: COMPACTION_WARNING } })
      .mockResolvedValueOnce({ success: true, data: { response: 'Validações concluídas. ::DONE::' } })

    const result = await buildLauncher().executeTask(mockContext, 'Criar suíte E2E', ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(true)
    expect(result.model).toBe('m-a') // sem promoção de modelo
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1) // mesma sessão
    const continuation = mocks.sendMessage.handler.mock.calls[1][1] as { message: string }
    expect(continuation.message).toContain('parede de contexto')
    expect(continuation.message).toContain('::DONE::')
    expect(onModelFailure).not.toHaveBeenCalled() // não é falha do modelo
  })

  it('stop=length exposto pelo Console: continuação na mesma sessão (caso 3330)', async () => {
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({
        success: true,
        data: { response: 'Agora tenho o mapa completo. Vou escrever a suíte funcional E2E da subtarefa 7:', finishReason: 'length' },
      })
      .mockResolvedValueOnce({ success: true, data: { response: 'Suíte escrita em 4 arquivos. ::DONE::' } })

    const result = await buildLauncher().executeTask(mockContext, 'Criar suíte E2E', ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(true)
    expect(result.model).toBe('m-a')
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    expect((mocks.sendMessage.handler.mock.calls[1][1] as { message: string }).message).toContain('limite de tokens de saída')
  })

  it('timeout de run no erro do wait: transfere ao reconciliador sem queimar modelo (caso 3331)', async () => {
    mocks.waitForCompletion.handler.mockResolvedValueOnce({
      success: false,
      error: 'Run falhou: Request timed out after 3600s',
    })

    const result = await buildLauncher().executeTask(mockContext, 'Criar suíte E2E', ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(false)
    expect(result.sessionHandedOff).toBe(true)
    expect(onModelFailure).not.toHaveBeenCalled()
    expect(mockContext.generation).toBe(1) // não avançou a cadeia
  })

  it('excedido o orçamento de retomadas, a tentativa volta a consumir a cadeia', async () => {
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: COMPACTION_WARNING } })

    const result = await buildLauncher({ maxAttempts: 2, maxBudgetRecoveries: 1 })
      .executeTask(mockContext, 'Criar suíte E2E', ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(false)
    // 1 retomada de orçamento em m-a + consumo de tentativa → promotou para m-b
    expect(result.model).toBe('m-b')
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(2)
    const budgetFailures = (result.failures ?? []).filter(f => f.error.includes('Parede de orçamento'))
    expect(budgetFailures.length).toBeGreaterThanOrEqual(1)
  })
})
