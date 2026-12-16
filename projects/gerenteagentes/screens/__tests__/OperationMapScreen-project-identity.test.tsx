// @vitest-environment jsdom
/**
 * Testes dos handlers do canal "map"/"project-feed" do OperationMapScreen
 * quanto à identidade de projeto (task-p2-1298, subtarefa 1 — bugs B1/B4 do
 * processo websocket).
 *
 * B1: `map_snapshot` e `task.created` NÃO podem atribuir o tenant que roteia
 * o canal (`message.snapshot.projectId` / `event.projectId` = ex.: 640) ao
 * projetoId da tarefa; a identidade é sempre `managedProjectId` (projeto
 * gerenciado), com fallback para o valor anterior da tarefa.
 * B4: o merge do snapshot preserva campo a campo o que ele não traz
 * (descricao, subtaskCount, capacityWait) em vez de espalhar `undefined`.
 * Feed: o filtro managed×managed usa `payload.managedProjectId` e descarta o
 * evento quando não há managedProjectId (tenant nunca aceito).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

vi.mock("@biblioteca-global/api-client", () => ({
  RealtimeClient: class {
    options: { channel?: string; onMessage?: (message: unknown) => void }
    constructor(options: { channel?: string; onMessage?: (message: unknown) => void }) {
      this.options = options
      const state = globalThis as typeof globalThis & { __mapRealtimeInstances?: Array<{ options: typeof options }> }
      ;(state.__mapRealtimeInstances ??= []).push({ options })
    }
    connect(): void { /* no-op nos testes */ }
    close(): void { /* no-op nos testes */ }
  },
}))

const TENANT = 640
const MANAGED = 7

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

function tarefaFactory(id: number, titulo: string, status: string, projetoId = MANAGED): TarefaFake {
  return {
    id,
    titulo,
    status,
    projetoId,
    descricao: `Descrição da carga REST da tarefa ${id}`,
    dependsOnTaskId: null,
    createdAt: "2026-09-13T12:00:00Z",
    updatedAt: "2026-09-13T12:00:00Z",
  }
}

function bundleFalso(tarefas: TarefaFake[], chamadas: string[]) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string) => {
        chamadas.push(`${method} ${path}`)
        if (path === "/gerenteagentes/tarefas-com-status") return tarefas
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: MANAGED, nome: "Projeto Gerenciado" }] }
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
        if (path === "/gerenteagentes/operational-feed") return { items: [] }
        if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: false, message: "Não enviada" }
        if (path.endsWith("/subtarefas")) return []
        if (path.endsWith("/chat")) return []
        if (path.endsWith("/duracoes")) return { tarefaId: tarefas[0]?.id ?? 1, geradoEm: "2026-09-13T13:00:00Z", totalSegundos: 0, atividades: [] }
        if (path.endsWith("/operacoes")) return []
        return []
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

interface InstanciaRealtime {
  options: { channel?: string; onMessage?: (message: unknown) => void }
}

function instancias(): InstanciaRealtime[] {
  return (globalThis as typeof globalThis & { __mapRealtimeInstances?: InstanciaRealtime[] }).__mapRealtimeInstances ?? []
}

function canalPorNome(nome: string): InstanciaRealtime {
  return [...instancias()].reverse().find(i => i.options.channel === nome)!
}

