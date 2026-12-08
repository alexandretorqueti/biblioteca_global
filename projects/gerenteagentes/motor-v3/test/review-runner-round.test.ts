// @vitest-environment node
// ---------------------------------------------------------------------------
// T6/ST3 — SubtaskReviewRunner.runReviewRound: checks V2/V3/V4 + resolveReviewRound
// (T5) + 2ª opinião gated por flag + enforcement do protocolo <70 (um lembrete na
// MESMA sessão). Console 100% stubbed; pool fake mysql2; flagResolver injetável;
// relógio injetável para a duração V4.
// ---------------------------------------------------------------------------
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  REVIEW_JUSTIFICATIVA_AUSENTE_WARNING,
  REVIEW_SECOND_OPINION_FLAG_KEY,
  SubtaskReviewRunner,
  type ReviewConsoleApi,
  type ReviewConsoleSession,
  type ReviewConsoleSessionStatus,
  type RunReviewRoundInput,
} from '../src/review/SubtaskReviewRunner.js'

// ---------------------------------------------------------------------------
// Fixtures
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

/** Diff unificado mínimo com `src/a.ts` contendo o trecho canônico citado. */
const DIFF_MATERIAL = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' linha antiga',
  '+alpha beta gamma',
  '+delta epsilon',
].join('\n')

function bigDiff(lines: number): string {
  const body = Array.from({ length: lines }, (_, i) => `+linha de codigo ${i}`).join('\n')
  return ['diff --git a/src/big.ts b/src/big.ts', '--- a/src/big.ts', '+++ b/src/big.ts', '@@ -0,0 +1,2 @@', body].join('\n')
}

