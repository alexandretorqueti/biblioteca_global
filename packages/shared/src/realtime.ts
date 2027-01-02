import { z } from "zod"

const commandOutputSchema = z.object({
  commandId: z.string(),
  stream: z.enum(["stdout", "stderr"]),
  text: z.string(),
  chunkIndex: z.number().int().nonnegative(),
  truncated: z.boolean().optional(),
})

const taskExecutionPayloadSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("task.started"), payload: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal("task.status.changed"), payload: z.object({ previousStatus: z.string().optional(), status: z.string() }) }),
  z.object({ type: z.literal("task.command.started"), payload: z.object({ commandId: z.string(), command: z.array(z.string()), displayCommand: z.string(), cwd: z.string().optional(), at: z.string().datetime().optional() }) }),
  z.object({ type: z.literal("task.command.output"), payload: commandOutputSchema }),
  z.object({ type: z.literal("task.command.finished"), payload: z.object({ commandId: z.string(), exitCode: z.number().int().nullable(), timedOut: z.boolean(), durationMs: z.number().nonnegative(), success: z.boolean() }) }),
  z.object({ type: z.literal("task.timeout"), payload: z.object({ message: z.string() }) }),
  z.object({ type: z.literal("task.error"), payload: z.object({ message: z.string() }) }),
])

/**
 * Catálogo de eventos consumidos pelo Mapa de Agentes. Eventos do motor sem
 * prefixo (started/progress/...) são mantidos para compatibilidade com o
 * LibraryRealtimeBroadcaster do motor.
 */
export const realtimeEventTypeSchema = z.enum([
  "task.created", "task.updated", "task.deleted", "task.status.changed", "task.counters.updated",
  "task.started", "task.error", "task.timeout", "task.command.started", "task.command.output", "task.command.finished",
  "task.activity.created", "task.chat.delivery.updated", "task.chat.message.created", "task.interaction.checkpoint_requested",
  "task.interaction.awaiting", "task.interaction.resumed",
  "subtask.created", "subtask.updated", "subtask.deleted", "subtask.status.changed",
  "activity.created", "activity.updated", "deploy.diagnostics.updated", "history.entry.created",
  "motor.activity.updated",
  "chat.message.created", "chat.message.updated",
  "started", "progress", "log", "heartbeat", "completed", "failed", "model_unavailable",
  "developer_branch_integrated", "deployed", "clarifying", "system_alert", "system_recovered",
  "helpdesk.message.created", "helpdesk.processing.changed", "helpdesk.tarefa_draft_falhou", "helpdesk.conformidade_contrato",
  // ADITIVO (R2): indisponibilidade do atendimento no HelpDesk — ver
  // helpDeskAtendimentoIndisponivelEventSchema abaixo.
  "helpdesk.atendimento_indisponivel",
])
export type RealtimeEventType = z.infer<typeof realtimeEventTypeSchema>

const taskCountersSchema = z.object({
  total: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative().optional(),
  running: z.number().int().nonnegative().optional(),
  completed: z.number().int().nonnegative().optional(),
  failed: z.number().int().nonnegative().optional(),
})

const capacityWaitSchema = z.object({
  phase: z.enum(["analysis", "development"]),
  // `deploy_swap` existe no motor (TaskCoordinator.reasonCode) desde a
  // migration 0125; o contrato não podia rejeitá-lo sem quebrar snapshots.
  reasonCode: z.enum(["global_limit", "project_limit", "provider_limit", "model_cooldown", "setup_not_verified", "deploy_drain", "deploy_swap", "priority_hold"]),
  limitScope: z.enum(["global", "project", "provider", "model"]),
  limitValue: z.number().int().nonnegative(),
  provider: z.string().nullable(),
  retryAt: z.string().nullable().optional(),
  setupState: z.enum(["setup_faltando", "setup_failed", "setup_em_andamento", "setup_bloqueado"]).nullish(),
  setupError: z.string().nullish(),
  detail: z.string().nullish(),
})

const taskSummarySchema = z.object({
  taskId: z.number().int().positive(),
  title: z.string().optional(),
  status: z.string(),
  /**
   * Projeto gerenciado da tarefa (`tarefas.projeto_id`), distinto do `projectId`
   * do envelope/snapshot — este é o projeto do TENANT que roteia o WebSocket
   * (ex.: 640). O Mapa de Agentes usa `managedProjectId` como identidade de
   * projeto da tarefa (contrato §4.1, subtarefa task-p2-1298/2210 — bug B1).
   * Opcional para não quebrar emissores antigos; o front mantém o projeto
   * anterior quando ausente.
   */
  managedProjectId: z.number().int().positive().optional(),
  counters: taskCountersSchema.optional(),
  updatedAt: z.string().datetime().optional(),
  capacityWait: capacityWaitSchema.nullable().optional(),
})

