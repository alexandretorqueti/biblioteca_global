// @vitest-environment jsdom
/**
 * Testes das ações destrutivas do Mapa de agentes (OperationMapScreen).
 *
 * Bug reportado: "não achei o botão de excluir ou de cancelar na tela mapa do
 * agente". O cancelamento/exclusão existiam apenas na tela "Acompanhar Tarefa";
 * aqui garantimos que o detalhe da tarefa no Mapa exponha os dois botões e que
 * eles chamem os endpoints operacionais do motor:
 *
 *   POST   /gerenteagentes/tarefas/:id/cancel  → interrupção imediata
 *   DELETE /gerenteagentes/tarefas/:id         → exclusão definitiva
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"
import { DEFAULT_TIMEZONE, formatarDataHora } from "../../src/shared/timezone"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

/**
 * O RealtimeClient abre WebSocket; no jsdom não há servidor. O componente só
 * precisa do contrato `connect/close` — o estado realtime é irrelevante aqui.
 */
vi.mock("@biblioteca-global/api-client", () => ({
  RealtimeClient: class {
    options: { channel?: string; onMessage?: (message: unknown) => void }
    constructor(options: { channel?: string; onMessage?: (message: unknown) => void }) {
      this.options = options
      const state = globalThis as typeof globalThis & { __mapRealtimeInstances?: Array<{ options: typeof options }> }
      ;(state.__mapRealtimeInstances ??= []).push({ options })
    }
    connect(): void {
      /* no-op nos testes */
    }
    close(): void {
      /* no-op nos testes */
    }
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
    createdAt: "2026-09-13T12:00:00Z",
    updatedAt: "2026-09-13T12:00:00Z",
  }
}

/** Bundle fake: registra as chamadas e devolve payloads mínimos válidos. */
function bundleFalso(tarefas: TarefaFake[], chamadas: string[], duracoes?: unknown) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (
        method: string,
        path: string,
        config?: { body?: unknown },
      ) => {
        chamadas.push(`${method} ${path} ${JSON.stringify(config?.body ?? {})}`)
        if (path === "/gerenteagentes/tarefas-com-status") return tarefas
        if (path === "/gerenteagentes/projetos_captados") {
          return { items: [{ id: 1, nome: "Projeto X" }] }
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
        if (path.endsWith("/duracoes"))
          return duracoes ?? {
          tarefaId: 7,
          geradoEm: "2026-09-13T13:00:00Z",
          totalSegundos: 6665,
          atividades: [
            { tipo: "analise_ia", rotulo: "IA analisando", segundos: 4820, intervalos: [{ inicio: "2026-09-13T12:00:00Z", fim: "2026-09-13T13:20:20Z", detalhe: "modelo X" }] },
            // task-p2-1274 subtarefa 3: o fixture padrão passa a cobrir o contrato
            // estruturado `subtarefas` do bloco 'IA programando' (duas subtarefas).
            {
              tipo: "desenvolvimento_ia",
              rotulo: "IA programando",
              segundos: 1200,
              intervalos: [{ inicio: "2026-09-13T13:20:20Z", fim: "2026-09-13T13:40:20Z", detalhe: "subtarefa 1 — Backend: durações por subtarefa" }],
              subtarefas: [
                { seq: 1, titulo: "Backend: durações por subtarefa", status: "verified", segundos: 780, inicio: "2026-09-13T13:20:20Z", fim: "2026-09-13T13:33:20Z", modelo: "openai/gpt-x" },
                { seq: 2, titulo: "Front: tooltip do mapa", status: "verified", segundos: 420, inicio: "2026-09-13T13:33:20Z", fim: "2026-09-13T13:40:20Z" },
              ],
            },
            { tipo: "testes", rotulo: "Testes", segundos: 600, intervalos: [{ inicio: "2026-09-13T13:40:20Z", fim: "2026-09-13T13:50:20Z", phase: "post_dev" }] },
            { tipo: "fila", rotulo: "Fila/espera", segundos: 45, intervalos: [{ inicio: "2026-09-13T13:50:20Z", fim: "2026-09-13T13:51:05Z", subtarefa: "Subtarefa 1", estimado: true }] },
          ],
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

/** Abre o detalhe da tarefa clicando no marcador do canvas. */
async function abrirDetalhe(taskId: number) {
  await screen.findByTestId(`operation-map-task-${taskId}`)
  // Deixa os carregamentos assíncronos (detalhe/subtarefas/chat/atividades)
  // assentarem antes de clicar — o canvas é re-renderizado algumas vezes.
  await waitFor(() =>
    expect(screen.getByTestId(`operation-map-task-${taskId}`)).toBeInTheDocument(),
  )
  fireEvent.click(screen.getByTestId(`operation-map-task-${taskId}`))
  return screen.findByTestId("btn-cancel")
}

describe("OperationMapScreen — cancelar e excluir tarefa", () => {
  beforeEach(() => {
    vi.spyOn(window, "confirm").mockReturnValue(true)
    vi.spyOn(window, "prompt").mockReturnValue("motivo de teste")
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete globalThis.__bundleMapa
  })

  it("exibe Cancelar e Excluir no detalhe da tarefa", async () => {
    globalThis.__bundleMapa = bundleFalso(
      [tarefaFactory(7, "Tarefa do mapa", "paused")],
      [],
    )
    renderScreen()
    await abrirDetalhe(7)
    expect(screen.getByTestId("btn-cancel")).toBeEnabled()
    expect(screen.getByTestId("btn-delete")).toBeEnabled()
  })

  it("exibe erro quando as opções de dependência falham", async () => {
    let statusCalls = 0
    globalThis.__bundleMapa = {
      ...bundleFalso([tarefaFactory(7, "Tarefa do mapa", "paused")], []),
      http: {
        request: async (method: string, path: string, config?: { body?: unknown }) => {
          if (path === "/gerenteagentes/tarefas-com-status") {
            statusCalls += 1
            if (statusCalls > 1) throw new Error("Falha ao consultar dependências")
          }
          return bundleFalso([tarefaFactory(7, "Tarefa do mapa", "paused")], []).http.request(method, path, config)
        },
      },
    }
    renderScreen()
    await abrirDetalhe(7)
    await userEvent.click(screen.getByText("Editar"))

    expect(await screen.findByText("Falha ao consultar dependências")).toBeInTheDocument()
  })

  it("Cancelar chama POST /cancel com o motivo informado", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso(
      [tarefaFactory(7, "Tarefa do mapa", "paused")],
      chamadas,
    )
    renderScreen()
    await userEvent.click(await abrirDetalhe(7))

    await waitFor(() =>
      expect(
        chamadas.some(c => c.startsWith("POST /gerenteagentes/tarefas/7/cancel")),
      ).toBe(true),
    )
    expect(chamadas.find(c => c.includes("/cancel"))).toContain(
      "motivo de teste",
    )
  })

  it("Excluir chama DELETE /tarefas/:id e fecha o detalhe", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso(
      [tarefaFactory(7, "Tarefa do mapa", "paused")],
      chamadas,
    )
    renderScreen()
    await abrirDetalhe(7)
    await userEvent.click(screen.getByTestId("btn-delete"))

    await waitFor(() =>
      expect(
        chamadas.some(c => c.startsWith("DELETE /gerenteagentes/tarefas/7")),
      ).toBe(true),
    )
    await waitFor(() =>
      expect(screen.queryByTestId("btn-delete")).not.toBeInTheDocument(),
    )
  })

  it("não oferece cancelar/excluir para tarefa já finalizada e desabilita excluir em execução", async () => {
    globalThis.__bundleMapa = bundleFalso(
      [
        tarefaFactory(1, "Concluída", "completed"),
        tarefaFactory(2, "Em execução", "running"),
      ],
      [],
    )
    renderScreen()

    // Tarefa finalizada: cancelar fica desabilitado.
    await abrirDetalhe(1)
    expect(screen.getByTestId("btn-cancel")).toBeDisabled()
    // Retorna ao mapa para selecionar a próxima.
    await userEvent.click(screen.getByLabelText("Fechar detalhe"))

    // Tarefa em execução: excluir fica desabilitado (evita apagar dado vivo).
    await abrirDetalhe(2)
    expect(screen.getByTestId("btn-delete")).toBeDisabled()
  })
})

describe("OperationMapScreen — dependências no resumo", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete globalThis.__bundleMapa
  })

  function bundleDetalheComDependencias(
    tarefas: TarefaFake[],
    motorDetail: Record<string, unknown>,
  ) {
    return {
      ...bundleFalso(tarefas, []),
      http: {
        request: async (method: string, path: string, config?: { body?: unknown }) => {
          if (path.endsWith("/motor-detail")) return motorDetail
          return bundleFalso(tarefas, []).http.request(method, path, config)
        },
      },
    }
  }

  it("exibe o número e o título de cada tarefa dependida sob a descrição (via detail.dependencias)", async () => {
    globalThis.__bundleMapa = bundleDetalheComDependencias(
      [
        tarefaFactory(20, "Tarefa dependida A", "completed"),
        tarefaFactory(21, "Tarefa dependida B", "running"),
        tarefaFactory(7, "Tarefa do mapa", "paused"),
      ],
      {
        motorId: "m7",
        exists: true,
        task: {
          status: "paused",
          title: "Tarefa do mapa",
          dependsOnTaskIds: [20, 21],
          dependencias: [
            { id: 20, titulo: "Tarefa dependida A", status: "completed" },
            { id: 21, titulo: "Tarefa dependida B", status: "running" },
          ],
        },
      },
    )
    renderScreen()
    await abrirDetalhe(7)

    const bloco = await screen.findByTestId("task-dependencies")
    expect(bloco).toBeInTheDocument()
    expect(bloco).toHaveTextContent("Depende das tarefas:")
    expect(bloco).toHaveTextContent("#20 Tarefa dependida A")
    expect(bloco).toHaveTextContent("#21 Tarefa dependida B")
    // Bloco fica logo abaixo da descrição, dentro do resumo.
    const descricao = screen.getByText("Sem descrição")
    expect(descricao.compareDocumentPosition(bloco) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it("resolve ids via dependsOnTaskIds contra a lista de tarefas quando o detail não traz dependencias", async () => {
    globalThis.__bundleMapa = bundleDetalheComDependencias(
      [
        tarefaFactory(20, "Tarefa dependida A", "completed"),
        tarefaFactory(99, "Tarefa não carregada", "planned"),
        tarefaFactory(7, "Tarefa do mapa", "paused"),
      ],
      {
        motorId: "m7",
        exists: true,
        task: { status: "paused", title: "Tarefa do mapa", dependsOnTaskIds: [20, 999] },
      },
    )
    renderScreen()
    await abrirDetalhe(7)

    const bloco = await screen.findByTestId("task-dependencies")
    expect(bloco).toHaveTextContent("#20 Tarefa dependida A")
    // Id ausente da lista carregada: exibe ao menos #999 sem quebrar o render.
    expect(bloco).toHaveTextContent("#999")
    expect(screen.getByTestId("task-dependency-999")).toBeInTheDocument()
  })

  it("não exibe o bloco de dependências quando a tarefa não depende de nada", async () => {
    globalThis.__bundleMapa = bundleFalso(
      [tarefaFactory(7, "Tarefa do mapa", "paused")],
      [],
    )
    renderScreen()
    await abrirDetalhe(7)

    await waitFor(() => expect(screen.getByTestId("btn-cancel")).toBeInTheDocument())
    expect(screen.queryByTestId("task-dependencies")).not.toBeInTheDocument()
    expect(screen.queryByText("Depende das tarefas:")).not.toBeInTheDocument()
  })
})

describe("OperationMapScreen — aba de durações", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete globalThis.__bundleMapa
  })

  it("carrega durações somente ao abrir a aba e exibe valores e barras", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(7, "Tarefa do mapa", "completed")], chamadas)
    renderScreen()
    await abrirDetalhe(7)

    expect(chamadas.some(c => c.includes("/duracoes"))).toBe(false)
    fireEvent.click(screen.getByRole("tab", { name: "Durações" }))

    expect(await screen.findByTestId("operation-durations")).toBeInTheDocument()
    expect(chamadas.filter(c => c.includes("/duracoes"))).toHaveLength(1)
    expect(screen.getByText("Total: 1h 51min")).toBeInTheDocument()
    expect(screen.getByText("1h 20min")).toBeInTheDocument()
    expect(screen.getByText("20min")).toBeInTheDocument()
    expect(screen.getByText("10min")).toBeInTheDocument()
    expect(screen.getByText("45s")).toBeInTheDocument()
    expect(screen.getAllByRole("progressbar")).toHaveLength(4)
  })

  // task-p2-1274 subtarefa 3: com o contrato estruturado no fixture padrão, abrir o
  // tooltip de 'IA programando' deve listar todas as subtarefas com suas durações.
  it("exibe no tooltip de 'IA programando' todas as subtarefas com suas durações", async () => {
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(7, "Tarefa do mapa", "completed")], [])
    renderScreen()
    await abrirDetalhe(7)
    fireEvent.click(screen.getByRole("tab", { name: "Durações" }))
    const aba = await screen.findByTestId("operation-durations")

    fireEvent.mouseOver(within(aba).getByText("IA programando"))
    const tooltip = await screen.findByRole("tooltip")
    const linhas = within(tooltip).getAllByText(/subtarefa #/)
    expect(linhas).toHaveLength(2)
    expect(linhas[0]).toHaveTextContent("subtarefa #1 — Backend: durações por subtarefa")
    expect(linhas[0]).toHaveTextContent("13min")
    expect(linhas[0]).toHaveTextContent(formatarDataHora("2026-09-13T13:20:20Z", DEFAULT_TIMEZONE))
    expect(linhas[0]).toHaveTextContent(formatarDataHora("2026-09-13T13:33:20Z", DEFAULT_TIMEZONE))
    expect(linhas[0]).toHaveTextContent("modelo openai/gpt-x")
    expect(linhas[1]).toHaveTextContent("subtarefa #2 — Front: tooltip do mapa")
    expect(linhas[1]).toHaveTextContent("7min")
    expect(linhas[1]).toHaveTextContent(formatarDataHora("2026-09-13T13:40:20Z", DEFAULT_TIMEZONE))
    // As durações individuais fecham com o total do bloco exibido na aba (20min).
    expect(aba).toHaveTextContent("20min")
  })

  // task-p2-1274 subtarefa 2: o tooltip de 'IA programando' passa a listar uma
  // linha por subtarefa (campo estruturado `subtarefas` da subtarefa 1), mantendo
  // os demais blocos e o fallback para contrato antigo sem o campo.
  describe("tooltip de 'IA programando' por subtarefa", () => {
    const duracoesEstruturadas = {
      tarefaId: 7,
      geradoEm: "2026-12-11T13:00:00Z",
      totalSegundos: 6600,
      atividades: [
        { tipo: "analise_ia", rotulo: "IA analisando", segundos: 4800, intervalos: [{ inicio: "2026-12-11T10:00:00Z", fim: "2026-12-11T11:20:00Z", detalhe: "modelo X" }] },
        {
          tipo: "desenvolvimento_ia",
          rotulo: "IA programando",
          segundos: 1200,
          intervalos: [{ inicio: "2026-12-11T11:20:00Z", fim: "2026-12-11T11:40:00Z", detalhe: "subtarefa 1 — Backend: durações" }],
          subtarefas: [
            { seq: 1, titulo: "Backend: durações", status: "verified", segundos: 900, inicio: "2026-12-11T11:20:00Z", fim: "2026-12-11T11:35:00Z", modelo: "openai/gpt-x" },
            { seq: 2, titulo: "Front: tooltip", status: "running", segundos: 300, inicio: "2026-12-11T11:35:00Z", fim: null, emAndamento: true },
          ],
        },
        { tipo: "testes", rotulo: "Testes", segundos: 600, intervalos: [{ inicio: "2026-12-11T11:40:00Z", fim: "2026-12-11T11:50:00Z", phase: "post_dev" }] },
      ],
    }

    async function abrirAbaDuracoes(duracoes: unknown) {
      globalThis.__bundleMapa = bundleFalso([tarefaFactory(7, "Tarefa do mapa", "completed")], [], duracoes)
      renderScreen()
      await abrirDetalhe(7)
      fireEvent.click(screen.getByRole("tab", { name: "Durações" }))
      return await screen.findByTestId("operation-durations")
    }

    it("lista uma linha por subtarefa com duração e timestamps, e marca a em andamento", async () => {
      const aba = await abrirAbaDuracoes(duracoesEstruturadas)
      fireEvent.mouseOver(within(aba).getByText("IA programando"))
      const tooltip = await screen.findByRole("tooltip")
      const linhas = within(tooltip).getAllByText(/subtarefa #/)
      expect(linhas).toHaveLength(2)
      expect(linhas[0]).toHaveTextContent("subtarefa #1 — Backend: durações")
      expect(linhas[0]).toHaveTextContent("15min")
      expect(linhas[0]).toHaveTextContent(formatarDataHora("2026-12-11T11:20:00Z", DEFAULT_TIMEZONE))
      expect(linhas[0]).toHaveTextContent(formatarDataHora("2026-12-11T11:35:00Z", DEFAULT_TIMEZONE))
      expect(linhas[0]).toHaveTextContent("modelo openai/gpt-x")
      expect(linhas[1]).toHaveTextContent("subtarefa #2 — Front: tooltip")
      expect(linhas[1]).toHaveTextContent("5min")
      expect(linhas[1]).toHaveTextContent("agora")
      expect(linhas[1]).toHaveTextContent("em andamento")
      // A linha consolidada do bloco não substitui a lista estruturada.
      expect(linhas[0]).not.toHaveTextContent("subtarefa 1 — Backend")
    })

    it("mantém o tooltip dos demais blocos como lista de intervalos atual", async () => {
      const aba = await abrirAbaDuracoes(duracoesEstruturadas)
      fireEvent.mouseOver(within(aba).getByText("IA analisando"))
      const tooltip = await screen.findByRole("tooltip")
      const linhas = within(tooltip).getAllByText(/modelo X/)
      expect(linhas).toHaveLength(1)
      expect(linhas[0]).toHaveTextContent(formatarDataHora("2026-12-11T10:00:00Z", DEFAULT_TIMEZONE))
      expect(linhas[0]).toHaveTextContent(formatarDataHora("2026-12-11T11:20:00Z", DEFAULT_TIMEZONE))
      expect(tooltip).not.toHaveTextContent(/subtarefa #/)
    })

    it("degrada para os intervalos atuais quando a resposta não traz o campo estruturado", async () => {
      const contratoAntigo = {
        ...duracoesEstruturadas,
        atividades: duracoesEstruturadas.atividades.map(a =>
          a.tipo === "desenvolvimento_ia"
            ? { tipo: a.tipo, rotulo: a.rotulo, segundos: a.segundos, intervalos: a.intervalos }
            : a,
        ),
      }
      await abrirAbaDuracoes(contratoAntigo)
      const aba = await screen.findByTestId("operation-durations")
      fireEvent.mouseOver(within(aba).getByText("IA programando"))
      const tooltip = await screen.findByRole("tooltip")
      expect(tooltip).toHaveTextContent("subtarefa 1 — Backend: durações")
      expect(tooltip).not.toHaveTextContent(/subtarefa #/)
    })

    it("não quebra a tela quando o bloco estruturado vem vazio", async () => {
      const semNada = {
        tarefaId: 7,
        geradoEm: "2026-12-11T13:00:00Z",
        totalSegundos: 1200,
        atividades: [{ tipo: "desenvolvimento_ia", rotulo: "IA programando", segundos: 1200, intervalos: [], subtarefas: [] }],
      }
      const aba = await abrirAbaDuracoes(semNada)
      expect(within(aba).getByText("Total: 20min")).toBeInTheDocument()
      fireEvent.mouseOver(within(aba).getByText("IA programando"))
      const tooltip = await screen.findByRole("tooltip")
      expect(tooltip).toHaveTextContent("Nenhum intervalo detalhado.")
    })
  })
})

describe("OperationMapScreen — tarefas enfileiradas", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete globalThis.__bundleMapa
  })

  it("exibe no mapa tarefas planejadas aguardando a fila do Motor v3", async () => {
    globalThis.__bundleMapa = bundleFalso(
      [tarefaFactory(88, "Tarefa aguardando consumidor", "planned")],
      [],
    )

    renderScreen()

    await waitFor(() => {
      expect(screen.getByTestId("operation-map-task-88")).toBeInTheDocument()
      expect(screen.getByTestId("operation-count-planned")).toHaveTextContent("1")
    })
  })
})

