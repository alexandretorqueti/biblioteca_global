// @vitest-environment jsdom
/**
 * Regressão do quadro — task-p2-1047, subtarefa 4 (caso real task-p6-1029):
 * tarefa com status derivado `closed` (encerrada por veredito, sem deploy)
 * deve cair na estação "Encerradas" e NUNCA em "Canceladas"; a estação
 * "Canceladas" continua restrita a `cancelled`/`aborted`.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapCanvas from "../OperationMapCanvas"
import type { FlowTask } from "../TaskFlowMap"
import type { TipoFuncionalidadeResumo } from "../taskFlowHelpers"

function tarefa(id: number, titulo: string, status: string): FlowTask {
  return { id, titulo, status, projetoId: 1 }
}

function renderCanvas(tarefas: FlowTask[], funcionalidades?: TipoFuncionalidadeResumo[], monitorActive = true) {
  Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1280 })
  return render(
    <BibliotecaThemeProvider>
      <OperationMapCanvas
        tarefas={tarefas}
        funcionalidades={funcionalidades}
        selectedTaskId=""
        projetos={[{ id: 1, nome: "Projeto X" }]}
        motorActivities={[]}
        monitorActive={monitorActive}
        onSelectTask={() => {}}
      />
    </BibliotecaThemeProvider>,
  )
}

describe("OperationMapCanvas — closed ≠ cancelada (caso 1029)", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1024 })
  })

  it("tarefa closed cai na estação Encerradas e nunca em Canceladas", () => {
    renderCanvas([
      tarefa(1029, "Veredito cross-project", "closed"),
      tarefa(1030, "Cancelada pelo usuário", "cancelled"),
      tarefa(1031, "Abortada", "aborted"),
    ])

    const encerradas = screen.getByTestId("operation-station-closed")
    const canceladas = screen.getByTestId("operation-station-cancelled")

    expect(encerradas).toHaveTextContent("Encerradas")
    expect(canceladas).toHaveTextContent("Canceladas")

    // A tarefa closed pertence à estação Encerradas...
    expect(within(encerradas).getByTestId("operation-map-task-1029")).toBeInTheDocument()
    // ...e jamais aparece entre as Canceladas (regressão do caso 1029).
    expect(within(canceladas).queryByTestId("operation-map-task-1029")).not.toBeInTheDocument()

    // Contadores coerentes: 1 encerrada, 2 canceladas (cancelled + aborted).
    expect(screen.getByTestId("operation-count-closed")).toHaveTextContent("1")
    expect(screen.getByTestId("operation-count-cancelled")).toHaveTextContent("2")
  })

  it("estação Canceladas continua restrita a cancelled/aborted", () => {
    renderCanvas([
      tarefa(2001, "Encerrada por veredito", "closed"),
      tarefa(2002, "Cancelada", "cancelled"),
      tarefa(2003, "Abortada", "aborted"),
    ])

    const canceladas = screen.getByTestId("operation-station-cancelled")
    expect(within(canceladas).getByTestId("operation-map-task-2002")).toBeInTheDocument()
    expect(within(canceladas).getByTestId("operation-map-task-2003")).toBeInTheDocument()
    expect(within(canceladas).queryByTestId("operation-map-task-2001")).not.toBeInTheDocument()

    const encerradas = screen.getByTestId("operation-station-closed")
    expect(within(encerradas).getByTestId("operation-map-task-2001")).toBeInTheDocument()
    expect(within(encerradas).queryByTestId("operation-map-task-2002")).not.toBeInTheDocument()
    expect(within(encerradas).queryByTestId("operation-map-task-2003")).not.toBeInTheDocument()
  })
})

// ── Tarefa 1221: quadros dinâmicos de funcionalidade no canvas do Mapa ──────
describe("OperationMapCanvas — quadros dinâmicos de funcionalidade (tarefa 1221)", () => {
  const funcs: TipoFuncionalidadeResumo[] = [
    { id: 5, nome: "HelpDesk", status: "em_andamento" },
    { id: 9, nome: "Facturamento", status: "concluida" },
  ]

  it("concluída de func em andamento migra para o quadro dinâmico com nome da func", () => {
    renderCanvas(
      [
        { ...tarefa(3001, "Entrega bloco HelpDesk", "completed"), funcionalidadeId: 5 },
        tarefa(3002, "Entrega sem func", "completed"),
      ],
      funcs,
    )
    const quadro = screen.getByTestId("operation-station-func-5")
    expect(quadro).toHaveTextContent("HelpDesk")
    expect(quadro).toHaveTextContent("aguardando deploy")
    expect(within(quadro).getByTestId("operation-map-task-3001")).toBeInTheDocument()
    expect(screen.getByTestId("operation-count-func-5")).toHaveTextContent("1")
    const concluidas = screen.getByTestId("operation-station-completed")
    expect(within(concluidas).queryByTestId("operation-map-task-3001")).not.toBeInTheDocument()
    expect(within(concluidas).getByTestId("operation-map-task-3002")).toBeInTheDocument()
  })

  it("sem tarefas elegíveis (func concluída ou deployed) nenhum quadro dinâmico renderiza", () => {
    renderCanvas(
      [
        { ...tarefa(3003, "Func concluída", "completed"), funcionalidadeId: 9 },
        { ...tarefa(3004, "Já em produção", "deployed"), funcionalidadeId: 5 },
      ],
      funcs,
    )
    expect(screen.queryByTestId("operation-station-func-5")).not.toBeInTheDocument()
    expect(screen.queryByTestId("operation-station-func-9")).not.toBeInTheDocument()
    expect(within(screen.getByTestId("operation-station-deployed")).getByTestId("operation-map-task-3004")).toBeInTheDocument()
  })
})

// ── task-p2-1397/4: quadro 'Atenção' chamativo quando o Monitor está desligado ──
describe("OperationMapCanvas — (MONITOR PAUSADO) no quadro Atenção", () => {
  const tarefasComBloqueadas = [
    tarefa(4001, "Tarefa bloqueada", "blocked"),
    tarefa(4002, "Tarefa falhou", "failed"),
  ]

  it("monitorActive=false ⇒ borda mais grossa e rótulo '(MONITOR PAUSADO)' sobre o quadro", () => {
    renderCanvas(tarefasComBloqueadas, undefined, false)

    const attention = screen.getByTestId("operation-station-attention")
    // Borda mais espessa que a padrão (1px do cockpit) + cor de alto contraste.
    expect(attention).toHaveStyle({ borderWidth: "3px" })
    // Rótulo presente com o texto exato.
    const rotulo = screen.getByTestId("operation-map-monitor-pausado")
    expect(rotulo).toHaveTextContent("(MONITOR PAUSADO)")
    expect(within(attention).getByTestId("operation-map-task-4001")).toBeInTheDocument()
    // A etiqueta não intercepta interação com os cards da coluna.
    expect(rotulo).toHaveStyle({ pointerEvents: "none" })
  })

  it("monitorActive=true ⇒ aparência atual inalterada (sem borda extra, sem rótulo)", () => {
    renderCanvas(tarefasComBloqueadas, undefined, true)

    expect(screen.queryByTestId("operation-map-monitor-pausado")).not.toBeInTheDocument()
    const attention = screen.getByTestId("operation-station-attention")
    expect(attention).not.toHaveStyle({ borderWidth: "3px" })
  })
})
