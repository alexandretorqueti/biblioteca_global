/**
 * Repositório de deploy — desde a task-p2-1272 abriga os dois portões do
 * dreno com fila de integração (doc viva: `docs/DRENO-FILA-INTEGRACAO.md`
 * do projeto). Com `motor.deploy.drain.integrationQueue` ativa,
 * `deployClearance`/`pipelineDrainBlockers` NÃO esperam execuções DEV longas:
 * o lote é composto pelo snapshot atual da base (permanecem os gates de
 * monitor e correções em aberto) e verifieds da janela crítica viram linhas
 * `held` em `motor_held_integrations`, persistidas na MESMA transação de
 * `continueAfterPreDeployGate` (`holdIntegration`) e reaplicadas pelo
 * `HeldIntegrationQueueReconciler` na primeira janela livre. Os leases da
 * janela (`global:deploy-swap` + chaves por membro em
 * `motor_queue_leadership`) são liberados em todos os chokepoints terminais,
 * protegidos por `windowReleaseEnabled()` (contrato antigo sem wiring ⇒ zero
 * queries extras). Flag desligada/ilegível = comportamento legado
 * byte a byte; lock stale = fallback legado, nunca deploy pela metade (R7).
 */
import { randomUUID } from 'node:crypto'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
// Fonte única do predicado de ociosidade (task-p2-1385/2465): este repositório
// e o gate pipeline_idle do PostDeployVerifier compartilham a MESMA decisão.
import { isMotorIdleQuery as motorIdlePredicateIsMotorIdleQuery } from '../shared/motorIdlePredicate.js'
import { createQueueMessage, insertOutboxMessage, type QueueMessage } from '../queue/index.js'
import { resolvePostDeployQueueName } from '../monitor/PostDeployVerifier.js'
import { createTaskBlockedMessage } from '../monitor/index.js'
import { RealtimeMutationBoundary } from '../realtime/RealtimeMutationBoundary.js'
import { DerivedTaskStatusResolver, type DerivedTaskStatus } from '../status/DerivedTaskStatus.js'
import { buildRetryExecutionId } from './retryExecutionId.js'
import { DRAIN_INTEGRATION_QUEUE_FLAG, isIntegrateOnVerifyEnabled, type HeldIntegration } from './IntegrateOnVerify.js'
import { tryAcquireIntegrationLease, withIntegrationLease, type IntegrationLeaseDeps } from '../features/integration-lease.js'
import {
  DEPLOY_SWAP_LEASE_KEY,
  deployBatchLeaseHolderId,
} from './BatchIntegrationWindow.js'
import { integrationResourceKey, mapHostRepoPathToContainer } from '../execution/GitWorktreePreparer.js'
import { resolveTaskLineageBase } from '../features/lineage-base.js'
import { evaluateBlockDrain, type BlockDrainDecision } from './DeployDrainPolicy.js'
import { createGovernanceFlagResolver } from '../governance/RolloutPolicy.js'
import type { GovernedFailureHandler } from '../governance/GovernedFailureHandler.js'
import { truncateResultadoUtf8 } from '../shared/utf8Truncate.js'
import { MOTOR_FEATURES_ENABLED_FLAG } from '../features/feature-provision.js'
import { normalizeFeatureSlug } from '../features/feature-slug.js'
import { resolveBaseHeadForDeploy } from '../features/feature-sync-exec.js'
import { emitFeatureEvent, type FeatureEventDeps, type FeatureEventQueryable } from '../features/feature-event-emitter.js'
import { CLAUSULA_SQL_TAREFA_ABERTA, PREFIXO_EXTERNAL_ID_DEPLOY_FIX } from '../features/sync-fix-task.js'
import { insertDeduplicatedChatMessage } from '../execution/blockerChatAlert.js'
import {
  classificarFalhaDeployBloco,
  externalIdTarefaCorrecaoDeploy,
  markerAlertaFalhaDeployBloco,
  type BlockReasonFalhaDeployBloco,
  type ClasseFalhaDeployBloco,
} from './block-failure.js'

/**
 * Graça de vivacidade da lane urgente (task-p2-1403, hardening 30/12): lease
 * `development` da urgente conta como vivo com heartbeat dentro desta janela
 * (2× o heartbeat padrão de 5min do Gateway; 3× o ciclo do sweeper) — nunca se
 * retém um lote por lease que o ActiveExecutionSweeper já deveria ter varrido.
 * Ajustável por env para testes.
 */
export const URGENT_LOCK_LIVE_GRACE_MS = Number(process.env.MOTOR_URGENT_LOCK_LIVE_GRACE_MS || 900_000)

export interface DeployTaskContext {
  taskId: string
  databaseTaskId: number
  projectId: number
  repoPath: string
  projectLayout?: 'monorepo' | 'standalone'
  repoPathHost?: string | null
  gitRemote?: string | null
  deployKind?: 'blue-green-api' | 'script' | 'container-rebuild' | 'manual'
  deployScript?: string | null
  baseBranch: string
  buildCommand: string
  testCommand: string
  integrationPath: string
  integrationBranch: string
  integrationCommit: string
  /**
   * Lane urgente (migration 0128): a entrega é commitada direto na base — o
   * worktree de integração nunca recebe cherry-pick. O commit de entrega
   * persistido (`task_runtime_facts.integration_commit_sha`) é a fonte de
   * verdade do gate/request, nunca o HEAD re-derivado do worktree (bloqueio
   * 5305 / task-p2-1277: gate rodou em commit stale sem a entrega).
   */
  urgente?: boolean
  deliveredCommitSha?: string | null
  /**
   * GF5: vínculo opcional da tarefa com a funcionalidade (`tarefas.funcionalidade_id`;
   * NULL/ausente = fluxo atual, merge na base, byte a byte inalterado).
   */
  funcionalidadeId?: number | null
  /** Slug do projeto vindo da entidade (`funcionalidades.project_slug`). */
  projectSlug?: string | null
  /** Slug da funcionalidade (`funcionalidades.slug`) → alvo `feat/<slug>`. */
  funcionalidadeSlug?: string | null
  /** Branch-base da entidade (`funcionalidades.base_branch`) para criação da feat. */
  funcionalidadeBaseBranch?: string | null
}

export interface DeployBatch {
  batchId: string
  repoPath: string
  baseBranch: string
  expectedCommit: string
  status: 'pending' | 'running' | 'succeeded' | 'failed'
  remotePid: string | null
  remoteStatusPath: string | null
  startedAt: Date | string | null
  workspacePath: string | null
  gateJobId: number | null
  /**
   * GF11: vínculo do lote com a funcionalidade (`deploy_batches.funcionalidade_id`,
   * migration 0114). NULL = lote avulso/oportunista (fluxo atual). O `claimBatch`
   * grava o vínculo quando o lote drena um bloco (1 funcionalidade = 1 batch).
   */
  funcionalidadeId?: number | null
  projectLayout?: 'monorepo' | 'standalone'
  repoPathHost?: string | null
  gitRemote?: string | null
  deployKind?: 'blue-green-api' | 'script' | 'container-rebuild' | 'manual'
  deployScript?: string | null
}

/**
 * GF8: identidade do projeto do lote confirmado, resolvida para a varredura
 * pós-deploy (`runFeatureSyncSweep`). `repoPathHost`/`projectLayout` seguem o
 * mesmo shape de `DeployTaskContext` (mapeamento container↔host).
 */
export interface BatchProjectForFeatureSync {
  projectSlug: string
  /** GF14 (§8.1.2): projeto do batch — o happy path do autofix recebe o id
   * explícito; o fallback da primitiva (slug) só cobre resolução ausente. */
  projetoId: number
  repoPath: string
  repoPathHost: string | null
  projectLayout: 'monorepo' | 'standalone'
}

export interface DeployBatchMember {
  databaseTaskId: number
  taskId: string
  requestedCommit: string
  projectId: number
  buildCommand: string
  testCommand: string
}

/** Resultado de conflito real de cherry-pick para um membro específico do batch. */
export interface MemberConflictResult {
  index: number
  taskId: string
  databaseTaskId: number
  conflictFiles: string[]
  conflictExcerpt: string
  taskCommit: string
}

/** Branch de integração que deve receber a base recém implantada. */
export interface IntegrationBranchSyncTarget {
  taskId: string
  repoPath: string
  /**
   * Base efetiva do sync. GF6: tarefa vinculada a funcionalidade recebe
   * `feat/<slug>` (linhagem da tarefa); sem vínculo, permanece a base do lote.
   */
  baseBranch: string
  /** GF6: ref de linhagem resolvida (auditoria no log); ausente sem vínculo. */
  lineageBranch?: string
}

interface ContextRow extends RowDataPacket {
  id: number; external_id: string | null; projeto_id: number; tipo: string | null
  repo_path: string | null; branch_trabalho: string | null
  project_layout: 'monorepo' | 'standalone' | null; repo_path_host: string | null; git_remote: string | null
  deploy_kind: DeployTaskContext['deployKind'] | null; deploy_script: string | null
  build_command: string | null; unit_test_command: string | null
  integration_confirmed_at: Date | string | null; terminal_status: string | null
  blocked: number | string
  funcionalidade_id: number | string | null; funcionalidade_project_slug: string | null
  funcionalidade_slug: string | null; funcionalidade_base_branch: string | null
  urgente: number | string | null; integration_commit_sha: string | null
}

interface BatchRow extends RowDataPacket {
  batch_id: string; repo_path: string; base_branch: string; expected_commit: string; status: DeployBatch['status']
  remote_pid: string | null; remote_status_path: string | null; started_at: Date | string | null; workspace_path: string | null; gate_job_id: number | null
  funcionalidade_id?: number | string | null
  project_layout?: 'monorepo' | 'standalone' | null; repo_path_host?: string | null; git_remote?: string | null
  deploy_kind?: DeployTaskContext['deployKind'] | null; deploy_script?: string | null
}

/**
 * Injeções GF10 (padrão GF8/`FeatureSweepDeps`): tudo opcional — construtores
 * legados `(pool, worktreeRoot)` seguem válidos e, com a flag desligada, o
 * comportamento é byte a byte o atual (zero queries de retenção).
 */
export interface DeployRepositoryBlockDeps {
  /** Resolver de flag governante (default: `createGovernanceFlagResolver(pool)`). */
  flagResolver?: (key: string) => Promise<boolean>
  /** HEAD da base por (repoPath, baseBranch); default: git best-effort via `resolveBaseHeadForDeploy`. */
  baseHeadResolver?: (repoPath: string, baseBranch: string) => Promise<string | null>
  /**
   * GF13 (subtarefa 4): emissor do evento de catálogo §8.3 no ponto pós-commit
   * de `completeBatch` (default: `emitFeatureEvent`). Injetável para teste sem
   * catálogo real; o wiring jamais altera o retorno/efeito do deploy.
   */
  featureEventEmitter?: typeof emitFeatureEvent
  /**
   * GF13 (subtarefa 4): deps extras do emissor (flagResolver/loader/executor de
   * teste). `pool` é sempre preenchido pelo repositório — não substituível.
   */
  featureEventDeps?: Omit<FeatureEventDeps, 'pool'>
  /**
   * D4a (AUDITORIA-CATALOGO §3/§7, subtarefa 2150): handler governado que dá
   * código de evento às consequências de lote (E65/E66/E67, seed 0130). Quando
   * ausente ou com flag desligada, nenhuma emissão acontece e as gravações
   * diretas seguem como único caminho (paridade byte a byte com o legado).
   */
  governedFailure?: GovernedFailureHandler
}

/**
 * Desfecho do resgate de lock de deploy vazado por dono morto
 * (posdeploy-lease-morte-heartbeat-1/2419, R4).
 */
export interface LeakedDeployLockOutcome {
  released: boolean
  /** Dono real lido em `locked_by` (NULL quando o lock estava livre). */
  lockedBy: string | null
  /** Status do batch dono no instante da detecção; NULL = linha ausente. */
  ownerStatus: string | null
  /** Idade do lock em segundos (NULL quando `locked_at` ausente = tratada como antiga). */
  ageSeconds: number | null
  skipReason?:
    | 'lock_free'
    | 'live_owner'
    | 'grace_period'
    | 'non_batch_owner'
    | 'race_reatquired'
}

/**
 * Persistência transacional do deploy. Este repositório é a fronteira que
 * protege claim, criação de lote e outbox contra reentrega do RabbitMQ.
 */
export class DeployRepository {
  private readonly realtime: RealtimeMutationBoundary
  private readonly flagResolver: (key: string) => Promise<boolean>
  // task-p2-1272/2120: `true` apenas quando o wiring novo passou um resolver
  // explícito (start.ts, suítes de ambiente). Controla SOMENTE os releases de
  // lease dos chokepoints terminais — a leitura de flag em si
  // (`isIntegrationQueueEnabled`) continua com o resolver de governança default
  // para não alterar contratos antigos (claim queueMode, gate de snapshot).
  private readonly windowWired: boolean
  private readonly baseHeadResolver: (repoPath: string, baseBranch: string) => Promise<string | null>
  private readonly featureEventEmitter: typeof emitFeatureEvent
  private readonly featureEventDeps: Omit<FeatureEventDeps, 'pool'>
  private readonly governedFailure?: GovernedFailureHandler

  constructor(private readonly pool: Pool, private readonly worktreeRoot: string, deps: DeployRepositoryBlockDeps = {}) {
    this.realtime = new RealtimeMutationBoundary(pool)
    this.flagResolver = deps.flagResolver ?? createGovernanceFlagResolver(pool)
    this.windowWired = deps.flagResolver !== undefined
    this.baseHeadResolver = deps.baseHeadResolver ?? ((repoPath, baseBranch) => resolveBaseHeadForDeploy(repoPath, baseBranch))
    this.featureEventEmitter = deps.featureEventEmitter ?? emitFeatureEvent
    this.featureEventDeps = deps.featureEventDeps ?? {}
    this.governedFailure = deps.governedFailure
  }

  /**
   * D4a: roteia uma consequência de deploy pelo catálogo e devolve `true`
   * somente quando a ação terminal foi executada com sucesso — neste caso o
   * chamador PODE pular a gravação direta (a primitiva nomeada já a fez).
   * Best-effort por contrato: qualquer erro no roteamento retorna `false` e o
   * caminho legado permanece intacto (precedente TaskCoordinator).
   */
  private async routeDeployFailure(
    point: 'deploy_member_conflict' | 'deploy_gate_isolation' | 'deploy_batch_blocked' | 'deploy_invariant_failure',
    code: string,
    message: string,
    context: { taskId: string; executionId?: string; generation?: number; metadata: Record<string, unknown> },
  ): Promise<boolean> {
    if (!this.governedFailure) return false
    try {
      const result = await this.governedFailure.handleFailure(point, {
        taskId: context.taskId,
        subtaskId: null,
        executionId: context.executionId ?? `deploy-${point}-${Date.now()}`,
        generation: context.generation ?? 1,
        metadata: context.metadata,
      }, { code, message: message.slice(0, 500) })
      return Boolean(result?.governed && result?.action?.success && result?.classification?.action.isTerminal)
    } catch (error) {
      console.warn('[DeployRepository] roteamento governado de falha de deploy best-effort falhou', {
        point,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  /**
   * D4a: dedupe usado pela primitiva `deploy_block_task` — bloqueio ativo
   * equivalente já gravado pelo caminho atômico do `completeBatch` não pode
   * gerar segunda linha em `bloqueios` (o INSERT legado não tem NOT EXISTS).
   */
  async hasActiveBloqueio(databaseTaskId: number, blockReason: string): Promise<boolean> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { found: number }>>(
      `SELECT COUNT(*) AS found FROM bloqueios
        WHERE tarefa_id=? AND block_reason=? AND resolved_at IS NULL`,
      [databaseTaskId, blockReason],
    )
    return Number(rows[0]?.found ?? 0) > 0
  }

  /**
   * GF10: estado de `MOTOR_FEATURES_ENABLED`. Falha de leitura = `false`
   * (default seguro: sem retenção, fila segue o fluxo oportunista atual).
   */
  private async featuresEnabled(): Promise<boolean> {
    try { return Boolean(await this.flagResolver(MOTOR_FEATURES_ENABLED_FLAG)) }
    catch { return false }
  }

  /**
   * GF11 (subtarefa 3 — deploy do bloco): decide se o lote deve ser composto
   * pelo merge único `feat/<slug> → base` (`composeBlockBatch`, no
   * `DeployConsumer`) ou pelo composeBatch oportunista de sempre.
   *
   * - Lote sem vínculo (`funcionalidade_id` NULL) → `null`: fluxo atual byte
   *   a byte (lote avulso continua usando cherry-picks).
   * - `MOTOR_FEATURES_ENABLED` desligada/ilegível → `null`: mesmo default
   *   seguro da retenção GF10 (a flag governante manda no dispatch também).
   * - Flag ligada + vínculo presente → devolve o slug validado pela whitelist
   *   da GF4 (`normalizeFeatureSlug`). Registro ausente (vínculo corrompido)
   *   LANÇA: fail-closed — sem a feat resolvida o bloco não pode ser
   *   cherry-picado na base aos pedaços (integridade do bloco, §5).
   */
  async blockComposeFeatureSlug(funcionalidadeId: number | null | undefined): Promise<string | null> {
    if (funcionalidadeId == null) return null
    if (!(await this.featuresEnabled())) return null
    const [rows] = await this.pool.query<Array<RowDataPacket & { slug: string | null }>>(
      `SELECT slug FROM funcionalidades WHERE id=? LIMIT 1`, [funcionalidadeId])
    const slug = rows[0]?.slug
    if (!slug) {
      throw new Error(`block_batch_feature_missing: funcionalidade ${funcionalidadeId} vinculada ao lote sem registro em funcionalidades (flag ligada: bloco nunca degrada para cherry-pick)`)
    }
    return normalizeFeatureSlug(slug, 'funcionalidade.slug')
  }

  async getEligibleTask(taskId: string): Promise<Omit<DeployTaskContext, 'integrationPath' | 'integrationBranch' | 'integrationCommit'> | null> {
    const [rows] = await this.pool.query<ContextRow[]>(`
      SELECT t.id, t.external_id, t.projeto_id, t.tipo, t.urgente, pmc.project_layout, pmc.repo_path, pmc.repo_path_host, pmc.git_remote,
             pmc.deploy_kind, pmc.deploy_script, pmc.branch_trabalho, pmc.build_command, pmc.unit_test_command,
             f.integration_confirmed_at, f.terminal_status, f.integration_commit_sha,
             t.funcionalidade_id, fn.project_slug AS funcionalidade_project_slug, fn.slug AS funcionalidade_slug,
             fn.base_branch AS funcionalidade_base_branch,
             EXISTS(SELECT 1 FROM bloqueios b WHERE b.tarefa_id=t.id AND b.resolved_at IS NULL) AS blocked
        FROM tarefas t
        LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id=t.projeto_id
        LEFT JOIN task_runtime_facts f ON f.tarefa_id=t.id
        LEFT JOIN funcionalidades fn ON fn.id=t.funcionalidade_id
       WHERE t.external_id=? OR CAST(t.id AS CHAR)=?
       LIMIT 1`, [taskId, taskId])
    const row = rows[0]
    if (!row) return null
    if (String(row.tipo) !== 'desenvolvimento') throw new Error('Deploy permitido apenas para tarefa de desenvolvimento')
    if (row.integration_confirmed_at == null || String(row.terminal_status) !== 'completed') throw new Error('Deploy exige tarefa integrada e concluída')
    if (Number(row.blocked) !== 0) throw new Error('Deploy bloqueado: tarefa possui bloqueio ativo')
    if (!row.repo_path || !row.branch_trabalho || !row.build_command || !row.unit_test_command) throw new Error('Deploy bloqueado: configuração de repositório, branch ou gate ausente')
    return {
      taskId: String(row.external_id ?? row.id), databaseTaskId: Number(row.id), projectId: Number(row.projeto_id),
      repoPath: String(row.repo_path), projectLayout: row.project_layout === 'standalone' ? 'standalone' : 'monorepo',
      repoPathHost: row.repo_path_host ? String(row.repo_path_host) : null, gitRemote: row.git_remote ? String(row.git_remote) : null,
      deployKind: row.deploy_kind ?? 'blue-green-api', deployScript: row.deploy_script ? String(row.deploy_script) : null,
      baseBranch: String(row.branch_trabalho),
      buildCommand: String(row.build_command), testCommand: String(row.unit_test_command),
      // GF5: sem vínculo → NULL → chamador mantém o fluxo atual (merge na base).
      funcionalidadeId: row.funcionalidade_id == null ? null : Number(row.funcionalidade_id),
      projectSlug: row.funcionalidade_project_slug ? String(row.funcionalidade_project_slug) : null,
      funcionalidadeSlug: row.funcionalidade_slug ? String(row.funcionalidade_slug) : null,
      funcionalidadeBaseBranch: row.funcionalidade_base_branch ? String(row.funcionalidade_base_branch) : null,
      urgente: Number(row.urgente ?? 0) === 1,
      deliveredCommitSha: row.integration_commit_sha ? String(row.integration_commit_sha) : null,
    }
  }

  /**
   * Uma reentrega de DEPLOY_REQUESTED não pode refazer a preparação Git. O
   * request original (pendente, em andamento ou final) é a fonte de verdade;
   * somente a primeira mensagem, sem request persistido, pode prepará-lo.
   */
  async needsRequestPreparation(databaseTaskId: number): Promise<boolean | 'administratively_cancelled'> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { total: number | string; administrative_tombstone: number | string }>>(
      `SELECT COUNT(*) AS total,
              EXISTS(
                SELECT 1 FROM deploy_requests
                 WHERE tarefa_id=? AND status='cancelled'
                   AND last_error LIKE 'Adjudicação administrativa sem deploy%'
              ) AS administrative_tombstone
         FROM deploy_requests WHERE tarefa_id=?`, [databaseTaskId, databaseTaskId],
    )
    if (Number(rows[0]?.administrative_tombstone ?? 0) !== 0) return 'administratively_cancelled'
    return Number(rows[0]?.total ?? 0) === 0
  }

  /** Recupera tarefas concluídas sem deploy ativo/sucedido no mesmo banco/outbox. */
  async enqueueCompletedRecoveries(): Promise<number> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [tasks] = await connection.query<Array<RowDataPacket & { id: number; external_id: string | null }>>(`
        SELECT t.id,t.external_id FROM tarefas t
        INNER JOIN task_runtime_facts f ON f.tarefa_id=t.id AND f.terminal_status='completed' AND f.integration_confirmed_at IS NOT NULL
        WHERE t.tipo='desenvolvimento'
          AND NOT EXISTS (SELECT 1 FROM bloqueios b WHERE b.tarefa_id=t.id AND b.resolved_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM deploy_requests d WHERE d.tarefa_id=t.id)
        FOR UPDATE`)
      for (const task of tasks) {
        const taskId = String(task.external_id ?? task.id)
        const message = createQueueMessage({ type: 'DEPLOY_REQUESTED', taskId, executionId: `deploy-recovery-${taskId}-${Date.now()}`, payload: { recovered: true } })
        await this.insertOutbox(connection, message)
      }
      await connection.commit()
      return tasks.length
    } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
  }

