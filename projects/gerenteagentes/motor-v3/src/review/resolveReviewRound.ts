/**
 * V6 — Resolver de rodada de revisão (`resolveReviewRound`) — T5.
 *
 * Função PURA, sem I/O: decide se o veredito da 1ª opinião vale, se a rodada
 * exige 2ª opinião e qual veredito efetivo prevalece no desempate. Consumidor:
 * runner da rodada (T6 monta o prompt final a partir de `prompt_context`;
 * T8 faz o alert de chat dos warnings).
 *
 * Regras canônicas (§4 V6 de `docs/REVISAO-ANALISTA-SUBTAREFAS.md`):
 * 1. Confiança efetiva = declarada (null→0, clamp 0–100) rebaixada por tabela
 *    determinística (`REVIEW_ROUND_PENALTIES`): −30 por citação fantasma,
 *    −10 por critério faltante, −15 (uma vez) por esforço implausível; piso 0.
 * 2. Efetiva ≥ limiar (default 60) da 1ª → veredito da 1ª vale; encerra.
 * 3. Efetiva < limiar → 2ª opinião com o PRÓXIMO modelo ENABLED da cadeia
 *    ANALYST depois do emissor; `prompt_context` traz os blocos de dados
 *    (material original, veredito/ressalvas da 1ª, citações fantasmas e
 *    PONTOS_DE_INCERTEZA do DEV — D8). A efetiva da 1ª volta como veredito
 *    provisório em `effective_verdict`/`effective_confidence`.
 * 4. Desempate com 2 opiniões: prevalece a MAIOR confiança efetiva;
 *    empate exato → 1ª opinião (determinismo).
 * 5. Teto de 2 opiniões por rodada; 2ª também abaixo do limiar → maior
 *    efetiva + warning `baixa_confianca_ambas` (fail-open de confiança:
 *    nunca bloqueia só por isso — D1).
 * 6. Sem próximo modelo enabled após o emissor → degrada: vale a 1ª +
 *    warning `single_model_chain`.
 * 7. `secondOpinionBlocked` (infra) quando a rodada exigiria 2ª → vale a 1ª
 *    + warning `second_opinion_unavailable`.
 *
 * Proibições deste módulo (verificadas por teste): nenhum import de banco de
 * dados, rede, APIs do Node, log em stdout, relógio ou aleatoriedade; importa
 * apenas TIPOS de `./verdictParser`, `./citationCheck`, `./structuralChecks`.
 */

import type { ReviewCitationCheckResult, ReviewCitationInvalid } from './citationCheck.js'
import type { CriterionCoverageResult, EffortSizeResult } from './structuralChecks.js'
import type { ParsedVerdict, ReviewVerdict } from './verdictParser.js'

// ---------------------------------------------------------------------------
// Constantes exportadas
// ---------------------------------------------------------------------------

/** Tabela de rebaixamento da confiança efetiva (pontos por fator). */
export const REVIEW_ROUND_PENALTIES = {
  /** −30 por citação fantasma (cada item em `citations.invalid`). */
  porCitacaoFantasma: 30,
  /** −10 por critério faltante (cada item em `coverage.missing`). */
  porCriterioFaltante: 10,
  /** −15, aplicado uma única vez, quando `effort.esforco_implausivel`. */
  esforcoImplausivel: 15,
} as const

/** Warnings literais exatos emitidos na saída (consumidos por T8/alertas). */
export const REVIEW_ROUND_WARNINGS = {
  baixa_confianca_ambas: 'baixa_confianca_ambas',
  single_model_chain: 'single_model_chain',
  second_opinion_unavailable: 'second_opinion_unavailable',
} as const

export type ReviewRoundWarning = (typeof REVIEW_ROUND_WARNINGS)[keyof typeof REVIEW_ROUND_WARNINGS]

/** Limiar default da confiança efetiva (MOTOR_SUBTASK_REVIEW_MIN_CONFIDENCE — D5/D6). */
export const REVIEW_ROUND_DEFAULT_THRESHOLD = 60

// ---------------------------------------------------------------------------
// Contratos de entrada
// ---------------------------------------------------------------------------

