/**
 * T9 (task-p2-1214, subtarefa 3) — ReviewEventEmitter: emissão gateada por flag
 * dos eventos de revisão do §6 de `docs/REVISAO-ANALISTA-SUBTAREFAS.md`, com
 * classificação/reação pelo modelo PROGRESSIVO do `EventClassifier`.
 *
 * Espelha o contrato de `src/features/feature-event-emitter.ts` (GF13), com uma
 * diferença deliberada:
 * - GF13 usa cascata ORDENADA (todas as reações ativas disparam juntas, 1→2→3,
 *   numa única emissão, porque preserva a semântica da GF12).
 * - O §6 da revisão usa cadeia **occurrence → action** (1ª ocorrência → ação A,
 *   2ª → ação B, fallback à última reação já existente). Essa é exatamente a
 *   semântica do `EventClassifier` (contador `motor_occurrences` com escopo
 *   `(event_id, task_id, subtask_id, generation)` — B13), por isso a
 *   classificação aqui delega a ele e cada emissão dispara UMA ação — a da
 *   ocorrência atual, não todas em sequência.
 *
 * Regras:
 * 1. **Gate de flag ANTES de qualquer query de catálogo.** Mapeamento §6
 *    congelado em `REVIEW_EVENT_FLAG_KEYS`. Flag desligada, ausente ou ilegível
 *    (contrato `createGovernanceFlagResolver`: erro = false) → no-op imediato
 *    `skipped: 'flag_desativada'`. Evento fora do mapeamento → no-op imediato
 *    (`evento_sem_flag_mapeada`), sem query alguma.
 * 2. **Classificação/reação progressiva pelo `EventClassifier`** (injetável em
 *    testes): occurrence 1→ação A, 2→ação B, sem reação para a occurrence →
 *    fallback à última reação existente. A ação classificada precisa pertencer ao
 *    próprio evento gateado (patterns do seed 0120 são `code` exact); divergência
 *    é no-op com eco, nunca execução de ação de outro evento.
 * 3. **Execução pelo `ActionExecutor`** com o `MotorContext` do chamador e o
 *    `payload` injetado em `metadata` — ponte para as primitivas resolverem por
 *    pick `params → metadata → contexto` (padrão GF13 item 4; as primitivas de
 *    `src/primitives/review.ts` implementam esse pick).
 * 4. **Nunca lança para o chamador** (padrão D2 fail-open): falha de pool,
 *    catálogo/classificação, execução ou interna vira resultado discriminado
 *    (`emitted` / `skipped` / `failed`) com eco estruturado
 *    `review_event_emitted` / `review_event_skipped` / `review_event_failed`.
 *
 * Nenhuma ação do §6 é terminal (D1): o emissor ainda reforça o invariante —
 * ação classificada com `isTerminal` não é executada por esta via (`acao_terminal`).
 * Nenhum call-site em produção aqui: wiring pertence a T7/T8.
 */

import type { Pool } from 'mysql2/promise'
import { drizzle } from 'drizzle-orm/mysql2'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import { CatalogLoader, type CatalogAction, type CatalogReaction } from '../catalog/CatalogLoader.js'
import { EventClassifier, type ClassificationResult, type ErrorInput } from '../classifier/EventClassifier.js'
import * as schema from '../db/schema.js'
import { ActionExecutor, type ActionResult } from '../executor/ActionExecutor.js'
import { createGovernanceFlagResolver } from '../governance/RolloutPolicy.js'
import type { MotorContext } from '../shared/context.js'

/** Mínimo estrutural aceito nos deps (Pool real, connection ou mock de teste). */
export interface ReviewEventQueryable {
  query: (sql: string, params?: readonly unknown[]) => Promise<unknown>
}

// ── Flags do §6 (constantes de nome; seed 0120 grava em motor_configuracoes) ──
export const MOTOR_REVIEW_ENABLED_FLAG = 'MOTOR_REVIEW_ENABLED'
export const MOTOR_REVIEW_REJECTION_ENABLED_FLAG = 'MOTOR_REVIEW_REJECTION_ENABLED'
export const MOTOR_REVIEW_SECOND_OPINION_ENABLED_FLAG = 'MOTOR_REVIEW_SECOND_OPINION_ENABLED'
export const MOTOR_REVIEW_OUTCOMES_ENABLED_FLAG = 'MOTOR_REVIEW_OUTCOMES_ENABLED'

