// @vitest-environment node
// Regra Alexandre 2026-12-22: "como um processo pode ser interrompido por
// timeout se dá para verificar na sessão se o agente está trabalhando, ou se
// foi interrompido? No primeiro caso esperamos, no segundo pedimos para
// continuar." Timeout vira SINAL com sonda de vivacidade, nunca veredito cego.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { waitForCompletion } from '../src/primitives/session.js'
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

const TIMEOUT_MSG = 'Timeout aguardando conclusão do run'

describe('waitForCompletion — sonda de vivacidade no deadline', () => {
  function ctxWith(status: () => Promise<Record<string, unknown>>): PrimitiveContext {
    return {
      consoleApi: { getSessionStatus: status },
      sessionId: 'sess-1',
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as PrimitiveContext
  }

  it('deadline com agente trabalhando → sessionActive, prefixo do erro preservado', async () => {
    const context = ctxWith(async () => ({
      isComplete: false,
      laneBusy: true,
      activity: { repeatedToolCalls: 1 },
    }))
    const result = await waitForCompletion.handler(context, { timeoutMs: 30, pollIntervalMs: 10 })
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/^Timeout aguardando conclusão do run/)
    expect(result.data?.sessionActive).toBe(true)
    expect(result.data?.sessionInterrupted).toBeUndefined()
  })

  it('deadline sem run ativo e sem resposta → sessionInterrupted', async () => {
    const context = ctxWith(async () => ({ isComplete: false }))
    const result = await waitForCompletion.handler(context, { timeoutMs: 30, pollIntervalMs: 10 })
    expect(result.success).toBe(false)
    expect(result.data?.sessionInterrupted).toBe(true)
    expect(result.data?.sessionActive).toBeUndefined()
    expect(result.error).toMatch(/^Timeout aguardando conclusão do run/)
  })

  it('sessão concluída entre o último poll e a sonda final → resgate com sucesso', async () => {
    let calls = 0
    const context = ctxWith(async () => {
      calls++
      if (calls <= 2) return { isComplete: false }
      return { isComplete: true, lastResponse: 'Feito. ::DONE::' }
    })
    const result = await waitForCompletion.handler(context, { timeoutMs: 30, pollIntervalMs: 10 })
    // ou o loop viu a conclusão, ou a sonda final resgatou — nunca falha cega
    expect(result.success).toBe(true)
    expect(result.data?.response).toBe('Feito. ::DONE::')
  })

  it('progresso novo no fingerprint da atividade conta como vivacidade (sem laneBusy)', async () => {
    let calls = 0
    const context = ctxWith(async () => {
      calls++
      return {
        isComplete: false,
        activity: { fingerprint: `tool-${calls}`, repeatedToolCalls: 1 },
      }
    })
    const result = await waitForCompletion.handler(context, { timeoutMs: 30, pollIntervalMs: 10 })
    expect(result.success).toBe(false)
    expect(result.data?.sessionActive).toBe(true)
  })
})

