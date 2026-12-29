// @vitest-environment jsdom
/**
 * Cabeçalho limpo do Mapa de agentes — subtarefa 2389 da tarefa 1360
 * (task-p2-1360).
 *
 * Regras verificadas aqui (critérios de aceite da subtarefa):
 *  - o cabeçalho contém SOMENTE título + subtítulo (esquerda) e os botões
 *    "Funcionalidades" e "Nova tarefa" (direita);
 *  - o título ("Mapa de agentes") e o subtítulo não quebram em duas linhas
 *    (white-space: nowrap);
 *  - contagem de tarefas, "executando" e o status de conexão ("Tempo real
 *    conectado") não aparecem mais no cabeçalho — a barra de telemetria é a
 *    única fonte desses dados (sem duplicidade);
 *  - o botão "Funcionalidades" preserva o data-testid btn-funcionalidades.
 *
 * Padrão de mock idêntico ao de OperationMapScreen.controlesTelemetria.test.tsx.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen, { MOTOR_PARADO_FUNDO } from "../OperationMapScreen"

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

function bundleFalso() {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string) => {
        if (path === "/gerenteagentes/tarefas-com-status") {
          return [
            { id: 7, titulo: "Tarefa do mapa 7", status: "running", projetoId: 1, descricao: null, dependsOnTaskId: null, createdAt: "2026-12-26T11:00:00Z", updatedAt: "2026-12-26T11:00:00Z" },
            { id: 8, titulo: "Tarefa do mapa 8", status: "blocked", projetoId: 1, descricao: null, dependsOnTaskId: null, createdAt: "2026-12-26T11:00:00Z", updatedAt: "2026-12-26T11:00:00Z" },
          ]
        }
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
        if (path === "/gerenteagentes/motor-state") return { active: globalThis.__motorAtivoMapa ?? true, monitorActive: true }
        if (path === "/gerenteagentes/motor-activity") return { motor: { isActive: globalThis.__motorAtivoMapa ?? true, isRunning: false }, workers: [] }
        if (method === "GET" && path.endsWith("/subtarefas")) return []
        if (method === "GET" && path.endsWith("/chat")) return []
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
  delete (globalThis as typeof globalThis & { __motorAtivoMapa?: unknown }).__motorAtivoMapa
})

type GlobaisMapa = typeof globalThis & { __bundleMapa?: unknown; __motorAtivoMapa?: boolean }

/** Habilita/desliga o motor nos mocks de /motor-state e /motor-activity. */
function definaMotor(ativo: boolean) {
  ;(globalThis as GlobaisMapa).__bundleMapa = bundleFalso()
  ;(globalThis as GlobaisMapa).__motorAtivoMapa = ativo
}

describe("OperationMapScreen — cabeçalho limpo (subtarefa 2389)", () => {
  it("exibe somente título + subtítulo e as 2 ações principais no cabeçalho", async () => {
    ;(globalThis as GlobaisMapa).__bundleMapa = bundleFalso()
    renderScreen()

    const cabecalho = await screen.findByTestId("operation-map-header")
    const botoes = within(cabecalho).getAllByRole("button")
    expect(botoes).toHaveLength(2)
    expect(within(cabecalho).getByTestId("btn-funcionalidades")).toHaveTextContent("Funcionalidades")
    expect(within(cabecalho).getByRole("button", { name: "Nova tarefa" })).toBeInTheDocument()
    expect(within(cabecalho).getByTestId("operation-map-title")).toHaveTextContent("Mapa de agentes")
    expect(within(cabecalho).getByTestId("operation-map-subtitle")).toHaveTextContent("Controle operacional em tempo real")
  })

  it("não repete contadores nem status de conexão no cabeçalho (vivem na barra de telemetria)", async () => {
    ;(globalThis as typeof globalThis & { __bundleMapa?: unknown }).__bundleMapa = bundleFalso()
    renderScreen()

    const cabecalho = await screen.findByTestId("operation-map-header")
    expect(within(cabecalho).queryByText(/Tempo real conectado|Reconectando/i)).not.toBeInTheDocument()
    expect(within(cabecalho).queryByText(/\btarefas\b/i)).not.toBeInTheDocument()
    expect(within(cabecalho).queryByText(/\bexecutando\b/i)).not.toBeInTheDocument()

    // A barra de telemetria continua sendo a fonte única dos contadores.
    const barra = await screen.findByTestId("cockpit-telemetry-bar")
    expect(within(barra).getByTestId("telemetry-counters-tarefas")).toBeInTheDocument()
    expect(within(barra).getByTestId("telemetry-counters-ativas")).toBeInTheDocument()
  })

  it("mantém título e subtítulo em linha única (white-space: nowrap)", async () => {
    ;(globalThis as typeof globalThis & { __bundleMapa?: unknown }).__bundleMapa = bundleFalso()
    renderScreen()

    const titulo = await screen.findByTestId("operation-map-title")
    const subtitulo = await screen.findByTestId("operation-map-subtitle")
    expect(titulo).toHaveClass("MuiTypography-noWrap")
    expect(subtitulo).toHaveClass("MuiTypography-noWrap")
  })
})

// task-p2-1397 subtarefa 5 — banner '(MOTOR PARADO)' + fundo chamativo quando
// o motor está pausado; nada muda com o motor ativo.
describe("OperationMapScreen — estado do motor pausado (task-p2-1397/2493)", () => {
  it("com motor ATIVO não há banner nem alteração de fundo", async () => {
    definaMotor(true)
    renderScreen()

    const raiz = await screen.findByTestId("operation-map-screen")
    expect(screen.queryByTestId("motor-parado-banner")).not.toBeInTheDocument()
    // Sem fundo aplicado quando o motor está ativo (sx condicional vazio).
    expect(raiz.style.backgroundColor || "").toBe("")
  })

  it("com motor PAUSADO exibe o banner '(MOTOR PARADO)' centralizado e em negrito grande", async () => {
    definaMotor(false)
    renderScreen()

    const banner = await screen.findByTestId("motor-parado-banner")
    expect(banner).toHaveTextContent("(MOTOR PARADO)")
    // Centralizado: alinhamento de texto center na caixa do banner.
    expect(banner.className).toContain("MuiTypography-alignCenter")
    // Negrito + fonte grande (h5, fontWeight 800).
    const texto = within(banner).getByText("(MOTOR PARADO)")
    expect(texto.tagName.toLowerCase()).toBe("h5") // Typography variant h5 renderiza como heading
    expect(texto.className).toContain("MuiTypography-h5")
    expect(texto).toHaveStyle({ fontWeight: 800 })
  })

  it("aplica fundo chamativo escuro (#b91c1c) quando o motor está pausado", async () => {
    definaMotor(false)
    renderScreen()

    const raiz = await screen.findByTestId("operation-map-screen")
    expect(raiz).toHaveStyle({ backgroundColor: MOTOR_PARADO_FUNDO })
  })
})
