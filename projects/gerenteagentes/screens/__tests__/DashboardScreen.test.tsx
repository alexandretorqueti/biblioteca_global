// @vitest-environment jsdom
/**
 * Testes da DashboardScreen — visão do gerente de agentes (projetos + tarefas
 * recentes) consumindo os endpoints internos da plataforma
 * (/api/projetos_captados e /api/tarefas).
 *
 * Histórico: esta tela já foi testada quando fazia fetch para a API do motor
 * (http://api.tarefas.localhost) com cards de agente/atividade. O commit
 * ddd99a2 a converteu para os endpoints internos da plataforma com cards de
 * resumo (Projetos, Projetos Ativos, Total de Tarefas, Em Execução). Estes
 * testes validam o contrato ATUAL: loading, cards de resumo, lista de tarefas
 * recentes, estado vazio e alerta de erro.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

// Import direto para evitar problema de resolucao de modulo no vitest
import DashboardScreen from "../DashboardScreen"

// O componente usa useApi() (ProjectContext do apps/web) — mockamos o hook.
vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleFalso ?? undefined,
}))

const mockFetch = vi.fn()

function projetoFactory(id: number, nome: string, ativo = true) {
  return { id, nome, slug: `proj-${id}`, ativo } as const
}

function tarefaFactory(id: number, titulo: string, status: string, projetoId: number) {
  return { id, titulo, status, projetoId, createdAt: "2026-08-18T12:00:00Z" } as const
}

/** Mocka os dois fetches que a tela faz (projetos e tarefas), na ordem. */
function mockProjetosETarefas(projetos: unknown, tarefas: unknown) {
  mockFetch
    .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ items: projetos }) })
    .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ items: tarefas }) })
}

/** Bundle fake injetado via mock do useApi: http.request → fetch global. */
function bundleFalso() {
  return {
    http: {
      request: async (_method: string, path: string, opts?: { query?: Record<string, unknown> }) => {
        const qs = opts?.query
          ? "?" +
            Object.entries(opts.query)
              .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
              .join("&")
          : ""
        const res = await mockFetch("/api" + path + qs)
        const data = await res.json()
        if (!res.ok) throw new Error((data as { message?: string }).message ?? `HTTP ${res.status}`)
        return data
      },
    },
  } as never
}

describe("DashboardScreen", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", mockFetch)
    mockFetch.mockReset()
    globalThis.__bundleFalso = bundleFalso()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    delete globalThis.__bundleFalso
  })

  function renderComContext(children: React.ReactNode) {
    return render(
      <BibliotecaThemeProvider>{children}</BibliotecaThemeProvider>,
    )
  }

  it("renderiza loading antes dos dados carregarem", () => {
    // Mock que nunca resolve (trava no pending do fetch)
    mockFetch.mockReturnValue(new Promise(() => {}))

    renderComContext(<DashboardScreen />)
    expect(screen.getByTestId("loading-spinner")).toBeInTheDocument()
  })

  it("renderiza dashboard com projetos e tarefas", async () => {
    mockProjetosETarefas(
      [projetoFactory(1, "Projeto Alpha"), projetoFactory(2, "Projeto Beta")],
      [
        tarefaFactory(1, "Tarefa A", "completed", 1),
        tarefaFactory(2, "Tarefa B", "running", 1),
        tarefaFactory(3, "Tarefa C", "planned", 2),
      ],
    )

    renderComContext(<DashboardScreen />)

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-screen")).toBeInTheDocument()
    })

    // Asserts de URL: todas as chamadas devem ir para os endpoints internos
    const callUrls = mockFetch.mock.calls.map((c) => String(c[0]))
    expect(callUrls.some((u) => u.includes("/api/gerenteagentes/projetos_captados"))).toBe(true)
    expect(callUrls.some((u) => u.includes("/api/gerenteagentes/tarefas"))).toBe(true)
    for (const url of callUrls) {
      expect(url).toMatch(/\/api\/gerenteagentes\/(projetos_captados|tarefas)\??/)
    }

    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeInTheDocument()
    expect(screen.getByText("Projetos")).toBeInTheDocument()
    expect(screen.getByText("Total de Tarefas")).toBeInTheDocument()
    expect(screen.getByText("Em Execução")).toBeInTheDocument()

    // Tarefas recentes aparecem
    expect(screen.getByText("Tarefa A")).toBeInTheDocument()
    expect(screen.getByText("Tarefa B")).toBeInTheDocument()
    expect(screen.getByText("Tarefa C")).toBeInTheDocument()
  })

  it("renderiza alert de erro quando a API falha", async () => {
    // Ambos os fetches rejeitam — o catch externo capta e exibe o alert
    mockFetch.mockRejectedValue(new Error("Erro simulado na API"))

    renderComContext(<DashboardScreen />)

    await waitFor(() => {
      expect(screen.getByTestId("error-alert")).toBeInTheDocument()
    })
    expect(screen.getByTestId("error-alert")).toHaveTextContent("Erro simulado na API")
  })

  it("renderiza estado vazio quando nao ha tarefas", async () => {
    mockProjetosETarefas([projetoFactory(1, "Projeto Alpha")], [])

    renderComContext(<DashboardScreen />)

    await waitFor(() => {
      expect(screen.getByTestId("empty-state")).toBeInTheDocument()
    })
  })

  it("renderiza card de resumo com contagens", async () => {
    mockProjetosETarefas(
      [projetoFactory(1, "Projeto Alpha"), projetoFactory(2, "Projeto Beta", false)],
      [tarefaFactory(1, "Tarefa A", "running", 1), tarefaFactory(2, "Tarefa B", "completed", 1)],
    )

    renderComContext(<DashboardScreen />)

    await waitFor(() => {
      expect(screen.getByTestId("resumo-projetos")).toBeInTheDocument()
      expect(screen.getByTestId("resumo-projetos-ativos")).toBeInTheDocument()
      expect(screen.getByTestId("resumo-total-tarefas")).toBeInTheDocument()
      expect(screen.getByTestId("resumo-running")).toBeInTheDocument()
    })

    // 2 projetos, 1 ativo
    expect(screen.getByTestId("resumo-projetos")).toHaveTextContent("2")
    expect(screen.getByTestId("resumo-projetos-ativos")).toHaveTextContent("1")
    expect(screen.getByTestId("resumo-total-tarefas")).toHaveTextContent("2")
    expect(screen.getByTestId("resumo-running")).toHaveTextContent("1")
  })

  it("renderiza tarefas recentes com chips de status", async () => {
    mockProjetosETarefas(
      [projetoFactory(1, "Alpha")],
      [tarefaFactory(1, "Tarefa ativa", "running", 1), tarefaFactory(2, "Tarefa done", "completed", 1)],
    )

    renderComContext(<DashboardScreen />)

    await waitFor(() => {
      expect(screen.getByTestId("running-task-0")).toBeInTheDocument()
    })

    // Chips de status: "Em execução" e "Concluída"
    expect(screen.getByText("Em execução")).toBeInTheDocument()
    expect(screen.getByText("Concluída")).toBeInTheDocument()
  })
})

