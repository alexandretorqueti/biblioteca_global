// @vitest-environment jsdom
/**
 * task-p2-1371, subtarefa 4: indicação clara de pausa NA BOLINHA da tarefa.
 *
 * Cobre os critérios de aceite:
 * 1. Bolinha de tarefa pausada exibe marcador de pausa visível (ícone/badge)
 *    — no fluxo (TaskFlowMap) e no radar (OperationMapCanvas).
 * 2. Tooltip informativo "Pausada desde <data>" (formatarDataHora + timezone).
 * 3. O marcador independe da estação/tone: 'paused' sem subtarefas (que cai em
 *    Rascunhos via getEffectiveStatus) e `pausada === true` com status não
 *    'paused' também recebem o marcador.
 * 4. O indicador some imediatamente quando a tarefa é retomada (re-render com
 *    pausada=false/status retomado — estado otimista da subtarefa 3).
 * 5. Sem regressão: tarefas não pausadas não ganham marcador.
 */
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import TaskFlowMap, { type FlowTask } from "../TaskFlowMap"
import OperationMapCanvas from "../OperationMapCanvas"

const PAUSED_AT = "2026-12-26T15:30:00.000Z"
const TIMEZONE = "America/Sao_Paulo"

function tarefa(id: number, status: string, overrides: Partial<FlowTask> = {}): FlowTask {
  return { id, titulo: `Tarefa ${id}`, status, projetoId: 1, ...overrides }
}

function renderFlow(tarefas: FlowTask[]) {
  return render(
    <BibliotecaThemeProvider>
      <TaskFlowMap tarefas={tarefas} selectedTaskId="" onSelectTask={vi.fn()} projetos={[{ id: 1, nome: "Projeto Alpha" }]} timezone={TIMEZONE} />
    </BibliotecaThemeProvider>,
  )
}

function renderCanvas(tarefas: FlowTask[]) {
  Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1280 })
  return render(
    <BibliotecaThemeProvider>
      <OperationMapCanvas tarefas={tarefas} selectedTaskId="" projetos={[{ id: 1, nome: "Projeto X" }]} motorActivities={[]} timezone={TIMEZONE} onSelectTask={vi.fn()} />
    </BibliotecaThemeProvider>,
  )
}

describe("TaskFlowMap — marcador de pausa na bolinha (fila)", () => {
  it("tarefa pausada exibe ícone de pausa com tooltip 'Pausada desde <data>'", async () => {
    renderFlow([tarefa(900, "paused", { pausada: true, pausedAt: PAUSED_AT, subtaskCount: 3 })])
    const marker = screen.getByTestId("flow-task-paused-900")
    expect(marker).toBeInTheDocument()
    expect(marker).toHaveAttribute("aria-label", "Tarefa pausada")
    fireEvent.mouseEnter(marker)
    const tooltip = await screen.findByRole("tooltip")
    expect(tooltip).toHaveTextContent(/Pausada desde .*26\/12\/2026/)
  })

  it("paused sem subtarefas (estação Rascunhos, tone neutral) mantém o marcador explícito", () => {
    renderFlow([tarefa(901, "paused", { pausada: true, pausedAt: PAUSED_AT, subtaskCount: 0 })])
    // Cai em draft por getEffectiveStatus e mesmo assim mostra a pausa.
    expect(screen.getByTestId("flow-station-draft")).toHaveTextContent("#901")
    expect(screen.getByTestId("flow-task-paused-901")).toBeInTheDocument()
  })

  it("pausada === true com status fora de 'paused' também recebe o marcador", () => {
    renderFlow([tarefa(902, "planned", { pausada: true, pausedAt: PAUSED_AT })])
    expect(screen.getByTestId("flow-task-paused-902")).toBeInTheDocument()
  })

  it("retomada (estado otimista: pausada=false, status planned) remove o marcador imediatamente", () => {
    const { rerender } = renderFlow([tarefa(903, "paused", { pausada: true, pausedAt: PAUSED_AT, subtaskCount: 2 })])
    expect(screen.getByTestId("flow-task-paused-903")).toBeInTheDocument()
    rerender(
      <BibliotecaThemeProvider>
        <TaskFlowMap tarefas={[tarefa(903, "planned", { pausada: false, pausedAt: null, subtaskCount: 2 })]} selectedTaskId="" onSelectTask={vi.fn()} projetos={[{ id: 1, nome: "Projeto Alpha" }]} timezone={TIMEZONE} />
      </BibliotecaThemeProvider>,
    )
    expect(screen.queryByTestId("flow-task-paused-903")).not.toBeInTheDocument()
  })

  it("tarefas não pausadas não ganham marcador (sem regressão visual)", () => {
    renderFlow([tarefa(904, "running"), tarefa(905, "completed", { pausada: false, pausedAt: null })])
    expect(screen.queryByTestId("flow-task-paused-904")).not.toBeInTheDocument()
    expect(screen.queryByTestId("flow-task-paused-905")).not.toBeInTheDocument()
  })
})

describe("OperationMapCanvas — badge de pausa no orb do radar", () => {
  it("tarefa pausada exibe badge na bolinha e tooltip 'Pausada desde <data>'", async () => {
    renderCanvas([tarefa(910, "paused", { pausada: true, pausedAt: PAUSED_AT })])
    expect(screen.getByTestId("operation-map-task-paused-910")).toBeInTheDocument()
    fireEvent.mouseEnter(screen.getByTestId("operation-map-task-910"))
    const tooltip = await screen.findByTestId("operation-map-task-paused-tooltip-910")
    expect(tooltip).toHaveTextContent(/Pausada desde .*26\/12\/2026/)
  })

  it("pausada === true com status não 'paused' também recebe o badge (independe da estação)", () => {
    renderCanvas([tarefa(911, "planned", { pausada: true, pausedAt: PAUSED_AT })])
    expect(screen.getByTestId("operation-map-task-paused-911")).toBeInTheDocument()
  })

  it("retomada remove o badge imediatamente", () => {
    const { rerender } = renderCanvas([tarefa(912, "paused", { pausada: true, pausedAt: PAUSED_AT })])
    expect(screen.getByTestId("operation-map-task-paused-912")).toBeInTheDocument()
    rerender(
      <BibliotecaThemeProvider>
        <OperationMapCanvas tarefas={[tarefa(912, "planned", { pausada: false, pausedAt: null })]} selectedTaskId="" projetos={[{ id: 1, nome: "Projeto X" }]} motorActivities={[]} timezone={TIMEZONE} onSelectTask={vi.fn()} />
      </BibliotecaThemeProvider>,
    )
    expect(screen.queryByTestId("operation-map-task-paused-912")).not.toBeInTheDocument()
  })

  it("tarefa ativa sem pausa não exibe badge nem linha de pausa no tooltip", async () => {
    renderCanvas([tarefa(913, "running")])
    expect(screen.queryByTestId("operation-map-task-paused-913")).not.toBeInTheDocument()
    fireEvent.mouseEnter(screen.getByTestId("operation-map-task-913"))
    const tooltip = await screen.findByRole("tooltip")
    expect(tooltip).not.toHaveTextContent("Pausada desde")
  })
})
