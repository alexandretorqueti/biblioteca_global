// @vitest-environment jsdom
/**
 * Testes da VerificacoesPosDeployScreen (tela-verificacoes-posdeploy-20261215, subtarefa 2199):
 * - lista as verificações via GET /gerenteagentes/motor-v3/verificacoes-pos-deploy com as colunas do contrato
 * - envia filtros (status/tarefa/de/ate) aplicados na query e volta para a página 1
 * - paginação server-side (page/pageSize)
 * - detalhe via GET /verificacoes-pos-deploy/:id com o veredito completo
 * - REGRESSÃO do incidente 2026-12-15 (casos 431/443/454): verificação com raw
 *   rasgado (VEREDITO partido por newline, parseable=false) exibe o badge
 *   'não parseável' e o raw INTEGRAL visível no <pre> (quebras preservadas)
 * - chips coloridos por status; link do Console condicional (null → '--')
 * - link da tarefa dispara bg:navigate para o Mapa de agentes
 * - linha sem verdict (shape MANUAL) e JSON inválido (verdictParseError) não crasham
 */
import { describe, expect, it, beforeEach, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import VerificacoesPosDeployScreen from "../VerificacoesPosDeployScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleFalso ?? undefined,
}))

declare global {
  var __bundleFalso: unknown
}

type Chamada = { method: string; path: string; opts?: { query?: Record<string, unknown> } }

const tarefaMapa = { id: 1290, external_id: "task-p2-1290", titulo: "Cockpit HTML Mapa de Agentes 2" }

const verificacaoConsistente = {
  id: 430,
  batch_id: "batch-20261215-a",
  status: "consistent",
  retry_count: 0,
  created_at: "2026-12-15T12:00:00.000Z",
  updated_at: "2026-12-15T12:05:00.000Z",
  batch_status: "succeeded",
  batch_started_at: "2026-12-15T11:55:00.000Z",
  batch_finished_at: "2026-12-15T11:58:00.000Z",
  base_branch: "base-desenvolvimento",
  expected_commit: "eccf28c8",
  tarefas: [tarefaMapa],
}

// REGRESSÃO caso 431: raw rasgado pelo bug do join("\n") do Console — a palavra
// VEREDITO foi partido por fragmentos de streaming → parseable=false no JSON.
const rawRasgado = "O deploy foi concluído com sucesso.\nVER\nEDITO: INCONCLUSIVO\nNenhuma incongruência encontrada."
const verificacaoRasgada = {
  id: 431,
  batch_id: "batch-20261215-a",
  status: "inconclusive",
  retry_count: 1,
  created_at: "2026-12-15T12:30:00.000Z",
  updated_at: "2026-12-15T12:40:00.000Z",
  batch_status: "succeeded",
  batch_started_at: "2026-12-15T11:55:00.000Z",
  batch_finished_at: "2026-12-15T11:58:00.000Z",
  base_branch: "base-desenvolvimento",
  expected_commit: "eccf28c8",
  tarefas: [tarefaMapa],
}

const detalheRasgado = {
  ...verificacaoRasgada,
  verdict: {
    status: "INCONCLUSIVO",
    findings: [],
    raw: rawRasgado,
    parseable: false,
  },
  verdictParseError: false,
  manual: false,
  consoleSession: null,
  mission: null,
}

const detalheConsistente = {
  ...verificacaoConsistente,
  verdict: {
    status: "CONSISTENTE",
    findings: [
      { taskId: "1290", severity: "high", description: "Porta 3003 ocupada após deploy", evidence: "lsof -i :3003" },
      { taskId: "1288", severity: "low", description: "Log de boot duplicado", evidence: "journalctl -u api" },
    ],
    raw: "VEREDITO: CONSISTENTE\nDeploy íntegro.",
    parseable: true,
  },
  verdictParseError: false,
  manual: false,
  consoleSession: null,
  mission: null,
}

// Shape MANUAL do PostDeployVerifier: {status:'MANUAL', manualVerificationRequired:true}.
const detalheManual = {
  ...verificacaoConsistente,
  id: 432,
  status: "pending",
  retry_count: 0,
  verdict: { status: "MANUAL", manualVerificationRequired: true },
  verdictParseError: false,
  manual: true,
  consoleSession: null,
  mission: null,
}

// JSON inválido no banco → rota tolerante: verdict=null + verdictParseError=true.
const detalheJsonInvalido = {
  ...verificacaoConsistente,
  id: 433,
  status: "failed",
  retry_count: 2,
  verdict: null,
  verdictParseError: true,
  manual: false,
  consoleSession: null,
  mission: null,
}

const DETALHES: Record<string, Record<string, unknown>> = {
  "430": detalheConsistente,
  "431": detalheRasgado,
  "432": detalheManual,
  "433": detalheJsonInvalido,
}

const linhasLista = [verificacaoRasgada, verificacaoConsistente]

