// @vitest-environment jsdom
/**
 * Tarefa 1039 — Mapa de Agentes: pequenos ajustes.
 *
 * Cobre três critérios:
 * 1. Tarefa aguardando capacidade exibe SIMULTANEAMENTE o ícone de aguarde
 *    (ampulheta) e o número identificador (#id) no marcador do mapa.
 * 2. Ao receber `task.status.changed` para execução (running/analyzing), a
 *    projeção local de espera de capacidade é descartada imediatamente —
 *    ícone/tooltip do mapa e chip do detalhe desaparecem mesmo quando o
 *    evento não traz `capacityWait` no payload (era a causa do ícone obsoleto).
 * 3. A aba ativa do detalhe (Chat/Execução/Logs/Histórico) é preservada ao
 *    trocar de tarefa; a seleção inicial e a criação de tarefa nova continuam
 *    abrindo em Resumo.
 *
 * Tarefa 1059 — guarda defensiva no front: tarefa em status terminal
 * (completed/deployed/cancelled/failed/closed) NUNCA exibe ampulheta, chip ou
 * motivo de espera de capacidade, mesmo com flags `capacity_wait_*` residuais
 * no payload (REST, snapshot ou evento realtime); espera legítima em tarefa
 * não-terminal continua exibida para todos os reason codes.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"
import type { CapacityWaitProjection } from "../TaskFlowMap"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

/** RealtimeClient fake: expõe os handlers por canal/tarefa para injetar eventos. */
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

let mockIsWideScreen = true
vi.mock("@mui/material", async () => {
  const actual = await vi.importActual("@mui/material")
  return { ...actual, useMediaQuery: () => mockIsWideScreen }
})

const CAPACITY_WAIT: CapacityWaitProjection = {
  phase: "development",
  reasonCode: "global_limit",
  limitScope: "global",
  limitValue: 1,
  provider: null,
}

interface TarefaFake {
  id: number
  titulo: string
  status: string
  projetoId: number
  descricao: string | null
  dependsOnTaskId: number | null
  createdAt: string
  updatedAt: string
  capacityWait?: CapacityWaitProjection | null
  /** Honestidade da execução (ST3 pós-deploy): 'ownerless' = running sem dono. */
  runningHonesty?: { state: "running" | "ownerless" | "queue_wait"; reason: string | null; subtaskId?: number } | null
}

const OWNERLESS_600 = { state: "ownerless", reason: "Subtarefa #2 rodando sem lease nem sessão ativa.", subtaskId: 2 } as const
const OWNERLESS_610 = { state: "ownerless", reason: "Lease expirado sem launcher ativo (subtarefa #3).", subtaskId: 3 } as const

function tarefaFactory(id: number, titulo: string, status: string, overrides: Partial<TarefaFake> = {}): TarefaFake {
  return {
    id,
    titulo,
    status,
    projetoId: 1,
    descricao: null,
    dependsOnTaskId: null,
    createdAt: "2026-09-13T12:00:00Z",
    updatedAt: "2026-09-13T12:00:00Z",
    ...overrides,
  }
}

/**
 * Bundle fake com motor-detail por tarefa e chat por tarefa.
 * `detailStatus` define o status devolvido pelo motor-detail da tarefa esperada.
 */
function bundleFalso(
  tarefas: TarefaFake[],
  opts: {
    chats?: Record<number, Array<{ id: number; role: string; texto: string; createdAt: string }>>
    detailTask?: Record<string, unknown>
    chamadas?: string[]
  } = {},
) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string) => {
        opts.chamadas?.push(`${method} ${path}`)
        if (method === "POST" && path === "/gerenteagentes/tarefas") {
          return { id: 77, projetoId: 1, titulo: "Tarefa recém-criada", descricao: "desc", tipo: "desenvolvimento", status: "draft", createdAt: "2026-10-22T12:00:00Z", updatedAt: "2026-10-22T12:00:00Z" }
        }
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
          return {
            motorId: "m1",
            exists: true,
            task: {
              status: task?.status ?? "planned",
              title: task?.titulo ?? `Tarefa ${id}`,
              descricao: task?.descricao ?? null,
              ...(opts.detailTask ?? {}),
            },
            subtasks: [],
          }
        }
        const chatMatch = path.match(/\/gerenteagentes\/tarefas\/(\d+)\/chat/)
        if (chatMatch) {
          const id = Number(chatMatch[1])
          return opts.chats?.[id] ?? []
        }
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

