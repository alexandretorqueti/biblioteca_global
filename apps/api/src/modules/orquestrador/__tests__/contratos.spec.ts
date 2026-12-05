// @vitest-environment node
/**
 * Contrato de adapter — erros tipados e custo (macro #11, subtarefa 1).
 * Cobre o critério "Contrato de erro tipado (transitorio | permanente)
 * definido e coberto por testes unitários" e a matemática de custo
 * estimado/real em centavos (inteiro).
 */
import { describe, expect, it } from "vitest"
import {
  ErroDeAdapter,
  ErroPermanente,
  ErroTransitorio,
  TIPOS_ADAPTER,
  classificarErro,
  custoEmCentavos,
  ehTipoAdapter,
  erroDeStatusHttp,
  normalizarUnidadeCusto,
  quantidadeEstimada,
  quantidadeReal,
  type AdapterGeracao,
  type EntradaGeracao,
  type ResultadoGeracao,
} from "../adapters/contratos"

describe("classificarErro — contrato transitorio | permanente", () => {
  it("respeita a classe de erros tipados do próprio contrato", () => {
    expect(classificarErro(new ErroTransitorio("x"))).toBe("transitorio")
    expect(classificarErro(new ErroPermanente("y"))).toBe("permanente")
    expect(new ErroTransitorio("x").classe).toBe("transitorio")
    expect(new ErroPermanente("y").classe).toBe("permanente")
    expect(new ErroTransitorio("x")).toBeInstanceOf(ErroDeAdapter)
    expect(new ErroDeAdapter("permanente", "z").classe).toBe("permanente")
  })

  it("status HTTP: 408/425/429/5xx são transitorios; demais 4xx/3xx permanentes", () => {
    for (const status of [408, 425, 429, 500, 502, 503, 599]) {
      expect(classificarErro({ status })).toBe("transitorio")
    }
    for (const status of [400, 401, 403, 404, 409, 413, 422, 301, 200]) {
      expect(classificarErro({ status })).toBe("permanente")
    }
  })

  it("códigos de rede: instabilidade é transitoria; host inexistente é permanente", () => {
    for (const code of ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "EPIPE"]) {
      expect(classificarErro({ code })).toBe("transitorio")
    }
    expect(classificarErro({ code: "ENOTFOUND" })).toBe("permanente")
    expect(classificarErro({ code: "EHOSTUNREACH" })).toBe("permanente")
  })

  it("TimeoutError/AbortError (AbortSignal.timeout) são transitorios", () => {
    const timeoutErr = new Error("timeout")
    timeoutErr.name = "TimeoutError"
    const abortErr = new Error("aborted")
    abortErr.name = "AbortError"
    expect(classificarErro(timeoutErr)).toBe("transitorio")
    expect(classificarErro(abortErr)).toBe("transitorio")
  })

  it("campo `classe` explícito em erro plain vence; cause aninhado é consultado", () => {
    expect(classificarErro({ classe: "transitorio" })).toBe("transitorio")
    expect(classificarErro({ cause: { status: 503 } })).toBe("transitorio")
    expect(classificarErro({ cause: new ErroPermanente("fim") })).toBe("permanente")
  })

  it("desconhecido cai em permanente (falha segura — retry não eterniza)", () => {
    expect(classificarErro(undefined)).toBe("permanente")
    expect(classificarErro("texto solto")).toBe("permanente")
    expect(classificarErro({})).toBe("permanente")
    expect(classificarErro(new Error("genérica"))).toBe("permanente")
  })
})

describe("erroDeStatusHttp", () => {
  it("constrói subclasse correta com status e trecho truncado", () => {
    const transitorio = erroDeStatusHttp(429, "rate limited")
    expect(transitorio).toBeInstanceOf(ErroTransitorio)
    expect(transitorio.status).toBe(429)
    expect(transitorio.message).toContain("429")
    expect(transitorio.message).toContain("rate limited")

    const permanente = erroDeStatusHttp(401, "x".repeat(500))
    expect(permanente).toBeInstanceOf(ErroPermanente)
    expect(permanente.message.length).toBeLessThanOrEqual(300)
  })
})

