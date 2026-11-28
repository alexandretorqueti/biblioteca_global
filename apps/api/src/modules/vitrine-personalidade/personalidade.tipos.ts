/**
 * Tipos do consumidor do contrato do gerador de personalidades
 * (Vitrine IA — macro #10, posição 5/11 — subtarefa 2). REQ-F-022,
 * REQ-F-023, REQ-I-003.
 *
 * A interface `PersonalidadeTransporte` isola o transporte HTTP do cliente
 * tipado: testes unitários injetam stub (nenhuma rede real), e o módulo
 * produz `HttpPersonalidadeTransporte` como implementação de produção. O
 * contrato v1 mora em `@biblioteca-global/shared` (subtarefa 1); o
 * transporte apenas move JSON — nunca interpreta a forma do payload.
 */
import type { PersonalidadeRequestV1 } from "@biblioteca-global/shared"

/** Token de DI do transporte — permite trocar a implementação sem tocar no cliente. */
export const PERSONALIDADE_TRANSPORTE = Symbol("VITRINE_PERSONALIDADE_TRANSPORTE")

/** Parâmetros de uma chamada de geração ao agente provedor. */
export interface PersonalidadeTransporteParams {
  /**
   * Agente provedor selecionado POR CONFIGURAÇÃO (RF-22) — vem
   * exclusivamente de `VITRINE_PERSONALIDADE_AGENT_ID` via EnvService;
   * transporte algum pode ter agent id hardcoded.
   */
  agentId: string
  /** Request v1 do contrato, já validado por `personalidadeRequestV1Schema`. */
  request: PersonalidadeRequestV1
  /** Prazo da chamada em ms — também vem exclusivamente de config. */
  timeoutMs: number
}

/** Transporte injetável do gerador de personalidades. */
export interface PersonalidadeTransporte {
  /**
   * Envia o request versionado ao agente configurado e devolve a resposta
   * BRUTA (objeto ou string) para a barreira de contrato
   * (`parsePersonalidadeResponseV1`) decidir. Falha de rede, timeout ou
   * HTTP não-2xx vira `PersonalidadeTransporteError` tipado — nunca
   * retorno vazio nem fallback silencioso.
   */
  enviar(params: PersonalidadeTransporteParams): Promise<unknown>
}

/** Classificação da falha de transporte (anterior à barreira de contrato). */
export type PersonalidadeTransporteMotivo = "http" | "rede" | "timeout"

/**
 * Erro tipado de transporte. Falhas fora do contrato de dados pertencem a
 * `PersonalidadeContratoError` (shared); os dois tipos cobrem toda a cadeia
 * de rejeição do cliente sem `Error` crua nem swallow.
 */
export class PersonalidadeTransporteError extends Error {
  readonly motivo: PersonalidadeTransporteMotivo
  readonly status?: number

  constructor(params: {
    motivo: PersonalidadeTransporteMotivo
    mensagem: string
    status?: number
    causa?: unknown
  }) {
    super(params.mensagem, { cause: params.causa })
    this.name = "PersonalidadeTransporteError"
    this.motivo = params.motivo
    if (params.status !== undefined) {
      this.status = params.status
    }
  }
}
