import { describe, expect, it } from "vitest"
import {
  agentMapSnapshotSchema,
  notificationRealtimeEventSchema,
  realtimeIngressEventSchema,
  realtimeServerMessageSchema,
  realtimeClientMessageSchema,
  taskDetailSnapshotSchema,
} from "../realtime"

const envelope = {
  eventId: "evt-1",
  occurredAt: "2026-09-30T10:00:00.000Z",
  source: "motor-v3",
  projectId: 7,
  taskId: 42,
  type: "task.counters.updated",
  payload: { counters: { total: 2, running: 1 } },
}

// Payload idêntico ao das linhas `dead` reais do incidente post-deploy
// (batch deploy-e547d365): contadores zerados de tarefa sem external_id — o
// emissor motor-v3 enviava `sourceTaskId: null` e o schema rejeitava com HTTP
// 400 (attempts=20 até 'dead'). Regressão do contrato emissor×schema. O corpo
// abaixo NÃO carrega os campos opcionais; os testes injetam null/string para
// cobrir os três casos do critério de aceite.
const corpoLinhaDeadProducao = {
  eventId: "evt-dead-producao",
  occurredAt: "2026-09-30T10:00:00.000Z",
  source: "gerenteagentes-motor-v3",
  projectId: 640,
  taskId: 1500,
  type: "task.counters.updated",
  payload: { total: 0, pending: 0, running: 0, completed: 0, failed: 0, managedProjectId: 2 },
}


describe("contrato realtime do Mapa de Agentes", () => {
  it("aceita evento e snapshot de mapa válidos", () => {
    expect(realtimeIngressEventSchema.safeParse(envelope).success).toBe(true)
    expect(agentMapSnapshotSchema.safeParse({
      projectId: 7,
      tasks: [{ taskId: 42, status: "running" }],
      counters: { total: 1 },
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "map_snapshot", projectId: 7, currentSequence: 4,
      snapshot: { projectId: 7, tasks: [], counters: { total: 0 } },
    }).success).toBe(true)
  })

  it("rejeita envelope inválido e evento desconhecido com segurança", () => {
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, projectId: 0 }).success).toBe(false)
    expect(realtimeServerMessageSchema.safeParse({
      type: "event", event: { ...envelope, type: "future.event", sequence: 1 },
    }).success).toBe(false)
  })

  it("aceita payload válido com todos os campos obrigatórios", () => {
    const validEnvelope = {
      eventId: "evt-123",
      occurredAt: "2026-09-30T10:00:00.000Z",
      source: "motor-v3",
      projectId: 7,
      taskId: 42,
      type: "task.created",
      payload: { title: "Nova tarefa" },
    }
    expect(realtimeIngressEventSchema.safeParse(validEnvelope).success).toBe(true)
  })

  it("rejeita payload com projectId inválido (zero ou negativo)", () => {
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, projectId: 0 }).success).toBe(false)
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, projectId: -1 }).success).toBe(false)
  })

  it("rejeita payload com taskId inválido (zero ou negativo)", () => {
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, taskId: 0 }).success).toBe(false)
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, taskId: -5 }).success).toBe(false)
  })

  it("rejeita payload com eventId ausente ou vazio", () => {
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, eventId: "" }).success).toBe(false)
    const withoutEventId: Record<string, unknown> = { ...envelope }
    delete withoutEventId.eventId
    expect(realtimeIngressEventSchema.safeParse(withoutEventId).success).toBe(false)
  })

  it("rejeita payload com occurredAt inválido", () => {
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, occurredAt: "not-a-date" }).success).toBe(false)
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, occurredAt: "" }).success).toBe(false)
  })

  // Regressão do incidente post-deploy batch deploy-e547d365 (linhas `dead`
  // reais): o emissor motor-v3 enviava `sourceTaskId`/`subtaskId` null para
  // tarefas sem external_id e o ingresso respondia HTTP 400. O contrato agora
  // aceita nullish nesses campos e normaliza para ausente (valor undefined no
  // resultado parseado — JSON.stringify omite; nunca propaga null ao envelope).
  it("aceita sourceTaskId/subtaskId ausente, null ou string normalizando para ausente", () => {
    const semCampo = realtimeIngressEventSchema.safeParse(envelope)
    expect(semCampo.success).toBe(true)
    if (semCampo.success) {
      expect(semCampo.data.sourceTaskId).toBeUndefined()
      expect(semCampo.data.subtaskId).toBeUndefined()
    }

    const comNull = realtimeIngressEventSchema.safeParse({ ...envelope, sourceTaskId: null, subtaskId: null })
    expect(comNull.success).toBe(true)
    if (comNull.success) {
      // Normalizado para ausente — nunca propaga null ao envelope dos clientes.
      expect(comNull.data.sourceTaskId).toBeUndefined()
      expect(comNull.data.subtaskId).toBeUndefined()
      expect(JSON.parse(JSON.stringify(comNull.data))).not.toHaveProperty("sourceTaskId")
      expect(JSON.parse(JSON.stringify(comNull.data))).not.toHaveProperty("subtaskId")
    }

    const withString = realtimeIngressEventSchema.safeParse({ ...envelope, sourceTaskId: "task-1500", subtaskId: "s-9" })
    expect(withString.success).toBe(true)
    if (withString.success) {
      expect(withString.data.sourceTaskId).toBe("task-1500")
      expect(withString.data.subtaskId).toBe("s-9")
    }

    const comNumero = realtimeIngressEventSchema.safeParse({ ...envelope, subtaskId: 7 })
    expect(comNumero.success).toBe(true)
    if (comNumero.success) expect(comNumero.data.subtaskId).toBe(7)
  })

  it("rejeita valores inválidos não-nulos em sourceTaskId/subtaskId (defesa preservada)", () => {
    // Tipos fora do domínio continuam rejeitados — a tolerância é só a null.
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, sourceTaskId: 42 }).success).toBe(false)
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, sourceTaskId: {} }).success).toBe(false)
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, subtaskId: 0 }).success).toBe(false)
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, subtaskId: -3 }).success).toBe(false)
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, subtaskId: "" }).success).toBe(false)
  })

  it("aceita payload idêntico às linhas dead reais (sourceTaskId null → ok no contrato)", () => {
    // Evidência invertida das linhas `dead` do batch deploy-e547d365: o mesmo
    // corpo que antes recebia HTTP 400 agora passa e normaliza os campos.
    const comNull = realtimeIngressEventSchema.safeParse({ ...corpoLinhaDeadProducao, sourceTaskId: null, subtaskId: null })
    expect(comNull.success).toBe(true)
    if (comNull.success) {
      expect(comNull.data.sourceTaskId).toBeUndefined()
      expect(comNull.data.subtaskId).toBeUndefined()
      expect(comNull.data.payload).toMatchObject({ total: 0, managedProjectId: 2 })
    }
    // O emissor corrigido omite os campos — também aceito.
    expect(realtimeIngressEventSchema.safeParse(corpoLinhaDeadProducao).success).toBe(true)
    // Com external_id presente continua válido.
    expect(realtimeIngressEventSchema.safeParse({ ...corpoLinhaDeadProducao, sourceTaskId: "task-p2-1500" }).success).toBe(true)
  })

