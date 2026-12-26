// @vitest-environment jsdom
/**
 * GF3 (subtarefa 3) — Integração do FuncionalidadesPanel no OperationMapScreen.
 *
 * A tela ganha um botão 'Funcionalidades' no header (ao lado de 'Nova tarefa')
 * que abre um Drawer temporary âncora right renderizando o painel com o estado
 * real da tela (tasks, projects com slug, filtro de projeto → managedProjectId)
 * e um request = wrapper fino sobre bundle.http.request (auth: 'access').
 *
 * Cobre os critérios de aceite da subtarefa:
 * 1. Botão no header abre o drawer/painel e dispara GET /gerenteagentes/funcionalidades;
 * 2. Lista [] → estado vazio amigável dentro do drawer, sem erro;
 * 3. Toggle no drawer → POST /gerenteagentes/funcionalidades/1/toggle-deploy-autorizado
 *    contra o mock, e o indicador passa a ser o retornado pela API;
 * 4. Filtro de projeto selecionado no mapa → lista pedida com managedProjectId na query;
 * 5. Vínculo pelo painel (task-p2-1311 — lista com checkbox) → onTaskLinked
 *    atualiza `tasks` local e o progresso 'N/M' recomputa SEM refetch (continua
 *    1 único GET) e sem fechar/reabrir o drawer;
 * 6. Play/pause em lote pelo painel → POST .../:id/pause|play no mock, a lista é
 *    recarregada (novo GET) e o mapa re-sincroniza (onTasksChanged → novo GET de
 *    /gerenteagentes/tarefas-com-status, o mesmo refresh do loadTasks).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"
import type { Funcionalidade } from "../FuncionalidadesPanel"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

/** RealtimeClient fake: absorve conexões sem efeitos colaterais. */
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

interface Chamada { method: string; path: string; options?: { query?: Record<string, unknown>; body?: unknown; auth?: string } }

interface TarefaFake {
  id: number
  titulo: string
  status: string
  projetoId: number
  createdAt: string
  updatedAt: string
  funcionalidadeId?: number | null
}

function tarefaFactory(overrides: Partial<TarefaFake> = {}): TarefaFake {
  return {
    id: 101,
    titulo: "Tarefa A",
    status: "completed",
    projetoId: 7,
    createdAt: "2026-12-01T12:00:00Z",
    updatedAt: "2026-12-01T12:00:00Z",
    ...overrides,
  }
}

function funcionalidadeFactory(overrides: Partial<Funcionalidade> = {}): Funcionalidade {
  return {
    id: 1,
    projectSlug: "gestao-de-tarefas-global",
    slug: "relatorio-mensal",
    nome: "Relatório mensal",
    descricao: null,
    baseBranch: "base-desenvolvimento",
    status: "em_andamento",
    syncState: "ok",
    lastSyncedBaseSha: null,
    deployAutorizado: false,
    autorizadoPor: null,
    autorizadoEm: null,
    createdAt: "2026-12-01T12:00:00Z",
    updatedAt: "2026-12-01T12:00:00Z",
    ...overrides,
  }
}

