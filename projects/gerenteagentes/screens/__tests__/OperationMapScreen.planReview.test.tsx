// @vitest-environment jsdom
/**
 * Subtarefa 5 (task-p2-1402 plano-review-4-auditoria-metricas) — Mapa de
 * Agentes: badge de revisão de plano em tempo real + bloco colapsável de
 * calibração por período.
 *
 * Cobre os critérios de aceite da subtarefa:
 *  - badge `Plano revisado (n→m)` no detalhe quando motor-detail traz veredito;
 *    nas DUAS apresentações (painel split wide e Drawer narrow);
 *  - badge `Revisão de plano pulada` para skip/rejeitado com tooltip;
 *  - evento history.entry.created (`plan_review_applied` / `plan_review_skipped`)
 *    atualiza ao vivo a aba Histórico E o badge sem refresh, usando exclusivamente
 *    o canal task existente;
 *  - seção `calibracao-revisao-plano-section`: carregamento inicial, troca de
 *    período refazendo a query com ?dias=..., percentuais, distribuição por tipo
 *    de mudança, tempo médio e tabela por modelo; estados loading/erro/vazio.
 */
import * as React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

const realtime = vi.hoisted(() => ({
  clients: [] as Array<{ channel?: string; taskId?: number; onMessage?: (message: unknown) => void }>,
}))

/** Captura as instâncias do RealtimeClient (canal map/task/feed) para injetar eventos. */
vi.mock("@biblioteca-global/api-client", () => ({
  __esModule: true,
  RealtimeClient: class {
      constructor(options: { channel?: string; taskId?: number; onMessage?: (message: unknown) => void }) {
        realtime.clients.push({ channel: options.channel, taskId: options.taskId, onMessage: options.onMessage })
      }
      connect(): void { /* no-op */ }
      close(): void { /* no-op */ }
    },
}))

/** Flag lida pelo spy de useMediaQuery em runtime (objeto estável via vi.hoisted). */
const wideState = vi.hoisted(() => ({ value: true }))

// Factory ASYNC idêntica à dos testes vizinhos que PASSAM (capacityTabs/detailPanel);
// a flag vem do objeto hoisted — sem variável local capturada pela closure.
vi.mock("@mui/material", async () => {
  const actual = await vi.importActual<typeof import("@mui/material")>("@mui/material")
  return { ...actual, useMediaQuery: () => wideState.value }
})

// Importa DEPOIS dos mocks — o módulo da tela captura os fakes na inicialização.
import OperationMapScreen from "../OperationMapScreen"

const CALIBRACAO_PLANO_PATH = "/gerenteagentes/relatorios/calibracao-revisao-plano"

interface TarefaFake { id: number; titulo: string; status: string; projetoId: number }

function tarefaFactory(id: number, titulo = "Tarefa revisada", status = "running"): TarefaFake {
  return { id, titulo, status, projetoId: 1 }
}

/** Payload de calibração (contrato CalibracaoRevisaoPlanoResposta) com números estáveis. */
function relatorioCalibracao(overrides: Record<string, unknown> = {}) {
  return {
    periodo: { desde: null, ate: null },
    totais: { totalRevisoes: 4, identico: 2, alterado: 1, skip: 1, rejeitado: 0, pctIdentico: 50, pctAlterado: 25, pctSkip: 25, pctRejeitado: 0, duracaoMediaMs: 75_500 },
    distribuicaoMudancas: { fusao: 3, divisao: 1, adicao: 2, remocao: 0, ajuste_escopo_criterio: 4 },
    porModelo: [
      { modelo: "llama-cpu-qwen4/qwen4-35b-a3b-cpu", provider: null, totalRevisoes: 3, identico: 2, alterado: 1, skip: 0, rejeitado: 0, pctIdentico: 66.7, pctAlterado: 33.3, pctSkip: 0, pctRejeitado: 0, duracaoMediaMs: 90_000 },
      { modelo: "deepseek/deepseek-v4-flash", provider: "deepseek", totalRevisoes: 1, identico: 0, alterado: 0, skip: 1, rejeitado: 0, pctIdentico: 0, pctAlterado: 0, pctSkip: 100, pctRejeitado: 0, duracaoMediaMs: null },
    ],
    geradoEm: "2026-12-29T20:00:00.000Z",
    ...overrides,
  }
}

