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
 * - refazer humano (refazer-verificacao-posdeploy-1, subtarefa 2384): botão
 *   'Refazer' em linhas failed/inconclusive; POST .../:id/refazer; recarga + snackbar em
 *   sucesso; 409/404/rede com mensagem amigável sem crash
 */
import { describe, expect, it, beforeEach, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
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

/** Resposta do POST .../:id/refazer, configurável por teste (default: 201). */
let refazerResponder: (id: string) => Promise<unknown> = (id) =>
  Promise.resolve({ id: Number(id), status: "pending", retry_count: 0 })

function bundleFalso() {
  return {
    http: {
      request: (method: string, path: string, opts?: { query?: Record<string, unknown> }) => {
        chamadas.push({ method, path, opts })
        const refazer = path.match(/^\/gerenteagentes\/motor-v3\/verificacoes-pos-deploy\/(\d+)\/refazer$/)
        if (method === "POST" && refazer) return refazerResponder(refazer[1])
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
  refazerResponder = (id) => Promise.resolve({ id: Number(id), status: "pending", retry_count: 0 })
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

// ============================================================================
// Observabilidade do claim pós-deploy (tarefa posdeploy-claim-lease-resiliencia-1,
// subtarefa 5): badge 'sem sessão há > Xmin' + painel 'Retomada'.
// ============================================================================
const minutoMs = 60_000

function isoMinutosAtras(minutos: number): string {
  return new Date(Date.now() - minutos * minutoMs).toISOString()
}

function isoMinutosAFrente(minutos: number): string {
  return new Date(Date.now() + minutos * minutoMs).toISOString()
}

describe("VerificacoesPosDeployScreen — badge 'sem sessão' e painel Retomada", () => {
  it("badge só aparece para running + sessão ausente + idade > limite (três combinações)", async () => {
    // (A) running, sem sessão, updated_at vencido → badge
    const semSessaoVencida = {
      ...verificacaoConsistente,
      id: 440,
      status: "running",
      retry_count: 1,
      updated_at: isoMinutosAtras(10),
      monitor_session_key: null,
      session_key_expected: "analysis-monitor-x",
      claim_execution_id: "postdeploy-batch-20261215-a-1",
      intent_lease_expires_at: isoMinutosAtras(8),
      lease_expires_at: null,
      lease_active: 0,
    }
    // (B) running, COM sessão criada, updated_at vencido → sem badge
    const comSessao = {
      ...semSessaoVencida,
      id: 441,
      monitor_session_key: "analysis-monitor-real-441",
    }
    // (C) running, sem sessão, updated_at recente (dentro da janela) → sem badge
    const semSessaoRecente = {
      ...semSessaoVencida,
      id: 442,
      updated_at: isoMinutosAtras(0),
    }
    listaExtra = [semSessaoVencida, comSessao, semSessaoRecente]
    totalSimulado = 3

    render(<VerificacoesPosDeployScreen />)

    const linha440 = await screen.findByTestId("vpd-linha-440")
    expect(within(linha440).getByTestId("vpd-badge-sem-sessao")).toBeInTheDocument()
    expect(within(screen.getByTestId("vpd-linha-441")).queryByTestId("vpd-badge-sem-sessao")).toBeNull()
    expect(within(screen.getByTestId("vpd-linha-442")).queryByTestId("vpd-badge-sem-sessao")).toBeNull()
  })

  it("status não-running nunca ganha o badge, mesmo sem sessão e com updated_at antigo", async () => {
    const consistenteSemSessao = {
      ...verificacaoConsistente,
      id: 443,
      status: "consistent",
      updated_at: isoMinutosAtras(120),
      monitor_session_key: null,
    }
    listaExtra = [consistenteSemSessao]
    totalSimulado = 1

    render(<VerificacoesPosDeployScreen />)
    const linha = await screen.findByTestId("vpd-linha-443")
    expect(within(linha).queryByTestId("vpd-badge-sem-sessao")).toBeNull()
  })

  it("limite configurável: com limite maior a mesma linha não exibe o badge", async () => {
    const semSessaoVencida = {
      ...verificacaoConsistente,
      id: 447,
      status: "running",
      retry_count: 1,
      updated_at: isoMinutosAtras(10),
      monitor_session_key: null,
    }
    listaExtra = [semSessaoVencida]
    totalSimulado = 1

    render(<VerificacoesPosDeployScreen limiteSessaoAusenteMin={60} />)
    const linha = await screen.findByTestId("vpd-linha-447")
    expect(within(linha).queryByTestId("vpd-badge-sem-sessao")).toBeNull()
  })

  it("painel Retomada exibe finished_at, janela 48h (dentro), retry_count>0, lease viva e veredito", async () => {
    const detalheDentro = {
      ...detalheConsistente,
      id: 444,
      status: "running",
      retry_count: 1,
      updated_at: isoMinutosAtras(3),
      batch_finished_at: isoMinutosAtras(60),
      monitor_session_key: null,
      session_key_expected: "analysis-monitor-prevista-444",
      claim_execution_id: "postdeploy-batch-20261215-a-444",
      intent_lease_expires_at: isoMinutosAFrente(1),
      lease_expires_at: isoMinutosAFrente(1),
      lease_active: 1,
      verdict: { status: "INCONCLUSIVO", findings: [], raw: "VEREDITO: INCONCLUSIVO", parseable: true },
    }
    const linhaDetalhe = { ...detalheDentro, tarefas: [tarefaMapa] }
    delete (linhaDetalhe as Record<string, unknown>).verdict
    DETALHES["444"] = detalheDentro as unknown as Record<string, unknown>
    listaExtra = [linhaDetalhe]
    totalSimulado = 1

    const user = userEvent.setup()
    render(<VerificacoesPosDeployScreen />)
    await user.click(await screen.findByTestId("vpd-linha-444"))

    const retomada = await screen.findByTestId("vpd-retomada")
    expect(within(retomada).getByTestId("vpd-retomada-fim-lote")).toHaveTextContent(/Fim do lote \(finished_at\)/)
    expect(within(retomada).getByTestId("vpd-retomada-janela-48h")).toHaveTextContent("dentro")
    expect(within(retomada).getByTestId("vpd-retomada-fim-lote").textContent).not.toContain("--")
    expect(within(retomada).getByTestId("vpd-retomada-retry-count")).toHaveTextContent("sim")
    expect(within(retomada).getByTestId("vpd-retomada-lease")).toHaveTextContent("viva")
    expect(within(retomada).getByTestId("vpd-retomada-ultimo-veredito")).toHaveTextContent("INCONCLUSIVO")
    expect(within(retomada).getByTestId("vpd-retomada-execucao")).toHaveTextContent("postdeploy-batch-20261215-a-444")
    expect(within(retomada).getByTestId("vpd-retomada-sessao")).toHaveTextContent("analysis-monitor-prevista-444")
  })

  it("painel Retomada: lote fora da janela 48h, retry_count=0 e lease vencida", async () => {
    const detalheFora = {
      ...detalheConsistente,
      id: 445,
      status: "running",
      retry_count: 0,
      updated_at: isoMinutosAtras(300),
      batch_finished_at: isoMinutosAtras(72 * 60),
      monitor_session_key: "analysis-monitor-445",
      claim_execution_id: "postdeploy-batch-20261215-a-445",
      lease_expires_at: isoMinutosAtras(5),
      lease_active: 0,
    }
    DETALHES["445"] = detalheFora as unknown as Record<string, unknown>
    listaExtra = [detalheFora]
    totalSimulado = 1

    const user = userEvent.setup()
    render(<VerificacoesPosDeployScreen />)
    await user.click(await screen.findByTestId("vpd-linha-445"))

    const retomada = await screen.findByTestId("vpd-retomada")
    expect(within(retomada).getByTestId("vpd-retomada-janela-48h")).toHaveTextContent("fora")
    expect(within(retomada).getByTestId("vpd-retomada-retry-count")).toHaveTextContent("não")
    expect(within(retomada).getByTestId("vpd-retomada-lease")).toHaveTextContent("vencida desde")
    expect(within(retomada).getByTestId("vpd-retomada-ultimo-veredito")).toHaveTextContent("CONSISTENTE")
  })

  it("painel Retomada: registro sem lease e sem veredito exibe texto neutro (contrato antigo sem campos novos)", async () => {
    const detalheSemCamposNovos = {
      ...detalheManual,
      id: 446,
      batch_finished_at: null,
    }
    DETALHES["446"] = detalheSemCamposNovos as unknown as Record<string, unknown>
    listaExtra = [detalheSemCamposNovos]
    totalSimulado = 1

    const user = userEvent.setup()
    render(<VerificacoesPosDeployScreen />)
    await user.click(await screen.findByTestId("vpd-linha-446"))

    const retomada = await screen.findByTestId("vpd-retomada")
    expect(within(retomada).getByTestId("vpd-retomada-janela-48h")).toHaveTextContent("--")
    expect(within(retomada).getByTestId("vpd-retomada-lease")).toHaveTextContent("sem lease registrada")
    expect(within(retomada).getByTestId("vpd-retomada-ultimo-veredito")).toHaveTextContent("MANUAL")
  })
})

// ============================================================================
// Refazer humano (refazer-verificacao-posdeploy-1, subtarefa 2384; ampliação a
// 'inconclusive' na task-p2-1362): botão 'Refazer' em linhas status='failed' OU
// status='inconclusive'; POST .../:id/refazer (seq 1,
// subtarefa 2383); sucesso recarrega a lista (linha volta 'Pendente') +
// snackbar; 409/404/rede viram mensagem amigável sem quebrar a tela.
// ============================================================================
describe("VerificacoesPosDeployScreen — botão Refazer (subtarefa 2384)", () => {
  // factory por teste: o teste de sucesso muta o status da linha (failed→pending)
  const novaLinhaFalha = () => ({ ...verificacaoConsistente, id: 433, status: "failed", retry_count: 2 })

  it("botão 'Refazer' aparece em linhas com status='failed' ou 'inconclusive' (task-p2-1362)", async () => {
    const linhaFalha = novaLinhaFalha()
    listaExtra = [linhaFalha, { ...verificacaoConsistente, id: 432, status: "pending" }]
    totalSimulado = 4

    render(<VerificacoesPosDeployScreen />)
    await screen.findByTestId("vpd-linha-433")

    expect(screen.getByTestId("vpd-refazer-433")).toBeInTheDocument()
    // inconclusive (431): botão presente desde a task-p2-1362
    expect(screen.getByTestId("vpd-refazer-431")).toBeInTheDocument()
    // consistent (430) e pending (432): sem botão
    expect(screen.queryByTestId("vpd-refazer-430")).not.toBeInTheDocument()
    expect(screen.queryByTestId("vpd-refazer-432")).not.toBeInTheDocument()
  })

  it("clique no botão de linha inconclusive dispara o mesmo POST e recarrega (task-p2-1362)", async () => {
    const user = userEvent.setup()
    totalSimulado = 2
    refazerResponder = (id) => Promise.resolve({
      id: Number(id),
      batch_id: "batch-20261215-a",
      status: "pending",
      retry_count: 1,
    })

    render(<VerificacoesPosDeployScreen />)
    await user.click(await screen.findByTestId("vpd-refazer-431"))

    await waitFor(() => {
      expect(chamadas.some(c => c.method === "POST" && c.path === "/gerenteagentes/motor-v3/verificacoes-pos-deploy/431/refazer")).toBe(true)
    })
    expect(await screen.findByTestId("vpd-feedback-success")).toHaveTextContent("reenfileirada")
  })

  it("clique dispara POST correto, recarrega a lista (linha vira Pendente) e exibe snackbar de sucesso sem abrir o detalhe", async () => {
    const user = userEvent.setup()
    const linhaFalha = novaLinhaFalha()
    listaExtra = [linhaFalha]
    totalSimulado = 3
    refazerResponder = (id) => {
      // o backend transiciona failed→pending na mesma transação; a recarga
      // da lista deve refletir o novo estado
      linhaFalha.status = "pending"
      return Promise.resolve({ id: Number(id), batch_id: linhaFalha.batch_id, status: "pending", retry_count: 2 })
    }

    render(<VerificacoesPosDeployScreen />)
    const botao = await screen.findByTestId("vpd-refazer-433")
    await user.click(botao)

    await waitFor(() => {
      expect(chamadas.some(c => c.method === "POST" && c.path === "/gerenteagentes/motor-v3/verificacoes-pos-deploy/433/refazer")).toBe(true)
    })
    // sucesso: snackbar + lista recarregada com a linha como pendente
    expect(await screen.findByTestId("vpd-feedback-success")).toHaveTextContent("reenfileirada")
    await waitFor(() => {
      expect(within(screen.getByTestId("vpd-linha-433")).getByTestId("vpd-status-pending")).toBeInTheDocument()
    })
    const getsLista = chamadas.filter(c => c.method === "GET" && c.path === "/gerenteagentes/motor-v3/verificacoes-pos-deploy")
    expect(getsLista.length).toBeGreaterThanOrEqual(2)
    // stopPropagation: clicar no botão NÃO abre o detalhe da linha
    expect(screen.queryByTestId("vpd-detalhe")).not.toBeInTheDocument()
    // botão some quando a linha deixa de estar failed
    expect(screen.queryByTestId("vpd-refazer-433")).not.toBeInTheDocument()
  })

  it("erro 409 (status mudou) exibe mensagem amigável sem quebrar a tela", async () => {
    const user = userEvent.setup()
    listaExtra = [novaLinhaFalha()]
    totalSimulado = 3
    refazerResponder = () => Promise.reject(Object.assign(
      new Error("HTTP 409: Só é possível refazer verificação com status 'failed' (estado atual: 'pending')."),
      { name: "ApiClientError", status: 409 },
    ))

    render(<VerificacoesPosDeployScreen />)
    await user.click(await screen.findByTestId("vpd-refazer-433"))

    const alerta = await screen.findByTestId("vpd-feedback-error")
    expect(alerta).toHaveTextContent("não está mais em falha")
    // tela intacta: lista continua renderizada e botão volta a ficar habilitado
    expect(screen.getByTestId("vpd-linha-433")).toBeInTheDocument()
    expect(screen.getByTestId("vpd-refazer-433")).not.toBeDisabled()
  })

  it("erro 404 (verificação inexistente) exibe mensagem amigável sem quebrar a tela", async () => {
    const user = userEvent.setup()
    listaExtra = [novaLinhaFalha()]
    totalSimulado = 3
    refazerResponder = () => Promise.reject(Object.assign(
      new Error("HTTP 404: Verificação não encontrada."),
      { name: "ApiClientError", status: 404 },
    ))

    render(<VerificacoesPosDeployScreen />)
    await user.click(await screen.findByTestId("vpd-refazer-433"))

    const alerta = await screen.findByTestId("vpd-feedback-error")
    expect(alerta).toHaveTextContent("não encontrada")
    expect(screen.getByTestId("vpd-linha-433")).toBeInTheDocument()
  })

  it("falha de rede exibe mensagem genérica amigável sem quebrar a tela", async () => {
    const user = userEvent.setup()
    listaExtra = [novaLinhaFalha()]
    totalSimulado = 3
    refazerResponder = () => Promise.reject(new TypeError("Failed to fetch"))

    render(<VerificacoesPosDeployScreen />)
    await user.click(await screen.findByTestId("vpd-refazer-433"))

    const alerta = await screen.findByTestId("vpd-feedback-error")
    expect(alerta).toHaveTextContent("Não foi possível refazer a verificação")
    expect(screen.getByTestId("vpd-linha-433")).toBeInTheDocument()
    expect(screen.getByTestId("vpd-refazer-433")).not.toBeDisabled()
  })
})

// ============================================================================
// Seção 'Tarefas corretivas' (tarefa task-p2-1376, subtarefa 2432): o Monitor
// cria tarefas corretivas para lotes incongruentes; a tela de verificações
// pós-deploy exibe id + título (`#<id> · <external_id> — <titulo>`) no detalhe.
// Estado vazio explícito quando incongruente sem corretivas; payload antigo
// sem o campo tolerado sem crash.
// ============================================================================
describe("VerificacoesPosDeployScreen — seção Tarefas corretivas", () => {
  const linhaIncongruente = { ...verificacaoConsistente, id: 450, status: "incongruent" }

  it("detalhe incongruente exibe as 2 tarefas corretivas com id e título", async () => {
    const detalheComCorretivas = {
      ...linhaIncongruente,
      tarefasCorretivas: [
        { id: 1300, external_id: "postdeploy-aabbccdd-1290-high-1765637039001", titulo: "Correção pós-deploy (high)" },
        { id: 1301, external_id: "postdeploy-aabbccdd-1290-low-1765637040002", titulo: "Correção pós-deploy (low)" },
      ],
    }
    DETALHES["450"] = detalheComCorretivas as unknown as Record<string, unknown>
    listaExtra = [linhaIncongruente]
    totalSimulado = 1

    const user = userEvent.setup()
    render(<VerificacoesPosDeployScreen />)
    await user.click(await screen.findByTestId("vpd-linha-450"))

    const secao = await screen.findByTestId("vpd-tarefas-corretivas")
    expect(within(secao).getByTestId("vpd-corretiva-1300")).toHaveTextContent(
      "#1300 · postdeploy-aabbccdd-1290-high-1765637039001 — Correção pós-deploy (high)",
    )
    expect(within(secao).getByTestId("vpd-corretiva-1301")).toHaveTextContent(
      "#1301 · postdeploy-aabbccdd-1290-low-1765637040002 — Correção pós-deploy (low)",
    )
  })

  it("incongruente sem corretivas exibe estado vazio explícito", async () => {
    const detalheSemCorretivas = { ...linhaIncongruente, id: 451, tarefasCorretivas: [] }
    DETALHES["451"] = detalheSemCorretivas as unknown as Record<string, unknown>
    listaExtra = [{ ...linhaIncongruente, id: 451 }]
    totalSimulado = 1

    const user = userEvent.setup()
    render(<VerificacoesPosDeployScreen />)
    await user.click(await screen.findByTestId("vpd-linha-451"))

    const secao = await screen.findByTestId("vpd-tarefas-corretivas")
    expect(within(secao).getByTestId("vpd-corretivas-vazio")).toHaveTextContent(
      "Nenhuma tarefa corretiva registrada para esta verificação",
    )
  })

  it("registro antigo sem o campo não crasha e não mostra a seção (não incongruente)", async () => {
    // payload em voo durante deploy: sem `tarefasCorretivas` — consistente.
    const detalheAntigo = { ...detalheConsistente, id: 452 }
    delete (detalheAntigo as Record<string, unknown>).tarefasCorretivas
    DETALHES["452"] = detalheAntigo as unknown as Record<string, unknown>
    listaExtra = [{ ...verificacaoConsistente, id: 452 }]
    totalSimulado = 1

    const user = userEvent.setup()
    render(<VerificacoesPosDeployScreen />)
    await user.click(await screen.findByTestId("vpd-linha-452"))

    await waitFor(() => {
      expect(chamadas.some(c => c.path === "/gerenteagentes/motor-v3/verificacoes-pos-deploy/452")).toBe(true)
    })
    const detalhe = screen.getByTestId("vpd-detalhe")
    expect(within(detalhe).queryByTestId("vpd-tarefas-corretivas")).not.toBeInTheDocument()
  })
})

// ============================================================================
// Consistência propagada (tarefa revisão-da-incongruente, subtarefa 3):
// a verificação cuja tarefa-origem recebeu CONSISTENTE propagado mostra o
// estado DISTINTO "Consistente — resolvido pela correção <external_id>", sem
// apagar o veredito INCONGRUENTE original (histórico/auditoria).
// ============================================================================
describe("VerificacoesPosDeployScreen — consistência propagada (subtarefa 3)", () => {
  const CORRETIVA = "postdeploy-aabbccdd-1290-high-1765637039001"

  it("exibe o chip propagado na lista e a seção no detalhe, mantendo o INCONGRUENTE como histórico", async () => {
    const propagada = { por: CORRETIVA, em: "batch-20261220-c", cadeia: [1290] }
    const linha = { ...verificacaoRasgada, id: 460, status: "incongruent", consistenciaPropagada: propagada }
    const detalhe = {
      ...detalheRasgado,
      id: 460,
      status: "incongruent",
      consistenciaPropagada: propagada,
      verdict: {
        status: "INCONGRUENTE",
        findings: [],
        raw: "VEREDITO: INCONGRUENTE\nbundle antigo no ar",
        parseable: true,
      },
    }
    DETALHES["460"] = detalhe as unknown as Record<string, unknown>
    listaExtra = [linha]
    totalSimulado = 1

    const user = userEvent.setup()
    render(<VerificacoesPosDeployScreen />)

    const linha460 = await screen.findByTestId("vpd-linha-460")
    const chip = within(linha460).getByTestId("vpd-chip-consistencia-propagada")
    expect(chip).toHaveTextContent(`Consistente — resolvido pela correção ${CORRETIVA}`)
    // Estado visual distinto do CONSISTENTE direto: o chip de status original
    // (INCONGRUENTE) permanece na linha; o propagado é acrescentado.
    expect(within(linha460).getByTestId("vpd-status-incongruent")).toBeInTheDocument()
    expect(within(linha460).queryByTestId("vpd-status-consistent")).not.toBeInTheDocument()

    await user.click(linha460)

    const secao = await screen.findByTestId("vpd-consistencia-propagada")
    expect(within(secao).getByTestId("vpd-prop-resolvido-por")).toHaveTextContent(
      `Consistente — resolvido pela correção ${CORRETIVA}`,
    )
    expect(within(secao).getByTestId("vpd-prop-em")).toHaveTextContent("batch-20261220-c")
    expect(within(secao).getByTestId("vpd-prop-cadeia")).toHaveTextContent("#1290")
    expect(within(secao).getByTestId("vpd-prop-nota")).toHaveTextContent("histórico de auditoria")

    // O veredito ORIGINAL continua visível no detalhe (não foi sobrescrito).
    const detalheBox = screen.getByTestId("vpd-detalhe")
    expect(within(detalheBox).getByTestId("vpd-status-incongruent")).toBeInTheDocument()
    expect(within(detalheBox).getByTestId("vpd-raw")).toHaveTextContent("VEREDITO: INCONGRUENTE")
  })

  it("sem consistenciaPropagada (payload antigo) não renderiza chip nem seção, sem crash", async () => {
    const detalhe = { ...detalheConsistente, id: 461 }
    delete (detalhe as Record<string, unknown>).consistenciaPropagada
    DETALHES["461"] = detalhe as unknown as Record<string, unknown>
    listaExtra = [{ ...verificacaoConsistente, id: 461, status: "incongruent" }]
    totalSimulado = 1

    const user = userEvent.setup()
    render(<VerificacoesPosDeployScreen />)
    const linha = await screen.findByTestId("vpd-linha-461")
    expect(within(linha).queryByTestId("vpd-chip-consistencia-propagada")).not.toBeInTheDocument()

    await user.click(linha)
    const detalheBox = await screen.findByTestId("vpd-detalhe")
    expect(within(detalheBox).queryByTestId("vpd-consistencia-propagada")).not.toBeInTheDocument()
  })

  it("consistenciaPropagada null explícito se comporta como ausente", async () => {
    const detalhe = { ...detalheConsistente, id: 462, consistenciaPropagada: null }
    DETALHES["462"] = detalhe as unknown as Record<string, unknown>
    listaExtra = [{ ...verificacaoConsistente, id: 462, consistenciaPropagada: null }]
    totalSimulado = 1

    const user = userEvent.setup()
    render(<VerificacoesPosDeployScreen />)
    const linha = await screen.findByTestId("vpd-linha-462")
    expect(within(linha).queryByTestId("vpd-chip-consistencia-propagada")).not.toBeInTheDocument()
    await user.click(linha)
    const detalheBox = await screen.findByTestId("vpd-detalhe")
    expect(within(detalheBox).queryByTestId("vpd-consistencia-propagada")).not.toBeInTheDocument()
  })
})

// ============================================================================
// Auto-refresh da lista (task-p2-1385, subtarefa 2): polling de 20s enquanto
// houver linha pending/running; sem linha transitória, nada de request
// periódico; um ciclo em voo inibe o seguinte; refresh silencioso preserva
// filtros e dados em caso de falha; timer limpo no unmount.
// ============================================================================
describe("VerificacoesPosDeployScreen — auto-refresh (task-p2-1385)", () => {
  const ITEM_PENDENTE = { ...verificacaoConsistente, id: 480, status: "pending" }

  /**
   * Monta um bundle com listagem controlada pelo teste. `responder` recebe o
   * número da chamada (1 = carga inicial do mount) e devolve a resposta.
   */
  function bundleControllado(
    responder: (n: number, query: Record<string, unknown>) => Promise<unknown>,
  ): { bundle: unknown; chamadasLista: number[] } {
    const contagem: number[] = []
    const bundle = {
      http: {
        request: (method: string, path: string, opts?: { query?: Record<string, unknown> }) => {
          chamadas.push({ method, path, opts })
          if (method === "GET" && path === "/gerenteagentes/motor-v3/verificacoes-pos-deploy") {
            contagem.push(1)
            return responder(contagem.length, opts?.query ?? {})
          }
          return Promise.resolve({})
        },
      },
    }
    return { bundle, chamadasLista: contagem }
  }

  it("(a) com linha pending, liga o polling de 20s e a tela vira 'Em execução' sem reload", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { bundle, chamadasLista } = bundleControllado((n) => {
        if (n === 1) return Promise.resolve({ items: [ITEM_PENDENTE], total: 1, page: 1, pageSize: 20 })
        return Promise.resolve({
          items: [{ ...ITEM_PENDENTE, status: "running" }],
          total: 1,
          page: 1,
          pageSize: 20,
        })
      })
      globalThis.__bundleFalso = bundle

      render(<VerificacoesPosDeployScreen />)
      // carga inicial do mount (promessa resolvida já no primeiro tick)
      await screen.findByTestId("vpd-status-pending")

      // antes de 20s: nenhum request periódico
      await act(async () => { await vi.advanceTimersByTimeAsync(19_000) })
      expect(chamadasLista.length).toBe(1)

      // aos 20s: refresh automático → status vira 'Em execução'
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      expect(await screen.findByTestId("vpd-status-running")).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it("(b) com todas as linhas terminais, o polling não faz request periódico", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { bundle, chamadasLista } = bundleControllado(() =>
        Promise.resolve({ items: [verificacaoConsistente, verificacaoRasgada], total: 2, page: 1, pageSize: 20 }),
      )
      globalThis.__bundleFalso = bundle

      render(<VerificacoesPosDeployScreen />)
      await screen.findByTestId("vpd-linha-430")

      await act(async () => { await vi.advanceTimersByTimeAsync(65_000) })
      expect(chamadasLista.length).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("(c) limpa o intervalo no unmount (sem request depois de desmontar)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { bundle, chamadasLista } = bundleControllado(() =>
        Promise.resolve({ items: [ITEM_PENDENTE], total: 1, page: 1, pageSize: 20 }),
      )
      globalThis.__bundleFalso = bundle

      const vista = render(<VerificacoesPosDeployScreen />)
      await screen.findByTestId("vpd-status-pending")

      vista.unmount()
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(chamadasLista.length).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("(d) refresh não sobrescreve filtros aplicados e ignora ciclo sobreposto", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let liberarSegunda: (valor: unknown) => void = () => undefined
      const { bundle, chamadasLista } = bundleControllado((n) => {
        if (n === 2) {
          return new Promise((resolve) => { liberarSegunda = resolve })
        }
        return Promise.resolve({ items: [ITEM_PENDENTE], total: 1, page: 1, pageSize: 20 })
      })
      globalThis.__bundleFalso = bundle

      render(<VerificacoesPosDeployScreen />)
      await screen.findByTestId("vpd-status-pending")

      // filtra sem aguardar o debounce do userEvent (fake timers): set diretamente
      const inputTarefa = screen.getByTestId("vpd-filtro-tarefa").querySelector("input")!
      fireEvent.change(inputTarefa, { target: { value: "task-p2-1290" } })
      fireEvent.click(screen.getByTestId("vpd-aplicar"))
      await waitFor(() => expect(ultimaQueryListagem()).toMatchObject({ tarefa: "task-p2-1290" }))

      // refresh seguinte parte dos MESMOS filtros aplicados
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      expect(chamadasLista.length).toBe(3)
      expect(ultimaQueryListagem()).toMatchObject({ tarefa: "task-p2-1290", page: 1 })
      liberarSegunda?.({ items: [ITEM_PENDENTE], total: 1, page: 1, pageSize: 20 })
    } finally {
      vi.useRealTimers()
    }
  })

  it("(e) falha transitória de refresh preserva a lista e não mostra erro fatal", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { bundle, chamadasLista } = bundleControllado((n) => {
        if (n === 1) return Promise.resolve({ items: [ITEM_PENDENTE], total: 1, page: 1, pageSize: 20 })
        return Promise.reject(new Error("MySQL indisponível"))
      })
      globalThis.__bundleFalso = bundle

      render(<VerificacoesPosDeployScreen />)
      await screen.findByTestId("vpd-status-pending")

      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      expect(chamadasLista.length).toBe(2)
      // a lista continua na tela e nenhum alerta de erro aparece
      expect(screen.getByTestId("vpd-status-pending")).toBeInTheDocument()
      expect(screen.queryByTestId("vpd-erro")).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})
