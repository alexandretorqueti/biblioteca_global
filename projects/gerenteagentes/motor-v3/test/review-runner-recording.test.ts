// @vitest-environment node
// ---------------------------------------------------------------------------
// T6/ST4 — SubtaskReviewRunner.persistRound / closeReviewSession: registros da
// rodada em `motor_subtask_reviews` (uma INSERT por opinião, §5/migration 0119),
// sessão revisora em `motor_agent_sessions` (upsert padrão development de
// start.ts + fechamento close_reason review_* mapeado do veredito efetivo — D2)
// e emissão best-effort dos códigos §6 via emissor T9 (falha de emissão nunca
// altera o resultado da rodada). Console 100% stubbed; pool fake captura o SQL.
// ---------------------------------------------------------------------------
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SubtaskReviewRunner,
  reviewCloseReasonFor,
  type ReviewConsoleApi,
  type ReviewConsoleSession,
  type ReviewConsoleSessionStatus,
  type RunReviewRoundInput,
} from '../src/review/SubtaskReviewRunner.js'
import type { ReviewEventInput } from '../src/review/review-event-emitter.js'

/** Registro mínimo de um evento capturado pelo emissor fake. */
type ReviewEventInputLike = {
  eventCode: string
  payload: Record<string, unknown> | null
  taskId: string | null
}

// ---------------------------------------------------------------------------
// Fixtures (mesmo contrato dos testes de cadeia/rodada)
// ---------------------------------------------------------------------------

function review(params: {
  verdict?: string
  confidence: number
  resumo?: string
  justification?: string
  blocks?: Array<{ criterio: string; pergunta?: string; evidencia?: string }>
  motivos?: string[]
  orientacoes?: string
}): string {
  const lines: string[] = [
    `VEREDITO: ${params.verdict ?? 'aprovado'}`,
    `CONFIANÇA: ${params.confidence}`,
    `RESUMO: ${params.resumo ?? 'Material pequeno, legível e verificável no diff.'}`,
  ]
  if (params.motivos && params.motivos.length > 0) {
    lines.push('MOTIVOS:', ...params.motivos.map(m => `- ${m}`))
  }
  if (params.orientacoes) lines.push(`ORIENTACOES_PARA_O_DEV: ${params.orientacoes}`)
  for (const block of params.blocks ?? []) {
    lines.push('PERGUNTA_POR_CRITERIO:', `CRITERIO: ${block.criterio}`)
    if (block.pergunta) lines.push(`PERGUNTA: ${block.pergunta}`)
    if (block.evidencia) lines.push(`EVIDENCIA: ${block.evidencia}`)
  }
  if (params.justification) lines.push(`JUSTIFICATIVA_DA_CONFIANCA: ${params.justification}`)
  return lines.join('\n')
}

const DIFF_MATERIAL = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' linha antiga',
  '+alpha beta gamma',
  '+delta epsilon',
].join('\n')

/** Pool fake mysql2: captura toda chamada (sql, params) e responde OkPacket. */
function makeDb(chainModels: string[]) {
  const calls: { sql: string; params: readonly unknown[] }[] = []
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    calls.push({ sql, params })
    if (sql.includes('project_model_selection')) {
      return [chainModels.map(model => ({ model })), []]
    }
    if (sql.includes('motor_configuracoes')) {
      return [[{ valor: 'true' }], []]
    }
    if (sql.trimStart().toUpperCase().startsWith('UPDATE')) {
      return [{ affectedRows: 1 }, []]
    }
    return [{ affectedRows: 1, insertId: 1 }, []]
  })
  return { query, calls }
}

interface ConsoleStubOptions {
  responses: Array<ReviewConsoleSessionStatus | Error>
  fallback?: ReviewConsoleSessionStatus | Error
  /** `agentId` devolvido pelo Console — deliberadamente DIFERENTE do input. */
  consoleAgentId?: string
}

