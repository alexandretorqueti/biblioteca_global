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

// D3: as saídas sem diff invocam helpers de git (isDeliveredCommittedBase,
// inspectMainRepository, isMainRepositoryClean) via execFile. O mock devolve
// stdout configurável por teste; sem handler, todo git responde vazio.
const gitExec = vi.hoisted(() => ({
  handler: null as null | ((file: string, args: string[]) => string),
}))
vi.mock('node:child_process', () => ({
  execFile: (
    file: string,
    args: unknown,
    _opts: unknown,
    cb: (err: Error | null, res: { stdout: string; stderr: string }) => void,
  ) => {
    const argv = (Array.isArray(args) ? args : []) as string[]
    try {
      cb(null, { stdout: gitExec.handler ? gitExec.handler(file, argv) : '', stderr: '' })
    } catch (err) {
      cb(err as Error, { stdout: '', stderr: '' })
    }
  },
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

  it('reprovação com orçamento de revisão folgado: re-brief + CORREÇÃO OBRIGATÓRIA na MESMA sessão; tentativa do DEV NÃO consumida (task-p2-1236); round=2 com previousFeedback', async () => {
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

    // 2ª e 3ª mensagens vão para a MESMA sessão (createSession não se repete):
    // re-brief corretivo (lição 1718) seguido do briefing de CORREÇÃO OBRIGATÓRIA.
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(3)
    const rebrief = String(mocks.sendMessage.handler.mock.calls[1][1].message)
    expect(rebrief).toContain('REPROVADA')
    expect(rebrief).toContain('faltou tratamento de erro no parse')
    expect(rebrief).toContain('Envolver JSON.parse em try/catch e retornar erro estruturado')
    expect(rebrief).toContain('::DONE::')
    expect(rebrief).toContain('::NO_CHANGES::')
    const reworkMessage = String(mocks.sendMessage.handler.mock.calls[2][1].message)
    expect(reworkMessage).toContain('CORREÇÃO OBRIGATÓRIA')
    expect(reworkMessage).toContain('corrija ou justifique')
    expect(reworkMessage).toContain('Envolver JSON.parse em try/catch e retornar erro estruturado')
    expect(reworkMessage).toContain('faltou tratamento de erro no parse')

    // task-p2-1236 (subtarefa 2): a reprovação consome o orçamento PRÓPRIO de
    // revisão (reviewRejections), não `attempts` — a iteração do while é
    // estornada. Adaptado explicitamente de "tentativa consumida"/attempts=2.
    expect(result.success).toBe(true)
    expect(result.attempts).toBe(1)
    expect(mockContext.generation).toBe(2)
    expect(result.review).toEqual({ verdict: 'aprovado', rounds: 2, rejections: 1, confidenceEffective: 78 })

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

  it('reprovações esgotam o teto DEDICADO de revisão, não o budget do DEV: falha única review_attempts_exhausted (worker_exhausted NÃO é roteado); nunca sucesso silencioso', async () => {
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue({ governed: true }) }
    const tightLauncher = new WorkerLauncher({
      maxAttempts: 2,
      reviewMaxAttempts: 2,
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

    // task-p2-1236 (subtarefa 2): com reviewMaxAttempts=2, a 2ª reprovação
    // encerra o run pelo orçamento de REVISÃO. As tentativas do DEV seguem
    // intactas (estorno) — o worker nunca chega ao esgotamento genérico.
    expect(reviewCb).toHaveBeenCalledTimes(2)
    expect(result.success).toBe(false)
    expect(result.attempts).toBe(1)
    expect(governedFailureHandler.handleFailure).not.toHaveBeenCalled()
    expect(result.error).toContain('review_attempts_exhausted')
    expect(result.error).toContain('reviewMaxAttempts=2')
    expect(result.error).toContain('continua reprovado')
    expect(result.error).toContain('regressão não tratada')
    expect(result.review).toEqual({
      verdict: 'reprovado', rounds: 2, rejections: 2, reviewMaxAttempts: 2, blockReason: 'review_attempts_exhausted',
    })
    expect(result.failures?.some((f) => /Revisão do analista reprovou a entrega \(rodada 2\)/.test(f.error))).toBe(true)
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

/**
 * T7 — ST2 (D3): a revisão do analista também cobre as 4 saídas antecipadas de
 * sucesso sem diff dentro do while do executeTask (::NO_CHANGES:: declarado,
 * allowNoChanges, base-já-entregue, evidência legada noCode). Todas invocam o
 * MESMO helper do bloco gate→sucesso com materialKind='relatorio' e
 * noChangesDeclared=true; aprovado preserva os campos originais do retorno;
 * reprovado reensina o protocolo ::DONE:: ::NO_CHANGES:: (incidente 1718) na
 * mesma sessão consumindo tentativa do while; unavailable/throw é fail-open
 * registrado; sem callback os retornos permanecem byte-idênticos.
 */
describe('WorkerLauncher — revisão nas saídas sem diff (T7/ST2, D3)', () => {
  let launcher: WorkerLauncher
  let mockContext: PrimitiveContext
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>

  const noDiffOk = { success: true, data: { hasChanges: false, status: '', diff: '' } }

  const doneWith = (text: string) => ({
    success: true,
    data: { response: `${text} ::DONE::` },
  })

  beforeEach(async () => {
    vi.clearAllMocks()
    gitExec.handler = null

    mocks = await import('../src/primitives/index.js')

    launcher = new WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 1000,
      globalTimeoutMs: 60_000,
      sandboxRoot: '/tmp/sandbox',
    })

    mockContext = {
      taskId: 'task-t7d3',
      subtaskId: 1925,
      executionId: 'exec-t7d3',
      generation: 1,
      projectSlug: 'test-project',
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      branchName: 'motor-v3/task-t7d3/sub-1925-a1',
      agentId: 'test-agent',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }

    mocks.createSession.handler.mockImplementation(async (ctx: PrimitiveContext) => {
      ctx.sessionId = 'sess-t7d3'
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.verifyGit.handler.mockResolvedValue(noDiffOk)
    mocks.runBuild.handler.mockResolvedValue({ success: true })
  })

  /** Posicionais de executeTask (mesma assinatura do ST1 + flags D3). */
  const execute = (
    runAnalystReview?: AnalystReviewCallback,
    opts: { allowNoChanges?: boolean; allowLegacyNoCodeEvidence?: boolean } = {},
  ) =>
    launcher.executeTask(
      mockContext,
      'Implementar X',
      [],
      undefined,
      undefined,
      opts.allowNoChanges ?? false,
      undefined,
      opts.allowLegacyNoCodeEvidence ?? false,
      null,
      runAnalystReview,
    )

  const noChangesParse = { success: true, data: { hasDoneMarker: true, noChangesNeeded: true } }
  const doneOnlyParse = { success: true, data: { hasDoneMarker: true, noChangesNeeded: false } }

  it('saída 1 (::NO_CHANGES:: declarado): aprovado → callback 1x com relatorio/noChangesDeclared; preserva noChangesNeeded/buildPassed + review', async () => {
    mocks.parseReply.handler.mockResolvedValue(noChangesParse)
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Rodei npm test; passou com exit code 0'))
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => ({ verdict: 'aprovado', confidenceEffective: 90 }))

    const result = await execute(reviewCb)

    expect(reviewCb).toHaveBeenCalledTimes(1)
    const request = reviewCb.mock.calls[0][0] as AnalystReviewRequest
    expect(request.round).toBe(1)
    expect(request.materialKind).toBe('relatorio')
    expect(request.noChangesDeclared).toBe(true)
    expect(request.hasChanges).toBe(false)
    expect(request.devResponse).toContain('::DONE::')
    expect(request.previousFeedback).toBeNull()
    expect(request.devJustification).toBeNull()

    expect(result.success).toBe(true)
    expect(result.noChangesNeeded).toBe(true)
    expect(result.buildPassed).toBe(true)
    expect(result.hasChanges).toBe(false)
    expect(result.attempts).toBe(1)
    expect(result.review).toEqual({ verdict: 'aprovado', rounds: 1, confidenceEffective: 90 })
    // Nenhuma mensagem extra à sessão além do briefing.
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
  })

  it('saída 1: reprovado → re-brief corretivo ensinando ::DONE:: ::NO_CHANGES:: + CORREÇÃO OBRIGATÓRIA; mesma sessão; tentativa do DEV NÃO consumida (task-p2-1236); round=2 com devJustification (fingerprint vazio→vazio)', async () => {
    mocks.parseReply.handler.mockResolvedValue(noChangesParse)
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce(doneWith('Relatório curto'))
      .mockResolvedValueOnce(doneWith('Mantive o diff vazio: a base já cobre o item 1 — evidência no relatório'))
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => ({ verdict: 'aprovado' }))
      .mockResolvedValueOnce({
        verdict: 'reprovado',
        summary: 'relatório sem comandos de validação',
        reasons: ['não há comando+resultado'],
        guidance: ['listar os comandos executados e os resultados'],
      })

    const result = await execute(reviewCb)

    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    // briefing → re-brief corretivo (reprovação) → briefing CORREÇÃO OBRIGATÓRIA.
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(3)
    const rebrief = String(mocks.sendMessage.handler.mock.calls[1][1].message)
    expect(rebrief).toContain('REPROVADA')
    expect(rebrief).toContain('relatório sem comandos de validação')
    expect(rebrief).toContain('listar os comandos executados e os resultados')
    expect(rebrief).toContain('::DONE::')
    expect(rebrief).toContain('::NO_CHANGES::')
    const rework = String(mocks.sendMessage.handler.mock.calls[2][1].message)
    expect(rework).toContain('CORREÇÃO OBRIGATÓRIA')
    expect(rework).toContain('corrija ou justifique')
    expect(rework).toContain('::DONE:: ::NO_CHANGES::')
    expect(rework).toContain('listar os comandos executados e os resultados')

    // task-p2-1236 (subtarefa 2): reprovação estorna a iteração do while — o
    // budget de correção do DEV permanece intacto. Adaptado de attempts=2/D1.
    expect(result.success).toBe(true)
    expect(result.attempts).toBe(1)
    expect(mockContext.generation).toBe(2)
    expect(result.noChangesNeeded).toBe(true)
    expect(result.review).toEqual({ verdict: 'aprovado', rounds: 2, rejections: 1 })

    expect(reviewCb).toHaveBeenCalledTimes(2)
    const second = reviewCb.mock.calls[1][0] as AnalystReviewRequest
    expect(second.round).toBe(2)
    expect(second.previousFeedback).toContain('corrija ou justifique')
    // Fingerprint vazio→vazio: DEV justificou sem alterar o worktree.
    expect(second.devJustification).toContain('Mantive o diff vazio')
  })

  it('saída 2 (allowNoChanges): aprovado → preserva shape original (sem noChangesNeeded) + review; callback 1x relatorio/noChangesDeclared=true', async () => {
    mocks.parseReply.handler.mockResolvedValue(doneOnlyParse)
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Verificação concluída, nada a alterar'))
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => ({ verdict: 'aprovado' }))

    const result = await execute(reviewCb, { allowNoChanges: true })

    expect(reviewCb).toHaveBeenCalledTimes(1)
    const request = reviewCb.mock.calls[0][0] as AnalystReviewRequest
    expect(request.materialKind).toBe('relatorio')
    expect(request.noChangesDeclared).toBe(true)
    expect(result.success).toBe(true)
    expect(result.hasChanges).toBe(false)
    expect('noChangesNeeded' in result).toBe(false)
    expect(result.review).toEqual({ verdict: 'aprovado', rounds: 1 })
  })

  it('saída 3 (base-já-entregue): aprovado → callback 1x relatorio; preserva noChangesNeeded:true + buildPassed + review', async () => {
    gitExec.handler = (file, argv) => {
      if (file !== 'git') return ''
      const joined = argv.join(' ')
      if (joined === 'rev-parse HEAD') return 'deadbeef\n'
      if (joined.startsWith('log -1 --format=%s')) return 'motor-v3: tarefa task-t7d3, subtarefa 1925\n'
      return ''
    }
    mockContext.baseCommitSha = 'deadbeef'
    mocks.parseReply.handler.mockResolvedValue(doneOnlyParse)
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('A entrega já está commitada na base do worktree'))
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => ({ verdict: 'aprovado', confidenceEffective: 88 }))

    const result = await execute(reviewCb)

    expect(reviewCb).toHaveBeenCalledTimes(1)
    const request = reviewCb.mock.calls[0][0] as AnalystReviewRequest
    expect(request.materialKind).toBe('relatorio')
    expect(request.noChangesDeclared).toBe(true)
    expect(request.hasChanges).toBe(false)
    expect(result.success).toBe(true)
    expect(result.noChangesNeeded).toBe(true)
    expect(result.buildPassed).toBe(true)
    expect(result.review).toEqual({ verdict: 'aprovado', rounds: 1, confidenceEffective: 88 })
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
  })

  it('saída 4 (evidência legada noCode): rebrief não consome tentativa; aprovado após rebrief → callback 1x relatorio; preserva legacyNoCodeChange:true + review', async () => {
    mocks.parseReply.handler.mockResolvedValue(doneOnlyParse)
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce(doneWith('Concluí a verificação da subtarefa'))
      .mockResolvedValueOnce(doneWith('Rodei npm test no worktree. Resultado: exit code 0, sem erros'))
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => ({ verdict: 'aprovado' }))

    const result = await execute(reviewCb, { allowLegacyNoCodeEvidence: true })

    // O re-brief de evidência vai à MESMA sessão e não passa pelo revisor.
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(2)
    const rebrief = String(mocks.sendMessage.handler.mock.calls[1][1].message)
    expect(rebrief).toContain('Não altere o código apenas para produzir diff')

    expect(reviewCb).toHaveBeenCalledTimes(1)
    const request = reviewCb.mock.calls[0][0] as AnalystReviewRequest
    expect(request.materialKind).toBe('relatorio')
    expect(request.noChangesDeclared).toBe(true)
    expect(request.round).toBe(1)
    expect(result.success).toBe(true)
    expect(result.legacyNoCodeChange).toBe(true)
    expect(result.noChangesNeeded).toBe(true)
    expect(result.attempts).toBe(1)
    expect(result.review).toEqual({ verdict: 'aprovado', rounds: 1 })
  })

  it('unavailable em saída sem diff: sucesso original mantido (fail-open D2) com review.verdict=unavailable; nenhuma mensagem extra', async () => {
    mocks.parseReply.handler.mockResolvedValue(noChangesParse)
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Relatório de validação completo'))
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => ({
      verdict: 'unavailable',
      error: 'cadeia de modelos esgotada',
    }))

    const result = await execute(reviewCb)

    expect(reviewCb).toHaveBeenCalledTimes(1)
    expect(result.success).toBe(true)
    expect(result.noChangesNeeded).toBe(true)
    expect(result.attempts).toBe(1)
    expect(result.review).toEqual({ verdict: 'unavailable', rounds: 1, error: 'cadeia de modelos esgotada' })
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
    expect(mockContext.logger?.warn).toHaveBeenCalled()
  })

  it('callback lançando erro em saída sem diff: fail-open registrado (unavailable), success e campos originais preservados', async () => {
    mocks.parseReply.handler.mockResolvedValue(noChangesParse)
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Relatório de validação completo'))
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => {
      throw new Error('reviewer fora do ar')
    })

    const result = await execute(reviewCb)

    expect(result.success).toBe(true)
    expect(result.noChangesNeeded).toBe(true)
    expect(result.attempts).toBe(1)
    expect(result.review).toEqual({ verdict: 'unavailable', rounds: 1, error: 'reviewer fora do ar' })
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
  })

  it('reprovado repetido com maxAttempts=1: esgota o teto de REVISÃO (não o do DEV) e termina em falha única review_attempts_exhausted na saída sem diff', async () => {
    const tightLauncher = new WorkerLauncher({
      maxAttempts: 1,
      reviewMaxAttempts: 2,
      timeoutMs: 1000,
      globalTimeoutMs: 60_000,
      sandboxRoot: '/tmp/sandbox',
    })
    mocks.parseReply.handler.mockResolvedValue(noChangesParse)
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Relatório insuficiente'))
    const reviewCb = vi.fn<AnalystReviewCallback>(async () => ({ verdict: 'reprovado', summary: 'sem evidência' }))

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

    // task-p2-1236 (subtarefa 2): mesmo com budget do DEV = 1, o re-work de
    // revisão não é limitado por ele (estorno); o que encerra o run é o teto
    // dedicado reviewMaxAttempts=2 com motivo durável específico.
    expect(reviewCb).toHaveBeenCalledTimes(2)
    expect(result.success).toBe(false)
    expect(result.attempts).toBe(1)
    expect(result.error).toContain('review_attempts_exhausted')
    expect(result.error).toContain('sem evidência')
    expect(result.review).toEqual({
      verdict: 'reprovado', rounds: 2, rejections: 2, reviewMaxAttempts: 2, blockReason: 'review_attempts_exhausted',
    })
    expect(result.failures?.some((f) => /Revisão do analista reprovou a entrega \(rodada 2\)/.test(f.error))).toBe(true)
  })

  it('sem callback: saídas 1 e 2 byte-idênticas (nenhum campo review, mesmos flags)', async () => {
    mocks.parseReply.handler.mockResolvedValue(noChangesParse)
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Relatório A'))
    const r1 = await execute(undefined)
    expect(r1).toEqual({ success: true, response: 'Relatório A ::DONE::', hasChanges: false, noChangesNeeded: true, buildPassed: true, attempts: 1 })
    expect('review' in r1).toBe(false)

    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Relatório B'))
    // Sem o marcador declarado, a saída efetiva é a 2 (allowNoChanges).
    mocks.parseReply.handler.mockResolvedValue(doneOnlyParse)
    const r2 = await execute(undefined, { allowNoChanges: true })
    expect(r2).toEqual({ success: true, response: 'Relatório B ::DONE::', hasChanges: false, buildPassed: true, attempts: 1 })
    expect('review' in r2).toBe(false)
  })

  it('sem callback: saídas 3 e 4 byte-idênticas', async () => {
    gitExec.handler = (file, argv) => {
      if (file !== 'git') return ''
      const joined = argv.join(' ')
      if (joined === 'rev-parse HEAD') return 'deadbeef\n'
      if (joined.startsWith('log -1 --format=%s')) return 'motor-v3: tarefa task-t7d3, subtarefa 1925\n'
      return ''
    }
    mockContext.baseCommitSha = 'deadbeef'
    mocks.parseReply.handler.mockResolvedValue(doneOnlyParse)
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('A entrega já está na base'))
    const r3 = await execute(undefined)
    expect(r3).toEqual({ success: true, response: 'A entrega já está na base ::DONE::', hasChanges: false, noChangesNeeded: true, buildPassed: true, attempts: 1 })
    expect('review' in r3).toBe(false)

    mockContext.baseCommitSha = undefined
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce(doneWith('Concluí a verificação'))
      .mockResolvedValueOnce(doneWith('Rodei npm test. Resultado: exit code 0, sem erros'))
    const r4 = await execute(undefined, { allowLegacyNoCodeEvidence: true })
    expect(r4).toEqual({
      success: true, response: 'Rodei npm test. Resultado: exit code 0, sem erros ::DONE::',
      hasChanges: false, noChangesNeeded: true, legacyNoCodeChange: true, buildPassed: true, attempts: 1,
    })
    expect('review' in r4).toBe(false)
  })
})

