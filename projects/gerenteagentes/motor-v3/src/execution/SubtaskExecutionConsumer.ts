import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { buildPathRestrictionBriefing, buildUrgentPathRestrictionBriefing, registerBaseRepositoryPath } from '../shared/worktreeGuard.js'
import { hasEnvironmentFailureSignature } from '../shared/failureSignature.js'
import { buildCompletionKindBriefing, completionKindProtocolGuard } from '../shared/completionKindBriefing.js'
import { DEV_UNCERTAINTY_INSTRUCTION } from '../shared/devUncertaintyInstruction.js'
import type { QueueMessage } from '../queue/QueueMessage.js'
import type { OperationLogEntry, OperationLogger } from '../commands/OperationLogger.js'
import type { PrimitiveContext } from '../primitives/types.js'
import type { DevelopmentPrompt, WorkerLauncher, WorkerResult } from '../worker-launcher/WorkerLauncher.js'
import type { MySqlDevelopmentExecutionRepository, SubtaskExecutionContext } from './DevelopmentExecutionRepository.js'
import { GitWorktreePreparer, IntegrationBaseSyncConflictError, IntegrationBranchMissingError, StaleIntegrationSeedError } from './GitWorktreePreparer.js'
import type { PreparedWorktree, IntegrationWorktreeStatus } from './GitWorktreePreparer.js'
import { resolveTaskLineageBase, type TaskLineageBase } from '../features/lineage-base.js'
import { computeWorkspaceStateFingerprint } from '../testing/workspaceStateFingerprint.js'
import type {
  BaselinePreflightRecovery,
  TestGateOrchestrator,
  TestRunPhase,
  TestRunResult,
  WorkspaceEnvironmentPreparer,
} from '../testing/index.js'
import type { ManagedDevelopmentPromptResolver } from '../analysis/ManagedDevelopmentPromptResolver.js'
import type { GovernedFailureHandler } from '../governance/GovernedFailureHandler.js'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../monitor/HumanNotifier.js'
import type { LoopAbortSignal } from './ReadLoopGuard.js'
import { buildSubtaskReviewRunner, createReviewWiringCallback } from '../review/reviewWiring.js'
import { isSubtaskReviewEnabled } from '../review/reviewFlags.js'
import type { AnalystReviewCallback, EscalationCapacityHook } from '../worker-launcher/WorkerLauncher.js'
import { derivePairProvider, orderChainFromReserved } from './ProviderCapacity.js'
import { resolveLocalMissionBudgetMs } from '../shared/localMissionBudget.js'

/** Interface estrutural do registry de guardrail vista pelo consumidor. */
export interface SubtaskLoopGuardRegistry {
  snapshot(sessionKey?: string | null): { toolResultCharsTotal: number; estimatedPromptTokensMax: number | null } | null
  finalizeRun(sessionKey?: string | null): void
}

export const SUBTASK_EXECUTION_REQUESTED = 'SUBTASK_EXECUTION_REQUESTED'

/**
 * ReasonCode/razão de adiamento do transitório de criação de sessão DEV
 * (task-p2-1281/2159, bloqueio 5308). Cópias adiadas carregam este valor em
 * `payload.deferReason`; a partir do 2º ciclo o reason ganha sufixo `#cN`
 * (reinicia a contagem cumulativa do `deferExecutionMessage` com backoff maior).
 */
const DEVELOPMENT_SESSION_CREATE_TRANSIENT = 'development_session_create_transient'

/**
 * ReasonCode/razão de adiamento do transitório de criação de sessão na lane de
 * baseline/preflight (bloqueio 5370, 2026-12-24): o 503 do link
 * console↔gateway ao abrir a sessão do baseline_fix não é baseline vermelho.
 * Contador próprio (reason distinto) para não misturar orçamento com a lane DEV.
 */
const BASELINE_SESSION_CREATE_TRANSIENT = 'baseline_session_create_transient'

/** Extrai o número do ciclo de adiamento do `deferReason` (ausente/sem sufixo = 1). */
function parseCreateTransientCycle(
  deferReason: string | null | undefined,
  prefix: string = DEVELOPMENT_SESSION_CREATE_TRANSIENT,
): number {
  if (!deferReason || !deferReason.startsWith(prefix)) return 1
  const match = /#c(\d+)$/.exec(deferReason)
  if (!match) return 1
  const value = Number(match[1])
  return Number.isInteger(value) && value >= 1 ? value : 1
}

/**
 * Porta de trava de deploy vista pelo consumidor. A lane urgente (Fase B)
 * adiciona acquire/release/owner; implementações legadas (doubles de testes)
 * podem não ter os opcionais — nesse caso a urgente falha explicitamente,
 * nunca cai silenciosamente no fluxo normal.
 */
export interface SubtaskDeployLockPort {
  isDeployLocked(): Promise<boolean>
  requeueForDeployRetry(message: QueueMessage, reason: string): Promise<void>
  /** Reentrante para o MESMO owner (contrato de DeployRepository.acquireDeployLock). */
  acquireDeployLock?(owner: string, reason: string): Promise<boolean>
  releaseDeployLock?(owner: string): Promise<void>
  getDeployLockOwner?(): Promise<string | null>
}

