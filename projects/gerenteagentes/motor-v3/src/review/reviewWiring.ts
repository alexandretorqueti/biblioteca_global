// ---------------------------------------------------------------------------
// reviewWiring — Callback factory para revisão de subtarefas no pipeline
// (T8 — docs/REVISAO-ANALISTA-SUBTAREFAS.md §3/§6).
//
// Este módulo é o STUB mínimo exigido pela T8 para wiring do callback no
// SubtaskExecutionConsumer. A implementação completa do runner já existe em
// `SubtaskReviewRunner.ts` (T6).
//
// Responsabilidade desta parte: fábrica que retorna um callback async que
// recebe (context, prompt, models, onModelFailure, testGateHook, noCode, ...)
// e delega para `SubtaskReviewRunner.runReviewRound` quando o gate global
// `MOTOR_SUBTASK_REVIEW_ENABLED` está habilitado.
//
// Fail-safe: se o runner não estiver disponível, retorna no-op com console.warn
// (nunca lançar — regra 2026-12-03).
// ---------------------------------------------------------------------------

import type { Pool } from 'mysql2/promise'
import type { ReviewOpinion, ReviewRoundResolution } from './resolveReviewRound.js'

/**
 * Contexto mínimo para executar uma rodada de revisão.
 * Espelha os campos necessários do `SubtaskExecutionContext` sem depender
 * diretamente do tipo (evita import circular com execution/).
 */
export interface ReviewContext {
  taskId: string
  databaseTaskId: number
  subtaskId: number
  seq: number
  taskTitle: string
  taskDescription: string
  title: string
  scope: string
  acceptanceCriteria: string[]
  deliverables: string[]
  projectSlug: string
  completionKind: string | null
  /** ID do agente analista (tarefas.agente_id). */
  analystAgentId: string | null
}

/**
 * Resultado de uma rodada de revisão (espelha `ReviewRoundResolution` de
 * `resolveReviewRound.ts`, mas sem importar para evitar dependência desnecessária).
 */
export interface ReviewResult {
  /** Veredito efetivo da rodada ('aprovado' | 'reprovado' | 'unavailable'). */
  verdict: string
  /** Confiança do veredito (0-1). */
  confidence: number
  /** Penalidades aplicadas (lista de strings). */
  penalties: string[]
  /** Evidência de saída (texto curto). */
  outcomeEvidence?: string
  /** Rodada completa com opiniões individuais. */
  round?: ReviewRoundResolution
}

/**
 * Porta mínima para o runner de revisão (compatível com `SubtaskReviewRunner`).
 */
export interface SubtaskReviewRunnerPort {
  /**
   * Executa uma rodada de revisão e retorna o resultado.
   * @param context - Contexto da subtarefa a revisar.
   * @param pool - Pool MySQL para persistência.
   * @returns Resultado da rodada ou null se falhar.
   */
  runReviewRound(
    context: ReviewContext,
    pool: Pool
  ): Promise<ReviewResult | null>
}

/**
 * Fábrica de callback de revisão para `SubtaskExecutionConsumer`.
 *
 * @param runner - Runner de revisão (ou null se não disponível).
 * @param pool - Pool MySQL para persistência.
 * @returns Callback async que executa a revisão ou no-op se runner ausente.
 */
export function createReviewCallback(
  runner: SubtaskReviewRunnerPort | null,
  pool: Pool
): ((context: ReviewContext) => Promise<ReviewResult | null>) | null {
  // Fail-safe: runner ausente = no-op com warning (nunca lançar).
  if (!runner) {
    console.warn('[reviewWiring] SubtaskReviewRunner não disponível — revisão desabilitada (fail-safe)')
    return null
  }

  return async (context: ReviewContext): Promise<ReviewResult | null> => {
    try {
      return await runner.runReviewRound(context, pool)
    } catch (error) {
      // Nunca propaga erro para cima — loga e retorna null.
      console.warn('[reviewWiring] Falha ao executar revisão:', error instanceof Error ? error.message : String(error))
      return null
    }
  }
}