export const agentMapSnapshotSchema = z.object({
  /** Projeto do TENANT que roteia o canal (não é o projeto gerenciado das tarefas). */
  projectId: z.number().int().positive(),
  tasks: z.array(taskSummarySchema),
  counters: taskCountersSchema,
})
export type AgentMapSnapshot = z.infer<typeof agentMapSnapshotSchema>

export const taskDetailSnapshotSchema = z.object({
  projectId: z.number().int().positive(),
  taskId: z.number().int().positive(),
  task: z.record(z.string(), z.unknown()),
  subtasks: z.array(z.record(z.string(), z.unknown())),
  activities: z.array(z.record(z.string(), z.unknown())),
  diagnostics: z.array(z.record(z.string(), z.unknown())),
  history: z.array(z.record(z.string(), z.unknown())),
  chat: z.array(z.record(z.string(), z.unknown())),
})
export type TaskDetailSnapshot = z.infer<typeof taskDetailSnapshotSchema>

export const helpDeskRealtimeMessageSchema = z.object({
  id: z.number().int().positive(),
  sessaoId: z.number().int().positive(),
  role: z.enum(["agent", "user", "system"]),
  text: z.string(),
  createdAt: z.string().datetime({ offset: true }),
})
export type HelpDeskRealtimeMessage = z.infer<typeof helpDeskRealtimeMessageSchema>

export const helpDeskRealtimeSnapshotSchema = z.object({
  sessaoId: z.number().int().positive(),
  usuarioId: z.number().int().positive(),
  projetoId: z.number().int().positive(),
  mensagens: z.array(helpDeskRealtimeMessageSchema),
})
export type HelpDeskRealtimeSnapshot = z.infer<typeof helpDeskRealtimeSnapshotSchema>

/**
 * Evento consultável gerado quando um contrato válido (`criar_tarefa`) é
 * emitido pelo agente HelpDesk, mas a criação da tarefa draft falha no
 * servidor (ex.: projeto capturado sem agente vinculado). Sem ele, a perda
 * da solicitação só apareceria no log do container (subtarefa 3,
 * task-p1-1177). Payload: sessaoId, projetoId, motivo (mensagem do erro),
 * timestamp.
 */
export const helpDeskTarefaDraftFalhouEventSchema = z.object({
  type: z.literal("helpdesk.tarefa_draft_falhou"),
  payload: z.object({
    sessaoId: z.number().int().positive(),
    projetoId: z.number().int().positive(),
    motivo: z.string().min(1),
    timestamp: z.string().datetime({ offset: true }),
  }),
})
export type HelpDeskTarefaDraftFalhouEvent = z.infer<typeof helpDeskTarefaDraftFalhouEventSchema>

/**
 * Casos da métrica de conformidade do contrato `criar_tarefa` (subtarefa 2 —
 * task helpdesk-contrato-garantias): contrato emitido e recuperado pelo
 * parser; token presente mas JSON irrecuperável; e ausência de token em
 * resposta a uma solicitação clara de alteração (detector
 * `ehSolicitacaoAlteracao`, helpdesk-intencao-alteracao.ts). Os quatro casos
 * `classifier_*` (três da tarefa helpdesk-classifier-intencao-llm-1,
 * subtarefa 2; `classifier_desligado` da tarefa
 * helpdesk-classificador-desligado-1) medem o terceiro julgador — o
 * classificador LLM pequeno/stateless (`classificarIntencaoAlteracaoLlm`,
 * helpdesk-classificador-intencao.ts):
 * `classifier_sim` = veredito SIM no caso que o regex NÃO capturou (o gate
 * «regex OU classifier» disparou), `classifier_nao` = veredito NAO (nenhuma
 * ação), `classifier_indisponivel` = classifier fora do ar/configurado com
 * falha TRANSIENTE (rede, HTTP não-2xx, saída ilegível — caminho conservador:
 * draft criado como suspeito; falso-positivo é apagável, falso-negativo —
 * perder solicitação — não é) e `classifier_desligado` = URL vazia/ausente ⇒
 * SEM nenhuma chamada HTTP (configuração não intencional: comportamento
 * pré-tarefa 1258 — só o regex `ehSolicitacaoAlteracao` cria draft; NENHUM
 * draft nem retry são gerados por este caso).
 */
export const CASOS_CONFORMIDADE_CONTRATO = [
  "contrato_valido",
  "contrato_tenant_rejeitado",
  "contrato_ausente_intencao_alteracao",
  "classifier_sim",
  "classifier_nao",
  "classifier_indisponivel",
  // ADITIVO (tarefa helpdesk-classificador-desligado-1): classificador sem
  // URL configurada — desligado de propósito, distinto de indisponivel.
  "classifier_desligado",
] as const
export type CasoConformidadeContrato = (typeof CASOS_CONFORMIDADE_CONTRATO)[number]

