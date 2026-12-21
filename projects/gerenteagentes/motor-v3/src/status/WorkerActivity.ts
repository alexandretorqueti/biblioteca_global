import type { Pool, RowDataPacket } from 'mysql2/promise'

export type WorkerRole = 'analyst' | 'developer' | 'manager'

/** Atividade de um dos três papéis exibidos no Mapa de agentes. */
export interface WorkerActivity {
  role: WorkerRole
  active: boolean
  /** null é deliberado: não há modelo conhecido, não inventamos um fallback. */
  model: string | null
  executionId: string | null
  taskId: string | null
  subtaskId: number | null
  phase: string | null
  startedAt: number | null
  lastHeartbeat: number | null
  /**
   * Métricas de contexto do run (task-p2-1151, migration 0111): soma dos chars
   * dos toolResults observados e maior preflight estimado. null = ainda não
   * persistido pela sessão ativa (run recém-iniciado ou legado).
   */
  toolResultCharsTotal: number | null
  estimatedPromptTokensMax: number | null
  /**
   * Observabilidade da sessão persistida para o painel (badge "sem atividade
   * há Xmin / retomada n/2", tarefa task-p2-panel-badge). Campos ADITIVOS e
   * derivados de colunas já persistentes em motor_agent_sessions (migrations
   * 0026 e 0127) — nenhum cálculo novo, nenhum valor inventado.
   * null = não há sessão ativa que cubra esta execução (deliberado).
   */
  lastActivityAt?: number | null
  budgetResumeCount?: number | null
  lastFailureSignature?: 'context_compaction' | 'output_limit' | 'run_timeout' | string | null
}

export interface MotorActivityDescription {
  kind: 'testing' | 'worktree' | 'deploying' | 'executing' | 'git'
  message: string
  taskIds: string[]
}

export interface WorkerActivityResponse {
  motor: {
    /** Estado configurado do motor (compatível com o gate existente). */
    isActive: boolean
    /** Indica se existe ao menos uma execução vigente neste instante. */
    isRunning: boolean
    activeExecutionsCount: number
    activity: MotorActivityDescription | null
  }
  /** Sempre contém analyst, developer e manager, inclusive quando inativos. */
  workers: WorkerActivity[]
}

interface ExecutionLike {
  taskId: string
  subtaskId?: number
  executionId: string
  startedAt: number
  lastHeartbeat: number
  context?: {
    agentId?: string
    model?: string
    phase?: string
    metadata?: Record<string, unknown>
  }
}

interface PersistedExecution extends RowDataPacket {
  execution_id: string
  task_id: string
  subtask_id: number | null
  phase: string
  model: string | null
  agent_id: string | null
  started_at: Date | string
  heartbeat_at: Date | string
  tool_result_chars_total: number | string | null
  estimated_prompt_tokens_max: number | string | null
  /** Colunas já persistentes em motor_agent_sessions (0026/0127); NULL sem sessão ativa. */
  last_activity_at?: Date | string | null
  budget_resume_count?: number | string | null
  last_failure_signature?: string | null
}

interface DeployActivityRow extends RowDataPacket {
  task_id: string
}

const ROLES: WorkerRole[] = ['analyst', 'developer', 'manager']

function epoch(value: Date | string | number | null | undefined): number | null {
  if (value == null) return null
  const result = value instanceof Date ? value.getTime() : new Date(value).getTime()
  return Number.isFinite(result) ? result : null
}

function emptyWorker(role: WorkerRole): WorkerActivity {
  return { role, active: false, model: null, executionId: null, taskId: null, subtaskId: null, phase: null, startedAt: null, lastHeartbeat: null, toolResultCharsTotal: null, estimatedPromptTokensMax: null, lastActivityAt: null, budgetResumeCount: null, lastFailureSignature: null }
}

