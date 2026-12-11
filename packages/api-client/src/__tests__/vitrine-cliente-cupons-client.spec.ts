/**
 * VitrineClienteCuponsClient (tarefa 1269/S4).
 *
 * Prova o contrato de transporte da área do dono de cupons
 * (`/vitrine/cliente/cupons[...]`, todas `auth: "access"`):
 * - rota/método/query corretos por método;
 * - corpo de PIX e de resgate validados LOCALMENTE contra o contrato strict
 *   do shared ANTES de sair (formato inválido, valor ≤ 0, float, string e
 *   campo forjado de identidade nunca viram requisição);
 * - resposta fora do contrato zod vira `ApiClientError` INVALID_RESPONSE —
 *   a UI nunca recebe dado inventado;
 * - nenhum método aceita `usuarioId`/`donoUsuarioId` — a identidade é o
 *   token, resolvido server-side pelo backend.
 */
import { describe, expect, it, vi } from "vitest"
import { ApiClientError } from "../errors"
import { VitrineClienteCuponsClient } from "../vitrine-cliente-cupons-client"

const MEU_ITEM = {
  cupomId: 7,
  codigo: "PROMO10",
  status: "ativo",
  descontoSetupPct: 100,
  descontoMensalidadePct: 50,
  duracaoMeses: 6,
  redistributionSetupTipo: "percentual",
  redistributionSetupValor: 50,
  redistributionMensalidadePct: 50,
  redistributionMeses: 12,
  chavePix: null,
  validade: null,
  maxUsos: 100,
  usosCount: 4,
  saldoDisponivelCentavos: 7000,
  saldoTotalCentavos: 12000,
  criadoEm: "2026-12-01T12:00:00.000Z",
}

const SALDO = {
  cupomId: 7,
  codigoCupom: "PROMO10",
  saldoTotalCentavos: 12000,
  saldoDisponivelCentavos: 8000,
  saldoAVencerCentavos: 4000,
  resgatesPendentesCentavos: 2000,
  proximaLiberacaoEm: "2026-12-21T12:00:00.000Z",
  chavePix: "dono@exemplo.test",
}

const EXTRATO_ITEM = {
  creditoId: 500,
  cupomId: 7,
  codigoCupom: "PROMO10",
  pedidoId: 42,
  tipo: "setup",
  mesReferencia: null,
  valorCentavos: 10000,
  origem: "venda",
  status: "ativo",
  criadoEm: "2026-12-09T12:00:00.000Z",
  liberadoEm: "2026-12-10T12:00:00.000Z",
  motivoCancelamento: null,
}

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

function clienteCom(request: ReturnType<typeof vi.fn>) {
  return new VitrineClienteCuponsClient({ request } as never)
}

describe("VitrineClienteCuponsClient.listarMeusCupons", () => {
  it("usa GET /vitrine/cliente/cupons com token de acesso", async () => {
    const resposta = { itens: [MEU_ITEM], total: 1 }
    const request = vi.fn().mockResolvedValue(resposta)
    await expect(clienteCom(request).listarMeusCupons()).resolves.toEqual(resposta)
    expect(request).toHaveBeenCalledWith("GET", "/vitrine/cliente/cupons", {
      auth: "access",
    })
  })

  it("resposta fora do contrato vira INVALID_RESPONSE (nunca dado inventado)", async () => {
    const request = vi.fn().mockResolvedValue({ itens: [{ cupomId: 7 }], total: 1 })
    await expect(clienteCom(request).listarMeusCupons()).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })
})

describe("VitrineClienteCuponsClient.obterSaldo", () => {
  it("GET /vitrine/cliente/cupons/saldo com query cupomId", async () => {
    const request = vi.fn().mockResolvedValue(SALDO)
    await expect(clienteCom(request).obterSaldo(7)).resolves.toMatchObject({
      saldoDisponivelCentavos: 8000,
    })
    expect(request).toHaveBeenCalledWith("GET", "/vitrine/cliente/cupons/saldo", {
      auth: "access",
      query: { cupomId: 7 },
    })
  })

  it("cupomId inválido é barrado ANTES de sair (nenhuma requisição)", async () => {
    for (const id of [0, -3, 1.5, Number.NaN]) {
      const request = vi.fn()
      await expect(clienteCom(request).obterSaldo(id)).rejects.toBeInstanceOf(ApiClientError)
      expect(request).not.toHaveBeenCalled()
    }
  })

  it("shape de saldo incompleto vira INVALID_RESPONSE", async () => {
    const request = vi.fn().mockResolvedValue({ cupomId: 7 })
    await expect(clienteCom(request).obterSaldo(7)).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })
})

