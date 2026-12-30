import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { AnalysisClaimResult, AnalysisExecutionLeaseRepository, TaskCoordinatorRepository, TaskLifecycleStatus, TaskSnapshot, TaskDependencySnapshot, CapacityWaitProjection } from './TaskCoordinator.js'
import type { AnalysisOutcome } from '../analysis/AnalystReply.js'
import {
  insertClarificationCheckpoint,
  parseCheckpointQuestions,
  supersedePendingClarificationCheckpoints,
  type ClarificationAnswer,
  type ClarificationCheckpointRecord,
  type ClarificationCheckpointStore,
} from './ClarificationCheckpoints.js'
import { DerivedTaskStatusResolver } from '../status/DerivedTaskStatus.js'
import { RealtimeMutationBoundary } from '../realtime/RealtimeMutationBoundary.js'
import { selectProviderChainPair, type ProviderChainPair } from '../execution/ProviderCapacity.js'
import { recordProviderConfigUnresolvedBlock } from '../execution/ProviderConfigBlock.js'
import type { GovernedFailureBridgeLike } from '../queue/GovernedTerminalFailureBridge.js'
import { validateSetupCompletion, resolveSetupProjectDir as resolveSetupProjectDirShared, setupSmokeTestWaived, type SetupGateResult } from '../setup/ProjectSetupGate.js'
import { parseJsonObjectCandidates, isValidSetupEvidenceCandidate } from '../setup/SetupCompletionConsumer.js'
import {
  collectSetupGateHoldFacts,
  deriveSetupGateHold,
  handleSetupGateRecovery,
  type SetupGateHold,
  type SetupGateRecoveryConfig,
  type SetupGateSubReason,
} from '../setup/SetupGateRecovery.js'
import { createQueueMessage, insertOutboxMessage } from '../queue/index.js'
import { applyVerificationRouting, insertVerificationChatMessage, type VerificationRoutingResult } from './VerificationRouting.js'
import { CAPACITY_WAIT_CLEAR_ASSIGNMENTS } from '../shared/capacityWait.js'
import { evaluateDeployDrain, integrationQueueFlagFromConfigRows, isDeploySwapWindowActive } from '../deploy/DeployDrainPolicy.js'

interface TaskRow extends RowDataPacket {
  id: number
  external_id: string | null
  titulo: string
  descricao: string | null
  tipo: string | null
  agente_id: string | null
  project_slug: string | null
  repo_path: string | null
  project_layout: 'monorepo' | 'standalone' | null
  /** task-p2-1429: projeto standalone com deploy_kind='manual' dispensa smoke no gate de setup. */
  deploy_kind?: string | null
  paused_at: Date | string | null
  analysis_started_at: Date | string | null
  analysis_execution_id: string | null
  projeto_id: number | null
  /**
   * Presença de funcionalidade vinculada à tarefa (task-p2-1224 subtarefa 2).
   * Projetado pelo `lockTask` para o gate de prioridade do claim de análise;
   * SELECTs/fixtures que não projetam a coluna deixam o campo ausente.
   */
  funcionalidade_id?: number | string | null
  /**
   * Presença de linha em `projeto_motor_config` (`pmc.id IS NOT NULL`).
   * Opcional: SELECTs/fixtures que não projetam a coluna deixam o campo
   * ausente e o snapshot permanece sem `motorConfigPresent` (comportamento
   * legado).
   */
  motor_config_present?: number | string | bigint | null
  urgente?: number | string | bigint | null
  auto_start: number | boolean
  setup_status: string | null
  terminal_status: string | null
  subtask_count: number | string
  blocked_count: number | string
  depends_on_task_id: number | string | null
  dependency_external_id: string | null
  dependency_id: number | null
  dependency_tipo: string | null
  dependency_terminal_status: string | null
  dependency_deploy_status: string | null
  capacity_wait_phase: 'analysis' | 'development' | null
  capacity_wait_reason_code: 'global_limit' | 'project_limit' | 'provider_limit' | 'model_cooldown' | 'setup_not_verified' | 'deploy_drain' | 'deploy_swap' | 'priority_hold' | null
  capacity_wait_limit_scope: 'global' | 'project' | 'provider' | 'model' | null
  capacity_wait_limit_value: number | string | null
  capacity_wait_provider: string | null
  capacity_wait_retry_at: Date | string | null
  capacity_wait_setup_state: SetupGateSubReason | null
  capacity_wait_setup_error: string | null
  capacity_wait_detail: string | null
  /**
   * Par reservado pela análise (task-p2-1239 subtarefa 2): `task_runtime_facts.provider`
   * (já gravado pelo gate de cadeia) e `task_runtime_facts.reserved_model`
   * (migration 0122). Projeção opcional: SELECTs/fixtures que não projetam as
   * colunas deixam os campos ausentes e o snapshot não materializa os campos
   * (mesmo padrão defensivo de `projeto_id`/`motor_config_present`).
   */
  provider?: string | null
  reserved_model?: string | null
}

interface DependencyRow extends RowDataPacket {
  dependency_external_id: string | null
  dependency_id: number
  dependency_tipo: string | null
  dependency_terminal_status: string | null
  dependency_deploy_status: string | null
}

/** Repositório MySQL do claim inicial de análise. */
export class MySqlTaskCoordinatorRepository implements TaskCoordinatorRepository, AnalysisExecutionLeaseRepository, ClarificationCheckpointStore {
  private readonly statusResolver: DerivedTaskStatusResolver

  private readonly realtime: RealtimeMutationBoundary
  private readonly setupGateRecoveryConfig: SetupGateRecoveryConfig
  constructor(
    private readonly pool: Pool,
    // task-p2-1298/2214 (B9): apenas a fronteira durável é aceita — antes o
    // publisher legado era silenciosamente convertido em boundary novo, e o
    // wiring do start passava justamente o publisher, desligando a projeção
    // B6 em produção. Quem quiser o outbox do motor passa o boundary real.
    realtime?: RealtimeMutationBoundary,
    setupGateRecovery?: SetupGateRecoveryConfig,
    // D1 (subtarefa 2151): ponte do catálogo governado para provider_config_unresolved
    // (E68). Opcional — ausente/desligada mantém o caminho legado exato.
    private readonly governedFailure?: GovernedFailureBridgeLike,
  ) {
    this.realtime = realtime ?? new RealtimeMutationBoundary(pool)
    this.statusResolver = new DerivedTaskStatusResolver(pool)
    this.setupGateRecoveryConfig = setupGateRecovery ?? {}
  }

  /**
   * task-p2-1298/2212 (B6): projeção best-effort de fato de histórico via
   * outbox da fronteira (durável). task-p2-1298/2214 (B9): o ramo legado do
   * publisher foi removido — com wiring honesto ele só existia porque o start
   * passava publisher, e acabava desligando a projeção em produção.
   */
  private projetarHistorico(input: {
    insertId: number | string | null | undefined
    taskId: number
    tarefaExternalId: string
    evento: string
    ator: string
    origem: string
    payload: unknown
  }): Promise<void> {
    return this.realtime.projetarFatoHistorico(input)
  }

