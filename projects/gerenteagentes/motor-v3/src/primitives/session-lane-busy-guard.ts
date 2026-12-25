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