/** Bundle fake: rotas do mapa + rotas da GF2 consumidas pelo painel, com log de chamadas. */
function bundleFalso(opts: {
  tarefas?: TarefaFake[]
  funcionalidades?: Funcionalidade[]
  chamadas: Chamada[]
}) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (
        method: string,
        path: string,
        options?: Chamada[number]["options"],
      ) => {
        opts.chamadas.push({ method, path, options })
        if (method === "GET" && path === "/gerenteagentes/tarefas-com-status") return opts.tarefas ?? []
        if (path === "/gerenteagentes/projetos_captados") {
          return { items: [{ id: 7, nome: "Gestão de Tarefas", slug: "gestao-de-tarefas-global" }] }
        }
        if (method === "GET" && path === "/gerenteagentes/funcionalidades") return opts.funcionalidades ?? []
        // task-p2-1311 (correção): fonte única da lista de vínculo do painel —
        // tarefas do projeto da funcionalidade não-terminais (decisão do backend).
        const disponiveis = path.match(/^\/gerenteagentes\/funcionalidades\/(\d+)\/tarefas-disponiveis$/)
        if (method === "GET" && disponiveis) {
          const funcionalidade = (opts.funcionalidades ?? []).find(f => f.id === Number(disponiveis[1]))
          const vinculadasIds = new Set((funcionalidade?.tarefas_vinculadas ?? []).map(v => v.id))
          return (opts.tarefas ?? [])
            .filter(t => t.status !== "completed" && t.status !== "deployed" && t.status !== "cancelled")
            .map(t => ({
              id: t.id,
              titulo: t.titulo,
              status: t.status,
              projetoId: t.projetoId,
              funcionalidadeId: t.funcionalidadeId ?? (vinculadasIds.has(t.id) ? funcionalidade?.id ?? null : null),
            }))
        }
        if (method === "POST" && /^\/gerenteagentes\/funcionalidades\/\d+\/toggle-deploy-autorizado$/.test(path)) {
          // Resposta da API vence o estado exibido (padrão da subtarefa 2).
          return { deployAutorizado: true, autorizadoPor: "alexandre", autorizadoEm: "2026-12-02T10:00:00Z" }
        }
        const vinculo = path.match(/^\/gerenteagentes\/funcionalidades\/(\d+)\/tarefas\/(\d+)\/vincular$/)
        if (method === "POST" && vinculo) return { id: Number(vinculo[2]), funcionalidadeId: Number(vinculo[1]) }
        const playPause = path.match(/^\/gerenteagentes\/funcionalidades\/(\d+)\/(pause|play)$/)
        if (method === "POST" && playPause) {
          return {
            funcionalidadeId: Number(playPause[1]),
            acionado: playPause[2],
            processadas: 1,
            puladas: 0,
            erros: [],
          }
        }
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
        if (path === "/gerenteagentes/timezone") return { timezone: "UTC", persistido: false }
        if (path === "/gerenteagentes/operational-feed") return { items: [] }
        const detailMatch = path.match(/\/gerenteagentes\/tarefas\/(\d+)\/motor-detail/)
        if (detailMatch) {
          const task = (opts.tarefas ?? []).find(t => t.id === Number(detailMatch[1]))
          return {
            motorId: "m1",
            exists: true,
            task: { status: task?.status ?? "planned", title: task?.titulo ?? "Tarefa" },
            subtasks: [],
          }
        }
        if (path.match(/\/gerenteagentes\/tarefas\/\d+\/chat/)) return []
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

function chamadasDoPainel(chamadas: Chamada[], method: string, path: string) {
  // Tarefa 1221: o próprio Mapa passou a buscar a lista de funcionalidades a cada
  // loadTasks (freshness dos quadros dinâmicos). Essa chamada do mapa usa query:{}
  // explícito e não pertence ao fluxo do painel — fica fora desta contagem.
  const doMapa = (c: Chamada) =>
    c.path === "/gerenteagentes/funcionalidades" && !!c.options?.query && c.options.query.managedProjectId === undefined
  return chamadas.filter(c => c.method === method && c.path === path && !doMapa(c))
}

/** Abre o drawer pelo botão do header e espera o painel montar. */
async function abrirDrawer() {
  fireEvent.click(await screen.findByTestId("btn-funcionalidades"))
  await screen.findByTestId("funcionalidades-panel")
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  delete globalThis.__bundleMapa
  realtime.clients.length = 0
  mockIsWideScreen = true
})

