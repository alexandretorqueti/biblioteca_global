/**
 * T7 — Loop de revisão do analista entre gate e sucesso no WorkerLauncher.
 *
 * Cobre os critérios de aceite do desenho (docs/REVISAO-ANALISTA-SUBTAREFAS.md §3):
 * aprovação → sucesso; reprovação → correctiveContext na MESMA sessão consumindo
 * tentativa do mesmo while (D1); unavailable/throw → fail-open registrado (D2);
 * guard de deadline; fingerprint p/ devJustification; e ausência de callback =
 * comportamento byte-idêntico.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { AnalystReviewCallback, AnalystReviewRequest, AnalystReviewResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe('WorkerLauncher — loop de revisão do analista (T7)', () => {
  let launcher: WorkerLauncher
  let mockContext: PrimitiveContext
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>

  const gitOk = (status = ' M src/a.ts\n', diff = ' src/a.ts | 3 ++-\n') => ({
    success: true,
    data: { hasChanges: true, status, diff },
  })

  const doneWith = (text: string) => ({
    success: true,
    data: { response: `${text} ::DONE::` },
  })

  beforeEach(async () => {
    vi.clearAllMocks()

    mocks = await import('../src/primitives/index.js')

    launcher = new WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 1000,
      globalTimeoutMs: 60_000,
      sandboxRoot: '/tmp/sandbox',
    })

    mockContext = {
      taskId: 'task-t7',
      subtaskId: 1925,
      executionId: 'exec-t7',
      generation: 1,
      projectSlug: 'test-project',
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      branchName: 'motor-v3/task-t7/sub-1925/a1',
      agentId: 'test-agent',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }

    // Sessão real reutilizável: createSession grava sessionId no contexto, como
    // a primitiva vigente — permite verificar a MESMA sessão na correção.
    mocks.createSession.handler.mockImplementation(async (ctx: PrimitiveContext) => {
      ctx.sessionId = 'sess-t7'
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue(gitOk())
    mocks.runBuild.handler.mockResolvedValue({ success: true })
  })

  /** Posicionais de executeTask até runAnalystReview (T7). */
  const execute = (runAnalystReview?: AnalystReviewCallback) =>
    launcher.executeTask(
      mockContext,
      'Implementar X',
      [],
      undefined,
      undefined,
      false,
      undefined,
      false,
      null,
      runAnalystReview,
    )

  it('aprovação: callback 1x com round=1 e materialKind=diff; sucesso com review {verdict,rounds:1}; nenhuma mensagem extra à sessão', async () => {
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Entrega inicial'))
    const reviewCb = vi.fn(async (): Promise<AnalystReviewResult> => ({
      verdict: 'aprovado',
      confidenceEffective: 85,
      warnings: ['cobertura_parcial'],
    }))

    const result = await execute(reviewCb)

    expect(reviewCb).toHaveBeenCalledTimes(1)
    const request = reviewCb.mock.calls[0][0] as AnalystReviewRequest
    expect(request.round).toBe(1)
    expect(request.materialKind).toBe('diff')
    expect(request.hasChanges).toBe(true)
    expect(request.devResponse).toContain('::DONE::')
    expect(request.diffStat).toContain('src/a.ts')
    expect(request.gitStatus).toContain('src/a.ts')
    expect(request.previousFeedback).toBeNull()
    expect(request.devJustification).toBeNull()

    expect(result.success).toBe(true)
    expect(result.attempts).toBe(1)
    expect(result.review).toEqual({ verdict: 'aprovado', rounds: 1, confidenceEffective: 85, warnings: ['cobertura_parcial'] })
    // Nenhuma mensagem nova além do briefing original.
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
  })

  it('reprovação com tentativas restantes: CORREÇÃO OBRIGATÓRIA + "corrija ou justifique" + orientações na MESMA sessão; tentativa consumida; round=2 com previousFeedback', async () => {
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce(doneWith('Entrega inicial'))
      .mockResolvedValueOnce(doneWith('Corrigi conforme as orientações'))
    const feedbackResult: AnalystReviewResult = {
      verdict: 'reprovado',
      summary: 'faltou tratamento de erro no parse',
      reasons: ['O parser engole exceções de JSON inválido'],
      guidance: ['Envolver JSON.parse em try/catch e retornar erro estruturado'],
    }
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => feedbackResult)
      .mockResolvedValueOnce(feedbackResult)
      .mockResolvedValueOnce({ verdict: 'aprovado', confidenceEffective: 78 })

    const result = await execute(reviewCb)

    // 2ª mensagem vai para a MESMA sessão (createSession não se repete).
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(2)
    const reworkMessage = String(mocks.sendMessage.handler.mock.calls[1][1].message)
    expect(reworkMessage).toContain('CORREÇÃO OBRIGATÓRIA')
    expect(reworkMessage).toContain('corrija ou justifique')
    expect(reworkMessage).toContain('Envolver JSON.parse em try/catch e retornar erro estruturado')
    expect(reworkMessage).toContain('faltou tratamento de erro no parse')

    // D1: sem teto próprio — a reprovação consome a tentativa do mesmo while.
    expect(result.success).toBe(true)
    expect(result.attempts).toBe(2)
    expect(mockContext.generation).toBe(2)
    expect(result.review).toEqual({ verdict: 'aprovado', rounds: 2, confidenceEffective: 78 })

    expect(reviewCb).toHaveBeenCalledTimes(2)
    const second = reviewCb.mock.calls[1][0] as AnalystReviewRequest
    expect(second.round).toBe(2)
    expect(second.previousFeedback).toContain('corrija ou justifique')
    expect(second.previousFeedback).toContain('faltou tratamento de erro no parse')
  })

  it('fingerprint inalterado na rodada 2 ⇒ devJustification = resposta atual do DEV (discussão)', async () => {
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce(doneWith('Entrega inicial'))
      .mockResolvedValueOnce(doneWith('Discordo do ponto 1: a evidência está no relatório'))
    // verifyGit idêntico nas duas rodadas (DEV não alterou o worktree).
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => ({ verdict: 'reprovado', summary: 'ponto contestável' }))
      .mockResolvedValueOnce({ verdict: 'reprovado', summary: 'ponto contestável' })
      .mockResolvedValueOnce({ verdict: 'aprovado' })

    const result = await execute(reviewCb)

    expect(result.success).toBe(true)
    const second = reviewCb.mock.calls[1][0] as AnalystReviewRequest
    expect(second.devJustification).toContain('Discordo do ponto 1')
    expect(second.devJustification).toContain('::DONE::')
  })

  it('fingerprint alterado na rodada 2 ⇒ devJustification = null (DEV corrigiu)', async () => {
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce(doneWith('Entrega inicial'))
      .mockResolvedValueOnce(doneWith('Corrigi o problema'))
    mocks.verifyGit.handler
      .mockResolvedValueOnce(gitOk(' M src/a.ts\n', ' src/a.ts | 3 ++-\n'))
      .mockResolvedValueOnce(gitOk(' M src/a.ts\n M src/b.ts\n', ' src/a.ts | 3 ++-\n src/b.ts | 1 +\n'))
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => ({ verdict: 'aprovado' }))
      .mockResolvedValueOnce({ verdict: 'reprovado', summary: 'falta cobertura em b.ts' })
      .mockResolvedValueOnce({ verdict: 'aprovado' })

    const result = await execute(reviewCb)

    expect(result.success).toBe(true)
    const second = reviewCb.mock.calls[1][0] as AnalystReviewRequest
    expect(second.devJustification).toBeNull()
  })

  it('reprovação na última tentativa ⇒ exaustão existente: success:false, worker_exhausted roteado, failures com a reprovação; nunca sucesso silencioso', async () => {
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue({ governed: true }) }
    const tightLauncher = new WorkerLauncher({
      maxAttempts: 2,
      timeoutMs: 1000,
      globalTimeoutMs: 60_000,
      governedFailureHandler,
    } as never)
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce(doneWith('Entrega 1'))
      .mockResolvedValueOnce(doneWith('Entrega 2'))
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => ({
      verdict: 'reprovado',
      summary: 'continua reprovado',
      reasons: ['regressão não tratada'],
      guidance: ['cobrir o caso de erro'],
    }))

    const result = await tightLauncher.executeTask(
      mockContext,
      'Implementar X',
      [],
      undefined,
      undefined,
      false,
      undefined,
      false,
      null,
      reviewCb,
    )

    expect(reviewCb).toHaveBeenCalledTimes(2)
    expect(result.success).toBe(false)
    expect(result.attempts).toBe(2)
    expect(governedFailureHandler.handleFailure).toHaveBeenCalledTimes(1)
    expect(governedFailureHandler.handleFailure.mock.calls[0][0]).toBe('worker_exhausted')
    expect(result.failures?.some((f) => /Revisão do analista reprovou a entrega \(rodada 2\)/.test(f.error))).toBe(true)
    expect(result.error).toContain('Esgotado número máximo de tentativas')
  })

  it('unavailable: fail-open imediato — success:true, sem mensagem extra, review {verdict, error} registrado', async () => {
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Entrega ok'))
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => ({
      verdict: 'unavailable',
      error: 'cadeia de modelos esgotada',
    }))

    const result = await execute(reviewCb)

    expect(reviewCb).toHaveBeenCalledTimes(1)
    expect(result.success).toBe(true)
    expect(result.attempts).toBe(1)
    expect(result.review).toEqual({ verdict: 'unavailable', rounds: 1, error: 'cadeia de modelos esgotada' })
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
    expect(mockContext.logger?.warn).toHaveBeenCalled()
  })

  it('callback que lança/rejeita é tratado como unavailable (fail-open registrado, warn) sem alterar success:true', async () => {
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Entrega ok'))
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => {
      throw new Error('console fora do ar')
    })

    const result = await execute(reviewCb)

    expect(result.success).toBe(true)
    expect(result.attempts).toBe(1)
    expect(result.review).toEqual({ verdict: 'unavailable', rounds: 1, error: 'console fora do ar' })
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
    expect(mockContext.logger?.warn).toHaveBeenCalled()
  })

  it('orçamento global exaurido no ponto da revisão: callback NÃO é chamado; review.skipped=deadline; success:true', async () => {
    const tightLauncher = new WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 1000,
      globalTimeoutMs: 200,
    })
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Entrega longa'))
    // Gate propositalmente mais lento que o orçamento global restante.
    const slowGate = async () => {
      await sleep(260)
      return { success: true }
    }

    const reviewCb = vi.fn<AnalystReviewCallback>(async () => ({ verdict: 'aprovado' }))
    const result = await tightLauncher.executeTask(
      mockContext,
      'Implementar X',
      [],
      undefined,
      slowGate,
      false,
      undefined,
      false,
      null,
      reviewCb,
    )

    expect(reviewCb).not.toHaveBeenCalled()
    expect(result.success).toBe(true)
    expect(result.review).toEqual({ rounds: 0, skipped: 'deadline' })
  })

  it('sem o parâmetro runAnalystReview: nenhum campo review no resultado e fluxo inalterado', async () => {
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Entrega simples'))

    const result = await execute(undefined)

    expect(result.success).toBe(true)
    expect(result.attempts).toBe(1)
    expect('review' in result).toBe(false)
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
  })
})