  async getTask(taskId: string): Promise<TaskSnapshot | null> {
    const [rows] = await this.pool.query<TaskRow[]>(`
      SELECT
        t.id, t.external_id, t.titulo, t.descricao, t.tipo, pmc.repo_path, pmc.project_layout, t.paused_at,
        t.auto_start, pc.setup_status, t.projeto_id, pmc.id IS NOT NULL AS motor_config_present,
        t.depends_on_task_id,
        t.urgente,
        COALESCE(NULLIF(a.openclaw_agent_id, ''), NULLIF(a.nome, ''), 'biblioteca-global', '') AS agente_id,
        pc.slug AS project_slug,
        f.analysis_started_at, f.analysis_execution_id, f.terminal_status,
        f.provider, f.reserved_model,
        f.capacity_wait_phase, f.capacity_wait_reason_code, f.capacity_wait_limit_scope,
        f.capacity_wait_limit_value, f.capacity_wait_provider, f.capacity_wait_retry_at,
        f.capacity_wait_setup_state, f.capacity_wait_setup_error, f.capacity_wait_detail,
        (SELECT COUNT(*) FROM subtarefas s WHERE s.tarefa_id = t.id) AS subtask_count,
        (SELECT COUNT(*) FROM bloqueios b
          WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL) AS blocked_count,
        dep.external_id AS dependency_external_id,
        dep.id AS dependency_id,
        dep.tipo AS dependency_tipo,
        dep_f.terminal_status AS dependency_terminal_status,
        (SELECT CASE
           WHEN EXISTS(SELECT 1 FROM deploy_requests dr WHERE dr.tarefa_id = dep.id AND dr.status = 'succeeded') THEN 'succeeded'
           WHEN EXISTS(SELECT 1 FROM deploy_requests dr WHERE dr.tarefa_id = dep.id AND dr.status = 'failed') THEN 'failed'
           WHEN EXISTS(SELECT 1 FROM deploy_requests dr WHERE dr.tarefa_id = dep.id AND dr.status IN ('pending','running','aguardando_bloco')) THEN 'pending'
           ELSE NULL
         END) AS dependency_deploy_status
      FROM tarefas t
      LEFT JOIN projetos_captados pc ON pc.id = t.projeto_id
      LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id = t.projeto_id
      LEFT JOIN agentes a ON a.id = pc.agente_id
      LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
      LEFT JOIN tarefas dep ON dep.id = t.depends_on_task_id
      LEFT JOIN task_runtime_facts dep_f ON dep_f.tarefa_id = dep.id
      WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ?
      LIMIT 1
    `, [taskId, taskId])

    const row = rows[0]
    if (!row) return null
    const [dependencyRows] = await this.pool.query<DependencyRow[]>(`
      SELECT dep.external_id AS dependency_external_id, dep.id AS dependency_id,
             dep.tipo AS dependency_tipo, dep_f.terminal_status AS dependency_terminal_status,
             (SELECT CASE
                WHEN EXISTS(SELECT 1 FROM deploy_requests dr WHERE dr.tarefa_id = dep.id AND dr.status = 'succeeded') THEN 'succeeded'
                WHEN EXISTS(SELECT 1 FROM deploy_requests dr WHERE dr.tarefa_id = dep.id AND dr.status = 'failed') THEN 'failed'
                WHEN EXISTS(SELECT 1 FROM deploy_requests dr WHERE dr.tarefa_id = dep.id AND dr.status IN ('pending','running','aguardando_bloco')) THEN 'pending'
                ELSE NULL
              END) AS dependency_deploy_status
        FROM tarefa_dependencias td
        INNER JOIN tarefas dep ON dep.id = td.depende_de_tarefa_id
        LEFT JOIN task_runtime_facts dep_f ON dep_f.tarefa_id = dep.id
       WHERE td.tarefa_id = ?
       ORDER BY td.id ASC`, [row.id])
    const dependencies: TaskDependencySnapshot[] = dependencyRows.map(dependency => ({
      taskId: String(dependency.dependency_external_id ?? dependency.dependency_id),
      taskType: dependency.dependency_tipo ? String(dependency.dependency_tipo) : null,
      terminalStatus: dependency.dependency_terminal_status ? String(dependency.dependency_terminal_status) : null,
      deployStatus: dependency.dependency_deploy_status ? String(dependency.dependency_deploy_status) : null,
      // INNER JOIN garante a existência da dependência N:N.
      found: dependency.dependency_id != null,
    }))
    // Instalações anteriores à tabela N:N continuam funcionando enquanto a
    // coluna legada existir; a migration 0090 já a espelha na primeira linha.
    if (dependencies.length === 0 && row.depends_on_task_id != null) {
      dependencies.push({
        taskId: String(row.dependency_external_id ?? row.dependency_id ?? row.depends_on_task_id),
        taskType: row.dependency_tipo ? String(row.dependency_tipo) : null,
        terminalStatus: row.dependency_terminal_status ? String(row.dependency_terminal_status) : null,
        deployStatus: row.dependency_deploy_status ? String(row.dependency_deploy_status) : null,
        // LEFT JOIN: dependency_id nulo indica que a tarefa dependente não
        // existe (motivo dependency_not_found no payload de dependency_not_met).
        found: row.dependency_id != null,
      })
    }
    return {
      ...this.mapTask(row),
      status: await this.statusResolver.resolve(String(row.external_id ?? row.id)),
      dependsOnTaskId: row.depends_on_task_id != null
        ? String(row.dependency_external_id ?? row.dependency_id ?? row.depends_on_task_id)
        : null,
      dependencyTerminalStatus: row.dependency_terminal_status ? String(row.dependency_terminal_status) : null,
      dependencyDeployStatus: row.dependency_deploy_status ? String(row.dependency_deploy_status) : null,
      dependencyTaskType: row.dependency_tipo ? String(row.dependency_tipo) : null,
      dependencies,
      capacityWait: this.capacityWait(row),
    }
  }

  async claimAnalysis(taskId: string, executionId: string): Promise<AnalysisClaimResult> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const row = await this.lockTask(connection, taskId)
      if (!row || this.cannotStart(row)) {
        await connection.rollback()
        return false
      }
      if (this.setupBlocksTask(row)) {
        // Gate de setup (task-p2-1056 subtarefa 6): espera de CAPACIDADE, nunca
        // bloqueio — docs/TAXONOMIA-ERROS-MOTOR.md reserva a tabela bloqueios
        // exclusivamente ao caminho 'work'. O claim retorna 'capacity_waiting'
        // e o TaskCoordinator re-enfileira a mensagem com backoff de 30s
        // (requeueForDeployRetry 'analysis_capacity_waiting') sem consumir
        // attempt; quando o setup é verificado, o próximo retry reclama a
        // tarefa normalmente, sem intervenção manual.
        //
        // Visibilidade + auto-recuperação (tarefa
        // motor-visibilidade-setup-not-verified): o sub-motivo da espera é
        // derivado do estado real do setup (geracoes_projeto +
        // projetos_captados) na mesma transação do claim e persistido nos
        // flags capacity_wait_*; após o commit, passagem melhor-esforço de
        // recuperação (alerta deduplicado por janela + re-disparo idempotente
        // da missão de setup com backoff/teto — SetupGateRecovery.ts).
        const gateFacts = row.projeto_id != null
          ? await collectSetupGateHoldFacts(connection, Number(row.projeto_id))
          : null
        const gateHold = gateFacts ? deriveSetupGateHold(gateFacts, this.setupGateRecoveryConfig) : null
        await this.recordCapacityWait(connection, row.id, 'analysis', 'setup_not_verified', 'project', 0, null, gateHold)
        await connection.commit()
        if (gateFacts && gateHold) {
          await handleSetupGateRecovery(this.pool, {
            databaseTaskId: row.id,
            taskExternalId: String(row.external_id ?? row.id),
            facts: gateFacts,
            hold: gateHold,
            config: this.setupGateRecoveryConfig,
          }).catch(error => {
            // Melhor esforço: o loop de requeue (30s) reintenta a passagem.
            console.warn('[Motor v3] SetupGateRecovery: passagem de recuperação falhou:', error instanceof Error ? error.message : error)
          })
        }
        return 'capacity_waiting'
      }

