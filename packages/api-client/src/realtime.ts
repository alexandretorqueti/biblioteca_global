import { realtimeServerMessageSchema, type RealtimeServerMessage } from "@biblioteca-global/shared"
import type { RealtimeClientOptions } from "./types"

// Defesa em profundidade contra a corrida de autenticação do handshake no
// servidor: o subscribe pode chegar antes de o RealtimeGateway registrar a
// sessão (handleConnection assíncrono), resultando em
// {type:"error",code:"INVALID_SUBSCRIPTION",message:"Inscrição inválida"}.
// O servidor reutiliza esse código para erros determinísticos ("Canal inválido",
// "Tarefa inválida", "Sessão HelpDesk inválida"), portanto o retry só é
// disparado para a assinatura exata da corrida (message === "Inscrição inválida").
const SUBSCRIBE_RETRY_DELAY_MS = 400
const SUBSCRIBE_RETRY_MAX_ATTEMPTS = 3
const SUBSCRIBE_RACE_ERROR_CODE = "INVALID_SUBSCRIPTION"
const SUBSCRIBE_RACE_ERROR_MESSAGE = "Inscrição inválida"

// B10 (task-p2-1298/2215): teto do dedup de eventIds recebidos. O servidor
// reconpõe no máximo a janela de replay por projeto (5000 eventos); acima disso
// nenhuma reentrega legítima é esperada, então manter os ids mais antigos que
// isso não aumenta a proteção. A eviction remove o id mais antigo (Set itera
// em ordem de inserção e só inserimos chaves novas — o `has` retorna antes),
// preservando o dedup da janela recente.
const RECEIVED_EVENT_IDS_MAX = 5000

// C2 (heartbeat hb:*): o RealtimeClient nunca pingava e só reconectava em
// onclose(1s)/falha de ticket(5s); com proxy intermediário um socket meio-morto
// fica invisível (aberto, porém sem tráfego). O heartbeat usa nomes próprios:
// client envia {event:"hb:ping"} a cada HEARTBEAT_INTERVAL_MS após abrir e o
// gateway responde {type:"hb:pong"}. Nomes dedicados evitam qualquer colisão
// com o evento legado "ping" (no socket.io-client esse literal colide com o
// packet-type interno do engine.io; aqui o transporte é WebSocket nativo, mas a
// separação mantém o legado intacto para quem já o consome).
export const HEARTBEAT_PING_EVENT = "hb:ping"
export const HEARTBEAT_PONG_TYPE = "hb:pong"
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000

export class RealtimeClient {
  private socket: WebSocket | null = null
  private stopped = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private readonly factory: (url: string) => WebSocket
  private readonly fetchImpl: typeof fetch
  private lastSequence: number | undefined
  private connectionGeneration = 0
  private readonly receivedEventIds = new Set<string>()
  // Estado do retry de subscribe (por conexão; reseta a cada onopen).
  private subscribeRetryTimer: ReturnType<typeof setTimeout> | null = null
  private subscribeRetryAttempts = 0
  private pendingSubscribeEnvelope: string | null = null
  // Estado do heartbeat hb:* (por conexão; reseta a cada onopen/onclose/close()).
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private pongRecebidoEmConexaoAtual = false
<<<<<<< Updated upstream
  // Intervalos consecutivos sem hb:pong nesta conexão (>=2 força reconexão).
  private pongsAusentesSeguidos = 0
=======
>>>>>>> Stashed changes

  constructor(private readonly options: RealtimeClientOptions) {
    this.factory = options.webSocketFactory ?? ((url) => new WebSocket(url))
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.lastSequence = options.lastSequence
    if ((options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS) <= 0) {
      throw new Error("heartbeatIntervalMs deve ser > 0 (use valores dentro da janela de 25–30s ou omita para o padrão)")
    }
  }

