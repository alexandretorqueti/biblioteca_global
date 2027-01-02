import type { Pool, RowDataPacket } from 'mysql2/promise'
import { resolvePostDeployGate } from '../shared/motorIdlePredicate.js'

export type WorkerRole = 'analyst' | 'developer' | 'manager'

/**
 * Estado derivado do pós-deploy para o card do Mapa de agentes
 * (tarefa task-p2-1397, subtarefa 2). Derivado SEMPRE de fatos persistidos:
 *  - 'working': execução pós-deploy ativa (motor_active_executions com
 *    phase='postdeploy_monitor' e lease viva) — mostra a tarefa em execução;
 *  - 'waiting_motor': o motor NÃO está em repouso (predicado canônico de
 *    motorIdlePredicate) e existe verificação pending/yieldada em
 *    motor_postdeploy_verifications com batch succeeded — mostra a próxima
 *    tarefa (a que ia rodar ou que foi pausada pelo yield);
 *  - 'idle': sem verificações pendentes (ou motor em repouso — nesse caso o
 *    claim nível-triggered do PostDeployVerifier assume em segundos).
 */
export type PostDeployState = 'working' | 'waiting_motor' | 'idle'

export interface PostDeployActivity {
  state: PostDeployState
  /** Tarefa que o pós-deploy executa (working) ou fará em seguida (waiting_motor). */
  taskId: string | null
  batchId: string | null
  titulo: string | null
  /**
   * Verificações pending/yieldadas aguardando execução (status pending|running
   * com batch succeeded), EXCLUINDO a do batch atualmente em 'working'.
   */
  pendingCount: number
}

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
  /**
   * Bloco ADITIVO (task-p2-1397/2490): estado do pós-deploy para o card
   * dedicado do Mapa de agentes. Os campos legados acima permanecem intactos.
   */
  postDeploy: PostDeployActivity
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

interface PostDeployWorkingRow extends RowDataPacket {
  execution_id: string
  task_id: string | null
  titulo: string | null
  batch_id: string | null
}

interface PostDeployPendingRow extends RowDataPacket {
  batch_id: string
  status: string
  task_id: string | null
  titulo: string | null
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
    const postDeploy = await this.readPostDeployActivity()