describe("OperationMapScreen — atividade do motor via WebSocket", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete globalThis.__bundleMapa
    delete (globalThis as typeof globalThis & { __mapRealtimeInstances?: unknown }).__mapRealtimeInstances
  })

  it("atualiza os quatro quadros ao receber motor.activity.updated no canal map", async () => {
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(42, "Tarefa realtime", "running")], [])
    renderScreen()

    await waitFor(() => {
      const instances = (globalThis as typeof globalThis & { __mapRealtimeInstances?: Array<{ options: { channel?: string; onMessage?: (message: unknown) => void } }> }).__mapRealtimeInstances ?? []
      expect(instances.some(instance => instance.options.channel === "map")).toBe(true)
    })
    const mapInstance = ((globalThis as typeof globalThis & { __mapRealtimeInstances: Array<{ options: { channel?: string; onMessage?: (message: unknown) => void } }> }).__mapRealtimeInstances).findLast(instance => instance.options.channel === "map")!
    mapInstance.options.onMessage?.({
      type: "event",
      event: {
        type: "motor.activity.updated",
        payload: {
          motor: {
            isActive: true,
            isRunning: true,
            activity: { kind: "git", message: "operação git da tarefa 42", taskIds: ["42", "43"] },
          },
          workers: [
            { role: "analyst", active: true, taskId: "42", subtaskId: 7, phase: "analysis" },
            { role: "developer", active: true, taskId: "43", subtaskId: 8, phase: "executing" },
            { role: "manager", active: true, taskId: "44", subtaskId: null, phase: "monitor" },
          ],
        },
      }})

    expect(await screen.findByTestId("agent-task-code-analyst")).toHaveTextContent("#42 · S7")
    expect(screen.getByTestId("agent-task-code-developer")).toHaveTextContent("#43 · S8")
    expect(screen.getByTestId("agent-task-code-manager")).toHaveTextContent("#44")
    expect(screen.getByTestId("motor-state-box")).toHaveTextContent("Realizando operações git")
    expect(screen.getByTestId("motor-git-task-42")).toBeInTheDocument()
    expect(screen.getByTestId("motor-git-task-43")).toBeInTheDocument()
  })
})

