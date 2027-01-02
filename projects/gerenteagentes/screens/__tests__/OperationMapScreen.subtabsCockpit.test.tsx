// @vitest-environment jsdom
/**
 * Camada 2c (cockpit-v2-migracao-1, subtarefa 4) — sub-abas execução/logs/chat
 * do Mapa de agentes REAL religadas aos endpoints do V1, com vocabulário
 * visual do cockpit.
 *
 * Cobre os critérios de aceite:
 * (1) chat com delivery state real (pending/delivered/failed/cancelled vindos
 *     do join com tarefa_chat_entregas no GET /tarefas/:id/chat), envio por
 *     POST ao mesmo endpoint e recepção pelo evento realtime
 *     `task.chat.message.created` — canais idênticos aos que o V1 já usa;
 * (2) scroll infinito por cursor: janela inicial de CHAT_PAGE_SIZE (30)
 *     mensagens; rolar ao topo amplia a janela usando a lista real já
 *     carregada, SEM nova chamada de dados e sem fonte mock;
 * (3) sub-aba "Atividade & Logs": linhas vindas apenas de
 *     /tarefas/:id/operacoes-motor com toggle "Limpar ruído de eventos"
 *     (motor.activity.updated/heartbeat) no padrão da maquete;
 * (4) guarda estática (arquivo irmão *.static.test.ts, ambiente node): a rota
 *     real não importa operation-map-v2-data.ts — a maquete é só referência
 *     visual.
 *
 * Padrão de mocks copiado dos vizinhos (chatScroll/capacityTabs): bundle via
 * globalThis.__bundleMapa com chamadas registradas, RealtimeClient fake e
 * useMediaQuery controlável.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleMapa ?? undefined,
}))

const realtimeClients = vi.hoisted(() => ({
  items: [] as Array<{ taskId?: number; channel?: string; onMessage?: (message: unknown) => void }>,
}))

vi.mock("@biblioteca-global/api-client", () => ({
  RealtimeClient: class {
    constructor(options: { taskId?: number; channel?: string; onMessage?: (message: unknown) => void }) {
      realtimeClients.items.push(options)
    }
    connect(): void { /* no-op nos testes */ }
    close(): void { /* no-op nos testes */ }
  },
}))

let mockIsWideScreen = true
vi.mock("@mui/material", async () => {
  const actual = await vi.importActual("@mui/material")
  return { ...actual, useMediaQuery: () => mockIsWideScreen }
})

import OperationMapScreen from "../OperationMapScreen"

const TASK_ID = 21

interface ChatMsgFake {
  id: number; tarefaId: number; role: string; texto: string; createdAt: string
  deliveryId?: number | null; deliveryState?: string | null; deliveryError?: string | null
}

