/**
 * Utilitários compartilhados pelas implementações de protocolo (macro #11,
 * subtarefa 1). Nada aqui nomeia fornecedor: só HTTP, forma de URL e
 * classificação de erro do contrato.
 */
import {
  ErroPermanente,
  ErroTransitorio,
  classificarErro,
  erroDeStatusHttp,
  mensagemRedeProvedor,
} from "../contratos"

export const TIMEOUT_PADRAO_MS = 120_000

/** Cabeçalhos padrão + Bearer quando há credencial + extras de `parametros`. */
export function cabecalhosBase(
  credencial: string | null,
  extras?: Record<string, unknown>,
): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" }
  if (credencial) h.authorization = `Bearer ${credencial}`
  for (const [chave, valor] of Object.entries(extras ?? {})) {
    if (typeof valor === "string" && chave.toLowerCase() !== "authorization") {
      h[chave] = valor
    }
  }
  return h
}

/**
 * `fetch` com timeout e erros JA CLASSIFICADOS (transitorio/permanente) — o
 * executor de jobs (subtarefa seguinte) só lê `erro.classe`. A mensagem jamais
 * ecoa o endpoint (pode levar segredo embutido na query string).
 */
export async function fetchJson(
  url: string,
  init: RequestInit,
  provedorId: number,
  timeoutMs = TIMEOUT_PADRAO_MS,
): Promise<{ resposta: Response; corpo: string }> {
  let resposta: Response
  try {
    resposta = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  } catch (erro) {
    const message = mensagemRedeProvedor(provedorId)
    if (classificarErro(erro) === "transitorio") {
      throw new ErroTransitorio(message, { cause: erro })
    }
    throw new ErroPermanente(message, { cause: erro })
  }

  let corpo: string
  try {
    corpo = await resposta.text()
  } catch (erro) {
    throw new ErroTransitorio(mensagemRedeProvedor(provedorId), { cause: erro })
  }

  if (!resposta.ok) {
    throw erroDeStatusHttp(resposta.status, corpo, { provedorId })
  }
  return { resposta, corpo }
}

/**
 * `fetch` cru (resposta NÃO consumida) para corpos binários (áudio TTS).
 * Status ruim continua virando erro classificado com trecho do corpo.
 */
export async function fetchBruto(
  url: string,
  init: RequestInit,
  provedorId: number,
  timeoutMs = TIMEOUT_PADRAO_MS,
): Promise<Response> {
  let resposta: Response
  try {
    resposta = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  } catch (erro) {
    const message = mensagemRedeProvedor(provedorId)
    if (classificarErro(erro) === "transitorio") {
      throw new ErroTransitorio(message, { cause: erro })
    }
    throw new ErroPermanente(message, { cause: erro })
  }
  if (!resposta.ok) {
    let trecho = ""
    try {
      trecho = (await resposta.text()).slice(0, 200)
    } catch {
      // sem corpo de erro — o status basta
    }
    throw erroDeStatusHttp(resposta.status, trecho, { provedorId })
  }
  return resposta
}

/** GET auxiliar (polling de job assíncrono) com os mesmos tipos de erro. */
export async function fetchGet(
  url: string,
  provedorId: number,
  headers: Record<string, string>,
  timeoutMs = TIMEOUT_PADRAO_MS,
): Promise<{ resposta: Response; corpo: string }> {
  return fetchJson(url, { method: "GET", headers }, provedorId, timeoutMs)
}

/** JSON do corpo; resposta OK sem JSON útil é erro PERMANENTE. */
export function interpretarJson(
  corpo: string,
  provedorId: number,
): Record<string, unknown> {
  try {
    const dados = JSON.parse(corpo) as unknown
    if (dados && typeof dados === "object") return dados as Record<string, unknown>
    throw new Error("não-objeto")
  } catch {
    throw new ErroPermanente(`provedor ${provedorId} respondeu JSON inválido`, undefined)
  }
}

/** Base URL sem barra final e sem um sufixo de rota conhecido. */
export function baseSemSufixo(endpoint: string, sufixos: string[]): string {
  let base = endpoint.trim().replace(/\/+$/, "")
  for (const sufixo of sufixos) {
    if (base.toLowerCase().endsWith(sufixo)) {
      base = base.slice(0, -sufixo.length).replace(/\/+$/, "")
      break
    }
  }
  return base
}

/** Monta `${base}/${sufixo}` sem duplicar barra; endpoint já completo vence. */
export function urlComSufixo(endpoint: string, sufixo: string): string {
  const e = endpoint.trim().replace(/\/+$/, "")
  if (e.toLowerCase().includes(sufixo)) return e
  return `${e}/${sufixo}`
}

export function caminhoUrl(endpoint: string): string {
  try {
    return new URL(endpoint).pathname.toLowerCase()
  } catch {
    return endpoint.toLowerCase()
  }
}

/** `parametros.cabecalhos` do pedido de geração (merge controlado). */
export function cabecalhosDosParametros(parametros?: Record<string, unknown>): Record<string, string> | undefined {
  const brutos = parametros?.cabecalhos
  if (!brutos || typeof brutos !== "object") return undefined
  const saida: Record<string, string> = {}
  for (const [k, v] of Object.entries(brutos as Record<string, unknown>)) {
    if (typeof v === "string") saida[k] = v
  }
  return saida
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