    return {
      motor: { isActive, isRunning: executions.length > 0, activeExecutionsCount: executions.length, activity },
      workers: ROLES.map(role => workers.get(role)!),
      postDeploy,
    }
  }

  /**
   * Estado do pós-deploy (task-p2-1397/2490). Regra da casa: quem exibe e
   * quem decide compartilham os MESMOS fatos persistidos que o
   * PostDeployVerifier usa (lease postdeploy_monitor, verificação
   * pending/running com batch succeeded e o predicado canônico de repouso).
   * Falha de consulta nunca derruba o endpoint: cada leitura degrada para
   * 'sem dados' (null/[]/repouso), como já fazem as leituras acima.
   */
  private async readPostDeployActivity(): Promise<PostDeployActivity> {
    const pending = await this.readPendingPostDeployVerifications()
    const working = await this.readPostDeployWorking()
    // A execução 'working' também tem linha pending/running na verificação;
    // pendingCount reporta o que AGUARDA, não o que já roda.
    const waiting = working?.batch_id != null
      ? pending.filter(row => row.batch_id !== working.batch_id)
      : pending
    if (working) {
      return {
        state: 'working',
        taskId: working.task_id ?? null,
        batchId: working.batch_id ?? null,
        titulo: working.titulo ?? null,
        pendingCount: waiting.length,
      }
    }
    // Gate ÚNICO compartilhado com PostDeployVerifier.pipelineIsIdleForPostDeploy:
    // flag motor.postdeploy.require_idle DESLIGADA ⇒ o resolver devolve
    // active=false e este card NUNCA pinta 'waiting_motor', mesmo com pipeline
    // ativo (anexo Alexandre, consolidado 2026-12-31: decisor×display na MESMA
    // decisão). Falha de consulta degrada para repouso — endpoint não cai.
    let postDeployPipelineActive = true
    try {
      postDeployPipelineActive = (await resolvePostDeployGate(this.pool)).active
    } catch {
      // Fail-open alinhado ao PostDeployVerifier.pipelineIsIdleForPostDeploy:
      // sem a decisão do gate NÃO se pode afirmar pipeline ativo — degrada para
      // repouso (active=true), o card cai para 'idle' em vez de pintar
      // 'waiting_motor' com base numa consulta que falhou.
      postDeployPipelineActive = true
    }
    if (!postDeployPipelineActive && waiting.length > 0) {
      // Motor trabalhando + verificação pendente/yieldada ⇒ o card mostra a
      // PRÓXIMA tarefa (FIFO por created_at) — a que ia rodar ou que foi
      // pausada pelo yield enquanto o pipeline estava ocupado.
      const next = waiting[0]!
      return {
        state: 'waiting_motor',
        taskId: next.task_id ?? null,
        batchId: next.batch_id ?? null,
        titulo: next.titulo ?? null,
        pendingCount: waiting.length,
      }
    }
    return { state: 'idle', taskId: null, batchId: null, titulo: null, pendingCount: waiting.length }
  }

  /**
   * Execução pós-deploy com lease viva: mesmo predicado da lane própria do
   * PostDeployVerifier (phase='postdeploy_monitor' AND expires_at > NOW()).
   * batch_id via claim_execution_id da verificação (best-effort: NULL se a
   * intenção de claim não foi persistida — contrato tolera batchId null).
   */
  private async readPostDeployWorking(): Promise<PostDeployWorkingRow | null> {
    try {
      const [rows] = await this.pool.query<PostDeployWorkingRow[]>(`
        SELECT e.execution_id,
               COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR)) AS task_id,
               t.titulo AS titulo,
               pv.batch_id AS batch_id
          FROM motor_active_executions e
          INNER JOIN tarefas t ON t.id = e.tarefa_id
          LEFT JOIN motor_postdeploy_verifications pv ON pv.claim_execution_id = e.execution_id
         WHERE e.phase = 'postdeploy_monitor'
           AND e.expires_at > NOW()
         ORDER BY e.started_at DESC
         LIMIT 1`)
      return rows?.[0] ?? null
    } catch {
      return null
    }
  }

  /**
   * Verificações pending/yieldadas (status pending|running) cujo batch já
   * succeeded. Um batch pode ter várias tarefas em deploy_requests; o card
   * mostra a primeira de forma determinística (MIN(dr.id)), espelhando a
   * escolha tasks[0] do PostDeployVerifier. FIFO por created_at = ordem em
   * que o pós-deploy as consumirá.
   */
  private async readPendingPostDeployVerifications(): Promise<PostDeployPendingRow[]> {
    try {
      const [rows] = await this.pool.query<PostDeployPendingRow[]>(`
        SELECT pv.batch_id AS batch_id,
               pv.status AS status,
               COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR)) AS task_id,
               t.titulo AS titulo
          FROM motor_postdeploy_verifications pv
          INNER JOIN deploy_batches db ON db.batch_id = pv.batch_id AND db.status = 'succeeded'
          INNER JOIN deploy_requests dr ON dr.id = (
            SELECT MIN(dr2.id) FROM deploy_requests dr2 WHERE dr2.batch_id = db.batch_id
          )
          INNER JOIN tarefas t ON t.id = dr.tarefa_id
         WHERE pv.status IN ('pending', 'running')
         ORDER BY pv.created_at ASC, pv.id ASC`)
      return rows ?? []
    } catch {
      return []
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

/**
 * Assinatura estável usada pelo dispatcher para não publicar snapshots iguais.
 * Inclui `postDeploy` (task-p2-1397/2490): transições de início/fim/pausa do
 * pós-deploy mudam a assinatura e o realtime propaga a atualização do card.
 * `?? null` tolera snapshots legados montados à mão sem o bloco novo.
 */
export function workerActivitySignature(snapshot: WorkerActivityResponse): string {
  return JSON.stringify({ motor: snapshot.motor, workers: snapshot.workers, postDeploy: snapshot.postDeploy ?? null })
}
