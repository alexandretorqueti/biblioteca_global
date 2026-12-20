import { Inject, Injectable, Logger } from "@nestjs/common"
import { JwtService } from "@nestjs/jwt"
import { WebSocketGateway, SubscribeMessage, MessageBody, ConnectedSocket } from "@nestjs/websockets"
import type { IncomingMessage } from "node:http"
import type { WebSocket } from "ws"
import { realtimeClientMessageSchema, type RealtimeClientMessage, type AgentMapSnapshot, type HelpDeskRealtimeSnapshot, type TaskDetailSnapshot } from "@biblioteca-global/shared"
import { AUTH_REPOSITORY, type AuthRepository } from "../auth/auth.repository"
import { RealtimeService } from "./realtime.service"

interface SocketSession { projetoId: number; usuarioId: number }

// Janela máxima que um "subscribe" aguarda a autenticação pendente do handshake
// antes de responder INVALID_SUBSCRIPTION (timeout de segurança, ~2s).
const AUTH_WAIT_TIMEOUT_MS = 2_000

// C2 (heartbeat hb:*): nomes dedicados espelhando os constantes exportadas pelo
// RealtimeClient (@biblioteca-global/api-client). Literais locais porque apps/api
// não depende do pacote api-client; os schemas compartilhados já aceitam ambos.
const HEARTBEAT_PING_EVENT = "hb:ping"
const HEARTBEAT_PONG_TYPE = "hb:pong"

export type MapSnapshotProvider = (projectId: number) => Promise<AgentMapSnapshot> | AgentMapSnapshot
export type HelpDeskSnapshotProvider = (input: { sessionId: number; userId: number; projectId: number }) => Promise<HelpDeskRealtimeSnapshot | null> | HelpDeskRealtimeSnapshot | null
/**
 * task-p2-1298/2212 (B5): provider do snapshot de detalhe (`task_snapshot`).
 * Recebe o tenant que roteia o canal (projeto da sessão) e o id da tarefa;
 * retorna null quando a tarefa não pertence ao tenant (FORBIDDEN_SUBSCRIPTION).
 */
export type TaskDetailSnapshotProvider = (input: { projectId: number; taskId: number }) => Promise<TaskDetailSnapshot | null> | TaskDetailSnapshot | null

@Injectable()
@WebSocketGateway({ path: "/api/realtime/ws" })
export class RealtimeGateway {
  private readonly logger = new Logger(RealtimeGateway.name)
  private readonly sessoes = new WeakMap<WebSocket, SocketSession>()
  // Autenticações em andamento, registradas de forma síncrona no handleConnection
  // (antes do primeiro await) para que um "subscribe" despachado durante o
  // handshake possa aguardar a resolução em vez de falhar com INVALID_SUBSCRIPTION.
  private readonly autenticoesPendentes = new Map<WebSocket, Promise<SocketSession | null>>()
  private mapSnapshotProvider: MapSnapshotProvider | null = null
  private helpDeskSnapshotProvider: HelpDeskSnapshotProvider | null = null
  private taskDetailSnapshotProvider: TaskDetailSnapshotProvider | null = null

  constructor(
    @Inject(JwtService) private readonly jwt: JwtService,
    @Inject(AUTH_REPOSITORY) private readonly authRepository: AuthRepository,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
  ) {}

  setMapSnapshotProvider(provider: MapSnapshotProvider | null): void {
    this.mapSnapshotProvider = provider
  }

  setHelpDeskSnapshotProvider(provider: HelpDeskSnapshotProvider | null): void {
    this.helpDeskSnapshotProvider = provider
    this.realtime.setHelpDeskSnapshotProvider(provider)
  }

  setTaskDetailSnapshotProvider(provider: TaskDetailSnapshotProvider | null): void {
    this.taskDetailSnapshotProvider = provider
  }

  handleConnection(client: WebSocket, request: IncomingMessage): Promise<void> {
    // A promise de autenticação é criada e registrada SINCRONAMENTE (antes de
    // qualquer await): o Nest despacha @SubscribeMessage sem esperar o
    // handleConnection concluir, e o subscribe usa esta entrada para aguardar
    // a autenticação em vez de rejeitar com INVALID_SUBSCRIPTION por corrida.
    const autenticacao = this.autenticar(request)
    this.autenticoesPendentes.set(client, autenticacao)
    return autenticacao.then((session) => {
      this.autenticoesPendentes.delete(client)
      if (session) {
        this.sessoes.set(client, session)
        return
      }
      this.logger.warn("Conexão realtime rejeitada")
      client.close(1008, "Não autorizado")
    })
  }