      // A mesma serialização usada pela reserva do DEV: as duas linhas de
      // configuração são bloqueadas antes de contar e fazer o claim. Assim,
      // duas retomadas concorrentes não conseguem observar a mesma vaga.
      const [limitRows] = await connection.query<Array<RowDataPacket & { chave: string; limite: number | string; valor_texto?: unknown }>>(
        `SELECT chave, CAST(JSON_UNQUOTE(valor) AS UNSIGNED) AS limite, JSON_UNQUOTE(valor) AS valor_texto
           FROM motor_configuracoes
          WHERE chave IN ('deploy_drain_threshold_minutes', 'motor.max_workers', 'motor.max_workers_per_project', 'motor.deploy.drain.integrationQueue')
          ORDER BY chave
          FOR UPDATE`,
      )
      const limits = new Map(limitRows.map(limit => [limit.chave, Math.max(1, Number(limit.limite ?? 1))]))
      const deployDrainThreshold = limitRows.find(limit => limit.chave === 'deploy_drain_threshold_minutes')?.limite
      const maxWorkers = limits.get('motor.max_workers') ?? 1
      const maxWorkersPerProject = limits.get('motor.max_workers_per_project') ?? 1
      const deployDrain = limits.has('deploy_drain_threshold_minutes')
        ? await evaluateDeployDrain(connection, Math.max(0, Number(deployDrainThreshold ?? 0)))
        : null
      // task-p2-1272/2121 — dreno com fila de integração: com a flag ativa, o
      // claim de análise é segurado APENAS na janela de swap (lease
      // `global:deploy-swap` da subtarefa 4); requests pendentes fora dela não
      // pausam mais o dispatch (regressão 600/601). Flag ausente/ilegível =
      // legado intacto (avaliação acima decide). A flag vem da MESMA query de
      // limites já bloqueada (zero queries novas no caminho legado — lição
      // 2120: fakes posicionais quebram com query extra na transação).
      if (integrationQueueFlagFromConfigRows(limitRows)) {
        if (await isDeploySwapWindowActive(connection)) {
          console.warn(JSON.stringify({ event: 'deploy_swap_rejected_claim', phase: 'analysis', taskId }))
          await this.recordCapacityWait(connection, row.id, 'analysis', 'deploy_swap', 'global', 1, null)
          await connection.commit()
          return 'capacity_waiting'
        }
      } else if (deployDrain?.active) {
        console.warn(JSON.stringify({ event: 'deploy_drain_rejected_claim', phase: 'analysis', taskId, ...deployDrain }))
        await this.recordCapacityWait(connection, row.id, 'analysis', 'deploy_drain', 'global', deployDrain.thresholdMinutes, null)
        await connection.commit()
        return 'capacity_waiting'
      }
      const [globalRows] = await connection.query<Array<RowDataPacket & { total: number | string }>>(
        `SELECT COUNT(*) AS total
           FROM task_runtime_facts f
          WHERE f.analysis_started_at IS NOT NULL
            AND f.analysis_execution_id IS NOT NULL
            AND f.terminal_status IS NULL`,
      )
      if (Number(globalRows[0]?.total ?? 0) >= maxWorkers) {
        await this.recordCapacityWait(connection, row.id, 'analysis', 'global_limit', 'global', maxWorkers, null)
        await connection.commit()
        return 'capacity_waiting'
      }
      if (row.projeto_id != null) {
        const [projectRows] = await connection.query<Array<RowDataPacket & { total: number | string }>>(
          `SELECT COUNT(*) AS total
             FROM task_runtime_facts f
             INNER JOIN tarefas active_task ON active_task.id = f.tarefa_id
            WHERE f.analysis_started_at IS NOT NULL
              AND f.analysis_execution_id IS NOT NULL
              AND f.terminal_status IS NULL
              AND active_task.projeto_id = ?`,
          [row.projeto_id],
        )
        if (Number(projectRows[0]?.total ?? 0) >= maxWorkersPerProject) {
          await this.recordCapacityWait(connection, row.id, 'analysis', 'project_limit', 'project', maxWorkersPerProject, null)
          await connection.commit()
          return 'capacity_waiting'
        }
      }
      // Só resolve provider depois dos tetos gerais. Além de evitar trabalho
      // quando a vaga global já está ocupada, isso preserva a ordem histórica
      // das consultas para adaptadores legados sem configuração de projetos.
      // Política de cadeia (spec politica-capacidade-provider.md): percorre a
      // cadeia ANALYST por `ordem`, aplica min(global,provider) e troca de
      // provider quando saturado; provider não derivável com modelo habilitado
      // é bloqueio DURÁVEL, nunca isenção do gate. Cooldown de modelos ANALYST
      // não altera a semântica existente (continua de responsabilidade do
      // runner), portanto os pares entram na avaliação sem filtro de cooldown.
      let analysisProvider: string | null = null
      // Par reservado (task-p2-1239 subtarefa 2): o modelo selecionado pela
      // cadeia era descartado aqui — o runner de análise resolvia o modelo por
      // conta própria e todas as sessões concorrentes caíam no mesmo endpoint
      // (incidente 08/12 ~11:40). `analysisModel` é persistido junto do
      // provider no MESMA UPDATE condicional do claim (atômica preservada);
      // sem par selecionado (defer_chain/projeto sem cadeia) fica NULL e o
      // fluxo permanece idêntico ao anterior.
      let analysisModel: string | null = null
      if (row.projeto_id != null) {
        const [modelRows] = await connection.query<Array<RowDataPacket & { model: string | null; provider: string | null }>>(
          `SELECT selection.model, selection.provider
             FROM tarefas t JOIN projetos_captados pc ON pc.id = t.projeto_id
             LEFT JOIN project_model_selection selection
               ON selection.project_slug = pc.slug AND selection.tipo = 'ANALYST' AND selection.enabled = 1
            WHERE t.id = ? ORDER BY selection.ordem ASC`, [row.id],
        )
        const analysisChain: ProviderChainPair[] = modelRows
          .filter(modelRow => String(modelRow.model ?? '').trim())
          .map(modelRow => ({ model: String(modelRow.model).trim(), provider: modelRow.provider ?? null }))
        const chainSelection = await selectProviderChainPair(connection, analysisChain, 'analysis')
        if (chainSelection.kind === 'provider_limit') {
          await this.recordCapacityWait(connection, row.id, 'analysis', 'provider_limit', 'provider', chainSelection.limitValue ?? 0, chainSelection.provider)
          await connection.commit()
          return 'capacity_waiting'
        }
        if (chainSelection.kind === 'unresolved_provider') {
          console.warn(JSON.stringify({
            event: 'provider_config_unresolved', phase: 'analysis',
            taskId: String(row.external_id ?? row.id), models: chainSelection.models,
          }))
          await recordProviderConfigUnresolvedBlock(connection, this.realtime, {
            databaseTaskId: Number(row.id),
            taskId,
            phase: 'analysis',
            models: chainSelection.models,
            pool: this.pool,
            governedFailure: this.governedFailure,
          })
          await connection.commit()
          return 'capacity_waiting'
        }
        if (chainSelection.kind === 'selected') {
          analysisProvider = chainSelection.provider
          analysisModel = chainSelection.model
        }
      }
      // Gate de prioridade (task-p2-1224 subtarefa 2): tarefa COM funcionalidade
      // não toma a vaga de análise de espera SEM funcionalidade. Roda depois de
      // todos os checks de capacidade (setup gate, deploy_drain, global, project,
      // provider) — o adiamento nunca mascara um limite real. Waiter vivo :=
      // tarefa sem funcionalidade em espera de análise (flags capacity_wait_*),
      // viva (não terminal, não pausada, sem bloqueio ativo, sem análise em
      // curso) e com updated_at dentro de 40min (cobre o teto de backoff de
      // 30min; waiters obsoletos deixam de segurar a vaga — sem starvation
      // permanente). O hold é unidirecional: tarefa sem funcionalidade nunca é
      // adiada por este gate. TaskCoordinator requeue com backoff via
      // requeueForDeployRetry sem consumir attempt; waiters 'priority_hold' de
      // análise nunca entram em motor_execution_wait_queue (requeue por
      // mensagem), então os reconcilers level-triggered não precisam filtrar.
      if (row.funcionalidade_id != null) {
        const [waiterRows] = await connection.query<Array<RowDataPacket & { total: number | string }>>(
          `SELECT COUNT(*) AS total
             FROM tarefas t2
             INNER JOIN task_runtime_facts f2 ON f2.tarefa_id = t2.id
            WHERE t2.id <> ?
              AND t2.funcionalidade_id IS NULL
              AND f2.capacity_wait_phase = 'analysis'
              AND f2.capacity_wait_reason_code IS NOT NULL
              AND f2.terminal_status IS NULL
              AND t2.paused_at IS NULL
              AND f2.analysis_started_at IS NULL
              AND f2.analysis_execution_id IS NULL
              AND f2.updated_at >= DATE_SUB(NOW(), INTERVAL 40 MINUTE)
              AND NOT EXISTS (
                SELECT 1 FROM bloqueios b
                 WHERE b.tarefa_id = t2.id AND b.resolved_at IS NULL
              )`,
          [row.id],
        )
        if (Number(waiterRows[0]?.total ?? 0) > 0) {
          await this.recordCapacityWait(connection, row.id, 'analysis', 'priority_hold', 'global', 0, null)
          await connection.commit()
          return 'capacity_waiting'
        }
      }
      // cannotStart() proves the canonical pre-claim projection is planned;
      // keeping this read-free also preserves the claim's single atomic SQL
      // update as the only conditional write.
      const before = 'planned' as const

      await connection.query(
        `INSERT INTO task_runtime_facts (tarefa_id, created_at, updated_at)
         VALUES (?, NOW(), NOW())
         ON DUPLICATE KEY UPDATE tarefa_id = VALUES(tarefa_id)`,
        [row.id],
      )
      const [result] = await connection.query<ResultSetHeader>(
        `UPDATE task_runtime_facts
         SET analysis_started_at = NOW(), analysis_execution_id = ?, provider = ?, reserved_model = ?, clarification_pending_at = NULL,
             ${CAPACITY_WAIT_CLEAR_ASSIGNMENTS}, updated_at = NOW()
         WHERE tarefa_id = ? AND analysis_started_at IS NULL
           AND analysis_execution_id IS NULL AND terminal_status IS NULL`,
        [executionId, analysisProvider, analysisModel, row.id],
      )