describe("OperationMapScreen — resultado da subtarefa na aba Execução", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete globalThis.__bundleMapa
  })

  function bundleComSubtarefas(tarefaId: number, subtarefas: Array<Record<string, unknown>>) {
    return {
      getAccessToken: () => "token-de-teste",
      http: {
        request: async (method: string, path: string) => {
          if (path === "/gerenteagentes/tarefas-com-status") return [tarefaFactory(tarefaId, "Tarefa com resultado", "running")]
          if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
          if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
          if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
          if (path.endsWith("/motor-detail")) {
            return {
              motorId: "m1",
              exists: true,
              task: { status: "running", title: "Tarefa com resultado" },
              subtasks: subtarefas.map(s => ({
                seq: s.seq,
                title: s.titulo,
                status: s.status,
                resultado: s.resultado,
                blockInfo: s.blockInfo,
                deliverCount: 1,
                scope: "Escopo",
                acceptanceCriteria: [],
                currentModel: s.currentModel ?? null,
                modelHistory: s.modelHistory ?? [],
              })),
            }
          }
          if (path.endsWith("/subtarefas")) return []
          if (path.endsWith("/chat")) return []
          return {}
        },
      },
    }
  }

  async function abrirAbaExecucao(taskId: number) {
    await screen.findByTestId(`operation-map-task-${taskId}`)
    await waitFor(() =>
      expect(screen.getByTestId(`operation-map-task-${taskId}`)).toBeInTheDocument(),
    )
    fireEvent.click(screen.getByTestId(`operation-map-task-${taskId}`))
    // Aguarda o drawer abrir
    await screen.findByTestId("operation-task-drawer")
    // Clica na aba "Execução" (índice 2)
    const tabs = screen.getAllByRole("tab")
    fireEvent.click(tabs[2])
  }

  it("exibe resultado em branco dentro de uma caixa rolável", async () => {
    globalThis.__bundleMapa = bundleComSubtarefas(10, [
      { seq: 1, titulo: "Subtarefa concluída", status: "completed", resultado: "Implementação finalizada com sucesso." },
    ])
    renderScreen()
    await abrirAbaExecucao(10)

    const resultado = await screen.findByTestId("subtask-result-1")
    expect(resultado).toBeInTheDocument()
    expect(resultado).toHaveTextContent("Resultado: Implementação finalizada com sucesso.")
    const estilo = getComputedStyle(resultado)
    expect(estilo.color).toBe("rgb(255, 255, 255)")
    expect(estilo.maxHeight).toBe("220px")
    expect(estilo.overflowY).toBe("auto")
    expect(estilo.borderTopWidth).toBe("1px")
    expect(estilo.borderTopStyle).toBe("solid")
  })

  it("mantém o resultado branco quando a subtarefa falha", async () => {
    globalThis.__bundleMapa = bundleComSubtarefas(11, [
      { seq: 1, titulo: "Subtarefa com falha", status: "failed", resultado: "Erro de compilação no módulo X." },
    ])
    renderScreen()
    await abrirAbaExecucao(11)

    const resultado = await screen.findByTestId("subtask-result-1")
    expect(resultado).toBeInTheDocument()
    expect(resultado).toHaveTextContent("Resultado: Erro de compilação no módulo X.")
    expect(getComputedStyle(resultado).color).toBe("rgb(255, 255, 255)")
  })

  it("mantém o resultado branco quando a subtarefa é verificada", async () => {
    globalThis.__bundleMapa = bundleComSubtarefas(12, [
      { seq: 1, titulo: "Subtarefa verificada", status: "verified", resultado: "Testes passaram, revisão aprovada." },
    ])
    renderScreen()
    await abrirAbaExecucao(12)

    const resultado = await screen.findByTestId("subtask-result-1")
    expect(resultado).toBeInTheDocument()
    expect(getComputedStyle(resultado).color).toBe("rgb(255, 255, 255)")
  })

  it("mantém o resultado branco quando a subtarefa está bloqueada", async () => {
    globalThis.__bundleMapa = bundleComSubtarefas(13, [
      { seq: 1, titulo: "Subtarefa bloqueada", status: "blocked", resultado: "Dependência externa não disponível." },
    ])
    renderScreen()
    await abrirAbaExecucao(13)

    const resultado = await screen.findByTestId("subtask-result-1")
    expect(resultado).toBeInTheDocument()
    expect(getComputedStyle(resultado).color).toBe("rgb(255, 255, 255)")
  })

  it("exibe o motivo do bloqueio ativo abaixo da subtarefa", async () => {
    globalThis.__bundleMapa = bundleComSubtarefas(15, [
      { seq: 1, titulo: "Subtarefa bloqueada", status: "blocked", resultado: null, blockInfo: { reason: "Aguardando credencial do ambiente." } },
      { seq: 2, titulo: "Outra subtarefa", status: "pending", resultado: null },
    ])
    renderScreen()
    await abrirAbaExecucao(15)

    expect(await screen.findByTestId("subtask-block-1")).toHaveTextContent("Motivo do bloqueio: Aguardando credencial do ambiente.")
    expect(screen.queryByTestId("subtask-block-2")).not.toBeInTheDocument()
    expect(screen.queryByTestId("subtask-result-1")).not.toBeInTheDocument()
  })

  it("aplica tipografia sans-serif e tamanho aumentado no resultado", async () => {
    globalThis.__bundleMapa = bundleComSubtarefas(14, [
      { seq: 1, titulo: "Subtarefa", status: "completed", resultado: "Texto de teste." },
    ])
    renderScreen()
    await abrirAbaExecucao(14)

    const resultado = await screen.findByTestId("subtask-result-1")
    // 0.9375rem = 15px (1pt acima do body2 padrão de 14px).
    const estilo = getComputedStyle(resultado)
    expect(estilo.fontSize).toBe("15px")
    expect(estilo.lineHeight).toBe("1.6")
  })

  it("exibe o modelo atual na subtarefa em andamento com sessão ativa", async () => {
    globalThis.__bundleMapa = bundleComSubtarefas(16, [
      {
        seq: 1, titulo: "Subtarefa em execução", status: "running", resultado: null,
        currentModel: "ollama/qwen3.8:27b-mtp-q8_0",
        modelHistory: [{ id: 201, model: "ollama/qwen3.8:27b-mtp-q8_0", purpose: "development", status: "active", openedAt: "2026-11-24T10:00:00Z", lastActivityAt: "2026-11-24T10:20:00Z", closedAt: null }],
      },
    ])
    renderScreen()
    await abrirAbaExecucao(16)

    expect(await screen.findByTestId("subtask-current-model-1")).toHaveTextContent("Modelo atual: ollama/qwen3.8:27b-mtp-q8_0")
    // Em andamento não exibe o bloco de histórico.
    expect(screen.queryByTestId("subtask-model-history-1")).not.toBeInTheDocument()
  })

  it("exibe indicador de modelo desconhecido quando a subtarefa está em andamento sem sessão ativa", async () => {
    globalThis.__bundleMapa = bundleComSubtarefas(17, [
      { seq: 1, titulo: "Subtarefa sem sessão", status: "running", resultado: null, currentModel: null, modelHistory: [] },
    ])
    renderScreen()
    await abrirAbaExecucao(17)

    expect(await screen.findByTestId("subtask-current-model-1")).toHaveTextContent("Modelo atual: desconhecido")
  })

  it("exibe o histórico de modelos na subtarefa concluída (mais recente primeiro)", async () => {
    globalThis.__bundleMapa = bundleComSubtarefas(18, [
      {
        seq: 1, titulo: "Subtarefa concluída", status: "completed", resultado: null, currentModel: null,
        modelHistory: [
          { id: 202, model: "deepseek/deepseek-v4-flash", purpose: "development", status: "failed", openedAt: "2026-11-24T08:00:00Z", lastActivityAt: "2026-11-24T08:30:00Z", closedAt: "2026-11-24T08:31:00Z" },
          { id: 201, model: "ollama/qwen3.8:27b-mtp-q8_0", purpose: "development", status: "completed", openedAt: "2026-11-24T07:00:00Z", lastActivityAt: "2026-11-24T07:40:00Z", closedAt: "2026-11-24T07:41:00Z" },
        ],
      },
    ])
    renderScreen()
    await abrirAbaExecucao(18)

    const historico = await screen.findByTestId("subtask-model-history-1")
    expect(historico).toHaveTextContent("Modelos que trabalharam nesta subtarefa (mais recente primeiro):")
    expect(historico).toHaveTextContent("deepseek/deepseek-v4-flash")
    expect(historico).toHaveTextContent("ollama/qwen3.8:27b-mtp-q8_0")
    expect(historico).toHaveTextContent("failed")
    expect(historico).toHaveTextContent("development")
    // Mais recente primeiro: o chip da sessão 202 vem antes da 201.
    expect(historico.textContent!.indexOf("deepseek/deepseek-v4-flash")).toBeLessThan(historico.textContent!.indexOf("ollama/qwen3.8:27b-mtp-q8_0"))
    // Concluída não exibe o campo de modelo atual.
    expect(screen.queryByTestId("subtask-current-model-1")).not.toBeInTheDocument()
  })

  it("exibe indicador de ausência de sessões para subtarefa bloqueada sem histórico", async () => {
    globalThis.__bundleMapa = bundleComSubtarefas(19, [
      { seq: 1, titulo: "Subtarefa bloqueada sem sessões", status: "blocked", resultado: null, blockInfo: { reason: "Sem ambiente" }, currentModel: null, modelHistory: [] },
    ])
    renderScreen()
    await abrirAbaExecucao(19)

    expect(await screen.findByTestId("subtask-model-history-1")).toHaveTextContent("Nenhuma sessão registrada para esta subtarefa.")
    expect(screen.queryByTestId("subtask-current-model-1")).not.toBeInTheDocument()
  })
})

