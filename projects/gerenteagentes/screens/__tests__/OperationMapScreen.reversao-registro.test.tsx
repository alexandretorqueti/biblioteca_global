// @vitest-environment jsdom
/**
 * Testes da ação discreta "Marcar como revertida" no detalhe do Mapa de
 * Agentes (tarefa reversao-formalizada-tarefas-deployadas-1, subtarefa 4).
 *
 * Contrato exercado aqui (seq 2): POST /api/gerenteagentes/tarefas/:id/reversoes
 * com `{ motivo obrigatório; commit_sha opcional hex ≤64 }`. A UI apenas REGISTRA
 * o fato — nenhum botão/fluxo desta tela dispara deploy ou rollback.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import OperationMapScreen from "../OperationMapScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

vi.mock("@biblioteca-global/api-client", () => ({
  RealtimeClient: class {
    connect(): void { /* no-op nos testes */ }
    close(): void { /* no-op nos testes */ }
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

function tarefaFactory(id: number, titulo: string, status: string): TarefaFake {
  return {
    id,
    titulo,
    status,
    projetoId: 1,
    descricao: null,
    dependsOnTaskId: null,
    createdAt: "2026-12-25T12:00:00Z",
    updatedAt: "2026-12-25T12:00:00Z",
  }
}


/** Bundle fake que captura chamadas HTTP e devolve payloads mínimos válidos. */
function bundleFalso(
  tarefas: TarefaFake[],
  chamadas: Array<{ method: string; path: string; body?: unknown }>,
) {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string, config?: { body?: unknown }) => {
        chamadas.push({ method, path, body: config?.body })
        if (path === "/gerenteagentes/tarefas-com-status") return tarefas
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
        if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: true, task: { status: tarefas[0]?.status ?? "completed" } }
        if (path.endsWith("/subtarefas")) return []
        if (path.endsWith("/chat")) return []
        if (path.endsWith("/reversoes")) return { id: 99, tarefaId: tarefas[0]?.id ?? 7, subtarefaId: null, motivo: "", commitSha: null, registrador: "teste", createdAt: "2026-12-25T12:30:00.000Z", duplicado: false }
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

/** Abre o detalhe da tarefa clicando no marcador do canvas (mesmo padrão dos testes existentes). */
async function abrirDetalhe(taskId: number) {
  await screen.findByTestId(`operation-map-task-${taskId}`)
  fireEvent.click(screen.getByTestId(`operation-map-task-${taskId}`))
  return screen.findByTestId("btn-cancel")
}

describe("OperationMapScreen — registrar reversão formal (subtarefa 4)", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete globalThis.__bundleMapa
  })

  it("exibe a ação discreta 'Marcar como revertida' no detalhe da tarefa sem disparar chamadas extras", async () => {
    const chamadas: Array<{ method: string; path: string; body?: unknown }> = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(7, "Tarefa deployada", "completed")], chamadas)
    renderScreen()
    await abrirDetalhe(7)
    expect(screen.getByTestId("btn-marcar-revertida")).toBeInTheDocument()
    // Nenhuma chamada de reversão/deploy é feita antes do usuário agir.
    expect(chamadas.filter(c => c.path.endsWith("/reversoes"))).toHaveLength(0)
  })

  it("sem motivo não chama a API e exige o campo obrigatório", async () => {
    const chamadas: Array<{ method: string; path: string; body?: unknown }> = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(7, "Tarefa deployada", "completed")], chamadas)
    renderScreen()
    await abrirDetalhe(7)

    await userEvent.click(screen.getByTestId("btn-marcar-revertida"))
    expect(screen.getByTestId("reversao-motivo")).toBeInTheDocument()

    // Motivo em branco → erro local, nenhum POST de reversão.
    await userEvent.click(screen.getByTestId("btn-confirmar-reversao"))
    expect(await screen.findByTestId("reversao-error")).toHaveTextContent(/motivo/i)
    expect(chamadas.filter(c => c.path.endsWith("/reversoes"))).toHaveLength(0)
  })

  it("com motivo registra via POST /tarefas/:id/reversoes e exibe confirmação", async () => {
    const chamadas: Array<{ method: string; path: string; body?: unknown }> = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(8, "Entrega revertida manualmente", "deployed")], chamadas)
    renderScreen()
    await abrirDetalhe(8)

    await userEvent.click(screen.getByTestId("btn-marcar-revertida"))
    await userEvent.type(screen.getByTestId("reversao-motivo"), "Rollback aplicado via infra/deploy.sh em 24/12")
    await userEvent.type(screen.getByTestId("reversao-commit-sha"), "abc123def456")
    await userEvent.click(screen.getByTestId("btn-confirmar-reversao"))

    await waitFor(() => {
      const reversoes = chamadas.filter(c => c.method === "POST" && c.path === "/gerenteagentes/tarefas/8/reversoes")
      expect(reversoes).toHaveLength(1)
      expect(reversoes[0]?.body).toMatchObject({ motivo: "Rollback aplicado via infra/deploy.sh em 24/12", commit_sha: "abc123def456" })
    })
    // Modal fecha e a confirmação de sucesso aparece.
    await waitFor(() => expect(screen.queryByTestId("btn-confirmar-reversao")).not.toBeInTheDocument())
    expect(await screen.findByTestId("reversao-feedback")).toHaveTextContent(/Reversão registrada/i)
  })

  it("commit/sha não-hexadecimal é barrado no cliente sem chamar a API", async () => {
    const chamadas: Array<{ method: string; path: string; body?: unknown }> = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(9, "Tarefa com sha inválido", "deployed")], chamadas)
    renderScreen()
    await abrirDetalhe(9)

    await userEvent.click(screen.getByTestId("btn-marcar-revertida"))
    await userEvent.type(screen.getByTestId("reversao-motivo"), "motivo qualquer")
    await userEvent.type(screen.getByTestId("reversao-commit-sha"), "zzz-nao-e-hex")
    await userEvent.click(screen.getByTestId("btn-confirmar-reversao"))

    expect(await screen.findByTestId("reversao-error")).toHaveTextContent(/hexadecimal/i)
    expect(chamadas.filter(c => c.path.endsWith("/reversoes"))).toHaveLength(0)
  })

  it("nenhuma chamada de deploy/rollback é disparada pelo fluxo de reversão", async () => {
    const chamadas: Array<{ method: string; path: string; body?: unknown }> = []
    globalThis.__bundleMapa = bundleFalso([tarefaFactory(10, "Tarefa sem deploy via UI", "completed")], chamadas)
    renderScreen()
    await abrirDetalhe(10)

    await userEvent.click(screen.getByTestId("btn-marcar-revertida"))
    await userEvent.type(screen.getByTestId("reversao-motivo"), "apenas registro")
    await userEvent.click(screen.getByTestId("btn-confirmar-reversao"))

    await waitFor(() => expect(chamadas.some(c => c.path.endsWith("/reversoes"))).toBe(true))
    // Só o endpoint de registro pode ter sido chamado — nada de deploy/cancel/delete.
    const proibidas = chamadas.filter(c => /\/deploy|\/cancel$/.test(c.path) || (c.method === "DELETE" && !c.path.endsWith("/reversoes")))
    expect(proibidas).toHaveLength(0)
  })
})
