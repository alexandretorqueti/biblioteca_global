/**
 * Normalizador canônico de nomes de modelo (motor_agent_sessions.model).
 *
 * DECISÃO DA FORMA CANÔNICA (task-p2-1885, subtarefa 1, registrada em 2026-12-06):
 *
 *   1. Mantém-se o identificador como vem do Console (ex.: 'openai/gpt-5.6-luna',
 *      'alibaba/qwen3.8-flash'). Quando o identificador NÃO tem provider, ele é
 *      completado pelo prefixo do provider conhecido (tabela abaixo) — a forma
 *      canônica inclui sempre o prefixo de provider quando ele é conhecido.
 *
 *   2. Variantes de QUANTIZAÇÃO/TAMANHO de um mesmo modelo físico são unificadas
 *      em um único id canônico. Um "modelo físico" é o grupo de aliases que o
 *      levantamento em produção (SELECT DISTINCT model FROM motor_agent_sessions,
 *      2026-12-06) mostrou ser o MESMO modelo — por exemplo as 4 variantes de
 *      `qwen3.8-flash-next` (125b-a6b em q4_K_M, q8_0; q8; q4_k_xl) são um único
 *      modelo local servido por llama.cpp com granularidades diferentes; o
 *      relatório "Médias de Modelos" agrega por modelo físico, então o canônico
 *      é `qwen3.8-flash-next` (sem sufixo de quantização).
 *
 *   3. Aliases legados sem provider claro (ex.: '125b-turno', '27b-fixed')
 *      MATEIAM a forma como gravados — não há grupo de alias observado que os
 *      una a outro id; normalizar "na força" apagaria informação real.
 *      (A tabela ALIAS_GROUPS abaixo só contém grupos CONFIRMADOS no
 *      levantamento de produção; adições futuras devem citar evidência.)
 *
 *   4. O sentinela 'console-default' (fallback gravado quando o Console não
 *      informa modelo) é preservado verbatim — é significado, não alias.
 *
 * Garantias do contrato (verificadas por testes):
 *   - FUNÇÃO PURA e IDEMPOTENTE: normalizar(normalizar(x)) === normalizar(x);
 *   - NUNCA lança exceção: qualquer entrada inesperada devolve a entrada como
 *     fallback seguro (trim quando string);
 *   - Coluna continua string simples; nenhuma mudança de schema.
 *
 * Nota de escopo: este módulo cobre EXCLUSIVAMENTE os writers de
 * motor_agent_sessions.model. analyst_task_sessions.model e
 * motor_active_executions.model NÃO são normalizados aqui (fora do escopo da
 * subtarefa 1; ver relatório da subtarefa).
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
 *
 * Grupos confirmados:
 *   - gpt-5.6-luna      ↔ openai/gpt-5.6-luna   (prefixo ausente/presente)
 *   - qwen3.8-flash     ↔ alibaba/qwen3.8-flash (prefixo ausente/presente)
 *   - qwen3.8-flash-next variantes de quantização → qwen3.8-flash-next
 *   - gpt-5.6-sol / gpt-5.6-terra / qwen3.8-max / qwen3.7-plus / qwen4-max /
 *     deepseek-v4-flash: prefixo ausente → forma com provider (via tabela
 *     de providers + regra genérica abaixo)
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
 * conhecido (evita apagar informação em modelos cujas variantes não foram
 * mapeadas — ver decisão 3 acima).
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
 * própria entrada — o chamador decide o fallback de escrita (ex.:
 * `input.model ?? 'console-default'`).
 *
 * @example
 * normalizeModelName('openai/gpt-5.6-luna')            // 'openai/gpt-5.6-luna'
 * normalizeModelName('gpt-5.6-luna')                   // 'openai/gpt-5.6-luna'
 * normalizeModelName('qwen3.8-flash')                  // 'alibaba/qwen3.8-flash'
 * normalizeModelName('qwen3.8-flash-next:125b-a6b-q8_0') // 'qwen3.8-flash-next'
 * normalizeModelName('qwen3.8-flash-next@q8_0')        // 'qwen3.8-flash-next'
 * normalizeModelName('console-default')                // 'console-default'
 * normalizeModelName('125b-turno')                     // '125b-turno' (sem grupo: preservado)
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
    //    para ele (evita perda de informação em modelos não mapeados).
    const stripped = baseLower.replace(QUANTIZATION_SUFFIX_RE, '')
    const candidates = [baseLower, stripped].filter((v, i, a) => v && a.indexOf(v) === i)
    for (const candidate of candidates) {
      const aliasHit = ALIAS_GROUPS[candidate]
      if (aliasHit) return aliasHit
      const prefix = PROVIDER_PREFIXES[candidate]
      if (prefix) return `${prefix}/${candidate}`
    }

    // 4) Grupo de alias para a forma COM provider (ex.: 'openai/gpt-5.6-luna'
    //    já é canônico; 'alibaba/qwen3.8-flash' idem — cobre o caso de o
    //    provider não estar na tabela mas o id completo estar no grupo).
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
 * (null/undefined/números) viram a string de fallback informada ou '' —
 * útil em caminhos de escrita que exigem string obrigatória.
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
