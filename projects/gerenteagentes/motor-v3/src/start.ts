/**
 * Motor v3 — Entrypoint
 * 
 * Inicializa todos os módulos e conecta ao MessageBus:
 * 1. Conecta ao MySQL
 * 2. Inicializa MessageBus + EventLogger
 * 3. Carrega catálogo (CatalogLoader)
 * 4. Registra primitivas (ActionExecutor)
 * 5. Inicializa EventClassifier
 * 6. Inicializa Scheduler
 * 7. Inicializa Monitor Bridge
 * 8. Inicia API HTTP (Fastify)
 * 9. Registra handlers de sinais (SIGTERM/SIGINT) e rede de segurança de
 *    rejeições não tratadas (sem exit — último recurso, não substitui o
 *    try/catch na fonte; task posdeploy-claim-lease-resiliencia-1/2317)
 */

import 'dotenv/config'
import { createHash, timingSafeEqual } from 'node:crypto'
import { drizzle } from 'drizzle-orm/mysql2'
import mysql from 'mysql2/promise'
import type { RowDataPacket } from 'mysql2/promise'
import * as schema from './db/schema.js'
import { MessageBus } from './bus/MessageBus.js'
import { EventLogger } from './bus/EventLogger.js'
import { MySqlEventLogger } from './bus/MySqlEventLogger.js'
import { CatalogLoader } from './catalog/CatalogLoader.js'
import { CatalogAdminService, CatalogNotFoundError, CatalogValidationError, type CatalogEntity } from './catalog/CatalogAdminService.js'
import { EventClassifier } from './classifier/EventClassifier.js'
import { ActionExecutor } from './executor/ActionExecutor.js'
import { registerAllPrimitives } from './primitives/index.js'
import { registerDeployPrimitives, type DeployPrimitiveRepository } from './primitives/deploy.js'
import { registerProviderBudgetPrimitives, type DevBudgetPrimitiveRepository } from './primitives/providerBudget.js'
import { Scheduler } from './scheduler/Scheduler.js'
import { MonitorBridge } from './monitor-bridge/MonitorBridge.js'
import { GovernedFailureHandler } from './governance/GovernedFailureHandler.js'
import { createGovernanceFlagResolver } from './governance/RolloutPolicy.js'
import { QueueConsumer } from './queue/QueueConsumer.js'
import { RabbitMqTransport, normalizeRabbitMqPrefetch } from './queue/RabbitMqTransport.js'
import { MotorActivityGate, OutboxPublisher, OutboxStuckReconciler, OutboxDeferAgingWatcher, OUTBOX_STUCK_DEFAULT_THRESHOLD_MS, MessageProcessingClaimReconciler, QueueLeadership, TerminalFailureRouter, createGovernedTerminalFailureHandler, createGovernedAnalysisRecoveryBlocker, createQueueMessage, DlqReconciler, TelegramDlqAlertSender } from './queue/index.js'
import { SUBTASK_EXECUTION_REQUESTED } from './execution/SubtaskExecutionConsumer.js'
import { SUBTASK_VERIFICATION_REQUESTED } from './execution/SubtaskVerificationConsumer.js'
import type { QueueMessage } from './queue/QueueMessage.js'
import { TaskCoordinator, MySqlTaskCoordinatorRepository, AnalysisClaimReconciler, AnalysisSessionRecoveryReconciler, TaskCancelConsumer, TaskEnqueuedConsumer, TaskCreatedConsumer, MySqlTaskEventRecorder, MySqlAnalysisFailureBlocker, MySqlResumeRejectionNotifier, SanitizeSessionService, RealtimeOutboxDispatcher, inspectCancelTerminalState, buildAlreadyTerminalCancelResponse, inspectResumeTerminalState, buildAlreadyTerminalResumeResponse } from './coordinator/index.js'
import { ConsoleAnalystRunner, SESSION_TAKEOVER_SIGNATURE } from './analysis/ConsoleAnalystRunner.js'
import { ConsoleHttpApi } from './analysis/ConsoleHttpApi.js'
import { ContractArtifactStore } from './analysis/ContractArtifactStore.js'
import { ManagedAnalysisPromptResolver } from './analysis/ManagedAnalysisPromptResolver.js'
import { createAnalystModelChainResolver, createAnalystModelChainPairResolver, loadAnalystChainPairs } from './analysis/AnalystModelChain.js'
import { createAnalystProviderModelMismatchAlert } from './analysis/ProviderModelMismatchAlert.js'
import { ManagedDevelopmentPromptResolver } from './analysis/ManagedDevelopmentPromptResolver.js'
import { DerivedTaskStatusResolver } from './status/DerivedTaskStatus.js'
import { buildByStatusPayload, buildRunningHonestyForTask, fetchCapacityWaitingTasks, withOrphanRunningQueue } from './status/CapacityWaitVisibility.js'
import type { UrgentLockLifeReader } from './status/UrgentDrainWaitVisibility.js'
import { fetchAwaitingUrgentWait } from './status/UrgentDrainWaitVisibility.js'
import { WorkerActivityService } from './status/WorkerActivity.js'
import { MySqlCommandPolicyRepository, MySqlOperationLogger } from './commands/index.js'
import { DevelopmentExecutionConsumer, DevelopmentSessionRecoveryReconciler, GitVerificationIntegrator, GitWorktreePreparer, MySqlDevelopmentExecutionRepository, OrphanCapacityQueueReconciler, OrphanWorkWakeReconciler, SubtaskExecutionConsumer, SubtaskTerminalFailureBlocker, SubtaskVerificationConsumer, TaskExecutionReconciler, WorkerConsoleAdapter, validateStandaloneRepoMappings, registerAgentSession } from './execution/index.js'
import { WorkerLauncher } from './worker-launcher/WorkerLauncher.js'
import { ReadLoopGuardRegistry } from './execution/ReadLoopGuard.js'
import { providerFromModel, resolveChainModelProvider } from './execution/ProviderCapacity.js'
import { getDeployDiagnostics } from './deploy/DeployDiagnostics.js'
import { DeployConsumer } from './deploy/DeployConsumer.js'
import { DeployOrphanBatchReconcilerCycle } from './deploy/DeployOrphanBatchReconcilerCycle.js'
import { HeldIntegrationQueueReconciler } from './deploy/HeldIntegrationQueueReconciler.js'
import { SetupCompletionConsumer } from './setup/SetupCompletionConsumer.js'
import { setSetupAlertHandler } from './setup/setupAlertRouting.js'
import { SetupCompletionSweeper } from './setup/SetupCompletionSweeper.js'
import { DeployRepository } from './deploy/DeployRepository.js'
import { dispatchDeployResultFallback } from './deploy/DeployResultCallback.js'
import { runTaskDeployVerification, TaskNotFoundError, DeployVerificationUnavailableError } from './deploy/TaskDeployVerification.js'
import { RemoteBlueGreenDeployer } from './deploy/RemoteBlueGreenDeployer.js'
import { BaselinePreflightRecovery, TestGateConsumer, TestGateJobReconciler, TestGateOrchestrator, TestGateService, TestRecoveryConsumer, WorkspaceEnvironmentPreparer } from './testing/index.js'
import { TaskChatHumanNotifier, ExternalResolutionError, ExternalResolutionHandler, ModelExhaustionAutoResumeReconciler, MonitorBlockerReconciler, MonitorMissionRecoveryReconciler, MonitorPromptResolver, MonitorResolutionConsumer, PostDeployPromptResolver, PostDeployVerifier, resolvePostDeployQueueName, TaskUnblockedConsumer, createTaskBlockedMessage, loadActiveBlocker, ActiveExecutionSweeper, SlotOwnershipWatchdog } from './monitor/index.js'
import { TaskAdjustmentConsumer, TASK_ADJUSTMENT_REQUESTED } from './adjustment/index.js'
import { ProjectGenerationWorker, GenerationClaimReconciler, GenerationTelegramNotifier } from './generation/index.js'
import { FeatureSyncReconciler } from './features/feature-sync-reconciler.js'
import { PostDeployYieldReconciler } from './monitor/PostDeployYieldReconciler.js'
import { PostDeploySessionWatchdog } from './monitor/PostDeploySessionWatchdog.js'
import { createReconcilerSyncConflictHook } from './features/feature-sync-reconciler-hook.js'
import { createFeatureFixExhaustedHook } from './features/feature-fix-exhausted.js'
import { AmbienteTesteReconciler } from './features/ambiente-teste-reconciler.js'
import { AmbienteTesteService } from './features/ambiente-teste-exec.js'
import { ReviewOutcomeReconciler } from './review/ReviewOutcomeReconciler.js'
// task-p2-1398 subtarefa 3 — revisor de plano (Funcionalidade 9): cadeia
// MONITOR + lease/fase plan_review; injetado OPCIONALMENTE no coordinator.
import { PlanReviewRunner } from './review/index.js'
import { PlanReviewPromptResolver } from './review/PlanReviewPromptResolver.js'
import { ensureCompletionTrigger } from './db/ensureTriggers.js'
import { bootstrapMotorV3Catalog } from './db/bootstrap.js'
import { warnOnMigrationJournalIntegrity } from './migrations/MigrationJournalIntegrity.js'
import { normalizeModelNameOr } from './shared/modelNameNormalizer.js'
import { classifyAnalysisSessionFailure } from './shared/analysisSessionFailureClassification.js'
import { classifyFailureSignature, isBudgetFailureSignature, isSessionTakeoverError } from './shared/failureSignature.js'

import { RealtimeMutationBoundary } from './realtime/RealtimeMutationBoundary.js'
import { RealtimeStatusDriftReconciler } from './realtime/RealtimeStatusDriftReconciler.js'

/** Assinatura persistível para falhas do analista (parede/takeover); null quando não é parede. */
function classifyAnalysisWallSignature(message: string): string | null {
  const text=String(message??'')
  if(!text)return null
  const sig=classifyFailureSignature({text})
  // task-p2-1439 desvio 3: takeover passou a ser parede no classificador
  // (`run_interrupted_with_partial_output`); o token de auditoria da 1441
  // (`session_takeover`) permanece prioritário para takeover.
  if(isSessionTakeoverError(text))return SESSION_TAKEOVER_SIGNATURE
  if(isBudgetFailureSignature(sig))return sig
  return null
}

// Config
const PORT = parseInt(process.env.MOTOR_PORT || '3010')
const DB_CONFIG = {
  // A API usa o banco "core"; o catálogo operacional do Motor vive em
  // projeto_640. Permitir configuração própria evita que o Motor tente ler
  // tabelas motor_* no banco da plataforma.
  host: process.env.MOTOR_MYSQL_HOST || process.env.MYSQL_HOST || 'host.docker.internal',
  port: parseInt(process.env.MOTOR_MYSQL_PORT || process.env.MYSQL_PORT || '3308'),
  user: process.env.MOTOR_MYSQL_USER || process.env.MYSQL_USER || 'biblioteca',
  password: process.env.MOTOR_MYSQL_PASSWORD || process.env.MYSQL_PASSWORD || '',
  database: process.env.MOTOR_MYSQL_DATABASE || process.env.MYSQL_DATABASE || 'projeto_640',
  charset: 'utf8mb4',
  multipleStatements: true,
}

// Estado global (para graceful shutdown)
let server: any = null
let scheduler: Scheduler | null = null
let bus: MessageBus | null = null
let queueConsumer: QueueConsumer | null = null
/** Profundidade recente das DLQs (varredura a cada 5 min); exposta no /api/motor/stats. */
let dlqDepths: Record<string, number | null> = {}
let dlqReconciler: DlqReconciler | null = null
let outboxPublisher: OutboxPublisher | null = null
let monitorOutbox: OutboxPublisher | null = null
// Fila DEDICADA do pós-deploy (tarefa monitor-posdeploy-leitura, subtarefa 2):
// transporte/outbox/consumer próprios — a auditoria read-only (PostDeployVerifier)
// sai da fila principal motor.commands e nunca disputa consumidor/prefetch com
// os comandos críticos do pipeline.
let postDeployOutbox: OutboxPublisher | null = null
let postDeployQueueConsumer: QueueConsumer | null = null
let realtimeOutboxDispatcher: RealtimeOutboxDispatcher | null = null
let developmentConsumer: DevelopmentExecutionConsumer | null = null
let subtaskExecutionConsumer: SubtaskExecutionConsumer | null = null
let subtaskVerificationConsumer: SubtaskVerificationConsumer | null = null
let testRecoveryConsumer: TestRecoveryConsumer | null = null
let monitorResolutionConsumer: MonitorResolutionConsumer | null = null
let monitorQueueConsumer: QueueConsumer | null = null
let monitorBlockerReconciler: MonitorBlockerReconciler | null = null
let monitorMissionRecoveryReconciler: MonitorMissionRecoveryReconciler | null = null
// tarefa recuperacao-de-tarefa, subtarefa 2: auto-retomada de bloqueios por
// exaustão de modelos depois da janela configurável.
let modelExhaustionAutoResumeReconciler: ModelExhaustionAutoResumeReconciler | null = null
let taskUnblockedConsumer: TaskUnblockedConsumer | null = null
let testGateQueueConsumer: QueueConsumer | null = null
let testGateOutboxPublisher: OutboxPublisher | null = null
let testGateJobReconciler: TestGateJobReconciler | null = null
let messageProcessingClaimReconciler: MessageProcessingClaimReconciler | null = null
let deployConsumer: DeployConsumer | null = null
let deployOrphanBatchReconcilerTimer: NodeJS.Timeout | null = null
// Varredura periódica de retomada do pós-deploy (subtarefa 2277 — resgate de
// veredito órfão): bootScan/resume só no startup não alcança um órfão criado
// depois do boot (restart ~8min após o claim < janela stale).
let postDeployResumeTimer: NodeJS.Timeout | null = null
// task-p2-1385 subtarefa 4: reconciliador do yield pós-deploy por reativação do pipeline.
let postDeployYieldReconciler: PostDeployYieldReconciler | null = null
let postDeploySessionWatchdog: PostDeploySessionWatchdog | null = null
// Ciclo endurecido do reconciliador de batches órfãos (incidente 19/11):
// try/catch independentes por fase + contagem de falhas consecutivas +
// alerta Telegram. Instância única de processo (sobrevive a trocas de
// liderança para o /api/motor/stats continuar enxergando a contagem).
let deployOrphanReconcilerCycle: DeployOrphanBatchReconcilerCycle | null = null
// task-p2-1272 (subtarefa 2): reconciler level-triggered da fila de integrações
// held (motor_held_integrations). Instância única de processo; o stop() só
// pausa o timer (a contagem de damping de alerta sobrevive a trocas de
// liderança, como o ciclo de batches órfãos).
let heldIntegrationQueueReconciler: HeldIntegrationQueueReconciler | null = null
let cancelConsumer: TaskCancelConsumer | null = null
// TASK_ENQUEUED tem consumo real (setup de projeto da Biblioteca) e não pode
// ser despachado sem consumidor (task-p2-1047, subtarefa 3).
let taskEnqueuedConsumer: TaskEnqueuedConsumer | null = null
// TASK_CREATED (fluxos de correção de deploy GF12–GF15, post-deploy, roteamento)
// ganhou consumidor dedicado no incidente da tarefa 1247: comando auditado e
// ponte canônica para TASK_RESUME_REQUESTED quando a análise ainda não entrou.
let taskCreatedConsumer: TaskCreatedConsumer | null = null
// task-p2-1072 (subtarefa 2): reconciliação de setup_status na conclusão de
// tarefa setup-* por fluxo de desenvolvimento (consumidor + varredura durável).
let setupCompletionConsumer: SetupCompletionConsumer | null = null
let setupCompletionSweeper: SetupCompletionSweeper | null = null
let analysisSessionRecovery: AnalysisSessionRecoveryReconciler | null = null
let developmentSessionRecovery: DevelopmentSessionRecoveryReconciler | null = null
let taskAdjustmentConsumer: TaskAdjustmentConsumer | null = null
let postDeployVerifier: PostDeployVerifier | null = null
let orphanCapacityQueueReconciler: OrphanCapacityQueueReconciler | null = null
let orphanWorkWakeReconciler: OrphanWorkWakeReconciler | null = null
// task-p2-1382 (subtarefa 1): varredor periódico de mensagens PRESAS no outbox.
let outboxStuckReconciler: OutboxStuckReconciler | null = null

/**
 * task-p2-1382 (subtarefa 1): limiar de presa do outbox (ms). Enviável via
 * MOTOR_OUTBOX_STUCK_THRESHOLD_MS; default 5 minutos. Usado pelo
 * OutboxStuckReconciler, pelo TaskCreatedConsumer (ponte), pelo
 * TaskExecutionReconciler (wake/orfão) e pelo HTTP de reconcile manual.
 */