/**
 * Evento de conformidade publicado a cada resposta de agente efetivamente
 * persistida no HelpDesk — permite medir qual falha domina (modelo não emite
 * o contrato, emite quebrado, ou omite em pedido de alteração) antes de
 * qualquer mudança de prompt. Payload: sessaoId, projetoId, caso, timestamp.
 */
export const helpDeskConformidadeContratoEventSchema = z.object({
  type: z.literal("helpdesk.conformidade_contrato"),
  payload: z.object({
    sessaoId: z.number().int().positive(),
    projetoId: z.number().int().positive(),
    caso: z.enum(CASOS_CONFORMIDADE_CONTRATO),
    timestamp: z.string().datetime({ offset: true }),
  }),
})
export type HelpDeskConformidadeContratoEvent = z.infer<typeof helpDeskConformidadeContratoEventSchema>

/**
 * Evento ADITIVO (subtarefa R2 — tarefa «HelpDesk: validacao/fallback do
 * agente na sessao...», incidente 6241): publicado quando o envio é aceito
 * (`processing:true`) mas a cadeia inteira de modelos falha no console BFF
 * (ex.: todos os calls retornam 500) ou o reconciler encerra sem resposta.
 * Sem ele, a mensagem ficava pendurada em «aguardando a resposta» para sempre.
 * Opcional por design: `motivo` não existia antes e payloads ANTIGOS continuam
 * válidos; campos obrigatórios novos quebrariam round-trip sob schemas estritos.
 */
export const helpDeskAtendimentoIndisponivelEventSchema = z.object({
  type: z.literal("helpdesk.atendimento_indisponivel"),
  payload: z.object({
    sessaoId: z.number().int().positive(),
    projetoId: z.number().int().positive(),
    motivo: z.string().min(1).optional(),
    timestamp: z.string().datetime({ offset: true }),
  }),
})
export type HelpDeskAtendimentoIndisponivelEvent = z.infer<typeof helpDeskAtendimentoIndisponivelEventSchema>

export const helpDeskRealtimeEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("helpdesk.message.created"),
    payload: helpDeskRealtimeMessageSchema,
  }),
  z.object({
    type: z.literal("helpdesk.processing.changed"),
    // Extensão ADITIVA (R2): `motivo` é opcional — payloads antigos sem o campo
    // continuam válidos; emissores novos podem explicar a indisponibilidade.
    payload: z.object({ processing: z.boolean(), responded: z.boolean(), motivo: z.string().min(1).optional() }),
  }),
  helpDeskTarefaDraftFalhouEventSchema,
  helpDeskConformidadeContratoEventSchema,
  // ADITIVO (R2): consumidor antigo que receba este tipo cai no default do
  // discriminatedUnion e ignora com segurança; produtor antigo nunca o emite.
  helpDeskAtendimentoIndisponivelEventSchema,
])

export const taskExecutionEventSchema = taskExecutionPayloadSchema
export type TaskExecutionEvent = z.infer<typeof taskExecutionEventSchema>

// Defesa em profundidade do contrato (incidente post-deploy batch deploy-e547d365):
// o zod `.optional()` puro aceita apenas `undefined`, não `null`. Um emissor que
// envie `"sourceTaskId": null`/`"subtaskId": null` (tarefas sem external_id /
// eventos sem subtarefa) faria o ingresso responder HTTP 400. Os campos abaixo
// aceitam nullish e normalizam para ausentes no resultado parseado — o envelope TS
// dos clientes nunca carrega null; valores inválidos continuam rejeitados.
function opcionalToleranteANull<T extends z.ZodTypeAny>(schema: T) {
  return schema.nullish().transform(v => v ?? undefined)
}

const taskEventEnvelopeBaseSchema = z.object({
  eventId: z.string().min(1),
  occurredAt: z.string().datetime(),
  source: z.string(),
  organizationId: z.string().optional(),
  projectId: z.number().int().positive(),
  taskId: z.number().int().positive(),
  sourceTaskId: opcionalToleranteANull(z.string()),
  sourceProjectSlug: z.string().optional(),
  subtaskId: opcionalToleranteANull(z.union([z.number().int().positive(), z.string().min(1)])),
  type: realtimeEventTypeSchema,
  payload: z.record(z.string(), z.unknown()),
})
export const realtimeIngressEventSchema = taskEventEnvelopeBaseSchema
export type RealtimeIngressEvent = z.infer<typeof realtimeIngressEventSchema>

export const taskEventEnvelopeSchema = taskEventEnvelopeBaseSchema.extend({
  sequence: z.number().int().positive(),
})
export type TaskEventEnvelope = z.infer<typeof taskEventEnvelopeSchema>