  async connect(): Promise<void> {
    const generation = this.connectionGeneration
    this.stopped = false
    this.options.onStatusChange?.("connecting")
    try {
      // Solicitar ticket temporário via HTTP (cross-origin: cookie HttpOnly não chega no WS)
      const ticket = await this.solicitarTicket()
      // A troca de tarefa pode fechar o cliente enquanto o ticket ainda está
      // sendo obtido. Não crie um socket órfão quando essa chamada terminar.
      if (this.stopped || generation !== this.connectionGeneration) return
      const query = new URLSearchParams({ ticket })
      if ((this.options.channel ?? "task") === "task" && this.options.taskId !== undefined) {
        query.set("taskId", String(this.options.taskId))
      }
      if (this.lastSequence !== undefined) query.set("lastSequence", String(this.lastSequence))
      const socket = this.factory(`${this.options.url}?${query.toString()}`)
      this.conectarSocket(socket)
    } catch {
      this.options.onStatusChange?.("closed")
      if (!this.stopped) this.reconnectTimer = setTimeout(() => { void this.connect() }, 5000)
    }
  }

  private async solicitarTicket(): Promise<string> {
    const token = this.options.getAccessToken()
    if (!token) throw new Error("access token ausente")
    const res = await this.fetchImpl(`${this.options.baseUrl}/realtime/ticket`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    })
    if (!res.ok) throw new Error(`ticket: HTTP ${res.status}`)
    const body = await res.json() as { ticket: string }
    return body.ticket
  }

  // Resiliência de sequência/replay (B2): o servidor reiniciou e a sequência do
  // tenant regrediu (ex.: zerada após restart). Um `currentSequence` menor que
  // o `lastSequence` conhecido é evidência de geração nova — a sequência não
  // pode regredir dentro da mesma geração. Nesse caso o cursor é resetado para
  // o valor reportado; sem isso, todo evento com `sequence <= lastSequence`
  // seria descartado silenciosamente até o contador do servidor ultrapassar o
  // valor antigo (com `Math.max` o cursor nunca reduz — descarte permanente).
  private aplicarCurrentSequence(currentSequence: number): boolean {
    if (this.lastSequence !== undefined && currentSequence < this.lastSequence) {
      this.lastSequence = currentSequence
      return true // regressão detectada: geração nova do servidor
    }
    this.lastSequence = Math.max(this.lastSequence ?? 0, currentSequence)
    return false
  }

  private conectarSocket(socket: WebSocket): void {
    this.socket = socket
    const cancelarSubscribeRetry = (): void => {
      if (this.subscribeRetryTimer !== null) clearTimeout(this.subscribeRetryTimer)
      this.subscribeRetryTimer = null
    }
    const agendarSubscribeRetry = (): void => {
      // Só reenvia se a corrida ainda estiver pendente nesta conexão.
      if (this.socket !== socket) return
      if (this.pendingSubscribeEnvelope === null) return
      if (this.subscribeRetryAttempts >= SUBSCRIBE_RETRY_MAX_ATTEMPTS) return
      this.subscribeRetryAttempts += 1
      const envelope = this.pendingSubscribeEnvelope
      this.subscribeRetryTimer = setTimeout(() => {
        this.subscribeRetryTimer = null
        if (this.socket !== socket || this.stopped || this.pendingSubscribeEnvelope === null) return
        socket.send(envelope)
      }, SUBSCRIBE_RETRY_DELAY_MS)
    }
    const pararHeartbeat = (): void => {
      if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    socket.onopen = () => {
      this.options.onStatusChange?.("open")
      // Cada conexão nova recomeça o orçamento de retries do subscribe.
      cancelarSubscribeRetry()
      this.subscribeRetryAttempts = 0
      // C2: heartbeat hb:* — emite a cada intervalo e conta pongs ausentes por
      // conexão; sem pong em dois intervalos consecutivos força reconexão.
      pararHeartbeat()
      this.pongRecebidoEmConexaoAtual = false
<<<<<<< Updated upstream
      this.pongsAusentesSeguidos = 0
=======
      let pongsAusentesSeguidos = 0
>>>>>>> Stashed changes
      const heartbeatIntervalMs = this.options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
      const enviarPing = (): void => {
        if (this.socket !== socket || this.stopped) return
        try {
          socket.send(JSON.stringify({ event: HEARTBEAT_PING_EVENT, data: { type: HEARTBEAT_PING_EVENT } }))
        } catch {
          // Socket já morto: onclose assume a reconexão.
          return
        }
        if (!this.pongRecebidoEmConexaoAtual) {
<<<<<<< Updated upstream
          this.pongsAusentesSeguidos += 1
          if (this.pongsAusentesSeguidos >= 2 && !this.stopped) {
=======
          pongsAusentesSeguidos += 1
          if (pongsAusentesSeguidos >= 2 && !this.stopped) {
>>>>>>> Stashed changes
            // Dois intervalos consecutivos sem hb:pong — o caminho de rede está
            // suspeito (proxy segurando frames). Fecha o socket e agenda a
            // reconexão diretamente: alguns ambientes não devolvem onclose após
            // um close local em socket meio-morto, então não dependemos só dele.
            this.forcarReconexaoPorHeartbeat(socket)
          }
        } else {
<<<<<<< Updated upstream
          this.pongsAusentesSeguidos = 0
=======
          pongsAusentesSeguidos = 0
>>>>>>> Stashed changes
        }
        // Fim da janela de observação deste intervalo: o flag vale apenas para
        // os próximos pings. Sem isso, um único pong travaria o contador como
        // "presente" para sempre e a detecção de conexão morta pararia.
        this.pongRecebidoEmConexaoAtual = false
      }
      this.heartbeatTimer = setInterval(enviarPing, heartbeatIntervalMs)
      const channel = this.options.channel ?? "task"
      const subscribe = channel === "project-feed" || channel === "map" || channel === "notifications"
        ? { type: "subscribe" as const, channel, lastSequence: this.lastSequence }
        : channel === "helpdesk"
          ? { type: "subscribe" as const, channel, sessaoId: this.options.sessaoId, lastSequence: this.lastSequence }
        : { type: "subscribe" as const, channel, taskId: this.options.taskId, lastSequence: this.lastSequence }
      // O WsAdapter padrão do NestJS roteia mensagens pelo campo "event".
      // Envelopar a inscrição no formato {"event":"subscribe","data":<payload>}
      // para que o @SubscribeMessage("subscribe") do RealtimeGateway seja acionado.
      // Mensagens servidor→cliente permanecem em JSON simples (campo "type").
      const envelope = { event: "subscribe", data: subscribe }
      this.pendingSubscribeEnvelope = JSON.stringify(envelope)
      socket.send(this.pendingSubscribeEnvelope)
    }
    socket.onmessage = (event) => {
      try {
        const parsed: unknown = JSON.parse(String(event.data))
        // C2: resposta do heartbeat tratada ANTES do parse estrito — não passa
        // pelo realtimeServerMessageSchema nem por dedup/replay/sequence. O
        // flag é o contador real de ausência; qualquer pong recebido zera a
        // sequência de intervalos sem resposta.
        if (
          typeof parsed === "object" && parsed !== null &&
          (parsed as { type?: unknown }).type === HEARTBEAT_PONG_TYPE
        ) {
          this.pongRecebidoEmConexaoAtual = true
<<<<<<< Updated upstream
          this.pongsAusentesSeguidos = 0
=======
          pongsAusentesSeguidos = 0
>>>>>>> Stashed changes
          return
        }
        const result = realtimeServerMessageSchema.safeParse(parsed)
        if (result.success) {
          if (result.data.type === "event") {
            // A reconexão pode repetir a última mensagem. Deduplicar antes de
            // entregar ao Mapa evita contadores e atividades duplicados.
            if (this.receivedEventIds.has(result.data.event.eventId)) return
            // O descarte por sequência vale apenas dentro da mesma geração do
            // servidor; regressão de sequência é detectada nos ramos de
            // `currentSequence` (*_subscribed e snapshots) abaixo.
            if (this.lastSequence !== undefined && result.data.event.sequence <= this.lastSequence) return
            this.receivedEventIds.add(result.data.event.eventId)
            // B10: teto com eviction do mais antigo — o dedup cobre a janela de
            // replay (5000), não a vida inteira da instância.
            while (this.receivedEventIds.size > RECEIVED_EVENT_IDS_MAX) {
              const maisAntigo = this.receivedEventIds.values().next().value
              if (maisAntigo === undefined) break
              this.receivedEventIds.delete(maisAntigo)
            }
            this.lastSequence = Math.max(this.lastSequence ?? 0, result.data.event.sequence)
          } else if (result.data.type === "map_snapshot" || result.data.type === "task_snapshot" || result.data.type === "helpdesk_snapshot") {
            const regressao = this.aplicarCurrentSequence(result.data.currentSequence)
            this.options.onMessage(result.data)
            if (regressao) this.options.onServerRestart?.()
            return
          } else if (result.data.type === "error") {
            if (result.data.code === SUBSCRIBE_RACE_ERROR_CODE && result.data.message === SUBSCRIBE_RACE_ERROR_MESSAGE) {
              agendarSubscribeRetry()
            }
          } else if (
            result.data.type === "subscribed" ||
            result.data.type === "feed_subscribed" ||
            result.data.type === "map_subscribed" ||
            result.data.type === "helpdesk_subscribed" ||
            result.data.type === "notifications_subscribed"
          ) {
            // Inscrição confirmada: encerra qualquer retry pendente.
            cancelarSubscribeRetry()
            this.pendingSubscribeEnvelope = null
            // B2: o servidor reporta a sequência atual da geração ativa. Se
            // regrediu em relação ao cursor conhecido, houve restart — o cursor
            // é resetado para o valor reportado e o consumidor é notificado
            // para reconciliar seu estado (ex.: refreshSelected no canal task).
            const regressao = this.aplicarCurrentSequence(result.data.currentSequence)
            this.options.onMessage(result.data)
            if (regressao) this.options.onServerRestart?.()
            return
          }
          this.options.onMessage(result.data)
        }
      } catch { /* mensagens inválidas são descartadas pelo cliente */ }
    }
    socket.onerror = (event) => this.options.onError?.(event)
    socket.onclose = () => {
      if (this.socket !== socket) return
      pararHeartbeat()
      this.pongRecebidoEmConexaoAtual = false
      this.options.onStatusChange?.("closed")
      if (!this.stopped) this.reconnectTimer = setTimeout(() => this.connect(), 1000)
    }
  }

  /**
   * C2: fecha o socket atual para que onclose dispare a reconexão padrão.
   * Guardas de geração evitam fechar um socket já substituído por outra conexão.
   */
  private forcarReconexaoPorHeartbeat(socket: WebSocket): void {
    if (this.socket !== socket || this.stopped) return
    try {
      socket.close()
    } catch { /* fechamento já em andamento — agendamos mesmo assim */ }
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    // Reconexão com o mesmo backoff padrão de queda (1s). Guardas dentro do
    // callback evitam ação duplicada se o onclose também disparar.
    this.reconnectTimer = setTimeout(() => { void this.connect() }, 1_000)
  }

  close(): void {
    this.connectionGeneration += 1
    this.stopped = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
    this.pongRecebidoEmConexaoAtual = false
    if (this.subscribeRetryTimer !== null) clearTimeout(this.subscribeRetryTimer)
    this.subscribeRetryTimer = null
    this.pendingSubscribeEnvelope = null
    this.socket?.close()
    this.socket = null
  }
}

export type { RealtimeServerMessage }