/**
 * task-p2-1379 / subtarefa 2 — botão "Ver resultado da verificação" no detalhe
 * da tarefa (revisão pós-subtarefa; NÃO confundir com a verificação pós-deploy).
 */
describe("OperationMapScreen — resultado da verificação da subtarefa", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete globalThis.__bundleMapa
  })

  /** Rodadas/opiniões fake no formato snake_case que o contrato real devolve. */
  const RODADAS_FAKE = [
    { id: 1, round: 1, opinion_index: 1, model: "deepseek/deepseek-v4-pro", verdict: "aprovado", confidence: 86, summary: "Escopo atendido.", reasons: ["Gates verdes"], guidance: null, effective_verdict: null, divergent: false, outcome: null },
    { id: 2, round: 1, opinion_index: 2, model: "alibaba/qwen3.8-flash", verdict: "reprovado", confidence: 70, summary: "Cobertura insuficiente.", reasons: ["Critério sem teste"], guidance: "Adicionar teste dedicado.", effective_verdict: "rejeita", divergent: true, outcome: null },
    { id: 3, round: 2, opinion_index: 1, model: "deepseek/deepseek-v4-pro", verdict: "aprovado", confidence: 91, summary: "Corrigido na rodada corretiva.", reasons: [], guidance: null, effective_verdict: "aprova", divergent: false, outcome: "survived" },
  ]

  function bundleVerificacao(tarefaId: number, subtarefasVerificadas = true) {
    return {
      getAccessToken: () => "token-de-teste",
      http: {
        request: async (method: string, path: string) => {
          if (path === "/gerenteagentes/tarefas-com-status") return [tarefaFactory(tarefaId, "Tarefa verificação", "running")]
          if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
          if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
          if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
          if (path.endsWith("/motor-detail")) {
            return {
              motorId: "m1",
              exists: true,
              task: { status: "running", title: "Tarefa verificação" },
              subtasks:
                // reviewCount>0 só quando a subtarefa é completed/verified — o
                // botão precisa dos dois marcadores (status + reviews persistidas).
                subtarefasVerificadas
                  ? [
                      { seq: 1, title: "Subtarefa verificada", status: "verified", resultado: null, blockInfo: null, deliverCount: 1, scope: "Escopo", acceptanceCriteria: [], currentModel: null, modelHistory: [], reviewCount: 3 },
                      { seq: 2, title: "Subtarefa em execução", status: "running", resultado: null, blockInfo: null, deliverCount: 0, scope: "Escopo", acceptanceCriteria: [], currentModel: null, modelHistory: [] },
                    ]
                  : [{ seq: 1, title: "Subtarefa concluída sem reviews", status: "completed", resultado: null, blockInfo: null, deliverCount: 1, scope: "Escopo", acceptanceCriteria: [], currentModel: null, modelHistory: [], reviewCount: 0 }],
            }
          }
          if (/\/subtarefas\/\d+\/verificacao$/.test(path)) return RODADAS_FAKE
          if (path.endsWith("/subtarefas")) return []
          if (path.endsWith("/chat")) return []
          return {}
        },
      },
    }
  }

  async function abrirExecucao(taskId: number) {
    await screen.findByTestId(`operation-map-task-${taskId}`)
    // Deixa os carregamentos assíncronos (detalhe/subtarefas/chat) assentarem,
    // como no helper padrão deste arquivo.
    await waitFor(() => expect(screen.getByTestId(`operation-map-task-${taskId}`)).toBeInTheDocument())
    fireEvent.click(screen.getByTestId(`operation-map-task-${taskId}`))
    await screen.findByTestId("operation-task-drawer")
    const tabs = screen.getAllByRole("tab")
    fireEvent.click(tabs[2])
  }

  it("botão aparece apenas para subtarefas completed/verified com reviews persistidas", async () => {
    globalThis.__bundleMapa = bundleVerificacao(30)
    const primeira = renderScreen()
    await abrirExecucao(30)

    expect(await screen.findByTestId("btn-verificar-resultado-1")).toBeInTheDocument()
    // Em execução (sem reviewCount) o botão não existe.
    expect(screen.queryByTestId("btn-verificar-resultado-2")).not.toBeInTheDocument()

    // Segunda montagem: completed SEM reviews persistidas também esconde.
    primeira.unmount()
    globalThis.__bundleMapa = bundleVerificacao(31, false)
    renderScreen()
    await abrirExecucao(31)
    // Nada para esperar além do drawer ter sido aberto pela própria abrirExecucao.
    expect(screen.queryByTestId("btn-verificar-resultado-1")).not.toBeInTheDocument()
  })

  it("diálogo carrega as rodadas: veredito efetivo, divergência, confiança, modelo, resumo, razões, orientação e outcome", async () => {
    const chamadas: string[] = []
    const bundle = bundleVerificacao(40)
    globalThis.__bundleMapa = {
      ...bundle,
      http: {
        request: async (method: string, path: string) => {
          chamadas.push(`${method} ${path}`)
          return bundle.http.request(method, path)
        },
      },
    }
    renderScreen()
    await abrirExecucao(40)

    await userEvent.click(await screen.findByTestId("btn-verificar-resultado-1"))

    // Chamada à rota canônica com auth 'access'.
    await waitFor(() =>
      expect(chamadas.some(c => c === "GET /gerenteagentes/tarefas/40/subtarefas/1/verificacao")).toBe(true),
    )

    // Rodada 1: divergência + opinião rejeitada visíveis.
    expect(await screen.findByTestId("verificacao-rodada-1")).toHaveTextContent("Rodada 1")
    expect(screen.getByTestId("verificacao-divergencia-1")).toBeInTheDocument()
    const rodada2 = screen.getByTestId("verificacao-rodada-2")
    expect(rodada2).toHaveTextContent("Rodada 2")
    // Veredito efetivo com rótulo amigável (aprova) e cor de sucesso.
    expect(screen.getByTestId("verificacao-veredito-2")).toHaveTextContent("Veredito efetivo: Aprova")
    // Confiança, modelo, resumo e razões por opinião.
    expect(screen.getAllByText(/Confiança: 86|Confiança: 91/)).toHaveLength(2)
    expect(within(screen.getByTestId("verificacao-opiniao-1-0")).getByText(/deepseek\/deepseek-v4-pro/)).toBeInTheDocument()
    expect(within(screen.getByTestId("verificacao-opiniao-1-0")).getByText("Escopo atendido.")).toBeInTheDocument()
    expect(within(screen.getByTestId("verificacao-opiniao-1-0")).getByText(/Gates verdes/)).toBeInTheDocument()
    // Orientação só na opinião que a traz; outcome no chip da rodada final.
    expect(within(screen.getByTestId("verificacao-opiniao-1-1")).getByTestId(`verificacao-orientacao-1-1`)).toHaveTextContent("Adicionar teste dedicado.")
    expect(rodada2).toHaveTextContent(/survived/i)
  })

  it("estado vazio tratado sem erro", async () => {
    const bundle = bundleVerificacao(50)
    globalThis.__bundleMapa = {
      ...bundle,
      http: { request: async (method: string, path: string) => (/\/subtarefas\/\d+\/verificacao$/.test(path) ? [] : bundle.http.request(method, path)) },
    }
    renderScreen()
    await abrirExecucao(50)

    await userEvent.click(await screen.findByTestId("btn-verificar-resultado-1"))
    expect(await screen.findByTestId("verificacao-empty")).toHaveTextContent("Nenhuma verificação registrada para esta subtarefa")
  })
})