      if (result.affectedRows !== 1) {
        await connection.rollback()
        return false
      }
      const after = 'analyzing' as const
      await this.realtime.append(connection, row.id, before, { after })
      await connection.commit()
      // Bug A (task-p2-1387): devolve o MESMO par que foi gravado no UPDATE
      // condicional acima (analysisProvider/analysisModel de
      // selectProviderChainPair) — sem query nova e sem segunda leitura dentro
      // da transação. Sem par selecionado, retorna o objeto com nulos (truthy,
      // preserva `if (!claimed)` / `claimed ? 'succeeded' : 'rejected'`).
      return { provider: analysisProvider, reservedModel: analysisModel }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  async releaseAnalysisClaim(taskId: string, executionId: string): Promise<void> {
    // task-p2-1359/2395 (c): a virada para `awaiting_clarification` de tarefa
    // nova se completa AQUI — `persistAnalysis` mantém o claim ativo (derivado
    // ainda 'analyzing' porque analysis_started_at está setado com zero
    // subtarefas) e é a limpa do claim que projeta a clarificação no resolver.
    // Fato e diff na MESMA transação; sem claim casado (affectedRows=0) nada
    // é emitido.
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [taskRows] = await connection.query<TaskRow[]>(
        `SELECT t.id FROM tarefas t
         INNER JOIN task_runtime_facts f ON f.tarefa_id = t.id
         WHERE (t.external_id = ? OR CAST(t.id AS CHAR) = ?)
           AND f.analysis_execution_id = ?
         LIMIT 1 FOR UPDATE`,
        [taskId, taskId, executionId],
      )
      const databaseTaskId = Number(taskRows[0]?.id ?? 0) || null
      const before = databaseTaskId != null
        ? await new DerivedTaskStatusResolver(connection).resolve(taskId)
        : null
      const [result] = await connection.query<ResultSetHeader>(
        `UPDATE task_runtime_facts f
         INNER JOIN tarefas t ON t.id = f.tarefa_id
         SET f.analysis_started_at = NULL,
             f.analysis_execution_id = NULL,
             f.reserved_model = NULL,
             f.updated_at = NOW()
         WHERE (t.external_id = ? OR CAST(t.id AS CHAR) = ?)
           AND f.analysis_execution_id = ?`,
        [taskId, taskId, executionId],
      )
      if (databaseTaskId != null && Number(result?.affectedRows ?? 0) > 0) {
        await this.realtime.append(connection, databaseTaskId, before!)
      }
      await connection.commit()
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  async acquireAnalysisLease(taskId: string, executionId: string, ttlMs: number): Promise<void> {
    const ttlSeconds = this.leaseSeconds(ttlMs)
    // Incidente 3672 (2026-12-07): em `INSERT ... SELECT` com JOIN, o MySQL resolve as
    // colunas do ON DUPLICATE KEY UPDATE também contra o field list do SELECT. Como
    // `task_runtime_facts` ganhou a coluna `provider` (politica de capacidade, 539b4e1b),
    // `provider` sem qualificação aqui colidia com `f.provider` do SELECT e a statement
    // inteira morria em ER_NON_UNIQ_ERROR 1052 ("Column 'provider' in field list is
    // ambiguous") — toda análise em retomada bloqueava. `f.reserved_model`
    // (task-p2-1239 subtarefa 2) entra no field list com nome próprio e o clause
    // NÃO atribui `model`, então nenhuma nova colisão nasce aqui: em INSERT o lease
    // já nasce semeado com o modelo reservado; em duplicate (re-novação do lease)
    // o `model` existente é preservado porque o runner grava o modelo efetivo da
    // sessão após a criação. As atribuições do clause que
    // referem a linha já gravada precisam do nome do alvo (`motor_active_executions.`);
    // `VALUES(provider)` continua apontando para o valor recém-selecionado.
    const [result] = await this.pool.query<ResultSetHeader>(
      `INSERT INTO motor_active_executions
         (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       SELECT ?, t.id, NULL, 'analysis', f.provider, f.reserved_model, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL ? SECOND)
         FROM tarefas t
         INNER JOIN task_runtime_facts f ON f.tarefa_id = t.id
        WHERE (t.external_id = ? OR CAST(t.id AS CHAR) = ?)
          AND f.analysis_execution_id = ?
        LIMIT 1
       ON DUPLICATE KEY UPDATE heartbeat_at = NOW(), expires_at = VALUES(expires_at), phase = 'analysis',
         motor_active_executions.provider = COALESCE(VALUES(provider), motor_active_executions.provider)`,
      [executionId, ttlSeconds, taskId, taskId, executionId],
    )
    if (result.affectedRows === 0) throw new Error(`Não foi possível adquirir lease de análise para ${taskId}`)
  }

  async heartbeatAnalysisLease(executionId: string, ttlMs: number): Promise<void> {
    const [result] = await this.pool.query<ResultSetHeader>(
      `UPDATE motor_active_executions
          SET heartbeat_at = NOW(), expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND)
        WHERE execution_id = ? AND phase = 'analysis'`,
      [this.leaseSeconds(ttlMs), executionId],
    )
    if (result.affectedRows !== 1) throw new Error(`Lease de análise ausente para ${executionId}`)
  }

  /**
   * task-p2-1381 subtarefa 2 — "Limites por provider": persiste o par EFETIVO
   * (provider/modelo) da sessão de análise em `task_runtime_facts` e no lease
   * vigente, para que `providerCapacityDecision` conte a vaga sob o provider
   * REAL em execução. Um fallback legítimo (erro/429/cooldown) troca o provider
   * depois da reserva; sem esta persistência o provider antigo segura um slot
   * fantasma e o provider efetivo fica sem contagem (limite violado).
   *
   * Atomicidade/corrida: o par efetivo é gravado por um ÚNICO UPDATE
   * condicional (`analysis_execution_id` = execução corrente e não terminal).
   * O claim (`claimAnalysis`) só casa linhas com `analysis_execution_id IS
   * NULL`/`analysis_started_at IS NULL`, estados mutuamente exclusivos com o
   * filtro daqui — não há corrida entre persistência e claim. O SELECT ... FOR
   * UPDATE serializa leituras concorrentes do mesmo fato e captura o par
   * reservado anterior (insumo do alerta `provider_model_mismatch`).
   *
   * O lease (`motor_active_executions`, lado da UNIÃO de `analysis_count`)
   * acompanha o fato: o provider antigo libera a vaga e a deduplicação por
   * `tarefa_id` da UNIÃO permanece íntegra (a mesma tarefa conta 1 no provider
   * efetivo, nunca 2).
   *
   * Fail-open para o chamador: lança em erro de banco (o chamador — wiring de
   * `onSessionCreated` no start — engole e loga, como `auditAnalyst`); não
   * toca em contadores nem em estado de tarefa além do par efetivo.
   */
  async persistEffectiveAnalysisPair(
    executionId: string,
    provider: string,
    model: string | null,
  ): Promise<{ applied: boolean; previousProvider: string | null; previousModel: string | null }> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query<Array<RowDataPacket & { provider: string | null; reserved_model: string | null }>>(
        `SELECT provider, reserved_model FROM task_runtime_facts
          WHERE analysis_execution_id = ? AND terminal_status IS NULL
          LIMIT 1 FOR UPDATE`,
        [executionId],
      )
      if (!rows[0]) {
        await connection.commit()
        return { applied: false, previousProvider: null, previousModel: null }
      }
      const previousProvider = rows[0].provider == null ? null : String(rows[0].provider)
      const previousModel = rows[0].reserved_model == null ? null : String(rows[0].reserved_model)
      await connection.query<ResultSetHeader>(
        `UPDATE task_runtime_facts
            SET provider = ?, reserved_model = ?, updated_at = NOW()
          WHERE analysis_execution_id = ? AND terminal_status IS NULL`,
        [provider, model, executionId],
      )
      await connection.query<ResultSetHeader>(
        `UPDATE motor_active_executions
            SET provider = ?, model = COALESCE(?, model)
          WHERE execution_id = ? AND phase = 'analysis'`,
        [provider, model, executionId],
      )
      await connection.commit()
      return { applied: true, previousProvider, previousModel }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  async releaseAnalysisLease(executionId: string): Promise<void> {
    await this.pool.query('DELETE FROM motor_active_executions WHERE execution_id = ? AND phase = \'analysis\'', [executionId])
  }

  async persistAnalysis(taskId: string, executionId: string, outcome: AnalysisOutcome): Promise<void> {
    const connection = await this.pool.getConnection()
    let createdSubtaskIds: number[] = []
    let committedTaskId: number | null = null
    // task-p2-1298/2212 (B6): fatos de histórico pendentes de projeção
    // realtime (history.entry.created) — enfileirados dentro do tx,
    // projetados só após o commit (invariante 5 do contrato realtime).
    const pendingHistoryProjections: Array<{
      insertId: number
      taskId: number
      tarefaExternalId: string
      evento: string
      ator: string
      origem: string
      payload: unknown
    }> = []
    try {
      await connection.beginTransaction()
      const [taskRows] = await connection.query<TaskRow[]>(
        `SELECT t.id, t.tipo, t.external_id, t.projeto_id, pmc.repo_path, pmc.project_layout, pmc.deploy_kind FROM tarefas t
         INNER JOIN task_runtime_facts f ON f.tarefa_id = t.id
         LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id = t.projeto_id
         WHERE (t.external_id = ? OR CAST(t.id AS CHAR) = ?)
           AND f.analysis_execution_id = ?
         LIMIT 1 FOR UPDATE`,
        [taskId, taskId, executionId],
      )
      const databaseTaskId = taskRows[0]?.id
      if (!databaseTaskId) throw new Error(`Claim de análise não encontrado para ${taskId}`)
      committedTaskId = databaseTaskId
      // persistAnalysis is invoked only after a successful analysis claim.
      const before = 'analyzing' as const

      if (outcome.kind === 'questions') {
        // task-p2-1359/2395 (c): previousStatus vem do resolver no início da
        // transação (nunca do literal) — em retomada com subtarefas o derivado
        // antes das escritas pode ser 'ready'/'deployed', não 'analyzing'.
        const beforeQuestions = await new DerivedTaskStatusResolver(connection).resolve(taskId)
        const chatText = JSON.stringify({ summary: outcome.summary, questions: outcome.questions })
        const createdAt = new Date().toISOString()
        const [chatInsert] = await connection.query<ResultSetHeader>(
          `INSERT INTO tarefa_chats (tarefa_id, role, texto, created_at)
           VALUES (?, 'analyst', ?, NOW())`,
          [databaseTaskId, chatText],
        )
        await this.realtime.appendChatMessage(connection, databaseTaskId, {
          id: Number(chatInsert.insertId), role: 'analyst', texto: chatText, createdAt,
        })
        await connection.query(
          `UPDATE task_runtime_facts
             SET clarification_pending_at = NOW(), updated_at = NOW()
           WHERE tarefa_id = ?`,
          [databaseTaskId],
        )
        // task-p2-1359/2395 (c): pergunta do analista é fato de status
        // (→ awaiting_clarification quando o resolver já projeta a virada —
        // ex.: tarefa com subtarefas de uma retomada). Append no MESMO commit;
        // tarefa nova em `analyzing` não muda o derivado e nenhum evento é
        // emitido (diff puro, sem evento espúrio).
        await this.realtime.append(connection, databaseTaskId, beforeQuestions)
        // Checkpoint de clarificação (task-p2-1040): rodadas anteriores são
        // superadas e a rodada atual fica vinculada à sessão/executionId para
        // retomada incremental. Append-only: nada é apagado.
        await supersedePendingClarificationCheckpoints(connection, databaseTaskId)
        await insertClarificationCheckpoint(connection, {
          tarefaId: databaseTaskId,
          executionId,
          outcome: { summary: outcome.summary, questions: outcome.questions },
        })
      } else if (outcome.kind === 'verification') {
        await supersedePendingClarificationCheckpoints(connection, databaseTaskId)
        if (String(taskRows[0]?.external_id ?? taskId).startsWith('setup-')) {
          // (setup-hardening 2026-12-04, incidente marketingglobal) O slug é SEMPRE
          // derivado de external_id; taskId numérico só entra como fallback legado
          // (logado) quando external_id está ausente — antes, String(taskId)
          // gravava setup_status no slug errado quando a claim vinha por id.
          const setupExternalId = String(taskRows[0]?.external_id ?? '').trim()
          let projectSlug: string
          if (setupExternalId) {
            projectSlug = setupExternalId.replace(/^setup-/, '')
          } else {
            projectSlug = String(taskId).replace(/^setup-/, '')
            console.warn(`[persistAnalysis] tarefa setup sem external_id — fallback de slug para taskId '${projectSlug}' (legado)`)
          }
          // Guarda de idempotência (setup-hardening): re-avaliação NÃO pode reverter
          // um 'verified' antigo por evidência tardia/fraca (o sweeper mitigava, mas
          // gerava churn e falso negativo transitorio na tela). Lê o estado atual na
          // MESMA transação; linha ausente/projeto null segue o comportamento atual.
          let setupAlreadyVerified = false
          if (taskRows[0]?.projeto_id != null) {
            const [statusRows] = await connection.query<Array<RowDataPacket & { setup_status: string | null }>>(
              `SELECT setup_status FROM projetos_captados WHERE id = ? FOR UPDATE`,
              [Number(taskRows[0].projeto_id)],
            )
            setupAlreadyVerified = statusRows[0]?.setup_status === 'verified'
          }
          if (setupAlreadyVerified) {
            console.warn(`[persistAnalysis] setup-${projectSlug} ja verified — re-avaliacao ignorada (external_id '${setupExternalId || taskId}')`)
          } else {
            // Evidência robusta (setup-hardening): mesma seleção do
            // SetupCompletionConsumer — aceita JSON embutido em prosa
            // (parseJsonObjectCandidates) e promove o PRIMEIRO candidato com
            // smoke_test válido, não o primeiro JSON parseável. task-p2-1429:
            // standalone com deploy_kind='manual' dispensa smoke — checklist
            // standalone válido sem smoke_test também promove o candidato
            // (isValidSetupEvidenceCandidate, mesma regra do consumer).
            const smokeWaived = setupSmokeTestWaived(taskRows[0]?.project_layout ?? 'monorepo', taskRows[0]?.deploy_kind ?? null)
            let candidate: unknown = null
            for (const value of outcome.evidence) {
              for (const parsed of parseJsonObjectCandidates(value)) {
                if (isValidSetupEvidenceCandidate(parsed, { smokeTestWaived: smokeWaived })) {
                  candidate = parsed
                  break
                }
              }
              if (candidate !== null) break
            }
            // task-p2-1072: o setup só vira `verified` quando a evidência JSON E
            // os artefatos em disco (docs/CONTEXTO-ANALISTA.md, exigido pelo
            // preflight do ConsoleAnalystRunner) passam. Sem isso, tarefas
            // dependentes são liberadas para falhar no preflight (caso 1020→1063).
            let gate: SetupGateResult
            try {
              const projectDir = await this.resolveSetupProjectDir(taskRows[0]?.repo_path ?? null, projectSlug, taskRows[0]?.project_layout ?? 'monorepo')
              gate = await validateSetupCompletion({
                evidence: candidate,
                projectDir,
                layout: taskRows[0]?.project_layout ?? 'monorepo',
                deployKind: taskRows[0]?.deploy_kind ?? null,
              })
            } catch (error) {
              gate = { ok: false, reasons: [error instanceof Error ? error.message : String(error)] }
            }
            if (!gate.ok) {
              await connection.query(
                `UPDATE projetos_captados SET setup_status='failed', setup_error=?, updated_at=NOW()
                  WHERE id=?`, [`Setup rejeitado pelo gate: ${gate.reasons.join('; ')}`, taskRows[0]?.projeto_id],
              )
              throw new Error(`Setup rejeitado pelo gate: ${gate.reasons.join('; ')}`)
            }
            await connection.query(
              `UPDATE projetos_captados SET setup_status='verified', setup_error=NULL,
                      setup_verified_at=NOW(), setup_evidence=?, updated_at=NOW()
                WHERE slug = ?`, [JSON.stringify(gate.evidence), projectSlug],
            )
            await this.releaseProjectTasksAfterSetup(connection, Number(taskRows[0]?.projeto_id), projectSlug)
          }
        }
        // Veredito cross-project (task-p2-1047, caso 1029): com routing, cria a
        // tarefa proposta no projeto de destino na MESMA transação (pausada,
        // com vínculo de origem em tarefa_eventos nas duas tarefas, external_id
        // determinístico). Destino inválido → degrada para alerta no chat da
        // origem, sem falhar a análise.
        const originExternalId = String(taskRows[0]?.external_id ?? taskId)
        let routingResult: VerificationRoutingResult | null = null
        if (outcome.routing) {
          routingResult = await applyVerificationRouting(connection, {
            originDatabaseTaskId: databaseTaskId,
            originExternalId,
            originProjectId: taskRows[0]?.projeto_id != null ? Number(taskRows[0].projeto_id) : null,
            routing: outcome.routing,
            verdict: outcome.verdict,
            summary: outcome.summary,
            evidence: outcome.evidence,
          })
          // task-p2-1298/2212 (B6): vínculos de origem (history.entry.created
          // nas duas tarefas) — projeção agendada para após o commit.
          if (routingResult?.status === 'created' || routingResult?.status === 'existing') {
            const eventIds = routingResult.eventIds
            const routingPayload = {
              routedTaskId: routingResult.routedTaskId,
              routedTaskExternalId: routingResult.routedTaskExternalId,
              targetProjectId: routingResult.targetProjectId,
              targetProjectSlug: routingResult.targetProjectSlug,
              verdict: typeof outcome.verdict === 'string' ? outcome.verdict.slice(0, 500) : null,
            }
            if (eventIds?.origin != null) {
              pendingHistoryProjections.push({
                insertId: eventIds.origin,
                taskId: databaseTaskId,
                tarefaExternalId: originExternalId,
                evento: 'verification_routing',
                ator: 'motor-v3',
                origem: 'motor',
                payload: routingPayload,
              })
            }
            if (eventIds?.destination != null) {
              pendingHistoryProjections.push({
                insertId: eventIds.destination,
                taskId: routingResult.routedTaskId,
                tarefaExternalId: routingResult.routedTaskExternalId,
                evento: 'verification_routing_origin',
                ator: 'motor-v3',
                origem: 'motor',
                payload: {
                  originTaskId: databaseTaskId,
                  originExternalId,
                  verdict: typeof outcome.verdict === 'string' ? outcome.verdict.slice(0, 500) : null,
                },
              })
            }
          }
        }
        // Mensagem legível (markdown) no chat da origem em vez de JSON bruto,
        // com INSERT idempotente por marcador (padrão blockerChatAlert.ts):
        // redelivery da mesma análise não duplica a mensagem.
        const createdAt = new Date().toISOString()
        const chatMessage = await insertVerificationChatMessage(
          connection, databaseTaskId, originExternalId,
          { verdict: outcome.verdict, summary: outcome.summary, evidence: outcome.evidence },
          routingResult,
        )
        if (chatMessage) {
          await this.realtime.appendChatMessage(connection, databaseTaskId, {
            id: chatMessage.id, role: 'assistant', texto: chatMessage.texto, createdAt,
          })
        }
        // task-p2-1059: o veredito que encerra a tarefa é transição terminal —
        // limpa os 8 flags capacity_wait_* na mesma escrita.
        await connection.query(
          `INSERT INTO task_runtime_facts
             (tarefa_id, terminal_status, terminal_at, integration_confirmed_at, created_at, updated_at)
           VALUES (?, 'completed', NOW(), NOW(), NOW(), NOW())
           ON DUPLICATE KEY UPDATE terminal_status='completed', terminal_at=NOW(),
             integration_confirmed_at=NOW(), ${CAPACITY_WAIT_CLEAR_ASSIGNMENTS}, updated_at=NOW()`,
          [databaseTaskId],
        )
        await this.realtime.append(connection, databaseTaskId, before, { after: 'closed' })
      } else {
        await supersedePendingClarificationCheckpoints(connection, databaseTaskId)
        const [existing] = await connection.query<RowDataPacket[]>(
          'SELECT id FROM subtarefas WHERE tarefa_id = ? LIMIT 1 FOR UPDATE', [databaseTaskId],
        )
        if (existing.length === 0) {
          const ids = new Map<number, number>()
          for (const subtask of outcome.subtasks) {
            const [result] = await connection.query<ResultSetHeader>(
              `INSERT INTO subtarefas
                (tarefa_id, seq, titulo, scope, acceptance_criteria, deliverables, requirements_covered, depends_on_subtask_ids, completion_kind, status, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NOW(), NOW())`,
              [databaseTaskId, subtask.seq, subtask.titulo, subtask.scope,
                JSON.stringify(subtask.acceptanceCriteria), JSON.stringify(subtask.deliverables),
                JSON.stringify(subtask.requirementsCovered), JSON.stringify([]), subtask.completionKind],
            )
            ids.set(subtask.seq, result.insertId)
            createdSubtaskIds.push(result.insertId)
            if (subtask.completionKindInference) {
              const [eventoResult] = await connection.query<ResultSetHeader>(
                `INSERT INTO tarefa_eventos (tarefa_id, tarefa_external_id, evento, ator, origem, payload, created_at)
                 VALUES (?, ?, 'completion_kind_inferred', 'motor-v3', 'motor', ?, NOW())`,
                [databaseTaskId, taskId, JSON.stringify({
                  subtask: { seq: subtask.seq, titulo: subtask.titulo },
                  completionKind: subtask.completionKind,
                  reason: subtask.completionKindInference.reason,
                })],
              )
              // task-p2-1298/2212 (B6): projeção realtime do fato já persistido
              // — agendada para após o commit (best-effort).
              if (eventoResult?.insertId != null) {
                pendingHistoryProjections.push({
                  insertId: Number(eventoResult.insertId),
                  taskId: databaseTaskId,
                  tarefaExternalId: taskId,
                  evento: 'completion_kind_inferred',
                  ator: 'motor-v3',
                  origem: 'motor',
                  payload: {
                    subtask: { seq: subtask.seq, titulo: subtask.titulo },
                    completionKind: subtask.completionKind,
                    reason: subtask.completionKindInference.reason,
                  },
                })
              }
            }
          }
          for (const subtask of outcome.subtasks) {
            const dependencyIds = subtask.dependsOn.map(seq => ids.get(seq)).filter((id): id is number => Boolean(id))
            await connection.query(
              `UPDATE subtarefas SET depends_on_subtask_id = ?, depends_on_subtask_ids = ?
               WHERE tarefa_id = ? AND seq = ?`,
              [dependencyIds[0] ?? null, JSON.stringify(dependencyIds), databaseTaskId, subtask.seq],
            )
          }
          await connection.query('UPDATE tarefas SET plan_coverage = ? WHERE id = ?', [JSON.stringify(outcome.coverage), databaseTaskId])
          const afterPlan = 'ready' as const
          for (const subtaskId of createdSubtaskIds) {
            await this.realtime.append(connection, databaseTaskId, before, {
              type: 'subtask.created', subtaskId, subtaskStatus: 'pending', after: before,
            })
          }
          await this.realtime.append(connection, databaseTaskId, before, { after: afterPlan })
        }
      }
      await connection.commit()
      // task-p2-1298/2212 (B6): projeção realtime dos fatos de histórico já
      // commitados (best-effort; nunca antes do commit — invariante 5).
      for (const fato of pendingHistoryProjections) {
        await this.projetarHistorico(fato)
      }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  private async lockTask(connection: PoolConnection, taskId: string): Promise<TaskRow | null> {
    const [rows] = await connection.query<TaskRow[]>(`
      SELECT
        t.id, t.external_id, t.projeto_id, t.funcionalidade_id, t.paused_at, t.auto_start, pc.setup_status,
        pmc.id IS NOT NULL AS motor_config_present,
        f.analysis_started_at, f.analysis_execution_id, f.terminal_status,
        (SELECT COUNT(*) FROM subtarefas s WHERE s.tarefa_id = t.id) AS subtask_count,
        (SELECT COUNT(*) FROM bloqueios b
          WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL) AS blocked_count
      FROM tarefas t
      LEFT JOIN projetos_captados pc ON pc.id = t.projeto_id
      LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id = t.projeto_id
      LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
      WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ?
      LIMIT 1
      FOR UPDATE
    `, [taskId, taskId])
    return rows[0] ?? null
  }

  private cannotStart(row: Pick<TaskRow, 'paused_at' | 'analysis_started_at' | 'analysis_execution_id' | 'terminal_status' | 'subtask_count' | 'blocked_count'>): boolean {
    return row.paused_at != null
      || row.analysis_started_at != null
      || row.analysis_execution_id != null
      || row.terminal_status != null
      || Number(row.subtask_count) > 0
      || Number(row.blocked_count) > 0
  }

  /**
   * Gate de execução (task-p2-1056 subtarefa 6): tarefa de projeto com
   * setup_status != 'verified' NÃO é despachada — exceto as tarefas do próprio
   * setup (external_id 'setup-*'), que são justamente quem verifica o projeto.
   * Cobre o despacho em geral (não apenas auto_start, como na versão anterior).
   * Tarefas sem projeto (projeto_id NULL) não passam pelo gate. A retenção é
   * espera de capacidade (recordCapacityWait 'setup_not_verified'), NUNCA
   * bloqueio/falha — ver docs/TAXONOMIA-ERROS-MOTOR.md.
   */
  private setupBlocksTask(row: Pick<TaskRow, 'projeto_id' | 'setup_status' | 'external_id'>): boolean {
    return row.projeto_id != null
      && !String(row.external_id ?? '').startsWith('setup-')
      && row.setup_status !== 'verified'
  }

  // DECISÃO (task-p2-1056 subtarefa 6): persistSetupBlock (INSERT em bloqueios
  // com reason 'setup_not_verified') foi REMOVIDO — violava a taxonomia de
  // erros (bloqueio é exclusivo do caminho 'work'). Bloqueios legados abertos
  // 'setup_not_verified:%' são resolvidos de forma idempotente pela migration
  // projects/gerenteagentes/migrations/0099_setup_gate_legacy_block_cleanup.sql
  // (UPDATE ... SET resolved_at=NOW(); re-execução é no-op). A liberação via
  // releaseProjectTasksAfterSetup permanece como rede de segurança para
  // registros legados e retomada imediata após a verificação do setup.

  // (task-p2-1056 subtarefa 6) a liberação de tarefas retidas pelo setup está
  // documentada em releaseProjectTasksAfterSetup.
  // ==========================================================================
  // ClarificationCheckpointStore (task-p2-1040) — retomada incremental da
  // análise após clarificação, com fencing por executionId e auditoria.
  // ==========================================================================

  async findPendingClarificationCheckpoint(taskId: string): Promise<ClarificationCheckpointRecord | null> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT c.id, c.round_number, c.session_key, c.runtime_session_id, c.model, c.model_attempt,
              c.analysis_attempt_id, c.analysis_execution_id, c.questions, c.summary,
              COALESCE(t.external_id, CAST(t.id AS CHAR)) AS task_external_id
         FROM analysis_clarification_checkpoints c
        INNER JOIN tarefas t ON t.id = c.tarefa_id
        WHERE (t.external_id = ? OR CAST(t.id AS CHAR) = ?)
          AND c.status = 'awaiting_response'
        ORDER BY c.round_number DESC, c.id DESC
        LIMIT 1`,
      [taskId, taskId],
    )
    const row = rows[0]
    if (!row) return null
    return {
      id: Number(row.id),
      taskId: String(row.task_external_id),
      roundNumber: Number(row.round_number ?? 1),
      sessionKey: row.session_key != null ? String(row.session_key) : null,
      runtimeSessionId: row.runtime_session_id != null ? String(row.runtime_session_id) : null,
      model: row.model != null ? String(row.model) : null,
      modelAttempt: Number(row.model_attempt ?? 1),
      analysisAttemptId: row.analysis_attempt_id != null ? String(row.analysis_attempt_id) : null,
      analysisExecutionId: String(row.analysis_execution_id),
      questions: parseCheckpointQuestions(row.questions),
      summary: row.summary != null ? String(row.summary) : null,
    }
  }

  async claimClarificationCheckpoint(checkpointId: number, resumeExecutionId: string, answerChatMessageId: number | null): Promise<boolean> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT status FROM analysis_clarification_checkpoints WHERE id = ? FOR UPDATE',
        [checkpointId],
      )
      const status = rows[0]?.status != null ? String(rows[0].status) : null
      if (status !== 'awaiting_response' && status !== 'answered') {
        await connection.rollback()
        return false
      }
      // `answered` é re-reivindicável: cobre o retry do broker e o restart do
      // Motor entre a reivindicação e a conclusão da retomada. O fencing fica
      // no registro do resumeExecutionId mais recente.
      await connection.query(
        `UPDATE analysis_clarification_checkpoints
            SET status = 'answered',
                resume_execution_id = ?,
                answer_chat_message_id = COALESCE(?, answer_chat_message_id),
                answered_at = COALESCE(answered_at, NOW()),
                updated_at = NOW()
          WHERE id = ?`,
        [resumeExecutionId, answerChatMessageId, checkpointId],
      )
      await connection.commit()
      return true
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  async consumeClarificationCheckpoint(checkpointId: number, resumeExecutionId: string): Promise<void> {
    await this.pool.query(
      `UPDATE analysis_clarification_checkpoints
          SET status = 'consumed', consumed_at = NOW(), updated_at = NOW()
        WHERE id = ? AND resume_execution_id = ? AND status = 'answered'`,
      [checkpointId, resumeExecutionId],
    )
  }

  async findClarificationAnswer(taskId: string, chatMessageId?: number | null): Promise<ClarificationAnswer | null> {
    if (chatMessageId != null) {
      const [rows] = await this.pool.query<RowDataPacket[]>(
        `SELECT c.id, c.texto
           FROM tarefa_chats c
          INNER JOIN tarefas t ON t.id = c.tarefa_id
          WHERE (t.external_id = ? OR CAST(t.id AS CHAR) = ?)
            AND c.id = ? AND c.role = 'user'
          LIMIT 1`,
        [taskId, taskId, chatMessageId],
      )
      if (rows[0]) return { chatMessageId: Number(rows[0].id), texto: String(rows[0].texto ?? '') }
    }
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT c.id, c.texto
         FROM tarefa_chats c
        INNER JOIN tarefas t ON t.id = c.tarefa_id
        WHERE (t.external_id = ? OR CAST(t.id AS CHAR) = ?)
          AND c.role = 'user'
        ORDER BY c.id DESC
        LIMIT 1`,
      [taskId, taskId],
    )
    if (!rows[0]) return null
    return { chatMessageId: Number(rows[0].id), texto: String(rows[0].texto ?? '') }
  }

  /** Libera registros LEGADOS retidos por bloqueio 'setup_not_verified' e
   * reemite o comando de análise de forma durável. Com o gate de capacidade
   * (task-p2-1056 subtarefa 6) nenhum bloqueio novo é criado; as tarefas em
   * espera já estão no loop de re-enfileiramento com backoff e retomam sozinhas
   * após o setup verificado. Mantido idempotente para limpar histórico. */
  private async releaseProjectTasksAfterSetup(connection: PoolConnection, projectId: number, projectSlug: string): Promise<void> {
    if (!Number.isInteger(projectId) || projectId <= 0) return
    const [rows] = await connection.query<Array<RowDataPacket & { id: number; external_id: string | null }>>(
      `SELECT t.id, t.external_id
         FROM tarefas t
        WHERE t.projeto_id = ? AND t.auto_start = 1
          AND t.external_id IS NOT NULL
          AND t.external_id <> ?
          AND EXISTS (
            SELECT 1 FROM bloqueios b
             WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL
               AND b.block_reason LIKE 'setup_not_verified:%'
          )`, [projectId, `setup-${projectSlug}`],
    )
    for (const row of rows) {
      await connection.query(
        `UPDATE bloqueios SET resolved_at=NOW()
          WHERE tarefa_id=? AND resolved_at IS NULL AND block_reason LIKE 'setup_not_verified:%'`, [row.id],
      )
      const message = createQueueMessage({
        type: 'TASK_RESUME_REQUESTED', taskId: String(row.external_id), executionId: `setup-approved-${projectSlug}-${row.id}`,
        payload: { reason: 'project_setup_verified', projectSlug },
      })
      await insertOutboxMessage(connection, message, 'motor.commands')
    }
  }

  /**
   * task-p2-1072: resolve o diretório do projeto alvo do gate de artefatos de
   * setup (`<repoRoot>/projects/<slug>`, com mapeamento cross-container).
   * Implementação única compartilhada em `setup/ProjectSetupGate.ts` — a mesma
   * função é usada pelo SetupCompletionConsumer/SetupCompletionSweeper.
   */
  private async resolveSetupProjectDir(repoPath: string | null, projectSlug: string, layout: 'monorepo' | 'standalone' = 'monorepo'): Promise<string> {
    return resolveSetupProjectDirShared(repoPath, projectSlug, layout)
  }

  /**
   * Modo urgente (Fase B): garante que uma tarefa urgente tenha UMA subtarefa
   * sintética (seq 1, completion_kind='code_change') sem passar pela análise.
   * Idempotente: reentregas detectam o plano existente e não duplicam linhas.
   * A subtarefa nasce `pending` — o claim canônico (`reserveNextSubtask`) a
   * leva a `running` mantendo o gate de capacidade de provider intacto.
   */
  async ensureUrgentPlan(taskId: string): Promise<{ subtaskCount: number; created: boolean }> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query<TaskRow[]>(
        `SELECT t.id, t.external_id, t.titulo, t.descricao,
                (SELECT COUNT(*) FROM subtarefas s WHERE s.tarefa_id = t.id) AS subtask_count
           FROM tarefas t
          WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ?
          LIMIT 1 FOR UPDATE`,
        [taskId, taskId],
      )
      const row = rows[0]
      if (!row) throw new Error(`Tarefa urgente não encontrada: ${taskId}`)
      const existing = Number(row.subtask_count ?? 0)
      if (existing > 0) {
        await connection.commit()
        return { subtaskCount: existing, created: false }
      }
      const titulo = String(row.titulo ?? '')
      const descricao = String(row.descricao ?? '')
      await connection.query<ResultSetHeader>(
        `INSERT INTO subtarefas
          (tarefa_id, seq, titulo, scope, acceptance_criteria, deliverables, requirements_covered, depends_on_subtask_ids, completion_kind, status, created_at, updated_at)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?, 'code_change', 'pending', NOW(), NOW())`,
        [
          row.id,
          `URGENTE: ${titulo}`,
          descricao || titulo,
          JSON.stringify(['Alteração entregue diretamente na branch-base com build e typecheck verdes, sem etapas intermediárias de análise/verificação.']),
          JSON.stringify(['Commit pushado na branch de trabalho + deploy de urgência concluído.']),
          JSON.stringify([]),
          JSON.stringify([]),
        ],
      )
      await connection.commit()
      return { subtaskCount: 1, created: true }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  private mapTask(row: TaskRow): TaskSnapshot {
    const terminal = row.terminal_status != null
    const paused = row.paused_at != null
    const status = terminal
      ? this.mapStatus(row.terminal_status)
      : paused
        ? 'paused'
        : row.analysis_started_at != null
          ? 'running'
          : 'planned'
    return {
      taskId: String(row.external_id ?? row.id),
      title: String(row.titulo ?? ''),
      description: String(row.descricao ?? ''),
      taskType: String(row.tipo ?? 'desenvolvimento'),
      agentId: String(row.agente_id ?? ''),
      projectSlug: row.project_slug ? String(row.project_slug) : null,
      repoPath: String(row.repo_path ?? ''),
      projectLayout: row.project_layout === 'standalone' ? 'standalone' : 'monorepo',
      status,
      paused,
      terminal,
      analysisStartedAt: row.analysis_started_at ? new Date(row.analysis_started_at).toISOString() : null,
      analysisExecutionId: row.analysis_execution_id ? String(row.analysis_execution_id) : null,
      // Projeção opcional do par reservado (task-p2-1239 subtarefa 2): só
      // materializa quando o SELECT projeta as colunas (fixtures legados válido).
      ...(row.provider !== undefined ? { reservedProvider: row.provider === null ? null : String(row.provider) } : {}),
      ...(row.reserved_model !== undefined ? { reservedModel: row.reserved_model === null ? null : String(row.reserved_model) } : {}),
      subtaskCount: Number(row.subtask_count ?? 0),
      // Projeção opcional (incidente 27/11): colunas ausentes em SELECTs/
      // fixtures legados NÃO devem materializar campos no snapshot.
      ...(row.projeto_id !== undefined ? { projetoId: row.projeto_id === null ? null : Number(row.projeto_id) } : {}),
      ...(row.motor_config_present !== undefined ? { motorConfigPresent: Number(row.motor_config_present) > 0 } : {}),
      ...(row.urgente !== undefined ? { urgente: Number(row.urgente) > 0 } : {}),
    }
  }

  private capacityWait(row: TaskRow): CapacityWaitProjection | null {
    // Guarda defensiva (task-p2-1059): tarefa terminal NUNCA projeta espera de
    // capacidade, mesmo com flags capacity_wait_* residuais no banco
    // (incidentes 1023/1047: ampulheta visível em tarefa concluída/deployada).
    if (row.terminal_status != null) return null
    if (!row.capacity_wait_phase || !row.capacity_wait_reason_code || !row.capacity_wait_limit_scope || row.capacity_wait_limit_value == null) return null
    return {
      phase: row.capacity_wait_phase,
      reasonCode: row.capacity_wait_reason_code,
      limitScope: row.capacity_wait_limit_scope,
      limitValue: Number(row.capacity_wait_limit_value),
      provider: row.capacity_wait_provider ? String(row.capacity_wait_provider) : null,
      retryAt: row.capacity_wait_retry_at ? new Date(row.capacity_wait_retry_at).toISOString() : null,
      // Sub-motivo do gate 'setup_not_verified' (omitido quando ausente —
      // projeções legadas permanecem byte-a-byte compatíveis).
      ...(row.capacity_wait_setup_state ? { setupState: row.capacity_wait_setup_state } : {}),
      ...(row.capacity_wait_setup_error != null ? { setupError: String(row.capacity_wait_setup_error) } : {}),
      ...(row.capacity_wait_detail != null ? { detail: String(row.capacity_wait_detail) } : {}),
    }
  }

  /**
   * task-p2-1272/2122 — motivo persistido da última retenção de claim
   * (`task_runtime_facts.capacity_wait_reason_code`). Lido pelo TaskCoordinator
   * logo após o commit de um `capacity_waiting` para o espelho canônico no
   * chat (`DEPLOY_DRAIN_MODE`). Sem linha/sem motivo/erro de leitura = `null`
   * (nunca derruba o fluxo de claim).
   */
  async getCapacityWaitReason(taskId: string): Promise<string | null> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { reason: string | null }>>(
        `SELECT f.capacity_wait_reason_code AS reason
           FROM tarefas t
           JOIN task_runtime_facts f ON f.tarefa_id = t.id
          WHERE (t.external_id = ? OR CAST(t.id AS CHAR) = ?)
          LIMIT 1`,
        [taskId, taskId],
      )
      const reason = rows[0]?.reason
      return typeof reason === 'string' && reason.trim() ? reason.trim() : null
    } catch {
      return null
    }
  }

  private async recordCapacityWait(
    connection: PoolConnection, taskId: number, phase: 'analysis' | 'development',
    reasonCode: 'global_limit' | 'project_limit' | 'provider_limit' | 'setup_not_verified' | 'deploy_drain' | 'deploy_swap' | 'priority_hold',
    limitScope: 'global' | 'project' | 'provider', limitValue: number, provider: string | null,
    setupHold?: SetupGateHold | null,
  ): Promise<void> {
    await connection.query(
      `INSERT INTO task_runtime_facts (tarefa_id, created_at, updated_at)
       VALUES (?, NOW(), NOW()) ON DUPLICATE KEY UPDATE tarefa_id = VALUES(tarefa_id)`, [taskId],
    )
    // capacity_wait_since/capacity_wait_alert_at: o relógio e o alerta único
    // sobrevivem a reentradas pelo MESMO motivo; troca de motivo reinicia ambos
    // (mesmo padrão de DevelopmentExecutionRepository.recordCapacityWait).
    // As colunas de sub-motivo (setup_state/setup_error/detail) carregam o
    // diagnóstico rico do gate 'setup_not_verified' e são nullificadas para os
    // demais motivos.
    await connection.query(
      `UPDATE task_runtime_facts
          SET capacity_wait_since = IF(capacity_wait_reason_code <=> ? AND capacity_wait_since IS NOT NULL, capacity_wait_since, NOW()),
              capacity_wait_alert_at = IF(capacity_wait_reason_code <=> ?, capacity_wait_alert_at, NULL),
              capacity_wait_phase=?, capacity_wait_reason_code=?,
              capacity_wait_limit_scope=?, capacity_wait_limit_value=?, capacity_wait_provider=?,
              capacity_wait_setup_state=?, capacity_wait_setup_error=?, capacity_wait_detail=?,
              updated_at=NOW()
        WHERE tarefa_id=?`,
      [reasonCode, reasonCode, phase, reasonCode, limitScope, limitValue, provider,
       setupHold?.state ?? null, setupHold?.error ?? null, setupHold?.detail ?? null, taskId],
    )
  }

  private mapStatus(value: string | null): TaskLifecycleStatus {
    switch (String(value ?? '').toLowerCase()) {
      case 'running': return 'running'
      case 'paused': return 'paused'
      case 'blocked': return 'blocked'
      case 'cancelled': case 'canceled': return 'cancelled'
      case 'completed': case 'done': case 'verified': return 'completed'
      case 'failed': case 'error': return 'failed'
      default: return 'planned'
    }
  }

  private leaseSeconds(ttlMs: number): number {
    return Math.max(1, Math.ceil(ttlMs / 1000))
  }
}
