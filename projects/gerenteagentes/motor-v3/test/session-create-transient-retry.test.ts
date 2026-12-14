// @vitest-environment node
import { describe, expect, it, vi, afterEach } from 'vitest'
import { createSession } from '../src/primitives/session.js'
import { TRANSIENT_CREATE_RETRY_DELAYS_MS } from '../src/shared/consoleTransientErrors.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

/**
 * Bloqueio 5308 (task-p2-1281/2159, 2026-12-14): a criação da sessão DEV
 * falhou com `Console HTTP 503: {"code":"UNAVAILABLE","message":"Gateway
 * connection closed"}` nas 2 tentativas — falha de infraestrutura no link
 * console↔gateway tratada como falha de capacidade do modelo (queima
 * tentativa + promove cadeia). A primitiva `create_session` agora classifica
 * via `isTransientConsoleError` (fonte única) e re-tenta na MESMA chamada com
 * backoff limitado; esgotadas as re-tentativas, sinaliza `data.transient =
 * true` para o chamador adiar sem burn. Erros não transitórios (ex.: 4xx)
 * mantêm o comportamento histórico: falha imediata na 1ª chamada.
 */
const buildContext = (createSessionFn: (...args: any[]) => unknown): PrimitiveContext & { logger: Record<string, ReturnType<typeof vi.fn>> } => ({
  taskId: 'task-p2-1283',
  subtaskId: 2166,
  executionId: 'exec-1',
  generation: 1,
  projectSlug: 'slug-x',
  repoPath: '/repo',
  worktreePath: '/repo/.worktrees/x',
  branchName: 'motor-v3/task-p2-1283/2166/a1',
  agentId: 'agent-x',
  sessionKind: 'dev',
  db: {},
  consoleApi: { createSession: vi.fn(createSessionFn as any) },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
})

const TRANSIENT_503 = 'Console HTTP 503: {"error":{"code":"UNAVAILABLE","message":"Gateway connection closed"}}'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('create_session — retry transitório interno com backoff', () => {
  it('(a) 503 na 1ª chamada + sucesso na 2ª: success:true, 2 chamadas, sessão preenchida, tentativa única', async () => {
    let calls = 0
    const context = buildContext(async () => {
      calls++
      if (calls === 1) throw new Error(TRANSIENT_503)
      return { sessionId: 'sess-abc' }
    })

    const result = await createSession.handler(context, { transientRetryDelaysMs: [5] })

    expect(result.success).toBe(true)
    expect(result.data?.sessionId).toBe('sess-abc')
    expect(result.data?.sessionKey).toBe('dev-console-default-task-p2-1283-s2166')
    expect(result.data?.transient).toBeUndefined()
    expect(context.consoleApi.createSession).toHaveBeenCalledTimes(2)
    expect(context.sessionId).toBe('sess-abc')
    expect(context.sessionKey).toBe('dev-console-default-task-p2-1283-s2166')
    // cada re-tentativa é logada via context.logger
    expect(context.logger.warn).toHaveBeenCalledTimes(1)
    expect(context.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('transitória'),
      expect.objectContaining({ createAttempts: 1, maxCreateAttempts: 2, delayMs: 5 })
    )
  })

  it('(b) 503 persistente: 4 chamadas com os delays configurados, success:false com data.transient=true', async () => {
    const delays = [30, 60, 90]
    const context = buildContext(async () => {
      throw new Error(TRANSIENT_503)
    })
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

    const result = await createSession.handler(context, { transientRetryDelaysMs: delays })

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/Erro ao criar sessão: Console HTTP 503/)
    expect(result.data?.transient).toBe(true)
    expect(result.data?.createAttempts).toBe(4)
    expect(context.consoleApi.createSession).toHaveBeenCalledTimes(4)
    // backoff respeitou exatamente os delays configurados (1 por re-tentativa)
    const usedDelays = setTimeoutSpy.mock.calls
      .map((call) => call[1])
      .filter((ms) => typeof ms === 'number' && delays.includes(ms))
    expect(usedDelays).toEqual(delays)
    expect(context.logger.warn).toHaveBeenCalledTimes(3)
    expect(context.logger.error).toHaveBeenCalledTimes(1)
  })

  it('(c) erro 4xx (não transitório): 1 chamada apenas, sem retry e sem flag transient', async () => {
    const context = buildContext(async () => {
      throw new Error('Console HTTP 401: Unauthorized')
    })

    const result = await createSession.handler(context, { transientRetryDelaysMs: [5, 5, 5] })

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/Erro ao criar sessão: Console HTTP 401/)
    expect(result.data).toBeUndefined()
    expect(context.consoleApi.createSession).toHaveBeenCalledTimes(1)
    expect(context.logger.warn).not.toHaveBeenCalled()
  })

  it('backoff padrão exportado: 3 re-tentativas (15s/30s/60s) → 4 chamadas no total', () => {
    expect([...TRANSIENT_CREATE_RETRY_DELAYS_MS]).toEqual([15_000, 30_000, 60_000])
  })

  it('maxAttempts deriva do array de delays: 1 delay → 2 chamadas', async () => {
    const context = buildContext(async () => {
      throw new Error('fetch failed: ECONNREFUSED 127.0.0.1')
    })

    const result = await createSession.handler(context, { transientRetryDelaysMs: [1] })

    expect(result.success).toBe(false)
    expect(result.data?.transient).toBe(true)
    expect(result.data?.createAttempts).toBe(2)
    expect(context.consoleApi.createSession).toHaveBeenCalledTimes(2)
  })

  it('falhas de validação interna (sem subtaskId) não consomem o retry: 1 chamada, sem flag', async () => {
    const context = buildContext(async () => ({ sessionId: 'na' }))
    context.subtaskId = undefined

    const result = await createSession.handler(context, { transientRetryDelaysMs: [5] })

    expect(result.success).toBe(false)
    expect(result.error).toContain('Sessão DEV exige subtaskId')
    expect(result.data).toBeUndefined()
    expect(context.consoleApi.createSession).not.toHaveBeenCalled()
  })
})