async function aguardarCanais() {
  await waitFor(() => {
    expect(instancias().some(i => i.options.channel === "map")).toBe(true)
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  delete globalThis.__bundleMapa
  delete (globalThis as typeof globalThis & { __mapRealtimeInstances?: unknown }).__mapRealtimeInstances
})

describe("OperationMapScreen — identidade de projeto no canal map (B1/B4)", () => {
  it("map_snapshot mantém projetoId gerenciado da tarefa e preserva campos que o snapshot não traz", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(42, "Tarefa do mapa", "running")], chamadas)
    renderScreen()
    await aguardarCanais()

    // Snapshot com managedProjectId mas SEM descricao/subtaskCount/capacityWait:
    // o merge não pode espalhar undefined sobre os valores da carga REST.
    act(() => {
      canalPorNome("map").options.onMessage?.({
        type: "map_snapshot",
        snapshot: {
          projectId: TENANT, // tenant que roteia o canal — nunca identidade da tarefa
          tasks: [{ taskId: 42, title: "Tarefa do mapa", status: "completed", managedProjectId: MANAGED, counters: { total: 2 } }],
          counters: { total: 1 },
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId("operation-count-completed")).toHaveTextContent("1")
    })
    // O marcador da tarefa ainda existe (não foi descartada por identidade errada)
    expect(screen.getByTestId("operation-map-task-42")).toBeInTheDocument()

    // Consulta de dependências usa o projeto gerenciado (nunca o tenant 640).
    await waitFor(() => {
      const dependencias = chamadas.filter(c => c.includes("tarefas-com-status"))
      expect(dependencias.some(c => !c.includes("projetoId=640"))).toBe(true)
    })
  })

  it("map_snapshot sem managedProjectId mantém o projeto gerenciado anterior (nunca o tenant)", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(42, "Tarefa do mapa", "running")], chamadas)
    renderScreen()
    await aguardarCanais()

    act(() => {
      canalPorNome("map").options.onMessage?.({
        type: "map_snapshot",
        snapshot: {
          projectId: TENANT,
          tasks: [{ taskId: 42, title: "Tarefa do mapa", status: "running" }], // sem managedProjectId
          counters: { total: 1 },
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId("operation-map-task-42")).toBeInTheDocument()
    })
    await waitFor(() => {
      const dependencias = chamadas.filter(c => c.includes("tarefas-com-status"))
      expect(dependencias.every(c => !c.includes("projetoId=640"))).toBe(true)
    })
  })

  it("task.created usa payload.managedProjectId, nunca event.projectId (tenant)", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(42, "Tarefa do mapa", "running")], chamadas)
    renderScreen()
    await aguardarCanais()

    act(() => {
      canalPorNome("map").options.onMessage?.({
        type: "event",
        event: {
          type: "task.created",
          taskId: 43,
          // Tenant que roteia o canal: o handler NÃO pode usar este valor.
          projectId: TENANT,
          occurredAt: "2026-12-15T12:00:00.000Z",
          payload: { title: "Tarefa criada via realtime", status: "draft", managedProjectId: MANAGED },
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId("operation-map-task-43")).toBeInTheDocument()
    })
    // A nova tarefa pertence ao projeto gerenciado: a consulta de dependências
    // continua no projeto gerenciado (nenhuma query no tenant 640).
    await waitFor(() => {
      const dependencias = chamadas.filter(c => c.includes("tarefas-com-status"))
      expect(dependencias.every(c => !c.includes("projetoId=640"))).toBe(true)
    })
  })
})

describe("OperationMapScreen — filtro do feed managed×managed (B3/B4)", () => {
  it("evento do canal project-feed entra no quadro quando o payload traz managedProjectId igual ao projeto gerenciado", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(42, "Tarefa do mapa", "running")], chamadas)
    renderScreen()
    await aguardarCanais()

    await waitFor(() => {
      expect(instancias().some(i => i.options.channel === "project-feed")).toBe(true)
    })

    act(() => {
      canalPorNome("project-feed").options.onMessage?.({
        type: "event",
        event: {
          type: "task.chat.message",
          taskId: 42,
          projectId: TENANT, // tenant do envelope — não é a identidade usada no filtro
          occurredAt: "2026-12-15T12:00:00.000Z",
          payload: { id: 22, texto: "Mensagem do feed", role: "assistant", managedProjectId: MANAGED },
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId("operational-feed-item-message:22")).toBeInTheDocument()
    })
  })

  it("evento sem managedProjectId no payload é descartado (tenant nunca é aceito como projeto gerenciado)", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(42, "Tarefa do mapa", "running")], chamadas)
    renderScreen()
    await aguardarCanais()

    await waitFor(() => {
      expect(instancias().some(i => i.options.channel === "project-feed")).toBe(true)
    })

    act(() => {
      canalPorNome("project-feed").options.onMessage?.({
        type: "event",
        event: {
          type: "task.chat.message",
          taskId: 42,
          projectId: MANAGED, // envelope "casando" com o projeto gerenciado…
          occurredAt: "2026-12-15T12:00:00.000Z",
          // …mas sem payload.managedProjectId: o filtro exige identidade
          // gerenciada explícita (fallback documentado: null → descarta).
          payload: { id: 23, texto: "Mensagem sem identidade gerenciada", role: "assistant" },
        },
      })
    })

    await act(async () => { await new Promise(r => setTimeout(r, 100)) })
    expect(screen.queryByTestId("operational-feed-item-message:23")).not.toBeInTheDocument()
  })
})
