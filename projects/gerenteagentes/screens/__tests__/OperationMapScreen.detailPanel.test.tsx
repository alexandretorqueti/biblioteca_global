// @vitest-environment jsdom
/**
 * Subtarefa 3 (cockpit-v2-migracao-1) — painel lateral de detalhe do V1.
 *
 * Cobertura NOVA obrigatória (nenhum teste anterior tocava Confirmar Deploy):
 * (a) botão "Confirmar Deploy" (header-btn-confirm-deploy/btn-confirm-deploy)
 *     AUSENTE para tarefa não-concluída e PRESENTE somente quando
 *     status === "completed" — nas DUAS apresentações (coluna larga e Drawer
 *     mobile) — e o clique dispara POST /gerenteagentes/tarefas/:id/confirm-deploy;
 * (b) o painel reestilizado continua renderizando as evidências do
 *     motor-detail: subtask-block-{seq}, subtask-model-history-{seq},
 *     subtask-result-{seq}, subtask-current-model-{seq}, bloco explicativo de
 *     merge_conflict (branch origem/destino + arquivos conflitantes) e o chip
 *     task-detail-capacity-wait-{id};
 * (c) as ações do header (header-btn-start etc.) continuam acessíveis.
 *
 * Padrão de mocks copiado dos vizinhos (capacityTabs/chatScroll): bundle via
 * globalThis.__bundleMapa com chamadas registradas, RealtimeClient fake e
 * useMediaQuery controlável via mockIsWideScreen.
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
}

function tarefaFactory(id: number, titulo: string, status: string, overrides: Partial<TarefaFake> = {}): TarefaFake {
  return {
    id,
    titulo,
    status,
    projetoId: 1,
    descricao: null,
    dependsOnTaskId: null,
    createdAt: "2026-12-01T12:00:00Z",
    updatedAt: "2026-12-01T12:00:00Z",
    ...overrides,
  }
}

/** Bundle fake: registra cada chamada em `chamadas` e serve motor-detail/subtasks/chat. */
function bundleFalso(
  tarefas: TarefaFake[],
  opts: {
    detailTask?: Record<string, unknown>
    subtasks?: Array<Record<string, unknown>>
    events?: Array<{ at: string; type: string }>
    chamadas?: string[]
    /** task-p2-1428 subtarefa 3: simula a recusa 400 da API ("Tarefa ainda não deployada" /
     *  "Não foi possível verificar o deploy") no POST confirm-deploy. */
    recusarConfirmarDeploy?: string
  } = {},
) {
  const chamadas = opts.chamadas ?? []
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string) => {
        chamadas.push(`${method} ${path}`)
        // Recusa simulada do backend (NestJS BadRequestException → ApiError com message).
        // A forma espelha o que ApiExceptionFilter devolve (code/message/status), preservando
        // o texto verbatim para a UI exibir como aviso.
        if (
          method === "POST" &&
          path.endsWith("/confirm-deploy") &&
          opts.recusarConfirmarDeploy !== undefined
        ) {
          throw Object.assign(new Error(opts.recusarConfirmarDeploy), {
            status: 400,
            name: "ApiClientError",
            code: "BAD_REQUEST",
          })
        }
        if (method === "POST" && path === "/gerenteagentes/tarefas") {
          return { id: 77, projetoId: 1, titulo: "Tarefa recém-criada", descricao: "desc", tipo: "desenvolvimento", status: "draft", createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z" }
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
              descricao: task?.descricao ?? "descrição da tarefa",
              ...(opts.detailTask ?? {}),
            },
            subtasks: opts.subtasks ?? [],
            events: opts.events ?? [],
          }
        }
        const chatMatch = path.match(/\/gerenteagentes\/tarefas\/(\d+)\/chat/)
        if (chatMatch) {
          const id = Number(chatMatch[1])
          return id === tarefas[0]?.id ? [] : []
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

/** Seleciona a tarefa clicando no marcador do mapa e espera a apresentação aparecer. */
async function abrirDetalhe(id: number) {
  await waitFor(() => expect(screen.getByTestId(`operation-map-task-${id}`)).toBeInTheDocument())
  fireEvent.click(screen.getByTestId(`operation-map-task-${id}`))
  if (mockIsWideScreen) {
    await screen.findByTestId("detail-content")
    return within(screen.getByTestId("detail-content"))
  }
  await screen.findByTestId("operation-task-drawer")
  return within(screen.getByTestId("operation-task-drawer"))
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  delete globalThis.__bundleMapa
  realtime.clients.length = 0
  mockIsWideScreen = true
})

/* ==========================================================================
   (a) Confirmar Deploy — gating por status nas duas apresentações
   ========================================================================== */