const EXTERNAL_OPERATION_EVIDENCE = /(?:^|\n)\s*(?:O que foi feito|What was done|Como verificar|How to verify)\s*:\s*([\s\S]*?)(?=\n\s*(?:O que foi feito|What was done|Como verificar|How to verify)\s*:|\n\s*::DONE::|$)/gi
const PATH_TOKEN = /(?:^|[\s`"'([{])((?:\.{0,2}\/|\/)?[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+~-]+)*\.[A-Za-z0-9][A-Za-z0-9_-]*)(?=$|[\s`"'\])},;:])/g

/** Extrai somente referências com extensão das linhas de evidência exigidas. */
export function extractExternalOperationPaths(response: string): string[] {
  const paths = new Set<string>()
  for (const section of response.matchAll(EXTERNAL_OPERATION_EVIDENCE)) {
    for (const match of section[1]?.matchAll(PATH_TOKEN) ?? []) {
      const candidate = match[1]
      if (!candidate || candidate.startsWith('http://') || candidate.startsWith('https://')) continue
      paths.add(candidate)
    }
  }
  return [...paths]
}

/**
 * GF6: base de linhagem efetiva do contexto de execução. Com vínculo de
 * funcionalidade devolve `feat/<slug>` (o chamador passa ao preparer e
 * preserva a base da entidade como fallback explícito); sem vínculo devolve
 * null e o fluxo segue idêntico ao histórico.
 */
function lineageBaseFor(execution: SubtaskExecutionContext): TaskLineageBase | null {
  return resolveTaskLineageBase({
    funcionalidadeId: execution.funcionalidadeId,
    funcionalidadeSlug: execution.funcionalidadeSlug,
    baseBranch: execution.baseBranch,
  })
}

export class SubtaskExecutionConsumer {
  private readonly deployLock?: SubtaskDeployLockPort

  constructor(
    private readonly repository: MySqlDevelopmentExecutionRepository,
    private readonly worktrees: GitWorktreePreparer,
    private readonly worker: Pick<WorkerLauncher, 'executeTask' | 'recoverCompletedTask'>,
    private readonly consoleApi: { releaseLocalOwnership?: (sessionId: string | undefined) => void } | unknown,
    private readonly db: unknown,
    private readonly operationLogger?: OperationLogger,
    private readonly testGate?: TestGateOrchestrator,
    private readonly environmentPreparer?: WorkspaceEnvironmentPreparer,
    private readonly baselineRecovery?: BaselinePreflightRecovery,
    deployLock?: SubtaskDeployLockPort,
    private readonly promptResolver?: ManagedDevelopmentPromptResolver,
    private readonly governedFailureHandler?: GovernedFailureHandler,
    private readonly taskEvents?: TaskEventSink,
    private readonly humanNotifier?: MonitorHumanNotifier,
    private readonly loopGuards?: SubtaskLoopGuardRegistry,
  ) {
    this.deployLock = deployLock
  }

  async handle(message: QueueMessage): Promise<void> {
    if (message.type !== SUBTASK_EXECUTION_REQUESTED) return
    const receivedAt = Date.now()

    // Deploy atômico: verifica se o lock de deploy está ativo antes de processar.
    // Se locked, loga 'deploy_in_progress' e reenfileira com delay de 30s.
    if (this.deployLock) {
      const locked = await this.deployLock.isDeployLocked()
      if (locked) {
        // Modo urgente (Fase B): a reentrega da PRÓPRIA tarefa urgente não pode
        // ser barrada pelo lock que ela mesma detém (sem isso, um redispatch da
        // fila morreria em requeue eterno — deadlock por autoexclusão). Donos
        // externos (batch de deploy ou outra urgente) continuam retidos, que é
        // justamente a barreira de merges na base pedida pelo Alexandre.
        const owner = await this.deployLock.getDeployLockOwner?.() ?? null
        if (owner !== `urgente-${message.taskId}`) {
          const operationId = randomUUID()
          await this.log(operationId, 1, message, { phase: 'rejected', outcome: 'skipped', reasonCode: 'deploy_in_progress' })
          await this.deployLock.requeueForDeployRetry(message, 'deploy_in_progress')
          return
        }
      }
    }

    const subtaskId = Number(message.payload.subtaskId)
    if (!Number.isInteger(subtaskId) || subtaskId <= 0) throw new Error('SUBTASK_EXECUTION_REQUESTED sem subtaskId válido')
    await this.recordEvent(message.taskId, SUBTASK_EXECUTION_REQUESTED, { subtaskId, executionId: message.executionId })
    const operationId = randomUUID()
    await this.log(operationId, 1, message, { phase: 'received', outcome: 'executed', subtaskId })

    const execution = await this.repository.getExecutionContext(message.taskId, subtaskId)
    if (!execution) {
      await this.log(operationId, 2, message, { phase: 'rejected', outcome: 'skipped', subtaskId, reasonCode: 'subtask_not_running' })
      return
    }
    // Registra as bases conhecidas desta execução (namespaces host e container do
    // mesmo diretório físico) para a guarda anti-violação de worktree
    // (incidente 2026-12-03 — subtarefa 1740).
    registerBaseRepositoryPath(execution.repoPath)
    registerBaseRepositoryPath(execution.repoPathHost)
    // Duplicata de execução em andamento: lease 'development' vivo com o MESMO
    // executionId (worker heartbeating). A cópia reentregue pela fila não pode
    // adiar nem criar sessão — o worker vivo é o dono do ciclo de vida da
    // subtarefa (incidente 2026-11-20 b3522/s1565: gêmeos reentregues queimaram
    // o orçamento de 40 adiamentos e terminaram a subtarefa enquanto a sessão
    // DEV 125b estava viva e com heartbeat). Se o processo reiniciou dentro da
    // janela do TTL, o lease é resíduo e o boot-recovery assume a reconciliação
    // (a sessão persistida pertence ao reconciliador) — descartar segue correto.
    const liveLease = await this.repository.getLiveDevelopmentLease?.(subtaskId)
    if (liveLease && liveLease.executionId === message.executionId) {
      await this.log(operationId, 2, message, {
        phase: 'rejected', outcome: 'skipped', subtaskId, reasonCode: 'duplicate_of_running_execution',
        result: { leaseExecutionId: liveLease.executionId },
      })
      return
    }
    // Gate "urgente em voo" no claim do desenvolvimento (task-p2-1278/2155,
    // itens 2 e 3): subtarefa NORMAL não inicia worker enquanto existir
    // urgente do mesmo projeto sem fato terminal. O park devolve a subtarefa
    // a pending + wait queue 'urgent_in_flight' (retomada level-triggered:
    // wake na conclusão da urgente + varredura do OrphanCapacityQueueReconciler).
    // A urgente é isenta (isenção por dono); sessão DEV viva não é parqueada —
    // a execução atual termina (item 3). Retorno false = nada parkado
    // (sem urgente em voo, dono urgente, ou worker vivo) e o fluxo segue.
    if (!execution.urgente) {
      const parkedUrgent = await this.repository.parkSubtaskForUrgentInFlight?.(execution, message) ?? false
      if (parkedUrgent) {
        await this.log(operationId, 2, message, {
          phase: 'rejected', outcome: 'skipped', subtaskId, reasonCode: 'urgent_in_flight',
          result: { queue: 'motor_execution_wait_queue', parked: true },
        })
        return
      }
    }
    // Após restart, a mensagem original pode ser reentregue pelo RabbitMQ.
    // A sessão persistida pertence ao reconciliador; não crie outro worker.
    if (await this.repository.hasActiveDevelopmentSession?.(subtaskId)) {
      await this.log(operationId, 2, message, {
        phase: 'rejected', outcome: 'skipped', subtaskId, reasonCode: 'development_session_recovery_owned',
      })
      await this.deferConflictingExecution(operationId, message, execution, 'development_session_recovery_owned')
      return
    }
    // Bloqueio 5466 / subtarefa 2605 (2026-12-31): sessão 'baseline_fix' ativa é
    // DONA do ciclo de vida da subtarefa — ela edita o worktree de integração sem
    // commitar e quem commita é persistBaselineCorrection, conduzida pelo
    // DevelopmentSessionRecoveryReconciler (que já varre purpose IN
    // ('development','baseline_fix')). A checagem acima só vê purpose
    // ='development' e por isso ignorava a 4291-equivalente: a reentrega pós-swap
    // abria execução paralela, rodava baseline sobre a working tree suja e
    // carimbava o commit limpo como verde. Aqui NÃO se cria sessão e NÃO se queima
    // tentativa: adiamento durável com motivo próprio até o reconciliador concluir
    // recoverBaselineFixSession + persistBaselineCorrection. Mensagens vindas do
    // próprio reconciliador (recoverBaselineFixSession reentra em handle() com
    // payload.recoveredSession=true, já sobre o commit limpo pós-commit) são o
    // caminho legítimo de conclusão e não se auto-bloqueiam.
    if (!message.payload.recoveredSession
      && await this.repository.hasActiveBaselineFixSession?.(subtaskId)) {
      await this.log(operationId, 2, message, {
        phase: 'rejected', outcome: 'skipped', subtaskId, reasonCode: 'baseline_fix_session_recovery_owned',
      })
      await this.deferConflictingExecution(operationId, message, execution, 'baseline_fix_session_recovery_owned')
      return
    }
    // Proteção contra recriação de sessão após DONE processado.
    // Se uma sessão foi concluída com sucesso nos últimos 10 minutos,
    // rejeita a mensagem em vez de criar nova sessão concorrente.
    if (await this.repository.hasRecentCompletedDevelopmentSession?.(subtaskId)) {
      await this.log(operationId, 2, message, {
        phase: 'rejected', outcome: 'skipped', subtaskId, reasonCode: 'development_session_already_completed',
      })
      await this.deferConflictingExecution(operationId, message, execution, 'development_session_already_completed')
      return
    }
    try {
      this.validateContext(execution)
    } catch (error) {
      await this.finishPreparationFailure(operationId, message, execution, error)
      return
    }

    // Cadeia de modelos DEV antes de qualquer preparação: cooldown integral é
    // espera de capacidade recuperável (subtarefa volta a pending, sem worktree
    // nem sessão DEV); ausência permanente de configuração segue terminal.
    // Propagação do par reservado pelo claim (spec politica-capacidade-
    // provider.md): a cadeia passa a COMEÇAR no par cuja cota foi contada, e o
    // fallback de erro em cascata mantém a ordem relativa dos demais. Mensagens
    // sem `reservedModel` (fluxos antigos) preservam o comportamento histórico.
    const models = orderChainFromReserved(
      await this.repository.getDevelopmentModelChain(execution.projectSlug),
      typeof message.payload.reservedModel === 'string' ? message.payload.reservedModel : null,
    )
    if (models.length === 0) {
      const availability = await this.repository.getDevelopmentModelAvailability?.(execution.projectSlug)
      if (availability && availability.enabledCount > 0 && availability.availableCount === 0) {
        const parked = await this.repository.parkSubtaskForModelCooldown?.(execution, message, availability.nextAvailableAt) ?? false
        await this.log(operationId, 2, message, {
          phase: 'rejected', outcome: 'skipped', subtaskId, reasonCode: 'dev_model_cooldown',
          result: { queue: 'motor_execution_wait_queue', parked, nextAvailableAt: availability.nextAvailableAt },
        })
        return
      }
      await this.finishExecutionFailure(
        operationId,
        message,
        execution,
        'Nenhum modelo DEV habilitado/configurado para o projeto (configuração ausente: sem registro tipo=DEV habilitado em project_model_selection)',
      )
      return
    }

    // ── Modo urgente (Fase B) ──────────────────────────────────────────────
    // Subtarefa sintética de tarefa urgente: sem integração/baseline/worktree.
    // O workspace É o diretório-base, sob a lock `urgente-<taskId>`, com gate
    // de qualidade mínimo (build+typecheck) e push feitos pelo Motor.
    if (execution.urgente) {
      await this.runUrgentLane(operationId, 2, message, execution, models, receivedAt)
      return
    }

    const noCode = ['analysis', 'no_code_change', 'external_operation'].includes(execution.completionKind ?? '')
    let baselineRunId: number | undefined
    let sequence = 2
    if (this.testGate && !noCode) {
      let integration
      try {
        // GF6: tarefa vinculada a funcionalidade → linhagem efetiva feat/<slug>;
        // sem vínculo, baseBranch segue exatamente como hoje.
        const lineage = lineageBaseFor(execution)
        integration = await this.worktrees.prepareIntegration({
          taskId: execution.taskId,
          repoPath: execution.repoPath,
          repoPathHost: execution.repoPathHost,
          projectLayout: execution.projectLayout,
          ...(lineage
            ? { baseBranch: lineage.lineageBranch, lineageFallbackBase: execution.baseBranch }
            : { baseBranch: execution.baseBranch }),
          // Sincroniza a linhagem com a base promovida ANTES do baseline: sem
          // isso a subtarefa é programada sobre um checkout sem os contratos que
          // outras tarefas já promoveram (loop worker_exhausted isas-mt-08/1497).
          subtaskId,
        })
        await this.log(operationId, sequence++, message, {
          phase: 'primitive', outcome: 'succeeded', subtaskId, primitiveCode: 'prepare_integration_worktree',
          result: {
            workspacePath: integration.integrationPath, branch: integration.integrationBranch, baseCommit: integration.baseCommit,
            ...(integration.lineageRef ? { lineageRef: integration.lineageRef } : {}),
          },
        })
        if (integration.lineage) {
          await this.log(operationId, sequence++, message, {
            phase: 'primitive', outcome: integration.lineage.status === 'skipped' ? 'skipped' : 'succeeded', subtaskId,
            primitiveCode: 'sync_task_lineage', reasonCode: integration.lineage.reason,
            result: { ...integration.lineage },
          })
        }
        sequence = await this.logWorktreeRecoveries(operationId, sequence, message, subtaskId, integration.recoveries ?? [])
        // Bloqueio 5466/s2605 — invariante de baseline limpo, ANTES de qualquer
        // preparação de ambiente/runBaseline sobre a integração: o test_run 3798
        // rodou 7469/7469 sobre a working tree suja da sessão baseline_fix e
        // carimbou o commit limpo `cacca72d` como verde → post_dev do worktree
        // derivado falso-positivo ("16 regressões novas", bloqueio #5466). A
        // sujeira aqui só sobrevive sem sessão baseline_fix ativa (a guarda da
        // subtarefa 1 adiou o caso com sessão ativa; a corrida residual entre a
        // guarda e o baseline é tratada dentro do próprio guard).
        const dirtyGuard = await this.refuseBaselineOnDirtyIntegration(
          operationId, sequence, message, execution, integration, subtaskId)
        if (dirtyGuard.blocked) return
        if (this.environmentPreparer) {
          const packages = await this.environmentPreparer.prepare(integration.integrationPath)
          await this.log(operationId, sequence++, message, {
            phase: 'primitive', outcome: 'succeeded', subtaskId, primitiveCode: 'prepare_test_environment', result: { packages },
          })
        }
      } catch (error) {
        // Conflito ao trazer a base promovida para a integração é trabalho de
        // monitor (merge/rebase + renumeração de migrations), não do dev: bloqueia
        // em preflight com motivo acionável em vez de queimar tentativas de
        // execução até worker_exhausted com "concluiu sem alterar o worktree".
        if (error instanceof IntegrationBaseSyncConflictError) {
          await this.finishPreflightBlock(operationId, sequence, message, execution, error.message)
          return
        }
        // Semente obsoleta (ref local atrás de origin/<base> sem caminho de
        // atualização segura): bloqueio acionável de preflight com wait_code
        // estável — não conta como falha de execução do dev (classe 3678/
        // 3680/3689-3692).
        if (error instanceof StaleIntegrationSeedError) {
          await this.finishPreflightBlock(operationId, sequence, message, execution,
            `stale_integration_seed: ${error.message} (wait_code=${error.waitCode})`)
          return
        }
        await this.finishPreparationFailure(operationId, message, execution, error)
        return
      }

      let baseline = await this.runBaseline(execution, subtaskId, integration, message)
      await this.log(operationId, sequence++, message, {
        phase: 'primitive', outcome: baseline.status === 'passed' ? 'succeeded' : 'executed', subtaskId,
        primitiveCode: 'run_test_baseline', result: { testRunId: baseline.id, status: baseline.status, failureCount: baseline.failures.length },
      })
      if (baseline.status !== 'passed' && this.isEnvironmentFailure(baseline) && this.environmentPreparer) {
        // Retry de ambiente também respeita o invariante de baseline limpo: a
        // preparação de ambiente roda `ensureCleanWorkspace` e podem existir
        // arquivos sujos no worktree de integração — nunca re-carimbar
        // `phase:'baseline'`/`commitSha=integration.baseCommit` sobre sujeira.
        const retryDirtyGuard = await this.refuseBaselineOnDirtyIntegration(
          operationId, sequence, message, execution, integration, subtaskId, 'baseline_environment_retry')
        if (retryDirtyGuard.blocked) return
        await this.environmentPreparer.prepare(integration.integrationPath)
        baseline = await this.runBaseline(execution, subtaskId, integration, message)
        await this.log(operationId, sequence++, message, {
          phase: 'primitive', outcome: baseline.status === 'passed' ? 'succeeded' : 'failed', subtaskId,
          primitiveCode: 'retry_environment_baseline', result: { testRunId: baseline.id, status: baseline.status, failureCount: baseline.failures.length },
        })
      }
      if (baseline.status !== 'passed') {
        if (this.isEnvironmentFailure(baseline)) {
          await this.routeBaselineFailure(execution, message, baseline,
            'O ambiente do baseline não pôde ser preparado automaticamente')
          await this.finishPreflightBlock(operationId, sequence, message, execution,
            `O ambiente do baseline não pôde ser preparado automaticamente: ${this.failureSummary(baseline)}`)
          return
        }
        if (!this.baselineRecovery) {
          await this.finishPreflightBlock(operationId, sequence, message, execution,
            `Baseline vermelho e recuperação pelo Monitor indisponível: ${this.failureSummary(baseline)}`)
          return
        }
        const recovered = await this.baselineRecovery.recover(execution, integration, baseline, message)
        await this.log(operationId, sequence++, message, {
          phase: 'primitive', outcome: recovered.success ? 'succeeded' : 'failed', subtaskId,
          primitiveCode: 'recover_baseline_before_development',
          result: { success: recovered.success, testRunId: recovered.baseline?.id, integrationCommit: recovered.integrationCommit, error: recovered.error },
        })
        // O timeout local não encerra o baseline-fix: a sessão já foi
        // persistida e o reconciliador fará o pós-processamento quando o
        // Console concluir o mesmo run remoto.
        if (recovered.sessionHandedOff) {
          await this.log(operationId, sequence++, message, {
            phase: 'completed', outcome: 'executed', subtaskId, reasonCode: 'baseline_fix_session_handed_off',
            result: { integrationPath: integration.integrationPath },
          })
          return
        }
        // Transitório de criação de sessão no preflight (bloqueio 5370): o 503
        // do link console↔gateway NÃO é baseline vermelho nem falha do dev —
        // adiamento durável via outbox, sem bloqueio e sem queimar tentativa.
        if (recovered.transientCreateFailure) {
          await this.handleBaselineCreateTransient(
            operationId, sequence + 1, message, execution, recovered.transientCreateFailure,
          )
          return
        }
        if (!recovered.success || !recovered.baseline) {
          await this.routeBaselineFailure(execution, message, baseline,
            recovered.error ?? 'Monitor não deixou o baseline verde')
          await this.finishPreflightBlock(operationId, sequence, message, execution,
            recovered.error ?? 'Monitor não deixou o baseline verde')
          return
        }
        baseline = recovered.baseline
      }
      baselineRunId = baseline.id
    }

    let workspace: PreparedWorktree
    try {
      const lineage = lineageBaseFor(execution)
      workspace = await this.worktrees.prepare({
        taskId: execution.taskId,
        subtaskId,
        repoPath: execution.repoPath,
        ...(lineage
          ? { baseBranch: lineage.lineageBranch, lineageFallbackBase: execution.baseBranch }
          : { baseBranch: execution.baseBranch }),
      })
      // Bloqueio 5489/s2632 — noCode COM gate configurado também prepara o
      // ambiente ANTES do dispatch. Sem isto, a suíte do monorepo roda sem os
      // node_modules da raiz e falha com "Cannot find package '@nestjs/common'"
      // (deps hoisted; mesma família do incidente 1902): o preparo sob demanda
      // dentro de `createDifferentialGateCallback` só acontece DENTRO do runGate,
      // tarde demais para o worker executar testes durante a própria sessão.
      // Com completion_kind analysis puro NÃO há testCommand/testGate: mantém-se
      // o comportamento atual (sem preparo extra — análise não paga esse custo).
      const hasConfiguredTestSurface = Boolean(
        String(execution.testCommand ?? '').trim()
        || String(execution.buildCommand ?? '').trim(),
      )
      if (this.environmentPreparer && (!noCode || hasConfiguredTestSurface)) {
        await this.environmentPreparer.prepare(workspace.path)
      }
    } catch (error) {
      // Se a branch de integração não existe (ambiente completamente perdido),
      // resetar subtarefas para pendente e tarefa para pronta
      if (error instanceof IntegrationBranchMissingError) {
        console.warn(`[Motor v3] Ambiente perdido para tarefa ${error.taskId}: branch ${error.branch} inexistente — resetando para pronta`)
        // Política automática de recuperação aceita, mas nunca silenciosa:
        // o repositório grava auditoria (causa + subtarefas reabertas) no
        // chat da tarefa na mesma transação do reset.
        await this.repository.resetTaskToReady(execution.taskId, error.message)
        await this.log(operationId, sequence++, message, {
          phase: 'primitive', outcome: 'failed', subtaskId,
          primitiveCode: 'prepare_worktree',
          result: { error: error.message, action: 'reset_to_ready' },
        })
        return
      }
      await this.finishPreparationFailure(operationId, message, execution, error)
      return
    }
    await this.repository.recordWorkspace(subtaskId, workspace.path, workspace.branch, workspace.baseCommit)
    await this.log(operationId, sequence++, message, {
      phase: 'primitive', outcome: 'succeeded', subtaskId, primitiveCode: 'prepare_worktree',
      result: { workspacePath: workspace.path, branch: workspace.branch, baseCommit: workspace.baseCommit },
    })
    sequence = await this.logWorktreeRecoveries(operationId, sequence, message, subtaskId, workspace.recoveries ?? [])

    const context: PrimitiveContext = {
      taskId: execution.taskId,
      databaseTaskId: execution.databaseTaskId,
      projectId: execution.projectId,
      subtaskId,
      subtaskSeq: execution.seq,
      executionId: message.executionId,
      generation: execution.generation ?? 1,
      projectSlug: execution.projectSlug,
      repoPath: execution.repoPath,
      worktreePath: workspace.path,
      branchName: workspace.branch,
      // b3678 (subtarefa 1965, 2ª exaustão): ao reutilizar um worktree existente
      // (retry pós-desbloqueio), o preparador devolve baseCommit = HEAD atual da
      // branch — que pode ser a PRÓPRIA entrega commitada da subtarefa. Usá-la no
      // contexto autocancela o gate de entrega commitada (`head === base` → false)
      // e o integrador passa a ver faixa base..tip vazia. O marco de gate/integração
      // é a base PERSISTIDA no claim (mesma fonte do caminho de sessão recuperada,
      // line ~543); o valor do preparador vale apenas na primeira preparação,
      // quando nada foi registrado ainda.
      baseCommitSha: execution.workspaceBaseCommit || workspace.baseCommit,
      baselineRunId,
      buildCommand: execution.buildCommand,
      testCommand: execution.testCommand,
      agentId: execution.agentId,
      // R2 (subtarefa 2515): provider EFETIVO da missão (cadeia
      // project_model_selection — reserved do claim ou provider persistido na
      // subtarefa). Habilita no WorkerLauncher o piso de 3h para missão local;
      // null = sem evidência de localidade (comportamento histórico, nunca
      // inventar).
      budgetProvider:
        (typeof message.payload.reservedProvider === 'string' ? String(message.payload.reservedProvider).trim() : '')
        || String(execution.provider ?? '').trim()
        || null,
      onFailureSignaturePersist: this.persistSessionFailureSignature,
      db: this.db,
      consoleApi: this.consoleApi,
      logger: console,
      prepareEnvironment: () => {
        if (!this.environmentPreparer) return Promise.resolve()
        return this.environmentPreparer
          .prepare(context.worktreePath ?? context.repoPath!, { allowBaseWorkspace: Boolean(context.allowBaseWorkspace) })
          .then(() => undefined)
      },
    }
    // task-p2-1175/s1710 (2026-12-02): o guard de recebimento só bloqueia
    // duplicata quando já existe lease vivo no instante da entrega; entre o
    // baseline e a partida do programador há uma janela (~1min) em que uma
    // cópia do SUBTASK_EXECUTION_REQUESTED (ex.: reemissão do handler de
    // baseline_red) passa e cria dois workers DEV no MESMO worktree — as
    // instalações de ambiente concorrentes contaminam testes do gate
    // ('Cannot find module') e o pós-DEV terminaliza a subtarefa.
    // Revalidar o lease imediatamente antes de iniciar o programador: o
    // worker vivo é o dono do ciclo de vida da subtarefa.
    const leaseBeforeWorker = await this.repository.getLiveDevelopmentLease?.(subtaskId)
    if (leaseBeforeWorker) {
      if (leaseBeforeWorker.executionId === message.executionId) {
        await this.log(operationId, sequence, message, {
          phase: 'rejected', outcome: 'skipped', subtaskId, reasonCode: 'worker_already_running_for_execution',
          result: { leaseExecutionId: leaseBeforeWorker.executionId },
        })
        return
      }
      await this.log(operationId, sequence, message, {
        phase: 'rejected', outcome: 'skipped', subtaskId, reasonCode: 'duplicate_pipeline_before_worker',
        result: { leaseExecutionId: leaseBeforeWorker.executionId },
      })
      await this.deferConflictingExecution(operationId, message, execution, 'live_lease_conflict_before_worker')
      return
    }
    const leaseTtlMs = Number(process.env.MOTOR_DEVELOPMENT_LEASE_TTL_MS || 120000)
    const leaseHeartbeat = setInterval(() => {
      // task-p2-1116: registra o modelo do attempt corrente (context.model é
      // mutado pelo WorkerLauncher); cai para o primeiro da cadeia enquanto não
      // houver attempt iniciado; nunca inventa (null preserva o existente).
      void this.repository.heartbeatDevelopmentLease?.(message.executionId, leaseTtlMs, context.model ?? models[0] ?? null).catch(error => {
        console.warn('[SubtaskExecutionConsumer] falha ao renovar lease DEV:', error instanceof Error ? error.message : String(error))
      })
    }, Math.max(1000, Math.floor(leaseTtlMs / 3)))
    leaseHeartbeat.unref?.()
    // T8 — gate global da revisão do analista (D3, flag `MOTOR_SUBTASK_REVIEW_ENABLED`,
    // padrão H1–H5 via `createGovernanceFlagResolver`; ausente/ilegível/erro =
    // desligado, fail-safe). Lido ANTES de qualquer preparação de revisão:
    // desligado → o callback nem é construído e o `executeTask` recebe
    // exatamente os argumentos de sempre (paridade byte a byte com o fluxo
    // atual). Ligado → callback injetado como 10º argumento: revisa TODA
    // subtarefa (D3 — inclusive `external_operation`/sem código, via relatório
    // do DEV), com persistência (§5) + auditoria nos 3 destinos (T8/ST3).
    let runAnalystReview: AnalystReviewCallback | undefined
    if (await isSubtaskReviewEnabled(this.db as never)) {
      runAnalystReview = this.buildAnalystReviewCallback(execution, message)
    }
    // Gate de capacidade na escalada (task-p2-1240, paridade claim/escalada):
    // nenhuma tentativa pode abrir sessão em provider cuja cota esta execução
    // não tem. O hook só é construído com provider contado (COALESCE
    // payload.reservedProvider → subtarefas.provider) e repositório capaz —
    // sem semente (legado sem cadeia / mensagem sem reservedModel) o hook não
    // existe e o executeTask recebe exatamente os argumentos de sempre
    // (paridade byte a byte com o fluxo atual).
    let escalationCapacity: EscalationCapacityHook | undefined
    const reservedProviderSeed = typeof message.payload.reservedProvider === 'string'
      ? String(message.payload.reservedProvider).trim()
      : ''
    const countedProviderSeed = reservedProviderSeed || String(execution.provider ?? '').trim()
    if (countedProviderSeed && this.repository.decideEscalationCapacity && this.repository.getDevelopmentModelChainPairs) {
      const pairRoutes = new Map(
        (await this.repository.getDevelopmentModelChainPairs(execution.projectSlug))
          .map(pair => [pair.model, derivePairProvider(pair)]),
      )
      escalationCapacity = {
        countedProvider: countedProviderSeed,
        providerOf: model => pairRoutes.get(model) ?? derivePairProvider({ model }),
        decide: (_context, candidate, subChain, countedProvider) => this.repository.decideEscalationCapacity!({
          databaseTaskId: execution.databaseTaskId,
          taskId: execution.taskId,
          subtaskId: execution.subtaskId,
          executionId: message.executionId,
          projectSlug: execution.projectSlug,
          candidate,
          subChain,
          countedProvider,
          source: message,
        }),
      }
    }
    // Rabo 9→11 da chamada de `executeTask` (task-p2-1240): com o hook
    // construído, a chamada usa forma explícita de 11 argumentos —
    // completionKind e review permanecem nas MESMAS posições (undefined ativa os
    // defaults de sempre) e o hook fecha a assinatura. Sem hook, a chamada é a
    // expressão ORIGINAL com os spreads condicionais de sempre, preservando a
    // aridade histórica que as assertions dos testes existentes observam.
    // (Uma única cadeia de spreads foi abandonada: o TS 5.9 não distribui união
    // de tuplas de aridades diferentes em chamadas — as posições colapsam.)
    let result: WorkerResult
    try {
      const devPrompt = await this.buildPrompt(execution, workspace.path)
      const onModelFailure = (model: string, error: string) =>
        this.repository.recordModelFailure(model, error)
      const runGate = this.createDifferentialGateCallback(execution, message)
      // R2 (subtarefa 2515): piso de 3h para missão em modelo LOCAL — o prazo
      // de ack é elevado ao piso com warn auditado (precedência: env/config
      // menor NÃO corta missão local antes). ⚠ O consumer_timeout do broker e
      // MOTOR_RABBITMQ_CONSUMER_TIMEOUT_MS precisam acompanhar o piso para não
      // redeliver a mensagem em plena execução (o guard de lease vivo rejeita a
      // cópia) — ver docs/ORCAMENTO-MINIMO-MODELOS-LOCAIS.md.
      const ackBudgetMs = resolveLocalMissionBudgetMs({
        configuredMs:
          Number(process.env.MOTOR_RABBITMQ_CONSUMER_TIMEOUT_MS || 5_400_000)
          - Number(process.env.MOTOR_RABBITMQ_ACK_SAFETY_MS || 300_000),
        provider: context.budgetProvider ?? null,
        model: models[0] ?? null,
        onWarn: warnMessage => console.warn('[SubtaskExecutionConsumer]', warnMessage),
      }).budgetMs
        ?? Number(process.env.MOTOR_RABBITMQ_CONSUMER_TIMEOUT_MS || 5_400_000)
        - Number(process.env.MOTOR_RABBITMQ_ACK_SAFETY_MS || 300_000)
      const ackDeadlineAt = receivedAt + ackBudgetMs
      result = escalationCapacity
        ? await this.worker.executeTask(
          context,
          devPrompt,
          models,
          onModelFailure,
          runGate,
          noCode,
          ackDeadlineAt,
          execution.completionKind === null,
          execution.completionKind,
          runAnalystReview,
          escalationCapacity,
        )
        : await this.worker.executeTask(
          context,
          devPrompt,
          models,
          onModelFailure,
          runGate,
          noCode,
          ackDeadlineAt,
          execution.completionKind === null,
          // Com callback de revisão, o 9º argumento (completionKind) é SEMPRE
          // posicional — inclusive `null` explícito no legado — para o callback
          // nunca cair na posição do completionKind (10º argumento, T7).
          ...(execution.completionKind || runAnalystReview ? [execution.completionKind] : []),
          ...(runAnalystReview ? [runAnalystReview] : []),
        )
    } finally {
      clearInterval(leaseHeartbeat)
    }

    const workerSequence = sequence
    await this.log(operationId, workerSequence, message, {
      phase: 'primitive', outcome: result.success ? 'succeeded' : result.sessionHandedOff ? 'executed' : 'failed', subtaskId,
      primitiveCode: 'start_programmer', result: this.resultForLog(result),
    })
    if (result.sessionHandedOff) {
      const adapter = this.consoleApi as { releaseLocalOwnership?: (sessionId: string | undefined) => void }
      adapter.releaseLocalOwnership?.(context.sessionId)
      this.loopGuards?.finalizeRun(context.sessionKey)
      await this.log(operationId, workerSequence + 1, message, {
        phase: 'completed', outcome: 'executed', subtaskId, reasonCode: 'development_session_handed_off',
        result: { sessionId: context.sessionId, sessionKey: context.sessionKey, attempts: result.attempts, ...(result.review ? { review: result.review } : {}) },
      })
      return
    }
    // Gate de capacidade na escalada (task-p2-1240): hold NÃO é falha de
    // modelo — sem SUBTASK_EXECUTION_FAILED, sem tentativa extra consumida, sem
    // cooldown: a subtarefa volta à fila com wait `provider_limit` (park com
    // wake level-triggered) ou, em `unresolved_provider`, o bloqueio durável +
    // pending já foram persistidos na transação da decisão.
    if (result.providerHold) {
      await this.handleProviderHold(operationId, workerSequence + 1, message, execution, context, result)
      return
    }
    // Guardrail anti-releitura/anti-loop: run abortado pelo ReadLoopGuard.
    // NÃO é falha de modelo — não passa por recordModelFailure nem consome
    // tentativa: a subtarefa volta à fila com nota de diagnóstico (path e
    // contagem) ou bloqueia ao estourar o teto de requeues consecutivos.
    if (result.loopAbort) {
      await this.handleLoopAbort(operationId, workerSequence + 1, message, execution, context.sessionKey, result.loopAbort)
      return
    }
    // Tolerância transitória na criação da sessão DEV (task-p2-1283, bloqueio
    // 5308): 503/"Gateway connection closed" e afins no link console↔gateway
    // NÃO são falha de capacidade do modelo — adiamento durável via outbox,
    // sem finishExecution, sem SUBTASK_EXECUTION_FAILED, sem queima de
    // tentativa (o WorkerLauncher já estornou a contagem), sem cooldown e sem
    // promoção de modelo.
    if (result.transientCreateFailure) {
      await this.handleDevelopmentCreateTransient(operationId, workerSequence + 1, message, execution, context, result, false)
      return
    }
    // Bloqueio 5489 / subtarefa 2760: falha de AMBIENTE persistente no gate de
    // build/teste (preparo sob demanda + re-tentativa única já esgotados pelo
    // run_build). NÃO é falha de capacidade do modelo nem erro de código do
    // DEV: sem finishExecution/SUBTASK_EXECUTION_FAILED, sem queima de
    // tentativa da cadeia, sem cooldown/promoção — bloqueio durável com
    // recomendação específica para o operador.
    if (result.environmentGateFailure) {
      await this.handleEnvironmentGateFailure(operationId, workerSequence + 1, message, execution, context, result)
      return
    }
    const contextMetrics = this.loopGuards?.snapshot(context.sessionKey) ?? null
    const next = this.shouldCompleteWithoutCode(result, noCode)
      ? await this.repository.completeNoCodeExecution(execution, message, result.response ?? '', result.legacyNoCodeChange === true)
      : await this.repository.finishExecution(execution, message, result)
    await this.recordEvent(message.taskId, next.type, { subtaskId, executionId: message.executionId, success: result.success })
    await this.repository.closeDevelopmentSession?.(
      subtaskId,
      context.sessionId,
      context.sessionKey,
      result.success,
      contextMetrics
        ? { toolResultCharsTotal: contextMetrics.toolResultCharsTotal, estimatedPromptTokensMax: contextMetrics.estimatedPromptTokensMax }
        : undefined,
    )
    if (result.success) await this.repository.clearReadLoopIncidents?.(subtaskId)
    this.loopGuards?.finalizeRun(context.sessionKey)
    const artifactCheck = result.success && execution.completionKind === 'external_operation'
      ? await this.checkExternalOperationArtifacts(operationId, workerSequence + 1, message, execution, context.worktreePath, result.response ?? '')
      : { logEntries: 0 }
    await this.log(operationId, workerSequence + 1 + artifactCheck.logEntries, message, {
      phase: 'completed', outcome: result.success ? 'succeeded' : 'failed', subtaskId,
      result: { nextMessageId: next.messageId, nextMessageType: next.type, attempts: result.attempts, ...(result.review ? { review: result.review } : {}) },
    })
  }

  /**
   * Conflito de sessão é transitório: o reconciliador ainda precisa fechar a
   * sessão ou concluir o pós-processamento. O ACK só pode ocorrer depois que
   * uma cópia durável foi gravada no outbox; caso contrário a mensagem de
   * recuperação é perdida na janela entre o fechamento e a expiração do lease.
   */
  // ══════════════════════════════════════════════════════════════
  // Modo urgente (Fase B) — lane direta no diretório-base
  // ══════════════════════════════════════════════════════════════

  private readonly persistSessionFailureSignature = (info: {
    sessionId?: string | null
    sessionKey?: string | null
    agentId?: string | null
    branch: 'continuation' | 'handoff'
    signature: string
    reason: string
  }): void => {
    if (!info.sessionKey || !this.repository.persistSessionFailureSignature) return
    void this.repository.persistSessionFailureSignature(String(info.sessionKey), info.signature).catch(error => {
      console.warn('[SubtaskExecutionConsumer] Falha ao persistir assinatura da sessão DEV:', {
        branch: info.branch,
        signature: info.signature,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  private urgentLockOwner(message: QueueMessage): string {
    return `urgente-${message.taskId}`
  }

  /**
   * Entrada da lane urgente. A lock `urgente-<taskId>` (motor_deploy_lock) é a
   * trava única pedida pelo Alexandre: enquanto a urgente vive, qualquer outro
   * caminho que mude a base fica retido pelos gates de entrada (coordinator/
   * consumidores). Na conclusão a lock é liberada ANTES da transação terminal
   * para o DeployConsumer compor o próprio batch (janela mínima tolerada —
   * decisão registrada). Em handoff de sessão a lock PERMANECE com a urgente:
   * `recoverCompletedSession` reentra por acquire reentrante e o
   * ActiveExecutionSweeper libera donos zumbis.
   */
  private async runUrgentLane(
    operationId: string,
    startSequence: number,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    models: string[],
    receivedAt: number,
  ): Promise<void> {
    const owner = this.urgentLockOwner(message)
    const lock = this.deployLock
    if (!lock?.acquireDeployLock || !lock.releaseDeployLock) {
      await this.finishExecutionFailure(operationId, message, execution, 'Lane urgente indisponível: repositório de deploy lock sem acquireDeployLock/releaseDeployLock')
      return
    }
    // Dreno do DEV normal (task-p2-1278/2156, item 3): antes de tomar o lock e
    // escrever no diretório-base, aguarda qualquer subtarefa NORMAL do projeto
    // em running/delivered/verifying terminar. Adiar NÃO queima tentativa nem
    // promove modelo: a subtarefa segue `running`, nenhum worker é chamado, e a
    // retomada é level-triggered — o requeue entrega com backoff e cada evento
    // terminal normal (wakeCapacityWaiters) re-arma a linha pendente.
    if (await this.repository.hasNormalSubtaskInFlight?.(execution)) {
      await this.log(operationId, startSequence, message, { phase: 'rejected', outcome: 'skipped', subtaskId: execution.subtaskId, reasonCode: 'urgent_waiting_dev_drain' })
      await lock.requeueForDeployRetry(message, 'urgent_waiting_dev_drain')
      return
    }
    const acquired = await lock.acquireDeployLock(owner, `urgente:${execution.taskTitle.slice(0, 180)}`)
    if (!acquired) {
      // Batch de deploy ou outra urgente no lock: requeue com delay (o gate de
      // entrada já deixou passar porque o dono era... outro — corrida inofensiva).
      await this.log(operationId, startSequence, message, { phase: 'rejected', outcome: 'skipped', subtaskId: execution.subtaskId, reasonCode: 'urgent_lock_busy_external' })
      await lock.requeueForDeployRetry(message, 'urgent_lock_busy_external')
      return
    }
    let handedOff = false
    try {
      handedOff = await this.runUrgentExecution(operationId, startSequence + 1, message, execution, models, receivedAt)
    } finally {
      if (!handedOff) await lock.releaseDeployLock(owner)
    }
  }

  /** @returns true quando a sessão DEV passou ao reconciliador (lock permanece). */
  private async runUrgentExecution(
    operationId: string,
    sequence: number,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    models: string[],
    receivedAt: number,
  ): Promise<boolean> {
    const subtaskId = execution.subtaskId
    // Guardas canônicos preservados: duplicata com lease vivo (mesmo
    // executionId descarta; outro adia) e heartbeat de lease durante o worker.
    const leaseBeforeWorker = await this.repository.getLiveDevelopmentLease?.(subtaskId)
    if (leaseBeforeWorker) {
      if (leaseBeforeWorker.executionId === message.executionId) {
        await this.log(operationId, sequence, message, { phase: 'rejected', outcome: 'skipped', subtaskId, reasonCode: 'worker_already_running_for_execution', result: { leaseExecutionId: leaseBeforeWorker.executionId } })
        return false
      }
      await this.log(operationId, sequence, message, { phase: 'rejected', outcome: 'skipped', subtaskId, reasonCode: 'duplicate_pipeline_before_worker', result: { leaseExecutionId: leaseBeforeWorker.executionId } })
      await this.deferConflictingExecution(operationId, message, execution, 'live_lease_conflict_before_worker')
      return false
    }
    // A lane urgente trabalha no diretório-base, mas o workspace efetivo é a
    // RAIZ do repositório git: os comandos de build/teste configurados (ex.:
    // `cd projects/gerenteagentes/motor-v3 && …`) são relativos à raiz — no
    // fluxo normal o worktree É a raiz; reusar repo_path (subpasta do projeto)
    // quebrava o gate com "can't cd" (2ª parede da 2143, 2026-12-12).
    const urgentWorkspace = await this.gitTopLevel(execution.repoPath)
    const baseHead = await this.gitRevParseHead(execution.repoPath)
    // recordWorkspace grava o marco-base original (COALESCE: primeira
    // preparação vence e sobrevive a requeues) — é a referência da faixa de
    // entrega e do commit de emergência do gate.
    await this.repository.recordWorkspace(subtaskId, urgentWorkspace, execution.baseBranch, baseHead)
    const context: PrimitiveContext = {
      taskId: execution.taskId,
      databaseTaskId: execution.databaseTaskId,
      projectId: execution.projectId,
      subtaskId,
      subtaskSeq: execution.seq,
      executionId: message.executionId,
      generation: execution.generation ?? 1,
      projectSlug: execution.projectSlug,
      repoPath: urgentWorkspace,
      worktreePath: urgentWorkspace,
      // Modo urgente: o workspace É o diretório-base (lock única `urgente-*`).
      // Sem isto, o worktreeGuard mata o gate de build em loop e o WorkerLauncher
      // queima a cadeia de modelos (incidente da subtarefa 2143, 2026-12-12).
      allowBaseWorkspace: true,
      branchName: execution.baseBranch,
      baseCommitSha: execution.workspaceBaseCommit ?? baseHead,
      buildCommand: execution.buildCommand,
      testCommand: execution.testCommand,
      agentId: execution.agentId,
      // R2 (subtarefa 2515): provider efetivo da missão (piso 3h p/ local) —
      // mesma fonte do fluxo canônico acima.
      budgetProvider:
        (typeof message.payload.reservedProvider === 'string' ? String(message.payload.reservedProvider).trim() : '')
        || String(execution.provider ?? '').trim()
        || null,
      onFailureSignaturePersist: this.persistSessionFailureSignature,
      db: this.db,
      consoleApi: this.consoleApi,
      logger: console,
    }
    const leaseTtlMs = Number(process.env.MOTOR_DEVELOPMENT_LEASE_TTL_MS || 120000)
    const leaseHeartbeat = setInterval(() => {
      void this.repository.heartbeatDevelopmentLease?.(message.executionId, leaseTtlMs, context.model ?? models[0] ?? null).catch(error => {
        console.warn('[SubtaskExecutionConsumer] falha ao renovar lease DEV (urgente):', error instanceof Error ? error.message : String(error))
      })
    }, Math.max(1000, Math.floor(leaseTtlMs / 3)))
    leaseHeartbeat.unref?.()
    // Gate de capacidade na escalada: paridade com o fluxo canônico — a cota
    // de provider vale também para a urgente (política 2026-12-07).
    let escalationCapacity: EscalationCapacityHook | undefined
    const reservedProviderSeed = typeof message.payload.reservedProvider === 'string'
      ? String(message.payload.reservedProvider).trim()
      : ''
    const countedProviderSeed = reservedProviderSeed || String(execution.provider ?? '').trim()
    if (countedProviderSeed && this.repository.decideEscalationCapacity && this.repository.getDevelopmentModelChainPairs) {
      const pairRoutes = new Map(
        (await this.repository.getDevelopmentModelChainPairs(execution.projectSlug))
          .map(pair => [pair.model, derivePairProvider(pair)]),
      )
      escalationCapacity = {
        countedProvider: countedProviderSeed,
        providerOf: model => pairRoutes.get(model) ?? derivePairProvider({ model }),
        decide: (_context, candidate, subChain, countedProvider) => this.repository.decideEscalationCapacity!({
          databaseTaskId: execution.databaseTaskId,
          taskId: execution.taskId,
          subtaskId: execution.subtaskId,
          executionId: message.executionId,
          projectSlug: execution.projectSlug,
          candidate,
          subChain,
          countedProvider,
          source: message,
        }),
      }
    }
    // R2 (subtarefa 2515): piso de 3h para missão local (paridade com o fluxo
    // canônico — ver docs/ORCAMENTO-MINIMO-MODELOS-LOCAIS.md).
    const ackBudgetMs = resolveLocalMissionBudgetMs({
      configuredMs:
        Number(process.env.MOTOR_RABBITMQ_CONSUMER_TIMEOUT_MS || 5_400_000)
        - Number(process.env.MOTOR_RABBITMQ_ACK_SAFETY_MS || 300_000),
      provider: context.budgetProvider ?? null,
      model: models[0] ?? null,
      onWarn: warnMessage => console.warn('[SubtaskExecutionConsumer]', warnMessage),
    }).budgetMs
      ?? Number(process.env.MOTOR_RABBITMQ_CONSUMER_TIMEOUT_MS || 5_400_000)
      - Number(process.env.MOTOR_RABBITMQ_ACK_SAFETY_MS || 300_000)
    const ackDeadlineAt = receivedAt + ackBudgetMs
    const devPrompt = await this.buildPrompt(execution, urgentWorkspace)
    devPrompt.header += this.urgentPromptAddendum(execution)
    const onModelFailure = (model: string, error: string) => this.repository.recordModelFailure(model, error)
    let result: WorkerResult
    try {
      result = escalationCapacity
        ? await this.worker.executeTask(
          context, devPrompt, models, onModelFailure, undefined, false, ackDeadlineAt,
          false, 'code_change', undefined, escalationCapacity,
        )
        : await this.worker.executeTask(
          context, devPrompt, models, onModelFailure, undefined, false, ackDeadlineAt,
          false, 'code_change',
        )
    } finally {
      clearInterval(leaseHeartbeat)
    }
    await this.log(operationId, sequence, message, {
      phase: 'primitive', outcome: result.success ? 'succeeded' : result.sessionHandedOff ? 'executed' : 'failed', subtaskId,
      primitiveCode: 'start_programmer', result: this.resultForLog(result),
    })
    if (result.sessionHandedOff) {
      const adapter = this.consoleApi as { releaseLocalOwnership?: (sessionId: string | undefined) => void }
      adapter.releaseLocalOwnership?.(context.sessionId)
      this.loopGuards?.finalizeRun(context.sessionKey)
      await this.log(operationId, sequence + 1, message, {
        phase: 'completed', outcome: 'executed', subtaskId, reasonCode: 'development_session_handed_off',
        result: { sessionId: context.sessionId, sessionKey: context.sessionKey, attempts: result.attempts, urgente: true },
      })
      return true
    }
    if (result.providerHold) {
      await this.handleProviderHold(operationId, sequence + 1, message, execution, context, result)
      return false
    }
    if (result.loopAbort) {
      await this.handleLoopAbort(operationId, sequence + 1, message, execution, context.sessionKey, result.loopAbort)
      return false
    }
    // Mesma tolerância transitória da lane normal (acima) — o incidente
    // original (2159/5308) foi NA lane urgente: corrigir só uma delas
    // repetiria a classe "gate corrigido num ponto, irmãos esquecidos"
    // (truncate 1902 / wake 1070 / gate 1957 / base 3678 / completionKind
    // 2147). `return false` libera a lock urgente no finally de
    // `runUrgentLane`: a urgente adiada não segura a base enquanto o link
    // está fora; a reentrega readquire por acquire reentrante.
    if (result.transientCreateFailure) {
      await this.handleDevelopmentCreateTransient(operationId, sequence + 1, message, execution, context, result, true)
      return false
    }
    // Bloqueio 5489 / subtarefa 2760 — irmão da lane normal (regra "gate
    // corrigido num ponto, irmãos esquecidos"): a falha ambiental persistente
    // também bloqueia com recomendação aqui, sem burn/promoção. `return false`
    // libera a lock urgente no finally de `runUrgentLane`.
    if (result.environmentGateFailure) {
      await this.handleEnvironmentGateFailure(operationId, sequence + 1, message, execution, context, result)
      return false
    }
    if (!result.success) {
      const failed = await this.repository.finishExecution(execution, message, result)
      await this.recordEvent(message.taskId, failed.type, { subtaskId, executionId: message.executionId, success: false, urgente: true })
      await this.repository.closeDevelopmentSession?.(
        subtaskId, context.sessionId, context.sessionKey, false,
        this.loopGuards ? this.loopGuards.snapshot(context.sessionKey) ?? undefined : undefined,
      )
      this.loopGuards?.finalizeRun(context.sessionKey)
      await this.log(operationId, sequence + 1, message, {
        phase: 'completed', outcome: 'failed', subtaskId,
        result: { nextMessageId: failed.messageId, nextMessageType: failed.type, attempts: result.attempts, urgente: true },
      })
      return false
    }
    try {
      await this.finalizeUrgentDelivery(operationId, sequence + 1, message, execution, context, result.response ?? '')
    } catch (error) {
      // Falha operacional da finalização (git/gate/push inesperado): a urgente
      // morre honestamente — nada de deixar subtarefa `running` fantasma.
      const reason = error instanceof Error ? error.message : String(error)
      const failed = await this.repository.finishExecution(execution, message, {
        success: false, error: `Finalização urgente falhou (alterações podem estar locais no diretório-base): ${reason}`.slice(0, 4000),
        attempts: result.attempts,
      })
      await this.recordEvent(message.taskId, failed.type, { subtaskId, executionId: message.executionId, success: false, urgente: true, stage: 'finalization' })
      await this.log(operationId, sequence + 2, message, { phase: 'failed', outcome: 'failed', subtaskId, reasonCode: 'urgent_finalization_failed', result: { error: reason.slice(0, 500) } })
    } finally {
      this.loopGuards?.finalizeRun(context.sessionKey)
    }
    return false
  }

  /**
   * Finalização urgente (decisões Alexandre 2026-12-12): (1) gate mínimo
   * obrigatório build+typecheck; (2) `git add -A` + commit de TUDO que estiver
   * no diretório-base; (3) push na branch de trabalho; (4) transação terminal
   * `completeUrgentExecution` (verified + deploy de urgência armado). Falha em
   * qualquer etapa → subtarefa `failed` com evidência, sem push parcial.
   */
  private async finalizeUrgentDelivery(
    operationId: string,
    sequence: number,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    context: PrimitiveContext,
    responseText: string,
  ): Promise<void> {
    const subtaskId = execution.subtaskId
    if (this.environmentPreparer) {
      try {
        await this.environmentPreparer.prepare(context.worktreePath ?? execution.repoPath, { allowBaseWorkspace: true })
      } catch (error) {
        console.warn('[UrgentLane] preparador de ambiente falhou (gate ainda rodará):', error instanceof Error ? error.message : String(error))
      }
    }
    const gate = await this.runUrgentQualityGate(execution, context.worktreePath ?? execution.repoPath)
    await this.log(operationId, sequence, message, {
      phase: 'primitive', outcome: gate.passed ? 'succeeded' : 'failed', subtaskId,
      primitiveCode: 'urgent_quality_gate', result: { passed: gate.passed, detail: gate.detail.slice(0, 500) },
    })
    if (!gate.passed) {
      const failed = await this.repository.finishExecution(execution, message, {
        success: false, error: `Gate de qualidade da urgente falhou: ${gate.detail.slice(0, 3000)}`,
        attempts: 1,
      })
      await this.recordEvent(message.taskId, failed.type, { subtaskId, executionId: message.executionId, success: false, urgente: true, stage: 'quality_gate' })
      await this.repository.closeDevelopmentSession?.(subtaskId, context.sessionId, context.sessionKey, false)
      await this.log(operationId, sequence + 1, message, { phase: 'completed', outcome: 'failed', subtaskId, reasonCode: 'urgent_gate_failed' })
      return
    }
    // `git add -A` de TUDO permanece a regra (decisão do proprietário), mas os
    // worktrees efêmeros de integração/deploy do próprio motor vivem na RAIZ do
    // diretório-base (`.motor-v3-integrate-*`, `.motor-v3-held-int-*`,
    // `.motor-v3-deploy-*`): capturá-los como gitlink contaminaria a base com
    // repositório aninhado de terceiros (task-p2-1278/2156, item 3). Os
    // pathspecs de exclusão são autoaplicáveis — não dependem do `.gitignore`
    // estar presente no checkout (a entrada no .gitignore é redundância).
    await this.runGit(execution.repoPath, ['add', '-A', '--',
      ':(exclude,glob,top).motor-v3-integrate-*', ':(exclude,glob,top).motor-v3-integrate-*/**',
      ':(exclude,glob,top).motor-v3-held-int-*', ':(exclude,glob,top).motor-v3-held-int-*/**',
      ':(exclude,glob,top).motor-v3-deploy-*', ':(exclude,glob,top).motor-v3-deploy-*/**',
    ])
    const headNow = await this.gitRevParseHead(execution.repoPath)
    const baseCommit = execution.workspaceBaseCommit ?? headNow
    let dirty = false
    try {
      await this.runGit(execution.repoPath, ['diff', '--cached', '--quiet'])
    } catch {
      dirty = true
    }
    if (!dirty && headNow === baseCommit) {
      const failed = await this.repository.finishExecution(execution, message, {
        success: false, error: 'Tarefa urgente não produziu alteração no diretório-base e não há commit novo — nada a publicar.',
        attempts: 1,
      })
      await this.recordEvent(message.taskId, failed.type, { subtaskId, executionId: message.executionId, success: false, urgente: true, stage: 'no_changes' })
      await this.repository.closeDevelopmentSession?.(subtaskId, context.sessionId, context.sessionKey, false)
      await this.log(operationId, sequence + 1, message, { phase: 'completed', outcome: 'failed', subtaskId, reasonCode: 'urgent_no_changes' })
      return
    }
    if (dirty) {
      await this.runGit(execution.repoPath, [
        '-c', 'user.name=motor-urgente', '-c', 'user.email=motor@gerenteagentes.local',
        'commit', '-m', `motor(urgente): ${execution.taskTitle.slice(0, 200)} [tarefa ${execution.taskId} / subtarefa ${subtaskId}]`,
      ])
    }
    const remote = execution.gitRemote || 'origin'
    // Publica na branch efetivamente checkoutada no diretório-base (fallback:
    // baseBranch) — nunca reescreve uma branch diferente da que foi testada.
    const currentBranch = await this.gitCurrentBranch(execution.repoPath)
    const targetBranch = currentBranch && currentBranch !== 'HEAD' ? currentBranch : execution.baseBranch
    // Sincroniza com o origin ANTES do push (b5309, família b3585): promotes
    // de outras tarefas avançam o tip remoto enquanto a sessão urgente roda,
    // e o diretório-base não os acompanha — sem isto o push nasce non-fast-forward.
    await this.syncUrgentHeadWithOrigin(execution.repoPath, remote, targetBranch)
    await this.runGit(execution.repoPath, ['push', remote, `HEAD:${targetBranch}`], Number(process.env.MOTOR_URGENT_PUSH_TIMEOUT_MS || 180_000))
    const finalHead = await this.gitRevParseHead(execution.repoPath)
    const completion = await this.repository.completeUrgentExecution(execution, message, { commitSha: finalHead, responseText })
    await this.recordEvent(message.taskId, completion.next.type, { subtaskId, executionId: message.executionId, success: true, urgente: true, commitSha: finalHead, ...(completion.alreadyVerified ? { alreadyVerified: true } : {}) })
    await this.repository.closeDevelopmentSession?.(subtaskId, context.sessionId, context.sessionKey, true)
    if (!completion.alreadyVerified) await this.repository.clearReadLoopIncidents?.(subtaskId)
    await this.log(operationId, sequence + 1, message, {
      phase: 'completed', outcome: 'succeeded', subtaskId, reasonCode: 'urgent_delivered',
      result: { commitSha: finalHead, nextMessageType: completion.next.type, alreadyVerified: completion.alreadyVerified === true },
    })
  }

  /**
   * Sincroniza o HEAD da urgente com o tip remoto antes do push (b5309):
   * - HEAD já contido no remoto → ff (entrega já publicada, nada a replayar);
   * - remoto ancestral do HEAD → push será fast-forward, nada a fazer;
   * - divergência → rebase SOMENTE dos commits locais (HEAD desde o
   *   merge-base com o remoto) sobre o tip remoto; conflito → abort + falha
   *   honesta, preservando o commit local no diretório-base.
   */
  private async syncUrgentHeadWithOrigin(repoPath: string, remote: string, targetBranch: string): Promise<void> {
    const timeoutMs = Number(process.env.MOTOR_URGENT_PUSH_TIMEOUT_MS || 180_000)
    await this.runGit(repoPath, ['fetch', remote, targetBranch], timeoutMs)
    const remoteTip = await this.runGit(repoPath, ['rev-parse', 'FETCH_HEAD'])
    const head = await this.gitRevParseHead(repoPath)
    if (remoteTip === head) return
    if (await this.gitIsAncestor(repoPath, head, remoteTip)) {
      await this.runGit(repoPath, ['merge', '--ff-only', remoteTip])
      return
    }
    if (await this.gitIsAncestor(repoPath, remoteTip, head)) return
    const mergeBase = await this.runGit(repoPath, ['merge-base', head, remoteTip])
    try {
      await this.runGit(repoPath, ['rebase', '--onto', remoteTip, mergeBase, 'HEAD'], timeoutMs)
    } catch (error) {
      await this.runGit(repoPath, ['rebase', '--abort']).catch(() => undefined)
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`Conflito ao sincronizar a entrega urgente com ${remote}/${targetBranch} (rebase abortado, commit local preservado): ${reason}`, { cause: error })
    }
  }

  private async gitIsAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
    try {
      await this.runGit(cwd, ['merge-base', '--is-ancestor', ancestor, descendant])
      return true
    } catch {
      return false
    }
  }

  /**
   * Gate mínimo da urgente (decisão #2 — "tem que estar buildando e não pode
   * ficar fora do ar"): build configurado + typecheck (`tsconfig.json`
   * presente). Sem os dois meios disponíveis o gate FALHA — a urgente não pode
   * ir ao ar às cegas.
   */
  private async runUrgentQualityGate(execution: SubtaskExecutionContext, cwd: string): Promise<{ passed: boolean; detail: string }> {
    const timeoutMs = Number(process.env.MOTOR_URGENT_GATE_TIMEOUT_MS || 900_000)
    const steps: Array<{ label: string; file: string; args: string[] }> = []
    const buildCommand = String(execution.buildCommand ?? '').trim()
    if (buildCommand) steps.push({ label: 'build', file: '/bin/sh', args: ['-c', buildCommand] })
    let tsconfigPresent = false
    try {
      await access(resolve(cwd, 'tsconfig.json'))
      tsconfigPresent = true
    } catch { /* sem tsconfig raiz */ }
    if (tsconfigPresent) steps.push({ label: 'typecheck', file: 'npx', args: ['--no-install', 'tsc', '--noEmit'] })
    if (steps.length === 0) {
      return { passed: false, detail: 'sem build_command configurado nem tsconfig.json no diretório-base — gate mínimo não pode ser garantido' }
    }
    const execFileAsync = promisify(execFile)
    for (const step of steps) {
      try {
        await execFileAsync(step.file, step.args, { cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, CI: 'true' } })
      } catch (error) {
        const output = [
          (error as { stdout?: string }).stdout ?? '',
          (error as { stderr?: string }).stderr ?? '',
          error instanceof Error ? error.message : String(error),
        ].join('\n').trim()
        return { passed: false, detail: `${step.label}: ${output.slice(-4000)}` }
      }
    }
    return { passed: true, detail: `${steps.map(step => step.label).join(' + ')} verdes` }
  }

  private async runGit(cwd: string, args: string[], timeoutMs = 120_000): Promise<string> {
    const execFileAsync = promisify(execFile)
    const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 })
    return String(stdout ?? '').trim()
  }

  private async gitRevParseHead(cwd: string): Promise<string> {
    return this.runGit(cwd, ['rev-parse', 'HEAD'])
  }

  /**
   * Marco-base durável para a recuperação com fallback de contextos
   * (tarefa 1425 / subtarefa 2599): `tarefa_contextos_execucao` não guarda
   * commit, então a única fonte determinística é `git merge-base` entre a
   * branch da subtarefa e a branch base (local, depois remota). Falha de git
   * ou detached HEAD → null — a guarda canônica mantém o erro original;
   * nunca se inventa um commit.
   */
  private async resolveRecoveryBaseCommit(worktreePath: string | null, baseBranch: string): Promise<string | null> {
    if (!worktreePath || !baseBranch) return null
    try {
      const repoRoot = await this.gitTopLevel(worktreePath)
      const branch = await this.gitCurrentBranch(worktreePath)
      if (!branch || branch === 'HEAD') return null
      for (const baseRef of [baseBranch, `origin/${baseBranch}`]) {
        try {
          const out = await this.runGit(repoRoot, ['merge-base', baseRef, branch])
          if (out) return out
        } catch { /* ref inexistente → tenta a próxima */ }
      }
      return null
    } catch {
      return null
    }
  }

  /** Raiz absoluta do repositório git que contém `cwd` (fallback: o próprio cwd). */
  private async gitTopLevel(cwd: string): Promise<string> {
    try {
      const out = await this.runGit(cwd, ['rev-parse', '--show-toplevel'])
      return out || cwd
    } catch {
      return cwd
    }
  }

  private async gitCurrentBranch(cwd: string): Promise<string> {
    return this.runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
  }

  private urgentPromptAddendum(execution: SubtaskExecutionContext): string {
    return [
      '',
      '## ⚠️ MODO URGENTE — EXECUÇÃO DIRETA NA BASE',
      `Este trabalho ocorre diretamente no diretório-base \`${execution.repoPath}\` (branch \`${execution.baseBranch}\`), sem worktree e sem análise em etapas.`,
      '- NÃO crie worktree nem branch nova; o workspace autorizado acima é o único diretório de trabalho.',
      '- NÃO execute `git push`: quem publica a entrega é o Motor, após o gate de qualidade (build + typecheck).',
      '- Commits locais são permitidos mas opcionais: ao final o Motor faz `git add -A` e commita TUDO o que estiver alterado no diretório (decisão explícita do proprietário).',
      '- NÃO reverta nem descarte alterações pré-existentes de terceiros no diretório: elas fazem parte da entrega desta urgente.',
      '- Cumpra os critérios de aceitação e termine a resposta com o marcador padrão ::DONE:: (ou ::NO_CHANGES:: se, e somente se, nada precisar mudar).',
    ].join('\n')
  }

  private async deferConflictingExecution(
    operationId: string,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    reason: 'development_session_recovery_owned' | 'development_session_already_completed' | 'live_lease_conflict_before_worker' | 'baseline_fix_session_recovery_owned',
  ): Promise<void> {
    const defer = (this.repository as typeof this.repository & {
      deferExecutionMessage?: (
        message: QueueMessage,
        reason: string,
        options: { delayMs: number; maxDefers: number },
      ) => Promise<'deferred' | 'exhausted'>
    }).deferExecutionMessage
    // Mantém compatibilidade com doubles de testes/implementações antigas;
    // a implementação MySQL vigente sempre fornece este método.
    if (!defer) return
    const leaseTtlMs = Number(process.env.MOTOR_DEVELOPMENT_LEASE_TTL_MS || 120_000)
    const delayMs = Math.max(30_000, leaseTtlMs + 30_000)
    const maxDefers = Math.max(1, Number(process.env.MOTOR_DEVELOPMENT_CONFLICT_MAX_DEFERS || 40))
    const outcome = await defer.call(this.repository, message, reason, { delayMs, maxDefers })
    if (outcome === 'exhausted') {
      // Orçamento esgotado: se ainda existe execução viva (lease não expirado),
      // o "conflito" é o próprio worker em andamento — ele conduz a conclusão
      // ou a própria falha da subtarefa. Terminar aqui mataria uma execução
      // saudável (incidente 2026-11-20 b3522/s1565). Sem lease vivo, mantém o
      // caminho terminal: nunca perder silenciosamente (incidente 2026-11-18).
      const subtaskId = Number(message.payload.subtaskId)
      const lease = await this.repository.getLiveDevelopmentLease?.(subtaskId)
      if (lease) {
        await this.log(operationId, 3, message, {
          phase: 'rejected', outcome: 'skipped', subtaskId,
          reasonCode: 'conflict_exhausted_live_execution_active',
          result: { reason, leaseExecutionId: lease.executionId },
        })
        return
      }
      // Incidente 2026-12-30 bloqueio 5456 / subtarefa 2531: swap de deploy mata
      // o worker DEV (o lease morre com ele) e a mensagem é reentregue em dobro
      // pelo RabbitMQ. O reconciliador adota a sessão ativa (é DONO do ciclo de
      // vida — run ainda vivo no gateway, heartbeats/touches seguem) enquanto
      // duas cadeias de adiamento consomem o orçamento de 40 em ~50min. O ramo
      // terminal antigo olhava só o lease: sem lease, derrubava uma subtarefa em
      // recuperação legítima e bloqueava quem ainda estava trabalhando. A mesma
      // proteção de s1565 vale para a sessão vinculada: se há sessão DEV ativa
      // com runtime_session_id, o reconciliador conduz a conclusão (ou a própria
      // falha) — descartar com log é correto; a dead zone (sessão órfã sem
      // vínculo) continua terminal, pois ali ninguém conduz nada.
      if (await this.repository.hasReconcilerOwnedDevelopmentSession?.(subtaskId)) {
        await this.log(operationId, 3, message, {
          phase: 'rejected', outcome: 'skipped', subtaskId,
          reasonCode: 'conflict_exhausted_reconciler_owned_session',
          result: { reason },
        })
        return
      }
      // Bloqueio 5466 / subtarefa 2605: mesma proteção para a sessão
      // baseline_fix vinculada — o reconciliador conduz recoverBaselineFixSession
      // + persistBaselineCorrection; terminalizar aqui mataria a correção de
      // baseline em andamento e reabriria o caminho para o baseline sujo.
      if (await this.repository.hasActiveBaselineFixSession?.(subtaskId)) {
        await this.log(operationId, 3, message, {
          phase: 'rejected', outcome: 'skipped', subtaskId,
          reasonCode: 'conflict_exhausted_baseline_fix_owned',
          result: { reason },
        })
        return
      }
      throw new Error(`Conflito de execução DEV persistente; adiamentos esgotados (${reason})`)
    }
  }

  /** Retoma o pós-processamento de uma sessão DEV concluída durante o restart. */
  async recoverCompletedSession(input: {
    message: QueueMessage
    sessionId: string
    sessionKey: string
    model: string
    response: string
    baselineRunId?: number
  }): Promise<void> {
    const subtaskId = Number(input.message.payload.subtaskId)
    const operationId = randomUUID()
    // Rota canônica de recuperação (tarefa 1425): quando subtarefas.workspace_*
    // está NULL mas o vínculo durável existe em tarefa_contextos_execucao,
    // resolve o worktree por lá. Fallback EXCLUSIVO da recuperação — claim
    // normal e verificação seguem com getExecutionContext sem fallback.
    let execution = await this.repository.getExecutionContext(input.message.taskId, subtaskId)
    if (
      execution && !execution.workspacePath && !execution.workspaceBranch && !execution.workspaceBaseCommit &&
      typeof (this.repository as { getRecoveryWorkspaceFallback?: unknown }).getRecoveryWorkspaceFallback === 'function'
    ) {
      type RecoveryRepositoryPort = {
        getRecoveryWorkspaceFallback: (taskId: string, subtaskId: number) => Promise<{ sourceContextId: number; worktreePath: string | null; branchName: string | null } | null>
      }
      const fallback = await (this.repository as RecoveryRepositoryPort).getRecoveryWorkspaceFallback(input.message.taskId, subtaskId)
      if (fallback?.worktreePath || fallback?.branchName) {
        // Nunca inventar valores: cada campo cai só quando NULL em subtarefas.
        // O marco-base não vive em tarefa_contextos_execucao; sua única fonte
        // determinística é o merge-base entre a branch da subtarefa e a branch
        // base (resolveRecoveryBaseCommit). Sem path nem base derivável, a
        // guarda canônica abaixo mantém o erro `sem worktree persistido`.
        const resolvedBaseCommit =
          execution.workspaceBaseCommit
          ?? (fallback as { baseCommit?: string | null }).baseCommit
          ?? await this.resolveRecoveryBaseCommit(
            fallback.worktreePath ?? execution.workspacePath,
            execution.baseBranch,
          )
        execution = {
          ...execution,
          workspacePath: execution.workspacePath ?? fallback.worktreePath ?? null,
          workspaceBranch: execution.workspaceBranch ?? fallback.branchName ?? null,
          workspaceBaseCommit: resolvedBaseCommit,
        }
        // A origem do fallback vai no campo aberto `result` (JSON livre) — sem
        // mudança de schema nem migration para metadado novo.
        await this.log(operationId, 0, input.message, {
          phase: 'received', outcome: 'executed', subtaskId,
          reasonCode: 'development_session_recovered_workspace_fallback',
          result: { sourceContextId: fallback.sourceContextId },
        })
      }
    }
    if (!execution) return
    this.validateContext(execution)
    if (!execution.workspacePath || !execution.workspaceBranch || !execution.workspaceBaseCommit) {
      throw new Error(`Subtarefa ${subtaskId} sem worktree persistido para recuperação`)
    }
    // Urgente recuperada: o workspace persistido pode ser a subpasta do projeto
    // (legado do registro pré-fix) — normalize para a raiz do repo e preserve
    // o regime base-workspace no contexto e no gate.
    const urgentRecovered = Boolean(execution.urgente)
    const recoveredWorkspace = urgentRecovered
      ? await this.gitTopLevel(execution.workspacePath)
      : execution.workspacePath
    const context: PrimitiveContext = {
      taskId: execution.taskId,
      databaseTaskId: execution.databaseTaskId,
      projectId: execution.projectId,
      subtaskId,
      subtaskSeq: execution.seq,
      executionId: input.message.executionId,
      generation: execution.generation ?? 1,
      projectSlug: execution.projectSlug,
      repoPath: urgentRecovered ? recoveredWorkspace : execution.repoPath,
      worktreePath: recoveredWorkspace,
      ...(urgentRecovered ? { allowBaseWorkspace: true } : {}),
      branchName: execution.workspaceBranch,
      baseCommitSha: execution.workspaceBaseCommit,
      ...(input.baselineRunId ? { baselineRunId: input.baselineRunId } : {}),
      buildCommand: execution.buildCommand,
      testCommand: execution.testCommand,
      model: input.model,
      sessionId: input.sessionId,
      sessionKey: input.sessionKey,
      agentId: execution.agentId,
      db: this.db,
      consoleApi: this.consoleApi,
      logger: console,
    }
    const noCode = ['analysis', 'no_code_change', 'external_operation'].includes(execution.completionKind ?? '')
    await this.log(operationId, 1, input.message, {
      phase: 'received', outcome: 'executed', subtaskId, reasonCode: 'development_session_recovered',
    })
    const result = await this.worker.recoverCompletedTask(
      context,
      input.response,
      this.createDifferentialGateCallback(execution, input.message, true),
      noCode,
      this.scopeEvidence(execution),
      execution.completionKind === null,
      ...(execution.completionKind ? [execution.completionKind] : []),
    )
    if (execution.urgente) {
      await this.recoverUrgentCompletion(operationId, input, execution, context, result)
      return
    }
    const next = this.shouldCompleteWithoutCode(result, noCode)
      ? await this.repository.completeNoCodeExecution(execution, input.message, result.response ?? input.response, result.legacyNoCodeChange === true)
      : await this.repository.finishExecution(execution, input.message, result)
    await this.recordEvent(input.message.taskId, next.type, { subtaskId, executionId: input.message.executionId, success: result.success, recovered: true })
    await this.repository.closeDevelopmentSession?.(subtaskId, input.sessionId, input.sessionKey, result.success)
    const artifactCheck = result.success && execution.completionKind === 'external_operation'
      ? await this.checkExternalOperationArtifacts(operationId, 2, input.message, execution, context.worktreePath, result.response ?? input.response)
      : { logEntries: 0 }
    await this.log(operationId, 2 + artifactCheck.logEntries, input.message, {
      phase: 'completed', outcome: result.success ? 'succeeded' : 'failed', subtaskId,
      result: { recovered: true, nextMessageId: next.messageId, nextMessageType: next.type },
    })
  }

  /**
   * Recuperação de urgente (sessão concluída que o motor não viu fechar):
   * reentra pela própria lane via acquire reentrante do lock
   * `urgente-<taskId>` e finaliza com o mesmo `finalizeUrgentDelivery` do
   * caminho vivo — gate, add -A, commit, push e transação terminal.
   */
  private async recoverUrgentCompletion(
    operationId: string,
    input: { message: QueueMessage; response: string; sessionId?: string; sessionKey?: string },
    execution: SubtaskExecutionContext,
    context: PrimitiveContext,
    result: WorkerResult,
  ): Promise<void> {
    const subtaskId = execution.subtaskId
    const owner = this.urgentLockOwner(input.message)
    const lock = this.deployLock
    if (!lock?.acquireDeployLock || !lock.releaseDeployLock) {
      throw new Error('Lane urgente indisponível durante recuperação: deployLock sem acquireDeployLock/releaseDeployLock')
    }
    const acquired = await lock.acquireDeployLock(owner, `urgente-recuperacao:${execution.taskTitle.slice(0, 160)}`)
    if (!acquired) {
      // Lock nas mãos de um batch de deploy: lança para o reconciler tentar de
      // novo no próximo ciclo — melhor atraso honesto que publicar às cegas.
      throw new Error('urgent lock ocupado durante recuperação; nova tentativa no próximo ciclo do reconciler')
    }
    try {
      if (!result.success) {
        const next = await this.repository.finishExecution(execution, input.message, result)
        await this.recordEvent(input.message.taskId, next.type, { subtaskId, executionId: input.message.executionId, success: false, urgente: true, recovered: true })
        await this.repository.closeDevelopmentSession?.(subtaskId, input.sessionId ?? context.sessionId, input.sessionKey ?? context.sessionKey, false)
        await this.log(operationId, 2, input.message, { phase: 'completed', outcome: 'failed', subtaskId, reasonCode: 'urgent_recovered_failed' })
        return
      }
      await this.finalizeUrgentDelivery(operationId, 2, input.message, execution, context, result.response ?? input.response)
    } finally {
      await lock.releaseDeployLock(owner)
    }
  }

  /** Conclui uma sessão de correção de baseline entregue pelo timeout local. */
  async recoverBaselineFixSession(input: { message: QueueMessage; response: string }): Promise<void> {
    const subtaskId = Number(input.message.payload.subtaskId)
    const execution = await this.repository.getExecutionContext(input.message.taskId, subtaskId)
    if (!execution || !this.baselineRecovery) return
    this.validateContext(execution)
    const lineage = lineageBaseFor(execution)
    const integration = await this.worktrees.prepareIntegration({
      taskId: execution.taskId, repoPath: execution.repoPath, repoPathHost: execution.repoPathHost,
      projectLayout: execution.projectLayout,
      ...(lineage
        ? { baseBranch: lineage.lineageBranch, lineageFallbackBase: execution.baseBranch }
        : { baseBranch: execution.baseBranch }),
    })
    const recovered = await this.baselineRecovery.completeHandoff(execution, integration, input.message)
    if (!recovered.success || !recovered.baseline) {
      await this.routeBaselineFailure(execution, input.message, recovered.baseline ?? {
        id: 0, phase: 'baseline', status: 'failed', comparisonStatus: 'inconclusive', exitCode: 1,
        failures: [], newFailures: [], preExistingFailures: [], resolvedFailures: [], stdout: '', stderr: '',
      }, recovered.error ?? 'Sessão baseline-fix concluída sem deixar o gate verde')
      await this.repository.blockExecution(execution, input.message, recovered.error ?? 'Sessão baseline-fix inválida')
      return
    }
    // O baseline agora está verde; reentra no fluxo normal, que prepara o
    // worktree funcional sem criar uma sessão DEV enquanto esta ainda existe.
    await this.handle(input.message)
  }

  /**
   * Leitura do invariante de baseline limpo (bloqueio 5466/s2605): usa o sinal
   * já exposto por `prepareIntegration` (`integrationDirty`, com `lineage.reason
   * === 'integration_worktree_dirty'` como corroboracão) e só refaz o
   * `git status` quando o preparador não forneceu o sinal (reavaliação tardia /
   * double de teste antigo). Sem nenhum sinal disponível → limpo (nunca
   * bloquear por desconhecimento; o gate em si falharia alto).
   */
  private async integrationDirtyForBaseline(integration: PreparedWorktree): Promise<IntegrationWorktreeStatus> {
    if (integration.integrationDirty) return integration.integrationDirty
    if (integration.lineage?.reason === 'integration_worktree_dirty') {
      return { dirty: true, entries: [] }
    }
    if (typeof this.worktrees.worktreeDirtyStatus === 'function') {
      return this.worktrees.worktreeDirtyStatus(integration.integrationPath)
    }
    return { dirty: false, entries: [] }
  }

  /**
   * Bloqueio 5466 / subtarefa 2605 — invariante de baseline limpo.
   *
   * Nunca executar `runBaseline` (que grava `test_runs phase='baseline'` com
   * `commit_sha=integration.baseCommit`) nem preparar o ambiente do gate sobre
   * worktree de integração sujo: a suíte veria arquivos que NÃO estão no commit
   * carimbado (falso verde do test_run 3798) e o worktree derivado do commit
   * limpo falharia em seguida como "regressão nova".
   *
   * Decisão de design (spec da subtarefa): bloqueio acionável, nunca
   * auto-limpeza destrutiva — o `GitOperationStateDetector` classifica apenas
   * marcadores de operação git em andamento (cherry-pick/merge/rebase), não
   * "sujeira órfã terminal"; logo não há hoje base segura para descartar os
   * arquivos. Descarte só ocorre nos caminhos já previstos e conservadores do
   * preparador (salvage/reset apenas quando a branch não contém a base
   * promovida — `resetDirtyIntegrationToOriginBase`), nunca aqui.
   *
   * Ramificações:
   * - sessão `baseline_fix` ativa (corrida entre a guarda da sub1 e o baseline,
   *   ou reentrega): o reconciliador é dono → adiamento durável, sem bloqueio;
   * - sem sessão ativa: `finishPreflightBlock` com wait_code estável
   *   `baseline_refused_dirty_integration_worktree`, citando o caminho e as
   *   ações do monitor (commitar via baseline_fix ou descartar a sujeira).
   *
   * A sujeira vem de `integration.integrationDirty` (medido uma vez dentro de
   * `prepareIntegration` — fonte única, sem shell-out duplicado); em reavaliações
   * tardias (retry de ambiente) refaz a leitura via `worktreeDirtyStatus` para
   * capturar races. Sem nenhum sinal disponível, não bloqueia (o gate em si
   * falharia alto — nunca bloquear por desconhecimento).
   */
  private async refuseBaselineOnDirtyIntegration(
    operationId: string,
    sequence: number,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    integration: PreparedWorktree,
    subtaskId: number,
    stage: 'baseline_preflight' | 'baseline_environment_retry' = 'baseline_preflight',
  ): Promise<{ blocked: boolean }> {
    // Primeira chamada: sinal fresco que saiu do `prepareIntegration` (fonte
    // única, sem shell-out duplicado). Retry de ambiente: refaz a leitura quando
    // o preparador expõe `worktreeDirtyStatus` — entre o primeiro baseline e o
    // retry uma sessão concorrente pode ter sujo o worktree.
    const status = stage === 'baseline_environment_retry' && typeof this.worktrees.worktreeDirtyStatus === 'function'
      ? await this.worktrees.worktreeDirtyStatus(integration.integrationPath)
      : await this.integrationDirtyForBaseline(integration)
    const dirty = status.dirty
    if (!dirty) return { blocked: false }
    // Sessão baseline_fix viva = o reconciliador conduz persistBaselineCorrection
    // (commita a sujeira e reentra sobre o commit limpo). Adiar, não bloquear.
    if (await this.repository.hasActiveBaselineFixSession?.(subtaskId)) {
      await this.log(operationId, sequence, message, {
        phase: 'rejected', outcome: 'skipped', subtaskId,
        reasonCode: 'baseline_fix_session_recovery_owned',
        result: { stage, integrationPath: integration.integrationPath },
      })
      await this.deferConflictingExecution(operationId, message, execution, 'baseline_fix_session_recovery_owned')
      return { blocked: true }
    }

    const entries = status.entries
    const preview = entries.slice(0, 8).join(', ')
    const detail = stage === 'baseline_environment_retry'
      ? ' O retry de ambiente do baseline foi recusado pelo mesmo invariante.'
      : ''
    await this.log(operationId, sequence, message, {
      phase: 'rejected', outcome: 'skipped', subtaskId,
      reasonCode: 'baseline_refused_dirty_integration_worktree',
      result: { stage, integrationPath: integration.integrationPath, dirtyCount: entries.length, sample: preview },
    })
    await this.finishPreflightBlock(operationId, sequence + 1, message, execution,
      'baseline_refused_dirty_integration_worktree: o worktree de integração ' +
      `(${integration.integrationPath}) está sujo (${entries.length} arquivo(s): ${preview || 'listagem indisponível'}) e ` +
      'não há sessão baseline_fix ativa para commitar a correção. O motor recusou o baseline para não gravar ' +
      `test_run phase='baseline' verde sobre ${integration.baseCommit} sem as mudanças da working tree.${detail} ` +
      'Ação do monitor: commitar o conteúdo legítimo do worktree na branch de integração (ou abrir/acionar ' +
      'baseline_fix), ou descartar a sujeira órfã após confirmar que nenhuma sessão viva a produz; depois resolver o bloqueio. ' +
      '(wait_code=baseline_refused_dirty_integration_worktree)')
    return { blocked: true }
  }

  private async runBaseline(
    execution: SubtaskExecutionContext,
    subtaskId: number,
    integration: { integrationPath: string; integrationBranch: string; baseCommit: string },
    source: QueueMessage,
  ): Promise<TestRunResult> {
    if (!this.testGate) throw new Error('Gate de testes indisponível')
    return this.testGate.request({
      projectId: execution.projectId, taskDatabaseId: execution.databaseTaskId, subtaskId,
      phase: 'baseline', commitSha: integration.baseCommit, baseCommitSha: integration.baseCommit,
      branchName: integration.integrationBranch, workspacePath: integration.integrationPath,
      buildCommand: execution.buildCommand, testCommand: execution.testCommand,
    }, source)
  }

  private isEnvironmentFailure(run: TestRunResult): boolean {
    // Bloqueio 5489 / subtarefa 2760: helper ÚNICO compartilhado com a primitiva
    // run_build e o WorkerLauncher (critério "nenhuma regex duplicada").
    return run.failures.length > 0 && run.failures.every(failure =>
      hasEnvironmentFailureSignature(`${failure.errorType} ${failure.normalizedMessage}`),
    )
  }

  private failureSummary(run: TestRunResult): string {
    return run.failures.length === 0
      ? 'o comando terminou com erro sem diagnóstico estruturado'
      : run.failures.map(failure => `${failure.suite}: ${failure.normalizedMessage}`).join('; ')
  }

  private async finishPreflightBlock(
    operationId: string,
    sequence: number,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    reason: string,
  ): Promise<void> {
    const next = await this.repository.blockExecution(execution, message, reason)
    await this.log(operationId, sequence, message, {
      phase: 'completed', outcome: 'failed', subtaskId: execution.subtaskId,
      reasonCode: 'baseline_preflight_failed',
      result: { nextMessageId: next.messageId, nextMessageType: next.type, attempts: 0, error: reason },
    })
  }

  private async routeBaselineFailure(
    execution: SubtaskExecutionContext,
    message: QueueMessage,
    baseline: TestRunResult,
    reason: string,
  ): Promise<void> {
    if (!this.governedFailureHandler) return
    try {
      await this.governedFailureHandler.handleFailure('baseline_red', {
        taskId: execution.taskId,
        subtaskId: execution.subtaskId,
        executionId: message.executionId,
        generation: 1,
        repoPath: execution.repoPath,
        agentId: execution.agentId,
        metadata: {
          phase: 'baseline',
          testRunId: baseline.id,
          failureCount: baseline.failures.length,
        },
      }, {
        code: 'BASELINE_RED',
        message: reason,
        actionResult: JSON.stringify({ testRunId: baseline.id, failureCount: baseline.failures.length }),
      })
    } catch (error) {
      console.warn('[SubtaskExecutionConsumer] falha ao rotear baseline vermelho pelo catálogo:', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Bloqueio 5497 (tarefa 1459 / subtarefa 2669): uma subtarefa marcada como
   * `noCode` (`analysis`, `no_code_change`, `external_operation`) que produziu
   * diff real no worktree (`result.hasChanges === true`) não pode ser concluída
   * por `completeNoCodeExecution` — isso descartaria o diff sem commit nem
   * integração. Quando `hasChanges` é `false` ou `undefined`, mantém o fluxo
   * histórico de conclusão sem código.
   */
  private shouldCompleteWithoutCode(result: WorkerResult, noCode: boolean): boolean {
    return result.success && result.hasChanges !== true && (noCode || result.noChangesNeeded === true)
  }

  /**
   * Bloqueio 5497: sempre que `this.testGate` existe (mesmo em `noCode`),
   * injeta o callback diferencial no `WorkerLauncher`. Para subtarefas `noCode`
   * sem diff o `WorkerLauncher` retorna antes de invocá-lo; se houver diff real,
   * prepara baseline + ambiente sob demanda e roda o gate diferencial em vez de
   * cair no fallback legado `runBuild` sem `node_modules` na raiz.
   */
  private createDifferentialGateCallback(
    execution: SubtaskExecutionContext,
    source: QueueMessage,
    alwaysPassAllowBaseOption = false,
  ): ((gateContext: PrimitiveContext, phase: 'post_dev' | 'rework') => Promise<{
    success: boolean
    error?: string
    runId?: number
    newFailureCount?: number
    preExistingFailureCount?: number
    resolvedFailureCount?: number
    retryableByDeveloper?: boolean
  }>) | undefined {
    if (!this.testGate) return undefined
    return async (gateContext: PrimitiveContext, phase: 'post_dev' | 'rework') => {
      if (!gateContext.baselineRunId) {
        // Bloqueio 5466/s2605: o baseline sob demanda é o caminho análogo nomeado
        // na spec — leva grava o primeiro test_run phase='baseline' da execução
        // (noCode com diff na lane normal, recuperação de sessão). A guarda do
        // invariante de baseline limpo vive dentro de `ensureOnDemandBaseline`.
        const ensured = await this.ensureOnDemandBaseline(execution, gateContext, source)
        if (!ensured.success) return ensured
      }
      if (this.environmentPreparer) {
        await (alwaysPassAllowBaseOption || gateContext.allowBaseWorkspace
          ? this.environmentPreparer.prepare(gateContext.worktreePath, { allowBaseWorkspace: gateContext.allowBaseWorkspace })
          : this.environmentPreparer.prepare(gateContext.worktreePath))
      }
      return this.runDifferentialGate(execution, gateContext, phase, source)
    }
  }

  private async ensureOnDemandBaseline(
    execution: SubtaskExecutionContext,
    gateContext: PrimitiveContext,
    source: QueueMessage,
  ): Promise<{ success: boolean; error?: string; retryableByDeveloper?: boolean }> {
    let integration: PreparedWorktree
    try {
      const lineage = lineageBaseFor(execution)
      integration = await this.worktrees.prepareIntegration({
        taskId: execution.taskId,
        repoPath: execution.repoPath,
        repoPathHost: execution.repoPathHost,
        projectLayout: execution.projectLayout,
        ...(lineage
          ? { baseBranch: lineage.lineageBranch, lineageFallbackBase: execution.baseBranch }
          : { baseBranch: execution.baseBranch }),
        subtaskId: execution.subtaskId,
      })
      // Bloqueio 5466/s2605 — caminho análogo do invariante de baseline limpo:
      // em subtarefas noCode com diff (e recuperações) este é o PRIMEIRO (e
      // único) ponto onde phase='baseline'/commit_sha=integration.baseCommit
      // seria gravado. Sujeira no worktree de integração → recusar o baseline
      // sob demanda com mensagem acionável (wait_code citado); aqui o worker DEV
      // já está vivo conduzindo o gate, então o caminho terminal legítimo é o do
      // próprio gate (falha não-retryable) — nunca o falso verde. Sessão
      // baseline_fix ativa é adjudicada pelo guard da lane normal / reconciliador.
      const onDemandDirty = await this.integrationDirtyForBaseline(integration)
      if (onDemandDirty.dirty) {
        return {
          success: false,
          retryableByDeveloper: false,
          error: 'baseline_refused_dirty_integration_worktree: o worktree de integração '
            + `(${integration.integrationPath}) está sujo (${onDemandDirty.entries.slice(0, 8).join(', ') || 'listagem indisponível'}) `
            + 'e o baseline sob demanda foi recusado para não gravar test_run verde sobre ' 
            + `${integration.baseCommit} sem as mudanças da working tree. Ação: commitar/descartar a sujeira na integração ` 
            + 'ou acionar baseline_fix, depois reexecutar.',
        }
      }
      if (this.environmentPreparer) {
        await this.environmentPreparer.prepare(integration.integrationPath)
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return {
        success: false,
        retryableByDeveloper: false,
        error: `Falha ao preparar baseline sob demanda para entrega com diff em subtarefa noCode: ${detail}`,
      }
    }
    let baseline = await this.runBaseline(execution, execution.subtaskId, integration, source)
    if (baseline.status !== 'passed' && this.isEnvironmentFailure(baseline) && this.environmentPreparer) {
      // Bloqueio 5466/s2605 (subtarefa 3 — ramo de retomada): o retry de ambiente
      // do baseline sob demanda re-executava `runBaseline` (e o `prepare` na
      // integração) sem reavaliar a sujeira — paridade com o retry da lane
      // normal (subtarefa 2): entre o primeiro baseline e o retry uma sessão
      // baseline_fix concorrente pode ter sujo o worktree, e o 2º runBaseline
      // carimbaria `phase='baseline'`/`commit_sha=integration.baseCommit` sobre
      // arquivos que não estão no commit. Aqui o worker DEV está vivo conduzindo
      // o gate, então a recusa é pela via do próprio gate (falha não-retryable
      // com o wait_code), nunca o falso verde.
      const retryDirty = typeof this.worktrees.worktreeDirtyStatus === 'function'
        ? await this.worktrees.worktreeDirtyStatus(integration.integrationPath)
        : await this.integrationDirtyForBaseline(integration)
      if (retryDirty.dirty) {
        return {
          success: false,
          retryableByDeveloper: false,
          error: 'baseline_refused_dirty_integration_worktree: o worktree de integração '
            + `(${integration.integrationPath}) ficou sujo antes do retry de ambiente do baseline sob demanda `
            + `(${retryDirty.entries.slice(0, 8).join(', ') || 'listagem indisponível'}); o 2º runBaseline foi recusado `
            + `para não gravar test_run verde sobre ${integration.baseCommit} sem as mudanças da working tree. `
            + 'Ação: aguardar persistBaselineCorrection commitar a correção (sessão baseline_fix ativa) ou '
            + 'commitar/descartar a sujeira na integração, depois reexecutar.',
        }
      }
      await this.environmentPreparer.prepare(integration.integrationPath)
      baseline = await this.runBaseline(execution, execution.subtaskId, integration, source)
    }
    if (baseline.status !== 'passed' && this.isEnvironmentFailure(baseline)) {
      return {
        success: false,
        retryableByDeveloper: false,
        error: `O ambiente do baseline sob demanda não pôde ser preparado automaticamente: ${this.failureSummary(baseline)}`,
      }
    }
    gateContext.baselineRunId = baseline.id
    return { success: true }
  }

  private async runDifferentialGate(
    execution: SubtaskExecutionContext,
    context: PrimitiveContext,
    phase: Exclude<TestRunPhase, 'baseline' | 'monitor_recovery' | 'pre_deploy'>,
    source: QueueMessage,
  ) {
    if (!this.testGate || !context.baselineRunId) return { success: false, error: 'Baseline de testes ausente' }
    // Bloqueio 5378: a entrega do DEV vive no working tree até a integração e o
    // commitSha do input é constante por execução. O fingerprint do estado do
    // worktree entra na chave lógica do gate para que cada rework revalide a
    // correção de verdade em vez de receber o resultado concluído do anterior.
    const workspaceStateFingerprint = await computeWorkspaceStateFingerprint(context.worktreePath)
    const run = await this.testGate.request({
      projectId: execution.projectId, taskDatabaseId: execution.databaseTaskId, subtaskId: execution.subtaskId,
      phase, baselineRunId: context.baselineRunId, commitSha: context.baseCommitSha ?? '',
      baseCommitSha: context.baseCommitSha, branchName: context.branchName, workspacePath: context.worktreePath,
      buildCommand: execution.buildCommand, testCommand: execution.testCommand,
      workspaceStateFingerprint,
    }, source)
    const success = run.comparisonStatus === 'no_regression'
    const inconclusive = run.comparisonStatus === 'inconclusive'
    if (!success) {
      await this.routeGateFailure(execution, source, context, run, phase)
    }
    return {
      success, runId: run.id, newFailureCount: run.newFailures.length,
      preExistingFailureCount: run.preExistingFailures.length, resolvedFailureCount: run.resolvedFailures.length,
      retryableByDeveloper: !inconclusive,
      ...(success ? {} : inconclusive
        // comparisonStatus 'inconclusive' só é produzido por flakyDetected no
        // TestGateService (falha nova que não se reproduziu na reexecução de
        // confirmação). A mensagem anterior culpava divergência de ambiente,
        // o que desviou o diagnóstico do bloqueio 3469 (isas-mt-07).
        ? { error: 'Gate inconclusivo: falha nova no pós-DEV não se reproduziu na reexecução de confirmação (teste instável sob carga). A alteração não foi atribuída ao DEV; nenhuma divergência de ambiente foi detectada.' }
        : { error: [
            `Sua alteração introduziu ${run.newFailures.length} regressão(ões) nova(s):`,
            run.newFailures.map((failure, index) => `${index + 1}. ${failure.suite}${failure.testCase ? ` > ${failure.testCase}` : ''}: ${failure.normalizedMessage}`).join('\n'),
            '',
            `As ${run.preExistingFailures.length} falha(s) preexistente(s) permanecem fora do seu escopo e não devem ser corrigidas neste rework.`,
          ].join('\n') }),
    }
  }

  private async routeGateFailure(
    execution: SubtaskExecutionContext,
    source: QueueMessage,
    context: PrimitiveContext,
    run: TestRunResult,
    phase: Exclude<TestRunPhase, 'baseline' | 'monitor_recovery' | 'pre_deploy'>,
  ): Promise<void> {
    if (!this.governedFailureHandler) return
    try {
      await this.governedFailureHandler.handleFailure('gate_result', {
        taskId: execution.taskId,
        subtaskId: execution.subtaskId,
        executionId: source.executionId,
        generation: context.generation,
        repoPath: execution.repoPath,
        agentId: execution.agentId,
        metadata: {
          phase,
          testRunId: run.id,
          comparisonStatus: run.comparisonStatus,
          newFailureCount: run.newFailures.length,
        },
      }, {
        code: 'integration_gate_failed',
        message: run.comparisonStatus === 'inconclusive'
          ? 'Gate diferencial inconclusivo'
          : `Gate diferencial acusou ${run.newFailures.length} regressão(ões)`,
        actionResult: JSON.stringify({ testRunId: run.id, phase, comparisonStatus: run.comparisonStatus }),
      })
    } catch (error) {
      console.warn('[SubtaskExecutionConsumer] falha ao rotear resultado do gate pelo catálogo:', error instanceof Error ? error.message : String(error))
    }
  }

  private validateContext(context: SubtaskExecutionContext): void {
    const missing = [
      ['projectSlug', context.projectSlug], ['repoPath', context.repoPath], ['baseBranch', context.baseBranch],
      ['agentId', context.agentId], ['buildCommand', context.buildCommand], ['testCommand', context.testCommand],
    ].filter(([, value]) => !value).map(([key]) => key)
    if (missing.length > 0) throw new Error(`Contexto de execução incompleto: ${missing.join(', ')}`)
  }

  private async buildPrompt(context: SubtaskExecutionContext, workspacePath: string): Promise<DevelopmentPrompt> {
    const hardcoded = this.buildHardcodedPrompt(context, workspacePath)

    if (this.promptResolver) {
      try {
        const values: Record<string, string> = {
          '**TITULOTAREFA**': context.taskTitle,
          '**DESCRICAOTAREFA**': context.taskDescription || '',
          '**NUMSUBTAREFA**': String(context.seq),
          '**TITULOSUBTAREFA**': context.title,
          '**ESCOPO**': context.scope,
          '**CRITERIOSACEITE**': context.acceptanceCriteria.join('; ') || 'validar o resultado solicitado',
          '**WORKSPACE**': workspacePath,
          '**COMPLETION_KIND**': context.completionKind ?? 'legado/ausente',
        }
        const resolved = await this.promptResolver.resolve({
          key: 'dev.primeira_rodada_tarefa',
          values,
          fallback: hardcoded.header,
          taskId: context.taskId,
          subtaskId: context.subtaskId,
        })
        if (resolved.text) {
          // A restrição absoluta de caminho é invariante de segurança (incidente
          // 2026-12-03): garantida mesmo quando o template gerenciado substitui
          // o header hardcoded. No modo urgente (workspace === repoPath) vale a
          // variante do regime — a base é o workspace autorizado, não SOMENTE-LEITURA.
          const urgentWorkspace = context.urgente === true
            || (Boolean(workspacePath) && Boolean(context.repoPath)
              && resolve(workspacePath) === resolve(context.repoPath))
          const restriction = urgentWorkspace
            ? buildUrgentPathRestrictionBriefing(workspacePath, [context.repoPath, context.repoPathHost])
            : buildPathRestrictionBriefing(workspacePath, [context.repoPath, context.repoPathHost])
          const baseHeader = resolved.text.includes('RESTRICAO ABSOLUTA DE CAMINHO')
            ? resolved.text
            : `${resolved.text}\n${restriction}`
          // O template gerenciado substitui o header, mas o contrato de
          // completion_kind é invariante dele — incidente 2147 (1276): o gate
          // cobrava rótulos de external_operation que o template nunca ensinou,
          // recusando ::DONE:: legítimo e promovendo modelo à toa.
          const invariant = completionKindProtocolGuard(resolved.text, context.completionKind)
          const header = invariant.length ? `${baseHeader}\n${invariant.join('\n')}` : baseHeader
          return { header, context: hardcoded.context, scopeEvidence: this.scopeEvidence(context) }
        }
      } catch (error) {
        // Resolver failure — fall through to hardcoded prompt
      }
    }

    return hardcoded
  }

  private buildHardcodedPrompt(context: SubtaskExecutionContext, workspacePath: string): DevelopmentPrompt {
    const description = context.taskDescription || 'N/A'
    const generation = context.generation ?? 1
    const generationNote = generation > 1
      ? [
          `Esta é a generation ${generation} da tarefa. As generations anteriores já foram deployadas.`,
          'Faça apenas mudanças incrementais para o ajuste solicitado. Não refaça o que já foi feito.',
        ]
      : []
    // Modo urgente: workspace e diretório-base são o mesmo caminho — a linha de
    // proibição do checkout principal e o briefing SOMENTE-LEITURA contrariam o
    // próprio regime (incidente 2143: agente recebia instruções opostas).
    const urgentWorkspace = context.urgente === true
      || (Boolean(workspacePath) && Boolean(context.repoPath)
        && resolve(workspacePath) === resolve(context.repoPath))
    const header = [
      'Execute somente a subtarefa abaixo no workspace autorizado.',
      `Tarefa: ${context.taskTitle}`,
      `Subtarefa ${context.seq}: ${context.title}`,
      `Escopo: ${context.scope}`,
      `Entregáveis: ${context.deliverables.join('; ') || 'conforme o escopo'}`,
      `Critérios de aceite: ${context.acceptanceCriteria.join('; ') || 'validar o resultado solicitado'}`,
      `Workspace autorizado: ${workspacePath}`,
      urgentWorkspace
        ? 'Este workspace, neste modo urgente, É o próprio diretório-base da tarefa: edite exclusivamente dentro dele e preserve o dirty tree pré-existente.'
        : `Edite exclusivamente o workspace autorizado acima. É proibido editar o checkout principal em ${context.repoPath}.`,
      urgentWorkspace
        ? buildUrgentPathRestrictionBriefing(workspacePath, [context.repoPath, context.repoPathHost])
        : buildPathRestrictionBriefing(workspacePath, [context.repoPath, context.repoPathHost]),
      'Preserve mudanças existentes, não altere outros projetos e não faça push ou deploy.',
      'Siga a disciplina de leitura de código do seu AGENTS.md: grep primeiro, read com offset/limit depois, nunca reler arquivo inteiro.',
      ...generationNote,
      `Classificação da subtarefa (completion_kind): ${context.completionKind ?? 'legado/ausente'}`,
      ...buildCompletionKindBriefing(context.completionKind),
      'Ao terminar e validar, inclua o marcador ::DONE:: na resposta final.',
      // D8/T12: o bloco canônico é o mesmo da versão publicada (migration 0121)
      // e da gramática parseada por src/review/devUncertainty.ts — fonte única.
      DEV_UNCERTAINTY_INSTRUCTION,
    ].join('\n')
    if (description.length > 12_000) {
      return { header, context: `Descrição completa da missão:\n\n${description.substring(0, 30_000)}`, scopeEvidence: this.scopeEvidence(context) }
    }
    return {
      header: `${header}\nDescrição da missão: ${description.substring(0, 12_000)}`,
      context: null,
      scopeEvidence: this.scopeEvidence(context),
    }
  }

  private scopeEvidence(context: SubtaskExecutionContext): string[] {
    return [context.scope, context.taskDescription, ...context.acceptanceCriteria, ...context.deliverables]
  }

  /**
   * Desfecho do gate de capacidade na escalada (task-p2-1240). `provider_limit`:
   * park durável com wait `provider_limit` (subtarefa→pending com provider=NULL,
   * lease removido com wake na mesma transação) e ack — sem publicar falha.
   * `unresolved_provider`: bloqueio durável + pending + remoção do lease já
   * persistidos na MESMA transação da decisão (recordProviderConfigUnresolvedBlock);
   * aqui só fecha a sessão do último attempt e audita — a retomada é conduzida
   * pelo TaskUnblockedConsumer quando o operador resolver a configuração. Em
   * ambos os casos a tentativa em curso não foi consumida e nenhum
   * SUBTASK_EXECUTION_FAILED entra no outbox.
   */
  private async handleProviderHold(
    operationId: string,
    sequence: number,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    context: PrimitiveContext,
    result: WorkerResult,
  ): Promise<void> {
    const hold = result.providerHold!
    this.loopGuards?.finalizeRun(context.sessionKey)
    // A sessão do último attempt fracassado não pode sobreviver ao park: o
    // guard de sessão ativa do park protege execução concorrente real, não
    // resto de tentativa encerrada pelo próprio loop.
    await this.repository.closeDevelopmentSession?.(execution.subtaskId, context.sessionId, context.sessionKey, false)
    if (hold.reason === 'provider_limit') {
      const parked = await this.repository.parkSubtaskForProviderCapacityWait?.(
        execution, message, hold.provider ?? null, hold.limitValue ?? null,
      ) ?? false
      await this.log(operationId, sequence, message, {
        phase: 'completed', outcome: 'executed', subtaskId: execution.subtaskId,
        reasonCode: 'provider_limit',
        result: {
          queue: 'motor_execution_wait_queue', parked, attempts: result.attempts,
          provider: hold.provider ?? null, limitValue: hold.limitValue ?? null,
        },
      })
      return
    }
    await this.log(operationId, sequence, message, {
      phase: 'completed', outcome: 'executed', subtaskId: execution.subtaskId,
      reasonCode: 'provider_config_unresolved',
      result: {
        blocked: true, parked: true, attempts: result.attempts,
        note: 'bloqueio durável + pending persistidos na transação da decisão',
      },
    })
  }

  /** Despacha o desfecho de um run abortado pelo guardrail (requeue ou bloqueio). */
  /**
   * Desfecho da falha de AMBIENTE persistente no gate de build/teste
   * (bloqueio 5489 / subtarefa 2760, tarefa fix-nocode-worktree-env-5489):
   * o run_build já preparou o worktree sob demanda e re-tentou UMA vez; a
   * assinatura ambiental persistiu. NÃO é falha de capacidade do modelo nem
   * erro de código do DEV — sem finishExecution, sem SUBTASK_EXECUTION_FAILED,
   * sem incremento de tentativa, sem cooldown/promoção: bloqueio durável com
   * recomendação específica (distinta da falha de código), sessão fechada e
   * lease liberado para não segurar capacidade (precedente zumbi 1902).
   */
  private async handleEnvironmentGateFailure(
    operationId: string,
    sequence: number,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    context: PrimitiveContext,
    result: WorkerResult,
  ): Promise<void> {
    const subtaskId = execution.subtaskId
    this.loopGuards?.finalizeRun(context.sessionKey)
    await this.repository.closeDevelopmentSession?.(subtaskId, context.sessionId, context.sessionKey, false)
    await this.repository.releaseDevelopmentLeaseAndWake?.(subtaskId)
    const reason = `Falha de ambiente no worktree (gate de build/teste): ${(result.error ?? 'sem detalhe').slice(0, 3000)}. Recomendação: verificar a instalação das dependências do monorepo no worktree autorizado (npm ci na raiz com NODE_ENV=development) antes de re-executar o gate; não é falha de código do DEV nem de capacidade do modelo.`
    const next = await this.repository.blockExecution(execution, message, reason, {
      blockReason: 'environment_gate_failed',
      phase: 'development_gate',
    })
    await this.recordEvent(message.taskId, next.type, {
      subtaskId,
      executionId: message.executionId,
      success: false,
      environmentGateFailure: true,
    })
    await this.log(operationId, sequence, message, {
      phase: 'completed', outcome: 'failed', subtaskId,
      reasonCode: 'environment_gate_failed',
      result: { nextMessageId: next.messageId, nextMessageType: next.type, attempts: result.attempts, error: reason.slice(0, 500) },
    })
  }

  private async handleLoopAbort(
    operationId: string,
    sequence: number,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    sessionKey: string | undefined,
    abort: LoopAbortSignal,
  ): Promise<void> {
    const metrics = this.loopGuards?.snapshot(sessionKey) ?? null
    const outcome = await this.repository.handleLoopAbortedExecution(execution, message, abort, metrics)
    this.loopGuards?.finalizeRun(sessionKey)
    await this.recordEvent(message.taskId, outcome.nextMessage.type, {
      subtaskId: execution.subtaskId,
      executionId: message.executionId,
      motivo: abort.reason,
      acao: outcome.action,
      alvo: abort.path ?? abort.fingerprint ?? null,
      contagem: abort.count,
      requeueCount: outcome.requeueCount,
    })
    await this.log(operationId, sequence, message, {
      phase: 'completed',
      outcome: outcome.action === 'blocked' ? 'failed' : 'executed',
      subtaskId: execution.subtaskId,
      reasonCode: abort.reason,
      result: {
        acao: outcome.action,
        requeueCount: outcome.requeueCount,
        nextMessageId: outcome.nextMessage.messageId,
        nextMessageType: outcome.nextMessage.type,
        diagnostico: abort.message,
      },
    })
  }

  /**
   * Desfecho da falha TRANSITÓRIA de criação de sessão DEV (task-p2-1283,
   * bloqueio 5308) nas duas lanes, no padrão dos gates irmãos
   * (providerHold/loopAbort): adiamento durável via cópia no outbox
   * (`deferExecutionMessage`) — sem finishExecution, sem
   * SUBTASK_EXECUTION_FAILED, sem incremento de tentativa no banco, sem
   * bloqueio, sem cooldown de modelo. O lease 'development' é liberado com
   * wake ANTES do adiamento: a cópia carrega o MESMO executionId e, com lease
   * vivo, cairia no guard de descarte `duplicate_of_running_execution`
   * (incidente 2026-11-20 b3522/s1565) — a liberação é o que garante a
   * retomada level-triggered pelo outbox. Orçamento do ciclo esgotado
   * ('exhausted') NUNCA queima tentativa nem bloqueia (ErrorTaxonomy:
   * infra/capacidade nunca bloqueiam — precedente 3650/TaskCoordinator):
   * alerta durável de persistência do link console↔gateway + novo ciclo com
   * reason sufixado (`#cN`, reinicia a contagem) e backoff maior.
   */
  private async handleDevelopmentCreateTransient(
    operationId: string,
    sequence: number,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    context: PrimitiveContext,
    result: WorkerResult,
    urgent: boolean,
  ): Promise<void> {
    const info = result.transientCreateFailure!
    const subtaskId = execution.subtaskId
    this.loopGuards?.finalizeRun(context.sessionKey)
    // Resíduo de sessão (se houver) não pode sobreviver ao adiamento — os
    // guards de reentrega protegeriam uma execução concorrente real, não o
    // resto de uma tentativa abortada (paridade com handleProviderHold).
    await this.repository.closeDevelopmentSession?.(subtaskId, context.sessionId, context.sessionKey, false)
    const lease = (await this.repository.releaseDevelopmentLeaseAndWake?.(subtaskId)) ?? { deleted: 0, woken: 0 }

    const defer = (this.repository as typeof this.repository & {
      deferExecutionMessage?: (
        message: QueueMessage,
        reason: string,
        options: { delayMs: number; maxDefers: number },
      ) => Promise<'deferred' | 'exhausted'>
    }).deferExecutionMessage
    if (!defer) {
      // Repositório sem capacidade de adiamento: nunca perder silenciosamente
      // (incidente 2026-11-18) — lança para o consumidor nackar e a fila
      // reentregar mais tarde.
      throw new Error(`Adiamento transitório indisponível: repositório sem deferExecutionMessage (subtarefa ${subtaskId})`)
    }
    const maxDefers = Math.max(1, Number(process.env.MOTOR_DEVELOPMENT_CREATE_TRANSIENT_MAX_DEFERS || 40))
    // Backoff exponencial por ciclo com teto de 10min; piso de 30s exigido
    // pelo contrato da feature.
    const delayFor = (cycle: number): number => Math.min(30_000 * 2 ** (Math.max(1, cycle) - 1), 600_000)
    const cycle = parseCreateTransientCycle(
      typeof message.payload.deferReason === 'string' ? message.payload.deferReason : null,
    )
    let activeCycle = Math.max(1, cycle)
    let activeReason = activeCycle === 1 ? DEVELOPMENT_SESSION_CREATE_TRANSIENT : `${DEVELOPMENT_SESSION_CREATE_TRANSIENT}#c${activeCycle}`
    let activeDelay = delayFor(activeCycle)
    let outcome = await defer.call(this.repository, message, activeReason, { delayMs: activeDelay, maxDefers })
    if (outcome === 'exhausted') {
      // Orçamento do ciclo esgotado: o link console↔gateway está com falha
      // PERSISTENTE. Nunca queimar tentativa, nunca bloquear, nunca promover
      // modelo — alerta durável (evento + log com severidade de alerta) e
      // novo ciclo com backoff maior, mantendo a retomada level-triggered.
      await this.recordEvent(message.taskId, `${DEVELOPMENT_SESSION_CREATE_TRANSIENT}_alert`, {
        subtaskId,
        executionId: message.executionId,
        error: info.error.slice(0, 500),
        createAttempts: info.createAttempts ?? null,
        cycle: activeCycle,
        maxDefers,
        urgente: urgent,
        note: 'adiamentos do ciclo esgotados; link console↔gateway com falha persistente — novo ciclo com backoff maior',
      })
      console.warn({
        event: 'development_session_create_transient_persistent',
        alert: true,
        taskId: message.taskId,
        subtaskId,
        executionId: message.executionId,
        cycle: activeCycle,
        maxDefers,
        urgente: urgent,
        error: info.error.slice(0, 300),
      })
      activeCycle = Math.max(2, activeCycle + 1)
      activeReason = `${DEVELOPMENT_SESSION_CREATE_TRANSIENT}#c${activeCycle}`
      activeDelay = delayFor(activeCycle)
      outcome = await defer.call(this.repository, message, activeReason, { delayMs: activeDelay, maxDefers })
    }
    await this.recordEvent(message.taskId, DEVELOPMENT_SESSION_CREATE_TRANSIENT, {
      subtaskId,
      executionId: message.executionId,
      error: info.error.slice(0, 500),
      createAttempts: info.createAttempts ?? null,
      cycle: activeCycle,
      deferReason: activeReason,
      outcome,
      ...(urgent ? { urgente: true } : {}),
    })
    await this.log(operationId, sequence, message, {
      phase: 'completed', outcome: 'executed', subtaskId,
      reasonCode: DEVELOPMENT_SESSION_CREATE_TRANSIENT,
      result: {
        deferred: outcome === 'deferred',
        queue: 'motor_outbox (cópia adiada)',
        deferReason: activeReason,
        delayMs: activeDelay,
        maxDefers,
        cycle: activeCycle,
        attempts: result.attempts,
        createAttempts: info.createAttempts ?? null,
        leaseReleased: lease.deleted,
        ...(urgent ? { urgente: true } : {}),
      },
    })
  }

  /**
   * Tolerância transitória na criação de sessão da lane de baseline/preflight
   * (bloqueio 5370, subtarefa 2366): o 503 "Gateway connection closed" ao abrir a
   * sessão do baseline_fix é o MESMO link instável da lane DEV (task-p2-1283),
   * não baseline vermelho nem falha do modelo. Aqui o preflight adia a execução
   * via cópia durável no outbox (`deferExecutionMessage`) — sem bloqueio, sem
   * `finishExecution`, sem queimar tentativa (o launcher já estornou a contagem)
   * e sem cooldown; orçamento esgotado → alerta durável + novo ciclo com
   * backoff maior (nunca burn/bloqueio). Protótipo da lane DEV, sem lease/sessão
   * persistida a encerrar (o preflight ainda não abriu sessão DEV).
   */
  private async handleBaselineCreateTransient(
    operationId: string,
    sequence: number,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    info: { error: string; createAttempts?: number },
  ): Promise<void> {
    const subtaskId = execution.subtaskId
    const defer = (this.repository as typeof this.repository & {
      deferExecutionMessage?: (
        message: QueueMessage,
        reason: string,
        options: { delayMs: number; maxDefers: number },
      ) => Promise<'deferred' | 'exhausted'>
    }).deferExecutionMessage
    if (!defer) {
      // Repositório sem capacidade de adiamento: nunca perder silenciosamente
      // (incidente 2026-11-18) — lança para o consumidor nackar e reentregar.
      throw new Error(`Adiamento transitório indisponível: repositório sem deferExecutionMessage (subtarefa ${subtaskId})`)
    }
    const maxDefers = Math.max(1, Number(process.env.MOTOR_BASELINE_CREATE_TRANSIENT_MAX_DEFERS || 40))
    const delayFor = (cycle: number): number => Math.min(30_000 * 2 ** (Math.max(1, cycle) - 1), 600_000)
    const cycle = parseCreateTransientCycle(
      typeof message.payload.deferReason === 'string' ? message.payload.deferReason : null,
      BASELINE_SESSION_CREATE_TRANSIENT,
    )
    let activeCycle = Math.max(1, cycle)
    let activeReason = activeCycle === 1
      ? BASELINE_SESSION_CREATE_TRANSIENT
      : `${BASELINE_SESSION_CREATE_TRANSIENT}#c${activeCycle}`
    let activeDelay = delayFor(activeCycle)
    let outcome = await defer.call(this.repository, message, activeReason, { delayMs: activeDelay, maxDefers })
    if (outcome === 'exhausted') {
      // Orçamento do ciclo esgotado: link console↔gateway com falha PERSISTENTE.
      // Nunca queimar tentativa, nunca bloquear — alerta durável e novo ciclo.
      await this.recordEvent(message.taskId, `${BASELINE_SESSION_CREATE_TRANSIENT}_alert`, {
        subtaskId,
        executionId: message.executionId,
        error: info.error.slice(0, 500),
        createAttempts: info.createAttempts ?? null,
        cycle: activeCycle,
        maxDefers,
        note: 'adiamentos do ciclo esgotados no preflight; link console↔gateway com falha persistente — novo ciclo com backoff maior',
      })
      console.warn({
        event: 'baseline_session_create_transient_persistent',
        alert: true,
        taskId: message.taskId,
        subtaskId,
        executionId: message.executionId,
        cycle: activeCycle,
        maxDefers,
        error: info.error.slice(0, 300),
      })
      activeCycle = Math.max(2, activeCycle + 1)
      activeReason = `${BASELINE_SESSION_CREATE_TRANSIENT}#c${activeCycle}`
      activeDelay = delayFor(activeCycle)
      outcome = await defer.call(this.repository, message, activeReason, { delayMs: activeDelay, maxDefers })
    }
    await this.recordEvent(message.taskId, BASELINE_SESSION_CREATE_TRANSIENT, {
      subtaskId,
      executionId: message.executionId,
      error: info.error.slice(0, 500),
      createAttempts: info.createAttempts ?? null,
      cycle: activeCycle,
      deferReason: activeReason,
      outcome,
    })
    await this.log(operationId, sequence, message, {
      phase: 'completed', outcome: 'executed', subtaskId,
      reasonCode: BASELINE_SESSION_CREATE_TRANSIENT,
      result: {
        deferred: outcome === 'deferred',
        queue: 'motor_outbox (cópia adiada)',
        deferReason: activeReason,
        delayMs: activeDelay,
        maxDefers,
        cycle: activeCycle,
        createAttempts: info.createAttempts ?? null,
      },
    })
  }

  private resultForLog(result: WorkerResult): Record<string, unknown> {
    return {
      success: result.success, attempts: result.attempts, model: result.model, failures: result.failures,
      sessionHandedOff: result.sessionHandedOff, loopAbort: result.loopAbort,
      ...(result.providerHold ? { providerHold: result.providerHold } : {}),
      ...(result.transientCreateFailure ? { transientCreateFailure: result.transientCreateFailure } : {}),
      hasChanges: result.hasChanges, buildPassed: result.buildPassed, error: result.error,
      wrongCheckoutDiagnostic: result.wrongCheckoutDiagnostic,
      baselineRunId: result.baselineRunId, postDevRunId: result.postDevRunId,
      preExistingFailureCount: result.preExistingFailureCount, resolvedFailureCount: result.resolvedFailureCount,
      // T8/ST3 — visibilidade do loop de revisão do analista na trilha da
      // execução (resumo T7; ausente quando nenhum callback de revisão foi
      // injetado — paridade byte a byte com o fluxo atual).
      ...(result.review ? { review: result.review } : {}),
    }
  }

  private async finishExecutionFailure(
    operationId: string,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    reason: string,
  ): Promise<void> {
    const result: WorkerResult = { success: false, error: reason, attempts: 0, hasChanges: false, buildPassed: false }
    const sequence = this.testGate ? 4 : 3
    await this.log(operationId, sequence, message, {
      phase: 'primitive', outcome: 'failed', subtaskId: execution.subtaskId,
      primitiveCode: 'start_programmer', reasonCode: 'no_development_model', result: this.resultForLog(result),
    })
    const next = await this.repository.finishExecution(execution, message, result)
    await this.recordEvent(message.taskId, next.type, { subtaskId: execution.subtaskId, executionId: message.executionId, success: false })
    await this.log(operationId, sequence + 1, message, {
      phase: 'completed', outcome: 'failed', subtaskId: execution.subtaskId,
      result: { nextMessageId: next.messageId, nextMessageType: next.type, attempts: 0 },
    })
  }


  private async finishPreparationFailure(
    operationId: string,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    error: unknown,
  ): Promise<void> {
    const reason = error instanceof Error ? error.message : String(error)
    const result: WorkerResult = { success: false, error: `Falha de preparação: ${reason}`, attempts: 1, hasChanges: false, buildPassed: false }
    await this.log(operationId, 2, message, {
      phase: 'primitive', outcome: 'failed', subtaskId: execution.subtaskId,
      primitiveCode: 'prepare_worktree', result: this.resultForLog(result),
    })
    const next = await this.repository.finishExecution(execution, message, result)
    await this.recordEvent(message.taskId, next.type, { subtaskId: execution.subtaskId, executionId: message.executionId, success: false })
    await this.log(operationId, 3, message, {
      phase: 'completed', outcome: 'failed', subtaskId: execution.subtaskId,
      result: { nextMessageId: next.messageId, nextMessageType: next.type, attempts: result.attempts },
    })
  }

  /**
   * T8 — callback de revisão do analista para o WorkerLauncher (D3): wiring
   * do `SubtaskReviewRunner` real (T6) com auditoria nos 3 destinos
   * (T8/ST3): `motor_operation_log` (operationId PRÓPRIO), feed
   * (`tarefa_eventos`) e chat da tarefa (`tarefa_chats`). Critérios de aceite
   * da subtarefa e id do agente analista entram via context (enriquecidos no
   * callback do wiring). Invariantes D2: falha de auditoria nunca altera o
   * veredito; exceção do runner vira `unavailable` sem propagar.
   */
  private buildAnalystReviewCallback(execution: SubtaskExecutionContext, message: QueueMessage): AnalystReviewCallback {
    return createReviewWiringCallback({
      runner: buildSubtaskReviewRunner({
        consoleApi: this.consoleApi,
        pool: this.db as never,
      }),
      pool: this.db as never,
      audit: {
        log: this.operationLogger,
        recordEvent: (evento, payload) => this.recordEvent(message.taskId, evento, payload),
        humanNotifier: this.humanNotifier,
      },
      // Critérios de aceite da subtarefa (V3 + prompt) — o callback do wiring
      // usa o fallback canônico quando ausente/vazio.
      acceptanceCriteria: execution.acceptanceCriteria,
      // Id do analista da tarefa (sessões revisoras no Mapa; §5) — null cai no
      // default `'motor-review'` do wiring.
      analystAgentId: execution.analystAgentId ?? null,
    })
  }

  private async log(
    operationId: string,
    sequence: number,
    message: QueueMessage,
    data: Pick<OperationLogEntry, 'phase' | 'outcome'> & Partial<Pick<OperationLogEntry, 'subtaskId' | 'primitiveCode' | 'result' | 'reasonCode'>>,
  ): Promise<void> {
    await this.operationLogger?.append({
      operationId, sequence, messageId: message.messageId, messageType: message.type,
      correlationId: message.correlationId, causationId: message.causationId,
      taskId: message.taskId, ...data,
    })
  }

  /**
   * Observabilidade pós-conclusão: uma referência de arquivo na evidência de
   * external_operation não deve ficar apontando para um artefato inexistente.
   * A checagem é deliberadamente best-effort: nunca altera a conclusão já
   * persistida nem transforma falha de fs em retry da execução.
   */
  // GAP 2 (artefatos-worktree subtarefa 2): um arquivo citado que existe APENAS
  // como untracked/modificado no worktree (nunca commitado em nenhum ref) sobrevive
  // à checagem de existência acima e morre no cleanup. Endurecer: um caminho
  // presente só dentro do worktree não é persistente → alerta ao monitor. Best-effort.
  private async checkExternalOperationArtifacts(
    operationId: string,
    sequence: number,
    message: QueueMessage,
    execution: SubtaskExecutionContext,
    worktreePath: string,
    response: string,
  ): Promise<{ logEntries: number }> {
    try {
      const citedPaths = extractExternalOperationPaths(response)
      const missing: string[] = []
      const nonPersistent: string[] = []
      for (const citedPath of citedPaths) {
        const diskPath = isAbsolute(citedPath) ? citedPath : resolve(worktreePath, citedPath)
        try {
          await access(diskPath)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ENOENT' || code === 'ENOTDIR') missing.push(citedPath)
          else throw error
        }
      }
      // GAP 2: caminhos que existem APENAS dentro do worktree (untracked/modificado
      // não commitado) não são persistentes — sobrevivem ao access() e somem no
      // cleanup. Só marcamos os citados que já existem (não os ausentes), pois
      // persistência é relevante apenas quando o arquivo está presente no worktree.
      for (const citedPath of extractExternalOperationPaths(response)) {
        const diskPath = isAbsolute(citedPath) ? citedPath : resolve(worktreePath, citedPath)
        try {
          await access(diskPath)
        } catch {
          continue // ausente: já tratado como missing
        }
        if (await this.isConfinedToWorktree(diskPath, worktreePath)) nonPersistent.push(citedPath)
      }
      if (missing.length === 0 && nonPersistent.length === 0) {
        await this.log(operationId, sequence, message, {
          phase: 'primitive', outcome: 'succeeded', subtaskId: execution.subtaskId,
          primitiveCode: 'check_external_operation_artifacts', reasonCode: 'external_operation_artifact_check',
          result: { citedPaths, missingPaths: [], nonPersistentPaths: [] },
        })
        return { logEntries: 1 }
      }

      const reasonCode = nonPersistent.length > 0
        ? 'external_operation_non_persistent_artifact'
        : 'external_operation_missing_artifact'
      const summary = `tarefa=${message.taskId}; subtarefa=${execution.subtaskId}; caminhos ausentes=${missing.join(', ')}; caminhos não persistentes=${nonPersistent.join(', ')}`
      await this.log(operationId, sequence, message, {
        phase: 'primitive', outcome: 'succeeded', subtaskId: execution.subtaskId,
        primitiveCode: 'check_external_operation_artifacts', reasonCode,
        result: { citedPaths, missingPaths: missing, nonPersistentPaths: nonPersistent, worktreePath },
      })
      await this.recordEvent(message.taskId, 'subtask.external_artifact_alert', {
        subtaskId: execution.subtaskId,
        reasonCode,
        citedPaths,
        missingPaths: missing,
        nonPersistentPaths: nonPersistent,
        worktreePath,
      })
      try {
        await this.humanNotifier?.notify({
          taskId: message.taskId,
          blockReason: reasonCode,
          summary,
        })
      } catch (error) {
        console.warn('[SubtaskExecutionConsumer] alerta de artefato externo falhou:', error instanceof Error ? error.message : String(error))
      }
      return { logEntries: 1 }
    } catch (error) {
      await this.log(operationId, sequence, message, {
        phase: 'primitive', outcome: 'failed', subtaskId: execution.subtaskId,
        primitiveCode: 'check_external_operation_artifacts', reasonCode: 'external_operation_artifact_check_failed',
        result: { error: error instanceof Error ? error.message : String(error) },
      })
      console.warn('[SubtaskExecutionConsumer] checagem de artefatos externos falhou:', error instanceof Error ? error.message : String(error))
      return { logEntries: 1 }
    }
  }

  // GAP 2: um caminho citado é NÃO persistente quando existe apenas dentro do
  // worktree da subtarefa — i.e. está untracked ou modificado mas NUNCA commitado
  // no worktree (git status --porcelain -- <path) nem em nenhum ref. Um arquivo
  // commitado em qualquer ref ou fora do worktree continua passando sem alerta.
  private async isConfinedToWorktree(diskPath: string, worktreePath: string): Promise<boolean> {
    try {
      const relativePath = relative(worktreePath, diskPath)
      if (!relativePath || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) return false
      const execFileAsync = promisify(execFile)
      // (1) O status do caminho dentro do worktree identifica untracked/modificado.
      const { stdout: porcelain } = await execFileAsync('git', ['status', '--porcelain', '--', relativePath], { cwd: worktreePath, encoding: 'utf8' })
      if (porcelain.trim() === '') {
        // Sem alteração: pode estar commitado neste HEAD ou fora do worktree
        // (git status -- <path> fora do worktree retorna vazio também).
        // Distingue: se o caminho está FORA do worktree, não é responsabilidade
        // desta salvaguarda — consideramos persistente (fora do escopo do cleanup).
        return false
      }
      if (porcelain.trim().startsWith('??')) {
        // Untracked: não commitado neste HEAD. Verificar se existe em algum ref.
        return !(await this.existsInSomeRef(relativePath, worktreePath))
      }
      // Modificado/restagiado: existe no HEAD mas foi alterado localmente →
      // a versão citada é a modificação local, não commitada → não persistente.
      return true
    } catch {
      // Falha ao inspecionar: não bloquear a conclusão (best-effort) → assume
      // persistente, evitando alertas falsos.
      return false
    }
  }

  // GAP 2: existe em algum ref (HEAD de algum branch ou árvore de objetos) ⇒ o
  // arquivo está gravado de forma persistente e sobrevive ao cleanup do worktree.
  private async existsInSomeRef(relativePath: string, worktreePath: string): Promise<boolean> {
    try {
      const execFileAsync = promisify(execFile)
      // O pathspec restringe a busca ao arquivo citado, em qualquer ref.
      const { stdout } = await execFileAsync('git', ['rev-list', '--all', '--objects', '--', relativePath], { cwd: worktreePath, encoding: 'utf8' })
      return stdout.trim().length > 0
    } catch {
      return false
    }
  }

  private async logWorktreeRecoveries(
    operationId: string,
    sequence: number,
    message: QueueMessage,
    subtaskId: number,
    recoveries: Array<{
      reasonCode: string
      path: string
      action: string
      branch?: string
      quarantinePath?: string
      artifactSalvage?: {
        worktreePath: string
        artifactRoot: string
        files: Array<{ sourcePath: string; artifactPath: string }>
        errors: Array<{ path: string; error: string }>
      }
    }>,
  ): Promise<number> {
    for (const recovery of recoveries) {
      await this.log(operationId, sequence++, message, {
        phase: 'primitive', outcome: 'succeeded', subtaskId,
        primitiveCode: 'recover_worktree', reasonCode: recovery.reasonCode,
        result: recovery,
      })
      if (recovery.reasonCode === 'worktree_artifact_salvaged' && recovery.artifactSalvage) {
        const { artifactSalvage } = recovery
        console.warn({
          event: 'worktree_artifact_salvaged',
          alert: true,
          taskId: message.taskId,
          worktreePath: artifactSalvage.worktreePath,
          recoveredPaths: artifactSalvage.files.map(file => file.artifactPath),
          errors: artifactSalvage.errors,
        })
      }
    }
    return sequence
  }

  /** Auditoria best-effort: indisponibilidade do quadro não interrompe execução. */
  private async recordEvent(taskId: string, event: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.taskEvents?.record(taskId, event, 'motor', payload)
    } catch (error) {
      console.warn(`[Motor v3] Falha ao registrar ${event}:`, error instanceof Error ? error.message : String(error))
    }
  }
}