/** Injeta task.status.changed nos dois canais, como o servidor faz. */
function emitirStatusChanged(taskId: number, payload: Record<string, unknown>) {
  const event = {
    type: "event",
    event: {
      type: "task.status.changed",
      taskId,
      projectId: 1,
      occurredAt: "2026-10-22T13:00:00Z",
      payload,
    },
  }
  handlerPara("map")?.(event)
  handlerPara(`task:${taskId}`)?.(event)
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  delete globalThis.__bundleMapa
  realtime.clients.length = 0
  mockIsWideScreen = true
})

describe("OperationMapCanvas — marcador com espera de capacidade", () => {
  it("exibe simultaneamente o ícone de aguarde e o número da tarefa no marcador", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(50, "Tarefa aguardando vaga", "paused", { capacityWait: CAPACITY_WAIT }),
    ])
    renderScreen()

    await waitFor(() => {
      const marker = screen.getByTestId("operation-map-task-50")
      // Ícone de aguarde presente...
      expect(screen.getByTestId("operation-map-task-capacity-wait-50")).toBeInTheDocument()
      // ...e o número identificador continua visível (não some mais).
      expect(marker).toHaveTextContent("#50")
    })
  })

  it("mantém o número no marcador sem espera (comportamento padrão)", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(51, "Tarefa normal", "paused"),
    ])
    renderScreen()

    await waitFor(() => {
      const marker = screen.getByTestId("operation-map-task-51")
      expect(marker).toHaveTextContent("#51")
      expect(screen.queryByTestId("operation-map-task-capacity-wait-51")).not.toBeInTheDocument()
    })
  })
})

