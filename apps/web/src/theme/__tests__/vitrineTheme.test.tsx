// @vitest-environment jsdom
/**
 * Spec da subtarefa 4 — vitrineTheme (task-p16-1261).
 *
 * 1) O tema carrega a paleta corporativa da Global Tecnologia (primary
 *    #003366 / secondary #2E8BC0) com os equivalentes locais do baseTheme
 *    (shape 12, Inter) sem alterar packages/ui.
 * 2) Contraste AA dos textos sobre o gradiente hero/CTA (`primary.contrastText`
 *    branco vs. os dois stops do gradiente).
 * 3) `VitrinePublica` montada sob o tema veste a identidade sem reescrita:
 *    o gradiente do hero/CTA resolve para #00223f→#2E8BC0 e o contêiner
 *    mantém texto branco (verificado no CSS injetado + estilo computado).
 */
import "@testing-library/jest-dom/vitest"
import { render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { ThemeProvider } from "@mui/material"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { vitrineTheme } from "../vitrineTheme"
import VitrinePublica from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/screens/VitrinePublica"
import type { VitrinePublicaConteudo } from "@biblioteca-global/shared"

const estado = vi.hoisted(() => ({
  conteudo: null as unknown as VitrinePublicaConteudo,
}))

vi.mock("../../hooks/useApi", () => ({
  useApi: () => ({
    http: {
      request: async () => estado.conteudo,
    },
  }),
}))

const CONTEUDO: VitrinePublicaConteudo = {
  isaVendasAgenteId: "",
  textos: [
    { chave: "hero_titulo", secao: "hero", conteudo: "Título único do hero" },
    { chave: "hero_subtitulo", secao: "hero", conteudo: "Subtítulo único do hero" },
    { chave: "hero_cta", secao: "hero", conteudo: "Falar com a ISA" },
    { chave: "cta_titulo", secao: "cta", conteudo: "Título do CTA final" },
    { chave: "cta_texto", secao: "cta", conteudo: "Texto do CTA final" },
  ],
  metricas: [],
  faq: [],
  segmentos: [],
  planos: [],
}

/** Luminância relativa WCAG 2.x. */
function luminancia(hex: string): number {
  const canais = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
  const lin = canais.map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)))
  return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!
}

/** Razão de contraste entre dois hex (#RGB longo). */
function contraste(a: string, b: string): number {
  const la = luminancia(a)
  const lb = luminancia(b)
  const [maior, menor] = la > lb ? [la, lb] : [lb, la]
  return (maior + 0.05) / (menor + 0.05)
}

/** Todo CSS injetado pelo emotion no documento atual.
 * Em modo speedy (build não-development) o emotion insere via CSSOM
 * (insertRule) e o textContent do <style> fica vazio — nesse caso as
 * regras são lidas de sheet.cssRules. */
function cssInjetado(): string {
  return Array.from(document.querySelectorAll("style"))
    .map((s) => {
      const texto = s.textContent ?? ""
      if (texto) return texto
      return s.sheet ? Array.from(s.sheet.cssRules).map((r) => r.cssText).join("\n") : ""
    })
    .join("\n")
}

beforeEach(() => {
  estado.conteudo = CONTEUDO
})

describe("vitrineTheme — paleta corporativa Global Tecnologia", () => {
  it("define primary/dark/contrastText e secondary da marca", () => {
    expect(vitrineTheme.palette.primary.main).toBe("#003366")
    expect(vitrineTheme.palette.primary.dark).toBe("#00223f")
    expect(vitrineTheme.palette.primary.contrastText).toBe("#FFFFFF")
    expect(vitrineTheme.palette.secondary?.main).toBe("#2E8BC0")
    expect(vitrineTheme.palette.secondary?.light).toBe("#4DA8DA")
    expect(vitrineTheme.palette.background.default).toBe("#F5F7FA")
    expect(vitrineTheme.palette.background.paper).toBe("#FFFFFF")
    expect(vitrineTheme.palette.text.primary).toBe("#4A4A4A")
    expect(vitrineTheme.palette.mode).toBe("light")
  })

  it("herda os equivalentes locais do baseTheme da biblioteca (shape 12, Inter)", () => {
    expect(vitrineTheme.shape.borderRadius).toBe(12)
    expect(vitrineTheme.typography.fontFamily).toBe("Inter, system-ui, sans-serif")
  })

  it("contraste AA dos textos sobre o gradiente hero/CTA (branco nos stops)", () => {
    const branco = vitrineTheme.palette.primary.contrastText
    // Início do gradiente (#00223f) e azul institucional (#003366): AA normal ≥ 4.5.
    expect(contraste(branco, "#00223f")).toBeGreaterThanOrEqual(4.5)
    expect(contraste(branco, "#003366")).toBeGreaterThanOrEqual(4.5)
    // Terminal do gradiente (#2E8BC0): AA texto grande ≥ 3.0 (títulos 30–44px/800).
    expect(contraste(branco, "#2E8BC0")).toBeGreaterThanOrEqual(3.0)
  })
})

describe("VitrinePublica sob o vitrineTheme (identidade sem reescrita da tela)", () => {
  it("hero e CTA usam o gradiente da marca e mantêm texto branco", async () => {
    render(
      <ThemeProvider theme={vitrineTheme}>
        <MemoryRouter initialEntries={["/vitrine-ia"]}>
          <VitrinePublica />
        </MemoryRouter>
      </ThemeProvider>,
    )
    const hero = await screen.findByTestId("secao-hero")
    expect(screen.getByTestId("secao-cta")).toBeInTheDocument()

    // O CSS gerado pela sx da própria tela (tema plugável) resolve para a marca.
    // O CSSOM serializa as cores como rgb() — equivalentes exatos dos hex
    // (#00223f = rgb(0, 34, 63); #2E8BC0 = rgb(46, 139, 192)); ambos aceitos.
    const css = cssInjetado()
    expect(css).toMatch(/linear-gradient\(160deg,\s*(?:#00223f|rgb\(0,\s*34,\s*63\))\s+0%,\s*(?:#2E8BC0|rgb\(46,\s*139,\s*192\))\s+100%\)/)
    // O contêiner do gradiente permanece com texto primary.contrastText (AA).
    expect(window.getComputedStyle(hero).color).toBe("rgb(255, 255, 255)")
  })
})
