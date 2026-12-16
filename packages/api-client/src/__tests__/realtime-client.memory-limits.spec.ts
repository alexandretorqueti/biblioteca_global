// @vitest-environment node
/**
 * B10 (task-p2-1298/2215) — teto do dedup `receivedEventIds` do RealtimeClient.
 * O set crescia sem limite (cada evento entregue acumulava ids para sempre).
 * Válidos aqui: crescimento limitado com eviction do mais antigo, dedup da
 * janela recente preservado e entrega contínua de eventos novos.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { RealtimeClient } from "../realtime"
import type { RealtimeClientOptions } from "../types"

// Espelha o teto declarado em src/realtime.ts (RECEIVED_EVENT_IDS_MAX).
const RECEIVED_EVENT_IDS_MAX = 5000

class FakeWebSocket {
  url: string
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onclose: (() => void) | null = null
  sent: string[] = []

  constructor(url: string) {
    this.url = url
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void { /* no-op */ }

  simulateOpen(): void {
    this.readyState = 1
    this.onopen?.()
  }

  simulateMessage(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) })
  }
}

function eventoWs(sequence: number, eventId = `evt-${sequence}`) {
  return {
    type: "event" as const,
    event: {
      eventId,
      sequence,
      occurredAt: "2026-12-16T12:00:00.000Z",
      source: "test",
      projectId: 7,
      taskId: 42,
      type: "task.updated",
      payload: { n: sequence },
    },
  }
}

describe("RealtimeClient — teto do receivedEventIds (B10)", () => {
  let sockets: FakeWebSocket[]
  let onMessage: ReturnType<typeof vi.fn<(msg: unknown) => void>>
  let options: RealtimeClientOptions

  beforeEach(() => {
    sockets = []
    onMessage = vi.fn((_msg: unknown) => {})
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "t1" }),
    })
    options = {
      url: "ws://localhost/api/realtime/ws",
      baseUrl: "http://localhost/api",
      channel: "map",
      getAccessToken: () => "token",
      fetchImpl: fetchMock as unknown as typeof fetch,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
      onMessage,
    }
  })

  it("receivedEventIds não ultrapassa o teto sob rajada de eventos únicos", async () => {
    const client = new RealtimeClient(options)
    void client.connect()
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    const ws = sockets[0]!
    ws.simulateOpen()
    for (let i = 1; i <= RECEIVED_EVENT_IDS_MAX + 500; i++) {
      ws.simulateMessage(eventoWs(i))
    }
    const dedup = (client as unknown as { receivedEventIds: Set<string> }).receivedEventIds
    expect(dedup.size).toBeLessThanOrEqual(RECEIVED_EVENT_IDS_MAX)
    // Entrega continuou ao longo de toda a rajada (nenhum evento novo perdido).
    expect(onMessage).toHaveBeenCalledTimes(RECEIVED_EVENT_IDS_MAX + 500)
  })

  it("dedup da janela recente permanece ativo após o eviction", async () => {
    const client = new RealtimeClient(options)
    void client.connect()
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    const ws = sockets[0]!
    ws.simulateOpen()
    for (let i = 1; i <= RECEIVED_EVENT_IDS_MAX + 10; i++) {
      ws.simulateMessage(eventoWs(i))
    }
    onMessage.mockClear()
    // Reentrega do evento mais recente: não é reprocessada.
    ws.simulateMessage(eventoWs(RECEIVED_EVENT_IDS_MAX + 10))
    expect(onMessage).not.toHaveBeenCalled()
    const dedup = (client as unknown as { receivedEventIds: Set<string> }).receivedEventIds
    expect(dedup.has(`evt-${RECEIVED_EVENT_IDS_MAX + 10}`)).toBe(true)
    // O eviction atingiu apenas os ids mais antigos.
    expect(dedup.has("evt-1")).toBe(false)
  })

  it("o teto é por instância do cliente (sem estado global compartilhado)", () => {
    const dedupA = (new RealtimeClient(options) as unknown as { receivedEventIds: Set<string> }).receivedEventIds
    const dedupB = (new RealtimeClient(options) as unknown as { receivedEventIds: Set<string> }).receivedEventIds
    dedupA.add("evt-x")
    expect(dedupB.has("evt-x")).toBe(false)
  })
})
