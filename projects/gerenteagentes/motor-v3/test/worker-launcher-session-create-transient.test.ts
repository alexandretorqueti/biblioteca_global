// @vitest-environment node
// Regressão do incidente task-p2-1281/2159 (bloqueio 5308, 2026-12-14):
// `Console HTTP 503: {"code":"UNAVAILABLE","message":"Gateway connection
// closed"}` no create_session queimou as 2 tentativas da subtarefa DEV e
// promoveu modelo por falha de INFRAESTRUTURA no link console↔gateway — não
// é capacidade do modelo. O WorkerLauncher deve reconhecer o sinal transitório
// da primitiva (`data.transient`, backoff interno esgotado) ou da mensagem
// (`isTransientConsoleError`, fonte única) para ESTORNAR a tentativa e devolver
// `transientCreateFailure` ao consumidor (adiamento), NUNCA queimando
// tentativa, publicando cooldown ou promovendo modelo pela cadeia.
// Espelha a estrutura de test/worker-launcher-budget-recovery.test.ts.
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

// Mensagem exata do bloqueio 5308 (com o prefixo que a primitiva aplica).
const TRANSIENT_503 =
  'Erro ao criar sessão: Console HTTP 503: {"code":"UNAVAILABLE","message":"Gateway connection closed"}'
// Sinal transitório sem data.transient — caminho do fallback por mensagem.
const TRANSIENT_ECONN = 'Erro ao criar sessão: fetch failed: ECONNREFUSED 127.0.0.1:18789'
// 4xx NÃO é transitório — burn histórico (tentativa + cadeia).
const FATAL_400 = 'Erro ao criar sessão: Console HTTP 400: payload inválido (modelo indisponível para este agente)'

describe('WorkerLauncher — falha transitória na criação de sessão DEV (task-p2-1283)', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>
  let mockContext: PrimitiveContext
  let onModelFailure: ReturnType<typeof vi.fn>
  let handleFailure: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js')
    onModelFailure = vi.fn().mockResolvedValue(undefined)
    handleFailure = vi.fn().mockResolvedValue(undefined)
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Feito. ::DONE::' } })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true, response: 'Feito. ::DONE::' } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true, data: { passed: true } })

    mockContext = {
      taskId: 'task-p2-1281',
      subtaskId: 2159,
      executionId: 'exec-2159',
      generation: 1,
      projectSlug: 'test-project',
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      branchName: 'motor-v3/task/2159/a1',
      agentId: 'test-agent',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as PrimitiveContext
  })

  function buildLauncher(overrides: Record<string, unknown> = {}) {
    const launcher = new WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 1000,
      sandboxRoot: '/tmp/sandbox',
      handoffSessionOnTimeout: true,
      governedFailureHandler: { handleFailure },
      ...overrides,
    })
    return launcher
  }

  it('503 transitório esgotado pela primitiva: estorna tentativa, não queima cadeia, não promove modelo', async () => {
    mocks.createSession.handler.mockResolvedValueOnce({
      success: false,
      error: TRANSIENT_503,
      data: { transient: true, createAttempts: 4 },
    })

    const launcher = buildLauncher()
    const recordSpy = vi.spyOn(launcher as unknown as { recordModelFailure: (...a: unknown[]) => unknown }, 'recordModelFailure')
      .mockImplementation(async () => undefined)

    const result = await launcher.executeTask(mockContext, 'Implementar suíte', ['m-a', 'm-b', 'm-c'], onModelFailure)

    // Flag aditiva presente com o erro e a contagem da primitiva
    expect(result.success).toBe(false)
    expect(result.transientCreateFailure).toBeDefined()
    expect(result.transientCreateFailure?.error).toContain('503')
    expect(result.transientCreateFailure?.createAttempts).toBe(4)

    // Tentativa ESTORNADA: nada consumido (o adiamento é do consumidor)
    expect(result.attempts).toBe(0)

    // Sem falha de modelo: nenhum cooldown, nenhum registro, nenhuma promoção
    expect(recordSpy).not.toHaveBeenCalled()
    expect(onModelFailure).not.toHaveBeenCalled()
    expect(mockContext.generation).toBe(1) // cadeia não avançou
    expect(result.model).toBe('m-a') // candidato original, não promovido

    // Sai imediatamente: sem re-loop, sem sendMessage, sem roteamento de esgotamento
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage.handler).not.toHaveBeenCalled()
    expect(handleFailure).not.toHaveBeenCalled()
    expect(result.failures).toBeUndefined()
  })

  it('sinal transitório apenas na mensagem (sem data.transient): mesma tolerância via isTransientConsoleError', async () => {
    mocks.createSession.handler.mockResolvedValueOnce({
      success: false,
      error: TRANSIENT_ECONN,
    })

    const launcher = buildLauncher()
    const recordSpy = vi.spyOn(launcher as unknown as { recordModelFailure: (...a: unknown[]) => unknown }, 'recordModelFailure')
      .mockImplementation(async () => undefined)

    const result = await launcher.executeTask(mockContext, 'Implementar suíte', ['m-a', 'm-b'], onModelFailure)

    expect(result.transientCreateFailure?.error).toContain('ECONNREFUSED')
    expect(result.transientCreateFailure?.createAttempts).toBeUndefined()
    expect(result.attempts).toBe(0)
    expect(recordSpy).not.toHaveBeenCalled()
    expect(onModelFailure).not.toHaveBeenCalled()
    expect(mockContext.generation).toBe(1)
  })

  it('4xx na criação mantém o comportamento histórico: burn, falha registrada, próximo candidato da cadeia', async () => {
    mocks.createSession.handler.mockImplementation(async (ctx: PrimitiveContext) => {
      // registra o modelo de cada chamada de criação para provar o avanço na cadeia
      ;(ctx as PrimitiveContext & { createCalls?: string[] }).createCalls ??= []
      ;(ctx as PrimitiveContext & { createCalls?: string[] }).createCalls!.push(String(ctx.model))
      return { success: false, error: FATAL_400 }
    })

    const launcher = buildLauncher({ maxAttempts: 2 })
    const recordSpy = vi.spyOn(launcher as unknown as { recordModelFailure: (...a: unknown[]) => unknown }, 'recordModelFailure')

    const result = await launcher.executeTask(mockContext, 'Implementar suíte', ['m-a', 'm-b'], onModelFailure)

    // Comportamento atual exato: nenhuma flag transitória, tentativas queimadas
    expect(result.success).toBe(false)
    expect(result.transientCreateFailure).toBeUndefined()
    expect(result.attempts).toBe(2)

    // failures + cooldown + generation avançaram a cada volta (histórico)
    const failures = result.failures ?? []
    expect(failures).toHaveLength(2)
    expect(failures.every((f) => f.error.includes('400'))).toBe(true)
    expect(recordSpy).toHaveBeenCalledTimes(2)
    // "modelo indisponível" casa com o gate de cooldown → onModelFailure chamado
    expect(onModelFailure).toHaveBeenCalledTimes(2)
    expect(onModelFailure.mock.calls[0][0]).toBe('m-a')
    expect(onModelFailure.mock.calls[1][0]).toBe('m-b')
    expect(mockContext.generation).toBe(3) // dois increments (burn normal)

    // Próxima tentativa usou o próximo candidato da cadeia
    const calls = (mockContext as PrimitiveContext & { createCalls?: string[] }).createCalls
    expect(calls).toEqual(['m-a', 'm-b'])
  })
})
