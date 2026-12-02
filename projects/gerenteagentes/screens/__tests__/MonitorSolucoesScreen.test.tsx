// @vitest-environment jsdom
/**
 * Testes da MonitorSolucoesScreen (task-p2-1180, subtarefa 6):
 * - lista o catálogo via GET /gerenteagentes/motor-v3/solucoes com as colunas do contrato
 * - envia filtros (q/agent/model/de/ate) aplicados na query e volta para a página 1
 * - paginação server-side (page/pageSize)
 * - detalhe via GET /solucoes/:id com cause/correction completos
 * - linha sem applications exibe "--" sem crashar
 * - links de aplicação disparam bg:navigate para o Mapa de agentes (OperationMapScreen)
 */
import { describe, expect, it, beforeEach, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import MonitorSolucoesScreen from "../MonitorSolucoesScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleFalso ?? undefined,
}))

declare global {
  var __bundleFalso: unknown
}

type Chamada = { method: string; path: string; opts?: { query?: Record<string, unknown> } }

const linhaComApplications = {
  id: 7,
  error_signature: "d41d8cd98f00b204e9800998ecf8427e",
  error_summary: "Git falha ao fazer push no worktree",
  solution_summary: "Reexecutar push com GIT_SSH_COMMAND correto",
  cause_detail: "A chave SSH não estava montada no container da API.",
  correction_detail: "Montar a chave read-only e exportar GIT_SSH_COMMAND no compose.",
  category: "git",
  resolved_by_agent: "programador-senior",
  resolved_by_model: "openai/gpt-5.6-sol",
  source_task_id: "1180",
  source_subtask_id: "1729",
  resolved_count: 3,
  first_seen_at: "2026-12-01T10:00:00.000Z",
  last_resolved_at: "2026-12-02T18:00:00.000Z",
}

const linhaSemApplications = {
  id: 8,
  error_signature: "098f6bcd4621d373cade4e832627b4f6",
  error_summary: "Timeout ao reenfileirar mensagem",
  solution_summary: "Aumentar prefetch e re-tentar via reconciler",
  category: "queue",
  resolved_by_agent: "monitor",
  resolved_by_model: "alibaba/qwen3.8-flash",
  source_task_id: null,
  source_subtask_id: null,
  resolved_count: 1,
  first_seen_at: "2026-11-30T09:00:00.000Z",
  last_resolved_at: null,
}

const applicationsSete = [
  {
    id: 91,
    solution_id: 7,
    task_id: "1164",
    subtask_id: 1702,
    used_existing: 1,
    agent_name: "monitor",
    model: "openai/gpt-5.6-sol",
    applied_at: "2026-12-02T18:00:00.000Z",
    note: "reaproveitou solução catalogada",
  },
]

let chamadas: Chamada[] = []
let totalSimulado = 2

function bundleFalso() {
  return {
    http: {
      request: (method: string, path: string, opts?: { query?: Record<string, unknown> }) => {
        chamadas.push({ method, path, opts })
        if (method === "GET" && path === "/gerenteagentes/motor-v3/solucoes") {
          return Promise.resolve({
            items: [linhaComApplications, linhaSemApplications].slice(0, totalSimulado),
            total: totalSimulado,
            page: Number(opts?.query?.page ?? 1),
            pageSize: Number(opts?.query?.pageSize ?? 20),
          })
        }
        if (method === "GET" && path === "/gerenteagentes/motor-v3/solucoes/7") {
          return Promise.resolve({ item: linhaComApplications, applications: applicationsSete })
        }
        if (method === "GET" && path === "/gerenteagentes/motor-v3/solucoes/8") {
          return Promise.resolve({ item: { ...linhaSemApplications, cause_detail: null, correction_detail: null }, applications: [] })
        }
        return Promise.resolve({})
      },
    },
  } as never
}

function ultimaQueryListagem(): Record<string, unknown> {
  const chamada = [...chamadas].reverse().find(item => item.path === "/gerenteagentes/motor-v3/solucoes")
  return chamada?.opts?.query ?? {}
}

beforeEach(() => {
  chamadas = []
  totalSimulado = 2
  globalThis.__bundleFalso = bundleFalso()
})