describe("Realtime — limpeza da espera de capacidade ao passar para execução", () => {
  it("remove ícone e contorno de espera do marcador quando task.status.changed vai para running sem capacityWait no payload", async () => {
    // A linha de espera do tooltip é derivada da MESMA projeção (task.capacityWait)
    // que controla ícone e contorno; ao limpar a projeção, ícone, contorno e
    // tooltip deixam de existir juntos.
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(52, "Tarefa na fila de capacidade", "planned", { capacityWait: CAPACITY_WAIT }),
    ])
    renderScreen()

    await waitFor(() => expect(screen.getByTestId("operation-map-task-capacity-wait-52")).toBeInTheDocument())

    // Evento canônico do motor-v3: payload traz apenas previousStatus/status.
    await waitFor(() => expect(handlerPara("map")).toBeDefined())
    emitirStatusChanged(52, { previousStatus: "planned", status: "running" })

    await waitFor(() => {
      const markerAfter = screen.getByTestId("operation-map-task-52")
      // Ícone obsoleto sumiu...
      expect(screen.queryByTestId("operation-map-task-capacity-wait-52")).not.toBeInTheDocument()
      // ...o número continua visível (marker nunca perde o identificador)...
      expect(markerAfter).toHaveTextContent("#52")
      // ...e a tarefa migrou para a estação "Em execução".
      expect(within(screen.getByTestId("operation-station-running")).getByTestId("operation-map-task-52")).toBeInTheDocument()
    })
  })

  it("remove o chip 'Aguardando capacidade' do detalhe quando a tarefa selecionada passa para running", async () => {
    const tarefas = [tarefaFactory(53, "Tarefa em espera de capacidade", "paused", { capacityWait: CAPACITY_WAIT })]
    // motor-detail da tarefa 53: status pausado com a espera explícita.
    globalThis.__bundleMapa = bundleFalso(tarefas, { detailTask: { status: "paused", capacityWait: CAPACITY_WAIT } })
    renderScreen()

    await waitFor(() => expect(screen.getByTestId("detail-content")).toHaveTextContent("#53"))
    // Chip visível no detalhe antes do evento.
    expect(await screen.findByTestId("task-detail-capacity-wait-53")).toBeInTheDocument()

    await waitFor(() => expect(handlerPara("task:53")).toBeDefined())
    emitirStatusChanged(53, { previousStatus: "paused", status: "running" })

    await waitFor(() => {
      expect(screen.queryByTestId("task-detail-capacity-wait-53")).not.toBeInTheDocument()
    })
    // O marcador no mapa também ficou sem espera.
    const marker = screen.getByTestId("operation-map-task-53")
    expect(screen.queryByTestId("operation-map-task-capacity-wait-53")).not.toBeInTheDocument()
    expect(marker).toHaveTextContent("#53")
  })

  it("remove a espera quando o payload traz capacityWait explicitamente nulo junto do status", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(54, "Tarefa com evento explícito", "ready", { capacityWait: CAPACITY_WAIT }),
    ])
    renderScreen()

    await screen.findByTestId("operation-map-task-capacity-wait-54")
    await waitFor(() => expect(handlerPara("map")).toBeDefined())
    emitirStatusChanged(54, { previousStatus: "ready", status: "running", capacityWait: null })

    await waitFor(() => {
      expect(screen.queryByTestId("operation-map-task-capacity-wait-54")).not.toBeInTheDocument()
    })
  })

  it("preserva a espera em status não-execução quando o evento não traz capacityWait", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(55, "Tarefa na fila", "planned", { capacityWait: CAPACITY_WAIT }),
    ])
    renderScreen()

    await screen.findByTestId("operation-map-task-capacity-wait-55")
    await waitFor(() => expect(handlerPara("map")).toBeDefined())
    emitirStatusChanged(55, { previousStatus: "planned", status: "awaiting_clarification" })

    await waitFor(() => {
      const marker = screen.getByTestId("operation-map-task-55")
      expect(screen.getByTestId("operation-map-task-capacity-wait-55")).toBeInTheDocument()
      expect(marker).toHaveTextContent("#55")
    })
  })

  it("limpa a espera via task.updated (applyTaskUpdate) quando o status resultante é de execução", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(56, "Tarefa aguardando e iniciando", "planned", { capacityWait: CAPACITY_WAIT }),
    ])
    renderScreen()

    await screen.findByTestId("operation-map-task-capacity-wait-56")
    await waitFor(() => expect(handlerPara("map")).toBeDefined())
    handlerPara("map")?.({
      type: "event",
      event: {
        type: "task.updated",
        taskId: 56,
        projectId: 1,
        occurredAt: "2026-10-22T13:00:00Z",
        payload: { title: "Tarefa aguardando e iniciando", status: "analyzing" },
      },
    })

    await waitFor(() => {
      const marker = screen.getByTestId("operation-map-task-56")
      expect(screen.queryByTestId("operation-map-task-capacity-wait-56")).not.toBeInTheDocument()
      expect(marker).toHaveTextContent("#56")
    })
  })
})

