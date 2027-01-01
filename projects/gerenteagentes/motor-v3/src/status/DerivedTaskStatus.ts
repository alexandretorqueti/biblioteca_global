import type { Pool, RowDataPacket } from 'mysql2/promise'

export interface SqlQueryable {
  query: Pool['query']
}

export const DERIVED_TASK_STATUS_VALUES = [
  'draft',
  'planned',
  'analyzing',
  'awaiting_clarification',
  'awaiting_interaction',
  'ready',
  'running',
  'paused',
  'completed',
  'closed',
  'deployed',
  'blocked',
  'motor_fix',
  'failed',
  'cancelled',
] as const

export type DerivedTaskStatus = (typeof DERIVED_TASK_STATUS_VALUES)[number]

interface TaskFactsRow extends RowDataPacket {
  id: number
  task_type: string
  paused_at: Date | string | null
  resource_wait_key: string | null
  analysis_started_at: Date | string | null
  clarification_pending_at: Date | string | null
  integration_confirmed_at: Date | string | null
  terminal_status: string | null
  awaiting_interaction: number | string
  has_active_blocker: number | string
  deploy_succeeded: number | string
  deploy_failed: number | string
  administrative_deploy_cancelled: number | string
  active_monitor_fix: number | string
}

const NON_CODE_COMPLETION_KINDS = new Set(['analysis', 'no_code_change', 'external_operation'])

/**
 * Projeção canônica do estado operacional da tarefa.
 *
 * `queueStatus` descreve a entrega/consumo da mensagem; não substitui este
 * status de negócio. A ordem preserva a precedência histórica dos estados.
 */
export class DerivedTaskStatusResolver {
  constructor(private readonly pool: SqlQueryable) {}

  async resolve(taskId: string): Promise<DerivedTaskStatus> {
    const [rows] = await this.pool.query<TaskFactsRow[]>(`
      SELECT
        t.id, t.paused_at, t.resource_wait_key,
        t.tipo AS task_type,
        f.analysis_started_at, f.clarification_pending_at, f.integration_confirmed_at, f.terminal_status,
        EXISTS(SELECT 1 FROM tarefa_contextos_execucao cix
          WHERE cix.tarefa_id = t.id AND cix.estado = 'awaiting_human') AS awaiting_interaction,
        EXISTS(SELECT 1 FROM bloqueios b
          WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL) AS has_active_blocker,
        EXISTS(SELECT 1 FROM deploy_requests d
          WHERE d.tarefa_id = t.id AND d.status = 'succeeded') AS deploy_succeeded,
        EXISTS(SELECT 1 FROM deploy_requests d
          WHERE d.tarefa_id = t.id AND d.status = 'failed') AS deploy_failed,
        EXISTS(SELECT 1 FROM deploy_requests d
          WHERE d.tarefa_id = t.id AND d.status = 'cancelled'
            AND d.last_error LIKE 'Adjudicação administrativa sem deploy%') AS administrative_deploy_cancelled,
        EXISTS(SELECT 1 FROM motor_active_executions mae
          WHERE mae.tarefa_id = t.id AND mae.phase = 'monitor' AND mae.expires_at > NOW()) AS active_monitor_fix
      FROM tarefas t
      LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
      WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ?
      LIMIT 1
    `, [taskId, taskId])

    const task = rows[0]
    if (!task) return 'planned'

    const [subtaskRows] = await this.pool.query<RowDataPacket[]>(
      'SELECT status, completion_kind, workspace_status FROM subtarefas WHERE tarefa_id = ?', [task.id],
    )
    const subtaskStatuses = subtaskRows.map(row => String(row.status ?? ''))
    const terminal = String(task.terminal_status ?? '').toLowerCase()
    const hasSubtasks = subtaskStatuses.length > 0
    const allApproved = hasSubtasks && subtaskStatuses.every(status => ['verified', 'superseded'].includes(status))

    if (terminal === 'cancelled' || terminal === 'failed') return terminal
    // `terminal_status='completed'` sem subtarefas é fato terminal independente
    // do `tipo` da tarefa (incidente da tarefa 1029: verificação direta
    // cadastrada como desenvolvimento caía no fallback `planned`). Não há
    // subtarefas nem código integrável → estação terminal sem deploy: `closed`.
    if (terminal === 'completed' && !hasSubtasks) return 'closed'
    // `motor_fix` é transitório: a execução registrada pelo Monitor é a fonte
    // de verdade e a limpeza do lease devolve a tarefa ao status normal.
    if (Number(task.active_monitor_fix) === 1) return 'motor_fix'
    if (task.paused_at && !task.resource_wait_key) {
      if (Number(task.deploy_succeeded) === 1) return 'deployed'
      if (allApproved && task.integration_confirmed_at != null) return this.completedStatus(subtaskRows, task)
      if (allApproved && Number(task.deploy_failed) === 1) return 'completed'
      if (!hasSubtasks) return 'draft'
      return 'paused'
    }
    if (task.analysis_started_at && subtaskStatuses.length === 0) return 'analyzing'
    if (task.clarification_pending_at) return 'awaiting_clarification'
    if (Number(task.awaiting_interaction) === 1) return 'awaiting_interaction'
    // Um bloqueio operacional (inclusive deploy) nunca pode ser escondido
    // pela projeção de integração concluída abaixo.
    if (Number(task.has_active_blocker) === 1) return 'blocked'
    if (subtaskStatuses.includes('failed')) return 'failed'
    if (subtaskStatuses.includes('blocked')) return 'blocked'
    if (subtaskStatuses.some(status => ['running', 'delivered', 'verifying'].includes(status))) return 'running'
    if (Number(task.deploy_succeeded) === 1) return 'deployed'

    if (allApproved && task.integration_confirmed_at != null) return this.completedStatus(subtaskRows, task)
    if (allApproved && Number(task.deploy_failed) === 1) return 'completed'
    if (task.paused_at && !task.resource_wait_key) return 'paused'
    return hasSubtasks ? 'ready' : 'planned'
  }

  private completedStatus(subtasks: readonly RowDataPacket[], task: TaskFactsRow): 'completed' | 'closed' {
    if (Number(task.administrative_deploy_cancelled) === 1) return 'closed'

    const hasIntegratedCode = subtasks.some(subtask =>
      subtask.completion_kind === 'code_change' || subtask.workspace_status === 'integrated',
    )
    const allExplicitlyNonCode = subtasks.every(subtask =>
      subtask.completion_kind != null && NON_CODE_COMPLETION_KINDS.has(String(subtask.completion_kind)),
    )
    return !hasIntegratedCode && allExplicitlyNonCode ? 'closed' : 'completed'
  }
}
