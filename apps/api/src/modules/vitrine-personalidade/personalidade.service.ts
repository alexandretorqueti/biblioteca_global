/**
 * VitrinePersonalidadeService — cliente tipado, consumidor do contrato
 * versionado do gerador de personalidades (macro #10, posição 5/11 —
 * subtarefa 2). REQ-F-022, REQ-F-023, REQ-I-003.
 *
 * Fluxo (contract-first, sem atalho):
 * 1. Monta o request versionado a partir dos dados do negócio — o
 *    discriminador `contratoVersao` é carimbado aqui, nunca pelo chamador —
 *    e valida contra `personalidadeRequestV1Schema` (strict). Entrada fora
 *    do contrato é rejeitada com `PersonalidadeContratoError` ANTES de
 *    tocar o agente.
 * 2. Agente provedor, timeout (e, no transporte, upstream/token) vêm
 *    exclusivamente do `EnvService` (`VITRINE_PERSONALIDADE_*`) — não há
 *    agent id literal no código; trocar de agente é trocar configuração.
 * 3. Envia via `PersonalidadeTransporte` injetável (stub em teste; HTTP no
 *    runtime).
 * 4. Passa a resposta bruta pela barreira versionada
 *    `parsePersonalidadeResponseV1`: fora do contrato (campo extra/ausente,
 *    versão errada, JSON inválido) o `PersonalidadeContratoError` propaga
 *    como está — sem swallow, sem fallback silencioso, sem `ZodError` crua.
 *
 * NÃO ENTRA aqui: provisionamento, escrita em `agentes_provisionados`,
 * integração com pedidos/pagamentos, endpoints — o response v1 é apenas o
 * formato que essas subtarefas persistirão depois.
 */
import { Inject, Injectable } from "@nestjs/common"
import {
  personalidadeRequestV1Schema,
  parsePersonalidadeResponseV1,
  PersonalidadeContratoError,
  VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
  type PersonalidadeArquivo,
  type PersonalidadeResponseV1,
} from "@biblioteca-global/shared"
import { EnvService } from "../../config/env.service"
import { PERSONALIDADE_TRANSPORTE, type PersonalidadeTransporte } from "./personalidade.tipos"

/** Dados do negócio para a geração — os campos do request v1, sem a versão. */
export interface GerarPersonalidadeEntrada {
  nomeNegocio: string
  /**
   * Nome do agente escolhido pelo cliente (task-p16-1254) — opcional;
   * quando presente, segue no request v1 e orienta o provedor a usar
   * exatamente este nome na identidade.
   */
  nomeAgente?: string
  descricaoNegocio: string
  textoLivre?: string
  arquivos?: PersonalidadeArquivo[]
  correlationId?: string
}

@Injectable()
export class VitrinePersonalidadeService {
  constructor(
    // @Inject explícito: funciona mesmo sem emitDecoratorMetadata (padrão do repo).
    @Inject(EnvService) private readonly env: EnvService,
    @Inject(PERSONALIDADE_TRANSPORTE) private readonly transporte: PersonalidadeTransporte,
  ) {}

  /**
   * Gera a personalidade via agente provedor configurado. Toda rejeição é
   * tipada: `PersonalidadeContratoError` (contrato, request ou response) ou
   * `PersonalidadeTransporteError` (HTTP/rede/timeout) — nunca `undefined`,
   * valor parcial ou erro cru.
   */
  async gerarPersonalidade(entrada: GerarPersonalidadeEntrada): Promise<PersonalidadeResponseV1> {
    const requestValidado = personalidadeRequestV1Schema.safeParse({
      contratoVersao: VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
      ...entrada,
    })
    if (!requestValidado.success) {
      throw new PersonalidadeContratoError({
        codigo: "contrato_invalido",
        mensagem: "Solicitação fora do contrato v1 do gerador de personalidades",
        versaoEsperada: VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
        problemas: requestValidado.error.issues,
        causa: requestValidado.error,
      })
    }

    // RF-22: seleção do provedor 100% por configuração (sem default literal
    // aqui — ausente/inválido falha com erro nomeando a variável).
    const agentId = this.env.vitrinePersonalidadeAgentId
    const timeoutMs = this.env.vitrinePersonalidadeTimeoutMs

    const respostaBruta = await this.transporte.enviar({ agentId, request: requestValidado.data, timeoutMs })

    // REQ-F-023/REQ-I-003: resposta validada antes de "aplicar"; fora do
    // contrato, PersonalidadeContratoError propaga (sem try/catch).
    return parsePersonalidadeResponseV1(respostaBruta)
  }
}