describe("VitrineClienteCuponsClient.listarExtrato", () => {
  it("mapeia apenas os parâmetros informados na query", async () => {
    const resposta = { itens: [EXTRATO_ITEM], total: 1, page: 2, pageSize: 10 }
    const request = vi.fn().mockResolvedValue(resposta)
    await expect(
      clienteCom(request).listarExtrato({ cupomId: 7, page: 2, status: "ativo" }),
    ).resolves.toEqual(resposta)
    expect(request).toHaveBeenCalledWith("GET", "/vitrine/cliente/cupons/extrato", {
      auth: "access",
      query: { cupomId: 7, page: 2, status: "ativo" },
    })
  })

  it("sem parâmetros não monta query vazia fantasma", async () => {
    const request = vi.fn().mockResolvedValue({ itens: [], total: 0, page: 1, pageSize: 20 })
    await clienteCom(request).listarExtrato()
    expect(request).toHaveBeenCalledWith("GET", "/vitrine/cliente/cupons/extrato", {
      auth: "access",
      query: {},
    })
  })

  it("resposta com chave extra no item viola o contrato strict local", async () => {
    const request = vi
      .fn()
      .mockResolvedValue({ itens: [{ ...EXTRATO_ITEM, segredo: 1 }], total: 1, page: 1, pageSize: 20 })
    await expect(clienteCom(request).listarExtrato()).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })
})

describe("VitrineClienteCuponsClient.listarResgates", () => {
  it("GET /vitrine/cliente/cupons/resgates valida o container histórico", async () => {
    const resposta = { itens: [RESGATE_ITEM], total: 1 }
    const request = vi.fn().mockResolvedValue(resposta)
    await expect(clienteCom(request).listarResgates()).resolves.toEqual(resposta)
    expect(request).toHaveBeenCalledWith("GET", "/vitrine/cliente/cupons/resgates", {
      auth: "access",
    })
  })
})

describe("VitrineClienteCuponsClient.atualizarChavePix", () => {
  it("PUT /vitrine/cliente/cupons/:id/chave-pix com corpo { chavePix }", async () => {
    const request = vi.fn().mockResolvedValue({ ...MEU_ITEM, chavePix: "dono@exemplo.test" })
    const res = await clienteCom(request).atualizarChavePix(7, "dono@exemplo.test")
    expect(res.chavePix).toBe("dono@exemplo.test")
    expect(request).toHaveBeenCalledWith(
      "PUT",
      "/vitrine/cliente/cupons/7/chave-pix",
      { auth: "access", body: { chavePix: "dono@exemplo.test" } },
    )
  })

  it("`null` é permitido (remove a chave)", async () => {
    const request = vi.fn().mockResolvedValue(MEU_ITEM)
    await clienteCom(request).atualizarChavePix(7, null)
    expect(request).toHaveBeenCalledWith(
      "PUT",
      "/vitrine/cliente/cupons/7/chave-pix",
      { auth: "access", body: { chavePix: null } },
    )
  })

  it("formato inválido de PIX é barrado localmente (nenhuma requisição)", async () => {
    const request = vi.fn()
    await expect(clienteCom(request).atualizarChavePix(7, "chave errada!!")).rejects.toMatchObject({
      status: 400,
      code: "INVALID_REQUEST",
    })
    expect(request).not.toHaveBeenCalled()
  })
})

describe("VitrineClienteCuponsClient.solicitarResgate", () => {
  it("POST /vitrine/cliente/cupons/resgates com corpo strict validado", async () => {
    const request = vi.fn().mockResolvedValue(RESGATE_ITEM)
    await expect(
      clienteCom(request).solicitarResgate({ cupomId: 7, valorCentavos: 4000 }),
    ).resolves.toMatchObject({ status: "pendente", resgateId: 800 })
    expect(request).toHaveBeenCalledWith("POST", "/vitrine/cliente/cupons/resgates", {
      auth: "access",
      body: { cupomId: 7, valorCentavos: 4000 },
    })
  })

  it("campo forjado de identidade no corpo NUNCA sai (strict local)", async () => {
    const request = vi.fn()
    await expect(
      clienteCom(request).solicitarResgate({
        cupomId: 7,
        valorCentavos: 1000,
        donoUsuarioId: 999,
      } as never),
    ).rejects.toBeInstanceOf(ApiClientError)
    expect(request).not.toHaveBeenCalled()
  })

  it("valor ≤ 0, float ou string são barrados antes do transporte", async () => {
    for (const valor of [0, -100, 1500.5, "1000"]) {
      const request = vi.fn()
      await expect(
        clienteCom(request).solicitarResgate({ cupomId: 7, valorCentavos: valor as never }),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" })
      expect(request).not.toHaveBeenCalled()
    }
  })

  it("servidor 400 (sem PIX/acima do saldo) chega como ApiClientError canônico", async () => {
    const request = vi.fn().mockRejectedValue(
      new ApiClientError(400, "BAD_REQUEST", "Valor do resgate excede o saldo disponível (2000 centavos)"),
    )
    await expect(
      clienteCom(request).solicitarResgate({ cupomId: 7, valorCentavos: 3000 }),
    ).rejects.toMatchObject({ status: 400 })
  })
})
