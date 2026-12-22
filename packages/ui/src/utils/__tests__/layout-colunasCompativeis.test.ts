import { describe, expect, it } from "vitest"
import {
  LARGURA_MAXIMA_COLUNA,
  LARGURA_MINIMA_COLUNA,
  calcularColunasCompativeis,
  estimarLarguraColuna,
} from "../layout"

describe("estimarLarguraColuna", () => {
  it("aplica o piso mínimo para colunas curtas", () => {
    expect(
      estimarLarguraColuna({ label: "id", amostras: ["1", "2"] }),
    ).toBe(LARGURA_MINIMA_COLUNA)
  })

  it("aplica o teto máximo para conteúdo muito longo", () => {
    expect(
      estimarLarguraColuna({
        label: "observacao",
        amostras: ["x".repeat(120)],
      }),
    ).toBe(LARGURA_MAXIMA_COLUNA)
  })

  it("cresce com o texto mais longo e com extras de renderização", () => {
    const curta = estimarLarguraColuna({ label: "abc", amostras: ["ab"] })
    const longa = estimarLarguraColuna({
      label: "abcdefgh",
      amostras: ["abcdefg"],
    })
    expect(longa).toBeGreaterThan(curta)

    const semOrdenacao = estimarLarguraColuna({
      label: "abcdefgh",
      amostras: [],
    })
    const comOrdenacao = estimarLarguraColuna({
      label: "abcdefgh",
      amostras: [],
      sortable: true,
    })
    const comChip = estimarLarguraColuna({
      label: "abcdefgh",
      amostras: [],
      isBadge: true,
    })
    expect(comOrdenacao).toBeGreaterThan(semOrdenacao)
    expect(comChip).toBeGreaterThan(semOrdenacao)
  })
})

describe("calcularColunasCompativeis", () => {
  const largurasIguais = (colunas: string[], largura: number) =>
    Object.fromEntries(colunas.map((coluna) => [coluna, largura]))

  it("sem medição disponível não oculta nada (status quo)", () => {
    const colunas = ["a", "b", "c"]
    const resultado = calcularColunasCompativeis({
      colunas,
      larguras: largurasIguais(colunas, 200),
      larguraAcoes: 0,
      disponivel: null,
    })

    expect(resultado.constrained).toBe(false)
    expect(resultado.visiveis).toEqual(colunas)
    expect(resultado.naoCabem).toEqual([])
    expect(resultado.largurasFinais).toEqual({})
  })

  it("com folga de espaço o resultado é o comportamento atual", () => {
    const colunas = ["a", "b", "c"]
    const resultado = calcularColunasCompativeis({
      colunas,
      larguras: largurasIguais(colunas, 100),
      larguraAcoes: 80,
      disponivel: 1200,
    })

    expect(resultado.constrained).toBe(false)
    expect(resultado.visiveis).toEqual(colunas)
    expect(resultado.naoCabem).toEqual([])
  })

  it("oculta apenas as colunas da direita que não cabem inteiras", () => {
    const colunas = ["a", "b", "c", "d"]
    const resultado = calcularColunasCompativeis({
      colunas,
      larguras: largurasIguais(colunas, 100),
      larguraAcoes: 0,
      disponivel: 250,
    })

    expect(resultado.constrained).toBe(true)
    // Preserva o prefixo da esquerda na ordem atual.
    expect(resultado.visiveis).toEqual(["a", "b"])
    expect(resultado.naoCabem).toEqual(["c", "d"])
    const soma = resultado.visiveis.reduce(
      (total, coluna) =>
        total + (resultado.largurasFinais[coluna] ?? 0),
      0,
    )
    expect(soma + resultado.larguraAcoes).toBeLessThanOrEqual(250)
  })

  it("reserva a largura dos botões de ação com teto de 50% do espaço", () => {
    const colunas = ["a", "b", "c"]
    const resultado = calcularColunasCompativeis({
      colunas,
      larguras: largurasIguais(colunas, 88),
      larguraAcoes: 300,
      disponivel: 400,
    })

    expect(resultado.constrained).toBe(true)
    expect(resultado.larguraAcoes).toBe(200)
    expect(resultado.visiveis).toEqual(["a", "b"])
  })

  it("garante o mínimo de colunas visíveis redistribuindo larguras", () => {
    const colunas = ["a", "b", "c"]
    const resultado = calcularColunasCompativeis({
      colunas,
      larguras: largurasIguais(colunas, 100),
      larguraAcoes: 0,
      disponivel: 150,
      minVisiveis: 2,
    })

    expect(resultado.visiveis).toEqual(["a", "b"])
    expect(resultado.naoCabem).toEqual(["c"])
    // Estouro forçado pelo mínimo é compensado com encolhimento proporcional.
    expect(resultado.largurasFinais.a).toBe(75)
    expect(resultado.largurasFinais.b).toBe(75)
    expect((resultado.largurasFinais.a ?? 0) + (resultado.largurasFinais.b ?? 0)).toBe(
      150,
    )
  })

  it("coluna fixada volta a ser visível e continua listada no affordance", () => {
    const colunas = ["a", "b", "c", "d"]
    const resultado = calcularColunasCompativeis({
      colunas,
      larguras: largurasIguais(colunas, 88),
      larguraAcoes: 0,
      disponivel: 300,
      fixadas: ["d"],
    })

    expect(resultado.constrained).toBe(true)
    expect(resultado.visiveis).toEqual(["a", "b", "c", "d"])
    // Continua no menu (com checkbox marcado) para permitir desafixar.
    expect(resultado.naoCabem).toEqual(["d"])
    expect(resultado.largurasFinais.d).toBe(88)
  })

  it("nunca esconde tudo: ao menos 1 coluna permanece, mesmo sem espaço", () => {
    const colunas = ["a", "b"]
    const resultado = calcularColunasCompativeis({
      colunas,
      larguras: largurasIguais(colunas, 200),
      larguraAcoes: 500,
      disponivel: 120,
    })

    expect(resultado.visiveis).toEqual(["a"])
    expect(resultado.naoCabem).toEqual(["b"])
  })
})
