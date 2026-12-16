// @vitest-environment jsdom
/**
 * Visibilidade do projeto de origem no Mapa de agentes
 * (roteador-macro-executor-projeto-20261215, subtarefa 3; incidente NicaPetShop):
 *
 * - o detalhe exibe o chip "Projeto de origem" SOMENTE quando o projeto da
 *   tarefa difere da origem (setup-nicapetshop no projeto 1 com origem 18);
 * - tarefa sem origem divergente não exibe o chip;
 * - o canvas oferece o filtro "Projeto de origem" e ele filtra as tarefas.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"
import OperationMapCanvas from "../OperationMapCanvas"
import type { FlowTask } from "../TaskFlowMap"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

vi.mock("@biblioteca-global/api-client", () => ({
  RealtimeClient: class {
    connect(): void {}
    close(): void {}
  },
}))

interface TarefaFake {
  id: number
  titulo: string
  status: string
  projetoId: number
  origemProjetoId?: number | null
  origemProjetoSlug?: string | null
  origemProjetoNome?: string | null
  origemDivergente?: boolean | null
  descricao: string | null
  dependsOnTaskId: number | null
  createdAt: string
  updatedAt: string
}

function tarefaFactory(overrides: Partial<TarefaFake> & { id: number; titulo: string; status: string }): TarefaFake {
  return {
    projetoId: 1,
    descricao: null,
    dependsOnTaskId: null,
    createdAt: "2026-12-16T12:00:00Z",
    updatedAt: "2026-12-16T12:00:00Z",
    ...overrides,
  }
}

function bundleFalso(tarefas: TarefaFake[]) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string) => {
        if (path === "/gerenteagentes/tarefas-com-status") return tarefas
        if (path === "/gerenteagentes/projetos_captados") {
          return {
            items: [
              { id: 1, nome: "Biblioteca Global", slug: "biblioteca-global" },
              { id: 18, nome: "NicaPetShop", slug: "nicapetshop" },
            ],
          }
        }
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") {
          return { canStart: true, reasons: [], pendingRequests: 0 }
        }
        if (path.endsWith("/motor-detail")) {
          return { motorId: "m1", exists: false, message: "Não enviada" }
        }
        if (path.endsWith("/subtarefas")) return []
        if (path.endsWith("/chat")) return []
        if (path.endsWith("/duracoes")) {
          return { tarefaId: 7, geradoEm: "2026-12-16T13:00:00Z", totalSegundos: 0, atividades: [] }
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

async function abrirDetalhe(taskId: number) {
  await screen.findByTestId(`operation-map-task-${taskId}`)
  fireEvent.click(screen.getByTestId(`operation-map-task-${taskId}`))
}

afterEach(() => {
  vi.restoreAllMocks()
  delete globalThis.__bundleMapa
})

describe("OperationMapScreen — chip 'Projeto de origem' no detalhe da tarefa", () => {
  it("exibe o chip quando o projeto difere da origem (setup-nicapetshop no projeto 1, origem 18)", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory({
        id: 1299,
        titulo: "Setup do projeto: NicaPetShop",
        status: "paused",
        projetoId: 1,
        origemProjetoId: 18,
        origemProjetoSlug: "nicapetshop",
        origemDivergente: true,
      }),
    ])
    renderScreen()
    await abrirDetalhe(1299)
    const chip = await screen.findByTestId("task-detail-origem-projeto-1299")
    expect(chip).toHaveTextContent("Projeto de origem: NicaPetShop")
  })

  it("usa o slug quando o nome da origem não está no payload (fallback da API)", async () => {
    // Projeto de origem 19 fora da lista de projetos do mapa → a tela não
    // consegue enriquecer o nome e cai no slug da API.
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory({
        id: 1301,
        titulo: "Macro 2",
        status: "planned",
        projetoId: 1,
        origemProjetoId: 19,
        origemProjetoSlug: "nicapetshop",
        origemProjetoNome: null,
        origemDivergente: true,
      }),
    ])
    renderScreen()
    await abrirDetalhe(1301)
    const chip = await screen.findByTestId("task-detail-origem-projeto-1301")
    expect(chip).toHaveTextContent("Projeto de origem: nicapetshop")
  })

  it("não exibe o chip quando a tarefa não tem origem divergente", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory({ id: 7, titulo: "Tarefa comum", status: "paused", projetoId: 1 }),
    ])
    renderScreen()
    await abrirDetalhe(7)
    expect(screen.queryByTestId("task-detail-origem-projeto-7")).not.toBeInTheDocument()
  })

  it("não exibe o chip quando origem == projeto da tarefa (materializada no próprio projeto)", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory({
        id: 8,
        titulo: "Macro no próprio projeto",
        status: "planned",
        projetoId: 18,
        origemProjetoId: 18,
        origemProjetoSlug: "nicapetshop",
        origemDivergente: false,
      }),
    ])
    renderScreen()
    await abrirDetalhe(8)
    expect(screen.queryByTestId("task-detail-origem-projeto-8")).not.toBeInTheDocument()
  })
})

describe("OperationMapCanvas — filtro por projeto de origem", () => {
  function task(overrides: Partial<FlowTask> & { id: number; titulo: string; status: string }): FlowTask {
    return { projetoId: 1, ...overrides }
  }

  function renderCanvas(tarefas: FlowTask[]) {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1280 })
    return render(
      <BibliotecaThemeProvider>
        <OperationMapCanvas
          tarefas={tarefas}
          projetos={[{ id: 1, nome: "Biblioteca Global" }, { id: 18, nome: "NicaPetShop" }]}
          selectedTaskId=""
          onSelectTask={() => {}}
        />
      </BibliotecaThemeProvider>,
    )
  }

  /** Abre o combobox "Projeto de origem" (testid) e escolhe a opção pelo nome. */
  async function escolherOrigem(nome: string) {
    const control = screen.getByTestId("map-filter-origem-projeto").closest(".MuiFormControl-root")
    if (!control) throw new Error("FormControl de origem não encontrado")
    const combobox = control.querySelector("[role='combobox']")
    if (!combobox) throw new Error("combobox de origem não encontrado")
    await userEvent.click(combobox as HTMLElement)
    const opcao = await screen.findByRole("option", { name: nome })
    await userEvent.click(opcao)
  }


  /**
   * O contador "N de M tarefas" fica dividido em nós filhos do StatPill;
   * a asserção normaliza o texto do container.
   */
  function textoContador(): string {
    const canvas = screen.getByTestId("operation-map-canvas")
    const pill = [...canvas.querySelectorAll(".MuiBox-root")].find((b) => / de \d+ tarefas/.test(b.textContent ?? ""))
    return (pill?.textContent ?? "").replace(/\s+/g, " ").trim()
  }

  it("renderiza o seletor 'Projeto de origem' e filtra pela origem escolhida", async () => {
    renderCanvas([
      task({ id: 1299, titulo: "Setup NicaPetShop", status: "paused", projetoId: 1, origemProjetoId: 18, origemDivergente: true }),
      task({ id: 500, titulo: "Tarefa biblioteca", status: "running", projetoId: 1 }),
    ])

    expect(screen.getByTestId("map-filter-origem-projeto")).toBeInTheDocument()
    await escolherOrigem("NicaPetShop")

    await waitFor(() => {
      expect(screen.getByTestId("operation-map-task-1299")).toBeInTheDocument()
    })
    expect(screen.queryByTestId("operation-map-task-500")).not.toBeInTheDocument()
    // Contador reflete o filtro ativo (1 de 2).
    await waitFor(() => {
      expect(textoContador()).toBe("1 de 2 tarefas")
    })
  })

  it("sem filtro de origem, todas as tarefas permanecem visíveis", () => {
    renderCanvas([
      task({ id: 1299, titulo: "Setup NicaPetShop", status: "paused", projetoId: 1, origemProjetoId: 18 }),
      task({ id: 500, titulo: "Tarefa biblioteca", status: "running", projetoId: 1 }),
    ])
    expect(screen.getByTestId("operation-map-task-1299")).toBeInTheDocument()
    expect(screen.getByTestId("operation-map-task-500")).toBeInTheDocument()
    expect(textoContador()).toBe("2 de 2 tarefas")
  })

  it("tarefa sem origem declarada é tratada como própria ao filtrar por origem", async () => {
    renderCanvas([
      task({ id: 1299, titulo: "Setup NicaPetShop", status: "paused", projetoId: 1, origemProjetoId: 18, origemDivergente: true }),
      task({ id: 501, titulo: "Histórica nicapetshop", status: "planned", projetoId: 18 }),
    ])
    await escolherOrigem("NicaPetShop")
    await waitFor(() => {
      expect(screen.getByTestId("operation-map-task-1299")).toBeInTheDocument()
      expect(screen.getByTestId("operation-map-task-501")).toBeInTheDocument()
    })
    expect(textoContador()).toBe("2 de 2 tarefas")
  })

  it("'Limpar filtros' restaura a lista completa após filtrar por origem", async () => {
    renderCanvas([
      task({ id: 1299, titulo: "Setup NicaPetShop", status: "paused", projetoId: 1, origemProjetoId: 18, origemDivergente: true }),
      task({ id: 500, titulo: "Tarefa biblioteca", status: "running", projetoId: 1 }),
    ])
    await escolherOrigem("NicaPetShop")
    await waitFor(() => {
      expect(screen.queryByTestId("operation-map-task-500")).not.toBeInTheDocument()
    })
    await userEvent.click(screen.getByRole("button", { name: /Limpar filtros/i }))
    await waitFor(() => {
      expect(screen.getByTestId("operation-map-task-500")).toBeInTheDocument()
    })
    await waitFor(() => {
      expect(textoContador()).toBe("2 de 2 tarefas")
    })
  })
})
