/**
 * Contratos de cupons de desconto da vitrine (tarefa 1269, subtarefa 1).
 *
 * Fixa a forma exigida pela subtarefa: TODOS os objetos `.strict()` (chave
 * extra reprovada), percentuais inteiros 0–100, duração 1–12,
 * redistribution_meses ≥1 SEM teto, código normalizado maiúsculo, chave PIX
 * com formato básico (e-mail/CPF/CNPJ/telefone/EVP/UUID), motivo de
 * validação enumerado (valido|invalido|inativo|expirado|esgotado|auto_cupom),
 * plano de preços mês 1..N contínuo (C4), par obrigatório tipo+valor na
 * edição da redistribuição, recusa com motivo obrigatório e pagamento com
 * assetComprovanteId obrigatório.
 */
import { describe, expect, it } from "vitest"
import {
  isValidChavePix,
  normalizarCodigoCupom,
  vitrineCupomChavePixAtualizacaoSchema,
  vitrineCupomResgateHistoricoSchema,
  vitrineCupomCodigoSchema,
  vitrineCupomCriacaoSchema,
  vitrineCupomEdicaoSchema,
  vitrineCupomExtratoItemSchema,
  vitrineCupomExtratoSchema,
  vitrineCupomMeuItemSchema,
  vitrineCupomMinhaListaSchema,
  vitrineCupomMotivoValidacaoSchema,
  vitrineCupomPlanoPrecosSchema,
  vitrineCupomResgateAprovacaoSchema,
  vitrineCupomResgateFilaSchema,
  vitrineCupomResgateItemSchema,
  vitrineCupomResgatePagamentoSchema,
  vitrineCupomResgateRecusaSchema,
  vitrineCupomResgateSolicitacaoSchema,
  vitrineCupomSaldoSchema,
  vitrineCupomSnapshotRegrasSchema,
  vitrineCupomValidacaoInputSchema,
  vitrineCupomValidacaoRespostaSchema,
} from "../index"

const CRIACAO_VALIDA = {
  codigo: "BARBEIRO20",
  donoUsuarioId: 42,
  descontoSetupPct: 50,
  descontoMensalidadePct: 20,
  duracaoMeses: 6,
  redistributionSetupTipo: "percentual" as const,
  redistributionSetupValor: 10,
  redistributionMensalidadePct: 15,
  redistributionMeses: 12,
  chavePix: "dono@example.com",
  validade: "2026-12-31T23:59:59-03:00",
  maxUsos: 100,
  status: "ativo" as const,
}

describe("normalizarCodigoCupom / vitrineCupomCodigoSchema", () => {
  it("normaliza trim + uppercase", () => {
    expect(normalizarCodigoCupom("  barbeiro20 ")).toBe("BARBEIRO20")
    expect(vitrineCupomCodigoSchema.parse(" barbeiro-20_a ")).toBe(
      "BARBEIRO-20_A",
    )
  })

  it("rejeita código com caracteres inválidos, curto ou iniciando por símbolo", () => {
    expect(() => vitrineCupomCodigoSchema.parse("ab")).toThrow()
    expect(() => vitrineCupomCodigoSchema.parse("CUPOM 20")).toThrow()
    expect(() => vitrineCupomCodigoSchema.parse("-CUPOM20")).toThrow()
    expect(() => vitrineCupomCodigoSchema.parse("çupom")).toThrow()
    expect(() => vitrineCupomCodigoSchema.parse("")).toThrow()
  })

  it("rejeita código acima de 64 caracteres", () => {
    expect(() => vitrineCupomCodigoSchema.parse("A".repeat(65))).toThrow()
    expect(vitrineCupomCodigoSchema.parse("A".repeat(64))).toBe("A".repeat(64))
  })
})

