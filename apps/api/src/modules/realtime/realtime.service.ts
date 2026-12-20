import { Injectable } from "@nestjs/common"
import { randomUUID } from "node:crypto"
import type { WebSocket } from "ws"
import { realtimeIngressEventSchema, type AgentMapSnapshot, type NotificationRealtimeEvent, type RealtimeServerMessage, type TaskEventEnvelope, type RealtimeIngressEvent, type HelpDeskRealtimeSnapshot } from "@biblioteca-global/shared"

const LIMITE_EVENTOS_POR_TAREFA = 500
const LIMITE_EVENTOS_HELPDESK = 500
// B10 (task-p2-1298/2215): tetes das estruturas de deduplicação.
// - envelopesPorId: 5000 = janela de replay por projeto (LIMITE_EVENTOS_POR_TAREFA×10).
//   A idempotência por eventId continua garantida para qualquer evento que ainda
//   possa ser reentregue pelos buffers de replay; eventos mais antigos que isso já
//   saíram da janela e uma reentrega seria reconciliada pelo REST.
// - eventosRecebidos: 10000 = 2× a janela de envelopes, cobrindo a faixa em voo
//   (id registrado antes do index, inclusive via aceitarUmaVez externo).
// Eviction FIFO: Map/Set iteram em ordem de inserção e estas coleções só recebem
// chaves novas (o dedup retorna antes de re-inserir), então a primeira chave é a
// mais antiga.
const LIMITE_ENVELOPES_POR_ID = 5000
const LIMITE_IDS_RECEBIDOS = 10000

@Injectable()
export class RealtimeService {
  // Política de memória (TODO(security) resolvido — B10, task-p2-1298/2215):
  // 1) Buffers de replay já eram capados: 500/task, 5000/projeto, 500/helpdesk,
  //    500/notificações — permanecem.
  // 2) Estruturas de dedup (envelopesPorId, eventosRecebidos) ganharam tetos com
  //    eviction do registro mais antigo (ver LIMITE_* acima) — antes cresciam sem
  //    limite.
  // 3) Conexões não acumulam: o RealtimeGateway chama remover(client) no
  //    disconnect e os mapas de inscritos apagam a chave quando o conjunto fica
  //    vazio. Um teto de conexões simultâneas é limite de infraestrutura
  //    (gateway/proxy), não desta estrutura.
  private readonly sequencias = new Map<number, number>()
  private readonly eventos = new Map<string, TaskEventEnvelope[]>()
  private readonly eventosPorProjeto = new Map<number, TaskEventEnvelope[]>()
  private readonly inscritos = new Map<string, Map<WebSocket, number>>()
  private readonly inscritosFeed = new Map<number, Map<WebSocket, number>>()
  private readonly inscritosMapa = new Map<number, Map<WebSocket, number>>()
  private readonly eventosRecebidos = new Set<string>()
  private readonly envelopesPorId = new Map<string, TaskEventEnvelope>()
  private helpDeskSnapshotProvider: ((input: { sessionId: number; userId: number; projectId: number }) => Promise<HelpDeskRealtimeSnapshot | null> | HelpDeskRealtimeSnapshot | null) | null = null
  private readonly helpdeskSequencias = new Map<string, number>()
  // R2 (tarefa helpdesk-classe-agente-invalido-1): `helpdesk.atendimento_indisponivel`
  // é ADITIVO ao buffer de replay do canal helpdesk — emissores antigos
  // seguem sem o tipo e consumidores antigos o ignoram com segurança.
  private readonly helpdeskEventos = new Map<string, Array<{ eventId: string; sequence: number; occurredAt: string; type: "helpdesk.message.created" | "helpdesk.processing.changed" | "helpdesk.tarefa_draft_falhou" | "helpdesk.conformidade_contrato" | "helpdesk.atendimento_indisponivel"; payload: Record<string, unknown> }>>()
  private readonly helpdeskInscritos = new Map<string, Map<WebSocket, number>>()
  private readonly notificacaoSequencias = new Map<string, number>()
  private readonly notificacaoEventos = new Map<string, NotificationRealtimeEvent[]>()
  private readonly notificacaoInscritos = new Map<string, Map<WebSocket, number>>()