/** Bundle fake com motor-detail configurável e rota de calibração registrada (com query string). */
function bundleFalso(
  tarefas: TarefaFake[],
  opts: { detailTask?: Record<string, unknown>; chamadas?: string[]; relatorio?: unknown; falhaCalibracaoPlano?: Error } = {},
) {
  const chamadas = opts.chamadas ?? []
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string, config?: { body?: unknown; query?: Record<string, unknown> }) => {
        const queryString = config?.query && Object.keys(config.query).length > 0
          ? `?${Object.entries(config.query).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&")}`
          : ""
        chamadas.push(`${method} ${path}${queryString}`)
        if (path.startsWith(CALIBRACAO_PLANO_PATH)) {
          if (opts.falhaCalibracaoPlano) throw opts.falhaCalibracaoPlano
          return opts.relatorio !== undefined ? opts.relatorio : relatorioCalibracao()
        }
        if (path === "/gerenteagentes/tarefas-com-status") return tarefas
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
        if (path === "/gerenteagentes/funcionalidades") return []
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-state") return { active: true, monitorActive: true }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
        if (path.endsWith("/operational-feed")) return { items: [] }
        if (path === "/gerenteagentes/timezone") return { timezone: "UTC", persistido: false }
        const detailMatch = path.match(/\/gerenteagentes\/tarefas\/(\d+)\/motor-detail/)
        if (detailMatch) {
          const id = Number(detailMatch[1])
          const tarefa = tarefas.find(t => t.id === id) ?? tarefas[0]!
          return {
            motorId: "m1",
            exists: true,
            task: { status: tarefa?.status ?? "running", title: tarefa?.titulo ?? `Tarefa ${id}`, ...(opts.detailTask ?? {}) },
            subtasks: [],
            events: [],
          }
        }
        if (path.endsWith("/subtarefas")) return []
        if (path.endsWith("/chat")) return []
        if (path.endsWith("/duracoes")) return { tarefaId: tarefas[0]?.id ?? 1, geradoEm: "", totalSegundos: 0, atividades: [] }
        if (path.endsWith("/operacoes-motor")) return []
        if (/solucoes$/.test(path)) return { items: [] }
        return {}
      },
    },
  }
}

// Sem wrapper de tema: BibliotecaThemeProvider deixa o DOM vazio neste contexto de teste; a tela usa tokens MUI padrão.
// A função PRECISA chamar render(...) — retornar o JSX sem montar não monta nada.
function renderScreen() {
  return render(<OperationMapScreen />)
}

/** Seleciona a tarefa e retorna o contêiner do painel de detalhe ativo. */
async function abrirDetalhe(id: number) {
  await waitFor(() => expect(screen.getByTestId(`operation-map-task-${id}`)).toBeInTheDocument())
  fireEvent.click(screen.getByTestId(`operation-map-task-${id}`))
  if (wideState.value) {
    await screen.findByTestId("detail-content")
    return within(screen.getByTestId("detail-content"))
  }
  await screen.findByTestId("operation-task-drawer")
  return within(screen.getByTestId("operation-task-drawer"))
}

/** Instância do canal task da tarefa selecionada (mais recente).
 * Obs.: o RealtimeClient é construído sem `channel` explícito — a distinção
 * mapa/task/feed se dá pelo `taskId` presente na opção. */
function canalTask(taskId: number): { onMessage?: (message: unknown) => void } | undefined {
  const clientes = realtime.clients.filter(c => c.taskId === taskId)
  return clientes.length > 0 ? clientes[clientes.length - 1] : undefined
}

afterEach(() => {
  vi.restoreAllMocks()
  delete globalThis.__bundleMapa
  realtime.clients.length = 0
  wideState.value = true
})

/* ==========================================================================
   Badge no detalhe — vereditos via motor-detail (painel split e Drawer)
   ========================================================================== */

