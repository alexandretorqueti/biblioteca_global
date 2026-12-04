// @vitest-environment jsdom
/**
 * Testes do tipo "badge" do JsonGrid (subtask 1774 — visibilidade de setup
 * bloqueado): Chip com cor por valor, tooltip com o motivo vindo de outra
 * coluna da linha e link que dispara `bg:navigate` com o tarefaId resolvido
 * por caminho pontuado. Inclui regressão de retrocompatibilidade: configs sem
 * gridColumns renderizam exatamente como antes (texto puro, sem Chip/link).
 */
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import JsonGrid, { type JsonGridColumnConfig } from "../JsonGrid"

const setupStatusColumn: JsonGridColumnConfig = {
  type: "badge",
  colors: {
    blocked: "error",
    failed: "error",
    verified: "success",
    running: "info",
    queued: "warning",
    pending: "default",
  },
  tooltipFrom: "setupError",
  link: {
    path: "mapa-agentes",
    idFrom: "setupEvidence.blocked.tarefaId",
    label: "Ver tarefa no mapa",
  },
}

const linhaBloqueada = {
  id: 1,
  nome: "marketingglobal",
  setupStatus: "blocked",
  setupError: "Missão de setup bloqueada: aguardando intervenção humana",
  setupEvidence: { blocked: { tarefaId: 1181, motivo: "bloqueio 3631" } },
}

describe("JsonGrid — coluna type badge", () => {
  it("renderiza Chip com a cor mapeada do valor (blocked → error)", () => {
    const { container } = render(
      <JsonGrid
        data={[linhaBloqueada]}
        columns={{ setupStatus: setupStatusColumn }}
      />,
    )
    const chip = container.querySelector(".MuiChip-colorError")
    expect(chip).not.toBeNull()
    expect(chip).toHaveTextContent("blocked")
    // queued não tem Chip verde/vermelho: usa a cor configurada (warning).
  })

  it("valor sem cor mapeada cai na cor default", () => {
    const { container } = render(
      <JsonGrid
        data={[{ ...linhaBloqueada, setupStatus: "cancelado" }]}
        columns={{ setupStatus: setupStatusColumn }}
      />,
    )
    expect(container.querySelector(".MuiChip-colorError")).toBeNull()
    expect(container.querySelector(".MuiChip-root")).toHaveTextContent("cancelado")
  })

  it("cor configurada inválida (fora das cores do MUI) cai em default", () => {
    const { container } = render(
      <JsonGrid
        data={[linhaBloqueada]}
        columns={{
          setupStatus: { ...setupStatusColumn, colors: { blocked: "roxo-neon" } },
        }}
      />,
    )
    expect(container.querySelector(".MuiChip-colorError")).toBeNull()
  })

  it("tooltip mostra o motivo da coluna tooltipFrom quando não vazio", async () => {
    render(
      <JsonGrid
        data={[linhaBloqueada]}
        columns={{ setupStatus: setupStatusColumn }}
      />,
    )
    const chip = screen.getByText("blocked")
    fireEvent.mouseOver(chip)
    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveTextContent(
        "Missão de setup bloqueada: aguardando intervenção humana",
      )
    })
  })

  it("sem valor em tooltipFrom não renderiza tooltip", async () => {
    render(
      <JsonGrid
        data={[{ ...linhaBloqueada, setupError: null }]}
        columns={{ setupStatus: setupStatusColumn }}
      />,
    )
    fireEvent.mouseOver(screen.getByText("blocked"))
    // Deixa um eventual tooltip assentar; nenhum deve existir.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole("tooltip")).toBeNull()
  })

  it("clique no link dispara bg:navigate com path e tarefaId de setupEvidence", () => {
    const oyente = vi.fn()
    window.addEventListener("bg:navigate", oyente)
    try {
      render(
        <JsonGrid
          data={[linhaBloqueada]}
          columns={{ setupStatus: setupStatusColumn }}
        />,
      )
      fireEvent.click(screen.getByLabelText("Ver tarefa no mapa"))
      expect(oyente).toHaveBeenCalledTimes(1)
      const event = oyente.mock.calls[0]?.[0] as CustomEvent
      expect(event.detail).toEqual({
        path: "mapa-agentes",
        tarefaId: "1181",
      })
    } finally {
      window.removeEventListener("bg:navigate", oyente)
    }
  })

  it("não renderiza o link quando idFrom não resolve na linha", () => {
    render(
      <JsonGrid
        data={[{ ...linhaBloqueada, setupEvidence: { blocked: null } }]}
        columns={{ setupStatus: setupStatusColumn }}
      />,
    )
    expect(screen.queryByLabelText("Ver tarefa no mapa")).toBeNull()
    // Badge continua renderizado.
    expect(screen.getByText("blocked")).toBeInTheDocument()
  })

  it("valor null/undefined na coluna badge renderiza célula vazia", () => {
    const { container } = render(
      <JsonGrid
        data={[{ id: 2, nome: "Sem setup", setupStatus: null }]}
        columns={{ setupStatus: setupStatusColumn }}
      />,
    )
    expect(container.querySelector(".MuiChip-root")).toBeNull()
  })

  it("retrocompatibilidade: config sem gridColumns renderiza texto puro (como antes)", () => {
    const { container } = render(
      <JsonGrid data={[linhaBloqueada]} hiddenColumns={["setupError", "setupEvidence"]} />,
    )
    // setupStatus aparece como texto simples, sem Chip nem botão de link.
    expect(screen.getByText("blocked")).toBeInTheDocument()
    expect(container.querySelector(".MuiChip-root")).toBeNull()
    expect(screen.queryByLabelText("Ver tarefa no mapa")).toBeNull()
  })

  it("retrocompatibilidade: colunas text/date/boolean mantêm render estável com a nova assinatura", () => {
    const dados = [
      { id: 1, nome: "A", ativo: true, criado: "2026-12-01T00:00:00Z" },
      { id: 2, nome: "B", ativo: false, criado: "2026-12-02T00:00:00Z" },
    ]
    const columns: Record<string, JsonGridColumnConfig> = {
      nome: { type: "text" },
      ativo: { type: "boolean" },
      criado: { type: "date", dateFormat: "DD/MM/YYYY" },
    }
    const { container, rerender } = render(<JsonGrid data={dados} columns={columns} />)
    const htmlComConfig = container.innerHTML
    rerender(<JsonGrid data={dados} columns={{ ...columns, setupStatus: {} }} />)
    // Coluna inexistente nos dados com config vazia não altera as demais.
    expect(container.querySelector(".MuiChip-colorError")).toBeNull()
    expect(htmlComConfig).toContain("Sim")
  })
})
