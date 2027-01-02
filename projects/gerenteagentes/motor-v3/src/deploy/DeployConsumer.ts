import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, rename as fsRename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import type { Pool } from 'mysql2/promise'
import { CommandPolicyResolver, type CommandPolicyRepository, type OperationLogger, type OperationOutcome, type OperationPhase } from '../commands/index.js'
import { buildBlockMergeConflictDiagnostico } from './block-failure.js'
import { GitWorktreePreparer, mapHostRepoPathToContainer, type WorktreeCleanupReport } from '../execution/GitWorktreePreparer.js'
import type { QueueMessage } from '../queue/index.js'
import { TestGateOrchestrator } from '../testing/index.js'
import { DeployRepository, type DeployBatch, type DeployTaskContext, type MemberConflictResult } from './DeployRepository.js'
import { detectAdditiveConflict, mergeAdditive } from './AdditiveHotspotMerge.js'
import { attributeGateFailure, extractFailurePaths } from './GateFailureAttribution.js'
import { isMigrationIndexOnlyConflict, mergeJournals } from './MigrationJournalMerge.js'
import { integrateCommitIntoBase, shouldAttemptIntegration } from './IntegrateOnVerify.js'
import { integrationResourceKey } from '../execution/GitWorktreePreparer.js'
import { resolvePromotionTarget, type PromotionTarget } from '../features/promotion-target.js'
import { ensureFeatureBranch } from '../features/feature-branch.js'
import { runFeatureSyncSweep, type FeatureSyncConflictAlert } from '../features/feature-sync-exec.js'
import { alertFeatureSyncConflict } from '../features/feature-sync-alert.js'
import { emitFeatureEvent, type FeatureEventDeps, type FeatureEventQueryable } from '../features/feature-event-emitter.js'
import { assertSafeNpmDirectory, isWorktreeViolation } from '../shared/worktreeGuard.js'
import { normalizeFeatureSlug } from '../features/feature-slug.js'
import { RemoteBlueGreenDeployer, type RemoteDeploymentHandle } from './RemoteBlueGreenDeployer.js'
import { GitOperationStateDetector } from '../execution/GitOperationStateDetector.js'
import type { GovernedFailureHandler } from '../governance/GovernedFailureHandler.js'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import { DEPLOY_DRAIN_MODE_EVENT } from './DeployDiagnostics.js'
import {
  BATCH_WINDOW_ALERT_DAMPING_MS,
  BATCH_WINDOW_LEASE_RETRY_MS,
  DEPLOY_SWAP_LEASE_KEY,
  batchIdFromLeaseHolder,
  deployBatchLeaseHolderId,
  isDeployBatchLeaseHolder,
} from './BatchIntegrationWindow.js'
import type { HeldIntegrationAlertSender } from './HeldIntegrationQueueReconciler.js'

/**
 * Superfície que a janela crítica do batch (task-p2-1272/2120) exige do
 * repositório. Ausência = repositório/mock legado: janela desligada sem erro
 * (mesmo padrão dos resolvedores opcionais de GF11/subtarefa 3).
 */
type BatchWindowRepositoryMethods = Pick<DeployRepository,
  | 'tryAcquireLeaseOnce' | 'renewBatchLeases' | 'releaseBatchLeases'
  | 'batchIntegrationLeaseKeys' | 'inspectLease' | 'batchWindowOwnerStatus'
  | 'forceExpireDeadBatchLease' | 'isBatchIntegrationWindowActive'>

const execFileAsync = promisify(execFile)

/**
 * GF8: injeção do executor da varredura pós-deploy. `pool` é o mesmo pool do
 * motor (start.ts); `runSweep` permite espião/substituição em testes sem
 * monkey-patching do módulo. Ausência de `pool` => varredura pulada com evento
 * estruturado (o consumidor nunca falha nem chama o git/DB por conta própria).
 */
export interface FeatureSweepDeps {
  pool?: Pool
  runSweep?: typeof runFeatureSyncSweep
  /** Override do alerta de conflito (default: alerta real no chat da tarefa; log puro em testes). */
  onConflict?: (alert: FeatureSyncConflictAlert) => void | Promise<void>
  /**
   * GF13 (subtarefa 4): emissor do evento de catálogo `feature_sync_conflict`
   * (§8.3) após o eco/alerta existentes (default: `emitFeatureEvent`).
   * Injetável para teste; o wiring jamais altera varredura, alerta ou deploy.
   */
  emitFeatureEvent?: typeof emitFeatureEvent
  /**
   * GF13 (subtarefa 4): deps extras do emissor (loader/executor/flagResolver de
   * teste). `pool` é sempre o pool da varredura — não substituível.
   */
  featureEventDeps?: Omit<FeatureEventDeps, 'pool'>
}

/** Consumidor governado: comandos de deploy -> primitives auditáveis. */
export class DeployConsumer {
  constructor(
    private readonly repository: DeployRepository,
    private readonly gate: TestGateOrchestrator,
    private readonly remote: RemoteBlueGreenDeployer,
    private readonly logger?: OperationLogger,
    private readonly commandPolicies?: CommandPolicyRepository,
    private readonly hostRepoRoot = process.env.DEPLOY_REPO_HOST,
    private readonly script = process.env.MOTOR_DEPLOY_SCRIPT || 'projects/gerenteagentes/scripts/deploy-blue-green.sh',
    private readonly timeoutMs = Number(process.env.MOTOR_DEPLOY_TIMEOUT_MS || 1_800_000),
    private readonly worktrees: GitWorktreePreparer = new GitWorktreePreparer(process.env.MOTOR_WORKTREE_ROOT || '/data/workspace/projects/codigofonte/biblioteca-global/.motor-v3-worktrees'),
    private readonly operationState: GitOperationStateDetector = new GitOperationStateDetector(),
    private readonly governedFailureHandler?: GovernedFailureHandler,
    private readonly githubKnownHostsPath = process.env.GITHUB_KNOWN_HOSTS_PATH || '/root/.ssh/known_hosts',
    private readonly githubPreflightTimeoutMs = Number(process.env.MOTOR_GITHUB_PREFLIGHT_TIMEOUT_MS || 10_000),
    private readonly taskEvents?: TaskEventSink,
    // Reconcile com retry (tarefa motor-deploy-reconcile-hardening, subtarefa 2): intervalo
    // de reagendamento quando o script remoto ainda está em execução. Padrão compatível
    // com o ciclo de 5min do reconciliador; pode ser reduzido via env para testes.
    private readonly reconcileRetrySeconds = Number(process.env.MOTOR_DEPLOY_RECONCILE_RETRY_SECONDS || 300),
    // GF8: deps da varredura pós-deploy (pool do motor + executor injetável).
    private readonly featureSweep: FeatureSweepDeps = {},
    // task-p2-1272/2120: janela crítica do batch — TTL do lease da janela
    // (renovado a cada transição), espera máxima do portão duro pré-promote e
    // sender de alerta persistente para lock stale (R7).
    private readonly batchWindowTtlMs = Number(process.env.MOTOR_BATCH_WINDOW_LEASE_TTL_MS || 1_200_000),
    private readonly batchWindowAcquireWaitMs = Number(process.env.MOTOR_BATCH_WINDOW_ACQUIRE_WAIT_MS || 30_000),
    private readonly windowAlert?: HeldIntegrationAlertSender,
  ) {}

  /** Damping do alerta de janela stale (mesma base do reconciler de helds). */
  private windowStaleAlertAt = 0

  async handle(message: QueueMessage): Promise<void> {
    if (message.type === 'DEPLOY_REQUESTED') return this.accept(message)
    if (message.type === 'DEPLOY_BATCH_DISPATCH_REQUESTED') return this.dispatch(message)
    if (message.type === 'DEPLOY_RECONCILIATION_REQUESTED') return this.reconcile(message)
    if (message.type === 'DEPLOY_BATCH_RESULT_RECEIVED') return this.receiveResult(message)
    if (message.type === 'TEST_RUN_COMPLETED') return this.afterGate(message)
    if (message.type === 'TASK_EXECUTION_COMPLETED') {
      await this.recordEvent(message.taskId, 'TASK_EXECUTION_COMPLETED', { executionId: message.executionId })
      await this.repository.enqueuePendingDispatches()
      return
    }
  }

  async requestReconciliation(): Promise<number> { return this.repository.enqueueReconciliationForRunning() }
  async reconcileOrphanPendingBatches(): Promise<number> {
    try {
      const cleaned = await this.repository.reconcileOrphanPendingBatches()
      console.log(JSON.stringify({ event: 'deploy_orphan_pending_batches_reconciled', cleanedBatches: cleaned }))
      return cleaned
    } catch (error) {
      console.error(JSON.stringify({
        event: 'deploy_orphan_pending_batches_reconciliation_failed',
        error: error instanceof Error ? error.message : String(error),
      }))
      return 0
    }
  }

  async enqueuePendingDispatches(): Promise<number> {
    return this.repository.enqueuePendingDispatches()
  }

  async recoverPendingWork(): Promise<number> {
    await this.reconcileOrphanPendingBatches()
    const recovered = await this.repository.enqueueCompletedRecoveries()
    const dispatches = await this.repository.enqueuePendingDispatches()
    return recovered + dispatches
  }

  private async accept(message: QueueMessage): Promise<void> {
    await this.recordEvent(message.taskId, 'DEPLOY_REQUESTED', { executionId: message.executionId })
    const operationId = randomUUID()
    await this.log(operationId, 1, 'received', 'executed', message, { commandCode: 'C10_DEPLOY_REQUESTED' })
    if (!await this.govern(operationId, message, 'A30_ACCEPT_DEPLOY_REQUEST')) return
    let raw: Omit<DeployTaskContext, 'integrationPath' | 'integrationBranch' | 'integrationCommit'> | null
    try {
      raw = await this.repository.getEligibleTask(message.taskId)
    } catch (error) {
      return this.reject(operationId, message, error instanceof Error ? error.message : 'deploy_not_eligible')
    }
    if (!raw) return this.reject(operationId, message, 'task_not_found')
    const preparation = await this.repository.needsRequestPreparation(raw.databaseTaskId)
    if (preparation !== true) {
      return this.log(operationId, 3, 'completed', 'skipped', message, {
        reasonCode: preparation === 'administratively_cancelled'
          ? 'deploy_administratively_dispensed'
          : 'deploy_request_already_persisted',
      })
    }
    let acceptedRequestId: number | null = null
    try {
      const context = await this.integrationContext(raw)
      const accepted = await this.repository.acceptRequest(context, message)
      if (!accepted.accepted) {
        return this.log(operationId, 3, 'completed', 'skipped', message, { reasonCode: 'deploy_request_not_pending', result: { requestId: accepted.requestId } })
      }
      acceptedRequestId = accepted.requestId
      await this.recordEvent(message.taskId, 'DEPLOY_REQUEST_ACCEPTED', { executionId: message.executionId, requestId: accepted.requestId })
      // Resolver baseBranch para commit SHA: o dry-run de migrations precisa comparar
      // com o commit-base real (não o commit candidato da integração).
      const { stdout: baseCommitOutput } = await execFileAsync('git', ['rev-parse', context.baseBranch], { cwd: context.integrationPath, encoding: 'utf8' }).catch(() => ({ stdout: context.integrationCommit }))
      const baseCommitSha = baseCommitOutput.trim() || context.integrationCommit
      const jobId = await this.gate.enqueue({ projectId: context.projectId, taskDatabaseId: context.databaseTaskId, phase: 'pre_deploy', commitSha: context.integrationCommit, baseCommitSha, branchName: context.integrationBranch, workspacePath: context.integrationPath, buildCommand: context.buildCommand, testCommand: context.testCommand }, message)
      await this.recordEvent(message.taskId, 'TEST_RUN_REQUESTED', { executionId: message.executionId, jobId, phase: 'pre_deploy' })
      await this.log(operationId, 3, 'primitive', 'succeeded', message, { primitiveCode: 'upsert_deploy_request', result: { requestId: accepted.requestId, gateJobId: jobId } })
      await this.log(operationId, 4, 'completed', 'succeeded', message, { actionCode: 'A30_ACCEPT_DEPLOY_REQUEST', result: { requestId: accepted.requestId, gateJobId: jobId } })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      if (acceptedRequestId !== null) {
        await this.repository.failPendingRequest(message.taskId, detail).catch(() => undefined)
      }
      await this.block(operationId, message, 'deploy_preparation_failed', detail)
    }
  }

