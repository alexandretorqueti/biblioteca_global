/**
 * VitrineAssinaturasAdminClient — camada HTTP tipada da tela admin de
 * assinaturas (tarefa 1268/S8 — R7). Superfície `/api/vitrine/assinaturas*`
 * (JWT do projeto + admin): lista paginada, lançamento manual de PIX avulso,
 * upload/preview de comprovante via módulo de assets e o cancelamento
 * admin da S7 (a tela expõe as três ações do ciclo de vida).
 *
 * Regras da casa (espelham `PlanosProdutoAdminClient`): toda resposta é
 * validada pelo contrato Zod de `@biblioteca-global/shared` — desvio de
 * forma vira `ApiClientError` explícito; todo body de JSON é validado na
 * saída; `projetoId` jamais sai do cliente (o escopo vem do token e o
 * http.ts ainda barra a chave no body). O upload usa `FormData` (suporte
 * nativo do ApiHttpClient — Content-Type fica com o navegador).
 */
import {
  vitrineAssinaturaAdminListaSchema,
  vitrineAssinaturaCancelarRespostaSchema,
  vitrineComprovanteAssetSchema,
  vitrineComprovanteConteudoSchema,
  vitrineLancamentoManualInputSchema,
  vitrineLancamentoManualRespostaSchema,
  type VitrineAssinaturaAdminLista,
  type VitrineAssinaturaCancelarResposta,
  type VitrineComprovanteAsset,
  type VitrineComprovanteConteudo,
  type VitrineLancamentoManualInput,
  type VitrineLancamentoManualResposta,
} from "@biblioteca-global/shared"
import { ApiClientError } from "./errors"
import type { ApiHttpClient } from "./http"

/** Erro canônico de contrato violado na ponta do cliente. */
function erroContrato(
  contexto: string,
  issues: { message: string }[],
): ApiClientError {
  return new ApiClientError(
    500,
    "INVALID_RESPONSE",
    `Resposta inválida ${contexto}`,
    issues,
  )
}

/** Parâmetros de paginação/filtro da lista (query string). */
export interface ListarAssinaturasQuery {
  page?: number
  pageSize?: number
  /** true → só assinaturas atrasadas ('inadimplente' ou vencida). */
  somenteAtrasadas?: boolean
}

export class VitrineAssinaturasAdminClient {
  constructor(private readonly http: ApiHttpClient) {}

  /** GET /vitrine/assinaturas — lista paginada (atrasadas primeiro). */
  async listarAssinaturas(
    query: ListarAssinaturasQuery = {},
  ): Promise<VitrineAssinaturaAdminLista> {
    const params = new URLSearchParams()
    if (query.page !== undefined) params.set("page", String(query.page))
    if (query.pageSize !== undefined) params.set("pageSize", String(query.pageSize))
    if (query.somenteAtrasadas !== undefined && query.somenteAtrasadas) {
      params.set("somenteAtrasadas", "true")
    }
    const sufixo = params.toString() ? `?${params.toString()}` : ""
    const dados = await this.http.request<unknown>(
      "GET",
      `/vitrine/assinaturas${sufixo}`,
    )
    const resultado = vitrineAssinaturaAdminListaSchema.safeParse(dados)
    if (!resultado.success) {
      throw erroContrato("da lista de assinaturas", resultado.error.issues)
    }
    return resultado.data
  }

  /**
   * POST /vitrine/assinaturas/lancar-pagamento — PIX avulso recebido fora
   * do provedor. Mesma competência já lançada → 409 (mensagem da API cita a
   * origem do lançamento que ocupa o mês); corrida idempotente pela UNIQUE
   * `payment_id_mp`. O ator da auditoria é resolvido server-side.
   */
  async lancarPagamentoManual(
    input: VitrineLancamentoManualInput,
  ): Promise<VitrineLancamentoManualResposta> {
    const corpo = vitrineLancamentoManualInputSchema.parse(input)
    const dados = await this.http.request<unknown>(
      "POST",
      "/vitrine/assinaturas/lancar-pagamento",
      { body: corpo },
    )
    const resultado = vitrineLancamentoManualRespostaSchema.safeParse(dados)
    if (!resultado.success) {
      throw erroContrato("no lançamento manual", resultado.error.issues)
    }
    return resultado.data
  }

  /**
   * POST /vitrine/assinaturas/comprovantes — upload multipart do anexo
   * (campo `arquivo`). Retorna o asset anexável ao lançamento; o binário vai
   * para o storage canônico `asset/<id>/<arquivo>` (módulo de assets).
   */
  async enviarComprovante(arquivo: File | Blob): Promise<VitrineComprovanteAsset> {
    const form = new FormData()
    form.append("arquivo", arquivo)
    const dados = await this.http.request<unknown>(
      "POST",
      "/vitrine/assinaturas/comprovantes",
      { body: form },
    )
    const resultado = vitrineComprovanteAssetSchema.safeParse(dados)
    if (!resultado.success) {
      throw erroContrato("no upload do comprovante", resultado.error.issues)
    }
    return resultado.data
  }

  /** GET /vitrine/assinaturas/comprovantes/:assetId — preview admin. */
  async obterComprovante(assetId: number): Promise<VitrineComprovanteConteudo> {
    const dados = await this.http.request<unknown>(
      "GET",
      `/vitrine/assinaturas/comprovantes/${encodeURIComponent(String(assetId))}`,
    )
    const resultado = vitrineComprovanteConteudoSchema.safeParse(dados)
    if (!resultado.success) {
      throw erroContrato("no comprovante", resultado.error.issues)
    }
    return resultado.data
  }

  /** POST /vitrine/assinaturas/:pedidoId/cancelar — cancela renovações (R6/S7). */
  async cancelarAssinatura(
    pedidoId: number,
  ): Promise<VitrineAssinaturaCancelarResposta> {
    const dados = await this.http.request<unknown>(
      "POST",
      `/vitrine/assinaturas/${encodeURIComponent(String(pedidoId))}/cancelar`,
    )
    const resultado = vitrineAssinaturaCancelarRespostaSchema.safeParse(dados)
    if (!resultado.success) {
      throw erroContrato("no cancelamento da assinatura", resultado.error.issues)
    }
    return resultado.data
  }
}

export function createVitrineAssinaturasAdminClient(
  http: ApiHttpClient,
): VitrineAssinaturasAdminClient {
  return new VitrineAssinaturasAdminClient(http)
}