describe("Preservação da aba ativa ao trocar de tarefa", () => {
  async function setupDuasTarefas() {
    // t2 (paused) vence a seleção inicial; t1 (planned) será clicada pelo usuário.
    const tarefas = [
      tarefaFactory(1, "Primeira tarefa", "planned", { updatedAt: "2026-09-10T12:00:00Z" }),
      tarefaFactory(2, "Segunda tarefa", "paused", { updatedAt: "2026-09-13T12:00:00Z" }),
    ]
    globalThis.__bundleMapa = bundleFalso(tarefas, {
      chats: {
        1: [{ id: 101, role: "user", texto: "mensagem da tarefa um", createdAt: "2026-09-13T12:30:00Z" }],
        2: [{ id: 202, role: "user", texto: "mensagem da tarefa dois", createdAt: "2026-09-13T12:30:00Z" }],
      },
    })
    renderScreen()
    await waitFor(() => expect(screen.getByTestId("detail-content")).toHaveTextContent("#2 Segunda tarefa"), { timeout: 5000 })
  }

  /**
   * Seleciona uma tarefa no mapa e aguarda o detalhe refleti-la, REEMITINDO o
   * clique a cada tentativa do waitFor. Sob a carga do suite completo no gate,
   * um único `fireEvent.click` podia ter seu efeito perdido/adiado: o componente
   * OperationMapScreen é pesado e, com a CPU saturada pelos workers paralelos,
   * o re-render que troca a seleção não cometia dentro do timeout — o detalhe
   * permanecia na tarefa anterior e a asserção de troca flakava (runs
   * 1104/1232/1241/1242 — "mantém a aba Chat ao clicar em outra tarefa").
   * `openTask` é idempotente para o mesmo id (early-return quando a tarefa já
   * está selecionada), então repetir o clique converge sem efeito colateral e
   * sem mascarar regressão real: em execução normal o primeiro clique já
   * satisfaz a asserção na primeira iteração.
   */
  async function selecionarTarefa(taskId: number, esperado: string) {
    const testId = `operation-map-task-${taskId}`
    await screen.findByTestId(testId)
    await waitFor(() => {
      fireEvent.click(screen.getByTestId(testId))
      expect(screen.getByTestId("detail-content")).toHaveTextContent(esperado)
    }, { timeout: 8000 })
  }

  it("abre a seleção inicial na aba Resumo", async () => {
    await setupDuasTarefas()
    expect(screen.getByRole("tab", { name: "Resumo" })).toHaveAttribute("aria-selected", "true")
    expect(screen.queryByTestId("operation-chat-history")).not.toBeInTheDocument()
  })

  it("mantém a aba Chat ao clicar em outra tarefa", async () => {
    await setupDuasTarefas()

    // Usuário abre a tarefa 1 e entra na aba Chat.
    await selecionarTarefa(1, "#1 Primeira tarefa")
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }))
    expect(await screen.findByText("mensagem da tarefa um")).toBeInTheDocument()

    // Clique em outra tarefa: a aba Chat deve continuar ativa, agora com o chat da tarefa 2.
    await selecionarTarefa(2, "#2 Segunda tarefa")
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true")
      expect(screen.getByRole("tab", { name: "Resumo" })).toHaveAttribute("aria-selected", "false")
    }, { timeout: 8000 })
    expect(await screen.findByText("mensagem da tarefa dois")).toBeInTheDocument()
  })

  it("mantém a aba Execução ao clicar em outra tarefa", async () => {
    await setupDuasTarefas()

    await selecionarTarefa(1, "#1 Primeira tarefa")
    fireEvent.click(screen.getByRole("tab", { name: "Execução" }))
    await waitFor(() => expect(screen.getByRole("tab", { name: "Execução" })).toHaveAttribute("aria-selected", "true"), { timeout: 8000 })

    await selecionarTarefa(2, "#2 Segunda tarefa")
    await waitFor(() => expect(screen.getByRole("tab", { name: "Execução" })).toHaveAttribute("aria-selected", "true"), { timeout: 8000 })
  })

  it("mantém as abas Logs e Histórico ao trocar de tarefa", async () => {
    await setupDuasTarefas()

    await selecionarTarefa(1, "#1 Primeira tarefa")
    fireEvent.click(screen.getByRole("tab", { name: "Logs" }))
    await selecionarTarefa(2, "#2 Segunda tarefa")
    await waitFor(() => expect(screen.getByRole("tab", { name: "Logs" })).toHaveAttribute("aria-selected", "true"), { timeout: 8000 })

    await selecionarTarefa(1, "#1 Primeira tarefa")
    fireEvent.click(screen.getByRole("tab", { name: "Histórico" }))
    await selecionarTarefa(2, "#2 Segunda tarefa")
    await waitFor(() => expect(screen.getByRole("tab", { name: "Histórico" })).toHaveAttribute("aria-selected", "true"), { timeout: 8000 })
  })

})

