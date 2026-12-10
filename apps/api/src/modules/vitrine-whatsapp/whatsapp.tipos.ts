/**
 * Tipos da bridge do BFF de WhatsApp da vitrine (macro #10, posição 8/11 —
 * subtarefa 1). REQ-F-018, REQ-I-004.
 *
 * A interface `WhatsappVitrineTransporte` isola o transporte HTTP do
 * serviço (mesmo padrão de `PERSONALIDADE_TRANSPORTE` /
 * `OPENCLAW_CONSOLE_TRANSPORTE`): testes injetam stub sem rede, e o módulo
 * produz `HttpWhatsappVitrineTransporte` como implementação de produção.
 * O transporte MOVE JSON contra os endpoints já contratados em
 * `@biblioteca-global/shared/canais-whatsapp` (`/api/whatsapp/login/start`,
 * `/api/whatsapp/status`, `/api/whatsapp/provision`,
 * `/api/whatsapp/policy`) e devolve a resposta BRUTA — a barreira de
 * contrato é do serviço (`parse` strict shared).
 *
 * `login/wait` existe no contrato do gateway mas NÃO é usado pela vitrine:
 * o poll precisa ser não-bloqueante (critério de aceite). O módulo
 * canais-whatsapp (tenants) não é importado nem alterado.
 */
import type { VitrineWhatsappAlcance } from "@biblioteca-global/shared"

/** Token de DI do transporte — troca a implementação sem tocar no serviço. */
export const WHATSAPP_VITRINE_TRANSPORTE = Symbol("VITRINE_WHATSAPP_TRANSPORTE")

/**
 * Parâmetros de `policy` no gateway (subtarefa 3 — endurecimento da
 * política de alcance no BFF). A forma é o contrato
 * `whatsappPoliticaRequestSchema` (shared/canais-whatsapp), validado pelo
 * SERVIÇO antes da chamada — o transporte move JSON cru.
 */
export interface SincronizarPoliticaWhatsappEntrada {
  /** accountId do pareamento (a mesma derivada do `openclaw_agente_id`). */
  accountId: string
  /** Números E.164 que o agente NUNCA responde (vazia fora de 'lista_negra'). */
  bloqueados: string[]
  /** Alcance efetivo do pedido — espelha a coluna `configuracoes_whatsapp.alcance`. */
  alcance: VitrineWhatsappAlcance
}

/** Parâmetros de `provision` no gateway (accountId do pareamento + agente). */
export interface ProvisionarWhatsappEntrada {
  /** accountId estável derivado do `openclaw_agente_id` (um número por agente). */
  accountId: string
  /** id do agente no OpenClaw (coluna `agentId` do gateway). */
  agentId: string
  /** Nome exibido no vínculo (max 150 por contrato do gateway). */
  displayName: string
}

/** Transporte injetável do BFF de WhatsApp. */
export interface WhatsappVitrineTransporte {
  /** POST /api/whatsapp/login/start — gera QR; resposta bruta (contrato no serviço). */
  loginStart(accountId: string): Promise<unknown>
  /** GET /api/whatsapp/status — lista de contas; resposta bruta (contrato no serviço). */
  gatewayStatus(): Promise<unknown>
  /** POST /api/whatsapp/provision — vincula conta pareada ao agente. */
  provision(entrada: ProvisionarWhatsappEntrada): Promise<unknown>
  /**
   * POST /api/whatsapp/policy — sincroniza a política de alcance no BFF
   * (qualquer alcance; fora de 'lista_negra' a lista vai vazia, o que
   * LIMPA bloqueios residuais no gateway). Resposta bruta (contrato no
   * serviço); falha de transporte vira `WhatsappTransporteError` tipado.
   */
  sincronizarPolitica(entrada: SincronizarPoliticaWhatsappEntrada): Promise<unknown>
}

/** Classificação da falha de transporte (anterior à barreira de contrato). */
export type WhatsappTransporteMotivo = "http" | "rede" | "timeout" | "config"

/**
 * Erro tipado de transporte — sem swallow, sem `Error` crua para o
 * chamador. `motivo: "config"` marca falha de configuração local (upstream
 * inválido/ausente), tratada como permanente.
 */
export class WhatsappTransporteError extends Error {
  readonly motivo: WhatsappTransporteMotivo
  readonly status?: number

  constructor(params: {
    motivo: WhatsappTransporteMotivo
    mensagem: string
    status?: number
    causa?: unknown
  }) {
    super(params.mensagem, { cause: params.causa })
    this.name = "WhatsappTransporteError"
    this.motivo = params.motivo
    if (params.status !== undefined) {
      this.status = params.status
    }
  }
}
