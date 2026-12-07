// @vitest-environment node
// ---------------------------------------------------------------------------
// T8/ST3 (task-p2-1213, subtarefa 3) — auditoria da revisão nos 3 destinos:
// operationLogger (motor_operation_log), feed (tarefa_eventos) e chat
// (tarefa_chats) por rodada. Fakes capturando args (critério de aceite);
// operationId PRÓPRIO da revisão (distinto do pipeline; sem colisão em
// UNIQUE(operation_id,sequence) entre rodadas); fail-open D2 (falha simulada
// em cada destino devolve o MESMO veredito e vira warning).
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import {
  buildReviewChatSummary,
  createReviewWiringCallback,
  recordReviewRoundAudit,
  reviewChatMarker,
  REVIEW_AUDIT_CHAT_WARNING,
  REVIEW_AUDIT_FEED_EVENT,
  REVIEW_AUDIT_FEED_WARNING,
  REVIEW_AUDIT_LOG_WARNING,
  REVIEW_AUDIT_PRIMITIVE_CODE,
  REVIEW_REJECTION_DISABLED_WARNING,
  type ReviewAuditConfig,
  type ReviewRunnerPort,
} from '../src/review/reviewWiring.js'
import type { ReviewRoundOutcome } from '../src/review/SubtaskReviewRunner.js'
import type { OperationLogEntry } from '../src/commands/OperationLogger.js'
import type { PrimitiveContext } from '../src/primitives/types.js'
import type { AnalystReviewRequest } from '../src/worker-launcher/WorkerLauncher.js'

// ---------------------------------------------------------------------------
// Fixtures (mesma forma de review-wiring.test.ts)
// ---------------------------------------------------------------------------

const context: PrimitiveContext = {
  taskId: 'task-t8-1213',
  databaseTaskId: 1213,
  projectId: 1,
  subtaskId: 1952,
  executionId: 'exec-t8-1',
  generation: 2,
  projectSlug: 'biblioteca-global',
  repoPath: '/repo',
  worktreePath: '/worktree',
  branchName: 'motor-v3/task-t8-1213/sub-1952/a1',
  agentId: 'dev-agent',
  db: {},
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}

const diffRequest: AnalystReviewRequest = {
  round: 1,
  devResponse: 'Implementei e validei ::DONE::',
  hasChanges: true,
  materialKind: 'diff',
}

const relatorioRequest: AnalystReviewRequest = {
  round: 1,
  devResponse: 'npx vitest run: 34 passed ::DONE:: ::NO_CHANGES::',
  hasChanges: false,
  materialKind: 'relatorio',
  noChangesDeclared: true,
}

function makeOutcome(params: {
  verdict?: 'aprovado' | 'reprovado' | 'unavailable'
  confidence?: number
  summary?: string
  divergent?: boolean
  warnings?: string[]
  error?: string
} = {}): ReviewRoundOutcome {
  const verdict = params.verdict ?? 'aprovado'
  const parsed = verdict === 'unavailable'
    ? null
    : {
        verdict,
        confidence: params.confidence ?? 85,
        summary: params.summary ?? `Resumo da rodada (${verdict}).`,
        reasons: [],
        guidance: '',
        criteria: [],
        raw: 'raw',
        confidenceJustification: '',
      }
  return {
    resolution: {
      effective_verdict: verdict,
      effective_confidence: params.confidence ?? 85,
      opinions: [],
      divergent: params.divergent ?? false,
      warnings: params.warnings ?? [],
      second_opinion: null,
    },
    firstOpinion: {
      available: verdict !== 'unavailable',
      verdict,
      confidence: parsed?.confidence ?? null,
      model: verdict === 'unavailable' ? null : 'modelo-a',
      parsed,
      attemptsMade: verdict === 'unavailable' ? 3 : 1,
      modelsTried: ['modelo-a', 'modelo-b', 'modelo-c'],
      ...(params.error ? { error: params.error } : {}),
    },
    secondOpinion: null,
    runnerWarnings: [],
    warnings: params.warnings ?? [],
    remindersSent: 0,
  }
}

