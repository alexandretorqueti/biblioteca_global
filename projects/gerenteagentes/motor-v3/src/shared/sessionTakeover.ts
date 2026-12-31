// Subtarefa 2 da tarefa task-p2-1441 ( Fantasmas C — Desvio 5c, 2026-12-30):
// assinatura única de "parede auto-infligida por lane ocupada / takeover do
// Console" em `shared`, sem acoplamento a runner algum.
//
// Contexto: a checagem existia só em `WorkerLauncher.isLaneBusySelfInflictedError`
// (tarefa baseline-fix-sessao-por-execucao-1, bloqueio 5373) e, em paralelo, o
// `ConsoleAnalystRunner` manteve `SESSION_TAKEOVER_PATTERN` próprio (marcas de
// takeover sem as de laneBusy). Duas portas cobrando a mesma semântica = drift
// garantido. Este módulo passa a ser a fonte única: o WorkerLauncher consome
// `isSessionTakeoverError` (comportamento preservado) e o ConsoleAnalystRunner
// (subtarefa 3) passa a ter à disposição o mesmo predicate antes de promover
// modelo pela cadeia.
//
// Semântica (inalterada): casa SOMENTE (a) o erro de takeover do Console quando
// a injeção ocorreu em run ativo (`EmbeddedAttemptSessionTakeoverError`, exposto
// pelo describe dentro de "Run falhou: ...", incluindo a marca canônica
// complementar "session file changed while embedded prompt lock was released" —
// mesma assinatura de `ConsoleAnalystRunner.ts` L140 e `start.ts` L98), e (b) as
// marcas canônicas do guard de laneBusy (`LANE_BUSY_DEFERRED_MARKER` /
// `DEFERRED_LANE_BUSY_ERROR` — o envio foi adiado pela primitiva). Nessas
// condições o modelo NÃO é culpado: não é falha de capacidade/provider, não
// gera cooldown e não promove a cadeia.

import {
  DEFERRED_LANE_BUSY_ERROR,
  LANE_BUSY_DEFERRED_MARKER,
} from '../primitives/session-lane-busy-guard.js'

/** Escapa literais para alternância dentro de `new RegExp` (ex.: `[` em
 * `LANE_BUSY_DEFERRED_MARKER` não pode virar classe de caracteres). */
function escapeRegExpLiteral(source: string): string {
  return source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Padrão canônico da parede auto-infligida: takeover do Console + marcas
 * canônicas de adiamento por lane ocupada. Case-insensitive por pedido
 * explícito da marca de erro do Console (comportamento histórico do
 * WorkerLauncher); as marcas de laneBusy vivem em textos gerados pelo próprio
 * motor, portanto o superconjunto case-insensitive não casa erros alheios.
 */
export const TAKEOVER_PATTERN: RegExp = new RegExp(
  [
    'EmbeddedAttemptSessionTakeoverError',
    'session file changed while embedded prompt lock was released',
    escapeRegExpLiteral(LANE_BUSY_DEFERRED_MARKER),
    escapeRegExpLiteral(DEFERRED_LANE_BUSY_ERROR),
  ].join('|'),
  'i',
)

/**
 * true quando o erro (ou string) carrega a assinatura de takeover/laneBusy —
 * parede auto-infligida, veredito de espera, NUNCA falha de capacidade do
 * modelo. Equivalente funcional de `WorkerLauncher.isLaneBusySelfInflictedError`
 * (baseline_fix) e predicate pronto para o caminho de análise (subtarefa 3).
 */
export function isSessionTakeoverError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? '')
  if (!text) return false
  return TAKEOVER_PATTERN.test(text)
}