/**
 * Mapeamento canônico evento → flag (§6, seed 0120 `params_json.flag`).
 * Congelado: evento fora desta tabela não tem gate definido e nunca é emitido.
 */
export const REVIEW_EVENT_FLAG_KEYS: Readonly<Record<string, string>> = Object.freeze({
  review_verdict_rejected: MOTOR_REVIEW_REJECTION_ENABLED_FLAG,
  review_low_confidence: MOTOR_REVIEW_SECOND_OPINION_ENABLED_FLAG,
  review_citation_mismatch: MOTOR_REVIEW_SECOND_OPINION_ENABLED_FLAG,
  review_divergent_opinions: MOTOR_REVIEW_ENABLED_FLAG,
  review_chain_exhausted: MOTOR_REVIEW_ENABLED_FLAG,
  review_outcome_regressed: MOTOR_REVIEW_OUTCOMES_ENABLED_FLAG,
})

export interface ReviewEventInput {
  /** Código canônico do evento §6 (`review_verdict_rejected`, ...). */
  eventCode: string
  /** `taskId` do MotorContext — 1º componente do escopo de occurrence (B13). */
  taskId?: string | null
  /** `subtarefas.id` (nulo em contexto de tarefa) — 2º componente do escopo. */
  subtaskId?: number | null
  /** Geração da execução — 3º componente do escopo (default 1). */
  generation?: number | null
  /** `error.code` apresentado ao classificador; default: o próprio eventCode. */
  code?: string
  /**
   * Metadados do evento (diagnóstico, sessões, citações, dois lados da
   * divergência, outcome...). Viram `metadata` do MotorContext; chaves canônicas
   * (`eventCode`, `source`) não são sobrescritas.
   */
  payload?: Record<string, unknown> | null
  /** Dependências injetáveis (testabilidade e wiring do start). */
  deps: ReviewEventDeps
}

export interface ReviewEventDeps {
  /** Conexão SQL (Pool mysql2 ou compatível). Ausente sem classifier+executor = no-op ilegível. */
  pool?: ReviewEventQueryable | null
  /** Resolver de flags (default: createGovernanceFlagResolver(pool) — erro = false). */
  flagResolver?: (key: string) => boolean | Promise<boolean>
  /** Classificador progressivo (default: EventClassifier novo sobre pool via drizzle). */
  classifier?: ReviewClassifierLike | null
  /** Executor de ações (default: ActionExecutor novo com primitivas registradas). */
  executor?: ReviewExecutorLike | null
  /** Logger dos ecos (default: console com JSON estruturado, padrão GF13). */
  logger?: ReviewEventLogger | null
}

/** Superfície do EventClassifier usada pelo emissor (permite fake em teste). */
export interface ReviewClassifierLike {
  classify(
    taskId: string,
    subtaskId: number | null,
    generation: number,
    error: ErrorInput,
    context?: MotorContext,
  ): Promise<ClassificationResult | null>
}

/** Superfície do ActionExecutor usada pelo emissor. */
export interface ReviewExecutorLike {
  execute(actionId: number, context: MotorContext): Promise<ActionResult>
}

export interface ReviewEventLogger {
  info?: (message: string, meta?: Record<string, unknown>) => unknown
  warn?: (message: string, meta?: Record<string, unknown>) => unknown
  error?: (message: string, meta?: Record<string, unknown>) => unknown
}

export type ReviewEventSkipReason =
  | 'evento_ausente'
  | 'evento_sem_flag_mapeada'
  | 'identificadores_invalidos'
  | 'flag_desativada'
  | 'nao_classificado'
  | 'classificacao_divergente'
  | 'reacao_inativa'
  | 'acao_inativa'
  | 'acao_terminal'

export type ReviewEventFailureStage =
  | 'pool_indisponivel'
  | 'catalogo'
  | 'classificacao'
  | 'execucao'
  | 'interno'

export type ReviewEventEmissionResult =
  | { emitted: false; skipped: ReviewEventSkipReason }
  | { emitted: false; failed: ReviewEventFailureStage; error: string }
  | {
      emitted: true
      eventCode: string
      flagKey: string
      occurrence: number
      reactionId: number
      actionId: number
      actionCode: string
      actionResult: ActionResult
    }

