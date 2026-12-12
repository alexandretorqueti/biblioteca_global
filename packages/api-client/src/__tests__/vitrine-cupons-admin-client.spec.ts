/**
 * VitrineCuponsAdminClient (tarefa 1269/S5 — C7).
 *
 * Prova o contrato de transporte da fila admin de resgates
 * (`/vitrine/admin/cupons[...]`, todas `auth: "access"`):
 * - rota/método/query corretos por método;
 * - corpos validados LOCALMENTE contra o contrato strict do shared ANTES
 *   de sair (id inválido, motivo curto/longo, campo forjado de identidade
 *   nunca viram requisição);
 * - resposta fora do contrato zod vira `ApiClientError` INVALID_RESPONSE —
 *   a UI nunca recebe dado inventado;
 * - nenhum método aceita identidade do operador — é o token, server-side.
 */
import { describe, expect, it, vi } from "vitest"
import { ApiClientError } from "../errors"
import { VitrineCuponsAdminClient } from "../vitrine-cupons-admin-client"

const RESGATE_ITEM = {
  resgateId: 800,
  cupomId: 7,
  codigoCupom: "PROMO10",
  valorCentavos: 4000,
  status: "pendente",
  solicitadoEm: "2026-12-11T12:00:00.000Z",
  atualizadoEm: "2026-12-11T12:00:00.000Z",
  aprovadoPor: null,
  comprovanteAssetId: null,
  motivoRecusa: null,
}

const FILA = { itens: [RESGATE_ITEM], total: 1, page: 1, pageSize: 20 }

const USO_ITEM = {
  usoId: 900,
  cupomId: 7,
  pedidoId: 42,
  valorDescontadoCentavos: 15000,
  snapshotRegras: {
    codigo: "PROMO10",
    descontoSetupPct: 100,
    descontoMensalidadePct: 50,
    duracaoMeses: 6,
    redistributionSetupTipo: "percentual",
    redistributionSetupValor: 50,
    redistributionMensalidadePct: 50,
    redistributionMeses: 12,
    validade: null,
    maxUsos: null,
    capturadoEm: "2026-12-01T12:00:00.000Z",
  },
  criadoEm: "2026-12-10T12:00:00.000Z",
  statusPedido: "entregue",
}

const USOS = { itens: [USO_ITEM], total: 1, page: 1, pageSize: 20 }

function clienteCom(request: ReturnType<typeof vi.fn>) {
  return new VitrineCuponsAdminClient({ request } as never)
}

