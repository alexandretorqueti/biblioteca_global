// @vitest-environment jsdom
/**
 * Subtarefa 3 (task-p2-1371) — botão único contextual Iniciar/Pausar no
 * header do detalhe da tarefa.
 *
 * Cobre os critérios de aceite:
 * (a) exatamente UM botão de pausa no header — pausada só mostra "Iniciar",
 *     não pausada e pausável só mostra "Pausar" (nunca os dois, e o antigo
 *     "Retomar" desapareceu);
 * (b) clique troca o botão IMEDIATAMENTE (otimista), sem esperar a resposta
 *     do POST nem um evento WebSocket;
 * (c) erro do POST reverte o estado (rollback) e exibe a mensagem de erro;
 * (d) status terminal (não pausável nem retomável) → botão único desabilitado;
 * (e) o POST canônico continua sendo /tarefas/:id/pause e /tarefas/:id/start.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

const realtime = vi.hoisted(() => ({
  clients: [] as Array<{ key: string; onMessage?: (message: unknown) => void }>,
}))

vi.mock("@biblioteca-global/api-client", () => ({
  RealtimeClient: class {
    constructor(options: { channel?: string; taskId?: number; onMessage?: (message: unknown) => void }) {
      realtime.clients.push({ key: options.channel ?? `task:${options.taskId}`, onMessage: options.onMessage })
    }
    connect(): void { /* no-op */ }
    close(): void { /* no-op */ }
  },
}))

vi.mock("@mui/material", async () => {
  const actual = await vi.importActual("@mui/material")
  return { ...actual, useMediaQuery: () => true }
})

interface FakeTask { id: number; titulo: string; status: string; projetoId: number; pausada?: boolean | null; pausedAt?: string | null }

interface BundleOpts {
  /** Fabrica um erro para o POST de pausa/início (rollback). */
  failPause?: string
  /** POST resolve apenas quando `liberar` for chamado (prova do otimista). */
  hangPost?: boolean
  chamadas?: string[]
}

function bundleFalso(tarefas: FakeTask[], opts: BundleOpts = {}) {
  const chamadas = opts.chamadas ?? []
  let liberar: (() => void) | null = null
  const bundle = {
    chamadas,
    getAccessToken: () => "token-de-teste",
    /** Resolves the hanging POST (test hook). */
    liberarPost: async () => { liberar?.() },
    http: {
      request: async (method: string, path: string) => {
        chamadas.push(`${method} ${path}`)
        if (path === "/gerenteagentes/tarefas-com-status") return tarefas
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
        if (path === "/gerenteagentes/timezone") return { timezone: "UTC", persistido: false }
        if (path === "/gerenteagentes/operational-feed") return { items: [] }
        const detailMatch = path.match(/\/gerenteagentes\/tarefas\/(\d+)\/motor-detail/)
        if (detailMatch) {
          const task = tarefas.find(t => t.id === Number(detailMatch[1]))
          return {
            motorId: "m1",
            exists: true,
            task: { status: task?.status ?? "planned", title: task?.titulo ?? "Tarefa", descricao: "desc", ...(task?.pausada !== undefined ? { pausada: task.pausada } : {}), ...(task?.pausedAt !== undefined ? { pausedAt: task.pausedAt } : {}) },
            subtasks: [],
            events: [],
          }
        }
        const actionMatch = method === "POST" && path.match(/\/gerenteagentes\/tarefas\/(\d+)\/(start|pause)$/)
        if (actionMatch) {
          if (opts.hangPost) await new Promise<void>(resolve => { liberar = resolve })
          if (opts.failPause) throw new Error(opts.failPause)
          return { ok: true }
        }
        if (path.endsWith("/subtarefas") || path.endsWith("/chat") || path.endsWith("/operacoes") || path.endsWith("/solucoes")) return []
        return {}
      },
    },
  }
  globalThis.__bundleMapa = bundle
  return bundle
}

async function abrirDetalhe(id: number) {
  await waitFor(() => expect(screen.getByTestId(`operation-map-task-${id}`)).toBeInTheDocument())
  fireEvent.click(screen.getByTestId(`operation-map-task-${id}`))
  await screen.findByTestId("detail-content")
  return within(screen.getByTestId("detail-content"))
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  delete globalThis.__bundleMapa
  realtime.clients.length = 0
})

