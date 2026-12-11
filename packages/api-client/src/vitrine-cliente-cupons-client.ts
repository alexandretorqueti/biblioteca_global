/**
 * VitrineClienteCuponsClient (tarefa "Vitrine IA — Cupons de desconto com
 * redistribuição e resgate", subtarefa 4).
 *
 * Camada HTTP tipada da área do DONO de cupons (única camada HTTP — a UI não
 * fala fetch):
 *   GET  /api/vitrine/cliente/cupons               → listarMeusCupons
 *   GET  /api/vitrine/cliente/cupons/saldo         → obterSaldo (?cupomId=)
 *   GET  /api/vitrine/cliente/cupons/extrato       → listarExtrato (?cupomId=&page=&pageSize=&status=)
 *   GET  /api/vitrine/cliente/cupons/resgates      → listarResgates
 *   POST /api/vitrine/cliente/cupons/resgates      → solicitarResgate (JSON strict)
 *   PUT  /api/vitrine/cliente/cupons/:id/chave-pix → atualizarChavePix (JSON strict)
 *
 * Todas as rotas exigem o access token do projeto (`auth: "access"` —
 * JwtAuthGuard + ProjectScopeGuard no backend). Identidade JAMAIS sai do
 * cliente: não existe campo de usuário em corpo/query — o dono é o `sub` do
 * token, resolvido server-side. Corpo de PIX e de resgate são validados
 * contra os contratos strict do shared ANTES de sair (vazio/valor inválido
 * nunca viram requisição), e toda resposta atravessa o contrato Zod
 * correspondente: desvio de forma vira `ApiClientError` INVALID_RESPONSE —
 * a UI nunca recebe dado inventado.
 */
