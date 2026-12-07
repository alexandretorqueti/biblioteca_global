/**
 * T9 (task-p2-1214, subtarefa 2) — primitivas envelope do catálogo de revisão §6.
 *
 * Quatro primitivas FINAS e GENÉRICAS com os codes canônicos da seed 0120
 * (`motor_primitives`: session_send, session_create, audit_log, feed_event).
 * A semântica de revisão em si (o que dizer, quando, com qual prompt) pertence
 * ao wiring das subtarefas seguintes (T6–T8): aqui há apenas o envelope que o
 * ActionExecutor invoca, resolvendo tudo por `pick(params → metadata → contexto)`
 * — o seed §6 chama estas primitivas SEM params explícitos, então o contexto da
 * reação precisa ser suficiente.
 *
 * - `session_send` (§6 review_return_to_dev): continua a MESMA sessão do dev —
 *   resolve sessionId/sessionKey e message/correctiveContext e chama
 *   `context.consoleApi.sendMessage` (contrato do WorkerConsoleAdapter, mesma
 *   forma usada por `send_message` em `session.ts`).
 * - `session_create` (§6 review_second_opinion): abre sessão nova (próximo
 *   modelo da cadeia) via `context.consoleApi.createSession` com
 *   key/model/agentId de params/metadata e fallback ao contexto; devolve
 *   sessionId/sessionKey escritos no contexto para as primitivas seguintes
 *   da ação (padrão de `create_session`).
 * - `audit_log` (audit_log/review_fail_open/calibration_record): append-only
 *   em `motor_operation_log` — destino canônico de auditoria do Motor
 *   (`OperationLogger`/TaskCancelConsumer; `INSERT IGNORE`, enum de `phase`
 *   é a fonte da verdade, incl. fases de deploy da migration 0071).
 * - `feed_event` (review_fail_open, D2): append em `tarefa_eventos`
 *   (`origem='motor'`, evento varchar(40), alvo resolvido por id externo ou
 *   numérico — padrão `TaskEventRecorder`/VerificationRouting).
 *
 * Invariante de falha (gate do executor): handler NUNCA lança — erro vira
 * `{ success:false, message }` estruturado (contrato `result.message ?? fallback`
 * do ActionExecutor, documentado em `types.ts`) e o executor segue o
 * `on_partial_failure='continue'` das ações do §6. Nenhuma ação nova é terminal
 * (D1: bloqueio pertence exclusivamente ao caminho `worker_exhausted`).
 *
 * Nenhum call-site é criado aqui: o wiring nos fluxos de execução/revisão é das
 * subtarefas T7/T8. Primitivas existentes não são modificadas.
 */

import { randomUUID } from 'node:crypto'
import type { PrimitiveContext, PrimitiveDefinition, PrimitiveResult } from './types.js'

/** Resultado estendido: `message` além de `error` (contrato do ActionExecutor). */
interface ReviewPrimitiveResult extends PrimitiveResult {
  message?: string
}

/** Contrato mínimo de consulta SQL (mysql2: Pool, PoolConnection ou mock de teste). */
export interface ReviewQueryable {
  query: (sql: string, params?: readonly unknown[]) => Promise<unknown>
}

type ReviewContextWithExtras = PrimitiveContext & {
  pool?: unknown
  metadata?: Record<string, unknown>
  correlationId?: string
  causationId?: string
  eventCode?: string
}

/**
 * Resolve o queryable na ordem: `pool` do contexto (espelho do padrão de
 * injeção das primitivas de feature/GF13) → `context.db`. Aceita também
 * objects com apenas `execute` (mysql2 Pool satisfaz ambos).
 */
function resolveQueryable(context: ReviewContextWithExtras): ReviewQueryable | null {
  const candidates = [context.pool, context.db]
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue
    const asQuery = candidate as { query?: unknown; execute?: unknown }
    if (typeof asQuery.query === 'function') return candidate as ReviewQueryable
    if (typeof asQuery.execute === 'function') {
      return {
        query: (sql: string, params?: readonly unknown[]) =>
          (asQuery.execute as (sql: string, params?: readonly unknown[]) => Promise<unknown>)(sql, params ?? []),
      }
    }
  }
  return null
}

/** Primeiro valor definido entre params do catálogo, metadata do contexto e o próprio contexto. */
function pick(context: ReviewContextWithExtras, params: Record<string, unknown> | undefined, ...keys: string[]): unknown {
  const metadata = (context.metadata ?? {}) as Record<string, unknown>
  const contextFields = context as unknown as Record<string, unknown>
  for (const key of keys) {
    if (params && params[key] !== undefined && params[key] !== null) return params[key]
    if (metadata[key] !== undefined && metadata[key] !== null) return metadata[key]
    if (contextFields[key] !== undefined && contextFields[key] !== null) return contextFields[key]
  }
  return undefined
}