/**
 * task-p2-1265 / subtarefa 3 — campo "Depende das tarefas" na edição do Mapa.
 *
 * Bug reproduzido aqui (causa confirmada): `loadTaskDependencyOptions` era um
 * useCallback ancorado no objeto `selected`, recriado a cada snapshot/evento
 * WebSocket (applyTaskUpdate sempre devolve objeto novo). O efeito do
 * FieldMultipleChoice (packages/ui) tem debounce de 300ms com cleanup
 * `clearTimeout` sobre `[config.loadOptions, ...]` — com eventos chegando mais
 * rápido que o debounce, o timer reinava indefinidamente e a requisição
 * `tarefas-com-status?projetoId=` nunca era emitida: nenhum campo de opção
 * aparecia. O teste "tempestade" abaixo falha contra o código antigo e passa
 * com a âncora em primitivos (id/projetoId/salvos joined).
 */
describe("OperationMapScreen — campo 'Depende das tarefas' na edição (task-p2-1265)", () => {
  interface TarefaEdicaoFake extends TarefaFake {
    externalId: string | null
    dependsOnTaskIds?: number[]
  }

  function tarefaEdicao(
    id: number,
    titulo: string,
    status: string,
    createdAt: string,
    extra: Partial<TarefaEdicaoFake> = {},
  ): TarefaEdicaoFake {
    return {
      id, titulo, status, projetoId: 1, descricao: null,
      dependsOnTaskId: null, createdAt, updatedAt: createdAt, externalId: null, ...extra,
    }
  }

  /** Bundle fake com filtro de projeto server-side no endpoint tarefas-com-status. */
  function bundleEdicao(tarefas: TarefaEdicaoFake[], chamadas: string[]) {
    return {
      getAccessToken: () => "token-de-teste",
      http: {
        request: async (
          method: string,
          path: string,
          config?: { body?: unknown; query?: Record<string, unknown> },
        ) => {
          if (path === "/gerenteagentes/tarefas-com-status") {
            const projetoQuery = config?.query?.projetoId
            const lista = projetoQuery != null
              ? tarefas.filter(t => t.projetoId === Number(projetoQuery))
              : tarefas
            chamadas.push(`${method} ${path} projetoId=${projetoQuery ?? "-"}`)
            return lista
          }
          if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
          if (path === "/gerenteagentes/funcionalidades") return []
          if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
          if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
          if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: false, message: "Não enviada" }
          if (path.endsWith("/subtarefas")) return []
          if (path.endsWith("/chat")) return []
          if (path.endsWith("/duracoes")) return { tarefaId: 7, geradoEm: "", totalSegundos: 0, atividades: [] }
          chamadas.push(`${method} ${path} ${JSON.stringify(config?.body ?? {})}`)
          return {}
        },
      },
    }
  }

  async function abrirDialogoEdicao(tarefas: TarefaEdicaoFake[], chamadas: string[]) {
    globalThis.__bundleMapa = bundleEdicao(tarefas, chamadas)
    renderScreen()
    await abrirDetalhe(7)
    await userEvent.click(screen.getByText("Editar"))
    await screen.findByRole("dialog", { name: "Editar tarefa" })
  }

  afterEach(() => {
    vi.restoreAllMocks()
    delete globalThis.__bundleMapa
    delete globalThis.__mapRealtimeInstances
  })

  it("lista tarefas não concluídas do projeto, da mais nova para a mais antiga, com código antes do título e sem a própria tarefa", async () => {
    const chamadas: string[] = []
    await abrirDialogoEdicao([
      tarefaEdicao(7, "Tarefa do mapa", "paused", "2026-12-01T12:00:00Z", { externalId: "map-7" }),
      tarefaEdicao(8, "Nova alfa", "draft", "2026-12-01T11:50:00Z", { externalId: "req-alfa" }),
      tarefaEdicao(9, "Velha beta", "planned", "2026-12-01T10:00:00Z"),
      tarefaEdicao(10, "Concluída gama", "completed", "2026-12-01T09:00:00Z", { externalId: "req-gama" }),
      tarefaEdicao(11, "Fora do projeto", "draft", "2026-12-01T08:00:00Z", { projetoId: 2 }),
    ], chamadas)

    await userEvent.click(await screen.findByLabelText("Depende das tarefas"))
    const opcoes = await screen.findAllByRole("option")
    const rotulos = opcoes.map(o => o.textContent)
    // ordem mais nova → mais antiga e label "codigo — título"
    expect(rotulos).toEqual(["req-alfa — Nova alfa", "#9 — Velha beta"])
    // concluída não-salva, própria tarefa e outros projetos ficam fora
    expect(rotulos.join("|")).not.toContain("Concluída gama")
    expect(rotulos.join("|")).not.toContain("Tarefa do mapa")
    expect(rotulos.join("|")).not.toContain("Fora do projeto")
    // a chamada de dependência levou o projeto da tarefa selecionada
    expect(chamadas.some(c => c.includes("tarefas-com-status projetoId=1"))).toBe(true)
  })

  it("mantém visível e selecionada dependência concluída já salva", async () => {
    const chamadas: string[] = []
    await abrirDialogoEdicao([
      tarefaEdicao(7, "Tarefa do mapa", "paused", "2026-12-01T12:00:00Z", { dependsOnTaskIds: [10] }),
      tarefaEdicao(10, "Concluída gama", "completed", "2026-12-01T09:00:00Z", { externalId: "req-gama" }),
    ], chamadas)

    // Chip da já salva aparece sem precisar abrir o popup (opções carregadas).
    const chip = await screen.findByText("req-gama — Concluída gama", { container: document.querySelector('[role="dialog"]') as HTMLElement })
    expect(chip).toBeInTheDocument()
    await userEvent.click(screen.getByLabelText("Depende das tarefas"))
    const opcoes = await screen.findAllByRole("option")
    expect(opcoes.map(o => o.textContent)).toContain("req-gama — Concluída gama")
  })

  it("grava todas as ids selecionadas em dependsOnTaskIds no PUT", async () => {
    const chamadas: string[] = []
    await abrirDialogoEdicao([
      tarefaEdicao(7, "Tarefa do mapa", "paused", "2026-12-01T12:00:00Z"),
      tarefaEdicao(8, "Nova alfa", "draft", "2026-12-01T11:50:00Z", { externalId: "req-alfa" }),
      tarefaEdicao(9, "Velha beta", "planned", "2026-12-01T10:00:00Z"),
    ], chamadas)

    const combo = await screen.findByLabelText("Depende das tarefas")
    /** Seleciona uma opção abrindo o popup quando estiver fechado. */
    async function selecionar(nome: string) {
      if (combo.getAttribute("aria-expanded") !== "true") {
        await userEvent.click(combo)
      }
      await userEvent.click(await screen.findByRole("option", { name: nome }))
    }
    await selecionar("req-alfa — Nova alfa")
    await selecionar("#9 — Velha beta")
    await userEvent.click(screen.getByRole("button", { name: "Salvar alterações" }))

    await waitFor(() => {
      const put = chamadas.find(c => c.startsWith("PUT /gerenteagentes/tarefas/7"))
      expect(put).toBeDefined()
      const body = JSON.parse(put!.slice(put!.indexOf("{")))
      expect(body.dependsOnTaskIds).toEqual([8, 9])
    })
  })

  it("tempestade de eventos WebSocket não impede o carregamento das opções (causa (i): identidade de loadOptions)", async () => {
    const chamadas: string[] = []
    await abrirDialogoEdicao([
      tarefaEdicao(7, "Tarefa do mapa", "paused", "2026-12-01T12:00:00Z"),
      tarefaEdicao(8, "Nova alfa", "draft", "2026-12-01T11:50:00Z", { externalId: "req-alfa" }),
    ], chamadas)

    // Reconecta o canal "map" mais recente (o efeito pode recriar instâncias).
    const instancias = (globalThis as typeof globalThis & {
      __mapRealtimeInstances?: Array<{ options: { channel?: string; onMessage?: (m: unknown) => void } }>
    }).__mapRealtimeInstances ?? []
    const canalMapa = [...instancias].reverse().find(i => i.options.channel === "map")
    expect(canalMapa?.options.onMessage).toBeTypeOf("function")

    // Storm: task.updated da própria tarefa a cada 100ms (mais rápido que o
    // debounce de 300ms). Com a identidade instável antiga, o timer nunca
    // chegava a disparar e a requisição de dependências não acontecia.
    const timer = setInterval(() => {
      canalMapa!.options.onMessage!({
        type: "event",
        event: {
          type: "task.updated", taskId: 7, projectId: 1,
          occurredAt: new Date().toISOString(),
          payload: { titulo: "Tarefa do mapa" },
        },
      })
    }, 100)
    try {
      await new Promise(r => setTimeout(r, 500))
      await userEvent.click(await screen.findByLabelText("Depende das tarefas"))
      // Durante a tempestade as opções já devem estar disponíveis.
      expect(
        await screen.findByText("req-alfa — Nova alfa", {}, { timeout: 1500 }),
      ).toBeInTheDocument()
    } finally {
      clearInterval(timer)
    }
  })
})

