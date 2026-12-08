/**
 * task-p2-1236 (subtarefa 2) — Política explícita de orçamento de tentativas de
 * revisão no loop do WorkerLauncher.
 *
 * Cobre os critérios de aceite da política nova:
 *  - reprovação consome `reviewAttempts`/`reviewMaxAttempts` (contador próprio),
 *    NUNCA as tentativas de correção do DEV (`attempts` é estornado);
 *  - esgotado o teto: falha ÚNICA com motivo durável `review_attempts_exhausted`
 *    trazendo veredito pendente, rodadas e modelo — nunca loop silencioso, nunca
 *    o bloqueio genérico `worker_exhausted`;
 *  - cada reprovação dentro do orçamento emite re-brief corretivo na MESMA
 *    sessão ensinando marcadores (::DONE::/::NO_CHANGES::), evidência e
 *    justificativa (lição do incidente 1718);
 *  - registro durável por rodada via hook opcional `onReviewAttempt` (o launcher
 *    é agnóstico de banco; persistir é responsabilidade de quem injeta);
 *  - fail-open D2 intacto: unavailable NÃO consome o orçamento de revisão;
 *  - timeout global continua limitando o re-work mesmo com teto folgado.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { WorkerLauncher, type AnalystReviewCallback, type ReviewAttemptRecord } from '../src/worker-launcher/WorkerLauncher.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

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

describe('WorkerLauncher — orçamento dedicado de tentativas de revisão (task-p2-1236)', () => {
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

  const makeLauncher = (overrides: Record<string, unknown> = {}) =>
    new WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 1000,
      globalTimeoutMs: 60_000,
      sandboxRoot: '/tmp/sandbox',
      ...overrides,
    })

  const executeWith = (
    launcher: WorkerLauncher,
    reviewCb?: AnalystReviewCallback,
    models: string[] = [],
  ) =>
    launcher.executeTask(
      mockContext,
      'Implementar X',
      models,
      undefined,
      undefined,
      false,
      undefined,
      false,
      null,
      reviewCb,
    )

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js')

    mockContext = {
      taskId: 'task-budget',
      subtaskId: 1976,
      executionId: 'exec-budget',
      generation: 1,
      projectSlug: 'test-project',
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      branchName: 'motor-v2/1236/1976/a1',
      agentId: 'test-agent',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }

    mocks.createSession.handler.mockImplementation(async (ctx: PrimitiveContext) => {
      ctx.sessionId = 'sess-budget'
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue(gitOk())
    mocks.runBuild.handler.mockResolvedValue({ success: true })
  })

  const alwaysRejected = (summary: string): AnalystReviewCallback =>
    vi.fn<AnalystReviewCallback>(async () => ({
      verdict: 'reprovado',
      summary,
      reasons: ['falta evidência por item'],
      guidance: ['listar comandos e resultados'],
    }))

  it('duas reprovações seguidas (maxAttempts=3, reviewMaxAttempts=2) NÃO queimam as tentativas de correção do DEV', async () => {
    const launcher = makeLauncher({ maxAttempts: 3, reviewMaxAttempts: 2 })
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Entrega sempre igual'))
    const reviewCb = alwaysRejected('continua sem evidência')

    const result = await executeWith(launcher, reviewCb)

    // Falha única terminal no 2º veredito reprovado; sem 3ª rodada silenciosa.
    expect(reviewCb).toHaveBeenCalledTimes(2)
    expect(result.success).toBe(false)
    // O budget do DEV permanece intacto: a 2ª iteração é re-work estornado.
    expect(result.attempts).toBe(1)
    // Re-work acontece na MESMA sessão (createSession não se repete).
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
  })

  it('esgotado reviewMaxAttempts: motivo durável review_attempts_exhausted com veredito pendente, rodadas e modelo; worker_exhausted NÃO é roteado', async () => {
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue({ governed: true }) }
    const launcher = makeLauncher({ maxAttempts: 3, reviewMaxAttempts: 2, governedFailureHandler })
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Entrega teimosa'))
    const reviewCb = alwaysRejected('persiste sem evidência')

    const result = await executeWith(launcher, reviewCb, ['gpt-5.6-sol'])

    expect(result.success).toBe(false)
    expect(result.error).toContain('review_attempts_exhausted')
    expect(result.error).toContain('persiste sem evidência')
    expect(result.error).toContain('2 rodada(s)')
    expect(result.error).toContain('rodadas totais de revisão: 2')
    expect(result.error).toContain('gpt-5.6-sol')
    expect(result.error).toContain('reviewMaxAttempts=2')
    // Motivo distinto do bloqueio genérico: nem o texto nem o roteamento de
    // exaustão do worker podem aparecer aqui.
    expect(result.error).not.toContain('Esgotado número máximo de tentativas')
    expect(governedFailureHandler.handleFailure).not.toHaveBeenCalled()
    expect(result.model).toBe('gpt-5.6-sol')
    expect(result.review).toEqual({
      verdict: 'reprovado',
      rounds: 2,
      rejections: 2,
      reviewMaxAttempts: 2,
      blockReason: 'review_attempts_exhausted',
    })
  })

  it('cada reprovação dentro do orçamento emite re-brief corretivo na mesma sessão (marcadores, evidência, justificativa); a terminal NÃO emite', async () => {
    const launcher = makeLauncher({ maxAttempts: 5, reviewMaxAttempts: 3 })
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Entrega repetida'))
    const reviewCb = alwaysRejected('relatório raso')

    const result = await executeWith(launcher, reviewCb)

    // 3 reprovações: re-brief nas rodadas 1 e 2 (dentro do orçamento); a 3ª
    // esgota o teto e encerra o run — sem re-brief, sem 4ª rodada.
    expect(reviewCb).toHaveBeenCalledTimes(3)
    expect(result.success).toBe(false)
    expect(result.error).toContain('review_attempts_exhausted')
    expect(result.attempts).toBe(1)

    const messages = mocks.sendMessage.handler.mock.calls.map((c: unknown[]) => String((c[1] as { message: string }).message))
    const rebriefs = messages.filter((m: string) => m.includes('REPROVADA'))
    expect(rebriefs).toHaveLength(2)
    for (const rebrief of rebriefs) {
      // Protocolo exigido pelo gate ensinado ANTES de ser cobrado (1718):
      expect(rebrief).toContain('::DONE::')
      expect(rebrief).toContain('::NO_CHANGES::')
      expect(rebrief).toContain('evidência por extenso')
      expect(rebrief).toContain('justificativa')
      expect(rebrief).toContain('relatório raso')
      expect(rebrief).toContain('Orientação do revisor: listar comandos e resultados')
    }
    // Os briefings seguintes seguem com CORREÇÃO OBRIGATÓRIA (correctiveContext).
    const briefs = messages.filter((m: string) => m.includes('CORREÇÃO OBRIGATÓRIA'))
    expect(briefs.length).toBeGreaterThanOrEqual(2)
  })

  it('hook onReviewAttempt recebe uma linha por rodada (rejected com feedback/devJustification; budgetExhausted na terminal) e o contexto', async () => {
    const records: ReviewAttemptRecord[] = []
    const launcher = makeLauncher({
      maxAttempts: 3,
      reviewMaxAttempts: 2,
      onReviewAttempt: (record: ReviewAttemptRecord) => { records.push(record) },
    })
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Mesma entrega'))
    const reviewCb = alwaysRejected('sem comando de validação')

    await executeWith(launcher, reviewCb, ['qwen4'])

    expect(records).toHaveLength(2)
    expect(records[0]).toMatchObject({
      round: 1,
      outcome: 'rejected',
      model: 'qwen4',
    })
    expect(records[0]!.feedback).toContain('sem comando de validação')
    expect(records[0]!.feedback).toContain('falta evidência por item')
    // Rodada 1: ainda não houve reprovação anterior — sem justificativa.
    expect(records[0]!.devJustification).toBeNull()
    // Fingerprint inalterado na rodada 2 → DEV discutiu em vez de corrigir:
    // a justificativa vai anexada ao registro da rodada terminal.
    expect(records[1]!.devJustification).toContain('Mesma entrega')
    expect(records[0]!.budgetExhausted).toBeUndefined()
    expect(records[1]).toMatchObject({ round: 2, outcome: 'rejected', budgetExhausted: true })
  })

  it('hook registra também aprovado/unavailable; sem hook o loop funciona normalmente', async () => {
    const records: ReviewAttemptRecord[] = []
    const launcher = makeLauncher({ onReviewAttempt: (r: ReviewAttemptRecord) => { records.push(r) } })
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Entrega boa'))
    await executeWith(launcher, vi.fn<AnalystReviewCallback>(async () => ({ verdict: 'aprovado', confidenceEffective: 90 })))
    expect(records).toEqual([{ round: 1, outcome: 'approved' }])

    records.length = 0
    const launcher2 = makeLauncher({ onReviewAttempt: (r: ReviewAttemptRecord) => { records.push(r) } })
    await executeWith(launcher2, vi.fn<AnalystReviewCallback>(async () => ({ verdict: 'unavailable', error: 'revisor fora do ar' })))
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ round: 1, outcome: 'unavailable' })
    expect(records[0]!.feedback).toContain('revisor fora do ar')

    // Sem hook: nada quebra (nenhum registro, mesmo comportamento).
    const launcher3 = makeLauncher({ reviewMaxAttempts: 1 })
    const r3 = await executeWith(launcher3, alwaysRejected('sem hook e sem teto'))
    expect(r3.success).toBe(false)
    expect(r3.error).toContain('review_attempts_exhausted')
  })

  it('erro do hook NUNCA derruba o run (fail-safe: warn + revisão segue)', async () => {
    const launcher = makeLauncher({
      onReviewAttempt: () => { throw new Error('banco indisponível') },
    })
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Entrega aprovável'))
    const result = await executeWith(launcher, vi.fn<AnalystReviewCallback>(async () => ({ verdict: 'aprovado' })))

    expect(result.success).toBe(true)
    expect(result.review).toEqual({ verdict: 'aprovado', rounds: 1 })
    expect(mockContext.logger?.warn).toHaveBeenCalledWith(
      expect.stringContaining('onReviewAttempt'),
      expect.objectContaining({ outcome: 'approved' }),
    )
  })

  it('fail-open D2 intacto: unavailable NÃO consome o orçamento de revisão; reprovação com reviewMaxAttempts=1 esgota na primeira', async () => {
    const launcher = makeLauncher({ maxAttempts: 3, reviewMaxAttempts: 1 })
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Entrega ok'))

    // unavailable → proceed imediato (fail-open), orçamento intacto.
    const rUnavail = await executeWith(launcher, vi.fn<AnalystReviewCallback>(async () => ({
      verdict: 'unavailable', error: 'timeout do revisor',
    })))
    expect(rUnavail.success).toBe(true)
    expect(rUnavail.review).toEqual({ verdict: 'unavailable', rounds: 1, error: 'timeout do revisor' })

    // reprovação #1 já atinge reviewMaxAttempts=1 → falha única durável.
    const rRej = await executeWith(launcher, alwaysRejected('reprovado único'))
    expect(rRej.success).toBe(false)
    expect(rRej.error).toContain('review_attempts_exhausted')
    expect(rRej.review).toMatchObject({ rejections: 1, reviewMaxAttempts: 1, blockReason: 'review_attempts_exhausted' })
  })

  it('timeout global continua limitando o re-work mesmo com orçamento de revisão folgado', async () => {
    // globalTimeoutMs=50; o re-brief da 1ª reprovação demora 120ms — o loop
    // estoura o orçamento global ANTES de nova rodada, com teto de revisão 9.
    const launcher = makeLauncher({ maxAttempts: 3, reviewMaxAttempts: 9, globalTimeoutMs: 50 })
    mocks.waitForCompletion.handler.mockResolvedValue(doneWith('Entrega lenta a corrigir'))
    mocks.sendMessage.handler.mockImplementation(async (ctx: PrimitiveContext, args: { message: string }) => {
      if (args.message.includes('REPROVADA')) await new Promise((r) => setTimeout(r, 120))
      void ctx
      return { success: true }
    })
    const reviewCb = alwaysRejected('reprovações em série')

    const result = await executeWith(launcher, reviewCb)

    expect(result.success).toBe(false)
    expect(result.error).toContain('Timeout global')
    // Não é o motivo de revisão: o limitador aqui foi o orçamento global.
    expect(result.error).not.toContain('review_attempts_exhausted')
    // Apenas 1 rodada de revisão aconteceu (a 2ª foi barrada pelo timeout).
    expect(reviewCb).toHaveBeenCalledTimes(1)
  })
})
