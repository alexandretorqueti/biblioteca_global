// @vitest-environment jsdom
/**
 * Subtarefa 5 (task-p2-1371) — bloco "Propriedades da tarefa" na aba Resumo do
 * detalhe do Mapa de agentes (renderSummaryTab / OperationMapScreen.tsx).
 *
 * Cobre os critérios de aceite:
 * (a) todos os itens do inventário visíveis no bloco, com valores vindos do
 *     motor-detail (precedência detalhe → lista) e formatados (datas no fuso,
 *     booleanos Sim/Não, hard_timeout_ms como duração legível);
 * (b) fallback para os campos normalizados da LISTA (tarefas-com-status) quando
 *     o motor-detail não traz o fato (payload legado do motor);
 * (c) valores ausentes viram neutros ("—", "Não pausada", boot 0) — sem crash;
 * (d) o bloco reage ao clique otimista do botão único (subtarefa 3): ao
 *     pausar, "Pausada desde …" aparece imediatamente;
 * (e) presente nas duas apresentações (coluna larga e Drawer mobile).
 *
 * Harness copiado de OperationMapScreen.detailPanel.test.tsx (bundle fake via
 * globalThis.__bundleMapa, RealtimeClient fake, useMediaQuery controlável).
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
    connect(): void { /* no-op */ }
    close(): void { /* no-op */ }
  },
}))

let mockIsWideScreen = true
vi.mock("@mui/material", async () => {
  const actual = await vi.importActual("@mui/material")
  return { ...actual, useMediaQuery: () => mockIsWideScreen }
})

interface TarefaFake {
  id: number
  titulo: string
  status: string
  projetoId: number
  descricao: string | null
  createdAt: string
  updatedAt: string
  [chave: string]: unknown
}

function bundleFalso(
  tarefas: TarefaFake[],
  opts: { detailTask?: Record<string, unknown> } = {},
) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string) => {
        if (path === "/gerenteagentes/tarefas-com-status") return tarefas
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
        if (path === "/gerenteagentes/funcionalidades") return [{ id: 42, nome: "Pagamentos", status: "ativa" }]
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
            subtasks: [],
            events: [],
          }
        }
        if (path.match(/\/gerenteagentes\/tarefas\/\d+\/chat/)) return []
        if (path.endsWith("/subtarefas")) return []
        if (method === "POST" && path.match(/\/gerenteagentes\/tarefas\/\d+\/pause/)) return { ok: true }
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
  mockIsWideScreen = true
})

const TAREFA_BASE: TarefaFake = {
  id: 90,
  titulo: "Tarefa com propriedades",
  status: "running",
  projetoId: 1,
  descricao: "desc",
  createdAt: "2026-12-20T10:00:00Z",
  updatedAt: "2026-12-26T18:30:00Z",
}

