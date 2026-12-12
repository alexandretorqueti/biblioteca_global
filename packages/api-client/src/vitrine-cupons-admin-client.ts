/**
 * VitrineCuponsAdminClient (tarefa "Vitrine IA — Cupons de desconto com
 * redistribuição e resgate", subtarefa 5 — C7).
 *
 * Camada HTTP tipada da administração de resgates de cupons (única camada
 * HTTP — a UI não fala fetch):
 *   GET  /api/vitrine/admin/cupons/resgates            → listarFilaResgates (?status=&page=&pageSize=)
 *   POST /api/vitrine/admin/cupons/resgates/aprovar    → aprovarResgate (JSON strict)
 *   POST /api/vitrine/admin/cupons/resgates/recusar    → recusarResgate (JSON strict, motivo obrigatório)
 *   POST /api/vitrine/admin/cupons/resgates/marcar-pago→ marcarResgatePago (JSON strict, comprovante obrigatório)
 *   GET  /api/vitrine/admin/cupons/:id/usos            → listarUsos (?page=&pageSize=) — inclui statusPedido (join)
 *
 * Todas as rotas exigem o access token do projeto (`auth: "access"` —
 * JwtAuthGuard + ProjectScopeGuard + RolesGuard no backend; transições são
 * somente-admin). Identidade JAMAIS sai do cliente: o operador é o `sub` do
 * token, resolvido server-side — os corpos strict não têm campo de usuário.
 * Corpos validados contra os contratos do shared ANTES de sair; toda
 * resposta atravessa o contrato Zod correspondente: desvio de forma vira
 * `ApiClientError` INVALID_RESPONSE — a UI nunca recebe dado inventado.
 *
 * O CRUD de cupons (criar/editar/listar com contadores/saldos derivados
 * readOnly) usa o cliente genérico de resources (`cupons`) — não mora aqui.
 */
import {
  vitrineCupomEstornoRespostaSchema,
  vitrineCupomResgateAprovacaoSchema,
  vitrineCupomResgateFilaSchema,
  vitrineCupomResgateItemSchema,
  vitrineCupomResgatePagamentoSchema,
  vitrineCupomResgateRecusaSchema,
  vitrineCupomResgateStatusSchema,
  vitrineCupomUsoListaSchema,
  type VitrineCupomEstornoResposta,
  type VitrineCupomResgateFila,
  type VitrineCupomResgateItem,
  type VitrineCupomResgateStatus,
  type VitrineCupomUsoLista,
} from "@biblioteca-global/shared"
import { ApiClientError } from "./errors"
import type { ApiHttpClient } from "./http"

/** Resposta fora do contrato vira erro explícito — nunca dado inventado. */
function validar<T>(
  schema: { safeParse: (dados: unknown) => { success: boolean; data?: T; error?: unknown } },
  dados: unknown,
  contexto: string,
): T {
  const resultado = schema.safeParse(dados)
  if (!resultado.success || resultado.data === undefined) {
    throw new ApiClientError(
      500,
      "INVALID_RESPONSE",
      `Resposta inválida ${contexto}`,
      (resultado as { error?: unknown }).error,
    )
  }
  return resultado.data
}

/** `id` de argumento precisa ser inteiro positivo — barrado antes de sair. */
function exigirId(id: number, nome: string): void {
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new ApiClientError(400, "INVALID_REQUEST", `${nome} deve ser um inteiro positivo`)
  }
}

export interface VitrineCuponsAdminFilaParams {
  status?: VitrineCupomResgateStatus
  page?: number
  pageSize?: number
}

export interface VitrineCuponsAdminUsosParams {
  page?: number
  pageSize?: number
}

export class VitrineCuponsAdminClient {
  constructor(private readonly http: ApiHttpClient) {}

  /** GET — fila de resgates de todos os cupons (filtro opcional por status). */
  async listarFilaResgates(
    params: VitrineCuponsAdminFilaParams = {},
  ): Promise<VitrineCupomResgateFila> {
    const query: Record<string, string | number | boolean | undefined> = {}
    if (params.status !== undefined) {
      const status = vitrineCupomResgateStatusSchema.safeParse(params.status)
      if (!status.success) {
        throw new ApiClientError(
          400,
          "INVALID_REQUEST",
          "status inválido: use pendente, aprovado, pago ou recusado",
          status.error.issues,
        )
      }
      query.status = status.data
    }
    if (params.page !== undefined) query.page = params.page
    if (params.pageSize !== undefined) query.pageSize = params.pageSize
    const dados = await this.http.request<unknown>(
      "GET",
      "/vitrine/admin/cupons/resgates",
      { auth: "access", query },
    )
    return validar(vitrineCupomResgateFilaSchema, dados, "na fila de resgates")
  }

