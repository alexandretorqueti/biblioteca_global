import { buildNoChangesInstruction } from './noChangesInstruction.js'

/**
 * Orçamento de tentativas de revisão (tarefa task-p2-1236).
 *
 * Política: reprovação de revisão deixou de consumir as tentativas de correção
 * do DEV (D1 original de docs/REVISAO-ANALISTA-SUBTAREFAS.md linha 23). Cada
 * rodada de reprovação é registrada em `motor_subtask_review_attempts`
 * (migration 0123_review_attempts_budget.sql) e, esgotado o teto dedicado
 * (`reviewMaxAttempts`, env MOTOR_REVIEW_MAX_ATTEMPTS), a subtarefa termina com
 * um ÚNICO bloqueio durável cujo motivo é a constante abaixo — distinto do
 * bloqueio genérico de tentativas do worker e nunca um loop silencioso.
 *
 * Espelha o padrão canônico de motivo durável único exportado
 * (`PROVIDER_CONFIG_UNRESOLVED_BLOCK_REASON` em src/execution/ProviderConfigBlock.ts):
 * quem cria o bloqueio e quem o consome (chat/alerta/retomada) compartilham a
 * mesma constante, nunca literal duplicado.
 */

/** `block_reason` canônico do bloqueio durável por esgotamento do orçamento de revisão. */
export const REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON = 'review_attempts_exhausted'

/** Tipo literal do motivo (subtarefas 2 e 3 reutilizam esta definição única). */
export type ReviewAttemptsExhaustedBlockReason = typeof REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON

/** Valores lógicos de `motor_subtask_review_attempts.outcome` (varchar(20), sem ENUM). */
export type ReviewAttemptOutcome = 'approved' | 'rejected' | 'unavailable'

/**
 * Linhas canônicas do re-brief corretivo enviado ao DEV após reprovação de
 * revisão. Ensina explicitamente o que se espera — evidência, justificativa e
 * os marcadores de conclusão — reaproveitando a fórmula canônica de
 * `buildNoChangesInstruction()` (lição do incidente 1718: o gate não pode
 * exigir protocolo que nunca foi ensinado ao modelo).
 *
 * `rejection.summary` / `rejection.guidance` trazem o veredito pendente do
 * revisor quando disponíveis (colunas `summary`/`guidance` de
 * `motor_subtask_reviews`); ausentes, o bloco mínimo ainda orienta correção +
 * justificativa.
 */
export function buildReviewRebriefLines(
  rejection: { summary?: string | null; guidance?: string | null } = {},
): string[] {
  const lines: string[] = [
    'A revisão da sua entrega anterior foi REPROVADA. Esta é uma correção dentro do orçamento de rodadas de revisão: corrija exatamente os pontos do veredito abaixo e justifique as decisões que mantiver.',
  ]
  if (rejection.summary) lines.push(`Veredito da revisão — resumo: ${rejection.summary}`)
  if (rejection.guidance) lines.push(`Orientação do revisor: ${rejection.guidance}`)
  lines.push(
    'Entregue com evidência por extenso (comandos executados e respectivos resultados) e justificativa para cada critério atendido; não fabrique diff para parecer que houve trabalho.',
    ...buildNoChangesInstruction(),
  )
  return lines
}