describe("unidades e custo (centavos inteiros)", () => {
  it("TIPOS_ADAPTER espelha o enum provedores_modelos.tipo", () => {
    expect([...TIPOS_ADAPTER]).toEqual(["llm", "image", "video", "tts"])
    expect(ehTipoAdapter("llm")).toBe(true)
    expect(ehTipoAdapter("video")).toBe(true)
    expect(ehTipoAdapter("musica")).toBe(false)
  })

  it("normaliza unidade de custo vinda do cadastro", () => {
    expect(normalizarUnidadeCusto("Tokens")).toBe("token")
    expect(normalizarUnidadeCusto("imagem")).toBe("imagem")
    expect(normalizarUnidadeCusto("segundos")).toBe("segundo")
    expect(normalizarUnidadeCusto("s")).toBe("segundo")
    expect(normalizarUnidadeCusto("caracteres")).toBe("caractere")
    expect(normalizarUnidadeCusto("palavra")).toBe("palavra")
    expect(normalizarUnidadeCusto(null)).toBe("chamada")
    expect(normalizarUnidadeCusto("")).toBe("chamada")
    expect(normalizarUnidadeCusto("call")).toBe("chamada")
    expect(normalizarUnidadeCusto("whatever")).toBe("whatever")
  })

  it("quantidadeEstimada: explícito vence; token estima do prompt; default 1", () => {
    const entrada: EntradaGeracao = { prompt: "um texto qualquer de exemplo", quantidade: 3, duracaoSegundos: 8 }
    expect(quantidadeEstimada({ unidadeCusto: "chamada" }, { ...entrada, unidadesEstimadas: 10 })).toBe(10)
    expect(quantidadeEstimada({ unidadeCusto: "imagem" }, entrada)).toBe(3)
    expect(quantidadeEstimada({ unidadeCusto: "segundo" }, entrada)).toBe(8)
    expect(quantidadeEstimada({ unidadeCusto: "token" }, { prompt: "a".repeat(400), tokensEstimados: 77 })).toBe(77)
    // sem tokensEstimados: prompt/4 + folga, sempre ≥ 1
    expect(quantidadeEstimada({ unidadeCusto: "token" }, { prompt: "a".repeat(400) })).toBe(164)
    expect(quantidadeEstimada({ unidadeCusto: "token" }, { prompt: "" })).toBeGreaterThanOrEqual(1)
    expect(quantidadeEstimada({ unidadeCusto: "caractere" }, { prompt: "abcde" })).toBe(5)
    expect(quantidadeEstimada({ unidadeCusto: "palavra" }, { prompt: "uma frase com quatro palavras" })).toBe(5)
    expect(quantidadeEstimada({ unidadeCusto: "chamada" }, { prompt: "oi" })).toBe(1)
  })

  it("quantidadeReal: usa grandeza reportada; cai para estimativa sem vazar zero", () => {
    const linha = { unidadeCusto: "token" }
    expect(quantidadeReal(linha, { artefato: "", tokensUsados: 1234 }, { prompt: "p" }, 100)).toBe(1234)
    expect(quantidadeReal(linha, { artefato: "" }, { prompt: "p" }, 100)).toBe(100)
    expect(
      quantidadeReal({ unidadeCusto: "segundo" }, { artefato: "", duracaoSegundos: 61 }, { prompt: "p" }, 60),
    ).toBe(61)
    expect(
      quantidadeReal({ unidadeCusto: "imagem" }, { artefato: ["a", "b"] }, { prompt: "p" }, 1),
    ).toBe(2)
  })

  it("custoEmCentavos: inteiro, arredonda para cima, nunca negativo", () => {
    expect(custoEmCentavos(2, 500)).toBe(1000)
    expect(custoEmCentavos(0.5, 3)).toBe(2)
    expect(custoEmCentavos(0, 10)).toBe(0)
    expect(custoEmCentavos(null, 10)).toBe(0)
    expect(custoEmCentavos(Number.NaN, 10)).toBe(0)
    expect(custoEmCentavos(2, -5)).toBe(0)
    expect(custoEmCentavos(undefined, 3)).toBe(0)
  })
})

describe("AdapterGeracao — forma do contrato", () => {
  it("implementação fake mínima satisfaz a interface (compila e roda)", async () => {
    const adapter: AdapterGeracao = {
      tipo: "image",
      provedorId: 42,
      estimarCusto: () => 7,
      gerar: async (): Promise<ResultadoGeracao> => ({
        artefato: "ZmFrZQ==",
        custoReal: 9,
        promptFinal: "ok",
      }),
    }
    expect(adapter.tipo).toBe("image")
    expect(adapter.estimarCusto({ prompt: "x" })).toBe(7)
    const saida = await adapter.gerar({ prompt: "x" })
    expect(saida.custoReal).toBe(9)
    expect(saida.promptFinal).toBe("ok")
    expect(saida.artefato).toBe("ZmFrZQ==")
  })
})
