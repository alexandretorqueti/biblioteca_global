// @vitest-environment jsdom
/**
 * Fechar/reabrir da janela da ISA de vendas (macro "ISA na tela de venda" —
 * subtarefa 1).
 *
 * Cobre o WidgetIsaVendas isolado:
 * - aberto por padrão, com botão de fechar sobre a janela e sem bolha;
 * - fechar ⇒ iframe permanece no DOM com display:none (conversa e ponte
 *   postMessage preservadas — nunca desmontar) e bolha de reabertura surge;
 * - reabrir ⇒ o MESMO iframe (mesmo nó, mesmo src, sem remontagem/recarga)
 *   volta visível e a bolha some;
 * - gate de fase intocado: agenteId vazio/só-espaços ⇒ nenhum elemento
 *   `widget-isa*` no DOM;
 * - geometria: janela fixa no canto inferior direito, zIndex 1200 e
 *   maxWidth responsive; bolha no mesmo canto com zIndex 1200.
 */
import "@testing-library/jest-dom/vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it } from "vitest"
import { WidgetIsaVendas, srcWidgetIsa } from "../widget-isa"

describe("WidgetIsaVendas — fechar e reabrir a janela", () => {
  it("renderiza aberto por padrão com botão de fechar e sem bolha", async () => {
    render(<WidgetIsaVendas agenteId="isa-vendas-9" />)
    const iframe = await screen.findByTestId("widget-isa-vendas")
    expect(iframe).toBeVisible()
    expect(iframe).toHaveAttribute("src", "/vitrine-ia/agente/isa-vendas-9")
    expect(screen.getByTestId("widget-isa-fechar")).toBeInTheDocument()
    expect(screen.queryByTestId("widget-isa-abrir")).not.toBeInTheDocument()
  })

  it("fechar oculta o iframe com display:none (sem desmontar) e mostra a bolha", async () => {
    render(<WidgetIsaVendas agenteId="isa-vendas-9" />)
    const iframe = await screen.findByTestId("widget-isa-vendas")
    await userEvent.click(screen.getByTestId("widget-isa-fechar"))

    expect(iframe).toBeInTheDocument() // nunca desmonta — ponte preservada
    expect(iframe).not.toBeVisible()
    expect(iframe).toHaveStyle({ display: "none" })
    expect(screen.queryByTestId("widget-isa-fechar")).not.toBeInTheDocument()

    const bolha = screen.getByTestId("widget-isa-abrir")
    expect(bolha).toBeInTheDocument()
    expect(bolha).toHaveAccessibleName("Abrir conversa com a atendente")
    expect(bolha).toHaveStyle({
      position: "fixed",
      right: "16px",
      bottom: "16px",
      zIndex: "1200",
    })
  })

  it("reabrir restaura o MESMO iframe (mesmo src, sem remontagem) e remove a bolha", async () => {
    render(<WidgetIsaVendas agenteId="isa-vendas-9" />)
    const iframe = screen.getByTestId("widget-isa-vendas")
    const srcAntes = iframe.getAttribute("src")

    await userEvent.click(screen.getByTestId("widget-isa-fechar"))
    await userEvent.click(screen.getByTestId("widget-isa-abrir"))

    expect(screen.getByTestId("widget-isa-vendas")).toBe(iframe) // mesmo nó DOM
    expect(iframe).toHaveAttribute("src", srcAntes)
    expect(iframe).toHaveAttribute("src", srcWidgetIsa("isa-vendas-9"))
    expect(iframe).toBeVisible()
    expect(iframe).toHaveStyle({ display: "block" })
    expect(screen.queryByTestId("widget-isa-abrir")).not.toBeInTheDocument()
    expect(screen.getByTestId("widget-isa-fechar")).toBeInTheDocument()
  })

  it("gate de fase: agenteId vazio ou só-espaços ⇒ nenhum elemento widget-isa* no DOM", () => {
    for (const agenteId of ["", "   "]) {
      const { unmount } = render(<WidgetIsaVendas agenteId={agenteId} />)
      expect(screen.queryByTestId(/^widget-isa/)).toBeNull()
      unmount()
    }
  })

  it("geometria da janela: fixa no canto inferior direito, zIndex 1200 e maxWidth responsive", async () => {
    render(<WidgetIsaVendas agenteId="isa-vendas-9" />)
    const iframe = (await screen.findByTestId(
      "widget-isa-vendas",
    )) as HTMLIFrameElement
    const janela = screen.getByTestId("widget-isa-janela")

    expect(janela).toHaveStyle({
      position: "fixed",
      right: "16px",
      bottom: "16px",
      zIndex: "1200",
    })
    expect(iframe).toHaveStyle({ width: "370px", height: "540px" })
    // O jsdom normaliza `calc()` no computed style; a declaração inline é a
    // garantia do maxWidth responsive.
    expect(iframe.style.maxWidth).toBe("calc(100vw - 32px)")
  })
})
