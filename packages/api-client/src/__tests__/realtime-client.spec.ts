// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { HEARTBEAT_PING_EVENT, HEARTBEAT_PONG_TYPE, RealtimeClient } from "../realtime"
import type { RealtimeClientOptions } from "../types"

class FakeWebSocket {
  url: string
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onclose: (() => void) | null = null
  sent: string[] = []
  closed = false

  constructor(url: string) {
    this.url = url
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.closed = true
  }

  // Simula abertura da conexão
  simulateOpen(): void {
    this.readyState = 1
    this.onopen?.()
  }

  // Simula mensagem recebida
  simulateMessage(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) })
  }

  // Simula fechamento
  simulateClose(): void {
    this.readyState = 3
    this.onclose?.()
  }
}

describe("RealtimeClient", () => {
  let sockets: FakeWebSocket[]
  let fetchMock: ReturnType<typeof vi.fn>
  let options: RealtimeClientOptions

  beforeEach(() => {
    sockets = []
    fetchMock = vi.fn()
    options = {
      url: "ws://localhost/api/realtime/ws",
      baseUrl: "http://localhost/api",
      taskId: 123,
      getAccessToken: () => "access-token-mock",
      fetchImpl: fetchMock as unknown as typeof fetch,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
      onMessage: vi.fn(),
      onStatusChange: vi.fn(),
    }
  })

  it("solicita ticket via HTTP e abre WebSocket com ticket na query", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-abc" }),
    })

    const client = new RealtimeClient(options)
    const connectPromise = client.connect()

    // Aguarda o WebSocket ser criado (após fetch do ticket)
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    const ws = sockets[0]!
    expect(ws.url).toContain("ticket=ticket-abc")
    expect(ws.url).toContain("taskId=123")

    // Simula abertura do WebSocket
    ws.simulateOpen()
    await connectPromise

    // Verifica que enviou subscribe no envelope do WsAdapter do Nest
    const envelope = JSON.parse(ws.sent[0]!)
    expect(envelope).toEqual({
      event: "subscribe",
      data: {
        type: "subscribe",
        channel: "task",
        taskId: 123,
        lastSequence: undefined,
      },
    })
  })

  it("inclui Authorization Bearer no request do ticket", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-xyz" }),
    })

    const client = new RealtimeClient(options)
    void client.connect()

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost/api/realtime/ticket",
      expect.objectContaining({
        method: "GET",
        headers: { Authorization: "Bearer access-token-mock" },
      }),
    )
  })

  it("rejeita conexão se fetch do ticket falhar", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 401, json: async () => ({}) })

    const client = new RealtimeClient(options)
    await client.connect()

    // onStatusChange deve ter sido chamado com "closed"
    expect(options.onStatusChange).toHaveBeenCalledWith("closed")
    // Nenhum WebSocket deve ter sido criado
    expect(sockets).toHaveLength(0)
  })

  it("rejeita conexão se getAccessToken retornar null", async () => {
    options.getAccessToken = () => null

    const client = new RealtimeClient(options)
    await client.connect()

    expect(options.onStatusChange).toHaveBeenCalledWith("closed")
    expect(fetchMock).not.toHaveBeenCalled()
    expect(sockets).toHaveLength(0)
  })

  it("reconecta após falha no ticket com backoff de 5s", async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) })

    const client = new RealtimeClient(options)
    await client.connect()

    expect(options.onStatusChange).toHaveBeenCalledWith("closed")
    expect(sockets).toHaveLength(0)

    // Avança 5s — deve tentar reconectar
    fetchMock.mockClear()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchMock).toHaveBeenCalled()

    vi.useRealTimers()
  })

  it("close() impede reconexão", async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) })

    const client = new RealtimeClient(options)
    await client.connect()
    client.close()

    fetchMock.mockClear()
    await vi.advanceTimersByTimeAsync(10000)
    expect(fetchMock).not.toHaveBeenCalled()

    vi.useRealTimers()
  })

  // --------------------------------------------------------------------------
  // Reconexão após queda de WebSocket (st-4)
  // --------------------------------------------------------------------------

  it("reconecta automaticamente após WebSocket fechar (backoff 1s)", async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-1" }),
    })

    const client = new RealtimeClient(options)
    void client.connect()

    // Aguardar o primeiro WebSocket ser criado e abrir.
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    const ws1 = sockets[0]!
    ws1.simulateOpen()

    expect(options.onStatusChange).toHaveBeenCalledWith("open")

    // Simular queda do WebSocket (close inesperado).
    ws1.simulateClose()
    expect(options.onStatusChange).toHaveBeenCalledWith("closed")

    // Avancar 1s — deve tentar reconectar (novo ticket + novo WebSocket).
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-2" }),
    })
    await vi.advanceTimersByTimeAsync(1000)

    // Segundo WebSocket deve ter sido criado.
    await vi.waitFor(() => expect(sockets[1]).toBeDefined())
    const ws2 = sockets[1]!
    expect(ws2.url).toContain("ticket=ticket-2")

    ws2.simulateOpen()
    expect(options.onStatusChange).toHaveBeenCalledWith("open")

    client.close()
    vi.useRealTimers()
  })

  it("close() durante reconexão pendente cancela o timer", async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-1" }),
    })

    const client = new RealtimeClient(options)
    void client.connect()

    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    // Queda do WebSocket.
    sockets[0]!.simulateClose()

    // Fechar imediatamente (antes do timer de 1s).
    client.close()

    // Avancar 5s — nenhuma reconexão deve ocorrer.
    fetchMock.mockClear()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(sockets).toHaveLength(1) // apenas o original

    vi.useRealTimers()
  })

  // --------------------------------------------------------------------------
  // Processamento de mensagens (st-4)
  // --------------------------------------------------------------------------

  it("repassa mensagens válidas do servidor para onMessage", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-msg" }),
    })

    const client = new RealtimeClient(options)
    void client.connect()

    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    // Mensagem "subscribed" válida.
    sockets[0]!.simulateMessage({
      type: "subscribed",
      taskId: 123,
      currentSequence: 5,
    })

    expect(options.onMessage).toHaveBeenCalledWith({
      type: "subscribed",
      taskId: 123,
      currentSequence: 5,
    })

    client.close()
  })

  it("rastrea sequence de eventos e inclui lastSequence na reconexão", async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-seq" }),
    })

    const client = new RealtimeClient(options)
    void client.connect()

    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    // Enviar evento com sequence.
    sockets[0]!.simulateMessage({
      type: "event",
      event: {
        eventId: "e1",
        occurredAt: "2026-09-01T10:00:00Z",
        source: "motor",
        projectId: 1,
        taskId: 123,
        type: "task.status.changed",
        sequence: 7,
        payload: { status: "running" },
      },
    })

    expect(options.onMessage).toHaveBeenCalled()

    // Queda + reconexão.
    sockets[0]!.simulateClose()

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-seq-2" }),
    })
    await vi.advanceTimersByTimeAsync(1000)

    await vi.waitFor(() => expect(sockets[1]).toBeDefined())
    sockets[1]!.simulateOpen()

    // O subscribe da reconexão deve incluir lastSequence=7 no envelope do WsAdapter.
    const envelope = JSON.parse(sockets[1]!.sent[0]!)
    expect(envelope.event).toBe("subscribe")
    expect(envelope.data.lastSequence).toBe(7)
    expect(envelope.data.channel).toBe("task")
    expect(envelope.data.taskId).toBe(123)

    client.close()
    vi.useRealTimers()
  })

  it("descarta mensagens inválidas (JSON malformado) sem erro", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-bad" }),
    })

    const client = new RealtimeClient(options)
    void client.connect()

    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    // Mensagem com JSON inválido — não deve disparar onMessage.
    sockets[0]!.simulateMessage({ invalid: true })

    expect(options.onMessage).not.toHaveBeenCalled()

    client.close()
  })

  it("descarta evento desconhecido, duplicado e fora de sequência", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-dedup" }) })
    const client = new RealtimeClient(options)
    void client.connect()
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    const ws = sockets[0]!
    ws.simulateOpen()
    const event = {
      type: "event", event: {
        eventId: "dedup-1", occurredAt: "2026-09-01T10:00:00Z", source: "motor",
        projectId: 1, taskId: 123, type: "task.updated", sequence: 2, payload: {},
      },
    }
    ws.simulateMessage({ type: "event", event: { ...event.event, type: "future.event" } })
    ws.simulateMessage(event)
    ws.simulateMessage(event)
    ws.simulateMessage({ ...event, event: { ...event.event, eventId: "old", sequence: 1 } })
    expect(options.onMessage).toHaveBeenCalledTimes(1)
    client.close()
  })

  it("inclui lastSequence inicial (do construtor) no subscribe", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-init" }),
    })

    options.lastSequence = 42
    const client = new RealtimeClient(options)
    void client.connect()

    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    const envelope = JSON.parse(sockets[0]!.sent[0]!)
    expect(envelope.event).toBe("subscribe")
    expect(envelope.data.lastSequence).toBe(42)

    client.close()
  })

  // --------------------------------------------------------------------------
  // Canal "map" (st-5)
  // --------------------------------------------------------------------------

  it("canal 'map' envia subscribe sem taskId no envelope do WsAdapter", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-map" }),
    })

    options.channel = "map"
    options.taskId = undefined
    const client = new RealtimeClient(options)
    void client.connect()

    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    const envelope = JSON.parse(sockets[0]!.sent[0]!)
    expect(envelope).toEqual({
      event: "subscribe",
      data: {
        type: "subscribe",
        channel: "map",
        lastSequence: undefined,
      },
    })
    expect(envelope.data.taskId).toBeUndefined()

    client.close()
  })

  it("canal 'map' processa map_snapshot e atualiza lastSequence", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-map-snapshot" }),
    })

    options.channel = "map"
    options.taskId = undefined
    const client = new RealtimeClient(options)
    void client.connect()

    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    // Simular recebimento de map_snapshot
    sockets[0]!.simulateMessage({
      type: "map_snapshot",
      projectId: 7,
      currentSequence: 10,
      snapshot: { projectId: 7, tasks: [], counters: { total: 0 } },
    })

    expect(options.onMessage).toHaveBeenCalledWith({
      type: "map_snapshot",
      projectId: 7,
      currentSequence: 10,
      snapshot: { projectId: 7, tasks: [], counters: { total: 0 } },
    })

    // Queda + reconexão deve incluir lastSequence=10
    sockets[0]!.simulateClose()

    // Aguardar reconexão (backoff de 1s)
    await new Promise(resolve => setTimeout(resolve, 1100))

    await vi.waitFor(() => expect(sockets[1]).toBeDefined())
    sockets[1]!.simulateOpen()

    const envelope = JSON.parse(sockets[1]!.sent[0]!)
    expect(envelope.event).toBe("subscribe")
    expect(envelope.data.lastSequence).toBe(10)
    expect(envelope.data.channel).toBe("map")

    client.close()
  })

  it("canal 'map' processa map_replay_unavailable", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-map-replay" }),
    })

    options.channel = "map"
    options.taskId = undefined
    const client = new RealtimeClient(options)
    void client.connect()

    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    sockets[0]!.simulateMessage({
      type: "map_replay_unavailable",
      projectId: 7,
      currentSequence: 15,
    })

    expect(options.onMessage).toHaveBeenCalledWith({
      type: "map_replay_unavailable",
      projectId: 7,
      currentSequence: 15,
    })

    client.close()
  })

  // --------------------------------------------------------------------------
  // Canal "project-feed"
  // --------------------------------------------------------------------------

  it("canal 'project-feed' envia subscribe sem taskId no envelope do WsAdapter", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-feed" }),
    })

    options.channel = "project-feed"
    options.taskId = undefined
    const client = new RealtimeClient(options)
    void client.connect()

    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    const envelope = JSON.parse(sockets[0]!.sent[0]!)
    expect(envelope).toEqual({
      event: "subscribe",
      data: {
        type: "subscribe",
        channel: "project-feed",
        lastSequence: undefined,
      },
    })
    expect(envelope.data.taskId).toBeUndefined()

    client.close()
  })

  it("canal 'project-feed' processa feed_subscribed", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-feed-sub" }),
    })

    options.channel = "project-feed"
    options.taskId = undefined
    const client = new RealtimeClient(options)
    void client.connect()

    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    sockets[0]!.simulateMessage({
      type: "feed_subscribed",
      currentSequence: 25,
    })

    expect(options.onMessage).toHaveBeenCalledWith({
      type: "feed_subscribed",
      currentSequence: 25,
    })

    client.close()
  })

  // --------------------------------------------------------------------------
  // Envelope WsAdapter — verificação completa dos 3 canais
  // --------------------------------------------------------------------------

  it("todos os canais enviam o envelope correto do WsAdapter (event + data)", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-envelope" }),
    })

    // Canal task
    const taskClient = new RealtimeClient({ ...options, channel: "task", taskId: 456 })
    void taskClient.connect()
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()
    const taskEnv = JSON.parse(sockets[0]!.sent[0]!)
    expect(taskEnv.event).toBe("subscribe")
    expect(taskEnv.data).toEqual({ type: "subscribe", channel: "task", taskId: 456, lastSequence: undefined })
    taskClient.close()

    // Canal map
    sockets.length = 0
    const mapClient = new RealtimeClient({ ...options, channel: "map", taskId: undefined })
    void mapClient.connect()
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()
    const mapEnv = JSON.parse(sockets[0]!.sent[0]!)
    expect(mapEnv.event).toBe("subscribe")
    expect(mapEnv.data).toEqual({ type: "subscribe", channel: "map", lastSequence: undefined })
    mapClient.close()

    // Canal project-feed
    sockets.length = 0
    const feedClient = new RealtimeClient({ ...options, channel: "project-feed", taskId: undefined })
    void feedClient.connect()
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()
    const feedEnv = JSON.parse(sockets[0]!.sent[0]!)
    expect(feedEnv.event).toBe("subscribe")
    expect(feedEnv.data).toEqual({ type: "subscribe", channel: "project-feed", lastSequence: undefined })
    feedClient.close()
  })

  it("reconexão com lastSequence preserva o envelope do WsAdapter", async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-reconnect" }),
    })

    options.channel = "project-feed"
    options.taskId = undefined
    options.lastSequence = 99
    const client = new RealtimeClient(options)
    void client.connect()

    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    // Verifica envelope inicial com lastSequence=99
    const env1 = JSON.parse(sockets[0]!.sent[0]!)
    expect(env1.event).toBe("subscribe")
    expect(env1.data.lastSequence).toBe(99)
    expect(env1.data.channel).toBe("project-feed")

    // Queda + reconexão
    sockets[0]!.simulateClose()
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "ticket-reconnect-2" }),
    })
    await vi.advanceTimersByTimeAsync(1000)

    await vi.waitFor(() => expect(sockets[1]).toBeDefined())
    sockets[1]!.simulateOpen()

    const env2 = JSON.parse(sockets[1]!.sent[0]!)
    expect(env2.event).toBe("subscribe")
    expect(env2.data.lastSequence).toBe(99)
    expect(env2.data.channel).toBe("project-feed")

    client.close()
    vi.useRealTimers()
  })

  // --------------------------------------------------------------------------
  // Retry limitado para INVALID_SUBSCRIPTION da corrida de autenticação (task-p1-1061)
  // --------------------------------------------------------------------------

  const errorInscricaoInvalida = {
    type: "error",
    code: "INVALID_SUBSCRIPTION",
    message: "Inscrição inválida",
  }

  async function abrirConexao(): Promise<{ client: RealtimeClient; ws: FakeWebSocket }> {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-retry" }) })
    const client = new RealtimeClient(options)
    void client.connect()
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    const ws = sockets[0]!
    ws.simulateOpen()
    return { client, ws }
  }

  it("reenvia o mesmo envelope após ~400ms ao receber INVALID_SUBSCRIPTION/'Inscrição inválida' e para após *_subscribed", async () => {
    vi.useFakeTimers()
    const { client, ws } = await abrirConexao()

    expect(ws.sent).toHaveLength(1) // subscribe inicial
    const envelopeOriginal = ws.sent[0]!

    ws.simulateMessage(errorInscricaoInvalida)

    // Antes de 400ms: nada reenviado.
    await vi.advanceTimersByTimeAsync(399)
    expect(ws.sent).toHaveLength(1)

    // Após ~400ms: MESMO envelope reenviado.
    await vi.advanceTimersByTimeAsync(1)
    expect(ws.sent).toHaveLength(2)
    expect(ws.sent[1]).toBe(envelopeOriginal)

    // Recebeu subscribed: retry cessa imediatamente.
    ws.simulateMessage({ type: "subscribed", taskId: 123, currentSequence: 0 })
    await vi.advanceTimersByTimeAsync(2000)
    expect(ws.sent).toHaveLength(2)

    client.close()
    vi.useRealTimers()
  })

  it("limita o retry a 3 tentativas por conexão (sem loop infinito)", async () => {
    vi.useFakeTimers()
    const { client, ws } = await abrirConexao()

    expect(ws.sent).toHaveLength(1)

    // Simula 5 erros de corrida — só 3 reenvios devem ocorrer.
    for (let i = 0; i < 5; i++) {
      ws.simulateMessage(errorInscricaoInvalida)
      await vi.advanceTimersByTimeAsync(400)
    }

    expect(ws.sent).toHaveLength(4) // 1 inicial + 3 retries

    // Mesmo aguardando mais, nada é reenviado.
    await vi.advanceTimersByTimeAsync(5000)
    expect(ws.sent).toHaveLength(4)

    client.close()
    vi.useRealTimers()
  })

  it("contador de tentativas reseta a cada nova conexão (onopen)", async () => {
    vi.useFakeTimers()
    const { client, ws } = await abrirConexao()

    // Esgota o orçamento da primeira conexão.
    for (let i = 0; i < 3; i++) {
      ws.simulateMessage(errorInscricaoInvalida)
      await vi.advanceTimersByTimeAsync(400)
    }
    expect(ws.sent).toHaveLength(4)

    // Queda + reconexão.
    ws.simulateClose()
    await vi.advanceTimersByTimeAsync(1000)
    await vi.waitFor(() => expect(sockets[1]).toBeDefined())
    const ws2 = sockets[1]!
    ws2.simulateOpen()
    expect(ws2.sent).toHaveLength(1) // subscribe inicial da nova conexão

    // A nova conexão tem orçamento novo de 3 retries.
    for (let i = 0; i < 3; i++) {
      ws2.simulateMessage(errorInscricaoInvalida)
      await vi.advanceTimersByTimeAsync(400)
    }
    expect(ws2.sent).toHaveLength(4)

    client.close()
    vi.useRealTimers()
  })

  it("não faz retry para INVALID_SUBSCRIPTION com outra mensagem ('Canal inválido')", async () => {
    vi.useFakeTimers()
    const { client, ws } = await abrirConexao()

    ws.simulateMessage({ type: "error", code: "INVALID_SUBSCRIPTION", message: "Canal inválido" })
    await vi.advanceTimersByTimeAsync(2000)
    expect(ws.sent).toHaveLength(1)

    ws.simulateMessage({ type: "error", code: "INVALID_SUBSCRIPTION", message: "Tarefa inválida" })
    await vi.advanceTimersByTimeAsync(2000)
    expect(ws.sent).toHaveLength(1)

    ws.simulateMessage({ type: "error", code: "INVALID_SUBSCRIPTION", message: "Sessão HelpDesk inválida" })
    await vi.advanceTimersByTimeAsync(2000)
    expect(ws.sent).toHaveLength(1)

    client.close()
    vi.useRealTimers()
  })

  it("não faz retry para outros códigos de erro (FORBIDDEN_SUBSCRIPTION, MAP_SNAPSHOT_UNAVAILABLE)", async () => {
    vi.useFakeTimers()
    const { client, ws } = await abrirConexao()

    ws.simulateMessage({ type: "error", code: "FORBIDDEN_SUBSCRIPTION", message: "Inscrição inválida" })
    await vi.advanceTimersByTimeAsync(2000)
    expect(ws.sent).toHaveLength(1)

    ws.simulateMessage({ type: "error", code: "MAP_SNAPSHOT_UNAVAILABLE", message: "Snapshot indisponível" })
    await vi.advanceTimersByTimeAsync(2000)
    expect(ws.sent).toHaveLength(1)

    client.close()
    vi.useRealTimers()
  })

  it("não faz retry após já ter recebido *_subscribed na mesma conexão", async () => {
    vi.useFakeTimers()
    const { client, ws } = await abrirConexao()

    ws.simulateMessage({ type: "subscribed", taskId: 123, currentSequence: 0 })
    ws.simulateMessage(errorInscricaoInvalida)
    await vi.advanceTimersByTimeAsync(2000)
    expect(ws.sent).toHaveLength(1)

    client.close()
    vi.useRealTimers()
  })

  // --------------------------------------------------------------------------
  // B2 — resiliência de sequência/replay a restart do servidor
  // --------------------------------------------------------------------------

  it("B2: regressão de sequência em *_subscribed reseta lastSequence e notifica onServerRestart", async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-b2-task" }) })
    options.channel = "map"
    options.taskId = undefined
    const onServerRestart = vi.fn()
    options.onServerRestart = onServerRestart
    const client = new RealtimeClient(options)
    void client.connect()
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    // Geração antiga: sequência até 40.
    sockets[0]!.simulateMessage({ type: "map_subscribed", projectId: 7, currentSequence: 40 })
    expect(onServerRestart).not.toHaveBeenCalled()

    // Restart do servidor: a inscrição confirma com sequência regredida (12).
    sockets[0]!.simulateMessage({ type: "map_subscribed", projectId: 7, currentSequence: 12 })
    expect(onServerRestart).toHaveBeenCalledTimes(1)

    // Queda + reconexão: o subscribe deve trazer o cursor resetado (12), não 40.
    sockets[0]!.simulateClose()
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-b2-task-2" }) })
    await vi.advanceTimersByTimeAsync(1000)
    await vi.waitFor(() => expect(sockets[1]).toBeDefined())
    sockets[1]!.simulateOpen()
    const envelope = JSON.parse(sockets[1]!.sent[0]!)
    expect(envelope.data.lastSequence).toBe(12)

    client.close()
    vi.useRealTimers()
  })

  it("B2: após regressão, eventos com sequência menor que a antiga voltam a ser entregues (sem descarte permanente)", async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-b2-events" }) })
    const client = new RealtimeClient(options)
    void client.connect()
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    // Geração antiga: subscribed confirma e cursor avança até 100.
    sockets[0]!.simulateMessage({ type: "subscribed", taskId: 123, currentSequence: 100 })

    // Restart do servidor: queda + reconexão; a nova inscrição reporta
    // currentSequence regredido (5) — evidência de geração nova.
    sockets[0]!.simulateClose()
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-b2-events-2" }) })
    await vi.advanceTimersByTimeAsync(1000)
    await vi.waitFor(() => expect(sockets[1]).toBeDefined())
    sockets[1]!.simulateOpen()

    const onServerRestart = vi.fn()
    options.onServerRestart = onServerRestart
    sockets[1]!.simulateMessage({ type: "subscribed", taskId: 123, currentSequence: 5 })
    expect(onServerRestart).toHaveBeenCalledTimes(1)

    // Evento da nova geração com sequência 6 (menor que a antiga 100) deve ser
    // entregue — antes do reset seria descartado silenciosamente para sempre.
    sockets[1]!.simulateMessage({
      type: "event",
      event: {
        eventId: "new-6", occurredAt: "2026-09-01T11:00:00Z", source: "motor",
        projectId: 1, taskId: 123, type: "task.updated", sequence: 6, payload: {},
      },
    })
    const entregues = (options.onMessage as ReturnType<typeof vi.fn>).mock.calls
      .map(([m]) => m as { type: string; event?: { eventId?: string } })
      .filter(m => m.type === "event")
      .map(m => m.event?.eventId)
    expect(entregues).toContain("new-6")

    client.close()
    vi.useRealTimers()
  })

  it("B2: snapshot com currentSequence regredido reseta cursor e notifica onServerRestart", async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-b2-snap" }) })
    options.channel = "map"
    options.taskId = undefined
    const onServerRestart = vi.fn()
    options.onServerRestart = onServerRestart
    const client = new RealtimeClient(options)
    void client.connect()
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    sockets[0]!.simulateMessage({
      type: "map_snapshot", projectId: 7, currentSequence: 30,
      snapshot: { projectId: 7, tasks: [], counters: { total: 0 } },
    })
    expect(onServerRestart).not.toHaveBeenCalled()

    // Restart: snapshot chega com currentSequence 3 (< 30).
    sockets[0]!.simulateMessage({
      type: "map_snapshot", projectId: 7, currentSequence: 3,
      snapshot: { projectId: 7, tasks: [], counters: { total: 0 } },
    })
    expect(onServerRestart).toHaveBeenCalledTimes(1)

    // Cursor resetado: reconexão traz lastSequence=3.
    sockets[0]!.simulateClose()
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-b2-snap-2" }) })
    await vi.advanceTimersByTimeAsync(1000)
    await vi.waitFor(() => expect(sockets[1]).toBeDefined())
    sockets[1]!.simulateOpen()
    const envelope = JSON.parse(sockets[1]!.sent[0]!)
    expect(envelope.data.lastSequence).toBe(3)

    client.close()
    vi.useRealTimers()
  })

  it("B2: Math.max preservado no caso normal (sem regressão, cursor só avança)", async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-b2-max" }) })
    const onServerRestart = vi.fn()
    options.onServerRestart = onServerRestart
    const client = new RealtimeClient(options)
    void client.connect()
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    sockets[0]!.simulateMessage({ type: "subscribed", taskId: 123, currentSequence: 5 })
    sockets[0]!.simulateMessage({
      type: "event",
      event: {
        eventId: "seq-6", occurredAt: "2026-09-01T10:00:00Z", source: "motor",
        projectId: 1, taskId: 123, type: "task.updated", sequence: 6, payload: {},
      },
    })
    // Sequência igual não é regressão nem avança o cursor.
    sockets[0]!.simulateMessage({ type: "subscribed", taskId: 123, currentSequence: 6 })
    expect(onServerRestart).not.toHaveBeenCalled()

    sockets[0]!.simulateClose()
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-b2-max-2" }) })
    await vi.advanceTimersByTimeAsync(1000)
    await vi.waitFor(() => expect(sockets[1]).toBeDefined())
    sockets[1]!.simulateOpen()
    const envelope = JSON.parse(sockets[1]!.sent[0]!)
    expect(envelope.data.lastSequence).toBe(6)

    client.close()
    vi.useRealTimers()
  })

  it("B2: canal 'project-feed' com regressão de sequência entrega eventos novos após restart", async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-b2-feed" }) })
    options.channel = "project-feed"
    options.taskId = undefined
    const onServerRestart = vi.fn()
    options.onServerRestart = onServerRestart
    const client = new RealtimeClient(options)
    void client.connect()
    await vi.waitFor(() => expect(sockets[0]).toBeDefined())
    sockets[0]!.simulateOpen()

    sockets[0]!.simulateMessage({ type: "feed_subscribed", currentSequence: 50 })
    sockets[0]!.simulateMessage({
      type: "event",
      event: {
        eventId: "feed-old", occurredAt: "2026-09-01T10:00:00Z", source: "api-client",
        projectId: 1, taskId: 999, type: "task.updated", sequence: 50, payload: {},
      },
    })

    // Restart do servidor no canal feed.
    sockets[0]!.simulateMessage({ type: "feed_subscribed", currentSequence: 2 })
    expect(onServerRestart).toHaveBeenCalledTimes(1)

    // Evento novo da geração reiniciada (sequence 3) deve ser entregue.
    sockets[0]!.simulateMessage({
      type: "event",
      event: {
        eventId: "feed-new", occurredAt: "2026-09-01T11:00:00Z", source: "api-client",
        projectId: 1, taskId: 999, type: "task.updated", sequence: 3, payload: {},
      },
    })
    const entregues = (options.onMessage as ReturnType<typeof vi.fn>).mock.calls
      .map(([m]) => m as { type: string; event?: { eventId?: string } })
      .filter(m => m.type === "event")
      .map(m => m.event?.eventId)
    expect(entregues).toContain("feed-new")

    client.close()
    vi.useRealTimers()
  })

  it("close() cancela retry pendente (não envia em socket morto)", async () => {
    vi.useFakeTimers()
    const { client, ws } = await abrirConexao()

    ws.simulateMessage(errorInscricaoInvalida)
    client.close() // antes dos 400ms

    await vi.advanceTimersByTimeAsync(5000)
    expect(ws.sent).toHaveLength(1) // nada reenviado

    vi.useRealTimers()
  })

  // --------------------------------------------------------------------------
  // C2 — heartbeat hb:ping/hb:pong com reconexão forçada de socket meio-morto
  // --------------------------------------------------------------------------

  describe("C2 — heartbeat hb:*", () => {
    beforeEach(() => {
      fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-hb" }) })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    function hbEnvelopesDoSocket(ws: FakeWebSocket): unknown[] {
      return ws.sent.map((item) => JSON.parse(item)).filter(
        (mensagem) => typeof mensagem === "object" && mensagem !== null && (mensagem as { event?: string }).event === HEARTBEAT_PING_EVENT,
      )
    }

    it("emite hb:ping no intervalo padrão (30s) enquanto conectado e nunca emite 'ping' cru", async () => {
      vi.useFakeTimers()
      const client = new RealtimeClient(options)
      void client.connect()
      await vi.waitFor(() => expect(sockets[0]).toBeDefined())
      sockets[0]!.simulateOpen()

      // Antes do primeiro tick: apenas o subscribe inicial.
      expect(hbEnvelopesDoSocket(sockets[0]!)).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(29_999)
      expect(hbEnvelopesDoSocket(sockets[0]!)).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(1)
      const pings = hbEnvelopesDoSocket(sockets[0]!)
      expect(pings).toHaveLength(1)
      expect(pings[0]).toEqual({ event: HEARTBEAT_PING_EVENT, data: { type: HEARTBEAT_PING_EVENT } })

      // Nenhum emit/send de "ping" cru acontece no heartbeat — apenas hb:ping.
      for (const ws of sockets) {
        for (const item of ws.sent) {
          const mensagem = JSON.parse(item) as { event?: string }
          if (mensagem.event !== undefined) expect(mensagem.event).not.toBe("ping")
        }
      }

      client.close()
    })

    it("hb:pong recebido não chega ao onMessage nem quebra dedup/replay", async () => {
      vi.useFakeTimers()
      const client = new RealtimeClient(options)
      void client.connect()
      await vi.waitFor(() => expect(sockets[0]).toBeDefined())
      sockets[0]!.simulateOpen()

      sockets[0]!.simulateMessage({ type: HEARTBEAT_PONG_TYPE })
      expect(options.onMessage).not.toHaveBeenCalled()

      // O parse estrito e o fluxo de eventos seguem funcionando normalmente.
      sockets[0]!.simulateMessage({
        type: "event",
        event: {
          eventId: "hb-1", occurredAt: "2026-12-19T10:00:00Z", source: "motor",
          projectId: 1, taskId: 123, type: "task.updated", sequence: 4, payload: {},
        },
      })
      expect(options.onMessage).toHaveBeenCalledTimes(1)

      client.close()
    })

    it("após 2 intervalos consecutivos sem hb:pong fecha o socket e reconecta", async () => {
      vi.useFakeTimers()
      fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ ticket: "ticket-hb-q1" }) })
      const client = new RealtimeClient(options)
      void client.connect()
      await vi.waitFor(() => expect(sockets[0]).toBeDefined())
      sockets[0]!.simulateOpen()

      // Primeiro ping sai; nenhum pong chega → contador em 1 (ainda não força).
      await vi.advanceTimersByTimeAsync(30_000)
      expect(hbEnvelopesDoSocket(sockets[0]!)).toHaveLength(1)
      expect(sockets[0]!.closed).toBe(false)

      // Segundo ping sai sem pong entre os dois pings → 2 ausências → forçar.
      await vi.advanceTimersByTimeAsync(30_000)
      expect(hbEnvelopesDoSocket(sockets[0]!)).toHaveLength(2)
      expect(sockets[0]!.closed).toBe(true) // close() do heartbeat executado

      // Reconexão com backoff padrão de queda (1s): novo socket + novo ticket.
      fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-hb-q2" }) })
      await vi.advanceTimersByTimeAsync(1_000)
      await vi.waitFor(() => expect(sockets[1]).toBeDefined())
      const ws2 = sockets[1]!
      expect(ws2.url).toContain("ticket=ticket-hb-q2")

      client.close()
    })

    it("pong recebido em um dos intervalos zera o contador de ausência", async () => {
      vi.useFakeTimers()
      const client = new RealtimeClient(options)
      void client.connect()
      await vi.waitFor(() => expect(sockets[0]).toBeDefined())
      sockets[0]!.simulateOpen()

      // Ping 1 sem pong → ausente=1. Pong chega antes do ping 2 → contador zera.
      await vi.advanceTimersByTimeAsync(30_000)
      sockets[0]!.simulateMessage({ type: HEARTBEAT_PONG_TYPE })
      await vi.advanceTimersByTimeAsync(30_000) // ping 2 — ausente volta a 1, não força
      expect(hbEnvelopesDoSocket(sockets[0]!)).toHaveLength(2)
      expect(sockets[0]!.closed).toBe(false)

      // Agora dois pings consecutivos sem pong forçam a reconexão.
      await vi.advanceTimersByTimeAsync(90_000) // pings sem pong: após o segundo intervalo consecutivo, fecha e reconecta
      expect(sockets[0]!.closed).toBe(true)

      fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: "ticket-hb-q3" }) })
      client.close() // encerra; a reconexão em si já é coberta no teste anterior
    })

    it("close() para o heartbeat (nenhum hb:ping após fechar)", async () => {
      vi.useFakeTimers()
      const client = new RealtimeClient(options)
      void client.connect()
      await vi.waitFor(() => expect(sockets[0]).toBeDefined())
      sockets[0]!.simulateOpen()

      client.close()
      await vi.advanceTimersByTimeAsync(65_000)
      expect(hbEnvelopesDoSocket(sockets[0]!)).toHaveLength(0)
    })

    it("heartbeatIntervalMs personalizado controla o intervalo", async () => {
      vi.useFakeTimers()
      options.heartbeatIntervalMs = 25_000
      const client = new RealtimeClient(options)
      void client.connect()
      await vi.waitFor(() => expect(sockets[0]).toBeDefined())
      sockets[0]!.simulateOpen()

      await vi.advanceTimersByTimeAsync(24_999)
      expect(hbEnvelopesDoSocket(sockets[0]!)).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(hbEnvelopesDoSocket(sockets[0]!)).toHaveLength(1)

      client.close()
    })

    it("rejeita heartbeatIntervalMs não positivo no construtor", () => {
      options.heartbeatIntervalMs = 0
      expect(() => new RealtimeClient(options)).toThrow(/heartbeatIntervalMs/)
    })
  })
})
