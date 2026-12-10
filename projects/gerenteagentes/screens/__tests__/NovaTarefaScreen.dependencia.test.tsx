// @vitest-environment jsdom
/**
 * Propagação externalId/createdAt na NovaTarefaScreen (task-p2-1265 / subtarefa 2).
 *
 * A tela busca `/api/gerenteagentes/tarefas-com-status` por projeto e repassa as
 * linhas ao TarefaForm. Sem propagar `externalId`/`createdAt` para o estado
 * `tarefas`, o campo "Depende das tarefas" perderia o código no rótulo e a
 * ordenação mais-nova→mais-antiga. Este teste fixa esse contrato de mapeamento.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider, clearCustomScreens } from "@biblioteca-global/ui"

import NovaTarefaScreen from "../NovaTarefaScreen"

const mockFetch = vi.fn()

const linhasTarefas = [
  { id: 11, titulo: "Mais nova", projetoId: 2, status: "planned", externalId: "task-p2-1011", createdAt: "2026-12-08T10:00:00Z" },
  { id: 10, titulo: "Mais antiga", projetoId: 2, status: "running", externalId: "task-p2-1010", createdAt: "2026-12-02T10:00:00Z" },
  { id: 12, titulo: "Concluída", projetoId: 2, status: "completed", externalId: "task-p2-1012", createdAt: "2026-12-09T10:00:00Z" },
]

function instalarMockFetch() {
  mockFetch.mockImplementation(async (url: unknown) => {
    const u = String(url)
    if (u.includes("projetos_captados")) {
      return { ok: true, status: 200, json: async () => ({ items: [{ id: 2, nome: "Gerente Agentes", ativo: true }] }) }
    }
    if (u.includes("tarefas-com-status")) {
      return { ok: true, status: 200, json: async () => linhasTarefas }
    }
    return { ok: true, status: 200, json: async () => ({ items: [] }) }
  })
}

function comboboxDoCampo(testId: string): HTMLElement {
  const input = screen.getByTestId(testId)
  const combobox = input.previousElementSibling as HTMLElement | null
  if (!combobox) throw new Error("combobox do campo não encontrado: " + testId)
  return combobox
}

describe("NovaTarefaScreen — opções de dependência", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", mockFetch)
    mockFetch.mockReset()
    instalarMockFetch()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    clearCustomScreens()
  })

  it("repassa externalId e createdAt ao formulário: código no rótulo, ordem desc, concluída ausente", async () => {
    const user = userEvent.setup()
    await act(async () => {
      render(
        <BibliotecaThemeProvider>
          <NovaTarefaScreen />
        </BibliotecaThemeProvider>,
      )
    })
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith("/api/gerenteagentes/projetos_captados", expect.any(Object))
    })

    // seleciona projeto
    await user.click(comboboxDoCampo("input-projeto-id"))
    const listaProjeto = await screen.findByRole("listbox")
    await user.click(within(listaProjeto).getByText("Gerente Agentes"))
    await user.keyboard("{Escape}")

    // abre o campo de dependências
    await user.click(comboboxDoCampo("input-dependencias"))
    const lista = await screen.findByRole("listbox")
    const rotulos = within(lista).getAllByRole("option").map((o) => o.textContent)

    expect(rotulos).toEqual(["task-p2-1011 — Mais nova", "task-p2-1010 — Mais antiga"])
  })
})
