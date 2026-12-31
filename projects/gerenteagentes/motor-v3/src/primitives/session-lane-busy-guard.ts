/** Marca canônica do adiamento por lane ocupada (tarefa baseline-fix-sessao-
 * por-execucao-1, subtarefa 2). Consumidores distinguem "parede auto-infligida,
 * reavaliar level-triggered" de falha real de capacidade pela marca exata. */
export const DEFERRED_LANE_BUSY_ERROR = 'Briefing/mensagem adiados: sessão com run ativo (laneBusy); reavaliar level-triggered'

/** Sufixo estruturado anexado ao erro quando o envio é adiado pelo guard de lane. */
export const LANE_BUSY_DEFERRED_MARKER = '[LANE_BUSY_DEFERRED]'

/** true somente para um sinal POSITIVO de lane ocupada; ausência/falha não adia. */
export function isLaneBusySignal(status: unknown): boolean {
  return Boolean(status && typeof status === 'object' && (status as { laneBusy?: unknown }).laneBusy === true)
}

/** true se a mensagem de erro carrega a marca canônica do adiamento por lane. */
export function isDeferredByLaneError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message.includes(LANE_BUSY_DEFERRED_MARKER) || message.includes(DEFERRED_LANE_BUSY_ERROR)
}

/** Resultado da sonda de vivacidade pré-troca de modelo (frente B). */
export interface PreviousSessionProbeResult {
  /** true ⇒ seguir fluxo histórico; false ⇒ NUNCA abrir sessão concorrente. */
  canProceed: boolean
  /** 'lane_busy': run ativo na sessão anterior; 'unqueryable': status não consultável. */
  reason?: 'lane_busy' | 'unqueryable'
}

/** Porta mínima do console para a sonda (compatível com WorkerConsoleAdapter e fakes). */
export interface SessionLivenessPort {
  getSessionStatus(sessionId: string): Promise<unknown>
}

/**
 * Sonda NÃO-INVASIVA da vivacidade da sessão anterior antes de abrir uma NOVA
 * em outro modelo (tarefa task-p2-1440, subtarefa 1 — Desvio 4 "Fantasmas B",
 * frente B). Contrato com o WorkerLauncher:
 * - `laneBusy === true` ⇒ NUNCA abrir sessão concorrente sobre a mesma execução;
 *   handoff ao reconciliador (`releaseLocalOwnership`) OU abort preventivo aguardado.
 * - terminal/idle (sem laneBusy) ⇒ fluxo histórico intacto (sessionId=undefined,
 *   createSession normal).
 * - status não consultável (erro/ausência getSessionStatus) ⇒ fail-open coerente
 *   com a convenção existente em WorkerConsoleAdapter.isLaneBusy/sendMessage
 *   (indisponibilidade não prova laneBusy; registra warn e segue histórico).
 *
 * Retorno:
 * - `{ canProceed: false }`: lane ocupada → chamador deve fazer handoff ou abort;
 * - `{ canProceed: true }`: qualquer outro caso → seguir fluxo histórico.
 */
export async function probePreviousSessionBeforeNew(
  port: unknown,
  sessionId: string | undefined,
): Promise<PreviousSessionProbeResult> {
  // Sem session ID prévia = primeira tentativa, nunca há "sessão anterior".
  if (!sessionId || typeof sessionId !== 'string') return { canProceed: true }
  // Porta indisponível? Fail-open sem criar parede nova.
  if (!port || typeof port !== 'object' || typeof (port as SessionLivenessPort).getSessionStatus !== 'function') {
    return { canProceed: true, reason: 'unqueryable' }
  }

  try {
    const status = await (port as SessionLivenessPort).getSessionStatus(sessionId)
    if (isLaneBusySignal(status)) {
      return { canProceed: false, reason: 'lane_busy' }
    }
    // Qualquer outra resposta (terminal/idle/complete) segue histórico.
    return { canProceed: true }
  } catch {
    // Erro ao consultar NÃO é prova de laneBusy — fail-open + warn no chamador.
    return { canProceed: true, reason: 'unqueryable' }
  }
}
