import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'
import { createQueueMessage, insertOutboxMessage, OUTBOX_STUCK_THRESHOLD_MS_DEFAULT } from '../queue/index.js'

interface TaskRow extends RowDataPacket {
  id: number
  external_id: string | null
  tipo: string | null
  paused_at: Date | string | null
  terminal_status: string | null
  analysis_started_at: Date | string | null
  clarification_pending_at: Date | string | null
  blocked: number | string
  subtask_count: number | string
}

interface SubtaskRow extends RowDataPacket {
  id: number
  seq: number
  titulo: string
  scope: string | null
}

export type ReconciliationResult =
  | { enqueued: true; type: 'TASK_RESUME_REQUESTED' | 'TASK_READY_FOR_PROGRAMMING'; taskId: string }
  | { enqueued: false; reason: string; taskId: string }

/**
 * Recupera tarefas que ficaram elegíveis sem o comando correspondente.
 *
 * A operação é deliberadamente pontual: o boot varre o catálogo e o serviço
 * de tarefas chama reconcileTask após uma mutação. A deduplicação fica na
 * mesma transação que a inserção no outbox, portanto chamadas concorrentes
 * não criam comandos duplicados.
 */
export interface TaskExecutionReconcilerConfig {
  /**
   * task-p2-1382 (subtarefa 1): idade mínima (ms) de uma linha `pending` do
   * outbox para deixar de contar como comando "em andamento" na deduplicação.
   * Mensagem presa além do limiar NÃO suprime o re-drive (responsabilidade do
   * OutboxStuckReconciler); `<= 0` desliga o filtro (comportamento legado).
   * Default: 5 minutos.
   */
  stuckThresholdMs?: number
}

export class TaskExecutionReconciler {
  private readonly stuckThresholdMs: number

  constructor(
    private readonly pool: Pool,
    config?: TaskExecutionReconcilerConfig,
  ) {
    this.stuckThresholdMs = Math.max(0, config?.stuckThresholdMs ?? OUTBOX_STUCK_THRESHOLD_MS_DEFAULT)
  }