/** Uma opinião de revisor na rodada (máx. 2 por rodada — teto V6). */
export interface ReviewOpinion {
  /** Identificador do modelo emissor (casa com `chain[].model`). */
  model: string
  /** Veredito já parseado (V1). */
  parsed: ParsedVerdict
  /** Resultado do grounding check (V3), quando disponível. */
  citations?: ReviewCitationCheckResult | null
  /** Resultado da cobertura de critérios (V3), quando disponível. */
  coverage?: CriterionCoverageResult | null
  /** Resultado do check de esforço (V4), quando disponível. */
  effort?: EffortSizeResult | null
}

/** Elemento da cadeia ANALYST ordenada (D4). */
export interface ReviewRoundChainModel {
  model: string
  enabled: boolean
}

/** Entrada do resolvedor. */
export interface ReviewRoundInput {
  /**
   * Opiniões da rodada, em ordem de emissão: `[0]` = 1ª opinião,
   * `[1]` = 2ª (quando existir). Além de 2 entradas, as excedentes são
   * ignoradas (teto de 2 por rodada).
   */
  opinions: ReviewOpinion[]
  /** Cadeia ANALYST ordenada, com flag de habilitação por modelo. */
  chain: readonly ReviewRoundChainModel[]
  /** Limiar de confiança efetiva; default {@link REVIEW_ROUND_DEFAULT_THRESHOLD}. */
  threshold?: number
  /** Material original revisado (repassado ao prompt da 2ª opinião). */
  materialOriginal?: string
  /** PONTOS_DE_INCERTEZA do DEV (D8; repassados ao prompt da 2ª opinião). */
  pontosDeIncerteza?: string[]
  /** `true` quando a 2ª opinião está indisponível por infraestrutura (caso 7). */
  secondOpinionBlocked?: boolean
}

// ---------------------------------------------------------------------------
// Contratos de saída
// ---------------------------------------------------------------------------

/** Ponteiro de rebaixamento aplicado por fator (em PONTOS, não em contagem). */
export interface ReviewOpinionPenalties {
  /** 30 × nº de citações inválidas. */
  citacoes_fantasmas: number
  /** 10 × nº de critérios faltantes. */
  criterios_faltantes: number
  /** 15 quando esforço implausível; 0 caso contrário (aplicado uma vez). */
  esforco_implausivel: number
}

/** Resolução por opinião (auditoria do cálculo). */
export interface ReviewOpinionResolution {
  model: string
  /** Confiança declarada clampada (null → 0). */
  declared_confidence: number
  /** Declarada menos a soma dos rebaixamentos, piso 0. */
  effective_confidence: number
  penalties_applied: ReviewOpinionPenalties
}

/** Blocos de dados determinísticos para o runner montar o prompt da 2ª opinião (T6). */
export interface ReviewSecondOpinionPromptContext {
  /** Material original revisado (`''` quando não informado). */
  material_original: string
  /** Veredito e ressalvas da 1ª opinião. */
  primeira_opiniao: {
    model: string
    verdict: ReviewVerdict
    summary: string
    reasons: string[]
    guidance: string
  }
  /** Citações fantasmas da 1ª opinião (V2) — incluídas nominalmente no prompt (D8). */
  citacoes_fantasmas: ReviewCitationInvalid[]
  /** PONTOS_DE_INCERTEZA do DEV (D8). */
  pontos_de_incerteza: string[]
}

/** Requisição de 2ª opinião produzida pela rodada. */
export interface ReviewSecondOpinionRequest {
  /** `true` apenas quando há próximo modelo enabled e a rodada exige 2ª. */
  required: boolean
  /** Modelo escolhido; `null` quando `required === false`. */
  next_model: string | null
  /** Blocos do prompt; `null` quando nenhuma 2ª opinião será/requestada não é necessária. */
  prompt_context: ReviewSecondOpinionPromptContext | null
}

/** Saída completa do resolvedor (§4 V6). */
export interface ReviewRoundResolution {
  effective_verdict: ReviewVerdict
  effective_confidence: number
  /** Resolução por opinião processada (máx. 2). */
  opinions: ReviewOpinionResolution[]
  /** `true` quando há 2 opiniões na rodada com vereditos diferentes. */
  divergent: boolean
  /** Strings literais de {@link REVIEW_ROUND_WARNINGS}. */
  warnings: string[]
  /**
   * `null` quando a rodada já tem as 2 opiniões (teto atingido) ou quando não
   * há opinião alguma; caso contrário, o estado da requisição de 2ª opinião.
   */
  second_opinion: ReviewSecondOpinionRequest | null
}

