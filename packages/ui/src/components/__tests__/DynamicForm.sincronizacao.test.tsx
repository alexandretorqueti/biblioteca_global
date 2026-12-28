// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest"
import { afterEach, describe, expect, it, vi } from "vitest"
import React from "react"
import { fireEvent, render, screen, cleanup } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import DynamicForm from "../DynamicForm"

/**
 * Regression — task-p2-1378: DynamicForm sincroniza props por CONTEUDO e nao por
 * identidade. O pai (ex.: OperationMapScreen "Editar tarefa") passa `initialValues`
 * como literal inline; qualquer re-render do pai (eventos WebSocket map/task, loadTasks)
 * cria um objeto novo com o mesmo conteudo e o reset antigo descartava os valores digitados.
 */

const CAMPO_TITULO = { name: "titulo", label: "Título", type: "text" as const }

describe("DynamicForm — sincronização por conteúdo (task-p2-1378)", () => {
  afterEach(cleanup)

  it("preserva valor digitado quando o pai re-renderiza com initialValues de MESMO conteúdo", async () => {
    function Pai() {
      const [versao, setVersao] = React.useState(0)
      // Réplica fiel do padrão consumidor: literal inline reconstruído a cada render.
      return (
        <>
          <button data-testid="re-render-pai" onClick={() => setVersao((v) => v + 1)}>
            re-render ({versao})
          </button>
          <DynamicForm fields={[CAMPO_TITULO]} initialValues={{ titulo: "Bug na edição" }} onSubmit={vi.fn()} />
        </>
      )
    }

    render(<Pai />)

    const input = screen.getByLabelText(/Título/) as HTMLInputElement
    expect(input.value).toBe("Bug na edição")

    await userEvent.type(input, " digitado")
    expect(input.value).toBe("Bug na edição digitado")

    // Re-render do pai cria novo objeto `initialValues` com o mesmo conteúdo.
    fireEvent.click(screen.getByTestId("re-render-pai"))

    expect(input.value).toBe("Bug na edição digitado")

    // Mais alguns re-renders consecutivos — nenhum descarta a digitação.
    fireEvent.click(screen.getByTestId("re-render-pai"))
    fireEvent.click(screen.getByTestId("re-render-pai"))

    expect(input.value).toBe("Bug na edição digitado")
  })

  it("sincroniza os valores quando o conteúdo de initialValues REALMENTE muda (troca de entidade)", async () => {
    function Pai() {
      const [entidadeId, setEntidadeId] = React.useState(1)
      return (
        <>
          <button data-testid="trocar-tarefa" onClick={() => setEntidadeId((id) => id + 1)}>
            trocar tarefa ({entidadeId})
          </button>
          <DynamicForm fields={[CAMPO_TITULO]} initialValues={{ titulo: `Tarefa ${entidadeId}` }} onSubmit={vi.fn()} />
        </>
      )
    }

    render(<Pai />)

    const input = screen.getByLabelText(/Título/) as HTMLInputElement
    expect(input.value).toBe("Tarefa 1")

    await userEvent.type(input, " em edição")

    // Troca de entidade editada -> conteúdo mudou -> reset legítimo acontece.
    fireEvent.click(screen.getByTestId("trocar-tarefa"))

    expect(input.value).toBe("Tarefa 2")
  })

  it("campo multipleChoice (dependsOnTaskIds) preserva seleções em andamento no re-render do pai com mesmo conteúdo", async () => {
    const opcoes = vi.fn().mockResolvedValue([
      { id: 7, display: "Tarefa sete" },
      { id: 9, display: "Tarefa nove" },
      { id: 10, display: "Tarefa dez" },
    ])

    function Pai() {
      const [versao, setVersao] = React.useState(0)
      return (
        <>
          <button data-testid="re-render-pai" onClick={() => setVersao((v) => v + 1)}>
            re-render ({versao})
          </button>
          {/* Réplica da declaração real do diálogo Editar tarefa (OperationMapScreen.tsx, editFields): */}
          <DynamicForm fields={[{ name: "dependsOnTaskIds", label: "Depende das tarefas", type: "multipleChoice", multipleChoice: { resource: "tarefas", idField: "id", displayField: "display", multiple: true, loadOptions: opcoes } }]} initialValues={{ dependsOnTaskIds: [] }} onSubmit={vi.fn()} />
        </>
      )
    }

    render(<Pai />)

    // Seleciona duas dependências em andamento (o popup fecha após cada seleção;
    // reabre o combobox para escolher a segunda).
    await userEvent.click(screen.getByLabelText(/Depende das tarefas/))
    await userEvent.type(screen.getByRole("combobox"), "Tarefa")
    await userEvent.click(await screen.findByText("Tarefa sete"))
    await userEvent.click(screen.getByRole("combobox"))
    await userEvent.click(await screen.findByText("Tarefa nove"))

    // Fecha o popup para que a asserção olhe os CHIPS de seleção, não a lista de opções.
    await userEvent.keyboard("{Escape}")
    expect(screen.getByText("Tarefa sete")).toBeInTheDocument()
    expect(screen.getByText("Tarefa nove")).toBeInTheDocument()

    // Re-render do pai com mesmo conteúdo não pode descartar as seleções.
    fireEvent.click(screen.getByTestId("re-render-pai"))

    expect(screen.getByText("Tarefa sete")).toBeInTheDocument()
    expect(screen.getByText("Tarefa nove")).toBeInTheDocument()
  })

  it("não introduce loop de renders ('Maximum update depth exceeded') quando o conteúdo oscila e estabiliza", async () => {
    function Pai() {
      const [conteudo, setConteudo] = React.useState({ titulo: "v1" })
      return (
        <>
          <button data-testid="oscilar-a" onClick={() => setConteudo((c) => ({ titulo: c.titulo === "v1" ? "v2" : "v1" }))}>a</button>
          {/* Oscilação real de conteúdo seguida de estabilização: cada mudança legítima reseta uma vez; depois disso nenhum reset extra. */}
          <DynamicForm fields={[CAMPO_TITULO]} initialValues={{ ...conteudo }} onSubmit={vi.fn()} />
        </>
      )
    }

    render(<Pai />)

    const input = screen.getByLabelText(/Título/) as HTMLInputElement

    for (let i = 0; i < 50; i += 1) {
      fireEvent.click(screen.getByTestId("oscilar-a"))
    }

    await userEvent.type(input, "!")

    // Sem erro 'Maximum update depth exceeded' até aqui já é evidência; reforça com estado final coerente.
    expect(["v1", "v2"]).toContain(input.value.slice(0, 2))
  })
})
