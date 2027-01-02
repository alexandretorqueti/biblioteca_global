// @vitest-environment jsdom
/**
 * Camada 2a (cockpit-v2-migracao-1, subtarefa 2367): radar/orbs do cockpit
 * substituindo a representação de lista no V1, com dados reais.
 *
 * Cobre os critérios da subtarefa:
 * 1. Cada tarefa visível no mapa corresponde 1:1 aos itens da projeção
 *    `tarefas-com-status` (mesma coleção `filtered` de antes, agora como orbs).
 * 2. Cor do orb segue o estágio real da tarefa (mapeamento status → StageKey
 *    dos tokens da Camada 1, exposto por `cockpitStageForStatus`).
 * 3. Pulso/animação reflete atividade ao vivo (`liveTaskIds`, derivados em
 *    OperationMapScreen do payload realtime `motor.activity.updated`); tarefa
 *    pausada nunca pulsa.
 * 4. Seleção, filtros e carregamento incremental por estação preservados.
 */
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapCanvas, { cockpitStageForStatus } from "../OperationMapCanvas"
import type { FlowTask } from "../TaskFlowMap"

function tarefa(id: number, titulo: string, status: string, overrides: Partial<FlowTask> = {}): FlowTask {
  return { id, titulo, status, projetoId: 1, ...overrides }
}

function renderCanvas(tarefas: FlowTask[], opts: { liveTaskIds?: Array<string | number>; selectedTaskId?: number | "" } = {}) {
  Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1280 })
  return render(
    <BibliotecaThemeProvider>
      <OperationMapCanvas
        tarefas={tarefas}
        selectedTaskId={opts.selectedTaskId ?? ""}
        projetos={[{ id: 1, nome: "Projeto X" }]}
        motorActivities={[]}
        liveTaskIds={opts.liveTaskIds}
        onSelectTask={() => {}}
      />
    </BibliotecaThemeProvider>,
  )
}

describe("cockpitStageForStatus — cor do orb segue o estágio real", () => {
  it.each([
    ["draft", "draft"], ["planned", "draft"], ["ready", "draft"], ["paused", "draft"],
    ["analyzing", "analysis"],
    ["running", "dev"], ["motor_fix", "dev"],
    ["awaiting_clarification", "alert"], ["blocked", "alert"], ["failed", "alert"],
    ["completed", "monitor"], ["finalizada", "monitor"],
    ["deployed", "deployada"], ["deployada", "deployada"],
    ["closed", "encerrada"],
    ["cancelled", "cancelada"], ["aborted", "cancelada"],
    ["status-inexistente", "draft"],
  ] as Array<[string, string]>)("status %s → estágio %s", (status, stage) => {
    expect(cockpitStageForStatus(status)).toBe(stage)
  })
})

describe("OperationMapCanvas — radar de orbs com dados reais", () => {
  it("renderiza um orb por tarefa da projeção (1:1), cada um com o estágio do seu status", () => {
    renderCanvas([
      tarefa(101, "Rodando agora", "running"),
      tarefa(102, "Em análise", "analyzing"),
      tarefa(103, "Na fila", "planned"),
      tarefa(104, "Bloqueada", "blocked"),
      tarefa(105, "Entregue", "completed"),
      tarefa(106, "Deployada", "deployed"),
    ])

    const orbs = screen.getAllByTestId(/^operation-map-task-\d+$/).filter(
      node => !node.getAttribute("data-testid")?.includes("capacity-wait") && !node.getAttribute("data-testid")?.includes("paused"),
    )
    expect(orbs).toHaveLength(6)
    expect(screen.getByTestId("operation-map-task-101")).toHaveAttribute("data-stage", "dev")
    expect(screen.getByTestId("operation-map-task-102")).toHaveAttribute("data-stage", "analysis")
    expect(screen.getByTestId("operation-map-task-103")).toHaveAttribute("data-stage", "draft")
    expect(screen.getByTestId("operation-map-task-104")).toHaveAttribute("data-stage", "alert")
    expect(screen.getByTestId("operation-map-task-105")).toHaveAttribute("data-stage", "monitor")
    expect(screen.getByTestId("operation-map-task-106")).toHaveAttribute("data-stage", "deployada")
  })

  it("cada orb mantém o identificador #id e vive dentro da sua estação", () => {
    renderCanvas([tarefa(201, "Em execução", "running")])
    const orb = screen.getByTestId("operation-map-task-201")
    expect(orb).toHaveTextContent("#201")
    expect(within(screen.getByTestId("operation-station-running")).getByTestId("operation-map-task-201")).toBeInTheDocument()
  })

  it("liveTaskIds marca exatamente as tarefas em atividade ao vivo com data-live=true", () => {
    renderCanvas(
      [tarefa(301, "Dev rodando", "running"), tarefa(302, "Análise rodando", "analyzing"), tarefa(303, "Parada", "planned")],
      { liveTaskIds: [301, "302"] },
    )
    expect(screen.getByTestId("operation-map-task-301")).toHaveAttribute("data-live", "true")
    expect(screen.getByTestId("operation-map-task-302")).toHaveAttribute("data-live", "true")
    expect(screen.getByTestId("operation-map-task-303")).toHaveAttribute("data-live", "false")
  })

  it("tarefa pausada nunca pulsa, mesmo listada como atividade ao vivo", () => {
    renderCanvas([tarefa(401, "Pausada com lease velho", "paused")], { liveTaskIds: [401] })
    expect(screen.getByTestId("operation-map-task-401")).toHaveAttribute("data-live", "false")
    // O indicador visual de pausa continua disponível para a UI.
    expect(screen.getByTestId("operation-map-task-paused-401")).toBeInTheDocument()
  })

  it("sem liveTaskIds todos os orbs ficam estáticos (estado anterior preservado)", () => {
    renderCanvas([tarefa(411, "Rodando sem eventos", "running")])
    expect(screen.getByTestId("operation-map-task-411")).toHaveAttribute("data-live", "false")
  })

  it("seleção continua clicável no orb e é marcada nos atributos", () => {
    const onSelectTask = vi.fn()
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1280 })
    render(
      <BibliotecaThemeProvider>
        <OperationMapCanvas
          tarefas={[tarefa(501, "Selecionar via orb", "running")]}
          selectedTaskId=""
          projetos={[]}
          onSelectTask={onSelectTask}
        />
      </BibliotecaThemeProvider>,
    )
    fireEvent.click(screen.getByTestId("operation-map-task-501"))
    expect(onSelectTask).toHaveBeenCalledWith(501)
  })

  it("carregamento incremental por estação permanece (5 orbs + botão +N)", () => {
    renderCanvas(Array.from({ length: 7 }, (_, i) => tarefa(601 + i, `Tarefa ${i}`, "draft")))
    expect(within(screen.getByTestId("operation-station-draft")).getAllByTestId(/^operation-map-task-\d+$/)).toHaveLength(5)
    fireEvent.click(within(screen.getByTestId("operation-station-draft")).getByText("+ 2"))
    // Re-query após o clique: StationNode é remontado a cada render do canvas.
    expect(within(screen.getByTestId("operation-station-draft")).getAllByTestId(/^operation-map-task-\d+$/)).toHaveLength(7)
  })
})

