/**
 * GovernedSetupRouter — emissão best-effort dos eventos de catálogo de setup
 * (auditoria "Catálogo de Eventos e Reações", 13/12/2026, correção D6).
 *
 * Os pontos de setup (`SetupGateRecovery`, `SetupBlockedVisibility`,
 * `SetupCompletionConsumer`) gravam alertas/visibilidade via
 * `insertDeduplicatedChatMessage` direto. Esta auditoria pede que a
 * consequência seja definível na tabela: eventos `setup_gate_recovered`,
 * `setup_blocked`, `setup_reconciled` (migration 0129) com reação `chat_notify`.
 *
 * Contrato (idêntico ao dos demais roteamentos governados da auditoria):
 * - SEMPRE best-effort: nunca lança, nunca altera o desfecho do ponto legado;
 * - o ponto legado (insertDeduplicatedChatMessage) continua sendo a autoridade
 *   do alerta — o roteador apenas REGISTRA a consequência no catálogo para que
 *   a política passe a ser ajustável em tabela quando as flags
 *   `governed_failure_setup_*` forem ligadas;
 * - flag desligada/ausente/ilegível = no-op silencioso (contrato
 *   `createGovernanceFlagResolver`).
 */

import type { Pool } from 'mysql2/promise'
import type { GovernedFailureHandler } from '../governance/GovernedFailureHandler.js'

export type SetupGovernedEvent = 'setup_gate_recovered' | 'setup_blocked' | 'setup_reconciled'

export interface SetupGovernedInput {
  /** Id externo da tarefa de setup (ex.: `setup-<slug>`) ou id numérico. */
  taskId: string
  databaseTaskId?: number | null
  /** Slug do projeto (metadata). */
  slug?: string | null
  /** Motivo/estado legível (vira `cause`/`message` do erro). */
  reason: string
  /** Metadados extras (sub-motivo, tentativa, horas de estagnação etc.). */
  metadata?: Record<string, unknown>
}

/**
 * Roteia um evento de setup pelo catálogo. Nunca lança.
 *
 * @param handler handler governado compartilhado (mesmo do start.ts); ausente = no-op.
 */
export async function routeSetupGovernedEvent(
  handler: GovernedFailureHandler | undefined,
  event: SetupGovernedEvent,
  input: SetupGovernedInput,
): Promise<void> {
  if (!handler) return
  try {
    await handler.handleFailure(
      event,
      {
        taskId: input.taskId,
        subtaskId: null,
        executionId: `setup-governed-${event}-${input.taskId}-${Date.now()}`,
        generation: 0,
        metadata: {
          point: event,
          source: 'setup-governed-router',
          databaseTaskId: input.databaseTaskId ?? null,
          slug: input.slug ?? null,
          cause: input.reason,
          ...(input.metadata ?? {}),
        },
      },
      { code: event, message: input.reason },
    )
  } catch (error) {
    // Observabilidade: falha do roteamento jamais propaga ao ponto legado.
    console.warn(
      `[GovernedSetupRouter] roteamento ${event} falhou (não bloqueante):`,
      error instanceof Error ? error.message : String(error),
    )
  }
}

/**
 * Fábrica usada pelos pontos de setup: devolve um roteador parcial vinculado ao
 * handler e ao pool (o pool não é usado diretamente — o handler governado já
 * resolve catálogo/executor; o parâmetro existe para simetria com os demais
 * pontos de injeção e para testes).
 */
export function createSetupGovernedRouter(
  handler: GovernedFailureHandler | undefined,
  _pool?: Pool,
): (event: SetupGovernedEvent, input: SetupGovernedInput) => Promise<void> {
  return (event, input) => routeSetupGovernedEvent(handler, event, input)
}