describe("OperationMapScreen — abas ao vivo via WebSocket (task-p2-1298/2212 B5/B6)", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete globalThis.__bundleMapa
    delete (globalThis as typeof globalThis & { __mapRealtimeInstances?: unknown }).__mapRealtimeInstances
  })

  it("Histórico e Operações atualizam ao vivo: task_snapshot + history.entry.created + activity.created sem refresh", async () => {
    const chamadas: string[] = []
    const bundle = {
      getAccessToken: () => "token-de-teste",
      http: {
        request: async (method: string, path: string, config?: { body?: unknown }) => {
          chamadas.push(`${method} ${path}`)
          if (path === "/gerenteagentes/tarefas-com-status") return [tarefaFactory(42, "Tarefa ao vivo", "running")]
          if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
          if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
          if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
          if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: false, message: "Não enviada" }
          if (path.endsWith("/subtarefas")) return []
          if (path.endsWith("/chat")) return []
          if (path.endsWith("/operacoes-motor")) return [{ operationId: "op-abc-123", phase: "development", outcome: "success", createdAt: "2026-12-15T20:02:00Z" }]
          if (path.endsWith("/duracoes")) return { tarefaId: 42, geradoEm: "", totalSegundos: 0, atividades: [] }
          return {}
        },
      },
    }
    globalThis.__bundleMapa = bundle
    renderScreen()
    await abrirDetalhe(42)

    // Instância do RealtimeClient do canal "task" (detalhe da tarefa selecionada).
    await waitFor(() => {
      const instances = (globalThis as typeof globalThis & { __mapRealtimeInstances?: Array<{ options: { channel?: string; onMessage?: (message: unknown) => void } }> }).__mapRealtimeInstances ?? []
      expect(instances.some(instance => instance.options.taskId === 42)).toBe(true)
    }, { timeout: 5000 })
    const taskInstance = ((globalThis as typeof globalThis & { __mapRealtimeInstances: Array<{ options: { channel?: string; onMessage?: (message: unknown) => void } }> }).__mapRealtimeInstances).findLast(instance => instance.options.taskId === 42)!

    // Aba Histórico: snapshot inicial vazio (REST não trouxe eventos)...
    fireEvent.click(screen.getByRole("tab", { name: "Histórico" }))
    expect(screen.getByText("Nenhum histórico disponível.")).toBeInTheDocument()

    // ...e o task_snapshot do subscribe (B5) popula a aba sem refresh.
    taskInstance.options.onMessage?.({
      type: "task_snapshot",
      snapshot: {
        projectId: 640,
        taskId: 42,
        task: { id: 42, status: "running", title: "Tarefa ao vivo" },
        subtasks: [],
        activities: [],
        diagnostics: [],
        history: [{ id: 77, at: "2026-12-15T20:00:00.000Z", type: "task_started", evento: "task_started", ator: "motor", origem: "motor", payload: {} }],
        chat: [],
      },
    })
    expect(await screen.findByText(/Tarefa iniciada/)).toBeInTheDocument()

    // history.entry.created (B6): novo fato persistido entra na aba aberta.
    taskInstance.options.onMessage?.({
      type: "event",
      event: {
        type: "history.entry.created",
        eventId: "hist:78",
        taskId: 42,
        occurredAt: "2026-12-15T20:01:00.000Z",
        payload: { id: 78, type: "subtask_started", evento: "subtask_started", ator: "motor", origem: "motor", payload: {} },
      },
    })
    expect(await screen.findByText(/Subtarefa iniciada/)).toBeInTheDocument()

    // Aba Operações: activity.created recarrega /operacoes-motor e renderiza.
    // (A carga inicial já pode ter trazido a operação; o ponto é a recarga
    // disparada pelo evento sem refresh manual.)
    fireEvent.click(screen.getByRole("tab", { name: "Logs" }))
    taskInstance.options.onMessage?.({
      type: "event",
      event: {
        type: "activity.created",
        eventId: "op:op-abc-123",
        taskId: 42,
        occurredAt: "2026-12-15T20:02:00.000Z",
        payload: { operationId: "op-abc-123", phase: "development", outcome: "success" },
      },
    })
    expect(await screen.findByText(/development \/ success/)).toBeInTheDocument()
    // O recarregamento é feito via REST (bundle), não por polling de 30s:
    // pelo menos uma chamada a /operacoes-motor após o evento.
    expect(chamadas.filter(c => c.endsWith("/operacoes-motor")).length).toBeGreaterThanOrEqual(1)
  })

  it("deploy.diagnostics.updated atualiza o painel de diagnostics sem refresh", async () => {
    const bundle = {
      getAccessToken: () => "token-de-teste",
      http: {
        request: async (method: string, path: string) => {
          if (path === "/gerenteagentes/tarefas-com-status") return [tarefaFactory(42, "Tarefa diag", "running")]
          if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
          if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
          if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
          if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: false, message: "Não enviada" }
          if (path.endsWith("/subtarefas")) return []
          if (path.endsWith("/chat")) return []
          if (path.endsWith("/duracoes")) return { tarefaId: 42, geradoEm: "", totalSegundos: 0, atividades: [] }
          return {}
        },
      },
    }
    globalThis.__bundleMapa = bundle
    renderScreen()
    await abrirDetalhe(42)

    await waitFor(() => {
      const instances = (globalThis as typeof globalThis & { __mapRealtimeInstances?: Array<{ options: { channel?: string; onMessage?: (message: unknown) => void } }> }).__mapRealtimeInstances ?? []
      expect(instances.some(instance => instance.options.taskId === 42)).toBe(true)
    }, { timeout: 5000 })
    const taskInstance = ((globalThis as typeof globalThis & { __mapRealtimeInstances: Array<{ options: { channel?: string; onMessage?: (message: unknown) => void } }> }).__mapRealtimeInstances).findLast(instance => instance.options.taskId === 42)!

    // O painel de diagnostics está no Resumo; o estado chega por WS e reflete
    // sem refresh (o handler aplica setDiagnostics diretamente).
    taskInstance.options.onMessage?.({
      type: "event",
      event: {
        type: "deploy.diagnostics.updated",
        eventId: "diag:0:2:abc",
        taskId: 0,
        occurredAt: "2026-12-15T20:03:00.000Z",
        payload: { canStart: false, reasons: ["Deploy bloqueado: aguardando merge"], pendingRequests: 2 },
      },
    })
    expect(await screen.findByText(/Deploy bloqueado: aguardando merge/)).toBeInTheDocument()
  })
})