describe('WorkerLauncher — espera estendida / continuação em vez de matar (regra 2026-12-22)', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>
  let mockContext: PrimitiveContext
  let onModelFailure: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js')
    // clearAllMocks NÃO limpa filas mockResolvedValueOnce — reset explícito
    // para cada teste começar com a própria cadeia exatamente.
    mocks.waitForCompletion.handler.mockReset()
    onModelFailure = vi.fn().mockResolvedValue(undefined)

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
      taskId: 'task-p2-liveness',
      subtaskId: 2900,
      executionId: 'exec-liveness',
      generation: 1,
      projectSlug: 'test-project',
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      branchName: 'motor-v3/task/2900/a1',
      agentId: 'test-agent',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as PrimitiveContext
  })

  function buildLauncher(overrides: Record<string, unknown> = {}) {
    return new WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 1000,
      globalTimeoutMs: 60_000,
      sandboxRoot: '/tmp/sandbox',
      handoffSessionOnTimeout: true,
      ...overrides,
    })
  }

  it('timeout com agente trabalhando → espera mais na MESMA sessão e conclui sem promover modelo', async () => {
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({
        success: false,
        error: `${TIMEOUT_MSG} (sessão ativa: agente trabalhando)`,
        data: { sessionActive: true },
      })
      .mockResolvedValueOnce({ success: true, data: { response: 'Entregue. ::DONE::' } })

    const result = await buildLauncher().executeTask(mockContext, 'Implementar X', ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(true)
    expect(result.model).toBe('m-a') // sem promoção de modelo
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1) // mesma sessão
    expect(onModelFailure).not.toHaveBeenCalled() // trava de vivacidade
    expect(mocks.waitForCompletion.handler).toHaveBeenCalledTimes(2) // espera estendida
  })

  it('timeout com sessão interrompida → pede continuação na MESMA sessão sem consumir tentativa', async () => {
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({
        success: false,
        error: `${TIMEOUT_MSG} (sessão interrompida: sem run ativo, sem resposta)`,
        data: { sessionInterrupted: true },
      })
      .mockResolvedValueOnce({ success: true, data: { response: 'Continuei e concluí. ::DONE::' } })

    const result = await buildLauncher().executeTask(mockContext, 'Implementar X', ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(true)
    expect(result.model).toBe('m-a')
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    expect(onModelFailure).not.toHaveBeenCalled()
    // continuação enviada na mesma sessão (prompt inicial + nudge)
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(2)
  })

  it('extensões esgotadas → não espera infinito: cai no handoff com o mesmo prefixo de erro', async () => {
    mocks.waitForCompletion.handler.mockResolvedValue({
      success: false,
      error: `${TIMEOUT_MSG} (sessão ativa: agente trabalhando)`,
      data: { sessionActive: true },
    })

    const result = await buildLauncher({ maxLivenessExtensions: 1 })
      .executeTask(mockContext, 'Implementar X', ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(false)
    expect(result.sessionHandedOff).toBe(true) // reconciliador continua esperando
    expect(onModelFailure).not.toHaveBeenCalled()
    // 1 espera inicial + 1 extensão (teto), nada além
    expect(mocks.waitForCompletion.handler).toHaveBeenCalledTimes(2)
  })

  // Bloqueio 5374 (subtarefa 2370 / tarefa cockpit-v2-migracao-1): timeout do
  // teto GLOBAL é parede física — a sessão preserva contexto/worktree. Com
  // handoffSessionOnTimeout ativo ela vai ao reconciliador; sem ele mantém o
  // comportamento histórico (esgotamento cego da cadeia).
  it('timeout global com sessão viva e handoff ativo → devolve ao reconciliador em vez de esgotar a cadeia', async () => {
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.createSession.handler.mockImplementation(async (ctx: PrimitiveContext) => {
      ctx.sessionId = 'runtime-global-timeout'
      ctx.sessionKey = 'dev-key-global-timeout'
      return { success: true }
    })
    const contextWithSession = { ...mockContext, sessionId: 'runtime-global-timeout' } as unknown as PrimitiveContext

    const result = await buildLauncher({ globalTimeoutMs: -1 })
      .executeTask(contextWithSession, 'Implementar X', ['m-a'], onModelFailure)

    expect(result.success).toBe(false)
    expect(result.sessionHandedOff).toBe(true)
    expect(result.error).toMatch(/^Timeout global do worker atingido/)
    // não esgota nem promove modelo: nenhuma espera foi aberta, nenhum cooldown.
    expect(mocks.waitForCompletion.handler).not.toHaveBeenCalled()
    expect(onModelFailure).not.toHaveBeenCalled()
  })

  it('timeout global sem handoff configurado mantém o comportamento histórico (esgotamento)', async () => {
    const result = await buildLauncher({ globalTimeoutMs: -1, handoffSessionOnTimeout: false })
      .executeTask(mockContext, 'Implementar X', ['m-a'], onModelFailure)

    expect(result.success).toBe(false)
    expect(result.sessionHandedOff).toBeUndefined()
    expect(result.error).toMatch(/^Esgotado número máximo de tentativas.*Timeout global do worker atingido/)
  })
})