  /** Fecha um pedido aceito quando o gate não pôde ser enfileirado. */
  async failPendingRequest(taskId: string, reason: string): Promise<boolean> {
    const [result] = await this.pool.query<ResultSetHeader>(
      `UPDATE deploy_requests dr INNER JOIN tarefas t ON t.id=dr.tarefa_id
          SET dr.status='failed',dr.last_error=?,dr.finished_at=NOW(),dr.updated_at=NOW()
        WHERE (t.external_id=? OR CAST(t.id AS CHAR)=?) AND dr.status='pending'`,
      [reason, taskId, taskId],
    )
    return Number(result.affectedRows ?? 0) > 0
  }

  /** A ociosidade vem de fatos persistidos, nunca de memória do processo. SQL extraído para ../shared/motorIdlePredicate.ts (fonte única com o gate pipeline_idle do pós-deploy — task-p2-1385/2465). */
  async isMotorIdle(): Promise<boolean> {
    return motorIdlePredicateIsMotorIdleQuery(this.pool)
  }

  /**
   * Drenagem do pipeline (decisão Alexandre 2026-11-20): o deploy só é liberado
   * quando, além de nenhuma execução em voo (isMotorIdle), NÃO houver trabalho
   * aguardando:
   * - tarefas na fila de espera de execução (motor_execution_wait_queue 'waiting')
   *   — cobre "pendentes de análise" e "pendentes de desenvolvimento" acionáveis;
   * - subtarefas 'pending' de tarefas vivas (não pausadas, sem estado terminal,
   *   SEM bloqueio em aberto — tarefa bloqueada não é bombeável);
   * - bloqueios em aberto sendo trabalhados pelo monitor (missão 'monitor'
   *   ativa em motor_active_executions);
   * - missões de monitor ativas (sendo corrigidas pelo monitor).
   * Tarefas pausadas/canceladas/concluídas e tarefas seguradas pelo gate de
   * setup (capacity_waiting fora da fila de execução) NÃO bloqueiam — podem
   * ficar paradas dias e não são trabalho acionável do motor agora.
   * Tarefas seguradas pelo PRÓPRIO dreno (capacity_wait_reason_code =
   * 'deploy_drain') também NÃO bloqueiam (incidente b3535, 2026-11-23): o
   * pump adia essas tarefas justamente para liberar o deploy; contá-las como
   * bloqueio criava espera circular — o deploy aguardava a tarefa drenar e a
   * tarefa aguardava o deploy sair (deadlock request 437 × tarefa 1107).
   * O motivo irmão 'deploy_swap' (task-p2-1272/2121 — claim segurado só na
   * janela de swap do modo fila) recebe o MESMO tratamento: tarefa presa pelo
   * próprio gate jamais pode bloquear o deploy que o encerraria (inclusive em
   * rollback de flag, quando waiters 'deploy_swap' coexistem com o legado).
   * Quando o deploy é claimado, o pedido sai de 'pending', o dreno desativa e
   * o OrphanCapacityQueueReconciler retoma a tarefa (resumeDeployDrainWaits).
   * Tarefas BLOQUEADAS (bloqueios.resolved_at IS NULL sem missão de monitor
   * ativa) também NÃO bloqueiam o dreno (incidente 2026-12-03, deadlock
   * tarefa 1181 × batches 1167/1175/1184): a tarefa bloqueada espera resolução
   * HUMANA no Mapa de agentes e pode ficar dias parada, mas suas subtarefas
   * 'pending' e seu bloqueio aberto eram contados como trabalho acionável —
   * o deploy adiava para sempre e o pump segurava análise/dev em
   * 'deploy_drain', parando o motor inteiro. Simétrico ao critério de
   * elegibilidade do DeployDrainPolicy.evaluateDeployDrain, que já exclui
   * pedidos de tarefas com bloqueio em aberto. Bloqueio com monitor trabalhando
   * continua bloqueando o dreno (via blocos_abertos + monitor_ativo).
   * Reversível sem deploy: motor.deploy.require_pipeline_drained=false em
   * motor_configuracoes volta ao comportamento antigo (só in-flight).
   *
   * DRENO COM FILA DE INTEGRAÇÃO (task-p2-1272/2119) — flag
   * `motor.deploy.drain.integrationQueue` ATIVA (modo `snapshot`): os dois
   * contadores de trabalho acionável (fila_execucao, dev_pendente) DEIXAM de
   * bloquear o lote. Motivo: o dreno protegia duas coisas distintas que hoje
   * estão desacopladas — (a) a serialização da integração na base, garantida
   * pela fila de integrações held (subtarefa 1: verified durante a janela do
   * batch vira `held` na MESMA transação do gate; subtarefa 2: reconciler
   * reaplica na primeira janela livre, já sobre a base nova, journal
   * single-writer preservado) e (b) a virada blue-green, cujo corte de workers
   * vivos é recuperado pelos reconcilers existentes (ActiveExecutionSweeper,
   * AnalysisSessionRecoveryReconciler, resumes level-triggered) sem perda de
   * entrega. Manter trabalho acionável no dreno significaria esperar
   * tarefas-monstro em modelos locais (horas) por um motivo que não existe
   * mais: o batch compõe a partir do snapshot ATUAL da base (conteúdo verified
   * já integrado ou enfileirado), não do pipeline vazio.
   *
   * BLOQUEIOS QUE PERMANECEM MESMO COM A FLAG LIGADA (e por quê):
   * - `blocos_pendentes_correcao`: bloqueio em aberto COM monitor trabalhando é
   *   uma correção em voo sobre a mesma base/estado do batch; deployar nesse
   *   intervalo publicaria metade de uma correção (o veredito do monitor pode
   *   reverificar/reeintegrar commits que o snapshot ainda não contém). A
   *   serialização com a correção ativa é barata (missões duram minutos) e é a
   *   única garantia de que o snapshot promovido é coerente com o veredito.
   * - `missoes_monitor_ativas`: missão de monitor ativa escreve bloqueios,
   *   re-rota subtarefas e pode disparar integrações exatamente durante a
   *   janela crítica do batch; o monitor é o single-writer do estado de
   *   falha/correção da casa — nunca se deploya competindo com ele.
   * Flag ausente/desligada/erro de leitura → predicado legado idêntico (todos
   * os quatro contadores), fail-safe por construção.
   */
  async pipelineDrainBlockers(integrationQueue?: boolean): Promise<string[]> {
    if (!await this.pipelineDrainRequired()) return []
    // Quem conta e quem usa compartilham a MESMA decisão da flag (padrão
    // 2026-12-07): deployClearance resolve uma vez e passa o valor; chamadores
    // diretos (re-checagem sob o lock no consumer) resolvem aqui.
    const queueMode = integrationQueue ?? await this.isIntegrationQueueEnabled()
    const [rows] = await this.pool.query<Array<RowDataPacket & {
      fila_execucao: number | string; dev_pendente: number | string
      blocos_abertos: number | string; monitor_ativo: number | string
    }>>(`
      SELECT
        (SELECT COUNT(*) FROM motor_execution_wait_queue q
           LEFT JOIN task_runtime_facts fw ON fw.tarefa_id = q.tarefa_id
          WHERE q.status='waiting'
            AND COALESCE(fw.capacity_wait_reason_code, '') NOT IN ('deploy_drain', 'deploy_swap')) AS fila_execucao,
        (SELECT COUNT(*) FROM subtarefas s
           JOIN tarefas t ON t.id = s.tarefa_id
           LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
          WHERE s.status='pending' AND t.paused_at IS NULL AND f.terminal_status IS NULL
            AND COALESCE(f.capacity_wait_reason_code, '') NOT IN ('deploy_drain', 'deploy_swap')
            AND NOT EXISTS (
              SELECT 1 FROM bloqueios b
               WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL
            )) AS dev_pendente,
        (SELECT COUNT(*) FROM bloqueios b
          WHERE b.resolved_at IS NULL
            AND EXISTS (
              SELECT 1 FROM motor_active_executions ae
               WHERE ae.tarefa_id = b.tarefa_id AND ae.phase = 'monitor'
            )) AS blocos_abertos,
        (SELECT COUNT(*) FROM motor_active_executions WHERE phase='monitor') AS monitor_ativo`)
    const row = rows[0]
    const blockers: string[] = []
    if (!queueMode) {
      if (Number(row?.fila_execucao ?? 0) > 0) blockers.push('tarefas_aguardando_execucao')
      if (Number(row?.dev_pendente ?? 0) > 0) blockers.push('subtarefas_pendentes_desenvolvimento')
    }
    if (Number(row?.blocos_abertos ?? 0) > 0) blockers.push('blocos_pendentes_correcao')
    if (Number(row?.monitor_ativo ?? 0) > 0) blockers.push('missoes_monitor_ativas')
    // Guarda da lane urgente (task-p2-1403, hardening 30/12): enquanto uma
    // URGENTE VIVA segura o motor_deploy_lock, qualquer lote avulso fica retido
    // — não forma batch (não gasta gate nem tentativa). A lane urgente conclui
    // SEMPRE por um batch deste mesmo motor (deploy da própria urgente), então
    // claimar contra o lock dela é espera garantida, nunca progresso. A
    // vivacidade é a mesma definição do resgate de lock vazado: lease
    // `development` da tarefa dona com subtarefa running e heartbeat fresco.
    // Flag desligada, dono não-urgente ou leitura falha = predicado legado
    // byte a byte (fail-safe por construção).
    if (await this.urgentLockBlocksDispatch()) blockers.push('urgente_lock_hold')
    return blockers
  }

  /**
   * O lock de deploy está segurado por uma urgente com trabalho de desenvolvimento
   * efetivamente vivo? Wrapper de decisão do portão de drenagem; separa a
   * graça do heartbeat (constante única) e degrada para false em qualquer erro.
   */
  private async urgentLockBlocksDispatch(): Promise<boolean> {
    try {
      const { live } = await this.urgentLockOwnerActive(URGENT_LOCK_LIVE_GRACE_MS)
      return live
    } catch { return false }
  }

  /**
   * Liberação de deploy: execuções em voo + drenagem do pipeline. Usado no
   * claimBatch (portão estrito, enquanto o pump ainda decide trabalho); o
   * subconjunto de drenagem é re-verificado sob o lock no startPreparedBatch.
   *
   * Dreno com fila de integração (task-p2-1272/2119): com a flag
   * `motor.deploy.drain.integrationQueue` ativa, execuções DEV em voo
   * (`execucoes_ativas`/isMotorIdle) NÃO contam — o lote é composto pelo
   * snapshot atual da base (conteúdo verified já integrado; verifieds da
   * janela viram `held` na transação do gate e o reconciler os aplica sobre a
   * base nova). Os gates de monitor permanecem, documentados em
   * `pipelineDrainBlockers`. Flag desligada = predicado legado idêntico.
   */
  async deployClearance(options?: { urgentPending?: boolean }): Promise<{ clear: boolean; blockers: string[] }> {
    // Caminho rápido da urgência (task-p2-1278/2157, item 4 — decisão do
    // Alexandre 2026-12-12): havendo deploy_request pendente de tarefa urgente,
    // o lote disparado por ela NÃO espera o dreno legado (isMotorIdle,
    // fila_execucao, dev_pendente), nem os gates de monitor (correção em voo /
    // missão ativa), nem depende do threshold de 45min do dreno legado
    // (DeployDrainPolicy) — esse threshold só existia para viabilizar a
    // drenagem que libera o clearance. Evidência de produção: tarefa 1277,
    // verified 10:08:41Z → deploy 11:48:59Z (~100min parado no portão).
    // NÃO são dispensados aqui (vivem fora deste método, por design): a
    // exclusão mútua (busy-check de `claimBatch`, motor_deploy_lock e janela
    // de batch no startPreparedBatch) e o gate pre_deploy (build+tsc).
    // `urgentPending` é fato resolvido pelo chamador (claimBatch) — quem conta
    // e quem usa compartilham a mesma decisão (padrão 2026-12-07).
    if (options?.urgentPending) return { clear: true, blockers: [] }
    const blockers: string[] = []
    const queueMode = await this.isIntegrationQueueEnabled()
    if (!queueMode && !await this.isMotorIdle()) blockers.push('execucoes_ativas')
    blockers.push(...await this.pipelineDrainBlockers(queueMode))
    return { clear: blockers.length === 0, blockers }
  }

  /**
   * Wrapper de decisão do portão de drenagem (ver `pipelineDrainBlockers`):
   * lock segurado por urgente com DEV efetivamente vivo. Graça default =
   * URGENT_LOCK_LIVE_GRACE_MS; erro de leitura = false (legado byte a byte).
   */
  async urgentLockActive(graceMs: number = URGENT_LOCK_LIVE_GRACE_MS): Promise<{ live: boolean; owner: string | null }> {
    return this.urgentLockOwnerActive(graceMs)
  }