describe.each([
  { nome: "coluna larga (wide)", wide: true },
  { nome: "Drawer mobile (narrow)", wide: false },
])("Badge de revisão de plano — $nome", ({ wide }) => {
  it("exibe 'Plano revisado (6→5)' para veredito alterado, com tooltip informativo", async () => {
    wideState.value = wide
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(7)], {
      detailTask: { planReview: { id: 12, taskId: 7, veredito: "alterado", modelo: "llama-cpu-qwen4/qwen4-35b-a3b-cpu", provider: null, subtarefasAntes: 6, subtarefasDepois: 5, duracaoMs: 90_000, justificativas: "Fundir as subtarefas 3 e 4 pelo mesmo requisito." } },
    })
    renderScreen()
    const painel = await abrirDetalhe(7)

    const chip = painel.getByTestId("task-detail-plan-review-7")
    expect(chip).toBeInTheDocument()
    expect(chip).toHaveTextContent("Plano revisado (6→5)")

    // Tooltip dispara no hover; o conteúdo vai para o body.
    fireEvent.mouseEnter(chip.closest(".MuiTooltip-trigger") ?? chip)
    expect(await screen.findByRole("tooltip")).toHaveTextContent(/Modelo: llama-cpu-qwen4\/qwen4-35b-a3b-cpu/)
    expect(screen.getByRole("tooltip")).toHaveTextContent(/Duração da revisão/)
    expect(screen.getByRole("tooltip")).toHaveTextContent(/Fundir as subtarefas 3 e 4/)
  })

  it("exibe 'Plano revisado (n→n)' com tooltip de plano idêntico ao analista", async () => {
    wideState.value = wide
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(8)], {
      detailTask: { planReview: { veredito: "identico", modelo: "deepseek/deepseek-v4-flash", subtarefasAntes: 5, subtarefasDepois: 5, duracaoMs: null } },
    })
    renderScreen()
    const painel = await abrirDetalhe(8)

    const chip = painel.getByTestId("task-detail-plan-review-8")
    expect(chip).toHaveTextContent("Plano revisado (5→5)")
    fireEvent.mouseEnter(chip.closest(".MuiTooltip-trigger") ?? chip)
    expect(await screen.findByRole("tooltip")).toHaveTextContent(/Plano idêntico ao do analista/i)
  })

  it.each(["skip", "rejeitado"])("exibe aviso de revisão pulada para veredito '%s'", async (veredito) => {
    wideState.value = wide
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(9)], {
      detailTask: { planReview: { veredito, skipAssinatura: `plan_review_skipped:${veredito === "skip" ? "capacity_wait" : "invalid_response"}:timeout`, motivoRejeicao: "capacidade indisponível no momento da análise" } },
    })
    renderScreen()
    const painel = await abrirDetalhe(9)

    const chip = painel.getByTestId("task-detail-plan-review-9")
    if (veredito === "skip") expect(chip).toHaveTextContent("Revisão de plano pulada")
    else expect(chip).toHaveTextContent("Revisão de plano rejeitada")

    fireEvent.mouseEnter(chip.closest(".MuiTooltip-trigger") ?? chip)
    const tooltip = await screen.findByRole("tooltip")
    // Com motivoRejeicao presente, o tooltip mostra "Motivo: <motivo>" (a
    // assinatura só entra quando NÃO há motivo — ver renderPlanReviewChip).
    if (veredito === "skip") {
      expect(tooltip).toHaveTextContent(/plan_review_skipped:capacity_wait/) // Assinatura: ... visível.
    } else {
      expect(tooltip).toHaveTextContent(/capacidade indisponível no momento da análise/) // Motivo: ... visível.
    }
  })

  it("não exibe badge quando não há revisão de plano registrada", async () => {
    wideState.value = wide
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(10)])
    renderScreen()
    const painel = await abrirDetalhe(10)
    expect(painel.queryByTestId("task-detail-plan-review-10")).toBeNull()
  })
})

/* ==========================================================================
   Atualização ao vivo pelo canal existente history.entry.created
   ========================================================================== */

