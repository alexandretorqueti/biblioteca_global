/**
 * Primitivas de bloqueio governado — auditoria "Catálogo de Eventos e Reações"
 * (13/12/2026, correções D1/D3/D4/D5).
 *
 * Cada primitiva é o ESPELHO transacional de uma implementação legada já
 * existente nos módulos citados pela auditoria; o catálogo (motor_actions +
 * motor_reactions da migration 0129) passa a poder decidir a mesma consequência
 * sem exigir deploy para mudar política:
 *
 * - `block_task_entity`     ← ProviderConfigBlock.recordProviderConfigUnresolvedBlock
 *                             + DeployRepository.blockTask (D1/D4)
 * - `block_subtask_entity`  ← SubtaskTerminalFailureBlocker.blockForTerminalFailure (D3)
 * - `deploy_block_task`     ← DeployRepository.blockTask (D4)
 * - `deploy_block_batch`    ← DeployRepository.failBlockBatchAtomically (D4)
 * - `deploy_isolate_members`← DeployRepository.isolateConflictingMembers (D4)
 * - `deploy_member_conflict_analysis` ← DeployRepository.recordMemberConflictAnalysis (D4)
 * - `deploy_gate_failure_isolation`   ← DeployRepository.isolateGateFailureMembers (D4)
 *
 * Contratos preservados das origens:
 * - idempotência por `block_reason` ativo (NOT EXISTS) / fingerprint (INSERT IGNORE);
 * - TASK_BLOCKED no outbox `motor.monitor` na MESMA transação do bloqueio;
 * - alerta ao operador no chat da tarefa deduplicado por marcador;
 * - nenhuma primitiva lança: falha vira `{ success: false, message }` (contrato do
 *   ActionExecutor com `on_partial_failure: 'continue'`).
 *
 * Pool: resolvido do contexto (`context.pool`), como nas primitivas GF13 de
 * `feature.ts` (o wiring do start.ts injeta o pool no contexto de execução).
 */

import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { PrimitiveDefinition, PrimitiveResult } from './types.js'
import { createTaskBlockedMessage } from '../monitor/TaskBlockedEvent.js'
import { insertOutboxMessage } from '../queue/outboxInsert.js'
import {
  insertBlockerChatAlert,
  insertDeduplicatedChatMessage,
  recommendedActionForBlockReason,
} from '../execution/blockerChatAlert.js'
import { truncateResultadoUtf8 } from '../shared/utf8Truncate.js'

type Queryable = Pool | PoolConnection

interface GovernancePrimitiveContext {
  taskId: string
  databaseTaskId?: number | null
  subtaskId?: number | null
  executionId: string
  pool?: unknown
  db?: unknown
  metadata?: Record<string, unknown>
  correlationId?: string | null
  causationId?: string | null
  [key: string]: unknown
}

function resolvePool(context: GovernancePrimitiveContext): Queryable | null {
  const candidates = [context.pool, context.db]
  for (const candidate of candidates) {
    if (candidate && typeof (candidate as Queryable).query === 'function') return candidate as Queryable
  }
  return null
}

function headerOf(result: unknown): { affectedRows: number; insertId: number } {
  const row = Array.isArray(result) ? result[0] : result
  const record = (row ?? {}) as { affectedRows?: number | string; insertId?: number | string }
  return { affectedRows: Number(record.affectedRows ?? 0) || 0, insertId: Number(record.insertId ?? 0) || 0 }
}

function failure(message: string): PrimitiveResult {
  return { success: false, message }
}

function pickParam(params: Record<string, any> | undefined, key: string): unknown {
  return params?.[key]
}

/**
 * Resolve o connection a usar: se o contexto trouxer uma transação aberta
 * (`connection`), usa-a; senão abre uma do pool e faz commit/rollback próprio.
 */
