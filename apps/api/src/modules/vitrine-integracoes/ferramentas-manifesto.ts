/**
 * Montagem do manifesto de tools dinâmicas por cliente (macro #10, posição
 * 9/11 — subtarefa 2; REQ-F-026, REQ-I-005, REQ-NF-002).
 *
 * `montarFerramentas(integracoes)` é uma FUNÇÃO PURA sobre as linhas de
 * `integracoes_externas` do cliente/pedido:
 * - só linhas `ativo === true` viram tool; desativada SOMENTE existe no
 *   manifesto da chamada em que ainda estava ativa — ligar/desligar opera
 *   por resolução (sem redeploy);
 * - cada tool é construída campo a campo a partir da linha: campos da
 *   tabela que não estão no contrato (notadamente `credenciaisCifradas`)
 *   NÃO têm como entrar — o manifesto nunca carrega credencial alguma,
 *   cifrada ou clara; cabeçalhos de autenticação sensíveis são filtrados
 *   por nome e ainda assim rejeitados pelo parse do contrato;
 * - `contratoVersao` é carimbado AQUI, nunca pelo chamador;
 * - a saída é autovalidada por `parseManifestoFerramentasV1` (falha limpa e
 *   nomeada se a base contiver dado fora do contrato — nunca manifesto
 *   parcialmente fora do contrato).
 *
 * Ordem determinística: ferramentas ordenadas por `slug`, cabeçalhos por
 * nome normalizado — duas resoluções sobre os mesmos dados produzem o
 * mesmo manifesto.
 */
import {
  VITRINE_FERRAMENTAS_CONTRATO_VERSAO,
  ehCabecalhoSensivel,
  normalizarNomeCabecalho,
  parseManifestoFerramentasV1,
  type EntradaFerramentaV1,
  type FerramentaIntegracaoV1,
  type ManifestoFerramentasV1,
} from "./ferramentas-contrato"

/**
 * Linha de `integracoes_externas` como chega do banco (props do schema
 * Drizzle). `credenciaisCifradas` faz parte da linha lida e é
 * deliberadamente IGNORADA — existe no tipo para provar que a presença dela
 * na entrada não contamina a saída (REQ-NF-002).
 */
export interface LinhaIntegracaoExterna {
  id: number
  nome: string
  urlBase: string
  /** Coluna json — pode trazer qualquer valor; só strings não sensíveis saem. */
  headers?: unknown
  limiteRequisicoesMinuto?: number | null
  somenteLeitura?: boolean
  ativo: boolean
  /** Recebida e descartada: jamais copiada para manifesto ou TOOLS.md. */
  credenciaisCifradas?: string | null
}

/** Placeholder de path numa urlBase cadastrada (ex.: .../pedidos/{id}). */
const PLACEHOLDER_URL = /\{([a-zA-Z][a-zA-Z0-9_-]{0,99})\}/g

/** Slug kebab-case de texto livre (acentos removidos, não-ASCII descartado). */
function slugify(texto: string): string {
  return texto
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

/**
 * Slug estável da tool: nome normalizado + `id` da linha (desempate
 * determinístico para nomes repetidos; o id garante unicidade por cliente).
 */
export function derivarSlugIntegracao(
  linha: Pick<LinhaIntegracaoExterna, "id" | "nome">,
): string {
  const base = slugify(linha.nome) || "integracao"
  return `${base}-${linha.id}`.slice(0, 160)
}

/**
 * Deriva o schema de parâmetros/consulta da tool dos dados CADASTRADOS da
 * integração (não é coluna nova): placeholders `{nome}` no path da
 * `urlBase` viram parâmetros string obrigatórios, na ordem de aparição e
 * deduplicados por nome. Sem placeholders, a tool não declara parâmetros.
 */
export function derivarEntradaSchema(
  linha: Pick<LinhaIntegracaoExterna, "urlBase">,
): EntradaFerramentaV1 {
  const parametros: EntradaFerramentaV1["parametros"] = []
  const vistos = new Set<string>()
  let match: RegExpExecArray | null
  PLACEHOLDER_URL.lastIndex = 0
  while ((match = PLACEHOLDER_URL.exec(linha.urlBase)) !== null) {
    const nome = match[1]!
    if (vistos.has(nome)) continue
    vistos.add(nome)
    parametros.push({
      nome,
      tipo: "string",
      obrigatorio: true,
      descricao: `segmento de path "{${nome}}" da urlBase cadastrada`,
    })
    if (parametros.length >= 50) break
  }
  return { formato: "query", parametros }
}

/**
 * Filtra os headers cadastrados para os NÃO sensíveis: mantém apenas
 * entradas de nome válido cujo VALOR é string e cujo nome não colide com a
 * lista de cabeçalhos de autenticação. Ordenação estável por nome
 * normalizado (determinismo do manifesto).
 */
export function filtrarHeadersNaoSensiveis(headers: unknown): Record<string, string> {
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) {
    return {}
  }
  const entrada = headers as Record<string, unknown>
  const validos: Array<[string, string]> = []
  for (const [nome, valor] of Object.entries(entrada)) {
    if (nome.trim() === "" || typeof valor !== "string") continue
    if (ehCabecalhoSensivel(nome)) continue
    validos.push([nome.trim().slice(0, 200), valor.slice(0, 500)])
  }
  validos.sort(
    (a, b) =>
      normalizarNomeCabecalho(a[0]).localeCompare(normalizarNomeCabecalho(b[0])) ||
      a[0].localeCompare(b[0]),
  )
  return Object.fromEntries(validos)
}

/** Limite: inteiro >= 1 passa; qualquer outro valor = sem limite (null). */
function sanitizarLimite(valor: unknown): number | null {
  return typeof valor === "number" && Number.isInteger(valor) && valor >= 1 ? valor : null
}

/** Monta a tool de UMA linha ativa (campos copiados um a um — sem spread). */
function comporFerramenta(linha: LinhaIntegracaoExterna): FerramentaIntegracaoV1 {
  const nome = linha.nome.trim().slice(0, 120)
  const descricao =
    `Consulta somente-leitura (GET) à API externa "${nome}" em ${linha.urlBase.trim()}.`
      .slice(0, 500)
  return {
    contratoVersao: VITRINE_FERRAMENTAS_CONTRATO_VERSAO,
    slug: derivarSlugIntegracao(linha),
    nome,
    descricao,
    urlBase: linha.urlBase.trim(),
    metodo: "GET",
    headersNaoSensiveis: filtrarHeadersNaoSensiveis(linha.headers),
    limiteRequisicoesMinuto: sanitizarLimite(linha.limiteRequisicoesMinuto),
    entradaSchema: derivarEntradaSchema(linha),
  }
}

/**
 * Resolve o manifesto de ferramentas de um cliente/pedido a partir das
 * linhas cadastradas. Resolução POR CHAMADA, sem estado: integrar/desativar
 * opera entre duas chamadas consecutivas, sem redeploy. O resultado é
 * autovalidado pelo contrato (falha limpa nomeando o problema se um dado da
 * base estiver fora do contrato — ex.: urlBase ilegível como URL).
 */
export function montarFerramentas(
  integracoes: readonly LinhaIntegracaoExterna[],
): ManifestoFerramentasV1 {
  const ferramentas = integracoes
    .filter((linha) => linha.ativo === true)
    .map(comporFerramenta)
    .sort((a, b) => a.slug.localeCompare(b.slug))
  return parseManifestoFerramentasV1({
    contratoVersao: VITRINE_FERRAMENTAS_CONTRATO_VERSAO,
    ferramentas,
  })
}
