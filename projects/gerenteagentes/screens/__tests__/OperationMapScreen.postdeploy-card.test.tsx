// @vitest-environment jsdom
/**
 * Integração do card 'Pós Deploy' na faixa de status (task-p2-1397/2491):
 * o OperationMapScreen consome o bloco ADITIVO `postDeploy` do GET
 * /motor-activity e do payload realtime motor.activity.updated — sem estado
 * local derivado. Cobre: carga inicial via polling/mock REST, transição em
 * tempo real (início → espera → fim) e degradação para payloads antigos sem o bloco.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

const realtime = vi.hoisted(() => ({
  clients: [] as Array<{ key: string; onMessage?: (message: unknown) => void }>,
}))

vi.mock("@biblioteca-global/api-client", () => ({
  RealtimeClient: class {
    constructor(options: { channel?: string; taskId?: number; onMessage?: (message: unknown) => void }) {
      const key = options.channel ?? `task:${options.taskId}`
      realtime.clients.push({ key, onMessage: options.onMessage })
    }
    connect(): void { /* no-op */ }
    close(): void { /* no-op */ }
  },
}))

function tarefaFactory(id: number): Record<string, unknown> {
  return { id, titulo: `Tarefa ${id}`, status: "planned", projetoId: 1, descricao: null, dependsOnTaskId: null, createdAt: "2026-12-29T12:00:00Z", updatedAt: "2026-12-29T12:00:00Z" }
}

/** Bundle falso com bloco postDeploy parametrizável no /motor-activity. */
function bundleFalso(postDeployRestaurante: unknown | undefined) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (_method: string, path: string) => {
        if (path === "/gerenteagentes/tarefas-com-status") return [tarefaFactory(7)]
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
        if (path === "/gerenteagentes/motor-activity") {
          const base = { motor: { isActive: true, isRunning: false }, workers: [] }
          // Payload ANTIGO sem o bloco postDeploy é representado por undefined.
          return postDeployRestaurante === undefined ? base : { ...base, postDeploy: postDeployRestaurante }
        }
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

async function aguardarCarga(chamadas?: string[]) {
  await waitFor(() => expect(screen.getByTestId("agent-status-strip")).toBeInTheDocument())
  await act(async () => { await Promise.resolve() })
  void chamadas
}

/** Injeta motor.activity.updated no canal map, como o servidor faz. */
function emitirMotorActivity(payload: Record<string, unknown>) {
  realtime.clients.findLast(client => client.key === "map")?.onMessage?.({
    type: "event",
    event: { type: "motor.activity.updated", projectId: 1, occurredAt: "2026-12-29T12:05:00Z", payload },
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  delete globalThis.__bundleMapa
  realtime.clients.length = 0
})

describe("OperationMapScreen — card Pós Deploy via /motor-activity e realtime", () => {
  it("carga inicial exibe a próxima tarefa em espera quando postDeploy=waiting_motor", async () => {
    globalThis.__bundleMapa = bundleFalso({ state: "waiting_motor", taskId: "1401", batchId: "b-9" })
    renderScreen()
    await aguardarCarga()

    const card = screen.getByTestId("agent-status-postdeploy")
    expect(card).toHaveAttribute("data-state", "waiting_motor")
    expect(screen.getByTestId("agent-task-code-postdeploy")).toHaveTextContent("#1401")
    expect(screen.getByTestId("postdeploy-waiting-message").textContent).toBe("aguardando repouso do motor")
  })

  it("payload antigo sem o bloco postDeploy degrada para 'sem tarefas pendentes'", async () => {
    globalThis.__bundleMapa = bundleFalso(undefined)
    renderScreen()
    await aguardarCarga()

    // O card continua presente (layout consistente), no estado vazio normal.
    expect(screen.getByTestId("postdeploy-idle-message")).toHaveTextContent("sem tarefas pendentes")
  })

  it("realtime propaga início/fim/pausa: working → waiting_motor → idle", async () => {
    globalThis.__bundleMapa = bundleFalso({ state: "idle", taskId: null })
    renderScreen()
    await aguardarCarga()

    // Início do pós-deploy: mostra a tarefa corrente em verificação.
    emitirMotorActivity({ motor: { isActive: true, isRunning: false }, workers: [], postDeploy: { state: "working", taskId: "1397" } })
    await waitFor(() => expect(screen.getByTestId("agent-status-postdeploy")).toHaveAttribute("data-state", "working"))
    expect(screen.getByTestId("agent-task-code-postdeploy")).toHaveTextContent("#1397")

    // Pausa pelo yield do motor com pendência restante: cor chamativa + frase exata.
    emitirMotorActivity({ motor: { isActive: true, isRunning: true }, workers: [], postDeploy: { state: "waiting_motor", taskId: "1402" } })
    await waitFor(() => expect(screen.getByTestId("postdeploy-waiting-message").textContent).toBe("aguardando repouso do motor"))
    expect(screen.getByTestId("agent-task-code-postdeploy")).toHaveTextContent("#1402")

    // Fim da pendência (motor retomado e fila drenada): volta ao vazio normal.
    emitirMotorActivity({ motor: { isActive: true, isRunning: false }, workers: [], postDeploy: { state: "idle", taskId: null } })
    await waitFor(() => expect(screen.getByTestId("postdeploy-idle-message")).toBeInTheDocument())
    expect(screen.queryByTestId("postdeploy-waiting-message")).not.toBeInTheDocument()
  })
})
