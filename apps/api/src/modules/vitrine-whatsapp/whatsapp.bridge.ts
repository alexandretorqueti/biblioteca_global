/**
 * HttpWhatsappVitrineTransporte — transporte HTTP real do BFF de WhatsApp
 * (Vitrine IA — macro #10, posição 8/11 — subtarefa 1). REQ-F-018, REQ-I-004.
 *
 * Espelha `HttpPersonalidadeTransporte` / `HttpOpenClawConsoleTransporte`:
 * `fetch` + `AbortSignal.timeout`, upstream/token lidos POR CHAMADA via
 * `EnvService` (RF-22 — nada capturado no construtor; trocar o gateway é
 * mexer só em configuração). Contratos de resposta NÃO são interpretados
 * aqui: a forma é barreira do serviço (parse strict de `canais-whatsapp`).
 *
 * Falhas viram `WhatsappTransporteError` tipado (timeout/rede/http) — sem
 * swallow, sem fallback silencioso.
 */
import { Inject, Injectable, Logger } from "@nestjs/common"
import { EnvService } from "../../config/env.service"
import {
  WhatsappTransporteError,
  type ProvisionarWhatsappEntrada,
  type WhatsappVitrineTransporte,
} from "./whatsapp.tipos"

/** Prazo por chamada ao gateway (ms) — QR/status/provision são operações locais rápidas. */
const REQUEST_TIMEOUT_MS = 30_000

@Injectable()
export class HttpWhatsappVitrineTransporte implements WhatsappVitrineTransporte {
  private readonly logger = new Logger(HttpWhatsappVitrineTransporte.name)

  constructor(@Inject(EnvService) private readonly env: EnvService) {}

  async loginStart(accountId: string): Promise<unknown> {
    return this.request("/api/whatsapp/login/start", { method: "POST", body: { accountId } })
  }

  async gatewayStatus(): Promise<unknown> {
    return this.request("/api/whatsapp/status", { method: "GET" })
  }

  async provision(entrada: ProvisionarWhatsappEntrada): Promise<unknown> {
    return this.request("/api/whatsapp/provision", { method: "POST", body: entrada })
  }

  private async request(
    caminho: string,
    init: { method: string; body?: unknown },
  ): Promise<unknown> {
    // Lido por chamada (não no construtor): trocar config troca o destino
    // sem tocar em código (RF-22).
    const upstream = this.env.vitrineWhatsappBffUpstream.trim().replace(/\/+$/, "")
    const token = this.env.vitrineWhatsappBffToken

    let response: Response
    try {
      response = await fetch(`${upstream}${caminho}`, {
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
        this.logger.warn(`Gateway WhatsApp excedeu ${REQUEST_TIMEOUT_MS} ms em ${caminho}`)
        throw new WhatsappTransporteError({
          motivo: "timeout",
          mensagem: `Gateway WhatsApp não respondeu em ${REQUEST_TIMEOUT_MS} ms (${caminho})`,
          causa: erro,
        })
      }
      this.logger.warn(`Falha de rede ao contatar o gateway WhatsApp (${caminho})`)
      throw new WhatsappTransporteError({
        motivo: "rede",
        mensagem: `Falha de rede ao contatar o gateway WhatsApp (${caminho})`,
        causa: erro,
      })
    }

    if (!response.ok) {
      this.logger.warn(`Gateway WhatsApp respondeu HTTP ${response.status} em ${caminho}`)
      throw new WhatsappTransporteError({
        motivo: "http",
        mensagem: `Gateway WhatsApp respondeu HTTP ${response.status} em ${caminho}`,
        status: response.status,
      })
    }

    // Bruto: a decisão de forma é da barreira de contrato do serviço.
    const texto = await response.text()
    if (!texto) return undefined
    try {
      return JSON.parse(texto) as unknown
    } catch (causa) {
      throw new WhatsappTransporteError({
        motivo: "http",
        mensagem: `Gateway WhatsApp respondeu JSON malformado em ${caminho}`,
        status: response.status,
        causa,
      })
    }
  }
}