function resolveOutboxStuckThresholdMs(): number {
  const raw = Number(process.env.MOTOR_OUTBOX_STUCK_THRESHOLD_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : OUTBOX_STUCK_DEFAULT_THRESHOLD_MS
}
// task-p2-1426 (subtarefa 1): vigia de envelhecimento do outbox — linhas pending
// adiadas legitimamente (dreno/backoff/lock) ficam invisíveis ao
// OutboxStuckReconciler porque cada adiamento re-escreve updated_at.
let outboxDeferAgingWatcher: OutboxDeferAgingWatcher | null = null
let activeExecutionSweeper: ActiveExecutionSweeper | null = null
// M3 blindagem blue/green: vigilância periódica de posse dos slots no host (alertas deduplicados; sem auto-ação).
let slotOwnershipWatchdog: SlotOwnershipWatchdog | null = null
let projectGenerationWorker: ProjectGenerationWorker | null = null
let generationClaimReconciler: GenerationClaimReconciler | null = null
// task-p2-1168 (GF9): reconciliador boot+ciclo da varredura base→feat. Cobre a
// janela de crash entre deploy confirmado e varredura completa (reexecuta
// `em_andamento` com last_synced_base_sha != HEAD da base sob claim próprio).
let featureSyncReconciler: FeatureSyncReconciler | null = null
// task-p2-1176 (GF17, subtarefa 5): reconciliador boot+ciclo do ambiente de
// testes. Cobre carencia pos-conclusao (grace), vencimento do prazo maximo e
// orfaos de 'subindo'/'derrubando' (motor morreu no meio da operacao remota).
// Derrubada/reconciliacao passam exclusivamente pelo AmbienteTesteService
// (subtarefa 4) — nenhum docker direto, blue/green de producao intocado.
let ambienteTesteReconciler: AmbienteTesteReconciler | null = null
// T10 (V7): reconciliador de outcomes pós-merge das revisões de subtarefa.
let reviewOutcomeReconciler: ReviewOutcomeReconciler | null = null
let realtimeStatusDriftReconciler: RealtimeStatusDriftReconciler | null = null
let readLoopGuards: ReadLoopGuardRegistry | null = null
let queueLeadership: QueueLeadership | null = null

async function start() {
  console.log('[Motor v3] Iniciando...')

  // Não bloqueia o boot: há pendências históricas legítimas, mas o aviso
  // estruturado torna qualquer divergência entre SQL e journal observável.
  await warnOnMigrationJournalIntegrity()

  // 1. Conecta ao MySQL
  console.log('[Motor v3] Conectando ao MySQL...')
  console.log('[Motor v3] DB_CONFIG:', { ...DB_CONFIG, password: '***' })
  const pool = await mysql.createPool(DB_CONFIG)
  const db = drizzle(pool, { schema, mode: 'default' })
  const statusResolver = new DerivedTaskStatusResolver(pool)
  const externalResolutionHandler = new ExternalResolutionHandler(pool)
  const motorActivityGate = new MotorActivityGate(pool)
  const workerActivityService = new WorkerActivityService(pool, () => scheduler?.getActiveExecutions() ?? [], motorActivityGate)
  // task-p2-1298/2214 (B9): o publisher legado saiu do wiring — repositories e
  // ingressos usam exclusivamente a fronteira durável (outbox + despachante).
  const realtimeBoundary = new RealtimeMutationBoundary(pool)

  // O preflight precisa terminar antes de trigger, consumidores, scheduler,
  // HTTP e, principalmente, antes de o CatalogLoader compilar suas queries.
  console.log('[Motor v3] Validando schema e migrations runtime...')
  await bootstrapMotorV3Catalog(pool)
  console.log('[Motor v3] Preflight de schema concluído')
  const [standaloneProjects] = await pool.query<any[]>(
    `SELECT pmc.projeto_id, pc.slug, pmc.repo_path, pmc.repo_path_host
       FROM projeto_motor_config pmc
       LEFT JOIN projetos_captados pc ON pc.id = pmc.projeto_id
      WHERE pmc.project_layout = 'standalone'`,
  )
  await validateStandaloneRepoMappings(standaloneProjects.map(project => ({
    projectId: project.projeto_id, projectSlug: project.slug,
    repoPath: project.repo_path, repoPathHost: project.repo_path_host,
  })))
  if (standaloneProjects.length) console.log(`[Motor v3] Repositórios standalone validados no boot: ${standaloneProjects.length}`)
  realtimeOutboxDispatcher = new RealtimeOutboxDispatcher(pool, {
    endpoint: process.env.LIBRARY_REALTIME_EVENTS_URL ?? 'http://localhost:3001/api/internal/realtime/events',
    token: process.env.LIBRARY_REALTIME_EVENTS_TOKEN,
    activityProvider: () => workerActivityService.getActivity(),
    // task-p2-1298/2212 (B6): deploy.diagnostics.updated a partir do estado
    // persistido — o dispatcher só grava/publica quando a assinatura muda.
    diagnosticsProvider: async () => {
      const diagnostics = await getDeployDiagnostics(pool)
      return { canStart: diagnostics.canStart, pendingRequests: diagnostics.pendingRequests, reasons: diagnostics.reasons }
    },
    activityProjectId: Number(process.env.MOTOR_REALTIME_TENANT_PROJECT_ID ?? 640),
  })
  // Quando a fila durável está habilitada, o dispatcher acompanha a mesma
  // liderança dos consumers; sem fila, preserva o comportamento standalone.
  if (process.env.MOTOR_QUEUE_ENABLED !== 'true') realtimeOutboxDispatcher.start()
  // task-p2-1359/2396: rede level-triggered do status publicado. A cada 5-10s
  // compara o status derivado com o último publicado (realtime_task_status_
  // state, alimentado pela fronteira em toda emissão) e emite
  // task.status.changed (+ contadores) pela própria fronteira quando diverge
  // — cobre o trigger trg_subtarefas_completion_net, SQL manual de emergência
  // e writers futuros sem append. Com fila durável habilitada o ciclo só
  // arranca no holder do lease de liderança (startDurableServices, abaixo);
  // em modo standalone acompanha o dispatcher e a varredura segue
  // serializada pelo GET_LOCK próprio da classe (overlap blue/green seguro).
  if (!realtimeStatusDriftReconciler) {
    realtimeStatusDriftReconciler = new RealtimeStatusDriftReconciler(pool, realtimeBoundary, {
      intervalMs: Number(process.env.MOTOR_REALTIME_STATUS_DRIFT_INTERVAL_MS || 7000),
      windowMs: Number(process.env.MOTOR_REALTIME_STATUS_DRIFT_WINDOW_MS || 30000),
      batchSize: Number(process.env.MOTOR_REALTIME_STATUS_DRIFT_BATCH_SIZE || 50),
    })
  }
  if (process.env.MOTOR_QUEUE_ENABLED !== 'true') {
    await realtimeStatusDriftReconciler.reconcile()
    realtimeStatusDriftReconciler.start()
  }

  // Camada A do invariante de conclusão: trigger de rede de segurança para
  // escritas externas em subtarefas. Falha não derruba o boot (camadas B/C
  // seguem ativas), mas fica logada em destaque.
  try {
    await ensureCompletionTrigger(pool)
  } catch (error) {
    console.error('[Motor v3] FALHA ao instalar trigger de conclusão (camada A):', error instanceof Error ? error.message : String(error))
  }
  console.log('[Motor v3] MySQL conectado')

  // 2. Inicializa MessageBus + EventLogger
  console.log('[Motor v3] Inicializando MessageBus...')
  bus = new MessageBus()
  const logger = new EventLogger()
  // D8 (auditoria do catálogo, task-p2-1279/2148): trilha de mensagens
  // persistida em `motor_event_log` (append-only, best-effort — o sink nunca
  // derruba o bus). Kill-switch operacional: MOTOR_EVENT_LOG_DB_SINK=0.
  if (process.env.MOTOR_EVENT_LOG_DB_SINK !== '0') {
    logger.addSink(new MySqlEventLogger(pool).sink)
  }
  bus.use(logger)
  console.log('[Motor v3] MessageBus inicializado')

  // 3. Carrega catálogo
  console.log('[Motor v3] Carregando catálogo...')
  const catalogLoader = new CatalogLoader(db, bus)
  await catalogLoader.load()
  console.log('[Motor v3] Catálogo carregado')

  // 4. Registra primitivas
  console.log('[Motor v3] Registrando primitivas...')
  const executor = new ActionExecutor(db, catalogLoader)
  registerAllPrimitives(executor)
  // D4a (subtarefa 2150): primitivas de deploy são wrappers finos sobre o
  // DeployRepository, que só nasce junto da fila. O holder late-binding mantém
  // `validateCatalogPrimitives` da boot sem divergência e devolve success:false
  // (trilha, nunca exceção) se o catálogo chamar fora de um runtime com fila.
  let deployRepositoryForPrimitives: DeployPrimitiveRepository | null = null
  registerDeployPrimitives(executor, { getRepository: () => deployRepositoryForPrimitives })
  // task-p2-1450 caso 1420 (subtarefa 1): holder late-bound do critério de vida da lane urgente para a projeção `awaiting_urgent_task` no by-status (mesmo padrão D4a acima) — o repositório só nasce junto da fila.
  let urgentLockLifeHolder: UrgentLockLifeReader | null = null
  // D1/D2 (subtarefa 2151): primitivas de capacidade/orçamento. A de provider é
  // autocontida (reentra no writer canônico com a conexão do claim, levada no
  // metadata); a de orçamento precisa do repositório DEV, que só nasce junto da
  // fila — holder late-bound como em 2150.
  let developmentRepositoryForBudgetPrimitives: DevBudgetPrimitiveRepository | null = null
  registerProviderBudgetPrimitives(executor, {
    pool,
    getRepository: () => developmentRepositoryForBudgetPrimitives,
  })
  const catalogAdmin = new CatalogAdminService(db, catalogLoader, executor, bus)
  const primitiveDivergences = await executor.validateCatalogPrimitives()
  if (primitiveDivergences.length > 0) {
    console.error('[Motor v3] Catálogo referencia primitivas não registradas:', primitiveDivergences)
  }
  console.log('[Motor v3] Primitivas registradas')

  // 5. Inicializa EventClassifier
  console.log('[Motor v3] Inicializando EventClassifier...')
  const classifier = new EventClassifier(db, catalogLoader)
  console.log('[Motor v3] EventClassifier inicializado')

  // 6. Inicializa Scheduler
  console.log('[Motor v3] Inicializando Scheduler...')
  scheduler = new Scheduler(bus)
  scheduler.start()
  console.log('[Motor v3] Scheduler inicializado')
  // A mesma fonte é usada pelo endpoint de compatibilidade e pelo endpoint
  // dedicado, para que o Mapa não observe dois estados diferentes.

  // 7. Inicializa Monitor Bridge
  console.log('[Motor v3] Inicializando Monitor Bridge...')
  const monitorBridge = new MonitorBridge(bus, catalogLoader, classifier, { db })
  const governedFailureHandler = new GovernedFailureHandler(classifier, executor, {
    monitor: monitorBridge,
    // O catálogo só assume autoridade quando a flag correspondente está
    // explicitamente ligada em motor_configuracoes. Ausência/erro de leitura
    // preserva o fallback legado e permite rollback sem restart.
    flagResolver: createGovernanceFlagResolver(pool),
  })
  // D6 (2152): os pontos de setup são funções de módulo (pool por argumento), sem
  // construtor para injetar o handler — registro via registry do módulo, o mesmo
  // padrão de holder late-bound usado para DeployRepository/primitivas em 2150.
  setSetupAlertHandler(governedFailureHandler)
  console.log('[Motor v3] Monitor Bridge inicializado')

  // 8. Fila durável e coordenador (opt-in até RabbitMQ/outbox estarem ativos)
  if (process.env.MOTOR_QUEUE_ENABLED === 'true') {
    const rabbitUrl = process.env.MOTOR_RABBITMQ_URL
    const consoleUrl = process.env.OPENCLAW_CONSOLE_URL
    const consoleToken = process.env.OPENCLAW_CONSOLE_TOKEN
    if (!rabbitUrl || !consoleUrl || !consoleToken) {
      throw new Error('MOTOR_QUEUE_ENABLED exige MOTOR_RABBITMQ_URL, OPENCLAW_CONSOLE_URL e OPENCLAW_CONSOLE_TOKEN')
    }

    // O RabbitMQ pode ficar pronto alguns segundos após o container do Motor.
    // Compartilhar o orçamento entre todos os transports evita que uma fila
    // auxiliar ainda derrube o boot enquanto o broker está subindo.
    const rabbitMqBootstrapConfig = {
      initialConnectTimeoutMs: Number(process.env.MOTOR_RABBITMQ_BOOTSTRAP_TIMEOUT_MS || 150000),
      initialConnectRetryDelayMs: Number(process.env.MOTOR_RABBITMQ_BOOTSTRAP_RETRY_DELAY_MS || 1000),
      initialConnectMaxRetryDelayMs: Number(process.env.MOTOR_RABBITMQ_BOOTSTRAP_MAX_RETRY_DELAY_MS || 10000),
    }

    // Todo o conjunto abaixo é ativado somente pelo holder do lease. A API
    // HTTP continua sendo inicializada depois deste bloco, inclusive em
    // instâncias standby durante o overlap blue-green.
    const startDurableServices = async () => {
    realtimeOutboxDispatcher?.start()
    if (realtimeStatusDriftReconciler) {
      // Uma passada no boot cobre drift adquirido enquanto esta instância era
      // standby; o ciclo periódico assume a partir daqui (líder único).
      await realtimeStatusDriftReconciler.reconcile()
      realtimeStatusDriftReconciler.start()
    }
    // Recuperação do gate setup_not_verified (tarefa
    // motor-visibilidade-setup-not-verified): janela/backoff/teto configuráveis
    // via env (defaults conservadores em SETUP_GATE_RECOVERY_DEFAULTS).
    const positiveInt = (value: string | undefined, fallback: number): number => {
      const parsed = Number(value)
      return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
    }
    const repository = new MySqlTaskCoordinatorRepository(pool, realtimeBoundary, {
      alertAfterMinutes: positiveInt(process.env.MOTOR_SETUP_GATE_ALERT_AFTER_MINUTES, 30),
      alertWindowMinutes: positiveInt(process.env.MOTOR_SETUP_GATE_ALERT_WINDOW_MINUTES, 60),
      redispatchBackoffMinutes: positiveInt(process.env.MOTOR_SETUP_GATE_REDISPATCH_BACKOFF_MINUTES, 30),
      redispatchMaxAttempts: positiveInt(process.env.MOTOR_SETUP_GATE_REDISPATCH_MAX_ATTEMPTS, 3),
    }, governedFailureHandler)
    // Guardrail anti-releitura/anti-loop (task-p2-1151): monitora tool calls do
    // run DEV via SSE do Console (fonte primária) + polling de histórico como
    // rede de proteção; no 6º read do mesmo path ou 5 chamadas idênticas
    // consecutivas aborta o run (sem falha de modelo) e o consumidor requeue a
    // subtarefa sem consumir tentativa (teto de 2 requeues → bloqueio).
    readLoopGuards = new ReadLoopGuardRegistry({
      console: { baseUrl: consoleUrl, token: consoleToken },
      readWarnThreshold: positiveInt(process.env.MOTOR_READ_WARN_COUNT, 3),
      readAbortThreshold: positiveInt(process.env.MOTOR_READ_ABORT_COUNT, 6),
      identicalToolAbortThreshold: positiveInt(process.env.MOTOR_TOOL_LOOP_ABORT_COUNT, 5),
      toolResultCharsAlertThreshold: positiveInt(process.env.MOTOR_TOOL_RESULT_CHARS_ALERT, 150_000),
      abortRun: (session, signal) => consoleApi.abortSession(session, { reason: signal.reason }),
    })
    const consoleApi = new ConsoleHttpApi(consoleUrl, consoleToken, readLoopGuards)
    const contractArtifactStore = new ContractArtifactStore(process.env.MOTOR_AGENT_WORKSPACES_ROOT, consoleApi)
    const analystSessionRows = new Map<string, number>()
    const analystSessionSequences = new Map<string, number>()
    // task-p2-1239 subtarefa 5: alerta estruturado de divergência
    // provider reservado × modelo efetivo da sessão de análise (fail-open,
    // precedente do canal: `provider_config_unresolved` em console.warn JSON).
    const analystProviderMismatchAlert = createAnalystProviderModelMismatchAlert(pool)
    // Tarefa 1389 (classe "normalizado por uma porta, cru pela porta irmã"): o
    // id canônico de tarefa é o NUMÉRICO (`String(tarefa.id)`). Quem consome o
    // resolver de status deve normalizar ANTES de chamar — nunca derivar do id
    // sintético `task-<id>` que a UI monta quando external_id é NULL. O resolver
    // casa `external_id = ? OR CAST(id AS CHAR) = ?`, então o id numérico resolve
    // para toda tarefa (com ou sem external_id real). Sem stripping de prefixo:
    // external_ids reais começam com `task-` (ex.: task-p2-1403).
    const resolveTaskNumericId = async (taskId: string): Promise<number | null> => {
      const [rows] = await pool.query<any[]>('SELECT id FROM tarefas WHERE external_id = ? LIMIT 1', [taskId])
      if (rows[0]?.id) return Number(rows[0].id)
      const numericId = Number(taskId.match(/(\d+)$/)?.[1])
      return Number.isInteger(numericId) ? numericId : null
    }

    const auditAnalyst = async (operation: () => Promise<void>): Promise<void> => {
      try { await operation() } catch (error) {
        console.warn('[Motor v3] Falha ao persistir auditoria da sessão do analista:', error instanceof Error ? error.message : String(error))
      }
    }
    const analyst = new ConsoleAnalystRunner(consoleApi, {
      workspacePreflight: true,
      // Margem antes do consumer_timeout padrão do RabbitMQ (30 minutos),
      // para que a entrega possa ser rejeitada/repetida sem fechar o canal.
      // Subtarefa 4 (task-p2-1441, Desvio 6): este valor é o TETO configurado
      // da Análise, não piso — pares locais (llama-*/ollama*) recebem o piso
      // de 3h (MOTOR_LOCAL_MISSION_MIN_BUDGET_MS) resolvido por candidato no
      // runner via shared/localMissionBudget.ts.
      timeoutMs: Number(process.env.MOTOR_ANALYSIS_TIMEOUT_MS || 1500000),
      pollIntervalMs: Number(process.env.MOTOR_ANALYSIS_POLL_INTERVAL_MS || 5000),
      governedFailureHandler,
      promptResolver: new ManagedAnalysisPromptResolver(pool, contractArtifactStore),
      modelChainResolver: createAnalystModelChainResolver(pool),
      // Bug B (tarefa fix-analyst-reserva-pre-claim, subtarefa 2): candidatos em
      // PARES (modelo+provider da coluna) — sem isso `isCrossProviderFallback`
      // não enxerga modelos de nome puro (`qwen4-35b-a3b-cpu`).
      modelChainPairResolver: createAnalystModelChainPairResolver(pool),
      // task-p2-1381 subtarefa 1 — "Limites por provider": re-check transacional
      // antes do fallback cruzar provider na análise.
      capacityPool: pool,
      modelFailureRecorder: async (model, error) => {
        const reason = error.message.slice(0, 100)
        const [updated] = await pool.query<any>(
          `UPDATE motor_model_cooldown
              SET until = DATE_ADD(NOW(), INTERVAL 10 MINUTE), reason = ?,
                  occurrences = occurrences + 1, updated_at = NOW()
            WHERE model = ? AND until > NOW()`, [reason, model],
        )
        if (updated.affectedRows === 0) {
          await pool.query(
            `INSERT INTO motor_model_cooldown (model, reason, until, occurrences, created_at, updated_at)
             VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE), 1, NOW(), NOW())`, [model, reason],
          )
        }
      },
      onSessionCreated: async (session, context) => auditAnalyst(async () => {
        const tarefaId = await resolveTaskNumericId(context.taskId)
        if (!tarefaId) return
        const [result] = await pool.query<any>(
          `INSERT INTO analyst_task_sessions
             (tarefa_id, session_key, runtime_session_id, model, execution_order,
              analysis_execution_id, analysis_attempt_id, model_attempt, status, opened_at, last_activity_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NOW(), NOW())`,
          [tarefaId, session.sessionKey, session.sessionId, context.model ?? 'console-default', context.modelAttempt,
            context.executionId, context.analysisAttemptId, context.modelAttempt],
        )
        analystSessionRows.set(session.sessionId, Number(result.insertId))
        analystSessionSequences.set(session.sessionId, 0)
        // task-p2-1381 subtarefa 2 — "Limites por provider": persiste o par
        // EFETIVO da sessão (provider/modelo) no fato e no lease de análise, para
        // que providerCapacityDecision conte a vaga sob o provider REAL em
        // execução (fallback erro/429/cooldown troca o provider após a reserva;
        // sem persistência o provider antigo segura slot fantasma e o efetivo
        // fica sem contagem). O lease acompanha o fato — deduplicação por
        // tarefa_id da UNIÃO preservada. task-p2-1116: o espelhamento do modelo
        // da sessão na linha de execução ativa continua aqui (ramo sem provider
        // derivável, ex. `console-default`).
        const effectiveModel = context.model ?? 'console-default'
        // Bug B (tarefa fix-analyst-reserva-pre-claim, subtarefa 2): o provider
        // efetivo vem do PAR da cadeia (mapa model→provider de
        // `project_model_selection`, tipo ANALYST do projeto), com fallback
        // para o prefixo `org/modelo` apenas quando o modelo tem barra.
        // `providerFromModel` sozinho devolve null nos modelos de nome puro
        // deste projeto e o par efetivo nunca era persistido (provider antigo
        // segurava slot fantasma).
        let effectiveProvider = String(context.provider ?? '').trim() || providerFromModel(effectiveModel)
        if (!effectiveProvider) {
          // Cadeia em pares não veio pelo contexto (caminho legado/resumed):
          // resolve pelo mapa do projeto antes de desistir.
          try {
            const [slugRows] = await pool.query<any[]>(
              `SELECT pc.slug AS slug FROM tarefas t JOIN projetos_captados pc ON pc.id = t.projeto_id WHERE t.id = ? LIMIT 1`,
              [tarefaId],
            )
            const projectSlug = String(slugRows[0]?.slug ?? '').trim()
            if (projectSlug) {
              const chainPairs = await loadAnalystChainPairs(pool, projectSlug)
              effectiveProvider = resolveChainModelProvider(effectiveModel, new Map(chainPairs.map(pair => [pair.model, pair.provider] as const))) ?? ''
            }
          } catch (error) {
            console.warn('[Motor v3] Falha ao resolver o par da cadeia ANALYST:', error instanceof Error ? error.message : String(error))
          }
        }
        let reservedProvider: string | null | undefined
        if (effectiveProvider) {
          try {
            const persisted = await repository.persistEffectiveAnalysisPair(
              context.executionId, effectiveProvider, effectiveModel,
            )
            reservedProvider = persisted.previousProvider
          } catch (error) {
            // Fail-open: falha de persistência não bloqueia a sessão nem o
            // alerta; sem parâmetro o alerta relê o fato (ainda com o par
            // reservado) e a divergência continua visível.
            console.warn('[Motor v3] Falha ao persistir par efetivo da análise:', error instanceof Error ? error.message : String(error))
          }
        } else {
          await pool.query(
            `UPDATE motor_active_executions SET model=? WHERE execution_id=? AND phase='analysis'`,
            [effectiveModel, context.executionId],
          )
        }
        // Observabilidade (task-p2-1239 subtarefa 5): se o modelo da sessão
        // pertence a outro provider além do par reservado pelo gate, logar
        // `provider_model_mismatch`. Desde a task-p2-1381 subtarefa 2 compara
        // reserva × par efetivo persistido (reservedProvider capturado antes da
        // persistência). O helper nunca lança — a sessão não é bloqueada em
        // hipótese alguma (fail-open preservado).
        await analystProviderMismatchAlert({
          taskId: context.taskId,
          executionId: context.executionId,
          tarefaId,
          effectiveModel,
          ...(effectiveProvider ? { effectiveProvider, reservedProvider: reservedProvider ?? null } : {}),
        })
      }),
      onSessionResumed: async (session, context) => auditAnalyst(async () => {
        const [rows] = await pool.query<any[]>(`SELECT s.id, COALESCE(MAX(m.sequence_number), 0) AS last_sequence
          FROM analyst_task_sessions s LEFT JOIN analyst_task_session_messages m ON m.session_id = s.id
          WHERE s.runtime_session_id = ? AND s.status IN ('active', 'awaiting_clarification') GROUP BY s.id ORDER BY s.id DESC LIMIT 1`, [session.sessionId])
        if (!rows[0]?.id) return
        analystSessionRows.set(session.sessionId, Number(rows[0].id))
        analystSessionSequences.set(session.sessionId, Number(rows[0].last_sequence ?? 0))
        // Retomada (recovery ou clarificação) religa a sessão à execução atual:
        // o reconciliador de recuperação e o WorkerActivity correlacionam por
        // analysis_execution_id, que precisa refletir o claim vigente.
        await pool.query(
          `UPDATE analyst_task_sessions
              SET status = 'active',
                  analysis_execution_id = COALESCE(?, analysis_execution_id),
                  analysis_attempt_id = COALESCE(?, analysis_attempt_id),
                  model_attempt = COALESCE(?, model_attempt),
                  close_reason = NULL, closed_at = NULL, last_activity_at = NOW()
            WHERE id = ?`,
          [context.executionId ?? null, context.analysisAttemptId ?? null, context.modelAttempt ?? null, rows[0].id],
        )
      }),
      onClarificationCheckpoint: async (session) => auditAnalyst(async () => {
        // Perguntas emitidas: a sessão permanece aberta aguardando a resposta
        // do usuário; o reconciliador de órfãs só trata status='active'.
        const sessionRowId = analystSessionRows.get(session.sessionId)
        if (sessionRowId) await pool.query(
          `UPDATE analyst_task_sessions
              SET status = 'awaiting_clarification', close_reason = NULL, closed_at = NULL, last_activity_at = NOW()
            WHERE id = ? AND status IN ('active', 'awaiting_clarification')`,
          [sessionRowId],
        )
      }),
      onMessageSent: async (session, message, context) => auditAnalyst(async () => {
        const sessionRowId = analystSessionRows.get(session.sessionId)
        if (!sessionRowId || !context.messageKey) return
        const sequence = (analystSessionSequences.get(session.sessionId) ?? 0) + 1
        analystSessionSequences.set(session.sessionId, sequence)
        const content = String(message)
        await pool.query(
          `INSERT INTO analyst_task_session_messages
             (session_id, message_key, sequence_number, role, phase, run_id, content, content_sha256, occurred_at)
           VALUES (?, ?, ?, 'user', ?, ?, ?, ?, NOW())`,
          [sessionRowId, context.messageKey, sequence, context.phase, context.messageKey, content, createHash('sha256').update(content).digest('hex')],
        )
        await pool.query('UPDATE analyst_task_sessions SET last_activity_at = NOW() WHERE id = ?', [sessionRowId])
      }),
      onResponseReceived: async (session, response, context) => auditAnalyst(async () => {
        const sessionRowId = analystSessionRows.get(session.sessionId)
        if (!sessionRowId) return
        const sequence = (analystSessionSequences.get(session.sessionId) ?? 0) + 1
        analystSessionSequences.set(session.sessionId, sequence)
        const content = String(response)
        const messageKey = `${context.messageKey ?? context.analysisAttemptId}:response:${sequence}`
        await pool.query(
          `INSERT INTO analyst_task_session_messages
             (session_id, message_key, sequence_number, role, phase, run_id, content, content_sha256, occurred_at)
           VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?, NOW())`,
          [sessionRowId, messageKey, sequence, context.phase, context.messageKey ?? null, content, createHash('sha256').update(content).digest('hex')],
        )
        await pool.query('UPDATE analyst_task_sessions SET last_activity_at = NOW() WHERE id = ?', [sessionRowId])
      }),
      onSessionCompleted: async (session) => auditAnalyst(async () => {
        const sessionRowId = analystSessionRows.get(session.sessionId)
        if (sessionRowId) await pool.query(`UPDATE analyst_task_sessions SET status = 'completed', close_reason = 'analysis_completed', closed_at = NOW(), last_activity_at = NOW() WHERE id = ?`, [sessionRowId])
      }),
      onSessionFailure: async (session, error, context) => auditAnalyst(async () => {
        const sessionRowId = session ? analystSessionRows.get(session.sessionId) : undefined
        // task-urg-phantom-session-5458: registrar a assinatura de parede física na linha da sessão do analista (migration 0153).
        const signatureToken = (() => { try { return classifyAnalysisWallSignature(error.message) } catch { return null } })()
        if (sessionRowId && signatureToken) {
          await pool.query('UPDATE analyst_task_sessions SET last_failure_signature = ?, last_activity_at = NOW() WHERE id = ?', [signatureToken, sessionRowId]).catch(() => {})
        }
        if (sessionRowId) await pool.query(`UPDATE analyst_task_sessions SET status = 'failed', close_reason = 'analysis_failed', closed_at = NOW(), last_activity_at = NOW() WHERE id = ?`, [sessionRowId])
        const tarefaId = await resolveTaskNumericId(context.taskId)
        if (!tarefaId || !session) return
        const message = error.message.slice(0, 500)
        const fingerprint = createHash('sha256').update(`${context.phase}|${message}`).digest('hex')
        await pool.query(
          `INSERT INTO motor_agent_session_failures
             (tarefa_id, agent_id, session_key, runtime_session_id, analysis_execution_id,
              analysis_attempt_id, phase, run_id, code, message, occurred_at, classification,
              classification_reason, fingerprint)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, ?, ?)`,
          [tarefaId, session.agentId, session.sessionKey, session.sessionId, context.executionId,
            context.analysisAttemptId, context.phase, context.messageKey ?? context.analysisAttemptId,
            'ANALYSIS_SESSION_FAILED', message, classifyAnalysisSessionFailure(message, error),
            'motor_v3_analysis_runner', fingerprint],
        )
      }),
    })
    const transport = new RabbitMqTransport({
      url: rabbitUrl,
      exchange: process.env.MOTOR_RABBITMQ_EXCHANGE || 'motor',
      prefetch: normalizeRabbitMqPrefetch(process.env.MOTOR_RABBITMQ_PREFETCH, 5),
      queue: process.env.MOTOR_RABBITMQ_QUEUE || 'motor.commands',
      retryQueue: process.env.MOTOR_RABBITMQ_RETRY_QUEUE || 'motor.commands.retry',
      deadLetterQueue: process.env.MOTOR_RABBITMQ_DLQ || 'motor.commands.dlq',
      retryDelayMs: Number(process.env.MOTOR_RABBITMQ_RETRY_DELAY_MS || 30000),
      ...rabbitMqBootstrapConfig,
    })
    const mainQueue = process.env.MOTOR_RABBITMQ_QUEUE || 'motor.commands'
    const monitorQueue = process.env.MOTOR_MONITOR_QUEUE || 'motor.monitor'
    const postDeployQueue = resolvePostDeployQueueName()
    const gateQueue = process.env.MOTOR_TEST_GATE_QUEUE || 'motor.test-gates'
    // task-p2-1382 (subtarefa 1): o sink de eventos duráveis é criado antes dos
    // publishers — os alertas `outbox_publish_alert` (N falhas consecutivas de
    // publicação) são gravados em tarefa_eventos pelo próprio publisher.
    const taskEvents = new MySqlTaskEventRecorder(pool)
    outboxPublisher = new OutboxPublisher(pool, transport, mainQueue, mainQueue, { taskEvents })
    await outboxPublisher.start()
    monitorOutbox = new OutboxPublisher(pool, transport, monitorQueue, monitorQueue, { taskEvents })
    await monitorOutbox.start()
    // Outbox da fila dedicada do pós-deploy (mesmo padrão do monitorOutbox):
    // publica EXCLUSIVAMENTE linhas com destination_queue='motor.postdeploy'.
    // O transporte compartilhado aqui é inócuo para a auditoria — quem consome
    // motor.postdeploy é o postDeployQueueConsumer com transporte próprio.
    postDeployOutbox = new OutboxPublisher(pool, transport, postDeployQueue, postDeployQueue, { taskEvents })
    await postDeployOutbox.start()
    const operationLogger = new MySqlOperationLogger(pool)
    const worktreePreparer = new GitWorktreePreparer(process.env.MOTOR_WORKTREE_ROOT || '/data/workspace/projects/codigofonte/biblioteca-global/.motor-v3-worktrees')
    // GF10: resolver de flag governante injetado no repositório de deploy
    // (mesmo padrão GF8 de `deps` opcionais); o HEAD da base usa o default
    // best-effort de `resolveBaseHeadForDeploy` (feature-sync-exec).
    const deployRepository = new DeployRepository(pool, process.env.MOTOR_WORKTREE_ROOT || '/data/workspace/projects/codigofonte/biblioteca-global/.motor-v3-worktrees', {
      flagResolver: createGovernanceFlagResolver(pool),
      // D4a: dá código de catálogo (E65/E66/E67/E49) às consequências de lote;
      // handler presente + flag do ponto ligada = política em tabela, senão o
      // caminho direto de sempre.
      governedFailure: governedFailureHandler,
    })
    deployRepositoryForPrimitives = deployRepository
    urgentLockLifeHolder = deployRepository
    // task-p2-1398 subtarefa 3 — revisor de plano do analista (porta opcional
    // do coordinator). Espelho do wiring dos runners existentes:
    // ConsoleHttpApi compartilhado + pool real + resolver gerenciado de
    // `analista.revisao_plano` (sem fallback hardcoded) e porta transacional
    // de capacidade para o gate da fase `plan_review`. O runner é fail-open por
    // contrato (`plan_review_skipped`); sem ele o fluxo permanece idêntico.
    const planReviewer = new PlanReviewRunner({
      consoleApi: consoleApi as never,
      db: pool as unknown as ConstructorParameters<typeof PlanReviewRunner>[0]['db'],
      promptResolver: new PlanReviewPromptResolver(pool),
      capacityPort: {
        connection: async () => (await pool.getConnection()) as never,
      },
    })

    const coordinator = new TaskCoordinator(repository, analyst, bus!, {
      commandPolicies: new MySqlCommandPolicyRepository(pool),
      operationLogger,
      taskEvents,
      planReviewer,
      governedFailureHandler,
      // Resume de tarefa terminal (incluindo closed = completed sem subtarefas)
      // gera rejeição explícita: evento resume_rejected_terminal + chat legível
      // (task-p2-1047, subtarefa 3; nunca no-op silencioso).
      resumeRejectionNotifier: new MySqlResumeRejectionNotifier(pool),
      analysisFailure: new MySqlAnalysisFailureBlocker(pool),
      maxAnalysisAttempts: Number(process.env.MOTOR_QUEUE_MAX_ATTEMPTS || 3),
      getFallbackProviderHoldReason: async (taskId) => {
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT texto FROM tarefa_chats WHERE tarefa_id = (
             SELECT id FROM tarefas WHERE external_id = ? OR CAST(id AS CHAR) = ? LIMIT 1)
           AND role = 'analyst' ORDER BY id DESC LIMIT 1`, [taskId, taskId],
        )
        return rows[0]?.texto ?? null
      },
      deployLock: deployRepository,
      analysisCapacity: deployRepository,
      // Retomada incremental de clarificação (task-p2-1040): o repositório
      // persiste/localiza checkpoints com fencing por executionId.
      checkpoints: repository,
      publishTaskReady: async (source, payload) => {
        if (!outboxPublisher) throw new Error('Outbox indisponível para TASK_READY_FOR_PROGRAMMING')
        await outboxPublisher.enqueue(createQueueMessage({
          type: 'TASK_READY_FOR_PROGRAMMING',
          taskId: source.taskId,
          executionId: typeof payload.executionId === 'string' ? payload.executionId : source.executionId,
          correlationId: source.correlationId ?? source.messageId,
          causationId: source.messageId,
          payload,
        }))
      },
      // Etapa 6: resume de tarefa bloqueada reemite TASK_BLOCKED → Monitor-Resolvedor.
      publishTaskBlocked: async (source, reason) => {
        if (!monitorOutbox) throw new Error('Outbox do monitor indisponível para TASK_BLOCKED')
        const blocker = await loadActiveBlocker(pool, source.taskId)
        if (!blocker) return
        await monitorOutbox.enqueue(createTaskBlockedMessage({
          taskId: source.taskId,
          executionId: `${source.executionId}-resume-block-${blocker.id}`,
          correlationId: source.correlationId ?? source.messageId,
          causationId: source.messageId,
          payload: {
            blockReason: blocker.block_reason,
            blockCommand: blocker.block_command,
            blockExcerpt: blocker.block_excerpt != null ? String(blocker.block_excerpt) : null,
            subtaskId: blocker.subtarefa_id != null ? Number(blocker.subtarefa_id) : null,
            blockId: Number(blocker.id),
            databaseTaskId: Number(blocker.tarefa_id),
            resumeReason: reason,
          },
        }))
      },
    })
    const developmentRepository = new MySqlDevelopmentExecutionRepository(pool, realtimeBoundary, governedFailureHandler)
    developmentRepositoryForBudgetPrimitives = developmentRepository
    const testGateService = new TestGateService(pool)
    const testGate = new TestGateOrchestrator(pool, gateQueue)
    deployConsumer = new DeployConsumer(
      deployRepository,
      testGate,
      new RemoteBlueGreenDeployer(),
      operationLogger,
      new MySqlCommandPolicyRepository(pool),
      undefined, // hostRepoRoot: default do construtor (DEPLOY_REPO_HOST)
      undefined, // script: default do construtor (MOTOR_DEPLOY_SCRIPT)
      undefined, // timeoutMs: default do construtor (MOTOR_DEPLOY_TIMEOUT_MS)
      worktreePreparer,
      undefined, // operationState: default do construtor
      governedFailureHandler,
      undefined, // githubKnownHostsPath: default do construtor
      undefined, // githubPreflightTimeoutMs: default do construtor
      taskEvents,
      undefined, // reconcileRetrySeconds: default do construtor (env)
      // GF8: varredura pós-deploy usa o pool do motor (executor default).
      { pool },
      // task-p2-1272/2120: janela crítica do batch — TTL/espera do portão via
      // env (defaults no construtor); alerta persistente de lock stale (R7)
      // reusa o sender Telegram dos helds/DLQ.
      undefined, // batchWindowTtlMs: default do construtor (env)
      undefined, // batchWindowAcquireWaitMs: default do construtor (env)
      new TelegramDlqAlertSender(process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_DLQ_CHAT_ID),
    )
    const gateTransport = new RabbitMqTransport({
      url: rabbitUrl, exchange: process.env.MOTOR_RABBITMQ_EXCHANGE || 'motor',
      prefetch: normalizeRabbitMqPrefetch(process.env.MOTOR_TEST_GATE_PREFETCH ?? process.env.MOTOR_RABBITMQ_PREFETCH, 5),
      queue: gateQueue, retryQueue: `${gateQueue}.retry`, deadLetterQueue: `${gateQueue}.dlq`,
      retryDelayMs: Number(process.env.MOTOR_RABBITMQ_RETRY_DELAY_MS || 30000),
      ...rabbitMqBootstrapConfig,
    })
    testGateOutboxPublisher = new OutboxPublisher(pool, gateTransport, gateQueue, gateQueue, { taskEvents })
    await testGateOutboxPublisher.start()
    // task-p2-1382 (subtarefa 1): varredor de mensagens PRESAS no outbox.
    // Janela de instabilidade de motor/fila/Gateway deixa linhas pending além
    // do limiar (default 5min) sem publicação — o recoverAbandonedProcessing
    // só roda no boot. O varredor reseta a presa para pending, dispara flush
    // imediato em todas as filas e grava evento durável 'outbox_stuck_redriven'
    // em tarefa_eventos. NUNCA insere em motor_execution_wait_queue (lição do
    // incidente 1185) e NUNCA re-dirige tarefas com gate humano (pausada/
    // bloqueada/terminal ou comando de cancelamento).
    outboxStuckReconciler = new OutboxStuckReconciler(
      pool,
      {
        thresholdMs: resolveOutboxStuckThresholdMs(),
        intervalMs: Number(process.env.MOTOR_OUTBOX_STUCK_INTERVAL_MS || 60000),
      },
      taskEvents,
      async () => {
        // Re-drive: flush imediato de todas as filas publisher (best-effort).
        await Promise.allSettled([
          outboxPublisher?.flush(),
          monitorOutbox?.flush(),
          postDeployOutbox?.flush(),
          testGateOutboxPublisher?.flush(),
        ])
      },
    )
    await outboxStuckReconciler.reconcile()
    outboxStuckReconciler.start()
    // task-p2-1426 (subtarefa 1): vigia de ENVELHECIMENTO do outbox. Ao
    // contrário do reconciliador de presas, não re-dirige nada — o adiamento é
    // legítimo (dreno/lock/lease). Mede a IDADE DE CRIAÇÃO (created_at) e o
    // defer_count e emite o evento durável 'outbox_defer_aging' uma única vez
    // por mensagem (dedupe em memória + marcador aging_alerted_at), tornando
    // visível o que hoje é falha silenciosa que parece motor parado.
    outboxDeferAgingWatcher = new OutboxDeferAgingWatcher(
      pool,
      {
        alertAgeMinutes: Number(process.env.MOTOR_OUTBOX_AGING_ALERT_MINUTES || 30),
        alertDeferCount: Number(process.env.MOTOR_OUTBOX_AGING_ALERT_DEFERS || 8),
        intervalMs: Number(process.env.MOTOR_OUTBOX_AGING_INTERVAL_MS || 60000),
      },
      taskEvents,
    )
    await outboxDeferAgingWatcher.reconcile()
    outboxDeferAgingWatcher.start()
    // Claims de processamento sobrevivem a quedas do consumidor. A primeira
    // passagem ocorre antes dos consumers e o timer cobre claims criados
    // durante a operação; claims sem outbox são apenas terminalizados.
    messageProcessingClaimReconciler = new MessageProcessingClaimReconciler(pool, {
      intervalMs: Number(process.env.MOTOR_MESSAGE_CLAIM_RECONCILER_INTERVAL_MS || 300000),
      processingTimeoutSeconds: Number(process.env.MOTOR_MESSAGE_PROCESSING_TIMEOUT_SECONDS || 300),
    })
    const claimRecovery = await messageProcessingClaimReconciler.reconcile()
    if (claimRecovery.failed > 0) {
      console.log(`[Motor v3] Claims de mensagens expirados no boot: falhos=${claimRecovery.failed} republicados=${claimRecovery.requeued} sem_outbox=${claimRecovery.withoutOutbox}`)
    }
    messageProcessingClaimReconciler.start()
    const testGateConsumer = new TestGateConsumer(pool, testGateService, operationLogger, mainQueue)
    testGateQueueConsumer = new QueueConsumer(gateTransport, message => testGateConsumer.handle(message), {
      queue: gateQueue, maxAttempts: Number(process.env.MOTOR_QUEUE_MAX_ATTEMPTS || 3),
    }, pool, motorActivityGate, governedFailureHandler)
    await testGateQueueConsumer.start()
    // Jobs de gate órfãos (worker morto com job em processing/pending) travam o
    // isMotorIdle() para sempre; o reconciliador reenfileira TEST_RUN_REQUESTED
    // no boot e periodicamente (claim SQL do consumer garante idempotência).
    testGateJobReconciler = new TestGateJobReconciler(pool, {
      enqueue: async message => {
        if (!testGateOutboxPublisher) throw new Error('Outbox de gates indisponível para recuperação')
        await testGateOutboxPublisher.enqueue(message)
      },
      staleMinutes: Number(process.env.MOTOR_TEST_GATE_STALE_MINUTES || 20),
      intervalMs: Number(process.env.MOTOR_TEST_GATE_RECOVERY_INTERVAL_MS || 300000),
    })
    await testGateJobReconciler.reconcile()
    testGateJobReconciler.start()
    developmentConsumer = new DevelopmentExecutionConsumer(
      developmentRepository,
      operationLogger,
      deployRepository,
      // task-p2-1272/2122: DEPLOY_DRAIN_MODE no chat quando o claim DEV é
      // segurado pelo portão de swap/dreno (motivo canônico, melhor-esforço).
      taskEvents,
    )
    const environmentPreparer = new WorkspaceEnvironmentPreparer()
    const developmentConsole = new WorkerConsoleAdapter(consoleApi, {
      onSessionCreated: async (session, input) => {
        const metadata = input.metadata
        if (!metadata.databaseTaskId || !metadata.subtaskId || !metadata.executionId) {
          throw new Error('Sessão DEV sem contexto durável completo')
        }
        const connection = await pool.getConnection()
        try {
          await connection.beginTransaction()
          // task-p2-1273 (incidente 2109): registra a sessão DEV via helper
          // compartilhado — fecha na MESMA transação a sessão 'development'
          // active anterior da mesma subtarefa (chave distinta = escalada de
          // modelo) antes do upsert, com close_reason 'superseded_by:<chave>'
          // e purpose explícito. Retry na mesma chave NÃO fecha a linha.
          await registerAgentSession(connection, {
            subtaskId: metadata.subtaskId,
            agentId: session.agentId,
            model: normalizeModelNameOr(input.model, 'console-default'),
            sessionKey: session.sessionKey,
            runtimeSessionId: session.sessionId,
            purpose: 'development',
          })
          await developmentRepository.registerDevelopmentLease({
            executionId: metadata.executionId,
            taskDatabaseId: metadata.databaseTaskId,
            subtaskId: metadata.subtaskId,
            ttlMs: Number(process.env.MOTOR_DEVELOPMENT_LEASE_TTL_MS || 120000),
            // task-p2-1116: modelo da sessão DEV recém-criada (mesma fonte do
            // INSERT de motor_agent_sessions acima). task-p2-1885: normalizado
            // junto com a coluna model para manter lease e sessão consistentes.
            model: normalizeModelNameOr(input.model, 'console-default'),
          })
          await connection.query(
            `UPDATE tarefa_contextos_execucao SET estado='closed', closed_at=NOW(), updated_at=NOW()
              WHERE subtarefa_id=? AND fase='development' AND estado!='closed'`,
            [metadata.subtaskId],
          )
          await connection.query(
            `INSERT INTO tarefa_contextos_execucao
              (tarefa_id, subtarefa_id, fase, sessao_chave, agent_id, modelo, worktree_path,
               branch_name, estado, last_run_id, last_checkpoint_at, resumo_contexto, created_at, updated_at)
             VALUES (?, ?, 'development', ?, ?, ?, ?, ?, 'active', ?, NOW(), ?, NOW(), NOW())`,
            [metadata.databaseTaskId, metadata.subtaskId, session.sessionKey, session.agentId,
              input.model ?? null, metadata.worktreePath ?? null, metadata.branchName ?? null,
              metadata.executionId, JSON.stringify({ baselineRunId: metadata.baselineRunId ?? null, generation: metadata.generation ?? 1 })],
          )
          await connection.commit()
        } catch (error) {
          await connection.rollback()
          throw error
        } finally {
          connection.release()
        }
      },
    })
    // As lanes monitor/postDeploy NÃO registram linhas próprias em
    // `motor_agent_sessions` (apenas `development` e `baseline_fix` passam por
    // `registerAgentSession`), portanto não há UPDATE a executar aqui.
    // O supersede neutro real ocorre em `closeSupersededAgentSessions` e
    // `closeSupersededAgentSessionByRuntime` (AgentSessionRegistry.ts).
    const monitorWorker = new WorkerLauncher({
      maxAttempts: Number(process.env.MOTOR_MONITOR_MAX_ATTEMPTS || 2),
      // Baseline pode executar npm ci e a suíte inteira; não compartilha o
      // orçamento curto do monitor periódico.
      timeoutMs: Number(process.env.MOTOR_BASELINE_FIX_TIMEOUT_MS || 3600000),
      handoffSessionOnTimeout: true,
      sandboxRoot: process.env.MOTOR_WORKTREE_ROOT || '/data/workspace/projects/codigofonte/biblioteca-global/.motor-v3-worktrees',
      governedFailureHandler,
      releaseLocalOwnership: sessionId => baselineConsole.releaseLocalOwnership(sessionId),
    })
    const baselineConsole = new WorkerConsoleAdapter(consoleApi, {
      onSessionCreated: async (session, input) => {
        const metadata = input.metadata
        if (!metadata.databaseTaskId || !metadata.subtaskId || !metadata.executionId) {
          throw new Error('Sessão baseline-fix sem contexto durável completo')
        }
        const connection = await pool.getConnection()
        try {
          await connection.beginTransaction()
          // task-p2-1273 (incidente 2109): mesmo padrão do hook DEV — fecha na
          // MESMA transação a sessão 'baseline_fix' active anterior da mesma
          // subtarefa (chave distinta) antes do upsert; retry na mesma chave
          // não fecha a linha reativada.
          await registerAgentSession(connection, {
            subtaskId: metadata.subtaskId,
            agentId: session.agentId,
            model: normalizeModelNameOr(input.model, 'console-default'),
            sessionKey: session.sessionKey,
            runtimeSessionId: session.sessionId,
            purpose: 'baseline_fix',
          })
          await connection.query(
            `UPDATE tarefa_contextos_execucao SET estado='closed', closed_at=NOW(), updated_at=NOW()
              WHERE subtarefa_id=? AND fase='baseline_fix' AND estado!='closed'`, [metadata.subtaskId],
          )
          await connection.query(
            `INSERT INTO tarefa_contextos_execucao
              (tarefa_id, subtarefa_id, fase, sessao_chave, agent_id, modelo, worktree_path,
               branch_name, estado, last_run_id, last_checkpoint_at, resumo_contexto, created_at, updated_at)
             VALUES (?, ?, 'baseline_fix', ?, ?, ?, ?, ?, 'active', ?, NOW(), ?, NOW(), NOW())`,
            [metadata.databaseTaskId, metadata.subtaskId, session.sessionKey, session.agentId,
              input.model ?? null, metadata.worktreePath ?? null, metadata.branchName ?? null,
              metadata.executionId, JSON.stringify({ baselineRunId: metadata.baselineRunId ?? null, generation: metadata.generation ?? 1 })],
          )
          await connection.commit()
        } catch (error) { await connection.rollback(); throw error } finally { connection.release() }
      },
      // Briefing adiado quando a lane está ocupada (tarefa baseline-fix-sessao-
      // por-execucao-1, subtarefa 2): mesmo padrão do evento
      // `analysis_recovery_deferred_lane_busy` — o adiamento não fecha sessão e
      // não registra falha; fica como evidência melhor esforço para auditoria.
      onDeferredInjection: async input => {
        const taskId = typeof input.databaseTaskId === 'number' ? String(input.databaseTaskId) : ''
        if (!taskId) return // sem vínculo durável não há como auditar — melhor esforço
        try {
          await taskEvents.record(taskId, 'baseline_fix_injection_deferred_lane_busy', 'motor', {
            sessionId: input.sessionId ?? null,
            sessionKey: input.sessionKey ?? null,
            messageLength: input.messageLength,
          })
        } catch {
          // Auditoria best-effort — nunca derruba o caminho do adiamento.
        }
      },
    })
    const baselineRecovery = new BaselinePreflightRecovery(
      pool, monitorWorker, baselineConsole, db, testGate,
    )
    subtaskExecutionConsumer = new SubtaskExecutionConsumer(
      developmentRepository,
      worktreePreparer,
      new WorkerLauncher({
        maxAttempts: Number(process.env.MOTOR_WORKER_MAX_ATTEMPTS || 3),
        timeoutMs: Number(process.env.MOTOR_WORKER_TIMEOUT_MS || 4_800_000),
        globalTimeoutMs: Number(process.env.MOTOR_WORKER_GLOBAL_TIMEOUT_MS || 5_100_000),
        handoffSessionOnTimeout: true,
        sandboxRoot: process.env.MOTOR_WORKTREE_ROOT || '/data/workspace/projects/codigofonte/biblioteca-global/.motor-v3-worktrees',
        governedFailureHandler,
        // GF14 §8.1.5: worker_exhausted em tarefa de correção (syncfix-*/
        // deployfix-*) emite feature_fix_exhausted via catálogo (gate
        // MOTOR_FEATURES_ENABLED no emissor). Hook isolado: falha vira eco,
        // nunca altera o resultado do worker.
        onFeatureFixExhausted: createFeatureFixExhaustedHook({ pool }),
        loopGuards: readLoopGuards ?? undefined,
        releaseLocalOwnership: sessionId => developmentConsole.releaseLocalOwnership(sessionId),
      }),
      developmentConsole,
      db,
      operationLogger,
      testGate,
      environmentPreparer,
      baselineRecovery,
      deployRepository,
      new ManagedDevelopmentPromptResolver(pool),
      governedFailureHandler,
      taskEvents,
      new TaskChatHumanNotifier(pool),
      readLoopGuards ?? undefined,
    )
    developmentSessionRecovery = new DevelopmentSessionRecoveryReconciler(
      pool,
      developmentRepository,
      subtaskExecutionConsumer,
      consoleApi,
      developmentConsole,
      {
        taskEvents,
        intervalMs: Number(process.env.MOTOR_DEVELOPMENT_RECOVERY_INTERVAL_MS || 30000),
        staleMinutes: Number(process.env.MOTOR_DEVELOPMENT_RECOVERY_STALE_MINUTES || 35),
        loopRepeatThreshold: Number(process.env.MOTOR_DEVELOPMENT_LOOP_REPEAT_THRESHOLD || 5),
        maxNoProgressTouches: Number(process.env.MOTOR_DEVELOPMENT_RECOVERY_MAX_NO_PROGRESS_TOUCHES || 30),
        noProgressAlertThreshold: Number(process.env.MOTOR_DEVELOPMENT_RECOVERY_NO_PROGRESS_ALERT_THRESHOLD || 5),
        // D2 (subtarefa 2151): esgotamento de orçamento roteado pelo catálogo (E69);
        // flag desligada = reconciler bloqueia direto como hoje.
        governedFailureHandler,
      },
    )
    subtaskVerificationConsumer = new SubtaskVerificationConsumer(
      developmentRepository,
      // Bloqueio 5343: o pool permite auditar (best-effort) o reset emergencial
      // da integração de verificação via evento no outbox.
      new GitVerificationIntegrator(worktreePreparer, undefined, pool),
      operationLogger,
      taskEvents,
    )
    testRecoveryConsumer = new TestRecoveryConsumer(
      pool, worktreePreparer,
      monitorWorker,
      new WorkerConsoleAdapter(consoleApi), db, testGate,
      governedFailureHandler,
    )
    // Monitor-Resolvedor de bloqueios (docs/MONITOR-RESOLVEDOR-DE-BLOQUEIOS.md):
    // missão longa (pode corrigir o motor, mergear na base e rodar deploy) —
    // launcher dedicado com timeout maior que o do monitor de testes.
    const monitorResolutionWorker = new WorkerLauncher({
      maxAttempts: Number(process.env.MOTOR_MONITOR_RESOLUTION_MAX_ATTEMPTS || 2),
      timeoutMs: Number(process.env.MOTOR_MONITOR_RESOLUTION_TIMEOUT_MS || 3600000),
      sandboxRoot: process.env.MOTOR_WORKTREE_ROOT || '/data/workspace/projects/codigofonte/biblioteca-global/.motor-v3-worktrees',
    })
    monitorResolutionConsumer = new MonitorResolutionConsumer(
      pool, worktreePreparer, monitorResolutionWorker, new MonitorPromptResolver(pool),
      taskEvents, new WorkerConsoleAdapter(consoleApi), db, new TaskChatHumanNotifier(pool),
      undefined, consoleApi,
    )
    const monitorTransport = new RabbitMqTransport({
      url: rabbitUrl, exchange: process.env.MOTOR_RABBITMQ_EXCHANGE || 'motor',
      prefetch: normalizeRabbitMqPrefetch(process.env.MOTOR_MONITOR_PREFETCH ?? process.env.MOTOR_RABBITMQ_PREFETCH, 5),
      queue: monitorQueue, retryQueue: `${monitorQueue}.retry`, deadLetterQueue: `${monitorQueue}.dlq`,
      retryDelayMs: Number(process.env.MOTOR_RABBITMQ_RETRY_DELAY_MS || 30000),
      ...rabbitMqBootstrapConfig,
    })
    monitorQueueConsumer = new QueueConsumer(
      monitorTransport,
      message => monitorResolutionConsumer!.handle(message),
      {
        queue: monitorQueue,
        maxAttempts: Number(process.env.MOTOR_QUEUE_MAX_ATTEMPTS || 3),
      },
      pool,
      motorActivityGate,
      governedFailureHandler,
    )
    taskUnblockedConsumer = new TaskUnblockedConsumer(pool, taskEvents)
    // Auto-retomada de bloqueios `worker_exhausted` (tarefa recuperacao-de-
    // tarefa, subtarefa 2): level-triggered, estado no banco — restart é
    // irrelevante. Emite TASK_UNBLOCKED no outbox; a retomada é do
    // TaskUnblockedConsumer (não reimplementada aqui).
    modelExhaustionAutoResumeReconciler = new ModelExhaustionAutoResumeReconciler(pool, {
      notifier: new TaskChatHumanNotifier(pool),
      intervalMs: Number(process.env.MOTOR_AUTO_RESUME_EXHAUSTION_INTERVAL_MS || 60000),
    })
    monitorBlockerReconciler = new MonitorBlockerReconciler(pool, {
      enqueue: message => monitorOutbox!.enqueue(message),
      destinationQueue: monitorQueue,
      intervalMs: Number(process.env.MOTOR_MONITOR_BLOCKER_RECONCILIATION_INTERVAL_MS || 30000),
    })
    // Recuperação de missões órfãs do Monitor (incidente 2026-10-29): o
    // consumidor faz ack antes de executar e o container pode morrer no meio
    // (troca blue-green) — a correção chega ao git, mas o bloqueio nunca é
    // fechado. Este reconciliador reemite o TASK_BLOCKED de missões que
    // morreram sem evento terminal, com escalada humana após N tentativas.
    monitorMissionRecoveryReconciler = new MonitorMissionRecoveryReconciler(pool, {
      enqueue: message => monitorOutbox!.enqueue(message),
      destinationQueue: monitorQueue,
      events: taskEvents,
      notifier: new TaskChatHumanNotifier(pool),
      consoleApi,
      intervalMs: Number(process.env.MOTOR_MONITOR_MISSION_RECOVERY_INTERVAL_MS || 300000),
      graceMinutes: Number(process.env.MOTOR_MONITOR_MISSION_GRACE_MINUTES || 5),
      maxMissionsPerBlock: Number(process.env.MOTOR_MONITOR_MISSION_MAX_PER_BLOCK || 3),
    })

    cancelConsumer = new TaskCancelConsumer(pool, operationLogger, new MySqlCommandPolicyRepository(pool), taskEvents)
    taskEnqueuedConsumer = new TaskEnqueuedConsumer(pool, operationLogger, taskEvents, mainQueue)
    taskCreatedConsumer = new TaskCreatedConsumer(pool, operationLogger, taskEvents, mainQueue, {
      // task-p2-1382 (subtarefa 1): mensagem pending além do limiar não suprime
      // a ponte TASK_CREATED→TASK_RESUME_REQUESTED (resume_already_pending).
      stuckThresholdMs: resolveOutboxStuckThresholdMs(),
    })
    // task-p2-1072 (subtarefa 2): TASK_EXECUTION_COMPLETED de tarefa setup-*
    // reconcilia projetos_captados.setup_status (verified/failed) com o
    // validador combinado da subtarefa 1 — nunca deixa 'queued' silencioso.
    setupCompletionConsumer = new SetupCompletionConsumer(pool, taskEvents)
    taskAdjustmentConsumer = new TaskAdjustmentConsumer(pool, analyst, operationLogger)
    // PostDeployVerifier (tarefa 976): verificação semântica pós-deploy.
    // Instanciado com WorkerLauncher dedicado (timeout próprio, 15 min default).
    // Tarefa monitor-posdeploy-leitura (subtarefa 2): a auditoria deixou de
    // consumir motor.commands — recebe DEPLOY_BATCH_SUCCEEDED (gatilho e retry)
    // pela fila DEDICADA motor.postdeploy via postDeployQueueConsumer abaixo.
    // TASK_CREATED/TASK_RESUME_REQUESTED das tarefas corretivas seguem em
    // motor.commands (caminho do pipeline, inalterado).
    // Subtarefa 4 (tarefa monitor-posdeploy-leitura): o teto de timeout do
    // worker é o CEILING (env MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS, default
    // 7_200_000 = 2h desde 2026-12-25: modelo local em CPU precisa de mais de
    // 1h; alinhar com postdeploy_timeout_ms do banco e timeoutSeconds do
    // Gateway — a menor parede corta o run vivo) — NÃO o timeout padrão de 900s. O deadline POR PROJETO é
    // entregue via deadlineAt em executeTask (parâmetro já existente do
    // WorkerLauncher, limitado a min(config.globalTimeoutMs, orçamento));
    // com o teto fixo em 900s um projeto configurado com timeout maior que
    // 900s seria cortado pelo launcher antes do deadline por projeto.
    const postDeployWorker = new WorkerLauncher({
      maxAttempts: Number(process.env.MOTOR_POSTDEPLOY_MAX_ATTEMPTS || 1),
      timeoutMs: Number(process.env.MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS || 7_200_000),
      globalTimeoutMs: Number(process.env.MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS || 7_200_000),
      sandboxRoot: process.env.MOTOR_WORKTREE_ROOT || '/data/workspace/projects/codigofonte/biblioteca-global/.motor-v3-worktrees',
    })
    postDeployVerifier = new PostDeployVerifier(
      pool,
      postDeployWorker,
      new PostDeployPromptResolver(pool),
      taskEvents,
      new TaskChatHumanNotifier(pool),
      operationLogger,
      undefined, // timeoutMs → default MOTOR_POSTDEPLOY_TIMEOUT_MS
      undefined, // maxRetries → default MOTOR_POSTDEPLOY_MAX_RETRIES
      undefined, // maxCorrectionsPerTask → default MOTOR_POSTDEPLOY_MAX_CORRECTIONS
      // Incidente 2026-12-13: o contexto de execução do verificador carregava
      // consoleApi:null, então session_create falhava ("Console API não
      // disponível") e toda verificação pós-deploy morria em INCONCLUSIVO com
      // raw vazio. Injeção no mesmo padrão de TestRecoveryConsumer:828.
      new WorkerConsoleAdapter(consoleApi),
      postDeployQueue,
      undefined, // maxConcurrent → default MOTOR_POSTDEPLOY_MAX_CONCURRENT
      undefined, // laneRetryDelayMs → default MOTOR_POSTDEPLOY_LANE_RETRY_DELAY_MS
      undefined, // postDeployTransport → outbox canônico (fallback só em boot sem outbox)
      undefined, // timeoutCeilingMs → default MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS
      // Resgate de veredito órfão (subtarefa 2277): Console CANÔNICO (mesmo
      // objeto do ProjectGenerationWorker — keyed por sessionKey, contrato
      // AnalystConsole) para getSessionStatus na retomada ANTES de re-dirigir
      // a execução do monitor. Distinto do WorkerConsoleAdapter acima (keyed
      // por sessionId, usado pela primitiva session_create/send_message).
      consoleApi,
    )
    // Fila DEDICADA do pós-deploy (tarefa monitor-posdeploy-leitura, subtarefa 2):
    // transporte/consumer/outbox próprios (padrão da fila motor.monitor), com
    // retryQueue/deadLetterQueue derivadas do nome da fila. Prefetch default 1:
    // a auditoria é missão longa (até 15 min) e uma verificação por vez basta —
    // nunca compartilha o prefetch=5 da fila principal de comandos.
    // NOTA: MOTOR_POSTDEPLOY_PREFETCH é aceito como env, mas o normalizador do
    // RabbitMqTransport impõe o piso MIN_RABBITMQ_PREFETCH (4) — o mesmo piso
    // das demais filas do motor. O isolamento da auditoria vem de transporte/
    // consumer/outbox próprios e da fila dedicada, não de prefetch=1.
    const postDeployTransport = new RabbitMqTransport({
      url: rabbitUrl, exchange: process.env.MOTOR_RABBITMQ_EXCHANGE || 'motor',
      prefetch: normalizeRabbitMqPrefetch(process.env.MOTOR_POSTDEPLOY_PREFETCH, 1),
      queue: postDeployQueue, retryQueue: `${postDeployQueue}.retry`, deadLetterQueue: `${postDeployQueue}.dlq`,
      retryDelayMs: Number(process.env.MOTOR_RABBITMQ_RETRY_DELAY_MS || 30000),
      ...rabbitMqBootstrapConfig,
    })
    postDeployQueueConsumer = new QueueConsumer(
      postDeployTransport,
      message => postDeployVerifier!.handle(message),
      {
        queue: postDeployQueue,
        maxAttempts: Number(process.env.MOTOR_QUEUE_MAX_ATTEMPTS || 3),
      },
      pool,
      motorActivityGate,
      governedFailureHandler,
    )
    const subtaskTerminalBlocker = new SubtaskTerminalFailureBlocker(pool, realtimeBoundary)
    // Execução usa 'subtask_terminal_failure'; verificação usa
    // 'subtask_verification_failed' (reason escolhido pelo blocker pelo tipo
    // da mensagem). Sem isso, falha terminal de verificação ia à DLQ deixando
    // a subtarefa em 'verifying' sem heartbeat nem bloqueio (incidente 1017).
    //
    // D3 (AUDITORIA-CATALOGO §7, subtarefa 2150): a consequência passa a ser
    // decisão do catálogo (E62/E63, seed 0130) quando a flag correspondente
    // estiver ligada; o blocker legado é o fallback registrado na ponte e o
    // skip só ocorre em ação terminal executada com sucesso (precedente
    // TaskCoordinator.handleGovernedFailure). Flag desligada = rota exata de hoje.
    const governedTerminalBlocker = createGovernedTerminalFailureHandler({
      governedFailureHandler,
      blocker: subtaskTerminalBlocker,
    })
    const terminalFailureRouter = new TerminalFailureRouter(
      {
        [SUBTASK_EXECUTION_REQUESTED]: governedTerminalBlocker,
        [SUBTASK_VERIFICATION_REQUESTED]: governedTerminalBlocker,
      },
    )
    queueConsumer = new QueueConsumer(transport, async message => {
      await coordinator.handle(message)
      await cancelConsumer?.handle(message)
      await taskEnqueuedConsumer?.handle(message)
      await taskCreatedConsumer?.handle(message)
      await setupCompletionConsumer?.handle(message)
      await taskAdjustmentConsumer?.handle(message)
      await developmentConsumer?.handle(message)
      await subtaskExecutionConsumer?.handle(message)
      await subtaskVerificationConsumer?.handle(message)
      await testRecoveryConsumer?.handle(message)
      await monitorResolutionConsumer?.handle(message)
      await taskUnblockedConsumer?.handle(message)
      await deployConsumer?.handle(message)
      // PostDeployVerifier NÃO é mais despachado aqui (tarefa
      // monitor-posdeploy-leitura, subtarefa 2): DEPLOY_BATCH_SUCCEEDED e
      // retries fluem pela fila DEDICADA motor.postdeploy (postDeployQueueConsumer).
      // A fila principal fica livre da auditoria read-only.
    }, {
      queue: process.env.MOTOR_RABBITMQ_QUEUE || 'motor.commands',
      maxAttempts: Number(process.env.MOTOR_QUEUE_MAX_ATTEMPTS || 3),
    }, pool, motorActivityGate, governedFailureHandler, terminalFailureRouter)
    // Claims sem sessão auditada não são recuperáveis e podem ser liberados.
    // Sessões existentes ficam sob o reconciliador abaixo, na mesma chave.
    const orphanClaims = await new AnalysisClaimReconciler(pool).reconcile()
    for (const orphan of orphanClaims) {
      console.warn(`[Motor v3] Claim de análise órfão liberado no boot: task=${orphan.taskExternalId ?? orphan.tarefaId} execution=${orphan.analysisExecutionId ?? '(sem id)'} desde ${orphan.analysisStartedAt}`)
    }
    analysisSessionRecovery = new AnalysisSessionRecoveryReconciler(pool, repository, analyst, consoleApi, {
      taskEvents,
      // Incidente 1137 (2026-11-27): falha terminal de recuperação vira bloqueio
      // 'analysis_recovery_failed' (estação Atenção + TASK_BLOCKED no monitor),
      // retomado pelo caminho canônico no TaskUnblockedConsumer.
      // D5 (subtarefa 2150): ponte governada emite E64_ANALYSIS_TERMINAL_FAILURE
      // antes do blocker; flag desligada = só o blocker legado roda.
      recoveryFailureBlocker: createGovernedAnalysisRecoveryBlocker({
        governedFailureHandler,
        blocker: new MySqlAnalysisFailureBlocker(pool),
      }),
      intervalMs: Number(process.env.MOTOR_ANALYSIS_RECOVERY_INTERVAL_MS || 300000),
      leaseTtlMs: Number(process.env.MOTOR_ANALYSIS_LEASE_TTL_MS || 90000),
      motorActivityGate,
      publishTaskReady: async (taskId, executionId, subtaskCount) => {
        if (!outboxPublisher) throw new Error('Outbox indisponível para recuperação de análise')
        await outboxPublisher.enqueue(createQueueMessage({
          type: 'TASK_READY_FOR_PROGRAMMING', taskId, executionId,
          payload: { executionId, recovered: true, subtaskCount },
        }))
      },
      publishTaskResume: async (taskId, executionId) => {
        if (!outboxPublisher) throw new Error('Outbox indisponível para TASK_RESUME_REQUESTED')
        await outboxPublisher.enqueue(createQueueMessage({
          type: 'TASK_RESUME_REQUESTED', taskId, executionId,
          payload: { reason: 'orphaned_session_cleanup' },
        }))
      },
    })
    // A primeira passagem termina antes de abrir consumidores; depois disso
    // o timer cobre quedas de dependências externas sem criar nova análise.
    await analysisSessionRecovery.reconcile()
    analysisSessionRecovery.start()
    // Não bloqueia o health check enquanto uma sessão remota ainda executa.
    // Mensagens reentregues são reconhecidas pelo consumer como pertencentes
    // ao reconciliador e não criam um segundo worker.
    void developmentSessionRecovery.reconcile()
    developmentSessionRecovery.start()
    // Reconcilia sessões órfãs (subtarefa terminal) e limpa entradas
    // obsoletas da fila de capacidade — complementar ao recovery acima.
    orphanCapacityQueueReconciler = new OrphanCapacityQueueReconciler(pool, {
      taskEvents,
      intervalMs: Number(process.env.MOTOR_ORPHAN_QUEUE_INTERVAL_MS || 60000),
      cooldownAlertMs: Number(process.env.MOTOR_DEV_MODEL_COOLDOWN_ALERT_MS || 1_800_000),
    })
    await orphanCapacityQueueReconciler.reconcile()
    orphanCapacityQueueReconciler.start()
    // Wake nivelado de tarefas ociosas com trabalho acionável invisíveis à fila
    // (incidente 2026-12-04 tarde: 1185 pending, sem lease, sem linha waiting —
    // os reconciliadores existentes só varrem a wait queue). Republica via
    // TaskExecutionReconciler (mesma função do POST /task/:id/enqueue), com
    // damping por (tarefa, fase), raiz própria de correlação (regra 1070) e
    // alerta durável de loop de rejeição. Nunca insere na wait queue.
    orphanWorkWakeReconciler = new OrphanWorkWakeReconciler(pool, {
      taskEvents,
      intervalMs: Number(process.env.MOTOR_ORPHAN_WORK_INTERVAL_MS || 60000),
      idleMs: Number(process.env.MOTOR_ORPHAN_WORK_IDLE_MS || 600000),
      dampingMs: Number(process.env.MOTOR_ORPHAN_WORK_DAMPING_MS || 120000),
      // task-p2-1382 (subtarefa 1): presa além do limiar não suprime o wake
      // (command_already_pending) — o TaskExecutionReconciler interno usa o mesmo limiar.
      outboxStuckThresholdMs: resolveOutboxStuckThresholdMs(),
    })
    await orphanWorkWakeReconciler.reconcile()
    orphanWorkWakeReconciler.start()
    // task-p2-1072 (subtarefa 2): rede de segurança durável do setup_status
    // (regra MEMORY 2026-09-25: reconciliador de órfãos no boot). Varre
    // tarefas setup-* concluídas (task_runtime_facts.terminal_status=
    // 'completed') cujo projeto alvo ainda está queued/running/pending —
    // conclusões sem evento consumido (caminhos reconciled/external-
    // resolution) e passivo histórico (caso 1020) — ou 'failed' com cooldown
    // de 15 min (reprovação pré-deploy converge sozinha quando os artefatos
    // chegam à base; incidente 2026-11-21) — e executa a MESMA função de
    // reconciliação do SetupCompletionConsumer.
    setupCompletionSweeper = new SetupCompletionSweeper(pool, {
      taskEvents,
      intervalMs: Number(process.env.MOTOR_SETUP_COMPLETION_SWEEP_INTERVAL_MS || 300000),
      // Tarefa 1202 (subtarefa 3): alerta de estagnacao do setup — projeto
      // parado ha mais de N horas em queued/running/blocked recebe alerta
      // deduplicado no chat da missao + evento setup_stagnation_alerted.
      // Limiar configuravel via MOTOR_SETUP_STAGNATION_HOURS; default 6h.
      stagnationHours: positiveInt(process.env.MOTOR_SETUP_STAGNATION_HOURS, 6),
    })
    const setupSwept = await setupCompletionSweeper.reconcile('boot_sweep')
    if (setupSwept.length > 0) {
      console.log(`[Motor v3] Reconciliação de setup no boot: ${setupSwept.length} tarefa(s) setup-* concluída(s) reconciliada(s)`)
    }
    setupCompletionSweeper.start()
    // Sweeper de execuções expiradas de monitor/postdeploy_monitor (tarefa 1026):
    // essas fases têm TTL fixo e DELETE apenas no finally/unregister do próprio
    // processo; quedas no meio da execução deixavam linhas vencidas para sempre
    // na tabela. A passada do boot expurga as linhas legadas; o timer periódico
    // cobre as futuras. Restrito às duas fases com TTL — nunca toca leases de
    // analysis/development (geridos por heartbeat pelos reconciliadores próprios).
    activeExecutionSweeper = new ActiveExecutionSweeper(pool, {
      intervalMs: Number(process.env.MOTOR_ACTIVE_EXECUTION_SWEEP_INTERVAL_MS || 300000),
      // Task-p2-1235/1991: leases 'review' vencidos (gate de capacidade de
      // revisão) são varridos com a mesma janela de graça dos leases de worker
      // e liberam capacidade na MESMA transação do wake. A porta aponta para a
      // primitiva canônica já usada pelo caminho DEV (wakeCapacityWaiters via
      // repositório de desenvolvimento) — sem segundo emissor e sem novos envs
      // obrigatórios.
      wakeOnReviewSweep: (connection, swept) =>
        developmentRepository.wakeCapacityAfterReviewLeaseSweep(connection, swept),
      // Tarefa posdeploy-lease-morte-heartbeat-1 (subtarefa 2): dono morto na
      // lane pós-deploy é adjudicado PELA SONDAS de sessão da subtarefa 1 antes
      // de qualquer liberação — sessão viva é adotada (a lane nunca é liberada
      // por cima de trabalho vivo, R1), sessão morta libera a lease sem
      // esperar expires_at com bloqueio honesto `postdeploy_session_died` e
      // waiters acordados na MESMA transação. A fonte única da decisão mora no
      // verificador (mesmo caminho invocado pelo guard da lane); o sweeper só
      // dispara o ciclo (boot sweep e timer).
      postDeployZombieSweep: async () =>
        postDeployVerifier
          ? postDeployVerifier.sweepDeadOwnerPostDeployLeases()
          : { candidates: 0, probed: 0, adopted: 0, released: 0, blocked: 0, woken: 0, kept: 0 },
    })
    const bootSweep = await activeExecutionSweeper.reconcile()
    console.log(`[Motor v3] Sweep no boot de execuções expiradas (monitor/postdeploy_monitor): removidas=${bootSweep.swept} restantes=${bootSweep.remainingExpired} reviewRemovidos=${bootSweep.reviewLeasesSwept} woken=${bootSweep.reviewWakesEmitted} urgentesLibertadas=${bootSweep.urgentLocksReleased} urgentesAuditadas=${bootSweep.urgentLockAuditsWritten} postdeployAdotadas=${bootSweep.postdeployLeasesAdopted} postdeployLiberadas=${bootSweep.postdeployLeasesReleased} sessionDied=${bootSweep.postdeploySessionDiedBlocked} waitersWoken=${bootSweep.postdeployWaitersWoken}`)
    activeExecutionSweeper.start()
    // R4 (posdeploy-lease-morte-heartbeat-1/2419): resgate de lock de deploy
    // VAZADA por batch morto no boot — o fantasma do swap das 19:55Z de 26/12
    // travou o deploy da task 1363 por ~1h20 com `locked_by` apontando lote
    // terminal. A decisão (terminal/ausente + graça + auditoria na mesma
    // transação) vive em `DeployRepository.releaseLeakedDeployLock`; dono vivo
    // (batch pending/running) e donos não-batch (`urgente-*`, `manual-merge-*`)
    // nunca são tocados aqui; deploy_requests NÃO são reativados por este
    // caminho (novo pedido segue o fluxo normal — padrão bloqueio 5382). As
    // corridas pós-boot ficam cobertas pelo ciclo do HeldIntegrationQueue
    // Reconciler (mesma porta). Falha não derruba o boot: TTL/legado assumem.
    try {
      const leakedLock = await deployRepository.releaseLeakedDeployLock({ source: 'boot_sweep' })
      if (leakedLock.released) {
        console.log(`[Motor v3] Lock de deploy vazada resgatada no boot: dono=${leakedLock.lockedBy} status=${leakedLock.ownerStatus ?? 'batch-ausente'} idade=${leakedLock.ageSeconds ?? 'desconhecida'}s`)
      }
    } catch (error) {
      console.warn('[Motor v3] Resgate de lock de deploy vazada no boot falhou (TTL/legado assumem):', error instanceof Error ? error.message : String(error))
    }
    // Blindagem do deploy blue/green (tarefa blindagem-deploy-slots-1, subtarefa 3 — M3):
    // vigilância periódica de posse dos slots no host. Verifica (a) todo container publicado nas portas do par pertencer a biblioteca-blue/biblioteca-green e (b) o holder vigente do lease motor_queue_leadership estar na cor ativa declarada pelo state file blue-green-state. Alertas deduplicados no chat da tarefa operacional + evento slot_ownership_violated; SEM auto-ação sobre containers/portas/lease. Transporte SSH canônico via MOTOR_DEPLOY_SSH_TARGET/MOTOR_DEPLOY_SSH_IDENTITY já repassadas ao serviço api pelo compose raiz (~l.106). Falha de transporte ⇒ log e adiamento silencioso; sem alvo/pool ⇒ inabitado com log explícito. Intervalo configurável via MOTOR_SLOT_WATCHDOG_INTERVAL_MS (default 5min); canal configurável via MOTOR_SLOT_WATCHDOG_TASK_EXTERNAL_ID (default task-p1-1336, a tarefa-mãe do incidente).
    slotOwnershipWatchdog = new SlotOwnershipWatchdog({ pool, taskEvents })
    const slotBootCheck = await slotOwnershipWatchdog.reconcile('boot_sweep')
    if (slotBootCheck.violations.length > 0 || slotBootCheck.deferredReasons.length > 0) {
      console.log(`[Motor v3] Slot-watchdog boot: violações=${slotBootCheck.violations.length} alertados=${slotBootCheck.alerted} adiado=${slotBootCheck.deferredReasons.join(',')}`)
    } else {
      console.log('[Motor v3] Slot-watchdog boot: posse dos slots OK')
    }
    slotOwnershipWatchdog.start()
    // Reconciliação única no boot: reenfileira tarefas/subtarefas pendentes
    // que não têm mensagem equivalente na fila (incidente 828).
    const taskReconciler = new TaskExecutionReconciler(pool, { stuckThresholdMs: resolveOutboxStuckThresholdMs() })
    const reconciledCount = await taskReconciler.reconcileAll()
    if (reconciledCount > 0) {
      console.log(`[Motor v3] Reconciliação no boot: ${reconciledCount} mensagem(ens) enfileirada(s)`)
    }
    await queueConsumer.start()
    await monitorQueueConsumer.start()
    // Consumidor dedicado do pós-deploy (fila motor.postdeploy): mesma janela de
    // liderança/leases do bloco durable (startDurableServices) — o boot scan e a
    // retomada de retries (fire-and-forget abaixo) cobrem o gap do swap.
    await postDeployQueueConsumer.start()
    await monitorBlockerReconciler.reconcile()
    monitorBlockerReconciler.start()
    await monitorMissionRecoveryReconciler.reconcile()
    monitorMissionRecoveryReconciler.start()
    await modelExhaustionAutoResumeReconciler.reconcile()
    modelExhaustionAutoResumeReconciler.start()
    // Geração Macro de tarefas (task-p2-1056 / PROPOSTA-GERACAO-MACRO-TAREFAS.md §3.1):
    // consumidor de geracoes_projeto pending (poll curto; a linha É a fila durável,
    // claim atômico com lease na migration 0098) + reconciliador de órfãos.
    // Boot: instância única → qualquer 'running' remanescente é órfão e volta
    // para 'pending' imediatamente; o ciclo de 5 min cobre leases vencidos.
    generationClaimReconciler = new GenerationClaimReconciler(pool)
    const generationOrphans = await generationClaimReconciler.reconcile({ treatAllRunningAsOrphans: true })
    for (const orphanId of generationOrphans) {
      console.warn(`[Motor v3] Geracao macro órfã recuperada no boot: geracao=${orphanId} → pending`)
    }
    generationClaimReconciler.start()
    projectGenerationWorker = new ProjectGenerationWorker(pool, consoleApi, {
      // Notificações Telegram das transições awaiting_clarification/awaiting_approval
      // (Geração Macro F2, task-p2-1057): reuso de TELEGRAM_BOT_TOKEN; destino
      // TELEGRAM_GERACAO_CHAT_ID com fallback TELEGRAM_DLQ_CHAT_ID (mesmo padrão
      // do alertSender do DlqReconciler). Best-effort: sem credencial → no-op com log.
      notifier: new GenerationTelegramNotifier(),
    })
    projectGenerationWorker.start()
    console.log('[Motor v3] ProjectGenerationWorker ativo (gerações macro de projetos)')
    // Recuperação única de fatos duráveis após boot. O fluxo normal avança
    // por mensagens/eventos; o timer abaixo só reconcilia batches órfãos.
    await deployConsumer.recoverPendingWork()
    // Boot scan do PostDeployVerifier (tarefa 976): cobre o gap do swap —
    // o motor NOVO verifica batches succeeded que o motor ANTIGO não verificou.
    // Fire-and-forget: falha individual é logada e nunca impede o boot.
    void postDeployVerifier.bootScan().catch(error => {
      console.error('[Motor v3] PostDeployVerifier.bootScan falha inesperada:', error instanceof Error ? error.message : String(error))
    })
    // Retomada level-triggered de retries pendentes/órfaos (tarefa
    // postdeploy-done-marker-preservar-veredito, 2026-12-15): reemite retry
    // para linhas pending retry_count>0 de batches succeeded <48h e re-pendencia
    // linhas 'running' órfãs vencidas (processo morto no meio da execução
    // retryada). Regra MEMORY 2026-12-04 — evento perdido no swap de container
    // não pode deixar a verificação pending/running para sempre. Estritamente
    // restrito a retry_count>0 (linhas históricas intocadas). Nunca lança.
    void postDeployVerifier.resumePendingRetries().catch(error => {
      console.error('[Motor v3] PostDeployVerifier.resumePendingRetries falha inesperada:', error instanceof Error ? error.message : String(error))
    })
    // Varredura periódica da retomada (subtarefa 2277 — resgate de veredito
    // órfão): o bootScan/resume de startup só cobre o que já estava órfão no
    // boot; um processo morto DEPOIS dele (ex.: restart ~8min após o claim, no
    // meio da janela stale de ~20min) ficaria aguardando o próximo restart.
    // Level-triggered e idempotente: claim CAS pending→running + predicate
    // órfão (lease viva/verdict persistido protegem) — ciclos sobrepostos não
    // duplicam processamento; inFlight intra-processo evita empilhar varreduras.
    // Nunca lança; falha de ciclo é logada e o próximo ciclo tenta de novo.
    {
      let postDeployResumeRunning = false
      const resumeIntervalMs = Math.max(60_000, Number(process.env.MOTOR_POSTDEPLOY_RESUME_INTERVAL_MS || 600_000))
      postDeployResumeTimer = setInterval(() => {
        if (postDeployResumeRunning || !postDeployVerifier) return
        postDeployResumeRunning = true
        void postDeployVerifier.resumePendingRetries()
          .catch(error => {
            console.error('[Motor v3] PostDeployVerifier.resumePendingRetries periódico falhou:', error instanceof Error ? error.message : String(error))
          })
          .finally(() => { postDeployResumeRunning = false })
      }, resumeIntervalMs)
      postDeployResumeTimer.unref?.()
    }
    // task-p2-1385 subtarefa 4: reconciliador do yield pós-deploy quando o pipeline
    // reativa (tarefa 'análise'/'em andamento'). Ciclo guardado por lease por projeto,
    // nunca lança; grace de idade evita abortar corrida recém-iniciada.
    if (postDeployVerifier && !postDeployYieldReconciler) {
      postDeployYieldReconciler = new PostDeployYieldReconciler(pool, postDeployVerifier, {
        intervalMs: Number(process.env.MOTOR_POSTDEPLOY_YIELD_INTERVAL_MS || 60_000),
      })
      postDeployYieldReconciler.start()
    }
    // task-p2-1385 subtarefa 5: watchdog de estagnação da sessão pós-deploy.
    // Ciclo padrão 900_000ms (env MOTOR_POSTDEPLOY_WATCHDOG_INTERVAL_MS), nunca lança;
    // progresso por activity.fingerprint ⇒ renova heartbeat; >=N ciclos sem mudança
    // ⇒ restart por estagnação via primitivas canônicas do verifier (abort+purga+re-pend).
    if (postDeployVerifier && !postDeploySessionWatchdog) {
      postDeploySessionWatchdog = new PostDeploySessionWatchdog(pool, postDeployVerifier)
      postDeploySessionWatchdog.start()
    }
    // task-p2-1168 (GF9): reconciliador da varredura base→feat (D12). A passada
    // única no boot roda antes do ciclo de órfãos de deploy para cobrir o crash
    // da instância anterior entre deploy confirmado e varredura completa; o
    // ciclo periódico cobre quedas futuras. Reexecução idempotente: claim
    // `project:<slug>:feature-sync-reconciler` (lease TTL 30s, release em
    // finally) e guarda inFlight intra-processo. Com MOTOR_FEATURES_ENABLED
    // desligada o ciclo inteiro é no-op estruturado (zero SELECT de entidade,
    // zero git, zero lease) — comportamento igual ao atual. reconcile() nunca
    // lança (barreira coberta por feature-sync-reconciler-crash-boot): o await
    // do boot não derruba nem trava o start do motor em erro injetado.
    featureSyncReconciler = new FeatureSyncReconciler(pool, {
      intervalMs: Number(process.env.MOTOR_FEATURE_SYNC_RECONCILER_INTERVAL_MS || 300000),
      // GF14 gap (incidente 2026-12-07): conflito detectado pelo reconciler
      // periódico também emite o evento de catálogo — sem isto a reação
      // feature_sync_conflict→feature_create_fix_task nunca dispara para a
      // origem mais comum de conflito (varredura base→feat fora de deploy).
      onConflict: createReconcilerSyncConflictHook({ pool }),
    })
    const featureSyncBoot = await featureSyncReconciler.reconcile()
    console.log(JSON.stringify({
      event: 'feature_sync_boot_reconcile',
      enabled: featureSyncBoot.enabled,
      ...(!featureSyncBoot.enabled ? { skipped: featureSyncBoot.skipped } : {}),
      projects: featureSyncBoot.projects.length,
      planned: featureSyncBoot.projects.reduce((n, p) => n + (p.planned ?? 0), 0),
      synced: featureSyncBoot.projects.reduce((n, p) => n + (p.synced ?? 0), 0),
      conflicts: featureSyncBoot.projects.reduce((n, p) => n + (p.conflicts ?? 0), 0),
      failures: featureSyncBoot.projects.reduce((n, p) => n + (p.failures?.length ?? 0), 0),
    }))
    featureSyncReconciler.start()
    // GF17 (subtarefa 5): reconciliador do ambiente de testes. A passada única
    // no boot cobre a instância anterior (operacao remota destacada que ficou
    // em 'subindo'/'derrubando' sem observador) e materializa carencia/prazo
    // vencidos; o ciclo periódico cobre quedas futuras. Claim
    // `project:<slug>:ambiente-teste-reconciler` (lease TTL 30s, release em
    // finally) e guarda inFlight intra-processo. Com MOTOR_AMBIENTE_TESTE_ENABLED
    // desligada o ciclo inteiro é no-op estruturado (zero SELECT de entidade,
    // zero lease, zero SSH). reconcile() nunca lança (barreira coberta por
    // ambiente-teste-reconciler.test) — o await do boot não derruba o motor.
    ambienteTesteReconciler = new AmbienteTesteReconciler(pool, {
      intervalMs: Number(process.env.MOTOR_AMBIENTE_TESTE_RECONCILER_INTERVAL_MS || 300000),
    })
    const ambienteTesteBoot = await ambienteTesteReconciler.reconcile()
    console.log(JSON.stringify({
      event: 'ambiente_teste_boot_reconcile',
      enabled: ambienteTesteBoot.enabled,
      ...(!ambienteTesteBoot.enabled ? { skipped: ambienteTesteBoot.skipped } : {}),
      environments: ambienteTesteBoot.environments.length,
      carenciaDefinida: ambienteTesteBoot.environments.filter((e) => e.status === 'carencia_definida').length,
      prazoMaximoDefinido: ambienteTesteBoot.environments.filter((e) => e.status === 'prazo_maximo_definido').length,
      teardownsSolicitados: ambienteTesteBoot.environments.filter((e) => e.status === 'teardown_solicitado').length,
      orfaosReconciliados: ambienteTesteBoot.environments.filter((e) => e.status === 'orfao_reconciliado').length,
      falhas: ambienteTesteBoot.environments.filter((e) => e.status === 'falha').length,
    }))
    ambienteTesteReconciler.start()
    // T10/V7 (subtarefa 3): reconciliador de outcomes pós-merge (§4/§5 de
    // docs/REVISAO-ANALISTA-SUBTAREFAS.md). A passada única no boot cobre a
    // instância anterior (revisões aprovadas que amadureceram sem observador);
    // o ciclo periódico (default 5 min) cobre quedas futuras. Claim
    // `project:<slug>:review-outcome-reconciler` (lease TTL 30s, release em
    // finally) e guarda inFlight intra-processo. Com
    // MOTOR_REVIEW_OUTCOMES_ENABLED desligada (flag de governance ausente ou
    // off) o ciclo inteiro é no-op estruturado (zero SELECT de entidade, zero
    // lease, zero git) — comportamento idêntico ao atual (D9). reconcile()
    // nunca lança (barreira coberta por review-outcome-reconciler.test); o
    // await do boot não derruba o motor. Guarda de instância: restart de
    // módulo reaproveita o reconciliador já agendado (sem double-start —
    // start()/stop() da classe também são idempotentes).
    if (!reviewOutcomeReconciler) {
      reviewOutcomeReconciler = new ReviewOutcomeReconciler(pool, {
        intervalMs: Number(process.env.MOTOR_REVIEW_OUTCOME_RECONCILER_INTERVAL_MS || 300000),
        maturityDays: Number(process.env.MOTOR_REVIEW_OUTCOME_MATURITY_DAYS || 7),
        reworkWindowDays: Number(process.env.MOTOR_REVIEW_OUTCOME_REWORK_WINDOW_DAYS || 7),
        rollbackWindowHours: Number(process.env.MOTOR_REVIEW_OUTCOME_ROLLBACK_WINDOW_HOURS || 24),
        batchSize: Number(process.env.MOTOR_REVIEW_OUTCOME_BATCH_SIZE || 20),
      })
    }
    const reviewOutcomeBoot = await reviewOutcomeReconciler.reconcile()
    console.log(JSON.stringify({
      event: 'review_outcome_boot_reconcile',
      enabled: reviewOutcomeBoot.enabled,
      ...(!reviewOutcomeBoot.enabled ? { skipped: reviewOutcomeBoot.skipped } : {}),
      reviews: reviewOutcomeBoot.reviews.length,
      materializados: reviewOutcomeBoot.reviews.filter((r) => r.status === 'merged_at_materializado').length,
      survived: reviewOutcomeBoot.reviews.filter((r) => r.outcome === 'survived').length,
      regressed: reviewOutcomeBoot.reviews.filter((r) => r.outcome === 'regressed').length,
      falhas: reviewOutcomeBoot.reviews.filter((r) => r.status === 'falha').length,
    }))
    reviewOutcomeReconciler.start()
    let deployOrphanBatchReconcilerRunning = false
    if (!deployOrphanReconcilerCycle) {
      deployOrphanReconcilerCycle = new DeployOrphanBatchReconcilerCycle(
        {
          requestReconciliation: () => deployConsumer!.requestReconciliation(),
          reconcileOrphanPendingBatches: () => deployConsumer!.reconcileOrphanPendingBatches(),
          enqueuePendingDispatches: () => deployConsumer!.enqueuePendingDispatches(),
        },
        {
          alertAfterFailures: Number(process.env.MOTOR_DEPLOY_RECONCILER_ALERT_AFTER_FAILURES || 3),
          alertCooldownMinutes: Number(process.env.MOTOR_DEPLOY_RECONCILER_ALERT_COOLDOWN_MINUTES || process.env.MOTOR_DLQ_ALERT_COOLDOWN_MINUTES || 60),
          alertSender: new TelegramDlqAlertSender(process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_DLQ_CHAT_ID),
        },
      )
    }
    // task-p2-1272 (subtarefa 2): dreno com fila de integração — reaplica as
    // integrações `held` na primeira janela livre (lock de deploy livre e sem
    // swap em curso), já sobre a base nova (sync origin), sob o MESMO lease de
    // integração do caminho imediato. Level-triggered (regra MEMORY 2026-12-04):
    // nunca depende só do evento de liberação do lock. Lock stale → alerta com
    // damping e o caminho legado assume (nunca integra pela metade).
    if (!heldIntegrationQueueReconciler) {
      heldIntegrationQueueReconciler = new HeldIntegrationQueueReconciler(pool, {
        repository: deployRepository,
        taskEvents,
        governedFailureHandler,
        alertSender: new TelegramDlqAlertSender(process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_DLQ_CHAT_ID),
        intervalMs: Number(process.env.MOTOR_HELD_INTEGRATION_RECONCILER_INTERVAL_MS || 60000),
        batchSize: Number(process.env.MOTOR_HELD_INTEGRATION_RECONCILER_BATCH_SIZE || 10),
      })
    }
    // Primeira passada no boot sem bloquear o health check (o git pode levar
    // minutos); depois disso o timer cobre janelas que abrem a qualquer hora.
    void heldIntegrationQueueReconciler.reconcile()
    heldIntegrationQueueReconciler.start()
    // Alvo da observabilidade de DLQ: filas mortas acumulam em silêncio
    // (incidente 2026-10-23: 45 mensagens em motor.commands.dlq sem alerta).
    const dlqWatchTargets: Array<{ name: string; probe: RabbitMqTransport }> = [
      { name: process.env.MOTOR_RABBITMQ_DLQ || 'motor.commands.dlq', probe: transport },
      { name: `${gateQueue}.dlq`, probe: gateTransport },
      { name: `${monitorQueue}.dlq`, probe: monitorTransport },
      // Fila dedicada do pós-deploy (subtarefa 2): profundidade monitorada junto.
      { name: `${postDeployQueue}.dlq`, probe: postDeployTransport },
    ]
    // DlqReconciler (incidentes 2026-09-25/2026-10-29): DLQ não é mais
    // buraco negro — re-enfileira recuperáveis, arquiva obsoletas em
    // motor_dlq_archive e alerta (Telegram quando configurado). Compartilha
    // os mesmos alvos da observabilidade de profundidade.
    dlqReconciler = new DlqReconciler({
      pool,
      targets: [
        { dlq: process.env.MOTOR_RABBITMQ_DLQ || 'motor.commands.dlq', origin: mainQueue, family: 'commands', transport },
        { dlq: `${gateQueue}.dlq`, origin: gateQueue, family: 'test-gates', transport: gateTransport },
        { dlq: `${monitorQueue}.dlq`, origin: monitorQueue, family: 'monitor', transport: monitorTransport },
        // Retomada da auditoria pós-deploy: mensagens recuperáveis são
        // re-enfileiradas em motor.postdeploy (origin), classificação própria
        // pela verificação do batch (DlqReconciler family 'postdeploy').
        { dlq: `${postDeployQueue}.dlq`, origin: postDeployQueue, family: 'postdeploy', transport: postDeployTransport },
      ],
      intervalMs: Number(process.env.MOTOR_DLQ_RECONCILER_INTERVAL_MS || 300000),
      maxPerCyclePerQueue: Number(process.env.MOTOR_DLQ_RECONCILER_MAX_PER_CYCLE || 50),
      maxRequeuesPerMessage: Number(process.env.MOTOR_DLQ_RECONCILER_MAX_REQUEUES || 2),
      alertCooldownMinutes: Number(process.env.MOTOR_DLQ_ALERT_COOLDOWN_MINUTES || 60),
      alertSender: new TelegramDlqAlertSender(process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_DLQ_CHAT_ID),
    })
    dlqReconciler.start()
    let lastDlqDepths: Record<string, number | null> = {}
    deployOrphanBatchReconcilerTimer = setInterval(() => {
      if (deployOrphanBatchReconcilerRunning || !deployConsumer) return
      deployOrphanBatchReconcilerRunning = true
      void (async () => {
        try {
          // Reemite a reconciliação de todos os batches running em cada ciclo;
          // o callback remoto é apenas uma otimização, nunca a única fonte de
          // conclusão do deploy. Cada fase tem try/catch próprio dentro do
          // cycle (incidente 19/11: uma fase quebrada não pode travar as
          // demais nem silenciar o ciclo por 1h).
          await deployOrphanReconcilerCycle!.runCycle()
        } catch (error) {
          console.error(JSON.stringify({
            event: 'deploy_orphan_pending_batches_cycle_failed',
            error: error instanceof Error ? error.message : String(error),
          }))
        } finally {
          deployOrphanBatchReconcilerRunning = false
        }
      })()
      // Varredura de DLQ independente do ciclo de batches (best-effort).
      void (async () => {
        try {
          const depths: Record<string, number | null> = {}
          for (const target of dlqWatchTargets) depths[target.name] = await target.probe.queueDepth(target.name)
          dlqDepths = depths
          const total = Object.values(depths).reduce<number>((sum, depth) => sum + (depth ?? 0), 0)
          const grew = Object.entries(depths).some(([name, depth]) => (depth ?? 0) > (lastDlqDepths[name] ?? 0))
          if (total > 0) {
            console.log(JSON.stringify({ event: grew ? 'dlq_depth_warning' : 'dlq_depth', depths, total }))
          }
          lastDlqDepths = depths
        } catch (error) {
          console.error(JSON.stringify({ event: 'dlq_depth_sweep_failed', error: error instanceof Error ? error.message : String(error) }))
        }
      })()
    }, 300000)
    await deployConsumer.requestReconciliation()
    console.log('[Motor v3] QueueConsumer + TaskCoordinator inicializados')
    }
    queueLeadership = new QueueLeadership(pool, {
      leaseTtlMs: Number(process.env.MOTOR_QUEUE_LEASE_TTL_MS || 30000),
      pollMs: Number(process.env.MOTOR_QUEUE_LEADER_POLL_MS || 10000),
      onAcquired: startDurableServices,
      onLost: stopDurableServices,
    })
    void queueLeadership.start().catch(error => {
      console.error('[Motor v3] falha ao iniciar liderança das filas:', error instanceof Error ? error.message : error)
    })
  } else {
    console.log('[Motor v3] Fila durável desativada (MOTOR_QUEUE_ENABLED != true)')
  }

  const dispatchCommand = async (type: string, taskId: string, executionId: string, payload: Record<string, unknown>): Promise<QueueMessage> => {
    const message = createQueueMessage({ type, taskId, executionId, payload })
    if (outboxPublisher) {
      await outboxPublisher.enqueue(message)
    } else {
      await bus?.emit(type, { taskId, executionId, payload })
    }
    return message
  }

  // 9. Inicia API HTTP (http nativo)
  console.log('[Motor v3] Iniciando API HTTP...')

  // GF17 (subtarefa 4): bridge HTTP para o AmbienteTesteService — a API da
  // Biblioteca Global (NestJS) não importa motor-v3 (ESM/TS), ela proxia para
  // cá via motorRequest. Criação preguiçosa: com a flag desligada o serviço
  // nunca toca o pool além da própria leitura de motor_configuracoes.
  let ambienteTesteService: AmbienteTesteService | undefined
  const getAmbienteTesteService = (): AmbienteTesteService =>
    ambienteTesteService ?? (ambienteTesteService = new AmbienteTesteService(pool))
  
  const http = await import('http')
  
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host}`)
    const path = url.pathname
    
    // CORS headers
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }
    
    try {
      // Health check
      if (path === '/api/motor/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          runtime: 'motor-v3',
          uptime: process.uptime(),
          timestamp: new Date().toISOString(),
        }))
        return
      }
      
      // Stats
      if (path === '/api/motor/stats' && req.method === 'GET') {
        const workerActivity = await workerActivityService.getActivity()
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          activeExecutions: scheduler?.getActiveExecutions().length ?? 0,
          pendingProposals: monitorBridge.getPendingProposals().length,
          catalogEvents: (await catalogLoader.getAllEvents()).length,
          catalogActions: (await catalogLoader.getAllActions()).length,
          // Campo adicional e aditivo: os quatro campos históricos acima
          // continuam presentes para os consumidores existentes.
          workerActivity,
          primitiveDivergences,
          // Observabilidade de DLQ (varredura a cada 5 min; null = não medido).
          dlqDepths,
          // Ciclo deployOrphanBatchReconciler (incidente 19/11): falhas
          // consecutivas do ciclo de reconciliação de batches órfãos.
          deployReconciler: deployOrphanReconcilerCycle?.getHealth() ?? null,
        }))
        return
      }

      // Worker activity
      if (path === '/api/motor/worker-activity' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(await workerActivityService.getActivity()))
        return
      }

      // Diagnóstico somente de leitura; a execução continua exclusivamente
      // orientada por mensagens duráveis.
      if (path === '/api/motor/deploy-diagnostics' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(await getDeployDiagnostics(pool)))
        return
      }
      
      // Catálogo governável: GET/POST/PATCH/DELETE. DELETE é sempre soft delete.
      const catalogRoute = path.match(/^\/(?:api\/motor\/catalog|gerenteagentes\/motor-v3\/tabelas)\/([^/]+)(?:\/(\d+))?$/)
      const catalogEntityName = catalogRoute?.[1]?.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)
      const catalogEntity = catalogEntityName && ['events', 'patterns', 'actions', 'reactions'].includes(catalogEntityName) ? catalogEntityName as CatalogEntity : undefined
      if (catalogEntity) {
        const id = catalogRoute?.[2] ? Number(catalogRoute[2]) : undefined
        if (req.method === 'GET') {
          const rows = id === undefined ? await catalogAdmin.list(catalogEntity) : [await catalogAdmin.get(catalogEntity, id)]
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(path.startsWith('/gerenteagentes/') ? { items: rows } : rows))
          return
        }
        if (req.method === 'POST' && id === undefined) {
          let body = ''
          req.on('data', chunk => body += chunk)
          await new Promise(resolve => req.on('end', resolve))
          const payload = body ? JSON.parse(body) : {}
          const actor = String(req.headers['x-actor'] ?? req.headers['x-user-id'] ?? payload.actor ?? 'unknown')
          delete payload.actor
          const created = await catalogAdmin.create(catalogEntity, payload, actor)
          res.writeHead(201, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(created))
          return
        }
        if ((req.method === 'PATCH' || req.method === 'PUT') && id !== undefined) {
          let body = ''
          req.on('data', chunk => body += chunk)
          await new Promise(resolve => req.on('end', resolve))
          const payload = body ? JSON.parse(body) : {}
          const actor = String(req.headers['x-actor'] ?? req.headers['x-user-id'] ?? payload.actor ?? 'unknown')
          delete payload.actor
          const updated = await catalogAdmin.update(catalogEntity, id, payload, actor)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(updated))
          return
        }
        if (req.method === 'DELETE' && id !== undefined) {
          const actor = String(req.headers['x-actor'] ?? req.headers['x-user-id'] ?? 'unknown')
          const deactivated = await catalogAdmin.deactivate(catalogEntity, id, actor)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(deactivated))
          return
        }
      }

      if ((path === '/api/motor/catalog/simular' || path === '/gerenteagentes/motor-v3/simular') && req.method === 'POST') {
        let body = ''
        req.on('data', chunk => body += chunk)
        await new Promise(resolve => req.on('end', resolve))
        const result = await catalogAdmin.simulate(body ? JSON.parse(body) : {})
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
        return
      }

      if (path === '/api/motor/catalog/primitives' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(executor.getRegisteredPrimitives()))
        return
      }
      
      // Proposals endpoints
      if (path === '/api/motor/catalog/proposals' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(monitorBridge.getPendingProposals()))
        return
      }
      
      // Approve proposal
      const approveMatch = path.match(/^\/api\/motor\/catalog\/approve\/(.+)$/)
      if (approveMatch && req.method === 'POST') {
        const proposalId = approveMatch[1]!
        let body = ''
        req.on('data', chunk => body += chunk)
        await new Promise(resolve => req.on('end', resolve))
        const { reviewedBy } = body ? JSON.parse(body) : {}
        await monitorBridge.approveProposal(proposalId, reviewedBy || 'unknown')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true }))
        return
      }
      
      // Reject proposal
      const rejectMatch = path.match(/^\/api\/motor\/catalog\/reject\/(.+)$/)
      if (rejectMatch && req.method === 'POST') {
        const proposalId = rejectMatch[1]!
        let body = ''
        req.on('data', chunk => body += chunk)
        await new Promise(resolve => req.on('end', resolve))
        const { reviewedBy, reason } = body ? JSON.parse(body) : {}
        await monitorBridge.rejectProposal(proposalId, reviewedBy || 'unknown', reason)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true }))
        return
      }
      
      // ============================================================
      // Task management endpoints (v2 API compatibility)
      // ============================================================
      const taskMatch = path.match(/^\/api\/motor\/task\/([^/]+)(?:\/(.+))?$/)
      const taskId = taskMatch?.[1]
      const taskAction = taskMatch?.[2]
      
      // POST /api/motor/pump
      if (req.method === 'POST' && path === '/api/motor/pump') {
        console.log('[Motor v3] Pump triggered')
        await dispatchCommand('PUMP_TRIGGERED', 'system', 'system', {})
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      
      // GET /api/motor/tasks/by-status
      if (req.method === 'GET' && path === '/api/motor/tasks/by-status') {
        const executions = scheduler?.getActiveExecutions() ?? []
        // task-p2-1382/2449 (subtarefa 3): fila visível de espera por capacidade.
        // O Mapa de Agentes distingue "Planejada aguardando capacidade/análise"
        // (capacityWaitQueue/capacityWaitVisible) de "Planejada parada" — sem
        // alterar o status derivado: quem deriva estado continua sendo
        // DerivedTaskStatusResolver.
        // task-p2-1410 (subtarefa 3): honestidade da fila — subtarefas running
        // sem lease viva e sem launcher ativo são expostas como "sem dono"
        // (orphanRunningQueue) em vez de "Em execução" falso. O enriquecimento
        // é aditivo sobre o payload canônico (buildByStatusPayload permanece a
        // fonte única do status exibido).
        const capacityWaitQueue = await fetchCapacityWaitingTasks(pool)
        // task-p2-1389: a rota chama buildByStatusPayload com exatamente 2 args
        // (fonte única do status); enriquecimentos são ADITIVOS em sequência.
        const byStatusPayload = buildByStatusPayload(executions, capacityWaitQueue)
        const enrichedByStatusPayload = await withOrphanRunningQueue(byStatusPayload, pool, executions)
        // task-p2-1450 caso 1420 (subtarefa 1): motivo visível "aguardando tarefa urgente" quando a fila de retenção por dreno coincide com lock segurado por URGENTE VIVA. Campo aditivo do payload; level-triggered — some sozinho ao liberar o lock.
        const urgentDrainWaits = await fetchAwaitingUrgentWait(pool as never, urgentLockLifeHolder)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(urgentDrainWaits.length > 0 ? { ...enrichedByStatusPayload, urgentDrainWaits } : enrichedByStatusPayload))
        return
      }
      
      // GET /api/motor/task/:id
      if (req.method === 'GET' && taskId && !taskAction) {
        try {
          // Usa mysql2 diretamente para queries SQL (Drizzle não suporta query() nativamente)
          const [tarefaRow] = await pool.query(
            `SELECT t.*, p.nome as projetoNome
             FROM tarefas t
             LEFT JOIN projetos_captados p ON t.projeto_id = p.id
             WHERE t.external_id = ? OR t.id = ?
             LIMIT 1`,
            [taskId, taskId.replace('task-', '')]
          ) as any[]

          const tarefa = tarefaRow?.[0]
          if (!tarefa) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Task not found', exists: false }))
            return
          }

          // Busca subtarefas
          const [subtasksRows] = await pool.query(
            `SELECT * FROM subtarefas WHERE tarefa_id = ? ORDER BY seq`,
            [tarefa.id]
          ) as any[]

          // Irmão 2a — execuções ativas guardam o taskId com que foram criadas, e esse
          // formato varia por origem da mensagem de fila. Comparar contra as representações
          // canônicas da MESMA linha já localizada acima (external_id real E id numérico), em vez
          // do parâmetro cru da URL. Decisão registrada no commit da tarefa 1389.
          const canonicalRefs = [String(tarefa.id)]
          if (tarefa.external_id != null && String(tarefa.external_id) !== '' && !canonicalRefs.includes(String(tarefa.external_id))) {
            canonicalRefs.push(String(tarefa.external_id))
          }
          const execution = scheduler?.getActiveExecutions().find(e => canonicalRefs.includes(e.taskId))
          // task-p2-1422 (subtarefa 1): execuções ativas reusadas pelo runningHonesty aditivo abaixo.
          const activeExecutions = scheduler?.getActiveExecutions() ?? []
          // Ponto canônico (critério principal): resolver recebe o ID NUMÉRICO da linha, não a string crua.
          // Com external_id real o SQL do resolver casa CAST(t.id AS CHAR) = ? do mesmo jeito; sem
          // external_id para de depender do prefixo sintético `task-` que a UI monta.
          const status = await statusResolver.resolve(String(tarefa.id))
          const [capacityWaitRows] = await pool.query(
            `SELECT capacity_wait_phase AS phase, capacity_wait_reason_code AS reasonCode,
                    capacity_wait_limit_scope AS limitScope, capacity_wait_limit_value AS limitValue,
                    capacity_wait_since AS since, capacity_wait_provider AS provider, capacity_wait_retry_at AS retryAt,
                    capacity_wait_setup_state AS setupState, capacity_wait_setup_error AS setupError,
                    capacity_wait_detail AS detail,
                    terminal_status AS terminalStatus
               FROM task_runtime_facts WHERE tarefa_id = ? LIMIT 1`, [tarefa.id],
          ) as any[]
          // Guarda defensiva (task-p2-1059): tarefa terminal nunca projeta
          // espera de capacidade, mesmo com flags residuais no banco
          // (incidentes 1023/1047: ampulheta em tarefa concluída/deployada).
          const capacityWait = capacityWaitRows?.[0]?.phase && capacityWaitRows[0].terminalStatus == null
            ? {
              phase: capacityWaitRows[0].phase,
              reasonCode: capacityWaitRows[0].reasonCode,
              limitScope: capacityWaitRows[0].limitScope,
              limitValue: Number(capacityWaitRows[0].limitValue),
              provider: capacityWaitRows[0].provider,
              // task-p2-1382/2449 (subtarefa 3): `since` dá ao Mapa o relógio da espera
              // legítima por capacidade — distingue fila de capacidade de estagnação.
              since: capacityWaitRows[0].since ? new Date(capacityWaitRows[0].since).toISOString() : null,
              retryAt: capacityWaitRows[0].retryAt ? new Date(capacityWaitRows[0].retryAt).toISOString() : null,
              setupState: capacityWaitRows[0].setupState ?? null,
              setupError: capacityWaitRows[0].setupError ?? null,
              detail: capacityWaitRows[0].detail ?? null,
            }
            : null

          // task-p2-1422 (subtarefa 1): honestidade da fila por tarefa — campo ADITIVO.
          // Quem deriva `status` continua sendo o resolver; aqui só se expõe a pior
          // classificação tri-estado entre as subtarefas running da tarefa (ou null).
          const runningHonesty = await buildRunningHonestyForTask(pool, activeExecutions, canonicalRefs)

          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            exists: true,
            ...tarefa,
            status,
            capacityWait,
            runningHonesty,
            queueStatus: execution ? 'processing' : 'queued',
            subtasks: subtasksRows || [],
            recoveryEligibility: null, // O motor-v3 não tem dados de recuperação ainda
          }))
          return
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err.message }))
          return
        }
      }
      
      // GET /api/motor/task/:id/deploy-verification — tarefa Botão Confirmar Deploy:
      // hierarquia de evidências R5 (batch succeeded vinculado → ancestralidade → conteúdo);
      // bloqueio honesto quando repo/ref/git inacessível (nunca emProducao=true por omissão).
      if (req.method === 'GET' && taskId && taskAction === 'deploy-verification') {
        try {
          const resultado = await runTaskDeployVerification(pool, taskId)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(resultado))
        } catch (err) {
          if (err instanceof TaskNotFoundError) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: err.message, code: 'task_not_found', exists: false }))
            return
          }
          if (err instanceof DeployVerificationUnavailableError) {
            res.writeHead(503, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: err.message, code: err.code, emProducao: null }))
            return
          }
          throw err
        }
        return
      }

      // POST /api/motor/task/:id/enqueue
      // TASK_ENQUEUED tem consumidor registrado no v3 (TaskEnqueuedConsumer,
      // task-p2-1047 subtarefa 3): comando auditado e convertido para o
      // caminho canônico TASK_RESUME_REQUESTED via outbox. Uso real: fluxo de
      // setup de projeto da Biblioteca Global. Nenhuma mensagem de comando é
      // despachada sem consumidor.
      if (req.method === 'POST' && taskId && taskAction === 'enqueue') {
        let body = ''
        req.on('data', chunk => body += chunk)
        await new Promise(resolve => req.on('end', resolve))
        const taskData = body ? JSON.parse(body) : {}
        console.log(`[Motor v3] Task ${taskId} enqueued:`, JSON.stringify(taskData).slice(0, 200))
        const executionId = `exec-${taskId}-${Date.now()}`
        await dispatchCommand('TASK_ENQUEUED', taskId, executionId, { ...taskData })
        
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, taskId, executionId }))
        return
      }
      
      // POST /api/motor/task/:id/pause
      // Assíncrono via comando durável: 202 accepted é o contrato honesto
      // (item 5 da auditoria do incidente 862). O fato persistido (paused_at)
      // continua sendo gravado pela Biblioteca antes do evento de auditoria.
      if (req.method === 'POST' && taskId && taskAction === 'pause') {
        console.log(`[Motor v3] Task ${taskId} pause requested`)
        await pool.query(
          `UPDATE task_runtime_facts f INNER JOIN tarefas t ON t.id = f.tarefa_id
              SET f.capacity_wait_phase = NULL, f.capacity_wait_reason_code = NULL,
                  f.capacity_wait_limit_scope = NULL, f.capacity_wait_limit_value = NULL,
                  f.capacity_wait_provider = NULL, f.capacity_wait_since = NULL,
                  f.capacity_wait_retry_at = NULL, f.capacity_wait_alert_at = NULL,
                  f.capacity_wait_setup_state = NULL, f.capacity_wait_setup_error = NULL,
                  f.capacity_wait_detail = NULL,
                  f.updated_at = NOW()
            WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ?`, [taskId, taskId],
        )
        const message = await dispatchCommand('TASK_PAUSE_REQUESTED', taskId, taskId, {})
        res.writeHead(202, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, accepted: true, taskId, messageId: message.messageId }))
        return
      }
      
      // POST /api/motor/task/:id/resume
      // Guarda de tarefa terminal (task-p2-1047, subtarefa 3 — padrão do guarda
      // de cancel da tarefa 1029): resume de tarefa terminal (em especial
      // completed + 0 subtarefas = status derivado `closed`, encerrada por
      // veredito da análise) NÃO recebe comando — era no-op silencioso com
      // `{ok:true}` enganoso. A rejeição é explícita: resposta idempotente
      // `alreadyTerminal` + evento `resume_rejected_terminal` em tarefa_eventos
      // + mensagem legível no chat da tarefa. O TaskCoordinator cobre o mesmo
      // caso no caminho durável (mensagem já despachada antes da terminalidade).
      if (req.method === 'POST' && taskId && taskAction === 'resume') {
        const terminalState = await inspectResumeTerminalState(pool, taskId)
        if (terminalState.found && terminalState.terminalStatus) {
          console.log(`[Motor v3] Task ${taskId} resume rejected: already terminal (${terminalState.terminalStatus}, subtasks=${terminalState.subtaskCount})`)
          await new MySqlResumeRejectionNotifier(pool).notifyResumeRejected(taskId, terminalState.terminalStatus, terminalState.subtaskCount)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(buildAlreadyTerminalResumeResponse(taskId, terminalState.terminalStatus, terminalState.subtaskCount)))
          return
        }
        console.log(`[Motor v3] Task ${taskId} resume requested`)
        await dispatchCommand('TASK_RESUME_REQUESTED', taskId, taskId, {})
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, taskId }))
        return
      }
      
      // POST /api/motor/task/:id/cancel
      // Assíncrono via comando durável C04 (consumidor TaskCancelConsumer):
      // 202 accepted reflete que o cancelamento foi ACEITO para processamento,
      // não que o fato já foi persistido (item 5 da auditoria do incidente 862).
      // Tarefa já terminal (terminal_status preenchido) NÃO recebe comando: o
      // consumidor rejeitaria com task_terminal e a interface registraria um
      // cancel_requested enganoso (tarefa 1029). A resposta é idempotente e
      // explícita sobre o estado terminal.
      if (req.method === 'POST' && taskId && taskAction === 'cancel') {
        let cancelBody = ''
        req.on('data', chunk => cancelBody += chunk)
        await new Promise(resolve => req.on('end', resolve))
        const cancelPayload = cancelBody ? JSON.parse(cancelBody) : {}
        const ator = typeof cancelPayload.ator === 'string' ? cancelPayload.ator.slice(0, 255) : undefined
        const motivo = typeof cancelPayload.motivo === 'string' ? cancelPayload.motivo.slice(0, 500) : undefined
        const terminalState = await inspectCancelTerminalState(pool, taskId)
        if (terminalState.found && terminalState.terminalStatus) {
          console.log(`[Motor v3] Task ${taskId} cancel skipped: already terminal (${terminalState.terminalStatus})`)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(buildAlreadyTerminalCancelResponse(taskId, terminalState.terminalStatus)))
          return
        }
        console.log(`[Motor v3] Task ${taskId} cancel requested`)
        const message = await dispatchCommand('TASK_CANCEL_REQUESTED', taskId, taskId, { ator, motivo })
        res.writeHead(202, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, accepted: true, taskId, messageId: message.messageId }))
        return
      }

      // POST /api/motor/task/:id/deploy. A API só registra a intenção no
      // outbox; gate, Git, SSH e blue-green são processados pelo consumidor.
      if (req.method === 'POST' && taskId && taskAction === 'deploy') {
        const executionId = `deploy-request-${taskId}-${Date.now()}`
        const message = await dispatchCommand('DEPLOY_REQUESTED', taskId, executionId, {})
        res.writeHead(202, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, accepted: true, taskId, executionId, messageId: message.messageId }))
        return
      }

      // POST /api/motor/task/:id/external-resolution — camada C do invariante
      // de conclusão (incidente da tarefa 820): resolução externa governada de
      // bloqueios, com verificação opcional de subtarefa e reconciliação da
      // conclusão na mesma transação. Substitui SQL manual nas tabelas do motor.
      if (req.method === 'POST' && taskId && taskAction === 'external-resolution') {
        let body = ''
        req.on('data', chunk => body += chunk)
        await new Promise(resolve => req.on('end', resolve))
        let payload: any = {}
        try {
          payload = body ? JSON.parse(body) : {}
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'JSON inválido' }))
          return
        }
        try {
          const result = await externalResolutionHandler.handle({
            taskId,
            motivo: payload.motivo,
            resolvedBy: payload.resolvedBy,
            blockIds: Array.isArray(payload.blockIds) ? payload.blockIds : undefined,
            subtaskId: payload.subtaskId != null ? Number(payload.subtaskId) : undefined,
            requestDeploy: payload.requestDeploy === true,
          })
          console.log(`[Motor v3] External resolution task=${taskId}:`, JSON.stringify(result).slice(0, 300))
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        } catch (error) {
          if (error instanceof ExternalResolutionError) {
            const statusCode = error.code === 'not_found' ? 404 : error.code === 'subtask_not_found' ? 404 : 400
            res.writeHead(statusCode, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, code: error.code, error: error.message }))
            return
          }
          throw error
        }
        return
      }

      // POST /api/motor/task/:id/adjustment — solicita ajuste incremental
      // em tarefa já deployada/completed. Valida status, calcula nextGeneration,
      // registra mensagem no chat e enfileira TASK_ADJUSTMENT_REQUESTED.
      if (req.method === 'POST' && taskId && taskAction === 'adjustment') {
        let body = ''
        req.on('data', chunk => body += chunk)
        await new Promise(resolve => req.on('end', resolve))
        let payload: any = {}
        try {
          payload = body ? JSON.parse(body) : {}
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'JSON inválido' }))
          return
        }
        const message = typeof payload.message === 'string' ? payload.message.trim() : ''
        if (!message) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'message é obrigatório' }))
          return
        }
        // Buscar ID numérico da tarefa ANTES de validar o status — o resolve precisa do id canônico,
        // não do parâmetro cru (irmão 1; critério "mover lookup para antes do resolve").
        const [taskRows] = await pool.query<any[]>(
          `SELECT t.id FROM tarefas t WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ? LIMIT 1`,
          [taskId, taskId],
        )
        if (!taskRows[0]) {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Task not found' }))
          return
        }
        const databaseTaskId = Number(taskRows[0].id)

        // Validar status: deployed ou completed — com o id canônico da linha (não a string crua).
        const currentStatus = await statusResolver.resolve(String(databaseTaskId))
        if (currentStatus !== 'deployed' && currentStatus !== 'completed') {
          res.writeHead(409, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: `Ajuste permitido apenas para tarefas deployed ou completed (status atual: ${currentStatus})` }))
          return
        }
        // Calcular nextGeneration
        const [genRows] = await pool.query<any[]>(
          `SELECT COALESCE(MAX(generation), 0) AS max_generation FROM subtarefas WHERE tarefa_id = ?`,
          [databaseTaskId],
        )
        const nextGeneration = Number(genRows[0]?.max_generation ?? 0) + 1
        // Registrar mensagem do usuário no chat
        const [chatInsert] = await pool.query<any>(
          `INSERT INTO tarefa_chats (tarefa_id, role, texto, created_at) VALUES (?, 'user', ?, NOW())`,
          [databaseTaskId, message],
        )
        await realtimeBoundary.enqueueChatMessage(databaseTaskId, {
          id: Number(chatInsert.insertId), role: 'user', texto: message,
        })
        // Enfileirar TASK_ADJUSTMENT_REQUESTED
        if (!outboxPublisher) {
          res.writeHead(503, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Queue não inicializada' }))
          return
        }
        // Irmão 1 (parte b): o consumidor casa `external_id = ? OR CAST(id AS CHAR) = ?`, então
        // despachar com o id canônico da linha evita que um parâmetro sintético `task-<id>` caia em
        // task_not_found_or_invalid no TaskAdjustmentConsumer.
        const canonicalTaskRef = String(databaseTaskId)
        const adjustmentMessage = createQueueMessage({
          type: TASK_ADJUSTMENT_REQUESTED,
          taskId: canonicalTaskRef,
          executionId: `exec-adjustment-${canonicalTaskRef}-gen${nextGeneration}-${Date.now()}`,
          payload: { message, generation: nextGeneration },
        })
        await outboxPublisher.enqueue(adjustmentMessage)
        console.log(`[Motor v3] Adjustment requested task=${taskId} generation=${nextGeneration}`)
        res.writeHead(202, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, accepted: true, generation: nextGeneration, messageId: adjustmentMessage.messageId }))
        return
      }

      // POST /api/motor/task/:id/sanitize-session. Arquiva a sessão física
      // do agente sem apagar auditoria; prepara contexto limpo para retomada.
      // Detecta automaticamente bloqueio por análise e faz reset transacional
      // (DELETE task_runtime_facts, DELETE bloqueios analysis, UPDATE paused_at,
      // INSERT evento analysis_reset). Documentação: docs/SANITIZE-SESSION-RESET-ANALISE.md
      if (req.method === 'POST' && taskId && taskAction === 'sanitize-session') {
        const consoleUrl = process.env.OPENCLAW_CONSOLE_URL
        const consoleToken = process.env.OPENCLAW_CONSOLE_TOKEN
        const archiver = (consoleUrl && consoleToken) ? new ConsoleHttpApi(consoleUrl, consoleToken) : undefined
        const service = new SanitizeSessionService(pool, archiver)
        try {
          const result = await service.execute(taskId)
          const statusCode = result.error === 'not_found' ? 404 : 200
          res.writeHead(statusCode, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        } catch (error) {
          console.error(`[Motor v3] Sanitize session failed for task ${taskId}:`, error instanceof Error ? error.message : String(error))
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, sessionsArchived: 0, analysisReset: false, message: 'Falha interna ao sanitizar sessão' }))
        }
        return
      }

      const deployResultMatch = path.match(/^\/api\/motor\/deploy\/batches\/([^/]+)\/result$/)
      if (req.method === 'POST' && deployResultMatch) {
        const callbackToken = process.env.MOTOR_DEPLOY_CALLBACK_TOKEN
        const provided = String(req.headers['x-motor-deploy-token'] ?? '')
        if (!callbackToken || provided.length !== callbackToken.length || !timingSafeEqual(Buffer.from(provided), Buffer.from(callbackToken))) {
          res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Unauthorized' })); return
        }
        let body = ''
        req.on('data', chunk => body += chunk)
        await new Promise(resolve => req.on('end', resolve))
        const payload = body ? JSON.parse(body) : {}
        const status = payload.status === 'success' ? 'success' : payload.status === 'failed' ? 'failed' : null
        if (!status) throw new Error('Resultado de deploy inválido')
        const batchId = deployResultMatch[1]!
        if (!/^[A-Za-z0-9_-]+$/.test(batchId)) throw new Error('Identificador de lote inválido')
        // Callback honesto: só responde aceito quando existe mensagem durável.
        // Slot não-líder/boot (outboxPublisher null) persiste direto no outbox —
        // o líder publica depois. Nunca dispatch in-memory sem consumidor.
        let message: QueueMessage
        if (outboxPublisher) {
          message = await dispatchCommand('DEPLOY_BATCH_RESULT_RECEIVED', 'system', `deploy-result-${batchId}`, { batchId, status })
        } else {
          const fallback = await dispatchDeployResultFallback({ batchId, status, pool })
          if (!fallback.ok) {
            console.error('[Motor v3] Callback de deploy sem outbox e persistência direta falhou:', fallback.error)
            res.writeHead(503, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'Outbox indisponível' }))
            return
          }
          message = fallback.message
        }
        res.writeHead(202, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, accepted: true, messageId: message.messageId }))
        return
      }

      // DELETE /api/motor/task/:id
      // A exclusão definitiva é feita aqui porque esta é a origem de verdade operacional
      // usada pela API para remover a tarefa e suas relações em cascata.
      if (req.method === 'DELETE' && taskId && !taskAction) {
        const [taskRows] = await pool.query<any[]>(
          `SELECT t.id, t.external_id, t.projeto_id, t.titulo, pc.slug AS project_slug,
                  COALESCE(f.terminal_status, '') AS terminal_status,
                  f.analysis_started_at,
                  (SELECT COUNT(*) FROM subtarefas s WHERE s.tarefa_id = t.id) AS subtask_count
             FROM tarefas t
             LEFT JOIN projetos_captados pc ON pc.id = t.projeto_id
             LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
            WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ?
            LIMIT 1`,
          [taskId, taskId],
        )
        const task = taskRows[0]
        if (!task) {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Task not found' }))
          return
        }

        // Irmão 2b — mesma normalização do ponto de cima: comparar contra as representações canônicas da linha já localizada. Decisão registrada no commit da tarefa 1389.
        const canonicalRefsDelete = [String(task.id)]
        if (task.external_id != null && String(task.external_id) !== '' && !canonicalRefsDelete.includes(String(task.external_id))) {
          canonicalRefsDelete.push(String(task.external_id))
        }
        const activeExecution = scheduler?.getActiveExecutions().find((execution) => canonicalRefsDelete.includes(execution.taskId))
        if (activeExecution || task.analysis_started_at) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: `Tarefa ${taskId} ainda está em execução; cancele antes de excluir` }))
          return
        }

        const [activeSubtaskRows] = await pool.query<any[]>(
          `SELECT id
             FROM subtarefas
            WHERE tarefa_id = ?
              AND status IN ('running', 'delivered', 'verifying')`,
          [task.id],
        )
        if (activeSubtaskRows.length > 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Tarefa possui subtarefas em execução; cancele antes de excluir' }))
          return
        }

        await pool.query('DELETE FROM motor_active_executions WHERE tarefa_id = ?', [task.id])
        await pool.query(
          `UPDATE motor_agent_sessions
              SET status = 'closed', closed_at = NOW(), close_reason = 'task_deleted'
            WHERE subtarefa_id IN (SELECT id FROM subtarefas WHERE tarefa_id = ?)
              AND status = 'active'`,
          [task.id],
        )
        await pool.query(
          `UPDATE subtarefas
              SET status = 'cancelled'
            WHERE tarefa_id = ?
              AND status IN ('pending', 'running')`,
          [task.id],
        )
        await pool.query('DELETE FROM tarefas WHERE id = ?', [task.id])
        // task-p2-1298/2213 (B7): sem emissão realtime aqui. A fonte única do
        // `task.deleted` é o outbox da API (gerenteagentes.service.excluirTarefa),
        // publicado somente após esta confirmação — elimina a emissão dupla
        // API+motor (eventIds distintos) e a publicação antes da confirmação.
        console.log(`[Motor v3] Task ${taskId} deleted`)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      
      // POST /api/motor/reconcile/task/:taskId
      // Chamado pelo CRUD da API após mutações em tarefas/subtarefas.
      // Verifica o estado da tarefa e reenfilera se houver subtarefas pendentes.
      if (req.method === 'POST' && path.startsWith('/api/motor/reconcile/task/')) {
        const reconcileTaskId = path.split('/').pop()
        if (!reconcileTaskId) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Task ID required' }))
          return
        }
        console.log(`[Motor v3] Reconcile requested for task ${reconcileTaskId}`)
        const reconciler = new TaskExecutionReconciler(pool, { stuckThresholdMs: resolveOutboxStuckThresholdMs() })
        const result = await reconciler.reconcileTask(reconcileTaskId, 'crud_mutation')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, ...result }))
        return
      }
      
      // ------------------------------------------------------------------
      // GF17 (subtarefa 4) — /api/motor/funcionalidade/:id/ambiente
      // POST subir | GET status consolidado (reconcilia) | DELETE derrubar.
      // Motivos canônicos no corpo; 404 só para funcionalidade inexistente e
      // "sem ambiente"; demais recusas 400. Flag desligada = 400 flag_desligada
      // e ZERO I/O em funcionalidades/ssh (gate dentro do serviço).
      // ------------------------------------------------------------------
      const ambienteMatch = path.match(/^\/api\/motor\/funcionalidade\/(\d+)\/ambiente$/)
      if (ambienteMatch && (req.method === 'POST' || req.method === 'GET' || req.method === 'DELETE')) {
        const ambienteFuncId = Number(ambienteMatch[1])
        const svc = getAmbienteTesteService()
        let resultado: { ok: boolean; motivo?: string; detalhe?: string }
        if (req.method === 'POST') {
          // body presente é ignorado por ora (motivo do teardown vem no DELETE
          // futuro via query); drena o stream para não deixar socket pendurado.
          await new Promise<void>((resolve) => { req.on('data', () => undefined); req.on('end', () => resolve()) })
          resultado = await svc.subirAmbiente(ambienteFuncId)
        } else if (req.method === 'GET') {
          resultado = await svc.statusAmbiente(ambienteFuncId)
        } else {
          resultado = await svc.derrubarAmbiente(ambienteFuncId, { motivo: 'usuario' })
        }
        const naoEncontrado = resultado.motivo === 'funcionalidade_nao_encontrada' || resultado.motivo === 'sem_ambiente'
        const status = resultado.ok ? 200 : naoEncontrado ? 404 : 400
        console.log(`[Motor v3] Ambiente func=${ambienteFuncId} ${req.method} -> ${status}${resultado.ok ? '' : ` ${resultado.motivo}`}`)
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(resultado))
        return
      }

      // 404
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
    } catch (err: any) {
      const statusCode = err instanceof CatalogValidationError || err instanceof CatalogNotFoundError ? err.statusCode : 500
      res.writeHead(statusCode, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err.message }))
    }
  })
  
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[Motor v3] API HTTP ouvindo na porta ${PORT}`)
    console.log('[Motor v3] Motor pronto')
  })
}

async function stopDurableServices(): Promise<void> {
  if (deployOrphanBatchReconcilerTimer) {
    clearInterval(deployOrphanBatchReconcilerTimer)
    deployOrphanBatchReconcilerTimer = null
  }
  if (postDeployResumeTimer) {
    clearInterval(postDeployResumeTimer)
    postDeployResumeTimer = null
  }

  // task-p2-1272/2118: pausa o ciclo de reaplicação held (a instância
  // permanece para retomada em nova liderança; nada de git em slot órfão).
  heldIntegrationQueueReconciler?.stop()

  if (queueConsumer) {
    await queueConsumer.stop()
    console.log('[Motor v3] QueueConsumer parado')
  }

  if (monitorQueueConsumer) await monitorQueueConsumer.stop()

  // Fila dedicada do pós-deploy (subtarefa 2): consumer e outbox param juntos.
  if (postDeployQueueConsumer) await postDeployQueueConsumer.stop()

  if (testGateQueueConsumer) await testGateQueueConsumer.stop()

  if (outboxPublisher) {
    await outboxPublisher.stop()
    console.log('[Motor v3] OutboxPublisher parado')
  }
  if (monitorOutbox) await monitorOutbox.stop()
  if (postDeployOutbox) await postDeployOutbox.stop()
  realtimeOutboxDispatcher?.stop()
  realtimeStatusDriftReconciler?.stop()
  monitorBlockerReconciler?.stop()
  monitorMissionRecoveryReconciler?.stop()
  modelExhaustionAutoResumeReconciler?.stop()
  dlqReconciler?.stop()
  testGateJobReconciler?.stop()
  messageProcessingClaimReconciler?.stop()
  outboxStuckReconciler?.stop() // task-p2-1382 (subtarefa 1)
  outboxDeferAgingWatcher?.stop() // task-p2-1426 (subtarefa 1)
  if (testGateOutboxPublisher) await testGateOutboxPublisher.stop()

  analysisSessionRecovery?.stop()
  developmentSessionRecovery?.stop()
  readLoopGuards?.closeAll()
  readLoopGuards = null
  orphanCapacityQueueReconciler?.stop()
  orphanWorkWakeReconciler?.stop()
  slotOwnershipWatchdog?.stop()
  setupCompletionSweeper?.stop()
  activeExecutionSweeper?.stop()
  projectGenerationWorker?.stop()
  generationClaimReconciler?.stop()
  postDeployYieldReconciler?.stop() // task-p2-1385 subtarefa 4
  postDeploySessionWatchdog?.stop() // task-p2-1385 subtarefa 5 — watchdog de estagnação pós-deploy
  featureSyncReconciler?.stop()
  ambienteTesteReconciler?.stop()
  reviewOutcomeReconciler?.stop()
}

async function shutdown() {
  console.log('[Motor v3] Encerrando...')

  await stopDurableServices()
  await queueLeadership?.release()

  // Fecha servidor HTTP
  if (server) {
    await new Promise<void>((resolve) => {
      server.close(() => {
        console.log('[Motor v3] API HTTP fechada')
        resolve()
      })
    })
  }

  // Fecha pool de conexões MySQL
  // (drizzle não expõe close direto, mas pool será fechado ao sair)

  console.log('[Motor v3] Encerrado')
  process.exit(0)
}

// Registra handlers de sinais
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

// Rede de segurança (subtarefa 1, task posdeploy-claim-lease-resiliencia-1):
// evidência 22/12/2026 — um ERR_UNHANDLED_REJECTION no RealtimeOutboxDispatcher
// durante restart do MySQL derrubava o processo (comportamento default do
// Node), e o entrypoint encerrava o container gerando boots estéreis.
// Este handler é o ÚLTIMO RECURSO: loga a rejeição de forma estruturada e
// mantém o processo vivo. Ele NÃO substitui o tratamento na fonte — todo
// fire-and-forget de outbox/atividade deve ter try/catch próprio (padrão
// blindado no despachante); aqui só evitamos que uma rejeição residual de
// terceiros encerre o motor.
process.on('unhandledRejection', (reason) => {
  console.error(JSON.stringify({
    event: 'motor_unhandled_rejection',
    erro: reason instanceof Error ? reason.message : String(reason),
    pilha: reason instanceof Error ? reason.stack?.split('\n').slice(0, 4).join(' | ') ?? null : null,
  }))
})

// Inicia
start().catch(err => {
  console.error('[Motor v3] Erro fatal:', err)
  process.exit(1)
})
