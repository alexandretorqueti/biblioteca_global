// @vitest-environment jsdom
/**
 * Subtask 1774 — auto-seleção de tarefa no Mapa de agentes quando alguém
 * dispara `bg:navigate` com `detail.tarefaId` (caso real: link do badge
 * setup_status=blocked na grid da tela Projetos). Cobre os dois fluxos:
 * 1) evento recebido com a tela montada e tarefas já carregadas;
 * 2) evento recebido antes da carga (pendência guardada e consumida quando a
 *    tarefa chega na lista).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

vi.mock("@biblioteca-global/api-client", () => ({
  RealtimeClient: class {
    connect(): void { /* no-op */ }
    close(): void { /* no-op */ }
  },
}))

let mockIsWideScreen = true
vi.mock("@mui/material", async () => {
  const actual = await vi.importActual("@mui/material")
  return { ...actual, useMediaQuery: () => mockIsWideScreen }
})

interface TarefaFake {
  id: number
  titulo: string
  status: string
  projetoId: number
  createdAt: string
  updatedAt: string
}

function tarefaFactory(id: number, titulo: string, status: string): TarefaFake {
  return {
    id,
    titulo,
    status,
    projetoId: 1,
    createdAt: "2026-12-01T12:00:00Z",
    updatedAt: "2026-12-03T12:00:00Z",
  }
}

function bundleFalso(respostaTarefas: Promise<TarefaFake[]> | TarefaFake[]) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (_method: string, path: string) => {
        if (path === "/gerenteagentes/tarefas-com-status") return respostaTarefas
        if (path === "/gerenteagentes/projetos_captados") {
          return { items: [{ id: 1, nome: "Projeto X" }] }
        }
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") {
          return { canStart: true, reasons: [], pendingRequests: 0 }
        }
        if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: false, message: "Não enviada" }
        if (path.endsWith("/subtarefas")) return []
        if (path.endsWith("/chat")) return []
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

function navegarParaTarefa(tarefaId: string | number) {
  window.dispatchEvent(
    new CustomEvent("bg:navigate", {
      detail: { path: "mapa-agentes", tarefaId: String(tarefaId) },
    }),
  )
}

afterEach(() => {
  vi.restoreAllMocks()
  delete globalThis.__bundleMapa
  mockIsWideScreen = true
})

describe("OperationMapScreen — bg:navigate com tarefaId", () => {
  it("seleciona a tarefa pedida quando a lista já está carregada", async () => {
    // Tarefa 10 (paused) vence a seleção inicial; alvo é a 42 (running).
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(10, "Tarefa pausada inicial", "paused"),
      tarefaFactory(42, "Missão de setup da 1181", "running"),
    ])
    renderScreen()

    await waitFor(() => {
      expect(screen.getByTestId("detail-content")).toHaveTextContent("Tarefa pausada inicial")
    }, { timeout: 5000 })

    navegarParaTarefa(42)

    await waitFor(() => {
      expect(screen.getByTestId("detail-content")).toHaveTextContent("Missão de setup da 1181")
    }, { timeout: 5000 })
  })

  it("guarda o pedido feito antes da carga e seleciona quando a tarefa chega", async () => {
    let liberarLista: (tarefas: TarefaFake[]) => void = () => undefined
    const lista = new Promise<TarefaFake[]>((resolve) => {
      liberarLista = resolve
    })
    globalThis.__bundleMapa = bundleFalso(lista)
    renderScreen()

    // Pedido chega com a lista ainda em carga (badge clicado durante a troca
    // de rota / REST pendente): deve ficar guardado até a tarefa aparecer.
    navegarParaTarefa(77)
    liberarLista([
      tarefaFactory(10, "Tarefa pausada inicial", "paused"),
      tarefaFactory(77, "Tarefa destravada do bloqueio", "running"),
    ])

    await waitFor(() => {
      expect(screen.getByTestId("detail-content")).toHaveTextContent("Tarefa destravada do bloqueio")
    }, { timeout: 5000 })
  })

  it("ignora bg:navigate sem tarefaId (navegação comum de path)", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(10, "Tarefa pausada inicial", "paused"),
      tarefaFactory(42, "Missão de setup da 1181", "running"),
    ])
    renderScreen()

    await waitFor(() => {
      expect(screen.getByTestId("detail-content")).toHaveTextContent("Tarefa pausada inicial")
    }, { timeout: 5000 })

    window.dispatchEvent(
      new CustomEvent("bg:navigate", { detail: { path: "mapa-agentes" } }),
    )
    window.dispatchEvent(
      new CustomEvent("bg:navigate", { detail: { path: "outro-destino", tarefaId: "42" } }),
    )

    // Nada muda: seleção inicial preservada.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(screen.getByTestId("detail-content")).toHaveTextContent("Tarefa pausada inicial")
  })
})
