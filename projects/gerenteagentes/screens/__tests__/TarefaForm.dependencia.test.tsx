// @vitest-environment jsdom
/**
 * Campo "Depende das tarefas" na INCLUSÃO via TarefaForm (task-p2-1265 / subtarefa 2).
 *
 * Cobre os critérios de aceite do fluxo de inclusão (NovaTarefaScreen e modal
 * "Nova tarefa" do Mapa usam o mesmo formulário):
 * - tarefas em status final (completed/closed/deployed/cancelled/failed e
 *   legados) não aparecem;
 * - ordem da mais nova para a mais antiga (createdAt desc);
 * - label `codigo — título` (externalId, ou `#<id>` quando ausente);
 * - seleção múltipla: submit envia todas as ids em dependsOnTaskIds.
 *
 * Interação com selects MUI 7 segue o padrão de NovaTarefaScreen.test.tsx:
 * click no combobox → click na option (o Popover renderiza role=option).
 */
import { describe, expect, it, vi } from "vitest"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import TarefaForm, { type TarefaFormTask, type TarefaFormValues } from "../TarefaForm"

const PROJETO = [{ id: 7, nome: "Projeto Alfa" }]

const tarefas: TarefaFormTask[] = [
  { id: 1, titulo: "Antiga", projetoId: 7, status: "planned", externalId: "task-p2-1001", createdAt: "2026-12-01T10:00:00Z" },
  { id: 2, titulo: "Nova", projetoId: 7, status: "running", externalId: "task-p2-1002", createdAt: "2026-12-05T10:00:00Z" },
  { id: 3, titulo: "SemCodigo", projetoId: 7, status: "ready", externalId: null, createdAt: "2026-12-03T10:00:00Z" },
  { id: 4, titulo: "Concluida", projetoId: 7, status: "completed", externalId: "task-p2-1004", createdAt: "2026-12-06T10:00:00Z" },
  { id: 5, titulo: "Fechada", projetoId: 7, status: "closed", externalId: "task-p2-1005", createdAt: "2026-12-06T11:00:00Z" },
  { id: 6, titulo: "Deployada legada", projetoId: 7, status: "deployada", externalId: "task-p2-1006", createdAt: "2026-12-06T12:00:00Z" },
  { id: 7, titulo: "Falhou", projetoId: 7, status: "failed", externalId: "task-p2-1007", createdAt: "2026-12-06T13:00:00Z" },
  { id: 8, titulo: "Cancelada", projetoId: 7, status: "cancelled", externalId: "task-p2-1008", createdAt: "2026-12-06T14:00:00Z" },
  { id: 9, titulo: "DeOutroProjeto", projetoId: 8, status: "planned", externalId: "task-p2-1009", createdAt: "2026-12-07T10:00:00Z" },
]

/** Localiza o `div role=combobox` do select MUI (input hidden é o testid). */
function comboboxDoCampo(testId: string): HTMLElement {
  const input = screen.getByTestId(testId)
  const combobox = input.previousElementSibling as HTMLElement | null
  if (!combobox) throw new Error("combobox do campo não encontrado: " + testId)
  return combobox
}

async function abrirLista(user: ReturnType<typeof userEvent.setup>, testId: string) {
  await user.click(comboboxDoCampo(testId))
  return screen.findByRole("listbox")
}

async function selecionarProjeto(user: ReturnType<typeof userEvent.setup>) {
  const lista = await abrirLista(user, "input-projeto-id")
  await user.click(within(lista).getByText("Projeto Alfa"))
  await user.keyboard("{Escape}")
}

describe("TarefaForm — campo Depende das tarefas (inclusão)", () => {
  it("exclui status final (inclusive legados) e tarefas de outro projeto; ordena mais nova → mais antiga; label com código", async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <BibliotecaThemeProvider>
        <TarefaForm projetos={PROJETO} tarefas={tarefas} onSubmit={onSubmit} />
      </BibliotecaThemeProvider>,
    )

    await selecionarProjeto(user)

    const lista = await abrirLista(user, "input-dependencias")
    const rotulos = within(lista).getAllByRole("option").map((o) => o.textContent)

    // ordem: 12-05 (2), 12-03 (3), 12-01 (1) — finais e outro projeto fora
    expect(rotulos).toEqual(["task-p2-1002 — Nova", "#3 — SemCodigo", "task-p2-1001 — Antiga"])
    for (const ausente of ["Concluida", "Fechada", "Deployada legada", "Falhou", "Cancelada", "DeOutroProjeto"]) {
      expect(within(lista).queryByText(new RegExp(ausente))).toBeNull()
    }
  })

  it("permite selecionar mais de uma dependência e envia todas em dependsOnTaskIds", async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    render(
      <BibliotecaThemeProvider>
        <TarefaForm projetos={PROJETO} tarefas={tarefas} onSubmit={onSubmit} />
      </BibliotecaThemeProvider>,
    )

    await selecionarProjeto(user)
    await user.type(screen.getByTestId("input-titulo"), "Tarefa que depende")

    const lista = await abrirLista(user, "input-dependencias")
    await user.click(within(lista).getByText("task-p2-1002 — Nova"))
    await user.click(within(lista).getByText("task-p2-1001 — Antiga"))
    await user.keyboard("{Escape}")

    const btn = screen.getByTestId("btn-enviar")
    if (getComputedStyle(btn).pointerEvents === "none") {
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    } else {
      await user.click(btn)
    }

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const values = onSubmit.mock.calls[0][0] as TarefaFormValues
    expect(values.dependsOnTaskIds.sort()).toEqual([1, 2])
  })
})
