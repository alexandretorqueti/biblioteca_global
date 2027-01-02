import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { createQueueMessage, type QueueMessage } from '../queue/QueueMessage.js'
import { createTaskBlockedMessage } from '../monitor/TaskBlockedEvent.js'
import { insertOutboxMessage } from '../queue/outboxInsert.js'
import { cancelUnstartedDeployRequests } from '../deploy/DeployRequestFinalizer.js'
import { insertBlockerChatAlert, insertDeduplicatedChatMessage, recommendedActionForBlockReason } from './blockerChatAlert.js'
import { RealtimeMutationBoundary } from '../realtime/RealtimeMutationBoundary.js'
import { DerivedTaskStatusResolver, type DerivedTaskStatus } from '../status/DerivedTaskStatus.js'
import { providerFromModel, selectProviderChainPair, type ProviderChainPair } from './ProviderCapacity.js'
import type { EscalationCapacityDecision } from '../worker-launcher/WorkerLauncher.js'
import { recordProviderConfigUnresolvedBlock } from './ProviderConfigBlock.js'
import type { GovernedFailureBridgeLike } from '../queue/GovernedTerminalFailureBridge.js'
import { CAPACITY_WAIT_CLEAR_ASSIGNMENTS, clearCapacityWait as clearCapacityWaitFlags } from '../shared/capacityWait.js'
import { REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON } from '../shared/reviewAttemptsBudget.js'
import { truncateIdUtf8, truncateResultadoUtf8 } from '../shared/utf8Truncate.js'
import { evaluateDeployDrain, integrationQueueFlagFromConfigRows, isDeploySwapWindowActive } from '../deploy/DeployDrainPolicy.js'

export interface ReservedSubtask {
  message: QueueMessage<{ subtaskId: number; seq: number; title: string; scope: string }>
  subtaskId: number
  seq: number
}

/** A tarefa permanece em fila; uma liberação de capacidade publicará novo gatilho. */
export interface CapacityWaiting {
  kind: 'capacity_waiting'
  reason: 'global_limit' | 'project_limit' | 'provider_limit' | 'model_cooldown' | 'deploy_drain' | 'deploy_swap' | 'urgent_in_flight'
}

/**
 * Todas as subtarefas já estavam finais sem conclusão gravada; o motor
 * reconciliou a tarefa (camada B do invariante de conclusão — incidente
 * da tarefa 820 em 2026-09-25).
 */
export interface TaskCompletedByReconciliation {
  kind: 'task_completed'
  message: QueueMessage
}

export type ReserveNextSubtaskResult = ReservedSubtask | CapacityWaiting | TaskCompletedByReconciliation | null

/**
 * Correlação escopada por subtarefa para SUBTASK_EXECUTION_REQUESTED.
 *
 * A chave lógica do outbox (type, task_id, correlation_id) é única e a
 * correlação herda da cadeia (TASK_RESUME/TASK_READY → SER → SVR → VERIFIED).
 * Uma tarefa enfileira legitimamente UM SER por subtarefa dentro da MESMA
 * correlação: sem escopo, o SER da subtarefa seguinte colide com o da
 * anterior (ER_DUP_ENTRY → rollback do completeVerification → retries →
 * bloqueio terminal; incidente task-p2-1048/subtarefa 1447 em 2026-10-29).
 * O sufixo `:sub:<subtaskId>` sobre a RAIZ da correlação mantém a
 * rastreabilidade do fluxo e garante unicidade por subtarefa — mesmo padrão
 * do `:gate:<jobId>` do TestGateOrchestrator (incidente 2026-10-27). A raiz é
 * extraída com split(':')[0] para não acumular sufixos ao longo da cadeia
 * (o campo tem 200 caracteres).
 */
export function subtaskExecutionCorrelation(source: { correlationId?: string | null; messageId: string }, subtaskId: number): string {
  const root = String(source.correlationId ?? source.messageId).split(':')[0]
  return `${root}:sub:${subtaskId}`.slice(0, 200)
}

export interface SubtaskExecutionContext {
  taskId: string
  databaseTaskId: number
  projectId: number
  subtaskId: number
  seq: number
  taskTitle: string
  taskDescription: string
  title: string
  scope: string
  acceptanceCriteria: string[]
  deliverables: string[]
  projectSlug: string
  repoPath: string
  projectLayout?: 'monorepo' | 'standalone'
  repoPathHost?: string | null
  gitRemote?: string | null
  baseBranch: string
  /**
   * GF6: vínculo da tarefa com a funcionalidade (tarefas.funcionalidade_id).
   * NULL/ausente = tarefa sem vínculo → fluxo histórico inalterado.
   */
  funcionalidadeId?: number | null
  /** GF6: slug da funcionalidade para a ref de linhagem feat/<slug> (resolveTaskLineageBase). */
  funcionalidadeSlug?: string | null
  buildCommand: string
  testCommand: string
  agentId: string
  workspacePath: string | null
  workspaceBranch: string | null
  workspaceBaseCommit: string | null
  completionKind: string | null
  /**
   * Provider gravado na subtarefa (`subtarefas.provider`) pelo claim/avanço
   * (task-p2-1240): semente do COALESCE `payload.reservedProvider →
   * subtarefas.provider` usada pelo gate de capacidade da escalada. NULL
   * (legado sem cadeia) → o hook de escalada nem é construído e o loop do
   * runner segue o comportamento histórico.
   */
  provider?: string | null
  /** Generation da subtarefa (1 = original, 2+ = ajustes incrementais). */
  generation: number
  /**
   * Modo urgente (tarefas.urgente — Fase B): a subtarefa é sintética (seq 1),
   * pula análise/worktree/baseline e o workspace É o diretório-base da branch
   * de trabalho. A lane de execução no SubtaskExecutionConsumer roteia por
   * esta flag; consumidores/filhos que re-derivam contexto devem respeitar.
   */
  urgente?: boolean
  /**
   * T8: ID do agente analista do projeto (agentes.id = projetos_captados.agente_id).
   * NÃO existe coluna `tarefas.agente_id` no schema — a coluna foi removida pela
   * migration 0003 e o vínculo agente↔tarefa é sempre via projeto (incidente
   * task-p2-1238: `t.agente_id` na query de getExecutionContext derrubava todo
   * SUBTASK_EXECUTION_REQUESTED com ER_BAD_FIELD_ERROR). Hoje projeta o MESMO
   * agente do `agentId` (DEV); o campo existe para o dia em houver analista
   * por tarefa. Teste de regressão: test/development-execution-context-columns.test.ts.
   */
  analystAgentId?: string | null
  /** T8: ID numérico da tarefa no banco (databaseTaskId já existe, mas alias explícito). */
  taskNumericId?: number
}

interface TaskRow extends RowDataPacket {
  id: number
  external_id: string | null
  projeto_id: number
  tipo: string
  /** Modo urgente (tarefas.urgente — task-p2-1278/2155): isenta a tarefa do gate 'urgente em voo'. */
  urgente?: number | string
}

interface SubtaskRow extends RowDataPacket {
  id: number
  seq: number
  titulo: string
  scope: string | null
}

interface ExecutionRow extends RowDataPacket {
  database_task_id: number
  project_id: number
  external_id: string | null
  task_title: string
  task_description: string | null
  urgente?: number | string
  subtask_id: number
  seq: number
  subtask_title: string
  scope: string | null
  acceptance_criteria: string | null
  deliverables: string | null
  project_slug: string | null
  repo_path: string | null
  project_layout: 'monorepo' | 'standalone' | null
  repo_path_host: string | null
  git_remote: string | null
  branch_trabalho: string | null
  funcionalidade_id: number | string | null
  funcionalidade_slug: string | null
  build_command: string | null
  unit_test_command: string | null
  agent_id: string | null
  workspace_path: string | null
  workspace_branch: string | null
  workspace_base_commit: string | null
  completion_kind: string | null
  subtask_provider: string | null
  generation: number | string | null
}

interface MotorLimitRow extends RowDataPacket {
  chave: string
  limite: number | string | null
  /**
   * Projeção opcional `JSON_UNQUOTE(valor)` (task-p2-1272/2121): usada só para
   * ler a flag booleana `motor.deploy.drain.integrationQueue` na MESMA query
   * de limites já bloqueada. Fakes/fixtures que não projetam o campo = flag
   * desligada (legado).
   */
  valor_texto?: unknown
}

interface ActiveDevelopmentCountRow extends RowDataPacket {
  total: number | string
}

/**
 * Disponibilidade da cadeia de modelos DEV do projeto: distingue ausência
 * permanente (nenhum modelo habilitado/configurado) de ausência temporária
 * (modelos configurados, porém integralmente em cooldown).
 */
export interface DevelopmentModelAvailability {
  enabledCount: number
  availableCount: number
  /** Instante previsto (ISO) em que o primeiro modelo em cooldown volta a ficar elegível. */
  nextAvailableAt: string | null
}

/**
 * Reserva a próxima subtarefa e grava o comando seguinte no outbox na mesma
 * transação. Assim, não existe o estado "subtarefa running sem mensagem".
 */
export class MySqlDevelopmentExecutionRepository {
  private readonly realtime: RealtimeMutationBoundary
  constructor(
    private readonly pool: Pool,
    // task-p2-1298/2214 (B9): apenas a fronteira durável é aceita — o publisher
    // legado era aceito e silenciosamente substituído por um boundary novo,
    // escondendo wiring errado no start.
    realtime?: RealtimeMutationBoundary,
    // D1 (subtarefa 2151): ponte do catálogo governado para provider_config_unresolved
    // (E68). Opcional — ausente/desligada mantém o caminho legado exato.
    private readonly governedFailure?: GovernedFailureBridgeLike,
  ) {
    // A escrita canônica usa exclusivamente o outbox transacional da fronteira.
    this.realtime = realtime ?? new RealtimeMutationBoundary(pool)
  }

  private async taskStatus(connection: PoolConnection, taskId: number): Promise<DerivedTaskStatus> {
    const [rows] = await connection.query<Array<RowDataPacket & { external_id: string | null }>>(
      'SELECT external_id FROM tarefas WHERE id = ? LIMIT 1', [taskId],
    )
    return new DerivedTaskStatusResolver(connection).resolve(String(rows[0]?.external_id ?? taskId))
  }

  /** Cadeia de modelos do programador, administrada pela Biblioteca. */
  async getDevelopmentModelChain(projectSlug: string): Promise<string[]> {
    if (!projectSlug) return []
    const [rows] = await this.pool.query<Array<RowDataPacket & { model: string }>>(
      `SELECT selection.model
         FROM project_model_selection selection
        WHERE selection.project_slug = ? AND selection.tipo = 'DEV' AND selection.enabled = 1
          AND NOT EXISTS (
            SELECT 1 FROM motor_model_cooldown cooldown
             WHERE cooldown.model COLLATE utf8mb4_unicode_ci = selection.model COLLATE utf8mb4_unicode_ci
               AND cooldown.until > NOW()
          )
        ORDER BY selection.ordem ASC`,
      [projectSlug],
    )
    return rows.map(row => String(row.model)).filter(Boolean)
  }

  /**
   * Pares (model, provider) da cadeia DEV habilitada do projeto, na ordem
   * configurada (task-p2-1240). Usado pelo consumidor para resolver o provider
   * efetivo de cada candidato do runner (coluna `provider` ?? prefixo
   * `org/model` via derivePairProvider) sem transação — a decisão de cota em
   * si acontece sempre dentro da transação de `decideEscalationCapacity`.
   */
  async getDevelopmentModelChainPairs(projectSlug: string): Promise<Array<{ model: string; provider: string | null }>> {
    if (!projectSlug) return []
    const [rows] = await this.pool.query<Array<RowDataPacket & { model: string; provider: string | null }>>(
      `SELECT selection.model, selection.provider
         FROM project_model_selection selection
        WHERE selection.project_slug = ? AND selection.tipo = 'DEV' AND selection.enabled = 1
        ORDER BY selection.ordem ASC`,
      [projectSlug],
    )
    return rows
      .map(row => ({ model: String(row.model ?? '').trim(), provider: row.provider ? String(row.provider).trim() : null }))
      .filter(row => row.model)
  }

  /**
   * Disponibilidade da cadeia DEV fora da transação de reserva (usada pelo
   * consumer para decidir entre espera de capacidade e falha terminal).
   */
  async getDevelopmentModelAvailability(projectSlug: string): Promise<DevelopmentModelAvailability> {
    if (!projectSlug) return { enabledCount: 0, availableCount: 0, nextAvailableAt: null }
    const [rows] = await this.pool.query<Array<RowDataPacket & { enabled_total: number | string; available_total: number | string }>>(
      `SELECT COUNT(*) AS enabled_total,
              COALESCE(SUM(NOT EXISTS (
                SELECT 1 FROM motor_model_cooldown cooldown
                 WHERE cooldown.model COLLATE utf8mb4_unicode_ci = selection.model COLLATE utf8mb4_unicode_ci
                   AND cooldown.until > NOW()
              )), 0) AS available_total
         FROM project_model_selection selection
        WHERE selection.project_slug = ? AND selection.tipo = 'DEV' AND selection.enabled = 1`,
      [projectSlug],
    )
    const enabledCount = Number(rows[0]?.enabled_total ?? 0)
    const availableCount = Number(rows[0]?.available_total ?? 0)
    if (enabledCount === 0 || availableCount > 0) {
      return { enabledCount, availableCount, nextAvailableAt: null }
    }
    return { enabledCount, availableCount, nextAvailableAt: await this.nextDevelopmentModelAvailability(projectSlug) }
  }

  /** Instante previsto (ISO) em que o primeiro modelo DEV habilitado sai do cooldown, ou null. */
  async nextDevelopmentModelAvailability(projectSlug: string): Promise<string | null> {
    if (!projectSlug) return null
    const [rows] = await this.pool.query<Array<RowDataPacket & { next_available_at: Date | string | null }>>(
      `SELECT MIN(cooldown.until) AS next_available_at
         FROM motor_model_cooldown cooldown
        WHERE cooldown.until > NOW()
          AND EXISTS (
            SELECT 1 FROM project_model_selection selection
             WHERE selection.project_slug = ? AND selection.tipo = 'DEV' AND selection.enabled = 1
               AND selection.model COLLATE utf8mb4_unicode_ci = cooldown.model COLLATE utf8mb4_unicode_ci
          )`,
      [projectSlug],
    )
    const value = rows[0]?.next_available_at
    return value ? new Date(value).toISOString() : null
  }

  /** Evita desperdiçar entregas com um modelo cuja cota/serviço acabou de falhar. */
  async recordModelFailure(model: string, error: string): Promise<void> {
    if (!model) return
    // A coluna histórica possui varchar(100); truncar aqui evita falha do
    // próprio mecanismo de recuperação em MySQL strict mode.
    const reason = error.slice(0, 100)
    const [updated] = await this.pool.query<ResultSetHeader>(
      `UPDATE motor_model_cooldown
          SET until = DATE_ADD(NOW(), INTERVAL 10 MINUTE), reason = ?,
              occurrences = occurrences + 1, updated_at = NOW()
        WHERE model COLLATE utf8mb4_unicode_ci = ? COLLATE utf8mb4_unicode_ci
          AND until > NOW()`,
      [reason, model],
    )
    if (updated.affectedRows === 0) {
      await this.pool.query(
        `INSERT INTO motor_model_cooldown (model, reason, until, occurrences, created_at, updated_at)
         VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE), 1, NOW(), NOW())`,
        [model, reason],
      )
    }
  }

  async reserveNextSubtask(taskId: string, source: QueueMessage): Promise<ReserveNextSubtaskResult> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()

      const [taskRows] = await connection.query<TaskRow[]>(
        `SELECT t.id, t.external_id, t.projeto_id, t.tipo, t.urgente
           FROM tarefas t
          WHERE (t.external_id = ? OR CAST(t.id AS CHAR) = ?)
            AND t.paused_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM bloqueios b
               WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL
            )
          LIMIT 1 FOR UPDATE`,
        [taskId, taskId],
      )
      const task = taskRows[0]
      if (!task) {
        await connection.rollback()
        return null
      }
      const beforeStatus = await this.taskStatus(connection, task.id)

      // Camada B do invariante de conclusão: se todas as subtarefas já estão
      // finais mas a tarefa não tem terminal_status (escrita externa/bypass),
      // reconcilia a conclusão aqui — antes dos limites de capacidade, que
      // não se aplicam a uma tarefa que não precisa de worker.
      const reconciled = await this.completeIfAllSubtasksFinal(connection, task, source)
      if (reconciled) {
        await connection.commit()
        return reconciled
      }

      // Gate "urgente em voo" (task-p2-1278/2155, item 2): enquanto existir
      // tarefa urgente do MESMO projeto sem fato terminal (criada→verified),
      // nenhum claim NORMAL de desenvolvimento avança — a tarefa é retida no
      // wait queue com motivo 'urgent_in_flight'. A própria urgente é isenta
      // (isenção por dono, análoga à do deploy-lock). Retenção level-triggered:
      // a conclusão da urgente chama wakeCapacityWaiters, e o
      // OrphanCapacityQueueReconciler reavalia o motivo periodicamente — a
      // retomada nunca depende só do evento de borda. O gate não toca na cota
      // de provider (selectProviderChainPair intacta): prioridade muda ordem,
      // não capacidade.
      if (Number(task.urgente ?? 0) === 0 && await this.hasUrgentInFlight(connection, task)) {
        console.warn(JSON.stringify({ event: 'urgent_in_flight_rejected_claim', phase: 'development', taskId }))
        await this.enqueueCapacityWait(connection, task, source, 'urgent_in_flight', 0, null)
        await connection.commit()
        return { kind: 'capacity_waiting', reason: 'urgent_in_flight' }
      }