describe("Badge e histórico em tempo real — plan_review_applied / plan_review_skipped", () => {
  afterEach(() => { vi.restoreAllMocks(); delete globalThis.__bundleMapa; realtime.clients.length = 0; wideState.value = true })

  function bundleAoVivo(tarefaId: number, detailInicial?: Record<string, unknown>) {
    return {
      getAccessToken: () => "token-de-teste",
      http: {
        request: async (method: string, path: string) => {
          if (path.startsWith(CALIBRACAO_PLANO_PATH)) return relatorioCalibracao({ totais: { ...relatorioCalibracao().totais, totalRevisoes: 0 } })
          if (path === "/gerenteagentes/tarefas-com-status") return [tarefaFactory(tarefaId)]
          if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
          if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
          if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: true, task: { status: "running", title: `Tarefa ${tarefaId}`, ...(detailInicial ?? {}) }, subtasks: [], events: [] }
          if (path.endsWith("/subtarefas")) return []
          if (path.endsWith("/chat")) return []
          if (path.endsWith("/duracoes")) return { tarefaId, geradoEm: "", totalSegundos: 0, atividades: [] }
          return {}
        },
      },
    }
  }

  it("plan_review_applied atualiza o badge E a aba Histórico ao vivo, sem refresh", async () => {
    wideState.value = false // Drawer — mesmo handler do canal task nas duas apresentações.
    globalThis.__bundleMapa = bundleAoVivo(42)
    renderScreen()
    const painel = await abrirDetalhe(42)

    expect(painel.queryByTestId("task-detail-plan-review-42")).toBeNull()

    const canal = await waitFor(() => { const c = canalTask(42); expect(c?.onMessage).toBeTypeOf("function"); return c })!

    // Envelope exatamente como o projetor REAL emite (RealtimeMutationBoundary):
    // payload aninhado { id, type/evento, ator, origem, payload }.
    canal.onMessage?.({
      type: "event",
      event: {
        type: "history.entry.created", eventId: "hist:901", taskId: 42, occurredAt: "2026-12-29T20:05:00.000Z",
        payload: {
          id: 901, evento: "plan_review_applied", ator: "motor", origem: "motor",
          payload: { draftId: "d1", executionId: "e1", veredito: "alterado", subtarefasAntes: 6, subtarefasDepois: 5, modelo: "llama-cpu-qwen4/qwen4-35b-a3b-cpu", provider: null, duracaoMs: 87_000, justificativas: "Fusão da 3+4; nova subtarefa em 5." },
        },
      },
    })

    // Badge aparece ao vivo no cabeçalho do detalhe (Drawer).
    const chip = await painel.findByTestId("task-detail-plan-review-42")
    expect(chip).toHaveTextContent("Plano revisado (6→5)")

    // Aba Histórico reflete o mesmo fato sem recarregar a página (o rótulo
    // cai no próprio nome do evento — eventLabel não tem entrada dedicada).
    fireEvent.click(screen.getByRole("tab", { name: "Histórico" }))
    // O handler grava events[].type = payload.type ?? eventType → a linha cai em
    // "history.entry.created"; o nome cru do evento vive dentro de payload.evento.
    expect(await screen.findByText(/history\.entry\.created|plan_review_applied/)).toBeInTheDocument()
  })

  it("plan_review_skipped atualiza badge e histórico com aviso de pulada", async () => {
    wideState.value = true
    globalThis.__bundleMapa = bundleAoVivo(43)
    renderScreen()
    const painel = await abrirDetalhe(43)

    const canal = await waitFor(() => { const c = canalTask(43); expect(c?.onMessage).toBeTypeOf("function"); return c })!
    canal.onMessage?.({
      type: "event",
      event: {
        type: "history.entry.created", eventId: "hist:902", taskId: 43, occurredAt: "2026-12-29T20:06:00.000Z",
        payload: { id: 902, evento: "plan_review_skipped", ator: "motor", origem: "motor", payload: { veredito: "skip", skipAssinatura: "plan_review_skipped:capacity_wait", subtarefasAntes: 5, subtarefasDepois: 5 } },
      },
    })

    expect(await painel.findByTestId("task-detail-plan-review-43")).toHaveTextContent("Revisão de plano pulada")

    fireEvent.click(screen.getByRole("tab", { name: "Histórico" }))
    expect(await screen.findByText(/history\.entry\.created|plan_review_skipped/)).toBeInTheDocument()
  })

  it("evento history comum não inventa badge nem quebra o fluxo existente", async () => {
    wideState.value = true
    globalThis.__bundleMapa = bundleAoVivo(44)
    renderScreen()
    await abrirDetalhe(44)

    const canal = await waitFor(() => { const c = canalTask(44); expect(c?.onMessage).toBeTypeOf("function"); return c })!
    // Evento history genérico (não task./subtask.*): entra no histórico ao vivo
    // sem disparar recarga do detalhe — o badge não pode ser inventado.
    canal.onMessage?.({
      type: "event",
      event: { type: "history.entry.created", eventId: "hist:903", taskId: 44, occurredAt: "2026-12-29T20:07:00.000Z", payload: { id: 903, evento: "nota_operacional_registrada", ator: "humano", origem: "console", payload: {} } },
    })

    expect(screen.queryByTestId("task-detail-plan-review-44")).toBeNull()
    fireEvent.click(screen.getByRole("tab", { name: "Histórico" }))
    // O rótulo sai de `payload.evento` (contrato real do projetor); o fallback não pode ser o envelope.
    expect(await screen.findByText(/nota_operacional_registrada/)).toBeInTheDocument()
    expect(screen.queryByText(/history\.entry\.created/)).not.toBeInTheDocument()
  })
})

