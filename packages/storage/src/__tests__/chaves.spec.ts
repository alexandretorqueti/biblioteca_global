// @vitest-environment node
/**
 * Chaves canônicas (macro #11, subtarefa 5): formatos
 * `peca/{pecaId}/rev/{N}/{arquivo}` e `asset/{assetId}/{arquivo}`,
 * sanitização de nome e guarda de traversal.
 */
import { describe, expect, it } from "vitest"
import {
  chaveAsset,
  chavePeca,
  nomeArquivoSeguro,
  prefixoRevsPeca,
  revDaChavePeca,
  validarChave,
} from "../chaves"
import { ChaveInvalidaError } from "../tipos"

describe("chaves canônicas", () => {
  it("monta as formas canônicas", () => {
    expect(chavePeca(42, 1, "final.mp4")).toBe("peca/42/rev/1/final.mp4")
    expect(chaveAsset(7, "praia.png")).toBe("asset/7/praia.png")
    expect(prefixoRevsPeca(42)).toBe("peca/42/rev/")
    expect(revDaChavePeca("peca/42/rev/3/final.mp4")).toBe(3)
    expect(revDaChavePeca("asset/1/x.png")).toBeNull()
  })

  it("sanitiza nomes com path traversal e caracteres estranhos", () => {
    expect(nomeArquivoSeguro("../../../etc/passwd")).toBe("passwd")
    expect(nomeArquivoSeguro("a b/ç.txt")).toBe("_.txt")
    expect(nomeArquivoSeguro("")).toBe("arquivo")
    expect(chavePeca(1, 1, "../../x.mp4")).toBe("peca/1/rev/1/x.mp4")
  })

  it("rejeita ids/revs não positivos e chaves com segmentos proibidos", () => {
    expect(() => chavePeca(0, 1, "x")).toThrow(ChaveInvalidaError)
    expect(() => chavePeca(1, 0, "x")).toThrow(ChaveInvalidaError)
    expect(() => chaveAsset(-2, "x")).toThrow(ChaveInvalidaError)
    expect(() => validarChave("a/../b")).toThrow(ChaveInvalidaError)
    expect(() => validarChave("/absoluta")).toThrow(ChaveInvalidaError)
    expect(() => validarChave("com query?x=1")).toThrow(ChaveInvalidaError)
    expect(() => validarChave("a".repeat(1025))).toThrow(ChaveInvalidaError)
    expect(validarChave("peca/1/rev/1/final.mp4")).toBe("peca/1/rev/1/final.mp4")
  })
})