      // Serialize reservas concorrentes nos próprios registros de configuração.
      // Sem este lock, duas mensagens podem contar o mesmo número de workers e
      // ultrapassar o limite antes de ambas alterarem pending -> running.
      const [limitRows] = await connection.query<MotorLimitRow[]>(
        `SELECT chave, CAST(JSON_UNQUOTE(valor) AS UNSIGNED) AS limite, JSON_UNQUOTE(valor) AS valor_texto
           FROM motor_configuracoes
          WHERE chave IN ('deploy_drain_threshold_minutes', 'motor.max_workers', 'motor.max_workers_per_project', 'motor.deploy.drain.integrationQueue')
          ORDER BY chave
          FOR UPDATE`,
      )
      const limits = new Map(limitRows.map(row => [row.chave, Math.max(1, Number(row.limite ?? 1))]))
      const deployDrainThreshold = limitRows.find(row => row.chave === 'deploy_drain_threshold_minutes')?.limite
      const maxWorkers = limits.get('motor.max_workers') ?? 1
      const maxWorkersPerProject = limits.get('motor.max_workers_per_project') ?? 1
      const deployDrain = limits.has('deploy_drain_threshold_minutes')
        ? await evaluateDeployDrain(connection, Math.max(0, Number(deployDrainThreshold ?? 0)))
        : null
      // task-p2-1272/2121 — dreno com fila de integração no claim DEV: com a
      // flag ativa, a reserva de NOVA execução é segurada APENAS enquanto o
      // lease de swap (`global:deploy-swap`, subtarefa 4) está vivo — a única
      // janela em que o restart blue-green corta workers. `deploy_requests`
      // pendentes fora da janela não pausam mais o dispatch (regressão dos
      // pedidos 600/601 presos atrás das execuções 2094/2102). A flag vem da
      // MESMA query de limites (zero queries novas no legado — lição 2120).
      // Execuções DEV já vivas permanecem intocadas; se o restart cortar um
      // worker, ActiveExecutionSweeper/AnalysisSessionRecoveryReconciler e os
      // resumes level-triggered retomam a sessão (coberto na suíte 2119/2120).
      if (integrationQueueFlagFromConfigRows(limitRows)) {
        if (await isDeploySwapWindowActive(connection)) {
          console.warn(JSON.stringify({ event: 'deploy_swap_rejected_claim', phase: 'development', taskId }))
          await this.enqueueCapacityWait(connection, task, source, 'deploy_swap', 1, null)
          await connection.commit()
          return { kind: 'capacity_waiting', reason: 'deploy_swap' }
        }
      } else if (deployDrain?.active) {
        console.warn(JSON.stringify({ event: 'deploy_drain_rejected_claim', phase: 'development', taskId, ...deployDrain }))
        await this.enqueueCapacityWait(connection, task, source, 'deploy_drain', deployDrain.thresholdMinutes, null)
        await connection.commit()
        return { kind: 'capacity_waiting', reason: 'deploy_drain' }
      }
      // Cadeia DEV completa na ordem configurada (spec politica-capacidade-
      // provider.md): o gate não usa mais apenas o primeiro par — a seleção
      // percorre `ordem` aplicando min(global, provider) e trocando de
      // provider quando o atual está saturado. `in_cooldown` espelha o filtro
      // do `getDevelopmentModelChain` usado pelo runner, para que o provider
      // rotulado na reserva seja o do par que realmente executará.
      const [modelRows] = await connection.query<Array<RowDataPacket & { model: string; provider: string | null; in_cooldown: number | string }>>(
        `SELECT model, provider,
                EXISTS (
                  SELECT 1 FROM motor_model_cooldown cooldown
                   WHERE cooldown.model COLLATE utf8mb4_unicode_ci = selection.model COLLATE utf8mb4_unicode_ci
                     AND cooldown.until > NOW()
                ) AS in_cooldown
           FROM project_model_selection selection
          WHERE selection.project_slug = (SELECT slug FROM projetos_captados WHERE id = ?)
            AND selection.tipo = 'DEV' AND selection.enabled = 1 ORDER BY selection.ordem ASC`, [task.projeto_id],
      )
      const developmentChain: ProviderChainPair[] = modelRows.map(row => ({
        model: String(row.model ?? ''),
        provider: row.provider ?? null,
        inCooldown: Number(row.in_cooldown ?? 0) > 0,
      }))

      const [globalRows] = await connection.query<ActiveDevelopmentCountRow[]>(
        `SELECT COUNT(*) AS total
           FROM subtarefas s
           INNER JOIN tarefas active_task ON active_task.id = s.tarefa_id
          WHERE active_task.tipo = 'desenvolvimento'
            AND s.status IN ('running', 'delivered', 'verifying')`,
      )
      if (Number(globalRows[0]?.total ?? 0) >= maxWorkers) {
        await this.enqueueCapacityWait(connection, task, source, 'global_limit', maxWorkers, null)
        await connection.commit()
        return { kind: 'capacity_waiting', reason: 'global_limit' }
      }

      const [projectRows] = await connection.query<ActiveDevelopmentCountRow[]>(
        `SELECT COUNT(*) AS total
           FROM subtarefas s
           INNER JOIN tarefas active_task ON active_task.id = s.tarefa_id
          WHERE active_task.tipo = 'desenvolvimento'
            AND active_task.projeto_id = ?
            AND s.status IN ('running', 'delivered', 'verifying')`,
        [task.projeto_id],
      )
      if (Number(projectRows[0]?.total ?? 0) >= maxWorkersPerProject) {
        await this.enqueueCapacityWait(connection, task, source, 'project_limit', maxWorkersPerProject, null)
        await connection.commit()
        return { kind: 'capacity_waiting', reason: 'project_limit' }
      }
      // Política de cadeia: global→min(global,provider)→troca de provider por
      // `ordem`. Somente quando TODOS os pares acionáveis estão saturados a
      // tarefa vai a espera `provider_limit`; provider não derivável com modelo
      // habilitado presente é erro de configuração DURÁVEL (bloqueio, nunca
      // isenção do gate — regra de ouro da spec).
      const chainSelection = await selectProviderChainPair(connection, developmentChain, 'development')
      const developmentProvider = chainSelection.kind === 'selected' ? chainSelection.provider : null
      if (chainSelection.kind === 'provider_limit') {
        await this.enqueueCapacityWait(connection, task, source, 'provider_limit', chainSelection.limitValue ?? 0, chainSelection.provider)
        await connection.commit()
        return { kind: 'capacity_waiting', reason: 'provider_limit' }
      }
      if (chainSelection.kind === 'unresolved_provider') {
        console.warn(JSON.stringify({
          event: 'provider_config_unresolved', phase: 'development',
          taskId: String(task.external_id ?? task.id), models: chainSelection.models,
        }))
        await recordProviderConfigUnresolvedBlock(connection, this.realtime, {
          databaseTaskId: Number(task.id),
          taskId: String(task.external_id ?? task.id),
          phase: 'development',
          models: chainSelection.models,
          correlationId: source.correlationId ?? source.messageId,
          causationId: source.messageId,
          pool: this.pool,
          governedFailure: this.governedFailure,
        })
        await connection.commit()
        return null
      }

      // Cooldown integral da cadeia DEV é espera de capacidade recuperável:
      // havendo ao menos um modelo habilitado, mas todos em cooldown, a
      // subtarefa permanece pending e a espera é persistida com motivo e prazo
      // de nova elegibilidade — sem iniciar worktree/sessão DEV. A ausência
      // permanente (nenhum modelo habilitado/configurado) NÃO entra aqui e
      // segue terminal no SubtaskExecutionConsumer, com diagnóstico explícito.
      const [availabilityRows] = await connection.query<Array<RowDataPacket & { enabled_total: number | string; available_total: number | string }>>(
        `SELECT COUNT(*) AS enabled_total,
                COALESCE(SUM(NOT EXISTS (
                  SELECT 1 FROM motor_model_cooldown cooldown
                   WHERE cooldown.model COLLATE utf8mb4_unicode_ci = selection.model COLLATE utf8mb4_unicode_ci
                     AND cooldown.until > NOW()
                )), 0) AS available_total
           FROM project_model_selection selection
          WHERE selection.project_slug = (SELECT slug FROM projetos_captados WHERE id = ?)
            AND selection.tipo = 'DEV' AND selection.enabled = 1`,
        [task.projeto_id],
      )
      const enabledModels = Number(availabilityRows[0]?.enabled_total ?? 0)
      const availableModels = Number(availabilityRows[0]?.available_total ?? 0)
      if (enabledModels > 0 && availableModels === 0) {
        const [untilRows] = await connection.query<Array<RowDataPacket & { next_available_at: Date | string | null }>>(
          `SELECT MIN(cooldown.until) AS next_available_at
             FROM motor_model_cooldown cooldown
            WHERE cooldown.until > NOW()
              AND EXISTS (
                SELECT 1 FROM project_model_selection selection
                 WHERE selection.project_slug = (SELECT slug FROM projetos_captados WHERE id = ?)
                   AND selection.tipo = 'DEV' AND selection.enabled = 1
                   AND selection.model COLLATE utf8mb4_unicode_ci = cooldown.model COLLATE utf8mb4_unicode_ci
              )`,
          [task.projeto_id],
        )
        await this.enqueueCapacityWait(connection, task, source, 'model_cooldown', 0, null, untilRows[0]?.next_available_at ?? null)
        await connection.commit()
        return { kind: 'capacity_waiting', reason: 'model_cooldown' }
      }

      const [subtaskRows] = await connection.query<SubtaskRow[]>(
        `SELECT s.id, s.seq, s.titulo, s.scope
           FROM subtarefas s
          WHERE s.tarefa_id = ?
            AND s.status = 'pending'
            AND s.generation = (
              SELECT MAX(s2.generation)
                FROM subtarefas s2
               WHERE s2.tarefa_id = s.tarefa_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM subtarefas active
               WHERE active.tarefa_id = s.tarefa_id
                 AND active.status IN ('running', 'delivered', 'verifying')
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
              SELECT 1
                FROM subtarefas dependency
               WHERE JSON_CONTAINS(COALESCE(s.depends_on_subtask_ids, JSON_ARRAY()), CAST(dependency.id AS JSON))
                 AND dependency.status NOT IN ('verified', 'superseded')
            )
          ORDER BY s.seq ASC
          LIMIT 1 FOR UPDATE`,
        [task.id],
      )
      const subtask = subtaskRows[0]
      if (!subtask) {
        await connection.rollback()
        return null
      }

      const executionId = `exec-subtask-${task.external_id ?? task.id}-${subtask.id}-${Date.now()}`
      const executionPayload = {
        subtaskId: Number(subtask.id),
        seq: Number(subtask.seq),
        title: String(subtask.titulo ?? ''),
        scope: String(subtask.scope ?? ''),
        // Propagação do par reservado pelo claim (spec politica-capacidade-
        // provider.md): o runner deve COMEÇAR pelo par cuja cota foi contada;
        // sem reserva (defer_chain/mensagens antigas) = null = comportamento
        // histórico do runner.
        reservedModel: chainSelection.kind === 'selected' ? chainSelection.model : null,
        reservedProvider: chainSelection.kind === 'selected' ? chainSelection.provider : null,
      }
      const message = createQueueMessage({
        type: 'SUBTASK_EXECUTION_REQUESTED',
        taskId: String(task.external_id ?? task.id),
        executionId,
        correlationId: subtaskExecutionCorrelation(source, Number(subtask.id)),
        causationId: source.messageId,
        payload: executionPayload,
      }) as QueueMessage<typeof executionPayload>

      // Claim canônico pending -> running: único ponto em que a subtarefa ganha
      // uma nova execução. `tentativas = tentativas + 1` (migration 0147) é
      // cumulativo entre execuções e mora na MESMA transação do UPDATE de
      // status — o guard `status = 'pending'` + `affectedRows !== 1` garante que
      // redelivery da mesma mensagem não incrementa duas vezes.
      const [updated] = await connection.query<ResultSetHeader>(
        `UPDATE subtarefas
            SET status = 'running', provider = ?, updated_at = NOW(),
                iniciada_em = COALESCE(iniciada_em, NOW()),
                tentativas = tentativas + 1
          WHERE id = ? AND status = 'pending'`,
        [developmentProvider, subtask.id],
      )
      if (updated.affectedRows !== 1) {
        await connection.rollback()
        return null
      }

      await connection.query(
        'DELETE FROM motor_execution_wait_queue WHERE tarefa_id = ?',
        [task.id],
      )
      await this.clearCapacityWait(connection, task.id)

