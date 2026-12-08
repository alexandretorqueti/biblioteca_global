// @vitest-environment node
// ---------------------------------------------------------------------------
// T12/D8 · subtarefa 3 — injeção dos PONTOS_DE_INCERTEZA no fluxo de revisão.
//
// Cobre o caller (`createAnalystReviewCallback`) com runner/consoleApi
// stubbed:
//  1. POSITIVO — resposta DEV com seção → itens no prompt da 1ª opinião
//     (runner stub captando o input) E no prompt/contexto da 2ª opinião
//     (runner REAL + consoleApi stub, rota divergente com 2ª opinião);
//  2. NEGATIVO — resposta sem seção → prompt da 1ª opinião byte-idêntico ao
//     comportamento atual (sem `pontosDeIncerteza`), contexto da 2ª opinião
//     sem o bloco, e nenhum efeito no fluxo;
//  3. SEM GATE (D8) — mesma rodada scripted com e sem seção produce resolução
//     idêntica (veredito/confiança efetiva/divergência/warnings);
//     `REVIEW_ROUND_PENALTIES` inalterado (nenhuma pena nova por incerteza).
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import {
  createAnalystReviewCallback,
  mapReviewRoundOutcome,
  type AnalystReviewRoundRunner,
} from '../src/review/analystReviewCaller.js'
import { parseDevUncertaintySection } from '../src/review/devUncertainty.js'
import { REVIEW_ROUND_PENALTIES } from '../src/review/resolveReviewRound.js'
import { buildReviewPrompt } from '../src/review/reviewPrompt.js'
import {
  REVIEW_SECOND_OPINION_FLAG_KEY,
  SubtaskReviewRunner,
  type ReviewConsoleApi,
  type ReviewConsoleSession,
  type ReviewConsoleSessionStatus,
  type ReviewRoundOutcome,
  type RunReviewRoundInput,
} from '../src/review/SubtaskReviewRunner.js'
import type {
  AnalystReviewRequest,
  AnalystReviewResult,
} from '../src/worker-launcher/WorkerLauncher.js'
import type { ParsedVerdict } from '../src/review/verdictParser.js'

// ---------------------------------------------------------------------------
// Fixtures canônicas (mesmo contrato V1 dos testes da T6)
// ---------------------------------------------------------------------------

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

const BLOCS_VALIDOS = [
  { criterio: 'Alpha funciona', evidencia: 'src/a.ts:6 — "alpha beta gamma"' },
  { criterio: 'Beta cobre delta', evidencia: 'src/a.ts:7 — "delta epsilon"' },
]

/** Resposta do DEV no protocolo ::DONE:: COM a seção D8 (forma principal). */
const DEV_RESPONSE_COM_SECAO = [
  'Migration criada e aplicada; revert validado em base local.',
  '',
  'PONTOS_DE_INCERTEZA:',
  '- Não tenho certeza se o hoisting do npm afeta o teste da raiz',
  '- O rename atômico pode exigir sudo em alguns hosts',
  '',
  '::DONE::',
].join('\n')

/** Mesma resposta SEM a seção (comportamento-base). */
const DEV_RESPONSE_SEM_SECAO = [
  'Migration criada e aplicada; revert validado em base local.',
  '',
  '::DONE::',
].join('\n')

const PONTOS_ESPERADOS = [
  'Não tenho certeza se o hoisting do npm afeta o teste da raiz',
  'O rename atômico pode exigir sudo em alguns hosts',
]