describe("isValidChavePix", () => {
  it.each([
    "dono@example.com",
    "12345678901", // CPF sem máscara
    "12345678901234", // CNPJ sem máscara
    "+5511998877665", // telefone E.164
    "br.gov.bcb.pix", // EVP sem complemento
    "br.gov.bcb.pix/01d22a9c-6e59-4f96-8b1c-2e1a6d0a1b2c", // EVP com etiqueta
    "01d22a9c-6e59-4f96-8b1c-2e1a6d0a1b2c", // UUID aleatória
  ])("aceita formato válido: %s", (chave) => {
    expect(isValidChavePix(chave)).toBe(true)
  })

  it.each([
    "",
    "   ",
    "12345",
    "1234567890", // CPF truncado
    "123.456.789-01", // CPF com máscara não é a forma canônica
    "email@dominio", // sem TLD
    "5511998877665", // telefone sem '+'
    "+0123456789", // E.164 não pode começar com 0
    "br.gov.bcb.pix/", // EVP exige etiqueta após a barra
    "https://pix.example.com/x",
    "chave-aleatoria-invalida",
  ])("rejeita formato inválido: %j", (chave) => {
    expect(isValidChavePix(chave)).toBe(false)
  })

  it("rejeita chave acima de 200 caracteres", () => {
    expect(isValidChavePix(`br.gov.bcb.pix/${"x".repeat(200)}`)).toBe(false)
  })
})

describe("vitrineCupomCriacaoSchema", () => {
  it("aceita criação completa válida", () => {
    const parsed = vitrineCupomCriacaoSchema.parse(CRIACAO_VALIDA)
    expect(parsed.codigo).toBe("BARBEIRO20")
    expect(parsed.duracaoMeses).toBe(6)
    expect(parsed.redistributionMeses).toBe(12)
  })

  it("aplica defaults (duracao 1, redistribution 1, status ativo)", () => {
    const { duracaoMeses, status, ...semOpcionais } = CRIACAO_VALIDA
    void duracaoMeses
    void status
    const parsed = vitrineCupomCriacaoSchema.parse({
      ...semOpcionais,
      redistributionMeses: undefined,
    })
    expect(parsed.duracaoMeses).toBe(1)
    expect(parsed.status).toBe("ativo")
  })

  it("é strict: rejeita chaves extras (id, saldo, contador de usos)", () => {
    expect(() =>
      vitrineCupomCriacaoSchema.parse({
        ...CRIACAO_VALIDA,
        usosCount: 3,
      }),
    ).toThrow()
    expect(() =>
      vitrineCupomCriacaoSchema.parse({
        ...CRIACAO_VALIDA,
        saldoCentavos: 1000,
      }),
    ).toThrow()
    expect(() =>
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, id: 7 }),
    ).toThrow()
  })

  it.each([-1, 101, 12.5, NaN])("rejeita percentual fora de 0–100: %p", (pct) => {
    expect(() =>
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, descontoSetupPct: pct }),
    ).toThrow()
    expect(() =>
      vitrineCupomCriacaoSchema.parse({
        ...CRIACAO_VALIDA,
        descontoMensalidadePct: pct,
      }),
    ).toThrow()
    expect(() =>
      vitrineCupomCriacaoSchema.parse({
        ...CRIACAO_VALIDA,
        redistributionMensalidadePct: pct,
      }),
    ).toThrow()
  })

  it.each([0, 13, 1.5, -2])("rejeita duracao_meses fora de 1–12: %p", (dur) => {
    expect(() =>
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, duracaoMeses: dur }),
    ).toThrow()
  })

  it("aceita duracao nos limites 1 e 12", () => {
    expect(
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, duracaoMeses: 1 })
        .duracaoMeses,
    ).toBe(1)
    expect(
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, duracaoMeses: 12 })
        .duracaoMeses,
    ).toBe(12)
  })

  it("redistributionMeses aceita ≥1 sem teto (decisão do Alexandre)", () => {
    expect(() =>
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, redistributionMeses: 0 }),
    ).toThrow()
    expect(
      vitrineCupomCriacaoSchema.parse({
        ...CRIACAO_VALIDA,
        redistributionMeses: 600,
      }).redistributionMeses,
    ).toBe(600)
  })

  it("cupom 100%/% é representável (desconto total 'manual')", () => {
    const parsed = vitrineCupomCriacaoSchema.parse({
      ...CRIACAO_VALIDA,
      descontoSetupPct: 100,
      descontoMensalidadePct: 100,
    })
    expect(parsed.descontoSetupPct).toBe(100)
  })

  it("validade aceita ISO com offset e null; rejeita texto solto", () => {
    expect(
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, validade: null })
        .validade,
    ).toBeNull()
    expect(() =>
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, validade: "31/12/2026" }),
    ).toThrow()
  })

  it("maxUsos aceita null (sem limite) e inteiros ≥1; rejeita 0", () => {
    expect(
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, maxUsos: null }).maxUsos,
    ).toBeNull()
    expect(() =>
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, maxUsos: 0 }),
    ).toThrow()
  })

  it("rejeita chave PIX em formato inválido e aceita null (sem PIX cadastrado)", () => {
    expect(() =>
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, chavePix: "12345" }),
    ).toThrow()
    expect(
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, chavePix: null })
        .chavePix,
    ).toBeNull()
  })

  it("redistribution_setup: percentual limita a 0–100; fixo aceita centavos ≥0", () => {
    expect(() =>
      vitrineCupomCriacaoSchema.parse({
        ...CRIACAO_VALIDA,
        redistributionSetupTipo: "percentual",
        redistributionSetupValor: 150,
      }),
    ).toThrow()
    const fixo = vitrineCupomCriacaoSchema.parse({
      ...CRIACAO_VALIDA,
      redistributionSetupTipo: "fixo",
      redistributionSetupValor: 25000,
    })
    expect(fixo.redistributionSetupValor).toBe(25000)
    expect(() =>
      vitrineCupomCriacaoSchema.parse({
        ...CRIACAO_VALIDA,
        redistributionSetupTipo: "fixo",
        redistributionSetupValor: -1,
      }),
    ).toThrow()
  })

  it("rejeita donoUsuarioId não positivo (identidade lógica do dono)", () => {
    expect(() =>
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, donoUsuarioId: 0 }),
    ).toThrow()
    expect(() =>
      vitrineCupomCriacaoSchema.parse({ ...CRIACAO_VALIDA, donoUsuarioId: -3 }),
    ).toThrow()
  })
})