describe.each([
  { nome: "coluna larga (wide)", wide: true },
  { nome: "Drawer mobile (narrow)", wide: false },
])("Confirmar Deploy — $nome", ({ wide }) => {
  it.each([
    ["running"],
    ["paused"],
  ] as const)("não renderiza o botão para tarefa não-concluída (%s)", async (status) => {
    mockIsWideScreen = wide
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(90, "Tarefa em andamento", status)])
    renderScreen()
    const painel = await abrirDetalhe(90)

    await waitFor(() => expect(painel.getByText(/#90 Tarefa em andamento/)).toBeInTheDocument())
    expect(painel.queryByTestId("header-btn-confirm-deploy")).toBeNull()
    expect(painel.queryByTestId("btn-confirm-deploy")).toBeNull()
  })

  it("renderiza o botão SOMENTE quando status === 'completed' e o clique dispara o POST", async () => {
    mockIsWideScreen = wide
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(90, "Tarefa concluída", "completed")], {
      detailTask: { status: "completed" },
      chamadas,
    })
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
    renderScreen()
    const painel = await abrirDetalhe(90)

    await waitFor(() => expect(painel.getByTestId("header-btn-confirm-deploy")).toBeInTheDocument())
    const botao = painel.getByTestId("btn-confirm-deploy")
    expect(botao).toHaveTextContent("Confirmar Deploy")

    fireEvent.click(botao)
    await waitFor(() =>
      expect(chamadas).toContain("POST /gerenteagentes/tarefas/90/confirm-deploy"),
    )
    expect(confirm).toHaveBeenCalled()
    // Otimista: status vira "deployed" e o botão gating por "completed" desaparece.
    await waitFor(() => expect(painel.queryByTestId("btn-confirm-deploy")).toBeNull())
  })

  it('exibe aviso visível quando a API recusa com 400 "Tarefa ainda não deployada" e mantém completed', async () => {
    mockIsWideScreen = wide
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(90, "Tarefa concluída", "completed")], {
      detailTask: { status: "completed" },
      recusarConfirmarDeploy:
        "Tarefa ainda não deployada — faltantes: src/a.ts: conteúdo divergente do ref de produção",
    })
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
    renderScreen()
    const painel = await abrirDetalhe(90)

    fireEvent.click(painel.getByTestId("btn-confirm-deploy"))

    // Critério de aceite (recusa): mensagem 400 exibida como aviso no padrão da tela.
    // O Alert genérico vive fora dos contêineres detail-content/drawer → consulta global.
    await waitFor(() => expect(screen.getByText(/Tarefa ainda não deployada/)).toBeInTheDocument())
    expect(
      screen.getByText(/Tarefa ainda não deployada/).closest(".MuiAlert-root"),
    ).not.toBeNull()
    // Sem update otimista em caso de recusa: o gating por completed continua ativo,
    // portanto o botão permanece visível (sumiria se a tarefa tivesse virado deployed).
    expect(painel.queryByTestId("btn-confirm-deploy")).toBeInTheDocument()
    expect(confirm).toHaveBeenCalled()
  })

  it('preserva o comportamento otimista no sucesso (deployed) e não exibe aviso', async () => {
    mockIsWideScreen = wide
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(90, "Tarefa concluída", "completed")], {
      detailTask: { status: "completed" },
      chamadas,
    })
    vi.spyOn(window, "confirm").mockReturnValue(true)
    renderScreen()
    const painel = await abrirDetalhe(90)

    fireEvent.click(painel.getByTestId("btn-confirm-deploy"))

    await waitFor(() => expect(chamadas).toContain("POST /gerenteagentes/tarefas/90/confirm-deploy"))
    // Sucesso: optimistic update preservado — some o gating por completed.
    await waitFor(() => expect(painel.queryByTestId("btn-confirm-deploy")).toBeNull())
    // Nenhum aviso de recusa pode aparecer quando a requisição resolve.
    expect(screen.queryByText(/não deployada/i)).toBeNull()
  })
})

/* ==========================================================================
   (b) Evidências do motor-detail continuam no painel reestilizado
   ========================================================================== */