import {
  vitrineCupomExtratoSchema,
  vitrineCupomChavePixAtualizacaoSchema,
  vitrineCupomMinhaListaSchema,
  vitrineCupomMeuItemSchema,
  vitrineCupomResgateHistoricoSchema,
  vitrineCupomResgateItemSchema,
  vitrineCupomResgateSolicitacaoSchema,
  vitrineCupomSaldoSchema,
  type VitrineCupomExtrato,
  type VitrineCupomMinhaLista,
  type VitrineCupomMeuItem,
  type VitrineCupomResgateHistorico,
  type VitrineCupomResgateItem,
  type VitrineCupomResgateSolicitacao,
  type VitrineCupomSaldo,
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

/** `cupomId` de argumento precisa ser inteiro positivo — barrado antes de sair. */
function exigirCupomId(cupomId: number): void {
  if (!Number.isSafeInteger(cupomId) || cupomId < 1) {
    throw new ApiClientError(400, "INVALID_REQUEST", "cupomId deve ser um inteiro positivo")
  }
}

export interface VitrineClienteCuponsExtratoParams {
  cupomId?: number
  page?: number
  pageSize?: number
  status?: "ativo" | "cancelado"
}

export class VitrineClienteCuponsClient {
  constructor(private readonly http: ApiHttpClient) {}

  /** GET — meus cupons com usos/saldos derivados (nunca materializados). */
  async listarMeusCupons(): Promise<VitrineCupomMinhaLista> {
    const dados = await this.http.request<unknown>(
      "GET",
      "/vitrine/cliente/cupons",
      { auth: "access" },
    )
    return validar(vitrineCupomMinhaListaSchema, dados, "na lista de cupons do dono")
  }

  /** GET — saldo disponível/total/a vencer de um cupom do dono (404 se alheio). */
  async obterSaldo(cupomId: number): Promise<VitrineCupomSaldo> {
    exigirCupomId(cupomId)
    const dados = await this.http.request<unknown>(
      "GET",
      "/vitrine/cliente/cupons/saldo",
      { auth: "access", query: { cupomId } },
    )
    // Saldo derivado pelas fórmulas da st3 — o mesmo contrato strict que a
    // API responde; desvio de forma nunca vira dado inventado para a UI.
    return validar(vitrineCupomSaldoSchema, dados, "no saldo do cupom")
  }

  /** GET — extrato paginado dos lançamentos dos meus cupons. */
  async listarExtrato(
    params: VitrineClienteCuponsExtratoParams = {},
  ): Promise<VitrineCupomExtrato> {
    if (params.cupomId !== undefined) exigirCupomId(params.cupomId)
    const query: Record<string, string | number | boolean | undefined> = {}
    if (params.cupomId !== undefined) query.cupomId = params.cupomId
    if (params.page !== undefined) query.page = params.page
    if (params.pageSize !== undefined) query.pageSize = params.pageSize
    if (params.status !== undefined) query.status = params.status
    const dados = await this.http.request<unknown>(
      "GET",
      "/vitrine/cliente/cupons/extrato",
      { auth: "access", query },
    )
    return validar(vitrineCupomExtratoSchema, dados, "no extrato do cupom")
  }

  /**
   * GET — histórico de resgates do dono: valor, data, status, motivo quando
   * recusado e `comprovanteAssetId` apenas quando pago (download via
   * `GET /:slug/assets/:id` do módulo de assets).
   */
  async listarResgates(): Promise<VitrineCupomResgateHistorico> {
    const dados = await this.http.request<unknown>(
      "GET",
      "/vitrine/cliente/cupons/resgates",
      { auth: "access" },
    )
    return validar(vitrineCupomResgateHistoricoSchema, dados, "no histórico de resgates")
  }

  /**
   * PUT — atualiza/remove (`null`) a chave PIX de cupom do próprio dono.
   * Formato básico validado localmente pelo contrato strict do shared antes
   * de sair; 400 (formato) e 404 (cupom alheio) chegam como `ApiClientError`
   * com a mensagem canônica do servidor.
   */
  async atualizarChavePix(
    cupomId: number,
    chavePix: string | null,
  ): Promise<VitrineCupomMeuItem> {
    exigirCupomId(cupomId)
    const corpo = vitrineCupomChavePixAtualizacaoSchema.safeParse({ chavePix })
    if (!corpo.success) {
      throw new ApiClientError(
        400,
        "INVALID_REQUEST",
        "Chave PIX inválida",
        corpo.error.issues,
      )
    }
    const dados = await this.http.request<unknown>(
      "PUT",
      `/vitrine/cliente/cupons/${cupomId}/chave-pix`,
      { auth: "access", body: corpo.data },
    )
    return validar(vitrineCupomMeuItemSchema, dados, "na atualização da chave PIX")
  }

  /**
   * POST — solicita resgate (`{ cupomId, valorCentavos }`). O corpo é
   * validado localmente pelo contrato strict (inteiro > 0; nenhuma identidade
   * do dono existe no payload); o backend revalida e aplica a guarda
   * transacional — 400 (sem PIX/acima do saldo) e 404 (cupom alheio) chegam
   * como `ApiClientError` com a mensagem canônica.
   */
  async solicitarResgate(
    input: VitrineCupomResgateSolicitacao,
  ): Promise<VitrineCupomResgateItem> {
    const corpo = vitrineCupomResgateSolicitacaoSchema.safeParse(input)
    if (!corpo.success) {
      throw new ApiClientError(
        400,
        "INVALID_REQUEST",
        "Dados do resgate inválidos",
        corpo.error.issues,
      )
    }
    const dados = await this.http.request<unknown>(
      "POST",
      "/vitrine/cliente/cupons/resgates",
      { auth: "access", body: corpo.data },
    )
    return validar(vitrineCupomResgateItemSchema, dados, "na solicitação de resgate")
  }
}

/** Fábrica padrão do módulo (mesma forma dos irmãos de cliente). */
export function createVitrineClienteCuponsClient(
  http: ApiHttpClient,
): VitrineClienteCuponsClient {
  return new VitrineClienteCuponsClient(http)
}