// ---------------------------------------------------------------------------
// Internos determinísticos (zero I/O, sem relógio nem aleatoriedade)
// ---------------------------------------------------------------------------

function clamp0to100(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 100) return 100
  return value
}

/** Confiança declarada normalizada: null/não-numérico → 0; clamp 0–100. */
function declaredConfidenceOf(opinion: ReviewOpinion): number {
  const raw = opinion.parsed?.confidence
  return typeof raw === 'number' ? clamp0to100(raw) : 0
}

/** Penalidades (em pontos) de uma opinião a partir dos checks V2/V3/V4. */
function penaltiesOf(opinion: ReviewOpinion): ReviewOpinionPenalties {
  const invalidCount = opinion.citations?.invalid?.length ?? 0
  const missingCount = opinion.coverage?.missing?.length ?? 0
  const effortFlag = opinion.effort?.esforco_implausivel === true
  return {
    citacoes_fantasmas: REVIEW_ROUND_PENALTIES.porCitacaoFantasma * invalidCount,
    criterios_faltantes: REVIEW_ROUND_PENALTIES.porCriterioFaltante * missingCount,
    esforco_implausivel: effortFlag ? REVIEW_ROUND_PENALTIES.esforcoImplausivel : 0,
  }
}

/** Resolve uma opinião bruta em (declarada, efetiva, penalidades). */
function resolveOpinion(opinion: ReviewOpinion): ReviewOpinionResolution {
  const declared = declaredConfidenceOf(opinion)
  const penalties = penaltiesOf(opinion)
  const total = penalties.citacoes_fantasmas + penalties.criterios_faltantes + penalties.esforco_implausivel
  const effective = Math.max(0, declared - total)
  return {
    model: opinion.model,
    declared_confidence: declared,
    effective_confidence: effective,
    penalties_applied: penalties,
  }
}

/**
 * Próximo modelo ENABLED da cadeia depois do emissor (regra 3):
 * - emissor presente na chain → busca `enabled` estritamente após o 1º índice dele;
 * - emissor ausente da chain → primeiro `enabled` cujo modelo ≠ emissor.
 */
function nextEnabledAfterEmitter(
  chain: readonly ReviewRoundChainModel[],
  emitterModel: string,
): string | null {
  const emitterIndex = chain.findIndex((entry) => entry.model === emitterModel)
  if (emitterIndex >= 0) {
    for (let i = emitterIndex + 1; i < chain.length; i++) {
      const entry = chain[i]
      if (entry?.enabled && entry.model !== emitterModel) return entry.model
    }
    return null
  }
  for (const entry of chain) {
    if (entry.enabled && entry.model !== emitterModel) return entry.model
  }
  return null
}

/**
 * Blocos de dados do prompt da 2ª opinião (material + 1ª + fantasmas + D8).
 */
function buildPromptContext(
  opinion: ReviewOpinion,
  input: ReviewRoundInput,
): ReviewSecondOpinionPromptContext {
  return {
    material_original: input.materialOriginal ?? '',
    primeira_opiniao: {
      model: opinion.model,
      verdict: opinion.parsed.verdict,
      summary: opinion.parsed.summary,
      reasons: [...opinion.parsed.reasons],
      guidance: opinion.parsed.guidance,
    },
    citacoes_fantasmas: (opinion.citations?.invalid ?? []).map((c) => ({ ...c })),
    pontos_de_incerteza: [...(input.pontosDeIncerteza ?? [])],
  }
}

/** Resolução neutra/fallback (rodada vazia ou narrowing defensivo). */
function unavailableResolution(
  opinions: readonly ReviewOpinionResolution[] = [],
): ReviewRoundResolution {
  return {
    effective_verdict: 'unavailable',
    effective_confidence: 0,
    opinions: [...opinions],
    divergent: false,
    warnings: [],
    second_opinion: null,
  }
}

// ---------------------------------------------------------------------------
// API principal
// ---------------------------------------------------------------------------

