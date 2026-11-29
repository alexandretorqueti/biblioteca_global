/**
 * PlanosProdutoAdminClient (tarefa pricing-ssot, R3 — subtarefa 3).
 *
 * Camada HTTP tipada da superfície admin do pricing: CRUD de
 * `core.planos_produto` (`/api/vitrine/planos-produto*`) e do vínculo
 * lógico das `planos` da vitrine (`/api/vitrine/planos*`). Todas as rotas
 * exigem o access token do projeto (`auth: "access"` — default do
 * ApiHttpClient); a tela nunca faz fetch cru: requisição e resposta atravessam os
 * contratos Zod de `@biblioteca-global/shared` (`plan-produto`) — desvio de
 * forma vira `ApiClientError` explícito, nunca dado inventado.
 *
 * `projetoId` jamais sai do cliente (regra do http.ts): o escopo vem do
 * token; a API ainda revalida (ProjectScopeGuard + projeto da vitrine).
 */
import {
  atualizarVinculoPlanoInputSchema,
  atualizarVinculoRespostaSchema,
  criarPlanoProdutoInputSchema,
  planoProdutoEscritaRespostaSchema,
  planoProdutoListaSchema,
  planoVitrineAdminListaSchema,
  type AtualizarPlanoProdutoInput,
  type AtualizarVinculoPlanoInput,
  type AtualizarVinculoResposta,
  type CriarPlanoProdutoInput,
  type PlanoProduto,
  type PlanoProdutoEscritaResposta,
  type PlanoVitrineAdmin,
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

export class PlanosProdutoAdminClient {
  constructor(private readonly http: ApiHttpClient) {}

  /** GET /vitrine/planos-produto — todos os planos internos (ativos+inativos). */
  async listarPlanosProduto(): Promise<PlanoProduto[]> {
    const dados = await this.http.request<unknown>("GET", "/vitrine/planos-produto")
    const resultado = planoProdutoListaSchema.safeParse(dados)
    if (!resultado.success) {
      throw erroContrato("da lista de planos internos", resultado.error.issues)
    }
    return resultado.data
  }

  /** POST /vitrine/planos-produto — cria (slug duplicado ⇒ ApiClientError 409). */
  async criarPlanoProduto(input: CriarPlanoProdutoInput): Promise<PlanoProdutoEscritaResposta> {
    const corpo = criarPlanoProdutoInputSchema.parse(input)
    const dados = await this.http.request<unknown>("POST", "/vitrine/planos-produto", {
      body: corpo,
    })
    const resultado = planoProdutoEscritaRespostaSchema.safeParse(dados)
    if (!resultado.success) {
      throw erroContrato("na criação do plano interno", resultado.error.issues)
    }
    return resultado.data
  }

  /** PUT /vitrine/planos-produto/:id — atualização parcial de campos. */
  async atualizarPlanoProduto(
    id: number,
    input: AtualizarPlanoProdutoInput,
  ): Promise<PlanoProdutoEscritaResposta> {
    const dados = await this.http.request<unknown>(
      "PUT",
      `/vitrine/planos-produto/${encodeURIComponent(String(id))}`,
      { body: input },
    )
    const resultado = planoProdutoEscritaRespostaSchema.safeParse(dados)
    if (!resultado.success) {
      throw erroContrato("na atualização do plano interno", resultado.error.issues)
    }
    return resultado.data
  }

  /** DELETE /vitrine/planos-produto/:id — guardas de referência na API. */
  async removerPlanoProduto(id: number): Promise<{ ok: true; slug: string }> {
    const dados = await this.http.request<unknown>(
      "DELETE",
      `/vitrine/planos-produto/${encodeURIComponent(String(id))}`,
    )
    if (dados === null || typeof dados !== "object" || (dados as { ok?: unknown }).ok !== true) {
      throw erroContrato("na remoção do plano interno", [{ message: "resposta sem ok=true" }])
    }
    return dados as { ok: true; slug: string }
  }

  /** GET /vitrine/planos — planos da vitrine com o vínculo atual. */
  async listarPlanosVitrine(): Promise<PlanoVitrineAdmin[]> {
    const dados = await this.http.request<unknown>("GET", "/vitrine/planos")
    const resultado = planoVitrineAdminListaSchema.safeParse(dados)
    if (!resultado.success) {
      throw erroContrato("da lista de planos da vitrine", resultado.error.issues)
    }
    return resultado.data
  }

  /**
   * PUT /vitrine/planos/:id/vinculo — SET/UNSET do `planoProdutoSlug`
   * (null desvincula; o preço do card segue `core.planos_produto` — R2).
   */
  async atualizarVinculoPlano(
    planoId: number,
    input: AtualizarVinculoPlanoInput,
  ): Promise<AtualizarVinculoResposta> {
    const corpo = atualizarVinculoPlanoInputSchema.parse(input)
    const dados = await this.http.request<unknown>(
      "PUT",
      `/vitrine/planos/${encodeURIComponent(String(planoId))}/vinculo`,
      { body: corpo },
    )
    const resultado = atualizarVinculoRespostaSchema.safeParse(dados)
    if (!resultado.success) {
      throw erroContrato("na atualização do vínculo", resultado.error.issues)
    }
    return resultado.data
  }
}

export function createPlanosProdutoAdminClient(http: ApiHttpClient): PlanosProdutoAdminClient {
  return new PlanosProdutoAdminClient(http)
}
