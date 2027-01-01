/**
 * Schema Drizzle do Motor-v3 — catálogo event-driven
 *
 * Reflete as tabelas definidas na ESPECIFICACAO.md §15.
 * As tabelas existentes (tarefas, subtarefas, bloqueios, etc.) continuam
 * fora deste schema e são acessadas via queries diretas (DrizzleDb legado
 * ou SQL puro no repositório).
 */

import { mysqlTable, int, bigint, varchar, text, json, timestamp, tinyint, mysqlEnum, index, uniqueIndex } from 'drizzle-orm/mysql-core'
import { sql } from 'drizzle-orm'

// ============================================================
// motor_events — o que pode acontecer
// ============================================================
export const motorEvents = mysqlTable('motor_events', {
  id: int('id').primaryKey().autoincrement(),
  code: varchar('code', { length: 100 }).notNull().unique(),
  name: varchar('name', { length: 255 }).notNull(),
  category: mysqlEnum('category', ['erro', 'verificacao', 'conclusao', 'estado', 'humano', 'infra']).notNull(),
  scope: mysqlEnum('scope', ['global', 'projeto', 'tarefa', 'subtarefa']).notNull().default('subtarefa'),
  priority: int('priority').notNull().default(100),
  active: tinyint('active').notNull().default(1),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: timestamp('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
})

// ============================================================
// motor_patterns — regex/string para detectar eventos
// ============================================================
export const motorPatterns = mysqlTable('motor_patterns', {
  id: int('id').primaryKey().autoincrement(),
  eventId: int('event_id').notNull().references(() => motorEvents.id, { onDelete: 'cascade' }),
  pattern: text('pattern').notNull(),
  matchType: mysqlEnum('match_type', ['regex', 'contains', 'exact']).notNull().default('contains'),
  matchTarget: mysqlEnum('match_target', ['code', 'message', 'stack', 'action_result']).notNull().default('message'),
  active: tinyint('active').notNull().default(1),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
})

// ============================================================
// motor_primitives — operações atômicas (código fixo)
// Tabela de referência; registro real em código.
// ============================================================
export const motorPrimitives = mysqlTable('motor_primitives', {
  id: int('id').primaryKey().autoincrement(),
  code: varchar('code', { length: 100 }).notNull().unique(),
  name: varchar('name', { length: 255 }).notNull(),
  domain: mysqlEnum('domain', ['session', 'model', 'git', 'db', 'queue', 'control']).notNull(),
  description: text('description'),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
})

// ============================================================
// motor_actions — composição de primitivas (configurável via banco)
// ============================================================
export const motorActions: any = mysqlTable('motor_actions', {
  id: int('id').primaryKey().autoincrement(),
  code: varchar('code', { length: 100 }).notNull().unique(),
  name: varchar('name', { length: 255 }).notNull(),
  description: text('description'),
  primitivesJson: json('primitives_json').$type<Array<{ primitive: string; params?: Record<string, any> }>>().notNull(),
  onPartialFailure: mysqlEnum('on_partial_failure', ['continue', 'compensate', 'mark_dirty']).notNull().default('continue'),
  compensationActionId: int('compensation_action_id').references(() => motorActions.id, { onDelete: 'set null' }),
  isTerminal: tinyint('is_terminal').notNull().default(0),
  version: int('version').notNull().default(1),
  active: tinyint('active').notNull().default(1),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: timestamp('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
})

// ============================================================
// motor_reactions — cadeia progressiva por evento (1x → 2x → 3x → ...)
// ============================================================
export const motorReactions = mysqlTable('motor_reactions', {
  id: int('id').primaryKey().autoincrement(),
  eventId: int('event_id').notNull().references(() => motorEvents.id, { onDelete: 'cascade' }),
  occurrence: int('occurrence').notNull(),
  actionId: int('action_id').notNull().references(() => motorActions.id, { onDelete: 'cascade' }),
  paramsJson: json('params_json').$type<Record<string, any>>(),
  conditionJson: json('condition_json').$type<Record<string, any>>(),
  version: int('version').notNull().default(1),
  active: tinyint('active').notNull().default(1),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
})

// ============================================================
// motor_occurrences — contagem ativa por evento/tarefa/subtarefa/geração (B13)
// Migration 0133: `subtarefa_key` (gerada, STORED) + índice único de escopo.
// Sem o índice, o INSERT...ON DUPLICATE do EventClassifier nunca incrementa e
// reações de occurrence ≥ 2 ficam inalcançáveis (probe projeto_640 2026-12-13).
// subtarefa_id NULL entra como -1 via coluna gerada — NULLs não colidem em
// índice comum, e os pontos analysis/provider usam escopo nulo.
// ============================================================
export const motorOccurrences = mysqlTable('motor_occurrences', {
  id: int('id').primaryKey().autoincrement(),
  eventId: int('event_id').notNull().references(() => motorEvents.id, { onDelete: 'cascade' }),
  tarefaId: varchar('tarefa_id', { length: 100 }).notNull(),
  subtarefaId: int('subtarefa_id'),
  generation: int('generation').notNull().default(1),
  count: int('count').notNull().default(1),
  lastOccurredAt: timestamp('last_occurred_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  subtarefaKey: int('subtarefa_key').generatedAlwaysAs(sql.raw('IFNULL(`subtarefa_id`, -1)'), { mode: 'stored' }),
}, (table) => [
  uniqueIndex('motor_occurrences_scope_unique').on(table.eventId, table.tarefaId, table.subtarefaKey, table.generation),
])

// ============================================================
// motor_promotion_state — compensação B20 (dirty flag)
// ============================================================
export const motorPromotionState = mysqlTable('motor_promotion_state', {
  id: int('id').primaryKey().autoincrement(),
  tarefaId: varchar('tarefa_id', { length: 100 }).notNull().unique(),
  dirty: tinyint('dirty').notNull().default(0),
  conflictFilesJson: json('conflict_files_json').$type<string[]>(),
  attempts: int('attempts').notNull().default(0),
  lastAttemptAt: timestamp('last_attempt_at'),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: timestamp('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
})

// ============================================================
// motor_catalog_proposals — aprendizado do Monitor (B01)
// ============================================================
export const motorCatalogProposals = mysqlTable('motor_catalog_proposals', {
  id: int('id').primaryKey().autoincrement(),
  source: mysqlEnum('source', ['monitor', 'human']).notNull(),
  status: mysqlEnum('status', ['auto_activated', 'pending_review', 'approved', 'rejected']).notNull().default('pending_review'),
  eventId: int('event_id').references(() => motorEvents.id),
  diagnosis: text('diagnosis').notNull(),
  proposalJson: json('proposal_json').$type<Record<string, any>>().notNull(),
  tarefaId: varchar('tarefa_id', { length: 100 }).notNull(),
  subtarefaId: int('subtarefa_id'),
  reviewedBy: varchar('reviewed_by', { length: 100 }),
  reviewNotes: text('review_notes'),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: timestamp('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
})

// ============================================================
// motor_event_log — observabilidade (log estruturado de cada evento)
// ============================================================
export const motorEventLog = mysqlTable('motor_event_log', {
  id: int('id').primaryKey().autoincrement(),
  direction: mysqlEnum('direction', ['sent', 'received', 'event', 'action']).notNull(),
  messageType: varchar('message_type', { length: 200 }).notNull(),
  tarefaId: varchar('tarefa_id', { length: 100 }),
  subtarefaId: int('subtarefa_id'),
  model: varchar('model', { length: 200 }),
  generation: int('generation'),
  correlationId: varchar('correlation_id', { length: 200 }),
  payloadJson: json('payload_json').$type<Record<string, any>>(),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
})

/** Outbox compartilhado com a API para eventos realtime do Mapa. */
export const realtimeEventOutbox = mysqlTable('realtime_event_outbox', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
  eventId: varchar('event_id', { length: 36 }).notNull().unique(),
  taskId: bigint('task_id', { mode: 'number', unsigned: true }).notNull(),
  sourceTaskId: varchar('source_task_id', { length: 64 }),
  projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
  subtaskId: bigint('subtask_id', { mode: 'number', unsigned: true }),
  type: varchar('type', { length: 100 }).notNull(),
  previousStatus: varchar('previous_status', { length: 40 }),
  status: varchar('status', { length: 40 }),
  payload: json('payload').notNull(),
  perTaskSeq: bigint('per_task_seq', { mode: 'number', unsigned: true }).notNull(),
  // task-p2-1359 (subtarefa 1): teto de tentativas por linha — 'dead' nunca é
  // re-selecionado; 'superseded' fica reservado para eventos substituídos.
  deliveryStatus: mysqlEnum('delivery_status', ['pending', 'published', 'failed', 'dead', 'superseded']).notNull().default('pending'),
  attempts: int('attempts').notNull().default(0),
  lastError: text('last_error'),
  /** Próxima tentativa permitida (backoff exponencial por linha); NULL = imediata. */
  nextAttemptAt: timestamp('next_attempt_at'),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  publishedAt: timestamp('published_at'),
})

// ============================================================
// motor_model_cooldown — herdada do v2 (cooldown global de modelos)
// ============================================================
export const motorModelCooldown = mysqlTable('motor_model_cooldown', {
  id: int('id').primaryKey().autoincrement(),
  model: varchar('model', { length: 200 }).notNull(),
  reason: varchar('reason', { length: 100 }).notNull(),
  until: timestamp('until').notNull(),
  occurrences: int('occurrences').notNull().default(1),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: timestamp('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
})

// ============================================================
// analyst_task_sessions — auditoria das sessões de análise do v3
// ============================================================
export const analystTaskSessions = mysqlTable('analyst_task_sessions', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  tarefaId: bigint('tarefa_id', { mode: 'number' }).notNull(),
  sessionKey: varchar('session_key', { length: 300 }).notNull(),
  runtimeSessionId: varchar('runtime_session_id', { length: 300 }),
  model: varchar('model', { length: 200 }).notNull(),
  executionOrder: int('execution_order').notNull(),
  analysisExecutionId: varchar('analysis_execution_id', { length: 200 }),
  analysisAttemptId: varchar('analysis_attempt_id', { length: 100 }),
  modelAttempt: int('model_attempt').notNull().default(1),
  status: varchar('status', { length: 30 }).notNull().default('active'),
  openedAt: timestamp('opened_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  lastActivityAt: timestamp('last_activity_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  closedAt: timestamp('closed_at'),
  closeReason: varchar('close_reason', { length: 100 }),
  /** Assinatura de falha persistida na sessão do analista (migrations 0153/0154; task-urg-phantom-session-5458 / task-p2-1439). */
  lastFailureSignature: varchar('last_failure_signature', { length: 40 }),
  summary: text('summary'),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: timestamp('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
})

export const analystTaskSessionMessages = mysqlTable('analyst_task_session_messages', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  sessionId: bigint('session_id', { mode: 'number' }).notNull(),
  messageKey: varchar('message_key', { length: 300 }).notNull(),
  sequenceNumber: int('sequence_number').notNull(),
  role: varchar('role', { length: 30 }).notNull(),
  phase: varchar('phase', { length: 40 }),
  runId: varchar('run_id', { length: 300 }),
  content: text('content').notNull(),
  contentSha256: varchar('content_sha256', { length: 64 }).notNull(),
  occurredAt: timestamp('occurred_at'),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
})

// ============================================================
// analysis_clarification_checkpoints — retomada incremental da análise
// após clarificação (task-p2-1040). Append-only: rodadas antigas viram
// 'superseded'/'consumed', nunca são apagadas.
// ============================================================
export const analysisClarificationCheckpoints = mysqlTable('analysis_clarification_checkpoints', {
  id: bigint('id', { mode: 'number' }).primaryKey().autoincrement(),
  tarefaId: bigint('tarefa_id', { mode: 'number' }).notNull(),
  roundNumber: int('round_number').notNull().default(1),
  sessionKey: varchar('session_key', { length: 300 }),
  runtimeSessionId: varchar('runtime_session_id', { length: 300 }),
  model: varchar('model', { length: 200 }),
  modelAttempt: int('model_attempt').notNull().default(1),
  analysisAttemptId: varchar('analysis_attempt_id', { length: 100 }),
  analysisExecutionId: varchar('analysis_execution_id', { length: 200 }).notNull(),
  resumeExecutionId: varchar('resume_execution_id', { length: 200 }),
  analystSessionId: bigint('analyst_session_id', { mode: 'number' }),
  questions: json('questions').$type<string[]>().notNull(),
  summary: text('summary'),
  evidence: json('evidence').$type<string[]>(),
  answerChatMessageId: bigint('answer_chat_message_id', { mode: 'number' }),
  status: varchar('status', { length: 30 }).notNull().default('awaiting_response'),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  answeredAt: timestamp('answered_at'),
  consumedAt: timestamp('consumed_at'),
  updatedAt: timestamp('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
})

// ============================================================
// motor_error_solutions — catálogo de erros resolvidos pelo Monitor
// (task-p2-1180). Signature = SHA1 do texto normalizado; recorrência em
// resolved_count; data do problema (first_seen_at) e da última solução
// (last_resolved_at), agente e modelo que resolveram.
// ============================================================
export const motorErrorSolutions = mysqlTable('motor_error_solutions', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
  errorSignature: varchar('error_signature', { length: 64 }).notNull(),
  errorSummary: varchar('error_summary', { length: 500 }).notNull(),
  solutionSummary: text('solution_summary').notNull(),
  causeDetail: text('cause_detail'),
  correctionDetail: text('correction_detail'),
  category: varchar('category', { length: 80 }),
  resolvedByAgent: varchar('resolved_by_agent', { length: 100 }),
  resolvedByModel: varchar('resolved_by_model', { length: 120 }),
  sourceTaskId: varchar('source_task_id', { length: 80 }),
  sourceSubtaskId: bigint('source_subtask_id', { mode: 'number', unsigned: true }),
  blockEventId: bigint('block_event_id', { mode: 'number', unsigned: true }),
  blockReason: varchar('block_reason', { length: 120 }),
  resolvedCount: int('resolved_count').notNull().default(0),
  firstSeenAt: timestamp('first_seen_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  lastResolvedAt: timestamp('last_resolved_at'),
  createdAt: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: timestamp('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
}, table => [
  index('motor_error_solutions_signature_idx').on(table.errorSignature),
  index('motor_error_solutions_category_idx').on(table.category),
  index('motor_error_solutions_last_resolved_idx').on(table.lastResolvedAt),
])

// ============================================================
// motor_solution_applications — histórico de aplicações de cada solução
// (task-p2-1180). Vincula a solução à tarefa/subtarefa onde ela foi usada;
// used_existing = 1 quando a solução já existia no catálogo e resolveu o
// problema novamente (recorrência), 0 quando foi registrada agora.
// ============================================================
export const motorSolutionApplications = mysqlTable('motor_solution_applications', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
  solutionId: bigint('solution_id', { mode: 'number', unsigned: true }).notNull().references(() => motorErrorSolutions.id, { onDelete: 'cascade' }),
  taskId: varchar('task_id', { length: 80 }),
  subtaskId: bigint('subtask_id', { mode: 'number', unsigned: true }),
  usedExisting: tinyint('used_existing').notNull().default(0),
  /** Id do bloqueio que motivou esta aplicação — dedupe do incremento de reuso (subtarefa 2). */
  appliedBlockEventId: bigint('applied_block_event_id', { mode: 'number', unsigned: true }),
  agentName: varchar('agent_name', { length: 100 }),
  model: varchar('model', { length: 120 }),
  appliedAt: timestamp('applied_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  note: text('note'),
}, table => [
  index('motor_solution_applications_solution_idx').on(table.solutionId),
  index('motor_solution_applications_task_idx').on(table.taskId),
  index('motor_solution_applications_applied_idx').on(table.appliedAt),
  index('motor_solution_applications_dedupe_idx').on(table.solutionId, table.appliedBlockEventId),
])

// ============================================================
// motor_error_solutions_archive — backup próprio da consolidação do catálogo
// (subtarefa 3 da tarefa monitor-solucoes-contagem-reuso-1, migration 0016).
// Cópia fiel das colunas de origem + trilha da mesclagem: toda linha que a
// consolidação remove ('duplicada_consolidada') e o pré-estado de toda linha
// vigente que ela atualiza ('vigente_atualizada') são arquivados ANTES da
// alteração. Sem FK de propósito: o archive sobrevive à remoção das linhas que
// representa (motor_solution_applications.solution_id tem ON DELETE CASCADE e
// a vigente pode mudar de onda em consolidações futuras). Tabela não entra em
// CATALOG_TABLES/REQUIRED_COLUMNS do bootstrap — nada em runtime a consulta;
// é trilha de auditoria/restauro.
// ============================================================
export const motorErrorSolutionsArchive = mysqlTable('motor_error_solutions_archive', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
  solutionId: bigint('solution_id', { mode: 'number', unsigned: true }).notNull(),
  errorSignature: varchar('error_signature', { length: 64 }).notNull(),
  errorSummary: varchar('error_summary', { length: 500 }).notNull(),
  solutionSummary: text('solution_summary').notNull(),
  causeDetail: text('cause_detail'),
  correctionDetail: text('correction_detail'),
  category: varchar('category', { length: 80 }),
  resolvedByAgent: varchar('resolved_by_agent', { length: 100 }),
  resolvedByModel: varchar('resolved_by_model', { length: 120 }),
  sourceTaskId: varchar('source_task_id', { length: 80 }),
  sourceSubtaskId: bigint('source_subtask_id', { mode: 'number', unsigned: true }),
  blockEventId: bigint('block_event_id', { mode: 'number', unsigned: true }),
  blockReason: varchar('block_reason', { length: 120 }),
  resolvedCount: int('resolved_count').notNull(),
  firstSeenAt: timestamp('first_seen_at'),
  lastResolvedAt: timestamp('last_resolved_at'),
  createdAt: timestamp('created_at'),
  updatedAt: timestamp('updated_at'),
  motivo: mysqlEnum('motivo', ['duplicada_consolidada', 'vigente_atualizada']).notNull(),
  consolidatedClassSignature: varchar('consolidated_class_signature', { length: 64 }).notNull(),
  survivingSolutionId: bigint('surviving_solution_id', { mode: 'number', unsigned: true }),
  archivedAt: timestamp('archived_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, table => [
  index('motor_error_solutions_archive_solution_idx').on(table.solutionId),
  index('motor_error_solutions_archive_class_idx').on(table.consolidatedClassSignature),
])

// ============================================================
// realtime_task_status_state — último status PUBLICADO por tarefa no canal
// realtime (task.status.changed). Alimentado pela fronteira transacional e pelo
// reconciliador level-triggered de drift (task-p2-1359/2396, migration 0017): é a
// referência do reconciliador para detectar divergência entre o fato persistido e
// o que o Mapa já recebeu. Não é fonte canônica de negócio (o resolver é).
// Tabela própria do runtime do Motor v3: fora de CATALOG_TABLES/REQUIRED_COLUMNS
// do bootstrap e das tabelas de catálogo compartilhadas com a Biblioteca.
// ============================================================
export const realtimeTaskStatusState = mysqlTable('realtime_task_status_state', {
  taskId: bigint('task_id', { mode: 'number', unsigned: true }).primaryKey(),
  lastStatus: varchar('last_status', { length: 40 }),
  updatedAt: timestamp('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
})
