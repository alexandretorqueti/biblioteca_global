/**
 * Contrato de adapter plugável do orquestrador de geração (macro #11,
 * subtarefa 1 — REQ-F-006/007/008/011/012, REQ-I-002/003/004/005).
 *
 * Postura (espelha o padrão do módulo `cofre`):
 * - NENHUM provedor, modelo, URL ou chave vive em código. A instância
 *   concreta (nome/tipo/endpoint/preço/unidade/ponteiro) vem 100% da tabela
 *   `provedores_modelos` (`/config`); a credencial é resolvida em tempo de
 *   execução via ponte do cofre (`CofreService.resolverPonteiro`).
 * - Um adapter é implementado por PROTOCOLO genérico (`http_json`,
 *   `openai_compat`, `comfyui` — ver `protocolos/`). Adicionar um MODELO novo
 *   de tipo já suportado exige apenas INSERT em `provedores_modelos`.
 * - Custo é parte do contrato: `estimarCusto` ANTES da chamada (centavos,
 *   inteiro — convenção `*_centavos` do schema) e `custoReal` DEPOIS, dentro
 *   do resultado de `gerar`, em 100% das gerações.
 * - Erro é tipado: `transitorio | permanente`. A política de retry (máx. 2)
 *   pertence ao executor de jobs (outra subtarefa) e consome apenas a
 *   classificação exposta aqui.
 */

// ============================================================================
// Tipos de geração
// ============================================================================

/** Tipos suportados de adapter — espelha o mysqlEnum `provedores_modelos.tipo`. */
export const TIPOS_ADAPTER = ["llm", "image", "video", "tts"] as const
export type TipoAdapter = (typeof TIPOS_ADAPTER)[number]

export function ehTipoAdapter(valor: unknown): valor is TipoAdapter {
  return typeof valor === "string" && (TIPOS_ADAPTER as readonly string[]).includes(valor)
}

/**
 * Entrada genérica de geração. Nada aqui nomeia provedor: `parametros` é o
 * saco extensível que cada protocolo traduz para o seu wire-format (ex.:
 * `size`/`voice` no openai_compat, `workflow` no comfyui).
 */
export interface EntradaGeracao {
  /** Prompt textual (roteiro do vídeo, descrição da arte, texto do TTS…). */
  prompt: string
  /** Quantidade de unidades discretas (n imagens, n variações). */
  quantidade?: number
  /** Estimativa de tokens de LLM (usada só para custo estimado). */
  tokensEstimados?: number
  /** Duração em segundos (vídeo/TTS) — estimada antes, real depois. */
  duracaoSegundos?: number
  /** Sobrescreve a estimativa de unidades para o cálculo de custo. */
  unidadesEstimadas?: number
  /** Extras específicos do protocolo; `cabecalhos` é mesclado à chamada HTTP. */
  parametros?: Record<string, unknown>
  /** Timeout da chamada (ms). Cada protocolo tem seu default (comfyui é longo). */
  timeoutMs?: number
}

/** Resultado de `gerar` — campos exatos do contrato da subtarefa 1. */
export interface ResultadoGeracao {
  /** Textos do job: artefato (string base64/url/texto ou JSON estruturado). */
  artefato: unknown
  /** Tokens efetivamente usados (quando o provedor reporta). */
  tokensUsados?: number
  /** Duracao efetiva em segundos (reportada ou herdada da entrada). */
  duracaoSegundos?: number
  /** Custo REAL em centavos de BRL (inteiro) — sempre presente. */
  custoReal: number
  /** Prompt final enviado ao provedor (inclui variações de retry). */
  promptFinal: string
}

/** Custo ESTIMADO em centavos de BRL (inteiro) — antes da geração. */
export type EstimativaCusto = number

/**
 * Contrato que todo adapter plugável cumpre. A implementação concreta é
 * montada pelo `ProvedorRegistry` a partir de uma linha ativa de
 * `provedores_modelos` + protocolo genérico; o consumidor (executor de jobs)
 * nunca conhece endpoint, preço ou credencial — só fala com esta interface.
 */