/**
 * task-p2-1378 subtarefa 2 — os diálogos 'Editar tarefa' e 'Editar subtarefa'
 * não podem perder o texto já digitado quando o pai re-renderiza por causa de
 * eventos realtime (bug: "a tela recarrega e desfaz as alterações").
 *
 * O `initialValues` agora é memoizado (useMemo) derivado da tarefa/subtarefa
 * selecionada, e o DynamicForm (subtarefa 1) sincroniza por conteúdo. Este
 * teste cobre a integração: digita nos campos → dispara rajada de eventos
 * (task.updated no canal map; task_snapshot + evento no canal task) → o texto
 * digitado permanece → o PUT envia exatamente o que o usuário digitou.
 */
describe("OperationMapScreen — edição estável sob rajada realtime (task-p2-1378)", () => {
  interface RealtimeInstancia {
    options: { channel?: string; taskId?: number; onMessage?: (message: unknown) => void }
  }

  function instanciasRealtime(): RealtimeInstancia[] {
    return ((globalThis as typeof globalThis & { __mapRealtimeInstances?: RealtimeInstancia[] }).__mapRealtimeInstances ?? []) as RealtimeInstancia[]
  }

  const TAREFA_7 = {
    id: 7, titulo: "Tarefa do mapa", status: "paused", projetoId: 1,
    descricao: null, dependsOnTaskId: null, externalId: null,
    createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z",
  }

  const SUBTAREFA_DB = {
    id: 501, seq: 1, titulo: "Subtarefa alpha", scope: "Escopo original",
    acceptanceCriteria: ["Critério A"], status: "running", resultado: null,
    dependsOnSubtaskId: null,
  }

  /** Bundle fake que registra mutações (PUT/POST/DELETE) com o body bruto. */
  function bundleEstavel(chamadas: Array<{ method: string; path: string; body?: unknown }>) {
    return {
      getAccessToken: () => "token-de-teste",
      http: {
        request: async (
          method: string,
          path: string,
          config?: { body?: unknown; query?: Record<string, unknown> },
        ) => {
          if (method !== "GET") {
            chamadas.push({ method, path, body: config?.body })
            return {}
          }
          if (path === "/gerenteagentes/tarefas-com-status") return [TAREFA_7]
          if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
          if (path === "/gerenteagentes/funcionalidades") return []
          if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
          if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
          if (path.endsWith("/motor-detail")) {
            return {
              motorId: "m1", exists: true,
              task: { id: 7, status: "paused", title: TAREFA_7.titulo },
              subtasks: [],
            }
          }
          if (path.endsWith("/subtarefas")) return [SUBTAREFA_DB]
          if (path.endsWith("/chat")) return []
          if (path.endsWith("/duracoes")) return { tarefaId: 7, geradoEm: "", totalSegundos: 0, atividades: [] }
          return {}
        },
      },
    }
  }

  /** Aguarda e retorna a instância do RealtimeClient do canal "task" (taskId 7). */
  async function canalTask(): Promise<RealtimeInstancia> {
    await waitFor(() => {
      expect(instanciasRealtime().some(i => i.options.taskId === 7)).toBe(true)
    }, { timeout: 5000 })
    return instanciasRealtime().findLast(i => i.options.taskId === 7)!
  }

  /** Canal "map": evento task.updated com conteúdo igual ao estado atual. */
  function rajadaMapa(vezes = 3) {
    const canalMapa = [...instanciasRealtime()].reverse().find(i => i.options.channel === "map")
    expect(canalMapa?.options.onMessage).toBeTypeOf("function")
    for (let i = 0; i < vezes; i++) {
      canalMapa!.options.onMessage!({
        type: "event",
        event: {
          type: "task.updated", taskId: 7, projectId: 1,
          occurredAt: new Date().toISOString(),
          payload: { titulo: TAREFA_7.titulo, status: TAREFA_7.status },
        },
      })
    }
  }

  /** Canal "task": snapshot completo + um evento derivado (mesmo conteúdo). */
  function rajadaTask(canal: RealtimeInstancia) {
    canal.options.onMessage?.({
      type: "task_snapshot",
      snapshot: {
        projectId: 1, taskId: 7,
        task: { id: 7, status: TAREFA_7.status, title: TAREFA_7.titulo },
        subtasks: [], activities: [], diagnostics: [], history: [], chat: [],
      },
    })
    canal.options.onMessage?.({
      type: "event",
      event: {
        type: "history.entry.created", eventId: "hist:1378", taskId: 7,
        occurredAt: new Date().toISOString(),
        payload: { id: 1, type: "subtask_started", evento: "subtask_started", ator: "motor", origem: "motor", payload: {} },
      },
    })
  }

  afterEach(() => {
    vi.restoreAllMocks()
    delete globalThis.__bundleMapa
    delete globalThis.__mapRealtimeInstances
  })

  it("'Editar tarefa' mantém o texto digitado sob rajada realtime e o PUT envia exatamente o editado", async () => {
    const chamadas: Array<{ method: string; path: string; body?: unknown }> = []
    globalThis.__bundleMapa = bundleEstavel(chamadas)
    renderScreen()
    await abrirDetalhe(7)
    await userEvent.click(screen.getByText("Editar"))
    const dialog = await screen.findByRole("dialog", { name: "Editar tarefa" })

    const canal = await canalTask()

    // Digita nos campos do formulário.
    const tituloInput = within(dialog).getByLabelText(/Título/) as HTMLInputElement
    await userEvent.clear(tituloInput)
    await userEvent.type(tituloInput, "Título editado à mão")
    const descricaoInput = within(dialog).getByLabelText(/Descrição/) as HTMLTextAreaElement
    await userEvent.type(descricaoInput, "Descrição digitada pelo usuário")

    // Rajada realtime: 3× task.updated no canal map (re-render do pai com
    // novo objeto de tarefa de mesmo conteúdo) + task_snapshot e evento no
    // canal task (re-render via detail). Critério: ≥3 re-renders sem perder
    // o texto digitado.
    rajadaMapa(3)
    rajadaTask(canal)
    rajadaMapa(1)

    await waitFor(() => {
      expect(within(dialog).getByLabelText(/Título/)).toHaveValue("Título editado à mão")
      expect(within(dialog).getByLabelText(/Descrição/)).toHaveValue("Descrição digitada pelo usuário")
    })

    // Salva e confere o PUT: exatamente o que o usuário digitou.
    await userEvent.click(within(dialog).getByRole("button", { name: "Salvar alterações" }))
    await waitFor(() => {
      const put = chamadas.find(c => c.method === "PUT" && c.path === "/gerenteagentes/tarefas/7")
      expect(put).toBeDefined()
      expect(put!.body).toEqual({
        titulo: "Título editado à mão",
        descricao: "Descrição digitada pelo usuário",
        tipo: "desenvolvimento",
        dependsOnTaskIds: [],
      })
    })
  })

  it("'Editar subtarefa' mantém o texto digitado sob rajada realtime (initialValues estável)", async () => {
    const chamadas: Array<{ method: string; path: string; body?: unknown }> = []
    globalThis.__bundleMapa = bundleEstavel(chamadas)
    renderScreen()
    await abrirDetalhe(7)
    // Aba Execução (índice 2) → botão de edição da subtarefa seq 1.
    fireEvent.click(screen.getAllByRole("tab")[2])
    await userEvent.click(await screen.findByRole("button", { name: "Editar subtarefa 1" }))
    const dialog = await screen.findByRole("dialog", { name: "Editar subtarefa" })

    const canal = await canalTask()

    const tituloInput = within(dialog).getByLabelText(/Título/) as HTMLInputElement
    await userEvent.clear(tituloInput)
    await userEvent.type(tituloInput, "Título da subtarefa editado")
    const escopoInput = within(dialog).getByLabelText(/Escopo/) as HTMLTextAreaElement
    await userEvent.clear(escopoInput)
    await userEvent.type(escopoInput, "Escopo editado pelo usuário")

    // Rajada nos dois canais (subtask.updated é tratado no canal task e
    // re-renderiza a lista; o editingSub capturado na abertura não muda).
    rajadaMapa(2)
    canal.options.onMessage?.({
      type: "event",
      event: {
        type: "subtask.updated", taskId: 7,
        occurredAt: new Date().toISOString(),
        payload: { id: 501, seq: 1, status: "running" },
      },
    })
    rajadaTask(canal)

    await waitFor(() => {
      expect(within(dialog).getByLabelText(/Título/)).toHaveValue("Título da subtarefa editado")
      expect(within(dialog).getByLabelText(/Escopo/)).toHaveValue("Escopo editado pelo usuário")
    })

    // Salva e confere o PUT da subtarefa com o conteúdo editado.
    await userEvent.click(within(dialog).getByRole("button", { name: "Salvar alterações" }))
    await waitFor(() => {
      const put = chamadas.find(c => c.method === "PUT" && c.path === "/gerenteagentes/subtarefas/501")
      expect(put).toBeDefined()
      expect(put!.body).toEqual({
        titulo: "Título da subtarefa editado",
        status: "running",
        seq: 1,
        scope: "Escopo editado pelo usuário",
        acceptance_criteria: ["Critério A"],
        resultado: null,
        dependsOnSubtaskId: null,
      })
    })
  })
})
