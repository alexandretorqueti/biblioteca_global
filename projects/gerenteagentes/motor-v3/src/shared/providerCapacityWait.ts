import type { PoolConnection } from 'mysql2/promise'

/** Decisão de capacidade consumida pelo re-check do fallback ANALYST. */
export interface AnalystProviderCapacityDecisionLike {
  available: boolean
  limitValue?: number | null
}

/** Executa a decisão transacional com a conexão JÁ ABERTA pelo chamador.
 * `plan_review` (task-p2-1398 subtarefa 1): fase própria do revisor de plano — o gate
 * aceita para qualquer consumidor da cadeia; contagem idêntica à fase `'review'`. */
export type ProviderCapacityDecideFn = (
  connection: PoolConnection,
  provider: string | null,
  phase: 'analysis' | 'development' | 'monitor' | 'review' | 'plan_review',
) => Promise<AnalystProviderCapacityDecisionLike>

// Lazy import evita ciclo na árvore de módulos compartilhados e mantém o teste
// unitário focado no contrato (sem MySQL). Em runtime o módulo já está carregado.
const defaultDecide: ProviderCapacityDecideFn = async (connection, provider, phase) => {
  const { providerCapacityDecision } = await import('../execution/ProviderCapacity.js')
  return providerCapacityDecision(connection, provider, phase)
}

export interface AnalystFallbackCandidatePair {
  model?: string | null
  /** Coluna dedicada `provider` quando conhecida; senão deriva do prefixo org/model. */
  provider?: string | null
}

function providerFromModelLocal(model: string): string | null {
  const value = model.trim()
  const slash = value.indexOf('/')
  return slash > 0 ? value.slice(0, slash) : null
}

/** true quando o candidato tem provider derivável que difere do reservado. */
export function isCrossProviderFallback(
  candidate: AnalystFallbackCandidatePair,
  reservedProvider: string | null | undefined,
): boolean {
  const column = analystFallbackEffectiveProvider(candidate)
  const reserved = String(reservedProvider ?? '').trim() || null
  if (!column || !reserved) return false // sem cota em disputa → não há o que re-verificar aqui
  return column !== reserved
}

/** Provider efetivo de um candidato (mesma precedência de derivePairProvider). */
export function analystFallbackEffectiveProvider(candidate: AnalystFallbackCandidatePair): string | null {
  return String(candidate.provider ?? '').trim() || providerFromModelLocal(String(candidate.model ?? '')) || null
}

/**
 * task-p2-1381 subtarefa 1 — "Limites por provider": erro de CAPACIDADE
 * (não falha do trabalho) que o runner propaga quando um candidato de fallback
 * cruza para outro provider sem cota e a cadeia se esgota. O TaskCoordinator
 * trata esta instância como requeue durável ('capacity_waiting' canônico), com
 * motivo persistido no chat da tarefa; nunca bloqueia nem consome tentativa.
 */
export class AnalystProviderCapacityHeldError extends Error {
  readonly detail: Record<string, unknown>
  constructor(message: string, detail: Record<string, unknown>) {
    super(message)
    this.name = 'AnalystProviderCapacityHeldError'
    this.detail = detail
  }
}

export interface RecheckAnalystFallbackCapacityOptions {
  /** Injetável nos testes unitários; default é o gate transacional real. */
  decide?: ProviderCapacityDecideFn
}

/** Resultado do re-check antes de criar sessão no candidato. */
export type RecheckResult = 'available' | 'saturated' | 'no_capacity_row'

/**
 * Re-check de capacidade ANTES do fallback que cruza provider na análise
 * (task-p2-1381, subtarefa 1 — "Limites por provider"). O runner cai na cascata
 * modelo-a-modelo SEM re-verificar nada quando falha num candidato: se o próximo
 * é de OUTRO provider já saturado, a sessão abre mesmo assim — "contagem por uma
 * porta, uso por outra" (mesma classe dos incidentes 08/12 e do merge 539b4e1b).
 * Evidência viva da tarefa task-p2-1379: reserva em llama-cpu-qwen4 com sessões
 * criadas em qwen4-35b-a3b-cpu e depois fallback para alibaba/qwen3.8-flash sem
 * qualquer novo check (analyst_task_sessions + logs biblioteca-blue-api-1;
 * motor_provider_limits limite=1 para todos os providers).
 * Este helper espelha EXATAMENTE o padrão transacional do gate: conexão própria
 * em transação → SELECT ... FOR UPDATE em motor_provider_limits + contagens via
 * `providerCapacityDecision`. Um único candidato é avaliado por vez; não há mais
 * cadeias a percorrer aqui (a ordem vem do resolvedor da cadeia ANALYST). Erros de infra sobem:
 * a taxonomia os classifica 'infra' e o QueueConsumer repete sem consumir tentativa.
 */
export async function recheckAnalystFallbackCapacity(
  connection: PoolConnection,
  candidate: AnalystFallbackCandidatePair,
  options?: RecheckAnalystFallbackCapacityOptions,
): Promise<RecheckResult> {
  const provider = analystFallbackEffectiveProvider(candidate)
  if (!provider) return 'no_capacity_row' // sem cota derivável → segue fluxo legado idêntico ao claim histórico

  const decide = options?.decide ?? defaultDecide
  const decision = await decide(connection, provider, 'analysis')

  if (!decision.available) return 'saturated'

  // Sem linha de limite ou decisão disponível mas com limitValue ausente = comportamento legado preservado.
  if (decision.limitValue == null && !('limitScope' in decision)) return 'available'

  return 'available'
}
