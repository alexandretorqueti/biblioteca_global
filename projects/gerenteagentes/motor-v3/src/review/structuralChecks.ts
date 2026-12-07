/**
 * V3 + V4 — Structural checks da revisão do analista
 * (`docs/REVISAO-ANALISTA-SUBTAREFAS.md` §4 V3/V4; tarefa `task-p2-1209`, subtarefa 1906).
 *
 * Contrato: módulo PURO — zero I/O (sem fs, child_process, rede, banco, bus) e sem import de
 * outros módulos de review. A compatibilidade com `ParsedVerdict.criteria[]` de T2
 * (`verdictParser.ts`) é por tipagem estrutural (`ReviewCriterionLike`), a mesma técnica usada
 * por `citationCheck.ts` (T3), mantendo os módulos independentes e paralelizáveis.
 *
 * V3 — Cobertura de critérios (`checkCriterionCoverage`):
 * - Entrada: lista de critérios de aceite extraída da subtarefa (briefing) + blocos
 *   `criteria[]` do veredito parseado.
 * - Saída: `{ criteria_total, criteria_answered, missing[], revisao_fraca }`.
 * - Critério da subtarefa sem resposta vira item em `missing[]` com
 *   `status: 'nao_verificavel'` (preservando ordem e texto original).
 * - Matching normalizado dos dois lados: caixa minúscula, acentos removidos
 *   (NFD + strip de combining marks), whitespace colapsado, pontuação de contorno removida.
 *   Um bloco responde um critério quando o campo `criterio` normalizado é igual, ou um contém
 *   o outro (guarda anti-casualidade: lado mais curto com ≥ 12 caracteres), ou o `raw`
 *   normalizado do bloco contém o critério (mesma guarda de 12 caracteres). Bloco precisa ter
 *   conteúdo substantivo: `pergunta` ou `evidencia` não vazias, ou `raw` com texto além do
 *   próprio marcador `PERGUNTA_POR_CRITERIO`.
 * - Cada critério é avaliado independentemente (um bloco pode responder vários); duplicatas
 *   na lista da subtarefa são deduplicadas pelo texto normalizado; `revisao_fraca` =
 *   `criteria_total > 0 && missing/criteria_total >= 0.5` (sem divisão por zero).
 *
 * V4 — Esforço × tamanho (`checkEffortSize`):
 * - Entrada: duração da sessão de revisão em ms (`motor_agent_sessions.opened_at`→`closed_at`,
 *   fornecida pelo caller; sessão sem `closed_at` chega como `duracaoMs: null`) + tamanho do
 *   material (`{ kind: 'diff'; linhas }` ou `{ kind: 'relatorio'; caracteres }`).
 * - Regra determinística calibrável pela tabela exportada `ESFORCO_LIMIARES`
 *   (V8/T11 poderá recalibrar por modelo; override pontual via parâmetro `limiares`):
 *   abaixo de `tamanhoMinimo` não sinaliza; acima, `taxa = tamanho / segundos` >
 *   `taxaMaxPorSegundo` → flag `esforco_implausivel`.
 * - Entradas inválidas/ausentes produzem `aplicavel: false` com `motivo` correspondente —
 *   nunca falso positivo, nunca exceção (inclusive para números extremos; taxa não-finita é
 *   tratada com `Number.isFinite`).
 *
 * Política — NÃO decidida aqui (fica com V6/T5): `missing[]` não vazio → ressalva no veredito
 * efetivo; `revisao_fraca` → segunda opinião; `esforco_implausivel` → ressalva + peso negativo
 * na confiança efetiva. A flag V4 SOZINHA NUNCA reprova nem bloqueia — é sinal de auditoria.
 * Este módulo apenas expõe os dados. Wiring no consumidor (WorkerLauncher/review runner) é
 * T6/T7, fora deste escopo.
 */

// ---------------------------------------------------------------------------
// V3 — Cobertura de critérios
// ---------------------------------------------------------------------------

/**
 * Bloco de critério do veredito como consumido por V3 (tipagem estrutural — compatível por
 * posição com `ParsedVerdict.criteria[]` de T2; `raw` é obrigatório no parser mas opcional
 * aqui para tolerar construções parciais).
 */
export type ReviewCriterionLike = {
  criterio?: string | null
  pergunta?: string | null
  evidencia?: string | null
  raw?: string
}

/** Entrada de `checkCriterionCoverage`. */
export type CriterionCoverageInput = {
  /** Critérios de aceite da subtarefa (extraídos do briefing pelo caller). */
  subtaskCriteria: readonly string[]
  /** Blocos `criteria[]` do veredito do analista. */
  verdictCriteria: readonly ReviewCriterionLike[]
}

/** Critério não respondido: `nao_verificavel` forçado (semântica §4 V3). */
export type CriterionCoverageMissing = {
  criterio: string
  status: 'nao_verificavel'
}

/** Saída de `checkCriterionCoverage` (dados; a política de ressalva/segunda opinião é V6/T5). */
export type CriterionCoverageResult = {
  criteria_total: number
  criteria_answered: number
  missing: CriterionCoverageMissing[]
  /** `true` quando há critérios e a razão `missing/total >= 0.5` (revisão fraca). */
  revisao_fraca: boolean
}