function makeConsole(options: ConsoleStubOptions) {
  let statusCall = 0
  let sessionCall = 0
  const createSession = vi.fn(async (input: {
    key: string
    agentId: string
    model?: string
    metadata: Record<string, unknown>
  }): Promise<ReviewConsoleSession> => {
    sessionCall++
    return {
      sessionId: `sess-${sessionCall}`,
      sessionKey: input.key,
      agentId: options.consoleAgentId ?? 'agente-dev-NAO-PODE-APARECER',
    }
  })
  const sendMessage = vi.fn(async () => {})
  const getSessionStatus = vi.fn(async (): Promise<ReviewConsoleSessionStatus> => {
    const index = statusCall++
    const produced = options.responses[index] ?? options.fallback
    if (produced === undefined) throw new Error('stub de status esgotado sem fallback')
    if (produced instanceof Error) throw produced
    return produced
  })
  const consoleApi: ReviewConsoleApi = { createSession, sendMessage, getSessionStatus }
  return { consoleApi, createSession, sendMessage, getSessionStatus }
}

const complete = (text: string): ReviewConsoleSessionStatus => ({ isComplete: true, lastResponse: text })
const failed = (error: string): ReviewConsoleSessionStatus => ({ isComplete: false, isFailed: true, error })

function roundInput(overrides: Partial<RunReviewRoundInput> = {}): RunReviewRoundInput {
  return {
    projectSlug: 'biblioteca',
    agentId: 'agente-analista',
    subtaskId: 777,
    round: 1,
    prompt: 'REVISÃO (1ª opinião): analise o material e responda no contrato.',
    criterios: [],
    material: DIFF_MATERIAL,
    materialKind: 'diff',
    ...overrides,
  } as RunReviewRoundInput
}

const fastConfig = { pollIntervalMs: 1, timeoutMs: 5_000 }
const flagOn = async () => true

afterEach(() => {
  delete process.env.MOTOR_SUBTASK_REVIEW_MIN_CONFIDENCE
  delete process.env.MOTOR_REVIEW_ATTEMPTS_PER_MODEL
})

// ---------------------------------------------------------------------------
// Helpers de inspeção do SQL capturado
// ---------------------------------------------------------------------------

const COLUMN_LIST_RE = /\(([^)]*)\)\s*VALUES/i

/** Monta `{ coluna: valor }` a partir do SQL de INSERT e dos params capturados. */
function insertRow(call: { sql: string; params: readonly unknown[] }): Record<string, unknown> {
  const match = COLUMN_LIST_RE.exec(call.sql)
  expect(match, 'INSERT deveria ter lista de colunas antes de VALUES').not.toBeNull()
  const columns = match![1]!.split(',').map(column => column.trim())
  // `created_at` usa NOW() inline (sem placeholder): params cobre as demais.
  const row: Record<string, unknown> = {}
  columns.forEach((column, index) => {
    if (index < call.params.length) row[column] = call.params[index]
  })
  return row
}

function callsFor(db: { calls: { sql: string; params: readonly unknown[] }[] }, needle: string) {
  return db.calls.filter(call => call.sql.includes(needle))
}

/** Emissor fake (contrato T9): captura inputs e devolve resultado ignorável. */
function makeEmitter(options: { throws?: Error } = {}) {
  const emitted: ReviewEventInputLike[] = []
  const emitEvent = vi.fn(async (input: ReviewEventInput) => {
    if (options.throws) throw options.throws
    emitted.push({ eventCode: input.eventCode, payload: input.payload ?? null, taskId: input.taskId ?? null })
    return { emitted: false, skipped: 'flag_desativada' as const }
  })
  return { emitEvent, emitted }
}