describe("vitrineCupomEdicaoSchema", () => {
  it("aceita edição parcial com id", () => {
    const parsed = vitrineCupomEdicaoSchema.parse({ id: 9, descontoSetupPct: 100 })
    expect(parsed).toEqual({ id: 9, descontoSetupPct: 100 })
  })

  it("é strict: rejeita chaves desconhecidas e campos de derivação", () => {
    expect(() =>
      vitrineCupomEdicaoSchema.parse({ id: 9, usosCount: 4 }),
    ).toThrow()
    expect(() =>
      vitrineCupomEdicaoSchema.parse({ id: 9, donoUsuarioId: 3 }),
    ).toThrow() // dono não é editável
  })

  it("exige id positivo", () => {
    expect(() => vitrineCupomEdicaoSchema.parse({ descontoSetupPct: 10 })).toThrow()
    expect(() => vitrineCupomEdicaoSchema.parse({ id: 0 })).toThrow()
  })

  it("par obrigatório: tipo sem valor (e valor sem tipo) na redistribuição setup", () => {
    expect(() =>
      vitrineCupomEdicaoSchema.parse({ id: 9, redistributionSetupTipo: "fixo" }),
    ).toThrow()
    expect(() =>
      vitrineCupomEdicaoSchema.parse({ id: 9, redistributionSetupValor: 8000 }),
    ).toThrow()
    expect(
      vitrineCupomEdicaoSchema.parse({
        id: 9,
        redistributionSetupTipo: "fixo",
        redistributionSetupValor: 8000,
      }).redistributionSetupValor,
    ).toBe(8000)
  })

  it("null explícito remove chavePix/validade/maxUsos", () => {
    const parsed = vitrineCupomEdicaoSchema.parse({
      id: 9,
      chavePix: null,
      validade: null,
      maxUsos: null,
    })
    expect(parsed.chavePix).toBeNull()
    expect(parsed.validade).toBeNull()
    expect(parsed.maxUsos).toBeNull()
  })

  it("rejeita percentuais fora de 0–100 e duracao fora de 1–12 na edição", () => {
    expect(() =>
      vitrineCupomEdicaoSchema.parse({ id: 9, descontoMensalidadePct: 120 }),
    ).toThrow()
    expect(() =>
      vitrineCupomEdicaoSchema.parse({ id: 9, duracaoMeses: 24 }),
    ).toThrow()
  })
})

