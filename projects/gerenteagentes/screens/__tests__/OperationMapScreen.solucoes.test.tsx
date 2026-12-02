// @vitest-environment jsdom
/**
 * Seção "Resolvido pelo Monitor" no detalhe da tarefa (task-p2-1180, subtarefa 7).
 *
 * Valida:
 * - tarefa com soluções aplicadas exibe a seção com badge, resumo da solução,
 *   id do catálogo e a marcação "já resolvia este problema N vezes" quando
 *   `used_existing=1`;
 * - tarefa sem registros NÃO exibe a seção (GET .../tarefas/:id/solucoes vazio);
 * - os dados vêm exclusivamente do endpoint do catálogo (sem duplicação local).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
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

function tarefaFactory(id: number): TarefaFake {
  return {
    id,
    titulo: `Tarefa ${id}`,
    status: "completed",
    projetoId: 1,
    descricao: null,
    dependsOnTaskId: null,
    createdAt: "2026-12-01T12:00:00Z",
    // id 7 é a mais recente — seleção inicial cai nela.
    updatedAt: id === 7 ? "2026-12-01T15:00:00Z" : "2026-12-01T13:00:00Z",
  }
}

const SOLUCOES_TAREFA_7 = [
  {
    id: 11,
    solution_id: 7,
    task_id: "7",
    subtask_id: 900,
    used_existing: 1,
    applied_at: "2026-12-01T14:00:00Z",
    error_summary: "deploy falhou na migration 0005 (sintaxe)",
    solution_summary: "corrigir sintaxe da migration 0005 e reexecutar o deploy",
    category: "deploy_failed",
    agent_name: "bibliotecaglobal",
    model: "gpt-5.6-sol",
    resolved_by_agent: "bibliotecaglobal",
    resolved_by_model: "gpt-5.6-sol",
    resolved_count: 3,
    last_resolved_at: "2026-12-01T14:00:00Z",
  },
]

/** Bundle fake: registra chamadas e responde o contrato do catálogo. */
function bundleFalso(tarefas: TarefaFake[], chamadas: string[]) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string, config?: { body?: unknown }) => {
        chamadas.push(`${method} ${path}`)
        if (path === "/gerenteagentes/tarefas-com-status") return tarefas
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
        if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: true, task: { status: "completed", title: "Tarefa" } }
        if (path.endsWith("/subtarefas")) return []
        if (path.endsWith("/chat")) return []
        if (path.startsWith("/gerenteagentes/motor-v3/tarefas/")) {
          return path.includes("/7/solucoes") ? { items: SOLUCOES_TAREFA_7 } : { items: [] }
        }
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

beforeEach(() => {
  globalThis.__bundleMapa = undefined
})

afterEach(() => {
  delete globalThis.__bundleMapa
})

describe("OperationMapScreen — seção Resolvido pelo Monitor", () => {
  it("exibe badge, resumo, id do catálogo e reuso quando há soluções registradas", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(7)], chamadas)
    renderScreen()

    await screen.findByTestId("operation-map-task-7")
    fireEvent.click(screen.getByTestId("operation-map-task-7"))

    const section = await screen.findByTestId("monitor-solucoes-section")
    expect(section).toBeInTheDocument()
    expect(screen.getByText("Resolvido pelo Monitor")).toBeInTheDocument()
    expect(screen.getByTestId("monitor-solucoes-badge")).toBeInTheDocument()
    expect(screen.getByTestId("monitor-solucao-catalogo-11")).toHaveTextContent("catálogo #7")
    expect(screen.getByTestId("monitor-solucao-resumo-11")).toHaveTextContent(
      "corrigir sintaxe da migration 0005 e reexecutar o deploy",
    )
    expect(screen.getByTestId("monitor-solucao-reuso-11")).toHaveTextContent("já resolvia este problema 3 vezes")

    // Fonte única: os dados vêm apenas do endpoint do catálogo (sem duplicar chamada).
    expect(chamadas.filter(c => c === "GET /gerenteagentes/motor-v3/tarefas/7/solucoes")).toHaveLength(1)
  })

  it("não exibe a seção quando a tarefa não possui soluções registradas", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(7), tarefaFactory(8)], chamadas)
    renderScreen()

    // Seleção inicial: tarefa 7 (concluída mais recente) — tem soluções.
    await screen.findByTestId("operation-map-task-7")
    fireEvent.click(screen.getByTestId("operation-map-task-7"))
    await screen.findByTestId("monitor-solucoes-section")

    // Troca para a tarefa 8 — sem registro: a seção some.
    fireEvent.click(screen.getByTestId("operation-map-task-8"))
    await waitFor(() => expect(screen.queryByTestId("monitor-solucoes-section")).not.toBeInTheDocument())
    expect(chamadas).toContain("GET /gerenteagentes/motor-v3/tarefas/8/solucoes")
  })
})