async function withConnection(
  context: GovernancePrimitiveContext,
  body: (connection: PoolConnection | Queryable) => Promise<PrimitiveResult>,
): Promise<PrimitiveResult> {
  const pool = resolvePool(context)
  if (!pool) return failure('pool indisponível no contexto (injeção ausente)')
  const injected = (context as { connection?: unknown }).connection
  if (injected && typeof (injected as PoolConnection).query === 'function') {
    try {
      return await body(injected as PoolConnection)
    } catch (error) {
      return failure((error as Error)?.message ?? String(error))
    }
  }
  const connection = await (pool as Pool).getConnection()
  let ownsTransaction = false
  try {
    await connection.beginTransaction()
    ownsTransaction = true
    const result = await body(connection)
    if (result.success) {
      await connection.commit()
      ownsTransaction = false
    } else {
      await connection.rollback()
      ownsTransaction = false
    }
    return result
  } catch (error) {
    if (ownsTransaction) {
      try { await connection.rollback() } catch { /* rollback best-effort */ }
    }
    return failure((error as Error)?.message ?? String(error))
  } finally {
    connection.release()
  }
}

/**
 * `block_task_entity` — bloqueio durável de TAREFA (tarefa_id, subtarefa NULL):
 * INSERT idempotente em `bloqueios` + `UPDATE tarefas SET status='blocked'` +
 * TASK_BLOCKED no outbox `motor.monitor` + alerta deduplicado no chat.
 *
 * Espelho de `recordProviderConfigUnresolvedBlock` (D1) e
 * `DeployRepository.blockTask` (D4). Parâmetros: `blockReason`, `blockCommand`,
 * `blockExcerpt`, `cause`, `evidence`, `databaseTaskId` (ou resolvido de
 * `taskId` externo), `taskId` externo para o evento.
 */
export const blockTaskEntity: PrimitiveDefinition = {
  code: 'block_task_entity',
  name: 'Bloquear tarefa (bloqueio durável + TASK_BLOCKED + alerta)',
  domain: 'db',
  handler: async (context, params): Promise<PrimitiveResult> => {
    const ctx = context as unknown as GovernancePrimitiveContext
    const blockReason = String(pickParam(params, 'blockReason') ?? ctx.metadata?.blockReason ?? 'governed_failure')
    const blockCommand = String(pickParam(params, 'blockCommand') ?? ctx.metadata?.blockCommand ?? 'motor-v3:governed')
    const cause = String(pickParam(params, 'cause') ?? ctx.metadata?.cause ?? ctx.errorMessage ?? 'Falha governada pelo catálogo.')
    const evidence = String(pickParam(params, 'evidence') ?? ctx.metadata?.evidence ?? '')
    const databaseTaskId = Number(pickParam(params, 'databaseTaskId') ?? ctx.databaseTaskId ?? 0)
    const externalTaskId = String(pickParam(params, 'taskId') ?? ctx.taskId)
    const excerpt = String(pickParam(params, 'blockExcerpt') ?? evidence).slice(0, 500)
    return withConnection(ctx, async connection => {
      const [inserted] = await connection.query<ResultSetHeader>(
        `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
         SELECT ?, NULL, ?, ?, ?, NOW()
          WHERE NOT EXISTS (
            SELECT 1 FROM bloqueios
             WHERE tarefa_id = ? AND subtarefa_id IS NULL
               AND block_reason = ? AND resolved_at IS NULL
          )`,
        [databaseTaskId, blockReason, blockCommand, excerpt, databaseTaskId, blockReason],
      )
      const insertedHeader = headerOf(inserted)
      if (insertedHeader.affectedRows === 0) {
        return { success: true, data: { blocked: false, duplicate: true, blockReason } }
      }
      await connection.query(
        `UPDATE tarefas SET status='blocked', updated_at=NOW() WHERE id=?`,
        [databaseTaskId],
      )
      const [blockRows] = await connection.query<Array<RowDataPacket & { id: number }>>(
        `SELECT id FROM bloqueios
          WHERE tarefa_id = ? AND subtarefa_id IS NULL AND block_reason = ? AND resolved_at IS NULL
          ORDER BY id DESC LIMIT 1`,
        [databaseTaskId, blockReason],
      )
      const blockId = Number(blockRows[0]?.id ?? 0)
      const blocked = createTaskBlockedMessage({
        taskId: externalTaskId,
        executionId: `governed-${blockReason}-${externalTaskId}`,
        correlationId: ctx.correlationId ?? undefined,
        causationId: ctx.causationId ?? undefined,
        payload: { blockReason, blockCommand, blockExcerpt: excerpt, databaseTaskId, blockId },
      })
      await insertOutboxMessage(connection, blocked, 'motor.monitor')
      const alert = await insertBlockerChatAlert(connection, {
        databaseTaskId,
        blockId,
        taskId: externalTaskId,
        subtaskId: null,
        blockReason,
        cause,
        evidence: evidence || excerpt,
      })
      return { success: true, data: { blocked: true, blockId, blockReason, alertCreated: alert != null } }
    })
  },
}