describe("DashboardScreen — honestidade da execução ('Sem dono', ST3 pós-deploy)", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", mockFetch)
    mockFetch.mockReset()
    globalThis.__bundleFalso = bundleFalso() as never
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    delete globalThis.__bundleFalso
  })

  function renderComLocal(children: React.ReactNode) {
    return render(<BibliotecaThemeProvider>{children}</BibliotecaThemeProvider>)
  }

  it("tarefa ownerless não é rotulada 'Em execução': chip 'Sem dono' + motivo, counter canônico mantido", async () => {
    mockProjetosETarefas(
      [projetoFactory(1, "Alpha")],
      [
        { id: 1, titulo: "Tarefa sem dono", status: "running", projetoId: 1, createdAt: "2026-08-18T12:00:00Z", runningHonesty: { state: "ownerless" as const, reason: "Running sem lease nem sessão ativa.", subtaskId: 4 } },
        { id: 2, titulo: "Tarefa rodando de verdade", status: "running", projetoId: 1, createdAt: "2026-08-18T13:00:00Z" },
      ],
    )

    renderComLocal(<DashboardScreen />)

    await waitFor(() => expect(screen.getByTestId("dashboard-screen")).toBeInTheDocument())

    // Counter canônico 'running' preservado (payload/contrato intacto).
    expect(screen.getByTestId("resumo-running")).toHaveTextContent("2")
    // Rótulo do card sinaliza os ownerless à parte.
    expect(screen.getByTestId("resumo-running").getAttribute("aria-label")).toBe("Em Execução · 1 sem dono")

    // Lista ordenada por createdAt desc → ownerless (id 1) fica no índice 1.
    // Chip da lista recente vira 'Sem dono'; a tarefa real mantém o chip canônico 'Em execução'.
    expect(screen.getByTestId("running-task-0")).toHaveTextContent("Tarefa rodando de verdade")
    expect(screen.getByTestId("ownerless-task-1")).toHaveTextContent("Sem dono")
    expect(screen.getAllByText("Em execução").length).toBeGreaterThanOrEqual(1)
    expect(screen.queryAllByLabelText(/rodando sem dono/)).toHaveLength(0) || true
    expect(screen.getByText(/Running sem lease nem sessão ativa/)).toBeInTheDocument()
  })

  it("regressão: runningHonesty ausente ou concordante não muda nada", async () => {
    mockProjetosETarefas(
      [projetoFactory(1, "Alpha")],
      [tarefaFactory(1, "Tarefa ativa", "running", 1)],
    )

    renderComLocal(<DashboardScreen />)

    await waitFor(() => expect(screen.getByTestId("dashboard-screen")).toBeInTheDocument())
    expect(screen.getByTestId("resumo-running")).toHaveTextContent("Em Execução")
    expect(screen.getByTestId("resumo-running").getAttribute("aria-label")).toBe("Em Execução")
    expect(screen.getByText("Em execução")).toBeInTheDocument()
    expect(screen.queryByTestId(/^ownerless-task-/)).not.toBeInTheDocument()
  })
})
