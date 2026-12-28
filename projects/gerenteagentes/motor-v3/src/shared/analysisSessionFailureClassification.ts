/**
 * Classificação de falhas de sessão de análise (código `ANALYSIS_SESSION_FAILED`).
 *
 * Contexto (tarefa task-p2-1387, incidente de 28/12/2026): duas análises em
 * paralelo resolveram o mesmo contrato no mesmo milissegundo e disputaram o
 * mesmo arquivo temporário; a segunda recebeu
 * `ENOENT: no such file or directory, rename '...json.tmp-<pid>-<ms>' -> '...json'`
 * e o classificador por regex solta (`/timeout|429|rate|gateway|network|console|session/i`)
 * gravou `permanent`, encerrando a cadeia de recovery e bloqueando a tarefa.
 *
 * Função pura (sem imports de pool/fs/processo) — classificada por código de
 * erro de filesystem ou por assinatura textual (legado mantido como fallback).
 */

export type AnalysisSessionFailureClassification = 'transient' | 'permanent'

/** Códigos de erro de filesystem concorrente/transitório. */
const TRANSIENT_ERROR_CODES = new Set(['ENOENT', 'EEXIST', 'EBUSY', 'EPERM', 'EXDEV'])

/** Assinatura textual dos mesmos códigos (quando só a mensagem está disponível). */
const TRANSIENT_MESSAGE_CODES = /\b(?:ENOENT|EEXIST|EBUSY|EPERM|EXDEV)\b/

/** Fallback legado: termos historicamente tratados como transitórios. */
const TRANSIENT_LEGACY_MESSAGE = /timeout|429|rate|gateway|network|console|session/i

/**
 * Classifica uma falha de sessão de análise.
 *
 * 1. Código de erro de filesystem concorrente (`code`) → `transient`.
 * 2. Assinatura textual do mesmo código na mensagem (ex.: `ENOENT: ... rename`) → `transient`.
 * 3. Termos legados de transitório na mensagem → `transient`.
 * 4. Caso contrário → `permanent`.
 */
export function classifyAnalysisSessionFailure(
  message: string,
  error?: unknown,
): AnalysisSessionFailureClassification {
  const rawCode = typeof error === 'object' && error !== null
    ? (error as { code?: unknown }).code
    : undefined
  const code = typeof rawCode === 'string' ? rawCode.toUpperCase() : ''
  if (code && TRANSIENT_ERROR_CODES.has(code)) return 'transient'

  const text = message ?? ''
  if (TRANSIENT_MESSAGE_CODES.test(text)) return 'transient'
  if (TRANSIENT_LEGACY_MESSAGE.test(text)) return 'transient'

  return 'permanent'
}