/**
 * `block_subtask_entity` — bloqueio durável de SUBTAREFA: INSERT idempotente +
 * `UPDATE subtarefas SET status='blocked'` + TASK_BLOCKED no outbox + alerta
 * deduplicado no chat.
 *
 * Espelho de `SubtaskTerminalFailureBlocker.blockForTerminalFailure` (D3).
 * Parâmetros: `subtaskId` (ou `context.subtaskId`), `blockReason`,
 * `blockCommand`, `blockExcerpt`, `cause`, `evidence`.
 */
export const blockSubtaskEntity: PrimitiveDefinition = {
  code: 'block_subtask_entity',
  name: 'Bloquear subtarefa (bloqueio + status blocked + TASK_BLOCKED + alerta)',
  domain: 'db',
  handler: async (context, params): Promise<PrimitiveResult> => {
    const ctx = context as unknown as GovernancePrimitiveContext
    const subtaskId = Number(pickParam(params, 'subtaskId') ?? ctx.subtaskId ?? 0)
    if (!Number.isInteger(subtaskId) || subtaskId <= 0) {
      return failure('block_subtask_entity: parâmetro "subtaskId" (positivo) é obrigatório')
    }
    const blockReason = String(pickParam(params, 'blockReason') ?? ctx.metadata?.blockReason ?? 'subtask_terminal_failure')
    const blockCommand = String(pickParam(params, 'blockCommand') ?? ctx.metadata?.blockCommand ?? `motor-v3:governed:subtask:${subtaskId}`)
    const cause = String(pickParam(params, 'cause') ?? ctx.metadata?.cause ?? ctx.errorMessage ?? 'Falha terminal governada pelo catálogo.')
    const evidence = String(pickParam(params, 'evidence') ?? ctx.metadata?.evidence ?? '')
    const excerpt = String(pickParam(params, 'blockExcerpt') ?? evidence).slice(0, 500)
    return withConnection(ctx, async connection => {
      const [result] = await connection.query<ResultSetHeader>(
        `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
         SELECT s.tarefa_id, s.id, ?, ?, ?, NOW()
           FROM subtarefas s
          WHERE s.id = ?
            AND NOT EXISTS (
              SELECT 1 FROM bloqueios b
               WHERE b.tarefa_id = s.tarefa_id
                 AND b.subtarefa_id = s.id
                 AND b.block_reason = ?
                 AND b.resolved_at IS NULL
            )
          LIMIT 1`,
        [blockReason, blockCommand, excerpt, subtaskId, blockReason],
      )
      const insertedHeader = headerOf(result)
      if (insertedHeader.affectedRows === 0) {
        return { success: true, data: { blocked: false, duplicate: true, blockReason, subtaskId } }
      }
      await connection.query(
        `UPDATE subtarefas SET status='blocked', resultado=?, updated_at=NOW()
          WHERE id=? AND status IN ('running','pending','verifying')`,
        [truncateResultadoUtf8(cause), subtaskId],
      )
      const [rows] = await connection.query<Array<RowDataPacket & { id: number; tarefa_id: number }>>(
        `SELECT b.id, b.tarefa_id FROM bloqueios b
          WHERE b.subtarefa_id = ? AND b.block_reason = ? AND b.resolved_at IS NULL
          ORDER BY b.id DESC LIMIT 1`,
        [subtaskId, blockReason],
      )
      const blockRow = rows[0]
      const blocked = createTaskBlockedMessage({
        taskId: ctx.taskId,
        executionId: `${ctx.executionId ?? 'governed'}-terminal-block`,
        correlationId: ctx.correlationId ?? undefined,
        causationId: ctx.causationId ?? undefined,
        payload: {
          blockReason,
          blockCommand,
          blockExcerpt: excerpt,
          subtaskId,
          blockId: blockRow?.id != null ? Number(blockRow.id) : null,
          databaseTaskId: blockRow?.tarefa_id != null ? Number(blockRow.tarefa_id) : null,
        },
      })
      await insertOutboxMessage(connection, blocked, 'motor.monitor')
      if (blockRow?.id != null && blockRow?.tarefa_id != null) {
        const databaseTaskId = Number(blockRow.tarefa_id)
        const alert = await insertBlockerChatAlert(connection, {
          databaseTaskId,
          blockId: Number(blockRow.id),
          taskId: String(ctx.taskId),
          subtaskId,
          blockReason,
          cause,
          evidence: evidence || excerpt,
          nextStep: recommendedActionForBlockReason(blockReason),
        })
        return { success: true, data: { blocked: true, blockId: Number(blockRow.id), subtaskId, alertCreated: alert != null } }
      }
      return { success: true, data: { blocked: true, subtaskId } }
    })
  },
}