/**
 * Executor default construído LAZY (mesmo motivo da GF13): `primitives/index`
 * importa git, que depende de `node:child_process` em tempo de carga. Carrega
 * somente quando não há executor injetado; falha vira eco `review_event_failed`
 * como qualquer outro defeito de dependência.
 */
async function createDefaultExecutor(
  db: MySql2Database<typeof schema>,
  loader: CatalogLoader,
): Promise<ReviewExecutorLike> {
  const { registerAllPrimitives } = await import('../primitives/index.js')
  const executor = new ActionExecutor(db, loader)
  registerAllPrimitives(executor)
  return executor
}

/** Contexto de execução das primitivas (MotorContext + ponte de metadata). */
interface ReviewExecutionContext extends MotorContext {
  pool?: ReviewEventQueryable | null
  logger?: ReviewEventLogger | null
  eventCode?: string
  metadata: Record<string, unknown>
}

function buildExecutionContext(
  input: ReviewEventInput,
  deps: ReviewEventDeps,
  eventCode: string,
  taskId: string,
  subtaskId: number | null,
  generation: number,
): ReviewExecutionContext {
  const payload = input.payload && typeof input.payload === 'object' ? input.payload : {}
  const code = typeof input.code === 'string' && input.code.trim() ? input.code.trim() : eventCode
  const diagnostico = String(payload.diagnostico ?? payload.reason ?? payload.message ?? '').trim()
  const metadata: Record<string, unknown> = {
    // payload primeiro: chaves canônicas nunca são sobrescritas (padrão GF13).
    ...payload,
    eventCode,
    source: 't9-review-event-emitter',
    taskId,
    subtaskId,
    generation,
  }
  return {
    taskId,
    subtaskId,
    executionId: `review-event:${eventCode}:${taskId}:${subtaskId ?? '-'}`,
    generation,
    eventCode,
    errorCode: code,
    errorMessage: diagnostico || undefined,
    pool: deps.pool ?? null,
    logger: deps.logger ?? null,
    metadata,
  }
}

/** Eco estruturado (nunca lança — logger quebrado não derruba o emissor). */
function echo(deps: ReviewEventDeps, level: 'info' | 'warn' | 'error', event: string, payload: Record<string, unknown>): void {
  const record = { event, ...payload }
  try {
    const line = JSON.stringify(record)
    if (deps.logger) {
      const fn = level === 'error' ? deps.logger.error : level === 'warn' ? deps.logger.warn : deps.logger.info
      if (fn) { fn.call(deps.logger, event, record); return }
    }
    if (level === 'error') console.error(line)
    else if (level === 'warn') console.warn(line)
    else console.log(line)
  } catch {
    // eco é observabilidade; falha nele jamais propaga (invariante do módulo).
  }
}

/**
 * Executa o pipeline §6 para um evento: gate de flag → classificação progressiva
 * (occurrence atual → reação → ação) → execução da ação. Uma emissão dispara
 * apenas a ação da ocorrência corrente (cadeia 1→A, 2→B, fallback à última fica
 * no EventClassifier). Nunca lança: todo desfecho é retornado e ecoado.
 */