function makeDb(chainModels: string[], options: { flagValor?: unknown } = {}) {
  const calls: { sql: string; params: readonly unknown[] }[] = []
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    calls.push({ sql, params })
    if (sql.includes('project_model_selection')) {
      return [chainModels.map(model => ({ model })), []]
    }
    if (sql.includes('motor_configuracoes')) {
      return [[{ valor: options.flagValor }], []]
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

const baseRound: Omit<RunReviewRoundInput, 'prompt'> & { prompt?: string } = {
  projectSlug: 'biblioteca',
  agentId: 'agente-analista',
  subtaskId: 777,
  round: 1,
  criterios: [],
  material: DIFF_MATERIAL,
  materialKind: 'diff',
}

function roundInput(overrides: Partial<RunReviewRoundInput> = {}): RunReviewRoundInput {
  return {
    prompt: 'REVISÃO (1ª opinião): analise o material e responda no contrato.',
    ...baseRound,
    ...overrides,
  } as RunReviewRoundInput
}

const fastConfig = { pollIntervalMs: 1, timeoutMs: 5_000 }
const flagOn = async () => true
const flagOff = async () => false

afterEach(() => {
  delete process.env.MOTOR_SUBTASK_REVIEW_MIN_CONFIDENCE
})

// ---------------------------------------------------------------------------
// Critério 1 — confiança efetiva abaixo do limiar → 2ª opinião no próximo
// modelo enabled; veredito final = maior confiança efetiva; empate → 1ª
// ---------------------------------------------------------------------------
describe('runReviewRound — 2ª opinião via próximo modelo da cadeia (V6)', () => {
  it('1ª abaixo do limiar → coleta 2ª opinião do próximo enabled e vence a maior efetiva', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    const first = review({ verdict: 'aprovado', confidence: 50, justification: 'diff denso, palpite informado' })
    const second = review({ verdict: 'reprovado', confidence: 80, resumo: 'Lacuna real no critério de testes.' })
    const { consoleApi, createSession, sendMessage } = makeConsole({ responses: [complete(first), complete(second)] })
    const flagResolver = vi.fn(flagOn)
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver })

    const outcome = await runner.runReviewRound(
      roundInput({ pontosDeIncerteza: ['depende de integração externa não visível no diff'] }),
    )

    // 2 opiniões, uma sessão cada, na ordem da cadeia.
    expect(createSession).toHaveBeenCalledTimes(2)
    expect(createSession.mock.calls.map(c => c[0].model)).toEqual(['modelo-a', 'modelo-b'])
    expect(sendMessage).toHaveBeenCalledTimes(2)
    // Prompt da 2ª opinião (buildSecondOpinionPrompt) com contexto da rodada (T5/D8).
    const secondPrompt = String(sendMessage.mock.calls[1]![0].message)
    expect(secondPrompt).toContain('2ª opinião')
    expect(secondPrompt).toContain('PRIMEIRA OPINIÃO DA REVISÃO')
    expect(secondPrompt).toContain('Confiança declarada: 50%')
    expect(secondPrompt).toContain('PONTOS_DE_INCERTEZA_DECLARADOS_PELO_DEV')
    expect(secondPrompt).toContain('alpha beta gamma')
    // Flag consultada com a chave canônica.
    expect(flagResolver).toHaveBeenCalledWith(REVIEW_SECOND_OPINION_FLAG_KEY)

    // Desempate é do T5: 80 > 50 → veredito da 2ª vale.
    expect(outcome.resolution.effective_verdict).toBe('reprovado')
    expect(outcome.resolution.effective_confidence).toBe(80)
    expect(outcome.resolution.divergent).toBe(true)
    expect(outcome.resolution.opinions.map(o => o.model)).toEqual(['modelo-a', 'modelo-b'])
    // Teto de 2 opiniões: nenhuma 3ª requisitada.
    expect(outcome.resolution.second_opinion).toBeNull()
    expect(outcome.secondOpinion?.available).toBe(true)
  })

  it('empate de confiança efetiva → 1ª opinião prevalece (determinismo T5) + baixa_confianca_ambas', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    const first = review({ verdict: 'aprovado', confidence: 50, justification: 'sem base extra' })
    const second = review({ verdict: 'reprovado', confidence: 50, justification: 'idem' })
    const { consoleApi, createSession } = makeConsole({ responses: [complete(first), complete(second)] })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver: flagOn })

    const outcome = await runner.runReviewRound(roundInput())

    expect(createSession).toHaveBeenCalledTimes(2)
    expect(outcome.resolution.effective_verdict).toBe('aprovado') // 1ª vence o empate
    expect(outcome.resolution.effective_confidence).toBe(50)
    expect(outcome.resolution.divergent).toBe(true)
    expect(outcome.resolution.warnings).toContain('baixa_confianca_ambas')
    expect(outcome.resolution.second_opinion).toBeNull() // teto respeitado
  })

  it('limiar do T5: MOTOR_SUBTASK_REVIEW_MIN_CONFIDENCE=85 faz 80 exigir 2ª opinião', async () => {
    process.env.MOTOR_SUBTASK_REVIEW_MIN_CONFIDENCE = '85'
    const db = makeDb(['modelo-a', 'modelo-b'])
    const first = review({ verdict: 'aprovado', confidence: 80 })
    const second = review({ verdict: 'aprovado', confidence: 90 })
    const { consoleApi, createSession } = makeConsole({ responses: [complete(first), complete(second)] })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver: flagOn })

    const outcome = await runner.runReviewRound(roundInput())

    expect(createSession).toHaveBeenCalledTimes(2)
    expect(outcome.resolution.effective_confidence).toBe(90)
    expect(outcome.resolution.opinions[0]!.effective_confidence).toBe(80)
  })
})

// ---------------------------------------------------------------------------
// Critério 2 — cadeia com 1 modelo → single_model_chain e apenas 1 opinião
// ---------------------------------------------------------------------------
describe('runReviewRound — cadeia de um modelo', () => {
  it('sem próximo enabled → warning single_model_chain, 1 opinião, flag não consultada', async () => {
    const db = makeDb(['modelo-unico'])
    const first = review({ verdict: 'reprovado', confidence: 40, justification: 'diff grande, palpite informado' })
    const { consoleApi, createSession } = makeConsole({ responses: [complete(first)] })
    const flagResolver = vi.fn(flagOn)
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver })

    const outcome = await runner.runReviewRound(roundInput())

    expect(createSession).toHaveBeenCalledTimes(1) // apenas 1 opinião coletada
    expect(outcome.secondOpinion).toBeNull()
    expect(outcome.resolution.warnings).toContain('single_model_chain')
    expect(outcome.resolution.effective_verdict).toBe('reprovado')
    expect(outcome.resolution.effective_confidence).toBe(40)
    expect(outcome.resolution.second_opinion?.required).toBe(false)
    expect(flagResolver).not.toHaveBeenCalled() // T5 não requisitou 2ª → nada a consultar
  })
})

