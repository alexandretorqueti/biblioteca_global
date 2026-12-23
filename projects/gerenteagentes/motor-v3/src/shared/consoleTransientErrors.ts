/**
 * Detecção de erros transitórios de Console/Gateway — fonte única compartilhada
 * pelo analista (ConsoleAnalystRunner.waitForResult), pelo worker DEV
 * (primitiva wait_for_completion) e pela criação de sessão (primitiva
 * create_session).
 *
 * Incidente task-p2-1060 (análise): um `sessions.describe` 504 queimou a cadeia
 * inteira de modelos da tentativa. Incidente isas-mt-05/01/07 (bloqueios
 * 3466–3468, 2026-11-17): `Console HTTP 503: Gateway connection closed` durante
 * o polling do DEV esgotou as 3 tentativas do programador em três tarefas
 * simultâneas. Sobrecarga transitória do Console/Gateway não reflete estado
 * terminal da sessão e não deve consumir tentativa.
 */

/** Limite de erros transitórios consecutivos tolerados no polling do Console (~2 min a cada 5s). */
export const TRANSIENT_POLL_ERROR_LIMIT = 24

/**
 * Backoff padrão das re-tentativas internas de CRIAÇÃO de sessão
 * (primitiva `create_session`). Cada elemento é o delay ANTES da re-tentativa
 * correspondente; N delays = N+1 chamadas no total.
 *
 * Incidente task-p2-1281/2159 (bloqueio 5308, 2026-12-14): `Console HTTP 503:
 * {"code":"UNAVAILABLE","message":"Gateway connection closed"}` no
 * `consoleApi.createSession` queimou as 2 tentativas da subtarefa DEV e
 * promoveu modelo por falha de link console↔gateway — infra, não capacidade do
 * modelo. O polling já tolerava transitórios (incidente task-p2-1060 /
 * isas-mt-05); a criação não tinha nenhuma tolerância.
 *
 * Taxonomia consistente com `failureSignature.ts`: os padrões cobertos por
 * `isTransientConsoleError` (50[234], conexão fechada/recusada/reset, socket
 * hang up) são exatamente a classe `provider_unavailable` do
 * `PROVIDER_PATTERN` daquela fonte — falha de infraestrutura nunca deve
 * evoluir para promoção de modelo. A classificação é SEMPRE via
 * `isTransientConsoleError` (fonte única); é proibido duplicar regex.
 */
export const TRANSIENT_CREATE_RETRY_DELAYS_MS: readonly number[] = [15_000, 30_000, 60_000]

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

/** Erros de infraestrutura Console/Gateway que não refletem estado terminal da sessão. */
export function isTransientConsoleError(error: Error): boolean {
  return /Console HTTP 50[234]/i.test(error.message)
    || /Gateway request timed out/i.test(error.message)
    || /Gateway connection closed/i.test(error.message)
    || /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(error.message)
}

/**
 * Sessão NÃO existe no Console (describe → HTTP 404). Fonte única para os
 * consumidores de claim pós-deploy (claim-cremação determinística — tarefa
 * posdeploy-claim-lease-resiliencia-1, subtarefa 3): o `getSessionStatus` do
 * contrato AnalystConsole propaga como erro a falha do describe
 * (`ConsoleHttpApi.request` lança `Console HTTP <status>: …`), então o 404 é
 * detectado pelo status codificado na mensagem canônica.
 *
 * Regra conservadora: exige o prefixo literal `Console HTTP 404` (formato único
 * lançado por `ConsoleHttpApi.request`). Qualquer outro erro (transiente via
 * `isTransientConsoleError`, 5xx, parse, rede) retorna false — sem certeza
 * absoluta de que a sessão morreu, NUNCA se crema um claim: o fallback permanece
 * a janela longa de stale + lease de intenção.
 */
export function isSessionNotFoundError(error: unknown): boolean {
  let message = ''
  if (typeof (error as { message?: unknown })?.message === 'string') {
    message = String((error as { message: string }).message)
  } else if (error instanceof Error) {
    message = error.message
  }
  return /\bconsole http 404\b/i.test(message)
}
