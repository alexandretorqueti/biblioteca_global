// @vitest-environment jsdom
/**
 * Spec da subtarefa 4 — wiring do tema nas rotas públicas (task-p16-1261).
 *
 * As 4 rotas públicas da vitrine (/vitrine-ia, /vitrine-ia/pedido,
 * /vitrine-ia/pedido/:token, /vitrine-ia/agente/:agenteId) renderizam sob o
 * vitrineTheme via ThemeProvider aninhado no AppRoutes. As telas são
 * substituídas por sondas que expõem o tema ativo (useTheme) — assim o teste
 * prova o envelope de tema por rota sem depender de fetch/estado das telas.
 *
 * Também deixa explícito que os temas da plataforma (bibliotecaThemes
 * 'claro'/'escuro', usados em /login, /select, /app) seguem intactos.
 */
import "@testing-library/jest-dom/vitest"
import { render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { describe, expect, it, vi } from "vitest"
import { BibliotecaThemeProvider, bibliotecaThemes } from "@biblioteca-global/ui"
import { AppRoutes } from "../AppRoutes"

// Sonda: expõe o palette ativo do tema. Factory com importações preguiçosas;
// chamadas literais no topo porque vi.mock é içado acima dos imports.
async function fabricaSonda() {
  const { createElement } = await import("react")
  const { useTheme } = await import("@mui/material/styles")
  const Sonda = () => {
    const tema = useTheme()
    return createElement("div", {
      "data-testid": "sonda-tema",
      "data-primary": tema.palette.primary.main,
      "data-secondary": tema.palette.secondary?.main ?? "",
      "data-fundo": tema.palette.background.default,
      "data-contraste": tema.palette.primary.contrastText,
    })
  }
  return { default: Sonda }
}

vi.mock("../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/screens/VitrinePublica", fabricaSonda)
vi.mock("../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/screens/PedidoCompra", fabricaSonda)
vi.mock("../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/screens/PedidoAcompanhamento", fabricaSonda)
vi.mock("../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/screens/AgentePublica", fabricaSonda)

function rota(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <AppRoutes />
    </MemoryRouter>,
  )
  return screen.getByTestId("sonda-tema")
}

describe("AppRoutes — tema da vitrine nas 4 rotas públicas", () => {
  it.each([
    "/vitrine-ia",
    "/vitrine-ia/pedido",
    "/vitrine-ia/pedido/abc123",
    "/vitrine-ia/agente/42",
  ])("%s renderiza sob o vitrineTheme", (path) => {
    const sonda = rota(path)
    expect(sonda).toHaveAttribute("data-primary", "#003366")
    expect(sonda).toHaveAttribute("data-secondary", "#2E8BC0")
    expect(sonda).toHaveAttribute("data-fundo", "#F5F7FA")
    expect(sonda).toHaveAttribute("data-contraste", "#FFFFFF")
  })
})

describe("Temas da plataforma inalterados (claro/escuro seguem os mesmos)", () => {
  it("bibliotecaThemes mantém as cores originais do packages/ui", () => {
    expect(bibliotecaThemes.claro.palette.primary.main).toBe("#6366f1")
    expect(bibliotecaThemes.escuro.palette.primary.main).toBe("#818cf8")
    expect(bibliotecaThemes.claro.palette.background.default).toBe("#f8fafc")
    expect(bibliotecaThemes.escuro.palette.background.default).toBe("#0f172a")
  })
})

/**
 * Canvas claro nas rotas públicas (erro de cores relatado em 2026-12-13).
 *
 * O CssBaseline do tema externo (plataforma, default "escuro") pinta html/
 * body com a paleta escura; o envelope da vitrine precisa repintar o canvas
 * com fundo claro, tinta herdada clara e `color-scheme: light` — com
 * `!important` para vencer o baseline externo independente da ordem de
 * injeção do emotion. O host roda emotion em modo speedy (textContent
 * vazio), então as regras são lidas de sheet.cssRules; jsdom serializa hex
 * como rgb(), por isso os padrões aceitam ambos os formatos.
 */
function cssInjetado(): string {
  return Array.from(document.querySelectorAll("style"))
    .map((s) => {
      const texto = s.textContent ?? ""
      if (texto.trim().length > 0) return texto
      return s.sheet ? Array.from(s.sheet.cssRules).map((r) => r.cssText).join("\n") : ""
    })
    .join("\n")
}

describe("AppRoutes — canvas claro nas rotas públicas da vitrine", () => {
  it("/vitrine-ia/pedido sob tema externo 'escuro' repinta html/body com a paleta clara e color-scheme light", () => {
    const handle = render(
      <BibliotecaThemeProvider initialTheme="escuro">
        <MemoryRouter initialEntries={["/vitrine-ia/pedido"]}>
          <AppRoutes />
        </MemoryRouter>
      </BibliotecaThemeProvider>,
    )
    // Sonda confirma o tema aninhado da vitrine ativo.
    expect(handle.getByTestId("sonda-tema")).toHaveAttribute("data-fundo", "#F5F7FA")

    const css = cssInjetado().toLowerCase()
    expect(css).toMatch(/background-color:\s*(?:#f5f7fa|rgb\(245,\s*247,\s*250\))\s*!important/)
    expect(css).toMatch(/color:\s*(?:#4a4a4a|rgb\(74,\s*74,\s*74\))\s*!important/)
    expect(css).toMatch(/color-scheme:\s*light\s*!important/)
    handle.unmount()
  })

  it("rota fora da vitrine (/politica-privacidade) não recebe o canvas claro forçado", () => {
    const handle = render(
      <BibliotecaThemeProvider initialTheme="escuro">
        <MemoryRouter initialEntries={["/politica-privacidade"]}>
          <AppRoutes />
        </MemoryRouter>
      </BibliotecaThemeProvider>,
    )
    const css = cssInjetado().toLowerCase()
    expect(css).not.toMatch(/color-scheme:\s*light\s*!important/)
    handle.unmount()
  })
})