  /**
   * Existe deploy_request 'pending' de tarefa URGENTE no escopo repo/branch
   * (task-p2-1278/2157)? Aplica os mesmos filtros de bloqueio de
   * `insertPendingDispatches` (tarefa e funcionalidade): bloqueio aberto não
   * dispara o bypass — só conta urgente efetivamente despachável, senão o
   * clearance liberaria um lote sem a urgente que o motivou. Falha de leitura
   * = false = predicado legado byte a byte (fail-safe por construção).
   */
  async urgentPendingDeployRequest(repoPath: string, baseBranch: string): Promise<boolean> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { urgent_pending: number | string }>>(
        `SELECT EXISTS(
           SELECT 1 FROM deploy_requests dr
             INNER JOIN tarefas t ON t.id = dr.tarefa_id
            WHERE dr.repo_path=? AND dr.base_branch=? AND dr.status='pending' AND t.urgente=1
              AND NOT EXISTS (SELECT 1 FROM bloqueios b WHERE b.tarefa_id=dr.tarefa_id AND b.resolved_at IS NULL)
              AND NOT EXISTS (
                SELECT 1 FROM bloqueios fb
                 WHERE fb.funcionalidade_id=COALESCE(dr.funcionalidade_id,t.funcionalidade_id)
                   AND fb.tarefa_id IS NULL AND fb.resolved_at IS NULL
              )
         ) AS urgent_pending`, [repoPath, baseBranch])
      return Number(rows[0]?.urgent_pending ?? 0) === 1
    } catch { return false }
  }

  /**
   * O lote (requests já claimados com `batch_id`) contém ao menos um request
   * de tarefa urgente (task-p2-1278/2157)? Consumido pela re-checagem sob lock
   * no DeployConsumer: lote urgente não é adiado pelos portões de drenagem.
   * Método ausente (repositórios/mocks legados) ou falha de leitura = false =
   * comportamento legado (fail-safe).
   */
  async batchHasUrgentMember(batchId: string): Promise<boolean> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { urgent_batch: number | string }>>(
        `SELECT EXISTS(
           SELECT 1 FROM deploy_requests dr
             INNER JOIN tarefas t ON t.id = dr.tarefa_id
            WHERE dr.batch_id=? AND t.urgente=1
         ) AS urgent_batch`, [batchId])
      return Number(rows[0]?.urgent_batch ?? 0) === 1
    } catch { return false }
  }

  /**
   * O lock de deploy atual pertence a uma URGENTE VIVA? (task-p2-1403, bloqueios
   * 5447/5448/5449, hardening 30/12). Uma urgente segura `motor_deploy_lock`
   * com dono `urgente-<taskId>` (contrato da lane urgente em
   * SubtaskExecutionConsumer.runUrgentLane) durante toda a sua vida — e a
   * conclusão dela depende de um batch deste mesmo motor. Quando o portão de
   * drenagem fica cego (ver `pipelineDrainBlockers`), um lote avulso claima,
   * gasta o gate pre_deploy e arde na recusa de lock: request → 'failed' +
   * bloqueio `deploy_failed` + queima de tentativa a cada ciclo de re-dispatch
   * (3× em 15min em produção). Esta consulta resolve o dono e classifica:
   * vivo (lease `development` com heartbeat fresco) / terminal (subtarefa
   * verified/failed/cancelled sem lease) / sem lease (tarefa de verificação
   * sem subtarefa). `owner` é sempre devolvido para o log estruturado.
   * Falha de leitura = `{live:false, owner}` — fail-safe: o fluxo legado (throw
   * em `startPreparedBatch`) permanece byte a byte.
   */
  async urgentLockOwnerActive(graceMs: number): Promise<{ live: boolean; owner: string | null }> {
    try {
      const [ownerRows] = await this.pool.query<Array<RowDataPacket & { owner: string | null }>>(
        `SELECT CASE WHEN locked = 1 THEN locked_by ELSE NULL END AS owner FROM motor_deploy_lock WHERE id = 1`)
      const owner = ownerRows[0]?.owner ? String(ownerRows[0].owner) : null
      if (!owner || !owner.startsWith('urgente-')) return { live: false, owner }
      const externalId = owner.slice('urgente-'.length)
      const [rows] = await this.pool.query<Array<RowDataPacket & { one: number }>>(
        `SELECT 1 AS one
           FROM tarefas t
          WHERE t.external_id = ?
            AND EXISTS (
              SELECT 1 FROM motor_active_executions ae
                JOIN subtarefas s ON s.id = ae.subtarefa_id
               WHERE ae.tarefa_id = t.id
                 AND ae.phase = 'development'
                 AND s.status = 'running'
                 AND (ae.heartbeat_at >= DATE_SUB(NOW(), INTERVAL ? MICROSECOND)
                      OR ae.heartbeat_at IS NULL)
            )`, [externalId, Math.max(0, Math.floor(graceMs * 1000))])
      return { live: rows.length > 0, owner }
    } catch { return { live: false, owner: null } }
  }

  /** motor.deploy.require_pipeline_drained — default true (ausência ou erro de leitura = ativo). */  private async pipelineDrainRequired(): Promise<boolean> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { valor: unknown }>>(
        `SELECT valor FROM motor_configuracoes WHERE chave = 'motor.deploy.require_pipeline_drained' LIMIT 1`)
      const raw = rows[0]?.valor
      if (raw == null) return true
      const text = String(typeof raw === 'object' ? JSON.stringify(raw) : raw).trim().toLowerCase().replace(/^"|"$/g, '')
      return !['false', '0', 'off', 'no'].includes(text)
    } catch { return true }
  }

  /**
   * Adia um lote já claimado: requests voltam a 'pending' (sem batch_id), o
   * lote fecha como 'failed' com o motivo do adiamento e o lock é liberado na
   * mesma transação. Usado quando o pipeline volta a ficar não-drenado entre o
   * claim e o lock (corrida com trabalho novo). O re-dispatch vem do retry com
   * backoff (requeueForDeployRetry) e dos ciclos enqueuePendingDispatches.
   */
  async deferBatchForDrain(batchId: string, reason: string): Promise<void> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      await connection.query(
        `UPDATE deploy_batches SET status='failed', last_error=?, finished_at=NOW(), updated_at=NOW()
          WHERE batch_id=? AND status IN ('pending','running')`, [reason.slice(0, 500), batchId])
      await connection.query(
        `UPDATE deploy_requests SET status='pending', batch_id=NULL, started_at=NULL, last_error=?, updated_at=NOW()
          WHERE batch_id=? AND status='running'`, [reason.slice(0, 500), batchId])
      await connection.query(
        `UPDATE motor_deploy_lock SET locked=FALSE, locked_at=NULL, locked_by=NULL, reason=NULL
          WHERE id=1 AND locked_by=?`, [batchId])
      await connection.commit()
      // task-p2-1272/2120: defer também libera a janela crítica do batch
      // (integração + swap). Melhor esforço PÓS-commit (TTL é a última
      // barreira): soltar fora da transação terminal preserva a SEQUÊNCIA de
      // queries vista por mocks/fakes posicionais do fluxo legado (testes
      // antigos) e encurta o tempo de lock da transação. Com a flag desligada
      // (resolver puro) = ZERO queries novas (legado byte a byte; TTL é a
      // barreira residual para leases remanescentes de janela recém-desligada).
      if (await this.windowReleaseEnabled()) {
        await this.releaseBatchLeases(deployBatchLeaseHolderId(batchId))
          .catch(error => console.warn(JSON.stringify({
            event: 'batch_window_release_failed', batchId, path: 'deferBatchForDrain',
            error: error instanceof Error ? error.message : String(error),
          })))
      }
    } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
  }

  /**
   * Adquire o lock de deploy. Idempotente: se já está locked pelo mesmo batchId,
   * retorna true (re-entrant). Se está locked por outro batchId, retorna false.
   * Usa INSERT ON DUPLICATE KEY UPDATE para atomicidade.
   */
  async acquireDeployLock(batchId: string, reason: string): Promise<boolean> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      // Verifica se já está locked por outro batch
      const [current] = await connection.query<Array<RowDataPacket & { locked: number | string; locked_by: string | null }>>(
        `SELECT locked, locked_by FROM motor_deploy_lock WHERE id = 1 FOR UPDATE`
      )
      const row = current[0]
      if (row && Number(row.locked) === 1 && row.locked_by && row.locked_by !== batchId) {
        // Locked por outro batch — não pode adquirir
        await connection.commit()
        return false
      }
      // Adquire ou re-adquire (mesmo batchId)
      await connection.query(
        `INSERT INTO motor_deploy_lock (id, locked, locked_at, locked_by, reason)
         VALUES (1, TRUE, NOW(), ?, ?)
         ON DUPLICATE KEY UPDATE
           locked = TRUE,
           locked_at = NOW(),
           locked_by = VALUES(locked_by),
           reason = VALUES(reason)`,
        [batchId, reason.slice(0, 500)]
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

  /**
   * Libera o lock de deploy. Limpa metadados (locked_at, locked_by, reason).
   * Idempotente: se já está unlocked, não faz nada.
   */
  async releaseDeployLock(ownerBatchId?: string): Promise<void> {
    await this.pool.query<ResultSetHeader>(
      ownerBatchId
        ? `UPDATE motor_deploy_lock
           SET locked = FALSE, locked_at = NULL, locked_by = NULL, reason = NULL
           WHERE id = 1 AND locked_by = ?`
        : `UPDATE motor_deploy_lock
           SET locked = FALSE, locked_at = NULL, locked_by = NULL, reason = NULL
           WHERE id = 1`,
      ownerBatchId ? [ownerBatchId] : [],
    )
  }

  /**
   * Verifica se o lock de deploy está ativo. Retorna true se locked.
   */
  async isDeployLocked(): Promise<boolean> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { locked: number | string }>>(
      `SELECT locked FROM motor_deploy_lock WHERE id = 1`
    )
    const row = rows[0]
    if (!row) return false
    return Number(row.locked) === 1
  }

  /**
   * Dono atual do lock (NULL quando destravado). Necessário para a lane
   * urgente reconhecer a PRÓPRIA trava em reentregas de mensagem — sem isso,
   * o gate de entrada dos consumidores requeue-aria a urgente para sempre
   * (deadlock por autoexclusão).
   */
  async getDeployLockOwner(): Promise<string | null> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { locked: number | string; locked_by: string | null }>>(
      `SELECT locked, locked_by FROM motor_deploy_lock WHERE id = 1`
    )
    const row = rows[0]
    if (!row || Number(row.locked) !== 1) return null
    return row.locked_by ? String(row.locked_by) : null
  }

  /**
   * Resgate de lock de deploy VAZADO por batch morto: `motor_deploy_lock(id=1)`
   * travado cujo `locked_by` aponta um `deploy_batches` em status terminal
   * (succeeded/failed/cancelled) ou uma linha INEXISTENTE de batch no formato
   * canônico `deploy-<uuid>` é destravado com auditoria em
   * `motor_operation_log` (fase `deploy_lock_released`, reason_code
   * `leaked_lock_dead_owner`, dono real + idade registrados) na MESMA
   * transação do release — nunca liberar em silêncio (padrão do sweep de lock
   * urgente do ActiveExecutionSweeper).
   *
   * Proteções (caso evidenciado 26/12: fantasma do swap das 19:55Z travou o
   * deploy da task 1363 por ~1h20):
   * - Dono VIVO (batch `pending`/`running`) NUNCA é liberado — recusa continua
   *   e o reconciliador de lotes cuida do retry (padrão bloqueio 5382);
   * - `locked_by` que não tem forma de batch-id (ex.: `urgente-<taskId>`,
   *   `manual-merge-<tema>`) NÃO é tocado por este caminho — lane urgente tem
   *   varredura própria e merges manuais na base são protocolo reconhecido;
   * - Graça mínima desde `locked_at` (default 120s, padrão dos demais sweeps)
   *   fecha a corrida entre claim (INSERT do lote + lock) e esta leitura;
   * - O UPDATE é guardado por `locked_by = dono lido` — re-aquisição concorrente
   *   anula o release (skipReason `race_reatquired`);
   * - NÃO reativa deploy_requests: novo pedido de deploy segue o fluxo normal.
   */
  async releaseLeakedDeployLock(opts?: {
    graceMs?: number
    source?: string
  }): Promise<LeakedDeployLockOutcome> {
    const graceMs = Math.max(0, opts?.graceMs ?? 120_000)
    const graceSeconds = Math.ceil(graceMs / 1000)
    const source = opts?.source ?? 'deploy_lock_sweep'
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [lockRows] = await connection.query<Array<RowDataPacket & {
        locked: number | string; locked_by: string | null; locked_age_s: number | string | null
      }>>(
        `SELECT locked, locked_by, TIMESTAMPDIFF(SECOND, locked_at, NOW()) AS locked_age_s
           FROM motor_deploy_lock WHERE id = 1 FOR UPDATE`,
      )
      const lock = lockRows[0]
      if (!lock || Number(lock.locked) !== 1) {
        await connection.commit()
        return { released: false, lockedBy: null, ownerStatus: null, ageSeconds: null, skipReason: 'lock_free' }
      }
      const lockedBy = String(lock.locked_by ?? '').trim()
      if (!lockedBy) {
        await connection.commit()
        return { released: false, lockedBy: null, ownerStatus: null, ageSeconds: null, skipReason: 'lock_free' }
      }
      const ageSeconds = lock.locked_age_s == null ? null : Number(lock.locked_age_s)
      // `locked_at` ausente/travada muito nova: trate como jovem (advisory só
      // para batch terminal? não — a graça protege também o race do claim).
      if (ageSeconds != null && ageSeconds < graceSeconds) {
        await connection.commit()
        return { released: false, lockedBy, ownerStatus: null, ageSeconds, skipReason: 'grace_period' }
      }
      const [batchRows] = await connection.query<Array<RowDataPacket & { status: string }>>(
        `SELECT status FROM deploy_batches WHERE batch_id = ? LIMIT 1`, [lockedBy],
      )
      const ownerStatus = batchRows[0] ? String(batchRows[0].status) : null
      const alive = ownerStatus === 'pending' || ownerStatus === 'running'
      if (alive) {
        await connection.commit()
        return { released: false, lockedBy, ownerStatus, ageSeconds, skipReason: 'live_owner' }
      }
      // Dono morto por batch terminal; por ausência de linha, só quando o
      // dono tem forma canônica de batch-id (não toca urgente-*/manual-merge-*).
      const looksLikeBatchId = /^deploy-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(lockedBy)
      if (ownerStatus === null && !looksLikeBatchId) {
        await connection.commit()
        return { released: false, lockedBy, ownerStatus, ageSeconds, skipReason: 'non_batch_owner' }
      }
      const [update] = await connection.query<ResultSetHeader>(
        `UPDATE motor_deploy_lock
            SET locked = FALSE, locked_at = NULL, locked_by = NULL, reason = NULL
          WHERE id = 1 AND locked = TRUE
            AND locked_by = ? COLLATE utf8mb4_unicode_ci`,
        [lockedBy],
      )
      if (Number((update as { affectedRows?: number } | undefined)?.affectedRows ?? 0) === 0) {
        await connection.rollback()
        return { released: false, lockedBy, ownerStatus, ageSeconds, skipReason: 'race_reatquired' }
      }
      // Auditoria canônica na MESMA transação (invariante do sweep urgente):
      // se o INSERT falhar, o rollback desfaz o release — lock liberada sem
      // rastro não é aceitável.
      await connection.query(
        `INSERT INTO motor_operation_log (
          operation_id, sequence, phase, outcome, message_id, message_type,
          input_json, result_json, reason_code
        ) VALUES (?, 1, 'deploy_lock_released', 'succeeded', ?, 'deploy_lock_leaked_release', ?, ?, 'leaked_lock_dead_owner')`,
        [
          randomUUID(),
          `motor:${source}`.slice(0, 200),
          JSON.stringify({
            lockedBy, ownerStatus: ownerStatus ?? 'batch-ausente',
            ageSeconds, graceMs, source,
          }),
          JSON.stringify({ released: true, reason: 'leaked_lock_dead_owner' }),
        ],
      )
      await connection.commit()
      console.log(JSON.stringify({
        event: 'deploy_lock_leaked_released', source, lockedBy,
        ownerStatus: ownerStatus ?? 'batch-ausente', ageSeconds,
      }))
      return { released: true, lockedBy, ownerStatus, ageSeconds }
    } catch (error) {
      try { await connection.rollback() } catch { /* rollback não mascara a falha original */ }
      throw error
    } finally {
      connection.release()
    }
  }

  /**
   * Aguarda todas as execuções ativas terminarem (análises, subtarefas, test gates).
   * Poll isMotorIdle() em intervalos de 5s até timeout.
   * Caminho LEGADO do startPreparedBatch: com a fila de integrações held ativa
   * (task-p2-1272/2119) esta espera é pulada — execuções DEV em voo não
   * aguardam o snapshot (ver DeployConsumer.startPreparedBatch, passo 2).
   * Retorna {completed: boolean, forced: boolean}:
   * - completed=true: motor ficou ocioso antes do timeout
   * - completed=false, forced=true: timeout expirou, deploy deve prosseguir forçadamente
   * - completed=false, forced=false: não deveria ocorrer (timeout sem forçar)
   */
  async waitForActiveExecutionsToComplete(timeoutMs: number): Promise<{ completed: boolean; forced: boolean }> {
    const pollIntervalMs = 5000
    const startTime = Date.now()
    while (true) {
      const idle = await this.isMotorIdle()
      if (idle) {
        return { completed: true, forced: false }
      }
      const elapsed = Date.now() - startTime
      if (elapsed >= timeoutMs) {
        return { completed: false, forced: true }
      }
      // Aguarda próximo poll (ou o restante do timeout, o que for menor)
      const waitMs = Math.min(pollIntervalMs, timeoutMs - elapsed)
      await new Promise(resolve => setTimeout(resolve, waitMs))
    }
  }

  async requeueDispatch(source: QueueMessage, reason: string): Promise<void> {
    const message = createQueueMessage({ type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: source.taskId,
      executionId: buildRetryExecutionId(source.executionId, 'retry'), correlationId: source.correlationId ?? source.messageId,
      causationId: source.messageId, payload: { ...source.payload, deferredReason: reason } })
    const connection = await this.pool.getConnection()
    try { await connection.beginTransaction(); await this.insertOutbox(connection, message); await connection.commit() }
    catch (error) { await connection.rollback(); throw error } finally { connection.release() }
  }

  /**
   * Reenfileira mensagem rejeitada por deploy lock/capacidade de análise com
   * backoff exponencial (30s·2^n, teto 30min). Insere no outbox com timestamp
   * futuro; o OutboxPublisher só publica mensagens cujo timestamp <= NOW(),
   * garantindo o delay. A mensagem original é acked pelo consumidor; esta nova
   * mensagem será publicada automaticamente quando o prazo vencer.
   *
   * Idempotência (incidente task-p2-1047): o retry reusa o correlation_id da
   * origem — o mesmo triple (type, task_id, correlation_id) da linha do
   * outbox da mensagem original (insertOutboxMessage faz fallback de
   * correlation_id para message_id). Sem o upsert, o INSERT colidia com
   * `motor_outbox_logical_key_unique` (errno 1062), o consumidor falhava e a
   * mensagem ia para a DLQ após maxAttempts — a tarefa ficava órfã de comando
   * em espera de capacidade. No conflito, a linha existente é REARMADA com a
   * nova identidade (message_id/execution_id frescos evitam o dedupe do
   * consumidor) e novo delay, mantendo uma única linha por comando lógico.
   *
   * Tempestade de resume (incidente 2026-11-20, 517k eventos
   * TASK_RESUME_REQUESTED desde 20/09): duas lacunas combinadas produziram um
   * loop infinito de ~1 msg/s por tarefa presa no gate de capacidade
   * (setup_not_verified):
   * 1. **Delay fixo de 30s** — sem crescimento, a espera por capacidade que
   *    nunca converge (setup do projeto `failed` sem missão de setup ativa)
   *    reprocessa para sempre no mesmo ritmo. Corrigido com backoff
   *    exponencial calculado no próprio upsert (`defer_count` antigo:
   *    30s → 60s → 120s → … → teto 1800s), mesmo padrão do QueueConsumer.
   * 2. **Duplicatas por correlation_id distinto** — a chave lógica
   *    (type, task_id, correlation_id) não colapsa linhas históricas da mesma
   *    tarefa criadas por emissores diferentes (bridge task_enqueued, monitor,
   *    resolução externa). Cada linha se rearmava independentemente (uma
   *    chegou a defer_count 43k). Corrigido com dedupe na mesma transação:
   *    após o upsert, as demais linhas `pending` do mesmo (type, task_id) são
   *    removidas — nunca publicadas, são ruído; a auditoria do ciclo vive em
   *    motor_operation_log/tarefa_eventos.
   */
  async requeueForDeployRetry(source: QueueMessage, reason: string): Promise<void> {
    const retryMessage = createQueueMessage({
      type: source.type,
      taskId: source.taskId,
      executionId: buildRetryExecutionId(source.executionId, 'deploy-retry'),
      correlationId: source.correlationId ?? source.messageId,
      causationId: source.messageId,
      payload: { ...source.payload, deferredReason: reason, retryAfter: 'exponential-backoff' },
    })
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      // Insere com timestamp futuro para delay no publish. No caminho do
      // upsert o delay cresce com o defer_count existente (30s·2^n, teto
      // 1800s); a atribuição de timestamp precede `defer_count + 1` para
      // usar o valor antigo (MySQL avalia as atribuições em ordem).
      await connection.query(
        `INSERT INTO motor_outbox (message_id, type, destination_queue, task_id, execution_id, payload_json, timestamp, correlation_id, causation_id, status, attempt)
         VALUES (?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 30 SECOND), ?, ?, 'pending', 0) AS requeue_row
         ON DUPLICATE KEY UPDATE
           message_id = requeue_row.message_id,
           destination_queue = requeue_row.destination_queue,
           execution_id = requeue_row.execution_id,
           payload_json = requeue_row.payload_json,
           timestamp = DATE_ADD(NOW(), INTERVAL LEAST(POW(2, defer_count) * 30, 1800) SECOND),
           causation_id = requeue_row.causation_id,
           status = 'pending',
           attempt = 0,
           published_at = NULL,
           defer_count = defer_count + 1,
           updated_at = NOW()`,
        [retryMessage.messageId, retryMessage.type, 'motor.commands', retryMessage.taskId, retryMessage.executionId,
          JSON.stringify(retryMessage.payload), retryMessage.correlationId ?? null, retryMessage.causationId ?? null],
      )
      // Dedupe: mantém apenas a linha recém-rearmada para o par lógico
      // (type, task_id). Duplicatas pending de emissores históricos (outros
      // correlation_ids) nunca foram publicadas — removê-las é seguro e
      // impede que cada uma sustente seu próprio ciclo de retry.
      await connection.query(
        `DELETE FROM motor_outbox
          WHERE type = ? AND task_id = ? AND status = 'pending' AND message_id <> ?`,
        [retryMessage.type, retryMessage.taskId, retryMessage.messageId],
      )
      await connection.commit()
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  async blockTask(taskId: string, reason: string, detail: string, source?: QueueMessage): Promise<void> {
    const excerpt = detail.slice(0, 500)
    const blocked = createTaskBlockedMessage({
      taskId,
      executionId: source ? `${source.executionId}-block-${Date.now()}` : `block-${taskId}-${Date.now()}`,
      correlationId: source?.correlationId ?? source?.messageId,
      causationId: source?.messageId,
      payload: { blockReason: reason, blockCommand: 'motor-v3:deploy', blockExcerpt: excerpt },
    })
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      await connection.query(`INSERT INTO bloqueios (tarefa_id,subtarefa_id,block_reason,block_command,block_excerpt,blocked_at)
        SELECT t.id,NULL,?,?,?,NOW() FROM tarefas t
         WHERE t.external_id=? OR CAST(t.id AS CHAR)=?`, [reason, 'motor-v3:deploy', excerpt, taskId, taskId])
      await this.insertOutbox(connection, blocked)
      await connection.commit()
    } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
  }

  /**
   * Bloqueia todas as tarefas de um lote por conflito de merge com diagnóstico estruturado.
   * Persiste em bloqueios (merge_conflict), promotion_conflict_analyses e tarefa_chats.
   */
  async blockBatchForMergeConflict(
    batchId: string,
    conflictData: {
      baseBranch: string
      taskBranch: string
      baseCommit: string
      taskCommit: string
      mergeBaseCommit: string
      conflictFiles: string[]
      command: string
    },
    source: QueueMessage,
    options: { governedRouted?: boolean } = {},
  ): Promise<void> {
    // D4a (E65, seed 0130): a política de bloqueio do lote por conflito de merge
    // passa a ser decisão de tabela quando a flag `deploy_member_conflict` estiver
    // ligada. A primitiva `deploy_block_batch` reentra neste método com
    // `governedRouted=true` para gravar sem loop; fora disso o caminho legado é
    // exatamente o de antes (paridade com flag desligada).
    if (!options.governedRouted) {
      const governed = await this.routeDeployFailure(
        'deploy_member_conflict',
        'deploy_member_conflict',
        `Lote ${batchId} rejeitado na composicao por conflito de merge em ${conflictData.conflictFiles.length} arquivo(s)`,
        {
          taskId: source.taskId,
          executionId: source.executionId,
          generation: Number(source.attempt ?? 1) || 1,
          metadata: { batchId, conflictData, source, code: 'deploy_member_conflict' },
        },
      )
      if (governed) return
    }
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      
      // Marcar batch como failed
      await connection.query(
        `UPDATE deploy_batches SET status='failed', last_error=?, finished_at=NOW(), updated_at=NOW() WHERE batch_id=? AND status IN ('pending','running')`,
        [`Conflito de merge: ${conflictData.conflictFiles.join(', ')}`, batchId]
      )

      // Atualizar deploy_requests para failed
      await connection.query(
        `UPDATE deploy_requests SET status='failed', last_error=?, finished_at=NOW(), updated_at=NOW() WHERE batch_id=? AND status='running'`,
        [`Conflito de merge: ${conflictData.conflictFiles.join(', ')}`, batchId]
      )
      
      // Buscar tarefas do lote
      const [requests] = await connection.query<Array<RowDataPacket & { external_id: string | null; task_id: number }>>(
        `SELECT t.external_id, dr.tarefa_id AS task_id FROM deploy_requests dr INNER JOIN tarefas t ON t.id=dr.tarefa_id WHERE dr.batch_id=? FOR UPDATE`,
        [batchId]
      )
      
      // Gerar fingerprint único para o conflito
      const fingerprint = `conflict:${batchId}:${conflictData.taskCommit.slice(0, 12)}`
      
      // Preparar JSON de arquivos conflitantes
      const conflictFilesJson = JSON.stringify(conflictData.conflictFiles)
      
      // Preparar evidência estruturada
      const evidenceJson = JSON.stringify({
        type: 'merge_conflict',
        baseBranch: conflictData.baseBranch,
        taskBranch: conflictData.taskBranch,
        baseCommit: conflictData.baseCommit,
        taskCommit: conflictData.taskCommit,
        mergeBaseCommit: conflictData.mergeBaseCommit,
        conflictFiles: conflictData.conflictFiles,
        command: conflictData.command,
        batchId,
      })
      
      // Mensagem descritiva para o chat da tarefa
      const chatMessage = `⚠️ **Conflito de merge detectado no deploy**

**O que aconteceu:** O motor tentou promover seu commit para a branch ${conflictData.baseBranch}, mas encontrou conflitos reais com mudanças que ocorreram na base enquanto você desenvolvia.

**Etapa:** Promoção para branch de integração (git merge)

**Arquivos conflitantes (${conflictData.conflictFiles.length}):**
${conflictData.conflictFiles.map(f => `- \`${f}\``).join('\n')}

