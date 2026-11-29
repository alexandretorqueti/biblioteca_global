/**
 * HttpIntegracoesTransporte — transporte HTTP real do executor de
 * integrações (macro #10, posição 9/11 — subtarefa 3; REQ-F-026, REQ-NF-002).
 *
 * Espelha `HttpOpenClawConsoleTransporte` (s1650) e `HttpPersonalidadeTransporte`
 * (s1648): `fetch` + `AbortSignal.timeout`, sem nenhuma dependência nova.
 * Diferença deliberada: o destino (URL) vem da INTEGRAÇÃO cadastrada, não de
 * env — não há variável nova aqui. O prazo é constante do transporte (30 s),
 * como no console.
 *
 * Guardas e classificação:
 * - só propaga GET/HEAD — qualquer outro método morre aqui com erro tipado
 *   `metodo_bloqueado` ANTES de tocar a rede (cinto-e-suspensórios com o
 *   contrato, que só sabe GET);
 * - TRANSITÓRIA (o fallback deve acionar): rede, timeout, HTTP 5xx;
 * - PERMANENTE (também aciona fallback — "a API deu erro", RF-26): HTTP 4xx;
 *   código `error.code` do corpo é preservado quando presente (padrão s1650:
 *   classificar por status E code, não só status);
 * - a mensagem do erro cita apenas status/classe — nunca cabeçalhos (que
 *   carregam a credencial), corpo ou URL; o original vai só em `cause`.
 *
 * Respostas 2xx: JSON parseado quando possível; não-JSON vira `{ texto }`
 * truncado em `LIMITE_BYTES_RESPOSTA`; HEAD devolve `dados: null`.
 */
import { Injectable, Logger } from "@nestjs/common"
import {
  IntegracaoExternaError,
  METODOS_PERMITIDOS,
  type IntegracoesTransporte,
  type PedidoRequisicaoExterna,
  type RespostaExterna,
} from "./execucao-tipos"

/** Prazo por chamada à API externa (ms) — mesmo padrão do bridge do console. */
export const REQUEST_TIMEOUT_MS = 30_000

/** Truncamento defensivo do corpo lido (1 MB, como o limite do console). */
export const LIMITE_BYTES_RESPOSTA = 1_000_000

@Injectable()
export class HttpIntegracoesTransporte implements IntegracoesTransporte {
  private readonly logger = new Logger(HttpIntegracoesTransporte.name)

  async executar(params: PedidoRequisicaoExterna): Promise<RespostaExterna> {
    const metodo = params.metodo
    if (!METODOS_PERMITIDOS.includes(metodo)) {
      // Guarda estrutural: escrita nas APIs externas é impossível na fase 1.
      throw new IntegracaoExternaError({
        classe: "permanente",
        motivo: "metodo_bloqueado",
        mensagem: `método "${String(metodo)}" não é propagável — somente leitura (${METODOS_PERMITIDOS.join("/")})`,
      })
    }
    const timeoutMs = params.timeoutMs ?? REQUEST_TIMEOUT_MS

    let response: Response
    try {
      response = await fetch(params.url, {
        method: metodo,
        headers: params.headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (erro) {
      // Mensagem do erro NUNCA inclui headers (credencial) nem o original
      // como texto — só a classe nomeada; o objeto vai apenas em `cause`.
      if (erro instanceof Error && (erro.name === "TimeoutError" || erro.name === "AbortError")) {
        this.logger.warn(`API externa excedeu ${timeoutMs} ms (método ${metodo})`)
        throw new IntegracaoExternaError({
          classe: "transitoria",
          motivo: "timeout",
          mensagem: `API externa não respondeu em ${timeoutMs} ms`,
          causa: erro,
        })
      }
      this.logger.warn(`Falha de rede ao contatar a API externa (método ${metodo})`)
      throw new IntegracaoExternaError({
        classe: "transitoria",
        motivo: "rede",
        mensagem: "Falha de rede ao contatar a API externa",
        causa: erro,
      })
    }

    const bruto = await response.text()
    const recortado = bruto.length > LIMITE_BYTES_RESPOSTA ? bruto.slice(0, LIMITE_BYTES_RESPOSTA) : bruto
    let corpoJson: unknown
    let ehJson = false
    if (recortado.trim() !== "") {
      try {
        corpoJson = JSON.parse(recortado)
        ehJson = true
      } catch {
        corpoJson = undefined
      }
    }

    if (!response.ok) {
      const codigo = extrairCodigoErro(corpoJson)
      const transitoria = response.status >= 500
      this.logger.warn(
        `API externa respondeu HTTP ${response.status} (método ${metodo})${codigo ? ` (código ${codigo})` : ""}`,
      )
      throw new IntegracaoExternaError({
        classe: transitoria ? "transitoria" : "permanente",
        motivo: "http",
        mensagem: `API externa respondeu HTTP ${response.status}`,
        status: response.status,
        ...(codigo !== undefined ? { codigo } : {}),
      })
    }

    if (metodo === "HEAD") return { status: response.status, dados: null }
    return {
      status: response.status,
      dados: recortado.trim() === "" ? null : ehJson ? corpoJson : { texto: recortado },
    }
  }
}

/** Extrai `error.code` do formato { error: { code } } (padrão s1650). */
function extrairCodigoErro(corpo: unknown): string | undefined {
  if (typeof corpo !== "object" || corpo === null) return undefined
  const error = (corpo as { error?: unknown }).error
  if (typeof error !== "object" || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" && code.length > 0 ? code : undefined
}
