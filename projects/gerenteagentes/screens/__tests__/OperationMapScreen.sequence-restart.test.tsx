// @vitest-environment jsdom
/**
 * Testes da resiliência de sequência/replay a restart do servidor (B2)
 * no OperationMapScreen (task-p2-1298, subtarefa 2).
 *
 * Valida:
 * - mapLastSequenceRef é escrito a cada evento/snapshot recebido no canal map
 *   (antes nunca era escrito e o resume entre recriações do efeito não
 *   funcionava) — evidência: a instância do canal map é recriada com
 *   `lastSequence` igual ao cursor registrado.
 * - Regressão de sequência no canal task dispara reconciliação do detalhe
 *   via REST (refreshSelected), sem alterar a semântica de replay_unavailable.
 * - Regressão de sequência no canal feed dispara recarga do snapshot REST.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

interface OpcoesFake {
  channel?: string
  lastSequence?: number
  onMessage?: (message: unknown) => void
  onServerRestart?: () => void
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
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 7, nome: "Projeto Gerenciado" }] }
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
        if (path === "/gerenteagentes/operational-feed") return { items: [] }
        if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: false, message: "Não enviada" }
        if (path.endsWith("/subtarefas")) return []
        if (path.endsWith("/chat")) return []
        if (path.endsWith("/duracoes")) return { tarefaId: tarefas[0]?.id ?? 1, geradoEm: "2026-09-13T13:00:00Z", totalSegundos: 0, atividades: [] }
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

async function aguardarCanais() {
  await waitFor(() => {
    expect(realtimeClients.items.some(i => i.options.channel === "map")).toBe(true)
  })
}

function instanciasDoCanal(nome: string) {
  // O canal "task" não define o campo channel (o RealtimeClient usa "task"
  // como padrão); nos mocks a ausência equivale ao padrão.
  return realtimeClients.items.filter(i => (i.options.channel ?? "task") === nome)
}

afterEach(() => {
  vi.restoreAllMocks()
  delete globalThis.__bundleMapa
})

describe("OperationMapScreen — mapLastSequenceRef é escrito (B2)", () => {
  it("evento entregue no canal map é registrado no cursor usado na recriação do efeito", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(42, "Tarefa A", "running", 7),
      // B11: a troca de seleção no MESMO projeto não recria mais o socket; a
      // recriação esperada aqui vem da troca de projeto (deps = mapProjectId).
      tarefaFactory(43, "Tarefa B", "running", 8),
    ], chamadas)
    renderScreen()
    await aguardarCanais()

    // A carga inicial cria o canal map para o projeto da seleção (7). A
    // seleção inicial é estável (42) e nenhuma recriação ocorre até trocar de
    // projeto.
    await waitFor(() => {
      expect(instanciasDoCanal("map").length).toBeGreaterThanOrEqual(1)
    })
    const estaveis = instanciasDoCanal("map").length
    await new Promise(r => setTimeout(r, 150))
    expect(instanciasDoCanal("map").length).toBe(estaveis)
    const instanciaAtual = instanciasDoCanal("map")[estaveis - 1]!

    // Evento entregue no canal map: o handler do OperationMapScreen deve
    // escrever mapLastSequenceRef com a sequence do evento.
    act(() => {
      instanciaAtual.options.onMessage?.({
        type: "event",
        event: {
          type: "task.counters.updated",
          taskId: 42,
          projectId: 640, // tenant do envelope — irrelevante para o cursor
          occurredAt: "2026-12-15T12:00:00.000Z",
          sequence: 77,
          payload: { total: 3 },
        },
      })
    })

    // Troca de projeto (seleção de tarefa em outro projeto) recria o canal map;
    // a nova instância precisa reconectar com lastSequence=77 (o ref é escrito)
    // e não com undefined.
    fireEvent.click(screen.getByTestId("operation-map-task-43"))
    await waitFor(() => {
      const instancias = instanciasDoCanal("map")
      expect(instancias.length).toBeGreaterThan(estaveis)
      const ultima = instancias[instancias.length - 1]!
      expect(ultima.options.lastSequence).toBe(77)
    })
  })

  it("map_snapshot/map_subscribed atualizam o cursor do canal map (currentSequence)", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(42, "Tarefa A", "running", 7),
      tarefaFactory(43, "Tarefa B", "running", 7),
    ], chamadas)
    renderScreen()
    await aguardarCanais()

    await waitFor(() => {
      expect(instanciasDoCanal("map").length).toBeGreaterThanOrEqual(1)
    })
    const estaveis = instanciasDoCanal("map").length
    await new Promise(r => setTimeout(r, 150))
    expect(instanciasDoCanal("map").length).toBe(estaveis)
    const instanciaAtual = instanciasDoCanal("map")[estaveis - 1]!

    act(() => {
      instanciaAtual.options.onMessage?.({
        type: "map_subscribed",
        projectId: 640,
        currentSequence: 12,
      })
    })
    act(() => {
      instanciaAtual.options.onMessage?.({
        type: "map_snapshot",
        projectId: 640,
        currentSequence: 34,
        snapshot: {
          projectId: 640,
          // Snapshot completo (merge campo a campo preserva o resto). A tarefa 43
          // pertence a outro projeto gerenciado (8): selecioná-la muda o
          // mapProjectId e recria o canal — a seleção no mesmo projeto não recria
          // (B11).
          tasks: [
            { taskId: 42, title: "Tarefa A", status: "running", managedProjectId: 7 },
            { taskId: 43, title: "Tarefa B", status: "running", managedProjectId: 8 },
          ],
          counters: { total: 2 },
        },
      })
    })

    // Recriação do canal map (troca de projeto) deve reconectar com o último
    // currentSequence (34).
    fireEvent.click(screen.getByTestId("operation-map-task-43"))
    await waitFor(() => {
      const instancias = instanciasDoCanal("map")
      expect(instancias.length).toBeGreaterThan(estaveis)
      const ultima = instancias[instancias.length - 1]!
      expect(ultima.options.lastSequence).toBe(34)
    })
  })
})

describe("OperationMapScreen — reconciliação em regressão de sequência (B2)", () => {
  it("onServerRestart do canal task recarrega o detalhe via REST (refreshSelected)", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(42, "Tarefa do mapa", "running")], chamadas)
    renderScreen()
    await aguardarCanais()
    await waitFor(() => {
      expect(realtimeClients.items.some(i => (i.options.channel ?? "task") === "task")).toBe(true)
    })

    const canalTask = instanciasDoCanal("task")[0]!
    expect(typeof canalTask.options.onServerRestart).toBe("function")

    const antes = chamadas.filter(c => c.includes("motor-detail")).length
    act(() => {
      canalTask.options.onServerRestart?.()
    })
    await waitFor(() => {
      const depois = chamadas.filter(c => c.includes("motor-detail")).length
      expect(depois).toBeGreaterThan(antes)
    })
  })

  it("onServerRestart do canal feed recarrega o snapshot REST do feed", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(42, "Tarefa do mapa", "running")], chamadas)
    renderScreen()
    await aguardarCanais()
    await waitFor(() => {
      expect(realtimeClients.items.some(i => i.options.channel === "project-feed")).toBe(true)
    })

    const canalFeed = instanciasDoCanal("project-feed")[0]!
    expect(typeof canalFeed.options.onServerRestart).toBe("function")

    const antes = chamadas.filter(c => c.includes("operational-feed")).length
    act(() => {
      canalFeed.options.onServerRestart?.()
    })
    await waitFor(() => {
      const depois = chamadas.filter(c => c.includes("operational-feed")).length
      expect(depois).toBeGreaterThan(antes)
    })
  })
})