describe("Bloco Propriedades da tarefa (resumo)", () => {
  it("exibe todos os itens do inventário vindos do motor-detail, formatados", async () => {
    globalThis.__bundleMapa = bundleFalso([{ ...TAREFA_BASE }], {
      detailTask: {
        pausada: true,
        pausedAt: "2026-12-25T09:15:00Z",
        autoStart: false,
        urgente: true,
        maxRework: 5,
        hardTimeoutMs: 5_400_000,
        bootRetryCount: 2,
        externalId: "relatorio-mensal-3",
        tipo: "automacao",
        funcionalidadeId: 42,
      },
    })
    renderScreen()
    const painel = await abrirDetalhe(90)

    const bloco = painel.getByTestId("task-propriedades")
    expect(bloco).toBeInTheDocument()
    // Pausada + desde quando (data DD/MM/AAAA no fuso resolvido — UTC no fake)
    expect(painel.getByTestId("task-prop-pausada")).toHaveTextContent(/Pausada desde \d{2}\/\d{2}\/\d{4}/)
    expect(painel.getByTestId("task-prop-autostart")).toHaveTextContent("Início automático: Não")
    expect(painel.getByTestId("task-prop-urgente")).toHaveTextContent("Urgente: Sim")
    expect(painel.getByTestId("task-prop-tipo")).toHaveTextContent("Tipo: automacao")
    expect(painel.getByTestId("task-prop-max-rework")).toHaveTextContent("Máx. de retrabalho: 5")
    // 5.400.000 ms → 1h30
    expect(painel.getByTestId("task-prop-hard-timeout")).toHaveTextContent("Timeout rígido: 1h 30min")
    expect(painel.getByTestId("task-prop-boot")).toHaveTextContent("Tentativas de boot: 2")
    // Nome resolvido pelo estado de funcionalidades já carregado (sem chamada nova)
    expect(painel.getByTestId("task-prop-funcionalidade")).toHaveTextContent("Funcionalidade: Pagamentos")
    expect(painel.getByTestId("task-prop-external-id")).toHaveTextContent("ID externo: relatorio-mensal-3")
    expect(painel.getByTestId("task-prop-datas")).toHaveTextContent(/Criada em \d{2}\/\d{2}\/\d{4}/)
    expect(painel.getByTestId("task-prop-datas")).toHaveTextContent(/Atualizada em \d{2}\/\d{2}\/\d{4}/)
  })

  it("cai para os campos normalizados da lista quando o motor-detail não traz o fato", async () => {
    globalThis.__bundleMapa = bundleFalso([{
      ...TAREFA_BASE,
      pausada: false,
      pausedAt: null,
      autoStart: true,
      urgente: false,
      maxRework: 7,
      hardTimeoutMs: 90_000,
      bootRetryCount: 0,
      externalId: "lista-externa",
      tipo: "verificacao",
      funcionalidadeId: 999,
    }])
    renderScreen()
    const painel = await abrirDetalhe(90)

    expect(painel.getByTestId("task-prop-pausada")).toHaveTextContent("Não pausada")
    expect(painel.getByTestId("task-prop-autostart")).toHaveTextContent("Início automático: Sim")
    expect(painel.getByTestId("task-prop-urgente")).toHaveTextContent("Urgente: Não")
    expect(painel.getByTestId("task-prop-max-rework")).toHaveTextContent("Máx. de retrabalho: 7")
    expect(painel.getByTestId("task-prop-hard-timeout")).toHaveTextContent("Timeout rígido: 1min")
    expect(painel.getByTestId("task-prop-boot")).toHaveTextContent("Tentativas de boot: 0")
    // Funcionalidade ausente da lista carregada → id preservado como `#999`
    expect(painel.getByTestId("task-prop-funcionalidade")).toHaveTextContent("Funcionalidade: #999")
    expect(painel.getByTestId("task-prop-tipo")).toHaveTextContent("Tipo: verificacao")
    expect(painel.getByTestId("task-prop-external-id")).toHaveTextContent("ID externo: lista-externa")
  })

  it("mostra valores neutros quando nenhuma fonte traz as propriedades (payload legado)", async () => {
    globalThis.__bundleMapa = bundleFalso([{ ...TAREFA_BASE }])
    renderScreen()
    const painel = await abrirDetalhe(90)

    expect(painel.getByTestId("task-propriedades")).toBeInTheDocument()
    expect(painel.getByTestId("task-prop-pausada")).toHaveTextContent("Não pausada")
    expect(painel.getByTestId("task-prop-autostart")).toHaveTextContent("Início automático: —")
    expect(painel.getByTestId("task-prop-urgente")).toHaveTextContent("Urgente: —")
    expect(painel.getByTestId("task-prop-tipo")).toHaveTextContent("Tipo: —")
    expect(painel.getByTestId("task-prop-max-rework")).toHaveTextContent("Máx. de retrabalho: —")
    expect(painel.getByTestId("task-prop-hard-timeout")).toHaveTextContent("Timeout rígido: —")
    expect(painel.getByTestId("task-prop-boot")).toHaveTextContent("Tentativas de boot: 0")
    expect(painel.getByTestId("task-prop-funcionalidade")).toHaveTextContent("Funcionalidade: —")
    expect(painel.getByTestId("task-prop-external-id")).toHaveTextContent("ID externo: —")
  })

  it("reflete imediatamente o clique em Pausar (estado otimista do botão único)", async () => {
    globalThis.__bundleMapa = bundleFalso([{ ...TAREFA_BASE, pausada: false, autoStart: true }])
    renderScreen()
    const painel = await abrirDetalhe(90)

    expect(painel.getByTestId("task-prop-pausada")).toHaveTextContent("Não pausada")
    fireEvent.click(painel.getByTestId("header-btn-pause"))
    // Sem esperar o POST: o bloco já mostra a pausa com a data de "desde".
    await waitFor(() => expect(painel.getByTestId("task-prop-pausada")).toHaveTextContent(/Pausada desde \d{2}\/\d{2}\/\d{4}/))
  })

  it.each([
    { nome: "coluna larga (wide)", wide: true },
    { nome: "Drawer mobile (narrow)", wide: false },
  ])("renderiza o bloco nas duas apresentações — $nome", async ({ wide }) => {
    mockIsWideScreen = wide
    globalThis.__bundleMapa = bundleFalso([{ ...TAREFA_BASE }], {
      detailTask: { pausada: false, autoStart: true, urgente: false, maxRework: 3, hardTimeoutMs: null, bootRetryCount: 0, externalId: null, tipo: "desenvolvimento", funcionalidadeId: null },
    })
    renderScreen()
    const painel = await abrirDetalhe(90)
    expect(painel.getByTestId("task-propriedades")).toBeInTheDocument()
    expect(painel.getByTestId("task-prop-autostart")).toHaveTextContent("Início automático: Sim")
  })
})
