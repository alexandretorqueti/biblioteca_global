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
import { bibliotecaThemes } from "@biblioteca-global/ui"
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