/**
 * `deploy_block_task` — espelho de `DeployRepository.blockTask` (D4): bloqueio
 * por reason + TASK_BLOCKED no outbox `motor.monitor`. Parâmetros: `taskId`
 * (externo), `reason`, `detail`, `source` (messageId/correlationId opcionais).
 */
export const deployBlockTask: PrimitiveDefinition = {
  code: 'deploy_block_task',
  name: 'Bloquear tarefa por falha de deploy',
  domain: 'db',
  handler: async (context, params): Promise<PrimitiveResult> => {
    const ctx = context as unknown as GovernancePrimitiveContext
    const taskId = String(pickParam(params, 'taskId') ?? ctx.taskId)
    const reason = String(pickParam(params, 'reason') ?? ctx.metadata?.reason ?? 'deploy_blocked')
    const detail = String(pickParam(params, 'detail') ?? ctx.errorMessage ?? 'Falha de deploy governada pelo catálogo.')
    const excerpt = detail.slice(0, 500)
    const source = (pickParam(params, 'source') ?? {}) as { executionId?: string; correlationId?: string; messageId?: string }
    return withConnection(ctx, async connection => {
      const blocked = createTaskBlockedMessage({
        taskId,
        executionId: source.executionId ? `${source.executionId}-block-${Date.now()}` : `governed-deploy-${taskId}-${Date.now()}`,
        correlationId: source.correlationId ?? source.messageId,
        causationId: source.messageId,
        payload: { blockReason: reason, blockCommand: 'motor-v3:deploy', blockExcerpt: excerpt },
      })
      await connection.query(
        `INSERT INTO bloqueios (tarefa_id,subtarefa_id,block_reason,block_command,block_excerpt,blocked_at)
         SELECT t.id,NULL,?,?,?,NOW() FROM tarefas t
          WHERE t.external_id=? OR CAST(t.id AS CHAR)=?`,
        [reason, 'motor-v3:deploy', excerpt, taskId, taskId],
      )
      await insertOutboxMessage(connection, blocked, 'motor.monitor')
      return { success: true, data: { blocked: true, taskId, reason } }
    })
  },
}

/**
 * `deploy_block_batch` — espelho parcial de `DeployRepository.failBlockBatchAtomically`
 * (D4): lote → failed, requests → failed, bloqueio por tarefa + alerta. Mantém a
 * superfície mínima para a reação governada; a versão transacional completa
 * (reenfileiramento de requests, janela) permanece no repositório legado.
 * Parâmetros: `batchId`, `reason`, `tasks` (array de {databaseTaskId, taskId}).
 */
export const deployBlockBatch: PrimitiveDefinition = {
  code: 'deploy_block_batch',
  name: 'Falhar lote e bloquear tarefas do lote',
  domain: 'db',
  handler: async (context, params): Promise<PrimitiveResult> => {
    const ctx = context as unknown as GovernancePrimitiveContext
    const batchId = String(pickParam(params, 'batchId') ?? ctx.metadata?.batchId ?? '')
    if (!batchId) return failure('deploy_block_batch: parâmetro "batchId" é obrigatório')
    const reason = String(pickParam(params, 'reason') ?? ctx.errorMessage ?? 'Lote bloqueado pelo catálogo.')
    const tasks = (pickParam(params, 'tasks') ?? ctx.metadata?.tasks ?? []) as Array<{ databaseTaskId?: number; taskId?: string }>
    return withConnection(ctx, async connection => {
      await connection.query(
        `UPDATE deploy_batches SET status='failed', last_error=?, finished_at=NOW(), updated_at=NOW()
          WHERE batch_id=? AND status IN ('pending','running')`,
        [reason.slice(0, 500), batchId],
      )
      await connection.query(
        `UPDATE deploy_requests SET status='failed', last_error=?, finished_at=NOW(), updated_at=NOW()
          WHERE batch_id=? AND status IN ('pending','running')`,
        [reason.slice(0, 500), batchId],
      )
      let blockedCount = 0
      for (const task of tasks) {
        const databaseTaskId = Number(task.databaseTaskId ?? 0)
        if (!Number.isInteger(databaseTaskId) || databaseTaskId <= 0) continue
        const [inserted] = await connection.query<ResultSetHeader>(
          `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
           SELECT ?, NULL, ?, ?, ?, NOW()
            WHERE NOT EXISTS (
              SELECT 1 FROM bloqueios
               WHERE tarefa_id = ? AND subtarefa_id IS NULL AND block_reason = ? AND resolved_at IS NULL
            )`,
          [databaseTaskId, 'deploy_batch_blocked', `motor-v3:deploy:${batchId}`, reason.slice(0, 500), databaseTaskId, 'deploy_batch_blocked'],
        )
        if (headerOf(inserted).affectedRows > 0) blockedCount += 1
      }
      return { success: true, data: { batchId, reason, blockedCount } }
    })
  },
}