describe("OperationMapCanvas — lista do radar (view Lista) com vocabulário do cockpit", () => {
  it("alterna para a lista e mantém 1:1 das tarefas filtradas, com estágio e progresso", () => {
    renderCanvas([
      tarefa(701, "Com progresso", "running", { progresso: { verified: 3, total: 4 } }),
      tarefa(702, "Sem progresso", "analyzing"),
    ])
    fireEvent.click(screen.getByRole("tab", { name: "Lista" }))

    const lista = screen.getByTestId("operation-map-radar-list")
    const itens = within(lista).getAllByTestId(/^operation-map-task-\d+$/)
    expect(itens).toHaveLength(2)
    expect(within(lista).getByTestId("operation-map-task-701")).toHaveAttribute("data-stage", "dev")
    expect(within(lista).getByTestId("operation-map-task-702")).toHaveAttribute("data-stage", "analysis")
    expect(within(lista).getByTestId("operation-map-task-701")).toHaveTextContent("#701")
    expect(within(lista).getByTestId("operation-map-task-701")).toHaveTextContent("Com progresso")
  })
})

describe("OperationMapCanvas — honestidade da execução ('Sem dono', ST3 pós-deploy)", () => {
  const OWNERLESS = { state: "ownerless" as const, reason: "Running sem lease nem launcher ativo (subtarefa #9).", subtaskId: 9 }

  it("orb ownerless mostra ampulheta + identificador e nunca pulsa como IA trabalhando", () => {
    renderCanvas([tarefa(801, "Tarefa sem dono", "running", { runningHonesty: OWNERLESS })], { liveTaskIds: [801] })

    expect(screen.getByTestId("operation-map-task-ownerless-801")).toBeInTheDocument()
    // O identificador não se perde atrás do estado visível.
    expect(screen.getByTestId("operation-map-task-801")).toHaveTextContent("#801")
    // Ownerless não é atividade viva ao vivo — pulso fica desligado mesmo com liveTaskIds.
    expect(screen.getByTestId("operation-map-task-801")).toHaveAttribute("data-live", "false")
  })

  it("lista do radar exibe 'Sem dono · <motivo>' no lugar de 'Em execução'", () => {
    renderCanvas([tarefa(802, "Tarefa sem dono na lista", "running", { runningHonesty: OWNERLESS })])

    fireEvent.click(screen.getByRole("tab", { name: "Lista" }))
    const item = screen.getByTestId("operation-map-radar-list").querySelector('[data-testid="operation-map-task-802"]') as HTMLElement | null
    expect(item).not.toBeNull()
    expect(item!.textContent).toContain("Sem dono")
    expect(item!.textContent).toContain(OWNERLESS.reason)
  })

  it("regressão: state='running' (concordante) mantém o comportamento atual inalterado", () => {
    renderCanvas(
      [tarefa(803, "Rodando de verdade", "running", { runningHonesty: { state: "running", reason: null } }), tarefa(804, "Rodando sem dado", "running")],
      { liveTaskIds: ["803"] },
    )

    // Sem ampulheta ownerless e com pulso vivo preservado para a concordante.
    expect(screen.queryByTestId("operation-map-task-ownerless-803")).not.toBeInTheDocument()
    expect(screen.queryByTestId("operation-map-task-ownerless-804")).not.toBeInTheDocument()
    expect(screen.getByTestId("operation-map-task-803")).toHaveAttribute("data-live", "true")
  })
})
