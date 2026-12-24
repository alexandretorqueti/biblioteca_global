// @vitest-environment jsdom
/**
 * Seção "Resolvido pelo Monitor" no detalhe da tarefa (task-p2-1180, subtarefa 7).
 *
 * Valida:
 * - tarefa com soluções aplicadas exibe a seção com badge, resumo da solução,
 *   id do catálogo e a marcação "já resolvia este problema N vezes" quando
 *   `used_existing=1`;
 * - SEMÂNTICA DO CHIP (tarefa monitor-solucoes-contagem-reuso-1, subtarefa 4):
 *   o número exibido são as resoluções ANTERIORES desta classe, EXCLUINDO a
 *   ocorrência atual — deriva de `resolved_count - used_existing` (campo
 *   aditivo `resolucoes_anteriores` do endpoint tem precedência); classes
 *   recorrentes agregadas pelas subtarefas 1–3 passam a exibir valores >1;
 * - contagem anterior zero não renderiza chip (o texto "0 vezes" seria falso);
 * - tarefa sem registros NÃO exibe a seção (GET .../tarefas/:id/solucoes vazio);
 * - os dados vêm exclusivamente do endpoint do catálogo (sem duplicação local).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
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

interface TarefaFake {
  id: number
  titulo: string
  status: string
  projetoId: number
  descricao: string | null
  dependsOnTaskId: number | null
  createdAt: string
  updatedAt: string
}

function tarefaFactory(id: number): TarefaFake {
  return {
    id,
    titulo: `Tarefa ${id}`,
    status: "completed",
    projetoId: 1,
    descricao: null,
    dependsOnTaskId: null,
    createdAt: "2026-12-01T12:00:00Z",
    // id 7 é a mais recente — seleção inicial cai nela.
    updatedAt: id === 7 ? "2026-12-01T15:00:00Z" : "2026-12-01T13:00:00Z",
  }
}

/**
 * Classes recorrentes reais pós-consolidação (subtarefa 3 da tarefa): os ids
 * legados 18/21/23/25 viram UMA linha com resolved_count=4. A aplicação atual
 * é um reuso (`used_existing=1`) ⇒ o chip deve mostrar 3 resoluções anteriores.
 */
const SOLUCAO_RECORRENTE_APLICACAO = {
  id: 12,
  solution_id: 9,
  task_id: "7",
  subtask_id: null,
  used_existing: 1,
  applied_at: "2026-12-02T10:00:00Z",
  error_summary: "sessão DEV esgotou contexto/sem ::DONE::",
  solution_summary: "reexecutar subtarefa em sessão nova, sem reler arquivos inteiros",
  category: "development_completion_protocol_exhausted",
  agent_name: "bibliotecaglobal",
  model: "gpt-5.6-sol",
  resolved_by_agent: "bibliotecaglobal",
  resolved_by_model: "gpt-5.6-sol",
  // Linha agregada pós-consolidação (subtarefa 3): contagem TOTAL da classe.
  resolved_count: 4,
} as const

/**
 * Linha consolidada que o endpoint devolve COM o campo aditivo calculado no SQL:
 * resoluções anteriores EXCLUINDO a ocorrência atual.
 */
const SOLUCAO_RECORRENTE_COM_CAMPO_ADITIVO = {
  ...SOLUCAO_RECORRENTE_APLICACAO,
  resolved_count: 5,
  resolucoes_anteriores: 4,
}

/** Aplicação de descoberta (não reuso) — não exibe chip de reuso. */
const SOLUCAO_DESCOBERTA_APLICACAO = {
  ...SOLUCAO_RECORRENTE_APLICACAO,
  id: 13,
  used_existing: 0,
}

const SOLUCOES_TAREFA_7 = [
  {
    id: 11,
    solution_id: 7,
    task_id: "7",
    subtask_id: 900,
    used_existing: 1,
    applied_at: "2026-12-01T14:00:00Z",
    error_summary: "deploy falhou na migration 0005 (sintaxe)",
    solution_summary: "corrigir sintaxe da migration 0005 e reexecutar o deploy",
    category: "deploy_failed",
    agent_name: "bibliotecaglobal",
    model: "gpt-5.6-sol",
    resolved_by_agent: "bibliotecaglobal",
    resolved_by_model: "gpt-5.6-sol",
    resolved_count: 3,
    last_resolved_at: "2026-12-01T14:00:00Z",
  },
]

/** Bundle fake: registra chamadas e responde o contrato do catálogo. */
function bundleFalso(tarefas: TarefaFake[], chamadas: string[]) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string, config?: { body?: unknown }) => {
        chamadas.push(`${method} ${path}`)
        if (path === "/gerenteagentes/tarefas-com-status") return tarefas
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
        if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: true, task: { status: "completed", title: "Tarefa" } }
        if (path.endsWith("/subtarefas")) return []
        if (path.endsWith("/chat")) return []
        if (path.startsWith("/gerenteagentes/motor-v3/tarefas/")) {
          // Tarefa 8 nunca tem soluções; a tarefa 7 usa a lista padrão ou a
          // variante injetada pelo teste via __solucoesTarefa7.
          if (!path.includes("/7/solucoes")) return { items: [] }
          const variante = globalThis.__solucoesTarefa7
          return Array.isArray(variante) ? { items: variante } : { items: SOLUCOES_TAREFA_7 }
        }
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

