export {
  TASK_BLOCKED_EVENT_TYPE,
  TASK_UNBLOCKED_EVENT_TYPE,
  createTaskBlockedMessage,
  createTaskUnblockedMessage,
  type TaskBlockedPayload,
  type TaskBlockedMessageInput,
  type TaskUnblockedPayload,
  type TaskUnblockedMessageInput,
} from './TaskBlockedEvent.js'
export {
  MonitorPromptResolver,
  MONITOR_RESOLUTION_PROMPT_KEY,
  MONITOR_SOLUCOES_MARKER,
  MONITOR_SEM_SOLUCOES_PLACEHOLDER,
  type MonitorPromptMarkers,
  type ResolvedMonitorPrompt,
} from './MonitorPromptResolver.js'
export { MonitorResolutionConsumer } from './MonitorResolutionConsumer.js'
export { MonitorBlockerReconciler, type MonitorBlockerReconcilerConfig } from './MonitorBlockerReconciler.js'
export { MonitorMissionRecoveryReconciler, type MonitorMissionRecoveryReconcilerConfig } from './MonitorMissionRecoveryReconciler.js'
export {
  ModelExhaustionAutoResumeReconciler,
  AUTO_RESUME_EXHAUSTION_FLAG_KEY,
  AUTO_RESUME_EXHAUSTION_WINDOW_KEY,
  AUTO_RESUME_EXHAUSTION_RESOLVED_BY,
  AUTO_RESUME_EXHAUSTION_DEFAULT_MINUTES,
  AUTO_RESUME_EXHAUSTION_MIN_MINUTES,
  AUTO_RESUME_EXHAUSTION_MAX_MINUTES,
  AUTO_RESUME_EXHAUSTION_BLOCK_REASON,
  type ModelExhaustionAutoResumeReconcilerConfig,
} from './ModelExhaustionAutoResumeReconciler.js'
export { TaskUnblockedConsumer } from './TaskUnblockedConsumer.js'
export {
  ExternalResolutionHandler,
  ExternalResolutionError,
  type ExternalResolutionInput,
  type ExternalResolutionResult,
  type ExternalResolutionErrorCode,
} from './ExternalResolutionHandler.js'
export {
  parseMonitorVerdict,
  type MonitorVerdict,
  type MonitorVerdictStatus,
  type MonitorVerdictOrigin,
} from './MonitorVerdictParser.js'
export {
  ConsoleHumanNotifier,
  TaskChatHumanNotifier,
  buildMonitorAlertText,
  buildModelExhaustionAutoResumeText,
  modelExhaustionAutoResumeMarker,
  monitorNotifyMarker,
  type MonitorHumanNotifier,
  type MonitorHumanNotifyInput,
  type ModelExhaustionAutoResumeChatInput,
} from './HumanNotifier.js'
export { loadActiveBlocker, type ActiveBlockerRow, type ActiveBlockerFilter } from './ActiveBlockerLookup.js'
export {
  MonitorSolutionCatalog,
  normalizeErrorSignature,
  type RegisterResolutionInput,
  type RegisterResolutionResult,
  type LookupSimilarInput,
  type RecordApplicationInput,
  type SolutionCatalogRow,
} from './MonitorSolutionCatalog.js'
export { PostDeployVerifier, resolvePostDeployQueueName, POSTDEPLOY_QUEUE_ENV, POSTDEPLOY_QUEUE_DEFAULT } from './PostDeployVerifier.js'
export {
  PostDeploySessionWatchdog,
  postdeployWatchdogCorrelationAnchor,
  type PostDeploySessionWatchdogOptions,
  type StagnationRestartTarget,
  type WatchdogAction,
  type WatchdogDecision,
} from './PostDeploySessionWatchdog.js'
export {
  ActiveExecutionSweeper,
  type ActiveExecutionSweeperConfig,
  type ActiveExecutionSweepSummary,
  type ReviewCapacityWakePort,
  type ReviewSweptLease,
} from './ActiveExecutionSweeper.js'
export { PostDeployPromptResolver, POSTDEPLOY_VERIFICATION_PROMPT_KEY, type PostDeployPromptMarkers, type ResolvedPostDeployPrompt } from './PostDeployPromptResolver.js'
export { parsePostDeployVerdict, type PostDeployVerdict, type PostDeployVerdictStatus, type PostDeployFinding, type PostDeployFindingSeverity } from './PostDeployVerdictParser.js'
// Blindagem do deploy blue/green (tarefa blindagem-deploy-slots-1, subtarefa 3) — M3: vigilância de posse dos slots no host.
export { SlotOwnershipWatchdog, SLOT_PORTAS, BLUE_GREEN_STATE_FILE_DEFAULT, SLOT_WATCHDOG_TASK_EXTERNAL_ID_DEFAULT, SLOT_WATCHDOG_INTERVAL_MS_DEFAULT, slotWatchdogMarker, parsePortHolders, detectViolations, buildInspectCommand, buildHostnameProbeCommand, createSshExecutorFromEnv, dbConfigFromEnv } from './slotOwnership.js'
