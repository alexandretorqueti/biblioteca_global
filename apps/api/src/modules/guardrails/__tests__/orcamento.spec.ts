// @vitest-environment node
/**
 * Spec da parte PURA do orçamento semanal (macro #11, guard-rails,
 * subtarefa 2 — REQ-F-010 / UC-09). Sem I/O: números entram, situações e
 * decisões saem. A integração com executor fake vive em
 * `orcamento.service.spec.ts`.
 */
import { describe, expect, it } from "vitest"
import {
  ACAO_AUDIT_ALERTA_80,
  LIMIAR_ALERTA_PERCENTUAL,
  alerta80JaRegistrado,
  comoCentavos,
  centavosParaReaisTexto,
  comporAlertas,
  calcularSituacao,
  decidirGeracao,
  extrairLimiteCentavos,
  paramsJanelaMysql,
  percentualDe,
  validarCentavos,
} from "../orcamento"
import { janelaDaSemanaIso } from "../semana-iso"

describe("calcularSituacao (UC-09 numérico)", () => {
  it("limite 20000 / gasto 16000 → percentual 80, alerta80 true, sem estouro sem previsto", () => {
    const s = calcularSituacao({
      semanaIso: "2026-W49",
      limiteCentavos: 20_000,
      gastoCentavos: 16_000,
    })
    expect(s.percentual).toBe(80)
    expect(s.alerta80).toBe(true)
    expect(s.estouroPrevisto).toBe(false)
    expect(s.esgotado).toBe(false)
    expect(s.semLimite).toBe(false)
    expect(s.previstoCentavos).toBe(0)
  })

  it("gasto 16000 + previsto 9000 → estouroPrevisto true (gasto ainda < 100%)", () => {
    const s = calcularSituacao({
      semanaIso: "2026-W49",
      limiteCentavos: 20_000,
      gastoCentavos: 16_000,
      previstoCentavos: 9_000,
    })
    expect(s.alerta80).toBe(true)
    expect(s.estouroPrevisto).toBe(true)
    expect(s.esgotado).toBe(false)
  })

  it("limiar de 80% exato por inteiros: 15999 não alerta, 16000 alerta", () => {
    const antes = calcularSituacao({
      semanaIso: "2026-W49",
      limiteCentavos: 20_000,
      gastoCentavos: 15_999,
    })
    const depois = calcularSituacao({
      semanaIso: "2026-W49",
      limiteCentavos: 20_000,
      gastoCentavos: 16_000,
    })
    expect(antes.alerta80).toBe(false)
    expect(depois.alerta80).toBe(true)
  })

  it("gasto ≥ limite → esgotado true e estouroPrevisto false (100% tem precedência)", () => {
    const s = calcularSituacao({
      semanaIso: "2026-W49",
      limiteCentavos: 20_000,
      gastoCentavos: 20_000,
      previstoCentavos: 5_000,
    })
    expect(s.esgotado).toBe(true)
    expect(s.estouroPrevisto).toBe(false)
    expect(s.alerta80).toBe(true)
  })

  it("sem limite → tudo negativo, lacuna sinalizada, percentual null", () => {
    const s = calcularSituacao({
      semanaIso: "2026-W49",
      limiteCentavos: null,
      gastoCentavos: 99_999,
      previstoCentavos: 50_000,
    })
    expect(s).toMatchObject({
      limiteCentavos: null,
      percentual: null,
      alerta80: false,
      estouroPrevisto: false,
      esgotado: false,
      semLimite: true,
      origemLimite: "nenhuma",
    })
  })

  it("previsto que não cruza o limite não configura estouro", () => {
    const s = calcularSituacao({
      semanaIso: "2026-W49",
      limiteCentavos: 20_000,
      gastoCentavos: 16_000,
      previstoCentavos: 4_000, // 20000 exato → NÃO > limite
    })
    expect(s.estouroPrevisto).toBe(false)
  })

  it("rejeita gasto/previsto inválidos com erro claro", () => {
    expect(() =>
      calcularSituacao({ semanaIso: "2026-W49", limiteCentavos: 1, gastoCentavos: -5 }),
    ).toThrow(/gastoCentavos/)
    expect(() =>
      calcularSituacao({
        semanaIso: "2026-W49",
        limiteCentavos: 1,
        gastoCentavos: 0,
        previstoCentavos: 1.5,
      }),
    ).toThrow(/previstoCentavos/)
  })
})

