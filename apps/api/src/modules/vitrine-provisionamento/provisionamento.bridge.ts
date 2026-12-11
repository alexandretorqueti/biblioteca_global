/**
 * HttpOpenClawConsoleTransporte — transporte HTTP real do OpenClaw Console
 * (Vitrine IA — macro #10, posição 7/11 — subtarefa 1). REQ-F-016.
 *
 * Espelha `HttpPersonalidadeTransporte` (config lida POR CHAMADA via
 * `EnvService` — nada capturado no construtor, então trocar
 * upstream/token é mexer só em configuração) e `forjador.bridge.ts`
 * (classificação de falha). URL e token são as variáveis
 * `OPENCLAW_CONSOLE_URL` / `OPENCLAW_CONSOLE_TOKEN`, já existentes no
 * env — sem hardcode (RF-22).
 *
 * Classificação da falha (`OpenClawConsoleError` tipado, sem swallow):
 * - TRANSITÓRIA: rede, timeout, HTTP 5xx — o chamador pode retry;
 * - PERMANENTE: HTTP 4xx, e `INVALID_WORKSPACE_PATH` — que o console
 *   responde com HTTP 500 (ele mapeia códigos desconhecidos para 500),
 *   mas que é permanente por natureza: retry não corrige caminho.
 *
 * Respostas 2xx voltam BRUTAS (unknown) — a barreira de contratos do
 * serviço decide a forma (fail loud se o console desviar).
 */
import { Inject, Injectable, Logger } from "@nestjs/common"
import {
  CODIGO_INVALID_WORKSPACE_PATH,
  type ArquivosContexto,
  type CriarAgenteRequest,
} from "./provisionamento.contratos"
import { OpenClawConsoleError, type OpenClawConsoleTransporte } from "./provisionamento.tipos"
import { EnvService } from "../../config/env.service"

/** Prazo por chamada ao console (ms) — o console é local (mesma rede); 30s cobre escrita de arquivos. */
const REQUEST_TIMEOUT_MS = 30_000

@Injectable()
export class HttpOpenClawConsoleTransporte implements OpenClawConsoleTransporte {
  private readonly logger = new Logger(HttpOpenClawConsoleTransporte.name)

  constructor(@Inject(EnvService) private readonly env: EnvService) {}

  async listarAgentes(): Promise<unknown> {
    return await this.request("/api/agents", { method: "GET" })
  }

  async criarAgente(body: CriarAgenteRequest): Promise<unknown> {
    return await this.request("/api/agents", { method: "POST", body })
  }

  async escreverArquivosContexto(agentId: string, files: ArquivosContexto): Promise<unknown> {
    return await this.request(`/api/agents/${encodeURIComponent(agentId)}/files`, { method: "PUT", body: { files } })
  }

  /**
   * GET /api/agents/:agentId/files (tarefa 1268/S6 — R5): leitura do estado
   * real dos arquivos de contexto para suspensão/reativação idempotentes.
   * Somente leitura — nenhuma exclusão de agente ou arquivo passa por aqui
   * (a interface não expõe delete e esta implementação jamais emite DELETE).
   */
  async lerArquivosContexto(agentId: string): Promise<unknown> {
    return await this.request(`/api/agents/${encodeURIComponent(agentId)}/files`, { method: "GET" })
  }

  private async request(caminho: string, init: { method: string; body?: unknown }): Promise<unknown> {
    // Lido por chamada (não no construtor): trocar config troca o destino
    // sem tocar em código nem reinventar wiring.
    const base = this.env.openclawConsoleUrl.trim().replace(/\/+$/, "")
    const token = this.env.openclawConsoleToken

    let response: Response
    try {
      response = await fetch(`${base}${caminho}`, {
        method: init.method,
        headers: {
          accept: "application/json",
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (erro) {
      if (erro instanceof Error && (erro.name === "TimeoutError" || erro.name === "AbortError")) {
        this.logger.warn(`OpenClaw Console excedeu ${REQUEST_TIMEOUT_MS} ms em ${caminho}`)
        throw new OpenClawConsoleError({
          classe: "transitoria",
          motivo: "timeout",
          mensagem: `OpenClaw Console não respondeu em ${REQUEST_TIMEOUT_MS} ms (${caminho})`,
          causa: erro,
        })
      }
      this.logger.warn(`Falha de rede ao contatar o OpenClaw Console (${caminho})`)
      throw new OpenClawConsoleError({
        classe: "transitoria",
        motivo: "rede",
        mensagem: `Falha de rede ao contatar o OpenClaw Console (${caminho})`,
        causa: erro,
      })
    }

    const bruto = await response.text()
    let corpo: unknown
    try {
      corpo = bruto ? JSON.parse(bruto) : undefined
    } catch {
      corpo = undefined
    }

    if (!response.ok) {
      const codigo = extrairCodigoErro(corpo)
      const mensagemConsole = extrairMensagemErro(corpo)
      // 4xx é permanente; 5xx é transitório — EXCETO INVALID_WORKSPACE_PATH,
      // que o console responde com 500 mas é permanente (código no corpo).
      const permanente =
        (response.status >= 400 && response.status < 500) || codigo === CODIGO_INVALID_WORKSPACE_PATH
      this.logger.warn(
        `OpenClaw Console respondeu HTTP ${response.status} em ${caminho}${codigo ? ` (código ${codigo})` : ""}`,
      )
      throw new OpenClawConsoleError({
        classe: permanente ? "permanente" : "transitoria",
        motivo: "http",
        mensagem: `OpenClaw Console respondeu HTTP ${response.status} em ${caminho}`,
        status: response.status,
        ...(codigo !== undefined ? { codigo } : {}),
        ...(mensagemConsole !== undefined ? { mensagemConsole } : {}),
      })
    }

    // Bruto: a decisão de forma é da barreira de contratos do serviço.
    return corpo
  }
}

/** Extrai `error.code` do formato padrão de erro do console ({ error: { code, message } }). */
function extrairCodigoErro(corpo: unknown): string | undefined {
  if (typeof corpo !== "object" || corpo === null) return undefined
  const error = (corpo as { error?: unknown }).error
  if (typeof error !== "object" || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" && code.length > 0 ? code : undefined
}

/**
 * Extrai `error.message` do corpo de erro do console — é o texto que
 * distingue «unknown agent id» (recriável) de outras rejeições do mesmo
 * código (subtarefa 2/1271). Sem mensagem útil → campo ausente.
 */
function extrairMensagemErro(corpo: unknown): string | undefined {
  if (typeof corpo !== "object" || corpo === null) return undefined
  const error = (corpo as { error?: unknown }).error
  if (typeof error !== "object" || error === null) return undefined
  const message = (error as { message?: unknown }).message
  return typeof message === "string" && message.trim().length > 0 ? message.trim() : undefined
}
