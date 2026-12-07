// @vitest-environment node
// ---------------------------------------------------------------------------
// T6/ST5 — integração de ponta a ponta do SubtaskReviewRunner: as 4 rotas
// canônicas de uma rodada (`runReviewRound` + `persistRound`) com consoleApi
// stub + pool fake mysql2, assertando o resultado da rodada, o SQL de
// close_reason em `motor_agent_sessions` e as linhas de
// `motor_subtask_reviews`; mais o gate global `isSubtaskReviewEnabled`
// (padrão H1–H5 via `createGovernanceFlagResolver` — fail-safe).
//
// Rotas cobertas:
//  1. aprovado direto (≥ limiar, sem 2ª opinião);
//  2. reprovado (veredito + registros + orientação ao DEV no retorno);
//  3. unavailable por cadeia esgotada (orçamento 3/modelo D1 + cooldown,
//     nunca aprovação silenciosa — D2);
//  4. aprovado após 2ª opinião divergente (divergent=true + warnings).
// ---------------------------------------------------------------------------
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  REVIEW_SECOND_OPINION_FLAG_KEY,
  SubtaskReviewRunner,
  type ReviewConsoleApi,
  type ReviewConsoleSession,
  type ReviewConsoleSessionStatus,
  type RunReviewRoundInput,
} from '../src/review/SubtaskReviewRunner.js'
import { isSubtaskReviewEnabled, REVIEW_ENABLED_FLAG_KEY } from '../src/review/reviewFlags.js'
import type { ReviewEventInput } from '../src/review/review-event-emitter.js'

// ---------------------------------------------------------------------------
// Fixtures (mesmo contrato V1 dos testes de cadeia/rodada/registro)
// ---------------------------------------------------------------------------

/** Resposta no contrato V1 (parser T2). `justification` ausente → sem o bloco. */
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

/** Diff unificado mínimo com `src/a.ts` contendo os trechos canônicos citados. */
const DIFF_MATERIAL = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' linha antiga',
  '+alpha beta gamma',
  '+delta epsilon',
].join('\n')

const CRITERIOS = ['Alpha funciona', 'Beta cobre delta'] as const

/** Blocos com citações VÁLIDAS (arquivo presente no diff + trecho exato). */
const BLOCS_VALIDOS = [
  { criterio: 'Alpha funciona', evidencia: 'src/a.ts:6 — "alpha beta gamma"' },
  { criterio: 'Beta cobre delta', evidencia: 'src/a.ts:7 — "delta epsilon"' },
]

/** Pool fake mysql2: cadeia ANALYST parametrizada; demais queries → OkPacket. */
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
  /** Status por índice global de getSessionStatus; a partir do fim, usa `fallback`. */
  responses: Array<ReviewConsoleSessionStatus | Error>
  fallback?: ReviewConsoleSessionStatus | Error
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
    return { sessionId: `sess-${sessionCall}`, sessionKey: input.key, agentId: input.agentId }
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
    subtaskId: 888,
    round: 1,
    prompt: 'REVISÃO (1ª opinião): analise o material e responda no contrato.',
    criterios: [...CRITERIOS],
    material: DIFF_MATERIAL,
    materialKind: 'diff',
    ...overrides,
  } as RunReviewRoundInput
}

const fastConfig = { pollIntervalMs: 1, timeoutMs: 5_000 }
const flagOn = async () => true

/** Registro mínimo capturado pelo emissor fake (contrato T9). */
type ReviewEventInputLike = {
  eventCode: string
  payload: Record<string, unknown> | null
}

/** Emissor fake: captura códigos §6 sem tocar catálogo real (best-effort D2). */
function makeEmitter() {
  const emitted: ReviewEventInputLike[] = []
  const emitEvent = vi.fn(async (input: ReviewEventInput) => {
    emitted.push({ eventCode: input.eventCode, payload: input.payload ?? null })
    return { emitted: false, skipped: 'flag_desativada' as const }
  })
  return { emitEvent, emitted }
}

// ---------------------------------------------------------------------------
// Helpers de inspeção do SQL capturado (padrão review-runner-recording.test)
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

