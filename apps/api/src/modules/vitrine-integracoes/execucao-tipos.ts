/**
 * Tipos, erros e tokens do executor de integrações (macro #10, posição
 * 9/11 — subtarefa 3; REQ-F-026, REQ-I-005, REQ-NF-002, RF-26).
 *
 * Contém apenas código PURE (sem Nest, sem fetch): a forma do veredito de
 * execução, os erros tipados (nunca stack, nunca credencial) e os tokens de
 * injeção que permitem testar o serviço sem rede e com tempo controlado —
 * espelhando `personalidade.tipos.ts` (transporte) e `provisionamento.tipos.ts`
 * (classificação transitória/permanente da falha, lição s1650: ler `status`
 * E `code` do corpo, não só o status HTTP).
 *
 * Segurança (REQ-NF-02): nenhuma classe/mensagem daqui embute cabeçalhos,
 * credencial clara ou ciphertext. O expurgo (`expurgarSegredos`) é a barreira
 * final aplicada sobre DADOS vindos da API externa antes de sair no veredito.
 */
import type { ZodIssue } from "zod"

// ────────────────────────────── transporte ──────────────────────────────

/** Token de DI do transporte HTTP — testes injetam fake (nenhuma rede real). */
export const VITRINE_INTEGRACOES_TRANSPORTE = Symbol("VITRINE_INTEGRACOES_TRANSPORTE")

/** Métodos propagáveis na fase 1 — somente leitura (escrita é impossível). */
export const METODOS_PERMITIDOS = ["GET", "HEAD"] as const
export type MetodoPermitido = (typeof METODOS_PERMITIDOS)[number]

/** Requisição já montada pelo executor (URL final + cabeçalhos aplicados). */
export interface PedidoRequisicaoExterna {
  url: string
  metodo: MetodoPermitido
  /** Cabeçalhos da requisição — pertencem à transição, NUNCA a logs/erros. */
  headers: Record<string, string>
  /** Override de prazo (ms) — produção usa o default do transporte. */
  timeoutMs?: number
}

/** Resposta 2xx normalizada pelo transporte. */
export interface RespostaExterna {
  status: number
  /** JSON parseado; `null` para HEAD/vazio; `{ texto }` quando não-JSON. */
  dados: unknown
}

/** Transporte injetável do executor (impl. de produção: `HttpIntegracoesTransporte`). */
export interface IntegracoesTransporte {
  executar(params: PedidoRequisicaoExterna): Promise<RespostaExterna>
}

/** Classificação da falha externa (padrão `OpenClawConsoleError`, s1650). */
export type ClasseFalhaExterna = "transitoria" | "permanente"

/** Motivo da falha externa. */
export type MotivoFalhaExterna = "http" | "rede" | "timeout" | "metodo_bloqueado"

/**
 * Erro tipado do transporte para falhas da API EXTERNA (rede, timeout,
 * HTTP ≠ 2xx, método não permitido). A mensagem cita apenas status/classe —
 * nunca corpo, cabeçalhos ou URL com credencial.
 */
export class IntegracaoExternaError extends Error {
  readonly classe: ClasseFalhaExterna
  readonly motivo: MotivoFalhaExterna
  readonly status?: number
  readonly codigo?: string

  constructor(params: {
    classe: ClasseFalhaExterna
    motivo: MotivoFalhaExterna
    mensagem: string
    status?: number
    codigo?: string
    causa?: unknown
  }) {
    super(params.mensagem, { cause: params.causa })
    this.name = "IntegracaoExternaError"
    this.classe = params.classe
    this.motivo = params.motivo
    if (params.status !== undefined) this.status = params.status
    if (params.codigo !== undefined) this.codigo = params.codigo
  }
}

// ────────────────────────── erros do executor ──────────────────────────

/**
 * Motivos de recusa LOCAL do executor (antes/fora da chamada externa).
 * `limite_excedido` é recusa com retryAfterMs; os demais são contrato.
 */
export type MotivoExecucao =
  | "parametros_invalidos"
  | "metodo_bloqueado"
  | "integracao_nao_encontrada"
  | "integracao_inativa"
  | "escrita_bloqueada"
  | "credencial_ausente"
  | "credencial_invalida"
  | "limite_excedido"
  | "configuracao_invalida"