interface RunnerStub extends ReviewRunnerPort {
  runReviewRound: ReturnType<typeof vi.fn>
  persistRound: ReturnType<typeof vi.fn>
}

function makeRunner(outcome: ReviewRoundOutcome | Error): RunnerStub {
  const runReviewRound = vi.fn(async () => {
    if (outcome instanceof Error) throw outcome
    return outcome
  })
  const persistRound = vi.fn(async () => ({ closeReason: 'review_approved', sessionStatus: 'completed', rowsInserted: 1, sessionKeys: [], events: [] }))
  return { runReviewRound, persistRound }
}

function makeFlagDb(): { query: ReturnType<typeof vi.fn> } {
  const query = vi.fn(async () => [[{ valor: '1' }], []])
  return { query: query as unknown as ReturnType<typeof vi.fn> }
}

interface AuditFakes {
  audit: ReviewAuditConfig
  append: ReturnType<typeof vi.fn>
  recordEvent: ReturnType<typeof vi.fn>
  notifyReview: ReturnType<typeof vi.fn>
}

function makeAuditFakes(overrides: {
  appendError?: Error
  recordEventError?: Error
  notifyReviewError?: Error
} = {}): AuditFakes {
  const append = vi.fn(async (entry: OperationLogEntry) => {
    if (overrides.appendError) throw overrides.appendError
    void entry
  })
  const recordEvent = vi.fn(async (_evento: string, _payload: Record<string, unknown>) => {
    if (overrides.recordEventError) throw overrides.recordEventError
  })
  const notifyReview = vi.fn(async (_input: { taskId: string; marker: string; summary: string }) => {
    if (overrides.notifyReviewError) throw overrides.notifyReviewError
  })
  return { audit: { log: { append }, recordEvent, humanNotifier: { notifyReview } }, append, recordEvent, notifyReview }
}

function makeCallback(outcome: ReviewRoundOutcome | Error, audit?: ReviewAuditConfig) {
  return createReviewWiringCallback({
    runner: makeRunner(outcome),
    pool: makeFlagDb() as never,
    ...(audit ? { audit } : {}),
    gitDiff: async () => ({ material: 'diff --git a/x b/x\n+x', filesChanged: ['x'] }),
  })
}

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