export async function emitReviewEvent(input: ReviewEventInput): Promise<ReviewEventEmissionResult> {
  const deps: ReviewEventDeps = input?.deps ?? {}
  const eventCode = typeof input?.eventCode === 'string' ? input.eventCode.trim() : ''
  const taskId = typeof input?.taskId === 'string' ? input.taskId.trim() : ''
  const subtaskId = input?.subtaskId === undefined || input?.subtaskId === null ? null : Number(input.subtaskId)
  const generation = input?.generation === undefined || input?.generation === null ? 1 : Number(input.generation)
  const echoBase = (): Record<string, unknown> => ({
    eventCode: eventCode || null,
    taskId: taskId || null,
    subtaskId: Number.isSafeInteger(subtaskId) || subtaskId === null ? subtaskId : null,
    generation: Number.isSafeInteger(generation) && generation > 0 ? generation : null,
  })

  try {
    // (1) validações de entrada baratas — antes de qualquer I/O.
    if (!eventCode) {
      echo(deps, 'warn', 'review_event_skipped', { ...echoBase(), reason: 'evento_ausente' })
      return { emitted: false, skipped: 'evento_ausente' }
    }

    // (2) mapeamento de flag por evento (§6). Sem flag mapeada não há gate
    // definido — no-op imediato, zero query de catálogo e zero ação.
    const flagKey = REVIEW_EVENT_FLAG_KEYS[eventCode]
    if (!flagKey) {
      echo(deps, 'info', 'review_event_skipped', { ...echoBase(), reason: 'evento_sem_flag_mapeada' })
      return { emitted: false, skipped: 'evento_sem_flag_mapeada' }
    }

    // Escopo de occurrence (B13) precisa ser válido antes de qualquer I/O:
    // taskId string não vazio, subtaskId nulo ou inteiro, generation inteira > 0.
    if (!taskId || !(Number.isSafeInteger(subtaskId) || subtaskId === null) || !Number.isSafeInteger(generation) || generation <= 0) {
      echo(deps, 'warn', 'review_event_skipped', { ...echoBase(), reason: 'identificadores_invalidos' })
      return { emitted: false, skipped: 'identificadores_invalidos' }
    }

    // (3) GATE ANTES DE QUALQUER QUERY de catálogo/classificação. Contrato
    // createGovernanceFlagResolver: ausente/ilegível = false = no-op.
    let flagResolver = deps.flagResolver
      ?? (deps.pool ? createGovernanceFlagResolver(deps.pool as unknown as Pool) : null)
    if (!flagResolver) {
      // Sem pool e sem resolver a flag é ilegível → desligada por contrato.
      flagResolver = async () => false
    }
    let enabled = false
    try {
      enabled = Boolean(await flagResolver(flagKey))
    } catch {
      enabled = false
    }
    if (!enabled) {
      echo(deps, 'info', 'review_event_skipped', { ...echoBase(), reason: 'flag_desativada', flag: flagKey })
      return { emitted: false, skipped: 'flag_desativada' }
    }

    // (4) deps de catálogo/execução (injetáveis; defaults constroem-se do pool).
    if (!deps.pool && (!deps.classifier || !deps.executor)) {
      const error = 'emitReviewEvent: nem pool nem par classifier+executor foram injetados'
      echo(deps, 'error', 'review_event_failed', { ...echoBase(), stage: 'pool_indisponivel', error })
      return { emitted: false, failed: 'pool_indisponivel', error }
    }
    let classifier: ReviewClassifierLike
    let executor: ReviewExecutorLike
    try {
      if (deps.classifier && deps.executor) {
        classifier = deps.classifier
        executor = deps.executor
      } else {
        const db = drizzle(deps.pool as unknown as Pool, { schema, mode: 'default' })
        const loader = new CatalogLoader(db)
        classifier = deps.classifier ?? new EventClassifier(db, loader)
        // O executor default recebe o MESMO loader (padrão GF14: caminho
        // pool-only quebraria `getActionById` com loader nulo).
        executor = deps.executor ?? await createDefaultExecutor(db, loader)
      }
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause)
      echo(deps, 'error', 'review_event_failed', { ...echoBase(), stage: 'pool_indisponivel', error })
      return { emitted: false, failed: 'pool_indisponivel', error }
    }

    const context = buildExecutionContext(input, deps, eventCode, taskId, subtaskId, generation)
    const errorInput: ErrorInput = {
      code: context.errorCode,
      message: typeof input?.payload?.message === 'string' ? input.payload.message : context.errorMessage,
    }

    // (5) classificação progressiva (§6: occurrence 1→A, 2→B, fallback à última
    // reação — resolvida dentro do EventClassifier sobre motor_occurrences).
    let classification: ClassificationResult | null
    try {
      classification = await classifier.classify(taskId, subtaskId, generation, errorInput, context)
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause)
      echo(deps, 'error', 'review_event_failed', { ...echoBase(), stage: 'classificacao', error })
      return { emitted: false, failed: 'classificacao', error }
    }
    if (!classification) {
      echo(deps, 'info', 'review_event_skipped', { ...echoBase(), reason: 'nao_classificado', flag: flagKey })
      return { emitted: false, skipped: 'nao_classificado' }
    }
    // O gate é do evento declarado; classificar outro evento (prioridade maior
    // com pattern coincidente) nunca executa ação de fora do §6 gateado.
    if (classification.event?.code !== eventCode) {
      echo(deps, 'warn', 'review_event_skipped', {
        ...echoBase(),
        reason: 'classificacao_divergente',
        classifiedEventCode: classification.event?.code ?? null,
        occurrence: classification.occurrence,
      })
      return { emitted: false, skipped: 'classificacao_divergente' }
    }
    const reaction: CatalogReaction = classification.reaction
    const action: CatalogAction | undefined = classification.action
    if (!reaction || !action) {
      echo(deps, 'warn', 'review_event_skipped', { ...echoBase(), reason: 'nao_classificado', occurrence: classification.occurrence })
      return { emitted: false, skipped: 'nao_classificado' }
    }
    if (reaction.active === false) {
      echo(deps, 'info', 'review_event_skipped', { ...echoBase(), reason: 'reacao_inativa', occurrence: classification.occurrence, reactionId: reaction.id })
      return { emitted: false, skipped: 'reacao_inativa' }
    }
    if (action.active === false) {
      echo(deps, 'info', 'review_event_skipped', { ...echoBase(), reason: 'acao_inativa', occurrence: classification.occurrence, actionId: action.id, actionCode: action.code })
      return { emitted: false, skipped: 'acao_inativa' }
    }
    if (action.isTerminal === true) {
      // D1: bloqueio pertence exclusivamente a `worker_exhausted`. Nenhuma ação
      // do §6 é terminal; se o catálogo disser o contrário, recusa-se aqui.
      echo(deps, 'error', 'review_event_skipped', { ...echoBase(), reason: 'acao_terminal', occurrence: classification.occurrence, actionId: action.id, actionCode: action.code })
      return { emitted: false, skipped: 'acao_terminal' }
    }

    // (6) ponte GF13 item 4: identidade classificada entra no metadata para as
    // primitivas resolverem por pick(params → metadata → contexto).
    context.metadata.occurrence = classification.occurrence
    context.metadata.reactionId = reaction.id
    context.metadata.actionId = action.id
    context.metadata.actionCode = action.code

    try {
      const actionResult = await executor.execute(action.id, context)
      if (actionResult.success) {
        echo(deps, 'info', 'review_event_emitted', {
          ...echoBase(),
          flag: flagKey,
          occurrence: classification.occurrence,
          reactionId: reaction.id,
          actionId: action.id,
          actionCode: actionResult.actionCode,
          primitivesExecuted: actionResult.primitivesExecuted,
        })
        return {
          emitted: true,
          eventCode,
          flagKey,
          occurrence: classification.occurrence,
          reactionId: reaction.id,
          actionId: action.id,
          actionCode: actionResult.actionCode,
          actionResult,
        }
      }
      const error = actionResult.error ?? `acao ${actionResult.actionCode} falhou`
      echo(deps, 'error', 'review_event_failed', {
        ...echoBase(),
        stage: 'execucao',
        flag: flagKey,
        occurrence: classification.occurrence,
        reactionId: reaction.id,
        actionId: action.id,
        actionCode: actionResult.actionCode,
        compensated: actionResult.compensated,
        error,
      })
      return { emitted: false, failed: 'execucao', error }
    } catch (cause) {
      // O executor não deveria lançar (ActionExecutor captura), mas a barreira
      // do emissor é a última linha: falha vira eco, nunca propaga.
      const error = cause instanceof Error ? cause.message : String(cause)
      echo(deps, 'error', 'review_event_failed', {
        ...echoBase(),
        stage: 'execucao',
        flag: flagKey,
        occurrence: classification.occurrence,
        actionId: action.id,
        actionCode: action.code,
        error,
      })
      return { emitted: false, failed: 'execucao', error }
    }
  } catch (fatal) {
    // Barreira final: nada — nunca — propaga ao chamador (padrão D2 fail-open).
    const error = fatal instanceof Error ? fatal.message : String(fatal)
    echo(deps, 'error', 'review_event_failed', { ...echoBase(), stage: 'interno', error })
    return { emitted: false, failed: 'interno', error }
  }
}