// ---------------------------------------------------------------------------
// Critério 3 — consoleApi falha na 2ª opinião → secondOpinionBlocked → 1ª vale
// ---------------------------------------------------------------------------
describe('runReviewRound — indisponibilidade da 2ª opinião', () => {
  it('falha de Console no 2º modelo → second_opinion_unavailable e veredito da 1ª vale', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    const first = review({ verdict: 'aprovado', confidence: 50, justification: 'palpite informado' })
    const { consoleApi, createSession } = makeConsole({
      responses: [complete(first)],
      fallback: failed('run abortado no 2º modelo'),
    })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver: flagOn })

    const outcome = await runner.runReviewRound(roundInput())

    // 1ª opinião + 3 tentativas esgotadas do 2º modelo (orçamento D1).
    expect(createSession).toHaveBeenCalledTimes(4)
    expect(outcome.secondOpinion?.available).toBe(false)
    expect(outcome.secondOpinion?.verdict).toBe('unavailable')
    // secondOpinionBlocked propagado ao T5 (regra 7): vale a 1ª + warning.
    expect(outcome.resolution.warnings).toContain('second_opinion_unavailable')
    expect(outcome.resolution.effective_verdict).toBe('aprovado')
    expect(outcome.resolution.effective_confidence).toBe(50)
    expect(outcome.resolution.opinions).toHaveLength(1)
    expect(outcome.resolution.second_opinion?.required).toBe(false)
  })

  it('flag desligada → nenhuma sessão de 2ª opinião; second_opinion_unavailable com 1ª válida', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    const first = review({ verdict: 'aprovado', confidence: 50, justification: 'palpite informado' })
    const { consoleApi, createSession } = makeConsole({ responses: [complete(first)] })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver: flagOff })

    const outcome = await runner.runReviewRound(roundInput())

    expect(createSession).toHaveBeenCalledTimes(1)
    expect(outcome.resolution.warnings).toContain('second_opinion_unavailable')
    expect(outcome.resolution.effective_verdict).toBe('aprovado')
    expect(outcome.secondOpinion).toBeNull()
  })

  it('sem flagResolver → leitura governance em motor_configuracoes ("sim" habilita a 2ª)', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'], { flagValor: 'sim' })
    const first = review({ verdict: 'aprovado', confidence: 50, justification: 'palpite informado' })
    const second = review({ verdict: 'reprovado', confidence: 95, resumo: 'A 1ª ignorou a lacuna de testes.' })
    const { consoleApi, createSession } = makeConsole({ responses: [complete(first), complete(second)] })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, fastConfig)

    const outcome = await runner.runReviewRound(roundInput())

    expect(createSession).toHaveBeenCalledTimes(2)
    expect(db.calls.some(c => c.sql.includes('motor_configuracoes'))).toBe(true)
    expect(outcome.resolution.effective_verdict).toBe('reprovado')
    expect(outcome.resolution.warnings).not.toContain('second_opinion_unavailable')
  })
})