describe("OperationMapScreen — integração do painel de funcionalidades (GF3)", () => {
  it("botão 'Funcionalidades' no header abre o drawer e busca a lista via request autenticado", async () => {
    const chamadas: Chamada[] = []
    globalThis.__bundleMapa = bundleFalso({ tarefas: [tarefaFactory()], chamadas })
    renderScreen()

    const botao = await screen.findByTestId("btn-funcionalidades")
    expect(botao).toHaveTextContent("Funcionalidades")
    // Drawer fechado: nada do painel no DOM.
    expect(screen.queryByTestId("funcionalidades-panel")).not.toBeInTheDocument()
    // O botão não substitui/remove 'Nova tarefa' (nenhum outro controle é alterado).
    expect(screen.getByText("Nova tarefa")).toBeInTheDocument()

    await abrirDrawer()

    expect(screen.getByTestId("funcionalidades-drawer")).toBeInTheDocument()
    await waitFor(() => expect(chamadasDoPainel(chamadas, "GET", "/gerenteagentes/funcionalidades")).toHaveLength(1))
    // Mesmo padrão de auth do loadTasks: access.
    expect(chamadasDoPainel(chamadas, "GET", "/gerenteagentes/funcionalidades")[0].options?.auth).toBe("access")
  })

  it("lista vazia exibe o estado vazio dentro do drawer, sem erro", async () => {
    const chamadas: Chamada[] = []
    globalThis.__bundleMapa = bundleFalso({ tarefas: [], funcionalidades: [], chamadas })
    renderScreen()

    await abrirDrawer()

    expect(await screen.findByTestId("funcionalidades-vazio")).toHaveTextContent(
      "Nenhuma funcionalidade criada ainda.",
    )
    expect(screen.queryByTestId("funcionalidades-erro")).not.toBeInTheDocument()
    expect(screen.queryByText(/não foi possível carregar/i)).not.toBeInTheDocument()
  })

  it("toggle dentro do drawer chama POST .../funcionalidades/1/toggle-deploy-autorizado no mock", async () => {
    const chamadas: Chamada[] = []
    globalThis.__bundleMapa = bundleFalso({
      tarefas: [],
      funcionalidades: [funcionalidadeFactory({ id: 1, deployAutorizado: false })],
      chamadas,
    })
    renderScreen()

    await abrirDrawer()

    // O aria-label do Switch fica no span raiz (MUI), não no input role=switch —
    // o clique vai ao input interno, como faria o navegador.
    const toggle = await screen.findByTestId("funcionalidade-toggle-deploy")
    const switchEl = toggle.querySelector('input[role="switch"]') as HTMLInputElement
    expect(screen.getByTestId("funcionalidade-deploy")).toHaveTextContent("Deploy não autorizado")

    fireEvent.click(switchEl)

    await waitFor(() => expect(chamadas).toContainEqual(expect.objectContaining({
      method: "POST",
      path: "/gerenteagentes/funcionalidades/1/toggle-deploy-autorizado",
    })))
    // Indicador passa a ser o retornado pela API.
    await waitFor(() => expect(screen.getByTestId("funcionalidade-deploy")).toHaveTextContent("Deploy autorizado"))
  })

  it("projeto filtrado no mapa faz o painel pedir a lista com managedProjectId", async () => {
    const chamadas: Chamada[] = []
    globalThis.__bundleMapa = bundleFalso({ tarefas: [], funcionalidades: [], chamadas })
    renderScreen()

    // Filtrar por projeto exige abrir a barra de filtros do canvas (Collapse).
    // O feed operacional também renderiza selects (aria-labelledby próprio); o
    // combobox do filtro 'Projeto' é o único sem associação de label no MUI 7.
    fireEvent.click(await screen.findByRole("button", { name: "Ocultar filtros" }));
    const seletorProjeto = screen.getAllByRole("combobox").find(el => !el.hasAttribute("aria-labelledby"));
    if (!seletorProjeto) throw new Error("seletor de projeto do filtro não encontrado");
    fireEvent.mouseDown(seletorProjeto);
    fireEvent.click(await screen.findByRole("option", { name: "Gestão de Tarefas" }))

    await abrirDrawer()

    await waitFor(() => expect(chamadasDoPainel(chamadas, "GET", "/gerenteagentes/funcionalidades")).toHaveLength(1))
    expect(chamadasDoPainel(chamadas, "GET", "/gerenteagentes/funcionalidades")[0].options?.query).toEqual({
      managedProjectId: 7,
    })
  })

  it("vincular tarefa pelo painel (lista de checkboxes, task-p2-1311) atualiza o progresso sem refetch e sem fechar o drawer", async () => {
    const chamadas: Chamada[] = []
    globalThis.__bundleMapa = bundleFalso({
      tarefas: [tarefaFactory({ id: 101, titulo: "Tarefa A", status: "running", funcionalidadeId: null })],
      funcionalidades: [funcionalidadeFactory({ id: 5, nome: "Bloco A" })],
      chamadas,
    })
    renderScreen()

    await abrirDrawer()

    await screen.findByTestId("funcionalidade-item")
    // Sem vínculo: progresso 0/0.
    expect(screen.getByTestId("funcionalidade-progresso")).toHaveTextContent("0/0")

    // Lista com checkbox (subtarefa task-p2-1311): marca a tarefa e salva.
    const checkbox = await screen.findByTestId("funcionalidade-vinculo-checkbox-101")
    fireEvent.click(checkbox)
    fireEvent.click(screen.getByTestId("funcionalidade-vinculo-botao"))

    await waitFor(() => expect(chamadas).toContainEqual(expect.objectContaining({
      method: "POST",
      path: "/gerenteagentes/funcionalidades/5/tarefas/101/vincular",
    })))

    // onTaskLinked atualiza o estado local tasks → progresso 'N/M' recomputa
    // (total passa a 1; 'completed' não conta como concluída — status final).
    await waitFor(() => expect(screen.getByTestId("funcionalidade-progresso")).toHaveTextContent("0/1"))
    // task-p2-1311: o vínculo em lote recarrega a lista UMA vez após aplicar
    // (não é o refetch a cada clique do antigo select); drawer permanece aberto.
    expect(chamadasDoPainel(chamadas, "GET", "/gerenteagentes/funcionalidades")).toHaveLength(2)
    expect(screen.getByTestId("funcionalidades-panel")).toBeInTheDocument()
  })

  it("play/pause do bloco chama a rota correta, recarrega a lista e re-sincroniza o mapa", async () => {
    const chamadas: Chamada[] = []
    globalThis.__bundleMapa = bundleFalso({
      tarefas: [tarefaFactory({ id: 101, titulo: "Tarefa A", status: "running", funcionalidadeId: 5 })],
      funcionalidades: [funcionalidadeFactory({
        id: 5,
        nome: "Bloco A",
        tarefas_vinculadas: [{ id: 101, titulo: "Tarefa A", pausada: false }],
      })],
      chamadas,
    })
    renderScreen()

    await abrirDrawer()

    // Há tarefa não pausada no bloco → botão mostra PAUSE.
    const botao = await screen.findByTestId("funcionalidade-play-pause")
    expect(botao).toBeEnabled()
    expect(botao).toHaveAttribute("aria-label", expect.stringContaining("Pausar"))
    fireEvent.click(botao)

    // POST .../pause no mock…
    await waitFor(() => expect(chamadas).toContainEqual(expect.objectContaining({
      method: "POST",
      path: "/gerenteagentes/funcionalidades/5/pause",
    })))
    // …re-sincronização do painel: novo GET da lista de funcionalidades.
    await waitFor(() => expect(chamadasDoPainel(chamadas, "GET", "/gerenteagentes/funcionalidades")).toHaveLength(2))
    // …e do mapa: onTasksChanged reexecuta o loadTasks (novo GET de tarefas).
    await waitFor(() => expect(chamadasDoPainel(chamadas, "GET", "/gerenteagentes/tarefas-com-status")).toHaveLength(2))
    // Drawer permanece aberto e o painel intacto.
    expect(screen.getByTestId("funcionalidades-panel")).toBeInTheDocument()
  })
})
