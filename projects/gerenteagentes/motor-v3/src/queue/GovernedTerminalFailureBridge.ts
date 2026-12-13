import type { TerminalFailureContext, TerminalFailureMessageHandler } from './TerminalFailureHandler.js'
import type {
  AnalysisRecoveryFailureSink,
} from '../coordinator/AnalysisFailureBlocker.js'
import type { AnalysisRecoveryFailureInfo } from '../coordinator/AnalysisFailureBlocker.js'

/**
 * Contrato mínimo do GovernedFailureHandler usado pela bridge (evita importar a
 * classe inteira e mantém a ponte testável com fakes — mesmo formato dos pontos
 * já roteados: worker_exhausted/analysis_terminal).
 */
export interface GovernedFailureBridgeLike {
  handleFailure(
    point: string,
    context: unknown,
    error: { code: string; message: string; stack?: string; actionResult?: string },
  ): Promise<{
    governed: boolean
    action?: { success?: boolean }
    classification?: { action?: { isTerminal?: boolean } }
  } | undefined>
}

export interface SubtaskTerminalBlockerLike {
  handle(context: TerminalFailureContext): Promise<void>
}

export interface GovernedTerminalFailureBridgeDeps {
  /** Handler governado; ausente (ou flag desligada) = comportamento 100% legado. */
  governedFailureHandler?: GovernedFailureBridgeLike
  /** Fallback registrado: o SubtaskTerminalFailureBlocker atual. */
  blocker: SubtaskTerminalBlockerLike
  logger?: { warn(message: string, meta?: Record<string, unknown>): void }
}

/**
 * D3 (AUDITORIA-CATALOGO-EVENTOS-REACOES §3, subtarefa 2150): a escolha da
 * consequência de uma falha terminal de execução/verificação de subtarefa passa
 * a ser decisão do catálogo (`E62_VERIFICATION_TERMINAL_FAILURE` /
 * `E63_SUBTASK_TERMINAL_FAILURE`, seed 0130) em vez de viver apenas na classe
 * do blocker.
 *
 * Semântica de skip idêntica ao precedente `TaskCoordinator.handleGovernedFailure`:
 * o blocker legado só é dispensado quando o catálogo classificou, executou a ação
 * e a ação é terminal. Flag desligada, handler ausente, erro não catalogado ou
 * falha no roteamento → o blocker roda exatamente como hoje (paridade).
 */
export function createGovernedTerminalFailureHandler(
  deps: GovernedTerminalFailureBridgeDeps,
): TerminalFailureMessageHandler {
  return async (context: TerminalFailureContext): Promise<void> => {
    const verification = context.message.type === 'SUBTASK_VERIFICATION_REQUESTED'
    const point = verification ? 'verification_terminal_failure' : 'subtask_terminal_failure'
    const code = verification ? 'VERIFICATION_TERMINAL_FAILURE' : 'SUBTASK_TERMINAL_FAILURE'

    let skipLegacyBlocker = false
    const handler = deps.governedFailureHandler
    if (handler) {
      try {
        const subtaskIdRaw = Number((context.message.payload as Record<string, unknown> | undefined)?.subtaskId)
        const result = await handler.handleFailure(point, {
          taskId: context.message.taskId,
          subtaskId: Number.isInteger(subtaskIdRaw) && subtaskIdRaw > 0 ? subtaskIdRaw : null,
          executionId: context.message.executionId,
          generation: context.attempt,
          metadata: {
            messageType: context.message.type,
            reason: context.reason,
            error: context.error.message,
          },
        }, {
          code,
          message: `${context.error.message} (tentativa ${context.attempt}; ${context.reason})`.slice(0, 500),
          actionResult: JSON.stringify({ attempt: context.attempt, reason: context.reason, messageType: context.message.type }),
        })
        skipLegacyBlocker = Boolean(result?.governed && result?.action?.success && result?.classification?.action?.isTerminal)
      } catch (error) {
        // O roteamento governado é best-effort; o bloqueio legado preserva a paridade.
        deps.logger?.warn('[Motor v3] falha ao rotear terminalidade de subtarefa pelo catálogo', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    if (!skipLegacyBlocker) await deps.blocker.handle(context)
  }
}

export interface GovernedAnalysisRecoveryBlockerDeps {
  governedFailureHandler?: GovernedFailureBridgeLike
  /** Fallback registrado: o MySqlAnalysisFailureBlocker (papel de fallback é do design). */
  blocker: AnalysisRecoveryFailureSink
  logger?: { warn(message: string, meta?: Record<string, unknown>): void }
}

/**
 * D5 (AUDITORIA-CATALOGO §7, subtarefa 2150): E39_ANALYSIS_TERMINAL_FAILURE foi
 * tombstoned pela migration 0129 (colisão de prefixo com a família roteada) e a
 * terminalidade principal de análise já é coberta por E41_ANALYSIS_FAILED no
 * TaskCoordinator. O sumidouro que ainda bloqueava sem roteamento era o do
 * AnalysisSessionRecoveryReconciler (`analysis_recovery_failed`): esta ponte emite
 * `ANALYSIS_TERMINAL_FAILURE` (E64, seed 0130 — 1→A03_BLOCK, 2→chat_notify) e mantém
 * o blocker como fallback com a mesma semântica de skip dos pontos já roteados.
 */
export function createGovernedAnalysisRecoveryBlocker(
  deps: GovernedAnalysisRecoveryBlockerDeps,
): AnalysisRecoveryFailureSink {
  return {
    async blockForAnalysisRecoveryFailure(taskId: string, info: AnalysisRecoveryFailureInfo): Promise<void> {
      let skipLegacyBlocker = false
      const handler = deps.governedFailureHandler
      if (handler) {
        try {
          const result = await handler.handleFailure('analysis_terminal_failure', {
            taskId,
            subtaskId: null,
            executionId: info.executionId ?? `analysis-recovery-${taskId}`,
            generation: 1,
            metadata: { sessionId: info.sessionId, closeReason: info.closeReason ?? null, origin: 'analysis_recovery_reconciler' },
          }, {
            code: 'ANALYSIS_TERMINAL_FAILURE',
            message: String(info.error ?? 'Falha na recuperação da análise').slice(0, 500),
            actionResult: JSON.stringify({ sessionId: info.sessionId, closeReason: info.closeReason ?? null }),
          })
          skipLegacyBlocker = Boolean(result?.governed && result?.action?.success && result?.classification?.action?.isTerminal)
        } catch (error) {
          deps.logger?.warn('[Motor v3] falha ao rotear terminalidade de recuperação de análise pelo catálogo', {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      if (!skipLegacyBlocker) await deps.blocker.blockForAnalysisRecoveryFailure(taskId, info)
    },
  }
}