describe("Botão único Iniciar/Pausar — task-p2-1371/3", () => {
  it("(a) tarefa pausada mostra só Iniciar; tarefa em execução mostra só Pausar", async () => {
    bundleFalso([
      { id: 10, titulo: "Pausada", status: "paused", projetoId: 1 },
      { id: 20, titulo: "Rodando", status: "running", projetoId: 1 },
    ])
    render(
      <BibliotecaThemeProvider>
        <OperationMapScreen />
      </BibliotecaThemeProvider>,
    )

    const painelPausada = await abrirDetalhe(10)
    await waitFor(() => expect(painelPausada.getByTestId("header-btn-start")).toBeInTheDocument())
    expect(painelPausada.queryByTestId("header-btn-pause")).toBeNull()
    expect(painelPausada.queryByTestId("header-btn-resume")).toBeNull()

    const painelRodando = await abrirDetalhe(20)
    await waitFor(() => expect(painelRodando.getByTestId("header-btn-pause")).toBeInTheDocument())
    expect(painelRodando.queryByTestId("header-btn-start")).toBeNull()
    expect(painelRodando.queryByTestId("header-btn-resume")).toBeNull()
  })

  it("(b) clique em Pausar troca o botão na hora, com o POST ainda pendente, e chama a rota canônica", async () => {
    const bundle = bundleFalso([{ id: 20, titulo: "Rodando", status: "running", projetoId: 1 }], { hangPost: true })
    render(
      <BibliotecaThemeProvider>
        <OperationMapScreen />
      </BibliotecaThemeProvider>,
    )
    const painel = await abrirDetalhe(20)

    await waitFor(() => expect(painel.getByTestId("header-btn-pause")).toBeInTheDocument())
    fireEvent.click(painel.getByTestId("header-btn-pause"))

    // Otimista: inverte sem esperar resposta/WS.
    await waitFor(() => expect(painel.getByTestId("header-btn-start")).toBeInTheDocument())
    expect(painel.queryByTestId("header-btn-pause")).toBeNull()

    await bundle.liberarPost()
    expect(bundle.chamadas).toContain("POST /gerenteagentes/tarefas/20/pause")
  })

  it("(c) erro do POST reverte o botão e exibe a mensagem de erro", async () => {
    const bundle = bundleFalso([{ id: 20, titulo: "Rodando", status: "running", projetoId: 1 }], { failPause: "Motor indisponível ao pausar a tarefa" })
    render(
      <BibliotecaThemeProvider>
        <OperationMapScreen />
      </BibliotecaThemeProvider>,
    )
    const painel = await abrirDetalhe(20)

    await waitFor(() => expect(painel.getByTestId("header-btn-pause")).toBeInTheDocument())
    fireEvent.click(painel.getByTestId("header-btn-pause"))
    await waitFor(() => expect(painel.getByTestId("header-btn-start")).toBeInTheDocument())

    // POST rejeita → rollback.
    await waitFor(() => expect(painel.getByTestId("header-btn-pause")).toBeInTheDocument(), { timeout: 3000 })
    expect(painel.queryByTestId("header-btn-start")).toBeNull()
    await waitFor(() => expect(screen.getByText(/Motor indisponível ao pausar a tarefa/)).toBeInTheDocument())
    expect(bundle.chamadas).toContain("POST /gerenteagentes/tarefas/20/pause")
  })

  it("(d) status terminal deixa o botão único desabilitado (não pausável nem retomável)", async () => {
    bundleFalso([{ id: 30, titulo: "Concluída", status: "completed", projetoId: 1 }])
    render(
      <BibliotecaThemeProvider>
        <OperationMapScreen />
      </BibliotecaThemeProvider>,
    )
    const painel = await abrirDetalhe(30)

    // completed → não pausada: mostra Pausar desabilitado; Iniciar não existe.
    await waitFor(() => expect(painel.getByTestId("header-btn-pause")).toBeInTheDocument())
    expect(painel.getByTestId("header-btn-pause")).toBeDisabled()
    expect(painel.queryByTestId("header-btn-start")).toBeNull()
  })

  it("(e) tarefa pausada em execução (paused_at set, status vivo) mantém Iniciar habilitado via POST start", async () => {
    const bundle = bundleFalso([{ id: 40, titulo: "Pausa efetiva", status: "running", projetoId: 1, pausada: true, pausedAt: "2026-12-26T12:00:00Z" }])
    render(
      <BibliotecaThemeProvider>
        <OperationMapScreen />
      </BibliotecaThemeProvider>,
    )
    const painel = await abrirDetalhe(40)

    await waitFor(() => expect(painel.getByTestId("header-btn-start")).toBeInTheDocument())
    expect(painel.getByTestId("header-btn-start")).toBeEnabled()
    expect(painel.queryByTestId("header-btn-pause")).toBeNull()

    fireEvent.click(painel.getByTestId("header-btn-start"))
    await waitFor(() => expect(painel.getByTestId("header-btn-pause")).toBeInTheDocument())
    expect(bundle.chamadas).toContain("POST /gerenteagentes/tarefas/40/start")
  })
})
