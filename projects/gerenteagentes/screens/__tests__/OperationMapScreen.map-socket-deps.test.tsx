// @vitest-environment jsdom
/**
 * B11 (task-p2-1298/2215) — deps do efeito do canal "map" no
 * OperationMapScreen. Antes, selectedId/loadDetail/loadOperations/loadSubtasks
 * faziam parte das deps: trocar a tarefa selecionada recriava o socket do mapa
 * (ticket + snapshot N+1 repetidos) a cada seleção. Válidos aqui:
 * - seleção de outra tarefa do MESMO projeto: 0 recriações do canal map;
 * - seleção de tarefa de OUTRO projeto: o canal é recriado (por projeto, não
 *   por tarefa);
 * - o handler do canal continua aplicando task.updated à seleção CORRETA
 *   (lida por ref, não por closure congelado na criação do socket).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

// Painel de detalhe amplo: `detail-content` renderiza junto do canvas (mesmo
// padrão dos testes de seleção).
let mockIsWideScreen = true
vi.mock("@mui/material", async () => {
  const actual = await vi.importActual("@mui/material")
  return {
    ...actual,
    useMediaQuery: () => mockIsWideScreen,
  }
})

interface OpcoesFake {
  channel?: string
  taskId?: number
  onMessage?: (message: unknown) => void
}

const realtimeClients = vi.hoisted(() => ({
  items: [] as Array<{ options: OpcoesFake }>,
}))

vi.mock("@biblioteca-global/api-client", () => ({
  RealtimeClient: class {
    options: OpcoesFake
    constructor(options: OpcoesFake) {
      this.options = options
      realtimeClients.items.push({ options })
    }
    connect(): void { /* no-op nos testes */ }
    close(): void { /* no-op nos testes */ }
  },
}))

beforeEach(() => {
  realtimeClients.items.length = 0
  mockIsWideScreen = true
})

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

function tarefaFactory(id: number, titulo: string, status: string, projetoId = 7): TarefaFake {
  return {
    id,
    titulo,
    status,
    projetoId,
    descricao: `Descrição REST de ${titulo}`,
    dependsOnTaskId: null,
    createdAt: "2026-12-15T12:00:00Z",
    updatedAt: "2026-12-15T12:00:00Z",
  }
}

function bundleFalso(tarefas: TarefaFake[], chamadas: string[]) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string) => {
        chamadas.push(`${method} ${path}`)
        if (path === "/gerenteagentes/tarefas-com-status") return tarefas
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 7, nome: "Projeto A" }, { id: 8, nome: "Projeto B" }] }
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
        if (path === "/gerenteagentes/operational-feed") return { items: [] }
        if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: false, message: "Não enviada" }
        if (path.endsWith("/subtarefas")) return []
        if (path.endsWith("/chat")) return []
        if (path.endsWith("/duracoes")) return { tarefaId: tarefas[0]?.id ?? 1, geradoEm: "2026-12-15T13:00:00Z", totalSegundos: 0, atividades: [] }
        if (path.endsWith("/operacoes-motor")) return []
        if (path.endsWith("/solucoes")) return { items: [] }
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

function instanciasDoCanal(nome: string) {
  return realtimeClients.items.filter(i => (i.options.channel ?? "task") === nome)
}

async function estabilizarCanalMap() {
  await waitFor(() => {
    expect(instanciasDoCanal("map").length).toBeGreaterThanOrEqual(1)
  })
  await new Promise(resolve => setTimeout(resolve, 150))
  const estaveis = instanciasDoCanal("map").length
  expect(instanciasDoCanal("map").length).toBe(estaveis)
  return estaveis
}

afterEach(() => {
  vi.restoreAllMocks()
  delete globalThis.__bundleMapa
})

describe("OperationMapScreen — efeito do canal map não depende de seleção (B11)", () => {
  it("selecionar outra tarefa do MESMO projeto não recria o socket do mapa", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(42, "Tarefa A", "running", 7),
      tarefaFactory(43, "Tarefa B", "running", 7),
    ], chamadas)
    renderScreen()
    const estaveis = await estabilizarCanalMap()
    const ticketsAntes = chamadas.length

    fireEvent.click(screen.getByTestId("operation-map-task-43"))

    // A seleção de fato mudou: o canal "task" (detalhe) é recriado para a
    // tarefa 43 — sem isso o teste provaria apenas um clique inócuo.
    await waitFor(() => {
      const canalTask = instanciasDoCanal("task")
      expect(canalTask[canalTask.length - 1]?.options.taskId).toBe(43)
    })

    // O canal map NÃO pode ganhar instância nova (0 recriações → 0 tickets e
    // 0 snapshots N+1 repetidos) e nenhuma requisição REST extra de lista.
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(instanciasDoCanal("map").length).toBe(estaveis)
    expect(chamadas.filter(c => c.includes("tarefas-com-status"))).toHaveLength(1)
    expect(ticketsAntes).toBeGreaterThan(0)
  })

  it("selecionar tarefa de OUTRO projeto recria o socket do mapa (por projeto)", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(42, "Tarefa A", "running", 7),
      tarefaFactory(43, "Tarefa B", "running", 8),
    ], chamadas)
    renderScreen()
    const estaveis = await estabilizarCanalMap()

    fireEvent.click(screen.getByTestId("operation-map-task-43"))

    await waitFor(() => {
      expect(instanciasDoCanal("map").length).toBe(estaveis + 1)
    })
  })

  it("eventos do socket antigo continuam atingindo a seleção corrente após B11", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(42, "Tarefa A", "running", 7),
      tarefaFactory(43, "Tarefa B", "running", 7),
    ], chamadas)
    renderScreen()
    const estaveis = await estabilizarCanalMap()
    const instanciaMap = instanciasDoCanal("map")[estaveis - 1]!

    // Troca de seleção no mesmo projeto (sem recriar o socket)...
    fireEvent.click(screen.getByTestId("operation-map-task-43"))
    await waitFor(() => {
      const canalTask = instanciasDoCanal("task")
      expect(canalTask[canalTask.length - 1]?.options.taskId).toBe(43)
    })
    expect(instanciasDoCanal("map").length).toBe(estaveis)

    // ...então um task.updated da tarefa 43 entregue pela MESMA instância do
    // canal (criada quando a seleção era 42) precisa atingir a tarefa 43 na UI.
    // Com o efeito dependendo de selectedId havia recriação a cada clique; sem
    // o espelho em ref (mapSelectedIdRef), o ramo de merge do detalhe ficava
    // preso ao closure velho (42) e ignorava a seleção atual.
    await screen.findByTestId("detail-content")
    instanciaMap.options.onMessage?.({
      type: "event",
      event: {
        type: "task.updated",
        taskId: 43,
        projectId: 640,
        occurredAt: "2026-12-16T12:00:00.000Z",
        sequence: 5,
        payload: { titulo: "Título B atualizado" },
      },
    })

    await waitFor(() => {
      expect(screen.getByTestId("detail-content")).toHaveTextContent("Título B atualizado")
    })
  })
})