// ---------------------------------------------------------------------------
// Critério 1 — aprovado: sessão fechada com review_approved; linha com
// effective_verdict apenas na opinião final; agent_id = analista do input
// ---------------------------------------------------------------------------
describe('persistRound — rodada aprovada', () => {
  it('fecha sessão com close_reason=review_approved e grava registro auditável completo', async () => {
    const db = makeDb(['modelo-a'])
    const response = review({
      verdict: 'aprovado',
      confidence: 90,
      motivos: ['um motivo real', 'outro motivo'],
      orientacoes: 'Nada a corrigir.',
      blocks: [
        { criterio: 'Alpha funciona', evidencia: 'src/a.ts:6 — "alpha beta gamma"' },
        { criterio: 'Beta cobre delta', evidencia: 'src/nao-existe.ts:1 — "beta delta fantasma"' },
      ],
    })
    const { consoleApi } = makeConsole({ responses: [complete(response)] })
    const emitter = makeEmitter()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, emitEvent: emitter.emitEvent })

    const input = roundInput({ criterios: ['Alpha funciona', 'Beta cobre delta'] })
    const outcome = await runner.runReviewRound(input)
    expect(outcome.resolution.effective_verdict).toBe('aprovado')

    const result = await runner.persistRound(input, outcome, {
      executionId: 'exec-1',
      taskId: 'task-9',
      filesChanged: ['src/a.ts', 'docs/x.md'],
      devJustification: 'Discussão do DEV sobre o escopo.',
    })

    expect(result.closeReason).toBe('review_approved')
    expect(result.sessionStatus).toBe('completed')
    expect(result.rowsInserted).toBe(1)

    // --- motor_agent_sessions: upsert no padrão development (start.ts) ---
    const upserts = callsFor(db, 'INSERT INTO motor_agent_sessions')
    expect(upserts).toHaveLength(1)
    expect(upserts[0]!.sql).toContain('ON DUPLICATE KEY UPDATE')
    expect(upserts[0]!.sql).toContain("purpose='review'")
    const sessionRow = insertRow(upserts[0]!)
    // agent_id = analista do projeto recebido no input (NUNCA o agente devolvido
    // pelo Console / agente DEV).
    expect(sessionRow.agent_id).toBe('agente-analista')
    expect(sessionRow.subtarefa_id).toBe(777)
    expect(sessionRow.model).toBe('modelo-a')
    expect(sessionRow.session_key).toBe('review-modelo-a-777-r1')
    expect(sessionRow.runtime_session_id).toBe('sess-1')

    // --- fechamento com close_reason mapeado do veredito efetivo ---
    const closes = callsFor(db, 'UPDATE motor_agent_sessions')
    expect(closes).toHaveLength(1)
    expect(closes[0]!.params).toEqual(['completed', 'review_approved', 'review-modelo-a-777-r1'])

    // --- motor_subtask_reviews: 1 linha (opinião final = única) ---
    const rows = callsFor(db, 'INSERT INTO motor_subtask_reviews').map(insertRow)
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.subtarefa_id).toBe(777)
    expect(row.execution_id).toBe('exec-1')
    expect(row.round).toBe(1)
    expect(row.opinion_index).toBe(1)
    expect(row.verdict).toBe('aprovado')
    expect(row.confidence).toBe(90)
    // 1 citação fantasma → −30 (V2): efetiva 60.
    expect(row.confidence_effective).toBe(60)
    expect(row.summary).toContain('Material pequeno')
    expect(row.guidance).toBe('Nada a corrigir.')
    expect(row.dev_justification).toBe('Discussão do DEV sobre o escopo.')
    expect(row.criteria_total).toBe(2)
    expect(row.criteria_answered).toBe(2)
    expect(row.citations_total).toBe(2)
    expect(row.citations_valid).toBe(1)
    expect(row.effort_flag).toBe(0)
    expect(row.effective_verdict).toBe('aprovado')
    expect(row.divergent).toBe(0)
    // JSON das colunas json: serializado válido (round-trip no fixture).
    expect(JSON.parse(row.reasons as string)).toEqual(['um motivo real', 'outro motivo'])
    const invalid = JSON.parse(row.citations_invalid as string) as Array<{ motivo: string }>
    expect(invalid).toHaveLength(1)
    expect(invalid[0]!.motivo).toBe('arquivo_fora_do_diff')
    expect(JSON.parse(row.warnings as string)).toEqual(outcome.warnings)
    expect(JSON.parse(row.files_changed as string)).toEqual(['src/a.ts', 'docs/x.md'])
    // merged_at/outcome pertencem à T10 — não são gravados aqui.
    expect(upserts[0]!.sql + closes[0]!.sql).not.toContain('merged_at')
    expect(COLUMN_LIST_RE.exec(callsFor(db, 'INSERT INTO motor_subtask_reviews')[0]!.sql)![1])
      .not.toContain('merged_at')

    // --- eventos §6 aplicáveis: só citação fantasma neste cenário ---
    expect(emitter.emitted.map(event => event.eventCode)).toEqual(['review_citation_mismatch'])
    expect(emitter.emitted[0]!.payload).toMatchObject({ round: 1, executionId: 'exec-1' })
    expect(emitter.emitted[0]!.taskId).toBe('task-9')
  })
})

