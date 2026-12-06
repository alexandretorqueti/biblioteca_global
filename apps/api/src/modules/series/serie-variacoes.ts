/**
 * Prompt e parser das variações de série (UC-06 — subtarefa 4, plano #11).
 *
 * Funções puras: são a evidência testável de que os briefs vêm da resposta do
 * LLM (não de enumeração estática) — o mesmo texto entra no serviço e no spec
 * com artefatos fake diferentes e produz briefs diferentes.
 *
 * Contrato de saída pedido ao modelo: JSON estrito com N objetos
 * `{"titulo","tema"}` que preservam o tema-mestre como referência. O parser é
 * tolerante à poeira de LLM (cercas de código, prefixos numerados, aspas
 * smart) mas NÃO inventa variação: se após todo o esforço houver menos de N
 * itens utilizáveis, o resultado é `insuficiente` e nada é materializado.
 */
import type { VariacaoTema } from "./series-tipos"

export interface ContextoBriefOrigem {
  titulo: string
  tema: string
  objetivo: string
  formato: string
}

/** Monta o prompt enviado ao adapter LLM vigente. */
export function montarPromptVariacoes(args: {
  temaMestre: string
  nBriefs: number
  origem?: ContextoBriefOrigem
}): string {
  const { temaMestre, nBriefs, origem } = args
  const contexto = origem
    ? [
        `Brief de origem (referência de estilo): título="${origem.titulo}", tema="${origem.tema}", objetivo="${origem.objetivo}", formato="${origem.formato}".`,
      ].join(" ")
    : ""
  return [
    `Você é o roteirista de uma fábrica de conteúdo faceless. Gere exatamente ${nBriefs} variações de tema a partir do tema-mestre abaixo, para uma série de briefs numerados.`,
    `Tema-mestre: "${temaMestre}"`,
    contexto,
    `Regras: cada variação deve preservar o tema-mestre como referência (mesmo assunto central, ângulos diferentes — público, formato de gancho, benefício, objeção, cenário). Títulos em português do Brasil, específicos, com no máximo 90 caracteres, sem numeração e sem aspas.`,
    `Responda APENAS com JSON válido, sem texto fora do JSON, no formato: {"variacoes":[{"titulo":"...","tema":"..."}]} com exatamente ${nBriefs} itens.`,
  ]
    .filter(Boolean)
    .join("\n\n")
}

// ============================================================================
// Parser
// ============================================================================

export type ResultadoParseVariacoes =
  | { ok: true; variacoes: VariacaoTema[] }
  | { ok: false; motivo: string }

const LIMITE_TEXTO = 300

function limparTexto(valor: unknown): string {
  if (typeof valor !== "string") return ""
  return valor
    .replace(/\r/g, "")
    .replace(/["“”«»]/g, "")
    .trim()
    .slice(0, LIMITE_TEXTO)
}

/** Normaliza um item do array LLM (objeto {titulo,tema} ou string) em variação. */
function itemParaVariacao(item: unknown): VariacaoTema | null {
  if (typeof item === "string") {
    const tema = limparTexto(item)
    if (!tema) return null
    return { titulo: tema, tema }
  }
  if (item && typeof item === "object") {
    const bruto = item as Record<string, unknown>
    const tema = limparTexto(bruto.tema ?? bruto.theme ?? bruto.descricao)
    const titulo = limparTexto(bruto.titulo ?? bruto.title ?? bruto.name) || tema
    if (!tema && !titulo) return null
    return { titulo: titulo || tema, tema: tema || titulo }
  }
  return null
}

/** Extrai o primeiro array JSON balanceiro de um texto com poeira de LLM. */
function extrairArrayJson(texto: string): unknown[] | null {
  const inicio = texto.indexOf("[")
  if (inicio < 0) return null
  let profundidade = 0
  let emString = false
  let escapado = false
  for (let i = inicio; i < texto.length; i++) {
    const ch = texto[i]
    if (emString) {
      if (escapado) escapado = false
      else if (ch === "\\") escapado = true
      else if (ch === '"') emString = false
      continue
    }
    if (ch === '"') emString = true
    else if (ch === "[" || ch === "{") profundidade++
    else if (ch === "]" || ch === "}") {
      profundidade--
      if (profundidade === 0) {
        try {
          const parsed = JSON.parse(texto.slice(inicio, i + 1))
          return Array.isArray(parsed) ? parsed : null
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/** Fallback: linhas "1. título", "- título", "titulo — tema" etc. */
function variacoesPorLinhas(texto: string): VariacaoTema[] {
  const saida: VariacaoTema[] = []
  for (const linhaBruta of texto.split("\n")) {
    const linha = linhaBruta
      .replace(/^\s*[-*•]\s*/, "")
      .replace(/^\s*\d+\s*[.)\]]\s*/, "")
      .trim()
    if (!linha || /^(json|responda|{|\})/i.test(linha)) continue
    // "Título — tema detalhado" (dash longo/curto separando título de tema)
    const partes = linha.split(/\s+[—–-]\s+/)
    const titulo = limparTexto(partes[0])
    const tema = partes.length > 1 ? limparTexto(partes.slice(1).join(" — ")) : titulo
    if (titulo) saida.push({ titulo, tema: tema || titulo })
  }
  return saida
}

/**
 * Converte o artefato textual do LLM em N variações utilizáveis.
 * Ordem de tentativa: JSON estrito → objeto {variaciones|variacoes:[...]} →
 * array embutido em texto → linhas numeradas. Deduplica e exige ≥ N.
 */
export function parseVariacoes(texto: string, n: number): ResultadoParseVariacoes {
  const base = (texto ?? "").trim()
  if (!base) return { ok: false, motivo: "resposta do LLM vazia" }

  let brutos: unknown[] | null = null

  // 1) JSON estrito (array raiz ou objeto com array nomeado).
  try {
    const parsed = JSON.parse(base)
    if (Array.isArray(parsed)) brutos = parsed
    else if (parsed && typeof parsed === "object") {
      const dentro = (parsed as Record<string, unknown>).variaciones ??
        (parsed as Record<string, unknown>).variacoes ??
        (parsed as Record<string, unknown>).items
      if (Array.isArray(dentro)) brutos = dentro
    }
  } catch {
    /* cai para extração tolerante */
  }

  // 2) array JSON embutido (cercas, prosa antes/depois).
  if (!brutos) brutos = extrairArrayJson(base)

  let candidatos: VariacaoTema[] = []
  if (brutos) {
    candidatos = brutos
      .map(itemParaVariacao)
      .filter((v): v is VariacaoTema => v !== null)
  }
  // 3) fallback por linhas.
  if (candidatos.length < n) {
    const porLinhas = variacoesPorLinhas(base)
    if (porLinhas.length > candidatos.length) candidatos = porLinhas
  }

  // Dedupe (título+tema, case-insensitive) preservando ordem.
  const vistos = new Set<string>()
  const unicas: VariacaoTema[] = []
  for (const v of candidatos) {
    const chave = `${v.titulo.toLocaleLowerCase("pt-BR")}|${v.tema.toLocaleLowerCase("pt-BR")}`
    if (vistos.has(chave)) continue
    vistos.add(chave)
    unicas.push(v)
  }

  if (unicas.length < n) {
    return {
      ok: false,
      motivo: `LLM devolveu ${unicas.length} variações utilizáveis; mínimo exigido: ${n}`,
    }
  }
  return { ok: true, variacoes: unicas.slice(0, n) }
}