/** Resposta do REVISOR no contrato V1. */
function reviewResponse(params: {
  verdict?: string
  confidence: number
  resumo?: string
  justification?: string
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
  for (const block of BLOCS_VALIDOS) {
    lines.push('PERGUNTA_POR_CRITERIO:', `CRITERIO: ${block.criterio}`)
    lines.push(`EVIDENCIA: ${block.evidencia}`)
  }
  if (params.justification) lines.push(`JUSTIFICATIVA_DA_CONFIANCA: ${params.justification}`)
  return lines.join('\n')
}

function devRequest(over: Partial<AnalystReviewRequest> = {}): AnalystReviewRequest {
  return {
    round: 1,
    devResponse: DEV_RESPONSE_COM_SECAO,
    hasChanges: true,
    materialKind: 'diff',
    noChangesDeclared: false,
    diffStat: 'src/a.ts | 2 ++',
    gitStatus: 'M src/a.ts',
    devJustification: null,
    previousFeedback: null,
    ...over,
  }
}

// ---------------------------------------------------------------------------
// Runner stub (captura os inputs; devolve outcome fixo)
// ---------------------------------------------------------------------------

function stubParsed(verdict: 'aprovado' | 'reprovado'): ParsedVerdict {
  return {
    verdict,
    confidence: 80,
    summary: 'Material pequeno, legível e verificável no diff.',
    reasons: verdict === 'reprovado' ? ['Falta validar o revert'] : [],
    guidance: verdict === 'reprovado' ? 'Adicionar evidência de revert no relatório.' : '',
    criteria: [],
    raw: '',
    confidenceJustification: '',
  }
}

function stubOutcome(verdict: 'aprovado' | 'reprovado' = 'aprovado'): ReviewRoundOutcome {
  const firstOpinion = {
    available: true,
    verdict,
    confidence: 80,
    model: 'model-a',
    parsed: stubParsed(verdict),
    attemptsMade: 1,
    modelsTried: ['model-a'],
  }
  return {
    resolution: {
      effective_verdict: verdict,
      effective_confidence: 80,
      opinions: [],
      divergent: false,
      warnings: [],
      second_opinion: null,
    },
    firstOpinion,
    secondOpinion: null,
    runnerWarnings: [],
    warnings: [],
    remindersSent: 0,
  }
}

function makeStubRunner(outcome: ReviewRoundOutcome = stubOutcome()) {
  const inputs: RunReviewRoundInput[] = []
  const runReviewRound = vi.fn(async (input: RunReviewRoundInput) => {
    inputs.push(input)
    return outcome
  })
  const runner: AnalystReviewRoundRunner = { runReviewRound }
  return { runner, inputs }
}

function makeDeps(runner: AnalystReviewRoundRunner, over: Record<string, unknown> = {}) {
  return {
    runner,
    projectSlug: 'projeto-x',
    agentId: 'analista-1',
    subtaskId: 1930,
    criterios: CRITERIOS,
    resolveMaterial: () => DIFF_MATERIAL,
    ...over,
  }
}

// ---------------------------------------------------------------------------
// Runner REAL + consoleApi/db stubbed (rota canônica com 2ª opinião)
// ---------------------------------------------------------------------------

const HEADER_BLOCO = 'PONTOS_DE_INCERTEZA_DECLARADOS_PELO_DEV:'

interface SentMessage {
  key: string
  model: string
  message: string
}

function makeSecondOpinionHarness(script: Record<string, string>) {
  const sent: SentMessage[] = []
  const sessions = new Map<string, { model: string }>()
  let counter = 0

  const consoleApi: ReviewConsoleApi = {
    async createSession(input) {
      const sessionId = `sess-${++counter}`
      sessions.set(sessionId, { model: String(input.model ?? '') })
      return { sessionId, sessionKey: input.key, agentId: input.agentId }
    },
    async sendMessage({ session, message }) {
      sent.push({ key: session.sessionKey, model: sessions.get(session.sessionId)?.model ?? '', message })
    },
    async getSessionStatus(session): Promise<ReviewConsoleSessionStatus> {
      const model = sessions.get(session.sessionId)?.model ?? ''
      const lastResponse = script[model]
      if (!lastResponse) return { isComplete: false, isFailed: true, error: `sem resposta scriptada para ${model}` }
      return { isComplete: true, lastResponse }
    },
  }

  // Cadeia ANALYST com 2 modelos (mesma query do start.ts); demais SQLs → vazio.
  const db = {
    async query(sql: string) {
      if (sql.includes('project_model_selection')) {
        return [[{ model: 'model-a' }, { model: 'model-b' }], []]
      }
      return [[], []]
    },
  }

  const runner = new SubtaskReviewRunner(consoleApi, db, {
    flagResolver: key => key === REVIEW_SECOND_OPINION_FLAG_KEY,
    pollIntervalMs: 1,
    timeoutMs: 5_000,
    now: () => 1_000,
    emitEvent: () => undefined,
  })

  return { runner, sent }
}

// Script que força 2ª opinião: 1ª com efetiva 40 (< limiar 60), 2ª com 85.
const SECOND_SCRIPT: Record<string, string> = {
  'model-a': reviewResponse({
    verdict: 'aprovado',
    confidence: 40,
    justification: 'Faixa 40–69: material grande demais para validar todos os critérios no diff.',
  }),
  'model-b': reviewResponse({ verdict: 'aprovado', confidence: 85 }),
}

// ---------------------------------------------------------------------------
// 1. POSITIVO — seção presente → injeção na 1ª e na 2ª opiniões
// ---------------------------------------------------------------------------

describe('T12/ST3 — injeção positiva no fluxo de revisão', () => {
  it('prompt da 1ª opinião (montado pelo caller) contém o bloco com os itens parseados', async () => {
    const { runner, inputs } = makeStubRunner()
    const callback = createAnalystReviewCallback(makeDeps(runner))

    await callback(devRequest(), {} as never)

    expect(inputs).toHaveLength(1)
    const input = inputs[0]
    // Parser T12 aplicado à resposta bruta do DEV.
    expect(input.pontosDeIncerteza).toEqual(PONTOS_ESPERADOS)
    expect(input.pontosDeIncerteza).toEqual(parseDevUncertaintySection(DEV_RESPONSE_COM_SECAO))
    // Bloco D8 renderizado por buildReviewPrompt no prompt da 1ª opinião.
    expect(input.prompt).toContain(HEADER_BLOCO)
    for (const ponto of PONTOS_ESPERADOS) expect(input.prompt).toContain(`- ${ponto}`)
    // Repasse explícito ao runner (que propaga a resolveReviewRound/2ª opinião — T5/T6).
    expect(input.material).toBe(DIFF_MATERIAL)
    expect(input.materialKind).toBe('diff')
    expect(input.round).toBe(1)
  })

  it('prompt da 2ª opinião (runner real + consoleApi stub) traz os mesmos pontos via prompt_context', async () => {
    const { runner, sent } = makeSecondOpinionHarness(SECOND_SCRIPT)
    const callback = createAnalystReviewCallback(makeDeps(runner))

    const result = await callback(devRequest(), {} as never)

    const primeira = sent.find(m => m.model === 'model-a')
    const segunda = sent.find(m => m.model === 'model-b')
    expect(primeira, '1ª opinião deve ter sido solicitada').toBeDefined()
    expect(segunda, 'rota divergente deve ter disparado 2ª opinião').toBeDefined()

    for (const ponto of PONTOS_ESPERADOS) {
      expect(primeira!.message).toContain(`- ${ponto}`)
      expect(segunda!.message).toContain(`- ${ponto}`)
    }
    expect(segunda!.message).toContain(HEADER_BLOCO)
    // Sem gate: veredito vem da resolução T5 (2ª ganha por confiança efetiva).
    expect(result.verdict).toBe('aprovado')
    expect(result.confidenceEffective).toBe(85)
  })
})

// ---------------------------------------------------------------------------
// 2. NEGATIVO — sem seção → comportamento atual inalterado
// ---------------------------------------------------------------------------

describe('T12/ST3 — resposta sem seção mantém o comportamento-base', () => {
  it('prompt da 1ª opinião é BYTE-IDÊNTICO ao buildReviewPrompt sem pontosDeIncerteza', async () => {
    const { runner, inputs } = makeStubRunner()
    const callback = createAnalystReviewCallback(makeDeps(runner))

    await callback(devRequest({ devResponse: DEV_RESPONSE_SEM_SECAO }), {} as never)

    const input = inputs[0]
    expect(input.pontosDeIncerteza).toEqual([])
    const promptBase = buildReviewPrompt({
      criterios: CRITERIOS,
      material: DIFF_MATERIAL,
      materialKind: 'diff',
    })
    expect(input.prompt).toBe(promptBase) // strictEqual — garantia T6 p/ array vazio
    expect(input.prompt).not.toContain('PONTOS_DE_INCERTEZA')
  })

  it('runner real: nenhum prompt (1ª ou 2ª opinião) contém o bloco D8 e a rodada é idêntica à base', async () => {
    const comSecao = makeSecondOpinionHarness(SECOND_SCRIPT)
    const semSecao = makeSecondOpinionHarness(SECOND_SCRIPT)

    const callbackCom = createAnalystReviewCallback(makeDeps(comSecao.runner))
    const callbackSem = createAnalystReviewCallback(makeDeps(semSecao.runner))

    // Fluxo inalterado: o resultado do caller é o mesmo com ou sem seção.
    const resultCom = await callbackCom(devRequest(), {} as never)
    const resultSem = await callbackSem(devRequest({ devResponse: DEV_RESPONSE_SEM_SECAO }), {} as never)
    expect(resultSem).toEqual(resultCom)
    expect(resultSem.verdict).toBe('aprovado')
    expect(resultSem.confidenceEffective).toBe(85)

    // Sem seção → bloco ausente em TODAS as mensagens (1ª e 2ª opiniões).
    expect(semSecao.sent).toHaveLength(2)
    for (const m of semSecao.sent) expect(m.message).not.toContain('PONTOS_DE_INCERTEZA')
    // Com seção → bloco presente nas duas opiniões (contraste).
    expect(comSecao.sent).toHaveLength(2)
    for (const m of comSecao.sent) expect(m.message).toContain(HEADER_BLOCO)
  })
})

// ---------------------------------------------------------------------------
// 3. SEM GATE (D8) — incerteza nunca altera veredito/penalidades/bloqueios
// ---------------------------------------------------------------------------

describe('T12/D8 — PONTOS_DE_INCERTEZA nunca é gate', () => {
  it('REVIEW_ROUND_PENALTIES permanece a tabela canônica (30/10/15) — nenhuma pena nova', () => {
    expect(REVIEW_ROUND_PENALTIES).toEqual({
      porCitacaoFantasma: 30,
      porCriterioFaltante: 10,
      esforcoImplausivel: 15,
    })
  })

  it('mesma rodada scriptada: resolução com e sem seção é IDÊNTICA (veredito, efetiva, divergência, warnings)', async () => {
    const comSecao = makeSecondOpinionHarness(SECOND_SCRIPT)
    const semSecao = makeSecondOpinionHarness(SECOND_SCRIPT)

    const runnerCom = comSecao.runner.runReviewRound.bind(comSecao.runner)
    const runnerSem = semSecao.runner.runReviewRound.bind(semSecao.runner)

    const pontos = parseDevUncertaintySection(DEV_RESPONSE_COM_SECAO)
    const base = {
      projectSlug: 'projeto-x',
      agentId: 'analista-1',
      subtaskId: 1930,
      round: 1,
      criterios: CRITERIOS,
      material: DIFF_MATERIAL,
      materialKind: 'diff' as const,
    }
    const outcomeCom = await runnerCom({ ...base, prompt: buildReviewPrompt({ ...base, pontosDeIncerteza: pontos }), pontosDeIncerteza: pontos })
    const outcomeSem = await runnerSem({ ...base, prompt: buildReviewPrompt(base), pontosDeIncerteza: [] })

    expect(outcomeCom.resolution).toEqual(outcomeSem.resolution)
    expect(mapReviewRoundOutcome(outcomeCom)).toEqual(mapReviewRoundOutcome(outcomeSem))
    // O único efeito observável é o bloco textual no prompt da 1ª opinião:
    // removido exatamente o bloco D8 (seção + separadores), o prompt volta a
    // ser byte-idêntico ao prompt-base sem incerteza.
    const promptCom = buildReviewPrompt({ ...base, pontosDeIncerteza: pontos })
    const promptSem = buildReviewPrompt(base)
    const inicioBloco = promptCom.indexOf(`\n\n${HEADER_BLOCO}`)
    const fimBloco = promptCom.indexOf('RÉGUA DE CONFIANÇA')
    expect(inicioBloco).toBeGreaterThan(-1)
    expect(fimBloco).toBeGreaterThan(inicioBloco)
    const reconstruido = promptCom.slice(0, inicioBloco) + '\n\n' + promptCom.slice(fimBloco)
    expect(reconstruido).toBe(promptSem)
  })

  it('caller não altera o resultado quando a resposta DEV só muda pela seção', async () => {
    const { runner } = makeStubRunner(stubOutcome('reprovado'))
    const callback = createAnalystReviewCallback(makeDeps(runner))

    const comSecao = await callback(devRequest(), {} as never)
    const semSecao = await callback(devRequest({ devResponse: DEV_RESPONSE_SEM_SECAO }), {} as never)

    expect(comSecao).toEqual(semSecao)
    expect(comSecao.verdict).toBe('reprovado')
    expect(comSecao.reasons).toEqual(['Falta validar o revert'])
    expect(comSecao.guidance).toEqual(['Adicionar evidência de revert no relatório.'])
  })
})

// ---------------------------------------------------------------------------
// 4. Contrato de mapeamento (sanidade do caller isolado)
// ---------------------------------------------------------------------------

describe('T12/ST3 — mapeamento rodada → AnalystReviewResult', () => {
  it('unavailable: veredito fail-open propagado com error (nunca aprovação silenciosa)', () => {
    const outcome = stubOutcome('aprovado')
    const unavailable: ReviewRoundOutcome = {
      ...outcome,
      resolution: { ...outcome.resolution, effective_verdict: 'unavailable', effective_confidence: 0 },
      firstOpinion: { ...outcome.firstOpinion, available: false, verdict: 'unavailable', parsed: null, error: 'Cadeia esgotada' },
    }
    const result: AnalystReviewResult = mapReviewRoundOutcome(unavailable)
    expect(result.verdict).toBe('unavailable')
    expect(result.error).toBe('Cadeia esgotada')
    expect(result.confidenceEffective).toBe(0)
  })

  it('relatório sem resolveMaterial: material cai na resposta bruta do DEV', async () => {
    const { runner, inputs } = makeStubRunner()
    const deps = makeDeps(runner)
    delete (deps as { resolveMaterial?: unknown }).resolveMaterial
    const callback = createAnalystReviewCallback(deps)

    await callback(devRequest({ materialKind: 'relatorio', hasChanges: false }), {} as never)

    expect(inputs[0].material).toBe(DEV_RESPONSE_COM_SECAO)
    expect(inputs[0].materialKind).toBe('relatorio')
    expect(inputs[0].pontosDeIncerteza).toEqual(PONTOS_ESPERADOS)
  })
})