  private async autenticar(request: IncomingMessage): Promise<SocketSession | null> {
    try {
      const url = new URL(request.url ?? "/", "http://localhost")
      const ticket = url.searchParams.get("ticket")
      const cookieToken = this.cookie(request.headers.cookie, "bg_access_token")
      const token = ticket ?? cookieToken
      if (!token) throw new Error("ticket ou cookie ausente")
      const claims = await this.jwt.verifyAsync<Record<string, unknown>>(token)
      if (typeof claims.sub !== "number" || typeof claims.projetoId !== "number") throw new Error("claims inválidos")
      // Ticket WebSocket: exige kind="ws-ticket" (rejeita access tokens normais).
      // Access token normal: não tem kind, aceita via cookie (dev local).
      const temTicket = ticket != null
      const kindOk = temTicket ? claims.kind === "ws-ticket" : claims.kind == null
      if (!kindOk) throw new Error("tipo de token incorreto")
      const scope = await this.authRepository.resolveScope(claims.sub as number, claims.projetoId as number)
      if (!scope) throw new Error("escopo inválido")
      return { projetoId: claims.projetoId as number, usuarioId: claims.sub as number }
    } catch {
      return null
    }
  }

  handleDisconnect(client: WebSocket): void {
    this.realtime.remover(client)
    this.sessoes.delete(client)
    this.autenticoesPendentes.delete(client)
  }