describe("decidirGeracao (gate UC-09)", () => {
  const situacao = (sob: Partial<ReturnType<typeof calcularSituacao>>) =>
    calcularSituacao({
      semanaIso: "2026-W49",
      limiteCentavos: 20_000,
      gastoCentavos: 16_000,
      ...{ previstoCentavos: sob.previstoCentavos ?? 0 },
    })

  it("dentro do limite → permitido, sem código", () => {
    expect(decidirGeracao(situacao({}))).toEqual({
      decisao: "permitido",
      codigo: null,
    })
  })

  it("estouro previsto sem confirmação → bloqueado 'orcamento_estouro'", () => {
    expect(decidirGeracao(situacao({ previstoCentavos: 9_000 }))).toEqual({
      decisao: "bloqueado",
      codigo: "orcamento_estouro",
    })
  })

  it("estouro previsto com confirmação explícita → permitido_com_confirmacao", () => {
    expect(
      decidirGeracao(situacao({ previstoCentavos: 9_000 }), true),
    ).toEqual({ decisao: "permitido_com_confirmacao", codigo: null })
  })

  it("esgotado → bloqueio 'orcamento_esgotado' MESMO com confirmarEstouro", () => {
    const esgotada = calcularSituacao({
      semanaIso: "2026-W49",
      limiteCentavos: 20_000,
      gastoCentavos: 20_000,
    })
    expect(decidirGeracao(esgotada, true)).toEqual({
      decisao: "bloqueado",
      codigo: "orcamento_esgotado",
    })
  })

  it("sem limite → permitido (lacuna é registrada, não bloqueia)", () => {
    const semLimite = calcularSituacao({
      semanaIso: "2026-W49",
      limiteCentavos: null,
      gastoCentavos: 999_999,
      previstoCentavos: 999_999,
    })
    expect(decidirGeracao(semLimite)).toEqual({ decisao: "permitido", codigo: null })
  })
})

describe("percentualDe", () => {
  it("floor inteiro e casos-limite", () => {
    expect(percentualDe(16_000, 20_000)).toBe(80)
    expect(percentualDe(10_000, 30_000)).toBe(33)
    expect(percentualDe(0, 20_000)).toBe(0)
    expect(percentualDe(25_000, 20_000)).toBe(125)
    expect(percentualDe(0, null)).toBeNull()
    expect(percentualDe(0, 0)).toBe(0)
    expect(percentualDe(100, 0)).toBe(100)
  })
})

describe("extrairLimiteCentavos (configuracoes.valor)", () => {
  it("aceita número pronto e string numérica (mysql2 varia)", () => {
    expect(extrairLimiteCentavos(20_000)).toBe(20_000)
    expect(extrairLimiteCentavos("20000")).toBe(20_000)
    expect(extrairLimiteCentavos(" 20000 ")).toBe(20_000)
    expect(extrairLimiteCentavos(0)).toBe(0)
  })

  it("null para ausente/negativo/decimal/objeto/texto", () => {
    expect(extrairLimiteCentavos(null)).toBeNull()
    expect(extrairLimiteCentavos(undefined)).toBeNull()
    expect(extrairLimiteCentavos(-1)).toBeNull()
    expect(extrairLimiteCentavos(1.5)).toBeNull()
    expect(extrairLimiteCentavos("150,50")).toBeNull()
    expect(extrairLimiteCentavos({ centavos: 20_000 })).toBeNull()
    expect(extrairLimiteCentavos("R$ 200")).toBeNull()
  })
})

describe("alerta80JaRegistrado / comporAlertas (json orcamentos.alertas)", () => {
  const entrada = {
    tipo: ACAO_AUDIT_ALERTA_80,
    semanaIso: "2026-W49",
    em: "2026-12-05T10:00:00.000Z",
    percentual: 80,
    gastoCentavos: 16_000,
    limiteCentavos: 20_000,
  }

  it("detecta registro prévio em array pronto ou string json", () => {
    expect(alerta80JaRegistrado([entrada])).toBe(true)
    expect(alerta80JaRegistrado(JSON.stringify([entrada]))).toBe(true)
  })

  it("false para ausente/inválido/sem tipo alerta_80", () => {
    expect(alerta80JaRegistrado(null)).toBe(false)
    expect(alerta80JaRegistrado([])).toBe(false)
    expect(alerta80JaRegistrado("quebrado {")).toBe(false)
    expect(alerta80JaRegistrado([{ tipo: "outra_coisa" }])).toBe(false)
    expect(alerta80JaRegistrado({ tipo: ACAO_AUDIT_ALERTA_80 })).toBe(false) // objeto solto
  })

  it("compõe preservando registros existentes", () => {
    const compostas = comporAlertas([{ tipo: "aviso_qualquer", semanaIso: "x", em: "y" }], entrada)
    expect(compostas.map((r) => r.tipo)).toEqual(["aviso_qualquer", ACAO_AUDIT_ALERTA_80])
  })

  it("LIMIAR é 80 (constante da política UC-09)", () => {
    expect(LIMIAR_ALERTA_PERCENTUAL).toBe(80)
  })
})

describe("utilitários", () => {
  it("comoCentavos/validarCentavos", () => {
    expect(comoCentavos(10)).toBe(10)
    expect(comoCentavos("10")).toBe(10)
    expect(comoCentavos("x")).toBeNull()
    expect(() => validarCentavos("previstoCentavos", "x")).toThrow(/previstoCentavos/)
    expect(validarCentavos("previstoCentavos", 0)).toBe(0)
  })

  it("centavosParaReaisTexto (corpo do push)", () => {
    expect(centavosParaReaisTexto(16_000)).toBe("R$ 160,00")
    expect(centavosParaReaisTexto(9_050)).toBe("R$ 90,50")
    expect(centavosParaReaisTexto(0)).toBe("R$ 0,00")
  })

  it("paramsJanelaMysql usa o formato datetime do orquestrador (UTC sem ms)", () => {
    const janela = janelaDaSemanaIso("2026-W49")
    expect(paramsJanelaMysql(janela)).toEqual([
      "2026-11-30 00:00:00",
      "2026-12-06 23:59:59",
    ])
  })
})
