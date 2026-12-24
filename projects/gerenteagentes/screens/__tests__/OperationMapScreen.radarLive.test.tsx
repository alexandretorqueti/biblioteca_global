// @vitest-environment jsdom
/**
 * Camada 2a (cockpit-v2-migracao-1, subtarefa 2367): o pulso dos orbs do radar
 * reflete a atividade ao vivo VIA PAYLOAD REALTIME já tratado em
 * OperationMapScreen — o evento `motor.activity.updated` (workers ativos com
 * taskId + leva taskIds da atividade do motor). Nenhum endpoint novo; a
 * fonte é a mesma que alimenta o AgentStatusStrip.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

const realtime = vi.hoisted(() => ({
  clients: [] as Array<{ key: string; onMessage?: (message: unknown) => void }>,
}))

vi.mock("@biblioteca-global/api-client", () => ({
  RealtimeClient: class {
    constructor(options: { channel?: string; taskId?: number; onMessage?: (message: unknown) => void }) {
      const key = options.channel ?? `task:${options.taskId}`
      realtime.clients.push({ key, onMessage: options.onMessage })
    }
    connect(): void { /* no-op */ }
    close(): void { /* no-op */ }
  },
}))

interface TarefaFake {
  id: number
  titulo: string
  status: string
  projetoId: number
  descricao: string | null
  dependsOnTaskId: number | null
  createdAt: string
  updatedAt: string
}

function tarefaFactory(id: number, titulo: string, status: string): TarefaFake {
  return {
    id,
    titulo,
    status,
    projetoId: 1,
    descricao: null,
    dependsOnTaskId: null,
    createdAt: "2026-12-24T12:00:00Z",
    updatedAt: "2026-12-24T12:00:00Z",
  }
}

function bundleFalso(tarefas: TarefaFake[]) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string) => {
        if (path === "/gerenteagentes/tarefas-com-status") return tarefas
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
        if (path === "/gerenteagentes/timezone") return { timezone: "UTC", persistido: false }
        if (path === "/gerenteagentes/operational-feed") return { items: [] }
        const detailMatch = path.match(/\/gerenteagentes\/tarefas\/(\d+)\/motor-detail/)
        if (detailMatch) {
          const id = Number(detailMatch[1])
          const task = tarefas.find(t => t.id === id)
          return { motorId: "m1", exists: true, task: { status: task?.status ?? "planned", title: task?.titulo ?? `Tarefa ${id}` }, subtasks: [] }
        }
        const chatMatch = path.match(/\/gerenteagentes\/tarefas\/(\d+)\/chat/)
        if (chatMatch) return []
        if (path.endsWith("/subtarefas")) return []
        return {}
      },
    },
  }
}

function renderScreen() {
  return render(
    <BibliotecaThemeProvider>
      <OperationMapScreen />
    </BibliotecaThemeProvider>,
  )
}

function handlerPara(key: string) {
  return realtime.clients.findLast(client => client.key === key)?.onMessage
}

/** Injeta motor.activity.updated no canal map, como o servidor faz. */
function emitirMotorActivity(payload: Record<string, unknown>) {
  const message = {
    type: "event",
    event: {
      type: "motor.activity.updated",
      projectId: 1,
      occurredAt: "2026-12-24T12:01:00Z",
      payload,
    },
  }
  handlerPara("map")?.(message)
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  delete globalThis.__bundleMapa
  realtime.clients.length = 0
})

describe("Radar do Mapa — pulso dos orbs via payload realtime", () => {
  it("orb começa estático, pulsa quando motor.activity.updated traz o worker ativo e para quando a leva esvazia", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(88, "Tarefa em desenvolvimento", "running"),
      tarefaFactory(89, "Tarefa na fila", "planned"),
    ] as TarefaFake[])
    renderScreen()

    const orb88 = await screen.findByTestId("operation-map-task-88")
    const orb89 = await screen.findByTestId("operation-map-task-89")
    expect(orb88).toHaveAttribute("data-live", "false")
    expect(orb89).toHaveAttribute("data-live", "false")

    emitirMotorActivity({
      motor: { isActive: true, isRunning: true, activity: { kind: "executing", message: "executando", taskIds: ["88"] } },
      workers: [{ role: "developer", active: true, model: "x", taskId: "88" }],
    })

    await waitFor(() => expect(screen.getByTestId("operation-map-task-88")).toHaveAttribute("data-live", "true"))
    expect(screen.getByTestId("operation-map-task-89")).toHaveAttribute("data-live", "false")

    emitirMotorActivity({
      motor: { isActive: true, isRunning: false, activity: null },
      workers: [],
    })

    await waitFor(() => expect(screen.getByTestId("operation-map-task-88")).toHaveAttribute("data-live", "false"))
  })

  it("motor pausado (isActive=false) congela o pulso mesmo com workers ativos no payload", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(90, "Trabalho suspenso pelo operador", "running"),
    ] as TarefaFake[])
    renderScreen()

    await screen.findByTestId("operation-map-task-90")
    emitirMotorActivity({
      motor: { isActive: true, isRunning: true, activity: { kind: "executing", message: "executando", taskIds: ["90"] } },
      workers: [{ role: "developer", active: true, model: "x", taskId: "90" }],
    })
    await waitFor(() => expect(screen.getByTestId("operation-map-task-90")).toHaveAttribute("data-live", "true"))

    emitirMotorActivity({
      motor: { isActive: false, isRunning: false, activity: null },
      workers: [{ role: "developer", active: true, model: "x", taskId: "90" }],
    })
    await waitFor(() => expect(screen.getByTestId("operation-map-task-90")).toHaveAttribute("data-live", "false"))
  })
})
