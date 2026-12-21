// @vitest-environment jsdom
/**
 * Testes do badge informativo "Sem atividade há Xmin / retomada n/2" na tela
 * do Mapa de agentes (tarefa task-p2-panel-badge — subtarefa 3).
 *
 * Padrão idêntico ao de OperationMapScreen.test.tsx: bundle/http falso via
 * globalThis.__bundleMapa + RealtimeClient no-op. O payload de `workers` em
 * GET /gerenteagentes/motor-activity leva os campos ADITIVOS da subtarefa 1
 * (`lastActivityAt`, `budgetResumeCount`, `lastFailureSignature`) e a faixa de
 * status deve derivar o badge apenas quando houver worker ATIVO (lease vivo)
 * com a última atividade parada acima do limiar de 10 minutos.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

/** WebSocket não existe em jsdom; o componente só precisa de connect/close. */
vi.mock("@biblioteca-global/api-client", () => ({
  RealtimeClient: class {
    options: { channel?: string; onMessage?: (message: unknown) => void }
    constructor(options: { channel?: string; onMessage?: (message: unknown) => void }) {
      this.options = options
      const state = globalThis as typeof globalThis & { __mapRealtimeInstances?: Array<{ options: typeof options }> }
      ;(state.__mapRealtimeInstances ??= []).push({ options })
    }
    connect(): void { /* no-op nos testes */ }
    close(): void { /* no-op nos testes */ }
  },
}))

interface TarefaFake {
  id: number
  titulo: string
  status: string
  projetoId: number
  descricao: null | string | undefined
  dependsOnTaskId: null | number | undefined
  createdAt: string
  updatedAt: string
}

function tarefaFactory(id: number): TarefaFake {
  return {
    id,
    titulo: `Tarefa do mapa ${id}`,
    status: "running",
    projetoId: 1,
    descricao: null,
    dependsOnTaskId: null,
    createdAt: "2026-12-21T15:00:00Z",
    updatedAt: "2026-12-21T15:00:00Z",
  }
}

/** Payload de worker aceito pela faixa (contrato additivo da subtarefa 1). */
type WorkerPayload = {
  role?: string
  active?: boolean
  model?: string | null
  taskId?: string | null
  subtaskId?: number | null
  phase?: string | null
  lastActivityAt?: number | null
  budgetResumeCount?: number | null
  lastFailureSignature?: string | null
}

/** Worker developer ativo com campos aditivos opcionais (contrato da subtarefa 1). */
function workerDeveloper(sobrescritas?: Partial<WorkerPayload>): WorkerPayload {
  return {
    role: "developer",
    active: true,
    model: "vllm/qwen4-35b-a3b",
    taskId: "912",
    subtaskId: 2303,
    phase: "executing",
    ...sobrescritas,
  }
}

const TAREFA_ID = 7

/** Bundle falso no padrão de OperationMapScreen.test.tsx; workers parametrizável.
 * Atribuição shape-wise ao campo não tipado `globalThis.__bundleMapa`, igual aos
 * demais testes de screens (sem declaração global própria). */
function bundleFalso(workers: unknown[], chamadas?: string[]) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string) => {
        chamadas?.push(`${method} ${path}`)
        if (path === "/gerenteagentes/tarefas-com-status") return [tarefaFactory(TAREFA_ID)]
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
        if (path === "/gerenteagentes/motor-activity") return { motor: { isActive: true, isRunning: false }, workers }
        if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: false, message: "Não enviada" }
        if (path.endsWith("/subtarefas")) return []
        if (path.endsWith("/chat")) return []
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

/** Aguarda o loadActivity ter sido de fato consumido pelo componente. */
async function aguardarCargaDeAtividade(chamadas: string[]) {
  await waitFor(() => expect(chamadas.some(c => c.startsWith("GET /gerenteagentes/motor-activity"))).toBe(true))
  // Flush dos microtasks restantes para os setState da resposta assentarem.
  await act(async () => { await Promise.resolve() })
}

afterEach(() => {
  delete globalThis.__bundleMapa
})

describe("OperationMapScreen — badge 'sem atividade há Xmin' na faixa de agentes", () => {
  it("exibe o badge quando a execução está com lease vivo e parada acima do limiar, com sufixo de retomada", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso(
      [workerDeveloper({ lastActivityAt: Date.now() - (45 * 60_000 + 30_000), budgetResumeCount: 1, lastFailureSignature: "context_compaction" })],
      chamadas,
    )
    renderScreen()
    await aguardarCargaDeAtividade(chamadas)

    const container = screen.getByTestId("badge-sem-atividade")
    expect(container).toBeInTheDocument()
    const chip = screen.getByTestId("badge-sem-atividade-developer")
    expect(chip).toHaveTextContent(/Sem atividade há \d+min/)
    expect(chip).toHaveTextContent("(retomada 1/2)")
    // Estado normal preservado: a faixa continua no ar com os demais elementos.
    expect(screen.getByTestId("agent-status-strip")).toBeInTheDocument()
    expect(screen.getByTestId("motor-state-box")).toBeInTheDocument()
  })

  it("não exibe o badge quando não há budgetResumeCount disponível (sem sufixo)", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([workerDeveloper({ lastActivityAt: Date.now() - (20 * 60_000), budgetResumeCount: null })], chamadas)
    renderScreen()
    await aguardarCargaDeAtividade(chamadas)

    const chip = screen.getByTestId("badge-sem-atividade-developer")
    expect(chip).toHaveTextContent(/^Sem atividade há \d+min$/)
    expect(chip.textContent).not.toContain("retomada")
  })

  it("some automaticamente quando a execução drena (workers ativos somem do payload)", async () => {
    const chamadas: string[] = []
    // Cenário anterior tinha badge; agora GET /motor-activity devolve workers vazios.
    globalThis.__bundleMapa = bundleFalso([], chamadas)
    renderScreen()
    await aguardarCargaDeAtividade(chamadas)

    expect(screen.queryByTestId("badge-sem-atividade")).not.toBeInTheDocument()
  })

  it("não exibe o badge no estado normal (running com atividade recente)", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([workerDeveloper({ lastActivityAt: Date.now() - 30_000, budgetResumeCount: null })], chamadas)
    renderScreen()
    await aguardarCargaDeAtividade(chamadas)

    // Prova de que o payload foi consumido (código da tarefa aparece)…
    await screen.findByTestId("agent-task-code-developer")
    // …e ainda assim não há badge para atividade dentro do limiar.
    expect(screen.queryByTestId("badge-sem-atividade")).not.toBeInTheDocument()
  })

  it("não exibe o badge para worker inativo mesmo com última atividade antiga", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([workerDeveloper({ active: false, lastActivityAt: Date.now() - (6 * 60 * 60_000), budgetResumeCount: 2 })], chamadas)
    renderScreen()
    await aguardarCargaDeAtividade(chamadas)

    expect(screen.queryByTestId("badge-sem-atividade")).not.toBeInTheDocument()
  })

  it("não exibe o badge quando faltam dados da sessão (lastActivityAt ausente)", async () => {
    const chamadas: string[] = []
    globalThis.__bundleMapa = bundleFalso([workerDeveloper({ lastActivityAt: null, budgetResumeCount: null })], chamadas)
    renderScreen()
    await aguardarCargaDeAtividade(chamadas)

    expect(screen.queryByTestId("badge-sem-atividade")).not.toBeInTheDocument()
  })
})