  private aguardarAutenticacao(client: WebSocket, timeoutMs: number = AUTH_WAIT_TIMEOUT_MS): Promise<SocketSession | null> {
    const pendente = this.autenticoesPendentes.get(client)
    if (!pendente) return Promise.resolve(null)
    return new Promise<SocketSession | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs)
      pendente.then(
        (session) => {
          clearTimeout(timer)
          resolve(session)
        },
        () => {
          clearTimeout(timer)
          resolve(null)
        },
      )
    })
  }

  @SubscribeMessage("subscribe")
  async subscribe(@ConnectedSocket() client: WebSocket, @MessageBody() raw: unknown): Promise<void> {
    const parsed = realtimeClientMessageSchema.safeParse(raw)
    let session = this.sessoes.get(client)
    if (!session && this.autenticoesPendentes.has(client)) {
      // Corrida handshake×subscribe: aguarda a autenticação pendente (com
      // timeout de segurança) antes de validar a sessão.
      const autenticada = await this.aguardarAutenticacao(client)
      if (autenticada) {
        session = autenticada
        this.sessoes.set(client, autenticada)
      }
    }
    if (!session || !parsed.success || parsed.data.type !== "subscribe") {
      client.send(JSON.stringify({ type: "error", code: "INVALID_SUBSCRIPTION", message: "Inscrição inválida" }))
      return
    }
    const message: RealtimeClientMessage = parsed.data
    if (session.projetoId <= 0) {
      client.send(JSON.stringify({ type: "error", code: "INVALID_SUBSCRIPTION", message: "Tarefa inválida" }))
      return
    }
    if (message.channel === "project-feed") {
      const result = this.realtime.inscreverFeed(session.projetoId, client, message.lastSequence)
      if (!result.replayAvailable) {
        client.send(JSON.stringify({ type: "feed_replay_unavailable", currentSequence: result.currentSequence }))
      }
      client.send(JSON.stringify({ type: "feed_subscribed", currentSequence: result.currentSequence }))
      return
    }
    if (message.channel === "map") {
      void this.handleMapSubscription(client, session.projetoId, message.lastSequence)
      return
    }
    if (message.channel === "task") {
      if (!message.taskId || message.taskId <= 0) {
        client.send(JSON.stringify({ type: "error", code: "INVALID_SUBSCRIPTION", message: "Tarefa inválida" }))
        return
      }
      const result = this.realtime.inscrever(message.taskId, session.projetoId, client, message.lastSequence)
      if (!result.replayAvailable) {
        client.send(JSON.stringify({ type: "replay_unavailable", taskId: message.taskId, currentSequence: result.currentSequence }))
      }
      client.send(JSON.stringify({ type: "subscribed", taskId: message.taskId, currentSequence: result.currentSequence }))
      // task-p2-1298/2212 (B5): snapshot inicial do detalhe após a inscrição.
      // Best-effort: falha de montagem do snapshot não derruba a inscrição já
      // confirmada (o front mantém a carga REST como fallback).
      void this.handleTaskSnapshot(client, session.projetoId, message.taskId)
      return
    }
    if (message.channel === "helpdesk") {
      if (!message.sessaoId) {
        client.send(JSON.stringify({ type: "error", code: "INVALID_SUBSCRIPTION", message: "Sessão HelpDesk inválida" }))
        return
      }
      const snapshot = await this.realtime.obterHelpDeskSnapshot({ sessionId: message.sessaoId, userId: session.usuarioId, projectId: session.projetoId })
      if (!snapshot || snapshot.usuarioId !== session.usuarioId || snapshot.projetoId !== session.projetoId || snapshot.sessaoId !== message.sessaoId) {
        client.send(JSON.stringify({ type: "error", code: "FORBIDDEN_SUBSCRIPTION", message: "Sessão HelpDesk não pertence ao escopo autenticado" }))
        return
      }
      const result = this.realtime.inscreverHelpDesk(session.projetoId, session.usuarioId, message.sessaoId, client, snapshot, message.lastSequence)
      if (!result.replayAvailable) client.send(JSON.stringify({ type: "helpdesk_replay_unavailable", sessaoId: message.sessaoId, currentSequence: result.currentSequence }))
      client.send(JSON.stringify({ type: "helpdesk_subscribed", sessaoId: message.sessaoId, currentSequence: result.currentSequence }))
      return
    }
    if (message.channel === "notifications") {
      // Escopo é sempre o usuarioId autenticado (claims.sub do JWT): o body do
      // subscribe nunca escolhe o usuário (precedente helpdesk/FORBIDDEN_SUBSCRIPTION).
      const result = this.realtime.inscreverNotificacoes(session.projetoId, session.usuarioId, client, message.lastSequence)
      if (!result.replayAvailable) {
        client.send(JSON.stringify({ type: "notifications_replay_unavailable", currentSequence: result.currentSequence }))
      }
      client.send(JSON.stringify({ type: "notifications_subscribed", currentSequence: result.currentSequence }))
      return
    }
    client.send(JSON.stringify({ type: "error", code: "INVALID_SUBSCRIPTION", message: "Canal inválido" }))
  }

  private async handleTaskSnapshot(client: WebSocket, projectId: number, taskId: number): Promise<void> {
    if (!this.taskDetailSnapshotProvider) return
    try {
      const snapshot = await this.taskDetailSnapshotProvider({ projectId, taskId })
      // null = a tarefa não pertence ao tenant autenticado (mesma política de
      // escopo do helpdesk/FORBIDDEN_SUBSCRIPTION).
      if (!snapshot) return
      client.send(JSON.stringify({ type: "task_snapshot", taskId, currentSequence: this.realtime.sequenciaAtual(projectId), snapshot }))
    } catch {
      // Falha ao montar o snapshot: sem mensagem de erro para não poluir o
      // canal; o front usa a carga REST (detalhe inicial já veio por lá).
    }
  }

  private async handleMapSubscription(client: WebSocket, projectId: number, lastSequence?: number): Promise<void> {
    if (!this.mapSnapshotProvider) {
      client.send(JSON.stringify({ type: "error", code: "MAP_SNAPSHOT_UNAVAILABLE", message: "Snapshot do mapa indisponível" }))
      return
    }
    try {
      const snapshot = await this.mapSnapshotProvider(projectId)
      const result = this.realtime.inscreverMapa(projectId, client, snapshot, lastSequence)
      if (!result.replayAvailable) {
        client.send(JSON.stringify({ type: "map_replay_unavailable", projectId, currentSequence: result.currentSequence }))
      }
      client.send(JSON.stringify({ type: "map_subscribed", projectId, currentSequence: result.currentSequence }))
    } catch {
      client.send(JSON.stringify({ type: "error", code: "MAP_SNAPSHOT_FAILED", message: "Falha ao obter snapshot do mapa" }))
    }
  }

  // Legado (task-p2-832): mantido inalterado para consumers existentes.
  @SubscribeMessage("ping")
  ping(@ConnectedSocket() client: WebSocket): void {
    client.send(JSON.stringify({ type: "pong" }))
  }

  /**
   * C2 (heartbeat hb:*): resposta dedicada ao {event:"hb:ping"} enviado pelo
   * RealtimeClient a cada ~30s. Nomes próprios evitam ambiguidade com o evento
   * legado "ping" e permitem que o cliente conte pongs ausentes por conexão:
   * sem hb:pong em dois intervalos consecutivos ele fecha o socket e força a
   * reconexão (socket meio-morto atrás de proxy fica invisível de outro jeito).
   */
  @SubscribeMessage(HEARTBEAT_PING_EVENT)
  heartbeatPing(@ConnectedSocket() client: WebSocket): void {
    client.send(JSON.stringify({ type: HEARTBEAT_PONG_TYPE }))
  }

  private cookie(header: string | undefined, name: string): string | undefined {
    return header?.split(";").map((item) => item.trim()).find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1)
  }
}