describe("MonitorSolucoesScreen", () => {
  it("renders o catálogo com as colunas do contrato e '--' na origem ausente", async () => {
    render(<MonitorSolucoesScreen />)

    const linha7 = await screen.findByTestId("ms-linha-7")
    expect(linha7).toHaveTextContent("Git falha ao fazer push no worktree")
    expect(linha7).toHaveTextContent("Reexecutar push com GIT_SSH_COMMAND correto")
    expect(linha7).toHaveTextContent("programador-senior")
    expect(linha7).toHaveTextContent("openai/gpt-5.6-sol")
    expect(linha7).toHaveTextContent("02/12/2026") // última solução (UTC)
    expect(linha7).toHaveTextContent("Tarefa 1180")

    const linha8 = await screen.findByTestId("ms-linha-8")
    expect(linha8).toHaveTextContent("Timeout ao reenfileirar mensagem")
    // origem e última solução ausentes exibem "--" sem crash
    expect(within(linha8).getAllByText("--").length).toBeGreaterThanOrEqual(1)

    expect(chamadas.some(c => c.method === "GET" && c.path === "/gerenteagentes/motor-v3/solucoes")).toBe(true)
  })

  it("envia os filtros aplicados na query da listagem e volta para a página 1", async () => {
    const user = userEvent.setup()
    render(<MonitorSolucoesScreen />)
    await screen.findByTestId("ms-linha-7")

    await user.type(screen.getByTestId("ms-filtro-q").querySelector("input")!, "git")
    await user.type(screen.getByTestId("ms-filtro-agent").querySelector("input")!, "monitor")
    await user.type(screen.getByTestId("ms-filtro-model").querySelector("input")!, "qwen")
    fireEvent.change(screen.getByTestId("ms-filtro-de").querySelector("input")!, { target: { value: "2026-12-01" } })
    fireEvent.change(screen.getByTestId("ms-filtro-ate").querySelector("input")!, { target: { value: "2026-12-02" } })
    await user.click(screen.getByTestId("ms-aplicar"))

    await waitFor(() => {
      const query = ultimaQueryListagem()
      expect(query).toMatchObject({ q: "git", agent: "monitor", model: "qwen", de: "2026-12-01", ate: "2026-12-02", page: 1 })
    })
  })

  it("pagina via server-side (page da TablePagination)", async () => {
    const user = userEvent.setup()
    totalSimulado = 25
    render(<MonitorSolucoesScreen />)
    await screen.findByTestId("ms-linha-7")

    await user.click(screen.getByLabelText("Próxima página"))

    await waitFor(() => {
      expect(ultimaQueryListagem()).toMatchObject({ page: 2, pageSize: 20 })
    })
  })

  it("abre o detalhe com cause/correction completos e '--' quando não há applications", async () => {
    const user = userEvent.setup()
    render(<MonitorSolucoesScreen />)
    await screen.findByTestId("ms-linha-8")

    await user.click(screen.getByTestId("ms-linha-8"))

    const detalhe = await screen.findByTestId("ms-detalhe")
    await waitFor(() => {
      expect(chamadas.some(c => c.path === "/gerenteagentes/motor-v3/solucoes/8")).toBe(true)
    })
    expect(detalhe).toHaveTextContent("Timeout ao reenfileirar mensagem")
    // causa/correção nulas e histórico vazio exibem "--" sem crash
    expect(within(detalhe).getAllByText("--").length).toBeGreaterThanOrEqual(2)
    expect(within(detalhe).getByTestId("ms-aplicacoes-vazio")).toHaveTextContent("--")
  })

  it("exibe o histórico de aplicações e o link abre a tarefa no Mapa de agentes", async () => {
    const user = userEvent.setup()
    const oyente = vi.fn()
    window.addEventListener("bg:navigate", oyente)

    render(<MonitorSolucoesScreen />)
    await screen.findByTestId("ms-linha-7")

    await user.click(screen.getByTestId("ms-linha-7"))

    const detalhe = await screen.findByTestId("ms-detalhe")
    expect(detalhe).toHaveTextContent("A chave SSH não estava montada no container da API.")
    expect(detalhe).toHaveTextContent("Montar a chave read-only e exportar GIT_SSH_COMMAND no compose.")
    expect(detalhe).toHaveTextContent("reaproveitada")

    await user.click(screen.getByTestId("ms-aplicacao-tarefa-1164"))
    expect(oyente).toHaveBeenCalledTimes(1)
    const evento = oyente.mock.calls[0][0] as CustomEvent<{ path: string; tarefaId: string }>
    expect(evento.detail).toEqual({ path: "mapa-agentes", tarefaId: "1164" })

    window.removeEventListener("bg:navigate", oyente)
  })
})
