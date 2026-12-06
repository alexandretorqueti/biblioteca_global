/**
 * Normalizador canônico de nomes de modelo — ESPELHO FIEL de
 * `motor-v3/src/shared/modelNameNormalizer.ts` (task-p2-1885, subtarefa 1).
 *
 * No padrão já consolidado de `api/deploy-bloco-motivos.ts` e
 * `api/generation-telegram-notifier.ts`: motor-v3 é um pacote ESM autocontido
 * (rootDir próprio) e a API NestJS não importa o código-fonte dele em runtime;
 * a duplicação é deliberada e a paridade é travada por teste
 * (`api/__tests__/model-name-normalizer-paridade.spec.ts` compara as duas
 * implementações sobre os mesmos fixtures).
 *
 * DECISÃO DA FORMA CANÔNICA (registrada na subtarefa 1, 2026-12-06):
 *   1. Mantém-se o identificador como vem do Console (ex.:
 *      'openai/gpt-5.6-luna'); quando o identificador NÃO tem provider, o
 *      prefixo é completado pela tabela PROVIDER_PREFIXES quando conhecido.
 *   2. Variantes de quantização/tamanho de um mesmo modelo físico são
 *      unificadas no id canônico do grupo (ex.: as variantes de
 *      `qwen3.8-flash-next` → `qwen3.8-flash-next`).
 *   3. Aliases legados sem grupo de alias confirmado em produção são
 *      preservados verbatim.
 *   4. Sentinelas ('', 'console-default', 'unknown') são preservados verbatim.
 *
 * CONTRATO (idêntico ao original): função pura, idempotente, NUNCA lança
 * exceção — qualquer entrada inesperada devolve a entrada como fallback
 * seguro (trim quando string; valores não-string devolvem a própria entrada).
 *
 * Qualquer mudança no original DEVE ser replicada aqui — o teste de paridade
 * falha se as implementações divergirem.
 */

/**
 * Tabela provider → prefixo canônico, para aliases observados em produção.
 * Chaves em minúsculas. Cobertura derivada do levantamento de 2026-12-06.
 */
const PROVIDER_PREFIXES: Readonly<Record<string, string>> = Object.freeze({
  'gpt-5.6-luna': 'openai',
  'gpt-5.6-sol': 'openai',
  'gpt-5.6-terra': 'openai',
  'gpt-6-luna': 'openai',
  'qwen3.8-flash': 'alibaba',
  'qwen3.8-max': 'alibaba',
  'qwen3.7-max': 'alibaba',
  'qwen3.7-plus': 'alibaba',
  'qwen4-max': 'alibaba',
  'deepseek-v4-flash': 'deepseek',
  'deepseek-v4-pro': 'deepseek',
})

/**
 * Grupos de alias OBSERVADOS em produção (levantamento 2026-12-06,
 * SELECT DISTINCT model FROM motor_agent_sessions). Todas as chaves e valores
 * são comparados/canônicos em minúsculas após trim.
 */
const ALIAS_GROUPS: Readonly<Record<string, string>> = Object.freeze({
  // qwen3.8-flash-next: 1 modelo físico (llama.cpp 125b-a6b), 4 granularidades.
  'qwen3.8-flash-next-q8': 'qwen3.8-flash-next',
  'qwen3.8-flash-next:125b-a6b-q4_k_m': 'qwen3.8-flash-next',
  'qwen3.8-flash-next:125b-a6b-q8_0': 'qwen3.8-flash-next',
  'qwen3.8-flash-next@q4_k_xl': 'qwen3.8-flash-next',
  'qwen3.8-flash-next@q8_0': 'qwen3.8-flash-next',
  // Aliases explícitos extras (defensivos; mesmo modelo físico):
  'qwen3.8-flash-next:125b-a6b': 'qwen3.8-flash-next',
  'qwen3.8-flash-next-q4_k_m': 'qwen3.8-flash-next',
  'qwen3.8-flash-next-q4_k_xl': 'qwen3.8-flash-next',
  'qwen3.8-flash-next': 'qwen3.8-flash-next',
  // Prefixo ausente → forma canônica com provider (mesmo grupo):
  'gpt-5.6-luna': 'openai/gpt-5.6-luna',
  'qwen3.8-flash': 'alibaba/qwen3.8-flash',
})

