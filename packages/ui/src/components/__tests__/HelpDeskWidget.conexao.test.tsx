// @vitest-environment jsdom

/** Spec aditiva — subtarefa R3/C1: o aviso transitório de queda do socket some ao reconectar ('open'). */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import HelpDeskWidget from "../HelpDeskWidget"
import type { HelpDeskDriver, HelpDeskSendResult } from "@biblioteca-global/api-client"

const AVISO_INTERROMPIDO = "A conexão realtime foi interrompida; tentando reconectar…"
const SUPORTE_INDISPONIVEL = "Suporte indisponível no momento — tente novamente mais tarde"
const session = { sessaoId: 7, agenteId: "agente" }
const stamp = "2026-10-15T12:00:00.000Z"

function history(messages: Array<{ id: number; role: "user" | "agent"; text: string }>) {
  return {
    sessao: { id: 7, usuarioId: 1, projetoId: 2, agenteId: "agente", status: "active" as const, createdAt: stamp, updatedAt: stamp },
    mensagens: messages.map((message) => ({ ...message, sessaoId: 7, createdAt: stamp })),
  }
}

type StatusFn = (status: "connecting" | "open" | "closed") => void

function makeClient(overrides: Partial<HelpDeskDriver> = {}): HelpDeskDriver {
  return {
    sessaoId: 7,
    agenteId: "agente",
    obterSessao: vi.fn(async () => session),
    criarSessao: vi.fn(async () => session),
    obterHistorico: vi.fn(async () => history([])),
    consultarStatus: vi.fn(async () => ({ processing: true, responded: false })),
    enviarMensagem: vi.fn(async (): Promise<HelpDeskSendResult> => ({ ok: true, processing: true })),
    assinarRealtime: vi.fn(() => ({ close: vi.fn() })),
    ...overrides,
  } as HelpDeskDriver
}

async function openWidget(client: HelpDeskDriver) {
  render(<HelpDeskWidget client={client} />)
  fireEvent.click(screen.getByRole("button", { name: "Abrir HelpDesk" }))
  await waitFor(() => expect(screen.getByLabelText("Mensagem")).toBeInTheDocument())
}

describe("HelpDeskWidget — R3/C1 aviso de queda do socket", () => {
  beforeEach(() => {
    HTMLElement.prototype.scrollIntoView = vi.fn()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("exibe o aviso quando onStatusChange('closed') e limpa ao receber 'open'", async () => {
    let statusFn: StatusFn | undefined
    const client = makeClient({
      assinarRealtime: vi.fn((input) => {
        statusFn = input.onStatusChange as unknown as StatusFn | undefined
        return { close: vi.fn() }
      }),
    })
    await openWidget(client)
    await waitFor(() => expect(statusFn).toBeDefined(), { timeout: 5000 })

    // Queda → exibe aviso transitório.
    act(() => { statusFn?.("closed") })
    expect(screen.getByText(AVISO_INTERROMPIDO)).toBeInTheDocument()

    // Reconexão concluída → remove apenas o aviso de queda do socket.
    act(() => { statusFn?.("open") })
    expect(screen.queryByText(AVISO_INTERROMPIDO)).toBeNull()
  }, 30_000)

  it("'connecting' não remove nem altera o aviso atual (semântica preservada)", async () => {
    let statusFn: StatusFn | undefined
    const client = makeClient({
      assinarRealtime: vi.fn((input) => {
        statusFn = input.onStatusChange as unknown as StatusFn | undefined
        return { close: vi.fn() }
      }),
    })
    await openWidget(client)
    await waitFor(() => expect(statusFn).toBeDefined(), { timeout: 5000 })

    // Queda → exibe aviso; reconectar ainda não restaurou, aviso deve permanecer até 'open'.
    act(() => { statusFn?.("closed") })
    expect(screen.getByText(AVISO_INTERROMPIDO)).toBeInTheDocument()
    act(() => { statusFn?.("connecting") })
    expect(screen.getByText(AVISO_INTERROMPIDO)).toBeInTheDocument()

    // Reconexão concluída → limpa o aviso transitório.
    act(() => { statusFn?.("open") })
    expect(screen.queryByText(AVISO_INTERROMPIDO)).toBeNull()
  }, 30_000)

  it("'open' não apaga mensagem permanente de indisponibilidade (falha de envio)", async () => {
    let statusFn: StatusFn | undefined
    const client = makeClient({
      assinarRealtime: vi.fn((input) => {
        statusFn = input.onStatusChange as unknown as StatusFn | undefined
        return { close: vi.fn() }
      }),
      enviarMensagem: vi.fn(async (): Promise<HelpDeskSendResult> => ({ ok: false, reason: "offline" })),
    })
    await openWidget(client)
    await waitFor(() => expect(statusFn).toBeDefined(), { timeout: 5000 })

    // Falha de envio por agente/sessão indisponível → estado offline permanente.
    fireEvent.change(screen.getByLabelText("Mensagem"), { target: { value: "oi" } })
    fireEvent.click(screen.getByRole("button", { name: "Enviar" }))
    await waitFor(() => expect(screen.getByText(SUPORTE_INDISPONIVEL)).toBeInTheDocument())

    // Reconexão do socket NÃO pode apagar a indisponibilidade permanente.
    act(() => { statusFn?.("closed") })
    act(() => { statusFn?.("open") })
    expect(screen.queryByText(AVISO_INTERROMPIDO)).toBeNull()
    expect(screen.getByText(SUPORTE_INDISPONIVEL)).toBeInTheDocument()
  }, 30_000)
})