export interface AdapterGeracao {
  readonly tipo: TipoAdapter
  /** id da linha `provedores_modelos` que originou o adapter (rastreabilidade). */
  readonly provedorId: number
  /** Estimativa de custo em centavos ANTES de gerar (guard-rail do job). */
  estimarCusto(entrada: EntradaGeracao): EstimativaCusto
  /** Executa a geração; credencial é resolvida aqui, em tempo de execução. */
  gerar(entrada: EntradaGeracao): Promise<ResultadoGeracao>
}

// ============================================================================
// Contrato de erro tipado (transitorio | permanente)
// ============================================================================

export type ClasseErro = "transitorio" | "permanente"

/** Erro de adapter com classificação — base das duas subclasses. */
export class ErroDeAdapter extends Error {
  readonly classe: ClasseErro
  readonly status?: number

  constructor(
    classe: ClasseErro,
    message: string,
    options?: { cause?: unknown; status?: number },
  ) {
    super(message, options)
    this.name = "ErroDeAdapter"
    this.classe = classe
    if (options?.status !== undefined) this.status = options.status
  }
}

/** Falha que retry pode resolver (429, 5xx, timeout, queda de conexão). */
export class ErroTransitorio extends ErroDeAdapter {
  constructor(message: string, options?: { cause?: unknown; status?: number }) {
    super("transitorio", message, options)
    this.name = "ErroTransitorio"
  }
}

/** Falha que retry NÃO resolve (4xx, config inválida, resposta sem artefato). */
export class ErroPermanente extends ErroDeAdapter {
  constructor(message: string, options?: { cause?: unknown; status?: number }) {
    super("permanente", message, options)
    this.name = "ErroPermanente"
  }
}

/** Códigos de rede que indicam instabilidade, não configuração errada. */
const CODIGOS_TRANSITORIOS = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EAI_AGAIN",
  "EPIPE",
  "ENOTCONN",
  "ERR_TIMED_OUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
])

function statusEhTransitorio(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599)
}

/**
 * Classifica QUALQUER erro na classe do contrato. Ordem: erro tipado →
 * campo `classe` → `status` HTTP → `code` de rede → name de timeout/abort →
 * `cause` (uma nível) → default `permanente` (falha segura: unknown não gera
 * retry infinito).
 */
export function classificarErro(erro: unknown): ClasseErro {
  if (erro instanceof ErroDeAdapter) return erro.classe

  if (erro && typeof erro === "object") {
    const bruto = erro as {
      classe?: unknown
      status?: unknown
      code?: unknown
      name?: unknown
      cause?: unknown
    }

    if (bruto.classe === "transitorio" || bruto.classe === "permanente") {
      return bruto.classe
    }
    if (typeof bruto.status === "number" && Number.isFinite(bruto.status)) {
      return statusEhTransitorio(bruto.status) ? "transitorio" : "permanente"
    }
    if (typeof bruto.code === "string") {
      if (CODIGOS_TRANSITORIOS.has(bruto.code)) return "transitorio"
      // ENOTFOUND/EHOSTUNREACH apontam config errada de endpoint.
      if (bruto.code === "ENOTFOUND" || bruto.code === "EHOSTUNREACH") return "permanente"
    }
    if (bruto.name === "TimeoutError" || bruto.name === "AbortError") return "transitorio"
    if (bruto.cause !== undefined && bruto.cause !== erro) {
      return classificarErro(bruto.cause)
    }
  }
  return "permanente"
}

/** Mensagem de erro de rede SEM vazar endpoint (pode carregar segredo em query). */
export function mensagemRedeProvedor(provedorId: number): string {
  return `falha de rede ao chamar provedor ${provedorId}`
}

/**
 * Constrói o erro tipado a partir de resposta HTTP com status ruim. O trecho
 * do corpo entra truncado (debug) — nunca a requisição inteira.
 */