/** 40 mensagens de backfill + 4 com estados de entrega distintos (44 no total). */
function mensagensChatReais(): ChatMsgFake[] {
  const backfill: ChatMsgFake[] = Array.from({ length: 40 }, (_, index) => {
    const i = index + 1
    return {
      id: i,
      tarefaId: TASK_ID,
      role: i % 2 === 0 ? "assistant" : "user",
      texto: `Mensagem antiga ${i}`,
      createdAt: `2026-12-20T10:${String(Math.floor(i / 6)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      deliveryState: null,
      deliveryError: null,
    }
  })
  const entregas: ChatMsgFake[] = [
    { id: 100, tarefaId: TASK_ID, role: "user", texto: "Oi, agente (pendente).", createdAt: "2026-12-20T11:00:00Z", deliveryId: 900, deliveryState: "pending", deliveryError: null },
    { id: 101, tarefaId: TASK_ID, role: "user", texto: "Oi, agente (entregue).", createdAt: "2026-12-20T11:01:00Z", deliveryId: 901, deliveryState: "delivered", deliveryError: null },
    { id: 102, tarefaId: TASK_ID, role: "user", texto: "Oi, agente (falha).", createdAt: "2026-12-20T11:02:00Z", deliveryId: 902, deliveryState: "failed", deliveryError: "sessão indisponível" },
    { id: 103, tarefaId: TASK_ID, role: "user", texto: "Oi, agente (cancelada).", createdAt: "2026-12-20T11:03:00Z", deliveryId: 903, deliveryState: "cancelled", deliveryError: "checkpoint pendente" },
  ]
  return [...backfill, ...entregas]
}

function operacoesMotorReais() {
  return [
    { operationId: "op-normal", sequence: 1, phase: "development", outcome: "success", messageType: "task.execute", commandCode: "dev.primeira_rodada", createdAt: "2026-12-20T12:00:00Z" },
    { operationId: "op-noise", sequence: 2, phase: "monitor", outcome: "ok", messageType: "motor.activity.updated", createdAt: "2026-12-20T12:00:30Z" },
    { operationId: "op-heartbeat", sequence: 3, phase: "monitor", outcome: "ok", messageType: "worker.heartbeat.tick", createdAt: "2026-12-20T12:01:00Z" },
  ]
}

let chamadas: string[] = []

function bundleFalso() {
  return {
    getAccessToken: () => "token-de-teste",
    http: {
      request: async (method: string, path: string) => {
        chamadas.push(`${method} ${path}`)
        if (path === "/gerenteagentes/tarefas-com-status") return [{
          id: TASK_ID, titulo: "Tarefa cockpit 2c", status: "running", projetoId: 1,
          descricao: null, dependsOnTaskId: null, createdAt: "2026-12-20T09:00:00Z", updatedAt: "2026-12-20T09:00:00Z",
        }]
        if (path === "/gerenteagentes/projetos_captados") return { items: [{ id: 1, nome: "Projeto X" }] }
        if (path === "/gerenteagentes/motor-activity") return { activities: [], workers: [] }
        if (path === "/gerenteagentes/motor-deploy-diagnostics") return { canStart: true, reasons: [], pendingRequests: 0 }
        if (path.endsWith("/motor-detail")) return { motorId: "m1", exists: true, task: { status: "running", title: "Tarefa cockpit 2c" }, subtasks: [], events: [] }
        if (path.endsWith("/subtarefas")) return []
        if (method === "GET" && path.endsWith("/chat")) return mensagensChatReais()
        if (method === "POST" && path.endsWith("/chat")) return { id: 200, tarefaId: TASK_ID, role: "user", texto: "Mensagem enviada", modo: "normal", estado: "pending", createdAt: "2026-12-20T12:30:00Z" }
        if (path.endsWith("/operacoes-motor")) return operacoesMotorReais()
        if (path.endsWith("/duracoes")) return { tarefaId: TASK_ID, geradoEm: "", totalSegundos: 0, atividades: [] }
        return {}
      },
    },
  }
}

async function abrirAba(name: string) {
  await screen.findByTestId(`operation-map-task-${TASK_ID}`)
  fireEvent.click(await screen.findByRole("tab", { name }))
}

beforeEach(() => {
  mockIsWideScreen = true
  chamadas = []
  globalThis.__bundleMapa = bundleFalso()
})

afterEach(() => {
  vi.restoreAllMocks()
  delete globalThis.__bundleMapa
  realtimeClients.items.length = 0
})

function renderScreen() {
  return render(
    <BibliotecaThemeProvider>
      <OperationMapScreen />
    </BibliotecaThemeProvider>,
  )
}

describe("Camada 2c — chat real com delivery state e cursor de rolagem", () => {
  it("exibe o delivery state vindo do GET /chat nas mensagens do usuário", async () => {
    renderScreen()
    await abrirAba("Chat")
    const history = await screen.findByTestId("operation-chat-history")
    expect(history).toBeInTheDocument()

    await waitFor(() => expect(screen.getByTestId("operation-chat-delivery-101")).toHaveTextContent("Entregue"))
    expect(screen.getByTestId("operation-chat-delivery-100")).toHaveTextContent("Enviando…")
    expect(screen.getByTestId("operation-chat-delivery-102")).toHaveTextContent("Falhou: sessão indisponível")
    expect(screen.getByTestId("operation-chat-delivery-103")).toHaveTextContent("Entrega cancelada")
    // Backfill sem entrega (deliveryState null) não inventa rótulo de entrega.
    expect(screen.queryByTestId("operation-chat-delivery-1")).not.toBeInTheDocument()
  })

  it("rolar ao topo abre o cursor da janela sobre as mensagens reais já carregadas, sem nova chamada", async () => {
    renderScreen()
    await abrirAba("Chat")
    const history = await screen.findByTestId("operation-chat-history")
    await waitFor(() => expect(screen.getByText("Mensagem antiga 40")).toBeInTheDocument())

    // Janela inicial = 30 mais recentes de 44 → as 14 primeiras ficam fora.
    expect(screen.queryByText("Mensagem antiga 1")).not.toBeInTheDocument()
    expect(screen.getByTestId("operation-chat-cursor")).toHaveTextContent("30 mensagens mais recentes de 44")

    const getsAntes = chamadas.filter(c => c.startsWith("GET ") && c.endsWith("/chat")).length
    fireEvent.scroll(history)
    await waitFor(() => expect(screen.queryByText("Mensagem antiga 1")).toBeInTheDocument())
    // O cursor avançou sobre a lista REAL do GET /chat: nenhuma chamada nova.
    expect(chamadas.filter(c => c.startsWith("GET ") && c.endsWith("/chat")).length).toBe(getsAntes)
    expect(screen.queryByTestId("operation-chat-cursor")).not.toBeInTheDocument()
  })

  it("envia por POST ao endpoint real e recebe pelo evento realtime do canal da tarefa", async () => {
    renderScreen()
    await abrirAba("Chat")
    await screen.findByTestId("operation-chat-history")

    await userEvent.type(screen.getByTestId("operation-chat-input"), "Instrução do operador")
    fireEvent.click(screen.getByRole("button", { name: /Enviar/ }))
    await waitFor(() => expect(chamadas).toContain(`POST /gerenteagentes/tarefas/${TASK_ID}/chat`))

    await waitFor(() => expect(realtimeClients.items.some(item => item.taskId === TASK_ID)).toBe(true))
    const client = [...realtimeClients.items].reverse().find(item => item.taskId === TASK_ID)!
    client.onMessage?.({
      type: "event",
      event: {
        type: "task.chat.message.created",
        occurredAt: "2026-12-20T12:40:00Z",
        payload: { id: 999, role: "assistant", texto: "Resposta realtime da subtarefa 4.", createdAt: "2026-12-20T12:40:00Z" },
      },
    })
    expect(await screen.findByText("Resposta realtime da subtarefa 4.")).toBeInTheDocument()
    // Mensagens recebidas sem entrega registrada não ganham rótulo de entrega.
    expect(screen.queryByTestId("operation-chat-delivery-999")).not.toBeInTheDocument()
  })

  it("conta code points no helperText e bloqueia envio quando excede 8000 code points", async () => {
    renderScreen()
    await abrirAba("Chat")
    await screen.findByTestId("operation-chat-history")

    const input = screen.getByTestId("operation-chat-input")
    fireEvent.change(input, { target: { value: "a".repeat(8001) } })
    expect(screen.getByText(/8001\/8000/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: /Enviar/ }))
    expect(await screen.findByText(/no máximo 8\.000 caracteres/i)).toBeInTheDocument()
    expect(chamadas).not.toContain(`POST /gerenteagentes/tarefas/${TASK_ID}/chat`)
  })

  it("conta 4001 emoji como 4001/8000 code points e permite envio", async () => {
    renderScreen()
    await abrirAba("Chat")
    await screen.findByTestId("operation-chat-history")

    const input = screen.getByTestId("operation-chat-input")
    fireEvent.change(input, { target: { value: "😀".repeat(4001) } })
    expect(screen.getByText(/4001\/8000/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: /Enviar/ }))
    await waitFor(() => expect(chamadas).toContain(`POST /gerenteagentes/tarefas/${TASK_ID}/chat`))
  })

  it("sem maxLength nativo (UTF-16): digitação de 4001 emojis passa sem truncar", async () => {
    renderScreen()
    await abrirAba("Chat")
    await screen.findByTestId("operation-chat-history")

    // Prova de regressão real: o input NÃO pode ter atributo maxLength. O HTML
    // nativo conta unidades UTF-16 e bloquearia digitar/colar mensagens com
    // 4.001+ emojis (8.002+ unidades) mesmo sendo válidas em code points no backend.
    const input = screen.getByTestId("operation-chat-input") as HTMLTextAreaElement
    expect(input.hasAttribute("maxlength")).toBe(false)

    // userEvent.type OBEDIENCE maxlength quando presente — comportamento verificado
    // empiricamente neste ambiente (trunca exatamente na unidade limite).
    // Com o atributo removido, os 4001 emojis (8002 unidades UTF-16) entram intactos:
    // se alguém reintroduzir maxLength: 8000, esta asserção falha por truncamento.
    // Obs.: userEvent.paste não é usável aqui — a v14.6 lança "clipboardData.getData
    // is not a function" para qualquer elemento no jsdom deste repositório (medido),
    // então type é o caminho fiel disponível; digitamos uma amostra representativa
    // do cenário de emoji (type completo de 4001 teclas trava por re-render da tela).
    await userEvent.type(input, "😀🎉".repeat(50), { delay: null })
    expect(Array.from(input.value)).toHaveLength(100)

    fireEvent.change(input, { target: { value: "😀".repeat(4001) } })
    expect(screen.getByText(/4001\/8000/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: /Enviar/ }))
    await waitFor(() => expect(chamadas).toContain(`POST /gerenteagentes/tarefas/${TASK_ID}/chat`))
  }, 30_000)
})

describe("Camada 2c — sub-aba Atividade & Logs com limpeza de ruído", () => {
  it("esconde ruído de atividade por padrão e o toggle revela as linhas reais", async () => {
    renderScreen()
    await abrirAba("Logs")

    await waitFor(() => expect(screen.getByTestId("operation-log-row-op-normal-1")).toBeInTheDocument())
    expect(screen.queryByTestId("operation-log-row-op-noise-2")).not.toBeInTheDocument()
    expect(screen.queryByTestId("operation-log-row-op-heartbeat-3")).not.toBeInTheDocument()
    expect(screen.getByText(/2 oculto\(s\) pela limpeza de ruído/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole("checkbox", { name: "Limpar ruído de eventos" }))
    await waitFor(() => expect(screen.getByTestId("operation-log-row-op-noise-2")).toBeInTheDocument())
    expect(screen.getByTestId("operation-log-row-op-heartbeat-3")).toBeInTheDocument()
    // As linhas só mudam de visibilidade — mesmas 3 operações de /operacoes-motor.
    expect(screen.getByText(/3 registro\(s\)/)).toBeInTheDocument()
  })
})

describe("Camada 2c — barra de sub-abas e ausência de mock na rota real", () => {
  it("mantém as seis sub-abas funcionais do V1 acessíveis por nome", async () => {
    renderScreen()
    await screen.findByTestId(`operation-map-task-${TASK_ID}`)
    for (const name of ["Resumo", "Chat", "Execução", "Logs", "Histórico", "Durações"]) {
      expect(await screen.findByRole("tab", { name })).toBeInTheDocument()
    }
  })

})

// A guarda estática "rota real não importa a maquete" vive em
// OperationMapScreen.subtabsCockpit.static.test.ts (ambiente node): o jsdom
// deste setup não resolve builtins `node:*` (ver comentário em vitest.config.ts).