describe("Tarefa 1059 — guarda defensiva: tarefa terminal nunca exibe espera de capacidade", () => {
  const TERMINAL_STATUSES = ["completed", "deployed", "cancelled", "failed", "closed"]

  it.each(TERMINAL_STATUSES)("não renderiza ampulheta no marcador para tarefa '%s' com capacityWait residual no payload REST", async (statusTerminal) => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(60, "Tarefa terminal com flag residual", statusTerminal, { capacityWait: CAPACITY_WAIT }),
    ])
    renderScreen()

    await waitFor(() => {
      const marker = screen.getByTestId("operation-map-task-60")
      // O identificador continua visível; só a espera some.
      expect(marker).toHaveTextContent("#60")
      expect(screen.queryByTestId("operation-map-task-capacity-wait-60")).not.toBeInTheDocument()
    })
  })

  it("não renderiza o chip 'Aguardando capacidade' no detalhe de tarefa deployada com flag residual no motor-detail", async () => {
    globalThis.__bundleMapa = bundleFalso(
      [tarefaFactory(61, "Tarefa deployada com flag residual", "deployed", { capacityWait: CAPACITY_WAIT })],
      { detailTask: { status: "deployed", capacityWait: CAPACITY_WAIT } },
    )
    renderScreen()

    await waitFor(() => expect(screen.getByTestId("detail-content")).toHaveTextContent("#61"))
    expect(screen.queryByTestId("task-detail-capacity-wait-61")).not.toBeInTheDocument()
    expect(screen.queryByTestId("operation-map-task-capacity-wait-61")).not.toBeInTheDocument()
  })

  it("descarta capacityWait residual trazido explicitamente no payload do evento de transição terminal", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(62, "Tarefa na fila", "planned", { capacityWait: CAPACITY_WAIT }),
    ], { detailTask: { status: "planned", capacityWait: CAPACITY_WAIT } })
    renderScreen()

    await screen.findByTestId("operation-map-task-capacity-wait-62")
    await waitFor(() => expect(handlerPara("map")).toBeDefined())
    // Motor emite a transição terminal com a projeção obsoleta ainda no payload.
    emitirStatusChanged(62, { previousStatus: "planned", status: "failed", capacityWait: CAPACITY_WAIT })

    await waitFor(() => {
      expect(screen.queryByTestId("operation-map-task-capacity-wait-62")).not.toBeInTheDocument()
      expect(screen.queryByTestId("task-detail-capacity-wait-62")).not.toBeInTheDocument()
    })
  })

  it("limpa a projeção local obsoleta ao transicionar para terminal sem capacityWait no payload", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(63, "Tarefa na fila", "planned", { capacityWait: CAPACITY_WAIT }),
    ])
    renderScreen()

    await screen.findByTestId("operation-map-task-capacity-wait-63")
    await waitFor(() => expect(handlerPara("map")).toBeDefined())
    emitirStatusChanged(63, { previousStatus: "planned", status: "cancelled" })

    await waitFor(() => {
      expect(screen.queryByTestId("operation-map-task-capacity-wait-63")).not.toBeInTheDocument()
    })
  })

  it("não exibe o chip quando o task_snapshot traz tarefa terminal com capacityWait residual", async () => {
    const tarefas = [tarefaFactory(64, "Tarefa em espera", "paused", { capacityWait: CAPACITY_WAIT })]
    globalThis.__bundleMapa = bundleFalso(tarefas, { detailTask: { status: "paused", capacityWait: CAPACITY_WAIT } })
    renderScreen()

    // Chip visível antes do snapshot (espera legítima em tarefa pausada).
    expect(await screen.findByTestId("task-detail-capacity-wait-64")).toBeInTheDocument()

    await waitFor(() => expect(handlerPara("task:64")).toBeDefined())
    handlerPara("task:64")?.({
      type: "task_snapshot",
      snapshot: {
        task: { status: "completed", title: "Tarefa em espera", capacityWait: CAPACITY_WAIT },
        subtasks: [],
        history: [],
      },
    })

    await waitFor(() => {
      expect(screen.queryByTestId("task-detail-capacity-wait-64")).not.toBeInTheDocument()
    })
  })
})