let chamadas: Chamada[] = []
let totalSimulado = 2

/** Itens extras da lista em testes específicos (manual/JSON inválido). */
let listaExtra: Record<string, unknown>[] = []

function bundleFalso() {
  return {
    http: {
      request: (method: string, path: string, opts?: { query?: Record<string, unknown> }) => {
        chamadas.push({ method, path, opts })
        if (method === "GET" && path === "/gerenteagentes/motor-v3/verificacoes-pos-deploy") {
          return Promise.resolve({
            items: [...listaExtra, ...linhasLista].slice(0, totalSimulado),
            total: totalSimulado,
            page: Number(opts?.query?.page ?? 1),
            pageSize: Number(opts?.query?.pageSize ?? 20),
          })
        }
        const detalhe = Object.entries(DETALHES).find(([id]) => path === `/gerenteagentes/motor-v3/verificacoes-pos-deploy/${id}`)
        if (detalhe) return Promise.resolve(detalhe[1])
        return Promise.resolve({})
      },
    },
  } as never
}

function ultimaQueryListagem(): Record<string, unknown> {
  const chamada = [...chamadas].reverse().find(item => item.path === "/gerenteagentes/motor-v3/verificacoes-pos-deploy")
  return chamada?.opts?.query ?? {}
}

beforeEach(() => {
  chamadas = []
  totalSimulado = 2
  listaExtra = []
  globalThis.__bundleFalso = bundleFalso()
})