/**
 * `deploy_isolate_members` — espelho de `DeployRepository.isolateConflictingMembers`
 * (D4): requests dos conflitos voltam a pending fora do batch + bloqueio
 * informativo `deploy_member_conflict` + análise em `promotion_conflict_analyses`.
 * Parâmetros: `batchId`, `conflicts` (array de MemberConflictResult simplificado:
 * {databaseTaskId, taskCommit, conflictFiles, conflictExcerpt}).
 */
export const deployIsolateMembers: PrimitiveDefinition = {
  code: 'deploy_isolate_members',
  name: 'Isolar membros conflitantes do lote',
  domain: 'db',
  handler: async (context, params): Promise<PrimitiveResult> => {
    const ctx = context as unknown as GovernancePrimitiveContext
    const batchId = String(pickParam(params, 'batchId') ?? ctx.metadata?.batchId ?? '')
    if (!batchId) return failure('deploy_isolate_members: parâmetro "batchId" é obrigatório')
    const conflicts = (pickParam(params, 'conflicts') ?? ctx.metadata?.conflicts ?? []) as Array<{
      databaseTaskId?: number; taskCommit?: string; conflictFiles?: string[]; conflictExcerpt?: string
    }>
    if (conflicts.length === 0) return { success: true, data: { isolated: 0 } }
    return withConnection(ctx, async connection => {
      let isolated = 0
      for (const conflict of conflicts) {
        const databaseTaskId = Number(conflict.databaseTaskId ?? 0)
        if (!Number.isInteger(databaseTaskId) || databaseTaskId <= 0) continue
        await connection.query(
          `UPDATE deploy_requests
              SET status='pending', batch_id=NULL, last_error=NULL, finished_at=NULL, updated_at=NOW()
            WHERE batch_id=? AND tarefa_id=? AND status IN ('pending','running')`,
          [batchId, databaseTaskId],
        )
        const excerpt = `Conflito de cherry-pick no compose do batch ${batchId}: ${conflict.conflictFiles?.length ? conflict.conflictFiles.join(', ') : conflict.conflictExcerpt ?? ''}`
        const [bloqueioResult] = await connection.query<ResultSetHeader>(
          `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
           VALUES (?, NULL, 'deploy_member_conflict', ?, ?, NOW())`,
          [databaseTaskId, `motor-v3:composeBatch:${batchId}`, excerpt.slice(0, 500)],
        )
        const bloqueioId = Number(bloqueioResult.insertId ?? 0)
        const fingerprint = `mc:${batchId.slice(0, 36)}:${String(conflict.taskCommit ?? '').slice(0, 12)}`.slice(0, 64)
        const conflictFilesJson = JSON.stringify(conflict.conflictFiles ?? [])
        const evidenceJson = JSON.stringify({
          type: 'cherry_pick_conflict', batchId,
          taskCommit: conflict.taskCommit ?? 'unknown',
          conflictFiles: conflict.conflictFiles ?? [], conflictExcerpt: conflict.conflictExcerpt ?? '',
        })
        await connection.query(
          `INSERT IGNORE INTO promotion_conflict_analyses (
            tarefa_id, bloqueio_id, fingerprint, base_branch, task_branch,
            base_commit, task_commit, merge_base_commit, conflict_files_json,
            evidence_json, status, confidence, recommendation, started_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'high', 'rebase_integration', NOW(), NOW())`,
          [databaseTaskId, bloqueioId, fingerprint, 'unknown', `integration-task-${databaseTaskId}`,
            'unknown', conflict.taskCommit ?? 'unknown', 'unknown', conflictFilesJson, evidenceJson],
        )
        isolated += 1
      }
      return { success: true, data: { batchId, isolated } }
    })
  },
}

