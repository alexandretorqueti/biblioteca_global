// @vitest-environment node
// Regressão da subtarefa 3 (tarefa baseline-fix-sessao-por-execucao-1, bloqueio
// 5373): injeção do próprio motor em sessão com run ativo (`laneBusy`) aborta o
// run sadio e o run seguinte retorna failed — isso é parede AUTO-INFLIGIDA /
// veredito de espera, NÃO falha de capacidade do modelo. Em sessionKind
// 'baseline_fix' a tentativa não é consumida (attempts--), recordModelFailure/
// onModelFailure não são chamados (sem cooldown) e nenhum modelo é promovido;
// o WorkerResult traz o sinal dedicado `laneBusySelfInflicted` para o consumidor
// adiar level-triggered. Falhas reais de capacidade fora dessa assinatura (ou em
// outros kinds) seguem o caminho histórico intacto. Molde estrutural: paredes de
// orçamento do commit c6e66bd7 (test/worker-launcher-budget-recovery.test.ts).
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

const DEFERRED = 'Briefing/mensagem adiados: sessão com run ativo (laneBusy); reavaliar level-triggered [LANE_BUSY_DEFERRED] sessionId=rt-1'
const TAKEOVER = 'Run falhou: EmbeddedAttemptSessionTakeoverError session busy after injection'

describe('WorkerLauncher — parede auto-infligida pós-injeção em lane ocupada (subtarefa 3)', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>
  let mockContext: PrimitiveContext
  let onModelFailure: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js')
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
      taskId: 'task-1268',
      databaseTaskId: 1268,
      subtaskId: 2366,
      executionId: 'exec-900',
      generation: 1,
      sessionKind: 'baseline_fix' as const,
      projectSlug: 'globalcockpit',
      repoPath: '/repo',
      worktreePath: '/wt',
      branchName: 'integration',
      agentId: 'dev-agent',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as PrimitiveContext
  })

  function buildLauncher(overrides: Record<string, unknown> = {}) {
    return new WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 1000,
      sandboxRoot: '/tmp/sandbox',
      ...overrides,
    })
  }

  it('envio diferido pelo guard de lane (baseline_fix): sinal dedicado sem falha de modelo nem consumo de tentativa', async () => {
    mocks.sendMessage.handler.mockResolvedValue({ success: false, error: DEFERRED })

    const result = await buildLauncher().executeTask(mockContext, 'Corrigir baseline vermelho', ['m-a'], onModelFailure)

    expect(result.success).toBe(false)
    expect(result.laneBusySelfInflicted?.error).toContain('[LANE_BUSY_DEFERRED]') // classificação explícita ≠ capacidade/provider
    expect(onModelFailure).not.toHaveBeenCalled() // sem cooldown/promoção pela cadeia
    expect((result.failures ?? []).length).toBe(0) // nenhuma falha registrada contra o modelo/tentativa
    expect(mockContext.generation).toBe(1) // cadeia não avançou
  })

  it('run failed pós-injeção com takeover do Console (baseline_fix): veredito de espera sem consumir a cadeia', async () => {
    mocks.waitForCompletion.handler.mockResolvedValue({ success: false, error: TAKEOVER })

    const result = await buildLauncher().executeTask(mockContext, 'Corrigir baseline vermelho', ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(false)
    expect(result.laneBusySelfInflicted?.error).toContain('EmbeddedAttemptSessionTakeoverError')
    expect(onModelFailure).not.toHaveBeenCalled()
    expect((result.failures ?? []).length).toBe(0)
    expect(mockContext.generation).toBe(1) // promoção legítima NÃO ocorreu (caminho histórico faria generation++)
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1) // sessão preservada para retomada level-triggered
  })

  it('falha real de capacidade em baseline_fix SEM assinatura de lane segue consumindo tentativa (classificação distingue)', async () => {
    mocks.waitForCompletion.handler.mockResolvedValue({ success: false, error: 'Run falhou: SESSION_FAILED agent run failed before producing output' })

    const result = await buildLauncher({ maxAttempts: 2 }).executeTask(mockContext, 'Corrigir baseline vermelho', ['m-a', 'm-b'], onModelFailure)

    expect(result.laneBusySelfInflicted).toBeUndefined() // não é parede auto-infligida
    // task-p2-1439 desvio 7: SESSION_FAILED genérico NÃO é prova de falha de
    // provider — cooldown suprimido (a regex antiga entrava em cooldown por ele).
    expect(onModelFailure).not.toHaveBeenCalled()
    expect(mockContext.generation).toBeGreaterThan(1) // cadeia avançou normalmente
  })

  it('takeover em DEV com handoffSessionOnTimeout: handoff ao reconciliador sem consumir a cadeia (task-p2-1439 desvio 6b)', async () => {
    mockContext.sessionKind = 'dev' as PrimitiveContext['sessionKind']
    mockContext.onFailureSignaturePersist = vi.fn()
    mocks.waitForCompletion.handler.mockResolvedValue({ success: false, error: TAKEOVER })

    const result = await buildLauncher({ handoffSessionOnTimeout: true }).executeTask(
      mockContext,
      'Tarefa dev comum',
      ['m-a'],
      onModelFailure,
    )

    expect(result.success).toBe(false)
    expect(result.sessionHandedOff).toBe(true) // takeover ⇒ handoff ao reconciliador
    expect(onModelFailure).not.toHaveBeenCalled() // sem cooldown/promoção de modelo
    expect(mockContext.generation).toBe(1) // promoção legítima NÃO ocorreu
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1) // sessão preservada para o reconciliador
    expect(mockContext.onFailureSignaturePersist).toHaveBeenCalledWith(
      expect.objectContaining({ branch: 'handoff', signature: 'run_interrupted_with_partial_output' }),
    ) // assinatura persistida em motor_agent_sessions (desvio 6f)
  })

  it('sendMessage diferido por lane ocupada em DEV com handoffSessionOnTimeout devolve sessionHandedOff=true (contexto e comando)', async () => {
    mockContext.sessionKind = 'dev' as PrimitiveContext['sessionKind']
    mockContext.onFailureSignaturePersist = vi.fn()
    mocks.sendMessage.handler.mockResolvedValue({ success: false, error: DEFERRED })

    // 1) Comando principal
    const mainResult = await buildLauncher({ handoffSessionOnTimeout: true }).executeTask(
      mockContext,
      'Tarefa dev comum',
      ['m-a'],
      onModelFailure,
    )
    expect(mainResult.success).toBe(false)
    expect(mainResult.sessionHandedOff).toBe(true)
    expect(mainResult.laneBusySelfInflicted?.error).toContain('[LANE_BUSY_DEFERRED]')
    expect(onModelFailure).not.toHaveBeenCalled()

    // 2) Envio de contexto longo (DevelopmentPrompt com context)
    const ctxResult = await buildLauncher({ handoffSessionOnTimeout: true }).executeTask(
      mockContext,
      { context: 'Contexto extenso da subtarefa', header: 'Implemente X' },
      ['m-a'],
      onModelFailure,
    )
    expect(ctxResult.success).toBe(false)
    expect(ctxResult.sessionHandedOff).toBe(true)
    expect(ctxResult.laneBusySelfInflicted?.error).toContain('[LANE_BUSY_DEFERRED]')
    expect(onModelFailure).not.toHaveBeenCalled()
  })
})
