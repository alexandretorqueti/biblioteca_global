/**
 * Vitrine cliente — WhatsApp autenticado (tarefa "Associação ao WhatsApp",
 * subtarefa 5).
 *
 * Camada HTTP tipada da superfície do CLIENTE (backend:
 * `VitrineClienteWhatsappController`, guards `JwtAuthGuard` +
 * `ProjectScopeGuard`):
 *   GET /api/vitrine/cliente/whatsapp          → consultar (poll: pareamento + alcance + listas)
 *   POST /api/vitrine/cliente/whatsapp/qr      → gerarQr (gerar/regerar; 'pareado' → 409)
 *   PUT /api/vitrine/cliente/whatsapp/alcance  → definirAlcance (todos|whitelist|lista_negra)
 *
 * Todas as rotas exigem o access token do projeto (`auth: "access"`), e a
 * identidade NÃO sai no payload — o atendente é resolvido server-side pelo
 * `sub` do token (mesma regra das rotas de treinamento: nenhum
 * `agenteId`/`pedidoId`/token de acompanhamento atravessa a superfície).
 * O request de alcance é validado LOCALMENTE por
 * `vitrineWhatsappAlcanceRequestSchema` ANTES de sair (regras cruzadas
 * whitelist/lista_negra/todos nunca viram requisição; mesmo contrato strict
 * do backend) e toda resposta atravessa os schemas shared
 * (`vitrineWhatsappPollRespostaSchema`/`vitrineWhatsappQrRespostaSchema`/
 * `vitrineWhatsappAlcanceRespostaSchema`): desvio de forma vira
 * `ApiClientError` explícito, nunca dado inventado. Erros de transporte
 * (404 sem atendente ativo, 409 já pareado, 502 gateway) chegam como
 * `ApiClientError` com status/mensagem do servidor — padrão do pacote.
 */
import {
  vitrineWhatsappAlcanceRequestSchema,
  vitrineWhatsappAlcanceRespostaSchema,
  vitrineWhatsappPollRespostaSchema,
  vitrineWhatsappQrRespostaSchema,
  type VitrineWhatsappAlcanceRequest,
  type VitrineWhatsappAlcanceResposta,
  type VitrineWhatsappPollResposta,
  type VitrineWhatsappQrResposta,
} from "@biblioteca-global/shared"
import { ApiClientError } from "./errors"
import type { ApiHttpClient } from "./http"

/** Base das três rotas (o prefixo `/api` já vive no baseUrl do transporte). */
const ROTA_WHATSAPP_CLIENTE = "/vitrine/cliente/whatsapp"

/** Poll do pareamento + alcance efetivo do MEU atendente. */
export async function vitrineClienteWhatsappConsultar(
  http: ApiHttpClient,
): Promise<VitrineWhatsappPollResposta> {
  const dados = await http.request<unknown>("GET", ROTA_WHATSAPP_CLIENTE, {
    auth: "access",
  })
  const resultado = vitrineWhatsappPollRespostaSchema.safeParse(dados)
  if (!resultado.success) {
    throw new ApiClientError(
      500,
      "INVALID_RESPONSE",
      "Resposta inválida na consulta do WhatsApp do cliente",
      resultado.error.issues,
    )
  }
  return resultado.data
}

/** Gera (ou regera) o QR de pareamento do MEU atendente (409 se já pareado). */
export async function vitrineClienteWhatsappGerarQr(
  http: ApiHttpClient,
): Promise<VitrineWhatsappQrResposta> {
  const dados = await http.request<unknown>(
    "POST",
    `${ROTA_WHATSAPP_CLIENTE}/qr`,
    { auth: "access" },
  )
  const resultado = vitrineWhatsappQrRespostaSchema.safeParse(dados)
  if (!resultado.success) {
    throw new ApiClientError(
      500,
      "INVALID_RESPONSE",
      "Resposta inválida na geração do QR do WhatsApp do cliente",
      resultado.error.issues,
    )
  }
  return resultado.data
}

/**
 * Define o alcance do MEU atendente (`todos` | `whitelist` | `lista_negra`).
 * O corpo atravessa `vitrineWhatsappAlcanceRequestSchema` ANTES de sair —
 * combinação incoerente (whitelist sem números, `todos` com lista, E.164
 * inválido, chave extra) vira `ApiClientError` 400 INVALID_REQUEST sem
 * tocar a rede; a resposta strict devolve o estado efetivamente gravado.
 */
export async function vitrineClienteWhatsappDefinirAlcance(
  http: ApiHttpClient,
  corpo: VitrineWhatsappAlcanceRequest,
): Promise<VitrineWhatsappAlcanceResposta> {
  const request = vitrineWhatsappAlcanceRequestSchema.safeParse(corpo)
  if (!request.success) {
    throw new ApiClientError(
      400,
      "INVALID_REQUEST",
      request.error.issues[0]?.message ?? "Configuração de alcance inválida",
      request.error.issues,
    )
  }
  const dados = await http.request<unknown>(
    "PUT",
    `${ROTA_WHATSAPP_CLIENTE}/alcance`,
    { body: request.data, auth: "access" },
  )
  const resultado = vitrineWhatsappAlcanceRespostaSchema.safeParse(dados)
  if (!resultado.success) {
    throw new ApiClientError(
      500,
      "INVALID_RESPONSE",
      "Resposta inválida ao definir o alcance do WhatsApp do cliente",
      resultado.error.issues,
    )
  }
  return resultado.data
}
