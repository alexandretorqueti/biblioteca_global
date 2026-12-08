// @vitest-environment jsdom
/**
 * Testes da seção de Calibração da Revisão no Mapa de agentes
 * (task-p2-1237, subtarefa 3).
 *
 * Cobre os três estados exigidos nos critérios de aceite:
 *  - render com dados (tabelas por grupo funcionalidade, consumindo
 *    GET /gerenteagentes/relatorios/calibracao-revisao com auth access);
 *  - estado vazio explícito quando não há opiniões registradas;
 *  - estado de erro quando a requisição falha.
 *
 * Padrão de mock idêntico a screens/__tests__/OperationMapScreen.test.tsx
 * (useApi via globalThis.__bundleMapa; RealtimeClient no-op).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

vi.mock("@biblioteca-global/api-client", () => ({
  RealtimeClient: class {
    connect(): void {}
    close(): void {}
  },
}))

const CALIBRACAO_PATH = "/gerenteagentes/relatorios/calibracao-revisao"

/** Item no formato exato de CalibracaoRevisaoItem (api/calibracao-revisao.ts). */
function itemCalibracao(overrides: Record<string, unknown> = {}) {
  return {
    funcionalidade: "Login",
    opinioes: 10,
    rodadas: 15,
    tarefas: 5,
    subtarefas: 8,
    mediaRodadasPorTarefa: 3,
    mediaRodadasPorSubtarefa: 1.875,
    taxaAceite: 0.8,
    taxaReprovacao: 0.1,
    taxaIndisponivel: 0.1,
    vereditos: { aprovados: 8, reprovados: 1, indisponiveis: 1 },
    penalidades: {
      citacoesFantasma: { ocorrencias: 2, pontosPorOcorrencia: 30, pontos: 60 },
      criteriosFaltantes: { ocorrencias: 1, pontosPorOcorrencia: 10, pontos: 10 },
      esforcoImplausivel: { ocorrencias: 0, pontosPorOcorrencia: 15, pontos: 0 },
      totalPontos: 70,
    },
    scores: { medio: 62.5, medioSurvived: 71, medioRegressed: 40, survived: 6, regressed: 2, outcomePendente: 2 },
    failOpen: {
      unavailable: 1,
      porAviso: {
        secondOpinionUnavailable: 1,
        baixaConfiancaAmbas: 0,
        singleModelChain: 0,
        justificativaAusente: 0,
        reviewCapacityWait: 0,
      },
    },
    ...overrides,
  }
}

/** Bundle fake: rotas mínimas do mapa + payload configurável da calibração. */
function bundleFalso(calibracao: unknown, chamadas: string[], falhaCalibracao?: Error) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string) => {
        chamadas.push(`${method} ${path}`)
        if (path === CALIBRACAO_PATH) {
          if (falhaCalibracao) throw falhaCalibracao
          return calibracao
        }
        if (path === "/gerenteagentes/tarefas-com-status") return []
        if (path === "/gerenteagentes/projetos_captados") return { items: [] }
        if (path === "/gerenteagentes/funcionalidades") return []
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-state") return { active: true, monitorActive: true }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
        if (path === "/gerenteagentes/timezone") return { timezone: "America/Sao_Paulo" }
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

async function expandirSecao() {
  const toggle = await screen.findByTestId("calibracao-revisao-toggle")
  fireEvent.click(toggle)
}

describe("OperationMapScreen — seção de calibração da revisão", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete globalThis.__bundleMapa
  })

  it("renderiza a seção, consome o endpoint com auth e começa recolhida", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso({ itens: [itemCalibracao()], distribuicaoRodadas: [] }, chamadas)
    renderScreen()

    const section = await screen.findByTestId("calibracao-revisao-section")
    expect(section).toBeInTheDocument()
    await waitFor(() => expect(chamadas).toContain(`GET ${CALIBRACAO_PATH}`))
    // Recolhida por padrão: nenhuma tabela montada antes do toggle.
    expect(screen.queryByTestId("calibracao-revisao-tabela-vereditos")).not.toBeInTheDocument()
  })

  it("exibe rodadas, taxas, penalidades, score vs desfecho e fail-open por grupo", async () => {
    globalThis.__bundleMapa = bundleFalso({
      itens: [itemCalibracao()],
      distribuicaoRodadas: [{ funcionalidade: "Login", rodadas: 2, tarefas: 3 }],
    }, [])
    renderScreen()
    await expandirSecao()

    const vereditos = await screen.findByTestId("calibracao-revisao-tabela-vereditos")
    const linha = within(vereditos).getByTestId("calibracao-revisao-row-0")
    expect(within(linha).getAllByText("Login").length).toBeGreaterThan(0)
    expect(within(linha).getByText("15")).toBeInTheDocument() // rodadas
    expect(within(linha).getByText("3.0")).toBeInTheDocument() // média rodadas/tarefa
    expect(within(linha).getByText("80%")).toBeInTheDocument() // taxa aceite
    expect(within(linha).getAllByText("10%").length).toBe(2) // reprovado + indisponível

    const penalidades = screen.getByTestId("calibracao-revisao-tabela-penalidades")
    expect(within(penalidades).getByText("Login")).toBeInTheDocument()
    expect(within(penalidades).getByText("2× → −60")).toBeInTheDocument() // citações fantasma
    expect(within(penalidades).getByText("1× → −10")).toBeInTheDocument() // critérios faltantes
    expect(within(penalidades).getByText("−70")).toBeInTheDocument() // total de pontos
    expect(within(penalidades).getByText("62.5")).toBeInTheDocument() // score médio
    expect(within(penalidades).getByText("71.0")).toBeInTheDocument() // score survived
    expect(within(penalidades).getByText("40.0")).toBeInTheDocument() // score regressed

    const desfecho = screen.getByTestId("calibracao-revisao-tabela-desfecho")
    expect(within(desfecho).getByText("Login")).toBeInTheDocument()
    expect(within(desfecho).getByText("6")).toBeInTheDocument() // survived
    expect(within(desfecho).getAllByText("2").length).toBeGreaterThanOrEqual(2) // regressed + pendente
    expect(within(desfecho).getAllByText("1").length).toBeGreaterThanOrEqual(2) // indisponíveis + segunda opinião

    const histograma = screen.getByTestId("calibracao-revisao-tabela-histograma")
    expect(within(histograma).getByText("Login")).toBeInTheDocument()
  })

  it("mostra estado vazio explícito quando não há dados de revisão", async () => {
    globalThis.__bundleMapa = bundleFalso({ itens: [], distribuicaoRodadas: [] }, [])
    renderScreen()
    await expandirSecao()

    const empty = await screen.findByTestId("calibracao-revisao-empty")
    expect(empty).toHaveTextContent("Nenhuma opinião de revisão registrada ainda")
    expect(screen.queryByTestId("calibracao-revisao-tabela-vereditos")).not.toBeInTheDocument()
  })

  it("mostra estado de erro quando a requisição falha", async () => {
    globalThis.__bundleMapa = bundleFalso(undefined, [], new Error("Falha ao consultar calibração"))
    renderScreen()

    // O erro é sinalizado no cabeçalho mesmo com a seção recolhida.
    expect(await screen.findByTestId("calibracao-revisao-header-error")).toBeInTheDocument()
    await expandirSecao()
    const alert = await screen.findByTestId("calibracao-revisao-error")
    expect(alert).toHaveTextContent("Falha ao consultar calibração")
    expect(screen.queryByTestId("calibracao-revisao-tabela-vereditos")).not.toBeInTheDocument()
  })
})