describe("VerificacoesPosDeployScreen", () => {
  it("renders a lista com as colunas do contrato (id, tarefa, lote, status, retries, datas)", async () => {
    render(<VerificacoesPosDeployScreen />)

    const linha431 = await screen.findByTestId("vpd-linha-431")
    expect(linha431).toHaveTextContent("batch-20261215-a")
    expect(linha431).toHaveTextContent("15/12/2026")
    expect(linha431).toHaveTextContent("task-p2-1290")

    const linha430 = await screen.findByTestId("vpd-linha-430")
    expect(linha430).toHaveTextContent("Cockpit HTML Mapa de Agentes 2")

    // chips coloridos por status
    expect(screen.getByTestId("vpd-status-inconclusive")).toBeInTheDocument()
    expect(screen.getByTestId("vpd-status-consistent")).toBeInTheDocument()

    expect(chamadas.some(c => c.method === "GET" && c.path === "/gerenteagentes/motor-v3/verificacoes-pos-deploy")).toBe(true)
  })

  it("envia os filtros aplicados na query da listagem e volta para a página 1", async () => {
    const user = userEvent.setup()
    render(<VerificacoesPosDeployScreen />)
    await screen.findByTestId("vpd-linha-431")

    await user.click(screen.getByRole("combobox", { name: /status/i }))
    const option = await screen.findByRole("option", { name: "Inconclusivo" })
    await user.click(option)
    await user.type(screen.getByTestId("vpd-filtro-tarefa").querySelector("input")!, "task-p2-1290")
    fireEvent.change(screen.getByTestId("vpd-filtro-de").querySelector("input")!, { target: { value: "2026-12-15" } })
    fireEvent.change(screen.getByTestId("vpd-filtro-ate").querySelector("input")!, { target: { value: "2026-12-15" } })
    await user.click(screen.getByTestId("vpd-aplicar"))

    await waitFor(() => {
      const query = ultimaQueryListagem()
      expect(query).toMatchObject({ status: "inconclusive", tarefa: "task-p2-1290", de: "2026-12-15", ate: "2026-12-15", page: 1 })
    })
  })

  it("pagina via server-side (page da TablePagination)", async () => {
    const user = userEvent.setup()
    totalSimulado = 25
    render(<VerificacoesPosDeployScreen />)
    await screen.findByTestId("vpd-linha-431")

    await user.click(screen.getByLabelText("Próxima página"))

    await waitFor(() => {
      expect(ultimaQueryListagem()).toMatchObject({ page: 2, pageSize: 20 })
    })
  })

  it("abre o detalhe com o veredito completo e findings", async () => {
    const user = userEvent.setup()
    render(<VerificacoesPosDeployScreen />)
    await screen.findByTestId("vpd-linha-430")

    await user.click(screen.getByTestId("vpd-linha-430"))

    const detalhe = await screen.findByTestId("vpd-detalhe")
    await waitFor(() => {
      expect(chamadas.some(c => c.path === "/gerenteagentes/motor-v3/verificacoes-pos-deploy/430")).toBe(true)
    })
    expect(detalhe).toHaveTextContent("Consistente")
    expect(within(detalhe).getByTestId("vpd-raw")).toHaveTextContent("VEREDITO: CONSISTENTE")
    // findings: taskId, severidade, descrição e evidência
    const findings = within(detalhe).getByTestId("vpd-findings")
    expect(within(findings).getByText("Porta 3003 ocupada após deploy")).toBeInTheDocument()
    expect(within(findings).getByText("lsof -i :3003")).toBeInTheDocument()
    expect(within(findings).getByText("alta")).toBeInTheDocument()
  })

  it("REGRESSÃO 431/443/454: raw rasgado exibe badge 'não parseável' e raw integral com quebras", async () => {
    const user = userEvent.setup()
    render(<VerificacoesPosDeployScreen />)
    await screen.findByTestId("vpd-linha-431")

    await user.click(screen.getByTestId("vpd-linha-431"))

    const detalhe = await screen.findByTestId("vpd-detalhe")
    await waitFor(() => {
      expect(chamadas.some(c => c.path === "/gerenteagentes/motor-v3/verificacoes-pos-deploy/431")).toBe(true)
    })

    // badge de parseabilidade
    expect(within(detalhe).getByTestId("vpd-badge-nao-parseavel")).toBeInTheDocument()
    expect(within(detalhe).getByTestId("vpd-badge-nao-parseavel")).toHaveTextContent("não parseável")

    // raw INTEGRAL visível, sem reconstrução nem truncamento
    const pre = within(detalhe).getByTestId("vpd-raw")
    expect(pre.tagName).toBe("PRE")
    // toHaveTextContent normaliza espaços; a quebra literal é verificada via textContent
    expect(pre.textContent).toBe(rawRasgado)
    expect(pre).toHaveStyle({ whiteSpace: "pre-wrap" })
    // quebras de linha preservadas no texto renderizado
    expect(pre.textContent).toContain("VER\nEDITO: INCONCLUSIVO")
  })

  it("linha sem verdict (shape MANUAL) não crasha e exibe mensagem sem raw", async () => {
    const user = userEvent.setup()
    // adiciona a linha manual à lista para clicar nela
    listaExtra.push(detalheManual as never)
    render(<VerificacoesPosDeployScreen />)
    const linha432 = await screen.findByTestId("vpd-linha-432")
    await user.click(linha432)

    const detalhe = await screen.findByTestId("vpd-detalhe")
    expect(within(detalhe).getByTestId("vpd-chip-manual")).toBeInTheDocument()
    expect(within(detalhe).queryByTestId("vpd-raw")).not.toBeInTheDocument()
    expect(within(detalhe).queryByTestId("vpd-badge-nao-parseavel")).not.toBeInTheDocument()
  })

  it("JSON inválido (verdictParseError) exibe alerta sem crashar", async () => {
    const user = userEvent.setup()
    listaExtra.push(detalheJsonInvalido as never)
    render(<VerificacoesPosDeployScreen />)
    const linha433 = await screen.findByTestId("vpd-linha-433")
    await user.click(linha433)

    const detalhe = await screen.findByTestId("vpd-detalhe")
    expect(within(detalhe).getByTestId("vpd-badge-nao-parseavel")).toBeInTheDocument()
    expect(within(detalhe).getByTestId("vpd-raw-invalido")).toBeInTheDocument()
  })

  it("link do Console condicional: null exibe '--'", async () => {
    const user = userEvent.setup()
    render(<VerificacoesPosDeployScreen />)
    await screen.findByTestId("vpd-linha-430")

    await user.click(screen.getByTestId("vpd-linha-430"))

    const detalhe = await screen.findByTestId("vpd-detalhe")
    expect(within(detalhe).getByTestId("vpd-console-session")).toHaveTextContent("--")
  })

  it("link da tarefa dispara bg:navigate para o Mapa de agentes", async () => {
    const user = userEvent.setup()
    const oyente = vi.fn()
    window.addEventListener("bg:navigate", oyente)

    render(<VerificacoesPosDeployScreen />)
    await screen.findByTestId("vpd-linha-430")

    await user.click(screen.getByTestId("vpd-linha-tarefa-430-1290"))
    expect(oyente).toHaveBeenCalledTimes(1)
    const evento = oyente.mock.calls[0][0] as CustomEvent<{ path: string; tarefaId: string }>
    expect(evento.detail).toEqual({ path: "mapa-agentes", tarefaId: "1290" })

    // no detalhe, o mesmo padrão vale para a seção de tarefas do lote
    await user.click(screen.getByTestId("vpd-linha-430"))
    const detalhe = await screen.findByTestId("vpd-detalhe")
    await user.click(within(detalhe).getByTestId("vpd-detalhe-tarefa-1290"))
    expect(oyente).toHaveBeenCalledTimes(2)

    window.removeEventListener("bg:navigate", oyente)
  })

  it("exibe erro quando a listagem falha", async () => {
    globalThis.__bundleFalso = {
      http: {
        request: () => Promise.reject(new Error("MySQL indisponível")),
      },
    } as never

    render(<VerificacoesPosDeployScreen />)
    const alerta = await screen.findByTestId("vpd-erro")
    expect(alerta).toHaveTextContent("MySQL indisponível")
  })
})