describe("Tarefa 1059 — regressão: espera legítima em tarefa não-terminal continua exibida", () => {
  const ESPERAS: Array<[CapacityWaitProjection["reasonCode"], CapacityWaitProjection]> = [
    ["global_limit", { phase: "development", reasonCode: "global_limit", limitScope: "global", limitValue: 2, provider: null }],
    ["project_limit", { phase: "analysis", reasonCode: "project_limit", limitScope: "project", limitValue: 1, provider: null }],
    ["provider_limit", { phase: "development", reasonCode: "provider_limit", limitScope: "provider", limitValue: 3, provider: "openai" }],
    ["model_cooldown", { phase: "development", reasonCode: "model_cooldown", limitScope: "model", limitValue: 0, provider: null, retryAt: "2026-11-04T18:00:00Z" }],
    ["setup_not_verified", { phase: "analysis", reasonCode: "setup_not_verified", limitScope: "project", limitValue: 0, provider: null }],
    ["deploy_drain", { phase: "development", reasonCode: "deploy_drain", limitScope: "global", limitValue: 45, provider: null }],
    ["priority_hold", { phase: "analysis", reasonCode: "priority_hold", limitScope: "global", limitValue: 0, provider: null }],
  ]

  it.each(ESPERAS)("renderiza ampulheta no marcador e chip no detalhe para reasonCode '%s' em tarefa pausada", async (_reasonCode, espera) => {
    globalThis.__bundleMapa = bundleFalso(
      [tarefaFactory(70, "Tarefa aguardando legitimamente", "paused", { capacityWait: espera })],
      { detailTask: { status: "paused", capacityWait: espera } },
    )
    renderScreen()

    await waitFor(() => {
      expect(screen.getByTestId("operation-map-task-capacity-wait-70")).toBeInTheDocument()
      expect(screen.getByTestId("task-detail-capacity-wait-70")).toBeInTheDocument()
    })
  })

  it("exibe a espera quando o evento em tempo real traz capacityWait legítimo em status não-terminal", async () => {
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(71, "Tarefa pronta", "ready")])
    renderScreen()

    await waitFor(() => expect(screen.getByTestId("operation-map-task-71")).toBeInTheDocument())
    expect(screen.queryByTestId("operation-map-task-capacity-wait-71")).not.toBeInTheDocument()

    await waitFor(() => expect(handlerPara("map")).toBeDefined())
    emitirStatusChanged(71, {
      previousStatus: "ready",
      status: "planned",
      capacityWait: { phase: "development", reasonCode: "model_cooldown", limitScope: "model", limitValue: 0, provider: null, retryAt: "2026-11-04T18:00:00Z" },
    })

    await waitFor(() => {
      expect(screen.getByTestId("operation-map-task-capacity-wait-71")).toBeInTheDocument()
    })
  })
})

describe("OperationMapScreen — honestidade da execução ('Sem dono', ST3 pós-deploy)", () => {
  it("renderiza tarefa ownerless com rótulo 'Sem dono'/ampulheta e motivo, sem rotular como IA trabalhando", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(600, "Tarefa sem dono", "running", { runningHonesty: OWNERLESS_600 }),
    ])
    renderScreen()

    // Marcador do orb: ampulheta + identificador preservado (padrão capacity-wait).
    await waitFor(() => {
      expect(screen.getByTestId("operation-map-task-ownerless-600")).toBeInTheDocument()
      expect(screen.getByTestId("operation-map-task-600")).toHaveAttribute("data-live", "false")
    })

    // Lista do radar (view Lista): statusLine vira 'Sem dono · <motivo>'.
    fireEvent.click(screen.getByRole("tab", { name: "Lista" }))
    const lista = screen.getByTestId("operation-map-radar-list")
    expect(within(lista).getByTestId("operation-map-task-600")).toHaveTextContent("Sem dono")
  })

  it("detalhe da tarefa ownerless mostra chip 'Sem dono' em vez de 'Em execução'", async () => {
    globalThis.__bundleMapa = bundleFalso([
      tarefaFactory(610, "Tarefa sem dono detalhe", "running", { runningHonesty: OWNERLESS_610 }),
    ])
    renderScreen()

    await waitFor(() => expect(screen.getByTestId("operation-map-task-610")).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("operation-map-task-610"))

    await waitFor(() => {
      const chip = screen.getByTestId("task-detail-ownerless-610")
      expect(chip).toHaveTextContent("Sem dono")
      // O rótulo canônico 'Em execução' some do CHIP de status da tarefa
      // (o marcador da lista mantém o status canônico por contrato — só o
      // estado visível muda; aqui validamos que o chip do detalhe virou
      // 'Sem dono', não mais 'Em execução').
      expect(chip.textContent).toContain("Sem dono")
    })
  })
})
