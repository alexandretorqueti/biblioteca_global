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
 * Falhas viram `WhatsappTransporteError` tipado (timeout/rede/http/config) —
 * sem swallow, sem fallback silencioso. `config` marca variável de ambiente
 * ausente (permanente); o serviço usa o motivo para distinguir
 * indisponibilidade de configuração na mensagem ao usuário.
 */
import { Inject, Injectable, Logger } from "@nestjs/common"
import { EnvService } from "../../config/env.service"
import {
  WhatsappTransporteError,
  type ProvisionarWhatsappEntrada,
  type SincronizarPoliticaWhatsappEntrada,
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

  async sincronizarPolitica(entrada: SincronizarPoliticaWhatsappEntrada): Promise<unknown> {
    return this.request("/api/whatsapp/policy", { method: "POST", body: entrada })
  }

  private async request(
    caminho: string,
    init: { method: string; body?: unknown },
  ): Promise<unknown> {
    // Lido por chamada (não no construtor): trocar config troca o destino
    // sem tocar em código (RF-22). A leitura pode falhar por variável
    // ausente (`EnvService.required`) — falha LOCAL permanente vira
    // `motivo: "config"`, mantendo a mensagem que nomeia a variável.
    let upstream: string
    let token: string
    try {
      upstream = this.env.vitrineWhatsappBffUpstream.trim().replace(/\/+$/, "")
      token = this.env.vitrineWhatsappBffToken
    } catch (causa) {
      const detalhe = causa instanceof Error ? causa.message : String(causa)
      this.logger.warn(`Gateway WhatsApp sem configuração válida em ${caminho}: ${detalhe}`)
      throw new WhatsappTransporteError({
        motivo: "config",
        mensagem: detalhe,
        causa,
      })
    }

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