  publicar(evento: unknown): TaskEventEnvelope {
    const parsed = realtimeIngressEventSchema.safeParse(evento)
    if (!parsed.success) throw new Error("Evento realtime inválido")
    const input: RealtimeIngressEvent = parsed.data
    const anterior = this.envelopesPorId.get(input.eventId)
    if (anterior) return anterior
    // A entrada é idempotente por eventId. O conjunto também protege contra
    // uma segunda entrega enquanto o envelope ainda está sendo indexado.
    if (!this.aceitarUmaVez(input.eventId)) throw new Error("Evento realtime duplicado")
    const atual = this.sequencias.get(input.projectId) ?? 0
    const envelope: TaskEventEnvelope = {
      ...input,
      sequence: atual + 1,
    }
    this.sequencias.set(envelope.projectId, envelope.sequence)
    this.envelopesPorId.set(envelope.eventId, envelope)
    this.evictarMaisAntigo(this.envelopesPorId, LIMITE_ENVELOPES_POR_ID)
    const chave = this.chave(envelope.projectId, envelope.taskId)
    const lista = this.eventos.get(chave) ?? []
    lista.push(envelope)
    if (lista.length > LIMITE_EVENTOS_POR_TAREFA) lista.splice(0, lista.length - LIMITE_EVENTOS_POR_TAREFA)
    this.eventos.set(chave, lista)
    this.enviar(chave, { type: "event", event: envelope })
    const feed = this.eventosPorProjeto.get(envelope.projectId) ?? []
    feed.push(envelope)
    if (feed.length > LIMITE_EVENTOS_POR_TAREFA * 10) feed.splice(0, feed.length - LIMITE_EVENTOS_POR_TAREFA * 10)
    this.eventosPorProjeto.set(envelope.projectId, feed)
    this.enviarFeed(envelope.projectId, { type: "event", event: envelope })
    this.enviarMapa(envelope.projectId, { type: "event", event: envelope })
    return envelope
  }

  /** task-p2-1298/2212 (B5): sequência atual do tenant (para o envelope do task_snapshot). */
  sequenciaAtual(projectId: number): number {
    return this.sequencias.get(projectId) ?? 0
  }

  aceitarUmaVez(eventId: string): boolean {
    if (this.eventosRecebidos.has(eventId)) return false
    this.eventosRecebidos.add(eventId)
    this.evictarMaisAntigo(this.eventosRecebidos, LIMITE_IDS_RECEBIDOS)
    return true
  }

  /**
   * B10: eviction do registro mais antigo quando a coleção ultrapassa o teto.
   * Map/Set preservam ordem de inserção e os chamadores só inserem chaves novas
   * (dedup retorna antes de re-inserir), então `keys().next()` é o mais antigo.
   * A idempotência recente e a janela de replay permanecem preservadas.
   */
  private evictarMaisAntigo<T>(colecao: Map<string, T> | Set<string>, limite: number): void {
    while (colecao.size > limite) {
      const maisAntigo = colecao.keys().next().value
      if (maisAntigo === undefined) break
      colecao.delete(maisAntigo)
    }
  }

  inscrever(taskId: number, projectId: number, client: WebSocket, lastSequence?: number): { currentSequence: number; replayAvailable: boolean } {
    const chave = this.chave(projectId, taskId)
    const inscritos = this.inscritos.get(chave) ?? new Map<WebSocket, number>()
    inscritos.set(client, projectId)
    this.inscritos.set(chave, inscritos)
    const lista = this.eventos.get(chave) ?? []
    const atual = this.sequencias.get(projectId) ?? 0
    if (lastSequence !== undefined) {
      const primeiro = lista[0]?.sequence
      if (primeiro !== undefined && lastSequence < primeiro - 1) return { currentSequence: atual, replayAvailable: false }
      for (const event of lista) if (event.projectId === projectId && event.sequence > lastSequence) this.enviarPara(client, { type: "event", event })
    }
    return { currentSequence: atual, replayAvailable: true }
  }

  remover(client: WebSocket): void {
    for (const [taskId, inscritos] of this.inscritos) {
      inscritos.delete(client)
      if (inscritos.size === 0) this.inscritos.delete(taskId)
    }
    for (const [projectId, inscritos] of this.inscritosFeed) {
      inscritos.delete(client)
      if (inscritos.size === 0) this.inscritosFeed.delete(projectId)
    }
    for (const [projectId, inscritos] of this.inscritosMapa) {
      inscritos.delete(client)
      if (inscritos.size === 0) this.inscritosMapa.delete(projectId)
    }
    for (const [key, inscritos] of this.helpdeskInscritos) {
      inscritos.delete(client)
      if (inscritos.size === 0) this.helpdeskInscritos.delete(key)
    }
    for (const [key, inscritos] of this.notificacaoInscritos) {
      inscritos.delete(client)
      if (inscritos.size === 0) this.notificacaoInscritos.delete(key)
    }
  }

