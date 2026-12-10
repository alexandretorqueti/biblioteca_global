/**
 * VitrineClienteTreinamentoClient (tarefa "Ambiente Administrativo do
 * Cliente", subtarefa 5).
 *
 * Camada HTTP tipada da superfície «Treinamento» do cliente autenticado:
 *   GET  /api/vitrine/cliente/treinamentos             → listar
 *   POST /api/vitrine/cliente/treinamentos             → criarTexto (JSON)
 *   POST /api/vitrine/cliente/treinamentos/upload      → criarUpload (multipart)
 *   POST /api/vitrine/cliente/treinamentos/sincronizar → sincronizar (retry)
 *
 * Todas as rotas exigem o access token do projeto (`auth: "access"` —
 * JwtAuthGuard + ProjectScopeGuard no backend); a tela nunca faz fetch cru.
 * `pedidoId`/e-mail JAMAIS saem do cliente — o destinatário e os pedidos são
 * resolvidos server-side pelo `sub` do token. O request de texto é validado
 * por `vitrineClienteTreinamentoTextoRequestSchema` ANTES de sair (mesmo
 * contrato strict do backend), e toda resposta atravessa
 * `vitrineClienteTreinamentoRespostaSchema`: desvio de forma vira
 * `ApiClientError` explícito, nunca dado inventado. O multipart do upload
 * espelha o contrato do backend: UM arquivo no campo `arquivo`
 * (whitelist .txt — reconfirmada server-side), nenhum `Content-Type`
 * manual, o browser define o boundary do FormData (precedente
 * `VitrinePublicaClient.criarPedido`).
 */
import {
  vitrineClienteTreinamentoRespostaSchema,
  vitrineClienteTreinamentoTextoRequestSchema,
  type VitrineClienteTreinamentoResposta,
} from "@biblioteca-global/shared"
import { ApiClientError } from "./errors"
import type { ApiHttpClient } from "./http"

/** Valida a resposta comum às quatro rotas (lista completa `itens`). */
function validarResposta(
  dados: unknown,
  contexto: string,
): VitrineClienteTreinamentoResposta {
  const resultado = vitrineClienteTreinamentoRespostaSchema.safeParse(dados)
  if (!resultado.success) {
    throw new ApiClientError(
      500,
      "INVALID_RESPONSE",
      `Resposta inválida ${contexto}`,
      resultado.error.issues,
    )
  }
  return resultado.data
}

export class VitrineClienteTreinamentoClient {
  constructor(private readonly http: ApiHttpClient) {}

  /** GET — meus itens de treinamento (sem pedido entregue → lista vazia/404 do back). */
  async listar(): Promise<VitrineClienteTreinamentoResposta> {
    const dados = await this.http.request<unknown>(
      "GET",
      "/vitrine/cliente/treinamentos",
      { auth: "access" },
    )
    return validarResposta(dados, "na lista de treinamentos")
  }

  /**
   * POST (JSON) — acrescenta treinamento como texto livre. Corpo restrito a
   * `conteudo` (validado localmente contra o DTO strict do backend); erros
   * 400 (vazio/excedido) e 404 (sem pedido) chegam como `ApiClientError`
   * com a mensagem do servidor.
   */
  async criarTexto(
    conteudo: string,
  ): Promise<VitrineClienteTreinamentoResposta> {
    const request = vitrineClienteTreinamentoTextoRequestSchema.safeParse({
      conteudo,
    })
    if (!request.success) {
      throw new ApiClientError(
        400,
        "INVALID_REQUEST",
        request.error.issues[0]?.message ?? "Treinamento inválido",
        request.error.issues,
      )
    }
    const dados = await this.http.request<unknown>(
      "POST",
      "/vitrine/cliente/treinamentos",
      { body: request.data, auth: "access" },
    )
    return validarResposta(dados, "no envio do treinamento em texto")
  }

  /**
   * POST (multipart) — upload de UM arquivo .txt no campo `arquivo`. A
   * whitelist de extensão é do backend (400 com mensagem canônica), e a
   * resposta confirmada é a lista validada — a UI só confia no que o
   * servidor devolve.
   */
  async criarUpload(
    arquivo: File,
  ): Promise<VitrineClienteTreinamentoResposta> {
    const form = new FormData()
    form.append("arquivo", arquivo, arquivo.name)
    const dados = await this.http.request<unknown>(
      "POST",
      "/vitrine/cliente/treinamentos/upload",
      { body: form, auth: "access" },
    )
    return validarResposta(dados, "no upload de treinamento")
  }

  /**
   * POST — retry agradado da recomposição: aguarda o resultado e devolve a
   * lista com `statusSync` já refletido ('sincronizado'/'falha').
   * Idempotente por construção no backend.
   */
  async sincronizar(): Promise<VitrineClienteTreinamentoResposta> {
    const dados = await this.http.request<unknown>(
      "POST",
      "/vitrine/cliente/treinamentos/sincronizar",
      { auth: "access" },
    )
    return validarResposta(dados, "na sincronização dos treinamentos")
  }
}

export function createVitrineClienteTreinamentoClient(
  http: ApiHttpClient,
): VitrineClienteTreinamentoClient {
  return new VitrineClienteTreinamentoClient(http)
}