/**
 * Erro tipado do executor — falha limpa, nomeada, SEM stack trace, SEM
 * credencial (clara ou cifrada) e SEM corpo externo na mensagem.
 */
export class IntegracaoExecucaoError extends Error {
  readonly motivo: MotivoExecucao
  readonly retryAfterMs?: number
  readonly problemas: readonly ZodIssue[]

  constructor(params: {
    motivo: MotivoExecucao
    mensagem: string
    retryAfterMs?: number
    problemas?: readonly ZodIssue[]
    causa?: unknown
  }) {
    super(params.mensagem, { cause: params.causa })
    this.name = "IntegracaoExecucaoError"
    this.motivo = params.motivo
    if (params.retryAfterMs !== undefined) this.retryAfterMs = params.retryAfterMs
    this.problemas = params.problemas ?? []
  }
}

// ──────────────────────────── vereditos ────────────────────────────

/**
 * Aviso obrigatório da degradação para base de conhecimento (RF-26):
 * o agente deve informar que o dado pode estar desatualizado.
 */
export const AVISO_BASE_DESATUALIZADO =
  "A API externa está indisponível; responda a partir da base de conhecimento do cliente — o dado pode estar desatualizado."

/** Veredito de sucesso: dado veio da API externa (expurgado de segredos). */
export interface VereditoApiOk {
  ok: true
  fonte: "api"
  status: number
  dados: unknown
}

/** Fallback RF-26 via base de conhecimento (dado pode estar desatualizado). */
export interface VereditoFallbackBase {
  ok: false
  fonte: "fallback"
  modo: "base_conhecimento"
  aviso: typeof AVISO_BASE_DESATUALIZADO
  /** Classificação da falha externa que acionou o fallback. */
  classeFalha: ClasseFalhaExterna
  detalhe: string
}

/** Fallback RF-26 via transbordo para humano (quando configurado). */
export interface VereditoFallbackTransbordo {
  ok: false
  fonte: "fallback"
  modo: "transbordo"
  aviso: string
  atendente: string
  classeFalha: ClasseFalhaExterna
  detalhe: string
}

/** Falha limpa tipada quando nenhum fallback está configurado. */
export interface VereditoSemFallback {
  ok: false
  fonte: "nenhuma"
  motivo: "sem_fallback"
  mensagem: string
  classeFalha: ClasseFalhaExterna
}

/** Resultado tipado de uma execução de tool (nunca exceção crua de API). */
export type VereditoExecucao =
  | VereditoApiOk
  | VereditoFallbackBase
  | VereditoFallbackTransbordo
  | VereditoSemFallback

// ─────────────────────────────── expurgo ───────────────────────────────

/** Marca que substitui qualquer material sensível encontrado em saída. */
export const MARCA_REDIGIDA = "[redigido]"

/** Substitui todas as ocorrências de cada segredo num texto. */
export function expurgarTexto(texto: string, segredos: readonly string[]): string {
  let saida = texto
  for (const segredo of segredos) {
    if (segredo.length === 0) continue
    saida = saida.split(segredo).join(MARCA_REDIGIDA)
  }
  return saida
}

/**
 * Expurgo profundo: percorre objetos/arrays/strings de um payload externo e
 * substitui qualquer ocorrência dos segredos dados (credencial clara E
 * ciphertext) por `MARCA_REDIGIDA`. É a barreira final contra upstream que
 * ecoa a própria credencial (REQ-NF-002).
 */
export function expurgarSegredos(valor: unknown, segredos: readonly string[]): unknown {
  if (typeof valor === "string") return expurgarTexto(valor, segredos)
  if (Array.isArray(valor)) return valor.map((item) => expurgarSegredos(item, segredos))
  if (valor !== null && typeof valor === "object") {
    const saida: Record<string, unknown> = {}
    for (const [chave, item] of Object.entries(valor as Record<string, unknown>)) {
      saida[expurgarTexto(chave, segredos)] = expurgarSegredos(item, segredos)
    }
    return saida
  }
  return valor
}
