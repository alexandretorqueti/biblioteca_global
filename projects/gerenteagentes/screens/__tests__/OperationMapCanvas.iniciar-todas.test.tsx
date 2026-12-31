// @vitest-environment jsdom
/**
 * Regressão — botão "Iniciar todas" do quadro Rascunhos (tarefa task-p2-1445).
 * Regras verificadas aqui:
 *  - sem a prop `iniciarTodasDrafts`, nenhum botão é renderizado (mapa idêntico);
 *  - com tarefas draft elegíveis, o botão aparece e dispara `onIniciarTodasDrafts`
 *    somente após confirmação ("Sim"); "Não" cancela;
 *  - sem tarefas draft, o botão fica oculto mesmo com a prop presente.
 */
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapCanvas from "../OperationMapCanvas"
import type { FlowTask } from "../TaskFlowMap"

function tarefa(id: number, titulo: string, status: string): FlowTask {
  return { id, titulo, status, projetoId: 1 }
}

function renderCanvas(tarefas: FlowTask[], props?: Partial<React.ComponentProps<typeof OperationMapCanvas>>) {
  Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1280 })
  const onIniciarTodasDrafts = props?.onIniciarTodasDrafts ?? (() => {})
  return render(
    <BibliotecaThemeProvider>
      <OperationMapCanvas
        tarefas={tarefas}
        selectedTaskId=""
        projetos={[{ id: 1, nome: "Projeto X" }]}
        motorActivities={[]}
        onSelectTask={() => {}}
        {...props}
        onIniciarTodasDrafts={onIniciarTodasDrafts}
      />
    </BibliotecaThemeProvider>,
  )
}

describe("OperationMapCanvas — botão 'Iniciar todas' do quadro Rascunhos (task-p2-1445)", () => {
  it("não renderiza o botão quando a prop iniciarTodasDrafts está ausente", () => {
    renderCanvas([tarefa(1, "Rascunho um", "draft")])
    expect(screen.queryByTestId("operation-map-draft-start-all")).not.toBeInTheDocument()
  })

  it("renderiza o botão com a contagem de rascunhos e dispara onIniciar apenas após confirmar", () => {
    const onIniciar = vi.fn()
    renderCanvas(
      [tarefa(1, "Rascunho um", "draft"), tarefa(2, "Rascunho dois", "draft"), tarefa(3, "Rodando", "running")],
      { iniciarTodasDrafts: { totalElegiveis: 2 }, onIniciarTodasDrafts: onIniciar },
    )

    const botao = screen.getByTestId("operation-map-draft-start-all-btn")
    expect(botao).toHaveTextContent("Iniciar todas (2)")

    fireEvent.click(botao)
    expect(onIniciar).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId("operation-map-draft-start-all-confirm"))
    expect(onIniciar).toHaveBeenCalledTimes(1)
  })

  it("'Não' cancela a confirmação sem disparar o lote", () => {
    const onIniciar = vi.fn()
    renderCanvas(
      [tarefa(1, "Rascunho um", "draft")],
      { iniciarTodasDrafts: { totalElegiveis: 1 }, onIniciarTodasDrafts: onIniciar },
    )

    fireEvent.click(screen.getByTestId("operation-map-draft-start-all-btn"))
    fireEvent.click(screen.getByTestId("operation-map-draft-start-all-cancel"))
    expect(onIniciar).not.toHaveBeenCalled()
    expect(screen.queryByTestId("operation-map-draft-start-all-confirm")).not.toBeInTheDocument()
  })

  it("oculta o botão quando não há tarefas em rascunho", () => {
    renderCanvas(
      [tarefa(3, "Rodando", "running")],
      { iniciarTodasDrafts: { totalElegiveis: 0 }, onIniciarTodasDrafts: () => {} },
    )
    expect(screen.queryByTestId("operation-map-draft-start-all")).not.toBeInTheDocument()
  })

  it("mostra progresso 'enviados/total' durante o lote em andamento", () => {
    renderCanvas(
      [tarefa(1, "Rascunho um", "draft"), tarefa(2, "Rascunho dois", "draft")],
      { iniciarTodasDrafts: { totalElegiveis: 2, enviados: 1, busy: true } },
    )
    const progresso = screen.getByTestId("operation-map-draft-start-all-progress")
    expect(progresso).toHaveTextContent("1/2")
  })
})