// ---------------------------------------------------------------------------
// Critério 2 — reprovado: close_reason review_rejected + evento §6
// ---------------------------------------------------------------------------
describe('persistRound — rodada reprovada', () => {
  it('data sessão e linha com review_rejected e emite review_verdict_rejected', async () => {
    const db = makeDb(['modelo-a'])
    const { consoleApi } = makeConsole({ responses: [complete(review({ verdict: 'reprovado', confidence: 95 }))] })
    const emitter = makeEmitter()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, emitEvent: emitter.emitEvent })

    const input = roundInput()
    const outcome = await runner.runReviewRound(input)
    const result = await runner.persistRound(input, outcome, { executionId: 'exec-2', taskId: 'task-9' })

    expect(result.closeReason).toBe('review_rejected')
    expect(result.rowsInserted).toBe(1)
    const closes = callsFor(db, 'UPDATE motor_agent_sessions')
    expect(closes).toHaveLength(1)
    expect(closes[0]!.params[1]).toBe('review_rejected')
    const rows = callsFor(db, 'INSERT INTO motor_subtask_reviews').map(insertRow)
    expect(rows[0]!.verdict).toBe('reprovado')
    expect(rows[0]!.effective_verdict).toBe('reprovado')
    expect(emitter.emitted.map(event => event.eventCode)).toContain('review_verdict_rejected')
  })
})

// ---------------------------------------------------------------------------
// Critério 3 — cadeia esgotada: review_unavailable COM linha persistida
// verdict='unavailable' (D2 — nunca aprovação silenciosa)
// ---------------------------------------------------------------------------
describe('persistRound — cadeia esgotada (D2)', () => {
  it('grava linha unavailable, fecha nada em motor_agent_sessions e emite chain_exhausted', async () => {
    const db = makeDb(['modelo-a'])
    const { consoleApi } = makeConsole({ responses: [], fallback: failed('boom de infraestrutura') })
    const emitter = makeEmitter()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, emitEvent: emitter.emitEvent })

    const input = roundInput()
    const outcome = await runner.runReviewRound(input)
    expect(outcome.resolution.effective_verdict).toBe('unavailable')

    const result = await runner.persistRound(input, outcome, { executionId: 'exec-3', taskId: 'task-9' })

    expect(result.closeReason).toBe('review_unavailable')
    expect(result.sessionStatus).toBe('failed')
    expect(result.rowsInserted).toBe(1)

    const rows = callsFor(db, 'INSERT INTO motor_subtask_reviews').map(insertRow)
    const row = rows[0]!
    expect(row.verdict).toBe('unavailable')
    expect(row.effective_verdict).toBe('unavailable') // aprovação silenciosa é impossível
    expect(row.model).toBeNull()
    expect(row.session_key).toBeNull()
    expect(row.confidence).toBeNull()
    expect(row.confidence_effective).toBeNull()

    // Sem sessão concluída: nada de INSERT/UPDATE em motor_agent_sessions.
    expect(callsFor(db, 'motor_agent_sessions')).toHaveLength(0)

    expect(emitter.emitted.map(event => event.eventCode)).toEqual(['review_chain_exhausted'])
    expect(emitter.emitted[0]!.payload).toMatchObject({
      effectiveVerdict: 'unavailable',
      executionId: 'exec-3',
    })
  })

  it('reviewCloseReasonFor mapeia unavailable também para falha de infra (D2)', () => {
    expect(reviewCloseReasonFor('aprovado')).toBe('review_approved')
    expect(reviewCloseReasonFor('reprovado')).toBe('review_rejected')
    expect(reviewCloseReasonFor('unavailable')).toBe('review_unavailable')
  })
})