describe('recordReviewRoundAudit — rodada produz os 3 registros com args consistentes', () => {
  it('aprovado: persistRound + operationLogger + feed + chat com subtaskId/round/verdict consistentes', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado', confidence: 78 }))
    const fakes = makeAuditFakes()
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb() as never,
      audit: fakes.audit,
      gitDiff: async () => ({ material: 'diff', filesChanged: ['x'] }),
    })

    const result = await callback(diffRequest, context)

    expect(result.verdict).toBe('aprovado')
    // 1 linha em motor_subtask_reviews (persistRound, ST2)
    expect(runner.persistRound).toHaveBeenCalledOnce()
    // 1 append no operationLogger
    expect(fakes.append).toHaveBeenCalledOnce()
    const entry = fakes.append.mock.calls[0]![0] as OperationLogEntry
    expect(entry.phase).toBe('primitive')
    expect(entry.outcome).toBe('succeeded')
    expect(entry.primitiveCode).toBe(REVIEW_AUDIT_PRIMITIVE_CODE)
    expect(entry.primitiveCode).toBe('analyst_review')
    expect(entry.sequence).toBe(1)
    expect(entry.taskId).toBe('task-t8-1213')
    expect(entry.subtaskId).toBe(1952)
    expect(entry.result).toMatchObject({
      subtaskId: 1952,
      executionId: 'exec-t8-1',
      round: 1,
      verdict: 'aprovado',
      confidenceEffective: 78,
      materialKind: 'diff',
    })
    expect(Array.isArray(entry.result?.warnings)).toBe(true)
    // 1 evento no feed
    expect(fakes.recordEvent).toHaveBeenCalledOnce()
    expect(fakes.recordEvent.mock.calls[0]![0]).toBe(REVIEW_AUDIT_FEED_EVENT)
    expect(fakes.recordEvent.mock.calls[0]![0]).toBe('subtask_review_recorded')
    expect(fakes.recordEvent.mock.calls[0]![1]).toMatchObject({
      subtaskId: 1952,
      executionId: 'exec-t8-1',
      round: 1,
      verdict: 'aprovado',
      confidenceEffective: 78,
      materialKind: 'diff',
      divergent: false,
    })
    // 1 mensagem no chat da tarefa
    expect(fakes.notifyReview).toHaveBeenCalledOnce()
    const chatInput = fakes.notifyReview.mock.calls[0]![0] as { taskId: string; marker: string; summary: string }
    expect(chatInput.taskId).toBe('task-t8-1213')
    expect(chatInput.marker).toBe('[review-1952-1]')
    expect(chatInput.summary).toContain('aprovado')
    expect(chatInput.summary).toContain('78%')
    expect(chatInput.summary).toContain('Resumo da rodada (aprovado).')
    expect(chatInput.summary).toContain(reviewChatMarker(1952, 1))
  })

  it('D3 sem código (materialKind relatorio): revisão auditada mesmo sem diff', async () => {
    const fakes = makeAuditFakes()
    const callback = makeCallback(makeOutcome({ verdict: 'aprovado', summary: 'Validação executada.' }), fakes.audit)

    const result = await callback(relatorioRequest, context)

    expect(result.verdict).toBe('aprovado')
    const entry = fakes.append.mock.calls[0]![0] as OperationLogEntry
    expect(entry.result?.materialKind).toBe('relatorio')
    expect(fakes.recordEvent.mock.calls[0]![1]).toMatchObject({ materialKind: 'relatorio' })
    const chatInput = fakes.notifyReview.mock.calls[0]![0] as { summary: string }
    expect(chatInput.summary).toContain('relatório do DEV')
  })

  it('unavailable: trilha com outcome failed e veredito unavailable', async () => {
    const fakes = makeAuditFakes()
    const callback = makeCallback(makeOutcome({ verdict: 'unavailable', error: 'Cadeia esgotada' }), fakes.audit)

    const result = await callback(diffRequest, context)

    expect(result.verdict).toBe('unavailable')
    const entry = fakes.append.mock.calls[0]![0] as OperationLogEntry
    expect(entry.outcome).toBe('failed')
    expect(entry.result?.verdict).toBe('unavailable')
    expect(fakes.recordEvent.mock.calls[0]![1]).toMatchObject({ verdict: 'unavailable' })
  })

  it('divergent=true: feed e resumo de chat registram a divergência', async () => {
    const fakes = makeAuditFakes()
    const callback = makeCallback(makeOutcome({ verdict: 'aprovado', divergent: true }), fakes.audit)

    await callback(diffRequest, context)

    expect(fakes.recordEvent.mock.calls[0]![1]).toMatchObject({ divergent: true })
    const chatInput = fakes.notifyReview.mock.calls[0]![0] as { summary: string }
    expect(chatInput.summary).toContain('divergiram')
  })

  it('reprovado (flag de rejeição ligada): veredito preservado e chat diz "DEV notificado na própria sessão"', async () => {
    const fakes = makeAuditFakes()
    const callback = makeCallback(makeOutcome({ verdict: 'reprovado', confidence: 40 }), fakes.audit)

    const result = await callback(diffRequest, context)

    expect(result.verdict).toBe('reprovado')
    const entry = fakes.append.mock.calls[0]![0] as OperationLogEntry
    expect(entry.outcome).toBe('succeeded')
    expect(entry.result?.verdict).toBe('reprovado')
    const chatInput = fakes.notifyReview.mock.calls[0]![0] as { summary: string }
    expect(chatInput.summary).toContain('DEV notificado na própria sessão')
  })

  it('reprovado + flag desligada: auditoria guarda o veredito REAL e warnings mesclam com rejeicao_desativada', async () => {
    const query = vi.fn(async () => [[{ valor: '0' }], []])
    const fakes = makeAuditFakes()
    const callback = createReviewWiringCallback({
      runner: makeRunner(makeOutcome({ verdict: 'reprovado', confidence: 40 })),
      pool: { query } as never,
      audit: fakes.audit,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    const result = await callback(diffRequest, context)

    expect(result.verdict).toBe('unavailable')
    expect(result.warnings).toContain(REVIEW_REJECTION_DISABLED_WARNING)
    // A auditoria registra o veredito REAL (reprovado), não o mapeado.
    const entry = fakes.append.mock.calls[0]![0] as OperationLogEntry
    expect(entry.result?.verdict).toBe('reprovado')
    expect(fakes.recordEvent.mock.calls[0]![1]).toMatchObject({ verdict: 'reprovado' })
  })
})

