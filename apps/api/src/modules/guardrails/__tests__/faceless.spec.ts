// @vitest-environment node
/**
 * Spec do validador faceless puro (macro #11, guard-rails, subtarefa 1).
 * Cobre os critérios de aceite da validação: caixa/acento/plural simples no
 * prompt pegos pela normalização, fronteira de palavra, termosEncontrados
 * exatos, lista limpa passando e fallback documentado quando /config está
 * vazio/ausente.
 */
import { describe, expect, it } from "vitest"
import {
  normalizarTextoPtBr,
  regexTermoBloqueado,
  termosEfetivosBloqueados,
  validarFaceless,
} from "../faceless"
import { TERMOS_FACELESS_FALLBACK } from "../tipos"

describe("normalizarTextoPtBr", () => {
  it("remove caixa, acentos e espaços múltiplos", () => {
    expect(normalizarTextoPtBr("  FUNDADOR  ")).toBe("fundador")
    expect(normalizarTextoPtBr("Conteúdo do Coração")).toBe("conteudo do coracao")
    expect(normalizarTextoPtBr("ÁÉÍÓÚÃÕÇ")).toBe("aeiouaoc")
  })
})

describe("validarFaceless — termos de /config", () => {
  it("pega caixa e forma do termo 'fundador' (aceite: Fundador/FUNDADOR/fundador)", () => {
    for (const prompt of [
      "Mostre o Fundador no início do vídeo",
      "CLOSE DO FUNDADOR APRESENTANDO O PRODUTO",
      "cena com o fundador acenando",
    ]) {
      const r = validarFaceless(prompt, ["fundador"])
      expect(r.bloqueado, prompt).toBe(true)
      expect(r.termosEncontrados, prompt).toEqual(["fundador"])
    }
  })

  it("pega acento no prompt e na lista (mesma forma normalizada)", () => {
    expect(validarFaceless("narrAÇÃO com CONTEÚDO do áudio", ["conteúdo"]).bloqueado).toBe(true)
    expect(validarFaceless("cena do Audio gravado", ["áudio"]).bloqueado).toBe(true)
    expect(validarFaceless("tom institucional", ["âmbito", "ritmo"]).bloqueado).toBe(false)
  })

  it("pega plural simples no prompt ('fundadores', 'rostos')", () => {
    expect(validarFaceless("planos dos fundadores da empresa", ["fundador"]).bloqueado).toBe(true)
    expect(validarFaceless("close em vários rostos humanos", ["rosto"]).bloqueado).toBe(true)
    const r = validarFaceless("OS FUNDADORES", ["fundador"])
    expect(r.correspondencias[0]?.trecho).toBe("fundadores")
  })

  it("respeita fronteira de palavra (sem falso-positivo por substring)", () => {
    // 'voz' não casa dentro de 'vozinha'/'revoz'; 'fundador' não casa em
    // 'suprafundador' (palavra colada) — só em termo isolado.
    expect(validarFaceless("a vozinha do narrador sintético", ["voz"]).bloqueado).toBe(false)
    expect(validarFaceless("efeito revenso no áudio", ["voz"]).bloqueado).toBe(false)
    // mas o plural regular casa:
    expect(validarFaceless("diversas vozes aparecem", ["voz"]).bloqueado).toBe(true)
  })

  it("prompt limpo passa sem bloqueio (aceite)", () => {
    const r = validarFaceless(
      "tipografia animada, produto como protagonista, sem pessoas",
      ["fundador", "rosto", "voz", "aparecer"],
    )
    expect(r).toEqual({
      bloqueado: false,
      termosEncontrados: [],
      correspondencias: [],
    })
  })

  it("termosEncontrados lista exatamente os termos casados, dedup, forma original", () => {
    const r = validarFaceless(
      "O Fundador mostra o rosto e FUNDADORES aparecem",
      ["Fundador", "fundador", "rosto", "voz"],
    )
    expect(r.bloqueado).toBe(true)
    expect(r.termosEncontrados).toEqual(["Fundador", "rosto"])
  })

  it("ignora entradas inválidas da lista sem quebrar", () => {
    const r = validarFaceless(
      "cena limpa de tipografia",
      ["", "   ", null, undefined, 42, {}] as unknown as string[],
    )
    expect(r.bloqueado).toBe(false)
  })

  it("escapa metacacteres de regex no termo", () => {
    expect(validarFaceless("promoção 50% (off) no final", ["50% (off)"]).bloqueado).toBe(true)
    expect(validarFaceless("50 por cento off", ["50% (off)"]).bloqueado).toBe(false)
  })
})

describe("validarFaceless — fallback documentado (config ausente/vazio)", () => {
  it("lista ausente (null) mantém a checagem de fallback", () => {
    expect(validarFaceless("close no rosto do Fundador", null).bloqueado).toBe(true)
    expect(validarFaceless("narração com a Voz do Alexandre", null).bloqueado).toBe(true)
    // 'fundador' sozinho NÃO está no fallback — sem lista, não bloqueia:
    expect(validarFaceless("o fundador aparece", null).bloqueado).toBe(false)
  })

  it("lista vazia em /config = validator não bloqueia por lista, fallback segue", () => {
    const r = validarFaceless("aparece o rosto do fundador", [])
    expect(r.bloqueado).toBe(true)
    expect(r.termosEncontrados).toEqual(["rosto do fundador"])
    expect(validarFaceless("slide de produto", []).bloqueado).toBe(false)
  })

  it("lista presente é aditiva ao fallback (política não é desligável)", () => {
    const r = validarFaceless(
      "o fundador fala com a voz do alexandre na abertura",
      ["fundador"],
    )
    expect(r.bloqueado).toBe(true)
    expect(r.termosEncontrados).toEqual(["fundador", "voz do Alexandre"])
  })

  it("fallback deduplica com a config preservando a forma do config", () => {
    const efetivos = termosEfetivosBloqueados(["Rosto do FUNDADOR"])
    // o termo equivalente do fallback sai; o restante do fallback permanece
    expect(efetivos).toEqual(["Rosto do FUNDADOR", "voz do Alexandre"])
    expect(efetivos).toHaveLength(TERMOS_FACELESS_FALLBACK.length)
  })
})

describe("regexTermoBloqueado", () => {
  it("casa termo com fronteiras e plural simples", () => {
    const re = regexTermoBloqueado("voz do alexandre")
    expect("a voz do alexandre falou".match(re)).toEqual(["voz do alexandre"])
    expect("vozdoalexandre".match(re)).toBeNull()
  })
})
