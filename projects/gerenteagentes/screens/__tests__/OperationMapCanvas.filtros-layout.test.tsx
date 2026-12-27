// @vitest-environment jsdom
/**
 * Regressão do layout da barra de filtros do Mapa da operação (task-p2-1367 / subtarefa 2408).
 * Cobre o desenho entregue na seq 1: faixa própria de chips agrupados por categoria
 * (Estado | Prioridade), rótulos curtos sem repetição da palavra "Prioridade" ("Alta"/"Média"/"Baixa"),
 * botão de filtros como indicador de estado ("Ocultar filtros" ↔ "Mostrar filtros") e abas curtas
 * "Mapa"/"Lista". Garante que os chips continuam disparando os callbacks de filtro corretos,
 * inclusive o desmarque (toggle off) quando o pai devolve o estado via prop `filtros`.
 */
import { describe, expect, it } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import * as React from "react"

import OperationMapCanvas from "../OperationMapCanvas"
type FiltrosLike = Parameters<NonNullable<React.ComponentProps<typeof OperationMapCanvas>["onFiltrosChange"]>>[0]
// Tipo marcador para os payloads de filtro capturados pelos testes.
type CapturedFilters = Record<string, unknown>

function TestHarness({ captured }: { captured: CapturedFilters[] }) {
  // Harness controlado: mantém o próprio estado de filtros e o re-injeta na prop `filtros`,
  // reproduzindo o comportamento real do OperationMapScreen. Sem isso, um segundo clique sobre o
  // mesmo chip veria sempre EMPTY_FILTERS (closure obsoleto) e o toggle-off nunca ocorreria.
  const [filtersState, setFiltersState] = React.useState<FiltrosLike>({ busca: "", status: [], projetoId: "", prioridade: "" })
  return <OperationMapCanvas tarefas={[]} selectedTaskId="" projetos={[{ id: 1, nome: "Projeto X" }]} motorActivities={[]} onSelectTask={() => {}} filtros={filtersState} onFiltrosChange={(next) => { captured.push(next as CapturedFilters); setFiltersState(next as FiltrosLike) }} />
}

describe("OperationMapCanvas — layout dos filtros rápidos", () => {
  it("exibe rótulos de grupo 'Estado' e 'Prioridade'", () => {
    render(<TestHarness captured={[]} />)

    const quickFilters = screen.getByTestId("operation-map-quick-filters")
    expect(within(quickFilters).getByText("Estado")).toBeInTheDocument()
    expect(within(quickFilters).getByText("Prioridade")).toBeInTheDocument()
  })

  it("usa rótulos curtos nos chips de prioridade ('Alta', 'Média', 'Baixa') sem repetir a palavra 'Prioridade'", () => {
    render(<TestHarness captured={[]} />)

    const quickFilters = screen.getByTestId("operation-map-quick-filters")
    for (const label of ["Alta", "Média", "Baixa"]) {
      // O texto do chip é exatamente o rótulo curto; nenhum pode conter a palavra redundante.
      const chipLabel = Array.from(quickFilters.querySelectorAll(".MuiChip-label"))
        .find(el => el.textContent?.trim().toLowerCase() === label.toLowerCase())
      if (!chipLabel) throw new Error(`chip '${label}' não encontrado na faixa de filtros`)
      expect(chipLabel.textContent!.trim()).not.toContain("Prioridade")
      expect(chipLabel.textContent!.trim()).toBe(label)
    }

    // Acentuação correta: nunca deve existir a forma antiga sem acento nem prefixos longos.
    expect(screen.queryByText(/prioridade\s+(alta|media|baixa)/i)).toBeNull()
  })

  it("botão alterna entre 'Ocultar filtros' e 'Mostrar filtros' com aria-expanded consistente", async () => {
    render(<TestHarness captured={[]} />)

    let btn = screen.getByRole("button", { name: /ocultar filtros/i }) as HTMLButtonElement | null
    if (!btn) throw new Error("botão inicial 'Ocultar filtros' não encontrado")
    expect(btn.getAttribute("aria-expanded")).toBe("true")

    fireEvent.click(btn)

    await waitFor(() => {
      btn = screen.queryByRole("button", { name: /mostrar filtros/i }) || null
      if (!btn) throw new Error("botão pós-clique 'Mostrar filtros' não encontrado")
      expect(btn.textContent).toContain("Mostrar filtros")
      expect(btn.getAttribute("aria-expanded")).toBe("false")
    })

    // Reabrir volta ao estado original (indicador de estado claro nos dois sentidos).
    fireEvent.click(btn)
    await waitFor(() => {
      const reopened = screen.getByRole("button", { name: /ocultar filtros/i }) as HTMLButtonElement | null
      if (!reopened) throw new Error("botão reaberto 'Ocultar filtros' não encontrado")
      expect(reopened.getAttribute("aria-expanded")).toBe("true")
    })
  })

  it("tabs usam rótulo curto ('Mapa', 'Lista') — nunca repetem o título da seção", () => {
    render(<TestHarness captured={[]} />)

    const tablist = screen.getByRole("tablist", { name: /visualiza/i }) || document.querySelector('[role="tablist"]') as HTMLElement | undefined
    if (!tablist) throw new Error("barra de abas (role=tablist) não encontrada")

    const tabNames = within(tablist as HTMLElement).getAllByRole("tab").map(el => el.textContent?.trim().toLowerCase() ?? "")
    expect(tabNames.some(name => name === "mapa")).toBe(true)
    expect(tabNames.some(name => name === "lista")).toBe(true)

    // O separador NÃO pode repetir o título principal da secção.
    for (const name of tabNames) {
      expect(name).not.toContain("mapa da opera")
    }
  })

  it("chips de status/prioridade disparam os callbacks corretos via onFiltrosChange (incluindo toggle off)", async () => {
    const captured: CapturedFilters[] = []
    render(<TestHarness captured={captured} />)

    // Marca 'Em execução' → callback recebe status ["active"].
    fireEvent.click(screen.getByRole("button", { name: /em execução/i }))
    await waitFor(() => expect(captured.at(-1)?.status).toEqual(["active"]))

    // Desmarca 'Em execução' → volta para [].
    fireEvent.click(screen.getByRole("button", { name: /em execução/i }))
    await waitFor(() => expect(captured.at(-1)?.status).toEqual([]))

    // Marca prioridade Alta → callback recebe prioridade "alta".
    fireEvent.click(within(screen.getByTestId("operation-map-quick-filters")).getByRole("button", { name: /^alta$/i }))
    await waitFor(() => expect(captured.at(-1)?.prioridade).toBe("alta"))

    // Desmarca Alta → volta para "".
    fireEvent.click(within(screen.getByTestId("operation-map-quick-filters")).getByRole("button", { name: /^alta$/i }))
    await waitFor(() => expect(captured.at(-1)?.prioridade).toBe(""))
  })
})