describe("Painel de detalhe — evidências de bloqueio, subtarefas e capacidade", () => {
  const CONFLICT = {
    taskBranch: "motor-v2/900/690/a1",
    baseBranch: "base-desenvolvimento",
    taskCommit: "abcdef1234567890",
    conflictFiles: ["src/a/component.tsx", "src/b/modulo.ts"],
  }

  const SUBTASKS = [
    {
      id: 501,
      seq: 1,
      title: "Implementar gateway",
      status: "blocked",
      blockInfo: { reason: "timeout ao contatar o host" },
      resultado: "Parcial: rotas mapeadas",
      modelHistory: [
        { id: 11, model: "qwen3-32b", purpose: "implementação", status: "archived", openedAt: "2026-12-01T10:00:00Z", lastActivityAt: "2026-12-01T10:05:00Z", closedAt: "2026-12-01T10:30:00Z" },
        { id: 12, model: "gpt-4o-mini", purpose: "revisão", status: "active", openedAt: "2026-12-01T10:31:00Z", lastActivityAt: "2026-12-01T10:40:00Z", closedAt: null },
      ],
    },
    { id: 502, seq: 2, title: "Validar integração", status: "running", currentModel: "qwen-max" },
  ]

  it("exibe bloco de merge_conflict, dependências e chip de capacidade no Resumo", async () => {
    mockIsWideScreen = true
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(90, "Tarefa com conflito", "blocked")], {
      detailTask: {
        status: "blocked",
        blockInfo: { kind: "merge_conflict", excerpt: "CONFLICT (content): Merge conflict in src/a/component.tsx" },
        promotionConflictAnalysis: CONFLICT,
        capacityWait: CAPACITY_WAIT,
        dependencias: [{ id: 91, titulo: "Tarefa prévia", status: "deployed" }],
      },
    })
    renderScreen()
    const painel = await abrirDetalhe(90)

    await waitFor(() =>
      expect(painel.getByText("Conflito de merge detectado no deploy")).toBeInTheDocument(),
    )
    // Branch origem/destino e arquivos conflitantes visíveis no bloco explicativo.
    expect(painel.getByText("Conflito de merge detectado no deploy").closest(".MuiAlert-root")).toHaveTextContent(CONFLICT.taskBranch)
    const alertText = painel.getByText("Conflito de merge detectado no deploy").closest(".MuiAlert-root")!.textContent ?? ""
    expect(alertText).toContain("base-desenvolvimento")
    expect(alertText).toContain("src/a/component.tsx")
    expect(alertText).toContain("src/b/modulo.ts")
    // O Alert genérico de bloqueio não deve aparecer junto (isMergeConflict).
    expect(painel.queryByText(/^Bloqueio:/)).toBeNull()

    // Dependências (detail.task.dependencias).
    expect(painel.getByTestId("task-dependency-91")).toHaveTextContent("#91 Tarefa prévia")

    // Chip de espera de capacidade.
    expect(screen.getByTestId("task-detail-capacity-wait-90")).toBeInTheDocument()
  })

  it("exibe bloqueio, modelos históricos, resultado e modelo atual na Execução", async () => {
    mockIsWideScreen = true
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(90, "Tarefa com subtarefas", "blocked")], {
      detailTask: { status: "blocked" },
      subtasks: SUBTASKS,
    })
    renderScreen()
    const painel = await abrirDetalhe(90)

    // Aba Execução mantida como role="tab" (rótulo legado) — cliques por nome.
    await waitFor(() => expect(screen.getByRole("tab", { name: "Execução" })).toBeInTheDocument())
    fireEvent.click(screen.getByRole("tab", { name: "Execução" }))

    await waitFor(() => expect(painel.getByTestId("subtask-block-1")).toBeInTheDocument())
    expect(painel.getByTestId("subtask-block-1")).toHaveTextContent("Motivo do bloqueio: timeout ao contatar o host")
    expect(painel.getByTestId("subtask-model-history-1")).toHaveTextContent("qwen3-32b")
    expect(painel.getByTestId("subtask-model-history-1")).toHaveTextContent("gpt-4o-mini")
    expect(painel.getByTestId("subtask-result-1")).toHaveTextContent("Parcial: rotas mapeadas")
    expect(painel.getByTestId("subtask-current-model-2")).toHaveTextContent("Modelo atual: qwen-max")
  })
})

/* ==========================================================================
   (c) Ações do header continuam acessíveis nas duas apresentações
   ========================================================================== */

describe.each([
  { nome: "coluna larga (wide)", wide: true },
  { nome: "Drawer mobile (narrow)", wide: false },
])("Header actions — $nome", ({ wide }) => {
  it("mostra exatamente UM botão contextual no header (task-p2-1371/3)", async () => {
    mockIsWideScreen = wide
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(90, "Tarefa pausada", "paused")])
    renderScreen()
    const painel = await abrirDetalhe(90)

    await waitFor(() => expect(painel.getByTestId("header-btn-start")).toBeInTheDocument())
    // pausada → só "Iniciar"; "Pausar" e o antigo "Retomar" não existem.
    expect(painel.getByTestId("header-btn-start")).toBeEnabled()
    expect(painel.queryByTestId("header-btn-pause")).toBeNull()
    expect(painel.queryByTestId("header-btn-resume")).toBeNull()
    expect(painel.getByTestId("header-btn-cancel")).toBeInTheDocument()
  })
})