// task-p2-1236 (subtarefa 4) — política configurável do teto dedicado de
// revisão (D1 revisada): o teto vem de `reviewMaxAttempts` (config explícita)
// ou do env `MOTOR_REVIEW_MAX_ATTEMPTS` (default 2; valor ilegível/zero cai no
// default). Prova também que reprovações repetidas dentro do orçamento NÃO
// consomem as tentativas de correção do DEV mesmo com `maxAttempts=1` (estorno
// do while) e que cada reprovação emite re-brief corretivo na MESMA sessão.
describe('WorkerLauncher — política configurável do teto de revisão (task-p2-1236, D1 revisada)', () => {
  let mockContext: PrimitiveContext
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>

  // Mesmos helpers do describe principal (escopo local: as consts de lá são
  // internas ao primeiro describe e não alcançam este bloco novo).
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
    mockContext = {
      taskId: 'task-t7-env',
      subtaskId: 1926,
      executionId: 'exec-t7-env',
      generation: 1,
      projectSlug: 'test-project',
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      branchName: 'motor-v3/task-t7-env/sub-1926/a1',
      agentId: 'test-agent',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }
    mocks.createSession.handler.mockImplementation(async (ctx: PrimitiveContext) => {
      ctx.sessionId = 'sess-t7-env'
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue(gitOk())
    mocks.runBuild.handler.mockResolvedValue({ success: true })
  })

  const runWith = async (launcher: WorkerLauncher, reviewCb: AnalystReviewCallback) =>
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
      reviewCb,
    )

  const rejection = (summary: string): AnalystReviewResult => ({ verdict: 'reprovado', summary, reasons: ['critério não atendido'] })

  it('env MOTOR_REVIEW_MAX_ATTEMPTS=1: primeira reprovação já esgota o teto dedicado — falha única review_attempts_exhausted, sem re-brief terminal, tentativa do DEV intacta', async () => {
    const previous = process.env.MOTOR_REVIEW_MAX_ATTEMPTS
    try {
      process.env.MOTOR_REVIEW_MAX_ATTEMPTS = '1'
      const launcher = new WorkerLauncher({ maxAttempts: 3, timeoutMs: 1000, globalTimeoutMs: 60_000, sandboxRoot: '/tmp/sandbox' })
      mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Entrega 1'))
      const reviewCb = vi.fn<AnalystReviewCallback>(async () => rejection('falta evidência de build'))

      const result = await runWith(launcher, reviewCb)

      expect(reviewCb).toHaveBeenCalledTimes(1)
      expect(result.success).toBe(false)
      expect(result.attempts).toBe(1)
      expect(result.error).toContain('review_attempts_exhausted')
      expect(result.error).toContain('1 rodada(s) de reprovação')
      expect(result.error).toContain('reviewMaxAttempts=1')
      expect(result.error).toContain('Veredito pendente: falta evidência de build')
      expect(result.review).toEqual({
        verdict: 'reprovado', rounds: 1, rejections: 1, reviewMaxAttempts: 1, blockReason: 'review_attempts_exhausted',
      })
      // Bloqueio único: o run encerra no esgotamento — nenhuma rodada extra, nenhum re-brief.
      expect(mocks.waitForCompletion.handler).toHaveBeenCalledTimes(1)
      expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1) // só o briefing original
    } finally {
      if (previous === undefined) delete process.env.MOTOR_REVIEW_MAX_ATTEMPTS
      else process.env.MOTOR_REVIEW_MAX_ATTEMPTS = previous
    }
  })

  it('config explícita reviewMaxAttempts tem precedência sobre o env (env=1, config=2): esgota só na 2ª reprovação, com re-brief na 1ª', async () => {
    const previous = process.env.MOTOR_REVIEW_MAX_ATTEMPTS
    try {
      process.env.MOTOR_REVIEW_MAX_ATTEMPTS = '1'
      const launcher = new WorkerLauncher({
        maxAttempts: 3, reviewMaxAttempts: 2, timeoutMs: 1000, globalTimeoutMs: 60_000, sandboxRoot: '/tmp/sandbox',
      })
      mocks.waitForCompletion.handler
        .mockResolvedValueOnce(doneWith('Entrega 1'))
        .mockResolvedValueOnce(doneWith('Entrega 2'))
      const reviewCb = vi.fn<AnalystReviewCallback>(async () => rejection('reprovado de novo'))

      const result = await runWith(launcher, reviewCb)

      expect(reviewCb).toHaveBeenCalledTimes(2)
      expect(result.success).toBe(false)
      expect(result.review).toMatchObject({ rejections: 2, reviewMaxAttempts: 2, blockReason: 'review_attempts_exhausted' })
      // 1ª reprovação dentro do orçamento emitiu re-brief corretivo (calls: briefing, re-brief, CORREÇÃO OBRIGATÓRIA).
      expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(3)
      expect(String(mocks.sendMessage.handler.mock.calls[1][1].message)).toContain('REPROVADA')
    } finally {
      if (previous === undefined) delete process.env.MOTOR_REVIEW_MAX_ATTEMPTS
      else process.env.MOTOR_REVIEW_MAX_ATTEMPTS = previous
    }
  })

  it('env ilegível ("0") cai no default 2: esgota apenas na 2ª reprovação com reviewMaxAttempts=2', async () => {
    const previous = process.env.MOTOR_REVIEW_MAX_ATTEMPTS
    try {
      process.env.MOTOR_REVIEW_MAX_ATTEMPTS = '0'
      const launcher = new WorkerLauncher({ maxAttempts: 3, timeoutMs: 1000, globalTimeoutMs: 60_000, sandboxRoot: '/tmp/sandbox' })
      mocks.waitForCompletion.handler
        .mockResolvedValueOnce(doneWith('Entrega 1'))
        .mockResolvedValueOnce(doneWith('Entrega 2'))
      const reviewCb = vi.fn<AnalystReviewCallback>(async () => rejection('sem correção real'))

      const result = await runWith(launcher, reviewCb)

      expect(reviewCb).toHaveBeenCalledTimes(2)
      expect(result.success).toBe(false)
      expect(result.review).toMatchObject({ rejections: 2, reviewMaxAttempts: 2, blockReason: 'review_attempts_exhausted' })
    } finally {
      if (previous === undefined) delete process.env.MOTOR_REVIEW_MAX_ATTEMPTS
      else process.env.MOTOR_REVIEW_MAX_ATTEMPTS = previous
    }
  })

  it('reprovações repetidas dentro do orçamento NÃO consomem tentativas do DEV (maxAttempts=1) e emitem re-brief a cada reprovação na mesma sessão', async () => {
    // Teto de DEV apertado de propósito: sem o estorno da política nova,
    // a 1ª reprovação encerraria o run por esgotamento genérico.
    const launcher = new WorkerLauncher({
      maxAttempts: 1, reviewMaxAttempts: 3, timeoutMs: 1000, globalTimeoutMs: 60_000, sandboxRoot: '/tmp/sandbox',
    })
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce(doneWith('Entrega 1'))
      .mockResolvedValueOnce(doneWith('Entrega 2'))
      .mockResolvedValueOnce(doneWith('Entrega 3'))
    // Alterna motivos p/ o fingerprint do re-brief não importar aqui.
    const reviewCb = vi.fn<AnalystReviewCallback>()
      .mockResolvedValueOnce(rejection('ponto A pendente'))
      .mockResolvedValueOnce(rejection('ponto B pendente'))
      .mockResolvedValueOnce({ verdict: 'aprovado' })

    const result = await runWith(launcher, reviewCb)

    expect(result.success).toBe(true)
    expect(result.attempts).toBe(1)
    expect(result.review).toEqual({ verdict: 'aprovado', rounds: 3, rejections: 2 })
    // MESMA sessão em todo o re-work: nenhuma recriação de sessão.
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    // Sequência: briefing, re-brief 1, CORREÇÃO OBRIGATÓRIA 2, re-brief 2, CORREÇÃO OBRIGATÓRIA 3.
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(5)
    const sent = mocks.sendMessage.handler.mock.calls.map((call: unknown[]) => String((call[1] as { message: string }).message))
    expect(sent[1]).toContain('REPROVADA')
    expect(sent[1]).toContain('ponto A pendente')
    expect(sent[3]).toContain('REPROVADA')
    expect(sent[3]).toContain('ponto B pendente')
    expect(sent[2]).toContain('CORREÇÃO OBRIGATÓRIA')
    expect(sent[4]).toContain('CORREÇÃO OBRIGATÓRIA')
  })
})