export function erroDeStatusHttp(
  status: number,
  trechoCorpo?: string,
  opts?: { provedorId?: number },
): ErroDeAdapter {
  const classe = statusEhTransitorio(status) ? "transitorio" : "permanente"
  const base = `provedor${opts?.provedorId !== undefined ? ` ${opts.provedorId}` : ""} respondeu HTTP ${status}`
  const trecho = typeof trechoCorpo === "string" ? trechoCorpo.slice(0, 200) : ""
  const message = trecho ? `${base}: ${trecho}` : base
  return classe === "transitorio"
    ? new ErroTransitorio(message, { status })
    : new ErroPermanente(message, { status })
}

// ============================================================================
// Linha de configuração (`provedores_modelos`) e contexto de protocolo
// ============================================================================

/**
 * Projeção tipada da linha ativa de `provedores_modelos`. `chaveRef` é o
 * PONTEIRO do cofre (nome da chave) — o segredo cifrado jamais aparece aqui.
 */
export interface LinhaProvedorModelo {
  id: number
  /** Identificador do MODELO no provedor (campo `nome` do cadastro). */
  nome: string
  tipo: TipoAdapter
  endpoint: string
  ativo: boolean
  /** Centavos de BRL por unidade (inteiro, sem float). */
  custoUnitarioCentavos: number
  /** Unidade do custo: token | imagem | segundo | caractere | palavra | chamada. */
  unidadeCusto: string
  /** Ponteiro do cofre (`provedor/<id>/chave`); null = endpoint sem credencial. */
  chaveRef: string | null
  /**
   * Parâmetros cadastrados na linha (`provedores_modelos.parametros`) — o
   * pipeline os mergeia como base em `entrada.parametros` (precedência:
   * linha < campos computados < brandkit). Ex.: `workflow` do ComfyUI,
   * `noPrompt`, `clientId`, `pollIntervalMs`, `largura`/`altura`. Null =
   * linha sem parâmetros (comportamento anterior intato). Segredo jamais
   * viaja aqui — chave é exclusiva do cofre (`chaveRef`).
   */
  parametros?: Record<string, unknown> | null
}

/** Resultado bruto de um protocolo, antes do custo real ser computado. */
export interface GeracaoBruta {
  artefato: unknown
  tokensUsados?: number
  duracaoSegundos?: number
  /** Prompt efetivamente enviado (variações de retry entram aqui). */
  promptFinal?: string
}

/**
 * Insumo que o registry entrega à implementação de protocolo: a linha de
 * config e um thunk de credencial — resolvida em TEMPO DE EXECUÇÃO via ponte
 * do cofre, nunca embutida em código nem cacheada no adapter.
 */
export interface ContextoProtocolo {
  linha: LinhaProvedorModelo
  /** `chaveRef` → plaintext pelo cofre; null quando a linha não tem chave. */
  obterCredencial(): Promise<string | null>
}

/** Implementação plugável de protocolo genérico de API. */
export interface ImplementacaoProtocolo {
  /** Identificador do protocolo (`http_json`, `openai_compat`, `comfyui`). */
  readonly nome: string
  /** Decide, só pela linha de config, se este protocolo atende a linha. */
  detecta(linha: LinhaProvedorModelo): boolean
  /** Produz a função de geração crua para a linha/credencial dadas. */
  criar(ctx: ContextoProtocolo): (entrada: EntradaGeracao) => Promise<GeracaoBruta>
}

// ============================================================================
// Custo: unidades e centavos (convenção `*_centavos`, inteiro)
// ============================================================================

/** Normaliza `unidade_custo` do cadastro ("Tokens", "segundos", " s" …). */
export function normalizarUnidadeCusto(unidade: string | null | undefined): string {
  const u = String(unidade ?? "").trim().toLowerCase()
  if (!u) return "chamada"
  if (u.startsWith("token")) return "token"
  if (u === "img" || u.startsWith("imagem") || u.startsWith("image") || u.startsWith("foto")) {
    return "imagem"
  }
  if (u === "s" || u.startsWith("segund")) return "segundo"
  if (u.startsWith("caracter") || u === "char" || u.startsWith("char")) return "caractere"
  if (u.startsWith("palavr") || u.startsWith("word")) return "palavra"
  if (u === "chamada" || u === "call" || u === "request" || u === "requisicao") return "chamada"
  return u
}