describe("vitrineCupomPlanoPrecosSchema (C4)", () => {
  const PLANO = [
    { mes: 1, valorOriginalCentavos: 19900, descontoPct: 50, valorCentavos: 9950 },
    { mes: 2, valorOriginalCentavos: 19900, descontoPct: 50, valorCentavos: 9950 },
    { mes: 3, valorOriginalCentavos: 19900, descontoPct: 0, valorCentavos: 19900 },
  ]

  it("aceita plano mês 1..N contínuo", () => {
    expect(vitrineCupomPlanoPrecosSchema.parse(PLANO)).toHaveLength(3)
  })

  it("aceita parcela zero (cupom 100% no mês ⇒ pula PSP)", () => {
    expect(
      vitrineCupomPlanoPrecosSchema.parse([
        { mes: 1, valorOriginalCentavos: 19900, descontoPct: 100, valorCentavos: 0 },
      ]),
    ).toHaveLength(1)
  })

  it("é strict item a item", () => {
    expect(() =>
      vitrineCupomPlanoPrecosSchema.parse([
        { ...PLANO[0], bonus: true },
      ]),
    ).toThrow()
  })

  it("rejeita array vazio, numeração não contínua e duplicada", () => {
    expect(() => vitrineCupomPlanoPrecosSchema.parse([])).toThrow()
    expect(() =>
      vitrineCupomPlanoPrecosSchema.parse([
        { mes: 2, valorOriginalCentavos: 100, descontoPct: 0, valorCentavos: 100 },
      ]),
    ).toThrow()
    expect(() =>
      vitrineCupomPlanoPrecosSchema.parse([PLANO[0], PLANO[0]]),
    ).toThrow()
  })

  it("rejeita valor efetivo acima do original e percentual fora de 0–100", () => {
    expect(() =>
      vitrineCupomPlanoPrecosSchema.parse([
        { mes: 1, valorOriginalCentavos: 100, descontoPct: 10, valorCentavos: 120 },
      ]),
    ).toThrow()
    expect(() =>
      vitrineCupomPlanoPrecosSchema.parse([
        { mes: 1, valorOriginalCentavos: 100, descontoPct: 101, valorCentavos: 90 },
      ]),
    ).toThrow()
  })
})