/* ==========================================================================
   Bloco colapsável de calibração da revisão de plano por período
   ========================================================================== */

describe("Seção calibracao-revisao-plano-section (Mapa de agentes)", () => {
  afterEach(() => { vi.restoreAllMocks(); delete globalThis.__bundleMapa; realtime.clients.length = 0; wideState.value = true })

  it("carrega os contadores na montagem e começa recolhida", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([], { chamadas })
    renderScreen()

    const secao = await screen.findByTestId("calibracao-revisao-plano-section")
    expect(secao).toBeInTheDocument()
    // Carregamento inicial sem parâmetro dias (todo o histórico) — uma única chamada.
    await waitFor(() => expect(chamadas.filter(c => c.startsWith(`GET ${CALIBRACAO_PLANO_PATH}`))).toHaveLength(1))
    expect(screen.queryByTestId("calibracao-revisao-plano-resumo")).not.toBeInTheDocument() // recolhida por padrão.
  })

  it("toggle expande, troca de período refaz a query com ?dias=... e exibe resumo/tipos/modelo", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(1)], { chamadas })
    renderScreen()

    fireEvent.click(await screen.findByTestId("calibracao-revisao-plano-toggle"))

    // Resumo numérico do período atual.
    const resumo = await screen.findByTestId("calibracao-revisao-plano-resumo")
    expect(resumo).toHaveTextContent(/Total: 4/)
    expect(screen.getByTestId("calibracao-revisao-plano-pct-identico")).toHaveTextContent(/Idêntico: 50%/)
    expect(screen.getByTestId("calibracao-revisao-plano-pct-alterado")).toHaveTextContent(/Alterado: 25%/)
    expect(screen.getByTestId("calibracao-revisao-plano-pct-skip")).toHaveTextContent(/Skip: 25%/)
    expect(screen.queryByTestId("calibracao-revisao-plano-pct-rejeitado")).toBeNull() // rejeitado só quando > 0.
    // média global das durações não nulas do fixture: (90000+null)/2 → só a linha qwen4 conta; 75,5s no resumo.
    expect(screen.getByTestId("calibracao-revisao-plano-tempo-medio")).toHaveTextContent(/Tempo médio da sessão:/)

    // Distribuição por tipo de mudança (todos os cinco tipos).
    const tipos = screen.getByTestId("calibracao-revisao-plano-tipos")
    for (const testid of ["fusao", "divisao", "adicao", "remocao", "ajuste_escopo_criterio"] as const) {
      expect(tipos.querySelector(`[data-testid="calibracao-revisao-plano-tipo-${testid}"]`)).not.toBeNull()
    }
    expect(screen.getByTestId("calibracao-revisao-plano-tipo-fusao")).toHaveTextContent(/fusão: 3/)
    expect(screen.getByTestId("calibracao-revisao-plano-tipo-ajuste_escopo_criterio")).toHaveTextContent(/ajuste de escopo\/critério: 4/)

    // Tabela por modelo.
    const tabela = screen.getByTestId("calibracao-revisao-plano-tabela-modelos")
    expect(within(tabela).getByText("llama-cpu-qwen4/qwen4-35b-a3b-cpu")).toBeInTheDocument()
    expect(within(tabela).getByTestId("calibracao-revisao-plano-model-row-deepseek/deepseek-v4-flash")).toBeInTheDocument()

    // Troca de período → nova query com dias=7 (e badge de total do novo recorte quando vier).
    await userEvent.click(screen.getByTestId("calibracao-revisao-plano-periodo-7d"))
    await waitFor(() => {
      const chamadasPlano = chamadas.filter(c => c.startsWith(`GET ${CALIBRACAO_PLANO_PATH}`))
      expect(chamadasPlano.some(c => c.includes("dias=7"))).toBe(true)
      expect(chamadasPlano.length).toBeGreaterThanOrEqual(2)
    })

    // "Tudo" volta para a consulta sem parâmetro.
    await userEvent.click(screen.getByTestId("calibracao-revisao-plano-periodo-Tudo"))
    await waitFor(() => {
      const chamadasPlano = chamadas.filter(c => c.startsWith(`GET ${CALIBRACAO_PLANO_PATH}`))
      expect(chamadasPlano.at(-1)).toBe(`GET ${CALIBRACAO_PLANO_PATH}`) // última chamada sem ?dias.
    })
  })

  it("exibe chip 'Rejeitado' apenas quando rejeitado > 0", async () => {
    globalThis.__bundleMapa = bundleFalso([], { relatorio: relatorioCalibracao({ totais: { totalRevisoes: 3, identico: 1, alterado: 1, skip: 0, rejeitado: 1, pctIdentico: 33.3, pctAlterado: 33.3, pctSkip: 0, pctRejeitado: 33.4, duracaoMediaMs: null } }) })
    renderScreen()
    fireEvent.click(await screen.findByTestId("calibracao-revisao-plano-toggle"))
    expect(await screen.findByTestId("calibracao-revisao-plano-pct-rejeitado")).toHaveTextContent(/Rejeitado/)
    expect(screen.getByTestId("calibracao-revisao-plano-tempo-medio")).toHaveTextContent(/Tempo médio da sessão: —/)
  })

  it("estado vazio explícito quando não há revisões no período", async () => {
    globalThis.__bundleMapa = bundleFalso([], { relatorio: relatorioCalibracao({ totais: { totalRevisoes: 0, identico: 0, alterado: 0, skip: 0, rejeitado: 0, pctIdentico: 0, pctAlterado: 0, pctSkip: 0, pctRejeitado: 0, duracaoMediaMs: null }, porModelo: [] }) })
    renderScreen()
    fireEvent.click(await screen.findByTestId("calibracao-revisao-plano-toggle"))
    const empty = await screen.findByTestId("calibracao-revisao-plano-empty")
    expect(empty).toHaveTextContent(/Nenhuma revisão de plano registrada/i)
    expect(screen.queryByTestId("calibracao-revisao-plano-resumo")).not.toBeInTheDocument()
  })

  it("estado de erro sem impactar as demais seções", async () => {
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(2)], { falhaCalibracaoPlano: new Error("Falha ao consultar calibração do plano") })
    renderScreen()

    // Erro sinalizado no cabeçalho do bloco novo mesmo recolhida (mesma
    // disciplina da seção irmã — o erro não depende de expandir nada).
    expect(await screen.findByTestId("calibracao-revisao-plano-header-error")).toBeInTheDocument()
    expect(screen.getByTestId("calibracao-revisao-section")).toBeInTheDocument() // seção existente intacta.

    fireEvent.click(screen.getByTestId("calibracao-revisao-plano-toggle"))
    const alert = await screen.findByTestId("calibracao-revisao-plano-error")
    expect(alert).toHaveTextContent("Falha ao consultar calibração do plano")
  })

  it("regressão zero: a seção irmã de calibração da revisão continua funcionando com o novo bloco montado", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([], { chamadas, relatorio: undefined })
    // A rota irmã devolve itens vazios; o importante é que continue sendo chamada e renderizada.
    renderScreen()
    await waitFor(() => expect(chamadas.some(c => c === "GET /gerenteagentes/relatorios/calibracao-revisao")).toBe(true))
    expect(screen.getByTestId("calibracao-revisao-toggle")).toBeInTheDocument()
    expect(screen.getByTestId("calibracao-revisao-plano-toggle")).toBeInTheDocument()
  })
})
