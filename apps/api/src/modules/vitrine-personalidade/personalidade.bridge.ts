/**
 * HttpPersonalidadeTransporte — transporte HTTP real do gerador de
 * personalidades (macro #10, posição 5/11 — subtarefa 2).
 *
 * Espelha o padrão de `forjador.bridge.ts` (chamada ao BFF do gateway com
 * upstream/token vindos de config), em versão JSON equivalente — um
 * request/response por chamada, sem sessão nem histórico. NÃO ENTRA nesta
 * subtarefa: chamada real em produção (nenhum endpoint é exposto aqui).
 *
 * Configuração sem hardcode (RF-22): upstream, token e timeout vêm
 * exclusivamente dos getters `VITRINE_PERSONALIDADE_*` do `EnvService`,
 * lidos no momento da chamada — nada é capturado no construtor, então
 * trocar o agente/upstream é mexer só em configuração. O agent id chega
 * como parâmetro (selecionado pelo cliente a partir do env) e vai no
 * cabeçalho `x-agente-provedor`; o corpo é exatamente o request v1 do
 * contrato shared.
 *
 * A resposta bruta (texto) é devolvida sem interpretação para a barreira
 * de contrato (`parsePersonalidadeResponseV1`, shared). HTTP não-2xx,
 * falha de rede e timeout viram `PersonalidadeTransporteError` tipado —
 * sem swallow, sem fallback silencioso.
 */
import { Inject, Injectable, Logger } from "@nestjs/common"
import { EnvService } from "../../config/env.service"
import {
  PersonalidadeTransporteError,
  type PersonalidadeTransporte,
  type PersonalidadeTransporteParams,
} from "./personalidade.tipos"

@Injectable()
export class HttpPersonalidadeTransporte implements PersonalidadeTransporte {
  private readonly logger = new Logger(HttpPersonalidadeTransporte.name)

  constructor(@Inject(EnvService) private readonly env: EnvService) {}

  async enviar(params: PersonalidadeTransporteParams): Promise<unknown> {
    // Lido por chamada (não no construtor): trocar config troca o destino
    // sem tocar em código nem reinventar wiring.
    const upstream = this.env.vitrinePersonalidadeBffUpstream.trim().replace(/\/+$/, "")
    const token = this.env.vitrinePersonalidadeBffToken

    let response: Response
    try {
      response = await fetch(`${upstream}/personalidades`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-agente-provedor": params.agentId,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(params.request),
        signal: AbortSignal.timeout(params.timeoutMs),
      })
    } catch (erro) {
      if (erro instanceof Error && (erro.name === "TimeoutError" || erro.name === "AbortError")) {
        this.logger.warn(`Agente provedor de personalidades excedeu ${params.timeoutMs} ms`)
        throw new PersonalidadeTransporteError({
          motivo: "timeout",
          mensagem: `Agente provedor de personalidades não respondeu em ${params.timeoutMs} ms`,
          causa: erro,
        })
      }
      this.logger.warn("Falha de rede ao contatar o agente provedor de personalidades")
      throw new PersonalidadeTransporteError({
        motivo: "rede",
        mensagem: "Falha de rede ao contatar o agente provedor de personalidades",
        causa: erro,
      })
    }

    if (!response.ok) {
      throw new PersonalidadeTransporteError({
        motivo: "http",
        mensagem: `Agente provedor de personalidades respondeu HTTP ${response.status}`,
        status: response.status,
      })
    }

    // Texto cru: a decisão de forma é da barreira de contrato (shared),
    // que também classifica JSON malformado como `json_invalido`.
    return await response.text()
  }
}