describe("vitrineCupomSnapshotRegrasSchema", () => {
  const SNAPSHOT = {
    codigo: "BARBEIRO20",
    descontoSetupPct: 50,
    descontoMensalidadePct: 20,
    duracaoMeses: 6,
    redistributionSetupTipo: "percentual",
    redistributionSetupValor: 10,
    redistributionMensalidadePct: 15,
    redistributionMeses: 12,
    validade: null,
    maxUsos: 100,
    capturadoEm: "2026-12-11T18:00:00.000Z",
  }

  it("aceita snapshot congelado", () => {
    expect(vitrineCupomSnapshotRegrasSchema.parse(SNAPSHOT).codigo).toBe(
      "BARBEIRO20",
    )
  })

  it("é strict (rejeita campos de saldo/identidade)", () => {
    expect(() =>
      vitrineCupomSnapshotRegrasSchema.parse({ ...SNAPSHOT, saldo: 1 }),
    ).toThrow()
    expect(() =>
      vitrineCupomSnapshotRegrasSchema.parse({ ...SNAPSHOT, donoUsuarioId: 42 }),
    ).toThrow()
  })

  it("rejeita percentual fora de 0–100 no snapshot", () => {
    expect(() =>
      vitrineCupomSnapshotRegrasSchema.parse({
        ...SNAPSHOT,
        descontoSetupPct: 101,
      }),
    ).toThrow()
  })
})

describe("validação pública do código (C3)", () => {
  it("input strict: apenas codigo", () => {
    expect(vitrineCupomValidacaoInputSchema.parse({ codigo: "barbeiro20" })).toEqual({
      codigo: "barbeiro20",
    })
    expect(() =>
      vitrineCupomValidacaoInputSchema.parse({ codigo: "X", compradorId: 3 }),
    ).toThrow()
  })

  it("aceita os seis motivos enumerados e rejeita texto livre", () => {
    for (const motivo of [
      "valido",
      "invalido",
      "inativo",
      "expirado",
      "esgotado",
      "auto_cupom",
    ] as const) {
      expect(vitrineCupomMotivoValidacaoSchema.parse(motivo)).toBe(motivo)
    }
    expect(() => vitrineCupomMotivoValidacaoSchema.parse("cupom_velho")).toThrow()
  })

  it("resposta aceita caso válido completo e caso inválido sem preview", () => {
    expect(
      vitrineCupomValidacaoRespostaSchema.parse({
        valido: true,
        motivo: "valido",
        mensagem: "Cupom aplicado",
        descontoSetupPct: 50,
        descontoMensalidadePct: 20,
        duracaoMeses: 6,
      }).valido,
    ).toBe(true)
    expect(
      vitrineCupomValidacaoRespostaSchema.parse({
        valido: false,
        motivo: "auto_cupom",
        mensagem: "Você não pode usar o próprio cupom.",
        descontoSetupPct: null,
        descontoMensalidadePct: null,
        duracaoMeses: null,
      }).motivo,
    ).toBe("auto_cupom")
  })

  it("resposta é strict e não vaza identidade do dono", () => {
    expect(() =>
      vitrineCupomValidacaoRespostaSchema.parse({
        valido: true,
        motivo: "valido",
        mensagem: "ok",
        descontoSetupPct: null,
        descontoMensalidadePct: null,
        duracaoMeses: null,
        donoUsuarioId: 42,
      }),
    ).toThrow()
  })
})