/**
 * Resolve a rodada de revisão (V6) — pura e determinística.
 * Ver documentação de regras no cabeçalho do módulo.
 */
export function resolveReviewRound(input: ReviewRoundInput): ReviewRoundResolution {
  const threshold =
    typeof input.threshold === 'number' && Number.isFinite(input.threshold)
      ? input.threshold
      : REVIEW_ROUND_DEFAULT_THRESHOLD

  // Teto de 2 opiniões por rodada: excedentes são ignorados.
  const roundOpinions = input.opinions.slice(0, 2)
  const resolved = roundOpinions.map(resolveOpinion)

  // Rodada vazia (defensivo — não deve ocorrer no fluxo normal): nada vale.
  if (roundOpinions.length === 0) {
    return unavailableResolution()
  }

  const first = roundOpinions[0]
  const firstResolved = resolved[0]
  if (!first || !firstResolved) {
    // Inatingível: `roundOpinions.length > 0` garantido acima; narrowing exigido
    // por `noUncheckedIndexedAccess` do tsconfig.base.
    return unavailableResolution(resolved)
  }

  // ---- Regras 4/5: rodada completa (2ª opinião já presente) ---------------
  const second = roundOpinions[1]
  const secondResolved = resolved[1]
  if (second && secondResolved) {
    // Desempate: maior confiança efetiva; empate exato → 1ª (determinismo).
    const winnerIdx = secondResolved.effective_confidence > firstResolved.effective_confidence ? 1 : 0
    const winnerOpinion = winnerIdx === 0 ? first : second
    const winnerResolved = winnerIdx === 0 ? firstResolved : secondResolved

    const warnings: string[] = []
    // Fail-open de confiança (D1): registra o alerta, mas o veredito vale.
    if (
      firstResolved.effective_confidence < threshold &&
      secondResolved.effective_confidence < threshold
    ) {
      warnings.push(REVIEW_ROUND_WARNINGS.baixa_confianca_ambas)
    }

    return {
      effective_verdict: winnerOpinion.parsed.verdict,
      effective_confidence: winnerResolved.effective_confidence,
      opinions: resolved,
      divergent: first.parsed.verdict !== second.parsed.verdict,
      warnings,
      // Teto atingido: não há 3ª opinião a requisitar.
      second_opinion: null,
    }
  }

  // ---- Regra 2: 1ª acima do limiar → veredito da 1ª vale; encerra ---------
  if (firstResolved.effective_confidence >= threshold) {
    return {
      effective_verdict: first.parsed.verdict,
      effective_confidence: firstResolved.effective_confidence,
      opinions: resolved,
      divergent: false,
      warnings: [],
      second_opinion: { required: false, next_model: null, prompt_context: null },
    }
  }

  // ---- Regra 3: abaixo do limiar → decidir a requisição de 2ª opinião ------
  const nextModel = nextEnabledAfterEmitter(input.chain, first.model)

  // Regra 6: sem próximo enabled (1 modelo só / nenhum outro após o emissor).
  if (nextModel === null) {
    return {
      effective_verdict: first.parsed.verdict,
      effective_confidence: firstResolved.effective_confidence,
      opinions: resolved,
      divergent: false,
      warnings: [REVIEW_ROUND_WARNINGS.single_model_chain],
      second_opinion: { required: false, next_model: null, prompt_context: null },
    }
  }

  // Regra 7: candidato existe, mas a 2ª opinião está bloqueada por infraestrutura.
  if (input.secondOpinionBlocked === true) {
    return {
      effective_verdict: first.parsed.verdict,
      effective_confidence: firstResolved.effective_confidence,
      opinions: resolved,
      divergent: false,
      warnings: [REVIEW_ROUND_WARNINGS.second_opinion_unavailable],
      second_opinion: { required: false, next_model: null, prompt_context: null },
    }
  }

  // Requisição de 2ª opinião; efetiva da 1ª volta como veredito provisório.
  return {
    effective_verdict: first.parsed.verdict,
    effective_confidence: firstResolved.effective_confidence,
    opinions: resolved,
    divergent: false,
    warnings: [],
    second_opinion: {
      required: true,
      next_model: nextModel,
      prompt_context: buildPromptContext(first, input),
    },
  }
}