function metricNumber(value: number | string | null | undefined): number | null {
  if (value == null) return null
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

export class WorkerActivityService {
  constructor(
    private readonly pool: Pick<Pool, 'query'>,
    private readonly schedulerActiveExecutions: () => ExecutionLike[],
    private readonly motorActivityGate?: { isActive: () => Promise<boolean> },
  ) {}

  async getActivity(): Promise<WorkerActivityResponse> {
    const isActive = await this.readMotorState()
    const schedulerExecutions = this.schedulerActiveExecutions()
    const persistedExecutions = await this.readPersistedExecutions()
    const deployTaskIds = await this.readDeployTaskIds()
    const deployExecution = deployTaskIds.length > 0
      ? [this.makeWorker('manager', `deploy-activity-${deployTaskIds.join('-')}`, deployTaskIds[0]!, null, 'deploying', null, Date.now(), Date.now())]
      : []
    const allExecutions = [...schedulerExecutions.map(execution => this.fromScheduler(execution)), ...persistedExecutions.map(execution => this.fromPersisted(execution)), ...deployExecution]
    const executions = [...new Map(allExecutions.map(execution => [execution.executionId, execution])).values()]

    const workers = new Map<WorkerRole, WorkerActivity>(ROLES.map(role => [role, emptyWorker(role)]))
    for (const execution of executions) {
      const previous = workers.get(execution.role)
      // A role has one visual worker; show its most recently started execution.
      if (!previous?.active || (execution.startedAt ?? 0) > (previous.startedAt ?? 0)) workers.set(execution.role, execution)
    }
    const activeWorkers = [...workers.values()].filter(worker => worker.active)
    const activity = this.describeActivity(activeWorkers, deployTaskIds)

    return {
      motor: { isActive, isRunning: executions.length > 0, activeExecutionsCount: executions.length, activity },
      workers: ROLES.map(role => workers.get(role)!),
    }
  }

  private async readMotorState(): Promise<boolean> {
    try { return await this.motorActivityGate?.isActive() ?? true } catch { return true }
  }

  private async readPersistedExecutions(): Promise<PersistedExecution[]> {
    try {
      const [rows] = await this.pool.query<PersistedExecution[]>(`
        SELECT e.execution_id, CAST(COALESCE(t.external_id, t.id) AS CHAR) AS task_id,
               e.subtarefa_id, e.phase, COALESCE(ats.model, mas.model, e.model) AS model,
               mas.agent_id AS agent_id,
               mas.tool_result_chars_total, mas.estimated_prompt_tokens_max,
               mas.last_activity_at, mas.budget_resume_count, mas.last_failure_signature,
               e.started_at, e.heartbeat_at
          FROM motor_active_executions e
          INNER JOIN tarefas t ON t.id = e.tarefa_id
          LEFT JOIN analyst_task_sessions ats
            ON ats.analysis_execution_id = e.execution_id AND ats.status = 'active'
          LEFT JOIN motor_agent_sessions mas
            ON mas.subtarefa_id = e.subtarefa_id AND mas.status = 'active'
         WHERE e.expires_at > NOW()
         ORDER BY e.started_at DESC`)
      return rows ?? []
    } catch {
      // O endpoint continua disponível durante uma migração/indisponibilidade do banco.
      return []
    }
  }

  /**
   * Deploy remoto não ocupa uma sessão de worker em motor_active_executions.
   * O lote e o lock são a fonte persistente da atividade durante essa fase.
   * O lock cobre a preparação; status=running cobre o deploy.sh destacado,
   * inclusive depois que o lock é liberado.
   */
  private async readDeployTaskIds(): Promise<string[]> {
    try {
      const [rows] = await this.pool.query<DeployActivityRow[]>(`
        SELECT DISTINCT CAST(COALESCE(t.external_id, t.id) AS CHAR) AS task_id
          FROM deploy_batches db
          INNER JOIN deploy_requests dr ON dr.batch_id = db.batch_id
          INNER JOIN tarefas t ON t.id = dr.tarefa_id
          LEFT JOIN motor_deploy_lock mdl ON mdl.id = 1
         WHERE db.status = 'running'
            OR (db.status = 'pending' AND mdl.locked = TRUE)`)
      return (rows ?? []).map(row => String(row.task_id)).filter(Boolean)
    } catch {
      return []
    }
  }

  private fromScheduler(execution: ExecutionLike): WorkerActivity {
    const context = execution.context ?? {}
    return this.makeWorker(this.roleFor(context.agentId, context.phase, execution.executionId), execution.executionId, execution.taskId, execution.subtaskId ?? null, context.phase ?? null, context.model ?? null, execution.startedAt, execution.lastHeartbeat)
  }

  private fromPersisted(execution: PersistedExecution): WorkerActivity {
    return {
      ...this.makeWorker(this.roleFor(execution.agent_id ?? undefined, execution.phase, execution.execution_id), execution.execution_id, execution.task_id, execution.subtask_id, execution.phase, execution.model, epoch(execution.started_at), epoch(execution.heartbeat_at)),
      toolResultCharsTotal: metricNumber(execution.tool_result_chars_total),
      estimatedPromptTokensMax: metricNumber(execution.estimated_prompt_tokens_max),
      // Sessão persistida cobre a execução; sem linha em motor_agent_sessions
      // (LEFT JOIN) as três colunas chegam NULL e ficam null deliberadamente.
      lastActivityAt: epoch(execution.last_activity_at),
      budgetResumeCount: metricNumber(execution.budget_resume_count),
      lastFailureSignature: typeof execution.last_failure_signature === 'string' && execution.last_failure_signature.trim() !== '' ? execution.last_failure_signature : null,
    }
  }

  private makeWorker(role: WorkerRole, executionId: string, taskId: string, subtaskId: number | null, phase: string | null, model: string | null, startedAt: number | null, lastHeartbeat: number | null): WorkerActivity {
    // fromScheduler/deploy/persisted-base passam por aqui sem sessão persistida:
    // os três campos novos ficam nulos deliberadamente (nunca inventar valor).
    return { role, active: true, model: model?.trim() || null, executionId, taskId, subtaskId, phase, startedAt, lastHeartbeat, toolResultCharsTotal: null, estimatedPromptTokensMax: null, lastActivityAt: null, budgetResumeCount: null, lastFailureSignature: null }
  }

  private roleFor(agentId?: string, phase?: string, executionId?: string): WorkerRole {
    const value = `${agentId ?? ''} ${phase ?? ''} ${executionId ?? ''}`.toLowerCase()
    if (value.includes('monitor') || value.includes('deploy') || value.includes('test') || value.includes('pre_deploy')) return 'manager'
    if (value.includes('analys') || value.includes('analyst')) return 'analyst'
    return 'developer'
  }

  private describeActivity(workers: WorkerActivity[], deployTaskIds: string[] = []): MotorActivityDescription | null {
    if (!workers.length) return null
    const manager = workers.find(worker => worker.role === 'manager')
    const developer = workers.find(worker => worker.role === 'developer')
    const source = (manager ?? developer ?? workers[0])!
    const taskIds = deployTaskIds.length > 0
      ? deployTaskIds
      : [...new Set(workers.map(worker => worker.taskId).filter((taskId): taskId is string => Boolean(taskId)))]
    const phase = `${source.phase ?? ''}`.toLowerCase()
    if (phase.includes('test') || phase.includes('verify')) return { kind: 'testing', message: `testando tarefa ${source.taskId ?? ''}`.trim(), taskIds }
    if (phase.includes('worktree') || phase.includes('workspace') || phase.includes('prepare_worktree')) return { kind: 'worktree', message: `criando worktree da tarefa ${source.taskId ?? ''}`.trim(), taskIds }
    if (phase.includes('deploy')) return { kind: 'deploying', message: `fazendo deploy das tarefas ${taskIds.join(', ')}`, taskIds }
    if (phase.includes('git') || phase.includes('integrat') || phase.includes('promot') || phase.includes('merg') || phase.includes('cherry') || phase.includes('rebas') || phase.includes('baseline')) {
      return { kind: 'git', message: `operação git da tarefa ${source.taskId ?? ''}`.trim(), taskIds
      }
    }
    return { kind: 'executing', message: `motor executando tarefa ${source.taskId ?? ''}`.trim(), taskIds }
  }
}

/** Assinatura estável usada pelo dispatcher para não publicar snapshots iguais. */
export function workerActivitySignature(snapshot: WorkerActivityResponse): string {
  return JSON.stringify({ motor: snapshot.motor, workers: snapshot.workers })
}