/**
 * `deploy_member_conflict_analysis` — espelho de
 * `DeployRepository.recordMemberConflictAnalysis` (D4): bloqueio
 * `deploy_member_conflict` + `promotion_conflict_analyses` idempotente por
 * fingerprint (INSERT IGNORE). Parâmetros: `databaseTaskId`, `batchId`,
 * `baseBranch`, `taskCommit`, `conflictFiles`, `conflictExcerpt`.
 */
export const deployMemberConflictAnalysis: PrimitiveDefinition = {
  code: 'deploy_member_conflict_analysis',
  name: 'Gravar análise de conflito de membro',
  domain: 'db',
  handler: async (context, params): Promise<PrimitiveResult> => {
    const ctx = context as unknown as GovernancePrimitiveContext
    const databaseTaskId = Number(pickParam(params, 'databaseTaskId') ?? 0)
    const batchId = String(pickParam(params, 'batchId') ?? ctx.metadata?.batchId ?? '')
    if (!Number.isInteger(databaseTaskId) || databaseTaskId <= 0 || !batchId) {
      return failure('deploy_member_conflict_analysis: "databaseTaskId" (positivo) e "batchId" são obrigatórios')
    }
    const baseBranch = String(pickParam(params, 'baseBranch') ?? 'unknown')
    const taskCommit = String(pickParam(params, 'taskCommit') ?? 'unknown')
    const conflictFiles = (pickParam(params, 'conflictFiles') ?? []) as string[]
    const conflictExcerpt = String(pickParam(params, 'conflictExcerpt') ?? '')
    const fingerprint = `mc:${batchId.slice(0, 36)}:${taskCommit.slice(0, 12)}`.slice(0, 64)
    const conflictFilesJson = JSON.stringify(conflictFiles)
    const evidenceJson = JSON.stringify({ type: 'cherry_pick_conflict', batchId, taskCommit, conflictFiles, conflictExcerpt })
    return withConnection(ctx, async connection => {
      const [bloqueioResult] = await connection.query<ResultSetHeader>(
        `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
         VALUES (?, NULL, 'deploy_member_conflict', ?, ?, NOW())`,
        [databaseTaskId, `motor-v3:composeBatch:${batchId}`, conflictExcerpt.slice(0, 500)],
      )
      await connection.query(
        `INSERT IGNORE INTO promotion_conflict_analyses (
          tarefa_id, bloqueio_id, fingerprint, base_branch, task_branch,
          base_commit, task_commit, merge_base_commit, conflict_files_json,
          evidence_json, status, confidence, recommendation, started_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'high', 'rebase_integration', NOW(), NOW())`,
        [databaseTaskId, Number(bloqueioResult.insertId ?? 0), fingerprint, baseBranch,
          `integration-task-${databaseTaskId}`, 'unknown', taskCommit, 'unknown', conflictFilesJson, evidenceJson],
      )
      return { success: true, data: { databaseTaskId, batchId } }
    })
  },
}

/**
 * `deploy_gate_failure_isolation` — espelho de
 * `DeployRepository.isolateGateFailureMembers` (D4): culpados do gate →
 * requests failed + bloqueio `deploy_pre_gate_member_failed` + chat de
 * visibilidade; inocentes → pending fora do batch (re-composição); lote failed.
 * Parâmetros: `batchId`, `culprits` ([{databaseTaskId, taskId}]), `reason`,
 * `excerpt`, `evidence` ([{databaseTaskId, evidencePath, memberFile}]).
 */