afterEach(() => {
  delete process.env.MOTOR_SUBTASK_REVIEW_MIN_CONFIDENCE
  delete process.env.MOTOR_REVIEW_ATTEMPTS_PER_MODEL
})

// ---------------------------------------------------------------------------
// Gate global — isSubtaskReviewEnabled (padrão H1–H5, fail-safe)
// ---------------------------------------------------------------------------

/** Pool fake só para a leitura da flag (sem cadeia): controla linhas/erro. */
function makeFlagDb(options: { rows?: Array<Record<string, unknown>>; error?: Error } = {}) {
  const calls: { sql: string; params: readonly unknown[] }[] = []
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    calls.push({ sql, params })
    if (options.error) throw options.error
    return [options.rows ?? [], []]
  })
  return { query, calls }
}

describe('isSubtaskReviewEnabled — gate MOTOR_SUBTASK_REVIEW_ENABLED (H1–H5)', () => {
  it('flag = "1" → true (única rota habilitada), lida por chave parametrizada', async () => {
    const db = makeFlagDb({ rows: [{ valor: '1' }] })
    await expect(isSubtaskReviewEnabled(db)).resolves.toBe(true)
    expect(db.calls).toHaveLength(1)
    expect(db.calls[0]!.sql).toContain('motor_configuracoes')
    expect(db.calls[0]!.params).toEqual([REVIEW_ENABLED_FLAG_KEY])
  })

  it('flag ausente (sem linha) → false (fail-safe)', async () => {
    const db = makeFlagDb({ rows: [] })
    await expect(isSubtaskReviewEnabled(db)).resolves.toBe(false)
  })

  it('flag = "0" → false', async () => {
    const db = makeFlagDb({ rows: [{ valor: '0' }] })
    await expect(isSubtaskReviewEnabled(db)).resolves.toBe(false)
  })

  it('valor ilegível (null) → false', async () => {
    const db = makeFlagDb({ rows: [{ valor: null }] })
    await expect(isSubtaskReviewEnabled(db)).resolves.toBe(false)
  })

  it('erro de query → false sem lançar (rollback sem restart; warning do resolver)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const db = makeFlagDb({ error: new Error('MySQL indisponível') })
      await expect(isSubtaskReviewEnabled(db)).resolves.toBe(false)
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// Rota 1 — aprovado direto: ≥ limiar, nenhuma 2ª opinião, flag intocada
// ---------------------------------------------------------------------------
describe('rota canônica 1 — aprovado direto (runReviewRound + persistRound)', () => {
  it('92 com citações válidas → review_approved, 1 linha auditável, sem 2ª opinião', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    const first = review({
      verdict: 'aprovado',
      confidence: 92,
      motivos: ['critérios verificados linha a linha no diff'],
      orientacoes: 'Nada a corrigir.',
      blocks: BLOCS_VALIDOS,
    })
    const { consoleApi, createSession, sendMessage } = makeConsole({ responses: [complete(first)] })
    const flagResolver = vi.fn(flagOn)
    const emitter = makeEmitter()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver, emitEvent: emitter.emitEvent })

    const input = roundInput()
    const outcome = await runner.runReviewRound(input)

    // Rodada: 1ª opinião vale (regra 2 do T5); nenhuma 2ª opinião requisitada.
    expect(outcome.resolution.effective_verdict).toBe('aprovado')
    expect(outcome.resolution.effective_confidence).toBe(92)
    expect(outcome.resolution.divergent).toBe(false)
    expect(outcome.resolution.second_opinion?.required).toBe(false)
    expect(outcome.secondOpinion).toBeNull()
    expect(outcome.warnings).toEqual([])
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(createSession.mock.calls[0]![0].model).toBe('modelo-a')
    expect(sendMessage).toHaveBeenCalledTimes(1) // sem lembrete (≥70)
    expect(flagResolver).not.toHaveBeenCalled()

    const result = await runner.persistRound(input, outcome, {
      executionId: 'exec-int-1',
      taskId: 'task-int-1',
      filesChanged: ['src/a.ts'],
    })

    // Registros: sessão fechada com close_reason do veredito efetivo.
    expect(result.closeReason).toBe('review_approved')
    expect(result.sessionStatus).toBe('completed')
    expect(result.rowsInserted).toBe(1)
    expect(result.sessionKeys).toEqual(['review-modelo-a-888-r1'])

    const closes = callsFor(db, 'UPDATE motor_agent_sessions')
    expect(closes).toHaveLength(1)
    expect(closes[0]!.params).toEqual(['completed', 'review_approved', 'review-modelo-a-888-r1'])

    const rows = callsFor(db, 'INSERT INTO motor_subtask_reviews').map(insertRow)
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.subtarefa_id).toBe(888)
    expect(row.execution_id).toBe('exec-int-1')
    expect(row.opinion_index).toBe(1)
    expect(row.model).toBe('modelo-a')
    expect(row.verdict).toBe('aprovado')
    expect(row.confidence).toBe(92)
    // Sem penalidade: citações válidas, critérios cobertos, esforço não aplicável.
    expect(row.confidence_effective).toBe(92)
    expect(row.criteria_total).toBe(2)
    expect(row.criteria_answered).toBe(2)
    expect(row.citations_total).toBe(2)
    expect(row.citations_valid).toBe(2)
    expect(JSON.parse(row.citations_invalid as string)).toEqual([])
    expect(row.effort_flag).toBe(0)
    expect(row.effective_verdict).toBe('aprovado')
    expect(row.divergent).toBe(0)
    expect(JSON.parse(row.warnings as string)).toEqual([])

    // Nenhum código §6 aplicável em aprovação limpa.
    expect(emitter.emitted).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// Rota 2 — reprovado: veredito + registros + orientação ao DEV no retorno
// ---------------------------------------------------------------------------
describe('rota canônica 2 — reprovado (veredito + registros + orientação ao DEV)', () => {
  it('80 reprovado com ORIENTACOES_PARA_O_DEV → review_rejected, guidance no retorno e na linha, evento §6', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    const orientacao = 'Adicionar teste cobrindo o fluxo beta antes do merge.'
    const first = review({
      verdict: 'reprovado',
      confidence: 80,
      resumo: 'Implementação presente no diff, mas sem testes cobrindo o fluxo beta.',
      motivos: ['nenhum teste cobre delta'],
      orientacoes: orientacao,
      blocks: BLOCS_VALIDOS,
    })
    const { consoleApi, createSession } = makeConsole({ responses: [complete(first)] })
    const flagResolver = vi.fn(flagOn)
    const emitter = makeEmitter()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver, emitEvent: emitter.emitEvent })

    const input = roundInput()
    const outcome = await runner.runReviewRound(input)

    expect(outcome.resolution.effective_verdict).toBe('reprovado')
    expect(outcome.resolution.effective_confidence).toBe(80)
    expect(outcome.secondOpinion).toBeNull()
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(flagResolver).not.toHaveBeenCalled()
    // Orientação ao DEV chega ao caller (insumo do loop corretivo T7).
    expect(outcome.firstOpinion.parsed?.guidance).toBe(orientacao)

    const result = await runner.persistRound(input, outcome, {
      executionId: 'exec-int-2',
      taskId: 'task-int-2',
      devJustification: 'DEV justificou escopo mínimo na entrega.',
    })

    expect(result.closeReason).toBe('review_rejected')
    expect(result.sessionStatus).toBe('completed')
    expect(result.rowsInserted).toBe(1)

    const closes = callsFor(db, 'UPDATE motor_agent_sessions')
    expect(closes).toHaveLength(1)
    expect(closes[0]!.params).toEqual(['completed', 'review_rejected', 'review-modelo-a-888-r1'])

    const rows = callsFor(db, 'INSERT INTO motor_subtask_reviews').map(insertRow)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.verdict).toBe('reprovado')
    expect(rows[0]!.effective_verdict).toBe('reprovado')
    expect(rows[0]!.guidance).toBe(orientacao)
    expect(rows[0]!.dev_justification).toBe('DEV justificou escopo mínimo na entrega.')

    expect(emitter.emitted.map(event => event.eventCode)).toEqual(['review_verdict_rejected'])
    expect(emitter.emitted[0]!.payload).toMatchObject({ effectiveVerdict: 'reprovado', executionId: 'exec-int-2' })
  })
})