declare global {
  var __solucoesTarefa7: unknown[] | undefined
}

beforeEach(() => {
  globalThis.__bundleMapa = undefined
  globalThis.__solucoesTarefa7 = undefined
})

afterEach(() => {
  delete globalThis.__bundleMapa
  delete globalThis.__solucoesTarefa7
})

describe("OperationMapScreen — seção Resolvido pelo Monitor", () => {
  it("exibe badge, resumo, id do catálogo e reuso quando há soluções registradas", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(7)], chamadas)
    renderScreen()

    await screen.findByTestId("operation-map-task-7")
    fireEvent.click(screen.getByTestId("operation-map-task-7"))

    const section = await screen.findByTestId("monitor-solucoes-section")
    expect(section).toBeInTheDocument()
    expect(screen.getByText("Resolvido pelo Monitor")).toBeInTheDocument()
    expect(screen.getByTestId("monitor-solucoes-badge")).toBeInTheDocument()
    expect(screen.getByTestId("monitor-solucao-catalogo-11")).toHaveTextContent("catálogo #7")
    expect(screen.getByTestId("monitor-solucao-resumo-11")).toHaveTextContent(
      "corrigir sintaxe da migration 0005 e reexecutar o deploy",
    )
    // Semântica subtarefa 4: com used_existing=1 a ocorrência atual não conta —
    // resolved_count=3 exibe 2 resoluções anteriores.
    expect(screen.getByTestId("monitor-solucao-reuso-11")).toHaveTextContent("já resolvia este problema 2 vezes")

    // Fonte única: os dados vêm apenas do endpoint do catálogo (sem duplicar chamada).
    expect(chamadas.filter(c => c === "GET /gerenteagentes/motor-v3/tarefas/7/solucoes")).toHaveLength(1)
  })

  it("não exibe a seção quando a tarefa não possui soluções registradas", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(7), tarefaFactory(8)], chamadas)
    renderScreen()

    // Seleção inicial: tarefa 7 (concluída mais recente) — tem soluções.
    await screen.findByTestId("operation-map-task-7")
    fireEvent.click(screen.getByTestId("operation-map-task-7"))
    await screen.findByTestId("monitor-solucoes-section")

    // Troca para a tarefa 8 — sem registro: a seção some.
    fireEvent.click(screen.getByTestId("operation-map-task-8"))
    await waitFor(() => expect(screen.queryByTestId("monitor-solucoes-section")).not.toBeInTheDocument())
    expect(chamadas).toContain("GET /gerenteagentes/motor-v3/tarefas/8/solucoes")
  })
})

describe("OperationMapScreen — semântica do chip de reuso (subtarefa 4)", () => {
  /** Renderiza e seleciona a tarefa 7 com as soluções informadas. */
  async function renderizarComSolucoes(solucoes: unknown[]) {
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(7)], [])
    globalThis.__solucoesTarefa7 = solucoes
    renderScreen()
    await screen.findByTestId("operation-map-task-7")
    fireEvent.click(screen.getByTestId("operation-map-task-7"))
    const section = await screen.findByTestId("monitor-solucoes-section")
    return section
  }

  it("classe recorrente agregada exibe 'já resolvia este problema N vezes' >1 descontando a ocorrência atual", async () => {
    // ids legados 18/21/23/25 consolidados numa linha com resolved_count=4;
    // a aplicação atual é um reuso ⇒ anteriores = 4 - 1 = 3.
    await renderizarComSolucoes([SOLUCAO_RECORRENTE_APLICACAO])
    expect(screen.getByTestId("monitor-solucao-reuso-12")).toHaveTextContent(
      "já resolvia este problema 3 vezes",
    )
  })

  it("campo aditivo resolucoes_anteriores do endpoint tem precedência sobre o cálculo local", async () => {
    await renderizarComSolucoes([SOLUCAO_RECORRENTE_COM_CAMPO_ADITIVO])
    expect(screen.getByTestId("monitor-solucao-reuso-12")).toHaveTextContent(
      "já resolvia este problema 4 vezes",
    )
  })

  it("resolução anterior zero não exibe chip (o texto '0 vezes' seria falso)", async () => {
    await renderizarComSolucoes([{ ...SOLUCAO_RECORRENTE_APLICACAO, id: 14, resolved_count: 1 }])
    expect(screen.queryByTestId("monitor-solucao-reuso-14")).not.toBeInTheDocument()
    // A seção continua existindo — só o chip de reuso some.
    expect(screen.getByTestId("monitor-solucao-catalogo-14")).toBeInTheDocument()
  })

  it("aplicação de descoberta (used_existing=0) não exibe chip mesmo com contagem >1", async () => {
    await renderizarComSolucoes([SOLUCAO_DESCOBERTA_APLICACAO])
    expect(screen.queryByTestId("monitor-solucao-reuso-13")).not.toBeInTheDocument()
    expect(screen.getByTestId("monitor-solucao-resumo-13")).toBeInTheDocument()
  })
})