describe("VitrineCuponsAdminClient.listarFilaResgates", () => {
  it("GET /vitrine/admin/cupons/resgates com auth access e query opcional", async () => {
    const request = vi.fn(async () => FILA)
    const fila = await clienteCom(request).listarFilaResgates({
      status: "pendente",
      page: 2,
      pageSize: 10,
    })
    expect(request).toHaveBeenCalledWith("GET", "/vitrine/admin/cupons/resgates", {
      auth: "access",
      query: { status: "pendente", page: 2, pageSize: 10 },
    })
    expect(fila.itens[0]?.resgateId).toBe(800)
  })

  it("sem params ⇒ query vazia; resposta fora do contrato ⇒ INVALID_RESPONSE", async () => {
    const request = vi.fn(async () => FILA)
    await clienteCom(request).listarFilaResgates()
    expect(request).toHaveBeenCalledWith("GET", "/vitrine/admin/cupons/resgates", {
      auth: "access",
      query: {},
    })
    const ruim = clienteCom(vi.fn(async () => ({ itens: [{ resgateId: "oitocentos" }] })))
    await expect(ruim.listarFilaResgates()).rejects.toMatchObject({ code: "INVALID_RESPONSE" })
  })

  it("status inválido ⇒ 400 local ANTES da requisição", async () => {
    const request = vi.fn()
    await expect(
      clienteCom(request).listarFilaResgates({ status: "cancelado" as never }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" })
    expect(request).not.toHaveBeenCalled()
  })
})

describe("VitrineCuponsAdminClient — transições", () => {
  it("aprovarResgate: POST strict {resgateId}, resposta validada", async () => {
    const request = vi.fn(async () => ({ ...RESGATE_ITEM, status: "aprovado", aprovadoPor: 1 }))
    const item = await clienteCom(request).aprovarResgate(800)
    expect(request).toHaveBeenCalledWith("POST", "/vitrine/admin/cupons/resgates/aprovar", {
      auth: "access",
      body: { resgateId: 800 },
    })
    expect(item.status).toBe("aprovado")
  })

  it.each([0, -1, 1.5, "800"])("aprovarResgate com id inválido (%s) ⇒ 400 local", async (id) => {
    const request = vi.fn()
    await expect(clienteCom(request).aprovarResgate(id as never)).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    })
    expect(request).not.toHaveBeenCalled()
  })

  it("recusarResgate: motivo obrigatório validado localmente (3–255)", async () => {
    const request = vi.fn(async () => ({ ...RESGATE_ITEM, status: "recusado", motivoRecusa: "chave inválida" }))
    const item = await clienteCom(request).recusarResgate({ resgateId: 800, motivo: "chave inválida" })
    expect(request).toHaveBeenCalledWith("POST", "/vitrine/admin/cupons/resgates/recusar", {
      auth: "access",
      body: { resgateId: 800, motivo: "chave inválida" },
    })
    expect(item.motivoRecusa).toBe("chave inválida")
    const semHttp = vi.fn()
    await expect(
      clienteCom(semHttp).recusarResgate({ resgateId: 800, motivo: "ab" }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" })
    await expect(
      clienteCom(semHttp).recusarResgate({ resgateId: 800, motivo: "x".repeat(256) }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" })
    expect(semHttp).not.toHaveBeenCalled()
  })

  it("marcarResgatePago: comprovante obrigatório; identidade forjada nunca sai", async () => {
    const request = vi.fn(async () => ({ ...RESGATE_ITEM, status: "pago", comprovanteAssetId: 300 }))
    await clienteCom(request).marcarResgatePago({ resgateId: 800, assetComprovanteId: 300 })
    expect(request).toHaveBeenCalledWith("POST", "/vitrine/admin/cupons/resgates/marcar-pago", {
      auth: "access",
      body: { resgateId: 800, assetComprovanteId: 300 },
    })
    const semHttp = vi.fn()
    await expect(
      clienteCom(semHttp).marcarResgatePago({ resgateId: 800, assetComprovanteId: 0 }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" })
    await expect(
      clienteCom(semHttp).marcarResgatePago({
        resgateId: 800,
        assetComprovanteId: 300,
        operadorId: 9,
      } as never),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" })
    expect(semHttp).not.toHaveBeenCalled()
  })

  it("erro do servidor (409 saldo insuficiente) propaga como ApiClientError canônico", async () => {
    const erro = new ApiClientError(409, "CONFLICT", "Saldo disponível insuficiente")
    const request = vi.fn(async () => {
      throw erro
    })
    await expect(clienteCom(request).aprovarResgate(800)).rejects.toBe(erro)
  })
})

describe("VitrineCuponsAdminClient.listarUsos", () => {
  it("GET /vitrine/admin/cupons/:id/usos com paginação; contrato strict", async () => {
    const request = vi.fn(async () => USOS)
    const lista = await clienteCom(request).listarUsos(7, { page: 2, pageSize: 5 })
    expect(request).toHaveBeenCalledWith("GET", "/vitrine/admin/cupons/7/usos", {
      auth: "access",
      query: { page: 2, pageSize: 5 },
    })
    expect(lista.itens[0]?.snapshotRegras.codigo).toBe("PROMO10")
    expect(lista.itens[0]?.statusPedido).toBe("entregue")
  })

  it("cupomId inválido ⇒ 400 local; resposta fora do contrato ⇒ INVALID_RESPONSE", async () => {
    const request = vi.fn()
    await expect(clienteCom(request).listarUsos(0)).rejects.toMatchObject({ code: "INVALID_REQUEST" })
    expect(request).not.toHaveBeenCalled()
    const ruim = clienteCom(vi.fn(async () => ({ itens: [{ usoId: 900 }], total: 1, page: 1, pageSize: 20 })))
    await expect(ruim.listarUsos(7)).rejects.toMatchObject({ code: "INVALID_RESPONSE" })
  })
})