it("aceita todos os tipos de evento do catálogo", () => {
    const eventTypes = [
      "task.created", "task.updated", "task.deleted", "task.status.changed", "task.counters.updated",
      "subtask.created", "subtask.updated", "subtask.deleted", "subtask.status.changed",
      "activity.created", "activity.updated", "deploy.diagnostics.updated", "history.entry.created",
      "chat.message.created", "chat.message.updated",
    ]
    for (const type of eventTypes) {
      const result = realtimeIngressEventSchema.safeParse({ ...envelope, type })
      expect(result.success).toBe(true)
    }
  })

  it("aceita evento de chat da tarefa (task.chat.message.created)", () => {
    const chatEvent = {
      ...envelope,
      type: "task.chat.message.created",
      payload: {
        id: 453,
        tarefaId: 42,
        role: "user",
        texto: "Mensagem de teste",
        createdAt: "2026-10-11T10:00:00.000Z",
      },
    }
    expect(realtimeIngressEventSchema.safeParse(chatEvent).success).toBe(true)
  })

  it("rejeita evento desconhecido (fora do catálogo)", () => {
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, type: "unknown.event" }).success).toBe(false)
    expect(realtimeIngressEventSchema.safeParse({ ...envelope, type: "future.feature" }).success).toBe(false)
  })

  it("aceita snapshot de detalhe de tarefa válido", () => {
    const snapshot = {
      projectId: 7,
      taskId: 42,
      task: { id: 42, title: "Tarefa teste", status: "running" },
      subtasks: [{ id: 1, title: "Subtarefa 1", status: "completed" }],
      activities: [{ id: 1, type: "execution", message: "Executando" }],
      diagnostics: [{ canStart: true, reasons: [] }],
      history: [{ id: 1, event: "task.started", occurredAt: "2026-09-30T10:00:00Z" }],
      chat: [{ id: 1, role: "user", text: "Olá", createdAt: "2026-09-30T10:00:00Z" }],
    }
    expect(taskDetailSnapshotSchema.safeParse(snapshot).success).toBe(true)
  })

  it("aceita mensagens de cliente para todos os canais", () => {
    expect(realtimeClientMessageSchema.safeParse({
      type: "subscribe", channel: "task", taskId: 42, lastSequence: 5,
    }).success).toBe(true)
    expect(realtimeClientMessageSchema.safeParse({
      type: "subscribe", channel: "project-feed", lastSequence: 10,
    }).success).toBe(true)
    expect(realtimeClientMessageSchema.safeParse({
      type: "subscribe", channel: "map", lastSequence: 3,
    }).success).toBe(true)
    expect(realtimeClientMessageSchema.safeParse({
      type: "subscribe", channel: "notifications",
    }).success).toBe(true)
    expect(realtimeClientMessageSchema.safeParse({
      type: "subscribe", channel: "notifications", lastSequence: 7,
    }).success).toBe(true)
    expect(realtimeClientMessageSchema.safeParse({ type: "ping" }).success).toBe(true)
    // C2 (heartbeat hb:*): client-message dedicado ao heartbeat.
    expect(realtimeClientMessageSchema.safeParse({ type: "hb:ping" }).success).toBe(true)
  })

  it("canal notifications não aceita id de input (escopo é o usuarioId autenticado)", () => {
    const parse = realtimeClientMessageSchema.safeParse({
      type: "subscribe", channel: "notifications",
    })
    expect(parse.success).toBe(true)
    if (parse.success) {
      // O contrato não carrega campos de usuário no subscribe.
      expect(Object.keys(parse.data)).not.toContain("usuarioId")
      expect(Object.keys(parse.data)).not.toContain("userId")
    }
  })

  it("rejeita mensagem de cliente com canal inválido", () => {
    expect(realtimeClientMessageSchema.safeParse({
      type: "subscribe", channel: "invalid-channel",
    }).success).toBe(false)
  })

  it("rejeita mensagem de cliente task sem taskId", () => {
    expect(realtimeClientMessageSchema.safeParse({
      type: "subscribe", channel: "task",
    }).success).toBe(false)
  })

  it("aceita mensagens de servidor para todos os tipos", () => {
    expect(realtimeServerMessageSchema.safeParse({
      type: "subscribed", taskId: 42, currentSequence: 5,
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "feed_subscribed", currentSequence: 10,
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "map_subscribed", projectId: 7, currentSequence: 3,
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "event", event: { ...envelope, sequence: 1 },
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "map_snapshot", projectId: 7, currentSequence: 4,
      snapshot: { projectId: 7, tasks: [], counters: { total: 0 } },
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "task_snapshot", taskId: 42, currentSequence: 2,
      snapshot: { projectId: 7, taskId: 42, task: {}, subtasks: [], activities: [], diagnostics: [], history: [], chat: [] },
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "replay_unavailable", taskId: 42, currentSequence: 5,
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "feed_replay_unavailable", currentSequence: 10,
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "map_replay_unavailable", projectId: 7, currentSequence: 3,
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "notifications_subscribed", currentSequence: 4,
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "notifications_replay_unavailable", currentSequence: 4,
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "notification.created", eventId: "n-1", sequence: 1,
      occurredAt: "2026-09-30T10:00:00.000Z", notification: { id: 1, titulo: "Lembrete" },
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "notifications.unread.changed", eventId: "n-2", sequence: 2,
      occurredAt: "2026-09-30T10:01:00.000Z", unreadCount: 3,
    }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({ type: "pong" }).success).toBe(true)
    // C2 (heartbeat hb:*): resposta dedicada do gateway; aditiva — o legado
    // "pong" continua válido e tipos desconhecidos seguem rejeitados.
    expect(realtimeServerMessageSchema.safeParse({ type: "hb:pong" }).success).toBe(true)
    expect(realtimeServerMessageSchema.safeParse({
      type: "error", code: "INVALID_SUBSCRIPTION", message: "Inscrição inválida",
    }).success).toBe(true)
  })

  it("aceita map_snapshot com capacityWait reasonCode setup_not_verified (gate de setup)", () => {
    expect(realtimeServerMessageSchema.safeParse({
      type: "map_snapshot", projectId: 7, currentSequence: 5,
      snapshot: {
        projectId: 7,
        tasks: [{
          taskId: 42,
          status: "planned",
          capacityWait: {
            phase: "development",
            reasonCode: "setup_not_verified",
            limitScope: "project",
            limitValue: 0,
            provider: null,
          },
        }],
        counters: { total: 1 },
      },
    }).success).toBe(true)
  })

  it("aceita map_snapshot com capacityWait reasonCode deploy_drain (modo dreno anti-fome de deploy)", () => {
    expect(realtimeServerMessageSchema.safeParse({
      type: "map_snapshot", projectId: 7, currentSequence: 6,
      snapshot: {
        projectId: 7,
        tasks: [{
          taskId: 42,
          status: "planned",
          capacityWait: {
            phase: "development",
            reasonCode: "deploy_drain",
            limitScope: "global",
            limitValue: 45,
            provider: null,
          },
        }],
        counters: { total: 1 },
      },
    }).success).toBe(true)
    // Código desconhecido continua rejeitado (enum aditivo, não aberto).
    const invalido = realtimeServerMessageSchema.safeParse({
      type: "map_snapshot", projectId: 7, currentSequence: 6,
      snapshot: {
        projectId: 7,
        tasks: [{
          taskId: 42,
          status: "planned",
          capacityWait: {
            phase: "development",
            reasonCode: "deploy_drain_x",
            limitScope: "global",
            limitValue: 45,
            provider: null,
          },
        }],
        counters: { total: 1 },
      },
    })
    expect(invalido.success).toBe(false)
  })

  it("aceita map_snapshot com capacityWait reasonCode priority_hold (prioridade de tarefa sem funcionalidade)", () => {
    expect(realtimeServerMessageSchema.safeParse({
      type: "map_snapshot", projectId: 7, currentSequence: 7,
      snapshot: {
        projectId: 7,
        tasks: [{
          taskId: 42,
          status: "planned",
          capacityWait: {
            phase: "analysis",
            reasonCode: "priority_hold",
            limitScope: "global",
            limitValue: 0,
            provider: null,
          },
        }],
        counters: { total: 1 },
      },
    }).success).toBe(true)
  })

  it("aceita managedProjectId e counters por tarefa no snapshot do mapa (task-p2-1298/§4.1)", () => {
    // managedProjectId = projeto gerenciado da tarefa (tarefas.projetoId);
    // o `projectId` do snapshot continua sendo o tenant que roteia o canal.
    const parse = agentMapSnapshotSchema.safeParse({
      projectId: 640,
      tasks: [{
        taskId: 42,
        title: "Tarefa do mapa",
        status: "running",
        managedProjectId: 7,
        counters: { total: 4, pending: 1, running: 1, completed: 1, failed: 1 },
      }],
      counters: { total: 1 },
    })
    expect(parse.success).toBe(true)
    if (parse.success) {
      expect(parse.data.tasks[0]?.managedProjectId).toBe(7)
      expect(parse.data.tasks[0]?.counters).toEqual({ total: 4, pending: 1, running: 1, completed: 1, failed: 1 })
      // managedProjectId e counters são opcionais (snapshots antigos continuam válidos).
      expect(agentMapSnapshotSchema.safeParse({
        projectId: 640,
        tasks: [{ taskId: 42, status: "running" }],
        counters: { total: 1 },
      }).success).toBe(true)
    }
  })

  it("rejeita managedProjectId inválido no snapshot do mapa", () => {
    expect(agentMapSnapshotSchema.safeParse({
      projectId: 640,
      tasks: [{ taskId: 42, status: "running", managedProjectId: 0 }],
      counters: { total: 1 },
    }).success).toBe(false)
    expect(agentMapSnapshotSchema.safeParse({
      projectId: 640,
      tasks: [{ taskId: 42, status: "running", managedProjectId: -1 }],
      counters: { total: 1 },
    }).success).toBe(false)
  })

  it("aceita eventos do canal notifications e rejeita payloads inválidos", () => {
    expect(notificationRealtimeEventSchema.safeParse({
      type: "notification.created", eventId: "n-1", sequence: 1,
      occurredAt: "2026-09-30T10:00:00.000Z", notification: { id: 10, tipo: "lembrete" },
    }).success).toBe(true)
    expect(notificationRealtimeEventSchema.safeParse({
      type: "notifications.unread.changed", eventId: "n-2", sequence: 2,
      occurredAt: "2026-09-30T10:01:00.000Z", unreadCount: 0,
    }).success).toBe(true)
    expect(notificationRealtimeEventSchema.safeParse({
      type: "notification.created", eventId: "", sequence: 1,
      occurredAt: "2026-09-30T10:00:00.000Z", notification: {},
    }).success).toBe(false)
    expect(notificationRealtimeEventSchema.safeParse({
      type: "notifications.unread.changed", eventId: "n-3", sequence: 0,
      occurredAt: "2026-09-30T10:00:00.000Z", unreadCount: -1,
    }).success).toBe(false)
    expect(notificationRealtimeEventSchema.safeParse({
      type: "notification.expired", eventId: "n-4", sequence: 1,
      occurredAt: "2026-09-30T10:00:00.000Z",
    }).success).toBe(false)
  })
})