**Commit da tarefa:** \`${conflictData.taskCommit.slice(0, 8)}\`
**Branch de destino:** \`${conflictData.baseBranch}\`
**Comando que falhou:** \`${conflictData.command}\`

**Ação necessária:** Rebase ou merge manual da branch ${conflictData.baseBranch} na sua branch de trabalho, resolvendo os conflitos nos arquivos listados. Após resolver, o deploy será tentado novamente.`
      
      for (const request of requests) {
        const taskId = String(request.external_id ?? request.task_id)
        const databaseTaskId = Number(request.task_id)
        
        // 1. Inserir bloqueio com merge_conflict
        const [bloqueioInsert] = await connection.query<ResultSetHeader>(
          `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
           VALUES (?, NULL, 'merge_conflict', ?, ?, NOW())`,
          [databaseTaskId, conflictData.command, `Conflito de merge: ${conflictData.conflictFiles.join(', ')}`.slice(0, 500)]
        )
        const bloqueioId = Number(bloqueioInsert.insertId)
        
        // 2. Inserir em promotion_conflict_analyses
        await connection.query(
          `INSERT INTO promotion_conflict_analyses (
            tarefa_id, bloqueio_id, fingerprint, base_branch, task_branch,
            base_commit, task_commit, merge_base_commit, conflict_files_json,
            evidence_json, status, confidence, recommendation, started_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'high', 'manual_rebase', NOW(), NOW())`,
          [
            databaseTaskId,
            bloqueioId,
            fingerprint,
            conflictData.baseBranch,
            conflictData.taskBranch,
            conflictData.baseCommit || 'unknown',
            conflictData.taskCommit,
            conflictData.mergeBaseCommit || 'unknown',
            conflictFilesJson,
            evidenceJson,
          ]
        )
        
        // 3. Inserir mensagem no chat da tarefa
        const [chatInsert] = await connection.query<ResultSetHeader>(
          `INSERT INTO tarefa_chats (tarefa_id, role, texto, created_at) VALUES (?, 'assistant', ?, NOW())`,
          [databaseTaskId, chatMessage]
        )
        await this.realtime.appendChatMessage(connection, databaseTaskId, {
          id: Number(chatInsert.insertId), role: 'assistant', texto: chatMessage,
        })
        
        // 4. Publicar evento TASK_BLOCKED no outbox (feed operacional)
        const blocked = createTaskBlockedMessage({
          taskId,
          executionId: `${source.executionId}-merge-conflict-${batchId}`,
          correlationId: source.correlationId ?? source.messageId,
          causationId: source.messageId,
          payload: {
            blockReason: 'merge_conflict',
            blockCommand: conflictData.command,
            blockExcerpt: `Conflito de merge: ${conflictData.conflictFiles.join(', ')}`.slice(0, 500),
            batchId,
            databaseTaskId,
            conflictFiles: conflictData.conflictFiles,
            baseBranch: conflictData.baseBranch,
            taskBranch: conflictData.taskBranch,
            taskCommit: conflictData.taskCommit,
          },
        })
        await this.insertOutbox(connection, blocked)
      }
      
      await connection.commit()
      // task-p2-1272/2120: conflito terminal fecha a janela crítica do batch
      // (integração + swap) — liberação melhor esforço pós-commit (TTL é a
      // última barreira); nunca vaza lease. Flag desligada = zero queries.
      if (await this.windowReleaseEnabled()) {
        await this.releaseBatchLeases(deployBatchLeaseHolderId(batchId))
          .catch(error => console.warn(JSON.stringify({
            event: 'batch_window_release_failed', batchId, path: 'blockBatchForMergeConflict',
            error: error instanceof Error ? error.message : String(error),
          })))
      }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /**
   * Isola membros conflitantes do batch: devolve o request a pending (sem batch_id),
   * grava bloqueio deploy_member_conflict e promotion_conflict_analyses.
   * Operação atômica — todas as alterações persistem ou nenhuma.
   */
  async isolateConflictingMembers(
    batchId: string,
    conflicts: MemberConflictResult[],
    source: QueueMessage,
  ): Promise<void> {
    if (conflicts.length === 0) return
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      for (const conflict of conflicts) {
        // 1. Devolver request a pending e desassociar do batch
        await connection.query(
          `UPDATE deploy_requests
             SET status='pending', batch_id=NULL, last_error=NULL,
                 finished_at=NULL, updated_at=NOW()
           WHERE batch_id=? AND tarefa_id=? AND status IN ('pending','running')`,
          [batchId, conflict.databaseTaskId],
        )
        // 2. Gravar bloqueio informativo deploy_member_conflict
        const excerpt = `Conflito de cherry-pick no compose do batch ${batchId}: ${conflict.conflictFiles.length > 0 ? conflict.conflictFiles.join(', ') : conflict.conflictExcerpt}`
        const [bloqueioResult] = await connection.query<ResultSetHeader>(
          `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
           VALUES (?, NULL, 'deploy_member_conflict', ?, ?, NOW())`,
          [conflict.databaseTaskId, `motor-v3:composeBatch:${batchId}`, excerpt.slice(0, 500)],
        )
        const bloqueioId = Number(bloqueioResult.insertId)
        // 3. Gravar promotion_conflict_analyses (idempotente por fingerprint)
        // char(64): prefixo curto + batchId truncado + commit garante unicidade dentro do limite
        const fingerprint = `mc:${batchId.slice(0, 36)}:${conflict.taskCommit.slice(0, 12)}`.slice(0, 64)
        const conflictFilesJson = JSON.stringify(conflict.conflictFiles)
        const evidenceJson = JSON.stringify({
          type: 'cherry_pick_conflict',
          batchId,
          taskCommit: conflict.taskCommit,
          conflictFiles: conflict.conflictFiles,
          conflictExcerpt: conflict.conflictExcerpt,
        })
        // INSERT IGNORE garante idempotência: se fingerprint já existe, não duplica
        await connection.query(
          `INSERT IGNORE INTO promotion_conflict_analyses (
            tarefa_id, bloqueio_id, fingerprint, base_branch, task_branch,
            base_commit, task_commit, merge_base_commit, conflict_files_json,
            evidence_json, status, confidence, recommendation, started_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'high', 'rebase_integration', NOW(), NOW())`,
          [
            conflict.databaseTaskId,
            bloqueioId,
            fingerprint,
            'base-desenvolvimento',
            `integration-${conflict.taskId}`,
            'unknown',
            conflict.taskCommit,
            'unknown',
            conflictFilesJson,
            evidenceJson,
          ],
        )
        // 4. Mensagem no chat da tarefa para visibilidade
        const chatMessage = `⚠️ **Conflito isolado no compose do batch de deploy**\n\n` +
          `Seu commit \`${conflict.taskCommit.slice(0, 8)}\` conflitou com outro membro do lote durante o cherry-pick.\n\n` +
          `**Arquivos conflitantes (${conflict.conflictFiles.length}):**\n${conflict.conflictFiles.map(f => `- \`${f}\``).join('\n') || '- (não identificados)'}\n\n` +
          `**O que acontece agora:** Seu deploy foi separado do lote e retornará à fila após a resolução do conflito. ` +
          `Os demais membros do lote seguem normalmente.\n\n` +
          `**Ação necessária:** Rebase da branch de integração sobre a base atualizada para resolver o conflito.`
        const [chatInsert] = await connection.query<ResultSetHeader>(
          `INSERT INTO tarefa_chats (tarefa_id, role, texto, created_at) VALUES (?, 'assistant', ?, NOW())`,
          [conflict.databaseTaskId, chatMessage],
        )
        await this.realtime.appendChatMessage(connection, conflict.databaseTaskId, {
          id: Number(chatInsert.insertId), role: 'assistant', texto: chatMessage,
        })
        // 5. Evento TASK_BLOCKED no outbox para o feed operacional
        const blocked = createTaskBlockedMessage({
          taskId: conflict.taskId,
          executionId: `${source.executionId}-member-conflict-${batchId}`,
          correlationId: source.correlationId ?? source.messageId,
          causationId: source.messageId,
          payload: {
            blockReason: 'deploy_member_conflict',
            blockCommand: `motor-v3:composeBatch:${batchId}`,
            blockExcerpt: excerpt.slice(0, 500),
          },
        })
        await this.insertOutbox(connection, blocked)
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
   * Grava promotion_conflict_analyses para um membro isolado (usada quando
   * TODOS os membros conflitam e o batch falha — sem isolateConflictingMembers).
   * Idempotente por fingerprint (INSERT IGNORE).
   */
  async recordMemberConflictAnalysis(params: {
    databaseTaskId: number
    batchId: string
    baseBranch: string
    taskCommit: string
    conflictFiles: string[]
    conflictExcerpt: string
  }): Promise<void> {
    const fingerprint = `mc:${params.batchId.slice(0, 36)}:${params.taskCommit.slice(0, 12)}`.slice(0, 64)
    const conflictFilesJson = JSON.stringify(params.conflictFiles)
    const evidenceJson = JSON.stringify({
      type: 'cherry_pick_conflict',
      batchId: params.batchId,
      taskCommit: params.taskCommit,
      conflictFiles: params.conflictFiles,
      conflictExcerpt: params.conflictExcerpt,
    })
    // Inserir bloqueio primeiro (promotion_conflict_analyses referencia bloqueio_id)
    const [bloqueioResult] = await this.pool.query<ResultSetHeader>(
      `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
       VALUES (?, NULL, 'deploy_member_conflict', ?, ?, NOW())`,
      [params.databaseTaskId, `motor-v3:composeBatch:${params.batchId}`, params.conflictExcerpt.slice(0, 500)],
    )
    await this.pool.query(
      `INSERT IGNORE INTO promotion_conflict_analyses (
        tarefa_id, bloqueio_id, fingerprint, base_branch, task_branch,
        base_commit, task_commit, merge_base_commit, conflict_files_json,
        evidence_json, status, confidence, recommendation, started_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'high', 'rebase_integration', NOW(), NOW())`,
      [
        params.databaseTaskId,
        Number(bloqueioResult.insertId),
        fingerprint,
        params.baseBranch,
        `integration-task-${params.databaseTaskId}`,
        'unknown',
        params.taskCommit,
        'unknown',
        conflictFilesJson,
        evidenceJson,
      ],
    )
  }

  /**
   * Evidência completa da falha de um gate (test_runs + test_failures).
   * Incidente 2026-10-23: a mensagem TEST_RUN_COMPLETED viajava com stdout/stderr
   * vazios e o bloqueio ficava sem diagnóstico; a evidência real está no banco.
   */
  async loadGateFailureEvidence(testRunId: number): Promise<{
    exitCode: number | null
    status: string
    stdout: string
    stderr: string
    buildCommand: string | null
    testCommand: string | null
    sourceFiles: string[]
  } | null> {
    const [runRows] = await this.pool.query<Array<RowDataPacket & {
      exit_code: number | null; status: string; stdout: string | null; stderr: string | null
      build_command: string | null; test_command: string | null
    }>>(
      `SELECT exit_code, status, stdout, stderr, build_command, test_command FROM test_runs WHERE id=? LIMIT 1`,
      [testRunId],
    )
    const run = runRows[0]
    if (!run) return null
    const [failureRows] = await this.pool.query<Array<RowDataPacket & { source_file: string | null; suite: string | null }>>(
      `SELECT source_file, suite FROM test_failures WHERE test_run_id=? AND (source_file IS NOT NULL OR suite IS NOT NULL)`,
      [testRunId],
    )
    return {
      exitCode: run.exit_code == null ? null : Number(run.exit_code),
      status: String(run.status),
      stdout: String(run.stdout ?? ''),
      stderr: String(run.stderr ?? ''),
      buildCommand: run.build_command ?? null,
      testCommand: run.test_command ?? null,
      // `suite` frequentemente carrega o caminho do arquivo de teste (o parser
      // do gate preenche `source_file` só para falhas de import). Sem ele, a
      // atribuição de culpa ficava sem evidência estruturada (incidente
      // 2026-10-29 batch 161). Filtra valores que parecem caminho de código.
      sourceFiles: failureRows
        .flatMap(row => [row.source_file, row.suite])
        .map(value => (value == null ? '' : String(value)))
        .filter(value => /\.(?:tsx?|jsx?|mjs|cjs|sql)$/.test(value)),
    }
  }

  /** Membros ativos de um batch (requests ainda associados ao lote). */
  async batchMembers(batchId: string): Promise<Array<{ databaseTaskId: number; taskId: string; requestedCommit: string }>> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { tarefa_id: number; external_id: string | null; requested_commit: string | null }>>(
      `SELECT dr.tarefa_id, t.external_id, dr.requested_commit
         FROM deploy_requests dr INNER JOIN tarefas t ON t.id = dr.tarefa_id
        WHERE dr.batch_id=? AND dr.status IN ('pending','running')`,
      [batchId],
    )
    return rows.map(row => ({
      databaseTaskId: Number(row.tarefa_id),
      taskId: String(row.external_id ?? row.tarefa_id),
      requestedCommit: String(row.requested_commit ?? ''),
    }))
  }

  /**
   * Flag `deterministic_hotspot_merge`: habilita a fusão determinística de
   * conflitos puramente aditivos em arquivos hotspot no composeBatch.
   * Padrão do motor para flags em motor_configuracoes (RolloutPolicy):
   * ausência, valor inválido, indisponibilidade da tabela ou erro de leitura
   * significam DESLIGADA — o fluxo de isolamento de membros segue intacto.
   */
  async isDeterministicHotspotMergeEnabled(): Promise<boolean> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { valor?: unknown }>>(
        'SELECT valor FROM motor_configuracoes WHERE chave = ? LIMIT 1',
        ['deterministic_hotspot_merge'],
      )
      return ['1', 'true', 'on', 'yes', 'sim'].includes(String(rows[0]?.valor ?? '').trim().toLowerCase())
    } catch (error) {
      console.warn('[DeployRepository] não foi possível ler deterministic_hotspot_merge; fusão desligada:', error instanceof Error ? error.message : String(error))
      return false
    }
  }

  /**
   * Lista `deploy_additive_hotspots`: caminhos (relativos à raiz do repositório)
   * de arquivos de registro onde cada tarefa apenas ADICIONA linhas. JSON
   * ausente/inválido ou vazio → lista vazia (feature inerte: nenhum conflito é
   * candidato à fusão, comportamento idêntico ao atual).
   */
  async additiveHotspotPaths(): Promise<string[]> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { valor?: unknown }>>(
        'SELECT valor FROM motor_configuracoes WHERE chave = ? LIMIT 1',
        ['deploy_additive_hotspots'],
      )
      const raw = rows[0]?.valor
      const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw
      if (!Array.isArray(parsed)) return []
      return parsed.map(item => String(item ?? '').trim()).filter(Boolean)
    } catch (error) {
      console.warn('[DeployRepository] não foi possível ler deploy_additive_hotspots; nenhum hotspot configurado:', error instanceof Error ? error.message : String(error))
      return []
    }
  }

  /**
   * Isola os membros culpados por falha do gate pre_deploy do commit composto
   * e devolve os inocentes à fila para re-composição (incidente 2026-10-23:
   * 1 membro com migration quebrada/erro de build bloqueava o batch inteiro).
   *
   * Transação única: culpados → request failed + bloqueio
   * `deploy_pre_gate_member_failed` + TASK_BLOCKED; inocentes → request volta a
   * pending sem batch; batch → failed; outbox DEPLOY_BATCH_FAILED;
   * insertPendingDispatches para re-compor os inocentes no próximo ciclo.
   */
  async isolateGateFailureMembers(params: {
    batchId: string
    culprits: Array<{ databaseTaskId: number; taskId: string }>
    reason: string
    excerpt: string
    evidence: Array<{ databaseTaskId: number; evidencePath: string; memberFile: string }>
    source: QueueMessage
    /** D4a: primitiva `deploy_isolate_gate_members` reentra pelo caminho de escrita. */
    governedRouted?: boolean
  }): Promise<{ isolated: number; recomposed: number }> {
    const { batchId, culprits, reason, excerpt, evidence, source } = params
    if (culprits.length === 0) return { isolated: 0, recomposed: 0 }
    // D4a (E66, seed 0130): isolamento de membros por falha de gate como política
    // de catálogo. Com a flag ligada e a ação terminal executada, a primitiva já
    // gravou (reentrando com governedRouted); pular a escrita direta evita
    // duplicar bloqueios/re-composição. Flag desligada = fluxo de hoje.
    if (!params.governedRouted) {
      const governed = await this.routeDeployFailure(
        'deploy_gate_isolation',
        'deploy_gate_isolation',
        `Lote ${batchId}: ${culprits.length} membro(s) isolado(s) por falha no gate pre-deploy`,
        {
          taskId: source.taskId,
          executionId: source.executionId,
          generation: Number(source.attempt ?? 1) || 1,
          metadata: { batchId, isolationParams: params, code: 'deploy_gate_isolation' },
        },
      )
      if (governed) return { isolated: culprits.length, recomposed: 0 }
    }
    const culpritIds = culprits.map(member => member.databaseTaskId)
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const placeholders = culpritIds.map(() => '?').join(',')
      // 1. Culpados: request falha + bloqueio individual com evidência
      await connection.query(
        `UPDATE deploy_requests
            SET status='failed', last_error=?, finished_at=NOW(), updated_at=NOW()
          WHERE batch_id=? AND tarefa_id IN (${placeholders}) AND status IN ('pending','running')`,
        [reason.slice(0, 500), batchId, ...culpritIds],
      )
      // 2. Inocentes: request volta a pending, fora do batch (re-composição)
      const [recomposed] = await connection.query<ResultSetHeader>(
        `UPDATE deploy_requests
            SET status='pending', batch_id=NULL, last_error=NULL,
                started_at=NULL, finished_at=NULL, updated_at=NOW()
          WHERE batch_id=? AND status IN ('pending','running') AND tarefa_id NOT IN (${placeholders})`,
        [batchId, ...culpritIds],
      )
      // 3. Batch falha com o motivo do isolamento
      await connection.query(
        `UPDATE deploy_batches
            SET status='failed', last_error=?, finished_at=NOW(), updated_at=NOW()
          WHERE batch_id=? AND status IN ('pending','running')`,
        [reason.slice(0, 500), batchId],
      )
      for (const culprit of culprits) {
        const memberEvidence = evidence.filter(item => item.databaseTaskId === culprit.databaseTaskId)
        const detail = [
          excerpt,
          memberEvidence.length > 0
            ? `Evidência: ${memberEvidence.map(item => `${item.evidencePath} (em ${item.memberFile})`).join('; ')}`
            : '',
        ].filter(Boolean).join('\n')
        const [bloqueioResult] = await connection.query<ResultSetHeader>(
          `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
           VALUES (?, NULL, 'deploy_pre_gate_member_failed', ?, ?, NOW())`,
          [culprit.databaseTaskId, `motor-v3:gate:${batchId}`, detail.slice(0, 500)],
        )
        // 4. Mensagem no chat da tarefa para visibilidade
        const chatMessage = `⚠️ **Gate pre_deploy do lote falhou — sua tarefa foi isolada**\n\n` +
          `O gate do commit composto do batch \`${batchId}\` falhou e a evidência aponta para arquivos da sua tarefa:\n` +
          `${memberEvidence.map(item => `- \`${item.evidencePath}\``).join('\n') || '- (ver resumo do gate)'}\n\n` +
          `**Resumo da falha:** ${excerpt.slice(0, 300)}\n\n` +
          `**O que acontece agora:** somente a sua tarefa foi bloqueada; os demais membros do lote voltaram à fila e serão re-compostos sem ela. ` +
          `Corrija a causa (build/teste/migration) e desbloqueie a tarefa para novo deploy.`
        const [chatInsert] = await connection.query<ResultSetHeader>(
          `INSERT INTO tarefa_chats (tarefa_id, role, texto, created_at) VALUES (?, 'assistant', ?, NOW())`,
          [culprit.databaseTaskId, chatMessage],
        )
        await this.realtime.appendChatMessage(connection, culprit.databaseTaskId, {
          id: Number(chatInsert.insertId), role: 'assistant', texto: chatMessage,
        })
        // 5. Eventos canônicos no outbox (feed operacional + Monitor-Resolvedor)
        const blocked = createTaskBlockedMessage({
          taskId: culprit.taskId,
          executionId: `${source.executionId}-gate-member-${batchId}`,
          correlationId: source.correlationId ?? source.messageId,
          causationId: source.messageId,
          payload: {
            blockReason: 'deploy_pre_gate_member_failed',
            blockCommand: `motor-v3:gate:${batchId}`,
            blockExcerpt: detail.slice(0, 500),
            blockId: Number(bloqueioResult.insertId),
            batchId,
            databaseTaskId: culprit.databaseTaskId,
          },
        })
        await this.insertOutbox(connection, blocked)
        await this.insertOutbox(connection, createQueueMessage({
          type: 'TASK_DEPLOY_BLOCKED',
          taskId: culprit.taskId,
          executionId: source.executionId,
          correlationId: source.correlationId ?? source.messageId,
          causationId: source.messageId,
          payload: { batchId, reason: reason.slice(0, 500) },
        }))
      }
      await this.insertOutbox(connection, createQueueMessage({
        type: 'DEPLOY_BATCH_FAILED',
        taskId: source.taskId,
        executionId: source.executionId,
        correlationId: source.correlationId ?? source.messageId,
        causationId: source.messageId,
        payload: { batchId, reason: reason.slice(0, 500), isolatedMembers: culprits.map(member => member.taskId) },
      }))
      // 6. Re-composição: devolve dispatch aos inocentes
      await this.insertPendingDispatches(connection)
      await connection.commit()
      // task-p2-1272/2120: isolamento terminal libera a janela crítica do lote
      // (integração + swap) — melhor esforço pós-commit; TTL é a última
      // barreira. Flag desligada = zero queries novas.
      if (await this.windowReleaseEnabled()) {
        await this.releaseBatchLeases(deployBatchLeaseHolderId(batchId))
          .catch(error => console.warn(JSON.stringify({
            event: 'batch_window_release_failed', batchId, path: 'isolateGateFailureMembers',
            error: error instanceof Error ? error.message : String(error),
          })))
      }
      return { isolated: culprits.length, recomposed: Number(recomposed.affectedRows ?? 0) }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  withIntegration(context: Omit<DeployTaskContext, 'integrationPath' | 'integrationBranch' | 'integrationCommit'>, integrationCommit: string): DeployTaskContext {
    const safeTask = context.taskId.replace(/[^a-zA-Z0-9._-]/g, '-')
    return {
      ...context, integrationCommit,
      integrationPath: `${this.worktreeRoot}/${safeTask}/integration`,
      integrationBranch: `motor-v3-work/integration-${safeTask}`,
    }
  }

  /** Flag de integração imediata na base ao verificar (`motor.integration.onVerified`). */
  async isIntegrateOnVerifyEnabled(): Promise<boolean> {
    return isIntegrateOnVerifyEnabled(this.pool)
  }

  /**
   * Flag da fila de integrações held (`motor.deploy.drain.integrationQueue`,
   * migration 0126). Ausente/ilegível = desligado (fail-safe): o fluxo legado
   * de integração permanece byte a byte inalterado.
   */
  async isIntegrationQueueEnabled(): Promise<boolean> {
    // Flag desligada/ilegível = `false` (falha segura). Os chokepoints chamam
    // esta leitura APÓS o commit da transação terminal: com resolver puro
    // (testes novos) são zero queries; com o resolver de governança padrão
    // (contrato antigo) a leitura extra ocorre depois de esgotado o script de
    // queries do teste, preservando a ordem posicional dos fakes legados.
    try { return Boolean(await this.flagResolver(DRAIN_INTEGRATION_QUEUE_FLAG)) }
    catch { return false }
  }

  /**
   * Guarda dos releases de lease nos chokepoints terminais (task-p2-1272/2120).
   * Só repositórios com o wiring novo (resolver explícito) + flag ligada emitem
   * queries de `motor_queue_leadership`; o contrato antigo permanece byte a
   * byte (nenhuma query extra), e a flag desligada também não emite nada.
   */
  private async windowReleaseEnabled(): Promise<boolean> {
    if (!this.windowWired) return false
    return this.isIntegrationQueueEnabled()
  }

  /**
   * Fila de integrações held (task-p2-1272/2117): grava a integração de uma
   * tarefa como `held` quando o lock de integração/deploy está tomado por um
   * batch. Chamado na MESMA transação do gate aprovado — o verified não falha
   * e nada é empurrado para a base. Idempotente por tarefa (UNIQUE
   * `motor_held_integrations.tarefa_id` + INSERT IGNORE); motivo truncado por
   * BYTES (regra 2026-12-07: coluna TEXT mede-se em bytes, nunca `.length`).
   */
  async holdIntegration(connection: PoolConnection, held: HeldIntegration): Promise<void> {
    await connection.query(
      `INSERT IGNORE INTO motor_held_integrations
         (tarefa_id, subtarefa_id, integracao_commit, branch_alvo, base_commit_esperada, status, motivo)
       VALUES (?, ?, ?, ?, ?, 'held', ?)`,
      [held.tarefaId, held.subtarefaId ?? null, held.integracaoCommit, held.branchAlvo,
       held.baseCommitEsperada, truncateResultadoUtf8(held.motivo, 4_000)],
    )
  }

  /**
   * Fallback idempotente do caminho do consumidor (task-p2-1272/2117): a fila é
   * gravada primeiramente na MESMA transação do gate (`continueAfterPreDeployGate`);
   * se o consumidor constatar o lock tomado sem a linha persistida (ex.: verified
   * sem transação de gate associada), esta chamada garante a entrada. UNIQUE
   * `tarefa_id` + INSERT IGNORE tornam as duas rotas comutativas — jamais
   * duplicam ou sobrescrevem item já aplicado pelo reconciler.
   */
  async holdIntegrationForTask(held: HeldIntegration): Promise<void> {
    const connection = await this.pool.getConnection()
    try { await this.holdIntegration(connection, held) } finally { connection.release() }
  }

  /**
   * task-p2-1272/2122 (observabilidade): item `held` ainda pendente da tarefa,
   * usado pelo consumer para espelhar no chat a retenção produzida na MESMA
   * transação do gate pre_deploy (`continueAfterPreDeployGate`), que não tem
   * acesso ao sink de eventos. Sem linha/erro de leitura = `null` — diagnóstico
   * jamais derruba o fluxo do gate.
   */
  async findHeldIntegrationForTask(
    taskId: string,
  ): Promise<{ integracaoCommit: string; motivo: string | null } | null> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { integracao_commit: string | null; motivo: string | null }>>(
        `SELECT hi.integracao_commit, hi.motivo
           FROM motor_held_integrations hi
           JOIN tarefas t ON t.id = hi.tarefa_id
          WHERE (t.external_id = ? OR CAST(t.id AS CHAR) = ?)
            AND hi.status = 'held'
          ORDER BY hi.created_at DESC
          LIMIT 1`,
        [taskId, taskId],
      )
      const commit = String(rows[0]?.integracao_commit ?? '').trim()
      if (!commit) return null
      return { integracaoCommit: commit, motivo: rows[0]?.motivo != null ? String(rows[0].motivo) : null }
    } catch {
      return null
    }
  }

  /**
   * GF5: executa `fn` sob o lease de integração `key` (mesmo contrato do loop
   * da GF4 — extraído para `features/integration-lease.ts`). A chave é composta
   * pelo chamador (`resolvePromotionTarget` → `project:<slug>:integration:<feat>`).
   */
  async withIntegrationLease<T>(key: string, fn: () => Promise<T>, deps: IntegrationLeaseDeps = {}): Promise<T> {
    return withIntegrationLease(this.pool, key, fn, deps)
  }

  // ---------------------------------------------------------------------------
  // task-p2-1272 / subtarefa 4 — janela crítica do batch (BatchIntegrationWindow)
  //
  // O lote segura o lease de integração (mesmas chaves da subtarefa 1) com dono
  // `deploy-batch:<batchId>` do compose ao finalize, mais o lease de swap
  // `global:deploy-swap` do pré-promote ao finalize. Toda liberação de ponta a
  // ponta passa pelos chokepoints terminais abaixo (`releaseBatchLeases` por
  // holder), que nunca lançam o transaction terminal por falha de lease.
  // ---------------------------------------------------------------------------

  /** Disputa única (sem retry): assume lease expirado ou do próprio holder. */
  async tryAcquireLeaseOnce(key: string, holderId: string, ttlMs: number): Promise<boolean> {
    return tryAcquireIntegrationLease(this.pool, key, holderId, ttlMs)
  }

  /**
   * Renova o TTL apenas dos leases vivos ainda pertencentes ao holder
   * (0 linhas = janela perdida: expirou ou foi tomada — detecção R7).
   */
  async renewBatchLeases(holderId: string, ttlMs: number): Promise<number> {
    const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000))
    const [result] = await this.pool.query<ResultSetHeader>(
      `UPDATE motor_queue_leadership
          SET lease_expires_at = DATE_ADD(NOW(3), INTERVAL ? SECOND), updated_at = NOW(3)
        WHERE holder_id = ? AND lease_expires_at > NOW(3)`,
      [ttlSeconds, holderId],
    )
    return result.affectedRows
  }

  /**
   * Expira todos os leases vivos do holder (chaves de integração + swap).
   * Idempotente e seguro: nunca libera hold de outro dono. Executa na
   * transação informada quando houver (chokepoints terminais); erro de
   * liberação é registrado pelo chamador e jamais derruba o fechamento.
   */
  async releaseBatchLeases(holderId: string, connection?: PoolConnection): Promise<number> {
    const executor = connection ?? this.pool
    const [result] = await executor.query<ResultSetHeader>(
      `UPDATE motor_queue_leadership
          SET lease_expires_at = NOW(3), updated_at = NOW(3)
        WHERE holder_id = ? AND lease_expires_at > NOW(3)`,
      [holderId],
    )
    return result.affectedRows
  }

  /**
   * Chaves de integração do lote — MESMA derivação da subtarefa 1
   * (`integrationResourceKey` por layout/slug/repositório dos membros).
   * Erro de leitura → `[]`: o portão duro do swap e o lock de deploy seguem
   * válidos; a decisão de held continua lendo o lock histórico.
   */
  async batchIntegrationLeaseKeys(batchId: string): Promise<string[]> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & {
        project_layout: string | null
        repo_path: string | null
        project_slug: string | null
      }>>(
        `SELECT DISTINCT COALESCE(pmc.project_layout,'monorepo') AS project_layout, dr.repo_path, fn.project_slug
           FROM deploy_requests dr
           INNER JOIN tarefas t ON t.id = dr.tarefa_id
           LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id = t.projeto_id
           LEFT JOIN funcionalidades fn ON fn.id = t.funcionalidade_id
          WHERE dr.batch_id = ?`,
        [batchId],
      )
      const keys = new Set<string>()
      for (const row of rows) {
        const raw = String(row.repo_path ?? '').trim()
        if (!raw) continue
        const mapped = mapHostRepoPathToContainer(raw) ?? raw
        keys.add(integrationResourceKey({
          projectLayout: row.project_layout === 'standalone' ? 'standalone' : 'monorepo',
          repoPath: mapped,
          projectSlug: row.project_slug ? String(row.project_slug) : null,
        }))
      }
      return [...keys]
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'batch_integration_keys_lookup_failed', batchId,
        error: error instanceof Error ? error.message : String(error),
      }))
      return []
    }
  }

  /** Estado atual de um lease (`null` = linha inexistente). Erro → `null` (falha segura). */
  async inspectLease(key: string): Promise<{ holderId: string; live: boolean } | null> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { holder_id: string; live: number | string }>>(
        `SELECT holder_id, (lease_expires_at > NOW(3)) AS live FROM motor_queue_leadership WHERE leadership_key = ? LIMIT 1`,
        [key],
      )
      const row = rows[0]
      if (!row) return null
      return { holderId: String(row.holder_id), live: Number(row.live) === 1 }
    } catch {
      return null
    }
  }

  /**
   * Status do lote para veredito de holder morto (R7). Erro/ausência → `null`
   * (tratado como batch inexistente pelo chamador).
   */
  async batchWindowOwnerStatus(batchId: string): Promise<string | null> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { status: string }>>(
        `SELECT status FROM deploy_batches WHERE batch_id = ? LIMIT 1`, [batchId],
      )
      return rows[0] ? String(rows[0].status) : null
    } catch {
      return null
    }
  }

  /**
   * Expira manualmente lease VIVO cujo holder-batch está morto (R7 — takeover
   * só do holder apontado; nunca toca dono vivo). Retorna `true` se expirou.
   */
  async forceExpireDeadBatchLease(key: string, holderId: string): Promise<boolean> {
    const [result] = await this.pool.query<ResultSetHeader>(
      `UPDATE motor_queue_leadership SET lease_expires_at = NOW(3), updated_at = NOW(3)
        WHERE leadership_key = ? AND holder_id = ? AND lease_expires_at > NOW(3)`,
      [key, holderId],
    )
    return result.affectedRows > 0
  }

  /**
   * Algum batch detém a janela de integração agora (lease vivo
   * `deploy-batch:*`, qualquer chave). Consumido pela decisão `held` da
   * subtarefa 1 (janela compose→finalize, hoje maior que o lock de deploy).
   * Erro de leitura → `false` (fallback seguro: só o lock histórico decide).
   */
  async isBatchIntegrationWindowActive(): Promise<boolean> {
    try {
      const [rows] = await this.pool.query<RowDataPacket[]>(
        `SELECT 1 AS one FROM motor_queue_leadership
          WHERE holder_id LIKE 'deploy-batch:%' AND lease_expires_at > NOW(3) LIMIT 1`,
      )
      return rows.length > 0
    } catch {
      return false
    }
  }

  /**
   * Janela de swap ativa (subtarefa 5 pausa claims aqui; subtarefa 6 reporta).
   * Erro de leitura → `false` (falha segura para o caminho legado).
   */
  async isDeploySwapWindowActive(): Promise<boolean> {
    try {
      const [rows] = await this.pool.query<RowDataPacket[]>(
        `SELECT 1 AS one FROM motor_queue_leadership
          WHERE leadership_key = ? AND holder_id LIKE 'deploy-batch:%' AND lease_expires_at > NOW(3) LIMIT 1`,
        [DEPLOY_SWAP_LEASE_KEY],
      )
      return rows.length > 0
    } catch {
      return false
    }
  }

  /**
   * Registra o merge commit da base no `task_runtime_facts` após integração
   * imediata bem-sucedida — UI e auditoria passam a apontar para o commit que
   * efetivamente está na base (não mais o pré-integração).
   */
  async markTaskIntegrated(databaseTaskId: number, baseCommit: string): Promise<void> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      // task-p2-1359/2394: a integração terminal é fato de status — a projeção
      // realtime (ex. running→completed) sai no MESMO commit do fato. Sem diff
      // derivado (status já era o projeto, ex. re-marcação idempotente), o
      // append não grava nenhum evento.
      const before = await new DerivedTaskStatusResolver(connection).resolve(String(databaseTaskId))
      await connection.query(
        `INSERT INTO task_runtime_facts
           (tarefa_id, terminal_status, terminal_at, integration_confirmed_at, integration_commit_sha, created_at, updated_at)
         VALUES (?, 'completed', NOW(), NOW(), ?, NOW(), NOW())
         ON DUPLICATE KEY UPDATE integration_confirmed_at = NOW(), integration_commit_sha = VALUES(integration_commit_sha), updated_at = NOW()`,
        [databaseTaskId, baseCommit],
      )
      await this.realtime.append(connection, databaseTaskId, before)
      await connection.commit()
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /** Gate verde é uma invariant do deploy, inclusive em retry/restart. */
  async assertPreDeployGate(context: DeployTaskContext): Promise<void> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { id: number; status: string; failures: number | string }>>(
      `SELECT tr.id,tr.status,(SELECT COUNT(*) FROM test_failures tf WHERE tf.test_run_id=tr.id) AS failures
         FROM test_runs tr WHERE tr.tarefa_id=? AND tr.phase='pre_deploy' AND tr.commit_sha=?
         ORDER BY tr.finished_at DESC,tr.id DESC LIMIT 1`, [context.databaseTaskId, context.integrationCommit],
    )
    const gate = rows[0]
    if (!gate || gate.status !== 'passed' || Number(gate.failures) > 0) throw new Error('Deploy bloqueado: gate pre_deploy ausente ou vermelho para o commit de integração')
  }

  /** Persiste pedido e comando de lote na mesma transação. */
  async acceptRequest(context: DeployTaskContext, source: QueueMessage): Promise<{ requestId: number; accepted: boolean }> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      await this.assertStillEligible(connection, context)
      const [insert] = await connection.query<ResultSetHeader>(
        `INSERT INTO deploy_requests (tarefa_id,repo_path,status,requested_commit,base_branch,generation,parent_generation,requested_at,updated_at,funcionalidade_id)
         VALUES (?,?,'pending',?,?,
           (SELECT COALESCE(MAX(s.generation), 1) FROM subtarefas s WHERE s.tarefa_id = ?),
           (SELECT CASE WHEN COALESCE(MAX(s.generation), 1) > 1 THEN MAX(s.generation) - 1 ELSE NULL END FROM subtarefas s WHERE s.tarefa_id = ?),
           NOW(),NOW(),?)
         ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id),
           repo_path=IF(status='pending',VALUES(repo_path),repo_path),
           requested_commit=IF(status='pending',VALUES(requested_commit),requested_commit),
           base_branch=IF(status='pending',VALUES(base_branch),base_branch),
           generation=IF(status='pending',VALUES(generation),generation),
           parent_generation=IF(status='pending',VALUES(parent_generation),parent_generation),
           funcionalidade_id=IF(status='pending',VALUES(funcionalidade_id),funcionalidade_id),
           updated_at=IF(status='pending',NOW(),updated_at)`,
        [context.databaseTaskId, context.repoPath, context.integrationCommit, context.baseBranch,
         context.databaseTaskId, context.databaseTaskId,
         // GF10: vínculo do pedido com a entidade (NULL = avulso / fluxo atual).
         context.funcionalidadeId ?? null],
      )
      const requestId = Number(insert.insertId)
      const [requests] = await connection.query<Array<RowDataPacket & { status: string }>>(
        `SELECT status FROM deploy_requests WHERE id=? FOR UPDATE`, [requestId],
      )
      if (requests[0]?.status !== 'pending') {
        await connection.commit()
        return { requestId, accepted: false }
      }
      const accepted = createQueueMessage({ type: 'DEPLOY_REQUEST_ACCEPTED', taskId: context.taskId, executionId: source.executionId,
        correlationId: source.correlationId ?? source.messageId, causationId: source.messageId,
        payload: { requestId: Number(insert.insertId), expectedCommit: context.integrationCommit } })
      await this.insertOutbox(connection, accepted)
      await connection.commit()
      return { requestId, accepted: true }
    } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
  }

  /** Converte o fato TEST_RUN_COMPLETED em próximo comando; não há espera ativa. */
  async continueAfterPreDeployGate(taskId: string, testRunId: number, source: QueueMessage): Promise<{ accepted: boolean; reason?: string }> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [runs] = await connection.query<Array<RowDataPacket & { status: string; failures: number | string; commit_sha: string }>>(
        `SELECT tr.status,tr.commit_sha,(SELECT COUNT(*) FROM test_failures tf WHERE tf.test_run_id=tr.id) AS failures
           FROM test_runs tr WHERE tr.id=? AND tr.phase='pre_deploy' LIMIT 1 FOR UPDATE`, [testRunId])
      const run = runs[0]
      if (!run) {
        await connection.commit()
        // D4a (E49, padrão exact/code da 0075; seed 0130 só liga a flag): o gate
        // ausente para o commit de integração é violação de invariante pré-deploy.
        // A emissão é pós-commit e TRILHA PURA — blockTask abaixo continua sendo a
        // consequência executada (mesma semântica do legado; com a flag do ponto
        // ligada, as reações de catálogo se somam como política observável).
        await this.routeDeployFailure(
          'deploy_invariant_failure',
          'deploy_invariant_failure',
          `Gate pre_deploy ausente para o commit de integracao da tarefa ${taskId}`,
          { taskId, executionId: source.executionId, generation: Number(source.attempt ?? 1) || 1, metadata: { testRunId, point: 'deploy_invariant_failure' } },
        )
        await this.blockTask(taskId, 'pre_deploy_gate_failed', 'Gate pre_deploy falhou', source)
        return { accepted: false, reason: 'pre_deploy_gate_failed' }
      }
      const [requests] = await connection.query<Array<RowDataPacket & { repo_path: string; base_branch: string; requested_commit: string }>>(
        `SELECT dr.repo_path,dr.base_branch,dr.requested_commit FROM deploy_requests dr INNER JOIN tarefas t ON t.id=dr.tarefa_id
          WHERE (t.external_id=? OR CAST(t.id AS CHAR)=?) AND dr.status='pending' AND dr.requested_commit=? LIMIT 1 FOR UPDATE`, [taskId, taskId, run.commit_sha])
      const request = requests[0]
      // Pedido não pendente (deploy já concluído por outro caminho ou job obsoleto
      // reenfileirado pela recuperação de órfãos): nada a bloquear nem a despachar.
      // Bloquear aqui criaria bloqueio espúrio em tarefa já implantada.
      if (!request) { await connection.commit(); return { accepted: false, reason: 'deploy_request_not_pending' } }
      if (run.status !== 'passed' || Number(run.failures) > 0) {
        const reason = `Gate pre_deploy falhou (status=${run.status}, falhas=${Number(run.failures)})`
        await connection.query(`UPDATE deploy_requests dr INNER JOIN tarefas t ON t.id=dr.tarefa_id
          SET dr.status='failed',dr.last_error=?,dr.finished_at=NOW(),dr.updated_at=NOW()
          WHERE (t.external_id=? OR CAST(t.id AS CHAR)=?) AND dr.status='pending'`, [reason, taskId, taskId])
        await connection.commit()
        await this.blockTask(taskId, 'pre_deploy_gate_failed', reason, source)
        return { accepted: false, reason: 'pre_deploy_gate_failed' }
      }
      const dispatch = createQueueMessage({ type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId, executionId: `deploy-dispatch-${taskId}-${source.messageId}`,
        correlationId: source.correlationId ?? source.messageId, causationId: source.messageId,
        payload: { repository: request.repo_path, baseBranch: request.base_branch, expectedCommit: request.requested_commit } })
      await this.insertOutbox(connection, dispatch)
      // Fila de integrações held (flag `motor.deploy.drain.integrationQueue`,
      // migration 0126): quando o lock de integração/deploy está tomado por um
      // batch, a integração do membro verificado é ENFILEIRADA aqui — na MESMA
      // transação de aceitação do verified — em vez de esperar o dreno. O
      // reconciler periódico (escopo de outra subtarefa) a reaplica na primeira
      // janela livre, já sobre a base nova. Falta de lock → comportamento
      // histórico (a integração imediata do tryIntegrateOnVerified segue dona).
      // Flag ausente/desligada → zero queries extras (legado inalterado).
      if (await this.isIntegrationQueueEnabled()) {
        const [lockRows] = await connection.query<Array<RowDataPacket & { locked: number | string }>>(
          `SELECT locked FROM motor_deploy_lock WHERE id = 1 LIMIT 1`,
        )
        // task-p2-1272/2120: a janela de integração do batch (compose→finalize)
        // também é sinalizada pelos leases vivos `deploy-batch:*` — mais ampla
        // que o lock de deploy (que só cobre gate→remote.start). Erro de leitura
        // do lease = decisão legada (somente o lock), nunca trava o verified.
        let windowBusy = Number(lockRows[0]?.locked ?? 0) === 1
        if (!windowBusy) {
          try {
            const [leaseRows] = await connection.query<RowDataPacket[]>(
              `SELECT 1 AS one FROM motor_queue_leadership
                WHERE holder_id LIKE 'deploy-batch:%' AND lease_expires_at > NOW(3) LIMIT 1`,
            )
            windowBusy = leaseRows.length > 0
          } catch { /* lease indisponível: decisão histórica (lock) */ }
        }
        if (windowBusy) {
          const [taskRows] = await connection.query<Array<RowDataPacket & { id: number }>>(
            `SELECT id FROM tarefas WHERE (external_id=? OR CAST(id AS CHAR)=?) LIMIT 1 FOR UPDATE`, [taskId, taskId],
          )
          const databaseTaskId = Number(taskRows[0]?.id ?? 0)
          if (databaseTaskId > 0) {
            const [factRows] = await connection.query<Array<RowDataPacket & { integration_commit_sha: string | null }>>(
              `SELECT integration_commit_sha FROM task_runtime_facts WHERE tarefa_id=? LIMIT 1`, [databaseTaskId],
            )
            const integracaoCommit = String(factRows[0]?.integration_commit_sha ?? '').trim()
            if (/^[a-f0-9]{7,64}$/i.test(integracaoCommit)) {
              await this.holdIntegration(connection, {
                tarefaId: databaseTaskId,
                integracaoCommit,
                branchAlvo: request.base_branch,
                baseCommitEsperada: String(run.commit_sha ?? '').trim(),
                motivo: `lock de integração tomado por batch no gate pre_deploy (tarefa ${taskId})`,
              })
            }
          }
        }
      }
      await connection.commit()
      return { accepted: true }
    } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
  }

  /**
   * Claim de todas as solicitações compatíveis do mesmo repositório/branch.
   *
   * O artefato implantado é a branch-base composta, não um commit de uma
   * tarefa isolada. O primeiro comando apenas desperta o lote; os commits de
   * todas as tarefas pendentes e compatíveis são compostos e validados juntos.
   */
  async claimBatch(source: QueueMessage): Promise<{ batch: DeployBatch; members: DeployBatchMember[] } | null> {
    const repoPath = String(source.payload.repository ?? '')
    const baseBranch = String(source.payload.baseBranch ?? '')
    const expectedCommit = String(source.payload.expectedCommit ?? '')
    if (!repoPath || !baseBranch || !expectedCommit) throw new Error('Comando de lote de deploy incompleto')
    // Portão estrito (Alexandre 2026-11-20; snapshot mode task-p2-1272/2119):
    // com a fila de integrações held desligada, só claima com pipeline drenado —
    // sem execuções em voo, sem tarefas aguardando análise/desenvolvimento e
    // sem correções do monitor pendentes/ativas. Com a flag LIGADA, o claim
    // dispensa execuções DEV em voo e trabalho acionável (o batch usa o
    // snapshot atual da base; verifieds da janela viram held, workers cortados
    // pelo restart retomam pelos reconcilers), mantendo só os gates de monitor.
    // Skip aqui é benigno: os pedidos seguem 'pending' e os ciclos
    // enqueuePendingDispatches (boot, TASK_EXECUTION_COMPLETED, reconciliador)
    // re-disparam depois.
    // Fast-path da urgência (task-p2-1278/2157, item 4): a urgente pendente
    // libera o clearance; a exclusão mútua continua garantida ABAIXO — o
    // busy-check do repo e, no consumer, motor_deploy_lock + janela de batch
    // não são dispensados.
    const urgentPending = await this.urgentPendingDeployRequest(repoPath, baseBranch)
    const clearance = await this.deployClearance({ urgentPending })
    if (!clearance.clear) {
      console.warn(`[DeployRepository] Dispatch adiado — pipeline não drenado: ${clearance.blockers.join(', ')}`)
      return null
    }
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [busy] = await connection.query<Array<RowDataPacket & { total: number | string }>>(
        `SELECT COUNT(*) AS total FROM deploy_batches WHERE repo_path=? AND status IN ('pending','running') FOR UPDATE`, [repoPath])
      if (Number(busy[0]?.total ?? 0) > 0) { await connection.rollback(); return null }
      const [seedRows] = await connection.query<Array<RowDataPacket & { build_command: string | null; test_command: string | null; project_layout: 'monorepo' | 'standalone' | null; repo_path_host: string | null; git_remote: string | null; deploy_kind: DeployTaskContext['deployKind'] | null; deploy_script: string | null }>>(
        `SELECT pmc.build_command,pmc.unit_test_command AS test_command,pmc.project_layout,pmc.repo_path_host,pmc.git_remote,pmc.deploy_kind,pmc.deploy_script
           FROM deploy_requests dr INNER JOIN tarefas t ON t.id=dr.tarefa_id
           LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id=t.projeto_id
          WHERE dr.repo_path=? AND dr.base_branch=? AND dr.status='pending' AND dr.requested_commit=?
          LIMIT 1 FOR UPDATE`, [repoPath, baseBranch, expectedCommit])
      const seed = seedRows[0]
      if (!seed) { await connection.rollback(); return null }
      if (!seed.build_command || !seed.test_command) throw new Error('Pedido de deploy sem comandos de gate')
      const [requests] = await connection.query<Array<RowDataPacket & { id: number; task_id: number; external_id: string | null; requested_commit: string; project_id: number; build_command: string | null; test_command: string | null; funcionalidade_id: number | string | null; urgente: number | string | null }>>(
        `SELECT dr.id,dr.tarefa_id AS task_id,t.external_id,dr.requested_commit,t.projeto_id AS project_id,pmc.build_command,pmc.unit_test_command AS test_command,
                COALESCE(dr.funcionalidade_id,t.funcionalidade_id) AS funcionalidade_id,t.urgente
          FROM deploy_requests dr INNER JOIN tarefas t ON t.id=dr.tarefa_id
          LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id=t.projeto_id
          WHERE dr.repo_path=? AND dr.base_branch=? AND dr.status='pending'
            AND pmc.build_command=? AND pmc.unit_test_command=?
          ORDER BY dr.id FOR UPDATE`, [repoPath, baseBranch, seed.build_command, seed.test_command])
      if (requests.length === 0) { await connection.rollback(); return null }
      if (requests.some(row => !row.requested_commit || !row.build_command || !row.test_command)) throw new Error('Pedido de deploy sem commit ou comandos de gate')
      // GF10 — guarda de profundidade: exclui do lote pedidos de funcionalidades
      // não-prontas e nunca divide um bloco (all-or-nothing); avulsos seguem
      // sendo drenados mesmo com bloco retido. Sem candidatos com
      // funcionalidade (ou com a flag desligada) = zero queries extras.
      const guarded = await this.applyBlockClaimGuard(connection, requests, { repoPath, baseBranch })
      // GF11 — 1 funcionalidade = 1 batch dedicado: com a guarda ativa (flag ligada
      // e vinculados no grupo) e membros drena-veis, o lote sai APENAS com os
      // pedidos da funcionalidade do pedido pendente mais antigo (determinístico:
      // a consulta de candidatos ordena por dr.id), independentemente do
      // requested_commit de cada membro. Avulsos e pedidos de outras
      // funcionalidades permanecem 'pending' — enqueuePendingDispatches (boot,
      // TASK_EXECUTION_COMPLETED, reconciliador de 5 min) os re-dispara no ciclo
      // seguinte. Guarda desativada (flag off / nenhum vinculado) = fluxo
      // oportunista atual byte a byte, sem vínculo no lote.
      // Lote disparado por urgente (task-p2-1278/2157, item 2): agrupa a
      // urgente MAIS todos os demais pedidos pendentes compatíveis — a
      // dedicação GF11 (1 funcionalidade = 1 batch) não pode excluir a urgente
      // (avulsa em lote de funcionalidade, nem vinculada entre avulsas). O
      // batch misto sai sem vínculo (compose/promote oportunista); a
      // integridade de bloco continua protegida pela guarda GF10
      // (`applyBlockClaimGuard`), que NÃO é dispensada aqui.
      const urgentBatch = urgentPending && requests.some(row => Number(row.urgente ?? 0) === 1)
      let effective = guarded.kept
      let batchFuncionalidadeId: number | null = null
      if (guarded.blockAware && !urgentBatch) {
        const oldestLinked = effective.find(row => row.funcionalidade_id != null)
        if (oldestLinked) {
          const linkedFnId = Number(oldestLinked.funcionalidade_id)
          batchFuncionalidadeId = linkedFnId
          effective = effective.filter(row => Number(row.funcionalidade_id ?? 0) === linkedFnId)
        }
      }
      if (effective.length === 0) { await connection.rollback(); return null }
      const batchId = `deploy-${randomUUID()}`
      if (batchFuncionalidadeId != null) {
        await connection.query(
          `INSERT INTO deploy_batches (batch_id,repo_path,base_branch,expected_commit,status,funcionalidade_id,created_at,updated_at)
           VALUES (?,?,?,?, 'pending',?,NOW(),NOW())`, [batchId, repoPath, baseBranch, expectedCommit, batchFuncionalidadeId])
      } else {
        await connection.query(
          `INSERT INTO deploy_batches (batch_id,repo_path,base_branch,expected_commit,status,created_at,updated_at)
           VALUES (?,?,?,?, 'pending',NOW(),NOW())`, [batchId, repoPath, baseBranch, expectedCommit])
      }
      const ids = effective.map(row => row.id)
      const [claimed] = await connection.query<ResultSetHeader>(`UPDATE deploy_requests SET status='running',batch_id=?,started_at=NOW(),last_error=NULL,updated_at=NOW() WHERE id IN (${ids.map(() => '?').join(',')}) AND status='pending'`, [batchId, ...ids])
      // Uma resolução concorrente pode ter finalizado um request entre a
      // composição do grupo e o claim. Não forme batch parcial nem execute Git.
      if (claimed.affectedRows != null && Number(claimed.affectedRows) !== ids.length) {
        await connection.rollback()
        return null
      }
      if (urgentBatch) {
        console.log(JSON.stringify({
          event: 'urgent_deploy_fast_path', stage: 'claim', batchId, repoPath, baseBranch,
          urgentTaskIds: requests.filter(row => Number(row.urgente ?? 0) === 1).map(row => String(row.external_id ?? row.task_id)),
          members: effective.length, blockDedicationSuppressed: guarded.blockAware === true,
        }))
      }
      await connection.commit()
      return {
        batch: { batchId, repoPath, baseBranch, expectedCommit, status: 'pending', remotePid: null, remoteStatusPath: null, startedAt: null, workspacePath: null, gateJobId: null,
          // GF11: lote de bloco carrega a funcionalidade (INSERT acima com o
          // vínculo); lote avulso/oportunista permanece com vínculo NULL.
          funcionalidadeId: batchFuncionalidadeId,
          projectLayout: seed.project_layout === 'standalone' ? 'standalone' : 'monorepo', repoPathHost: seed.repo_path_host,
          gitRemote: seed.git_remote, deployKind: seed.deploy_kind ?? 'blue-green-api', deployScript: seed.deploy_script },
        members: effective.map(row => ({ databaseTaskId: Number(row.task_id), taskId: String(row.external_id ?? row.task_id), requestedCommit: String(row.requested_commit), projectId: Number(row.project_id), buildCommand: String(row.build_command), testCommand: String(row.test_command) })),
      }
    } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
  }

  async setBatchPrepared(batchId: string, expectedCommit: string, workspacePath: string, gateJobId: number): Promise<void> {
    const [result] = await this.pool.query<ResultSetHeader>(`UPDATE deploy_batches SET expected_commit=?,workspace_path=?,gate_job_id=?,updated_at=NOW() WHERE batch_id=? AND status='pending'`, [expectedCommit, workspacePath, gateJobId, batchId])
    if (result.affectedRows !== 1) throw new Error(`Lote ${batchId} não está pendente para receber commit composto`)
  }

  async markRemoteStarted(batchId: string, remotePid: string, statusPath: string, source: QueueMessage): Promise<QueueMessage> {
    // Correlation único por início de lote (sufixo timestamp): ciclos posteriores de
    // reconcile reagendam com correlation próprio; a dedup por logical key
    // (type,task_id,correlation_id) do motor_outbox não engole reemissões legítimas.
    const reconcileStamp = Date.now()
    const reconcile = createQueueMessage({ type: 'DEPLOY_RECONCILIATION_REQUESTED', taskId: source.taskId,
      executionId: `deploy-reconcile-${batchId}-${reconcileStamp}`, correlationId: `deploy-reconcile-init-${batchId}-${reconcileStamp}`, causationId: source.messageId,
      payload: { batchId } })
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [updated] = await connection.query<ResultSetHeader>(`UPDATE deploy_batches SET status='running',remote_pid=?,remote_status_path=?,started_at=NOW(),updated_at=NOW() WHERE batch_id=? AND status='pending'`, [remotePid, statusPath, batchId])
      if (updated.affectedRows !== 1) throw new Error(`Lote ${batchId} não está pendente para iniciar`)
      const started = createQueueMessage({ type: 'DEPLOY_BATCH_STARTED', taskId: source.taskId,
        executionId: source.executionId, correlationId: source.correlationId ?? source.messageId, causationId: source.messageId,
        payload: { batchId, remotePid, statusPath } })
      await this.insertOutbox(connection, started)
      await this.insertOutbox(connection, reconcile)
      await connection.commit()
      return reconcile
    } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
  }

  /** Persiste o commit promovido na base para cada tarefa do lote. */
  async recordBatchMergeCommit(batchId: string, mergeCommitSha: string): Promise<void> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      await connection.query(
        `UPDATE task_runtime_facts f
           INNER JOIN deploy_requests dr ON dr.tarefa_id = f.tarefa_id
          SET f.merge_commit_sha = ?, f.updated_at = NOW()
        WHERE dr.batch_id = ?`, [mergeCommitSha, batchId],
      )
      await connection.commit()
    } catch (error) {
      await connection.rollback()
      throw error
    } finally { connection.release() }
  }

  async runningBatches(): Promise<DeployBatch[]> {
    const [rows] = await this.pool.query<BatchRow[]>(this.batchSelect('db.status=\'running\' ORDER BY db.started_at'))
    return rows.map(row => this.mapBatch(row))
  }

  async findPendingBatchByGateJob(gateJobId: number): Promise<DeployBatch | null> {
    const [rows] = await this.pool.query<BatchRow[]>(this.batchSelect('db.gate_job_id=? AND db.status=\'pending\' LIMIT 1'), [gateJobId])
    return rows[0] ? this.mapBatch(rows[0]) : null
  }

  private batchSelect(condition: string): string {
    return `SELECT db.batch_id,db.funcionalidade_id,db.repo_path,db.base_branch,db.expected_commit,db.status,db.remote_pid,db.remote_status_path,db.started_at,db.workspace_path,db.gate_job_id,
      pmc.project_layout,pmc.repo_path_host,pmc.git_remote,pmc.deploy_kind,pmc.deploy_script
      FROM deploy_batches db
      LEFT JOIN deploy_requests dr ON dr.batch_id=db.batch_id
      LEFT JOIN tarefas t ON t.id=dr.tarefa_id
      LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id=t.projeto_id
      WHERE ${condition}`
  }

  /**
   * Reconcile com retry (subtarefa 2 da tarefa motor-deploy-reconcile-hardening): reagenda
   * uma DEPLOY_RECONCILIATION_REQUESTED com executionId/correlationId únicos e timestamp
   * adiado no outbox (mesmo padrão de QueueConsumer.deferTransientFailure: DATE_ADD na
   * coluna `timestamp`; o OutboxPublisher só publica linhas com timestamp <= NOW()).
   */
  async scheduleReconciliation(source: QueueMessage, batchId: string, executionId: string, correlationId: string, deferMs: number): Promise<QueueMessage> {
    const message = createQueueMessage({ type: 'DEPLOY_RECONCILIATION_REQUESTED', taskId: source.taskId, executionId,
      correlationId, causationId: source.messageId, payload: { batchId } })
    const seconds = Math.max(1, Math.round(deferMs / 1000))
    const [result] = await this.pool.query<ResultSetHeader>(
      `INSERT INTO motor_outbox
        (message_id,type,destination_queue,task_id,execution_id,payload_json,timestamp,
         correlation_id,causation_id,status,attempt)
       VALUES (?,?,?,?,?,?,DATE_ADD(NOW(), INTERVAL ${seconds} SECOND),?,?,'pending',0)
       ON DUPLICATE KEY UPDATE message_id = message_id`,
      [message.messageId, message.type, 'motor.commands', message.taskId, message.executionId, JSON.stringify(message.payload),
        message.correlationId ?? message.messageId, message.causationId ?? message.messageId],
    )
    if (result.affectedRows !== 1) throw new Error(`Reagendamento de reconciliação do lote ${batchId} não inserido no outbox`)
    return message
  }

  /**
   * O scheduler só persiste comandos; o consumidor continua sendo o executor.
   * Correlation/execution únicos por ciclo (sufixo timestamp): a dedup por logical key
   * (type,task_id,correlation_id) do motor_outbox não pode engolir as reemissões de
   * ciclos consecutivos para o mesmo batch. A mensagem nasce adiada no outbox,
   * respeitando o intervalo configurável do retry.
   */
  async enqueueReconciliationForRunning(deferMs = Number(process.env.MOTOR_DEPLOY_RECONCILE_RETRY_SECONDS || 300) * 1000): Promise<number> {
    const batches = await this.runningBatches()
    const connection = await this.pool.getConnection()
    const seconds = Math.max(1, Math.round(deferMs / 1000))
    try {
      await connection.beginTransaction()
      for (const batch of batches) {
        const stamp = Date.now()
        const message = createQueueMessage({ type: 'DEPLOY_RECONCILIATION_REQUESTED', taskId: 'system', executionId: `deploy-reconcile-${batch.batchId}-${stamp}`,
          correlationId: `deploy-reconcile-cycle-${batch.batchId}-${stamp}`, payload: { batchId: batch.batchId } })
        await connection.query(
          `INSERT INTO motor_outbox
            (message_id,type,destination_queue,task_id,execution_id,payload_json,timestamp,
             correlation_id,causation_id,status,attempt)
           VALUES (?,?,?,?,?,?,DATE_ADD(NOW(), INTERVAL ${seconds} SECOND),?,?,'pending',0)
           ON DUPLICATE KEY UPDATE message_id = message_id`,
          [message.messageId, message.type, 'motor.commands', message.taskId, message.executionId, JSON.stringify(message.payload),
            message.correlationId, message.causationId ?? message.messageId],
        )
      }
      await connection.commit()
      return batches.length
    } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
  }

  /** Ciclo controlado que dá nova oportunidade a pedidos adiados por ociosidade/lote ativo. */
  async enqueuePendingDispatches(): Promise<number> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      // GF10: transições de retenção do bloco ANTES de computar os grupos de
      // dispatch — no MESMO transaction, liberados já entram neste ciclo.
      await this.reconcileBlockRetention(connection)
      const count = await this.insertPendingDispatches(connection)
      await connection.commit()
      return count
    } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
  }

  /**
   * Libera batches que ficaram pendentes antes de receber um gate.
   * O próximo ciclo de insertPendingDispatches reenfileira os pedidos
   * devolvidos a pending.
   */
  async reconcileOrphanPendingBatches(): Promise<number> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [orphanRows] = await connection.query<Array<RowDataPacket & { batch_id: string }>>(
        `SELECT batch_id
           FROM deploy_batches
          WHERE status='pending'
            AND gate_job_id IS NULL
            AND created_at < DATE_SUB(NOW(), INTERVAL 30 MINUTE)
          FOR UPDATE`,
      )
      const batchIds = orphanRows.map(row => String(row.batch_id))
      if (batchIds.length === 0) {
        await connection.commit()
        return 0
      }

      const placeholders = batchIds.map(() => '?').join(',')
      await connection.query(
        `UPDATE deploy_batches
            SET status='failed',
                last_error='Batch órfão: pending há mais de 30 minutos sem processamento',
                finished_at=NOW(),
                updated_at=NOW()
          WHERE batch_id IN (${placeholders})
            AND status='pending'
            AND gate_job_id IS NULL`,
        batchIds,
      )
      await connection.query(
        `UPDATE deploy_requests
            SET status='pending',
                batch_id=NULL,
                started_at=NULL,
                finished_at=NULL,
                last_error=NULL,
                updated_at=NOW()
          WHERE batch_id IN (${placeholders})
            AND status='running'
            AND NOT EXISTS (
              SELECT 1 FROM bloqueios b
               WHERE b.tarefa_id=deploy_requests.tarefa_id
                 AND b.resolved_at IS NULL
            )
            AND NOT EXISTS (
              SELECT 1 FROM task_runtime_facts f
               WHERE f.tarefa_id=deploy_requests.tarefa_id
                 AND f.terminal_status IN ('completed','cancelled')
            )`,
        batchIds,
      )
      await connection.commit()
      // task-p2-1272/2120: batch órfão encerrado = fim de janela — libera os
      // leases do holder (integração + swap) pós-commit, melhor esforço
      // (falha de lease não impede o fechamento do órfão; TTL limita).
      // Flag desligada ou wiring antigo = zero queries novas.
      if (await this.windowReleaseEnabled()) {
        for (const orphanId of batchIds) {
          await this.releaseBatchLeases(deployBatchLeaseHolderId(orphanId))
            .catch(error => console.warn(JSON.stringify({
              event: 'batch_window_release_failed', batchId: orphanId, path: 'reconcileOrphanPendingBatches',
              error: error instanceof Error ? error.message : String(error),
            })))
        }
      }
      return batchIds.length
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /** Repo associado ao último pedido de deploy da tarefa (necessário para limpar worktrees pós-deploy). */
  async repoPathForTask(taskId: string): Promise<string | null> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { repo_path: string | null }>>(
      `SELECT dr.repo_path FROM deploy_requests dr INNER JOIN tarefas t ON t.id=dr.tarefa_id
        WHERE t.external_id=? OR CAST(t.id AS CHAR)=? ORDER BY dr.id DESC LIMIT 1`, [taskId, taskId])
    return rows[0]?.repo_path ? String(rows[0].repo_path) : null
  }

  /**
   * GF8: projeto do lote com deploy CONFIRMADO, para a varredura base→feat.
   * Mesma fonte do cleanup/repoPathForTask: `deploy_requests.repo_path` do lote
   * (o pedido mais novo determina o projeto; o lote é agrupado por repo/base,
   * portanto todas as tarefas compartilham o mesmo repositório). O slug vem de
   * `projetos_captados.slug` — a mesma origem de `funcionalidades.project_slug`
   * (GF2) — e o mapeamento container↔host de `projeto_motor_config`, respeitando
   * o padrão de feature-provision (repoPath + repoPathHost + projectLayout).
   * Somente leitura: nenhuma escrita em deploy_requests/tarefas.
   */
  async batchProjectForFeatureSync(batchId: string): Promise<BatchProjectForFeatureSync | null> {
    const [rows] = await this.pool.query<Array<RowDataPacket & {
      project_slug: string | null; repo_path: string | null
      repo_path_host: string | null; project_layout: string | null
      projeto_id: number | string | null
    }>>(
      `SELECT pc.slug AS project_slug,t.projeto_id,dr.repo_path,pmc.repo_path_host,pmc.project_layout
         FROM deploy_requests dr
         INNER JOIN tarefas t ON t.id=dr.tarefa_id
         INNER JOIN projetos_captados pc ON pc.id=t.projeto_id
         LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id=t.projeto_id
        WHERE dr.batch_id=? AND dr.repo_path IS NOT NULL AND pc.slug IS NOT NULL
        ORDER BY dr.id DESC LIMIT 1`, [batchId])
    const row = rows[0]
    if (!row?.project_slug || !row.repo_path) return null
    const projetoId = Number(row.projeto_id)
    return {
      projectSlug: String(row.project_slug),
      projetoId: Number.isSafeInteger(projetoId) && projetoId > 0 ? projetoId : 0,
      repoPath: String(row.repo_path),
      repoPathHost: row.repo_path_host ? String(row.repo_path_host) : null,
      projectLayout: row.project_layout === 'standalone' ? 'standalone' : 'monorepo',
    }
  }

  /**
   * Tarefas interrompidas que pertencem ao mesmo repositório/branch do lote.
   * A confirmação do worktree e da ref local é deliberadamente feita pela
   * camada Git: dados persistidos não provam que os artefatos ainda existem.
   *
   * GF6: tarefas vinculadas a funcionalidade sincronizam a integração a partir
   * de `feat/<slug>` (herdam as irmãs já integradas), resolvido por
   * `resolveTaskLineageBase` por target. Sem vínculo, o SELECT é equivalente
   * ao histórico (apenas colunas extras via LEFT JOIN) e a base efetiva
   * permanece a base do lote.
   */
  async integrationBranchesAwaitingBaseSync(batchId: string): Promise<IntegrationBranchSyncTarget[]> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { external_id: string | null; id: number; repo_path: string; base_branch: string; funcionalidade_id: number | string | null; funcionalidade_slug: string | null }>>(
      `SELECT t.id,t.external_id,pmc.repo_path,b.base_branch,t.funcionalidade_id,fn.slug AS funcionalidade_slug
         FROM deploy_batches b
         INNER JOIN tarefas t
           ON t.projeto_id IN (
             SELECT deployed.projeto_id
               FROM deploy_requests dr
               INNER JOIN tarefas deployed ON deployed.id=dr.tarefa_id
              WHERE dr.batch_id=b.batch_id
           )
         INNER JOIN projeto_motor_config pmc ON pmc.projeto_id=t.projeto_id
         LEFT JOIN task_runtime_facts f ON f.tarefa_id=t.id
         LEFT JOIN funcionalidades fn ON fn.id=t.funcionalidade_id
        WHERE b.batch_id=?
          AND pmc.repo_path=b.repo_path
          AND pmc.branch_trabalho=b.base_branch
          AND (
            (t.paused_at IS NOT NULL AND t.resource_wait_key IS NULL)
            OR f.clarification_pending_at IS NOT NULL
            OR EXISTS(SELECT 1 FROM tarefa_contextos_execucao cix
                        WHERE cix.tarefa_id=t.id AND cix.estado='awaiting_human')
            OR EXISTS(SELECT 1 FROM bloqueios bl
                        WHERE bl.tarefa_id=t.id AND bl.resolved_at IS NULL)
            OR EXISTS(SELECT 1 FROM subtarefas s
                        WHERE s.tarefa_id=t.id AND s.status='blocked')
          )`,
      [batchId],
    )
    return rows.map(row => {
      const baseBranch = String(row.base_branch)
      // GF6: vínculo → a integração da tarefa sincroniza da feat; sem vínculo
      // (funcionalidade_id NULL) resolveTaskLineageBase devolve null e o
      // target permanece byte a byte o shape histórico.
      const lineage = resolveTaskLineageBase({
        funcionalidadeId: row.funcionalidade_id,
        funcionalidadeSlug: row.funcionalidade_slug,
        baseBranch,
      })
      return {
        taskId: String(row.external_id ?? row.id),
        repoPath: String(row.repo_path),
        baseBranch: lineage ? lineage.lineageBranch : baseBranch,
        ...(lineage ? { lineageBranch: lineage.lineageBranch } : {}),
      }
    })
  }

  async completeBatch(batchId: string, success: boolean, reason: string | null, source: QueueMessage, deployKind: DeployTaskContext['deployKind'] = source.payload?.deployKind as DeployTaskContext['deployKind']): Promise<string[]> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const finalStatus = success ? 'succeeded' : 'failed'
      const [batch] = await connection.query<ResultSetHeader>(`UPDATE deploy_batches SET status=?,last_error=?,finished_at=NOW(),updated_at=NOW() WHERE batch_id=? AND status IN ('pending','running')`, [finalStatus, reason, batchId])
      if (batch.affectedRows === 0) { await connection.rollback(); return [] }
      const finishedAtMs = Date.now()
      // GF11 (subtarefa 5): a mesma leitura de membros traz o vínculo do lote
      // (`deploy_batches.funcionalidade_id` — gravado pelo claimBatch apenas em
      // lote-dedicado de bloco) e o `expected_commit` do batch (merge único M do
      // compose do bloco) para a conclusão atômica abaixo. Colunas apenas ao fim
      // do SELECT: mocks/leituras antigas que casam por prefixo permanecem válidas
      // e lotes sem vínculo seguem o fluxo byte a byte.
      const [requests] = await connection.query<Array<RowDataPacket & { external_id: string | null; task_id: number; requested_at: Date | string | null; started_at: Date | string | null; batch_funcionalidade_id: number | string | null; batch_expected_commit: string | null; projeto_id: number | string | null }>>(`SELECT t.external_id,dr.tarefa_id AS task_id,dr.requested_at,dr.started_at,db.funcionalidade_id AS batch_funcionalidade_id,db.expected_commit AS batch_expected_commit,t.projeto_id FROM deploy_requests dr INNER JOIN tarefas t ON t.id=dr.tarefa_id INNER JOIN deploy_batches db ON db.batch_id=dr.batch_id WHERE dr.batch_id=? FOR UPDATE`, [batchId])
      // task-p2-1359/2394: o diff realtime de cada membro é medido a partir do
      // estado derivado ANTES das escritas de conclusão (mesma conexão
      // transacional). O `append` no fim do loop por tarefa re-resolve o
      // projeto depois dos fatos (deploy_requests/bloqueios) e só emite
      // `task.status.changed` quando o resolver mudou o status — no caminho
      // GF12 (lote vinculado) as tarefas permanecem completed e nada é emitido.
      const realtimeStatusBefore = new Map<number, DerivedTaskStatus>()
      {
        const resolver = new DerivedTaskStatusResolver(connection)
        for (const request of requests) {
          const before = await resolver.resolve(String(request.external_id ?? request.task_id))
          realtimeStatusBefore.set(Number(request.task_id), before)
        }
      }
      // GF12 (subtarefa 3, §8.2): falha DEFINITIVA de lote VINCULADO a funcionalidade —
      // revogação de `deploy_autorizado` + bloqueio DA FUNCIONALIDADE + tarefa de
      // correção (classe código) na MESMA transação, substituindo os bloqueios por
      // tarefa. Tarefas do bloco permanecem completed; requests voltam a 'pending'
      // sem batch para a retenção GF10 os marcar `aguardando_bloco` (re-autorização
      // humana reenfileira sozinha — §8.2.5). Lote avulso (vínculo NULL) segue o
      // caminho de falha abaixo byte a byte.
      const blockFailure = success ? null : await this.failBlockBatchAtomically(connection, batchId, reason, requests, source)
      if (!blockFailure) {
        await connection.query(`UPDATE deploy_requests SET status=?,last_error=?,finished_at=NOW(),updated_at=NOW() WHERE batch_id=? AND status='running'`, [finalStatus, reason, batchId])
        if (!success) await connection.query(`INSERT INTO bloqueios (tarefa_id,subtarefa_id,block_reason,block_command,block_excerpt,blocked_at)
          SELECT tarefa_id,NULL,'deploy_failed',?, ?,NOW() FROM deploy_requests WHERE batch_id=?`, [`motor-v3:deploy:${batchId}`, String(reason ?? 'Falha no deploy').slice(0, 500), batchId])
      }
      const batchEvent = createQueueMessage({ type: success ? 'DEPLOY_BATCH_SUCCEEDED' : 'DEPLOY_BATCH_FAILED', taskId: source.taskId,
        executionId: source.executionId, correlationId: source.correlationId ?? source.messageId, causationId: source.messageId,
        payload: { batchId, reason, deployKind: deployKind ?? 'blue-green-api', ...(blockFailure ? { blockReason: blockFailure.blockReason, falhaClasse: blockFailure.classe } : {}) } })
      // Tarefa monitor-posdeploy-leitura (subtarefa 2): o gatilho da auditoria
      // pós-deploy sai da fila principal — DEPLOY_BATCH_SUCCEEDED é publicado
      // com destino EXPLÍCITO na fila dedicada (motor.postdeploy); o restante
      // (DEPLOY_BATCH_FAILED, TASK_DEPLOYED, TASK_DEPLOY_BLOCKED, TASK_BLOCKED,
      // TASK_RESUME_REQUESTED) permanece no roteamento padrão abaixo.
      if (success) {
        await insertOutboxMessage(connection, batchEvent, resolvePostDeployQueueName())
      } else {
        await this.insertOutbox(connection, batchEvent)
      }
      for (const request of requests) {
        const taskId = String(request.external_id ?? request.task_id)
        const event = createQueueMessage({ type: success ? 'TASK_DEPLOYED' : 'TASK_DEPLOY_BLOCKED', taskId,
          executionId: source.executionId, correlationId: source.correlationId ?? source.messageId, causationId: source.messageId,
          payload: {
            batchId,
            reason,
            ...(blockFailure ? { blockReason: blockFailure.blockReason, falhaClasse: blockFailure.classe } : {}),
            queueDurationMs: request.requested_at && request.started_at
              ? Math.max(0, new Date(request.started_at).getTime() - new Date(request.requested_at).getTime())
              : null,
            deployDurationMs: request.started_at
              ? Math.max(0, finishedAtMs - new Date(request.started_at).getTime())
              : null,
          } })
        await this.insertOutbox(connection, event)
        // GF12: falha de bloco NÃO bloqueia tarefas (elas permanecem completed) — o
        // bloqueio é da funcionalidade; TASK_BLOCKED por tarefa é suprimido no lote
        // vinculado e mantido byte a byte no avulso.
        if (!success && !blockFailure) {
          // Evento canônico para o Monitor-Resolvedor: todo bloqueio gera TASK_BLOCKED.
          const blocked = createTaskBlockedMessage({
            taskId,
            executionId: `${source.executionId}-block-${batchId}`,
            correlationId: source.correlationId ?? source.messageId,
            causationId: source.messageId,
            payload: {
              blockReason: 'deploy_failed',
              blockCommand: `motor-v3:deploy:${batchId}`,
              blockExcerpt: String(reason ?? 'Falha no deploy').slice(0, 500),
              batchId,
              databaseTaskId: Number(request.task_id),
            },
          })
          await this.insertOutbox(connection, blocked)
        }
        // task-p2-1359/2394: fatos do membro já gravados nesta transação
        // (UPDATE de deploy_requests e, na falha avulsa, INSERT de bloqueios).
        // O append re-resolve o status derivado na MESMA conexão e emite o
        // diff real: sucesso ⇒ 'deployed'; falha em lote avulso ⇒ 'blocked'
        // (bloqueio ativo por tarefa); GF12 vinculada ⇒ sem diff (completed).
        const statusBefore = realtimeStatusBefore.get(Number(request.task_id))
        if (statusBefore !== undefined) {
          await this.realtime.append(connection, Number(request.task_id), statusBefore)
        }
      }
      let blockCompletion: { funcionalidadeId: number; batchId: string; mergeCommitSha: string | null; featureStatusUpdated: boolean } | null = null
      if (success) {
        // GF11 (subtarefa 5): encerramento atômico do bloco — a funcionalidade
        // vira `concluida` na MESMA transação que marca batch/requests como
        // succeeded e emite TASK_DEPLOYED por membro. Caminho de falha jamais
        // passa aqui (revogação/bloqueio definitivos são GF12, §8.2).
        blockCompletion = await this.completeFeatureBlock(connection, batchId, requests)
        const taskIds = requests.map(row => Number(row.task_id))
        const dependentTasks = await this.findDependentTasks(connection, batchId, taskIds)
        for (const dependent of dependentTasks) {
          const taskId = String(dependent.external_id ?? dependent.id)
          const resumeMessage = createQueueMessage({
            type: 'TASK_RESUME_REQUESTED',
            taskId,
            executionId: `deploy-resume-${batchId}-${taskId}-${Date.now()}`,
            correlationId: source.correlationId ?? source.messageId,
            causationId: source.messageId,
            payload: { resumedBy: 'deploy_completion', batchId, dependencyTaskIds: taskIds.map(String) },
          })
          await this.insertOutbox(connection, resumeMessage)
        }
      }
      await this.insertPendingDispatches(connection)
      // Recupera o intervalo em que o processo morreu depois de adquirir o
      // lock. A condição impede remover o lock de outro batch.
      await connection.query(
        `UPDATE motor_deploy_lock SET locked=FALSE,locked_at=NULL,locked_by=NULL,reason=NULL
          WHERE id=1 AND locked_by=?`, [batchId],
      )
      await connection.commit()
      // D4a (E67, seed 0130): lote avulso com falha definitiva — o bloqueio por
      // tarefa é atômico à transação acima (adiá-lo para a primitiva quebraria a
      // atomicidade batch/requests/outbox). O catálogo entra pós-commit como
      // trilha + política ajustável: a primitiva `deploy_block_task` dedupa por
      // `hasActiveBloqueio`, então a reação occ-1 não duplica o que a transação
      // já gravou; recorrências (occ 2 → chat_notify) passam a viver na tabela.
      // Flag desligada/handler ausente = nenhuma emissão (paridade com o legado).
      if (!success && !blockFailure && requests.length > 0) {
        await this.routeDeployFailure(
          'deploy_batch_blocked',
          'deploy_batch_blocked',
          `Lote ${batchId} encerrou com falha definitiva — ${requests.length} tarefa(s) do bloco retida(s) no caminho legado`,
          {
            taskId: source.taskId,
            executionId: source.executionId,
            generation: Number(source.attempt ?? 1) || 1,
            metadata: {
              batchId,
              code: 'deploy_batch_blocked',
              blockReason: 'deploy_failed',
              blockDetail: String(reason ?? 'Falha no deploy').slice(0, 500),
              blockedTasks: requests.map(row => ({
                taskId: String(row.external_id ?? row.task_id),
                databaseTaskId: Number(row.task_id),
              })),
            },
          },
        )
      }
      // task-p2-1272/2120: finalize (sucesso OU falha) é o fim da janela
      // crítica — libera integração + swap do batch (chokepoint único por
      // holder, idempotente) pós-commit, melhor esforço: falha de lease não
      // invalida o fechamento do lote (TTL é a última barreira) e a ordem de
      // queries da transação permanece idêntica ao fluxo legado (fakes
      // posicionais dos testes antigos preservados). Flag desligada = zero
      // queries novas.
      if (await this.windowReleaseEnabled()) {
        await this.releaseBatchLeases(deployBatchLeaseHolderId(batchId))
          .catch(error => console.warn(JSON.stringify({
            event: 'batch_window_release_failed', batchId, path: 'completeBatch',
            error: error instanceof Error ? error.message : String(error),
          })))
      }
      // Eco estruturado do encerramento do bloco (mesmo padrão dos eventos GF8/GF11):
      // publicado somente com a transação confirmada; reações de catálogo chegam na GF13.
      if (blockCompletion) {
        console.log(JSON.stringify({ event: 'feature_block_completed', ...blockCompletion }))
      }
      // Eco estruturado da falha definitiva do bloco (GF12): mesmo padrão de
      // feature_block_completed — publicado somente com a transação confirmada;
      // rollback → nenhum eco.
      if (blockFailure) {
        console.log(JSON.stringify({
          event: blockFailure.blockReason,
          funcionalidadeId: blockFailure.funcionalidadeId,
          batchId,
          blockId: blockFailure.blockId,
          fixTaskExternalId: blockFailure.fixTaskExternalId,
          // GF15 (subtarefa 2): portão antipilha — presente SOMENTE quando a
          // criação foi pulada por deployfix já aberta (caminho normal da GF12
          // permanece byte a byte, sem chaves extras no eco).
          ...(blockFailure.skipped ? { skipped: blockFailure.skipped, existingTaskId: blockFailure.existingTaskId } : {}),
          requestsReenfileirados: blockFailure.requestsReenfileirados,
        }))
        // GF13 (subtarefa 4) — §8.3/§9: envelope do evento de catálogo NO ponto
        // preparado, estritamente pós-commit (o eco acima já atesta o commit;
        // rollback/early-return jamais chegam aqui). O emitter NÃO altera os
        // efeitos diretos da GF12: revogação, bloqueio, tarefa de correção e
        // reenfileiramento permanecem byte a byte; com a flag do evento ligada,
        // as reações (§8.3) usam as primitivas idempotentes da T2 — revogação
        // condicionada (0 rows), dedup por `external_id` da tarefa
        // `deployfix-<batchId>` e âncora de chat
        // `markerAlertaFalhaDeployBloco` — portanto nenhuma duplicação.
        // `feature_fix_exhausted` NÃO tem emissor aqui (seed-only §8.3/§9): o
        // ponto de esgotamento de orçamento é decisão das GF14/GF15.
        try {
          await this.featureEventEmitter({
            eventCode: blockFailure.blockReason,
            funcionalidadeId: blockFailure.funcionalidadeId,
            batchId,
            classe: blockFailure.classe,
            projetoId: Number(requests[0]?.projeto_id ?? 0) || null,
            tarefaIds: requests.map(row => Number(row.task_id)),
            databaseTaskId: Number(requests[0]?.task_id ?? 0) || null,
            diagnostico: reason ?? 'Falha no deploy',
            correlationId: source.correlationId ?? source.messageId,
            causationId: source.messageId,
            metadata: {
              blockId: blockFailure.blockId,
              fixTaskExternalId: blockFailure.fixTaskExternalId,
              requestsReenfileirados: blockFailure.requestsReenfileirados,
              contexto: 'gf12-complete-batch',
            },
            deps: { pool: this.pool as unknown as FeatureEventQueryable, ...this.featureEventDeps },
          })
        } catch (error) {
          // Duplo cinto de segurança: o contrato do emitter é nunca lançar, mas
          // um defeito imprevisto jamais pode derrubar/alterar a conclusão do
          // deploy (taskIds já commitados precisam ser retornados).
          console.error(JSON.stringify({
            event: 'feature_event_emit_failed', batchId,
            funcionalidadeId: blockFailure.funcionalidadeId,
            error: error instanceof Error ? error.message : String(error),
          }))
        }
      }
      return requests.map(row => String(row.external_id ?? row.task_id))
    } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
  }

  /**
   * GF11 (subtarefa 5): conclusão da funcionalidade do bloco dentro da
   * transação de `completeBatch` (sucesso). Regras:
   * - lote sem vínculo (`deploy_batches.funcionalidade_id` NULL) → no-op byte a
   *   byte (fluxo oportunista/avulso intocado, sem queries extras);
   * - `UPDATE funcionalidades SET status='concluida'` condicionado a
   *   `status='em_andamento'`: recondução do commit (batch já terminal → a
   *   transação inteira sai antes daqui; vínculo já concluído → 0 rows) nunca
   *   reverte nem duplica; nada mais da entidade é tocado — `deploy_autorizado`,
   *   `sync_state`, `last_synced_base_sha` e a branch `feat/<slug>` permanecem
   *   como estão (§4: encerramento é só de status; a branch é preservada);
   * - merge commit do bloco: evidência registrada pelo promote
   *   (`task_runtime_facts.merge_commit_sha`, gravado por `recordBatchMergeCommit`
   *   com escopo do batch) com fallback ao `expected_commit` do lote (o compose
   *   do bloco grava exatamente o merge único `feat→base` `--no-ff`);
   * - o evento estruturado `feature_block_completed` é devolvido ao chamador e
   *   ecoado somente após o commit (nunca loga conclusão que não comitou).
   */
  private async completeFeatureBlock(
    connection: PoolConnection,
    batchId: string,
    requests: Array<RowDataPacket & { batch_funcionalidade_id: number | string | null; batch_expected_commit: string | null }>,
  ): Promise<{ funcionalidadeId: number; batchId: string; mergeCommitSha: string | null; featureStatusUpdated: boolean } | null> {
    const linked = requests.find(row => row.batch_funcionalidade_id != null)
    if (!linked) return null
    const funcionalidadeId = Number(linked.batch_funcionalidade_id)
    if (!Number.isFinite(funcionalidadeId) || funcionalidadeId <= 0) return null
    const [factRows] = await connection.query<Array<RowDataPacket & { merge_commit_sha: string | null }>>(
      `SELECT f.merge_commit_sha FROM task_runtime_facts f
         INNER JOIN deploy_requests dr ON dr.tarefa_id = f.tarefa_id
        WHERE dr.batch_id=? AND f.merge_commit_sha IS NOT NULL
        ORDER BY dr.id LIMIT 1`, [batchId])
    const mergeCommitSha = String(factRows[0]?.merge_commit_sha ?? linked.batch_expected_commit ?? '').trim() || null
    const [updated] = await connection.query<ResultSetHeader>(
      `UPDATE funcionalidades SET status='concluida',updated_at=NOW() WHERE id=? AND status='em_andamento'`,
      [funcionalidadeId],
    )
    return { funcionalidadeId, batchId, mergeCommitSha, featureStatusUpdated: Number(updated?.affectedRows ?? 0) > 0 }
  }

  /**
   * GF12 (subtarefa 3, §8.2): falha DEFINITIVA de lote VINCULADO a funcionalidade,
   * na MESMA transação de `completeBatch` (!success). Regras:
   * - lote sem vínculo (`deploy_batches.funcionalidade_id` NULL) → devolve `null`
   *   sem nenhuma query extra: o caminho de falha vigente segue byte a byte
   *   (requests failed, bloqueios por tarefa, TASK_BLOCKED por membro);
   * - revogação condicionada a `deploy_autorizado=1` (espelho do guard de
   *   `completeFeatureBlock`): nada mais da entidade é tocado —
   *   `sync_state`/`last_synced_base_sha`/`status`/branch permanecem (§4);
   * - UM único registro em `bloqueios` com `funcionalidade_id` e
   *   `tarefa_id`/`subtarefa_id` NULL (migration 0115) — as tarefas do bloco
   *   PERMANECEM completed (§8.2.2; nenhum TASK_BLOCKED é emitido no lote vinculado);
   * - classificação pelo diagnóstico (subtarefa 2, `classificarFalhaDeployBloco`):
   *   `codigo` → tarefa de correção na funcionalidade (idempotente por
   *   `external_id=deployfix-<batchId>`, espelhando
   *   `PostDeployVerifier.createCorrectionTask`; a linhagem GF6 do vínculo leva o
   *   DEV para `feat/<slug>`); `infraestrutura` → alerta + bloqueio para decisão
   *   humana, SEM tarefa (§8.2.3);
   * - requests são RETIDOS na MESMA transação (§8.2.5, loop dos requests
   *   574/576 do incidente vitrine-ia): `aguardando_bloco` sem batch,
   *   `last_error` com o formato canônico `aguardando_bloco:<motivos>` +
   *   diagnóstico `deploy_bloco_<classe>:<causa>` — nunca devolvidos a
   *   `pending` despachável (o bloqueio é da FUNCIONALIDADE e os filtros por
   *   tarefa não o veem; requeue reabria o ciclo dispatch→batch→mesmo conflito).
   *   A liberação vem da retenção GF10 após re-autorização humana
   *   (flag + bloqueio resolvido), que os devolve a `pending` e reenfileira;
   *   o batch permanece `failed` com `last_error` (guardado no topo da
   *   transação) e a base mantém o merge — fix-forward (nenhum comando git aqui);
   * - o resumo é devolvido ao chamador e ecoado (`feature_deploy_failed_*`) somente
   *   após o commit — rollback → nenhum eco;
   * - GF15 (subtarefa 2, §8.2/§9): na classe `codigo`, o INSERT da tarefa
   *   `deployfix-<batchId>` só acontece quando NÃO há tarefa deployfix ABERTA na
   *   funcionalidade (portão "máximo 1 aberta" na MESMA transação — predicado
   *   canônico `CLAUSULA_SQL_TAREFA_ABERTA`, reusado de
   *   `features/sync-fix-task.ts` sem duplicar SQL; espelho do gate da primitiva
   *   `feature_create_fix_task` da ST1). Havendo tarefa aberta → zero
   *   INSERT/zero eventos de tarefa, eco
   *   com `skipped='open_fix_task_exists'` + tarefa existente; os demais efeitos
   *   (bloqueio, revogação, retenção, alerta, supressão de TASK_BLOCKED)
   *   permanecem inalterados.
   */
  private async failBlockBatchAtomically(
    connection: PoolConnection,
    batchId: string,
    reason: string | null,
    requests: Array<RowDataPacket & { external_id: string | null; task_id: number; projeto_id: number | string | null; batch_funcionalidade_id: number | string | null; batch_expected_commit: string | null }>,
    source: QueueMessage,
  ): Promise<{ funcionalidadeId: number; classe: ClasseFalhaDeployBloco; blockReason: BlockReasonFalhaDeployBloco; blockId: number | null; fixTaskExternalId: string | null; skipped: 'open_fix_task_exists' | null; existingTaskId: number | null; requestsReenfileirados: number } | null> {
    const linked = requests.find(row => row.batch_funcionalidade_id != null)
    if (!linked) return null
    const funcionalidadeId = Number(linked.batch_funcionalidade_id)
    if (!Number.isFinite(funcionalidadeId) || funcionalidadeId <= 0) return null

    const diagnostico = String(reason ?? 'Falha no deploy')
    const { classe, blockReason } = classificarFalhaDeployBloco(diagnostico)

    // §8.2.2 — a autorização é consumida pela tentativa: revoga condicionada
    // (reentrega → 0 rows, nunca duplica estado). Só a flag; nada da entidade.
    await connection.query(
      `UPDATE funcionalidades SET deploy_autorizado=0,updated_at=NOW() WHERE id=? AND deploy_autorizado=1`,
      [funcionalidadeId],
    )
    const [fnRows] = await connection.query<Array<RowDataPacket & { slug: string; base_branch: string | null }>>(
      `SELECT slug,base_branch FROM funcionalidades WHERE id=?`, [funcionalidadeId],
    )
    const slug = String(fnRows[0]?.slug ?? '').trim() || `#${funcionalidadeId}`
    const baseBranch = String(fnRows[0]?.base_branch ?? '').trim()

    // §8.2.2 — o bloqueio é DA FUNCIONALIDADE: tarefa_id/subtarefa_id NULL.
    const [blockInsert] = await connection.query<ResultSetHeader>(
      `INSERT INTO bloqueios (tarefa_id,subtarefa_id,funcionalidade_id,block_reason,block_command,block_excerpt,blocked_at)
       VALUES (NULL,NULL,?,?,?,?,NOW())`,
      [funcionalidadeId, blockReason, `motor-v3:deploy:${batchId}`, diagnostico.slice(0, 500)],
    )
    const blockId = Number(blockInsert?.insertId ?? 0) || null

    // §8.2.5 — retenção imediata na MESMA transação (não 'pending' despachável):
    // o bloqueio criado acima é DA FUNCIONALIDADE (tarefa_id NULL) e os filtros
    // por tarefa não o enxergam; devolver a 'pending' reabria o ciclo
    // dispatch→batch→mesmo conflito (loop dos requests 574/576). O estado
    // estável é `aguardando_bloco` com motivo canônico; a liberação só vem da
    // retenção GF10 após re-autorização humana (flag + bloqueio resolvido).
    // O diagnóstico completo fica no bloqueio, no lote e no alerta — o
    // last_error preserva o formato canônico `aguardando_bloco:<motivos>` e
    // anexa a causa para leitura operacional.
    const [requeued] = await connection.query<ResultSetHeader>(
      `UPDATE deploy_requests SET status='aguardando_bloco', batch_id=NULL, started_at=NULL, last_error=?, updated_at=NOW()
        WHERE batch_id=? AND status='running'`,
      [`aguardando_bloco:autorizacao_pendente\ndeploy_bloco_${classe}:${diagnostico}`.slice(0, 500), batchId],
    )

    // §8.2.3 — classe 'codigo' cria tarefa de correção na funcionalidade;
    // 'infraestrutura' jamais gera tarefa de código (decisão humana).
    let fixTaskExternalId: string | null = null
    let skipped: 'open_fix_task_exists' | null = null
    let existingTaskId: number | null = null
    if (classe === 'codigo') {
      const externalId = externalIdTarefaCorrecaoDeploy(batchId)
      // GF15 (subtarefa 2) — portão antipilha "máximo 1 deployfix ABERTA por
      // funcionalidade", dentro da MESMA transação do completeBatch (sem janela
      // TOCTOU entre checar e inserir): predicado canônico
      // `CLAUSULA_SQL_TAREFA_ABERTA` + família `deployfix-` (reuso das constantes
      // de `features/sync-fix-task.ts` — mesma cláusula do gate da ST1 no
      // primitivo `feature_create_fix_task`; `syncfix-` nunca trava deployfix).
      // Tarefa aberta existente → pula INSERT e TASK_CREATED/
      // TASK_RESUME_REQUESTED; o eco carrega o external_id da tarefa existente com
      // skipped='open_fix_task_exists'. Sem tarefa aberta, o INSERT abaixo é byte
      // a byte o da GF12, com `WHERE NOT EXISTS` por external_id como segunda
      // barreira.
      const [openFixRows] = await connection.query<Array<RowDataPacket & { id: number | string; external_id: string | null }>>(
        `SELECT t.id,t.external_id FROM tarefas t
           LEFT JOIN task_runtime_facts f ON f.tarefa_id=t.id
          WHERE t.funcionalidade_id=? AND t.external_id LIKE ?
            AND ${CLAUSULA_SQL_TAREFA_ABERTA}
          ORDER BY t.id LIMIT 1`,
        [funcionalidadeId, `${PREFIXO_EXTERNAL_ID_DEPLOY_FIX}%`],
      )
      const openFix = openFixRows.length > 0 ? openFixRows[0] : undefined
      const projetoId = Number(requests[0]?.projeto_id ?? 0)
      if (openFix) {
        // Antipilha: reusa a tarefa de correção já aberta (nenhuma escrita em
        // `tarefas`, nenhum evento de tarefa no outbox desta transação).
        fixTaskExternalId = String(openFix.external_id ?? '').trim() || null
        skipped = 'open_fix_task_exists'
        existingTaskId = Number(openFix.id ?? 0) || null
      } else if (Number.isInteger(projetoId) && projetoId > 0) {
        // Merge commit M: mesma evidência do encerramento GF11 (facts do promote,
        // fallback ao expected_commit do compose do bloco).
        const [factRows] = await connection.query<Array<RowDataPacket & { merge_commit_sha: string | null }>>(
          `SELECT f.merge_commit_sha FROM task_runtime_facts f
             INNER JOIN deploy_requests dr ON dr.tarefa_id = f.tarefa_id
            WHERE dr.batch_id=? AND f.merge_commit_sha IS NOT NULL
            ORDER BY dr.id LIMIT 1`, [batchId])
        const mergeCommitSha = String(factRows[0]?.merge_commit_sha ?? linked.batch_expected_commit ?? '').trim() || null
        const resumo = diagnostico.split('\n')[0]!.slice(0, 120)
        const descricao = [
          `## Correção do deploy do bloco (falha definitiva — GF12, §8.2)`,
          ``,
          `**Funcionalidade:** \`${slug}\` (id ${funcionalidadeId}) · **Base:** ${baseBranch || '—'}`,
          `**Batch:** ${batchId}`,
          `**Classe da causa:** código (gate/build) — autorização de deploy revogada automaticamente; a base mantém o merge (fix-forward, §8.2.4).`,
          mergeCommitSha ? `**Merge commit (M):** ${mergeCommitSha}` : `**Merge commit (M):** não registrado neste lote`,
          ``,
          `### Diagnóstico da falha`,
          diagnostico,
          ``,
          `### Instruções`,
          `1. Corrija a causa na branch \`feat/${slug}\` (a tarefa herda a linhagem da funcionalidade — GF6).`,
          `2. NÃO faça revert do merge na base: a correção segue fix-forward pela própria feature; revert do merge-commit é só por comando humano explícito.`,
          `3. Após a correção, o re-deploy do bloco exige RE-AUTORIZAÇÃO humana (§8.2.5).`,
        ].join('\n')
        // Idempotente por external_id (espelho PostDeployVerifier, transação única).
        // `tarefas` NÃO tem coluna `status` física — status é derivado
        // (DerivedTaskStatusResolver); tarefa nova sem subtarefas/facts ⇒ 'planned'.
        // intake automático da autofix (deployfix-): nasce NÃO pausada (paused_at
        // NULL) e auto_start=1; nascendo pausada, o TASK_RESUME_REQUESTED publicado
        // junto era rejeitado pelo coordenador (task_paused) e a correção morria em
        // silêncio (incidente 1247, 2026-12-09).
        const [taskInsert] = await connection.query<ResultSetHeader>(
          `INSERT INTO tarefas (external_id,projeto_id,titulo,descricao,tipo,funcionalidade_id,auto_start,paused_at,created_at,updated_at)
           SELECT ?,?,?,?, 'desenvolvimento',?,1,NULL,NOW(),NOW()
             WHERE NOT EXISTS (SELECT 1 FROM tarefas existing WHERE existing.external_id=?)`,
          [externalId, projetoId, `Correção do deploy do bloco: ${resumo}`.slice(0, 200), descricao, funcionalidadeId, externalId],
        )
        if (Number(taskInsert?.affectedRows ?? 0) > 0) {
          const databaseTaskId = Number(taskInsert?.insertId ?? 0) || null
          fixTaskExternalId = externalId
          const createdEvent = createQueueMessage({
            type: 'TASK_CREATED', taskId: externalId,
            executionId: `deployfix-${batchId}`,
            correlationId: source.correlationId ?? source.messageId,
            causationId: source.messageId,
            payload: { databaseTaskId, funcionalidadeId, batchId, actor: 'motor-v3-deploy-failure', falhaClasse: classe },
          })
          await this.insertOutbox(connection, createdEvent)
          const resumeEvent = createQueueMessage({
            type: 'TASK_RESUME_REQUESTED', taskId: externalId,
            executionId: `deployfix-resume-${batchId}`,
            correlationId: source.correlationId ?? source.messageId,
            causationId: createdEvent.messageId,
            payload: { databaseTaskId, funcionalidadeId, batchId, resumedBy: 'motor-v3-deploy-failure' },
          })
          await this.insertOutbox(connection, resumeEvent)
        }
      } else {
        // Sem projeto_id legível: mantém bloqueio canônico e alerta; a ausência da
        // tarefa fica explícita no eco (fixTaskExternalId null) para decisão humana.
        console.warn(`[DeployRepository] Falha de bloco ${batchId} sem projeto_id válido nos membros: tarefa de correção não criada (bloqueio registrado)`) 
      }
    }

    // §8.2.3 — alerta deduplicado por âncora do módulo block-failure, no chat de
    // cada tarefa membro, com o próximo passo por classe.
    const marker = markerAlertaFalhaDeployBloco(funcionalidadeId, batchId)
    const proximoPasso = classe === 'codigo'
      ? `Tarefa de correção \`${fixTaskExternalId ?? externalIdTarefaCorrecaoDeploy(batchId)}\` criada na funcionalidade \`${slug}\`. Corrige na branch \`feat/${slug}\` e re-autoriza o deploy do bloco (decisão humana).`
      : `Causa de infraestrutura: nenhuma tarefa de código foi criada. Corrige a infraestrutura e re-autoriza o deploy do bloco (decisão humana).`
    const textoAlerta = [
      `🚨 **Falha definitiva no deploy do bloco — autorização revogada**`,
      ``,
      `**Funcionalidade:** \`${slug}\` (id ${funcionalidadeId})`,
      `**Batch:** ${batchId}`,
      `**Classe da causa:** ${classe === 'codigo' ? 'código (gate/build)' : 'infraestrutura'}`,
      `**Diagnóstico:** ${diagnostico.slice(0, 500)}`,
      `**Próximo passo:** ${proximoPasso}`,
      ``,
      marker,
    ].join('\n')
    for (const request of requests) {
      await insertDeduplicatedChatMessage(connection, Number(request.task_id), marker, textoAlerta)
    }

    return { funcionalidadeId, classe, blockReason, blockId, fixTaskExternalId, skipped, existingTaskId, requestsReenfileirados: Number(requeued?.affectedRows ?? 0) }
  }

  /**
   * Busca tarefas dependentes elegíveis para retomada automática após deploy
   * bem-sucedido. Tarefa 1121: rede de segurança idempotente — o gatilho
   * primário passou a ser a CONCLUSÃO da dependência (sem esperar o deploy);
   * este gatilho pós-deploy cobre dependentes ainda não retomados. Todas as
   * dependências N:N precisam estar satisfeitas: tipo conhecido
   * ('desenvolvimento'|'verificacao'|'automacao') exige apenas
   * terminal_status completed (deploy NÃO é requisito); tipo
   * ausente/desconhecido fica bloqueado por segurança.
   * Idempotente: exclui tarefas que já possuem TASK_RESUME_REQUESTED no outbox para este batch.
   */
  private async findDependentTasks(
    connection: PoolConnection,
    batchId: string,
    deployedTaskIds: number[],
  ): Promise<Array<{ id: number; external_id: string | null }>> {
    if (deployedTaskIds.length === 0) return []
    const placeholders = deployedTaskIds.map(() => '?').join(',')
    const [rows] = await connection.query<Array<RowDataPacket & { id: number; external_id: string | null }>>(
      `SELECT t.id, t.external_id
         FROM tarefas t
         LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
        WHERE (t.depends_on_task_id IN (${placeholders}) OR EXISTS (
                 SELECT 1 FROM tarefa_dependencias ready_link
                  WHERE ready_link.tarefa_id = t.id
                    AND ready_link.depende_de_tarefa_id IN (${placeholders})
               ))
          AND NOT EXISTS (
            SELECT 1
              FROM tarefa_dependencias pending_link
              INNER JOIN tarefas dependency ON dependency.id = pending_link.depende_de_tarefa_id
              LEFT JOIN task_runtime_facts dependency_f ON dependency_f.tarefa_id = dependency.id
             WHERE pending_link.tarefa_id = t.id
               AND (
                 dependency.tipo IS NULL
                 OR dependency_f.terminal_status IS NULL
                 OR dependency_f.terminal_status <> 'completed'
                 OR dependency.tipo NOT IN ('desenvolvimento', 'verificacao', 'automacao')
               )
          )
          AND t.paused_at IS NULL
          AND (f.terminal_status IS NULL)
          AND (f.analysis_started_at IS NULL)
          AND (SELECT COUNT(*) FROM subtarefas s WHERE s.tarefa_id = t.id) = 0
          AND NOT EXISTS (
            SELECT 1 FROM motor_outbox o
             WHERE o.task_id COLLATE utf8mb4_unicode_ci = COALESCE(t.external_id, CAST(t.id AS CHAR))
               AND o.type = 'TASK_RESUME_REQUESTED'
               AND JSON_UNQUOTE(JSON_EXTRACT(o.payload_json, '$.batchId')) = ?
          )
      `, [...deployedTaskIds, ...deployedTaskIds, batchId])
    return rows
  }

  private async assertStillEligible(connection: PoolConnection, context: DeployTaskContext): Promise<void> {
    const [rows] = await connection.query<ContextRow[]>(`SELECT t.id,t.tipo,f.integration_confirmed_at,f.terminal_status,
      EXISTS(SELECT 1 FROM bloqueios b WHERE b.tarefa_id=t.id AND b.resolved_at IS NULL) AS blocked
      FROM tarefas t LEFT JOIN task_runtime_facts f ON f.tarefa_id=t.id WHERE t.id=? FOR UPDATE`, [context.databaseTaskId])
    const task = rows[0]
    if (!task || String(task.tipo) !== 'desenvolvimento' || task.integration_confirmed_at == null || task.terminal_status !== 'completed' || Number(task.blocked) !== 0) throw new Error('Tarefa deixou de ser elegível para deploy')
  }

  private async insertOutbox(connection: PoolConnection, message: QueueMessage): Promise<void> {
    // Roteamento padrão por tipo. DEPLOY_BATCH_SUCCEEDED NÃO passa mais por
    // aqui: completeBatch o publica com destino explícito na fila dedicada
    // motor.postdeploy (auditoria read-only fora de motor.commands — tarefa
    // monitor-posdeploy-leitura, subtarefa 2). Se algum caminho irmão um dia
    // roteá-lo por aqui, o destino dedicado é preservado.
    if (message.type === 'DEPLOY_BATCH_SUCCEEDED') {
      await insertOutboxMessage(connection, message, resolvePostDeployQueueName())
      return
    }
    await insertOutboxMessage(connection, message, message.type === 'TASK_BLOCKED' ? 'motor.monitor' : 'motor.commands')
  }

  /* ──────────────────────────────────────────────────────────────────────
   * GF10 — Retenção/liberação de lote por funcionalidade.
   * Tudo atrás de MOTOR_FEATURES_ENABLED (flag desligada = zero queries de
   * retenção, comportamento byte a byte o atual). Docs:
   * docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §5/§9 GF10.
   * ────────────────────────────────────────────────────────────────────── */

  /**
   * Carrega os fatos do bloco (funcionalidade + tarefas + HEAD da base) e
   * devolve a decisão pura `evaluateBlockDrain` por funcionalidade. BaseHead
   * é resolvido sob demanda (bloque `concluida` não precisa de git) e
   * memoizado por (repoPath, baseBranch) dentro da chamada.
   */
  private async loadBlockDecisions(
    connection: PoolConnection,
    scopes: Array<{ funcionalidadeId: number; repoPath: string; baseBranch: string }>,
  ): Promise<Map<number, BlockDrainDecision>> {
    const decisions = new Map<number, BlockDrainDecision>()
    const fnIds = [...new Set(scopes.map(scope => Number(scope.funcionalidadeId)).filter(id => Number.isInteger(id) && id > 0))]
    if (fnIds.length === 0) return decisions
    const placeholders = fnIds.map(() => '?').join(',')
    const [fnRows] = await connection.query<Array<RowDataPacket & { id: number; status: string; sync_state: string | null; last_synced_base_sha: string | null; deploy_autorizado: number | string | null; bloqueio_aberto: number | string | null; base_branch: string | null }>>(
      `SELECT id,status,sync_state,last_synced_base_sha,deploy_autorizado,
              EXISTS(SELECT 1 FROM bloqueios bl
                      WHERE bl.funcionalidade_id=funcionalidades.id
                        AND bl.tarefa_id IS NULL
                        AND bl.resolved_at IS NULL) AS bloqueio_aberto,
              base_branch
         FROM funcionalidades WHERE id IN (${placeholders})`, fnIds)
    const [taskRows] = await connection.query<Array<RowDataPacket & { funcionalidade_id: number; terminal_status: string | null }>>(
      `SELECT t.funcionalidade_id,f.terminal_status
         FROM tarefas t LEFT JOIN task_runtime_facts f ON f.tarefa_id=t.id
        WHERE t.funcionalidade_id IN (${placeholders})`, fnIds)
    const fnById = new Map(fnRows.map(row => [Number(row.id), row]))
    const tasksByFn = new Map<number, Array<{ terminalStatus: string | null }>>()
    for (const row of taskRows) {
      const fid = Number(row.funcionalidade_id)
      if (!tasksByFn.has(fid)) tasksByFn.set(fid, [])
      tasksByFn.get(fid)!.push({ terminalStatus: row.terminal_status == null ? null : String(row.terminal_status) })
    }
    const baseHeadCache = new Map<string, Promise<string | null>>()
    for (const scope of scopes) {
      const fnId = Number(scope.funcionalidadeId)
      if (decisions.has(fnId)) continue
      const fn = fnById.get(fnId)
      // Funcionalidade removida/anômala: sem fatos do bloco → não segurar o pedido.
      if (!fn) { decisions.set(fnId, evaluateBlockDrain({ funcionalidade: null, tarefas: [], baseHead: null })); continue }
      // A sincronização da base é a da entidade (`funcionalidades.base_branch`),
      // mesma usada pela varredura GF8 — comparar com outro branch daria falso
      // `base_dessincronizada`.
      const baseBranch = String(fn.base_branch ?? scope.baseBranch ?? '')
      // Fato §Loop-fix: bloqueio da funcionalidade aberto segura o dreno mesmo
      // com o bloco 'concluida' (ver `evaluateBlockDrain`).
      const temBloqueioAberto = Number(fn.bloqueio_aberto ?? 0) === 1
      let baseHead: string | null = null
      if ((fn.status !== 'concluida' || temBloqueioAberto) && baseBranch) {
        const key = `${scope.repoPath}|${baseBranch}`
        let pending = baseHeadCache.get(key)
        if (!pending) { pending = this.baseHeadResolver(scope.repoPath, baseBranch).catch(() => null); baseHeadCache.set(key, pending) }
        baseHead = await pending
      }
      decisions.set(fnId, evaluateBlockDrain({
        funcionalidade: {
          status: String(fn.status ?? ''),
          syncState: String(fn.sync_state ?? ''),
          lastSyncedBaseSha: fn.last_synced_base_sha == null ? null : String(fn.last_synced_base_sha),
          deployAutorizado: Number(fn.deploy_autorizado ?? 0) === 1,
          temBloqueioAberto,
        },
        tarefas: tasksByFn.get(fnId) ?? [],
        baseHead,
      }))
    }
    return decisions
  }

  /**
   * Transições pendente→`aguardando_bloco` (motivos em `last_error`) e
   * `aguardando_bloco`→pendente (libera `last_error`). Roda dentro da
   * transação de `enqueuePendingDispatches`, antes de computar os grupos de
   * dispatch: um bloco liberado no mesmo ciclo já entra no dispatch. Os UPDATEs
   * são condicionados ao status lido (idempotência sob reentrega/redo).
   */
  private async reconcileBlockRetention(connection: PoolConnection): Promise<number> {
    if (!(await this.featuresEnabled())) return 0
    const [rows] = await connection.query<Array<RowDataPacket & { id: number; task_id: number; external_id: string | null; status: string; repo_path: string; base_branch: string; funcionalidade_id: number | string | null }>>(
      `SELECT dr.id,dr.tarefa_id AS task_id,t.external_id,dr.status,dr.repo_path,dr.base_branch,
              COALESCE(dr.funcionalidade_id,t.funcionalidade_id) AS funcionalidade_id
         FROM deploy_requests dr INNER JOIN tarefas t ON t.id=dr.tarefa_id
        WHERE dr.status IN ('pending','aguardando_bloco')
          AND COALESCE(dr.funcionalidade_id,t.funcionalidade_id) IS NOT NULL
        ORDER BY dr.id`)
    if (rows.length === 0) return 0
    const decisions = await this.loadBlockDecisions(connection, rows.map(row => ({
      funcionalidadeId: Number(row.funcionalidade_id), repoPath: String(row.repo_path), baseBranch: String(row.base_branch),
    })))
    let transitions = 0
    for (const row of rows) {
      const decision = decisions.get(Number(row.funcionalidade_id)) ?? { decision: 'drain' as const, motivos: [] }
      if (decision.decision === 'retain' && row.status === 'pending') {
        const motivos = decision.motivos.join(',')
        await connection.query(
          `UPDATE deploy_requests SET status='aguardando_bloco',last_error=?,updated_at=NOW()
            WHERE id=? AND status='pending'`,
          [`aguardando_bloco:${motivos}`.slice(0, 500), Number(row.id)],
        )
        console.log(JSON.stringify({
          event: 'block_retention_applied', requestId: Number(row.id),
          taskId: row.external_id ?? String(row.task_id),
          funcionalidadeId: Number(row.funcionalidade_id), motivos: decision.motivos,
        }))
        transitions++
      } else if (decision.decision === 'drain' && row.status === 'aguardando_bloco') {
        await connection.query(
          `UPDATE deploy_requests SET status='pending',last_error=NULL,updated_at=NOW()
            WHERE id=? AND status='aguardando_bloco'`,
          [Number(row.id)],
        )
        console.log(JSON.stringify({
          event: 'block_released', requestId: Number(row.id),
          taskId: row.external_id ?? String(row.task_id), funcionalidadeId: Number(row.funcionalidade_id),
        }))
        transitions++
      }
    }
    return transitions
  }

  /**
   * Guarda de profundidade do claim: exclui do lote pedidos de blocos
   * não-prontos e nunca divide um bloco (irmão pendente fora do conjunto de
   * candidatos = all-or-nothing → segura os membros). Nunca segura avulso.
   * Sem candidato com funcionalidade (ou flag desligada) = zero queries extras.
   * `blockAware` (GF11) informa ao claimBatch que a guarda esteve ativa (flag
   * ligada E candidatos vinculados) — só nesse caso o lote drena como batch
   * dedicado de uma única funcionalidade.
   */
  private async applyBlockClaimGuard<T extends RowDataPacket & { id: number; funcionalidade_id: number | string | null }>(
    connection: PoolConnection,
    requests: T[],
    scope: { repoPath: string; baseBranch: string },
  ): Promise<{ kept: T[]; blockAware: boolean }> {
    const fnIds = [...new Set(requests.filter(row => row.funcionalidade_id != null).map(row => Number(row.funcionalidade_id)))]
    if (fnIds.length === 0) return { kept: requests, blockAware: false }
    if (!(await this.featuresEnabled())) return { kept: requests, blockAware: false }
    const decisions = await this.loadBlockDecisions(connection, fnIds.map(funcionalidadeId => ({
      funcionalidadeId, repoPath: scope.repoPath, baseBranch: scope.baseBranch,
    })))
    const candidateIds = new Set(requests.map(row => Number(row.id)))
    const placeholders = fnIds.map(() => '?').join(',')
    const [siblings] = await connection.query<Array<RowDataPacket & { id: number; status: string; funcionalidade_id: number | string | null }>>(
      `SELECT dr.id,dr.status,COALESCE(dr.funcionalidade_id,t.funcionalidade_id) AS funcionalidade_id
         FROM deploy_requests dr INNER JOIN tarefas t ON t.id=dr.tarefa_id
        WHERE COALESCE(dr.funcionalidade_id,t.funcionalidade_id) IN (${placeholders})
          AND dr.status IN ('pending','aguardando_bloco')
        ORDER BY dr.id FOR UPDATE`, fnIds)
    const split = new Set<number>()
    for (const sibling of siblings) {
      if (!candidateIds.has(Number(sibling.id))) split.add(Number(sibling.funcionalidade_id))
    }
    const kept = requests.filter(row => {
      if (row.funcionalidade_id == null) return true
      const fid = Number(row.funcionalidade_id)
      return (decisions.get(fid)?.decision ?? 'drain') === 'drain' && !split.has(fid)
    })
    if (kept.length !== requests.length) {
      const held = requests.filter(row => !kept.includes(row)).map(row => Number(row.id)).join(', ')
      console.warn(`[DeployRepository] Claim adiado para pedidos de bloco não-pronto: ${held}`)
    }
    return { kept, blockAware: true }
  }

  private async insertPendingDispatches(connection: PoolConnection): Promise<number> {
    // Filtro GF10/§Loop-fix: bloqueio DA FUNCIONALIDADE aberto (tarefa_id NULL,
    // p.ex. `feature_deploy_failed_code` do GF12) segura o dispatch — o
    // NOT EXISTS por tarefa não vê esse bloqueio e o re-dispatch reabria o
    // batch que produz o mesmo conflito (loop 574/576). Pedido avulso
    // (COALESCE NULL) nunca é retido por esta cláusula.
    // Prioridade da urgência (task-p2-1278/2157, item 3): grupos contendo
    // tarefa urgente saem primeiro do outbox — o publisher lê `motor_outbox`
    // por id ASC, então a ordem de inserção É a ordem de despacho, e o lote
    // disparado pela urgente forma o batch antes dos grupos legados.
    const [groups] = await connection.query<Array<RowDataPacket & { repo_path: string; base_branch: string; requested_commit: string; task_id: string; urgente: number | string | null }>>(`
      SELECT dr.repo_path,dr.base_branch,dr.requested_commit,MIN(t.id) AS task_id,MAX(t.urgente) AS urgente
        FROM deploy_requests dr INNER JOIN tarefas t ON t.id=dr.tarefa_id
       WHERE dr.status='pending'
         AND NOT EXISTS (
           SELECT 1 FROM bloqueios b
            WHERE b.tarefa_id=dr.tarefa_id AND b.resolved_at IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM bloqueios fb
            WHERE fb.funcionalidade_id=COALESCE(dr.funcionalidade_id,t.funcionalidade_id)
              AND fb.tarefa_id IS NULL
              AND fb.resolved_at IS NULL
         )
       GROUP BY dr.repo_path,dr.base_branch,dr.requested_commit
       ORDER BY urgente DESC, MIN(dr.requested_at) ASC`)
    for (const group of groups) {
      const message = createQueueMessage({ type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: String(group.task_id),
        executionId: `deploy-dispatch-recovery-${Date.now()}-${randomUUID()}`, payload: { repository: group.repo_path, baseBranch: group.base_branch, expectedCommit: group.requested_commit } })
      await this.insertOutbox(connection, message)
    }
    return groups.length
  }

  private mapBatch(row: BatchRow): DeployBatch {
    return { batchId: row.batch_id, repoPath: row.repo_path, baseBranch: row.base_branch, expectedCommit: row.expected_commit, status: row.status, remotePid: row.remote_pid, remoteStatusPath: row.remote_status_path, startedAt: row.started_at, workspacePath: row.workspace_path, gateJobId: row.gate_job_id == null ? null : Number(row.gate_job_id), funcionalidadeId: row.funcionalidade_id == null ? null : Number(row.funcionalidade_id),
      projectLayout: row.project_layout === 'standalone' ? 'standalone' : 'monorepo', repoPathHost: row.repo_path_host ?? null,
      gitRemote: row.git_remote ?? null, deployKind: row.deploy_kind ?? 'blue-green-api', deployScript: row.deploy_script ?? null }
  }
}