  private async dispatch(message: QueueMessage): Promise<void> {
    const operationId = randomUUID(); await this.log(operationId, 1, 'received', 'executed', message, { commandCode: 'C11_DEPLOY_BATCH_DISPATCH_REQUESTED' })
    if (!await this.govern(operationId, message, 'A31_DISPATCH_DEPLOY_BATCH')) return
    const claimed = await this.repository.claimBatch(message)
    // Seq 3: o govern() já gravou a decisão no seq 2; colisão aqui violaria
    // (operation_id, sequence) e transformaria o skip benigno em retry infinito.
    if (!claimed) return this.log(operationId, 3, 'completed', 'skipped', message, { reasonCode: 'motor_busy_or_no_compatible_pending_batch' })
    try {
      // task-p2-1272/2120: desde o compose (snapshot das pendências iniciais)
      // o batch passa a segurar o lock de integração — mesmas chaves da
      // subtarefa 1, holder `deploy-batch:<batchId>`, TTL renovável. Melhor
      // esforço: lease ocupado NÃO trava o compose (ele não escreve na base);
      // `startPreparedBatch` re-adquire com portão duro antes de qualquer
      // escrita e adia o lote se não conseguir. Flag desligada ou repositório
      // sem os métodos (mocks legados) = legado byte a byte, sem queries novas.
      if (await this.integrationQueueActive()) {
        await this.acquireBatchIntegrationLeasesSoft(claimed.batch)
      }
      // GF11 (deploy do bloco): lote com vínculo de funcionalidade e flag
      // MOTOR_FEATURES_ENABLED ligada é composto pelo merge ÚNICO
      // feat/<slug> → base (--no-ff), nunca por cherry-picks parciais
      // (integridade do bloco, §5). Sem vínculo, flag desligada ou repositório
      // sem o resolver (mocks legados), o composeBatch abaixo é chamado byte a
      // byte como hoje.
      const blockSlug = await this.resolveBlockComposeSlug(claimed.batch)
      const composed = blockSlug !== null
        ? await this.composeBlockBatch(
            claimed.batch.repoPath,
            claimed.batch.baseBranch,
            claimed.batch.batchId,
            blockSlug,
            claimed.members.map(member => ({
              requestedCommit: member.requestedCommit,
              taskId: member.taskId,
            })),
          )
        : await this.composeBatch(
            claimed.batch.repoPath,
            claimed.batch.baseBranch,
            claimed.batch.batchId,
            claimed.members.map((member, index) => ({
              requestedCommit: member.requestedCommit,
              taskId: member.taskId,
              databaseTaskId: member.databaseTaskId,
              index,
            })),
          )
      // --- Governança de conflito entre membros do batch (Subtarefa 1) ---
      // Se algum membro teve conflito real de cherry-pick, isolar esse membro
      // (request volta a pending, bloqueio deploy_member_conflict, análise
      // gravada em promotion_conflict_analyses) e seguir com os compatíveis.
      if (composed.conflicts.length > 0) {
        const compatibleMembers = claimed.members.filter((_, i) => !composed.conflicts.some(conflict => conflict.index === i))
        if (compatibleMembers.length === 0) {
          // Todos os membros conflitaram: falhar o batch pelo fluxo vigente
          for (const conflict of composed.conflicts) {
            await this.repository.recordMemberConflictAnalysis({
              databaseTaskId: conflict.databaseTaskId,
              batchId: claimed.batch.batchId,
              baseBranch: claimed.batch.baseBranch,
              taskCommit: conflict.taskCommit,
              conflictFiles: conflict.conflictFiles,
              conflictExcerpt: conflict.conflictExcerpt,
            })
          }
          await this.removeComposedWorktree(claimed.batch.repoPath, composed.path)
          throw new Error(`Todos os ${composed.conflicts.length} membros do lote conflitaram no compose: ${composed.conflicts.map(c => c.taskId).join(', ')}`)
        }
        // Isolar membros conflitantes atomicamente
        await this.repository.isolateConflictingMembers(
          claimed.batch.batchId,
          composed.conflicts,
          message,
        )
        await this.log(operationId, 3, 'primitive', 'succeeded', message, {
          primitiveCode: 'isolate_conflicting_batch_members',
          result: {
            isolatedCount: composed.conflicts.length,
            isolatedTasks: composed.conflicts.map(c => c.taskId),
            compatibleCount: compatibleMembers.length,
          },
        })
        // Reajustar membros ativos do lote para gate e deploy
        claimed.members = compatibleMembers
      }
      try {
        const primary = claimed.members[0]!
        // Um único artefato pode reunir tarefas que definem contratos de gate
        // distintos. Validamos todos, em sequência, antes de permitir o único
        // deploy do lote; rejeitar a composição apenas por haver comandos
        // diferentes levaria a deploys redundantes por tarefa.
        const buildCommand = [...new Set(claimed.members.map(member => member.buildCommand))].join(' && ')
        const testCommand = [...new Set(claimed.members.map(member => member.testCommand))].join(' && ')
        // Resolver baseBranch para commit SHA: o dry-run de migrations precisa comparar
        // com o commit-base real (não o nome da branch).
        const { stdout: batchBaseCommitOutput } = await execFileAsync('git', ['rev-parse', claimed.batch.baseBranch], { cwd: composed.path, encoding: 'utf8' }).catch(() => ({ stdout: composed.commit }))
        const batchBaseCommitSha = batchBaseCommitOutput.trim() || composed.commit
        const gateJobId = await this.gate.enqueue({ projectId: primary.projectId, taskDatabaseId: primary.databaseTaskId, phase: 'pre_deploy', commitSha: composed.commit, baseCommitSha: batchBaseCommitSha, branchName: claimed.batch.baseBranch, workspacePath: composed.path, buildCommand, testCommand }, message)
        await this.repository.setBatchPrepared(claimed.batch.batchId, composed.commit, composed.path, gateJobId)
        await this.log(operationId, 4, 'completed', 'succeeded', message, { actionCode: 'A31_DISPATCH_DEPLOY_BATCH', result: { batchId: claimed.batch.batchId, gateJobId, expectedCommit: composed.commit, memberCount: claimed.members.length, isolatedCount: composed.conflicts.length } })
      } catch (error) {
        await this.removeComposedWorktree(claimed.batch.repoPath, composed.path)
        throw error
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      const taskIds = await this.repository.completeBatch(claimed.batch.batchId, false, reason, message)
      if (taskIds.length > 0) await this.routeGovernedFailure(message, this.isPromotionFailure(reason) ? 'promotion_conflict' : 'deploy_dispatch_failed', this.isPromotionFailure(reason) ? 'PROMOTION_CONFLICT' : 'DEPLOY_FAILED', reason)
      await this.log(operationId, 4, 'failed', 'failed', message, { actionCode: 'A31_DISPATCH_DEPLOY_BATCH', reasonCode: 'dispatch_failed', result: { error: reason } }); throw error
    }
  }

  private async reconcile(message: QueueMessage): Promise<void> {
    const batchId = String(message.payload.batchId ?? ''); if (!batchId) throw new Error('Reconciliação sem batchId')
    const batch = (await this.repository.runningBatches()).find(item => item.batchId === batchId); if (!batch) return
    const operationId = randomUUID(); await this.log(operationId, 1, 'received', 'executed', message, { commandCode: 'C12_DEPLOY_RECONCILIATION_REQUESTED' })
    if (!await this.govern(operationId, message, 'A32_RECONCILE_DEPLOY_BATCH')) return
    const remoteResult = batch.remoteStatusPath ? await this.remote.status(batch.remoteStatusPath, batch.remotePid) : { state: 'absent' as const, status: null, diagnostic: 'marcador remoto ausente' }
    const timedOut = batch.startedAt && Date.now() - new Date(batch.startedAt).getTime() > this.timeoutMs
    if (remoteResult.state === 'success' || remoteResult.state === 'failed' || remoteResult.state === 'invalid' || remoteResult.state === 'absent' && timedOut) {
      const success = remoteResult.state === 'success'
      // GF12 (§8.2.3): o reason já embute remoteResult.diagnostic (marcadores de
      // build/código no log do script vencem o marcador 'script blue-green' no
      // classificador); corte em 500 chars — mesmo limite de last_error/excerto.
      const reason = success ? null : [
        remoteResult.state === 'failed' ? `script blue-green retornou ${remoteResult.status}` : remoteResult.state === 'invalid' ? `status remoto inválido: ${remoteResult.status}` : 'processo remoto não produziu resultado dentro do timeout',
        remoteResult.diagnostic,
      ].filter(Boolean).join('; ').slice(0, 500)
      const taskIds = await this.repository.completeBatch(batchId, success, reason, message)
      if (!success && taskIds.length > 0) await this.routeGovernedFailure(message, 'deploy_failed', 'DEPLOY_FAILED', reason ?? 'Falha no deploy')
      await this.log(operationId, 3, success ? 'completed' : 'failed', success ? 'succeeded' : 'failed', message, { actionCode: 'A32_RECONCILE_DEPLOY_BATCH', primitiveCode: success ? 'complete_deploy_batch_atomic' : 'fail_deploy_batch_atomic', result: { batchId, taskIds, reason, remoteState: remoteResult.state, diagnostic: remoteResult.diagnostic } })
      // GF8: varredura pós-deploy também no caminho de sucesso confirmado pelo
      // reconciliador (resultado recebido fora do fluxo de resultado). Isolada:
      // nunca altera o batch/tarefas já marcadas como deployed.
      if (success) await this.sweepFeaturesAfterDeploy(batchId, taskIds)
    } else {
      // Estado não-terminal (script ainda em execução: 'active', ou marcador ausente sem
      // timeout): antes a mensagem era descartada em silêncio, deixando o batch órfão até o
      // próximo ciclo de 5min — e cada ciclo reemitia com correlation fixo. Agora reagendamos
      // uma nova DEPLOY_RECONCILIATION_REQUESTED com executionId/correlationId únicos por
      // ciclo (sufixo timestamp) e timestamp adiado no outbox (mesmo padrão de
      // QueueConsumer.deferTransientFailure), com log estruturado da decisão.
      const stamp = Date.now()
      const nextExecutionId = `deploy-reconcile-${batchId}-${stamp}`
      const correlationId = `deploy-reconcile-cycle-${batchId}-${stamp}`
      // task-p2-1272/2120: script ainda em execução = janela do lote aberta —
      // renova o TTL a cada ciclo para o lease não expirar num deploy longo
      // (a liberação continua sendo dos chokepoints terminais).
      await this.renewBatchWindowLeases(batchId)
      await this.repository.scheduleReconciliation(message, batchId, nextExecutionId, correlationId, this.reconcileRetrySeconds * 1000)
      console.log(JSON.stringify({ event: 'deploy_reconciliation_rescheduled', batchId, remoteState: remoteResult.state, nextExecutionId, correlationId, deferSeconds: this.reconcileRetrySeconds, diagnostic: remoteResult.diagnostic }))
      await this.log(operationId, 4, 'action', 'succeeded', message, { actionCode: 'A32_RECONCILE_DEPLOY_BATCH', primitiveCode: 'deploy_reconciliation_rescheduled', result: { batchId, remoteState: remoteResult.state, deferSeconds: this.reconcileRetrySeconds, nextExecutionId, correlationId } })
    }
  }

  private async receiveResult(message: QueueMessage): Promise<void> {
    const batchId = String(message.payload.batchId ?? '')
    const success = message.payload.status === 'success'
    if (!batchId || (message.payload.status !== 'success' && message.payload.status !== 'failed')) throw new Error('Resultado de deploy inválido')
    // GF12 (subtarefa 4, §8.2.3): o reason carrega o diagnóstico disponível na
    // mensagem (payload.diagnostic / cauda de output, quando presentes) para o
    // classificador distinguir quebra de build no script (marcadores 'código' no
    // diagnóstico) de host/marcador (texto-base 'script blue-green' → infra).
    // Sem diagnóstico na mensagem, o texto fixo histórico preserva o comportamento.
    const failureReason = success ? null : this.composeDeployResultReason(message)
    const taskIds = await this.repository.completeBatch(batchId, success, failureReason, message)
    if (!success && taskIds.length > 0 && failureReason) await this.routeGovernedFailure(message, 'deploy_failed', 'DEPLOY_FAILED', failureReason)
    const operationId = randomUUID()
    await this.log(operationId, 1, success ? 'completed' : 'failed', success ? 'succeeded' : 'failed', message, { actionCode: 'A33_RECEIVE_DEPLOY_RESULT', primitiveCode: success ? 'complete_deploy_batch_atomic' : 'fail_deploy_batch_atomic', result: { batchId, taskIds } })
    // Deploy bem-sucedido: os worktrees/branches da tarefa já não servem para debug e
    // acumulam no disco. Em falha, preservamos tudo para investigação (decisão do Alexandre).
    // Falha de limpeza é apenas warning: o deploy já está concluído e não pode ser alterado.
    if (success) {
      await this.syncInterruptedIntegrations(batchId)
      await this.cleanupWorktrees(taskIds, operationId, message)
      // GF8: varredura base→feat das funcionalidades do projeto (D12). Último
      // passo best-effort: nem ela atrasa a limpeza, nem sua falha a propaga.
      await this.sweepFeaturesAfterDeploy(batchId, taskIds)
    }
  }

  /** Sincronização best-effort: uma integração problemática não invalida o deploy confirmado. */
  private async syncInterruptedIntegrations(batchId: string): Promise<void> {
    let targets: Awaited<ReturnType<DeployRepository['integrationBranchesAwaitingBaseSync']>>
    try {
      targets = await this.repository.integrationBranchesAwaitingBaseSync(batchId)
    } catch (error) {
      console.error('[Motor v3] Falha ao consultar integrações interrompidas após deploy:', error instanceof Error ? error.message : String(error))
      return
    }
    for (const target of targets) {
      try {
        const outcome = await this.worktrees.syncIntegrationBranch(target)
        // GF6: lineageBranch presente apenas para tarefa vinculada (a base efetiva
        // do sync foi resolvida no repositório como feat/<slug>).
        console.log(JSON.stringify({ event: 'integration_branch_base_synced', taskId: target.taskId, baseBranch: target.baseBranch, ...(target.lineageBranch ? { lineageBranch: target.lineageBranch } : {}), outcome }))
      } catch (error) {
        console.error(`[Motor v3] Falha ao sincronizar a integração da tarefa ${target.taskId}:`, error instanceof Error ? error.message : String(error))
      }
    }
  }

  /** Remove worktrees/branches das tarefas deployadas; nunca propaga erro ao fluxo do deploy. */
  private async cleanupWorktrees(taskIds: string[], operationId?: string, message?: QueueMessage): Promise<void> {
    let cleanupSequence = 2
    for (const taskId of taskIds) {
      try {
        const repoPath = await this.repository.repoPathForTask(taskId)
        if (!repoPath) throw new Error(`repo_path indisponível para a tarefa ${taskId}`)
        const report = await this.worktrees.cleanup(taskId, repoPath)
        if (report.artifactSalvage?.length && operationId && message) {
          for (const salvage of report.artifactSalvage) {
            const subtaskId = this.inferSubtaskId(salvage.worktreePath)
            const result = {
              taskId,
              worktreePath: salvage.worktreePath,
              artifactRoot: salvage.artifactRoot,
              files: salvage.files,
              errors: salvage.errors,
            }
            await this.log(operationId, cleanupSequence++, salvage.errors.length > 0 ? 'failed' : 'completed', salvage.errors.length > 0 ? 'failed' : 'succeeded', message, {
              actionCode: 'A33_RECEIVE_DEPLOY_RESULT',
              primitiveCode: 'salvage_dirty_worktree_artifacts',
              reasonCode: salvage.errors.length > 0 ? 'artifact_salvage_failed' : 'artifact_salvaged',
              result,
            }).catch(error => console.error('[Motor v3] Falha ao registrar relatório de resgate:', error instanceof Error ? error.message : String(error)))
            // GAP 1: anotação persistente por subtarefa apontando ao caminho real
            await this.recordArtifactsSalvaged(taskId, salvage, subtaskId)
            console.warn(JSON.stringify({
              event: salvage.errors.length > 0 ? 'worktree_artifact_salvage_failed' : 'worktree_artifact_salvaged',
              alert: true,
              taskId,
              worktreePath: salvage.worktreePath,
              recoveredPaths: salvage.files.map(file => file.artifactPath),
              errors: salvage.errors,
            }))
          }
        }
      } catch (error) {
        console.error(`[Motor v3] Falha na limpeza de worktrees da tarefa ${taskId}:`, error instanceof Error ? error.message : String(error))
      }
    }
  }

  /**
   * GF8 (hook pós-deploy): varredura base→feat das funcionalidades `em_andamento`
   * do projeto do lote confirmado (§3 D12 / §6.2). Regras do ponto de integração:
   * - só roda em SUCESSO confirmado (receiveResult/reconcile); falha de deploy
   *   jamais chama a varredura;
   * - projeto resolvido pela mesma fonte do cleanup (`batchProjectForFeatureSync`,
   *   `deploy_requests.repo_path` + mapeamento container↔host de feature-provision);
   * - envelopamento total em try/catch: qualquer throw (git, DB, plano) vira o
   *   evento estruturado `feature_sync_sweep_failed` e NUNCA propaga ao
   *   consumidor — o deploy disparador permanece `deployed`;
   * - falha por feature já é isolada dentro do executor (subtarefa 1);
   * - conflito → alerta real no chat da tarefa (`alertFeatureSyncConflict`,
   *   subtarefa 3) com eco estruturado; autofix (tarefa de correção/evento de
   *   catálogo) segue adiado para GF13/GF14.
   */
  private async sweepFeaturesAfterDeploy(batchId: string, taskIds: string[]): Promise<void> {
    let projectSlug: string | null = null
    try {
      const pool = this.featureSweep.pool
      if (!pool) {
        console.log(JSON.stringify({ event: 'feature_sync_sweep_skipped', batchId, reason: 'pool_indisponivel', taskIds }))
        return
      }
      const project = await this.repository.batchProjectForFeatureSync(batchId)
      if (!project) {
        console.log(JSON.stringify({ event: 'feature_sync_sweep_skipped', batchId, reason: 'projeto_nao_resolvido', taskIds }))
        return
      }
      projectSlug = project.projectSlug
      const runSweep = this.featureSweep.runSweep ?? runFeatureSyncSweep
      const result = await runSweep(pool, {
        projectSlug: project.projectSlug,
        repoPath: project.repoPath,
        repoPathHost: project.repoPathHost,
        projectLayout: project.projectLayout,
      }, {
        onConflict: this.featureSweep.onConflict ?? (async (alert: FeatureSyncConflictAlert) => {
          // Eco estruturado permanente (diagnóstico independentemente do chat).
          console.warn(JSON.stringify({ event: 'feature_sync_conflict', alert: true, batchId, ...alert }))
          // Alerta real no chat da tarefa de contexto (primeira tarefa do lote;
          // dedup por funcionalidade+sha da base). alertFeatureSyncConflict nunca
          // lança: falha de DB fica no log e a varredura/deploy seguem intactos.
          const taskIdContext = taskIds[0] ?? ''
          const outcome = await alertFeatureSyncConflict(pool, {
            funcionalidadeId: alert.funcionalidadeId,
            slug: alert.slug,
            projectSlug: alert.projectSlug,
            branch: alert.branch,
            arquivos: alert.arquivos,
            baseSha: alert.baseSha,
            featSha: alert.featSha,
            taskIdContext,
          }, { logger: { warn: (m: string) => console.warn(m) } })
          if (outcome.status === 'skipped' && !taskIdContext) {
            console.warn(JSON.stringify({
              event: 'feature_sync_conflict_alert_skipped', batchId, reason: 'sem_contexto_tarefa',
              funcionalidadeId: alert.funcionalidadeId, baseSha: alert.baseSha,
            }))
          }
          // GF13 (subtarefa 4) — §8.3/§9: envelope do evento de catálogo no
          // ponto preparado, pós-commit (o executor já confirmou o UPDATE
          // sync_state='conflict' antes de chamar onConflict; este hook roda
          // depois do eco e do alerta, sem alterar nenhum dos dois). O emitter
          // é gateado por flag ANTES de qualquer query de catálogo (AUTOFIX
          // desligada = zero efeito) e por contrato nunca lança; o try/catch é
          // o duplo cinto — varredura, alerta e deploy jamais quebram. A
          // âncora de chat derivada do baseSha é a MESMA do alerta direto
          // (featureSyncConflictMarker), e a tarefa de correção dedupa por
          // external_id — com a flag ligada não há duplicação (primitivas T2).
          // `feature_fix_exhausted` NÃO tem emissor (seed-only §8.3/§9): o
          // ponto de esgotamento de orçamento é decisão das GF14/GF15.
          try {
            const emit = this.featureSweep.emitFeatureEvent ?? emitFeatureEvent
            await emit({
              eventCode: 'feature_sync_conflict',
              funcionalidadeId: alert.funcionalidadeId,
              batchId,
              // GF14 (subtarefa 5, §8.1.2): projeto do batch flui explícito para a
              // primitiva — o happy path não depende do fallback por slug (que só
              // cobre resolução ausente, p.ex. envelopes de outras origens).
              projetoId: project.projetoId,
              baseSha: alert.baseSha,
              taskId: taskIdContext || undefined,
              databaseTaskId: outcome.status === 'created' || outcome.status === 'deduplicated' ? outcome.databaseTaskId : null,
              diagnostico: `${alert.branch}: ${alert.arquivos.length} arquivo(s) em conflito ao integrar base ${alert.baseSha} (feat antes do merge abortado: ${alert.featSha})`,
              metadata: {
                slug: alert.slug,
                featSha: alert.featSha,
                arquivos: alert.arquivos,
                branch: alert.branch,
                projectSlug: alert.projectSlug,
                contexto: 'gf8-post-deploy-sweep',
              },
              deps: { pool: pool as unknown as FeatureEventQueryable, ...(this.featureSweep.featureEventDeps ?? {}) },
            })
          } catch (error) {
            console.error(JSON.stringify({
              event: 'feature_event_emit_failed', batchId,
              funcionalidadeId: alert.funcionalidadeId,
              error: error instanceof Error ? error.message : String(error),
            }))
          }
        }),
      })
      console.log(JSON.stringify({
        event: 'feature_sync_sweep_completed', batchId, projectSlug: project.projectSlug,
        enabled: result.enabled, planned: result.planned,
        synced: result.synced.length, conflicts: result.conflicts.length, failures: result.failures.length,
        ...(result.enabled === false ? { skipped: result.skipped } : {}),
      }))
    } catch (error) {
      // Isolamento absoluto do deploy: a varredura falhou, o lote permanece confirmado.
      console.error(JSON.stringify({
        event: 'feature_sync_sweep_failed', batchId, projectSlug, taskIds,
        error: error instanceof Error ? error.message : String(error),
      }))
    }
  }

  private async afterGate(message: QueueMessage): Promise<void> {
    if (message.payload.phase !== 'pre_deploy') return
    await this.recordEvent(message.taskId, 'TEST_RUN_COMPLETED', {
      executionId: message.executionId, jobId: message.payload.jobId, testRunId: message.payload.testRunId, status: message.payload.status,
    })
    const testRunId = Number(message.payload.testRunId)
    if (!Number.isInteger(testRunId) || testRunId <= 0) throw new Error('TEST_RUN_COMPLETED pre_deploy sem testRunId')
    const result = await this.repository.continueAfterPreDeployGate(message.taskId, testRunId, message)
    const operationId = randomUUID()
    await this.log(operationId, 1, result.accepted ? 'completed' : 'failed', result.accepted ? 'succeeded' : 'failed', message, { actionCode: 'A30_ACCEPT_DEPLOY_REQUEST', primitiveCode: 'run_pre_deploy_gate', reasonCode: result.reason, result: { testRunId } })
    // A conclusão de um gate pre_deploy é o ponto em que o motor pode voltar a
    // ficar ocioso: dispatches pendentes cujo skip "motor ocupado" confirmou a
    // mensagem precisam de nova chance (o claim é atômico e o skip é idempotente).
    await this.repository.enqueuePendingDispatches()
    // task-p2-1272/2122: hold produzido na MESMA transação do gate (subtarefa 1,
    // `continueAfterPreDeployGate`) não passa pelo `recordHeldIntegration` — o
    // espelho canônico `TASK_INTEGRATION_HELD` é gravado aqui, pós-commit, para
    // a retenção ter rastro legível no chat da tarefa. Melhor-esforço: leitura
    // indisponível = silêncio (jamais derruba o gate).
    if (result.accepted && typeof this.repository.findHeldIntegrationForTask === 'function') {
      const heldGate = await this.repository.findHeldIntegrationForTask(message.taskId).catch(() => null)
      if (heldGate) {
        await this.recordEvent(message.taskId, 'TASK_INTEGRATION_HELD', {
          commit: heldGate.integracaoCommit,
          reason: 'integration_lock_held_by_batch_pre_deploy_gate',
          ...(heldGate.motivo ? { note: heldGate.motivo } : {}),
        })
      }
    }
    const jobId = Number(message.payload.jobId)
    if (!Number.isInteger(jobId) || jobId <= 0) return
    const batch = await this.repository.findPendingBatchByGateJob(jobId)
    if (!batch) {
      // Fase 1 da integração-imediata-na-base (motor.integration.onVerified):
      // gate do MEMBRO verde sem lote composto associado → integrar agora.
      await this.tryIntegrateOnVerified(message)
      return
    }
    try {
      if (message.payload.status !== 'passed') {
        // Falha do gate composto: tentar isolar somente os membros culpados e
        // re-compor o lote com os inocentes (incidente 2026-10-23: 1 membro com
        // migration quebrada/erro de build bloqueava o batch inteiro).
        const outcome = await this.handleComposedGateFailure(batch, testRunId, message)
        if (outcome.isolated) {
          await this.log(randomUUID(), 1, 'completed', 'succeeded', message, {
            actionCode: 'A30_ACCEPT_DEPLOY_REQUEST', primitiveCode: 'isolate_gate_failure_members',
            reasonCode: 'composed_gate_failure_isolated', result: { batchId: batch.batchId, testRunId },
          })
          if (batch.workspacePath) await this.removeComposedWorktree(batch.repoPath, batch.workspacePath)
          await this.repository.enqueuePendingDispatches()
          return
        }
        throw new Error(outcome.reason)
      }
      await this.startPreparedBatch(batch, message)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      const taskIds = await this.repository.completeBatch(batch.batchId, false, reason, message)
      if (taskIds.length > 0) await this.routeGovernedFailure(message, this.isPromotionFailure(reason) ? 'promotion_conflict' : 'deploy_pre_gate_failed', this.isPromotionFailure(reason) ? 'PROMOTION_CONFLICT' : 'DEPLOY_FAILED', reason)
      if (batch.workspacePath) await this.removeComposedWorktree(batch.repoPath, batch.workspacePath)
      throw error
    }
  }

  /**
   * Integração imediata na base ao verificar (fase 1 — ver IntegrateOnVerify.ts).
   * Chamada quando o gate `pre_deploy` da tarefa-membro passa sem lote composto
   * associado. Nunca lança: falha operacional adia para o lote legado; conflito
   * real de merge bloqueia com `integration_conflict` (missão do monitor corrige
   * a branch). Flag desligada → nenhum efeito colateral.
   */
  private async tryIntegrateOnVerified(message: QueueMessage): Promise<void> {
    try {
      const flagEnabled = await this.repository.isIntegrateOnVerifyEnabled()
      if (!shouldAttemptIntegration({
        flagEnabled, gateStatus: String(message.payload.status ?? ''), hasPendingBatch: false,
      })) return
      const raw = await this.repository.getEligibleTask(message.taskId).catch(() => null)
      if (!raw) return
      const context = await this.integrationContext(raw)
      const remote = context.projectLayout === 'standalone'
        ? String(context.gitRemote ?? '').trim()
        : 'origin'
      if (!remote) return
      const worktreePath = `${context.repoPath}/.motor-v3-integrate-${context.databaseTaskId}-${context.integrationCommit.slice(0, 12)}`
      // GF5: tarefa vinculada a uma funcionalidade tem o alvo em `feat/<slug>` sob
      // lease escopado (`project:<pslug>:integration:<slug>`). Sem vínculo, o bloco
      // abaixo permanece o fluxo histórico byte a byte. A condição é exclusivamente
      // o vínculo — não há flag de gate (D10: o vínculo é a autorização humana).
      const target = resolvePromotionTarget({
        funcionalidadeId: context.funcionalidadeId,
        projectSlug: context.projectSlug,
        funcionalidadeSlug: context.funcionalidadeSlug,
      })
      if (target) {
        await this.integrateOnFeatureTarget(message, context, remote, worktreePath, target)
        return
      }
      // Fila de integrações held (task-p2-1272/2117): quando o lock de
      // integração está tomado, a integração vira estado `held` (evento
      // TASK_INTEGRATION_HELD + log estruturado) e o verified NÃO falha — nada
      // é empurrado para a base. Task-p2-1278/2156 (item 3): sob lock
      // `urgente-*` a retenção vale INDEPENDENTE da flag — a lane urgente
      // escreve direto no diretório-base (git add -A) e um verified normal
      // integrando concorrentemente escreveria no mesmo merge-base.
      const holdReason = await this.integrationHoldReason()
      if (holdReason) {
        await this.recordHeldIntegration(message, context, holdReason)
        return
      }
      // Fechamento da lacuna do "lock natural do consumidor único": a
      // integração na base agora roda sob o lease de integração do projeto
      // (mesma chave usada pelo lote/provisão e pelo promote de feat),
      // serializando com o promote. `lease_indisponivel` cai no catch do
      // chamador (warn) — o lote legado continua responsável.
      const outcome = await this.repository.withIntegrationLease(
        integrationResourceKey({ projectLayout: context.projectLayout ?? null, repoPath: context.repoPath, projectSlug: context.projectSlug ?? null }),
        () => integrateCommitIntoBase({
          repoPath: context.repoPath,
          baseBranch: context.baseBranch,
          integrationCommit: context.integrationCommit,
          worktreePath,
          remote,
          syncBase: () => this.syncBaseBranchWithOrigin(context.repoPath, context.baseBranch),
        }),
      )
      if (outcome.ok) {
        await this.repository.markTaskIntegrated(context.databaseTaskId, outcome.baseCommit)
        await this.recordEvent(message.taskId, 'TASK_INTEGRATED_TO_BASE', {
          commit: outcome.baseCommit, alreadyContained: outcome.alreadyContained, baseBranch: context.baseBranch,
        })
        console.log(JSON.stringify({
          event: 'integrate_on_verified_succeeded', taskId: message.taskId,
          commit: outcome.baseCommit, alreadyContained: outcome.alreadyContained,
        }))
        return
      }
      if (outcome.isMergeConflict) {
        await this.recordEvent(message.taskId, 'TASK_INTEGRATION_CONFLICT', {
          conflicts: outcome.conflicts, baseCommit: outcome.baseCommit, mergeBaseCommit: outcome.mergeBaseCommit,
        })
        await this.routeGovernedFailure(message, 'integration_conflict', 'DEPLOY_FAILED', outcome.error)
        return
      }
      console.warn(JSON.stringify({ event: 'integrate_on_verified_deferred', taskId: message.taskId, error: outcome.error }))
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'integrate_on_verified_error', taskId: message.taskId,
        error: error instanceof Error ? error.message : String(error),
      }))
    }
  }

  /**
   * Fila de integrações held ativa (task-p2-1272/2119): mesma leitura
   * fail-safe do repositório — flag ausente/desligada/erro de método ou de
   * consulta = `false` (fluxo legado de espera, comportamento byte a byte).
   */
  private async integrationQueueActive(): Promise<boolean> {
    try {
      return await this.repository.isIntegrationQueueEnabled()
    } catch {
      return false
    }
  }

  /**
   * Fila de integrações held (task-p2-1272/2117 + task-p2-1278/2156): motivo
   * da retenção da integração na base no verified, ou `null` para integrar:
   * - `'urgente'` — o motor_deploy_lock está segurado pela lane urgente
   *   (dono `urgente-<taskId>`). A checagem do dono PRECEDE o early-return da
   *   flag `motor.deploy.drain.integrationQueue` porque a lane urgente roda
   *   exatamente no estado live da flag desligada (integrationQueue=0): com o
   *   check atrás da flag, verified normais integrariam na base durante o
   *   `git add -A` da urgente.
   * - `'batch'` — flag ativa E lock tomado por lote (janela crítica do
   *   snapshot/promote, task-p2-1272/2120).
   * Flag ausente/desligada (sem lock urgente) ou erro de leitura → `null`
   * (falha segura: o fluxo legado permanece byte a byte, sem regressão).
   */
  private async integrationHoldReason(): Promise<'urgente' | 'batch' | null> {
    try {
      const owner = typeof this.repository.getDeployLockOwner === 'function'
        ? await this.repository.getDeployLockOwner()
        : null
      if (owner && owner.startsWith('urgente-')) return 'urgente'
      if (!await this.repository.isIntegrationQueueEnabled()) return null
      if (await this.repository.isDeployLocked()) return 'batch'
      // task-p2-1272/2120: a janela de integração (compose→finalize) é mais
      // ampla que o lock de deploy (liberado no passo 4, logo após o
      // remote.start) — enquanto o lote detém leases `deploy-batch:*`, o
      // verified vira `held`. Erro/método ausente = decisão legada (lock).
      return await this.repository.isBatchIntegrationWindowActive() ? 'batch' : null
    } catch {
      return null
    }
  }

  /** Wrapper booleano histórico do motivo de retenção (mesma falha segura). */
  private async integrationHeldByBatch(): Promise<boolean> {
    return (await this.integrationHoldReason()) !== null
  }

  /**
   * Repositório com a superfície da janela crítica (task-p2-1272/2120).
   * Mocks/repositórios legados sem os métodos = `null` (janela desligada sem
   * erro — mesmo padrão dos resolvedores opcionais de GF11/subtarefa 3).
   */
  private batchWindowRepository(): (DeployRepository & BatchWindowRepositoryMethods) | null {
    const repo = this.repository as DeployRepository & Partial<BatchWindowRepositoryMethods>
    if (typeof repo.tryAcquireLeaseOnce !== 'function'
      || typeof repo.releaseBatchLeases !== 'function'
      || typeof repo.batchIntegrationLeaseKeys !== 'function'
      || typeof repo.inspectLease !== 'function') return null
    return repo as DeployRepository & BatchWindowRepositoryMethods
  }

  /**
   * Alerta persistente (R7) de lease stale da janela, com damping — console
   * JSON sempre; sender opcional (chat/operador) no máximo a cada
   * BATCH_WINDOW_ALERT_DAMPING_MS. Nunca lança.
   */
  private alertStaleWindowLease(key: string, holderId: string, why: string): void {
    console.warn(JSON.stringify({ event: 'batch_window_stale_lock', key, holderId, why }))
    const now = Date.now()
    if (now - this.windowStaleAlertAt < BATCH_WINDOW_ALERT_DAMPING_MS) return
    this.windowStaleAlertAt = now
    if (!this.windowAlert) return
    void Promise.resolve(this.windowAlert.send(
      `⚠️ Motor: lease obsoleto na janela de deploy (${why}) — chave \`${key}\`, dono \`${holderId}\`. Takeover com fallback legado aplicado; inspecionar \`motor_queue_leadership\`/\`deploy_batches\`.`,
    )).catch(() => undefined)
  }

  /**
   * Adquire uma chave da janela com espera limitada + takeover stale (R7):
   * 1. o upsert do lease assume linha expirada ou do próprio holder;
   * 2. ocupado: se o holder é outro batch e sua linha em `deploy_batches`
   *    NÃO está viva (pendente/execute) ou sumiu ⇒ alerta persistente +
   *    expiração forçada + `staleFallback` (força a espera legado no passo 2);
   * 3. persistindo o bloqueio até o prazo, `acquired:false` (portão duro ⇒
   *    o lote é adiado; aquisição soft ⇒ só registra).
   */
  private async acquireWindowLease(
    repo: DeployRepository & BatchWindowRepositoryMethods,
    key: string,
    holder: string,
    waitMs: number,
  ): Promise<{ acquired: boolean; staleFallback: boolean; infraUnavailable: boolean }> {
    const deadline = Date.now() + Math.max(0, waitMs)
    let staleFallback = false
    // Detecção de infraestrutura inoperante (R4): num MySQL real, o upsert do
    // lease SEMPRE deixa uma linha viva do holder após tentativa — adquirir
    // falhando com linha ausente/expirada duas vezes seguidas significa que a
    // tabela não persiste semântica de lease (pool fake de testes legados,
    // tabela ausente, route genérico). Nesse caso a janela NÃO pode proteger
    // nada: adiar o batch eternamente seria PIOR que o fluxo legado.
    let deadRowStreak = 0
    for (;;) {
      if (await repo.tryAcquireLeaseOnce(key, holder, this.batchWindowTtlMs)) {
        return { acquired: true, staleFallback, infraUnavailable: false }
      }
      const info = await repo.inspectLease(key)
      if (info && info.live && info.holderId !== holder && isDeployBatchLeaseHolder(info.holderId)) {
        const ownerStatus = await repo.batchWindowOwnerStatus(batchIdFromLeaseHolder(info.holderId))
        if (ownerStatus !== 'pending' && ownerStatus !== 'running') {
          this.alertStaleWindowLease(key, info.holderId, ownerStatus === null ? 'batch-ausente' : `batch-${ownerStatus}`)
          await repo.forceExpireDeadBatchLease(key, info.holderId).catch(() => undefined)
          staleFallback = true
          deadRowStreak = 0
          continue
        }
      }
      if (!info || !info.live) {
        // Re- confirma imediatamente (sem sleep): num MySQL real a única forma
        // de a linha seguir ausente/expirada após o nosso upsert é infra de
        // lease inoperante — corrida de release resolve na própria retomada.
        if (++deadRowStreak >= 2) return { acquired: false, staleFallback, infraUnavailable: true }
        continue
      }
      if (Date.now() >= deadline) return { acquired: false, staleFallback, infraUnavailable: false }
      await new Promise(resolve => setTimeout(resolve, BATCH_WINDOW_LEASE_RETRY_MS))
    }
  }

  /**
   * Aquisição best-effort no compose (sem espera, sem adiamento): o snapshot
   * não escreve na base, então um lease ocupado aqui apenas atrasa a abertura
   * da janela — o portão duro de `openCriticalIntegrationWindow` re-adquire
   * antes de qualquer escrita.
   */
  private async acquireBatchIntegrationLeasesSoft(batch: DeployBatch): Promise<void> {
    const repo = this.batchWindowRepository()
    if (!repo) return
    const holder = deployBatchLeaseHolderId(batch.batchId)
    const keys = await repo.batchIntegrationLeaseKeys(batch.batchId).catch(() => null)
    if (keys === null) return
    for (const key of keys) {
      try {
        const outcome = await this.acquireWindowLease(repo, key, holder, 0)
        if (!outcome.acquired) {
          console.warn(JSON.stringify({
            event: 'batch_integration_lease_busy_at_compose', batchId: batch.batchId, key,
            note: 'compose não escreve na base; portão duro re-adquire antes do promote',
          }))
        }
      } catch (error) {
        console.warn(JSON.stringify({
          event: 'batch_window_soft_acquire_failed', batchId: batch.batchId, key,
          error: error instanceof Error ? error.message : String(error),
        }))
      }
    }
  }

  /**
   * Portão duro pré-escrita na base: adquire TODAS as chaves de integração dos
   * membros + o lease global de swap (`global:deploy-swap`, única janela que
   * pausa claims novos — subtarefa 5). Insucesso ⇒ defer com requeue/backoff
   * (`deferBatchForDrain` libera o que já foi adquirido na mesma transação) —
   * nunca promove base parcial.
   */
  private async openCriticalIntegrationWindow(
    batch: DeployBatch,
    message: QueueMessage,
    operationId: string,
  ): Promise<{ status: 'ok' | 'deferred' | 'skipped'; staleFallback: boolean }> {
    const repo = this.batchWindowRepository()
    if (!repo) return { status: 'skipped', staleFallback: false }
    const holder = deployBatchLeaseHolderId(batch.batchId)
    const keys = await repo.batchIntegrationLeaseKeys(batch.batchId).catch(() => [] as string[])
    let staleFallback = false
    const deadline = Date.now() + Math.max(0, this.batchWindowAcquireWaitMs)
    for (const key of [...keys, DEPLOY_SWAP_LEASE_KEY]) {
      const outcome = await this.acquireWindowLease(repo, key, holder, Math.max(0, deadline - Date.now())).catch(error => {
        console.warn(JSON.stringify({
          event: 'batch_window_acquire_error', batchId: batch.batchId, key,
          error: error instanceof Error ? error.message : String(error),
        }))
        return null
      })
      if (outcome === null) {
        // erro de infraestrutura de lease = janela inoperante (R4): segue legado
        // com o que já foi adquirido (os chokepoints terminais liberam no fim).
        return { status: 'skipped', staleFallback }
      }
      if (!outcome.acquired) {
        if (outcome.infraUnavailable) {
          console.warn(JSON.stringify({
            event: 'batch_window_infra_unavailable', batchId: batch.batchId, key,
            note: 'lease não persistiu linha viva — fallback ao fluxo sem janela (R4); motor_deploy_lock segue garantindo exclusão mutua de lotes',
          }))
          return { status: 'skipped', staleFallback }
        }
        const reason = 'integration_window_busy'
        await this.repository.deferBatchForDrain(batch.batchId, reason).catch(deferError => console.warn(JSON.stringify({
          event: 'batch_window_defer_failed', batchId: batch.batchId,
          error: deferError instanceof Error ? deferError.message : String(deferError),
        })))
        if (batch.workspacePath) await this.removeComposedWorktree(batch.repoPath, batch.workspacePath).catch(() => undefined)
        await this.repository.requeueForDeployRetry(message, reason).catch(() => undefined)
        // task-p2-1272/2122: o chat da tarefa registra o motivo do adiamento
        // (nome canônico DEPLOY_DRAIN_MODE; irmão de TASK_INTEGRATION_HELD).
        await this.recordEvent(message.taskId, DEPLOY_DRAIN_MODE_EVENT, {
          mode: 'swap-window', action: 'batch_deferred', reasonCode: reason,
          leaseKey: key, batchId: batch.batchId,
          note: 'lease de integração/swap ocupado por outro lote; requests voltam a pending com retry/backoff',
        })
        await this.log(operationId, 2, 'deploy_wait_completed', 'skipped', message, {
          batchId: batch.batchId, reasonCode: reason, result: { key, note: 'janela crítica: lease de integração/swap ocupado; lote adiado com retry/backoff' },
        }).catch(() => undefined)
        return { status: 'deferred', staleFallback: false }
      }
      staleFallback = staleFallback || outcome.staleFallback
    }
    return { status: 'ok', staleFallback }
  }

  /**
   * Renova o TTL de todos os leases vivos do holder-batch (integração + swap).
   * 0 linhas = janela perdida (TTL expirou ou foi tomada): alerta, NUNCA
   * aborta um deploy em curso — a liberação terminal segue idempotente.
   */
  private async renewBatchWindowLeases(batchId: string): Promise<void> {
    // Flag desligada/ilegível = zero queries novas (fluxo legado byte a byte).
    if (!await this.integrationQueueActive()) return
    const repo = this.repository as DeployRepository & Partial<Pick<DeployRepository, 'renewBatchLeases'>>
    if (typeof repo.renewBatchLeases !== 'function') return
    try {
      const renewed = await repo.renewBatchLeases(deployBatchLeaseHolderId(batchId), this.batchWindowTtlMs)
      if (renewed === 0) {
        console.warn(JSON.stringify({
          event: 'batch_window_lease_lost_on_renew', batchId,
          note: 'TTL expirado ou takeover; liberação terminal permanece idempotente',
        }))
        this.alertStaleWindowLease(`janela do batch ${batchId}`, deployBatchLeaseHolderId(batchId), 'lease-perdido-na-renovacao')
      }
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'batch_window_renew_failed', batchId,
        error: error instanceof Error ? error.message : String(error),
      }))
    }
  }

  /**
   * Persiste (idempotentemente, via UNIQUE tarefa_id + INSERT IGNORE) o item
   * `held` e registra o evento de chat `TASK_INTEGRATION_HELD`. Nunca lança:
   * o verified NÃO falha por indisponibilidade da fila, e nada é empurrado
   * para a base — o reconciler (outra subtarefa) reaplica na janela livre.
   */
  private async recordHeldIntegration(
    message: QueueMessage,
    context: DeployTaskContext,
    reason: 'urgente' | 'batch' = 'batch',
  ): Promise<void> {
    try {
      await this.repository.holdIntegrationForTask({
        tarefaId: context.databaseTaskId,
        subtarefaId: this.subtaskId(message),
        integracaoCommit: context.integrationCommit,
        branchAlvo: context.baseBranch,
        baseCommitEsperada: context.integrationCommit,
        motivo: reason === 'urgente'
          ? `lock de deploy tomado pela lane urgente no verified (tarefa ${message.taskId})`
          : `lock de integração tomado por batch no verified (tarefa ${message.taskId})`,
      })
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'integration_hold_persist_failed', taskId: message.taskId,
        error: error instanceof Error ? error.message : String(error),
      }))
    }
    await this.recordEvent(message.taskId, 'TASK_INTEGRATION_HELD', {
      commit: context.integrationCommit, baseBranch: context.baseBranch,
      reason: reason === 'urgente' ? 'integration_lock_held_by_urgent' : 'integration_lock_held_by_batch',
    })
    console.log(JSON.stringify({
      event: 'integrate_on_verified_held', taskId: message.taskId,
      commit: context.integrationCommit, baseBranch: context.baseBranch, hold: reason,
    }))
  }

  /**
   * GF5 (subtarefa 3) — integração com alvo na funcionalidade: sob o lease
   * escopado `project:<pslug>:integration:<slug>`, garante `feat/<slug>`
   * (GF4: criada a partir da `base_branch` da entidade se ausente; jamais
   * resetada quando já existe) e mergeia o commit de integração no alvo.
   * A base não é tocada — ela só recebe o bloco no deploy autorizado (§3).
   *
   * Sucesso: `markTaskIntegrated` com o SHA resultante do ALVO + evento
   * `TASK_INTEGRATED_TO_BASE` com `targetBranch`/`funcionalidadeId` (legível
   * pelo Mapa de agentes). Conflito: mesmo roteamento `integration_conflict`
   * /`DEPLOY_FAILED` do fluxo atual, agora com os dados do alvo. Falhas
   * operacionais (inclusive `lease_indisponivel`) nunca lançam para o
   * chamador: caem no warn/catch de `tryIntegrateOnVerified` e o lote legado
   * continua responsável.
   */
  private async integrateOnFeatureTarget(
    message: QueueMessage,
    context: DeployTaskContext,
    remote: string,
    worktreePath: string,
    target: PromotionTarget,
  ): Promise<void> {
    await this.repository.withIntegrationLease(target.leaseKey, async () => {
      // (a) branch da funcionalidade sob o lease — idempotente por construção.
      await ensureFeatureBranch({
        repoPath: context.repoPath,
        repoPathHost: context.repoPathHost ?? null,
        projectLayout: context.projectLayout ?? null,
        baseBranch: String(context.funcionalidadeBaseBranch ?? '').trim() || context.baseBranch,
        slug: String(context.funcionalidadeSlug ?? ''),
      })
      // (b) merge --no-ff do commit de integração no alvo `feat/<slug>`.
      const outcome = await integrateCommitIntoBase({
        repoPath: context.repoPath,
        baseBranch: context.baseBranch,
        targetBranch: target.targetBranch,
        integrationCommit: context.integrationCommit,
        worktreePath,
        remote,
        // Adianta o alvo local ao origin antes do merge (mesmo padrão do sync
        // do fluxo legado; melhor esforço — branch ainda sem origin é no-op).
        syncBase: () => this.syncBaseBranchWithOrigin(context.repoPath, target.targetBranch),
      })
      if (outcome.ok) {
        await this.repository.markTaskIntegrated(context.databaseTaskId, outcome.targetCommit)
        await this.recordEvent(message.taskId, 'TASK_INTEGRATED_TO_BASE', {
          commit: outcome.targetCommit, alreadyContained: outcome.alreadyContained,
          baseBranch: context.baseBranch, targetBranch: target.targetBranch, funcionalidadeId: target.funcionalidadeId,
        })
        console.log(JSON.stringify({
          event: 'integrate_on_verified_succeeded', taskId: message.taskId,
          commit: outcome.targetCommit, alreadyContained: outcome.alreadyContained, targetBranch: target.targetBranch,
        }))
        return
      }
      if (outcome.isMergeConflict) {
        await this.recordEvent(message.taskId, 'TASK_INTEGRATION_CONFLICT', {
          conflicts: outcome.conflicts, baseCommit: outcome.baseCommit, mergeBaseCommit: outcome.mergeBaseCommit,
          targetBranch: target.targetBranch, funcionalidadeId: target.funcionalidadeId,
        })
        await this.routeGovernedFailure(message, 'integration_conflict', 'DEPLOY_FAILED', outcome.error)
        return
      }
      console.warn(JSON.stringify({
        event: 'integrate_on_verified_deferred', taskId: message.taskId,
        targetBranch: target.targetBranch, error: outcome.error,
      }))
    })
  }

  /**
   * Falha do gate pre_deploy do commit composto:
   * 1. enriquece o motivo com a evidência real do banco (exit code + cauda do
   *    stdout/stderr — a mensagem TEST_RUN_COMPLETED viaja sem esses campos);
   * 2. tenta atribuir a falha a membros específicos cruzando caminhos de
   *    evidência com os arquivos alterados por membro; se houver culpados E
   *    inocentes inequívocos, isola os culpados e devolve os inocentes à fila.
   * Regra conservadora: qualquer ambiguidade → comportamento histórico
   * (bloquear o batch inteiro), apenas com diagnóstico melhor.
   *
   * GF12 (§8.2): exceção para lote VINCULADO a funcionalidade — o bloco não se
   * divide. A atribuição/isolamento por cherry-pick é só de lote avulso; em lote
   * de bloco o gate vermelho é falha definitiva do bloco inteiro.
   */
  private async handleComposedGateFailure(batch: DeployBatch, testRunId: number, message: QueueMessage): Promise<{ isolated: boolean; reason: string }> {
    const baseReason = 'Gate pre_deploy do commit composto falhou'
    const evidence = await this.repository.loadGateFailureEvidence(testRunId).catch(() => null)
    let reason = baseReason
    if (evidence) {
      const tail = (text: string): string => text.trim().slice(-400)
      const details: string[] = []
      if (evidence.exitCode != null) details.push(`exit=${evidence.exitCode}`)
      const outputTail = tail(evidence.stderr) || tail(evidence.stdout)
      if (outputTail) details.push(outputTail.replace(/\s+/g, ' '))
      if (details.length > 0) reason = `${baseReason} (${details.join(' | ')})`
    }
    // GF12 (subtarefa 4, §8.2): bloco não se divide — ANTES de qualquer
    // atribuição/isolamento, lote com funcionalidadeId devolve falha não isolada
    // com a evidência carregada no reason. O throw subsequente do chamador cai em
    // completeBatch(false) e `classificarFalhaDeployBloco` mapeia o marcador
    // 'Gate pre_deploy do commit composto' para a classe 'codigo' (revoga
    // deploy_autorizado + bloqueio da funcionalidade; tarefas permanecem completed).
    if (batch.funcionalidadeId != null) return { isolated: false, reason }
    if (!evidence) return { isolated: false, reason }
    const members = await this.repository.batchMembers(batch.batchId).catch(() => [])
    // Membro único: bloquear a tarefa é exatamente o comportamento desejado.
    if (members.length < 2) return { isolated: false, reason }
    const evidencePaths = [...new Set([
      ...evidence.sourceFiles,
      ...extractFailurePaths({
        stdout: evidence.stdout,
        stderr: evidence.stderr,
        buildCommand: evidence.buildCommand,
        testCommand: evidence.testCommand,
      }),
    ])]
    if (evidencePaths.length === 0) return { isolated: false, reason }
    // Arquivos alterados por membro (diff merge-base..commit do membro).
    const workdir = batch.workspacePath && existsSync(batch.workspacePath)
      ? batch.workspacePath
      : mapHostRepoPathToContainer(batch.repoPath)
    if (!workdir) return { isolated: false, reason }
    const memberFiles = new Map<number, string[]>()
    try {
      for (const member of members) {
        if (!/^[a-f0-9]{7,64}$/i.test(member.requestedCommit)) return { isolated: false, reason }
        const { stdout: mergeBase } = await execFileAsync('git', ['merge-base', 'HEAD', member.requestedCommit], { cwd: workdir, encoding: 'utf8' })
        const { stdout: files } = await execFileAsync('git', ['diff', '--name-only', `${mergeBase.trim()}..${member.requestedCommit}`], { cwd: workdir, encoding: 'utf8' })
        memberFiles.set(member.databaseTaskId, files.split('\n').map(file => file.trim()).filter(Boolean))
      }
    } catch {
      // Sem arquivos por membro não há atribuição segura: mantém o bloqueio total.
      return { isolated: false, reason }
    }
    const attribution = attributeGateFailure(memberFiles, evidencePaths)
    if (!attribution) return { isolated: false, reason }
    const culprits = members
      .filter(member => attribution.culprits.includes(member.databaseTaskId))
      .map(member => ({ databaseTaskId: member.databaseTaskId, taskId: member.taskId }))
    if (culprits.length === 0) return { isolated: false, reason }
    const result = await this.repository.isolateGateFailureMembers({
      batchId: batch.batchId,
      culprits,
      reason,
      excerpt: reason.slice(0, 500),
      evidence: attribution.matches,
      source: message,
    })
    console.log(JSON.stringify({
      event: 'composed_gate_failure_isolated_members',
      batchId: batch.batchId,
      testRunId,
      culprits: culprits.map(culprit => culprit.taskId),
      isolated: result.isolated,
      recomposed: result.recomposed,
      evidencePaths,
      matches: attribution.matches,
    }))
    return { isolated: true, reason }
  }

  /**
   * Orquestra deploy atômico: acquireLock → waitForIdle → deploy → releaseLock → resumeTasks.
   * Garante que o motor pare de aceitar novas tarefas antes do deploy, aguarde as execuções
   * ativas terminarem (ou pause forçadamente após timeout), execute o deploy, e só depois
   * libere o lock e retome as tarefas adiadas.
   */
  private async startPreparedBatch(batch: import('./DeployRepository.js').DeployBatch, message: QueueMessage): Promise<void> {
    if (!batch.workspacePath) throw new Error(`Lote ${batch.batchId} sem worktree composto`)
    const operationId = randomUUID()

    // 1. Adquire lock de deploy (impede novas análises/tarefas durante o deploy)
    // A chave operacional é o repositório, não o slug/projeto da Biblioteca.
    // Isso impede que uma promoção standalone seja serializada ou confundida
    // com o monorepo apenas por compartilhar o mesmo projeto lógico.
    const lockReason = batch.projectLayout === 'standalone'
      ? `repo:${batch.repoPath}`
      : `Deploy batch ${batch.batchId}`
    const acquired = await this.repository.acquireDeployLock(batch.batchId, lockReason)
    if (!acquired) {
      // R4 (posdeploy-lease-morte-heartbeat-1/2419): a recusa precisa apontar
      // o DONO REAL da trava (locked_by lido da linha), não só o batchId do
      // reclamante — sem isso o log mostra "por outro batch (batchId=eu-mesmo)"
      // e a triagem perde ~1h20 caçando o Fantasma do swap (task 1363, 26/12).
      // Leitura defensiva: fake/legado sem o método ⇒ 'desconhecido'.
      const lockOwner = await this.repository.getDeployLockOwner?.()
        .catch(() => null) ?? null
      const ownerLabel = lockOwner && lockOwner !== batch.batchId
        ? lockOwner
        : (lockOwner ? `${lockOwner} (reclamante re-incidiu sobre a propria trava)` : 'desconhecido')
      // Porta nova de adiamento (task-p2-1403, bloqueios 5447/5448/5449, hardening
      // 30/12): o dono é a lane urgente e ela está VIVA (subtarefa running com
      // heartbeat fresco)? Então isto é espera legítima, não falha — a conclusão
      // da própria urgente depende de um batch deste motor, e o retry por throw
      // queimava gate (~95s) + tentativa + bloqueio a cada ciclo (3× em 15min,
      // com o request morrendo em 'failed' e pedindo external-resolution humana).
      // Adiamento canônico = mesmo caminho do pipeline_not_drained:
      // deferBatchForDrain (requests→pending, lote fecha como adiamento, sem
      // bloqueio) + requeueForDeployRetry (backoff 30s·2^n, nível do dispatch)
      // + diagnóstico DEPLOY_DRAIN_MODE_EVENT. Repositórios/mocks sem o método
      // ou falha de leitura = fluxo legado byte a byte (throw abaixo).
      const urgentGate = (this.repository as DeployRepository & {
        urgentLockActive?: () => Promise<{ live: boolean; owner: string | null }>
      }).urgentLockActive
      if (typeof urgentGate === 'function') {
        const urgency = await urgentGate.call(this.repository).catch(() => null)
        if (urgency?.live) {
          const reason = `urgente_lock_hold: ${urgency.owner ?? 'desconhecido'}`
          await this.repository.deferBatchForDrain(batch.batchId, reason)
          if (batch.workspacePath) {
            await this.removeComposedWorktree(batch.repoPath, batch.workspacePath).catch(() => undefined)
          }
          await this.repository.requeueForDeployRetry(message, 'urgente_lock_hold')
          await this.recordEvent(message.taskId, DEPLOY_DRAIN_MODE_EVENT, {
            mode: 'urgent-lock-guard', action: 'batch_deferred', reasonCode: 'urgente_lock_hold',
            batchId: batch.batchId, lockOwner: urgency.owner,
          })
          console.log(JSON.stringify({
            event: 'deploy_batch_deferred_urgent_lock', batchId: batch.batchId,
            lockOwner: urgency.owner, taskId: message.taskId,
          }))
          await this.log(operationId, 2, 'deploy_wait_completed', 'skipped', message, {
            batchId: batch.batchId, reasonCode: 'urgente_lock_hold', result: { lockOwner: urgency.owner },
          })
          return
        }
      }
      // D4a (E53, padrão exact/code da 0075): lock ocupado ganha trilha de
      // catálogo. Trilha pura — o throw abaixo continua sendo o mecanismo de
      // retry do legado (reação occ-1 A06_RETRY não tem efeito físico aqui).
      await this.routeGovernedFailure(message, 'deploy_lock_busy', 'deploy_lock_busy',
        `Lock de deploy ja adquirido por outro batch (batchId=${batch.batchId}; dono real do lock=${ownerLabel})`)
      throw new Error(`Lock de deploy já adquirido por outro batch (batchId=${batch.batchId}; dono real do lock=${ownerLabel})`)
    }

    try {
      // O log pós-aquisição fica DENTRO do try: se ele (ou qualquer passo)
      // falhar, o catch libera o lock. Antes, uma falha aqui vazava o lock
      // permanentemente (incidente task-p2-898: 'Data truncated for column
      // phase' travou motor_deploy_lock e todos os deploys seguintes).
      await this.log(operationId, 1, 'deploy_lock_acquired', 'succeeded', message, { batchId: batch.batchId })

      // Fast-path da urgência (task-p2-1278/2157, item 4): lote com membro
      // urgente não espera drenagem nem janela de execuções em voo. O que NÃO é
      // dispensado: o lock acabado de adquirir, a re-checagem da janela de
      // batch (1.7) e o gate pre_deploy (build+tsc) — exclusão mútua intacta.
      const urgentBatch = await this.batchHasUrgentMemberGuard(batch)

      // 1.5. Re-checagem de drenagem SOB O LOCK (Alexandre 2026-11-20): o lock já
      // parou o pump; se trabalho novo aguardando surgiu entre o claim e aqui
      // (corrida da composição), adia o lote em vez de deployar com pipeline sujo.
      // Adiamento = requests de volta a pending + retry do dispatch com backoff
      // (requeueForDeployRetry 30s·2^n, teto 30min — sem tempestade).
      // Task-p2-1272/2119: o MESMO predicado do claim (pipelineDrainBlockers
      // resolve a fila de integrações held internamente) — com a flag ativa,
      // apenas os gates de monitor (correção em voo / missão ativa) adiam
      // o lote; trabalho acionável e DEV em voo não são bloqueio no modo
      // snapshot.
      // Task-p2-1278/2157 (item 4): lote urgente dispensa a re-checagem — o
      // portão já foi liberado no claim pelo fast-path, e adiar aqui
      // recriaria exatamente a espera de ~100min observada com a 1277.
      const drainBlockers = urgentBatch ? [] : await this.repository.pipelineDrainBlockers()
      if (drainBlockers.length > 0) {
        const reason = `pipeline_not_drained: ${drainBlockers.join(',')}`
        await this.repository.deferBatchForDrain(batch.batchId, reason)
        if (batch.workspacePath) {
          await this.removeComposedWorktree(batch.repoPath, batch.workspacePath).catch(() => undefined)
        }
        await this.repository.requeueForDeployRetry(message, 'pipeline_not_drained')
        // task-p2-1272/2122: motivo legível no chat da tarefa — o modo informa
        // qual portão produziu o defer (fila de integração: só gates de monitor;
        // legado: drenagem completa do pipeline).
        await this.recordEvent(message.taskId, DEPLOY_DRAIN_MODE_EVENT, {
          mode: (await this.integrationQueueActive()) ? 'integration-queue' : 'legacy-drain',
          action: 'batch_deferred', reasonCode: 'pipeline_not_drained',
          batchId: batch.batchId, blockers: drainBlockers,
        })
        await this.log(operationId, 2, 'deploy_wait_completed', 'skipped', message, {
          batchId: batch.batchId, reasonCode: 'pipeline_not_drained', result: { blockers: drainBlockers },
        })
        return
      }

      // 1.7 Janela crítica do batch (task-p2-1272/2120): o lote assume o lease
      // de integração de todos os membros e o lease global de swap ANTES de
      // qualquer escrita na base. Portão duro: holder vivo legítimo de outro
      // lote ⇒ adia o batch (deferBatchForDrain libera o que foi adquirido +
      // requests voltam a pending com retry/backoff) — nunca promove base
      // parcial. Holder morto/TTL expirado ⇒ alerta persistente (R7) + takeover
      // + fallback legado de espera no passo 2.
      const queueActive = await this.integrationQueueActive()
      const window = queueActive
        ? await this.openCriticalIntegrationWindow(batch, message, operationId)
        : { status: 'inactive' as const, staleFallback: false }
      if (window.status === 'deferred') return

      // 2. Aguarda execuções ativas terminarem (timeout: 10 min) — SOMENTE no
      // fluxo legado. Dreno com fila de integração (task-p2-1272/2119): com a
      // flag ativa, execuções DEV em voo NÃO aguardam o batch — o lote usa o
      // snapshot atual da base (verifieds da janela viram `held`, subtarefa 1,
      // e o reconciler os aplica sobre a base nova, subtarefa 2); a janela
      // curta de promote/swap corre sob o lock de deploy já adquirido acima
      // (subtarefa 4); um worker cortado pelo restart retoma a sessão pelos
      // reconcilers existentes (ActiveExecutionSweeper,
      // AnalysisSessionRecoveryReconciler) sem perda de entrega.
      // Task-p2-1278/2157 (item 4): lote urgente também não aguarda a janela
      // de 10min do fluxo legado — mesmo fundamento do modo snapshot (o lote é
      // o snapshot atual da base; o swap corre sob o lock).
      // Flag desligada/ilegível = espera legado byte a byte (fallback seguro).
      if (urgentBatch) {
        await this.log(operationId, 2, 'deploy_wait_completed', 'skipped', message, {
          batchId: batch.batchId,
          reasonCode: 'urgent_fast_path',
          result: { note: 'urgente no lote: drenagem, gates de monitor e janela de execuções em voo dispensados; lock de deploy e janela de batch preservados' },
        })
      } else if (queueActive && !window.staleFallback) {
        await this.log(operationId, 2, 'deploy_wait_completed', 'skipped', message, {
          batchId: batch.batchId,
          reasonCode: 'integration_queue_snapshot',
          result: { note: 'execuções DEV em voo não aguardam o snapshot; swap protegido pelo lock de integração; workers cortados retomam por sweeper/reconciler' },
        })
      } else {
        const waitTimeoutMs = 600_000 // 10 minutos
        const waitResult = await this.repository.waitForActiveExecutionsToComplete(waitTimeoutMs)
        await this.log(operationId, 2, 'deploy_wait_completed', 'succeeded', message, {
          batchId: batch.batchId,
          completed: waitResult.completed,
          forced: waitResult.forced,
          ...(window.staleFallback ? { reasonCode: 'batch_window_stale_fallback_legado' } : {}),
        })
        if (!waitResult.completed && waitResult.forced) {
          // Timeout expirou — registra evento de pausa forçada mas continua o deploy
          await this.log(operationId, 3, 'forced_pause_for_deploy', 'succeeded', message, {
            batchId: batch.batchId,
            timeoutMs: waitTimeoutMs,
          })
        }
      }

      // 3. Promove a branch correta do repositório correto. Para standalone o
      // remote cadastrado é obrigatório: nunca redirecionar para origin da
      // Biblioteca Global por conveniência.
      const configuredDeployKind = batch.deployKind ?? 'blue-green-api'
      if (batch.projectLayout === 'standalone' && configuredDeployKind === 'blue-green-api') {
        throw new Error('Projeto standalone não pode acionar o deploy blue-green global; configure deploy_kind=script, container-rebuild ou manual')
      }
      const deployKind = configuredDeployKind
      if (deployKind !== 'manual') await this.remote.assertReady()
      // GF11 (subtarefa 4): lote de bloco (vínculo de funcionalidade + flag ligada
      // — mesmo predicado do dispatch em `resolveBlockComposeSlug`) promove o merge
      // ÚNICO M já composto e validado pelo gate do conjunto, SEM segundo merge.
      // Sem vínculo, flag desligada ou repositório sem o resolvedor (mocks
      // legados), o `promote` abaixo corre byte a byte como hoje.
      const blockPromoteSlug = await this.resolveBlockComposeSlug(batch)
      if (blockPromoteSlug !== null) {
        const promoted = await this.promoteBlockMerge(batch, message, operationId)
        // `false` = base avançou desde o compose: o lote foi adiado
        // (requests → pending, dispatch reagendado com backoff, lock liberado e
        // worktree removido dentro de `promoteBlockMerge`) — encerra sem deploy.
        if (!promoted) return
      } else {
        try {
          await this.promote(batch.repoPath, batch.baseBranch, batch.expectedCommit, {
            projectLayout: batch.projectLayout,
            gitRemote: batch.gitRemote,
          })
          const mergeCommitSha = await this.promotedBaseCommit(batch.repoPath, batch.baseBranch)
          if (/^[a-f0-9]{7,64}$/i.test(mergeCommitSha)
            && typeof (this.repository as DeployRepository & { recordBatchMergeCommit?: unknown }).recordBatchMergeCommit === 'function') {
            await this.repository.recordBatchMergeCommit(batch.batchId, mergeCommitSha)
          }
        } catch (error) {
          // Verificar se é um conflito de merge estruturado
          const conflictError = error as Error & { isMergeConflict?: boolean; conflictData?: any }
          if (conflictError.isMergeConflict && conflictError.conflictData) {
            // Bloquear tarefas do lote com diagnóstico completo de conflito
            await this.repository.blockBatchForMergeConflict(batch.batchId, conflictError.conflictData, message)
            // Limpar worktree do lote
            if (batch.workspacePath) await this.removeComposedWorktree(batch.repoPath, batch.workspacePath)
            // Não propagar o erro — o bloqueio já foi registrado
            return
          }
          throw error
        }
      }
      if (deployKind === 'manual') {
        await this.repository.completeBatch(batch.batchId, true, null, message, batch.deployKind)
      } else {
        const hostRepoRoot = batch.repoPathHost ?? this.hostRepoRoot
        if (!hostRepoRoot) throw new Error('Caminho host do deploy não configurado')
        let remote: RemoteDeploymentHandle
        try {
          remote = deployKind === 'script'
            ? await this.remote.startScript({ batchId: batch.batchId, hostRepoRoot, deployScript: batch.deployScript })
            : deployKind === 'container-rebuild'
              ? await this.remote.startContainerRebuild({ batchId: batch.batchId, hostRepoRoot })
              : await this.remote.start({ batchId: batch.batchId, expectedCommit: batch.expectedCommit, baseBranch: batch.baseBranch, hostRepoRoot: this.hostRepoRoot ?? hostRepoRoot, deployScript: this.script })
        } catch (remoteError) {
          // D4a (E50, padrão exact/code da 0075): falha de infra remota do worker
          // de deploy passa a ter código próprio (prioridade 26, antes dos
          // contains '503'/'provider error' de E60). Roteamento best-effort;
          // o rethrow preserva byte a byte o catch legado (libera lock, loga,
          // nack/retry).
          await this.routeGovernedFailure(message, 'deploy_remote_failure', 'deploy_remote_failure',
            `Falha ao iniciar worker remoto de deploy do lote ${batch.batchId}: ${remoteError instanceof Error ? remoteError.message : String(remoteError)}`.slice(0, 500))
          throw remoteError
        }
        await this.repository.markRemoteStarted(batch.batchId, remote.pid, remote.statusPath, message)
        // task-p2-1272/2120: a janela sobrevive à liberação do lock de deploy
        // (passo 4) — renova o TTL dos leases do batch; o script e a virada
        // blue-green correm sob o swap até o chokepoint terminal (receiveResult
        // /reconcile ⇒ completeBatch). Perda aqui = alerta, nunca aborta um
        // deploy já em curso (a base foi promovida de forma atômica).
        await this.renewBatchWindowLeases(batch.batchId)
      }

      // 4. Libera lock de deploy
      await this.repository.releaseDeployLock(batch.batchId)
      await this.log(operationId, 4, 'deploy_lock_released', 'succeeded', message, { batchId: batch.batchId })

      // 5. Retoma tarefas adiadas (enqueue pending dispatches)
      await this.repository.enqueuePendingDispatches()

      await this.removeComposedWorktree(batch.repoPath, batch.workspacePath)
    } catch (error) {
      // Em caso de falha no deploy, libera o lock antes de propagar o erro.
      // Liberação e log são defensivo: falha neles não pode mascarar o erro
      // original nem impedir a liberação do lock.
      await this.repository.releaseDeployLock(batch.batchId).catch(releaseError => {
        console.error('[Motor v3] Falha ao liberar lock de deploy após erro:', releaseError)
      })
      // task-p2-1272/2120: liberação DEFENSIVA da janela crítica (integração +
      // swap) — os chokepoints terminais (completeBatch/defer) liberam de novo
      // sem efeito, mas uma falha antes deles não pode deixar a janela aberta
      // segurando `held` indevidamente (padrão do incidente task-p2-898).
      const windowRepo = this.batchWindowRepository()
      if (windowRepo && await this.integrationQueueActive()) {
        await windowRepo.releaseBatchLeases(deployBatchLeaseHolderId(batch.batchId)).catch(releaseError => {
          console.warn(JSON.stringify({
            event: 'batch_window_release_failed', batchId: batch.batchId, path: 'startPreparedBatch.catch',
            error: releaseError instanceof Error ? releaseError.message : String(releaseError),
          }))
        })
      }
      await this.log(operationId, 99, 'deploy_lock_released', 'failed', message, {
        batchId: batch.batchId,
        error: error instanceof Error ? error.message : String(error),
      }).catch(logError => {
        console.error('[Motor v3] Falha ao registrar deploy_lock_released:', logError)
      })
      throw error
    }
  }

  /**
   * Gate do fast-path urgente no consumidor (task-p2-1278/2157): o lote
   * contém request de tarefa urgente? Repositórios legados sem o método e
   * falha transitória de leitura devolvem false — o fluxo segue o predicado
   * legado completo (fail-safe por construção: nunca se dispensa dreno sem o
   * fato persistido da urgência).
   */
  private async batchHasUrgentMemberGuard(batch: import('./DeployRepository.js').DeployBatch): Promise<boolean> {
    const repository = this.repository as DeployRepository & { batchHasUrgentMember?: (batchId: string) => Promise<boolean> }
    if (typeof repository.batchHasUrgentMember !== 'function') return false
    try {
      return await repository.batchHasUrgentMember(batch.batchId)
    } catch {
      return false
    }
  }

  private async integrationContext(raw: Omit<DeployTaskContext, 'integrationPath' | 'integrationBranch' | 'integrationCommit'>): Promise<DeployTaskContext> {
    // Configurações de projeto podem apontar para um subdiretório do mesmo
    // monorepo. O batch precisa usar a raiz Git canônica para não fragmentar
    // o mesmo deploy em grupos artificiais.
    // repo_path pode ser um caminho do host (/home/alexandre/...) que não
    // existe dentro do container do Motor; usar esse cwd diretamente faz o
    // spawn do git falhar com ENOENT (incidente task-p6-929). Resolver o
    // caminho acessível antes de qualquer chamada git.
    const mappedRepoPath = mapHostRepoPathToContainer(raw.repoPath)
    const accessibleRepoPath = existsSync(raw.repoPath)
      ? raw.repoPath
      : mappedRepoPath && existsSync(mappedRepoPath)
        ? mappedRepoPath
        : raw.repoPath
    const { stdout: rootOutput } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: accessibleRepoPath, encoding: 'utf8' })
    const repoPath = mapHostRepoPathToContainer(rootOutput.trim()) ?? rootOutput.trim()
    const interim = this.repository.withIntegration({ ...raw, repoPath }, '')
    // Lane urgente (bloqueio 5305 / task-p2-1277): a entrega foi commitada
    // direto na base; o worktree de integração nunca recebeu cherry-pick e
    // pode estar stale (ou nem existir). Re-derivar o commit do HEAD dele
    // gatearia/deployaria o commit ERRADO — o fato persistido
    // (`task_runtime_facts.integration_commit_sha`) é a fonte de verdade.
    // Sincroniza a branch de integração com a entrega e prepara o ambiente
    // da raiz do monorepo (deps hoisted) antes do gate pre_deploy.
    if (raw.urgente && typeof raw.deliveredCommitSha === 'string' && /^[a-f0-9]{7,64}$/i.test(raw.deliveredCommitSha)) {
      const commit = await this.syncUrgentIntegration(repoPath, interim, raw.deliveredCommitSha)
      return { ...interim, repoPath, integrationCommit: commit }
    }
    // Worktree de integração ausente (incidente bloqueio 5439, task-p2-1403,
    // 2026-12-30): tarefa de verificação pura (zero subtarefas) nunca cria o
    // worktree, e o boot recovery (`recoverPendingWork` →
    // `enqueueCompletedRecoveries`) a encontra concluída sem request de deploy.
    // Qualquer git com cwd inexistente responde `spawn git ENOENT` — o
    // symbolic-ref abaixo engolia a falha como "detached" e o checkout
    // derrubava o accept com deploy_preparation_failed em TODO restart. Cria o
    // worktree antes de prosseguir.
    await this.ensureIntegrationWorktree(repoPath, interim)
    // Ambiente do gate no caminho não-urgente (bloqueio 5442): deps hoisted da
    // raiz do monorepo. Worktree recriado (verificação pura) ou relikto sem
    // node_modules raiz faria o gate falhar falso em `Cannot find package
    // '@nestjs/common'` — mesma guarda que syncUrgentIntegration já faz na lane
    // urgente. No-op barato quando o ambiente já existe.
    await this.ensureRootNodeModulesForGate(repoPath, interim.integrationPath, interim.taskId)
    // Verificação defensiva: garantir que o worktree está na branch de integração
    // (não detached). Se estiver detached, fazer checkout para evitar capturar
    // commits incorretos que levam a deploy com requested_commit errado.
    const { stdout: headRef } = await execFileAsync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: interim.integrationPath, encoding: 'utf8' })
      .catch(() => ({ stdout: '' }))
    const currentBranch = headRef.trim()
    const expectedRef = `refs/heads/${interim.integrationBranch}`
    if (currentBranch !== expectedRef) {
      console.warn(`[DeployConsumer] Worktree de integração está em "${currentBranch || 'detached'}", esperado "${interim.integrationBranch}" — fazendo checkout`)
      await execFileAsync('git', ['checkout', interim.integrationBranch], { cwd: interim.integrationPath, encoding: 'utf8' })
    }
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: interim.integrationPath, encoding: 'utf8' })
    const commit = stdout.trim(); if (!/^[a-f0-9]{7,64}$/i.test(commit)) throw new Error('Commit da integração inválido')
    return { ...interim, repoPath, integrationCommit: commit }
  }

  /**
   * Garante a existência do worktree de integração antes da verificação
   * defensiva de branch. A branch persistida é anexada ao worktree; quando a
   * branch também não existe (tarefa nunca passou pelo preparer — ex.: verificação
   * pura sem subtarefas), ela nasce do tip de `origin/<base>` (fallback: ref
   * local da base). HEAD resultante é a própria base: o compose do lote
   * reconhecerá a entrega como já contida (no-op), em vez de bloquear a tarefa
   * com `spawn git ENOENT` a cada restart (classe do bloqueio 5439).
   * Diretório existente com gitfile quebrado (metadados podados — bloqueio
   * 5518, classe do 5500) é quarentenado e recriado pelo mesmo caminho.
   */
  private async ensureIntegrationWorktree(repo: string, interim: DeployTaskContext): Promise<void> {
    const path = interim.integrationPath
    const branch = interim.integrationBranch
    if (existsSync(path)) {
      // Bloqueio 5518 (task 1458, classe do 5500): diretório existente NÃO
      // garante worktree funcional — quando os metadados `.git/worktrees/<nome>`
      // são podados (prune no host poda registros com caminhos do container e
      // vice-versa), o gitfile fica órfão e o checkout defensivo abaixo morre
      // com "gitfile does not point to a valid repository" →
      // deploy_preparation_failed em todo retry. Probe de saúde: quebrado →
      // quarentena por rename (preserva o conteúdo em disco, mesmo padrão do
      // GitWorktreePreparer.quarantine) e recriação pelo caminho canônico.
      const healthy = await execFileAsync('git', ['rev-parse', '--git-dir'], { cwd: path, encoding: 'utf8' })
        .then(() => true, () => false)
      if (healthy) return
      const quarantinePath = `${path}.orphan-${Date.now()}`
      await fsRename(path, quarantinePath)
      console.warn(`[DeployConsumer] Worktree de integração com gitfile quebrado em ${path} — quarentena em ${quarantinePath} e recriação (bloqueio 5518) — taskId=${interim.taskId}`)
    }
    await mkdir(dirname(path), { recursive: true }).catch(() => undefined)
    await execFileAsync('git', ['worktree', 'prune'], { cwd: repo, encoding: 'utf8' }).catch(() => undefined)
    const branchExists = await execFileAsync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo, encoding: 'utf8' })
      .then(() => true, () => false)
    if (branchExists) {
      await execFileAsync('git', ['worktree', 'add', path, branch], { cwd: repo, encoding: 'utf8' })
      console.warn(`[DeployConsumer] Worktree de integração recriado da branch persistida ${branch} (bloqueio 5439) — taskId=${interim.taskId}`)
      return
    }
    const originBase = await execFileAsync('git', ['rev-parse', '--verify', `origin/${interim.baseBranch}`], { cwd: repo, encoding: 'utf8' })
      .then(out => out.stdout.trim() || null)
      .catch(() => null)
    await execFileAsync('git', ['worktree', 'add', '-b', branch, path, originBase ?? interim.baseBranch], { cwd: repo, encoding: 'utf8' })
    console.warn(`[DeployConsumer] Worktree de integração criado da base ${originBase ? 'origin/' : ''}${interim.baseBranch} sem branch prévia (bloqueio 5439) — taskId=${interim.taskId}`)
  }

  /**
   * Prepara `node_modules` da RAIZ do monorepo no worktree de integração antes
   * do gate pre_deploy do caminho não-urgente (bloqueio 5442, classe do
   * incidente 1902 / lane urgente 5305): `@nestjs/*` e outros deps hoisted pelos
   * npm workspaces vivem na raiz; um worktree recriado por
   * `ensureIntegrationWorktree` (verificação pura, sem subtarefas) ou relikto de
   * tentativa anterior sem ambiente faz o gate falhar falso em `Cannot find
   * package '@nestjs/common'`. O caminho urgente já tem esta guarda em
   * `syncUrgentIntegration`; aqui ela vale para TODO worktree usado direto pelo
   * gate — no-op barato quando `node_modules` já existe (preparer/verificação
   * fizeram o serviço). Tolerante a falha por design: um npm ci quebrado não
   * pode derrubar o accept do deploy; o build/test do gate continuam o
   * diagnóstico real. Guarda anti-violação antes do spawn (mesmo padrão).
   */
  private async ensureRootNodeModulesForGate(repo: string, path: string, taskId: string): Promise<void> {
    if (existsSync(`${path}/node_modules`)) return
    if (!existsSync(`${path}/package.json`)) return
    try {
      await assertSafeNpmDirectory(path, { command: 'npm ci (gate pre_deploy — raiz do monorepo)', extraBasePaths: [repo] })
      await execFileAsync('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund'], {
        cwd: path,
        timeout: Number(process.env.MOTOR_TEST_GATE_INSTALL_TIMEOUT_MS || 900_000),
        maxBuffer: 50 * 1024 * 1024,
      })
      console.warn(`[DeployConsumer] node_modules da raiz instalado no worktree de integração para o gate — taskId=${taskId}`)
    } catch (error) {
      console.warn(`[DeployConsumer] npm ci da raiz falhou no worktree de integração (seguindo; o gate diagnosticará) — taskId=${taskId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Materializa o worktree de integração de uma tarefa URGENTE no commit de
   * entrega persistido e prepara o ambiente do gate. A lane urgente pula
   * integração/baseline: sem este sync, o worktree (relicto de tentativa
   * anterior ou inexistente) fica atrás da base e o gate pre_deploy roda em
   * commit sem a entrega, num ambiente sem node_modules da raiz — falha falsa
   * `Cannot find package '@nestjs/common'` (classe do incidente 1902).
   * Retorna o HEAD sincronizado (entrega ou descendente dela).
   */
  private async syncUrgentIntegration(repo: string, interim: DeployTaskContext, deliveredCommit: string): Promise<string> {
    const path = interim.integrationPath
    const branch = interim.integrationBranch
    const commitExists = () => execFileAsync('git', ['cat-file', '-e', `${deliveredCommit}^{commit}`], { cwd: repo, encoding: 'utf8' }).then(() => true, () => false)
    if (!(await commitExists())) {
      // Entrega pode existir só em origin (push do finalizador urgente).
      await execFileAsync('git', ['fetch', '--quiet', 'origin', interim.baseBranch], { cwd: repo, encoding: 'utf8', timeout: 120_000 }).catch(() => undefined)
      if (!(await commitExists())) throw new Error(`Commit de entrega urgente ${deliveredCommit} não existe no repositório`)
    }
    if (!existsSync(path)) {
      const branchExists = await execFileAsync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo, encoding: 'utf8' }).then(() => true, () => false)
      await execFileAsync('git', branchExists
        ? ['worktree', 'add', path, branch]
        : ['worktree', 'add', '-b', branch, path, deliveredCommit], { cwd: repo, encoding: 'utf8' })
      if (branchExists) await execFileAsync('git', ['merge', '--ff-only', deliveredCommit], { cwd: path, encoding: 'utf8' })
    } else {
      const { stdout: headRef } = await execFileAsync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: path, encoding: 'utf8' }).catch(() => ({ stdout: '' }))
      if (headRef.trim() !== `refs/heads/${branch}`) {
        await execFileAsync('git', ['checkout', branch], { cwd: path, encoding: 'utf8' })
      }
      const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path, encoding: 'utf8' })
      const head = stdout.trim()
      if (head !== deliveredCommit) {
        // Integração à frente da entrega (ex.: correção do monitor na branch):
        // preserva o HEAD descendente; atrás → fast-forward até a entrega.
        const ahead = await execFileAsync('git', ['merge-base', '--is-ancestor', deliveredCommit, head], { cwd: path, encoding: 'utf8' }).then(() => true, () => false)
        if (!ahead) await execFileAsync('git', ['merge', '--ff-only', deliveredCommit], { cwd: path, encoding: 'utf8' })
      }
    }
    // Ambiente do gate: deps hoisted da raiz do monorepo. O buildCommand
    // configurado já faz npm ci do motor-v3; a raiz é o que faltava no
    // worktree que nunca passou pela verificação. Guarda anti-violação antes
    // do spawn (mesmo padrão do composeBatch).
    if (!existsSync(`${path}/node_modules`)) {
      await assertSafeNpmDirectory(path, { command: 'npm ci (gate pre_deploy urgente — raiz do monorepo)', extraBasePaths: [repo] })
      await execFileAsync('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund'], {
        cwd: path,
        timeout: Number(process.env.MOTOR_TEST_GATE_INSTALL_TIMEOUT_MS || 900_000),
        maxBuffer: 50 * 1024 * 1024,
      })
    }
    const { stdout: finalOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path, encoding: 'utf8' })
    const commit = finalOut.trim()
    if (!/^[a-f0-9]{7,64}$/i.test(commit)) throw new Error('Commit da integração urgente inválido')
    return commit
  }

  /**
   * Adianta a branch-base local ao que existe em origin antes de compor ou
   * promover um lote (incidente b3585, 2026-11-29). `promote()` publica
   * `HEAD:base` a partir de um worktree temporário destacado e nunca avança o
   * ref local da branch; quando a base se move (push do próprio pipeline, merge
   * de lote anterior), `composeBatch` passa a enxergar patches já promovidos
   * como ausentes, reempilha commits equivalentes e o push seguinte é rejeitado
   * como non-fast-forward — travando o lote em `deploy_failed` para sempre.
   *
   * Melhor esforço por design: falha de fetch, base divergente (não-ff) ou
   * checkout ocupado preservam o comportamento vigente; um lote jamais para por
   * causa da sincronização.
   */
  private async syncBaseBranchWithOrigin(repo: string, baseBranch: string): Promise<void> {
    try {
      await execFileAsync('git', ['fetch', '--quiet', 'origin', baseBranch], { cwd: repo, encoding: 'utf8', timeout: 120_000 })
      // FETCH_HEAD é arquivo GLOBAL do repositório: um fetch concorrente de
      // OUTRA branch (ex.: integração GF5 de feat/<slug>) o sobrescreve entre
      // o nosso fetch e o rev-parse, e a base seria adiantada para um commit
      // alheio (incidente 0e989d68, 2026-12-07). A ref remota rastreada é
      // por-branch e imune a essa corrida.
      const { stdout: remoteOut } = await execFileAsync('git', ['rev-parse', '--verify', `refs/remotes/origin/${baseBranch}`], { cwd: repo, encoding: 'utf8' })
      const remoteCommit = remoteOut.trim()
      if (!/^[a-f0-9]{7,64}$/i.test(remoteCommit)) return
      const { stdout: localOut } = await execFileAsync('git', ['rev-parse', baseBranch], { cwd: repo, encoding: 'utf8' })
      const localCommit = localOut.trim()
      if (!/^[a-f0-9]{7,64}$/i.test(localCommit) || localCommit === remoteCommit) return
      // Só adianta lag puro (local é ancestral de origin). Divergência real é
      // território do fluxo de conflito de promoção, não deste sync.
      const pureLag = await execFileAsync('git', ['merge-base', '--is-ancestor', localCommit, remoteCommit], { cwd: repo }).then(() => true, () => false)
      if (!pureLag) return
      const { stdout: headRef } = await execFileAsync('git', ['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).catch(() => ({ stdout: '' }))
      if (headRef.trim() === baseBranch) {
        // A base está checked-out aqui: merge --ff-only avança ref e árvore em conjunto.
        await execFileAsync('git', ['merge', '--ff-only', remoteCommit], { cwd: repo, encoding: 'utf8' })
        return
      }
      // Fora do checkout principal: move só o ref, e apenas se nenhum outro
      // worktree mantiver a branch (evita dessincronizar checkout alheio).
      const { stdout: worktrees } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' }).catch(() => ({ stdout: '' }))
      const heldElsewhere = worktrees.split('\n').some(line => line.trim() === `branch refs/heads/${baseBranch}`)
      if (heldElsewhere) return
      await execFileAsync('git', ['update-ref', `refs/heads/${baseBranch}`, remoteCommit], { cwd: repo, encoding: 'utf8' })
    } catch (error) {
      console.warn(JSON.stringify({ event: 'deploy_base_sync_skipped', baseBranch, detail: error instanceof Error ? error.message : String(error) }))
    }
  }

  private async promote(repoPath: string, baseBranch: string, expectedCommit: string, options: { projectLayout?: 'monorepo' | 'standalone'; gitRemote?: string | null } = {}): Promise<void> {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: repoPath, encoding: 'utf8' }); const repo = stdout.trim()
    const pushRemote = options.projectLayout === 'standalone'
      ? String(options.gitRemote ?? '').trim()
      : 'origin'
    await this.syncBaseBranchWithOrigin(repo, baseBranch)
    // A verdade sobre "já promovido" é o REMOTO, não o ref local: uma base
    // local contaminada (ff para commit de outra branch) faria o gate pular o
    // push e o lote morrer em deploy_failed no script remoto (incidente
    // 0e989d68, 2026-12-07). Com a ref rastreada legível, gate e worktree
    // partem dela; ilegível (offline/degradado), mantém o comportamento local.
    const remoteBaseRef = `refs/remotes/${pushRemote || 'origin'}/${baseBranch}`
    const { stdout: remoteBaseOut } = await execFileAsync('git', ['rev-parse', '--verify', remoteBaseRef], { cwd: repo, encoding: 'utf8' }).catch(() => ({ stdout: '' }))
    const gateRef = /^[a-f0-9]{7,64}$/i.test(remoteBaseOut.trim()) ? remoteBaseRef : baseBranch
    if (await execFileAsync('git', ['merge-base', '--is-ancestor', expectedCommit, gateRef], { cwd: repo }).then(() => true, () => false)) {
      return
    }
    const path = `${repo}/.motor-v3-deploy-${expectedCommit.slice(0, 12)}`
    await execFileAsync('git', ['worktree', 'add', '--detach', path, gateRef], { cwd: repo })
    try {
      // A base pode avançar entre o gate do lote e a promoção. Fast-forward
      // rejeita até integrações independentes; um merge explícito preserva as
      // duas linhas de histórico e só falha se houver conflito real.
      await this.operationState.recover(path)
      await execFileAsync('git', ['merge', '--no-ff', '--no-commit', expectedCommit], { cwd: path })
      await execFileAsync('git', ['diff', '--check'], { cwd: path })
      await execFileAsync('git', ['commit', '--no-edit'], { cwd: path })
      if (options.projectLayout === 'standalone' && !pushRemote) throw new Error('Promoção standalone sem git_remote configurado')
      if (pushRemote === 'origin') await this.preflightGithubRemote(path)
      await execFileAsync('git', ['push', pushRemote, `HEAD:${baseBranch}`], { cwd: path })
    } catch (error) {
      const { stdout: conflictOutput } = await execFileAsync('git', ['diff', '--name-only', '--diff-filter=U'], { cwd: path, encoding: 'utf8' }).catch(() => ({ stdout: '' }))
      const conflicts = conflictOutput.trim().split('\n').filter(Boolean)
      
      // Capturar dados estruturados do conflito antes do abort
      let baseCommit = ''
      let mergeBaseCommit = ''
      try {
        const { stdout: baseCommitOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path, encoding: 'utf8' })
        baseCommit = baseCommitOut.trim()
        const { stdout: mergeBaseOut } = await execFileAsync('git', ['merge-base', 'HEAD', expectedCommit], { cwd: path, encoding: 'utf8' })
        mergeBaseCommit = mergeBaseOut.trim()
      } catch { /* ignore */ }
      
      await execFileAsync('git', ['merge', '--abort'], { cwd: path }).catch(() => undefined)
      
      if (conflicts.length > 0) {
        // Criar erro estruturado com dados do conflito
        const conflictError = new Error(`Conflito de merge ao promover ${expectedCommit}: ${conflicts.join(', ')}`) as Error & {
          isMergeConflict?: boolean
          conflictData?: {
            baseBranch: string
            taskBranch: string
            baseCommit: string
            taskCommit: string
            mergeBaseCommit: string
            conflictFiles: string[]
            command: string
          }
        }
        conflictError.isMergeConflict = true
        conflictError.conflictData = {
          baseBranch,
          taskBranch: `motor-v3-work/integration-${expectedCommit.slice(0, 12)}`,
          baseCommit,
          taskCommit: expectedCommit,
          mergeBaseCommit,
          conflictFiles: conflicts,
          command: `git merge --no-ff --no-commit ${expectedCommit}`,
        }
        throw conflictError
      }
      throw error
    }
    finally { await execFileAsync('git', ['worktree', 'remove', '--force', path], { cwd: repo }).catch(() => undefined) }
  }

  /**
   * GF11 (subtarefa 4): resolve o estado atual de `origin/<baseBranch>` pelo
   * padrão GF6/GF8: fetch melhor esforço (falha de rede nunca interrompe o
   * lote — o push abaixo continua sendo o árbitro final de fast-forward),
   * depois a ref remota rastreada (`origin/<base>`, por-branch e imune à
   * corrida do FETCH_HEAD global — incidente 0e989d68) e, em modo degradado,
   * a ref local. Ilegível em tudo → `''`.
   */
  private async resolveOriginBaseCommit(repo: string, baseBranch: string, batchId: string): Promise<string> {
    await execFileAsync('git', ['fetch', '--quiet', 'origin', baseBranch], { cwd: repo, encoding: 'utf8', timeout: 120_000 })
      .catch(error => {
        console.warn(JSON.stringify({
          event: 'block_promote_fetch_skipped', batchId, baseBranch,
          detail: error instanceof Error ? error.message : String(error),
        }))
      })
    const rev = async (ref: string): Promise<string> =>
      execFileAsync('git', ['rev-parse', '--verify', ref], { cwd: repo, encoding: 'utf8' })
        .then(result => result.stdout.trim())
        .catch(() => '')
    const tracked = await rev(`refs/remotes/origin/${baseBranch}`)
    if (/^[a-f0-9]{7,64}$/i.test(tracked)) return tracked
    const degraded = await rev(baseBranch)
    if (!/^[a-f0-9]{7,64}$/i.test(degraded)) {
      console.warn(JSON.stringify({ event: 'block_promote_base_unknown', batchId, baseBranch, detail: 'origin/base ilegível: push valida contra o remoto' }))
    }
    return degraded
  }

  /**
   * GF11 (subtarefa 4): avança o ref LOCAL da base para M com a mesma segurança
   * de `syncBaseBranchWithOrigin`: base checkoutada no worktree principal →
   * `merge --ff-only` (ref e árvore avançam juntos); caso contrário,
   * `update-ref` apenas quando nenhum outro worktree segura a branch. Falha é
   * melhor esforço (log estruturado): a verdade é o remote, e o push usa o
   * HEAD do worktree composto (destacado em M), nunca o ref local.
   */
  private async advanceLocalBaseRefToMerge(repo: string, baseBranch: string, mergeCommit: string, batchId: string): Promise<void> {
    try {
      const { stdout: headRef } = await execFileAsync('git', ['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).catch(() => ({ stdout: '' }))
      if (headRef.trim() === baseBranch) {
        await execFileAsync('git', ['merge', '--ff-only', mergeCommit], { cwd: repo, encoding: 'utf8' })
        return
      }
      const { stdout: worktrees } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' }).catch(() => ({ stdout: '' }))
      const heldElsewhere = worktrees.split('\n').some(line => line.trim() === `branch refs/heads/${baseBranch}`)
      if (heldElsewhere) return
      await execFileAsync('git', ['update-ref', `refs/heads/${baseBranch}`, mergeCommit], { cwd: repo, encoding: 'utf8' })
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'block_promote_local_ref_skipped', batchId, baseBranch,
        detail: error instanceof Error ? error.message : String(error),
      }))
    }
  }

  /**
   * GF11 (subtarefa 4): pós-gate do conjunto no caminho de bloco — promove o
   * merge ÚNICO M à base SEM segundo merge. M existe desde o
   * `composeBlockBatch` (merge `feat/<slug> → base` com `--no-ff`, exatamente
   * dois pais: origin/<base> no momento do compose e o tip da feat) e foi
   * validado pelo gate do conjunto. Rodar `promote` aqui fundiria M na base
   * outra vez, criando um segundo commit de merge e quebrando o rollback do
   * bloco por revert único (§8.2 item 4: `git revert -m 1 M`).
   *
   * Decisão de serialização (critério de aceite): o deploy de bloco NÃO
   * adquire o lease de integração da feat
   * (`project:<slug>:integration:<feat-slug>`, GF5). Quem serializa
   * promote × bloco é o par: (1) `motor_deploy_lock`, adquirido no passo 1 de
   * `startPreparedBatch` e liberado só após o start remoto (esta chamada roda
   * inteira sob ele); (2) a re-checagem de drenagem do pipeline sob o lock
   * (passo 1.5), que para o pump e devolve trabalho novo ao backlog. Com o
   * pipeline drenado e o pump parado, nenhuma integração de feat pode correr
   * em paralelo; o único avanço externo da base (push humano / outra
   * instância) é capturado pela conferência do primeiro pai abaixo e, como
   * árbitro final, pelo próprio push — o remote rejeita non-fast-forward. Um
   * lease de git aqui serializaria contra nada e ainda arriscaria dead-lock
   * com o promote de tarefa da própria feat.
   *
   * Regras:
   * - `origin/<base>` ainda é o primeiro pai de M → avança o ref local da base
   *   para M e faz UM push `HEAD:<base>` (M é o único commit de merge do bloco
   *   na base);
   * - M já contido em `origin/<base>` (reexecução após crash entre push e
   *   start) → idempotente: nenhum push, segue para record/start;
   * - base avançada desde o compose → NENHUM push: `deferBatchForDrain`
   *   devolve os pedidos a 'pending' (falha o lote e libera o lock na mesma
   *   transação), `requeueForDeployRetry` reagenda o dispatch com backoff
   *   30s·2^n (padrão `pipeline_not_drained`) e log estruturado
   *   `block_promote_stale_base`.
   *
   * Devolve `true` quando a base está pronta para o deploy remoto (com
   * `recordBatchMergeCommit(batchId, M)` gravado para o rollback); `false`
   * quando o lote foi adiado e o chamador deve encerrar sem deploy.
   */
  private async promoteBlockMerge(batch: DeployBatch, message: QueueMessage, operationId: string): Promise<boolean> {
    const mergeCommit = String(batch.expectedCommit ?? '').trim()
    if (!/^[a-f0-9]{7,64}$/i.test(mergeCommit)) {
      throw new Error(`block_promote_invalid_commit: lote do bloco ${batch.batchId} sem merge único válido (expected_commit=${batch.expectedCommit})`)
    }
    const { stdout: toplevel } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: batch.repoPath, encoding: 'utf8' })
    const repo = toplevel.trim()
    const remoteBase = await this.resolveOriginBaseCommit(repo, batch.baseBranch, batch.batchId)
    const firstParent = await execFileAsync('git', ['rev-parse', '--verify', `${mergeCommit}^1`], { cwd: repo, encoding: 'utf8' })
      .then(result => result.stdout.trim()).catch(() => '')
    if (!/^[a-f0-9]{7,64}$/i.test(firstParent)) {
      throw new Error(`block_promote_invalid_commit: ${mergeCommit.slice(0, 12)} não resolve primeiro pai (bloco ${batch.batchId})`)
    }

    let alreadyOnBase = false
    if (remoteBase && remoteBase !== firstParent) {
      // A base se moveu desde o compose — ou M já foi publicado (reexecução).
      // A ancestralidade distingue: M ancestral de origin/<base> → idempotente;
      // caso contrário, base avançada → adia sem tocar o remote.
      alreadyOnBase = await execFileAsync('git', ['merge-base', '--is-ancestor', mergeCommit, remoteBase], { cwd: repo })
        .then(() => true, () => false)
      if (!alreadyOnBase) {
        const reason = `block_promote_stale_base: origin/${batch.baseBranch} avançou desde a composição do bloco (primeiro pai ${firstParent.slice(0, 12)}, remoto ${remoteBase.slice(0, 12) || 'ilegível'})`
        await this.repository.deferBatchForDrain(batch.batchId, reason)
        if (batch.workspacePath) {
          await this.removeComposedWorktree(batch.repoPath, batch.workspacePath).catch(() => undefined)
        }
        await this.repository.requeueForDeployRetry(message, 'block_promote_stale_base')
        // task-p2-1272/2122: defer por base avançada dentro da janela crítica —
        // registrado no chat com o modo vigente (o promote é o próprio swap).
        await this.recordEvent(message.taskId, DEPLOY_DRAIN_MODE_EVENT, {
          mode: 'swap-window', action: 'batch_deferred', reasonCode: 'block_promote_stale_base',
          batchId: batch.batchId, baseBranch: batch.baseBranch,
          note: `origin/${batch.baseBranch} avançou desde o compose; lote adiado sem tocar o remote`,
        })
        console.log(JSON.stringify({
          event: 'block_promote_stale_base', batchId: batch.batchId, baseBranch: batch.baseBranch,
          mergeCommit, expectedFirstParent: firstParent, remoteBase,
          result: { pushed: false, requeued: true, requestsBackToPending: true },
        }))
        await this.log(operationId, 3, 'primitive', 'skipped', message, {
          primitiveCode: 'promote_block_merge', reasonCode: 'block_promote_stale_base',
          result: { batchId: batch.batchId, expectedFirstParent: firstParent, remoteBase },
        })
        return false
      }
    }

    if (!alreadyOnBase) {
      await this.advanceLocalBaseRefToMerge(repo, batch.baseBranch, mergeCommit, batch.batchId)
      const pushRemote = batch.projectLayout === 'standalone' ? String(batch.gitRemote ?? '').trim() : 'origin'
      if (batch.projectLayout === 'standalone' && !pushRemote) throw new Error('Promoção de bloco standalone sem git_remote configurado')
      // O worktree composto está destacado em M (batch.workspacePath). Se o HEAD
      // do worktree não bater com M (anomalia), o push vai ao SHA explícito de M
      // a partir do repositório — nunca a um HEAD inesperado.
      const workspacePath = batch.workspacePath ?? ''
      const workspaceHead = workspacePath
        ? await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: workspacePath, encoding: 'utf8' })
          .then(result => result.stdout.trim()).catch(() => '')
        : ''
      const fromWorkspace = workspaceHead === mergeCommit
      const pushCwd = fromWorkspace ? workspacePath : repo
      const pushSpec = fromWorkspace
        ? `HEAD:${batch.baseBranch}`
        : `${mergeCommit}:refs/heads/${batch.baseBranch}`
      if (pushRemote === 'origin') await this.preflightGithubRemote(pushCwd)
      await execFileAsync('git', ['push', pushRemote, pushSpec], { cwd: pushCwd, encoding: 'utf8' })
      console.log(JSON.stringify({
        event: 'block_promote_merged', batchId: batch.batchId, baseBranch: batch.baseBranch,
        mergeCommit, pushRemote, fromWorkspace, result: { pushed: true },
      }))
    } else {
      console.log(JSON.stringify({
        event: 'block_promote_already_on_base', batchId: batch.batchId, baseBranch: batch.baseBranch,
        mergeCommit, remoteBase, result: { pushed: false, idempotent: true },
      }))
    }

    // SHA gravado para o rollback por revert único (§8.2 item 4) — exatamente M,
    // nunca um segundo merge (legado usa promotedBaseCommit; aqui M é conhecido).
    if (typeof (this.repository as DeployRepository & { recordBatchMergeCommit?: unknown }).recordBatchMergeCommit === 'function') {
      await this.repository.recordBatchMergeCommit(batch.batchId, mergeCommit)
    }
    return true
  }

  private async promotedBaseCommit(repoPath: string, baseBranch: string): Promise<string> {
    const { stdout } = await execFileAsync('git', ['rev-parse', baseBranch], { cwd: repoPath, encoding: 'utf8' })
    return stdout.trim()
  }

  /**
   * Confirma a conectividade SSH com o remote antes de alterar a branch-base.
   * Um container recém-iniciado pode ainda não ter recebido github.com no
   * known_hosts; neste caso, tentamos repará-lo uma única vez e falhamos antes
   * do push se a conexão não puder ser estabelecida.
   */
  private async preflightGithubRemote(repoPath: string): Promise<void> {
    const firstAttempt = await this.verifyGithubRemote(repoPath)
    if (firstAttempt.ok) return

    const repair = await this.repairGithubKnownHosts()
    const secondAttempt = await this.verifyGithubRemote(repoPath)
    if (secondAttempt.ok) return

    const diagnostic = [firstAttempt.detail, repair.detail, secondAttempt.detail]
      .filter(Boolean)
      .join('; ')
    const reason = this.githubFailureReason(diagnostic)
    throw new Error(`${reason}: preflight do remote GitHub falhou após autocura (${diagnostic || 'sem diagnóstico'})`)
  }

  private async verifyGithubRemote(repoPath: string): Promise<{ ok: true; detail: '' } | { ok: false; detail: string }> {
    try {
      await execFileAsync('git', ['ls-remote', 'origin', 'HEAD'], {
        cwd: repoPath,
        encoding: 'utf8',
        timeout: this.githubPreflightTimeoutMs,
      })
      return { ok: true, detail: '' }
    } catch (error) {
      return { ok: false, detail: this.commandErrorDetail(error) }
    }
  }

  /** Acrescenta a chave somente quando github.com ainda não está conhecido. */
  private async repairGithubKnownHosts(): Promise<{ detail: string }> {
    try {
      if (await this.githubKnownHostExists()) return { detail: 'github.com já presente em known_hosts' }
      await mkdir(dirname(this.githubKnownHostsPath), { recursive: true, mode: 0o700 })
      const { stdout } = await execFileAsync('ssh-keyscan', ['github.com'], {
        encoding: 'utf8',
        timeout: this.githubPreflightTimeoutMs,
      })
      if (!stdout.trim()) return { detail: 'ssh-keyscan github.com não retornou chave' }
      // Reconfere depois do scan para não duplicar a entrada se outro processo
      // (por exemplo o entrypoint) a tiver gravado durante a consulta.
      if (await this.githubKnownHostExists()) return { detail: 'github.com já foi adicionado a known_hosts' }
      await appendFile(this.githubKnownHostsPath, stdout.endsWith('\n') ? stdout : `${stdout}\n`, { mode: 0o600 })
      return { detail: 'github.com adicionado a known_hosts' }
    } catch (error) {
      return { detail: `autocura known_hosts falhou: ${this.commandErrorDetail(error)}` }
    }
  }

  private async githubKnownHostExists(): Promise<boolean> {
    return execFileAsync('ssh-keygen', ['-F', 'github.com', '-f', this.githubKnownHostsPath], {
      encoding: 'utf8',
      timeout: this.githubPreflightTimeoutMs,
    }).then(() => true, () => false)
  }

  private githubFailureReason(diagnostic: string): 'host_key_verification' | 'github_unreachable' {
    return /host key verification failed|known_hosts|no .*host.* key/i.test(diagnostic)
      ? 'host_key_verification'
      : 'github_unreachable'
  }

  private commandErrorDetail(error: unknown): string {
    if (error instanceof Error) {
      const commandError = error as Error & { stderr?: string; stdout?: string }
      return [commandError.message, commandError.stderr, commandError.stdout].filter(Boolean).join(' ').trim()
    }
    return String(error)
  }

  /**
   * GF12 (subtarefa 4, §8.2.3): compõe o reason de falha do
   * `DEPLOY_BATCH_RESULT_RECEIVED` com o diagnóstico disponível na mensagem —
   * `payload.diagnostic` e/ou a cauda de `payload.output` (últimas 5 linhas),
   * quando presentes. O texto-base histórico ('script blue-green informou
   * falha') é mantido como marcador de canal/infra; o diagnóstico anexado pode
   * conter marcadores de código (build/tsc/npm ci), que vencem a classificação.
   * Corte em 500 chars (mesmo limite de `last_error`/`block_excerpt`).
   */
  private composeDeployResultReason(message: QueueMessage): string {
    const base = 'script blue-green informou falha'
    const read = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
    const diagnostic = read(message.payload?.diagnostic)
    const outputLines = read(message.payload?.output).split(/\n+/).map(line => line.trim()).filter(Boolean)
    const outputTail = outputLines.slice(-5).join(' | ')
    const evidence = [diagnostic, outputTail].filter(Boolean).join(' | ').replace(/\s+/g, ' ').trim()
    return evidence ? `${base}: ${evidence}`.slice(0, 500) : base
  }

  private async routeGovernedFailure(message: QueueMessage, point: string, code: string, detail: string): Promise<void> {
    if (!this.governedFailureHandler) return
    try {
      await this.governedFailureHandler.handleFailure(point, {
        taskId: message.taskId,
        subtaskId: this.subtaskId(message),
        executionId: message.executionId,
        generation: message.attempt,
        metadata: { ...message.payload, point },
      }, { code, message: detail })
    } catch (error) {
      console.warn('[DeployConsumer] falha ao rotear erro pelo catálogo:', error instanceof Error ? error.message : String(error))
    }
  }

  private subtaskId(message: QueueMessage): number | null {
    const value = Number(message.payload.subtaskId)
    return Number.isInteger(value) && value > 0 ? value : null
  }

  private isPromotionFailure(reason: string): boolean {
    return /promotion|conflict|dirty|not clean|diverg|merge/i.test(reason)
  }

  /**
   * GF11 (subtarefa 3): batch → slug da funcionalidade do bloco quando o deploy
   * deve ser composto pelo merge único `feat→base`. Defensivo contra repositórios
   * legados (mocks sem o resolvedor) e contra flag desligada: devolve `null` e o
   * dispatch usa o composeBatch de sempre, byte a byte como hoje.
   */
  private async resolveBlockComposeSlug(batch: DeployBatch): Promise<string | null> {
    if (batch.funcionalidadeId == null) return null
    const resolver = (this.repository as DeployRepository & { blockComposeFeatureSlug?: unknown }).blockComposeFeatureSlug
    if (typeof resolver !== 'function') return null
    return this.repository.blockComposeFeatureSlug(batch.funcionalidadeId)
  }

  /**
   * Compõe patches das integrações pendentes sobre a branch-base em worktree
   * exclusivo do lote. Quando recebe membros com metadados (taskId, index),
   * isola conflitos reais por membro: o cherry-pick do commit conflitante é
   * abortado, o membro é registrado em `conflicts` e os demais seguem.
   * Conflitos noop (a base já contém o resultado final) continuam sendo
   * ignorados silenciosamente, sem bloqueio ou análise.
   */
  private async composeBatch(
    repoPath: string,
    baseBranch: string,
    batchId: string,
    commitsOrMembers: (string | { requestedCommit: string; taskId: string; databaseTaskId: number; index: number })[],
  ): Promise<{ path: string; commit: string; conflicts: MemberConflictResult[] }> {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: repoPath, encoding: 'utf8' })
    const repo = stdout.trim(); const path = `${repo}/.motor-v3-deploy-${batchId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
    await this.syncBaseBranchWithOrigin(repo, baseBranch)
    await execFileAsync('git', ['worktree', 'add', '--detach', path, baseBranch], { cwd: repo })
    const conflicts: MemberConflictResult[] = []
    try {
      // O worktree é destacado e pode ter sido criado a partir de uma referência
      // remota. Nesse caso, o nome baseBranch não necessariamente é resolvível
      // dentro dele, embora o commit-base usado para criá-lo esteja correto.
      // Capture o commit efetivo do HEAD antes de listar o intervalo.
      const { stdout: baseCommitOutput } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path, encoding: 'utf8' })
      const baseCommit = baseCommitOutput.trim()
      if (!/^[a-f0-9]{7,64}$/i.test(baseCommit)) throw new Error('Commit-base do worktree de deploy inválido')
      // Para cada integração, selecione somente os commits cujo patch ainda não
      // existe na base. `rev-list` não distingue commits equivalentes: depois de
      // um revert/reaplicação, ele devolve commits que o cherry-pick não consegue
      // aplicar novamente e pode deixar o lote em conflito.
      //
      // Mantemos a associação membro→commits para poder isolar o membro
      // responsável quando um cherry-pick falhar com conflito real.
      type MemberCommitEntry = { memberIndex: number; taskId: string; databaseTaskId: number; commit: string }
      const allCommitsToCherryPick: MemberCommitEntry[] = []
      const normalizedMembers = commitsOrMembers.map((entry, fallbackIndex) => {
        if (typeof entry === 'string') {
          return { requestedCommit: entry, taskId: '', databaseTaskId: 0, index: fallbackIndex }
        }
        return entry
      })
      for (const member of normalizedMembers) {
        if (!/^[a-f0-9]{7,64}$/i.test(member.requestedCommit)) throw new Error(`Commit de integração inválido: ${member.requestedCommit}`)
        const contained = await execFileAsync('git', ['merge-base', '--is-ancestor', member.requestedCommit, 'HEAD'], { cwd: path }).then(() => true, () => false)
        if (contained) continue
        // `git cherry` preserva a ordem topológica e marca `+` somente para
        // patches ausentes na base; linhas `-` já estão representadas nela.
        const { stdout: cherryOutput } = await execFileAsync('git', ['cherry', baseCommit, member.requestedCommit], { cwd: path, encoding: 'utf8' })
        const commitRange = cherryOutput
          .split('\n')
          .map(line => line.trim().split(/\s+/))
          .filter(parts => parts[0] === '+' && /^[a-f0-9]{7,64}$/i.test(parts[1] ?? ''))
          .map(parts => parts[1])
          .filter((value): value is string => Boolean(value))
        for (const c of commitRange) {
          if (!allCommitsToCherryPick.some(entry => entry.commit === c)) {
            allCommitsToCherryPick.push({ memberIndex: member.index, taskId: member.taskId, databaseTaskId: member.databaseTaskId, commit: c })
          }
        }
      }
      // Cherry-pick por membro: ao falhar com conflito real, aborta SOMENTE o
      // commit em conflito, remove todos os demais commits do mesmo membro da
      // fila e continua com os membros compatíveis.
      const skippedMemberIndexes = new Set<number>()
      for (const entry of allCommitsToCherryPick) {
        if (skippedMemberIndexes.has(entry.memberIndex)) continue
        await this.operationState.recover(path)
        try {
          await execFileAsync('git', ['cherry-pick', entry.commit], { cwd: path })
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error)
          if (errorMessage.includes('empty')) {
            await execFileAsync('git', ['cherry-pick', '--skip'], { cwd: path })
            continue
          }
          // Diagnóstico capturado com os conflict stages (:1:/:2:/:3:) ainda
          // intactos: skipNoopCherryPickConflict resolve os caminhos com
          // `checkout --ours` + `git add`, o que apaga esses stages. No git
          // real, rodar o noop ANTES do diagnóstico fazia o auto-renumber de
          // journal receber `conflictFiles` vazio e nunca disparar — o membro
          // era isolado por colisão de índice de migration (incidente
          // task-p2-1047: os testes unitários com git mockado não reproduziam
          // a destruição de estado).
          let conflictFiles: string[] = []
          try {
            const { stdout: diffOutput } = await execFileAsync('git', ['diff', '--name-only', '--diff-filter=U'], { cwd: path, encoding: 'utf8' })
            conflictFiles = diffOutput.split('\n').map(f => f.trim()).filter(Boolean)
          } catch { /* best-effort */ }
          // Colisão de índice de migration (5 casos em 2026-10-23): quando o
          // conflito é somente nos arquivos de índice do mesmo diretório de
          // migrations (_journal.json e, desde o incidente b3593/task-p16-1157
          // em 2026-11-29, também o `meta/NNNN_snapshot.json` add/add gerado
          // pela MESMA colisão de índice), renumera automaticamente a migration
          // do membro para o próximo índice livre e continua o lote. O snapshot
          // conflitante é materializado com `checkout --theirs` antes do rename
          // (o autoResolve o renumera junto com o .sql). Qualquer outro arquivo
          // em conflito mantém o isolamento normal do membro.
          const migrationIndexConflict = isMigrationIndexOnlyConflict(conflictFiles)
          if (migrationIndexConflict && entry.taskId && await this.autoResolveMigrationJournalConflicts(path, conflictFiles, batchId, entry.taskId, entry.commit)) {
            continue
          }
          // Hotspots aditivos (tarefa motor-hotspot-merge-deterministico): com a
          // flag ligada e TODOS os arquivos em conflito na lista de hotspots,
          // funde hunks puramente aditivos de forma determinística e segue o
          // lote. Precisa rodar ANTES do skipNoopCherryPickConflict (que destrói
          // os conflict stages :1:/:2:/:3: — lição task-p2-1047) e DEPOIS do
          // auto-renumber de journal. Qualquer recusa → false e o fluxo de
          // isolamento em conflito REAL abaixo segue exatamente como hoje.
          if (entry.taskId && await this.tryDeterministicHotspotMerge(path, conflictFiles, batchId, entry)) {
            continue
          }
          if (await this.skipNoopCherryPickConflict(path)) {
            // O patch pode conflitar apenas porque a base já contém o
            // resultado final por outra sequência de commits. Nesse caso,
            // preservar a base é equivalente a um cherry-pick vazio.
            // Conflito noop: ignora sem bloqueio ou análise.
            await execFileAsync('git', ['cherry-pick', '--skip'], { cwd: path })
            continue
          }
          // Conflito REAL: aborta SOMENTE o cherry-pick em conflito (não o worktree inteiro)
          await execFileAsync('git', ['cherry-pick', '--abort'], { cwd: path }).catch(() => {
            // Fallback: se cherry-pick --abort falhar, tenta limpar o estado
            return this.operationState.recover(path)
          })
          // Se temos metadados do membro, isolar; se não, propagar erro (legacy)
          if (entry.taskId) {
            conflicts.push({
              index: entry.memberIndex,
              taskId: entry.taskId,
              databaseTaskId: entry.databaseTaskId,
              conflictFiles,
              conflictExcerpt: errorMessage.slice(0, 500),
              taskCommit: entry.commit,
            })
            skippedMemberIndexes.add(entry.memberIndex)
          } else {
            // Sem metadados de membro (chamada legacy): comportamento antigo
            if (await this.operationState.detect(path)) await this.operationState.recover(path)
            throw error
          }
        }
      }
      // Se todos os membros conflitaram, não há sentido em npm ci
      if (normalizedMembers.length > 0 && skippedMemberIndexes.size === normalizedMembers.length) {
        const { stdout: composed } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path, encoding: 'utf8' })
        return { path, commit: composed.trim(), conflicts }
      }
      // Guarda anti-violação de worktree (incidente 2026-12-03): o worktree do
      // lote é legítimo (.git arquivo), mas se a resolução de path regredir à
      // pasta base — ou se node_modules for symlink para fora — o npm ci é
      // recusado ANTES do spawn, com erro tipado (nunca silencioso).
      await assertSafeNpmDirectory(path, { command: 'npm ci (composição do lote de deploy)', extraBasePaths: [repo] })
      await execFileAsync('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund'], { cwd: path })
      // O motor-v3 só existe na biblioteca global; outros projetos não têm esse subdiretório.
      const motorV3Path = `${path}/projects/gerenteagentes/motor-v3`
      try {
        await execFileAsync('test', ['-d', motorV3Path])
        await assertSafeNpmDirectory(motorV3Path, { command: 'npm ci (motor-v3 no lote de deploy)', extraBasePaths: [repo] })
        await execFileAsync('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund'], { cwd: motorV3Path })
      } catch (error) {
        // Violação de worktree NUNCA é tolerada como "projeto sem motor-v3".
        if (isWorktreeViolation(error)) throw error
        // Diretório não existe (projeto que não é a biblioteca) — pular npm ci do motor-v3
      }
      const { stdout: composed } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path, encoding: 'utf8' })
      return { path, commit: composed.trim(), conflicts }
    } catch (error) {
      await this.removeComposedWorktree(repo, path)
      throw error
    }
  }

  /**
   * GF11 (subtarefa 3): composição de lote de bloco pelo merge ÚNICO
   * `feat/<slug> → base` (`--no-ff`), em vez de cherry-picks. Integridade do
   * bloco (§5): nunca divide — ou o bloco inteiro mergeia, ou o lote falha
   * fail-closed sem tocar a base.
   *
   * Fluxo:
   * 1. Fonte do merge pelo padrão GF6/GF8: fetch best-effort de
   *    `origin feat/<slug>` → ref remota rastreada (race-safe); sem origin, degrada para a ref local
   *    `feat/<slug>` (nenhuma exceção no modo degradado).
   * 2. Contenção de cada `requested_commit` membro na feat
   *    (`git merge-base --is-ancestor`). Ausência → evento estruturado
   *    `block_batch_missing_commit` + recusa do lote ANTES de qualquer
   *    worktree/merge: a base não é tocada.
   * 3. Sync origin/base (padrão `syncBaseBranchWithOrigin`) e worktree
   *    destacado na base.
   * 4. `git merge --no-ff <feat>` resultando em UM merge commit M. Conflito →
   *    `merge --abort`, worktree removido, evento estruturado
   *    `block_batch_merge_conflict`; NUNCA isola membro (bloco não se divide).
   * 5. `npm ci` no worktree (workspace do gate) — mesma mecânica do composeBatch.
   *
   * Retorna o mesmo shape do composeBatch (`conflicts` sempre vazio: conflito de
   * bloco falha fechado, não isola). `setBatchPrepared(expected_commit=M,
   * workspace=M)`, enqueue do gate do conjunto com a união deduplicada de
   * comandos e o restante do pipeline permanecem no dispatch, intactos.
   */
  private async composeBlockBatch(
    repoPath: string,
    baseBranch: string,
    batchId: string,
    slug: string,
    members: Array<{ requestedCommit: string; taskId: string }>,
  ): Promise<{ path: string; commit: string; conflicts: MemberConflictResult[] }> {
    // Slug inválido nunca toca o git (whitelist da GF4 — mesma da linhagem GF6).
    const featureSlug = normalizeFeatureSlug(slug, 'funcionalidade.slug')
    const branchRef = `feat/${featureSlug}`
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: repoPath, encoding: 'utf8' })
    const repo = stdout.trim()
    const path = `${repo}/.motor-v3-deploy-${batchId.replace(/[^a-zA-Z0-9_-]/g, '_')}`

    // 1. Fonte do merge: origin/feat/<slug> quando disponível; senão, ref local
    //    (degradação GF6/GF8 — fetch melhor esforço, nunca bloqueia).
    await execFileAsync('git', ['fetch', '--quiet', 'origin', branchRef], { cwd: repo, encoding: 'utf8', timeout: 120_000 })
      .catch(error => {
        console.warn(JSON.stringify({
          event: 'block_batch_feat_fetch_skipped', batchId, branchRef,
          detail: error instanceof Error ? error.message : String(error),
        }))
      })
    // Ref rastreada por-branch em vez de FETCH_HEAD (global, sobrescrevível
    // por fetch concorrente de outra branch — incidente 0e989d68, 2026-12-07).
    const originSha = await execFileAsync('git', ['rev-parse', '--verify', `refs/remotes/origin/${branchRef}`], { cwd: repo, encoding: 'utf8' })
      .then(result => result.stdout.trim()).catch(() => '')
    const localSha = await execFileAsync('git', ['rev-parse', '--verify', branchRef], { cwd: repo, encoding: 'utf8' })
      .then(result => result.stdout.trim()).catch(() => '')
    const featSha = /^[a-f0-9]{7,64}$/i.test(originSha) ? originSha : (/^[a-f0-9]{7,64}$/i.test(localSha) ? localSha : '')
    const featSource = featSha && featSha === originSha ? 'origin' : 'local'
    if (!featSha) {
      console.error(JSON.stringify({ event: 'block_batch_feature_missing', batchId, branchRef, detail: 'feat/<slug> não resolve nem em origin nem em ref local' }))
      throw new Error(`block_batch_feature_missing: ${branchRef} não encontrada para o lote do bloco ${batchId}`)
    }

    // 2. Contenção (fail-closed ANTES de worktree/merge): todo requested_commit
    //    do lote precisa estar na feat. Ausência = bloco inconsistente: recusa
    //    estruturada, sem tocar a base, sem isolar ninguém.
    const missing: Array<{ taskId: string; commit: string }> = []
    for (const member of members) {
      if (!/^[a-f0-9]{7,64}$/i.test(member.requestedCommit)) throw new Error(`Commit de integração inválido: ${member.requestedCommit}`)
      const contained = await execFileAsync('git', ['merge-base', '--is-ancestor', member.requestedCommit, featSha], { cwd: repo }).then(() => true, () => false)
      if (!contained) missing.push({ taskId: member.taskId, commit: member.requestedCommit })
    }
    if (missing.length > 0) {
      console.error(JSON.stringify({ event: 'block_batch_missing_commit', batchId, branchRef, featSha, missing }))
      for (const entry of missing) {
        await this.recordEvent(entry.taskId, 'block_batch_missing_commit', { batchId, commit: entry.commit, branchRef })
      }
      throw new Error(`block_batch_missing_commit: ${missing.length} membro(s) do bloco sem requested_commit em ${branchRef}: ${missing.map(entry => `${entry.taskId}@${entry.commit.slice(0, 12)}`).join(', ')}`)
    }

    try {
      // 3. Base sincronizada com origin (padrão incidente b3585) e worktree
      //    destacado na base — o merge nunca acontece no checkout principal.
      await this.syncBaseBranchWithOrigin(repo, baseBranch)
      await execFileAsync('git', ['worktree', 'add', '--detach', path, baseBranch], { cwd: repo })
      // HEAD da base após a sincronização: evidência exata do ponto onde o merge
      // do bloco aconteceu (persistida no diagnóstico de conflito — subtarefa 2).
      const baseSha = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path, encoding: 'utf8' })
        .then(result => result.stdout.trim()).catch(() => '')

      // 4. UM merge --no-ff para o bloco inteiro. Conflito nunca é isolamento de
      //    membro: primeiro tenta a fusão determinística já testada do
      //    composeBatch (hotspots puramente aditivos, tudo-ou-nada); sem
      //    resolução determinística completa, aborta limpo, emite evento
      //    estruturado com feat_sha/base_sha e falha o lote com orientação de
      //    resolução no diagnóstico (bloqueio canônico com instruções).
      await this.operationState.recover(path)
      let mergeResolved = true
      try {
        await execFileAsync('git', [
          'merge', '--no-ff', '-m', `motor-v3: deploy do bloco ${branchRef} (batch ${batchId})`, featSha,
        ], { cwd: path, encoding: 'utf8' })
      } catch (mergeError) {
        mergeResolved = false
        let conflictFiles: string[] = []
        try {
          const { stdout: diffOutput } = await execFileAsync('git', ['diff', '--name-only', '--diff-filter=U'], { cwd: path, encoding: 'utf8' })
          conflictFiles = diffOutput.split('\n').map(file => file.trim()).filter(Boolean)
        } catch { /* best-effort */ }
        if (conflictFiles.length > 0) {
          mergeResolved = await this.tryDeterministicBlockHotspotMerge(
            path, conflictFiles, batchId, branchRef, featSha, baseBranch, baseSha, members,
          )
        }
        if (!mergeResolved) {
          await execFileAsync('git', ['merge', '--abort'], { cwd: path }).catch(() => this.operationState.recover(path))
          const detail = mergeError instanceof Error ? mergeError.message : String(mergeError)
          console.error(JSON.stringify({ event: 'block_batch_merge_conflict', batchId, branchRef, featSha, baseSha, conflictFiles, detail: detail.slice(0, 500) }))
          for (const member of members) {
            await this.recordEvent(member.taskId, 'block_batch_merge_conflict', { batchId, branchRef, featSha, baseSha, conflictFiles })
          }
          throw new Error(buildBlockMergeConflictDiagnostico({ batchId, branchRef, featSha, baseBranch, baseSha, conflictFiles }))
        }
      }

      const { stdout: merged } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path, encoding: 'utf8' })
      const mergeCommit = merged.trim()
      if (!/^[a-f0-9]{7,64}$/i.test(mergeCommit)) throw new Error('Commit de merge do bloco inválido')

      // 5. Workspace do gate precisa de dependências — mesma mecânica (e a mesma
      //    guarda anti-violação de worktree) do composeBatch.
      await assertSafeNpmDirectory(path, { command: 'npm ci (composição do bloco de deploy)', extraBasePaths: [repo] })
      await execFileAsync('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund'], { cwd: path })
      const motorV3Path = `${path}/projects/gerenteagentes/motor-v3`
      try {
        await execFileAsync('test', ['-d', motorV3Path])
        await assertSafeNpmDirectory(motorV3Path, { command: 'npm ci (motor-v3 no bloco de deploy)', extraBasePaths: [repo] })
        await execFileAsync('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund'], { cwd: motorV3Path })
      } catch (error) {
        // Violação de worktree NUNCA é tolerada como "projeto sem motor-v3".
        if (isWorktreeViolation(error)) throw error
      }
      console.log(JSON.stringify({ event: 'block_batch_composed', batchId, branchRef, featSource, mergeCommit, memberCount: members.length }))
      return { path, commit: mergeCommit, conflicts: [] }
    } catch (error) {
      await this.removeComposedWorktree(repo, path)
      throw error
    }
  }

  /**
   * GF12/subtarefa-2 — fusão determinística de conflitos do merge ÚNICO do
   * bloco (`feat/<slug> → base`, `--no-ff`), reaproveitando a MESMA regra
   * testada do composeBatch: `AdditiveHotspotMerge` só funde inserções não
   * sobrepostas sobre a base (qualquer edição/deleção de linha torna o
   * conflito não-aditivo), restrita à lista `deploy_additive_hotspots` e sob o
   * gate `deterministic_hotspot_merge` — zero configuração nova, zero flag nova.
   *
   * Tudo-ou-nada: se qualquer arquivo em conflito não for hotspot puramente
   * aditivo (ou faltar stage :1 — add/add, modify/delete), nada é resolvido e o
   * chamador segue o caminho canônico (`merge --abort` + bloqueio explícito com
   * instruções). É proibido auto-merge que descarte linhas semânticas de outro
   * membro do bloco — daí a restrição às mesmas primitivas já cobertas por
   * teste do composeBatch.
   *
   * Não lança: qualquer erro devolve false (estado parcial é desfeito pelo
   * `merge --abort` do chamador, que limpa worktree e índice). Sucesso → o
   * commit de merge é criado com os dois pais originais (MERGE_HEAD garante
   * merge commit mesmo se a árvore resolvida coincidir com a da base) e a
   * auditoria sai em `block_hotspot_merged_deterministic` (log + recordEvent
   * por membro, best-effort como no hotspot do composeBatch).
   */
  private async tryDeterministicBlockHotspotMerge(
    path: string,
    conflictFiles: string[],
    batchId: string,
    branchRef: string,
    featSha: string,
    baseBranch: string,
    baseSha: string,
    members: Array<{ taskId: string }>,
  ): Promise<boolean> {
    if (typeof this.repository.isDeterministicHotspotMergeEnabled !== 'function'
      || typeof this.repository.additiveHotspotPaths !== 'function') return false
    let enabled: boolean
    let hotspots: string[]
    try {
      enabled = await this.repository.isDeterministicHotspotMergeEnabled()
      if (!enabled) return false
      hotspots = await this.repository.additiveHotspotPaths()
    } catch (error) {
      // Configuração ilegível não pode inventar resolução: segue bloqueio canônico.
      console.warn('[DeployConsumer] falha ao ler configuração de hotspots no bloco; seguindo com bloqueio:', error instanceof Error ? error.message : String(error))
      return false
    }
    if (hotspots.length === 0) return false
    const hotspotSet = new Set(hotspots)
    if (!conflictFiles.every(file => hotspotSet.has(file))) return false

    const mergedFiles: string[] = []
    try {
      for (const filePath of conflictFiles) {
        const showStage = async (stage: number): Promise<string | null> =>
          execFileAsync('git', ['show', `:${stage}:${filePath}`], { cwd: path, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 })
            .then(result => result.stdout)
            .catch(() => null)
        const [baseRaw, oursRaw, theirsRaw] = [await showStage(1), await showStage(2), await showStage(3)]
        // No merge do bloco: ours = base sincronizada, theirs = feat. Stage :1
        // ausente (add/add, modify/delete) é ambíguo para a primitiva → bloqueio.
        if (baseRaw === null || oursRaw === null || theirsRaw === null) return false
        if (detectAdditiveConflict(baseRaw, oursRaw, theirsRaw) !== 'puramente aditivo') return false
        const merged = mergeAdditive(baseRaw, oursRaw, theirsRaw)
        if (merged === null) return false
        await writeFile(`${path}/${filePath}`, merged)
        await execFileAsync('git', ['add', '--', filePath], { cwd: path })
        mergedFiles.push(filePath)
      }
      await execFileAsync('git', ['-c', 'core.editor=true', 'commit', '-m',
        `motor-v3: deploy do bloco ${branchRef} (batch ${batchId}) — hotspots aditivos resolvidos deterministicamente`,
      ], { cwd: path, encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true' } })
      console.log(JSON.stringify({
        event: 'block_hotspot_merged_deterministic', batchId, branchRef, featSha, baseBranch, baseSha,
        files: mergedFiles, members: members.map(member => member.taskId),
      }))
      for (const member of members) {
        await this.recordEvent(member.taskId, 'block_hotspot_merged_deterministic', { batchId, branchRef, files: mergedFiles })
      }
      return true
    } catch (error) {
      // Nunca deixa estado parcial: o chamador executa `merge --abort`, que desfaz
      // os `git add`/arquivos escritos e devolve o worktree ao estado da base.
      console.warn(JSON.stringify({
        event: 'block_hotspot_merge_failed', batchId, branchRef,
        resolvedBeforeFailure: mergedFiles,
        detail: error instanceof Error ? error.message : String(error),
      }))
      return false
    }
  }

  /**
   * Resolução automática de conflito de cherry-pick causado por colisão de
   * índice de migration (mesmo `_journal.json` e/ou `meta/NNNN_snapshot.json`
   * add/add —incidente b3593/task-p16-1157). Renomeia a migration do membro
   * para o próximo idx livre (arquivo .sql + snapshot + journal) e conclui o
   * cherry-pick. Caminhos de origem em conflito são materializados com
   * `checkout --theirs` antes do rename. Qualquer falha → aborta o pick e
   * devolve false para o fluxo normal de isolamento do membro.
   */
  private async autoResolveMigrationJournalConflicts(
    path: string,
    conflictFiles: string[],
    batchId: string,
    taskId: string,
    commit: string,
  ): Promise<boolean> {
    try {
      const journalFiles = conflictFiles.filter(file => /(^|\/)migrations\/meta\/_journal\.json$/.test(file))
      for (const journalPath of journalFiles) {
        const showStage = async (stage: number): Promise<string | null> =>
          execFileAsync('git', ['show', `:${stage}:${journalPath}`], { cwd: path, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 })
            .then(result => result.stdout)
            .catch(() => null)
        const [baseRaw, oursRaw, theirsRaw] = [await showStage(1), await showStage(2), await showStage(3)]
        const merged = mergeJournals(oursRaw, baseRaw, theirsRaw)
        if (!merged) return false
        const metaDir = dirname(journalPath)
        const migrationsDir = dirname(metaDir)
        for (const rename of merged.renames) {
          const oldPrefix = /^(\d+)/.exec(rename.from)?.[1] ?? String(rename.oldIdx).padStart(4, '0')
          const newPrefix = String(rename.newIdx).padStart(4, '0')
          // Pares [origem, destino, opcional]. O snapshot é OPCIONAL: as
          // migrations manuais do gerenteagentes não geram snapshot desde
          // 0018; exigir o arquivo fazia a renumeração devolver false e o
          // membro era isolado mesmo com colisão trivialmente resolvível
          // (incidente task-p2-1047).
          const pairs: Array<[string, string, boolean]> = [
            [`${migrationsDir}/${rename.from}.sql`, `${migrationsDir}/${rename.to}.sql`, false],
            [`${metaDir}/${oldPrefix}_snapshot.json`, `${metaDir}/${newPrefix}_snapshot.json`, true],
          ]
          for (const [oldPath, newPath, optional] of pairs) {
            if (oldPath === newPath) continue
            // Conflito add/add no caminho de origem (ex.: dois membros do lote
            // criam migrations com o mesmo índice e o MESMO snapshot
            // `meta/NNNN_snapshot.json` — incidente b3593/task-p16-1157): o
            // arquivo em disco contém marcadores de conflito e um rename
            // simples levaria essa sujeira para o destino E apagaria o snapshot
            // da acumulação. Grava o conteúdo do membro (stage :3:) direto no
            // destino renumerado e restaura o conteúdo da acumulação
            // (stage :2:) na origem via `checkout --ours`.
            const unmerged = await execFileAsync('git', ['ls-files', '--unmerged', '--', oldPath], { cwd: path, encoding: 'utf8' })
              .then(result => result.stdout.trim().length > 0).catch(() => false)
            const theirsRaw = unmerged
              ? await execFileAsync('git', ['show', `:3:${oldPath}`], { cwd: path, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 })
                .then(result => result.stdout).catch(() => null)
              : null
            const oursRaw = unmerged
              ? await execFileAsync('git', ['show', `:2:${oldPath}`], { cwd: path, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 })
                .then(result => result.stdout).catch(() => null)
              : null
            if (theirsRaw !== null && oursRaw !== null) {
              if (existsSync(`${path}/${newPath}`)) {
                // Alvo ocupado: renumeração não é segura; deixa o isolamento agir.
                return false
              }
              await writeFile(`${path}/${newPath}`, theirsRaw)
              await execFileAsync('git', ['checkout', '--ours', '--', oldPath], { cwd: path }).catch(() => undefined)
              continue
            }
            if (optional && !existsSync(`${path}/${oldPath}`)) continue
            if (existsSync(`${path}/${newPath}`)) {
              // Alvo ocupado: renumeração não é segura; deixa o isolamento agir.
              return false
            }
            if (!existsSync(`${path}/${oldPath}`)) {
              // Arquivo esperado do membro ausente no worktree: estado inesperado.
              return false
            }
            await fsRename(`${path}/${oldPath}`, `${path}/${newPath}`)
          }
        }
        await writeFile(`${path}/${journalPath}`, `${JSON.stringify(merged.journal, null, 2)}\n`)
        await execFileAsync('git', ['add', '-A', '--', migrationsDir], { cwd: path })
      }
      // A resolução pode esvaziar o efeito líquido do pick (ex.: commit que só
      // ajustava o `when` de uma migration já renumerada no lote): o
      // `--continue` falharia com "previous cherry-pick is now empty" e o
      // catch abortaria o membro inteiro. Detecta índice idêntico ao HEAD e
      // pula o pick como noop (mesma semântica do skipNoopCherryPickConflict).
      const noopAfterResolve = await execFileAsync('git', ['diff', '--cached', '--quiet', 'HEAD'], { cwd: path }).then(() => true, () => false)
      if (noopAfterResolve) {
        await execFileAsync('git', ['cherry-pick', '--skip'], { cwd: path })
        console.log(JSON.stringify({
          event: 'migration_journal_noop_skipped',
          batchId,
          taskId,
          commit,
          journals: journalFiles,
        }))
        return true
      }
      await execFileAsync('git', ['-c', 'core.editor=true', 'cherry-pick', '--continue'], {
        cwd: path,
        env: { ...process.env, GIT_EDITOR: 'true' },
      })
      console.log(JSON.stringify({
        event: 'migration_journal_auto_renumbered',
        batchId,
        taskId,
        commit,
        journals: journalFiles,
      }))
      return true
    } catch (error) {
      await execFileAsync('git', ['cherry-pick', '--abort'], { cwd: path }).catch(() => this.operationState.recover(path))
      console.error(JSON.stringify({
        event: 'migration_journal_auto_renumber_failed',
        batchId,
        taskId,
        commit,
        error: error instanceof Error ? error.message : String(error),
      }))
      return false
    }
  }

  /**
   * Tenta a fusão determinística de hotspots aditivos para o pick em conflito.
   * Dispara somente com a flag `deterministic_hotspot_merge` LIGADA e TODOS os
   * arquivos em conflito dentro de `deploy_additive_hotspots`. Para cada
   * arquivo lê os stages :1:/:2:/:3: e aplica detect+merge da primitiva
   * AdditiveHotspotMerge; se todos fundirem, grava, `git add` e conclui o pick
   * (`--continue`, com `--skip` se o pick ficou vazio — mesma semântica do
   * auto-renumber de journal). QUALQUER recusa (flag off, arquivo fora de
   * hotspot, não-aditivo, ambíguo, erro de git) aborta o pick e devolve false:
   * o chamador cai no fallback EXATO do isolamento de membro atual.
   *
   * Retorna false sem abortar quando não havia pick em conflito a resolver
   * (flag off / nenhum hotspot): nesse caso é o skipNoop que assume em seguida.
   */
  private async tryDeterministicHotspotMerge(
    path: string,
    conflictFiles: string[],
    batchId: string,
    entry: { memberIndex: number; taskId: string; databaseTaskId: number; commit: string },
  ): Promise<boolean> {
    if (conflictFiles.length === 0) return false
    if (typeof this.repository.isDeterministicHotspotMergeEnabled !== 'function'
      || typeof this.repository.additiveHotspotPaths !== 'function') return false
    let enabled = false
    let hotspots: string[] = []
    try {
      enabled = await this.repository.isDeterministicHotspotMergeEnabled()
      if (!enabled) return false
      hotspots = await this.repository.additiveHotspotPaths()
    } catch (error) {
      // Configuração ilegível não pode derrubar o lote: trata como desligado.
      console.warn('[DeployConsumer] falha ao ler configuração de hotspots; seguindo com isolamento:', error instanceof Error ? error.message : String(error))
      return false
    }
    if (hotspots.length === 0) return false

    const hotspotSet = new Set(hotspots)
    if (!conflictFiles.every(file => hotspotSet.has(file))) return false

    let abortedCleanly = false
    const abortPick = async (): Promise<void> => {
      if (abortedCleanly) return
      abortedCleanly = true
      await execFileAsync('git', ['cherry-pick', '--abort'], { cwd: path }).catch(async () => { await this.operationState.recover(path) })
    }

    try {
      const mergedFiles: string[] = []
      for (const filePath of conflictFiles) {
        const showStage = async (stage: number): Promise<string | null> =>
          execFileAsync('git', ['show', `:${stage}:${filePath}`], { cwd: path, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 })
            .then(result => result.stdout)
            .catch(() => null)
        const [baseRaw, oursRaw, theirsRaw] = [await showStage(1), await showStage(2), await showStage(3)]
        // Stage :1: ausente = conflito não é três-vias comum (add/add ou
        // modify/delete) → ambíguo para a primitiva; delega ao fallback.
        if (baseRaw === null || oursRaw === null || theirsRaw === null) {
          await abortPick()
          return false
        }
        if (detectAdditiveConflict(baseRaw, oursRaw, theirsRaw) !== 'puramente aditivo') {
          await abortPick()
          return false
        }
        const merged = mergeAdditive(baseRaw, oursRaw, theirsRaw)
        if (merged === null) {
          await abortPick()
          return false
        }
        await writeFile(`${path}/${filePath}`, merged)
        await execFileAsync('git', ['add', '--', filePath], { cwd: path })
        mergedFiles.push(filePath)
      }
      // O merge pode esvaziar o efeito líquido do pick (as inserções do membro
      // já estavam no lado ours por um membro anterior do lote): tratar como
      // noop com --skip, mesma semântica do autoResolve de journal.
      const noopAfterMerge = await execFileAsync('git', ['diff', '--cached', '--quiet', 'HEAD'], { cwd: path }).then(() => true, () => false)
      if (noopAfterMerge) {
        await execFileAsync('git', ['cherry-pick', '--skip'], { cwd: path })
      } else {
        await execFileAsync('git', ['-c', 'core.editor=true', 'cherry-pick', '--continue'], {
          cwd: path,
          env: { ...process.env, GIT_EDITOR: 'true' },
        })
      }
      // Auditoria (item 5 da tarefa): log estruturado + evento na tarefa com
      // arquivos/membros. recordEvent é best-effort por contrato.
      console.log(JSON.stringify({
        event: 'hotspot_merged_deterministic',
        batchId,
        taskId: entry.taskId,
        commit: entry.commit,
        files: mergedFiles,
        members: [entry.taskId],
        noopSkipped: noopAfterMerge,
      }))
      await this.recordEvent(entry.taskId, 'hotspot_merged_deterministic', {
        batchId,
        commit: entry.commit,
        files: mergedFiles,
        members: [entry.taskId],
        noopSkipped: noopAfterMerge,
      })
      return true
    } catch (error) {
      await abortPick()
      console.error(JSON.stringify({
        event: 'hotspot_deterministic_merge_failed',
        batchId,
        taskId: entry.taskId,
        commit: entry.commit,
        error: error instanceof Error ? error.message : String(error),
      }))
      return false
    }
  }

  private async skipNoopCherryPickConflict(path: string): Promise<boolean> {
    try {
      const { stdout: conflicts } = await execFileAsync('git', ['diff', '--name-only', '--diff-filter=U'], { cwd: path, encoding: 'utf8' })
      const unmergedPaths = conflicts.split('\n').map(f => f.trim()).filter(Boolean)
      if (unmergedPaths.length === 0) return false

      // Resolver cada caminho individualmente para tolerar conflitos modify/delete
      for (const filePath of unmergedPaths) {
        try {
          // Tenta checkout --ours: preserva a versão "ours" do arquivo
          await execFileAsync('git', ['checkout', '--ours', '--', filePath], { cwd: path })
        } catch {
          // Se falhar (arquivo não existe em ours = conflito modify/delete),
          // preserva a remoção com git rm
          await execFileAsync('git', ['rm', '--', filePath], { cwd: path })
        }
      }

      await execFileAsync('git', ['add', '--update', '--', '.'], { cwd: path })
      return execFileAsync('git', ['diff', '--cached', '--quiet', 'HEAD'], { cwd: path }).then(() => true, () => false)
    } catch {
      // Falha inesperada na resolução noop: degrada para false (conflito real)
      // e permite que composeBatch isole o membro sem derrubar o batch inteiro
      return false
    }
  }

  private async removeComposedWorktree(repoPath: string, path: string): Promise<void> {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: repoPath, encoding: 'utf8' }).catch(() => ({ stdout: repoPath }))
    await execFileAsync('git', ['worktree', 'remove', '--force', path], { cwd: stdout.trim() }).catch(() => undefined)
  }

  /** Catálogo decide a action; as invariantes adicionais continuam nas primitives. */
  private async govern(operationId: string, message: QueueMessage, expectedAction: string): Promise<boolean> {
    if (!this.commandPolicies) return true
    const governed = await this.commandPolicies.findByMessageType(message.type)
    const decision = new CommandPolicyResolver().decide(governed?.command, governed?.policies ?? [], { paused: false, terminal: false, blocked: false, subtaskCount: 0, analysisClaimed: false })
    if (decision.kind !== 'execute' || decision.policy.actionCode !== expectedAction) {
      await this.log(operationId, 2, 'rejected', 'rejected', message, { commandCode: decision.command?.code, policyCode: decision.kind === 'execute' ? decision.policy.code : undefined, reasonCode: decision.kind === 'reject' ? decision.reasonCode : 'unexpected_deploy_action' })
      return false
    }
    await this.log(operationId, 2, 'decision', 'executed', message, { commandCode: decision.command.code, policyCode: decision.policy.code, policyVersion: decision.policy.version, actionCode: decision.policy.actionCode })
    return true
  }

  private async reject(operationId: string, message: QueueMessage, reasonCode: string): Promise<void> { await this.log(operationId, 99, 'rejected', 'rejected', message, { commandCode: 'C10_DEPLOY_REQUESTED', policyCode: 'P10_DEPLOY_IF_ELIGIBLE', actionCode: 'A30_ACCEPT_DEPLOY_REQUEST', reasonCode }) }
  private async block(operationId: string, message: QueueMessage, reasonCode: string, detail: string): Promise<void> { await this.repository.blockTask(message.taskId, reasonCode, detail, message); await this.log(operationId, 99, 'failed', 'failed', message, { actionCode: 'A30_ACCEPT_DEPLOY_REQUEST', reasonCode, result: { error: detail } }) }
  private async log(operationId: string, sequence: number, phase: OperationPhase, outcome: OperationOutcome, message: QueueMessage, extra: Record<string, unknown>): Promise<void> { await this.logger?.append({ operationId, sequence, phase, outcome, messageId: message.messageId, messageType: message.type, correlationId: message.correlationId, causationId: message.causationId, taskId: message.taskId, ...(extra as any) }) }

  /** Auditoria best-effort: indisponibilidade do quadro não interrompe deploy. */
  private async recordEvent(taskId: string, event: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.taskEvents?.record(taskId, event, 'motor', payload)
    } catch (error) {
      console.warn(`[Motor v3] Falha ao registrar ${event}:`, error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * GAP 1 — resultado da subtarefa apontando para caminho real do artefato.
   *
   * O resgate do cleanup pós-deploy só escrevia o mapeamento sourcePath →
   * artifactPath no operation log do deploy; o resultado persistido da
   * subtarefa continuava apontando para o caminho morto do worktree (foi
   * exatamente o incidente isas-mt-06/1493). Como o DeployConsumer não
   * escreve diretamente no resultado da subtarefa, registramos aqui uma
   * anotação persistente via mesmo `TaskEventSink` usado por `recordEvent`
   * (evento `subtask.artifacts_salvaged`, subtaskId inferido do worktree de
   * origem). O evento é a ponte para o resultado real ficar associado ao
   * caminho persistente (GAP 3 na documentação). O alerta console.warn do
   * salvage permanece inalterado.
   */
  private inferSubtaskId(worktreePath: string): string | undefined {
    // Path padrão: {MOTOR_WORKTREE_ROOT}/<taskId>/<subtaskId>/<tentativa>
    const segments = worktreePath.split('/').filter(Boolean)
    return segments.length >= 2 ? segments[segments.length - 2] : undefined
  }

  private async recordArtifactsSalvaged(taskId: string, salvage: WorktreeCleanupReport['artifactSalvage'][number], subtaskId: string | undefined): Promise<void> {
    if (!this.taskEvents) return
    if (subtaskId == null || salvage.files.length === 0) return
    try {
      await this.taskEvents.record(taskId, 'subtask.artifacts_salvaged', 'motor', {
        worktreePath: salvage.worktreePath,
        artifactRoot: salvage.artifactRoot,
        salvaged: salvage.files.map(file => ({ sourcePath: file.sourcePath, artifactPath: file.artifactPath })),
        errors: salvage.errors.length > 0 ? salvage.errors : undefined,
      })
    } catch (error) {
      console.warn(`[Motor v3] Falha ao anotar artefatos resgatados da subtarefa ${subtaskId}:`, error instanceof Error ? error.message : String(error))
    }
  }
}
