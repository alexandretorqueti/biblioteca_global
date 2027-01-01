export {
  TaskCoordinator,
  DEPENDENCY_BLOCKING_REASONS,
  resolveDependencyBlockingReason,
  type AnalysisClaimReservation,
  type AnalysisRunner,
  type AnalysisExecutionLeaseRepository,
  type ClarificationResumeRunner,
  type DependencyBlockingReason,
  type TaskCoordinatorConfig,
  type TaskCoordinatorRepository,
  type TaskDependencySnapshot,
  type TaskLifecycleStatus,
  type TaskSnapshot,
} from './TaskCoordinator.js'
export {
  insertClarificationCheckpoint,
  supersedePendingClarificationCheckpoints,
  parseCheckpointQuestions,
  type CheckpointQueryable,
  type ClarificationAnswer,
  type ClarificationCheckpointOutcome,
  type ClarificationCheckpointRecord,
  type ClarificationCheckpointStatus,
  type ClarificationCheckpointStore,
  type ClarificationResumeInput,
} from './ClarificationCheckpoints.js'
export { MySqlTaskCoordinatorRepository } from './MySqlTaskCoordinatorRepository.js'
export {
  applyVerificationRouting,
  buildRoutedTaskDescription,
  buildRoutedTaskTitle,
  buildVerificationChatText,
  insertVerificationChatMessage,
  routedTaskExternalId,
  verificationChatMarker,
  type VerificationRoutingInput,
  type VerificationRoutingResult,
} from './VerificationRouting.js'
export { RealtimeMutationPublisher, type RealtimeMutationPublisherConfig, type DeletedTaskRealtimeIdentity } from '../realtime/RealtimeMutationPublisher.js'
export { RealtimeMutationBoundary } from '../realtime/RealtimeMutationBoundary.js'
export type { RealtimeEventType, RealtimeOutboxEvent, RealtimeMutation, RealtimeMutationContext } from '../realtime/RealtimeMutationBoundary.js'
export { RealtimeOutboxDispatcher } from '../realtime/RealtimeOutboxDispatcher.js'
export type { RealtimeOutboxDispatcherConfig } from '../realtime/RealtimeOutboxDispatcher.js'
export { AnalysisClaimReconciler, type OrphanAnalysisClaim } from './AnalysisClaimReconciler.js'
export { AnalysisSessionRecoveryReconciler, type AnalysisSessionRecoveryConfig, type OrphanSessionRow } from './AnalysisSessionRecoveryReconciler.js'
export { TaskCancelConsumer, CANCEL_COMMAND_CODE, CANCEL_ACTION_CODE } from './TaskCancelConsumer.js'
export { TaskEnqueuedConsumer, ENQUEUED_COMMAND_TYPE } from './TaskEnqueuedConsumer.js'
export { TaskCreatedConsumer, TASK_CREATED_COMMAND_TYPE } from './TaskCreatedConsumer.js'
export {
  inspectResumeTerminalState,
  deriveResumeRejection,
  buildAlreadyTerminalResumeResponse,
  buildResumeRejectionChatText,
  resumeRejectionMarker,
  MySqlResumeRejectionNotifier,
  type ResumeRejectionNotifier,
  type ResumeRejectionPool,
  type ResumeTerminalState,
  type ResumeTerminalGuardQueryable,
} from './ResumeTerminalGuard.js'
export { inspectCancelTerminalState, buildAlreadyTerminalCancelResponse, type CancelTerminalState, type CancelTerminalGuardQueryable } from './CancelTerminalGuard.js'
export { MySqlTaskEventRecorder, type TaskEventSink } from './TaskEventRecorder.js'
export {
  MySqlAnalysisFailureBlocker,
  type AnalysisRecoveryFailureInfo,
  type AnalysisRecoveryFailureSink,
  type AnalysisFailureSink,
  type AnalysisFailureInfo,
} from './AnalysisFailureBlocker.js'
export { SanitizeSessionService, type SanitizeSessionResult, type ConsoleArchiver } from './SanitizeSessionService.js'
// task-p2-1398 subtarefa 3 — porta opcional de revisão de plano consumida
// pelo TaskCoordinator (runner concreto em src/review).
// postdeploy-bf66d649 (plano-review-3/2651, subtarefa 2) — leitura do rascunho
// órfão pendente consumida pelo TaskCoordinator antes do claim.
export type { PendingPlanDraftSnapshot } from './TaskCoordinator.js'
export type { PlanReviewPort } from './TaskCoordinator.js'