describe("resgates (C6/C7)", () => {
  it("solicitação: valor positivo, strict, sem identidade no payload", () => {
    expect(
      vitrineCupomResgateSolicitacaoSchema.parse({
        cupomId: 3,
        valorCentavos: 10000,
      }),
    ).toEqual({ cupomId: 3, valorCentavos: 10000 })
    expect(() =>
      vitrineCupomResgateSolicitacaoSchema.parse({ cupomId: 3, valorCentavos: 0 }),
    ).toThrow()
    expect(() =>
      vitrineCupomResgateSolicitacaoSchema.parse({
        cupomId: 3,
        valorCentavos: 100,
        donoUsuarioId: 9,
      }),
    ).toThrow()
  })

  it("aprovação exige resgateId; recusa exige motivo obrigatório; pagamento exige assetComprovanteId", () => {
    expect(vitrineCupomResgateAprovacaoSchema.parse({ resgateId: 1 })).toEqual({
      resgateId: 1,
    })
    expect(
      vitrineCupomResgateRecusaSchema.parse({ resgateId: 1, motivo: "Saldo não conferido" }),
    ).toEqual({ resgateId: 1, motivo: "Saldo não conferido" })
    expect(() => vitrineCupomResgateRecusaSchema.parse({ resgateId: 1 })).toThrow()
    expect(() =>
      vitrineCupomResgateRecusaSchema.parse({ resgateId: 1, motivo: "  " }),
    ).toThrow()
    expect(
      vitrineCupomResgatePagamentoSchema.parse({
        resgateId: 1,
        assetComprovanteId: 77,
      }),
    ).toEqual({ resgateId: 1, assetComprovanteId: 77 })
    expect(() =>
      vitrineCupomResgatePagamentoSchema.parse({ resgateId: 1 }),
    ).toThrow()
  })

  it("item da fila é strict e cobre o ciclo pendente→pago", () => {
    const item = {
      resgateId: 5,
      cupomId: 3,
      codigoCupom: "BARBEIRO20",
      valorCentavos: 10000,
      status: "pago",
      solicitadoEm: "2026-12-11T18:00:00.000Z",
      atualizadoEm: "2026-12-11T20:00:00.000Z",
      aprovadoPor: 1,
      comprovanteAssetId: 77,
      motivoRecusa: null,
    }
    expect(vitrineCupomResgateItemSchema.parse(item).status).toBe("pago")
    expect(() =>
      vitrineCupomResgateItemSchema.parse({ ...item, status: "estornado" }),
    ).toThrow()
    expect(() =>
      vitrineCupomResgateItemSchema.parse({ ...item, chavePix: "x" }),
    ).toThrow()
    expect(
      vitrineCupomResgateFilaSchema.parse({
        itens: [item],
        total: 1,
        page: 1,
        pageSize: 20,
      }).itens,
    ).toHaveLength(1)
  })

  it("fila strict na raiz", () => {
    expect(() =>
      vitrineCupomResgateFilaSchema.parse({
        itens: [],
        total: 0,
        page: 1,
        pageSize: 20,
        adminId: 1,
      }),
    ).toThrow()
  })
})

describe("área do dono — saldo derivado e extrato (C6)", () => {
  const SALDO = {
    cupomId: 3,
    codigoCupom: "BARBEIRO20",
    saldoTotalCentavos: 30000,
    saldoDisponivelCentavos: 10000,
    saldoAVencerCentavos: 20000,
    resgatesPendentesCentavos: 0,
    proximaLiberacaoEm: "2027-01-10T12:00:00.000Z",
    chavePix: "dono@example.com",
  }

  it("saldo aceita forma derivada completa e é strict", () => {
    expect(vitrineCupomSaldoSchema.parse(SALDO).saldoDisponivelCentavos).toBe(10000)
    expect(() =>
      vitrineCupomSaldoSchema.parse({ ...SALDO, saldoColumn: 1 }),
    ).toThrow()
    expect(() =>
      vitrineCupomSaldoSchema.parse({ ...SALDO, saldoTotalCentavos: -1 }),
    ).toThrow()
  })

  it("extrato: linha setup sem mês e linha mensalidade cancelada com motivo", () => {
    const itemSetup = {
      creditoId: 1,
      cupomId: 3,
      codigoCupom: "BARBEIRO20",
      pedidoId: 88,
      tipo: "setup",
      mesReferencia: null,
      valorCentavos: 10000,
      origem: "venda",
      status: "ativo",
      criadoEm: "2026-12-11T12:00:00.000Z",
      liberadoEm: "2027-01-10T12:00:00.000Z",
      motivoCancelamento: null,
    }
    const itemMensal = {
      ...itemSetup,
      creditoId: 2,
      tipo: "mensalidade",
      mesReferencia: 2,
      origem: "renovacao",
      status: "cancelado",
      motivoCancelamento: "estorno antes da liberação",
    }
    expect(vitrineCupomExtratoItemSchema.parse(itemSetup).tipo).toBe("setup")
    expect(
      vitrineCupomExtratoItemSchema.parse(itemMensal).motivoCancelamento,
    ).toBe("estorno antes da liberação")
    expect(() =>
      vitrineCupomExtratoItemSchema.parse({ ...itemSetup, tipo: "cashback" }),
    ).toThrow()
    expect(() =>
      vitrineCupomExtratoItemSchema.parse({ ...itemSetup, saldoApos: 99 }),
    ).toThrow()
    expect(
      vitrineCupomExtratoSchema.parse({
        itens: [itemSetup, itemMensal],
        total: 2,
        page: 1,
        pageSize: 20,
      }).itens,
    ).toHaveLength(2)
  })

  it("meu cupom traz contadores derivados e recusa chaves extras", () => {
    const meu = {
      cupomId: 3,
      codigo: "BARBEIRO20",
      status: "ativo",
      descontoSetupPct: 50,
      descontoMensalidadePct: 20,
      duracaoMeses: 6,
      redistributionSetupTipo: "percentual",
      redistributionSetupValor: 10,
      redistributionMensalidadePct: 15,
      redistributionMeses: 12,
      chavePix: null,
      validade: null,
      maxUsos: 100,
      usosCount: 4,
      saldoDisponivelCentavos: 10000,
      saldoTotalCentavos: 30000,
      criadoEm: "2026-12-01T12:00:00.000Z",
    }
    expect(vitrineCupomMeuItemSchema.parse(meu).usosCount).toBe(4)
    expect(() =>
      vitrineCupomMeuItemSchema.parse({ ...meu, usosCount: -1 }),
    ).toThrow()
    expect(() =>
      vitrineCupomMeuItemSchema.parse({ ...meu, donoUsuarioId: 42 }),
    ).toThrow()
    expect(
      vitrineCupomMinhaListaSchema.parse({ itens: [meu], total: 1 }).itens,
    ).toHaveLength(1)
  })
})

