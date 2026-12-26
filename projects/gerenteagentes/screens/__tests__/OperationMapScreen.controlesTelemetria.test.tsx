// @vitest-environment jsdom
/**
 * Controles do operador (motor e monitor) migrados do cabeçalho para o
 * controls-group da barra de telemetria — subtarefa 2388 da tarefa 1360
 * (task-p2-1360).
 *
 * Regras verificadas aqui (critérios de aceite da subtarefa):
 *  - a barra de telemetria exibe exatamente 2 botões de controle (motor, monitor),
 *    um por serviço, com rótulo/ação contextuais (pausar quando ativo /
 *    ativar quando pausado);
 *  - nenhum botão de pausar/ativar permanece no cabeçalho (nem o rótulo
 *    'Monitor: ativo/pausado');
 *  - as MESMAS rotas de antes são invocadas (tarefas/pause-all · tarefas/resume-all ·
 *    motor-monitor/pause · motor-monitor/resume) e os botões ficam desabilitados
 *    enquanto a ação está em curso (bulkAction !== null).
 *
 * Padrão de mock idêntico ao de OperationMapScreen.badge-sem-atividade.test.tsx:
 * bundle/http falso via globalThis.__bundleMapa + RealtimeClient no-op.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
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
    }
    connect(): void { /* no-op nos testes */ }
    close(): void { /* no-op nos testes */ }
  },
}))

const TAREFA_ID = 7

function tarefaFactory(id: number) {
  return {
    id,
    titulo: `Tarefa do mapa ${id}`,
    status: "running",
    projetoId: 1,
    descricao: null,
    dependsOnTaskId: null,
    createdAt: "2026-12-26T11:00:00Z",
    updatedAt: "2026-12-26T11:00:00Z",
  }
}

interface EstadoMotor {
  active: boolean
  monitorActive: boolean
}

interface OpcoesBundle {
  motorState?: EstadoMotor
  chamadas?: string[]
  /** Rota POST que fica pendente (para provar o disabled durante bulkAction). */
  pendenteEm?: string
}