  inscreverHelpDesk(projectId: number, userId: number, sessionId: number, client: WebSocket, snapshot: HelpDeskRealtimeSnapshot, lastSequence?: number): { currentSequence: number; replayAvailable: boolean } {
    const key = this.helpDeskKey(projectId, userId, sessionId)
    const inscritos = this.helpdeskInscritos.get(key) ?? new Map<WebSocket, number>()
    inscritos.set(client, userId)
    this.helpdeskInscritos.set(key, inscritos)
    const atual = this.helpdeskSequencias.get(key) ?? 0
    this.enviarPara(client, { type: "helpdesk_snapshot", sessaoId: sessionId, currentSequence: atual, snapshot })
    const lista = this.helpdeskEventos.get(key) ?? []
    if (lastSequence !== undefined) {
      const primeiro = lista[0]?.sequence
      if (primeiro !== undefined && lastSequence < primeiro - 1) return { currentSequence: atual, replayAvailable: false }
      for (const event of lista) if (event.sequence > lastSequence) this.enviarPara(client, { type: "event", event: { ...event, projectId, taskId: sessionId, source: "helpdesk", organizationId: undefined } })
    }
    return { currentSequence: atual, replayAvailable: true }
  }

  publicarHelpDesk(input: { projectId: number; userId: number; sessionId: number; type: "helpdesk.message.created" | "helpdesk.processing.changed" | "helpdesk.tarefa_draft_falhou" | "helpdesk.conformidade_contrato" | "helpdesk.atendimento_indisponivel"; payload: Record<string, unknown> }): void {
    const key = this.helpDeskKey(input.projectId, input.userId, input.sessionId)
    const event = { eventId: randomUUID(), sequence: (this.helpdeskSequencias.get(key) ?? 0) + 1, occurredAt: new Date().toISOString(), type: input.type, payload: input.payload }
    this.helpdeskSequencias.set(key, event.sequence)
    const lista = this.helpdeskEventos.get(key) ?? []
    lista.push(event)
    if (lista.length > LIMITE_EVENTOS_HELPDESK) lista.splice(0, lista.length - LIMITE_EVENTOS_HELPDESK)
    this.helpdeskEventos.set(key, lista)
    for (const client of this.helpdeskInscritos.get(key)?.keys() ?? []) {
      this.enviarPara(client, { type: "event", event: { ...event, projectId: input.projectId, taskId: input.sessionId, source: "helpdesk", organizationId: undefined } })
    }
  }

  setHelpDeskSnapshotProvider(provider: ((input: { sessionId: number; userId: number; projectId: number }) => Promise<HelpDeskRealtimeSnapshot | null> | HelpDeskRealtimeSnapshot | null) | null): void {
    this.helpDeskSnapshotProvider = provider
  }

  obterHelpDeskSnapshot(input: { sessionId: number; userId: number; projectId: number }): Promise<HelpDeskRealtimeSnapshot | null> | HelpDeskRealtimeSnapshot | null {
    return this.helpDeskSnapshotProvider?.(input) ?? null
  }

  inscreverFeed(projectId: number, client: WebSocket, lastSequence?: number): { currentSequence: number; replayAvailable: boolean } {
    const inscritos = this.inscritosFeed.get(projectId) ?? new Map<WebSocket, number>()
    inscritos.set(client, projectId)
    this.inscritosFeed.set(projectId, inscritos)
    const lista = this.eventosPorProjeto.get(projectId) ?? []
    const atual = this.sequencias.get(projectId) ?? 0
    if (lastSequence !== undefined) {
      const primeiro = lista[0]?.sequence
      if (primeiro !== undefined && lastSequence < primeiro - 1) return { currentSequence: atual, replayAvailable: false }
      for (const event of lista) if (event.sequence > lastSequence) this.enviarPara(client, { type: "event", event })
    }
    return { currentSequence: atual, replayAvailable: true }
  }

  inscreverMapa(projectId: number, client: WebSocket, snapshot: AgentMapSnapshot, lastSequence?: number): { currentSequence: number; replayAvailable: boolean } {
    const inscritos = this.inscritosMapa.get(projectId) ?? new Map<WebSocket, number>()
    inscritos.set(client, projectId)
    this.inscritosMapa.set(projectId, inscritos)
    const lista = this.eventosPorProjeto.get(projectId) ?? []
    const atual = this.sequencias.get(projectId) ?? 0
    // Envia snapshot inicial imediatamente
    this.enviarPara(client, { type: "map_snapshot", projectId, currentSequence: atual, snapshot })
    if (lastSequence !== undefined) {
      const primeiro = lista[0]?.sequence
      if (primeiro !== undefined && lastSequence < primeiro - 1) return { currentSequence: atual, replayAvailable: false }
      for (const event of lista) if (event.sequence > lastSequence) this.enviarPara(client, { type: "event", event })
    }
    return { currentSequence: atual, replayAvailable: true }
  }