describe("área do dono (st4) — corpo de PIX e histórico de resgates", () => {
  it("PUT chave-pix: só a chave (formato básico) ou null; extras são rejeitados", () => {
    expect(
      vitrineCupomChavePixAtualizacaoSchema.parse({ chavePix: "dono@exemplo.test" })
        .chavePix,
    ).toBe("dono@exemplo.test")
    expect(vitrineCupomChavePixAtualizacaoSchema.parse({ chavePix: null }).chavePix).toBeNull()
    expect(() => vitrineCupomChavePixAtualizacaoSchema.parse({ chavePix: "cpf: 12ab" })).toThrow()
    expect(() => vitrineCupomChavePixAtualizacaoSchema.parse({})).toThrow()
    expect(() =>
      vitrineCupomChavePixAtualizacaoSchema.parse({
        chavePix: "dono@exemplo.test",
        donoUsuarioId: 999,
      }),
    ).toThrow()
  })

  it("histórico de resgates: container strict com linhas do contrato da fila", () => {
    const item = {
      resgateId: 800,
      cupomId: 7,
      codigoCupom: "PROMO10",
      valorCentavos: 1000,
      status: "pendente" as const,
      solicitadoEm: "2026-12-10T12:00:00.000Z",
      atualizadoEm: "2026-12-10T12:00:00.000Z",
      aprovadoPor: null,
      comprovanteAssetId: null,
      motivoRecusa: null,
    }
    expect(vitrineCupomResgateHistoricoSchema.parse({ itens: [item], total: 1 }).itens).toHaveLength(1)
    expect(() =>
      vitrineCupomResgateHistoricoSchema.parse({ itens: [item], total: -1 }),
    ).toThrow()
    expect(() =>
      vitrineCupomResgateHistoricoSchema.parse({ itens: [item], total: 1, extra: true }),
    ).toThrow()
    expect(() =>
      vitrineCupomResgateHistoricoSchema.parse({
        itens: [{ ...item, subPago: true }],
        total: 1,
      }),
    ).toThrow()
  })
})