function bundleFalso(opcoes: OpcoesBundle = {}) {
  let estado: EstadoMotor = { ...(opcoes.motorState ?? { active: true, monitorActive: true }) }
  let liberarPendente: (() => void) | null = null

  return {
    getAccessToken: () => "token-de-teste",
    liberarPendente: () => liberarPendente?.(),
    http: {
      request: async (method: string, path: string) => {
        opcoes.chamadas?.push(`${method} ${path}`)
        if (method === "POST" && opcoes.pendenteEm === path) {
          await new Promise<void>((resolve) => { liberarPendente = resolve })
        }
        if (path === "/gerenteagentes/tarefas-com-status") return [tarefaFactory(TAREFA_ID)]
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
        if (path === "/gerenteagentes/motor-state") return estado
        if (path === "/gerenteagentes/motor-activity") return { motor: { isActive: estado.active, isRunning: false }, workers: [] }
        if (path === "/gerenteagentes/tarefas/pause-all") { estado = { ...estado, active: false }; return estado }
        if (path === "/gerenteagentes/tarefas/resume-all") { estado = { ...estado, active: true }; return estado }
        if (path === "/gerenteagentes/motor-monitor/pause") { estado = { ...estado, monitorActive: false }; return { active: false } }
        if (path === "/gerenteagentes/motor-monitor/resume") { estado = { ...estado, monitorActive: true }; return { active: true } }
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

afterEach(() => {
  delete (globalThis as typeof globalThis & { __bundleMapa?: unknown }).__bundleMapa
})

describe("OperationMapScreen — controles Motor/Monitor na barra de telemetria", () => {
  it("exibe exatamente 2 botões de controle na barra e nenhum no cabeçalho", async () => {
    ;(globalThis as typeof globalThis & { __bundleMapa?: unknown }).__bundleMapa = bundleFalso()
    renderScreen()

    const barra = await screen.findByTestId("cockpit-telemetry-bar")
    const grupo = within(barra).getByTestId("telemetry-controls-group")
    expect(within(grupo).getAllByRole("button")).toHaveLength(2)

    // Estado inicial do mock: motor e monitor ativos → um "Pausar" por serviço.
    expect(screen.getByTestId("btn-motor-pause")).toHaveTextContent("⏸ Pausar motor")
    expect(screen.getByTestId("btn-monitor-pause")).toHaveTextContent("⏸ Pausar monitor")

    // Os 4 botões antigos e o rótulo de estado saíram do cabeçalho.
    expect(screen.queryByText("Pausar Motor")).not.toBeInTheDocument()
    expect(screen.queryByText("Ativar Motor")).not.toBeInTheDocument()
    expect(screen.queryByText("Pausar Monitor")).not.toBeInTheDocument()
    expect(screen.queryByText("Ativar Monitor")).not.toBeInTheDocument()
    expect(screen.queryByTestId("monitor-state-label")).not.toBeInTheDocument()

    // As ações principais do cabeçalho seguem no lugar.
    expect(screen.getByTestId("btn-funcionalidades")).toBeInTheDocument()
  })

  it("pausa o motor pela rota canônica (POST tarefas/pause-all) e alterna o botão para Ativar", async () => {
    const chamadas: string[] = []
    ;(globalThis as typeof globalThis & { __bundleMapa?: unknown }).__bundleMapa = bundleFalso({ chamadas })
    renderScreen()

    await screen.findByTestId("cockpit-telemetry-bar")
    fireEvent.click(screen.getByTestId("btn-motor-pause"))

    await waitFor(() => expect(chamadas).toContain("POST /gerenteagentes/tarefas/pause-all"))
    const botao = await screen.findByTestId("btn-motor-resume")
    expect(botao).toHaveTextContent("▶ Ativar motor")
    expect(screen.queryByTestId("btn-motor-pause")).not.toBeInTheDocument()
  })

  it("pausa o monitor pela rota canônica (POST motor-monitor/pause) e alterna o botão para Ativar", async () => {
    const chamadas: string[] = []
    ;(globalThis as typeof globalThis & { __bundleMapa?: unknown }).__bundleMapa = bundleFalso({ chamadas })
    renderScreen()

    await screen.findByTestId("cockpit-telemetry-bar")
    fireEvent.click(screen.getByTestId("btn-monitor-pause"))

    await waitFor(() => expect(chamadas).toContain("POST /gerenteagentes/motor-monitor/pause"))
    const botao = await screen.findByTestId("btn-monitor-resume")
    expect(botao).toHaveTextContent("▶ Ativar monitor")
    expect(screen.queryByTestId("btn-monitor-pause")).not.toBeInTheDocument()
  })

  it("com serviços pausados no /motor-state, os botões já nascem como Ativar e chamam as rotas de retomada", async () => {
    const chamadas: string[] = []
    ;(globalThis as typeof globalThis & { __bundleMapa?: unknown }).__bundleMapa = bundleFalso({
      chamadas,
      motorState: { active: false, monitorActive: false },
    })
    renderScreen()

    await screen.findByTestId("cockpit-telemetry-bar")
    const motor = await screen.findByTestId("btn-motor-resume")
    const monitor = screen.getByTestId("btn-monitor-resume")
    expect(motor).toHaveTextContent("▶ Ativar motor")
    expect(monitor).toHaveTextContent("▶ Ativar monitor")

    fireEvent.click(motor)
    await waitFor(() => expect(chamadas).toContain("POST /gerenteagentes/tarefas/resume-all"))

    fireEvent.click(screen.getByTestId("btn-monitor-resume"))
    await waitFor(() => expect(chamadas).toContain("POST /gerenteagentes/motor-monitor/resume"))
  })

  it("desabilita os 2 controles enquanto a ação do operador está em curso", async () => {
    const bundle = bundleFalso({ pendenteEm: "/gerenteagentes/tarefas/pause-all" })
    ;(globalThis as typeof globalThis & { __bundleMapa?: unknown }).__bundleMapa = bundle
    renderScreen()

    await screen.findByTestId("cockpit-telemetry-bar")
    fireEvent.click(screen.getByTestId("btn-motor-pause"))

    await waitFor(() => expect(screen.getByTestId("btn-motor-pause")).toBeDisabled())
    expect(screen.getByTestId("btn-monitor-pause")).toBeDisabled()

    bundle.liberarPendente()
    await screen.findByTestId("btn-motor-resume")
  })
})