describe('operationId próprio da revisão — distinto do pipeline e sem colisão entre rodadas', () => {
  it('operationId é UUID distinto do operationId do pipeline', async () => {
    const fakes = makeAuditFakes()
    const callback = makeCallback(makeOutcome(), fakes.audit)
    const pipelineOperationId = '11111111-2222-3333-4444-555555555555'

    await callback(diffRequest, context)

    const entry = fakes.append.mock.calls[0]![0] as OperationLogEntry
    expect(entry.operationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    expect(entry.operationId).not.toBe(pipelineOperationId)
    expect(entry.messageType).toBe('review_audit')
    expect(entry.messageId).toBe('exec-t8-1')
  })

  it('múltiplas rodadas da MESMA execução: mesmo operationId, sequence = rodada (UNIQUE sem colisão)', async () => {
    const runner = makeRunner(makeOutcome())
    const fakes = makeAuditFakes()
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb() as never,
      audit: fakes.audit,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    await callback({ ...diffRequest, round: 1 }, context)
    await callback({ ...diffRequest, round: 2 }, context)
    await callback({ ...diffRequest, round: 3 }, context)

    const entries = fakes.append.mock.calls.map(call => call[0] as OperationLogEntry)
    expect(entries).toHaveLength(3)
    const operationIds = new Set(entries.map(entry => entry.operationId))
    expect(operationIds.size).toBe(1)
    const sequences = entries.map(entry => entry.sequence)
    expect(sequences).toEqual([1, 2, 3])
    // Pares (operation_id, sequence) distintos — sem colisão no UNIQUE.
    const pairs = new Set(entries.map(entry => `${entry.operationId}:${entry.sequence}`))
    expect(pairs.size).toBe(3)
    expect(entries.map(entry => entry.result?.round)).toEqual([1, 2, 3])
  })

  it('execuções de revisão distintas (factory calls distintas) geram operationIds distintos', async () => {
    const fakesA = makeAuditFakes()
    const fakesB = makeAuditFakes()
    await makeCallback(makeOutcome(), fakesA.audit)(diffRequest, context)
    await makeCallback(makeOutcome(), fakesB.audit)(diffRequest, context)

    const idA = (fakesA.append.mock.calls[0]![0] as OperationLogEntry).operationId
    const idB = (fakesB.append.mock.calls[0]![0] as OperationLogEntry).operationId
    expect(idA).toMatch(/^[0-9a-f-]{36}$/i)
    expect(idB).toMatch(/^[0-9a-f-]{36}$/i)
    expect(idA).not.toBe(idB)
  })
})

describe('fail-open D2 — falha de auditoria nunca altera o veredito devolvido', () => {
  it('falha no operationLogger: mesmo veredito + warning audit_operation_log_failed; feed e chat seguem', async () => {
    const fakes = makeAuditFakes({ appendError: new Error('mysql fora') })
    const callback = makeCallback(makeOutcome({ verdict: 'aprovado' }), fakes.audit)

    const result = await callback(diffRequest, context)

    expect(result.verdict).toBe('aprovado')
    expect(result.confidenceEffective).toBe(85)
    expect(result.warnings).toContain(REVIEW_AUDIT_LOG_WARNING)
    expect(fakes.recordEvent).toHaveBeenCalledOnce()
    expect(fakes.notifyReview).toHaveBeenCalledOnce()
  })

  it('falha no recordEvent: mesmo veredito + warning audit_feed_failed', async () => {
    const fakes = makeAuditFakes({ recordEventError: new Error('feed fora') })
    const callback = makeCallback(makeOutcome({ verdict: 'aprovado' }), fakes.audit)

    const result = await callback(diffRequest, context)

    expect(result.verdict).toBe('aprovado')
    expect(result.warnings).toContain(REVIEW_AUDIT_FEED_WARNING)
    expect(fakes.append).toHaveBeenCalledOnce()
    expect(fakes.notifyReview).toHaveBeenCalledOnce()
  })

  it('falha no humanNotifier: mesmo veredito + warning audit_chat_failed', async () => {
    const fakes = makeAuditFakes({ notifyReviewError: new Error('chat fora') })
    const callback = makeCallback(makeOutcome({ verdict: 'reprovado', confidence: 30 }), fakes.audit)

    const result = await callback(diffRequest, context)

    expect(result.verdict).toBe('reprovado')
    expect(result.warnings).toContain(REVIEW_AUDIT_CHAT_WARNING)
    expect(fakes.append).toHaveBeenCalledOnce()
    expect(fakes.recordEvent).toHaveBeenCalledOnce()
  })

  it('falha nos 3 destinos: veredito idêntico ao sem auditoria, 3 warnings, sem throw', async () => {
    const outcome = makeOutcome({ verdict: 'aprovado', confidence: 66 })
    const semAuditoria = makeCallback(outcome)
    const esperado = await semAuditoria(diffRequest, context)

    const fakes = makeAuditFakes({
      appendError: new Error('a'),
      recordEventError: new Error('b'),
      notifyReviewError: new Error('c'),
    })
    const callback = makeCallback(makeOutcome({ verdict: 'aprovado', confidence: 66 }), fakes.audit)
    const result = await callback(diffRequest, context)

    expect(result.verdict).toBe(esperado.verdict)
    expect(result.confidenceEffective).toBe(esperado.confidenceEffective)
    expect(result.warnings).toEqual(
      expect.arrayContaining([REVIEW_AUDIT_LOG_WARNING, REVIEW_AUDIT_FEED_WARNING, REVIEW_AUDIT_CHAT_WARNING]),
    )
  })

  it('sem audit deps: no-op total — paridade byte a byte com o fluxo atual', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado', confidence: 90 }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb() as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    const result = await callback(diffRequest, context)

    expect(result).toEqual({ verdict: 'aprovado', confidenceEffective: 90, summary: 'Resumo da rodada (aprovado).' })
  })
})