// ---------------------------------------------------------------------------
// Critério 4 — 2 opiniões: linhas 1 e 2 com mesmo round/execution_id; dados de
// rodada (effective_verdict/divergent/warnings/files_changed) só na final;
// close_reason das DUAS sessões mapeado do veredito efetivo
// ---------------------------------------------------------------------------
describe('persistRound — rodada com 2ª opinião', () => {
  it('grava opinion_index 1 e 2 e carries round-level columns only on final row', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    const first = review({ verdict: 'aprovado', confidence: 50, justification: 'palpite informado, diff denso' })
    const second = review({ verdict: 'reprovado', confidence: 80, resumo: 'Lacuna real no critério de testes.' })
    const { consoleApi, createSession } = makeConsole({ responses: [complete(first), complete(second)] })
    const emitter = makeEmitter()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      flagResolver: flagOn,
      emitEvent: emitter.emitEvent,
    })

    const input = roundInput({ round: 2 })
    const outcome = await runner.runReviewRound(input)
    expect(outcome.resolution.divergent).toBe(true)
    expect(outcome.resolution.effective_verdict).toBe('reprovado')
    expect(createSession).toHaveBeenCalledTimes(2)

    const result = await runner.persistRound(input, outcome, {
      executionId: 'exec-4',
      taskId: 'task-9',
      generation: 3,
      filesChanged: ['src/a.ts'],
    })

    expect(result.rowsInserted).toBe(2)
    expect(result.closeReason).toBe('review_rejected') // veredito EFETIVO, não o da 1ª

    const rows = callsFor(db, 'INSERT INTO motor_subtask_reviews').map(insertRow)
    expect(rows).toHaveLength(2)
    expect(rows[0]!.opinion_index).toBe(1)
    expect(rows[1]!.opinion_index).toBe(2)
    // Mesmo round e execution_id nas duas linhas.
    expect(rows[0]!.round).toBe(2)
    expect(rows[1]!.round).toBe(2)
    expect(rows[0]!.execution_id).toBe('exec-4')
    expect(rows[1]!.execution_id).toBe('exec-4')
    // Dados da rodada APENAS na opinião final (não-final: NULL explícito).
    expect(rows[0]!.effective_verdict).toBeNull()
    expect(rows[0]!.divergent).toBe(0)
    expect(rows[0]!.warnings).toBeNull()
    expect(rows[0]!.files_changed).toBeNull()
    expect(rows[1]!.effective_verdict).toBe('reprovado')
    expect(rows[1]!.divergent).toBe(1)
    expect(JSON.parse(rows[1]!.warnings as string)).toEqual(outcome.warnings)
    expect(JSON.parse(rows[1]!.files_changed as string)).toEqual(['src/a.ts'])
    expect(rows[0]!.model).toBe('modelo-a')
    expect(rows[1]!.model).toBe('modelo-b')
    expect(rows[0]!.session_key).toBe('review-modelo-a-777-r2')
    expect(rows[1]!.session_key).toBe('review-modelo-b-777-r2')

    // As DUAS sessões fechadas com o close_reason do veredito efetivo.
    const closes = callsFor(db, 'UPDATE motor_agent_sessions')
    expect(closes).toHaveLength(2)
    expect(closes.map(call => call.params[1])).toEqual(['review_rejected', 'review_rejected'])
    expect(closes.map(call => call.params[2])).toEqual([
      'review-modelo-a-777-r2',
      'review-modelo-b-777-r2',
    ])

    // Eventos aplicáveis: rejeição + divergência + baixa confiança (efetiva 50 < 60).
    const codes = emitter.emitted.map(event => event.eventCode)
    expect(codes).toContain('review_verdict_rejected')
    expect(codes).toContain('review_divergent_opinions')
    expect(codes).toContain('review_low_confidence')
    expect(emitter.emitted[0]!.taskId).toBe('task-9')
  })
})

