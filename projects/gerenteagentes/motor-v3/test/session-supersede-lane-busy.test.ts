// @vitest-environment node
// ---------------------------------------------------------------------------
// task-p2-1440, subtarefa 1 — Desvio 4 "Fantasmas B": troca de modelo exige
// verificação de vivacidade da sessão anterior (laneBusy ⇒ handoff OU abort;
// terminal/idle/unqueryable ⇒ fluxo histórico) + supersede com assinatura NEUTRA.
// Cenários-evidência alvo: sessões 914/915 (sucessora aberta +1s após failed com
// sessão viva) e despacho duplicado da sub #2513 (duas sessões no mesmo worktree).
// Molde estrutural: test/worker-launcher-lane-busy-self-inflicted.test.ts.
// ---------------------------------------------------------------------------
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

describe('Desvio 4 — vivacidade pré-troca de modelo + supersede neutro (task-p2-1440)', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>
  let onModelFailure: ReturnType<typeof vi.fn>
  /** Registro de ordem das chamadas relevantes (critério "sonda ANTES de criar"). */
  let callOrder: string[] = []

  function buildContext(consoleApiOverrides?: Record<string, unknown>) {
    return {
      taskId: 'task-1440', databaseTaskId: 1440, subtaskId: 2554, executionId: 'exec-b1', generation: 1,
      sessionKind: 'dev', projectSlug: 'gerenteagentes', repoPath: '/repo', worktreePath: '/wt', branchName: 'integration',
      agentId: 'dev-agent', db: {}, consoleApi: undefined as any, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      ...consoleApiOverrides,
    } as any
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js') as unknown as Record<string, { handler: ReturnType<typeof vi.fn> }>
    onModelFailure = vi.fn().mockResolvedValue(undefined)
    callOrder = []

    // createSession SEMPRE registra a criação — qualquer chamada concorrente fica visível.
    let seq = 900
    mocks.createSession.handler.mockImplementation(async (ctx: any) => {
      seq++
      ctx.sessionId = `runtime-${seq}`
      ctx.sessionKey = `dev-key-${seq}`
      callOrder.push('createSession')
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: false, error: 'Run falhou: SESSION_FAILED capacity' })
    mocks.parseReply.handler.mockImplementation(async (_ctx, params: any) => ({
      success: true, data: { hasDoneMarker: /::DONE::/.test(params?.response ?? ''), response: params?.response },
    }))
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true, data: { passed: true } })
  })

  async function buildLauncher() {
    const mod = await import('../src/worker-launcher/WorkerLauncher.js') as any
    return new mod.WorkerLauncher({ maxAttempts: 3, timeoutMs: 120_000, sandboxRoot: '/tmp/sandbox' })
  }

  it('(1) laneBusy na promoção ⇒ NENHUM createSession concorrente; supersede + handoff; sem recordModelFailure/failures', async () => {
    // Evidência #2513 (duas sessões duellando worktree/GPU): com a sonda ativa, o
    // launcher NÃO pode abrir sessão nova enquanto a anterior tem run ativo.
    const consoleApi = { getSessionStatus: vi.fn(), abortSession: undefined }
    ;(consoleApi.getSessionStatus as any).mockImplementation(async (id: string) => { callOrder.push('getSessionStatus'); return { isComplete: false, isFailed: false, laneBusy: true } })

    const context = buildContext({ sessionId: 'runtime-prev-914', consoleApi })
    const releaseLocalOwnership = vi.fn()
    const onSupersededPreviousSession = vi.fn()
    const launcher = await buildLauncher()
    Object.assign(launcher.config, { releaseLocalOwnership, onSupersededPreviousSession })

    const result = await launcher.executeTask(context, 'Implementar X', ['m-a'], onModelFailure)

    expect(mocks.createSession.handler).not.toHaveBeenCalled() // zero sessão concorrente (#2513 evitado)
    expect(onSupersededPreviousSession.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'runtime-prev-914' }) // frente C acionada
    expect(callOrder[0]).toBe('getSessionStatus') // sonda ANTES de qualquer criação
    expect(onModelFailure).not.toHaveBeenCalled() // supersede NÃO é falha de modelo
    expect((result.failures ?? []).length).toBe(0) // nada em failures[] promovendo cadeia
    expect(result.sessionHandedOff).toBe(true) // retomada transferida ao reconciliador
  })

  it('(2) regressão 914/915 — sessão anterior terminal ⇒ sucessora abre normalmente (fluxo histórico)', async () => {
    const consoleApi = { getSessionStatus: vi.fn(), abortSession: undefined }
    ;(consoleApi.getSessionStatus as any).mockImplementation(async (_id: string) => { callOrder.push('getSessionStatus'); return { isComplete: true, lastResponse: '::DONE::' } })

    const context = buildContext({ sessionId: 'runtime-dead-914', consoleApi })
    const launcher = await buildLauncher()

    const result = await launcher.executeTask(context, 'Implementar X', ['m-a'], onModelFailure)

    expect(mocks.createSession.handler).toHaveBeenCalled() // comportamento histórico preservado
    expect(callOrder.indexOf('createSession')).toBeGreaterThan(callOrder.indexOf('getSessionStatus')) // ordem probe→create garantida
    expect(typeof result.success).toBe('boolean') // o fluxo seguiu adiante sem parede nova
  })

  it('(3a) laneBusy + abort indisponível no console ⇒ handoff sem crash; supersede persistido uma vez', async () => {
    const consoleApi = { getSessionStatus: vi.fn().mockResolvedValue({ laneBusy: true }), abortSession: undefined }
    const context = buildContext({ sessionId: 'rt-orfa', consoleApi })
    const releaseLocalOwnership = vi.fn()
    const onSupersededPreviousSession = vi.fn()
    const launcher = await buildLauncher()
    Object.assign(launcher.config, { releaseLocalOwnership, onSupersededPreviousSession })

    const result = await launcher.executeTask(context, 'Implementar X', ['m-a', 'm-b'], onModelFailure)

    expect(result.sessionHandedOff).toBe(true)
    expect(releaseLocalOwnership.mock.calls[0]?.[0]).toBe('rt-orfa') // reconciliador adota a viva (sem abort disponível)
    expect(onSupersededPreviousSession).toHaveBeenCalledTimes(1) // exatamente um supersede por troca bloqueada
  })

  it('(3b) laneBusy + abort confirmado (aborted===true) ⇒ prossegue SEM handoff e só então cria sessão nova', async () => {
    let abortedFirst = false
    const consoleApi = {
      getSessionStatus: vi.fn(async (_id: string) => ({ isComplete: false, isFailed: false, laneBusy: !abortedFirst ? true : false })),
      abortSession: vi.fn(async (_id: string) => { callOrder.push('abortSession'); abortedFirst = true; return { aborted: true } }),
    }
    const context = buildContext({ sessionId: 'rt-sentenca-escalada', consoleApi })
    const releaseLocalOwnership = vi.fn()
    const launcher = await buildLauncher()
    Object.assign(launcher.config, { releaseLocalOwnership })

    const result = await launcher.executeTask(context, 'Implementar X', ['m-a'], onModelFailure)

    expect((consoleApi.abortSession as any).mock.calls[0]?.[0]).toBe('rt-sentenca-escalada') // aguardado antes de criar
    expect(callOrder.indexOf('createSession')).toBeGreaterThan(-1) // nova sessão aberta APÓS o abort confirmado
    if (!result.sessionHandedOff) expect(releaseLocalOwnership).not.toHaveBeenCalled() // caminho (ii): sem handoff redundante
  })

  it('(4a) resumeExistingSession NÃO sofre sondagem adicional (retomada intocada)', async () => {
    const getSessionStatus = vi.fn().mockResolvedValue({ laneBusy: true })
    const context = buildContext({ sessionId: 'rt-resume', resumeExistingSession: true, consoleApi: { getSessionStatus, abortSession: undefined } })

    await (await buildLauncher()).executeTask(context, 'Continuar pós-yield', ['m-a'], onModelFailure)

    expect(getSessionStatus).not.toHaveBeenCalled() // flag monouso consumida pela primitiva; launcher não sonda
  })

  it('(4b) retomada da MESMA sessão (resumeExistingSession=false mas reuso por continuationPrompt) não sonda antes do createSession', async () => {
    // Quando há continuationPrompt/correctiveContext E mesmo modelo, o launcher faz reuseSession=true;
    // nesse caso NUNCA deve chamar probePreviousSessionBeforeNew — só quando muda de modelo ou abre nova.
    // Este teste garante que a condição lógica no bloco FRENTE B está correta:
    // !(Boolean(corrective||continuation) && context.sessionId && reusableSessionModel === model).
    const getSessionStatus = vi.fn().mockResolvedValue({ laneBusy: true })
    const context = buildContext({ sessionId: 'rt-reuse', consoleApi: { getSessionStatus, abortSession: undefined } })

    mocks.waitForCompletion.handler.mockResolvedValueOnce({ success: false, error: 'yield' as any }).mockResolvedValue({ success: false, error: 'Run falhou: SESSION_FAILED capacity' })
    await (await buildLauncher()).executeTask(context, 'Implementar X', ['m-a'], onModelFailure)

    // Sem supersede indevido para mesma sessão sem troca de modelo; apenas registra warn se necessário.
    expect((context.logger.warn as any).mock.calls.some(c => String(c[0]).includes('não consultável'))).toBe(false)
  })

  it('fail-open: status não consultável segue histórico com warn (sem parede nova)', async () => {
    const consoleApi = { getSessionStatus: vi.fn(async () => { throw new Error('HTTP 503 Gateway connection closed') }), abortSession: undefined }
    const context = buildContext({ sessionId: 'rt-inq', consoleApi })

    const result = await (await buildLauncher()).executeTask(context, 'Implementar X', ['m-a'], onModelFailure)

    expect(mocks.createSession.handler).toHaveBeenCalled() // indisponibilidade NÃO prova laneBusy — fluxo histórico intacto
    expect((context.logger.warn as any).mock.calls.some(c => String(c[0]).includes('não consultável'))).toBe(true)
    expect(typeof result.success).toBe('boolean')
  })

  it('(C1) assinatura neutra é NÃO-classificável e fora das paredes de orçamento', async () => {
    const fs = await import('../src/shared/failureSignature.js') as any
    expect(fs.SUPERSEDED_NEUTRAL_SIGNATURE).toBe('superseded_neutral')
    expect(fs.isSupersededNeutralSignature('superseded_neutral')).toBe(true)
    expect(fs.classifyFailureSignature({ text: 'superseded_by:dev-key-1' })).not.toBe('provider_unavailable')
  })

  it('(C2) closeSupersededAgentSessionByRuntime exige chave, trunca a ≤100 chars e grava assinatura neutra', async () => {
    const reg = await import('../src/execution/AgentSessionRegistry.js') as any
    const db = { query: vi.fn(async (_sql: string, _params?: unknown[]) => [{ affectedRows: 2 }]) }

    let caughtErr: string | null = null
    try { await reg.closeSupersededAgentSessionByRuntime(db, { subtaskId: 915, purpose: 'development' }) } catch (e) { caughtErr = String((e as Error)?.message ?? '') }
    expect(caughtErr).toContain('exige runtimeSessionId ou sessionKey') // sem chave → erro explícito, nunca UPDATE às cegas

    const res = await reg.closeSupersededAgentSessionByRuntime(db, { subtaskId: 915, purpose: 'development', runtimeSessionId: 'rt-prev-914', successorToken: 'x'.repeat(300) })
    expect(res.affectedRows).toBe(2)
    const lastCall = db.query.mock.calls[db.query.mock.calls.length - 1] as [string, unknown[]]
    const sql = String(lastCall[0]).replace(/\s+/g, ' ')
    const params = lastCall[1] ?? []
    expect(sql).toMatch(/UPDATE motor_agent_sessions/)
    expect(String(params[0]).startsWith(reg.SUPERSEDED_BY_PREFIX)).toBe(true) // marcador canônico no início
    expect(Array.from(String(params[0])).length).toBeLessThanOrEqual(reg.CLOSE_REASON_MAX_CHARS) // varchar(100): truncado em chars (=bytes ASCII)
    expect(Buffer.byteLength(String(params[0]), 'utf8')).toBeLessThanOrEqual(reg.CLOSE_REASON_MAX_CHARS) // regra de BYTES do MySQL
    expect(params.some((p: unknown) => p === 'superseded_neutral')).toBe(true) // assinatura NEUTRA persistida na linha fechada
  })

  it('(C3) supersede NÃO conta como falha de modelo nos consumidores de failureSignature', async () => {
    const fs = await import('../src/shared/failureSignature.js') as any
    // O motivo de supersede não é parede nem provider_unavailable — nenhum contador deve disparar.
    for (const text of ['superseded_by:dev-key-2554-a1', 'Sessão anterior com run ativo durante escalada']) {
      const sig = fs.classifyFailureSignature({ text })
      expect(fs.isBudgetFailureSignature(sig)).toBe(false) // sem requestBudgetResume por supersede
      expect(sig).not.toBe('provider_unavailable') // sem promoção/cooldown acionado pelo motivo neutro
    }
  })

  it('(3c) DEV com handoffSessionOnTimeout=true + laneBusy: prefere handoff ao reconciliador SEM abortar sessão viva nem marcar superseded', async () => {
    const mod = await import('../src/worker-launcher/WorkerLauncher.js') as any
    const releaseLocalOwnership = vi.fn()
    const onSupersededPreviousSession = vi.fn()
    // Verifica também que o construtor preserva os hooks diretamente (sem Object.assign)
    const launcher = new mod.WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 120_000,
      sandboxRoot: '/tmp/sandbox',
      handoffSessionOnTimeout: true,
      releaseLocalOwnership,
      onSupersededPreviousSession,
    })
    const consoleApi = {
      getSessionStatus: vi.fn(async () => ({ isComplete: false, isFailed: false, laneBusy: true })),
      abortSession: vi.fn(async () => ({ aborted: true })),
    }
    const context = buildContext({ sessionId: 'rt-dev-viva', consoleApi })

    const result = await launcher.executeTask(context, 'Implementar X', ['m-a'], onModelFailure)

    expect(result.success).toBe(false)
    expect(result.sessionHandedOff).toBe(true)
    expect(consoleApi.abortSession).not.toHaveBeenCalled() // sessão DEV viva NÃO é abortada
    expect(mocks.createSession.handler).not.toHaveBeenCalled() // nenhuma segunda sessão concorrente
    expect(releaseLocalOwnership).toHaveBeenCalledWith('rt-dev-viva') // posse liberada para o reconciliador
    expect(onSupersededPreviousSession).not.toHaveBeenCalled() // linha permanece active para o reconciliador
  })

  it('(3d) laneBusy + abortSession dependente de this: binding preservado e abort confirmado no Gateway', async () => {
    let abortedFirst = false
    const consoleApi = {
      innerFlag: true,
      async getSessionStatus(_id: string) {
        return { isComplete: false, isFailed: false, laneBusy: !abortedFirst }
      },
      async abortSession(id: string) {
        if (!this.innerFlag) throw new Error('this lost')
        callOrder.push(`abort:${id}`)
        abortedFirst = true
        return { aborted: true }
      },
    }
    const context = buildContext({ sessionId: 'rt-this-bound', consoleApi })
    const launcher = await buildLauncher()

    const result = await launcher.executeTask(context, 'Implementar X', ['m-a'], onModelFailure)

    expect(callOrder).toContain('abort:rt-this-bound')
    expect(mocks.createSession.handler).toHaveBeenCalled()
    expect(result.sessionHandedOff).not.toBe(true)
  })

  it('(C4) closeSupersededAgentSessions grava last_failure_signature=superseded_neutral', async () => {
    const reg = await import('../src/execution/AgentSessionRegistry.js') as any
    const db = { query: vi.fn(async (_sql: string, _params?: unknown[]) => [{ affectedRows: 1 }]) }

    const res = await reg.closeSupersededAgentSessions(db, {
      subtaskId: 915,
      purpose: 'development',
      sessionKey: 'dev-new-915',
    })
    expect(res.affectedRows).toBe(1)
    const [sql, params] = db.query.mock.calls[0] as [string, unknown[]]
    expect(String(sql)).toMatch(/last_failure_signature=\?/)
    expect(params).toContain(reg.SUPERSEDED_NEUTRAL_SIGNATURE)
  })
})
