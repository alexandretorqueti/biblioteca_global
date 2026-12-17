import { describe, expect, it } from "vitest"
import {
  aplicarResultadoCep,
  inferirMapeamentoCep,
  normalizarCep,
} from "../cepLookup"

describe("normalizarCep", () => {
  it("retorna 8 dígitos a partir de valor com máscara", () => {
    expect(normalizarCep("01310-100")).toBe("01310100")
  })

  it("retorna null para CEP incompleto", () => {
    expect(normalizarCep("01310")).toBeNull()
    expect(normalizarCep("")).toBeNull()
    expect(normalizarCep("013101000")).toBeNull()
  })

  it("retorna null para valores não textuais", () => {
    expect(normalizarCep(undefined)).toBeNull()
    expect(normalizarCep(null)).toBeNull()
    expect(normalizarCep(123)).toBeNull()
  })
})

describe("aplicarResultadoCep", () => {
  const mapeamento = {
    logradouro: "endereco",
    bairro: "bairro",
    cidade: "cidade",
    uf: "estado",
  } as const

  const resultado = {
    endereco: "Rua A",
    bairro: "Centro",
    cidade: "SP",
    estado: "SP",
  }

  it("resultado null/undefined não altera nada", () => {
    const values = { logradouro: "", bairro: "" }
    const r = aplicarResultadoCep(values, mapeamento, null)
    expect(r.values).toBe(values)
    expect(r.preenchidos).toEqual([])
  })

  it("preenche apenas campos vazios e preserva valores existentes", () => {
    const values = { logradouro: "Rua Antiga", bairro: "" }
    const r = aplicarResultadoCep(values, mapeamento, resultado)
    expect(r.values.logradouro).toBe("Rua Antiga") // preservado
    expect(r.values.bairro).toBe("Centro") // preenchido
    // Campos não presentes em `values` (cidade/uf) também são preenchidos.
    expect(r.preenchidos).toContain("bairro")
    expect(r.preenchidos).not.toContain("logradouro")
    expect(r.preservados).toEqual(["logradouro"])
  })

  it("nunca toca campos fora do mapeamento (numero/observacoes)", () => {
    const values = { logradouro: "", numero: "10", observacoes: "obs" }
    const r = aplicarResultadoCep(values, mapeamento, resultado)
    expect(r.values.numero).toBe("10")
    expect(r.values.observacoes).toBe("obs")
    expect(r.preenchidos).not.toContain("numero")
    expect(r.preenchidos).not.toContain("observacoes")
  })

  it("campos ausentes no resultado não são preenchidos", () => {
    const r = aplicarResultadoCep(
      { logradouro: "", bairro: "" },
      mapeamento,
      { endereco: "Rua A" },
    )
    expect(r.values.logradouro).toBe("Rua A")
    expect(r.preenchidos).not.toContain("bairro")
  })
})

describe("inferirMapeamentoCep", () => {
  it("infere por nome de campo", () => {
    const m = inferirMapeamentoCep([
      { name: "logradouro" },
      { name: "bairro" },
      { name: "cidade" },
      { name: "uf" },
    ])
    expect(m).toEqual({
      logradouro: "endereco",
      bairro: "bairro",
      cidade: "cidade",
      uf: "estado",
    })
  })

  it("infere por rótulo com acento (Endereço, Município)", () => {
    const m = inferirMapeamentoCep([
      { name: "end", label: "Endereço" },
      { name: "mun", label: "Município" },
    ])
    expect(m).toEqual({ end: "endereco", mun: "cidade" })
  })

  it("ignora campos protegidos e sem correspondência", () => {
    const m = inferirMapeamentoCep([
      { name: "numero", label: "Número" },
      { name: "observacoes", label: "Observações" },
      { name: "nome", label: "Nome" },
    ])
    expect(m).toEqual({})
  })
})