// ---------------------------------------------------------------------------
// Critério 5 — emitter lançando erro: resultado da rodada inalterado e
// registros gravados (best-effort, D2)
// ---------------------------------------------------------------------------
describe('persistRound — falha de emissão nunca altera a rodada', () => {
  it('emitter que lança é engolido; linhas e sessões permanecem gravadas', async () => {
    const db = makeDb(['modelo-a'])
    const { consoleApi } = makeConsole({ responses: [complete(review({ verdict: 'reprovado', confidence: 95 }))] })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      emitEvent: async () => {
        throw new Error('RabbitMQ fora do ar')
      },
    })

    const input = roundInput()
    const outcome = await runner.runReviewRound(input)
    const snapshot = JSON.parse(JSON.stringify(outcome))

    const result = await runner.persistRound(input, outcome, { executionId: 'exec-5', taskId: 'task-9' })

    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({ eventCode: 'review_verdict_rejected', ok: false })
    expect(result.events[0]!.error).toContain('RabbitMQ fora do ar')
    // Registros gravados independentemente da falha de emissão.
    expect(result.rowsInserted).toBe(1)
    expect(callsFor(db, 'INSERT INTO motor_subtask_reviews')).toHaveLength(1)
    expect(callsFor(db, 'UPDATE motor_agent_sessions')).toHaveLength(1)
    // Resultado da rodada inalterado.
    expect(JSON.parse(JSON.stringify(outcome))).toEqual(snapshot)
  })
})

// ---------------------------------------------------------------------------
// Critério 6 — execuçãoId obrigatório e persistRound não chamado sem rodada
// ---------------------------------------------------------------------------
describe('persistRound — validações e isolamentos', () => {
  it('executionId vazio falha explicitamente (coluna NOT NULL do §5)', async () => {
    const db = makeDb(['modelo-a'])
    const { consoleApi } = makeConsole({ responses: [complete(review({ confidence: 90 }))] })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, fastConfig)

    const input = roundInput()
    const outcome = await runner.runReviewRound(input)
    await expect(runner.persistRound(input, outcome, { executionId: '  ' })).rejects.toThrow(/executionId/)
    // Nenhuma gravação tentada antes da validação.
    expect(callsFor(db, 'INSERT INTO motor_subtask_reviews')).toHaveLength(0)
  })

  it('closeReviewSession sem session key é no-op (sem linha órfã)', async () => {
    const db = makeDb(['modelo-a'])
    const runner = new SubtaskReviewRunner(
      makeConsole({ responses: [] }).consoleApi,
      db as never,
      fastConfig,
    )
    const closed = await runner.closeReviewSession({
      subtaskId: 777,
      agentId: 'agente-analista',
      model: 'modelo-a',
      sessionKey: null,
      closeReason: 'review_unavailable',
    })
    expect(closed).toBe(false)
    expect(callsFor(db, 'motor_agent_sessions')).toHaveLength(0)
  })
})