/**
 * Eventos servidor→cliente do canal "notifications" (push por usuário).
 * O escopo do evento é o (projectId, usuarioId) autenticado do handshake;
 * o body do subscribe NUNCA escolhe o usuário.
 */
export const notificationRealtimeEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("notification.created"),
    eventId: z.string().min(1),
    sequence: z.number().int().positive(),
    occurredAt: z.string().datetime(),
    notification: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal("notifications.unread.changed"),
    eventId: z.string().min(1),
    sequence: z.number().int().positive(),
    occurredAt: z.string().datetime(),
    unreadCount: z.number().int().nonnegative(),
  }),
])
export type NotificationRealtimeEvent = z.infer<typeof notificationRealtimeEventSchema>

export const realtimeClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("subscribe"),
    // O canal "notifications" não aceita id de input: o escopo é o usuarioId da sessão.
    channel: z.union([z.literal("task"), z.literal("project-feed"), z.literal("map"), z.literal("helpdesk"), z.literal("notifications")]),
    taskId: z.number().int().positive().optional(),
    sessaoId: z.number().int().positive().optional(),
    lastSequence: z.number().int().nonnegative().optional(),
  }).refine(
    (data) => data.channel === "task" ? data.taskId !== undefined : data.channel === "helpdesk" ? data.sessaoId !== undefined : true,
    { message: "taskId ou sessaoId é obrigatório para o canal" }
  ),
  // Legado: mantido inalterado para consumers existentes.
  z.object({ type: z.literal("ping") }),
  // C2 (heartbeat hb:*): nomes próprios — no socket.io-client o literal
  // "ping" colide com o packet-type interno do engine.io; aqui o transporte é
  // WebSocket nativo, mas os nomes dedicados evitam ambiguidade e permitem ao
  // cliente distinguir a resposta de saúde da resposta legada.
  z.object({ type: z.literal("hb:ping") }),
])
export type RealtimeClientMessage = z.infer<typeof realtimeClientMessageSchema>

export const realtimeServerMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("subscribed"), taskId: z.number().int().positive(), currentSequence: z.number().int().nonnegative() }),
  z.object({ type: z.literal("feed_subscribed"), currentSequence: z.number().int().nonnegative() }),
  z.object({ type: z.literal("map_subscribed"), projectId: z.number().int().positive(), currentSequence: z.number().int().nonnegative() }),
  z.object({ type: z.literal("event"), event: taskEventEnvelopeSchema }),
  z.object({ type: z.literal("map_snapshot"), projectId: z.number().int().positive(), currentSequence: z.number().int().nonnegative(), snapshot: agentMapSnapshotSchema }),
  z.object({ type: z.literal("task_snapshot"), taskId: z.number().int().positive(), currentSequence: z.number().int().nonnegative(), snapshot: taskDetailSnapshotSchema }),
  z.object({ type: z.literal("helpdesk_subscribed"), sessaoId: z.number().int().positive(), currentSequence: z.number().int().nonnegative() }),
  z.object({ type: z.literal("helpdesk_snapshot"), sessaoId: z.number().int().positive(), currentSequence: z.number().int().nonnegative(), snapshot: helpDeskRealtimeSnapshotSchema }),
  z.object({ type: z.literal("helpdesk_replay_unavailable"), sessaoId: z.number().int().positive(), currentSequence: z.number().int().nonnegative() }),
  ...helpDeskRealtimeEventSchema.options,
  z.object({ type: z.literal("replay_unavailable"), taskId: z.number().int().positive(), currentSequence: z.number().int().nonnegative() }),
  z.object({ type: z.literal("feed_replay_unavailable"), currentSequence: z.number().int().nonnegative() }),
  z.object({ type: z.literal("map_replay_unavailable"), projectId: z.number().int().positive(), currentSequence: z.number().int().nonnegative() }),
  z.object({ type: z.literal("notifications_subscribed"), currentSequence: z.number().int().nonnegative() }),
  z.object({ type: z.literal("notifications_replay_unavailable"), currentSequence: z.number().int().nonnegative() }),
  ...notificationRealtimeEventSchema.options,
  // Legado (resposta ao client-message "ping"): mantido inalterado.
  z.object({ type: z.literal("pong") }),
  // C2 (heartbeat hb:*): resposta dedicada do gateway ao "hb:ping". Aditivo:
  // consumidores que não conheçam este tipo apenas ignoram a mensagem.
  z.object({ type: z.literal("hb:pong") }),
  z.object({ type: z.literal("error"), code: z.string(), message: z.string() }),
])
export type RealtimeServerMessage = z.infer<typeof realtimeServerMessageSchema>

export const REALTIME_REPLAY_UNAVAILABLE_CODE = "replay_unavailable" as const