const RE_ACCENTS = /[\u0300-\u036f]/g
const RE_WHITESPACE = /\s+/g
const RE_EDGE_PUNCT = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu
const RE_MARCADOR_PERGUNTA = /pergunta[\s_-]*por[\s_-]*criterio/g
const RE_NON_ALNUM = /[^a-z0-9]/g

/** Guarda anti-casualidade para matches por contenção (§4 V3). */
const CONTENCION_MIN_CHARS = 12

/**
 * Normalização dos dois lados do matching: caixa minúscula, remoção de acentos
 * (NFD + strip de combining marks), colapso de whitespace, trim e remoção de
 * pontuação de contorno.
 */
function normalizarTexto(valor: string | null | undefined): string {
  if (typeof valor !== 'string') return ''
  return valor
    .toLowerCase()
    .normalize('NFD')
    .replace(RE_ACCENTS, '')
    .replace(RE_WHITESPACE, ' ')
    .trim()
    .replace(RE_EDGE_PUNCT, '')
    .trim()
}

/** Contenção mútua com guarda: só vale se o lado mais curto tiver ≥ 12 caracteres. */
function contemComGuarda(a: string, b: string): boolean {
  if (!a || !b) return false
  if (Math.min(a.length, b.length) < CONTENCION_MIN_CHARS) return false
  return a.includes(b) || b.includes(a)
}

/**
 * Bloco tem conteúdo substantivo? `pergunta` ou `evidencia` não vazias, ou `raw` com
 * texto além do próprio marcador `PERGUNTA_POR_CRITERIO`.
 */
function blocoSubstantivo(bloco: ReviewCriterionLike): boolean {
  if (normalizarTexto(bloco.pergunta)) return true
  if (normalizarTexto(bloco.evidencia)) return true
  const raw = normalizarTexto(bloco.raw)
  if (!raw) return false
  const semMarcador = raw.replace(RE_MARCADOR_PERGUNTA, '').replace(RE_NON_ALNUM, '')
  return semMarcador.length > 0
}

/**
 * V3 — Cobertura de critérios (pura). Não decide política: `missing`/`revisao_fraca` são
 * dados para V6/T5 aplicar ressalva e segunda opinião.
 */
export function checkCriterionCoverage(input: CriterionCoverageInput): CriterionCoverageResult {
  const subtaskCriteria = Array.isArray(input?.subtaskCriteria) ? input.subtaskCriteria : []
  const verdictCriteria = Array.isArray(input?.verdictCriteria) ? input.verdictCriteria : []

  // Dedup por texto normalizado; preserva ordem e texto original (primeira ocorrência).
  const vistos = new Set<string>()
  const alvos: Array<{ original: string; norma: string }> = []
  for (const bruto of subtaskCriteria) {
    if (typeof bruto !== 'string') continue
    const norma = normalizarTexto(bruto)
    if (!norma || vistos.has(norma)) continue
    vistos.add(norma)
    alvos.push({ original: bruto, norma })
  }

  const blocos = verdictCriteria
    .filter((b): b is ReviewCriterionLike => Boolean(b) && typeof b === 'object')
    .map((b) => ({
      substantivo: blocoSubstantivo(b),
      criterio: normalizarTexto(b.criterio),
      raw: normalizarTexto(b.raw),
    }))

  const missing: CriterionCoverageMissing[] = []
  for (const alvo of alvos) {
    const respondido = blocos.some((bloco) => {
      if (!bloco.substantivo) return false
      if (bloco.criterio && (bloco.criterio === alvo.norma || contemComGuarda(bloco.criterio, alvo.norma))) {
        return true
      }
      // `raw` contém o critério: o lado mais curto é o critério → mesma guarda.
      if (bloco.raw && alvo.norma.length >= CONTENCION_MIN_CHARS && bloco.raw.includes(alvo.norma)) {
        return true
      }
      return false
    })
    if (!respondido) missing.push({ criterio: alvo.original, status: 'nao_verificavel' })
  }

  const criteria_total = alvos.length
  return {
    criteria_total,
    criteria_answered: criteria_total - missing.length,
    missing,
    revisao_fraca: criteria_total > 0 && missing.length / criteria_total >= 0.5,
  }
}

// ---------------------------------------------------------------------------
// V4 — Esforço × tamanho
// ---------------------------------------------------------------------------

/** Material revisado: diff por linhas; relatório (subtarefa sem código) por caracteres. */
export type ReviewEffortMaterial =
  | { kind: 'diff'; linhas: number }
  | { kind: 'relatorio'; caracteres: number }

/** Par de limiares de um tipo de material. */
export type EsforcoLimiarEntrada = {
  /** Abaixo deste tamanho a taxa não é sinalizada (evita falso positivo em material curto). */
  tamanhoMinimo: number
  /** Máximo de unidades (linhas ou caracteres) por segundo considerado plausível. */
  taxaMaxPorSegundo: number
}