  /**
   * POST — aprova resgate pendente (PIX ainda será feito manualmente).
   * 409 (estado inválido/saldo insuficiente) chega como `ApiClientError`
   * com a mensagem canônica do servidor.
   */
  async aprovarResgate(resgateId: number): Promise<VitrineCupomResgateItem> {
    exigirId(resgateId, "resgateId")
    const corpo = vitrineCupomResgateAprovacaoSchema.safeParse({ resgateId })
    if (!corpo.success) {
      throw new ApiClientError(400, "INVALID_REQUEST", "Dados da aprovação inválidos", corpo.error.issues)
    }
    const dados = await this.http.request<unknown>(
      "POST",
      "/vitrine/admin/cupons/resgates/aprovar",
      { auth: "access", body: corpo.data },
    )
    return validar(vitrineCupomResgateItemSchema, dados, "na aprovação do resgate")
  }

  /** POST — recusa resgate pendente com motivo obrigatório (visível ao dono). */
  async recusarResgate(input: {
    resgateId: number
    motivo: string
  }): Promise<VitrineCupomResgateItem> {
    const corpo = vitrineCupomResgateRecusaSchema.safeParse(input)
    if (!corpo.success) {
      throw new ApiClientError(400, "INVALID_REQUEST", "Dados da recusa inválidos", corpo.error.issues)
    }
    const dados = await this.http.request<unknown>(
      "POST",
      "/vitrine/admin/cupons/resgates/recusar",
      { auth: "access", body: corpo.data },
    )
    return validar(vitrineCupomResgateItemSchema, dados, "na recusa do resgate")
  }

  /**
   * POST — marca resgate aprovado como pago anexando o comprovante do PIX
   * manual (asset criado pela rota de upload do módulo de assets; download
   * via `GET /:slug/assets/:id`). Asset inexistente ⇒ 400 do servidor.
   */
  async marcarResgatePago(input: {
    resgateId: number
    assetComprovanteId: number
  }): Promise<VitrineCupomResgateItem> {
    const corpo = vitrineCupomResgatePagamentoSchema.safeParse(input)
    if (!corpo.success) {
      throw new ApiClientError(400, "INVALID_REQUEST", "Dados do pagamento inválidos", corpo.error.issues)
    }
    const dados = await this.http.request<unknown>(
      "POST",
      "/vitrine/admin/cupons/resgates/marcar-pago",
      { auth: "access", body: corpo.data },
    )
    return validar(vitrineCupomResgateItemSchema, dados, "no pagamento do resgate")
  }

  /** GET — usos do cupom (snapshot de regras congelado + pedidoId + statusPedido), paginado. */
  async listarUsos(
    cupomId: number,
    params: VitrineCuponsAdminUsosParams = {},
  ): Promise<VitrineCupomUsoLista> {
    exigirId(cupomId, "cupomId")
    const query: Record<string, string | number | boolean | undefined> = {}
    if (params.page !== undefined) query.page = params.page
    if (params.pageSize !== undefined) query.pageSize = params.pageSize
    const dados = await this.http.request<unknown>(
      "GET",
      `/vitrine/admin/cupons/${cupomId}/usos`,
      { auth: "access", query },
    )
    return validar(vitrineCupomUsoListaSchema, dados, "na lista de usos do cupom")
  }

  /**
   * POST — estorno administrativo da venda (tarefa 1269/S3/S5):
   * `POST /vitrine/admin/pedidos/:id/estorno` — cancela os créditos de
   * cupom da venda (idempotente; resgate já pago não é revertido
   * automaticamente). Rota `Roles('admin')` no backend — o front espelha
   * a guarda; identidade nunca sai do cliente (operador = `sub` do token).
   * Resposta validada por `vitrineCupomEstornoRespostaSchema`.
   */
  async estornarPedido(
    pedidoId: number,
    corpo: { motivo?: string } = {},
  ): Promise<VitrineCupomEstornoResposta> {
    exigirId(pedidoId, "pedidoId")
    const dados = await this.http.request<unknown>(
      "POST",
      `/vitrine/admin/pedidos/${encodeURIComponent(String(pedidoId))}/estorno`,
      { auth: "access", body: corpo },
    )
    return validar(vitrineCupomEstornoRespostaSchema, dados, "no estorno do pedido")
  }
}

/** Fábrica padrão do módulo (mesma forma dos irmãos de cliente). */
export function createVitrineCuponsAdminClient(
  http: ApiHttpClient,
): VitrineCuponsAdminClient {
  return new VitrineCuponsAdminClient(http)
}