// ---------------------------------------------------------------------------
// Critério 4 — confiança 65 sem JUSTIFICATIVA_DA_CONFIANCA → exatamente 1
// lembrete na mesma sessão; re-resposta com justificativa → opinião aceita
// ---------------------------------------------------------------------------
describe('runReviewRound — enforcement do protocolo <70 (V5)', () => {
  it('65 sem justificativa → 1 lembrete na MESMA sessão; re-resposta com justificativa aceita', async () => {
    const db = makeDb(['modelo-a'])
    const semJust = review({ verdict: 'aprovado', confidence: 65 })
    const comJust = review({ verdict: 'aprovado', confidence: 65, justification: 'diff legível, mas cobertura de testes não verificável no diff' })
    const { consoleApi, createSession, sendMessage } = makeConsole({ responses: [complete(semJust), complete(comJust)] })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver: flagOn })

    const outcome = await runner.runReviewRound(roundInput())

    // Exatamente 1 mensagem de lembrete, na mesma sessão da 1ª opinião.
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledTimes(2) // prompt + lembrete — nunca um 2º lembrete
    expect(sendMessage.mock.calls[1]![0].session).toBe(sendMessage.mock.calls[0]![0].session)
    const reminder = String(sendMessage.mock.calls[1]![0].message)
    expect(reminder).toContain('LEMBRETE DE CONTRATO')
    expect(reminder).toContain('JUSTIFICATIVA_DA_CONFIANCA')
    // Com justificativa na re-resposta → opinão aceita sem warning.
    expect(outcome.remindersSent).toBe(1)
    expect(outcome.runnerWarnings).not.toContain(REVIEW_JUSTIFICATIVA_AUSENTE_WARNING)
    expect(outcome.warnings).not.toContain('justificativa_ausente')
    expect(outcome.firstOpinion.available).toBe(true)
    expect(outcome.firstOpinion.confidence).toBe(65)
    expect(outcome.firstOpinion.parsed?.confidenceJustification).toContain('cobertura de testes')
    // 65 ≥ 60 → sem 2ª opinião; veredito da 1ª vale.
    expect(outcome.resolution.effective_verdict).toBe('aprovado')
  })

  it('persistindo a ausência → mantém a opinião com warning justificativa_ausente (nunca bloqueia só por isso)', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    const semJust = review({ verdict: 'aprovado', confidence: 65 })
    const deNovoSemJust = review({ verdict: 'aprovado', confidence: 65, resumo: 'Reenvio ainda sem justificativa.' })
    const { consoleApi, createSession, sendMessage } = makeConsole({
      responses: [complete(semJust), complete(deNovoSemJust)],
      fallback: failed('sessão encerrada'),
    })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver: flagOn })

    const outcome = await runner.runReviewRound(roundInput())

    // UM lembrete apenas — mesmo com 2ª opinião abaixo do limiar depois.
    expect(sendMessage.mock.calls.filter(c => String(c[0].message).includes('LEMBRETE DE CONTRATO'))).toHaveLength(1)
    expect(outcome.runnerWarnings).toContain('justificativa_ausente')
    // A opinião persiste válida (D1: registra, não bloqueia; decisão segue do T5).
    expect(outcome.firstOpinion.available).toBe(true)
    expect(outcome.firstOpinion.parsed?.confidenceJustification).toBe('')
    // 65 ≥ 60 → nenhuma 2ª opinião; warning não muda o veredito.
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(outcome.resolution.effective_verdict).toBe('aprovado')
    expect(outcome.warnings).toEqual(expect.arrayContaining(['justificativa_ausente']))
  })
})