/**
 * Regra genérica de sufixo de quantização/tamanho: remove sufixos
 * `:...`, `@...`, `-q8_0`, `-q4_K_M`, `-q8`, `-q4_k_m` etc. do final de um
 * id de modelo, MAS só quando o id restante pertence a um grupo de alias
 * conhecido ou tem prefixo de provider mapeado (evita perda de informação
 * em modelos não mapeados).
 */
const QUANTIZATION_SUFFIX_RE = /(?::[@\w.-]+|@[@\w.-]+|-[Qq]\d+[_@]?[A-Za-z0-9._-]*)$/

const CANONICAL_SENTINELS: ReadonlySet<string> = Object.freeze(
  new Set(['', 'console-default', 'unknown']),
)

/** Aplica o prefixo de provider conhecido a um id sem provider. */
function withProviderPrefix(id: string): string {
  const provider = PROVIDER_PREFIXES[id]
  return provider ? `${provider}/${id}` : id
}

/**
 * Normaliza um nome de modelo para a forma canônica do projeto.
 *
 * Nunca lança exceção. Entrada não-string (null/undefined/outros) devolve a
 * própria entrada — o chamador decide o fallback (ex.:
 * `normalizeModelNameOr(input.model, 'console-default')`).
 */
export function normalizeModelName(raw: string): string {
  try {
    if (typeof raw !== 'string') return raw
    const trimmed = raw.trim()
    if (!trimmed) return trimmed
    if (CANONICAL_SENTINELS.has(trimmed.toLowerCase())) return trimmed

    // 1) Grupo de alias explícito (cobertura total dos grupos observados).
    const lower = trimmed.toLowerCase()
    const grouped = ALIAS_GROUPS[lower]
    if (grouped) return grouped

    // 2) Separa provider (se houver) do id base.
    const slash = trimmed.lastIndexOf('/')
    const provider = slash >= 0 ? trimmed.slice(0, slash).trim() : ''
    const base = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).trim()
    if (!base) return trimmed
    const baseLower = base.toLowerCase()

    // 3) Remove sufixo de quantização do id base; o resultado é aceito como
    //    canônico se existir grupo de alias ou prefixo de provider conhecido
    //    para ele.
    const stripped = baseLower.replace(QUANTIZATION_SUFFIX_RE, '')
    const candidates = [baseLower, stripped].filter((v, i, a) => v && a.indexOf(v) === i)
    for (const candidate of candidates) {
      const aliasHit = ALIAS_GROUPS[candidate]
      if (aliasHit) return aliasHit
      const prefix = PROVIDER_PREFIXES[candidate]
      if (prefix) return `${prefix}/${candidate}`
    }

    // 4) Grupo de alias para a forma COM provider.
    const fullHit = ALIAS_GROUPS[lower]
    if (fullHit) return fullHit

    // 5) Sem mapeamento: mantém a entrada como veio (fallback seguro).
    return trimmed
  } catch {
    // Contratos: nunca lança. Qualquer falha inesperada devolve a entrada.
    return typeof raw === 'string' ? raw : raw
  }
}

/**
 * Variante não-lançante com fallback para string: entradas não-string
 * (null/undefined/números) viram a string de fallback informada ou ''.
 */
export function normalizeModelNameOr(raw: unknown, fallback: string): string {
  try {
    if (typeof raw === 'string') {
      const normalized = normalizeModelName(raw)
      return normalized.trim() || fallback
    }
    return fallback
  } catch {
    return fallback
  }
}