describe('recordReviewRoundAudit — unidade', () => {
  it('reviewChatMarker: delimitado entre colchetes e estável por subtaskId+rodada', () => {
    expect(reviewChatMarker(1952, 1)).toBe('[review-1952-1]')
    expect(reviewChatMarker(1952, 1)).toBe(reviewChatMarker(1952, 1))
    // Colchete evita colisão de substring: o marcador completo
    // '[review-5-1]' NÃO está contido em '[review-5-10]'.
    expect(reviewChatMarker(5, 10)).not.toContain(reviewChatMarker(5, 1))
  })

  it('buildReviewChatSummary: reprovação informa notificação do DEV; aprovação não', () => {
    const reprovado = buildReviewChatSummary({
      subtaskId: 7, round: 2, verdict: 'reprovado', confidenceEffective: 40,
      summary: 'critério descoberto', materialKind: 'diff',
    })
    expect(reprovado).toContain('DEV notificado na própria sessão')
    expect(reprovado).toContain('**Veredito:** reprovado')
    expect(reprovado).toContain('40%')
    const aprovado = buildReviewChatSummary({
      subtaskId: 7, round: 2, verdict: 'aprovado', confidenceEffective: 90,
      summary: 'tudo certo', materialKind: 'diff',
    })
    expect(aprovado).not.toContain('DEV notificado')
    expect(aprovado).toContain('90%')
  })

  it('sem audit config: retorna sem warnings e sem tocar nenhuma porta', async () => {
    const warnings = await recordReviewRoundAudit({
      operationId: 'op-1',
      context,
      subtaskId: 1952,
      round: 1,
      materialKind: 'diff',
      outcome: makeOutcome(),
    })
    expect(warnings).toEqual([])
  })
})