      await connection.query(
        `INSERT INTO motor_outbox
          (message_id, type, task_id, execution_id, payload_json, timestamp,
           correlation_id, causation_id, status, attempt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
        [
          message.messageId,
          message.type,
          message.taskId,
          message.executionId,
          JSON.stringify(message.payload),
          new Date(message.timestamp).toISOString().slice(0, 19).replace('T', ' '),
          message.correlationId ?? null,
          message.causationId ?? null,
        ],
      )

      await this.realtime.append(connection, Number(task.id), beforeStatus, {
        type: 'subtask.status.changed', subtaskId: Number(subtask.id),
        previousSubtaskStatus: 'pending', subtaskStatus: 'running',
      })
      await connection.commit()
      return { message, subtaskId: Number(subtask.id), seq: Number(subtask.seq) }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /**
   * Ausência temporária de modelo DEV durante a execução (a cadeia entrou em
   * cooldown entre a reserva e o consumo): devolve a subtarefa para pending e
   * persiste a espera de capacidade com motivo e prazo na mesma transação.
   * Não cria sessão DEV, não toca em worktree e não emite comando de execução —
   * a retomada passa pelo claim atômico (reserveNextSubtask) quando houver
   * modelo elegível. Idempotente: se a subtarefa já não está running, não muda
   * nada e retorna false.
   */
  async parkSubtaskForModelCooldown(
    context: SubtaskExecutionContext,
    source: QueueMessage,
    nextAvailableAt: string | null,
  ): Promise<boolean> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [taskRows] = await connection.query<TaskRow[]>(
        'SELECT t.id, t.external_id, t.projeto_id, t.tipo FROM tarefas t WHERE t.id = ? LIMIT 1 FOR UPDATE',
        [context.databaseTaskId],
      )
      const task = taskRows[0]
      if (!task) {
        await connection.rollback()
        return false
      }
      // Sessão DEV ativa pertence ao reconciliador de recuperação; não parkir
      // por cima de uma execução concorrente.
      const [sessionRows] = await connection.query<Array<RowDataPacket & { total: number | string }>>(
        `SELECT COUNT(*) AS total FROM motor_agent_sessions
          WHERE subtarefa_id = ? AND status = 'active' AND purpose = 'development' AND runtime_session_id IS NOT NULL`,
        [context.subtaskId],
      )
      if (Number(sessionRows[0]?.total ?? 0) > 0) {
        await connection.rollback()
        return false
      }
      const beforeStatus = await this.taskStatus(connection, Number(task.id))
      const [updated] = await connection.query<ResultSetHeader>(
        `UPDATE subtarefas
            SET status = 'pending', provider = NULL, updated_at = NOW()
          WHERE id = ? AND status = 'running'`,
        [context.subtaskId],
      )
      if (updated.affectedRows !== 1) {
        await connection.rollback()
        return false
      }
      await this.enqueueCapacityWait(connection, task, source, 'model_cooldown', 0, null, nextAvailableAt)
      await this.realtime.append(connection, Number(task.id), beforeStatus, {
        type: 'subtask.status.changed', subtaskId: context.subtaskId,
        previousSubtaskStatus: 'running', subtaskStatus: 'pending',
        after: await this.taskStatus(connection, Number(task.id)),
      })
      await connection.commit()
      return true
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /**
   * Item 2 (task-p2-1278/2155): existe tarefa URGENTE do MESMO projeto criada
   * e ainda sem fato terminal (`task_runtime_facts.terminal_status IS NULL`, i.e.
   * no intervalo criada→verified)? Urgentes pausadas ou bloqueadas não contam
   * — não podem progredir e não podem refém do projeto (mesmo filtro de saúde
   * do wakeCapacityWaiters). A tarefa consultada é excluída de si mesma
   * (isenção por dono). Sem `FOR UPDATE`: é leitura de avaliação de gate; a
   * serialização do claim vem do lock da tarefa chamadora.
   */
  private async hasUrgentInFlight(connection: PoolConnection, task: TaskRow): Promise<boolean> {
    if (task.projeto_id == null) return false
    const [rows] = await connection.query<Array<RowDataPacket & { in_flight: number | string }>>(
      `SELECT EXISTS(
         SELECT 1
           FROM tarefas u
           LEFT JOIN task_runtime_facts uf ON uf.tarefa_id = u.id
          WHERE u.projeto_id = ?
            AND u.id <> ?
            AND u.urgente = 1
            AND u.paused_at IS NULL
            AND uf.terminal_status IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM bloqueios b WHERE b.tarefa_id = u.id AND b.resolved_at IS NULL
            )
       ) AS in_flight`,
      [task.projeto_id, task.id],
    )
    return Number(rows[0]?.in_flight ?? 0) > 0
  }

  /**
   * Gate "urgente em voo" no ponto de início do desenvolvimento
   * (task-p2-1278/2155, itens 2 e 3). Chamado pelo SubtaskExecutionConsumer
   * antes de lançar worker: se existe urgente do mesmo projeto sem fato
   * terminal, a subtarefa NORMAL volta a pending e a espera
   * 'urgent_in_flight' entra no wait queue na MESMA transação (mesmo
   * mecanismo do cooldown de modelo — retomar passa pelo claim atômico
   * quando a urgente concluir). Diferença deliberada em relação ao
   * requeue-only: devolver a subtarefa a pending libera a contagem de
   * capacidade do projeto, senão a tarefa presa seguraria a vaga que a
   * própria urgente precisa (estouro de limite com zumbi = deadlock). A
   * urgente é isenta; sessão DEV ativa não é parqueada — a execução atual
   * termina (item 3). Idempotente: se a subtarefa já não está running,
   * retorna false.
   */
  async parkSubtaskForUrgentInFlight(
    context: SubtaskExecutionContext,
    source: QueueMessage,
  ): Promise<boolean> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [taskRows] = await connection.query<TaskRow[]>(
        'SELECT t.id, t.external_id, t.projeto_id, t.tipo, t.urgente FROM tarefas t WHERE t.id = ? LIMIT 1 FOR UPDATE',
        [context.databaseTaskId],
      )
      const task = taskRows[0]
      if (!task) {
        await connection.rollback()
        return false
      }
      // Isenção por dono: a própria urgente nunca se retém.
      if (Number(task.urgente ?? 0) > 0) {
        await connection.rollback()
        return false
      }
      if (!await this.hasUrgentInFlight(connection, task)) {
        await connection.rollback()
        return false
      }
      // Sessão DEV ativa pertence ao worker em andamento; o item 3 manda a
      // subtarefa atual terminar — não parque por cima de execução viva.
      const [sessionRows] = await connection.query<Array<RowDataPacket & { total: number | string }>>(
        `SELECT COUNT(*) AS total FROM motor_agent_sessions
          WHERE subtarefa_id = ? AND status = 'active' AND purpose = 'development' AND runtime_session_id IS NOT NULL`,
        [context.subtaskId],
      )
      if (Number(sessionRows[0]?.total ?? 0) > 0) {
        await connection.rollback()
        return false
      }
      const beforeStatus = await this.taskStatus(connection, Number(task.id))
      const [updated] = await connection.query<ResultSetHeader>(
        `UPDATE subtarefas
            SET status = 'pending', provider = NULL, updated_at = NOW()
          WHERE id = ? AND status = 'running'`,
        [context.subtaskId],
      )
      if (updated.affectedRows !== 1) {
        await connection.rollback()
        return false
      }
      await this.enqueueCapacityWait(connection, task, source, 'urgent_in_flight', 0, null)
      await this.realtime.append(connection, Number(task.id), beforeStatus, {
        type: 'subtask.status.changed', subtaskId: context.subtaskId,
        previousSubtaskStatus: 'running', subtaskStatus: 'pending',
        after: await this.taskStatus(connection, Number(task.id)),
      })
      await connection.commit()
      return true
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /**
   * Item 3 (task-p2-1278/2156): existe subtarefa NORMAL em voo
   * (`running`/`delivered`/`verifying` — o mesmo conjunto canônico do gate de
   * capacidade) em qualquer tarefa do MESMO projeto? É o inverso do
   * `hasUrgentInFlight`: a lane urgente escreve direto no diretório-base sob o
   * lock `urgente-<taskId>`, portanto só pode iniciar quando não houver DEV
   * normal em andamento. Tarefas pausadas ou com bloqueio aberto não contam
   * (mesma razão do gate-irmão: não progridem e não podem tomar a urgente de
   * refém); a tarefa consultada é excluída de si mesma (isenção por dono —
   * a própria urgente e irmãs suas jamais se retêm).
   */
  async hasNormalSubtaskInFlight(context: SubtaskExecutionContext): Promise<boolean> {
    if (context.projectId == null) return false
    const [rows] = await this.pool.query<Array<RowDataPacket & { in_flight: number | string }>>(
      `SELECT EXISTS(
         SELECT 1
           FROM subtarefas s
           INNER JOIN tarefas t ON t.id = s.tarefa_id
          WHERE t.projeto_id = ?
            AND t.id <> ?
            AND COALESCE(t.urgente, 0) = 0
            AND t.paused_at IS NULL
            AND s.status IN ('running','delivered','verifying')
            AND NOT EXISTS (
              SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL
            )
       ) AS in_flight`,
      [context.projectId, context.databaseTaskId],
    )
    return Number(rows[0]?.in_flight ?? 0) > 0
  }

  /**
   * Gate de capacidade pré-start de uma tentativa de escalada do runner
   * (task-p2-1240 — paridade claim/escalada, spec politica-capacidade-
   * provider.md; 6ª recorrência da classe "contar por uma porta, usar por
   * outra"). Uma única transação MySQL: reconta a sub-cadeia a partir do
   * candidato com `selectProviderChainPair` (mesma política do claim: global →
   * min(global,provider) → troca por `ordem`) e, com cota obtida, grava lease
   * + `subtarefas.provider` + auditoria ANTES do retorno — zero janela entre
   * contar e usar (o `heartbeatDevelopmentLease` passa a ser só renovação de
   * TTL nesta trajetória). O chamador (WorkerLauncher via hook injetado) só
   * abre sessão com `selected`/`defer_chain`; `provider_hold` e
   * `unresolved_hold` não lançam sessão e não consomem tentativa.
   */
  async decideEscalationCapacity(input: {
    databaseTaskId: number
    taskId: string
    subtaskId: number
    executionId: string
    projectSlug: string
    candidate: string
    subChain: readonly string[]
    countedProvider: string
    source: QueueMessage
  }): Promise<EscalationCapacityDecision> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query<Array<RowDataPacket & { model: string; provider: string | null; in_cooldown: number | string }>>(
        `SELECT selection.model, selection.provider,
                EXISTS (
                  SELECT 1 FROM motor_model_cooldown cooldown
                   WHERE cooldown.model COLLATE utf8mb4_unicode_ci = selection.model COLLATE utf8mb4_unicode_ci
                     AND cooldown.until > NOW()
                ) AS in_cooldown
           FROM project_model_selection selection
          WHERE selection.project_slug = ? AND selection.tipo = 'DEV' AND selection.enabled = 1
          ORDER BY selection.ordem ASC`,
        [input.projectSlug],
      )
      const byModel = new Map(rows.map(row => [String(row.model).trim(), row]))
      // Sub-cadeia a partir do candidato, na ordem relativa do fixed start do
      // payload (ordemChainFromReserved já aplicou o fixed start no `models`
      // do consumidor). Modelo fora da configuração (legado/removido no meio
      // da execução) fica de fora — sem pares avaliáveis o gate defer e o
      // comportamento histórico segue (paridade).
      const subChainPairs: ProviderChainPair[] = []
      for (const model of input.subChain) {
        const row = byModel.get(String(model).trim())
        if (!row) continue
        subChainPairs.push({
          model: String(row.model).trim(),
          provider: row.provider ? String(row.provider) : null,
          inCooldown: Number(row.in_cooldown ?? 0) > 0,
        })
      }
      const selection = await selectProviderChainPair(connection, subChainPairs, 'development')
      if (selection.kind === 'selected') {
        // Quem conta = quem usa: a mesma execução passa a ser contada no
        // provider efetivo ANTES do createSession — lease (motor_active_
        // executions) e subtarefa atualizados na MESMA transação da contagem.
        await connection.query(
          `UPDATE motor_active_executions
              SET model = ?, provider = ?, heartbeat_at = NOW()
            WHERE execution_id = ? AND phase = 'development'`,
          [selection.model, selection.provider, input.executionId],
        )
        await connection.query(
          `UPDATE subtarefas SET provider = ?, updated_at = NOW() WHERE id = ?`,
          [selection.provider, input.subtaskId],
        )
        await connection.commit()
        const counted = input.countedProvider.trim().toLowerCase()
        if (selection.provider.trim().toLowerCase() !== counted) {
          // Auditoria canônica (precedente analysis/ProviderModelMismatchAlert):
          // evento JSON estruturado, reservado × efetivo, sem tabela nova.
          console.warn(JSON.stringify({
            event: 'provider_model_mismatch', phase: 'development',
            taskId: input.taskId, subtaskId: input.subtaskId, executionId: input.executionId,
            reservedProvider: input.countedProvider,
            effectiveModel: selection.model, effectiveProvider: selection.provider,
          }))
        }
        return { kind: 'selected', model: selection.model, provider: selection.provider }
      }
      if (selection.kind === 'provider_limit') {
        // Sem cota na sub-cadeia: nenhuma sessão é lançada. O park (wait
        // provider_limit + liberação do lease + wake) é do consumidor, que
        // conhece a mensagem; o loop sai sem consumir tentativa adicional.
        await connection.rollback()
        return { kind: 'provider_hold', provider: selection.provider, limitValue: selection.limitValue ?? null }
      }
      if (selection.kind === 'unresolved_provider') {
        // Espelha o claim: provider não derivável é erro de configuração
        // DURÁVEL, nunca isenção. Bloqueio + subtarefa de volta a pending
        // (provider=NULL desocupa a cota antiga) + lease removido com wake, na
        // MESMA transação do bloqueio — TaskUnblockedConsumer conduz a retomada
        // quando o operador resolver.
        console.warn(JSON.stringify({
          event: 'provider_config_unresolved', phase: 'development',
          taskId: input.taskId, subtaskId: input.subtaskId, models: selection.models,
        }))
        await recordProviderConfigUnresolvedBlock(connection, this.realtime, {
          databaseTaskId: input.databaseTaskId,
          taskId: input.taskId,
          phase: 'development',
          models: selection.models,
          correlationId: input.source.correlationId ?? input.source.messageId,
          causationId: input.source.messageId,
          pool: this.pool,
          governedFailure: this.governedFailure,
        })
        await connection.query(
          `UPDATE subtarefas SET status = 'pending', provider = NULL, updated_at = NOW()
            WHERE id = ? AND status = 'running'`,
          [input.subtaskId],
        )
        await connection.query(
          `DELETE FROM motor_active_executions WHERE subtarefa_id = ? AND phase = 'development'`,
          [input.subtaskId],
        )
        await this.wakeCapacityWaiters(connection, {
          messageId: `escalation-unresolved-${input.subtaskId}-${Date.now()}`,
        })
        await connection.commit()
        return { kind: 'unresolved_hold' }
      }
      // defer_chain: nada a decidir por provider (pares em cooldown/fora da
      // config) — o candidato segue com o comportamento histórico do loop.
      await connection.rollback()
      return { kind: 'defer_chain' }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /**
   * Park por saturação de provider na escalada (task-p2-1240): precedência
   * exata de `parkSubtaskForModelCooldown` + liberação do lease com wake
   * (precedente `releaseDevelopmentLeaseAndWake`). Numa só transação: subtarefa
   * running→pending com provider=NULL, wait `provider_limit` persistido
   * (motor_execution_wait_queue + task_runtime_facts — retomada level-triggered
   * pelo OrphanCapacityQueueReconciler com damping), DELETE do lease DEV +
   * wake dos waiters e realtime `subtask.status.changed`. NÃO publica falha
   * (sem SUBTASK_EXECUTION_FAILED): a cota liberada por esta execução fica
   * imediatamente visível aos espera. Idempotente: subtarefa não-running ou
   * sessão DEV ativa com vínculo → false, nada muda.
   */
  async parkSubtaskForProviderCapacityWait(
    context: SubtaskExecutionContext,
    source: QueueMessage,
    provider: string | null,
    limitValue: number | null,
  ): Promise<boolean> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [taskRows] = await connection.query<TaskRow[]>(
        'SELECT t.id, t.external_id, t.projeto_id, t.tipo FROM tarefas t WHERE t.id = ? LIMIT 1 FOR UPDATE',
        [context.databaseTaskId],
      )
      const task = taskRows[0]
      if (!task) {
        await connection.rollback()
        return false
      }
      // Sessão DEV ativa pertence ao reconciliador de recuperação; não parkir
      // por cima de uma execução concorrente.
      const [sessionRows] = await connection.query<Array<RowDataPacket & { total: number | string }>>(
        `SELECT COUNT(*) AS total FROM motor_agent_sessions
          WHERE subtarefa_id = ? AND status = 'active' AND purpose = 'development' AND runtime_session_id IS NOT NULL`,
        [context.subtaskId],
      )
      if (Number(sessionRows[0]?.total ?? 0) > 0) {
        await connection.rollback()
        return false
      }
      const beforeStatus = await this.taskStatus(connection, Number(task.id))
      const [updated] = await connection.query<ResultSetHeader>(
        `UPDATE subtarefas
            SET status = 'pending', provider = NULL, updated_at = NOW()
          WHERE id = ? AND status = 'running'`,
        [context.subtaskId],
      )
      if (updated.affectedRows !== 1) {
        await connection.rollback()
        return false
      }
      await this.enqueueCapacityWait(connection, task, source, 'provider_limit', limitValue ?? 0, provider)
      await connection.query(
        `DELETE FROM motor_active_executions WHERE subtarefa_id = ? AND phase = 'development'`,
        [context.subtaskId],
      )
      await this.wakeCapacityWaiters(connection, {
        messageId: `provider-hold-${context.subtaskId}-${Date.now()}`,
      })
      await this.realtime.append(connection, Number(task.id), beforeStatus, {
        type: 'subtask.status.changed', subtaskId: context.subtaskId,
        previousSubtaskStatus: 'running', subtaskStatus: 'pending',
        after: await this.taskStatus(connection, Number(task.id)),
      })
      await connection.commit()
      return true
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  async getExecutionContext(taskId: string, subtaskId: number, expectedStatus = 'running'): Promise<SubtaskExecutionContext | null> {
    const [rows] = await this.pool.query<ExecutionRow[]>(
      `SELECT t.id AS database_task_id, t.projeto_id AS project_id, t.external_id, t.titulo AS task_title,
              t.descricao AS task_description, t.urgente,
              s.id AS subtask_id, s.seq,
              s.titulo AS subtask_title, s.scope, s.acceptance_criteria, s.deliverables, s.completion_kind,
              s.generation, s.provider AS subtask_provider,
              pc.slug AS project_slug, pmc.project_layout, pmc.repo_path, pmc.repo_path_host, pmc.git_remote, pmc.branch_trabalho,
              t.funcionalidade_id, fn.slug AS funcionalidade_slug,
              pmc.build_command, pmc.unit_test_command,
              COALESCE(NULLIF(a.openclaw_agent_id, ''), NULLIF(a.nome, ''), 'biblioteca-global', '') AS agent_id,
              COALESCE(NULLIF(a.openclaw_agent_id, ''), NULLIF(a.nome, ''), 'biblioteca-global', '') AS analyst_agent_id,
              s.workspace_path, s.workspace_branch, s.workspace_base_commit
         FROM tarefas t
         INNER JOIN subtarefas s ON s.tarefa_id = t.id
         LEFT JOIN projetos_captados pc ON pc.id = t.projeto_id
         LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id = t.projeto_id
         LEFT JOIN funcionalidades fn ON fn.id = t.funcionalidade_id
         LEFT JOIN agentes a ON a.id = pc.agente_id
        WHERE (t.external_id = ? OR CAST(t.id AS CHAR) = ?)
          AND s.id = ? AND s.status = ?
        LIMIT 1`,
      [taskId, taskId, subtaskId, expectedStatus],
    )
    const row = rows[0]
    if (!row) return null
    return {
      taskId: String(row.external_id ?? row.database_task_id),
      databaseTaskId: Number(row.database_task_id),
      projectId: Number(row.project_id),
      subtaskId: Number(row.subtask_id),
      seq: Number(row.seq),
      taskTitle: String(row.task_title ?? ''),
      taskDescription: String(row.task_description ?? ''),
      title: String(row.subtask_title ?? ''),
      scope: String(row.scope ?? ''),
      acceptanceCriteria: this.parseStringArray(row.acceptance_criteria),
      deliverables: this.parseStringArray(row.deliverables),
      projectSlug: String(row.project_slug ?? ''),
      repoPath: String(row.repo_path ?? ''),
      projectLayout: row.project_layout === 'standalone' ? 'standalone' : 'monorepo',
      repoPathHost: row.repo_path_host ? String(row.repo_path_host) : null,
      gitRemote: row.git_remote ? String(row.git_remote) : null,
      baseBranch: String(row.branch_trabalho ?? ''),
      funcionalidadeId: row.funcionalidade_id == null ? null : Number(row.funcionalidade_id),
      funcionalidadeSlug: row.funcionalidade_slug ? String(row.funcionalidade_slug) : null,
      buildCommand: String(row.build_command ?? ''),
      testCommand: String(row.unit_test_command ?? ''),
      agentId: String(row.agent_id ?? ''),
      workspacePath: row.workspace_path ? String(row.workspace_path) : null,
      workspaceBranch: row.workspace_branch ? String(row.workspace_branch) : null,
      workspaceBaseCommit: row.workspace_base_commit ? String(row.workspace_base_commit) : null,
      completionKind: row.completion_kind ? String(row.completion_kind) : null,
      provider: row.subtask_provider ? String(row.subtask_provider) : null,
      generation: Number(row.generation ?? 1),
      urgente: Number(row.urgente ?? 0) > 0,
      analystAgentId: row.analyst_agent_id ? String(row.analyst_agent_id) : null,
      taskNumericId: Number(row.database_task_id),
    }
  }

  /**
   * Rota canônica de recuperação (tarefa 1425 / subtarefa 2599): quando a
   * recuperação de sessão DEV é acionada com `subtarefas.workspace_*` NULL mas
   * existe vínculo durável em `tarefa_contextos_execucao`, resolve o worktree
   * por lá — linha mais recente (`ORDER BY id DESC LIMIT 1`) da fase
   * development, estado vivo ou fechado. Uso EXCLUSIVO do caminho de
   * recuperação; claim normal e verificação não chamam este método.
   */
  async getRecoveryWorkspaceFallback(
    taskId: string,
    subtaskId: number,
  ): Promise<{ sourceContextId: number; worktreePath: string | null; branchName: string | null } | null> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { context_id: number | string; worktree_path: string | null; branch_name: string | null }>>(
      `SELECT c.id AS context_id, c.worktree_path, c.branch_name
         FROM tarefa_contextos_execucao c
         INNER JOIN tarefas t ON t.id = c.tarefa_id
        WHERE (t.external_id = ? OR CAST(t.id AS CHAR) = ?)
          AND c.subtarefa_id = ?
          AND c.fase = 'development'
          AND c.estado IN ('active', 'checkpoint_requested', 'awaiting_human', 'ready_to_resume', 'closed')
          AND c.worktree_path IS NOT NULL
          AND c.branch_name IS NOT NULL
        ORDER BY c.id DESC
        LIMIT 1`,
      [taskId, taskId, subtaskId],
    )
    const row = rows[0]
    if (!row) return null
    return {
      sourceContextId: Number(row.context_id),
      worktreePath: row.worktree_path == null ? null : String(row.worktree_path),
      branchName: row.branch_name == null ? null : String(row.branch_name),
    }
  }

  /**
   * Sessão DEV considerada viva para o conflito de execução. Além da janela de
   * atividade, exige vínculo (runtime_session_id) ou lease 'development' vivo:
   * sessão órfã stale sem vínculo (dead zone do incidente 2026-11-18) deixa de
   * bloquear o consumo — o reconciliador a fecha e a reemissão prossegue.
   */
  async hasActiveDevelopmentSession(subtaskId: number): Promise<boolean> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_agent_sessions mas
        WHERE mas.subtarefa_id=? AND mas.status='active' AND mas.purpose='development'
          AND (mas.runtime_session_id IS NOT NULL OR EXISTS (
            SELECT 1 FROM motor_active_executions e
             WHERE e.subtarefa_id=mas.subtarefa_id AND e.phase='development' AND e.expires_at > NOW()
          ))`,
      [subtaskId],
    )
    return Number(rows[0]?.total ?? 0) > 0
  }

  /**
   * Lease 'development' vivo da subtarefa (motor_active_executions não expirado).
   * Usado para distinguir duplicatas de uma execução em andamento (mesmo
   * executionId, worker heartbeating) de conflitos com sessão órfã: a cópia
   * duplicada NÃO deve consumir orçamento de adiamento nem falhar a subtarefa
   * (incidente 2026-11-20 s1565/b3522: gêmeos reentregues esgotaram os 40
   * adiamentos e terminaram a subtarefa enquanto o worker 125b estava vivo).
   */
  async getLiveDevelopmentLease(subtaskId: number): Promise<{ executionId: string; heartbeatAt: Date | string | null } | null> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { execution_id: string; heartbeat_at: Date | string | null }>>(
      `SELECT execution_id, heartbeat_at FROM motor_active_executions
        WHERE subtarefa_id=? AND phase='development' AND expires_at > NOW()
        LIMIT 1`,
      [subtaskId],
    )
    const row = rows[0]
    if (!row) return null
    return { executionId: String(row.execution_id), heartbeatAt: row.heartbeat_at ?? null }
  }

  /**
   * Sessão DEV ativa e VINCULADA (runtime_session_id presente) — a mesma que o
   * DevelopmentSessionRecoveryReconciler adota após restart/swap de deploy.
   * Diferente de hasActiveDevelopmentSession (que aceita vínculo OU lease vivo):
   * aqui exige o vínculo, porque sem lease quem conduz o ciclo de vida é
   * exclusivamente o reconciliador via Console (sessão órfã sem vínculo fica de
   * fora — é a dead zone do incidente 2026-11-18, que deve seguir terminal).
   * Usado no ramo 'exhausted' de deferConflictingExecution (bloqueio 5456 /
   * subtarefa 2531, 2026-12-30): não terminalizar uma subtarefa cujo agente
   * ainda trabalha na sessão adotada.
   */
  async hasReconcilerOwnedDevelopmentSession(subtaskId: number): Promise<boolean> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_agent_sessions mas
        WHERE mas.subtarefa_id=? AND mas.status='active' AND mas.purpose='development'
          AND mas.runtime_session_id IS NOT NULL`,
      [subtaskId],
    )
    return Number(rows[0]?.total ?? 0) > 0
  }

  /**
   * Sessão 'baseline_fix' ativa da subtarefa (bloqueio 5466 / subtarefa 2605,
   * 2026-12-31). O contrato do baseline-fix é editar o worktree de integração
   * SEM commitar — quem commita é `persistBaselineCorrection`, conduzida pelo
   * DevelopmentSessionRecoveryReconciler (que já varre purpose IN
   * ('development','baseline_fix')). `hasActiveDevelopmentSession` filtra só
   * purpose='development' e por isso IGNORAVA a sessão ativa: a reentrega pós
   * -swap abria execução paralela, rodava baseline sobre a working tree suja e
   * carimbava o commit limpo como verde. Este método é dedicado (sem tocar na
   * semântica dos chamadores de hasActiveDevelopmentSession) e exige vínculo
   * runtime_session_id: sessão ativa sem vínculo é a dead zone que o
   * reconciliador fecha como órfã e nunca deve travar o fluxo para sempre.
   */
  async hasActiveBaselineFixSession(subtaskId: number): Promise<boolean> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_agent_sessions mas
        WHERE mas.subtarefa_id=? AND mas.status='active' AND mas.purpose='baseline_fix'
          AND mas.runtime_session_id IS NOT NULL`,
      [subtaskId],
    )
    return Number(rows[0]?.total ?? 0) > 0
  }

  /**
   * Adiamento durável de um SUBTASK_EXECUTION_REQUESTED descartado por
   * conflito com sessão DEV (incidente 2026-11-18: o requeue de 20:35:07 foi
   * ackado e perdido porque uma sessão órfã 'active' manteve o skip). Em vez
   * do descarte silencioso, agenda uma cópia com messageId novo (a fila não é
   * de deduplicação; re-enfileirar o mesmo id causaria hot-loop de claims).
   * A contagem de adiamentos é a cópias já emitidas com o mesmo motivo, sob
   * lock da subtarefa para serializar concorrentes; ao esgotar o limite, o
   * chamador segue o caminho terminal (bloqueio + alerta) — nunca perda.
   */
  async deferExecutionMessage(
    message: QueueMessage,
    reason: string,
    options: { delayMs: number; maxDefers: number },
  ): Promise<'deferred' | 'exhausted'> {
    const subtaskId = Number(message.payload.subtaskId)
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [lockRows] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM subtarefas WHERE id=? LIMIT 1 FOR UPDATE',
        [subtaskId],
      )
      if (!lockRows[0]) { await connection.rollback(); return 'exhausted' }
      const [rows] = await connection.query<Array<RowDataPacket & { defer_count: number | string }>>(
        `SELECT COUNT(*) AS defer_count
           FROM motor_outbox
          WHERE type = ? AND task_id = ?
            AND CAST(JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.subtaskId')) AS UNSIGNED) = ?
            AND CAST(JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.deferReason')) AS CHAR) = ?`,
        [message.type, message.taskId, subtaskId, reason],
      )
      if (Number(rows[0]?.defer_count ?? 0) >= options.maxDefers) {
        await connection.rollback()
        return 'exhausted'
      }
      const deferred = createQueueMessage({
        type: message.type,
        taskId: message.taskId,
        executionId: message.executionId,
        causationId: message.messageId,
        payload: { ...message.payload, deferReason: reason, deferredFromMessageId: message.messageId },
      })
      // A mensagem original normalmente já ocupa sua chave lógica
      // (type, task_id, correlation_id) no outbox. Usar a correlação original
      // aqui faria o adiamento falhar com ER_DUP_ENTRY; cada cópia precisa de
      // uma correlação própria, mantendo a cadeia no causation_id.
      await connection.query(
        `INSERT INTO motor_outbox
          (message_id, type, destination_queue, task_id, execution_id, payload_json, timestamp,
           correlation_id, causation_id, status, attempt, defer_count)
         VALUES (?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND), ?, ?, 'pending', 0, 1)`,
        [deferred.messageId, deferred.type, process.env.MOTOR_RABBITMQ_QUEUE || 'motor.commands',
          deferred.taskId, deferred.executionId, JSON.stringify(deferred.payload),
          Math.max(1, Math.ceil(options.delayMs / 1000)),
          deferred.messageId, deferred.causationId ?? deferred.messageId],
      )
      await connection.commit()
      return 'deferred'
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /**
   * Proteção contra recriação de sessão após DONE processado.
   * Verifica se existe uma sessão concluída com sucesso nos últimos 10 minutos.
   * Isso evita que mensagens reenfileiradas na janela entre DONE e transição
   * completa da subtarefa criem uma segunda sessão concorrente.
   */
  async hasRecentCompletedDevelopmentSession(subtaskId: number): Promise<boolean> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_agent_sessions
        WHERE subtarefa_id=?
          AND status='completed'
          AND close_reason='development_completed'
          AND closed_at >= DATE_SUB(NOW(), INTERVAL 10 MINUTE)`,
      [subtaskId],
    )
    return Number(rows[0]?.total ?? 0) > 0
  }

  async requestVerification(context: SubtaskExecutionContext, source: QueueMessage): Promise<QueueMessage> {
    return this.transitionWithMessage(context, source, 'delivered', 'verifying', 'SUBTASK_VERIFICATION_REQUESTED', {
      subtaskId: context.subtaskId, seq: context.seq,
    })
  }

  async assertDifferentialGate(context: SubtaskExecutionContext): Promise<void> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { comparison_status: string }>>(
      `SELECT comparison_status FROM test_runs
        WHERE tarefa_id = ? AND subtarefa_id = ? AND phase IN ('post_dev', 'rework')
        ORDER BY finished_at DESC, id DESC LIMIT 1`,
      [context.databaseTaskId, context.subtaskId],
    )
    if (rows[0]?.comparison_status !== 'no_regression') {
      throw new Error('Subtarefa sem gate diferencial aprovado; integração bloqueada')
    }
  }

  async completeVerification(
    context: SubtaskExecutionContext,
    source: QueueMessage,
    evidence: { commitSha: string; integrationCommitSha: string },
  ): Promise<{ verified: QueueMessage; next: QueueMessage }> {
    const connection = await this.pool.getConnection()
    let taskReachedTerminal = false
    try {
      await connection.beginTransaction()
      const beforeStatus = await this.taskStatus(connection, context.databaseTaskId)
      // Suprime a rede de segurança do trigger (camada A): esta transação é o
      // caminho canônico e já grava fatos + outbox de conclusão por conta própria.
      await connection.query('SET @motor_completing := 1')
      const [updated] = await connection.query<ResultSetHeader>(
        `UPDATE subtarefas
            SET status = 'verified', workspace_commit_sha = ?, workspace_status = 'integrated',
                finalizada_em = NOW(), updated_at = NOW()
          WHERE id = ? AND status = 'verifying'`,
        [evidence.commitSha, context.subtaskId],
      )
      if (updated.affectedRows !== 1) throw new Error(`Subtarefa ${context.subtaskId} não está em verificação`)

      const verified = createQueueMessage({
        type: 'SUBTASK_VERIFIED', taskId: context.taskId, executionId: source.executionId,
        correlationId: source.correlationId ?? source.messageId, causationId: source.messageId,
        payload: { subtaskId: context.subtaskId, seq: context.seq, ...evidence },
      })
      await this.insertOutbox(connection, verified)

      const reserved = await this.reserveNextSubtaskInTransaction(connection, context.databaseTaskId, context.taskId, verified)
      let next: QueueMessage
      if (reserved === 'held') {
        // Avanço retido por capacidade/provider: a subtarefa seguinte fica
        // pending e a espera/bloco vive na MESMA transação do verified.
        // `next` = o próprio verified (causalidade válida; nenhuma mensagem
        // de execução é publicada).
        next = verified
      } else if (reserved) {
        next = reserved.message
        await this.realtime.append(connection, context.databaseTaskId, beforeStatus, {
          type: 'subtask.status.changed', subtaskId: reserved.subtaskId,
          previousSubtaskStatus: 'pending', subtaskStatus: 'running', after: beforeStatus,
        })
      } else {
        const [pending] = await connection.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS total FROM subtarefas
            WHERE tarefa_id = ? AND status NOT IN ('verified', 'superseded')`, [context.databaseTaskId],
        )
        if (Number(pending[0]?.total ?? 0) > 0) throw new Error('Existem subtarefas não concluídas, mas nenhuma está elegível')
        await cancelUnstartedDeployRequests(connection, context.databaseTaskId, {
          blocker: 'task_completed', resolvedBy: 'motor-v3', motivo: 'Conclusão normal da tarefa; pedidos anteriores foram substituídos pelo deploy atual.',
        })
        // task-p2-1059: a transição terminal limpa os 8 flags capacity_wait_*
        // na mesma escrita (incidentes 1023/1047: ampulheta em tarefa concluída).
        await connection.query(
          `INSERT INTO task_runtime_facts
             (tarefa_id, terminal_status, terminal_at, integration_confirmed_at,
              integration_commit_sha, base_commit_sha, created_at, updated_at)
           VALUES (?, 'completed', NOW(), NOW(), ?, ?, NOW(), NOW())
           ON DUPLICATE KEY UPDATE terminal_status = 'completed', terminal_at = NOW(),
             integration_confirmed_at = NOW(), integration_commit_sha = VALUES(integration_commit_sha),
             base_commit_sha = VALUES(base_commit_sha),
             ${CAPACITY_WAIT_CLEAR_ASSIGNMENTS}, updated_at = NOW()`,
          [context.databaseTaskId, evidence.integrationCommitSha, context.workspaceBaseCommit],
        )
        taskReachedTerminal = true
        next = createQueueMessage({
          type: 'TASK_EXECUTION_COMPLETED', taskId: context.taskId, executionId: source.executionId,
          correlationId: source.correlationId ?? source.messageId, causationId: verified.messageId,
          payload: { integrationCommitSha: evidence.integrationCommitSha },
        })
        await this.insertOutbox(connection, next)
        // A conclusão da integração é o fato que libera o deploy. A intenção
        // entra no mesmo outbox/transação, sem depender de varredura temporal.
        const deployRequest = createQueueMessage({
          type: 'DEPLOY_REQUESTED', taskId: context.taskId, executionId: source.executionId,
          correlationId: source.correlationId ?? source.messageId, causationId: next.messageId,
          payload: { integrationCommitSha: evidence.integrationCommitSha },
        })
        await this.insertOutbox(connection, deployRequest)
        const [testRuns] = await connection.query<Array<RowDataPacket & { id: number; pre_existing: number | string }>>(
          `SELECT tr.id,
                  SUM(tf.classification = 'pre_existing') AS pre_existing
             FROM test_runs tr
             LEFT JOIN test_failures tf ON tf.test_run_id = tr.id
            WHERE tr.tarefa_id = ? AND tr.phase IN ('post_dev', 'rework')
            GROUP BY tr.id
            ORDER BY tr.finished_at DESC, tr.id DESC LIMIT 1`,
          [context.databaseTaskId],
        )
        const sourceRun = testRuns[0]
        if (sourceRun && Number(sourceRun.pre_existing) > 0) {
          const [recovery] = await connection.query<ResultSetHeader>(
            `INSERT INTO test_recovery_attempts
              (projeto_id, source_tarefa_id, source_test_run_id, status, attempt_count, created_at, updated_at)
             VALUES (?, ?, ?, 'pending', 0, NOW(3), NOW(3))`,
            [context.projectId, context.databaseTaskId, sourceRun.id],
          )
          const recoveryMessage = createQueueMessage({
            type: 'TEST_BASELINE_RECOVERY_REQUESTED', taskId: context.taskId, executionId: source.executionId,
            correlationId: source.correlationId ?? source.messageId, causationId: next.messageId,
            payload: { recoveryId: recovery.insertId, sourceTestRunId: sourceRun.id },
          })
          await this.insertOutbox(connection, recoveryMessage)
        }
        await this.wakeCapacityWaiters(connection, next)
        // Regressão 2026-12-07 (bloco Revisão do Analista): o wake de dependentes
        // na CONCLUSÃO (tarefa 1121) só existia no caminho sem-código; o caminho
        // de código dependia da rede pós-deploy. Com deploy por bloco
        // (aguardando_bloco), o deploy nunca sai antes do bloco fechar e o bloco
        // nunca fecha sem os dependentes — deadlock circular. A conclusão é o
        // único fato confiável: acordar dependentes AQUI, na mesma transação.
        await this.enqueueSatisfiedDependentResumes(connection, context.databaseTaskId, next)
      }
      await this.realtime.append(connection, context.databaseTaskId, beforeStatus, {
        type: 'subtask.status.changed', subtaskId: context.subtaskId,
        previousSubtaskStatus: 'verifying', subtaskStatus: 'verified',
        after: await this.taskStatus(connection, context.databaseTaskId),
      })
      await connection.commit()
      return { verified, next }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      await this.clearCompletionGuard(connection)
      connection.release()
    }
  }

  /**
   * Finalização da lane urgente (modo urgente — Fase B): leva a subtarefa
   * sintética de `running` direto a `verified` na MESMA transação do fato
   * terminal — espelhando o ramo terminal de `completeVerification`.
   *
   * Por que não reusar `completeVerification`: ela exige status `verifying`
   * e o caminho até lá dispara SUBTASK_VERIFICATION_REQUESTED, que mandaria o
   * VerificationConsumer fazer cherry-pick na integração — redundante e
   * perigoso na urgente, cuja "integração" É o próprio diretório-base (o
   * gate de qualidade + commit + push já aconteceram na lane antes desta
   * chamada; `commitSha` é o HEAD final já publicado).
   *
   * Idempotência: reentrega de subtarefa já `verified` devolve
   * `alreadyVerified: true` sem reescrever nada (crash entre push e
   * conclusão, ou ACK perdido).
   */
  async completeUrgentExecution(
    context: SubtaskExecutionContext,
    source: QueueMessage,
    evidence: { commitSha: string; responseText?: string | null },
  ): Promise<{ verified: QueueMessage; next: QueueMessage; alreadyVerified?: boolean }> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const beforeStatus = await this.taskStatus(connection, context.databaseTaskId)
      // Suprime a rede de segurança do trigger: esta transação é o caminho
      // canônico da urgente e grava fatos + outbox por conta própria
      // (mesmo contrato de `completeVerification`).
      await connection.query('SET @motor_completing := 1')
      const [updated] = await connection.query<ResultSetHeader>(
        `UPDATE subtarefas
            SET status = 'verified', resultado = ?, workspace_commit_sha = ?,
                workspace_status = 'integrated', finalizada_em = NOW(), updated_at = NOW()
          WHERE id = ? AND status = 'running'`,
        [evidence.responseText ? truncateResultadoUtf8(evidence.responseText) : null, evidence.commitSha, context.subtaskId],
      )
      if (updated.affectedRows !== 1) {
        const [current] = await connection.query<Array<RowDataPacket & { status: string }>>(
          'SELECT status FROM subtarefas WHERE id = ?', [context.subtaskId],
        )
        await connection.rollback()
        if (String(current[0]?.status ?? '') === 'verified') {
          const noop = createQueueMessage({
            type: 'SUBTASK_VERIFIED', taskId: context.taskId, executionId: source.executionId,
            correlationId: source.correlationId ?? source.messageId, causationId: source.messageId,
            payload: { subtaskId: context.subtaskId, seq: context.seq, commitSha: evidence.commitSha, duplicate: true },
          })
          return { verified: noop, next: noop, alreadyVerified: true }
        }
        throw new Error(`Subtarefa ${context.subtaskId} não está em execução (status=${String(current[0]?.status ?? 'desconhecido')})`)
      }

      const verified = createQueueMessage({
        type: 'SUBTASK_VERIFIED', taskId: context.taskId, executionId: source.executionId,
        correlationId: source.correlationId ?? source.messageId, causationId: source.messageId,
        payload: { subtaskId: context.subtaskId, seq: context.seq, commitSha: evidence.commitSha, integrationCommitSha: evidence.commitSha, urgente: true },
      })
      await this.insertOutbox(connection, verified)

      // Guarda de completude: o plano urgente é UMA subtarefa sintética; se
      // algo além dela permanece aberto (reprocessamento de analista,
      // escrita externa), a conclusão terminal está errada — aborta.
      const [pending] = await connection.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS total FROM subtarefas
          WHERE tarefa_id = ? AND status NOT IN ('verified', 'superseded')`, [context.databaseTaskId],
      )
      if (Number(pending[0]?.total ?? 0) > 0) throw new Error('Tarefa urgente possui subtarefas não concluídas; conclusão terminal abortada')

      await cancelUnstartedDeployRequests(connection, context.databaseTaskId, {
        blocker: 'task_completed', resolvedBy: 'motor-v3', motivo: 'Conclusão de tarefa urgente; pedidos anteriores foram substituídos pelo deploy de urgência.',
      })
      await connection.query(
        `INSERT INTO task_runtime_facts
           (tarefa_id, terminal_status, terminal_at, integration_confirmed_at,
            integration_commit_sha, base_commit_sha, created_at, updated_at)
         VALUES (?, 'completed', NOW(), NOW(), ?, ?, NOW(), NOW())
         ON DUPLICATE KEY UPDATE terminal_status = 'completed', terminal_at = NOW(),
           integration_confirmed_at = NOW(), integration_commit_sha = VALUES(integration_commit_sha),
           base_commit_sha = VALUES(base_commit_sha),
           ${CAPACITY_WAIT_CLEAR_ASSIGNMENTS}, updated_at = NOW()`,
        [context.databaseTaskId, evidence.commitSha, context.workspaceBaseCommit ?? null],
      )
      const next = createQueueMessage({
        type: 'TASK_EXECUTION_COMPLETED', taskId: context.taskId, executionId: source.executionId,
        correlationId: source.correlationId ?? source.messageId, causationId: verified.messageId,
        payload: { integrationCommitSha: evidence.commitSha, urgente: true },
      })
      await this.insertOutbox(connection, next)
      // O deploy de urgência entra no MESMO outbox/transação (contrato canônico):
      // o DeployConsumer compõe o batch e adquire o próprio lock — a lane urgente
      // libera o lock `urgente-*` ANTES desta chamada.
      const deployRequest = createQueueMessage({
        type: 'DEPLOY_REQUESTED', taskId: context.taskId, executionId: source.executionId,
        correlationId: source.correlationId ?? source.messageId, causationId: next.messageId,
        payload: { integrationCommitSha: evidence.commitSha, urgente: true },
      })
      await this.insertOutbox(connection, deployRequest)
      await this.wakeCapacityWaiters(connection, next)
      await this.enqueueSatisfiedDependentResumes(connection, context.databaseTaskId, next)
      await this.realtime.append(connection, context.databaseTaskId, beforeStatus, {
        type: 'subtask.status.changed', subtaskId: context.subtaskId,
        previousSubtaskStatus: 'running', subtaskStatus: 'verified',
        after: await this.taskStatus(connection, context.databaseTaskId),
      })
      await connection.commit()
      return { verified, next }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      await this.clearCompletionGuard(connection)
      connection.release()
    }
  }

  async recordWorkspace(subtaskId: number, workspacePath: string, branchName: string, baseCommit: string): Promise<void> {
    // A base registrada na primeira preparação é o marco da faixa de integração
    // (base..tip). Reuso de worktree (attempt 2+ depois de requeue) não pode
    // movê-la: o HEAD atual da branch pode ser um commit da própria entrega
    // ainda não integrado, e gravá-lo como base enxuga a faixa ao tip, que então
    // conflita modify/delete no cherry-pick da verificação (b3649, família b3633).
    await this.pool.query(
      `UPDATE subtarefas
          SET workspace_path = ?, workspace_branch = ?,
              workspace_base_commit = COALESCE(workspace_base_commit, ?),
              workspace_status = 'active', workspace_created_at = COALESCE(workspace_created_at, NOW()), updated_at = NOW()
        WHERE id = ? AND status = 'running'`,
      [workspacePath, branchName, baseCommit, subtaskId],
    )
  }

  /** Reagenda uma subtarefa running cuja sessão remota não pode ser retomada. */
  async requeueInterruptedExecution(taskId: string, subtaskId: number, previousExecutionId: string, reason: string): Promise<QueueMessage> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query<Array<RowDataPacket & { id: number; seq: number; titulo: string; scope: string | null }>>(
        `SELECT id, seq, titulo, scope FROM subtarefas WHERE id=? AND status='running' LIMIT 1 FOR UPDATE`,
        [subtaskId],
      )
      const subtask = rows[0]
      if (!subtask) throw new Error(`Subtarefa ${subtaskId} não está em execução para recuperação`)
      // Guarda de emissão única (incidente 2026-11-18): se uma reemissão desta
      // mesma subtarefa já está agendada/emitida e ainda não foi reivindicada
      // por um consumidor, não emite segunda SUBTASK_EXECUTION_REQUESTED.
      const [inFlight] = await connection.query<Array<RowDataPacket & { total: number | string }>>(
        `SELECT COUNT(*) AS total FROM motor_outbox o
          WHERE o.type = 'SUBTASK_EXECUTION_REQUESTED' AND o.task_id = ?
            AND CAST(JSON_UNQUOTE(JSON_EXTRACT(o.payload_json, '$.subtaskId')) AS UNSIGNED) = ?
            AND (
              o.status = 'pending'
              OR EXISTS (
                SELECT 1 FROM motor_message_processing_state p
                 WHERE p.message_id = o.message_id COLLATE utf8mb4_unicode_ci
                   AND p.message_type = 'SUBTASK_EXECUTION_REQUESTED'
                   AND p.status IN ('pending', 'processing')
              )
            )`,
        [taskId, subtaskId],
      )
      if (Number(inFlight[0]?.total ?? 0) > 0) {
        await connection.rollback()
        return createQueueMessage({
          type: 'SUBTASK_EXECUTION_REQUESTED', taskId,
          executionId: `dedup-${previousExecutionId}`, payload: { subtaskId, deduplicated: true },
        })
      }
      const message = createQueueMessage({
        type: 'SUBTASK_EXECUTION_REQUESTED',
        taskId,
        executionId: `recover-${previousExecutionId}-${Date.now()}`,
        payload: { subtaskId, seq: Number(subtask.seq), title: String(subtask.titulo), scope: String(subtask.scope ?? ''), recoveryReason: reason },
      })
      await this.insertOutbox(connection, message)
      await connection.query('UPDATE subtarefas SET updated_at=NOW() WHERE id=? AND status=\'running\'', [subtaskId])
      await connection.commit()
      return message
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /** Bloqueia uma sessão que repetidamente ignora o protocolo ::DONE::. */
  async blockIncompleteDevelopmentSession(taskId: string, subtaskId: number, executionId: string, reason: string): Promise<void> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query<Array<RowDataPacket & { seq: number; tarefa_id: number }>>(
        `SELECT seq, tarefa_id FROM subtarefas WHERE id=? AND status='running' LIMIT 1 FOR UPDATE`, [subtaskId],
      )
      if (!rows[0]) { await connection.rollback(); return }
      const databaseTaskId = Number(rows[0].tarefa_id)
      // task-p2-1359/2395 (a): o diff realtime é medido do estado derivado
      // ANTES das escritas — append na mesma transação do bloqueio, sem
      // depender de nenhum append irmão.
      const beforeStatus = await this.taskStatus(connection, databaseTaskId)
      const message = createQueueMessage({
        type: 'SUBTASK_EXECUTION_BLOCKED', taskId, executionId,
        payload: { subtaskId, seq: Number(rows[0].seq), reason, phase: 'development_completion_protocol' },
      })
      const [updated] = await connection.query<ResultSetHeader>(
        `UPDATE subtarefas SET status='blocked', resultado=?, updated_at=NOW() WHERE id=? AND status='running'`,
        [truncateResultadoUtf8(reason), subtaskId],
      )
      if (updated.affectedRows === 1) {
        await this.persistBlockerAndNotifyMonitor(connection, {
          databaseTaskId,
          subtaskId,
          blockReason: 'development_completion_protocol_exhausted',
          blockCommand: 'SUBTASK_EXECUTION_BLOCKED',
          blockExcerpt: JSON.stringify({
            phase: 'development_completion_protocol',
            executionId,
            subtaskId,
            error: reason.slice(0, 4_000),
          }),
          taskId,
          executionId,
          alertCause: reason,
        })
        await this.insertOutbox(connection, message)
        await this.realtime.append(connection, databaseTaskId, beforeStatus)
      }
      await connection.commit()
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /**
   * Reabre somente falhas legadas causadas pelo timeout local enquanto a sessão
   * remota sobreviveu. A mensagem de falha pendente é preservada como registro,
   * mas terminalizada para nunca sobrescrever a recuperação posterior.
   */
  async reopenTimedOutExecutionForRecovery(taskId: string, subtaskId: number): Promise<boolean> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query<Array<RowDataPacket & { status: string; resultado: string | null }>>(
        `SELECT status, resultado FROM subtarefas WHERE id=? LIMIT 1 FOR UPDATE`, [subtaskId],
      )
      const subtask = rows[0]
      if (!subtask || subtask.status !== 'failed' || !/Timeout global do worker/i.test(String(subtask.resultado ?? ''))) {
        await connection.rollback()
        return false
      }
      const [sessions] = await connection.query<Array<RowDataPacket & { total: number | string }>>(
        `SELECT COUNT(*) AS total FROM motor_agent_sessions
          WHERE subtarefa_id=? AND status='active' AND runtime_session_id IS NOT NULL`, [subtaskId],
      )
      if (Number(sessions[0]?.total ?? 0) === 0) {
        await connection.rollback()
        return false
      }
      await connection.query(
        `UPDATE motor_outbox
            SET status='published', published_at=COALESCE(published_at,NOW()),
                last_error='SUPPRESSED: superseded by surviving development session recovery'
          WHERE task_id=? AND type='SUBTASK_EXECUTION_FAILED' AND status='pending'
            AND CAST(JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.subtaskId')) AS UNSIGNED)=?`,
        [taskId, subtaskId],
      )
      const [updated] = await connection.query<ResultSetHeader>(
        `UPDATE subtarefas SET status='running', resultado=NULL, updated_at=NOW()
          WHERE id=? AND status='failed'`, [subtaskId],
      )
      await connection.commit()
      return updated.affectedRows === 1
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /** Reassume uma subtarefa pending que ainda possui sessão DEV ativa. */
  async claimPendingExecutionForRecovery(subtaskId: number): Promise<boolean> {
    const [updated] = await this.pool.query<ResultSetHeader>(
      `UPDATE subtarefas s
          SET s.status='running', s.updated_at=NOW()
        WHERE s.id=? AND s.status='pending'
          AND EXISTS (
            SELECT 1 FROM motor_agent_sessions mas
             WHERE mas.subtarefa_id=s.id
               AND mas.status='active'
               AND mas.runtime_session_id IS NOT NULL
          )`,
      [subtaskId],
    )
    return updated.affectedRows === 1
  }

  /**
   * Persiste melhor esforço a assinatura de falha (ex.: parede de orçamento ou
   * `run_interrupted_with_partial_output`) em `motor_agent_sessions` para os
   * ramos de continuação/handoff do WorkerLauncher (paridade DEV com
   * BaselinePreflightRecovery).
   */
  async persistSessionFailureSignature(sessionKey: string, signature: string): Promise<void> {
    if (!sessionKey) return
    const bounded = truncateIdUtf8(signature, 40)
    if (!bounded) return
    await this.pool.query(
      `UPDATE motor_agent_sessions
          SET last_failure_signature=?, last_activity_at=NOW()
        WHERE session_key=? AND status='active'`,
      [bounded, sessionKey],
    )
  }

  async closeDevelopmentSession(
    subtaskId: number,
    runtimeSessionId: string | undefined,
    sessionKey: string | undefined,
    success: boolean,
    metrics?: { toolResultCharsTotal?: number | null; estimatedPromptTokensMax?: number | null } | null,
  ): Promise<void> {
    if (!runtimeSessionId && !sessionKey) return
    await this.pool.query(
      `UPDATE motor_agent_sessions
          SET status=?, close_reason=?, closed_at=NOW(), last_activity_at=NOW(),
              tool_result_chars_total=COALESCE(?, tool_result_chars_total),
              estimated_prompt_tokens_max=COALESCE(?, estimated_prompt_tokens_max)
        WHERE subtarefa_id=? AND status='active'
          AND (runtime_session_id=? OR (? IS NOT NULL AND session_key=?))`,
      [
        success ? 'completed' : 'failed',
        success ? 'development_completed' : 'development_failed',
        metrics?.toolResultCharsTotal ?? null,
        metrics?.estimatedPromptTokensMax ?? null,
        subtaskId,
        runtimeSessionId ?? null,
        sessionKey ?? null,
        sessionKey ?? null,
      ],
    )
    await this.pool.query(
      `DELETE FROM motor_active_executions
        WHERE subtarefa_id=? AND phase='development'`,
      [subtaskId],
    )
    if (!sessionKey) return
    await this.pool.query(
      `UPDATE tarefa_contextos_execucao
          SET estado='closed', closed_at=NOW(), updated_at=NOW()
        WHERE subtarefa_id=? AND sessao_chave=? AND estado!='closed'`,
      [subtaskId, sessionKey],
    )
  }

  /**
   * Guardrail anti-releitura (task-p2-1151): processa um run DEV abortado pelo
   * ReadLoopGuard (`re_read_loop` / `tool_loop`). Não é falha de modelo — quem
   * chama NÃO passa por recordModelFailure/cooldown.
   *
   * Transação única:
   * 1. fecha a sessão ativa com close_reason=motivo e persiste as métricas;
   * 2. incrementa o contador de incidentes por (subtarefa, motivo, alvo);
   * 3. até `maxRequeues` consecutivos por alvo → devolve a subtarefa à fila
   *    (TASK_READY_FOR_PROGRAMMING sem consumir tentativa, mesma política do
   *    protocolo de continuação); além do teto → bloqueia com diagnóstico para
   *    intervenção humana (bloqueio + alerta ao monitor).
   *
   * Idempotência: redelivery só age enquanto a subtarefa está 'running'.
   * A contagem de incidentes é zerada na conclusão bem-sucedida da subtarefa
   * (clearReadLoopIncidents) — por isso ela representa requeues CONSECUTIVOS.
   */
  async handleLoopAbortedExecution(
    execution: SubtaskExecutionContext,
    source: QueueMessage,
    abort: { reason: string; count: number; path?: string; toolName?: string; fingerprint?: string; message: string },
    metrics: { toolResultCharsTotal?: number | null; estimatedPromptTokensMax?: number | null } | null,
    maxRequeues = Number(process.env.MOTOR_READ_LOOP_MAX_REQUEUES ?? 2),
  ): Promise<{ action: 'requeued' | 'blocked' | 'skipped'; nextMessage: QueueMessage; requeueCount: number }> {
    const subtaskId = execution.subtaskId
    const alvo = String(abort.path ?? abort.fingerprint ?? abort.toolName ?? 'desconhecido').slice(0, 300)
    const diagnostico = abort.reason === 're_read_loop'
      ? `Guardrail anti-releitura: ${abort.count}ª leitura do mesmo arquivo '${alvo}' neste run — abortado (reason=re_read_loop). Use rg -n para localizar o trecho e read com offset/limit; nunca reler o arquivo inteiro.`
      : `Guardrail anti-loop: ${abort.count} chamadas idênticas consecutivas de '${abort.toolName ?? alvo}' neste run — abortado (reason=tool_loop). Altere a abordagem em vez de repetir o mesmo comando.`
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query<Array<RowDataPacket & { id: number; seq: number; status: string }>>(
        `SELECT id, seq, status FROM subtarefas WHERE id=? LIMIT 1 FOR UPDATE`, [subtaskId],
      )
      const subtask = rows[0]
      if (!subtask || subtask.status !== 'running') {
        await connection.rollback()
        return {
          action: 'skipped',
          requeueCount: 0,
          nextMessage: createQueueMessage({
            type: 'SUBTASK_EXECUTION_LOOP_SKIPPED', taskId: execution.taskId,
            executionId: `loop-skipped-${subtaskId}-${Date.now()}`, payload: { subtaskId, motivo: abort.reason },
          }),
        }
      }
      await connection.query(
        `UPDATE motor_agent_sessions
            SET status='failed', close_reason=?, closed_at=NOW(), last_activity_at=NOW(),
                tool_result_chars_total=COALESCE(?, tool_result_chars_total),
                estimated_prompt_tokens_max=COALESCE(?, estimated_prompt_tokens_max)
          WHERE subtarefa_id=? AND status='active'`,
        [abort.reason, metrics?.toolResultCharsTotal ?? null, metrics?.estimatedPromptTokensMax ?? null, subtaskId],
      )
      await connection.query(
        `DELETE FROM motor_active_executions WHERE subtarefa_id=? AND phase='development'`, [subtaskId],
      )
      await connection.query(
        `UPDATE tarefa_contextos_execucao SET estado='closed', closed_at=NOW(), updated_at=NOW()
          WHERE subtarefa_id=? AND fase='development' AND estado!='closed'`, [subtaskId],
      )
      await connection.query(
        `INSERT INTO motor_read_loop_incidents
            (subtarefa_id, motivo, alvo, requeue_count, ultima_contagem, atualizado_em)
          VALUES (?, ?, ?, 1, ?, NOW())
          ON DUPLICATE KEY UPDATE requeue_count = requeue_count + 1, ultima_contagem = VALUES(ultima_contagem), atualizado_em = NOW()`,
        [subtaskId, abort.reason, alvo, abort.count],
      )
      const [counterRows] = await connection.query<Array<RowDataPacket & { requeue_count: number | string }>>(
        `SELECT requeue_count FROM motor_read_loop_incidents WHERE subtarefa_id=? AND motivo=? AND alvo=? LIMIT 1`,
        [subtaskId, abort.reason, alvo],
      )
      const requeueCount = Number(counterRows[0]?.requeue_count ?? 1)
      const seq = Number(subtask.seq)
      if (requeueCount <= maxRequeues) {
        await connection.query(
          `UPDATE subtarefas SET status='pending', resultado=?, updated_at=NOW() WHERE id=? AND status='running'`,
          [truncateResultadoUtf8(`[read-loop-guard] ${diagnostico} Requeue ${requeueCount}/${maxRequeues}.`), subtaskId],
        )
        // Sem correlationId herdada (regra de raiz própria — incidente 1070):
        // rastreabilidade fica em causationId; a próxima SUBTASK_EXECUTION_REQUESTED
        // compõe raiz nova a partir desta mensagem.
        const message = createQueueMessage({
          type: 'TASK_READY_FOR_PROGRAMMING',
          taskId: execution.taskId,
          executionId: `exec-loop-requeue-${subtaskId}-${Date.now()}`,
          causationId: source.messageId,
          payload: {
            reason: `${abort.reason}_requeued`, subtaskId, seq, alvo, contagem: abort.count,
            requeueCount, maxRequeues, diagnostico,
          },
        })
        await this.insertOutbox(connection, message)
        await connection.commit()
        return { action: 'requeued', nextMessage: message, requeueCount }
      }
      const blockReason = abort.reason === 'tool_loop' ? 'tool_loop_exhausted' : 'read_loop_exhausted'
      // task-p2-1359/2395 (a): mesmo padrão de `blockExecution` — antes
      // capturado antes das escritas do bloqueio, append antes do commit.
      const beforeStatus = await this.taskStatus(connection, execution.databaseTaskId)
      await connection.query(
        `UPDATE subtarefas SET status='blocked', resultado=?, updated_at=NOW() WHERE id=? AND status='running'`,
        [truncateResultadoUtf8(`[read-loop-guard] ${diagnostico} Teto de ${maxRequeues} requeues consecutivos atingido — intervenção humana necessária.`), subtaskId],
      )
      const message = createQueueMessage({
        type: 'SUBTASK_EXECUTION_BLOCKED',
        taskId: execution.taskId,
        executionId: `${source.executionId}-loop-block`,
        causationId: source.messageId,
        payload: { subtaskId, seq, reason: diagnostico, phase: 'development_read_loop_guard' },
      })
      await this.insertOutbox(connection, message)
      await this.persistBlockerAndNotifyMonitor(connection, {
        databaseTaskId: execution.databaseTaskId,
        subtaskId,
        blockReason,
        blockCommand: 'SUBTASK_EXECUTION_BLOCKED',
        blockExcerpt: JSON.stringify({
          messageType: source.type,
          executionId: source.executionId,
          subtaskId,
          motivo: abort.reason,
          alvo,
          contagem: abort.count,
          requeueCount,
          maxRequeues,
          toolResultCharsTotal: metrics?.toolResultCharsTotal ?? null,
          estimatedPromptTokensMax: metrics?.estimatedPromptTokensMax ?? null,
          diagnostico,
        }).slice(0, 4_000),
        taskId: execution.taskId,
        executionId: source.executionId,
        executionIdSuffix: 'read-loop-exhausted',
        causationId: source.messageId,
        alertCause: diagnostico,
      })
      await this.realtime.append(connection, execution.databaseTaskId, beforeStatus)
      await connection.commit()
      return { action: 'blocked', nextMessage: message, requeueCount }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /**
   * Conclusão bem-sucedida zera os incidentes consecutivos do guardrail
   * (regra "consecutivo": um ciclo saudável não herda contagem antiga).
   */
  async clearReadLoopIncidents(subtaskId: number): Promise<void> {
    await this.pool.query(`DELETE FROM motor_read_loop_incidents WHERE subtarefa_id=?`, [subtaskId])
  }

  async registerDevelopmentLease(input: {
    executionId: string
    taskDatabaseId: number
    subtaskId: number
    ttlMs: number
    /** Modelo conhecido da sessão no registro (task-p2-1116); NULL = desconhecido. */
    model?: string | null
    /** Provider efetivo do par da cadeia; NULL deriva do subtask/model (regra de ouro). */
    provider?: string | null
  }): Promise<void> {
    const ttlSeconds = Math.max(1, Math.ceil(input.ttlMs / 1000))
    // O lease DEV sempre que possível carrega o provider do par escolhido pelo
    // claim (verdade da reserva), não apenas o prefixo do modelo da sessão —
    // modelos sem prefixo (ex.: `qwen4-35b-a3b` no vllm) só têm provider na
    // coluna `subtarefas.provider` (spec politica-capacidade-provider.md).
    // Varredura do Bug B (tarefa fix-analyst-reserva-pre-claim, subtarefa 2):
    // precedência input.provider → subtarefas.provider → prefixo já atende o
    // modelo de nome puro; `providerFromModel` fica só como último recurso.
    const provider = input.provider ?? await this.subtaskProvider(input.subtaskId) ?? providerFromModel(input.model ?? null)
    await this.pool.query(
      `INSERT INTO motor_active_executions
        (execution_id, tarefa_id, subtarefa_id, phase, model, provider, started_at, heartbeat_at, expires_at)
       VALUES (?, ?, ?, 'development', ?, ?, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL ? SECOND))
       ON DUPLICATE KEY UPDATE heartbeat_at=NOW(), expires_at=VALUES(expires_at), phase='development',
         model=COALESCE(VALUES(model), model), provider=COALESCE(VALUES(provider), provider)`,
      [input.executionId, input.taskDatabaseId, input.subtaskId, input.model ?? null, provider ?? null, ttlSeconds],
    )
  }

  /** Provider gravado pelo claim na subtarefa (NULL quando a cadeia não resolveu). */
  private async subtaskProvider(subtaskId: number): Promise<string | null> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { provider: string | null }>>(
        'SELECT provider FROM subtarefas WHERE id = ? LIMIT 1', [subtaskId],
      )
      return String(rows[0]?.provider ?? '').trim() || null
    } catch {
      return null
    }
  }

  async heartbeatDevelopmentLease(
    executionId: string, ttlMs: number, model?: string | null, provider?: string | null,
  ): Promise<void> {
    const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000))
    // Fallback do runner pode trocar de modelo no meio do attempt: quando o
    // modelo novo tem prefixo `org/model`, o provider efetivo acompanha; sem
    // prefixo, COALESCE preserva o provider registrado no lease (Bug B — idem:
    // o par do payload prevalece; prefixo é último recurso).
    const effectiveProvider = provider ?? providerFromModel(model ?? null)
    await this.pool.query(
      `UPDATE motor_active_executions
          SET heartbeat_at=NOW(), expires_at=DATE_ADD(NOW(), INTERVAL ? SECOND),
              model=COALESCE(?, model), provider=COALESCE(?, provider)
        WHERE execution_id=? AND phase='development'`,
      [ttlSeconds, model ?? null, effectiveProvider ?? null, executionId],
    )
  }

  async releaseDevelopmentLease(executionId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM motor_active_executions WHERE execution_id=? AND phase='development'`,
      [executionId],
    )
  }

  async finishExecution(
    context: SubtaskExecutionContext,
    source: QueueMessage,
    result: {
      success: boolean
      response?: string
      error?: string
      attempts: number
      wrongCheckoutDiagnostic?: unknown
      /**
       * Sumário do loop de revisão do analista (WorkerResult.review, T7).
       * Presente no caminho de esgotamento do orçamento de revisão
       * (task-p2-1236): `blockReason = review_attempts_exhausted`, rodadas e
       * veredito — consumido por persistTerminalFailureBlocker.
       */
      review?: { verdict?: string; rounds?: number; rejections?: number; reviewMaxAttempts?: number; blockReason?: string }
    },
  ): Promise<QueueMessage> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const beforeStatus = await this.taskStatus(connection, context.databaseTaskId)
      const nextType = result.success ? 'SUBTASK_EXECUTION_COMPLETED' : 'SUBTASK_EXECUTION_FAILED'
      const nextStatus = result.success ? 'delivered' : 'failed'
      const payload = {
        subtaskId: context.subtaskId,
        seq: context.seq,
        success: result.success,
        attempts: result.attempts,
        response: result.response ?? '',
        error: result.error ?? '',
        ...(result.wrongCheckoutDiagnostic ? { wrongCheckoutDiagnostic: result.wrongCheckoutDiagnostic } : {}),
      }
      const message = createQueueMessage({
        type: nextType,
        taskId: context.taskId,
        executionId: source.executionId,
        correlationId: source.correlationId ?? source.messageId,
        causationId: source.messageId,
        payload,
      })
      const [updated] = await connection.query<ResultSetHeader>(
        `UPDATE subtarefas SET status = ?, resultado = ?, updated_at = NOW()
          WHERE id = ? AND status = 'running'`,
        [nextStatus, truncateResultadoUtf8(result.response ?? result.error), context.subtaskId],
      )
      if (updated.affectedRows !== 1) throw new Error(`Subtarefa ${context.subtaskId} não está em execução`)
      await connection.query(
        `INSERT INTO motor_outbox
          (message_id, type, task_id, execution_id, payload_json, timestamp,
           correlation_id, causation_id, status, attempt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
        [message.messageId, message.type, message.taskId, message.executionId,
          JSON.stringify(message.payload), new Date(message.timestamp).toISOString().slice(0, 19).replace('T', ' '),
          message.correlationId ?? null, message.causationId ?? null],
      )
      // QUALQUER falha terminal (preparação, falta de modelos DEV, falha
      // comum do worker, esgotamento) persiste bloqueio + alerta ao operador
      // na mesma transação da marcação 'failed' (tarefa 1043).
      if (!result.success) {
        await this.persistTerminalFailureBlocker(connection, context, source, result)
      }
      if (!result.success) await this.wakeCapacityWaiters(connection, message)
      await this.realtime.append(connection, context.databaseTaskId, beforeStatus, {
        type: 'subtask.status.changed', subtaskId: context.subtaskId,
        previousSubtaskStatus: 'running', subtaskStatus: nextStatus,
        after: await this.taskStatus(connection, context.databaseTaskId),
      })
      await connection.commit()
      return message
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /**
   * A falha terminal do DEV não pode deixar a tarefa sem próximo trabalho e
   * sem estado observável. O catálogo governado pode ter criado uma corretiva
   * antes de chegarmos aqui; nesse caso ela tem precedência. Sem corretiva,
   * persistimos o bloqueio, o alerta deduplicado no chat da tarefa e o
   * TASK_BLOCKED na mesma transação da falha — para QUALQUER erro terminal
   * (preparação de worktree/ambiente, falta de modelos DEV, falha comum do
   * worker ou esgotamento de tentativas), não apenas o esgotamento.
   * Incidente task-p2-1043: falha da subtarefa 1403 deixou 1404/1405
   * pendentes sem bloqueio nem notificação.
   */
  private async persistTerminalFailureBlocker(
    connection: PoolConnection,
    context: SubtaskExecutionContext,
    source: QueueMessage,
    result: { error?: string; attempts: number; review?: { verdict?: string; rounds?: number; rejections?: number; reviewMaxAttempts?: number; blockReason?: string } },
  ): Promise<void> {
    const [correctiveRows] = await connection.query<Array<RowDataPacket & { id: number }>>(
      `SELECT id FROM subtarefas
        WHERE tarefa_id = ? AND correction_for_subtask_id = ?
          AND status IN ('pending', 'running', 'delivered', 'verifying')
        LIMIT 1 FOR UPDATE`,
      [context.databaseTaskId, context.subtaskId],
    )
    if (correctiveRows.length > 0) return

    // task-p2-1236 — o esgotamento do orçamento DEDICADO de rodadas de revisão
    // do analista tem motivo durável próprio, distinto de 'worker_exhausted' e
    // de 'subtask_terminal_failure'. O reconhecimento é pela constante estável
    // `REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON` (prefixo do erro canônico do
    // WorkerLauncher e/ou `review.blockReason`), SEMPRE verificado antes da
    // regex genérica de tentativas do programador — os dois padrões são
    // mutuamente exclusivos (a regex é ancorada em "Esgotado número máximo" e
    // a mensagem de revisão é ancorada na constante), então não há colisão nem
    // captura do motivo novo pelo genérico. Bloqueio único: a guarda de
    // corretiva acima e o NOT EXISTS por (tarefa, subtarefa, motivo) de
    // persistBlockerAndNotifyMonitor permanecem intocados.
    const reviewExhausted = this.isReviewAttemptsExhaustedFailure(result)
    const exhausted = !reviewExhausted && this.isExhaustedWorkerFailure(result.error)
    const blockReason = reviewExhausted
      ? REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON
      : exhausted ? 'worker_exhausted' : 'subtask_terminal_failure'
    const reason = result.error
      ?? (reviewExhausted
        ? 'Esgotado o orçamento de rodadas de revisão do analista com veredito reprovado pendente'
        : exhausted
          ? 'Esgotado número máximo de tentativas do programador'
          : 'Falha terminal do programador sem erro registrado')
    const excerpt = JSON.stringify({
      messageType: source.type,
      executionId: source.executionId,
      subtaskId: context.subtaskId,
      attempts: result.attempts,
      // Total ACUMULADO de execuções da subtarefa (migration 0147) — `attempts`
      // acima é só desta execução. Lido na mesma transação do bloqueio para o
      // operador ver o total no chat/Mapa de agentes.
      tentativas: await this.readTentativas(connection, context.subtaskId),
      error: reason.slice(0, 4_000),
      // Veredito pendente estruturado (rodadas/reprovações/teto/modelo do
      // revisor) para leitura do bloqueio no Mapa de agentes.
      ...(reviewExhausted && result.review ? { review: result.review } : {}),
      recommendedAction: recommendedActionForBlockReason(blockReason),
    })
    await this.persistBlockerAndNotifyMonitor(connection, {
      databaseTaskId: context.databaseTaskId,
      subtaskId: context.subtaskId,
      blockReason,
      blockCommand: 'SUBTASK_EXECUTION_FAILED',
      blockExcerpt: excerpt,
      taskId: context.taskId,
      executionId: source.executionId,
      executionIdSuffix: reviewExhausted
        ? 'review-attempts-exhausted-block'
        : exhausted ? 'worker-exhausted-block' : 'terminal-block',
      correlationId: source.correlationId ?? source.messageId,
      causationId: source.messageId,
      alertCause: reason,
    })
  }

  /**
   * Lê o contador cumulativo `subtarefas.tentativas` (migration 0147) dentro
   * da transação corrente. Tolerante a mock/linha ausente (retorna 0) para não
   * derrubar o caminho de bloqueio por causa de uma leitura de diagnóstico.
   */
  private async readTentativas(connection: PoolConnection, subtaskId: number): Promise<number> {
    const [rows] = await connection.query<Array<RowDataPacket & { tentativas: number | string | null }>>(
      `SELECT tentativas FROM subtarefas WHERE id = ? LIMIT 1`,
      [subtaskId],
    )
    if (!Array.isArray(rows)) return 0
    return Number(rows[0]?.tentativas ?? 0) || 0
  }

  /**
   * Reconhecimento do motivo durável de esgotamento do orçamento de revisão
   * (task-p2-1236, subtarefa 3): constante estável — `review.blockReason` ou
   * prefixo do erro canônico do WorkerLauncher — e nunca regex genérica de
   * esgotamento. Paralelo ao padrão de `PROVIDER_CONFIG_UNRESOLVED_BLOCK_REASON`
   * (quem cria e quem consome compartilham a mesma constante).
   */
  private isReviewAttemptsExhaustedFailure(result: {
    error?: string
    review?: { blockReason?: string }
  }): boolean {
    if (result.review?.blockReason === REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON) return true
    return (result.error ?? '').trimStart().toLowerCase().startsWith(REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON)
  }

  /**
   * Helper transacional genérico: insere linha em `bloqueios` com guarda de
   * idempotência (NOT EXISTS de bloqueio ativo da mesma tarefa/subtarefa/motivo)
   * e publica TASK_BLOCKED em motor.monitor na mesma transação.
   *
   * Retornar `true` quando o bloqueio foi criado; `false` quando já existia
   * (redelivery seguro — nenhum TASK_BLOCKED duplicado é publicado).
   *
   * Padrão extraído de persistExhaustedWorkerBlocker (incidente 939/1273).
   */
  private async persistBlockerAndNotifyMonitor(
    connection: PoolConnection,
    params: {
      databaseTaskId: number
      subtaskId: number
      blockReason: string
      blockCommand: string
      blockExcerpt: string
      taskId: string
      executionId: string
      /** Sufixo do executionId do TASK_BLOCKED (default: `block-<blockReason>`). */
      executionIdSuffix?: string
      correlationId?: string | null
      causationId?: string | null
      /** Causa legível para o alerta ao operador no chat da tarefa. */
      alertCause?: string
    },
  ): Promise<boolean> {
    const [inserted] = await connection.query<ResultSetHeader>(
      `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
       SELECT ?, ?, ?, ?, ?, NOW()
        WHERE NOT EXISTS (
          SELECT 1 FROM bloqueios
           WHERE tarefa_id = ? AND subtarefa_id = ?
             AND block_reason = ? AND resolved_at IS NULL
        )`,
      [
        params.databaseTaskId, params.subtaskId, params.blockReason,
        params.blockCommand, params.blockExcerpt,
        params.databaseTaskId, params.subtaskId, params.blockReason,
      ],
    )
    if (inserted.affectedRows === 0) return false

    const [blockRows] = await connection.query<Array<RowDataPacket & { id: number }>>(
      `SELECT id FROM bloqueios
        WHERE tarefa_id = ? AND subtarefa_id = ?
          AND block_reason = ? AND resolved_at IS NULL
        ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [params.databaseTaskId, params.subtaskId, params.blockReason],
    )
    const blockId = Number(blockRows[0]?.id)
    const blocked = createTaskBlockedMessage({
      taskId: params.taskId,
      executionId: `${params.executionId}-${params.executionIdSuffix ?? `block-${params.blockReason}`}`,
      correlationId: params.correlationId ?? undefined,
      causationId: params.causationId ?? undefined,
      payload: {
        blockReason: params.blockReason,
        blockCommand: params.blockCommand,
        blockExcerpt: params.blockExcerpt.slice(0, 500),
        subtaskId: params.subtaskId,
        databaseTaskId: params.databaseTaskId,
        blockId,
      },
    })
    await insertOutboxMessage(connection, blocked, 'motor.monitor')

    // Alerta ao operador no chat da tarefa, na mesma transação do bloqueio e
    // idempotente pelo marcador do blockId (redelivery não duplica).
    const alert = await insertBlockerChatAlert(connection, {
      databaseTaskId: params.databaseTaskId,
      blockId,
      taskId: params.taskId,
      subtaskId: params.subtaskId,
      blockReason: params.blockReason,
      cause: params.alertCause ?? params.blockExcerpt,
      evidence: params.blockExcerpt,
    })
    if (alert) {
      await this.realtime.appendChatMessage(connection, params.databaseTaskId, {
        id: alert.id, role: 'assistant', texto: alert.texto,
      })
    }
    return true
  }

  private isExhaustedWorkerFailure(error: string | undefined): boolean {
    return /^Esgotado n(?:ú|u)mero m[aá]ximo de tentativas\b/i.test(error ?? '')
  }

  async blockExecution(
    context: SubtaskExecutionContext,
    source: QueueMessage,
    reason: string,
    // Bloqueio 5489 / subtarefa 2760: aditivo — callers históricos (preflight
    // de baseline) mantêm exatamente os mesmos valores; o gate ambiental
    // persiste reasonCode/phase próprios para distinguir a recomendação.
    options?: { blockReason?: string; phase?: string },
  ): Promise<QueueMessage> {
    const blockReason = options?.blockReason ?? 'baseline_preflight_failed'
    const phase = options?.phase ?? 'baseline_preflight'
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const beforeStatus = await this.taskStatus(connection, context.databaseTaskId)
      const message = createQueueMessage({
        type: 'SUBTASK_EXECUTION_BLOCKED',
        taskId: context.taskId,
        executionId: source.executionId,
        correlationId: source.correlationId ?? source.messageId,
        causationId: source.messageId,
        payload: { subtaskId: context.subtaskId, seq: context.seq, reason, phase },
      })
      const [updated] = await connection.query<ResultSetHeader>(
        `UPDATE subtarefas SET status='blocked', resultado=?, updated_at=NOW()
          WHERE id=? AND status='running'`,
        [truncateResultadoUtf8(reason), context.subtaskId],
      )
      if (updated.affectedRows !== 1) throw new Error(`Subtarefa ${context.subtaskId} não está em execução`)
      await this.persistBlockerAndNotifyMonitor(connection, {
        databaseTaskId: context.databaseTaskId,
        subtaskId: context.subtaskId,
        blockReason,
        blockCommand: 'SUBTASK_EXECUTION_BLOCKED',
        blockExcerpt: JSON.stringify({
          phase,
          executionId: source.executionId,
          subtaskId: context.subtaskId,
          error: reason.slice(0, 4_000),
        }),
        taskId: context.taskId,
        executionId: source.executionId,
        correlationId: source.correlationId ?? source.messageId,
        causationId: source.messageId,
        alertCause: reason,
      })
      await this.insertOutbox(connection, message)
      await this.wakeCapacityWaiters(connection, message)
      await this.realtime.append(connection, context.databaseTaskId, beforeStatus, {
        type: 'subtask.status.changed', subtaskId: context.subtaskId,
        previousSubtaskStatus: 'running', subtaskStatus: 'blocked',
        after: await this.taskStatus(connection, context.databaseTaskId),
      })
      await connection.commit()
      return message
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  async completeNoCodeExecution(
    context: SubtaskExecutionContext,
    source: QueueMessage,
    result: string,
    inferLegacyNoCodeChange = false,
  ): Promise<QueueMessage> {
    const connection = await this.pool.getConnection()
    let taskReachedTerminal = false
    try {
      await connection.beginTransaction()
      const beforeStatus = await this.taskStatus(connection, context.databaseTaskId)
      // Suprime a rede de segurança do trigger (camada A): esta transação é o
      // caminho canônico e já grava fatos + outbox de conclusão por conta própria.
      await connection.query('SET @motor_completing := 1')
      const [updated] = await connection.query<ResultSetHeader>(
        `UPDATE subtarefas
            SET status='verified',resultado=?,workspace_status='approved',finalizada_em=NOW(),updated_at=NOW(),
                completion_kind=CASE WHEN completion_kind IS NULL THEN 'no_code_change' ELSE completion_kind END
          WHERE id=? AND status='running'
            AND (completion_kind IN ('analysis','no_code_change','external_operation','code_change') OR (? = 1 AND completion_kind IS NULL))`,
        [truncateResultadoUtf8(result), context.subtaskId, inferLegacyNoCodeChange ? 1 : 0],
      )
      if (updated.affectedRows !== 1) throw new Error(`Subtarefa analítica ${context.subtaskId} não está em execução`)
      const completed = createQueueMessage({
        type: 'SUBTASK_NO_CODE_COMPLETED', taskId: context.taskId, executionId: source.executionId,
        correlationId: source.correlationId ?? source.messageId, causationId: source.messageId,
        payload: { subtaskId: context.subtaskId, seq: context.seq, completionKind: inferLegacyNoCodeChange ? 'no_code_change' : context.completionKind ?? 'analysis', legacyInferred: inferLegacyNoCodeChange },
      })
      await this.insertOutbox(connection, completed)
      const reserved = await this.reserveNextSubtaskInTransaction(connection, context.databaseTaskId, context.taskId, completed)
      if (reserved === 'held') {
        // Capacidade retida: commit da conclusão sem despachar a sucessora.
        await connection.commit()
        return completed
      }
      if (reserved) {
        await this.realtime.append(connection, context.databaseTaskId, beforeStatus, {
          type: 'subtask.status.changed', subtaskId: context.subtaskId,
          previousSubtaskStatus: 'running', subtaskStatus: 'verified', after: beforeStatus,
        })
        await this.realtime.append(connection, context.databaseTaskId, beforeStatus, {
          type: 'subtask.status.changed', subtaskId: reserved.subtaskId,
          previousSubtaskStatus: 'pending', subtaskStatus: 'running', after: beforeStatus,
        })
        await connection.commit()
        return reserved.message
      }
      const [pending] = await connection.query<RowDataPacket[]>(
        `SELECT COUNT(*) total FROM subtarefas WHERE tarefa_id=? AND status NOT IN ('verified','superseded')`, [context.databaseTaskId],
      )
      if (Number(pending[0]?.total ?? 0) > 0) throw new Error('Existem subtarefas analíticas não concluídas sem dependência elegível')
      // A natureza da última subtarefa não decide a intenção de deploy: uma
      // entrega analítica pode encerrar uma tarefa que já integrou código.
      const hasIntegratedCode = await this.hasIntegratedCodeSubtask(connection, context.databaseTaskId)
      await cancelUnstartedDeployRequests(connection, context.databaseTaskId, hasIntegratedCode
        ? {
            blocker: 'task_completed', resolvedBy: 'motor-v3',
            motivo: 'Conclusão normal da tarefa; pedidos anteriores foram substituídos pelo deploy atual.',
          }
        : {
            blocker: 'task_completed', resolvedBy: 'motor-v3',
            motivo: 'Conclusão da tarefa; pedidos de deploy anteriores foram dispensados.',
            createTombstone: true,
          })
      // task-p2-1059: a transição terminal limpa os 8 flags capacity_wait_*.
      await connection.query(
        `INSERT INTO task_runtime_facts (tarefa_id,terminal_status,terminal_at,integration_confirmed_at,created_at,updated_at)
         VALUES (?,'completed',NOW(),NOW(),NOW(),NOW())
         ON DUPLICATE KEY UPDATE terminal_status='completed',terminal_at=NOW(),integration_confirmed_at=NOW(),
           ${CAPACITY_WAIT_CLEAR_ASSIGNMENTS},updated_at=NOW()`,
        [context.databaseTaskId],
      )
      taskReachedTerminal = true
      const taskCompleted = createQueueMessage({
        type: 'TASK_EXECUTION_COMPLETED', taskId: context.taskId, executionId: source.executionId,
        correlationId: source.correlationId ?? source.messageId, causationId: completed.messageId,
        payload: {
          completionKind: inferLegacyNoCodeChange ? 'no_code_change' : context.completionKind ?? 'analysis',
          ...(hasIntegratedCode ? { integratedCode: true } : { noCodeChange: true, legacyInferred: inferLegacyNoCodeChange }),
        },
      })
      await this.insertOutbox(connection, taskCompleted)
      if (hasIntegratedCode) {
        const deployRequest = createQueueMessage({
          type: 'DEPLOY_REQUESTED', taskId: context.taskId, executionId: source.executionId,
          correlationId: source.correlationId ?? source.messageId, causationId: taskCompleted.messageId,
          payload: { completionKind: context.completionKind ?? 'analysis', integratedCode: true },
        })
        await this.insertOutbox(connection, deployRequest)
      }
      // Tarefa 1121: dependentes elegíveis são retomados na CONCLUSÃO da tarefa
      // (terminal_status='completed'), sem esperar o deploy — o mesmo gatilho
      // roda quando há código integrado (DEPLOY_REQUESTED continua sendo emitido
      // normalmente; o gatilho pós-deploy do DeployRepository segue como rede de
      // segurança idempotente).
      await this.enqueueSatisfiedDependentResumes(connection, context.databaseTaskId, taskCompleted)
      await this.wakeCapacityWaiters(connection, taskCompleted)
      await this.realtime.append(connection, context.databaseTaskId, beforeStatus, {
        type: 'subtask.status.changed', subtaskId: context.subtaskId,
        previousSubtaskStatus: 'running', subtaskStatus: 'verified',
        after: await this.taskStatus(connection, context.databaseTaskId),
      })
      await connection.commit()
      return taskCompleted
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      await this.clearCompletionGuard(connection)
      connection.release()
    }
  }

  private parseStringArray(value: string | null): string[] {
    if (!value) return []
    try {
      const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value
      return Array.isArray(parsed) ? parsed.map(item => String(item)) : []
    } catch {
      return []
    }
  }

  private async transitionWithMessage(
    context: SubtaskExecutionContext, source: QueueMessage, from: string, to: string,
    type: string, payload: Record<string, unknown>,
  ): Promise<QueueMessage> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const beforeStatus = await this.taskStatus(connection, context.databaseTaskId)
      const [updated] = await connection.query<ResultSetHeader>(
        'UPDATE subtarefas SET status = ?, updated_at = NOW() WHERE id = ? AND status = ?',
        [to, context.subtaskId, from],
      )
      if (updated.affectedRows !== 1) throw new Error(`Subtarefa ${context.subtaskId} não está em ${from}`)
      const message = createQueueMessage({
        type, taskId: context.taskId, executionId: source.executionId,
        correlationId: source.correlationId ?? source.messageId, causationId: source.messageId, payload,
      })
      await this.insertOutbox(connection, message)
      await this.realtime.append(connection, context.databaseTaskId, beforeStatus, {
        type: 'subtask.status.changed', subtaskId: context.subtaskId,
        previousSubtaskStatus: from, subtaskStatus: to,
        after: await this.taskStatus(connection, context.databaseTaskId),
      })
      await connection.commit()
      return message
    } catch (error) {
      await connection.rollback()
      throw error
    } finally { connection.release() }
  }

  private async reserveNextSubtaskInTransaction(
    connection: PoolConnection, databaseTaskId: number, taskId: string, source: QueueMessage,
  ): Promise<ReservedSubtask | 'held' | null> {
    const [rows] = await connection.query<SubtaskRow[]>(
      `SELECT s.id, s.seq, s.titulo, s.scope FROM subtarefas s
        WHERE s.tarefa_id = ? AND s.status = 'pending'
          AND s.generation = (
            SELECT MAX(s2.generation)
              FROM subtarefas s2
             WHERE s2.tarefa_id = s.tarefa_id
          )
          AND NOT EXISTS (SELECT 1 FROM subtarefas previous
            WHERE previous.tarefa_id = s.tarefa_id AND previous.generation = s.generation
              AND previous.seq < s.seq
              AND previous.status NOT IN ('verified', 'superseded'))
          AND NOT EXISTS (SELECT 1 FROM subtarefas dependency
            WHERE JSON_CONTAINS(COALESCE(s.depends_on_subtask_ids, JSON_ARRAY()), CAST(dependency.id AS JSON))
              AND dependency.status NOT IN ('verified', 'superseded'))
        ORDER BY s.seq ASC LIMIT 1 FOR UPDATE`, [databaseTaskId],
    )
    const subtask = rows[0]
    if (!subtask) return null
    // Gate do avanço sequencial (regressão 2026-12-07, subtarefa 1957): quando uma
    // subtarefa verified/no-code avançava direto para a próxima pending, a cadeia de
    // providers era ignorada — a vaga do antecessor libera o provider e a sucessora
    // pode ocupar outro par. Sem cota, a próxima subtarefa permanece pending com
    // wait/bloco durável registrado na MESMA transação; o wake level-triggered
    // re-claima pelo caminho canônico (`reserveNextSubtask`), que propaga
    // reserved→runner. `held` = "existe próxima, mas retida" (nunca é terminal).
    const [taskGateRows] = await connection.query<Array<RowDataPacket & { id: number; external_id: string | null; projeto_id: number | null; urgente?: number | string }>>(
      `SELECT id, external_id, projeto_id, urgente FROM tarefas WHERE id = ?`, [databaseTaskId],
    )
    const gateTask = (Array.isArray(taskGateRows) ? taskGateRows : [])[0]
    // Gate irmão do avanço sequencial (task-p2-1278/2155; lição 1957 — todo
    // caminho que coloca subtarefa em running precisa do MESMO gate, sob pena
    // de "contar por uma porta e usar por outra"): o veredito de uma subtarefa
    // verified não pode claimar a sucessora de uma tarefa NORMAL enquanto
    // houver urgente do projeto em voo. Sem cota de urgência, a sucessora
    // permanece pending com wait 'urgent_in_flight' na MESMA transação;
    // `held` nunca é terminal e o wake level-triggered re-claima pelo caminho
    // canônico (`reserveNextSubtask`). A tarefa urgente é isenta (dono).
    if (gateTask && Number(gateTask.urgente ?? 0) === 0 && await this.hasUrgentInFlight(connection, gateTask as unknown as TaskRow)) {
      await this.enqueueCapacityWait(connection, gateTask as unknown as TaskRow, source, 'urgent_in_flight', 0, null)
      console.warn(JSON.stringify({ event: 'sequential_advance_capacity_held', reason: 'urgent_in_flight', taskId, subtaskId: Number(subtask.id) }))
      return 'held'
    }
    const [chainRows] = await connection.query<Array<RowDataPacket & { model: string; provider: string | null; in_cooldown: number | string }>>(
      `SELECT model, provider,
              EXISTS (
                SELECT 1 FROM motor_model_cooldown cooldown
                 WHERE cooldown.model COLLATE utf8mb4_unicode_ci = selection.model COLLATE utf8mb4_unicode_ci
                   AND cooldown.until > NOW()
              ) AS in_cooldown
         FROM project_model_selection selection
        WHERE selection.project_slug = (SELECT slug FROM projetos_captados WHERE id = ?)
          AND selection.tipo = 'DEV' AND selection.enabled = 1 ORDER BY selection.ordem ASC`,
      [gateTask?.projeto_id ?? 0],
    )
    const chain: ProviderChainPair[] = (Array.isArray(chainRows) ? chainRows : []).map(row => ({
      model: String(row.model ?? ''),
      provider: row.provider ?? null,
      inCooldown: Number(row.in_cooldown ?? 0) > 0,
    }))
    const selection = await selectProviderChainPair(connection, chain, 'development')
    if (selection.kind === 'provider_limit') {
      if (gateTask) {
        await this.enqueueCapacityWait(connection, gateTask as unknown as TaskRow, source, 'provider_limit', selection.limitValue ?? 0, selection.provider)
      }
      console.warn(JSON.stringify({ event: 'sequential_advance_capacity_held', reason: 'provider_limit', taskId, subtaskId: Number(subtask.id), provider: selection.provider }))
      return 'held'
    }
    if (selection.kind === 'unresolved_provider' && gateTask) {
      console.warn(JSON.stringify({
        event: 'provider_config_unresolved', phase: 'development',
        taskId: String(gateTask.external_id ?? gateTask.id), models: selection.models,
      }))
      await recordProviderConfigUnresolvedBlock(connection, this.realtime, {
        databaseTaskId: Number(gateTask.id),
        taskId: String(gateTask.external_id ?? gateTask.id),
        phase: 'development',
        models: selection.models,
        correlationId: source.correlationId ?? source.messageId,
        causationId: source.messageId,
        pool: this.pool,
        governedFailure: this.governedFailure,
      })
      return 'held'
    }
    const reservedProvider = selection.kind === 'selected' ? selection.provider : null
    const payload = {
      subtaskId: Number(subtask.id), seq: Number(subtask.seq),
      title: String(subtask.titulo), scope: String(subtask.scope ?? ''),
      // Mesma propagação do claim (spec politica-capacidade-provider.md).
      reservedModel: selection.kind === 'selected' ? selection.model : null,
      reservedProvider,
    }
    const message = createQueueMessage({
      type: 'SUBTASK_EXECUTION_REQUESTED', taskId,
      executionId: `exec-subtask-${taskId}-${subtask.id}-${Date.now()}`,
      correlationId: subtaskExecutionCorrelation(source, Number(subtask.id)), causationId: source.messageId, payload,
    }) as QueueMessage<typeof payload>
    // Mesmo incremento cumulativo do claim principal (migration 0147): o avanço
    // sequencial é a outra porta que coloca subtarefa em `running` (gate de
    // capacidade já espelhado aqui) — as duas portas contam `tentativas`.
    const [updated] = await connection.query<ResultSetHeader>(
      `UPDATE subtarefas SET status = 'running', provider = COALESCE(?, provider), updated_at = NOW(), iniciada_em = COALESCE(iniciada_em, NOW()), tentativas = tentativas + 1 WHERE id = ? AND status = 'pending'`,
      [reservedProvider, subtask.id],
    )
    if (updated.affectedRows !== 1) return null
    await this.insertOutbox(connection, message)
    return { message, subtaskId: Number(subtask.id), seq: Number(subtask.seq) }
  }

  private async enqueueCapacityWait(
    connection: PoolConnection,
    task: TaskRow,
    source: QueueMessage,
    reasonCode: 'global_limit' | 'project_limit' | 'provider_limit' | 'model_cooldown' | 'deploy_drain' | 'deploy_swap' | 'urgent_in_flight',
    limitValue: number,
    provider: string | null,
    retryAt: Date | string | null = null,
  ): Promise<void> {
    await connection.query(
      `INSERT INTO motor_execution_wait_queue
        (tarefa_id, projeto_id, source_message_id, requested_at, status)
       VALUES (?, ?, ?, NOW(), 'waiting')
       ON DUPLICATE KEY UPDATE
         projeto_id = VALUES(projeto_id),
         source_message_id = VALUES(source_message_id),
         status = 'waiting'`,
      [task.id, task.projeto_id, source.messageId],
    )
    await connection.query(
      `INSERT INTO task_runtime_facts (tarefa_id, created_at, updated_at)
       VALUES (?, NOW(), NOW()) ON DUPLICATE KEY UPDATE tarefa_id = VALUES(tarefa_id)`, [task.id],
    )
    // capacity_wait_since/capacity_wait_alert_at: o relógio e o alerta único
    // sobrevivem a reentradas pelo MESMO motivo; troca de motivo reinicia ambos.
    // (Atribuições do MySQL leem o valor anterior para colunas ainda não
    // atualizadas na mesma lista SET.)
    await connection.query(
      `UPDATE task_runtime_facts
          SET capacity_wait_since = IF(capacity_wait_reason_code <=> ? AND capacity_wait_since IS NOT NULL, capacity_wait_since, NOW()),
              capacity_wait_alert_at = IF(capacity_wait_reason_code <=> ?, capacity_wait_alert_at, NULL),
              capacity_wait_phase = 'development', capacity_wait_reason_code = ?,
              capacity_wait_limit_scope = ?, capacity_wait_limit_value = ?, capacity_wait_provider = ?,
              capacity_wait_retry_at = ?, updated_at = NOW()
        WHERE tarefa_id = ?`,
      [reasonCode, reasonCode, reasonCode,
       reasonCode === 'global_limit' || reasonCode === 'deploy_drain' || reasonCode === 'deploy_swap' ? 'global' : reasonCode === 'project_limit' || reasonCode === 'urgent_in_flight' ? 'project' : reasonCode === 'model_cooldown' ? 'model' : 'provider',
       limitValue, provider, retryAt ? new Date(retryAt) : null, task.id],
    )
  }

  private async clearCapacityWait(connection: PoolConnection, taskId: number): Promise<void> {
    // Forma canônica centralizada em shared/capacityWait.ts (task-p2-1059).
    await clearCapacityWaitFlags(connection, taskId)
  }

  /**
   * Camada B do invariante de conclusão: se todas as subtarefas já estão
   * finais (verified/superseded) mas a tarefa não tem terminal_status,
   * reconcilia a conclusão na mesma transação — fatos + outbox — e remove
   * o zumbi da fila de capacidade. Cobre tarefas cuja última subtarefa foi
   * finalizada fora do caminho do motor (SQL direto, bug histórico —
   * incidente da tarefa 820 em 2026-09-25).
   */
  private async completeIfAllSubtasksFinal(
    connection: PoolConnection,
    task: TaskRow,
    source: QueueMessage,
  ): Promise<TaskCompletedByReconciliation | null> {
    const beforeStatus = await this.taskStatus(connection, task.id)
    const [countRows] = await connection.query<Array<RowDataPacket & { total: number | string; finais: number | string | null }>>(
      `SELECT COUNT(*) AS total,
              SUM(status IN ('verified', 'superseded')) AS finais
         FROM subtarefas
        WHERE tarefa_id = ?
        FOR UPDATE`,
      [task.id],
    )
    const total = Number(countRows[0]?.total ?? 0)
    const finais = Number(countRows[0]?.finais ?? 0)
    if (total === 0 || finais !== total) return null

    const [factRows] = await connection.query<Array<RowDataPacket & { terminal_status: string | null }>>(
      'SELECT terminal_status FROM task_runtime_facts WHERE tarefa_id = ? LIMIT 1 FOR UPDATE',
      [task.id],
    )
    if (factRows.length > 0 && factRows[0]?.terminal_status != null) return null

    const hasIntegratedCode = await this.hasIntegratedCodeSubtask(connection, task.id)
    await cancelUnstartedDeployRequests(connection, task.id, hasIntegratedCode
      ? {
          blocker: 'task_completed', resolvedBy: 'motor-v3',
          motivo: 'Conclusão reconciliada; pedidos de deploy anteriores foram substituídos pelo fluxo atual.',
        }
      : {
          blocker: 'task_completed', resolvedBy: 'motor-v3',
          motivo: 'Conclusão reconciliada sem código integrado; pedidos de deploy anteriores foram dispensados.',
          createTombstone: true,
        })
    await connection.query(
      `INSERT INTO task_runtime_facts (tarefa_id, terminal_status, terminal_at, integration_confirmed_at, created_at, updated_at)
       VALUES (?, 'completed', NOW(), NOW(), NOW(), NOW())
       ON DUPLICATE KEY UPDATE terminal_status = 'completed', terminal_at = COALESCE(terminal_at, NOW()),
         integration_confirmed_at = COALESCE(integration_confirmed_at, NOW()), updated_at = NOW()`,
      [task.id],
    )

    const taskId = String(task.external_id ?? task.id)
    const taskCompleted = createQueueMessage({
      type: 'TASK_EXECUTION_COMPLETED', taskId,
      executionId: `exec-reconciled-completion-${taskId}-${Date.now()}`,
      correlationId: source.correlationId ?? source.messageId, causationId: source.messageId,
      payload: hasIntegratedCode
        ? { reason: 'reconciled_completion', recovered: true, integratedCode: true }
        : { reason: 'reconciled_completion', recovered: true, noCodeChange: true },
    })
    await this.insertOutbox(connection, taskCompleted)

    if (String(task.tipo ?? '') === 'desenvolvimento' && hasIntegratedCode) {
      const deployRequest = createQueueMessage({
        type: 'DEPLOY_REQUESTED', taskId,
        executionId: `deploy-reconciled-${taskId}-${Date.now()}`,
        correlationId: source.correlationId ?? source.messageId, causationId: taskCompleted.messageId,
        payload: { reason: 'reconciled_completion', recovered: true },
      })
      await this.insertOutbox(connection, deployRequest)
    }

    await connection.query('DELETE FROM motor_execution_wait_queue WHERE tarefa_id = ?', [task.id])
    await this.clearCapacityWait(connection, task.id)
    await this.wakeCapacityWaiters(connection, taskCompleted)
    // Mesmo gatilho do caminho canônico (completeVerification/completeNoCodeExecution):
    // conclusão reconciliada também libera dependentes sem esperar deploy.
    await this.enqueueSatisfiedDependentResumes(connection, task.id, taskCompleted)
    await this.realtime.append(connection, task.id, beforeStatus, {
      after: await this.taskStatus(connection, task.id),
    })
    return { kind: 'task_completed', message: taskCompleted }
  }

  /** Código integrado é um fato da tarefa inteira, não da última subtarefa. */
  private async hasIntegratedCodeSubtask(connection: PoolConnection, taskId: number): Promise<boolean> {
    const [rows] = await connection.query<Array<RowDataPacket & { has_integrated_code: number | string }>>(
      `SELECT EXISTS(
          SELECT 1 FROM subtarefas
           WHERE tarefa_id = ?
             AND status = 'verified'
             AND (completion_kind = 'code_change' OR workspace_status = 'integrated')
        ) AS has_integrated_code`,
      [taskId],
    )
    return Number(rows[0]?.has_integrated_code ?? 0) !== 0
  }

  /** Libera a supressão do trigger (camada A); variável de sessão é por conexão. */
  private async clearCompletionGuard(connection: PoolConnection): Promise<void> {
    try {
      await connection.query('SET @motor_completing := NULL')
    } catch {
      // Liberar a conexão não pode falhar por causa da guarda.
    }
  }

  /**
   * Publica sinais após uma vaga ser liberada. Cada consumidor ainda disputa
   * o claim atômico, por isso acordar mais de uma tarefa não ultrapassa limites.
   * Esperas por cooldown de modelo DEV cujo prazo ainda não venceu são puladas:
   * a retomada delas é temporal (OrphanCapacityQueueReconciler), não por
   * liberação de vaga.
   */
  /**
   * Libera o lease de desenvolvimento de uma sessão encerrada e reacorda os
   * waiters de capacidade (incidente 2026-12-04, família tasks 1200-1202).
   *
   * Quando um worker morre ou o protocolo de conclusão se esgota, o
   * reconciliador fechava sessão/contexto mas NÃO deletava a linha em
   * `motor_active_executions` nem emitia wake — os waiters de
   * `provider_limit`/`global_limit`/`project_limit` ficavam sem evento de
   * liberação e a fila parava (starvation por gatilho de borda perdido).
   *
   * Idempotente: sem lease (caminho canônico de conclusão já deletou), não
   * apaga nada e não wake — evita duplicar comandos no outbox.
   */
  async releaseDevelopmentLeaseAndWake(subtaskId: number): Promise<{ deleted: number; woken: number }> {
    if (!Number.isInteger(subtaskId) || subtaskId <= 0) return { deleted: 0, woken: 0 }
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [deleted] = await connection.query<ResultSetHeader>(
        `DELETE FROM motor_active_executions
          WHERE subtarefa_id = ? AND phase = 'development'`,
        [subtaskId],
      )
      if (!deleted.affectedRows) {
        await connection.rollback()
        return { deleted: 0, woken: 0 }
      }
      const woken = await this.wakeCapacityWaiters(connection, {
        messageId: `lease-release-${subtaskId}-${Date.now()}`,
      })
      await connection.commit()
      return { deleted: deleted.affectedRows, woken }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /**
   * Task-p2-1235 subtarefa 1991 — porta de wake do ActiveExecutionSweeper
   * para leases 'review' varridos. Reutiliza a primitiva canônica deste
   * repositório (`wakeCapacityWaiters`): nenhum segundo emissor de
   * TASK_READY_FOR_PROGRAMMING nasce aqui. Na MESMA transação do DELETE do
   * lease, executado pelo sweeper: (1) limpa os flags `capacity_wait_*`
   * (UPDATE canônico via shared/capacityWait.ts) das tarefas cujo lease
   * morreu — flags residuais projetariam ampulheta falsa no Mapa de agentes;
   * (2) acorda os waiters uma única vez por tarefa, deduplicado contra
   * comando pendente no outbox, cada mensagem com raiz de correlação própria
   * (incidente 1070 — não herda a correlação da tarefa-fonte varrida).
   */
  async wakeCapacityAfterReviewLeaseSweep(
    connection: PoolConnection,
    swept: ReadonlyArray<{ taskId: number }>,
  ): Promise<number> {
    const taskIds = [...new Set(swept.map(s => s.taskId).filter(id => Number.isInteger(id) && id > 0))]
    for (const taskId of taskIds) await this.clearCapacityWait(connection, taskId)
    return this.wakeCapacityWaiters(connection, {
      messageId: `review-lease-sweep-${Date.now()}`,
      dedupePendingOutbox: true,
    })
  }

  private async wakeCapacityWaiters(
    connection: PoolConnection,
    source: { messageId: string; dedupePendingOutbox?: boolean },
  ): Promise<number> {
    // Task-p2-1235/1991: o wake originado de varredura de leases é a repetição
    // level-triggered do mesmo sinal — se a tarefa acordada já tem um
    // TASK_READY_FOR_PROGRAMMING pendente/em processamento no outbox, uma nova
    // mensagem apenas duplicaria a entrega do mesmo claim. A cláusula é
    // opt-in: sem a flag, a SQL permanece idêntica à dos caminhos de borda
    // existentes (claim/conclusão/release de lease DEV).
    // task-p2-1278/2156 (item 3): urgente adiada esperando o dreno do DEV
    // normal (requeue `urgent_waiting_dev_drain`) não depende do teto de
    // backoff (até 30min) para retomar — este wake é o evento terminal da
    // lane normal que a prendia: rearma a linha pendente para publicar agora.
    // A redelivery reavalia o banco (level-triggered): se ainda houver normal
    // em voo, adiada de novo com backoff próprio. Somente linhas futuras
    // (esperando backoff) — não toca o que já está publicável/processando.
    await connection.query(
      `UPDATE motor_outbox
          SET timestamp = NOW(), defer_count = 0
        WHERE status = 'pending'
          AND type = 'SUBTASK_EXECUTION_REQUESTED'
          AND timestamp > NOW()
          AND JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.deferredReason')) = 'urgent_waiting_dev_drain'`,
    )
    const dedupeClause = source.dedupePendingOutbox
      ? `AND NOT EXISTS (
            SELECT 1 FROM motor_outbox o
             WHERE o.type = 'TASK_READY_FOR_PROGRAMMING'
               AND (o.task_id COLLATE utf8mb4_unicode_ci = COALESCE(t.external_id, CAST(t.id AS CHAR CHARACTER SET utf8mb4)) COLLATE utf8mb4_unicode_ci
                 OR o.task_id COLLATE utf8mb4_unicode_ci = CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci)
               AND (
                 o.status = 'pending'
                 OR EXISTS (
                   SELECT 1 FROM motor_message_processing_state mps
                    WHERE mps.message_id COLLATE utf8mb4_unicode_ci = o.message_id COLLATE utf8mb4_unicode_ci
                      AND mps.status = 'processing'
                 )
               )
           )`
      : ''
    const [rows] = await connection.query<Array<RowDataPacket & { tarefa_id: number; task_id: string }>>(
      `SELECT q.tarefa_id, COALESCE(t.external_id, CAST(t.id AS CHAR)) AS task_id
         FROM motor_execution_wait_queue q
         INNER JOIN tarefas t ON t.id = q.tarefa_id
         LEFT JOIN task_runtime_facts wf ON wf.tarefa_id = q.tarefa_id
        WHERE q.status = 'waiting'
          AND t.paused_at IS NULL
          AND NOT (wf.capacity_wait_reason_code = 'model_cooldown'
                   AND wf.capacity_wait_retry_at IS NOT NULL
                   AND wf.capacity_wait_retry_at > NOW())
          AND NOT EXISTS (
            SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL
          )
          AND (
            EXISTS (
              SELECT 1 FROM subtarefas s WHERE s.tarefa_id = t.id AND s.status = 'pending'
            )
            OR (
              -- Zumbis da camada B: sem subtarefas pendentes, mas sem conclusão
              -- gravada. Acordá-los permite que reserveNextSubtask reconcilie
              -- a conclusão em vez de deixá-los parados na fila para sempre.
              EXISTS (SELECT 1 FROM subtarefas s2 WHERE s2.tarefa_id = t.id)
              AND NOT EXISTS (
                SELECT 1 FROM subtarefas s3
                 WHERE s3.tarefa_id = t.id AND s3.status NOT IN ('verified', 'superseded')
              )
              AND NOT EXISTS (
                SELECT 1 FROM task_runtime_facts f
                 WHERE f.tarefa_id = t.id AND f.terminal_status IS NOT NULL
              )
            )
          )
        ORDER BY t.urgente DESC, (t.funcionalidade_id IS NULL) DESC, q.requested_at ASC, q.id ASC
        ${dedupeClause}
        LIMIT 25 FOR UPDATE`,
    )
    for (const row of rows) {
      // RAIZ DE CORRELAÇÃO PRÓPRIA (incidente tarefa 1070, 27/11/2026):
      // um wake de capacidade é uma retomada INDEPENDENTE da tarefa acordada —
      // não uma continuação da cadeia da tarefa que liberou a vaga. Herdar
      // `source.correlationId` fazia a raiz de uma tarefa vazar para outra via
      // ping-pong de vagas (A libera vaga → acorda B com raiz de A; B completa
      // → acorda A com raiz vazada de A). Quando `subtaskExecutionCorrelation`
      // recomponha `<raiz>:sub:<id>` na tarefa acordada, a chave colidia com a
      // primeira SUBTASK_EXECUTION_REQUESTED já publicada daquela subtarefa →
      // ER_DUP_ENTRY → rollback → wake morto → tarefa órfã na fila para sempre
      // (sem wait-queue, sem mensagem viva). Cada wake gera raiz nova (seu
      // próprio messageId); a rastreabilidade da liberação fica em causationId.
      const message = createQueueMessage({
        type: 'TASK_READY_FOR_PROGRAMMING',
        taskId: String(row.task_id),
        executionId: `exec-capacity-${row.task_id}-${Date.now()}`,
        causationId: source.messageId,
        payload: { reason: 'development_capacity_released' },
      })
      await this.insertOutbox(connection, message)
      await connection.query(
        `UPDATE motor_execution_wait_queue
            SET wake_count = wake_count + 1, last_woken_at = NOW()
          WHERE tarefa_id = ?`,
        [row.tarefa_id],
      )
    }
    return rows.length
  }

  private async insertOutbox(connection: PoolConnection, message: QueueMessage): Promise<void> {
    await connection.query(
      `INSERT INTO motor_outbox
        (message_id, type, task_id, execution_id, payload_json, timestamp,
         correlation_id, causation_id, status, attempt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
      [message.messageId, message.type, message.taskId, message.executionId, JSON.stringify(message.payload),
        new Date(message.timestamp).toISOString().slice(0, 19).replace('T', ' '),
        message.correlationId ?? null, message.causationId ?? null],
    )
  }

  /**
   * Tarefa 1121: a conclusão (terminal_status='completed') pode liberar
   * dependentes de qualquer tipo conhecido — inclusive desenvolvimento, sem
   * esperar o deploy (o deploy não é mais requisito de satisfação).
   * Chamado pelos TRÊS caminhos terminais: completeVerification (código),
   * completeNoCodeExecution (sem código) e completeIfAllSubtasksFinal
   * (reconciliado) — regressão 2026-12-07: faltar no caminho de código
   * deadlocked o deploy por bloco (dependentes esperavam pós-deploy).
   */
  private async enqueueSatisfiedDependentResumes(connection: PoolConnection, completedTaskId: number, source: QueueMessage): Promise<void> {
    const [result] = await connection.query<Array<RowDataPacket & { id: number; external_id: string | null }>>(
      `SELECT dependent.id, dependent.external_id
         FROM tarefas dependent
        WHERE EXISTS (
          SELECT 1 FROM tarefa_dependencias completed_link
           WHERE completed_link.tarefa_id = dependent.id
             AND completed_link.depende_de_tarefa_id = ?
        )
          AND NOT EXISTS (
            SELECT 1
              FROM tarefa_dependencias pending_link
              INNER JOIN tarefas dependency ON dependency.id = pending_link.depende_de_tarefa_id
              LEFT JOIN task_runtime_facts dependency_f ON dependency_f.tarefa_id = dependency.id
             WHERE pending_link.tarefa_id = dependent.id
               AND (
                 dependency.tipo IS NULL
                 OR dependency_f.terminal_status IS NULL
                 OR dependency_f.terminal_status <> 'completed'
                 OR dependency.tipo NOT IN ('desenvolvimento', 'verificacao', 'automacao')
               )
          )
          AND dependent.paused_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM task_runtime_facts f WHERE f.tarefa_id = dependent.id AND (f.terminal_status IS NOT NULL OR f.analysis_started_at IS NOT NULL))
          AND (SELECT COUNT(*) FROM subtarefas s WHERE s.tarefa_id = dependent.id) = 0
          AND NOT EXISTS (
            SELECT 1 FROM motor_outbox o
             WHERE o.task_id COLLATE utf8mb4_unicode_ci = COALESCE(dependent.external_id, CAST(dependent.id AS CHAR))
               AND o.type = 'TASK_RESUME_REQUESTED'
               AND JSON_UNQUOTE(JSON_EXTRACT(o.payload_json, '$.reason')) = 'dependency_completion'
          )`, [completedTaskId],
    )
    // Alguns adaptadores legados retornam apenas ResultSetHeader para
    // consultas não reconhecidas; isso não pode transformar uma conclusão
    // válida em falha nem emitir retomadas indevidas.
    const rows = Array.isArray(result) ? result : []
    for (const dependent of rows) {
      await this.insertOutbox(connection, createQueueMessage({
        type: 'TASK_RESUME_REQUESTED',
        taskId: String(dependent.external_id ?? dependent.id),
        executionId: `completion-resume-${source.messageId}-${dependent.id}`,
        correlationId: source.correlationId ?? source.messageId,
        causationId: source.messageId,
        payload: { reason: 'dependency_completion', dependencyTaskId: String(completedTaskId) },
      }))
    }
  }

  /**
   * Reseta todas as subtarefas de uma tarefa para 'pending' e a tarefa para 'ready'.
   * Usado quando o ambiente de trabalho (worktrees/branches) foi perdido e não pode ser recriado.
   * Política automática de recuperação aceita, mas NUNCA silenciosa: grava
   * mensagem de auditoria no chat da tarefa (causa + subtarefas reabertas)
   * na mesma transação do reset (tarefa 1043).
   */
  async resetTaskToReady(taskId: string, reason?: string): Promise<void> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      // Buscar o database_id da tarefa
      const [taskRows] = await connection.query<Array<RowDataPacket & { id: number; external_id: string | null }>>(
        `SELECT id, external_id FROM tarefas WHERE external_id = ? OR id = ? LIMIT 1`,
        [taskId, isNaN(Number(taskId)) ? -1 : Number(taskId)],
      )
      if (taskRows.length === 0) {
        console.warn(`[Motor v3] resetTaskToReady: tarefa ${taskId} não encontrada`)
        return
      }
      const databaseId = taskRows[0]!.id
      const resetCause = (reason && reason.trim() ? reason.trim() : 'Ambiente de trabalho perdido (worktrees/branches não recriáveis)').slice(0, 500)
      // Coletar as subtarefas que serão reabertas para a auditoria no chat.
      const [reopenRows] = await connection.query<Array<RowDataPacket & { id: number; seq: number; titulo: string | null; status: string }>>(
        `SELECT id, seq, titulo, status FROM subtarefas
          WHERE tarefa_id = ? AND status IN ('running', 'delivered', 'verifying', 'failed', 'blocked')
          ORDER BY seq ASC FOR UPDATE`,
        [databaseId],
      )
      const reopenedSubtasks = (Array.isArray(reopenRows) ? reopenRows : []).map(row => ({
        id: Number(row.id), seq: Number(row.seq), titulo: row.titulo != null ? String(row.titulo) : '', status: String(row.status),
      }))
      // Resetar todas as subtarefas para 'pending'
      await connection.query(
        `UPDATE subtarefas SET status = 'pending', resultado = NULL, updated_at = NOW()
          WHERE tarefa_id = ? AND status IN ('running', 'delivered', 'verifying', 'failed', 'blocked')`,
        [databaseId],
      )
      // Remover bloqueios ativos
      await connection.query(
        `UPDATE bloqueios SET resolved_at = NOW() WHERE tarefa_id = ? AND resolved_at IS NULL`,
        [databaseId],
      )
      // Resetar task_runtime_facts
      await connection.query(
        `UPDATE task_runtime_facts SET terminal_status = NULL, clarification_pending_at = NULL
          , capacity_wait_phase = NULL, capacity_wait_reason_code = NULL,
          capacity_wait_limit_scope = NULL, capacity_wait_limit_value = NULL,
          capacity_wait_provider = NULL, capacity_wait_since = NULL,
          capacity_wait_retry_at = NULL, capacity_wait_alert_at = NULL,
          capacity_wait_setup_state = NULL, capacity_wait_setup_error = NULL,
          capacity_wait_detail = NULL
          WHERE tarefa_id = ?`,
        [databaseId],
      )
      // Resetar paused_at se não houver resource_wait_key
      await connection.query(
        `UPDATE tarefas SET paused_at = NULL WHERE id = ? AND resource_wait_key IS NULL`,
        [databaseId],
      )
      // Inserir evento no outbox para reprocessamento
      const message = createQueueMessage({
        type: 'TASK_READY_FOR_PROGRAMMING',
        taskId,
        executionId: `exec-reset-${taskId}-${Date.now()}`,
        payload: { reason: 'environment_lost_reset' },
      })
      await this.insertOutbox(connection, message)
      // Auditoria no chat da tarefa: o reset automático nunca é silencioso.
      const reopenedDescription = reopenedSubtasks.length > 0
        ? reopenedSubtasks
          .map(subtask => `#${subtask.id} (seq ${subtask.seq}, estava '${subtask.status}')${subtask.titulo ? ` — ${subtask.titulo}` : ''}`)
          .join('; ')
        : 'nenhuma subtarefa ativa precisou ser reaberta'
      const resetMarker = `[motor-v3:reset:${message.executionId}]`
      const auditText = [
        '♻️ **Reset automático — ambiente perdido**',
        '',
        `**Tarefa:** ${taskId} (id ${databaseId})`,
        `**Causa:** ${resetCause}`,
        `**Ação:** política automática de recuperação do motor — subtarefas reabertas como pendentes e bloqueios ativos resolvidos: ${reopenedDescription}.`,
        '**Próximo passo:** o motor reprocessará a tarefa a partir da primeira subtarefa pendente. Se o reset se repetir, investigue a persistência do ambiente (worktrees/branches).',
        '',
        resetMarker,
      ].join('\n')
      const audit = await insertDeduplicatedChatMessage(connection, databaseId, resetMarker, auditText)
      if (audit) {
        await this.realtime.appendChatMessage(connection, databaseId, {
          id: audit.id, role: 'assistant', texto: audit.texto,
        })
      }
      await connection.commit()
      console.log(`[Motor v3] Tarefa ${taskId} resetada para pronta (ambiente perdido); auditoria gravada no chat da tarefa`)
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }
}
