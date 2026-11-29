// @vitest-environment node
/**
 * Testes do compositor do TOOLS.md (macro #10, posição 8/11 — subtarefa 1).
 * REQ-F-019, REQ-I-004.
 *
 * O conteúdo propagado ao agente é o contrato de comportamento do canal:
 * alcance + números, determinístico, marcado por versão, e SEMPRE um único
 * arquivo (TOOLS.md) — os 5 contextos do provisionamento permanecem porque
 * o PUT do console é aditivo por arquivo e nunca enviamos os demais nomes.
 */
import { describe, expect, it } from "vitest"
import { comporToolsWhatsapp, MARCADOR_BLOCO_ALCANCE } from "../tools-whatsapp"

describe("comporToolsWhatsapp", () => {
  it("'todos' → texto de atendimento irrestrito, sem lista", () => {
    const conteudo = comporToolsWhatsapp({ alcance: "todos", numerosPermitidos: [] })
    expect(conteudo).toContain("**todos**")
    expect(conteudo).toContain("qualquer número")
    expect(conteudo).toContain(MARCADOR_BLOCO_ALCANCE)
    expect(conteudo).not.toMatch(/^- \+/)
  })

  it("'whitelist' → números E.164 ordenados e deduplicados, um por linha", () => {
    const conteudo = comporToolsWhatsapp({
      alcance: "whitelist",
      numerosPermitidos: ["+5521988887777", "+5511999998888", "+5521988887777"],
    })
    expect(conteudo).toContain("**whitelist**")
    expect(conteudo).toContain("APENAS")
    const linhas = conteudo.split("\n").filter((l) => l.startsWith("- +"))
    expect(linhas).toEqual(["- +5511999998888", "- +5521988887777"])
  })

  it("lista em string JSON (coluna crua do driver) também renderiza", () => {
    const conteudo = comporToolsWhatsapp({
      alcance: "whitelist",
      numerosPermitidos: '["+5511999998888"]',
    })
    expect(conteudo).toContain("- +5511999998888")
  })

  it("determinístico: mesmas entradas → arquivo idêntico ( PUT é idempotente )", () => {
    const params = {
      alcance: "whitelist" as const,
      numerosPermitidos: ["+5531977776666", "+5511999998888"],
    }
    expect(comporToolsWhatsapp(params)).toBe(comporToolsWhatsapp(params))
  })

  it("whitelist com lista efetivamente vazia não inventa números", () => {
    const conteudo = comporToolsWhatsapp({ alcance: "whitelist", numerosPermitidos: null })
    expect(conteudo).toContain("**whitelist**")
    expect(conteudo).toContain("(nenhum)")
  })
})