// ---------------------------------------------------------------------------
// Rota 3 — unavailable por cadeia esgotada: orçamento D1 + cooldown, nunca
// aprovação silenciosa (D2)
// ---------------------------------------------------------------------------
describe('rota canônica 3 — unavailable (cadeia esgotada)', () => {
  it('todos os modelos falham → 3×/modelo (D1), cooldown por modelo, linha unavailable, review_unavailable', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    const { consoleApi, createSession } = makeConsole({
      responses: [],
      fallback: failed('console fora do ar'),
    })
    const flagResolver = vi.fn(flagOn)
    const emitter = makeEmitter()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver, emitEvent: emitter.emitEvent })

    const input = roundInput()
    const outcome = await runner.runReviewRound(input)

    // Orçamento D1: 3 tentativas por modelo × 2 modelos da cadeia, em ordem.
    expect(createSession).toHaveBeenCalledTimes(6)
    expect(createSession.mock.calls.map(call => call[0].model)).toEqual([
      'modelo-a', 'modelo-a', 'modelo-a', 'modelo-b', 'modelo-b', 'modelo-b',
    ])
    expect(outcome.firstOpinion.available).toBe(false)
    expect(outcome.firstOpinion.verdict).toBe('unavailable')
    expect(outcome.firstOpinion.attemptsMade).toBe(6)
    expect(outcome.firstOpinion.modelsTried).toEqual(['modelo-a', 'modelo-b'])

    // Cooldown de 10 min registrado por modelo esgotado (padrão start.ts).
    const cooldowns = callsFor(db, 'UPDATE motor_model_cooldown')
    expect(cooldowns).toHaveLength(2)
    expect(cooldowns.map(call => call.params[1])).toEqual(['modelo-a', 'modelo-b'])

    // Rodada unavailable explícita — nunca aprovação silenciosa (D2);
    // sem opinião válida, nenhuma 2ª opinião é tentada.
    expect(outcome.resolution.effective_verdict).toBe('unavailable')
    expect(outcome.resolution.effective_confidence).toBe(0)
    expect(outcome.resolution.opinions).toHaveLength(0)
    expect(outcome.secondOpinion).toBeNull()
    expect(flagResolver).not.toHaveBeenCalled()

    const result = await runner.persistRound(input, outcome, {
      executionId: 'exec-int-3',
      taskId: 'task-int-3',
    })

    expect(result.closeReason).toBe('review_unavailable')
    expect(result.sessionStatus).toBe('failed')
    expect(result.rowsInserted).toBe(1)
    expect(result.sessionKeys).toEqual([])

    const rows = callsFor(db, 'INSERT INTO motor_subtask_reviews').map(insertRow)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.verdict).toBe('unavailable')
    expect(rows[0]!.effective_verdict).toBe('unavailable')
    expect(rows[0]!.model).toBeNull()
    expect(rows[0]!.session_key).toBeNull()

    // Sem sessão concluída: nenhuma linha em motor_agent_sessions.
    expect(callsFor(db, 'motor_agent_sessions')).toHaveLength(0)

    expect(emitter.emitted.map(event => event.eventCode)).toEqual(['review_chain_exhausted'])
  })
})