// ---------------------------------------------------------------------------
// Critério 5 — penalizações V2/V3/V4 chegam ao resolver (REVIEW_ROUND_PENALTIES)
// ---------------------------------------------------------------------------
describe('runReviewRound — checks V2/V3/V4 alimentam o resolvedor (T5)', () => {
  it('V2: citações fantasma (−30 cada) derrubam a efetiva e disparam 2ª opinião com as fantasmas nominais', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    const first = review({
      verdict: 'aprovado',
      confidence: 90,
      blocks: [
        { criterio: 'cobertura de testes', pergunta: 'há teste?', evidencia: 'src/ghost.ts:9 — "trecho inventado um"' },
        { criterio: 'documentação', pergunta: 'documentou?', evidencia: 'src/ghost2.ts:1 — "trecho inventado dois"' },
      ],
    })
    const second = review({ verdict: 'aprovado', confidence: 92, resumo: 'Conferi cada critério contra o diff real.' })
    const { consoleApi, sendMessage } = makeConsole({ responses: [complete(first), complete(second)] })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver: flagOn })

    const outcome = await runner.runReviewRound(roundInput())

    const [firstRes, secondRes] = outcome.resolution.opinions
    expect(firstRes!.penalties_applied.citacoes_fantasmas).toBe(60) // 2 × 30
    expect(firstRes!.effective_confidence).toBe(30) // 90 − 60 < limiar
    expect(secondRes!.penalties_applied.citacoes_fantasmas).toBe(0)
    expect(outcome.resolution.effective_confidence).toBe(92)
    // Citações fantasmas listadas nominalmente no prompt do 2º modelo (D8/§4 V2).
    const secondPrompt = String(sendMessage.mock.calls[1]![0].message)
    expect(secondPrompt).toContain('Citações fantasmas da 1ª opinião')
    expect(secondPrompt).toContain('src/ghost.ts')
    expect(secondPrompt).toContain('src/ghost2.ts')
    expect(secondPrompt).toContain('motivo: arquivo_fora_do_diff')
  })

  it('V3: critérios de aceite sem resposta (−10 cada) alteram a efetiva sem pedir 2ª quando ≥ limiar', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    const first = review({
      verdict: 'aprovado',
      confidence: 95,
      blocks: [{ criterio: 'desempenho sob carga', pergunta: 'o diff afeta latência?' }],
    })
    const { consoleApi, createSession } = makeConsole({ responses: [complete(first)] })
    const flagResolver = vi.fn(flagOn)
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver })

    const outcome = await runner.runReviewRound(
      roundInput({ criterios: ['cobrir todos os casos com testes unitários', 'documentar a mudança na API pública'] }),
    )

    const [firstRes] = outcome.resolution.opinions
    expect(firstRes!.penalties_applied.criterios_faltantes).toBe(20) // 2 × 10
    expect(firstRes!.effective_confidence).toBe(75) // 95 − 20 ≥ 60 → sem 2ª
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(flagResolver).not.toHaveBeenCalled()
    expect(outcome.resolution.effective_verdict).toBe('aprovado')
  })

  it('V4: esforço implausível (duração medida × linhas do diff) aplica −15 uma vez', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    const first = review({ verdict: 'aprovado', confidence: 90 })
    const { consoleApi, createSession } = makeConsole({ responses: [complete(first)] })
    const clock = vi.fn<() => number>(() => 1_000_100).mockReturnValueOnce(1_000_000)
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver: flagOn, now: clock })

    const outcome = await runner.runReviewRound(roundInput({ material: bigDiff(1000) }))

    // 1000 linhas em 100 ms = 10.000 linhas/s ≫ 50 → flag, −15 uma única vez.
    const [firstRes] = outcome.resolution.opinions
    expect(firstRes!.penalties_applied.esforco_implausivel).toBe(15)
    expect(firstRes!.effective_confidence).toBe(75) // 90 − 15 ≥ 60 → sem 2ª
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(outcome.resolution.effective_verdict).toBe('aprovado')
  })

  it('material relatório (D3): V2 valida contra o texto e citação literal é aceita', async () => {
    const db = makeDb(['modelo-a', 'modelo-b'])
    // Trecho citado sem acentos: o parser do contrato extrai EVIDENCIA de texto
    // sem accents (tolerância do T2) e o check compara com o material bruto.
    const first = review({
      verdict: 'aprovado',
      confidence: 90,
      blocks: [{ criterio: 'relatorio completo', pergunta: 'citou o resultado?', evidencia: 'src/nao-importa.ts:1 — "check rotinas passou"' }],
    })
    const { consoleApi } = makeConsole({ responses: [complete(first)], fallback: failed('nao deve coletar 2a') })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver: flagOn })

    const outcome = await runner.runReviewRound(
      roundInput({ material: 'Relatorio do DEV: deploy executado; check rotinas passou sem alertas.', materialKind: 'relatorio' }),
    )

    // Modo relatório: trecho existe no texto → citação válida (motivo jamais arquivo_fora_do_diff).
    const [firstRes] = outcome.resolution.opinions
    expect(firstRes!.penalties_applied.citacoes_fantasmas).toBe(0)
    expect(firstRes!.effective_confidence).toBe(90)
    expect(outcome.resolution.effective_verdict).toBe('aprovado')
  })
})

// ---------------------------------------------------------------------------
// Critério 6 — cadeia esgotada nunca vira aprovação silenciosa
// ---------------------------------------------------------------------------
describe('runReviewRound — fail-open explícito', () => {
  it('1ª opinião unavailable (cadeia esgotada) → veredito unavailable, sem 2ª opinião, sem flag', async () => {
    const db = makeDb(['modelo-a'], { flagValor: 'sim' })
    const { consoleApi, createSession } = makeConsole({ fallback: failed('sessão falhou') })
    const flagResolver = vi.fn(flagOn)
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig, flagResolver })

    const outcome = await runner.runReviewRound(roundInput())

    expect(outcome.firstOpinion.available).toBe(false)
    expect(outcome.resolution.effective_verdict).toBe('unavailable')
    expect(outcome.secondOpinion).toBeNull()
    expect(outcome.resolution.second_opinion).toBeNull()
    // 3 tentativas do único modelo — e nada além disso.
    expect(createSession).toHaveBeenCalledTimes(3)
    expect(flagResolver).not.toHaveBeenCalled()
  })
})
