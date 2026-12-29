/** Barrel do módulo `review` — índice canônico com o resolver de prompt da revisão de plano (funcionalidade 9). */

export * from './PlanReviewPromptResolver.js'

// Re-exporta validador complementar para uso externo sem acoplamento direto ao arquivo.
export type { PlanReviewValidationIssue, PlanReviewValidationResult } from './planReviewResponse.js'
export { validatePlanReviewResponse } from './planReviewResponse.js'

// Lease de capacidade da fase própria `plan_review` (task-p2-1398 subtarefa 1).
export * from './PlanReviewExecutionLease.js'

// Runner da sessão do revisor de plano (task-p2-1398/plano-review-2 subtarefa 2).
export * from './PlanReviewRunner.js'

// Validação de invariantes do parecer + registro fail-open em task_plan_reviews (task-p2-1400 plano-review-3 subtarefa 2486).
export * from './planReviewMaterialization.js'

// Diff estruturado + classificação de mudanças + formatação de chat da revisão de plano (task-p2-1402 plano-review-4 subtarefa 2497).
export * from './planReviewDiff.js'