/** Tabela de limiares (calibrável — V8/T11 poderá recalibrar por modelo). */
export type EsforcoLimiares = {
  diff: EsforcoLimiarEntrada
  relatorio: EsforcoLimiarEntrada
}

/**
 * Limiares iniciais (§4 V4, ex.: "> 50 linhas de diff por segundo sustentadas").
 * Exportada para permitir override do caller sem editar o código; o parâmetro
 * `limiares` de `checkEffortSize` aceita override parcial por tipo de material.
 */
export const ESFORCO_LIMIARES: EsforcoLimiares = {
  diff: { tamanhoMinimo: 200, taxaMaxPorSegundo: 50 },
  relatorio: { tamanhoMinimo: 5000, taxaMaxPorSegundo: 1000 },
}

/** Motivo da avaliação (closure do §4 V4; `null` quando a flag `esforco_implausivel` subiu). */
export type EsforcoMotivo =
  | 'duracao_invalida'
  | 'material_informado'
  | 'abaixo_do_tamanho_minimo'
  | 'dentro_do_limite'
  | null

/** Saída de `checkEffortSize` (dados; ressalva/peso negativo na confiança é V6/T5). */
export type EffortSizeResult = {
  aplicavel: boolean
  taxa_por_segundo: number | null
  limite_aplicado: number | null
  esforco_implausivel: boolean
  motivo: EsforcoMotivo
}

/** Entrada de `checkEffortSize`. */
export type EffortSizeInput = {
  /** Duração da sessão de revisão em ms; `null`/`undefined` quando indisponível. */
  duracaoMs: number | null | undefined
  /** Tamanho do material revisado; `null`/`undefined` quando desconhecido. */
  material: ReviewEffortMaterial | null | undefined
  /** Override parcial de limiares (afrouxar/apertar sem editar a tabela). */
  limiares?: {
    diff?: Partial<EsforcoLimiarEntrada>
    relatorio?: Partial<EsforcoLimiarEntrada>
  }
}

/** Extrai `{ kind, tamanho }` do material discriminado; `null` quando ausente/inválido. */
function extrairTamanhoMaterial(
  material: ReviewEffortMaterial | null | undefined,
): { kind: 'diff' | 'relatorio'; tamanho: number } | null {
  if (!material || typeof material !== 'object') return null
  if (material.kind === 'diff') {
    const n = material.linhas
    return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? { kind: 'diff', tamanho: n } : null
  }
  if (material.kind === 'relatorio') {
    const n = material.caracteres
    return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? { kind: 'relatorio', tamanho: n } : null
  }
  return null
}

function resultadoNaoAplicavel(motivo: EsforcoMotivo): EffortSizeResult {
  return {
    aplicavel: false,
    taxa_por_segundo: null,
    limite_aplicado: null,
    esforco_implausivel: false,
    motivo,
  }
}

/**
 * V4 — Esforço × tamanho (pura). Sinal de auditoria apenas: a flag
 * `esforco_implausivel` SOZINHA NUNCA reprova nem bloqueia — V6/T5 transforma a flag em
 * ressalva + peso negativo na confiança efetiva. Entradas inválidas viram
 * `aplicavel: false` com `motivo` (sem falso positivo); nenhuma entrada numérica produz
 * exceção.
 */
export function checkEffortSize(input: EffortSizeInput): EffortSizeResult {
  const duracaoMs = input?.duracaoMs
  if (typeof duracaoMs !== 'number' || !Number.isFinite(duracaoMs) || duracaoMs <= 0) {
    return resultadoNaoAplicavel('duracao_invalida')
  }

  const material = extrairTamanhoMaterial(input?.material)
  if (!material) {
    return resultadoNaoAplicavel('material_informado')
  }

  const base = ESFORCO_LIMIARES[material.kind]
  const override = input?.limiares?.[material.kind]
  const tamanhoMinimo =
    typeof override?.tamanhoMinimo === 'number' ? override.tamanhoMinimo : base.tamanhoMinimo
  const taxaMaxPorSegundo =
    typeof override?.taxaMaxPorSegundo === 'number'
      ? override.taxaMaxPorSegundo
      : base.taxaMaxPorSegundo

  const taxaBruta = material.tamanho / (duracaoMs / 1000)
  const taxa = Number.isFinite(taxaBruta) ? taxaBruta : null

  if (material.tamanho < tamanhoMinimo) {
    return {
      aplicavel: true,
      taxa_por_segundo: taxa,
      limite_aplicado: taxaMaxPorSegundo,
      esforco_implausivel: false,
      motivo: 'abaixo_do_tamanho_minimo',
    }
  }

  if (taxa === null) {
    // Overflow (duração ~0 com material grande): fisicamente acima de qualquer limiar.
    return {
      aplicavel: true,
      taxa_por_segundo: null,
      limite_aplicado: taxaMaxPorSegundo,
      esforco_implausivel: true,
      motivo: null,
    }
  }

  const esforco_implausivel = taxa > taxaMaxPorSegundo
  return {
    aplicavel: true,
    taxa_por_segundo: taxa,
    limite_aplicado: taxaMaxPorSegundo,
    esforco_implausivel,
    motivo: esforco_implausivel ? null : 'dentro_do_limite',
  }
}