function failure(message: string): ReviewPrimitiveResult {
  return { success: false, error: message, message }
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

/** `motor_operation_log.phase` — enum do banco é a fonte da verdade (0054 + 0071). */
const OPERATION_PHASES = new Set([
  'received', 'decision', 'action', 'primitive', 'completed', 'failed', 'rejected',
  'deploy_lock_acquired', 'deploy_wait_completed', 'forced_pause_for_deploy', 'deploy_lock_released',
])

/** `motor_operation_log.outcome` — enum do banco (0054). */
const OPERATION_OUTCOMES = new Set(['pending', 'executed', 'skipped', 'rejected', 'succeeded', 'failed'])

/**
 * session_send — envelope de continuidade de sessão (correctiveContext §6).
 * Sem consoleApi ou sem sessão resolvível → falha estruturada com `message`
 * (nunca lança); o texto em si é responsabilidade do wiring (T7/T8).
 */
export const sessionSend: PrimitiveDefinition = {
  code: 'session_send',
  name: 'Enviar mensagem a uma sessão existente',
  domain: 'session',
  handler: async (context, params): Promise<ReviewPrimitiveResult> => {
    try {
      const ctx = context as ReviewContextWithExtras
      const consoleApi = ctx.consoleApi
      if (!consoleApi || typeof consoleApi.sendMessage !== 'function') {
        return failure('session_send: Console API não disponível no contexto')
      }

      const sessionId = textOf(pick(ctx, params, 'sessionId')).trim()
      const sessionKey = textOf(pick(ctx, params, 'sessionKey')).trim()
      if (!sessionId && !sessionKey) {
        return failure('session_send: sessionId/sessionKey indisponíveis (params → metadata → contexto)')
      }

      const message = textOf(pick(ctx, params, 'message', 'mensagem', 'correctiveContext'))
      if (!message.trim()) {
        return failure('session_send: parâmetro "message" é obrigatório (texto vazio)')
      }

      // O contrato canônico das primitivas é o do WorkerConsoleAdapter
      // ({ sessionId, message }); sessionKey segue junto para implementações
      // que localizam a sessão pela key (ex.: ConsoleHttpApi).
      await consoleApi.sendMessage({
        ...(sessionId ? { sessionId } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        message,
      })

      ctx.logger?.info?.('session_send: mensagem enviada', {
        sessionId: sessionId || null,
        sessionKey: sessionKey || null,
        messageLength: message.length,
      })
      return { success: true, data: { sessionId: sessionId || null, sessionKey: sessionKey || null, messageLength: message.length } }
    } catch (error) {
      return failure(`session_send: ${(error as Error)?.message ?? String(error)}`)
    }
  },
}

/**
 * session_create — envelope de nova sessão (2ª opinião, próximo modelo da
 * cadeia §6). key/model/agentId resolvidos por pick com fallback ao contexto;
 * sessionId/sessionKey resultantes são DEVOLVIDOS no contexto para as
 * primitivas seguintes da mesma ação (padrão create_session).
 */
export const sessionCreate: PrimitiveDefinition = {
  code: 'session_create',
  name: 'Criar sessão nova no Console',
  domain: 'session',
  handler: async (context, params): Promise<ReviewPrimitiveResult> => {
    try {
      const ctx = context as ReviewContextWithExtras
      const consoleApi = ctx.consoleApi
      if (!consoleApi || typeof consoleApi.createSession !== 'function') {
        return failure('session_create: Console API não disponível no contexto')
      }

      const agentId = textOf(pick(ctx, params, 'agentId')).trim()
      if (!agentId) {
        return failure('session_create: agentId indisponível (params → metadata → contexto)')
      }

      const model = textOf(pick(ctx, params, 'model', 'nextModel')).trim()
      const explicitKey = textOf(pick(ctx, params, 'key', 'sessionKey')).trim()
      // Fallback determinístico no padrão de nomeação do projeto
      // (`dev-<modelo>-<tarefa>-s<subtarefa>`), prefixo 'review-' para não
      // colidir com sessões DEV/Monitor.
      const modelShort = model ? model.split('/').pop()! : 'default'
      const key = explicitKey
        || `review-${modelShort}-${ctx.taskId}-s${ctx.subtaskId ?? ctx.executionId}`

      const response = await consoleApi.createSession({
        key,
        agentId,
        ...(model ? { model } : {}),
        metadata: {
          taskId: ctx.taskId,
          databaseTaskId: ctx.databaseTaskId,
          subtaskId: ctx.subtaskId,
          executionId: ctx.executionId,
          generation: ctx.generation,
          sessionKind: 'review',
          eventCode: ctx.eventCode ?? (ctx.metadata?.eventCode as string | undefined) ?? null,
          ...(params?.metadata && typeof params.metadata === 'object' ? params.metadata : {}),
        },
      })

      const sessionId = textOf(response?.sessionId ?? response?.id).trim()
      if (!sessionId) {
        return failure('session_create: Console não retornou sessionId')
      }
      const sessionKey = textOf(response?.sessionKey) || key

      // Devolve a sessão ao contexto — primitivas seguintes da ação (ex.:
      // session_send da 2ª opinião) resolvem sessionId/sessionKey daqui.
      ctx.sessionId = sessionId
      ctx.sessionKey = sessionKey

      ctx.logger?.info?.('session_create: sessão criada', { sessionId, sessionKey, model: model || null })
      return { success: true, data: { sessionId, sessionKey, model: model || null } }
    } catch (error) {
      return failure(`session_create: ${(error as Error)?.message ?? String(error)}`)
    }
  },
}

/**
 * audit_log — trilha append-only em `motor_operation_log` (destino canônico de
 * auditoria do catálogo: OperationLogger/TaskCancelConsumer, `INSERT IGNORE`).
 * Params opcionais (o seed §6 chama sem params): tudo resolve do contexto;
 * `phase`/`outcome` fora do enum do banco viram falha estruturada, não SQL error.
 */
export const auditLog: PrimitiveDefinition = {
  code: 'audit_log',
  name: 'Registrar trilha de auditoria',
  domain: 'db',
  handler: async (context, params): Promise<ReviewPrimitiveResult> => {
    try {
      const ctx = context as ReviewContextWithExtras
      const pool = resolveQueryable(ctx)
      if (!pool) return failure('audit_log: pool/db não disponível no contexto (injeção ausente)')

      const phase = textOf(pick(ctx, params, 'phase')) || 'action'
      if (!OPERATION_PHASES.has(phase)) {
        return failure(`audit_log: phase "${phase}" fora do enum de motor_operation_log`)
      }
      const outcome = textOf(pick(ctx, params, 'outcome')) || 'executed'
      if (!OPERATION_OUTCOMES.has(outcome)) {
        return failure(`audit_log: outcome "${outcome}" fora do enum de motor_operation_log`)
      }

      const message = textOf(pick(ctx, params, 'message', 'mensagem', 'reason'))
      const data = pick(ctx, params, 'data', 'payload', 'details')
      const eventCode = textOf(pick(ctx, params, 'eventCode'))
      const messageId = textOf(pick(ctx, params, 'messageId')) || ctx.executionId || `audit-${randomUUID()}`
      const messageType = textOf(pick(ctx, params, 'messageType')) || eventCode || 'review_audit'
      const operationId = textOf(pick(ctx, params, 'operationId')) || randomUUID()
      const sequence = Number(pick(ctx, params, 'sequence') ?? 1)
      const subtaskIdRaw = pick(ctx, params, 'subtaskId')
      const subtaskId = subtaskIdRaw === undefined || subtaskIdRaw === null || !Number.isFinite(Number(subtaskIdRaw))
        ? null
        : Number(subtaskIdRaw)
      const policyVersionRaw = pick(ctx, params, 'policyVersion')
      const policyVersion = policyVersionRaw === undefined || policyVersionRaw === null || !Number.isFinite(Number(policyVersionRaw))
        ? null
        : Number(policyVersionRaw)

      const result = {
        message: message || null,
        taskId: ctx.taskId ?? null,
        subtaskId,
        executionId: ctx.executionId ?? null,
        model: ctx.model ?? null,
        ...(data && typeof data === 'object' ? { data } : {}),
      }

      // Mesma ordem/semântica do OperationLogger canônico (INSERT IGNORE torna
      // a reentrega com operation_id explícito idempotente).
      await pool.query(
        `INSERT IGNORE INTO motor_operation_log (
          operation_id, sequence, phase, outcome, message_id, message_type,
          correlation_id, causation_id, tarefa_id, subtarefa_id, command_code,
          policy_code, policy_version, action_code, primitive_code,
          input_json, result_json, reason_code
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          operationId, Number.isFinite(sequence) ? sequence : 1, phase, outcome,
          String(messageId).slice(0, 200), String(messageType).slice(0, 200),
          textOf(pick(ctx, params, 'correlationId')) || ctx.correlationId || null,
          textOf(pick(ctx, params, 'causationId')) || ctx.causationId || null,
          textOf(pick(ctx, params, 'taskId')) || ctx.taskId || null,
          subtaskId,
          textOf(pick(ctx, params, 'commandCode')) || null,
          textOf(pick(ctx, params, 'policyCode')) || null,
          policyVersion,
          textOf(pick(ctx, params, 'actionCode')) || null,
          'audit_log',
          params ? JSON.stringify(params) : null,
          JSON.stringify(result),
          textOf(pick(ctx, params, 'reasonCode')) || null,
        ],
      )

      ctx.logger?.info?.('audit_log: trilha registrada', { operationId, phase, outcome, eventCode: eventCode || null })
      return { success: true, data: { operationId, sequence, phase, outcome } }
    } catch (error) {
      return failure(`audit_log: ${(error as Error)?.message ?? String(error)}`)
    }
  },
}

/**
 * feed_event — item no feed operacional da tarefa (`tarefa_eventos`,
 * origem='motor'; padrão TaskEventRecorder/VerificationRouting). Nunca lança:
 * falha de feed é `{success:false, message}` e o executor segue o
 * `on_partial_failure='continue'` da ação (D2 — visibility sem bloqueio).
 */
export const feedEvent: PrimitiveDefinition = {
  code: 'feed_event',
  name: 'Publicar evento no feed operacional da tarefa',
  domain: 'db',
  handler: async (context, params): Promise<ReviewPrimitiveResult> => {
    try {
      const ctx = context as ReviewContextWithExtras
      const pool = resolveQueryable(ctx)
      if (!pool) return failure('feed_event: pool/db não disponível no contexto (injeção ausente)')

      const taskRef = textOf(pick(ctx, params, 'databaseTaskId', 'tarefaId', 'taskId')).trim()
      if (!taskRef) return failure('feed_event: tarefa de destino indisponível (params → metadata → contexto)')

      // evento é varchar(40) — o recorte canônico é o mesmo do TaskEventRecorder.
      const evento = (textOf(pick(ctx, params, 'evento', 'event', 'eventCode')) || 'review_event').slice(0, 40)
      const ator = (textOf(pick(ctx, params, 'ator', 'actor')) || 'motor-v3').slice(0, 255)

      const message = textOf(pick(ctx, params, 'message', 'mensagem'))
      const data = pick(ctx, params, 'data', 'payload', 'dados')
      const payload: Record<string, unknown> = {
        ...(data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {}),
        ...(message ? { message } : {}),
        executionId: ctx.executionId ?? null,
        subtaskId: ctx.subtaskId ?? null,
      }

      // INSERT ... SELECT resolve o alvo por external_id OU id numérico
      // (padrão canônico do recorder; evita FK quebrada quando o contexto só
      // traz a tarefa externa).
      const numeric = /^\d+$/.test(taskRef)
      const where = numeric ? 'external_id = ? OR CAST(id AS CHAR) = ?' : 'external_id = ?'
      const whereParams: unknown[] = numeric ? [taskRef, taskRef] : [taskRef]
      const inserted = await pool.query(
        `INSERT INTO tarefa_eventos (tarefa_id, tarefa_external_id, evento, ator, origem, payload, created_at)
         SELECT id, external_id, ?, ?, 'motor', ?, NOW() FROM tarefas
         WHERE ${where}
         LIMIT 1`,
        [evento, ator, JSON.stringify(payload), ...whereParams],
      )

      const header = Array.isArray(inserted) ? (inserted as unknown[])[0] : inserted
      const affected = (header as { affectedRows?: number } | undefined)?.affectedRows
      if (affected === 0) {
        return failure(`feed_event: tarefa de destino não encontrada (${taskRef}) — nada publicado no feed`)
      }

      ctx.logger?.info?.('feed_event: evento publicado', { taskRef, evento })
      return { success: true, data: { taskRef, evento, deduplicated: false } }
    } catch (error) {
      return failure(`feed_event: ${(error as Error)?.message ?? String(error)}`)
    }
  },
}

/** As 4 primitivas envelope do §6, na ordem das ações da seed 0120. */
export const REVIEW_PRIMITIVES: PrimitiveDefinition[] = [
  sessionSend,
  sessionCreate,
  auditLog,
  feedEvent,
]