/** Estimativa conservadora de tokens: prompt/4 + folga de resposta. */
function tokensEstimadosDoPrompt(prompt: string): number {
  return Math.max(1, Math.ceil(prompt.length / 4) + 64)
}

function palavrasDoTexto(texto: string): number {
  const partes = texto.trim().split(/\s+/)
  return Math.max(1, partes.filter(Boolean).length)
}

/**
 * Unidades que a linha vai cobrar na ESTIMATIVA, dado o pedido. Ordem de
 * preferência: `unidadesEstimadas` explícito → campo dedicado da entrada →
 * derivação do próprio prompt (caractere/palavra/token) → 1.
 */
export function quantidadeEstimada(
  linha: Pick<LinhaProvedorModelo, "unidadeCusto">,
  entrada: EntradaGeracao,
): number {
  if (
    typeof entrada.unidadesEstimadas === "number" &&
    Number.isFinite(entrada.unidadesEstimadas) &&
    entrada.unidadesEstimadas > 0
  ) {
    return Math.ceil(entrada.unidadesEstimadas)
  }

  switch (normalizarUnidadeCusto(linha.unidadeCusto)) {
    case "token":
      return (
        (typeof entrada.tokensEstimados === "number" && entrada.tokensEstimados > 0
          ? Math.ceil(entrada.tokensEstimados)
          : undefined) ?? tokensEstimadosDoPrompt(entrada.prompt)
      )
    case "imagem":
      return entrada.quantidade && entrada.quantidade > 0 ? Math.ceil(entrada.quantidade) : 1
    case "segundo":
      return entrada.duracaoSegundos && entrada.duracaoSegundos > 0
        ? Math.ceil(entrada.duracaoSegundos)
        : 1
    case "caractere":
      return Math.max(1, entrada.prompt.length)
    case "palavra":
      return palavrasDoTexto(entrada.prompt)
    default:
      return entrada.quantidade && entrada.quantidade > 0 ? Math.ceil(entrada.quantidade) : 1
  }
}

/**
 * Unidades efetivamente cobradas, dado o resultado bruto. Cai para a
 * estimativa quando o provedor não reporta a grandeza da unidade (nunca zero
 * silencioso — custo real ≥ 0 e consistente com o pedido).
 */
export function quantidadeReal(
  linha: Pick<LinhaProvedorModelo, "unidadeCusto">,
  bruto: GeracaoBruta,
  entrada: EntradaGeracao,
  estimada: number,
): number {
  const unidade = normalizarUnidadeCusto(linha.unidadeCusto)
  const positivo = (n: unknown): n is number =>
    typeof n === "number" && Number.isFinite(n) && n > 0

  if (unidade === "token" && positivo(bruto.tokensUsados)) return Math.ceil(bruto.tokensUsados)
  if (unidade === "segundo" && positivo(bruto.duracaoSegundos)) {
    return Math.ceil(bruto.duracaoSegundos)
  }
  if (unidade === "imagem") {
    if (positivo(entrada.quantidade)) return Math.ceil(entrada.quantidade)
    if (Array.isArray(bruto.artefato) && bruto.artefato.length > 0) return bruto.artefato.length
    return estimada
  }
  return estimada
}

/** Centavos = custo unitário × quantidade, arredondado PARA CIMA, sempre ≥ 0. */
export function custoEmCentavos(
  custoUnitarioCentavos: number | null | undefined,
  quantidade: number,
): number {
  const unit = Number(custoUnitarioCentavos)
  const q = Number(quantidade)
  if (!Number.isFinite(unit) || unit <= 0 || !Number.isFinite(q) || q <= 0) return 0
  return Math.max(0, Math.ceil(unit * q))
}