  // task-p2-1298/2212 (B5): o snapshot de detalhe é enviado no subscribe do
  // canal task pelo RealtimeGateway.handleTaskSnapshot (provider
  // TaskDetailSnapshotProvider). O antigo obterSnapshotDetalhe (broadcast para
  // inscritos) não tinha chamador e foi removido — código morto (B5).

  /**
   * Canal "notifications": push por (projectId, usuarioId). O usuário é sempre
   * o autenticado da sessão (claims.sub do JWT) — o corpo do subscribe nunca
   * escolhe o usuário (precedente helpdesk/FORBIDDEN_SUBSCRIPTION).
   */
  inscreverNotificacoes(projectId: number, usuarioId: number, client: WebSocket, lastSequence?: number): { currentSequence: number; replayAvailable: boolean } {
    const key = this.notificacaoKey(projectId, usuarioId)
    const inscritos = this.notificacaoInscritos.get(key) ?? new Map<WebSocket, number>()
    inscritos.set(client, usuarioId)
    this.notificacaoInscritos.set(key, inscritos)
    const atual = this.notificacaoSequencias.get(key) ?? 0
    const lista = this.notificacaoEventos.get(key) ?? []
    if (lastSequence !== undefined) {
      const primeiro = lista[0]?.sequence
      if (primeiro !== undefined && lastSequence < primeiro - 1) return { currentSequence: atual, replayAvailable: false }
      for (const event of lista) if (event.sequence > lastSequence) this.enviarPara(client, event)
    }
    return { currentSequence: atual, replayAvailable: true }
  }

  /** Publica SOMENTE para os sockets do (projectId, usuarioId) informado. */
  publicarNotificacoes(input: {
    projectId: number
    usuarioId: number
    type: "notification.created"
    payload: { notification: Record<string, unknown> }
  } | {
    projectId: number
    usuarioId: number
    type: "notifications.unread.changed"
    payload: { unreadCount: number }
  }): void {
    const key = this.notificacaoKey(input.projectId, input.usuarioId)
    const sequence = (this.notificacaoSequencias.get(key) ?? 0) + 1
    const occurredAt = new Date().toISOString()
    const event: NotificationRealtimeEvent = input.type === "notification.created"
      ? { type: "notification.created", eventId: randomUUID(), sequence, occurredAt, notification: input.payload.notification }
      : { type: "notifications.unread.changed", eventId: randomUUID(), sequence, occurredAt, unreadCount: input.payload.unreadCount }
    this.notificacaoSequencias.set(key, sequence)
    const lista = this.notificacaoEventos.get(key) ?? []
    lista.push(event)
    if (lista.length > LIMITE_EVENTOS_HELPDESK) lista.splice(0, lista.length - LIMITE_EVENTOS_HELPDESK)
    this.notificacaoEventos.set(key, lista)
    for (const client of this.notificacaoInscritos.get(key)?.keys() ?? []) {
      this.enviarPara(client, event)
    }
  }

  private notificacaoKey(projectId: number, usuarioId: number): string {
    return `notifications:${projectId}:${usuarioId}`
  }

  private chave(projectId: number, taskId: number): string {
    return `${projectId}:${taskId}`
  }

  private helpDeskKey(projectId: number, userId: number, sessionId: number): string {
    return `${projectId}:${userId}:${sessionId}`
  }

  private enviar(chave: string, message: RealtimeServerMessage): void {
    for (const client of this.inscritos.get(chave)?.keys() ?? []) this.enviarPara(client, message)
  }

  private enviarFeed(projectId: number, message: RealtimeServerMessage): void {
    for (const client of this.inscritosFeed.get(projectId)?.keys() ?? []) this.enviarPara(client, message)
  }

  private enviarMapa(projectId: number, message: RealtimeServerMessage): void {
    for (const client of this.inscritosMapa.get(projectId)?.keys() ?? []) this.enviarPara(client, message)
  }

  private enviarPara(client: WebSocket, message: RealtimeServerMessage): void {
    if (client.readyState === 1) client.send(JSON.stringify(message))
  }

  criarEnvelope(input: Omit<TaskEventEnvelope, "eventId" | "sequence" | "occurredAt"> & { occurredAt?: string }): TaskEventEnvelope {
    return {
      ...input,
      eventId: randomUUID(),
      sequence: 1,
      occurredAt: input.occurredAt ?? new Date().toISOString(),
    }
  }
}