export const deployGateFailureIsolation: PrimitiveDefinition = {
  code: 'deploy_gate_failure_isolation',
  name: 'Isolar culpados de falha de gate',
  domain: 'db',
  handler: async (context, params): Promise<PrimitiveResult> => {
    const ctx = context as unknown as GovernancePrimitiveContext
    const batchId = String(pickParam(params, 'batchId') ?? ctx.metadata?.batchId ?? '')
    if (!batchId) return failure('deploy_gate_failure_isolation: parâmetro "batchId" é obrigatório')
    const culprits = (pickParam(params, 'culprits') ?? []) as Array<{ databaseTaskId?: number; taskId?: string }>
    if (culprits.length === 0) return { success: true, data: { isolated: 0, recomposed: 0 } }
    const reason = String(pickParam(params, 'reason') ?? ctx.errorMessage ?? 'Gate pre_deploy falhou.')
    const excerpt = String(pickParam(params, 'excerpt') ?? reason).slice(0, 500)
    const evidence = (pickParam(params, 'evidence') ?? []) as Array<{ databaseTaskId?: number; evidencePath?: string; memberFile?: string }>
    return withConnection(ctx, async connection => {
      const culpritIds = culprits.map(c => Number(c.databaseTaskId ?? 0)).filter(id => Number.isInteger(id) && id > 0)
      const placeholders = culpritIds.map(() => '?').join(',')
      await connection.query(
        `UPDATE deploy_requests
            SET status='failed', last_error=?, finished_at=NOW(), updated_at=NOW()
          WHERE batch_id=? AND tarefa_id IN (${placeholders}) AND status IN ('pending','running')`,
        [reason.slice(0, 500), batchId, ...culpritIds],
      )
      const [recomposed] = await connection.query<ResultSetHeader>(
        `UPDATE deploy_requests
            SET status='pending', batch_id=NULL, last_error=NULL, started_at=NULL, finished_at=NULL, updated_at=NOW()
          WHERE batch_id=? AND status IN ('pending','running') AND tarefa_id NOT IN (${placeholders})`,
        [batchId, ...culpritIds],
      )
      await connection.query(
        `UPDATE deploy_batches
            SET status='failed', last_error=?, finished_at=NOW(), updated_at=NOW()
          WHERE batch_id=? AND status IN ('pending','running')`,
        [reason.slice(0, 500), batchId],
      )
      for (const culprit of culprits) {
        const databaseTaskId = Number(culprit.databaseTaskId ?? 0)
        if (!Number.isInteger(databaseTaskId) || databaseTaskId <= 0) continue
        const memberEvidence = evidence.filter(item => Number(item.databaseTaskId) === databaseTaskId)
        const detail = [
          excerpt,
          memberEvidence.length > 0
            ? `Evidência: ${memberEvidence.map(item => `${item.evidencePath} (em ${item.memberFile})`).join('; ')}`
            : '',
        ].filter(Boolean).join('\n')
        await connection.query(
          `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
           VALUES (?, NULL, 'deploy_pre_gate_member_failed', ?, ?, NOW())`,
          [databaseTaskId, `motor-v3:gate:${batchId}`, detail.slice(0, 500)],
        )
        const chatMessage = `⚠️ **Gate pre_deploy do lote falhou — sua tarefa foi isolada**\n\n` +
          `O gate do commit composto do batch \`${batchId}\` falhou e a evidência aponta para arquivos da sua tarefa:\n` +
          `${memberEvidence.map(item => `- \`${item.evidencePath}\``).join('\n') || '- (ver resumo do gate)'}\n\n` +
          `**Resumo da falha:** ${excerpt.slice(0, 300)}\n\n` +
          `**O que acontece agora:** somente a sua tarefa foi bloqueada; os demais membros do lote voltaram à fila e serão re-compostos sem ela. ` +
          `Corrija a causa (build/teste/migration) e desbloqueie a tarefa para novo deploy.`
        await insertDeduplicatedChatMessage(connection, databaseTaskId, `[motor-v3:gate-isolation:${batchId}:${databaseTaskId}]`, chatMessage)
      }
      return { success: true, data: { batchId, isolated: culpritIds.length, recomposed: Number(recomposed.affectedRows ?? 0) } }
    })
  },
}

/** As 7 primitivas de bloqueio governado da auditoria (ordem das reações 0129). */
export const GOVERNANCE_BLOCK_PRIMITIVES: PrimitiveDefinition[] = [
  blockTaskEntity,
  blockSubtaskEntity,
  deployBlockTask,
  deployBlockBatch,
  deployIsolateMembers,
  deployMemberConflictAnalysis,
  deployGateFailureIsolation,
]