// ---------------------------------------------------------------------------
// Rota 4 — aprovado após 2ª opinião divergente (divergent=true + warnings):
// 1ª fraca (< limiar) → 2ª no próximo da cadeia vence por efetiva maior,
// ambas abaixo do limiar → warning `baixa_confianca_ambas` (fail-open D1)
// ---------------------------------------------------------------------------
describe('rota canônica 4 — aprovado após 2ª opinião divergente', () => {
  it('reprovado 50 → aprovado 55 no modelo-b → efetivo aprovado, divergent, warnings e 2 linhas', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    const first = review({
      verdict: 'reprovado',
      confidence: 50,
      resumo: 'Lacuna aparente de teste no fluxo beta.',
      justification: 'diff pequeno mas cobertura não verificável no diff — palpite informado',
      blocks: BLOCS_VALIDOS,
    })
    const second = review({
      verdict: 'aprovado',
      confidence: 55,
      resumo: 'Cobertura existe em teste já mergeado; material é seguro.',
      justification: 'evidência parcial — faixa 40–69 da régua V5',
      blocks: BLOCS_VALIDOS,
    })
    const { consoleApi, createSession, sendMessage } = makeConsole({
      responses: [complete(first), complete(second)],
    })
    const flagResolver = vi.fn(flagOn)
    const emitter = makeEmitter()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver, emitEvent: emitter.emitEvent })

    const input = roundInput({ pontosDeIncerteza: ['cobertura de testes depende de arquivo fora do diff'] })
    const outcome = await runner.runReviewRound(input)

    // 2ª opinião requisitada pelo T5 no próximo modelo enabled, gated pela flag.
    expect(flagResolver).toHaveBeenCalledWith(REVIEW_SECOND_OPINION_FLAG_KEY)
    expect(createSession).toHaveBeenCalledTimes(2)
    expect(createSession.mock.calls.map(call => call[0].model)).toEqual(['modelo-a', 'modelo-b'])
    expect(sendMessage).toHaveBeenCalledTimes(2) // sem lembretes (justificativas presentes)
    expect(outcome.remindersSent).toBe(0)

    // Desempate do T5: maior efetiva vence; divergência e warnings explícitos.
    expect(outcome.resolution.effective_verdict).toBe('aprovado')
    expect(outcome.resolution.effective_confidence).toBe(55)
    expect(outcome.resolution.divergent).toBe(true)
    expect(outcome.resolution.warnings).toContain('baixa_confianca_ambas')
    expect(outcome.warnings).toContain('baixa_confianca_ambas')
    expect(outcome.resolution.second_opinion).toBeNull() // teto de 2 opiniões
    expect(outcome.secondOpinion?.available).toBe(true)

    const result = await runner.persistRound(input, outcome, {
      executionId: 'exec-int-4',
      taskId: 'task-int-4',
      filesChanged: ['src/a.ts'],
    })

    // Close_reason do veredito EFETIVO (aprovado) nas DUAS sessões.
    expect(result.closeReason).toBe('review_approved')
    expect(result.rowsInserted).toBe(2)
    const closes = callsFor(db, 'UPDATE motor_agent_sessions')
    expect(closes).toHaveLength(2)
    expect(closes.map(call => call.params[1])).toEqual(['review_approved', 'review_approved'])

    const rows = callsFor(db, 'INSERT INTO motor_subtask_reviews').map(insertRow)
    expect(rows).toHaveLength(2)
    // Opinion 1 (reprovada, não-final): sem colunas de rodada.
    expect(rows[0]!.opinion_index).toBe(1)
    expect(rows[0]!.verdict).toBe('reprovado')
    expect(rows[0]!.effective_verdict).toBeNull()
    expect(rows[0]!.divergent).toBe(0)
    // Opinião 2 (final, vencedora): dados da rodada.
    expect(rows[1]!.opinion_index).toBe(2)
    expect(rows[1]!.verdict).toBe('aprovado')
    expect(rows[1]!.model).toBe('modelo-b')
    expect(rows[1]!.effective_verdict).toBe('aprovado')
    expect(rows[1]!.divergent).toBe(1)
    expect(JSON.parse(rows[1]!.warnings as string)).toContain('baixa_confianca_ambas')
    expect(rows[1]!.confidence_effective).toBe(55)

    // Eventos §6: divergência + confiança efetiva abaixo do limiar (auditável).
    expect(emitter.emitted.map(event => event.eventCode)).toEqual([
      'review_divergent_opinions',
      'review_low_confidence',
    ])
    expect(emitter.emitted[0]!.payload).toMatchObject({ divergent: true, effectiveVerdict: 'aprovado' })
  })
})