  async reconcileAll(): Promise<number> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { task_id: string }>>(`
      SELECT COALESCE(
               t.external_id,
               CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci
             ) AS task_id
        FROM tarefas t
       WHERE t.paused_at IS NULL
       ORDER BY (t.funcionalidade_id IS NULL) DESC, t.id ASC
    `)
    let enqueued = 0
    for (const row of rows) {
      const result = await this.reconcileTask(String(row.task_id), 'motor_boot')
      if (result.enqueued) enqueued++
    }
    return enqueued
  }

  /**
   * `options.causationId` marca a mensagem antiga que motivou a repostagem
   * (rastreabilidade cross-task). A correlação NUNCA é herdada: sem
   * `correlationId` explícito, `insertOutboxMessage` grava
   * `correlation_id = messageId` da nova mensagem (raiz própria — regra do
   * incidente 1070).
   */
  async reconcileTask(
    taskId: string,
    reason = 'task_changed',
    options?: { causationId?: string },
  ): Promise<ReconciliationResult> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const task = await this.lockTask(connection, taskId)
      if (!task) return this.finish(connection, { enqueued: false, reason: 'task_not_found', taskId })

      const canonicalTaskId = String(task.external_id ?? task.id)
      if (task.paused_at) return this.finish(connection, { enqueued: false, reason: 'paused', taskId: canonicalTaskId })
      if (task.terminal_status || ['cancelled', 'failed', 'completed'].includes(String(task.terminal_status ?? '').toLowerCase())) {
        return this.finish(connection, { enqueued: false, reason: 'terminal', taskId: canonicalTaskId })
      }
      if (Number(task.blocked) !== 0) return this.finish(connection, { enqueued: false, reason: 'blocked', taskId: canonicalTaskId })

      // Primeiro: verificar se há subtarefa running órfã (sessão failed ou stale)
      const [orphanRunning] = await connection.query<Array<RowDataPacket & { id: number; seq: number; titulo: string }>>(`
        SELECT s.id, s.seq, s.titulo
          FROM subtarefas s
         WHERE s.tarefa_id = ?
           AND s.status = 'running'
           AND s.generation = (
             SELECT MAX(s2.generation) FROM subtarefas s2 WHERE s2.tarefa_id = s.tarefa_id
           )
           AND (
             NOT EXISTS (
               SELECT 1 FROM motor_agent_sessions mas
                WHERE mas.subtarefa_id = s.id
                AND mas.status = 'active'
             )
             OR (
               EXISTS (
                 SELECT 1 FROM motor_agent_sessions mas
                  WHERE mas.subtarefa_id = s.id
                    AND mas.status = 'failed'
                    AND mas.closed_at IS NOT NULL
               )
               AND NOT EXISTS (
                 SELECT 1 FROM motor_agent_sessions mas
                  WHERE mas.subtarefa_id = s.id
                    AND mas.status = 'active'
                    AND mas.last_activity_at >= DATE_SUB(NOW(), INTERVAL 35 MINUTE)
               )
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM motor_outbox o
              WHERE o.task_id = ?
                AND o.type IN ('SUBTASK_EXECUTION_REQUESTED', 'SUBTASK_EXECUTION_COMPLETED')
                AND (
                  o.status = 'pending'
                  OR EXISTS (
                    SELECT 1 FROM motor_message_processing_state mps
                     WHERE mps.message_id = o.message_id
                       AND mps.status = 'processing'
                  )
                )
           )
         ORDER BY s.seq ASC
         LIMIT 1
      `, [task.id, canonicalTaskId])

      if (orphanRunning[0]) {
        // Subtarefa running órfã: resetar para pending e reenfileirar
        await connection.query(
          `UPDATE motor_agent_sessions
              SET status = 'failed', close_reason = 'superseded_after_failed_execution',
                  closed_at = NOW(), last_activity_at = NOW()
            WHERE subtarefa_id = ?
              AND status = 'active'
              AND last_activity_at < DATE_SUB(NOW(), INTERVAL 35 MINUTE)`,
          [orphanRunning[0].id],
        )
        const duplicate = await this.hasUnfinishedCommand(connection, canonicalTaskId, 'TASK_READY_FOR_PROGRAMMING')
        if (duplicate) {
          // Mesmo com comando pendente, reseta a subtarefa para pending
          // para que o consumer existente possa processá-la
          await connection.query(
            'UPDATE subtarefas SET status = \'pending\' WHERE id = ?',
            [orphanRunning[0].id]
          )
          return this.finish(connection, { enqueued: false, reason: 'command_already_pending', taskId: canonicalTaskId })
        }
        await connection.query(
          'UPDATE subtarefas SET status = \'pending\' WHERE id = ?',
          [orphanRunning[0].id]
        )
        const message = createQueueMessage({
          type: 'TASK_READY_FOR_PROGRAMMING',
          taskId: canonicalTaskId,
          executionId: `reconcile-orphan-${orphanRunning[0].id}-${Date.now()}`,
          payload: { reason: 'orphan_running_subtask', subtaskId: Number(orphanRunning[0].id), seq: Number(orphanRunning[0].seq), recovered: true },
          ...(options?.causationId ? { causationId: options.causationId } : {}),
        })
        await insertOutboxMessage(connection, message)
        return this.finish(connection, { enqueued: true, type: 'TASK_READY_FOR_PROGRAMMING', taskId: canonicalTaskId })
      }

      const [subtasks] = await connection.query<SubtaskRow[]>(`
        SELECT s.id, s.seq, s.titulo, s.scope
          FROM subtarefas s
         WHERE s.tarefa_id = ?
           AND s.status = 'pending'
           AND s.generation = (
             SELECT MAX(s2.generation) FROM subtarefas s2 WHERE s2.tarefa_id = s.tarefa_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM subtarefas active
              WHERE active.tarefa_id = s.tarefa_id
                AND active.status IN ('running', 'delivered', 'verifying')
           )
           AND NOT EXISTS (
             SELECT 1 FROM motor_agent_sessions active_session
              WHERE active_session.subtarefa_id = s.id
                AND active_session.status = 'active'
                AND (
                  NOT EXISTS (
                    SELECT 1 FROM motor_agent_sessions failed_session
                     WHERE failed_session.subtarefa_id = s.id
                       AND failed_session.status = 'failed'
                       AND failed_session.closed_at IS NOT NULL
                  )
                  OR active_session.last_activity_at >= DATE_SUB(NOW(), INTERVAL 35 MINUTE)
                )
           )
           AND NOT EXISTS (
             SELECT 1 FROM subtarefas previous
              WHERE previous.tarefa_id = s.tarefa_id
                AND previous.generation = s.generation
                AND previous.seq < s.seq
                AND previous.status NOT IN ('verified', 'superseded')
                AND previous.id != COALESCE(s.correction_for_subtask_id, -1)
           )
           AND NOT EXISTS (
             SELECT 1 FROM subtarefas dependency
              WHERE JSON_CONTAINS(COALESCE(s.depends_on_subtask_ids, JSON_ARRAY()), CAST(dependency.id AS JSON))
                AND dependency.status NOT IN ('verified', 'superseded')
           )
         ORDER BY s.seq ASC
         LIMIT 1
      `, [task.id])

      const hasSubtasks = Number(task.subtask_count) > 0
      if (subtasks[0]) {
        // Uma tentativa falha pode deixar sessões anteriores sem fechamento.
        // Elas só são encerradas se estiverem obsoletas; uma sessão recente
        // continuaria bloqueando a seleção acima.
        await connection.query(
          `UPDATE motor_agent_sessions active_session
             INNER JOIN motor_agent_sessions failed_session
                ON failed_session.subtarefa_id = active_session.subtarefa_id
               AND failed_session.status = 'failed'
               AND failed_session.closed_at IS NOT NULL
              SET active_session.status = 'failed',
                  active_session.close_reason = 'superseded_after_failed_execution',
                  active_session.closed_at = NOW(), active_session.last_activity_at = NOW()
            WHERE active_session.subtarefa_id = ?
              AND active_session.status = 'active'
              AND active_session.last_activity_at < DATE_SUB(NOW(), INTERVAL 35 MINUTE)`,
          [subtasks[0].id],
        )
        const duplicate = await this.hasUnfinishedCommand(connection, canonicalTaskId, 'TASK_READY_FOR_PROGRAMMING')
        if (duplicate) return this.finish(connection, { enqueued: false, reason: 'command_already_pending', taskId: canonicalTaskId })
        const message = createQueueMessage({
          type: 'TASK_READY_FOR_PROGRAMMING',
          taskId: canonicalTaskId,
          executionId: `reconcile-ready-${canonicalTaskId}-${Date.now()}`,
          payload: { reason, subtaskId: Number(subtasks[0].id), seq: Number(subtasks[0].seq), recovered: true },
          ...(options?.causationId ? { causationId: options.causationId } : {}),
        })
        await insertOutboxMessage(connection, message)
        return this.finish(connection, { enqueued: true, type: 'TASK_READY_FOR_PROGRAMMING', taskId: canonicalTaskId })
      }

      // Sem subtarefas, somente uma tarefa sem análise em andamento pode
      // voltar à fila de análise. Tarefas com plano não elegível aguardam
      // dependência/capacidade e não devem gerar mensagens em loop.
      if (hasSubtasks || task.analysis_started_at || task.clarification_pending_at) {
        return this.finish(connection, { enqueued: false, reason: hasSubtasks ? 'no_eligible_subtask' : 'analysis_in_progress', taskId: canonicalTaskId })
      }
      const duplicate = await this.hasUnfinishedCommand(connection, canonicalTaskId, 'TASK_RESUME_REQUESTED')
      if (duplicate) return this.finish(connection, { enqueued: false, reason: 'command_already_pending', taskId: canonicalTaskId })
      const message = createQueueMessage({
        type: 'TASK_RESUME_REQUESTED',
        taskId: canonicalTaskId,
        executionId: `reconcile-analysis-${canonicalTaskId}-${Date.now()}`,
        payload: { reason, recovered: true },
        ...(options?.causationId ? { causationId: options.causationId } : {}),
      })
      await insertOutboxMessage(connection, message)
      return this.finish(connection, { enqueued: true, type: 'TASK_RESUME_REQUESTED', taskId: canonicalTaskId })
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  private async lockTask(connection: PoolConnection, taskId: string): Promise<TaskRow | null> {
    const [rows] = await connection.query<TaskRow[]>(`
      SELECT t.id, t.external_id, t.tipo, t.paused_at,
             f.terminal_status, f.analysis_started_at, f.clarification_pending_at,
             EXISTS(SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL) AS blocked,
             (SELECT COUNT(*) FROM subtarefas s WHERE s.tarefa_id = t.id) AS subtask_count
        FROM tarefas t
        LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
       WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ?
       LIMIT 1 FOR UPDATE
    `, [taskId, taskId])
    return rows[0] ?? null
  }

  /**
   * task-p2-1382 (subtarefa 1): linhas `pending` além de `stuckThresholdMs`
   * NÃO contam como comando em andamento — a mensagem presa (o TASK_CREATED
   * 48min / TASK_RESUME_REQUESTED 70min da task-p2-1382) não pode suprimir o
   * re-drive level-triggered; quem re-dirige a presa é o OutboxStuckReconciler.
   * Linhas em `processing` continuam contando (são recuperadas pelo
   * MessageProcessingClaimReconciler, não pelo varredor de outbox). A
   * deduplicação por message_id/correlation_id permanece intacta.
   */
  private async hasUnfinishedCommand(connection: PoolConnection, taskId: string, type: string): Promise<boolean> {
    const thresholdSec = Math.floor(this.stuckThresholdMs / 1000)
    const ageFilter = this.stuckThresholdMs > 0
      ? `TIMESTAMPDIFF(SECOND, COALESCE(o.updated_at, o.created_at), NOW()) < ${thresholdSec} AND `
      : ''
    const [rows] = await connection.query<Array<RowDataPacket & { total: number | string }>>(`
      SELECT COUNT(*) AS total
        FROM motor_outbox o
       WHERE o.type = ?
         AND (
           o.task_id COLLATE utf8mb4_unicode_ci = ? COLLATE utf8mb4_unicode_ci
           OR o.task_id COLLATE utf8mb4_unicode_ci = CAST(
             (SELECT id FROM tarefas WHERE external_id = ? COLLATE utf8mb4_unicode_ci LIMIT 1)
             AS CHAR CHARACTER SET utf8mb4
           ) COLLATE utf8mb4_unicode_ci
         )
         AND (
           (${ageFilter} o.status = 'pending')
           OR EXISTS (
             SELECT 1 FROM motor_message_processing_state mps
              WHERE mps.message_id COLLATE utf8mb4_unicode_ci = o.message_id COLLATE utf8mb4_unicode_ci
                AND mps.status = 'processing'
           )
         )
    `, [type, taskId, taskId])
    return Number(rows[0]?.total ?? 0) > 0
  }

  private async finish(connection: PoolConnection, result: ReconciliationResult): Promise<ReconciliationResult> {
    await connection.commit()
    return result
  }
}
