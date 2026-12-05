/**
 * GF13 (task-p2-1172, subtarefa 3) — FeatureEventEmitter: emissão governada por
 * flag dos eventos do catálogo §8.3 com execução ORDENADA das reações.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §8.3 e §9 (GF13). Seed do catálogo: migration 0117; primitivas do envelope:
 * `src/primitives/feature.ts` (subtarefa 2).
 *
 * Contrato de entrada: `emitFeatureEvent({ eventCode, funcionalidadeId, batchId?,
 * contexto de tarefas/diagnóstico, deps: { pool, flagResolver?, loader?, executor? } })`.
 *
 * Regras (decididas pela análise, confirmadas pelo aceite):
 * 1. **Gate de flag ANTES de qualquer query de catálogo/ações.** Mapeamento §8.3:
 *    `feature_sync_conflict`/`feature_deploy_failed_code` →
 *    `MOTOR_FEATURES_AUTOFIX_ENABLED`; `feature_deploy_failed_infra`/
 *    `feature_fix_exhausted` → `MOTOR_FEATURES_ENABLED`. Flag desligada, ausente
 *    ou ilegível (contrato `createGovernanceFlagResolver`, que trata erro como
 *    false) → no-op imediato `skipped: 'flag_desativada'`. Evento fora do
 *    mapeamento → no-op imediato (`evento_sem_flag_mapeada`), sem query alguma.
 * 2. **Modelo ordenado, NÃO o modelo progressivo de occurrence do
 *    `EventClassifier`** — numa única emissão todas as reações ativas do evento
 *    disparam juntas, na ordem `occurrence` 1→2→3. É isso que preserva a
 *    semântica entregue da GF12 (reações por chamada direta disparavam em
 *    cascata no mesmo commit). `condition` e `version` das reações são
 *    respeitados: reação inativa, condição falsa ou sem ação válida é pulada com
 *    eco estruturado, sem quebrar a ordem das demais.
 * 3. **Nunca lança para o chamador** (padrão dos hooks GF8/GF9/GF12): falha de
 *    catálogo, SQL ou execução vira eco estruturado
 *    `feature_event_emitted`/`feature_event_skipped`/`feature_event_failed` e
 *    resultado discriminado. Os pontos preparados (GF8/GF12) podem chamar sem
 *    try/catch adicional.
 * 4. O contexto do evento vira `metadata` do `MotorContext`; as primitivas do
 *    envelope (§8.3) resolvem `funcionalidadeId`/`batchId`/diagnóstico/alvos de
 *    chat por `pick(params → metadata → contexto)`, então a injeção aqui é a
 *    única ponte entre o chamador e as reações do catálogo.
 *
 * Nenhum comando git, nenhuma decisão de negócio nova: este módulo apenas
 * roteia evento → flag → catálogo → ações na ordem (fronteira GF12×GF13, §8.2).
 */

import type { Pool } from 'mysql2/promise'
import { drizzle } from 'drizzle-orm/mysql2'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import { CatalogLoader, type CatalogAction, type CatalogEvent, type CatalogReaction } from '../catalog/CatalogLoader.js'
import { markerAlertaFalhaDeployBloco } from '../deploy/block-failure.js'
import * as schema from '../db/schema.js'
import { ActionExecutor, type ActionResult } from '../executor/ActionExecutor.js'
import { createGovernanceFlagResolver } from '../governance/RolloutPolicy.js'
import { RuleEvaluator, type RuleContext } from '../governance/RuleEvaluator.js'
import type { MotorContext } from '../shared/context.js'
import { featureSyncConflictMarker } from './feature-sync-alert.js'
import { MOTOR_FEATURES_AUTOFIX_ENABLED_FLAG, MOTOR_FEATURES_ENABLED_FLAG } from './feature-provision.js'

/** Mínimo estrutural aceito nos deps (Pool real, connection ou mock de teste). */
export interface FeatureEventQueryable {
  query: (sql: string, params?: readonly unknown[]) => Promise<unknown>
}

/**
 * Executor default construído LAZY: `primitives/index` importa as primitivas
 * de git, que dependem de `node:child_process` em tempo de carga
 * (`promisify(exec)`). Importar esse grafo estaticamente (a) incha todo
 * módulo que apenas importa o emissor (DeployConsumer/DeployRepository) e
 * (b) quebra testes que mockam `node:child_process` parcialmente. O carregamento
 * ocorre somente quando não há executor injetado — único momento em que as
 * primitivas reais são de fato usadas — e falha vira eco `feature_event_failed`
 * como qualquer outro defeito de dependência.
 */
async function createDefaultExecutor(
  db: ConstructorParameters<typeof ActionExecutor>[0],
  loader: CatalogLoader | null,
): Promise<FeatureEventExecutorLike> {
  const { registerAllPrimitives } = await import('../primitives/index.js')
  const executor = new ActionExecutor(db, loader as never)
  registerAllPrimitives(executor)
  return executor
}

/** Superfície do CatalogLoader usada pelo emitter (permite fake em teste). */
export interface FeatureEventLoaderLike {
  load(): Promise<unknown>
  getEventByCode(code: string): Promise<CatalogEvent | undefined>
  getReactionsForEvent(eventId: number): Promise<CatalogReaction[]>
  getActionById(id: number): Promise<CatalogAction | undefined>
}

/** Superfície do ActionExecutor usada pelo emitter. */
export interface FeatureEventExecutorLike {
  execute(actionId: number, context: MotorContext): Promise<ActionResult>
}

export interface FeatureEventLogger {
  info?: (message: string, meta?: Record<string, unknown>) => unknown
  warn?: (message: string, meta?: Record<string, unknown>) => unknown
  error?: (message: string, meta?: Record<string, unknown>) => unknown
}

/**
 * Mapeamento canônico evento → flag (§8.3, seed 0117 `params_json.flag`).
 * Evento fora desta tabela não tem gate definido e nunca é emitido.
 */
export const FEATURE_EVENT_FLAG_KEYS: Readonly<Record<string, string>> = Object.freeze({
  feature_sync_conflict: MOTOR_FEATURES_AUTOFIX_ENABLED_FLAG,
  feature_deploy_failed_code: MOTOR_FEATURES_AUTOFIX_ENABLED_FLAG,
  feature_deploy_failed_infra: MOTOR_FEATURES_ENABLED_FLAG,
  feature_fix_exhausted: MOTOR_FEATURES_ENABLED_FLAG,
})

export interface FeatureEventInput {
  /** Código canônico do evento §8.3 (`feature_sync_conflict`, ...). */
  eventCode: string
  /** `funcionalidades.id` — entidade governada (obrigatório, inteiro positivo). */
  funcionalidadeId: number
  /** Batch do deploy de bloco quando o evento dele vier (GF12); ausente em §8.1/§8.1.5. */
  batchId?: string | number | null
  // ── contexto de tarefas/diagnóstico ──────────────────────────────────────
  /** Tarefa usada como alvo do alerta de chat (padrão GF8: primeira do lote). */
  databaseTaskId?: number | null
  /** Lista explícita de alvos do chat_notify (padrão GF12: cada tarefa membro). */
  tarefaIds?: Array<number | string> | null
  /** `projetos.id` para a tarefa de correção (feature_create_fix_task). */
  projetoId?: number | null
  /** Classe da causa (GF12): só 'codigo' gera tarefa; default do envelope. */
  classe?: 'codigo' | 'infraestrutura'
  /** Diagnóstico/reason do gate/blue-green (breafing e excerpt canônicos). */
  diagnostico?: string
  reason?: string
  /** SHA da base no conflito de sync (âncora do alerta GF8). */
  baseSha?: string | null
  /** Merge commit M (facts do promote; fallback do briefing GF12). */
  mergeCommitSha?: string | null
  /** Texto do chat_notify (default derivado do evento; ver buildMensagem). */
  mensagem?: string
  /** Âncora de dedup explícita do chat_notify (default derivada do evento). */
  marker?: string
  /** Overrides do bloqueio (feature_block); default derivado pelo envelope. */
  blockCommand?: string
  blockReason?: string
  /** Rastreabilidade para os eventos de outbox da tarefa de correção. */
  correlationId?: string
  causationId?: string
  /** Identificador externo da tarefa de contexto (taskId do MotorContext). */
  taskId?: string
  /** Campos extras de metadata (merge por chave; nunca substitui os canônicos). */
  metadata?: Record<string, unknown>
  /** Dependências injetáveis (testabilidade e wiring do start). */
  deps: FeatureEventDeps
}

export interface FeatureEventDeps {
  /** Conexão SQL (Pool mysql2 ou compatível). Ausente sem loader/executor = no-op ilegível. */
  pool?: FeatureEventQueryable | null
  /** Resolver de flags (default: createGovernanceFlagResolver(pool) — erro = false). */
  flagResolver?: (key: string) => boolean | Promise<boolean>
  /** Loader do catálogo (default: CatalogLoader novo sobre pool via drizzle). */
  loader?: FeatureEventLoaderLike | null
  /** Executor de ações (default: ActionExecutor novo com primitivas registradas). */
  executor?: FeatureEventExecutorLike | null
  /** Logger dos ecos (default: console com JSON estruturado, padrão dos hooks). */
  logger?: FeatureEventLogger | null
}

export type FeatureEventSkipReason =
  | 'flag_desativada'
  | 'evento_ausente'
  | 'evento_sem_flag_mapeada'
  | 'funcionalidade_invalida'
  | 'evento_nao_encontrado'
  | 'sem_reacoes_ativas'

export type FeatureEventFailureStage = 'pool_indisponivel' | 'catalogo' | 'interno'

export type FeatureEventReactionSkipReason =
  | 'reacao_inativa'
  | 'condicao_falsa'
  | 'acao_nao_encontrada'
  | 'acao_inativa'

export interface FeatureEventReactionOutcome {
  occurrence: number
  reactionId: number
  reactionVersion: number
  actionId: number
  actionCode?: string
  actionVersion?: number
  outcome: 'executed' | 'failed' | 'skipped'
  skipped?: FeatureEventReactionSkipReason
  error?: string
  actionResult?: ActionResult
}

export type FeatureEventEmissionResult =
  | { emitted: false; skipped: FeatureEventSkipReason }
  | { emitted: false; failed: FeatureEventFailureStage; error: string }
  | {
      emitted: true
      eventCode: string
      funcionalidadeId: number
      batchId: string | number | null
      reactions: FeatureEventReactionOutcome[]
    }

/** Âncora canônica de dedup do alerta de esgotamento de correção (§8.3/§8.2.5). */
export function featureFixExhaustedMarker(funcionalidadeId: number, batchId?: string | number | null): string {
  return batchId === null || batchId === undefined || batchId === ''
    ? `[motor-v3:feature-fix-exhausted:${funcionalidadeId}]`
    : `[motor-v3:feature-fix-exhausted:${funcionalidadeId}:${batchId}]`
}

/**
 * Âncora efetiva do chat_notify. Mesma ordem de derivação da primitiva
 * (explicit → sync-conflict por baseSha → deploy-failed por batchId), com o
 * acrécimo do marcador canônico de fix_exhausted (sem batch nem baseSha
 * próprios). Sem âncora derivável devolve null — a primitiva falha com eco
 * próprio, como no envelope GF12.
 */
function deriveMarker(input: FeatureEventInput, eventCode: string, funcionalidadeId: number, batchId: string | number | null): string | null {
  const explicit = typeof input.marker === 'string' ? input.marker.trim() : ''
  if (explicit) return explicit
  if (eventCode === 'feature_fix_exhausted') return featureFixExhaustedMarker(funcionalidadeId, batchId)
  const baseSha = typeof input.baseSha === 'string' ? input.baseSha.trim() : ''
  if (baseSha) return featureSyncConflictMarker(funcionalidadeId, baseSha)
  if (batchId !== null && batchId !== undefined && batchId !== '') return markerAlertaFalhaDeployBloco(funcionalidadeId, batchId)
  return null
}

/** Texto default do chat_notify por evento (legível; callers podem sobrepor). */
function buildMensagem(input: FeatureEventInput, eventCode: string, funcionalidadeId: number): string {
  const explicit = typeof input.mensagem === 'string' ? input.mensagem.trim() : ''
  if (explicit) return explicit
  const diagnostico = String(input.diagnostico ?? input.reason ?? '').trim()
  const batchTxt = input.batchId === null || input.batchId === undefined || input.batchId === '' ? '' : ` (batch ${input.batchId})`
  const prefixo = eventCode === 'feature_sync_conflict'
    ? `⚠️ Conflito de merge na varredura base→feat da funcionalidade #${funcionalidadeId}.`
    : eventCode === 'feature_deploy_failed_code'
      ? `❌ Deploy do bloco da funcionalidade #${funcionalidadeId} falhou por código${batchTxt}. Autorização revogada; tarefa de correção criada na própria funcionalidade (fix-forward).`
      : eventCode === 'feature_deploy_failed_infra'
        ? `❌ Deploy do bloco da funcionalidade #${funcionalidadeId} falhou por infraestrutura${batchTxt}. Autorização revogada e funcionalidade bloqueada para decisão humana.`
        : `🛑 Correção automática da funcionalidade #${funcionalidadeId} esgotada${batchTxt}. Bloqueada para decisão humana (§8.3).`
  return diagnostico ? `${prefixo}\nDiagnóstico: ${diagnostico}` : prefixo
}

/** Contexto de execução das primitivas (MotorContext + injeções do envelope). */
interface ExecutionContext extends MotorContext {
  pool?: FeatureEventQueryable | null
  logger?: FeatureEventLogger | null
  correlationId?: string
  causationId?: string
  eventCode?: string
  databaseTaskId?: number | null
  metadata: Record<string, unknown>
}

function buildExecutionContext(input: FeatureEventInput, deps: FeatureEventDeps, eventCode: string, funcionalidadeId: number): ExecutionContext {
  const batchId = input.batchId ?? null
  const diagnostico = String(input.diagnostico ?? input.reason ?? '').trim()
  // Âncora de dedup efetiva — embedida no texto (convenção GF8/GF12: o
  // dedup de `insertDeduplicatedChatMessage` é `texto LIKE %marker%`, então a
  // âncora PRECISA estar no corpo da mensagem para a reentrega dedupar).
  const marker = deriveMarker(input, eventCode, funcionalidadeId, batchId)
  const mensagemBase = buildMensagem(input, eventCode, funcionalidadeId)
  const mensagem = marker && !mensagemBase.includes(marker) ? `${mensagemBase}\n\n${marker}` : mensagemBase
  const metadata: Record<string, unknown> = {
    eventCode,
    funcionalidadeId,
    source: 'gf13-feature-event-emitter',
    ...diagnostico ? { diagnostico, reason: diagnostico } : {},
    ...batchId !== null ? { batchId } : {},
    ...input.databaseTaskId ? { databaseTaskId: input.databaseTaskId } : {},
    ...input.tarefaIds?.length ? { tarefaIds: input.tarefaIds } : {},
    ...input.projetoId ? { projetoId: input.projetoId } : {},
    ...input.classe ? { classe: input.classe } : {},
    ...input.baseSha ? { baseSha: input.baseSha } : {},
    ...input.mergeCommitSha ? { mergeCommitSha: input.mergeCommitSha } : {},
    ...input.blockCommand ? { blockCommand: input.blockCommand } : {},
    ...input.blockReason ? { blockReason: input.blockReason } : {},
    ...input.correlationId ? { correlationId: input.correlationId } : {},
    ...input.causationId ? { causationId: input.causationId } : {},
    // Ponte com o envelope GF13/GF8: âncora e texto do chat_notify.
    mensagem: mensagem,
    ...marker ? { marker } : {},
    ...(input.metadata ?? {}),
  }
  return {
    taskId: input.taskId ?? `feature-event:${eventCode}:${funcionalidadeId}`,
    subtaskId: null,
    executionId: `feature-event:${eventCode}:${funcionalidadeId}:${batchId ?? '-'}`,
    generation: 1,
    databaseTaskId: input.databaseTaskId ?? null,
    correlationId: input.correlationId,
    causationId: input.causationId,
    eventCode,
    errorCode: eventCode,
    errorMessage: diagnostico || undefined,
    pool: deps.pool ?? null,
    logger: deps.logger ?? null,
    metadata,
  }
}

/** Eco estruturado (nunca lança — logger quebrado não derruba o emitter). */
function echo(deps: FeatureEventDeps, level: 'info' | 'warn' | 'error', event: string, payload: Record<string, unknown>): void {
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
 * Executa o pipeline §8.3 para um evento: gate de flag → catálogo → reações
 * ativas ordenadas por occurrence → ações via ActionExecutor, numa única
 * emissão. Nunca lança: todo desfecho é retornado e ecoado estruturadamente.
 */
export async function emitFeatureEvent(input: FeatureEventInput): Promise<FeatureEventEmissionResult> {
  const deps: FeatureEventDeps = input?.deps ?? {}
  const eventCode = typeof input?.eventCode === 'string' ? input.eventCode.trim() : ''
  const funcionalidadeId = Number(input?.funcionalidadeId)
  const echoBase = (): Record<string, unknown> => ({
    eventCode: eventCode || null,
    funcionalidadeId: Number.isSafeInteger(funcionalidadeId) && funcionalidadeId > 0 ? funcionalidadeId : null,
    batchId: input?.batchId ?? null,
  })

  try {
    // (1) validações de entrada baratas — antes de qualquer I/O.
    if (!eventCode) {
      echo(deps, 'warn', 'feature_event_skipped', { ...echoBase(), reason: 'evento_ausente' })
      return { emitted: false, skipped: 'evento_ausente' }
    }
    if (!Number.isSafeInteger(funcionalidadeId) || funcionalidadeId <= 0) {
      echo(deps, 'warn', 'feature_event_skipped', { ...echoBase(), reason: 'funcionalidade_invalida' })
      return { emitted: false, skipped: 'funcionalidade_invalida' }
    }

    // (2) mapeamento de flag por evento (§8.3). Sem flag mapeada não há gate
    // definido — no-op imediato, zero query de catálogo e zero ação.
    const flagKey = FEATURE_EVENT_FLAG_KEYS[eventCode]
    if (!flagKey) {
      echo(deps, 'info', 'feature_event_skipped', { ...echoBase(), reason: 'evento_sem_flag_mapeada' })
      return { emitted: false, skipped: 'evento_sem_flag_mapeada' }
    }

    // (3) GATE ANTES DE QUALQUER QUERY de catálogo/reações. Contrato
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
      echo(deps, 'info', 'feature_event_skipped', { ...echoBase(), reason: 'flag_desativada', flag: flagKey })
      return { emitted: false, skipped: 'flag_desativada' }
    }

    // (4) catálogo (loader/executor injetáveis; defaults constroem-se do pool).
    if (!deps.pool && (!deps.loader || !deps.executor)) {
      const error = 'emitFeatureEvent: nem pool nem par loader+executor foram injetados'
      echo(deps, 'error', 'feature_event_failed', { ...echoBase(), stage: 'pool_indisponivel', error })
      return { emitted: false, failed: 'pool_indisponivel', error }
    }
    let drizzleDb: MySql2Database<typeof schema> | null = null
    const ensureDb = (): MySql2Database<typeof schema> => {
      if (!drizzleDb) drizzleDb = drizzle(deps.pool as unknown as Pool, { schema, mode: 'default' })
      return drizzleDb
    }
    let catalog: FeatureEventLoaderLike
    let executor: FeatureEventExecutorLike
    try {
      catalog = deps.loader ?? new CatalogLoader(ensureDb())
      // GF14: o executor default recebe o MESMO loader resolvido acima — no
      // caminho pool-only (o do DeployConsumer em produção) `deps.loader` é
      // undefined e passar null quebrava toda reação (`getActionById` de null).
      executor = deps.executor ?? await createDefaultExecutor(ensureDb(), catalog as CatalogLoader)
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause)
      echo(deps, 'error', 'feature_event_failed', { ...echoBase(), stage: 'pool_indisponivel', error })
      return { emitted: false, failed: 'pool_indisponivel', error }
    }

    let event: CatalogEvent | undefined
    let reactions: CatalogReaction[]
    try {
      await catalog.load()
      event = await catalog.getEventByCode(eventCode)
      if (!event) {
        echo(deps, 'warn', 'feature_event_skipped', { ...echoBase(), reason: 'evento_nao_encontrado' })
        return { emitted: false, skipped: 'evento_nao_encontrado' }
      }
      // Modelo ORDENADO (não progressivo): todas as reações ativas do evento
      // disparam numa única emissão, ordenadas por occurrence (desempate id).
      reactions = (await catalog.getReactionsForEvent(event.id))
        .slice()
        .sort((a, b) => a.occurrence - b.occurrence || a.id - b.id)
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause)
      echo(deps, 'error', 'feature_event_failed', { ...echoBase(), stage: 'catalogo', error })
      return { emitted: false, failed: 'catalogo', error }
    }

    const executaveis = reactions.filter(r => r.active !== false)
    if (executaveis.length === 0) {
      // Reações existem mas nenhuma ativa — cada pulo tem eco próprio abaixo se
      // houver misto; aqui o evento inteiro não tem efeito.
      for (const r of reactions) {
        echo(deps, 'info', 'feature_event_skipped', { ...echoBase(), occurrence: r.occurrence, reactionId: r.id, reason: 'reacao_inativa' })
      }
      echo(deps, 'info', 'feature_event_skipped', { ...echoBase(), reason: 'sem_reacoes_ativas' })
      return { emitted: false, skipped: 'sem_reacoes_ativas' }
    }

    const context = buildExecutionContext(input, deps, eventCode, funcionalidadeId)
    const evaluator = new RuleEvaluator()
    const outcomes: FeatureEventReactionOutcome[] = []

    // (5) executa CADA ação na ordem 1→2→3; pulo/falha de uma não quebra as
    // demais (semântica do on_partial_failure 'continue' da seed 0117).
    for (const reaction of reactions) {
      const reactionBase = { ...echoBase(), occurrence: reaction.occurrence, reactionId: reaction.id, actionId: reaction.actionId }

      if (reaction.active === false) {
        outcomes.push({ occurrence: reaction.occurrence, reactionId: reaction.id, reactionVersion: reaction.version, actionId: reaction.actionId, outcome: 'skipped', skipped: 'reacao_inativa' })
        echo(deps, 'info', 'feature_event_skipped', { ...reactionBase, reason: 'reacao_inativa' })
        continue
      }

      // condition da reação avaliada contra o contexto do evento (mesmo
      // RuleEvaluator do classifier; condition nula = sempre vera).
      const ruleContext: RuleContext = {
        ...(context.metadata ?? {}),
        error: { code: eventCode, message: context.errorMessage ?? '' },
        context: context as unknown as Record<string, unknown>,
        occurrence: reaction.occurrence,
        version: reaction.version,
        eventCode,
        funcionalidadeId,
        batchId: input.batchId ?? null,
      }
      let conditionOk = false
      try {
        conditionOk = evaluator.evaluate(reaction.condition, ruleContext)
      } catch (cause) {
        const error = cause instanceof Error ? cause.message : String(cause)
        outcomes.push({ occurrence: reaction.occurrence, reactionId: reaction.id, reactionVersion: reaction.version, actionId: reaction.actionId, outcome: 'skipped', skipped: 'condicao_falsa', error })
        echo(deps, 'warn', 'feature_event_skipped', { ...reactionBase, reason: 'condicao_falsa', error })
        continue
      }
      if (!conditionOk) {
        outcomes.push({ occurrence: reaction.occurrence, reactionId: reaction.id, reactionVersion: reaction.version, actionId: reaction.actionId, outcome: 'skipped', skipped: 'condicao_falsa' })
        echo(deps, 'info', 'feature_event_skipped', { ...reactionBase, reason: 'condicao_falsa' })
        continue
      }

      let action: CatalogAction | undefined
      try {
        action = await catalog.getActionById(reaction.actionId)
      } catch (cause) {
        const error = cause instanceof Error ? cause.message : String(cause)
        outcomes.push({ occurrence: reaction.occurrence, reactionId: reaction.id, reactionVersion: reaction.version, actionId: reaction.actionId, outcome: 'failed', error })
        echo(deps, 'error', 'feature_event_failed', { ...reactionBase, stage: 'catalogo', error })
        continue
      }
      if (!action) {
        outcomes.push({ occurrence: reaction.occurrence, reactionId: reaction.id, reactionVersion: reaction.version, actionId: reaction.actionId, outcome: 'skipped', skipped: 'acao_nao_encontrada' })
        echo(deps, 'warn', 'feature_event_skipped', { ...reactionBase, reason: 'acao_nao_encontrada' })
        continue
      }
      if (action.active === false) {
        outcomes.push({ occurrence: reaction.occurrence, reactionId: reaction.id, reactionVersion: reaction.version, actionId: reaction.actionId, actionCode: action.code, actionVersion: action.version, outcome: 'skipped', skipped: 'acao_inativa' })
        echo(deps, 'info', 'feature_event_skipped', { ...reactionBase, actionCode: action.code, reason: 'acao_inativa' })
        continue
      }

      try {
        const actionResult = await executor.execute(action.id, context)
        if (actionResult.success) {
          outcomes.push({ occurrence: reaction.occurrence, reactionId: reaction.id, reactionVersion: reaction.version, actionId: action.id, actionCode: actionResult.actionCode, actionVersion: action.version, outcome: 'executed', actionResult })
        } else {
          const error = actionResult.error ?? `acao ${actionResult.actionCode} falhou`
          outcomes.push({ occurrence: reaction.occurrence, reactionId: reaction.id, reactionVersion: reaction.version, actionId: action.id, actionCode: actionResult.actionCode, actionVersion: action.version, outcome: 'failed', error, actionResult })
          echo(deps, 'error', 'feature_event_failed', { ...reactionBase, actionCode: actionResult.actionCode, stage: 'execucao', error })
        }
      } catch (cause) {
        // Executor não deveria lançar (ActionExecutor captura), mas a barreira
        // do emitter é a última linha: falha vira eco e a ordem segue.
        const error = cause instanceof Error ? cause.message : String(cause)
        outcomes.push({ occurrence: reaction.occurrence, reactionId: reaction.id, reactionVersion: reaction.version, actionId: action.id, actionCode: action.code, actionVersion: action.version, outcome: 'failed', error })
        echo(deps, 'error', 'feature_event_failed', { ...reactionBase, actionCode: action.code, stage: 'execucao', error })
      }
    }

    const summary = {
      executed: outcomes.filter(o => o.outcome === 'executed').length,
      failed: outcomes.filter(o => o.outcome === 'failed').length,
      skipped: outcomes.filter(o => o.outcome === 'skipped').length,
    }
    echo(deps, summary.failed > 0 ? 'warn' : 'info', 'feature_event_emitted', {
      ...echoBase(),
      flag: flagKey,
      reactions: outcomes.map(o => ({
        occurrence: o.occurrence,
        reactionId: o.reactionId,
        reactionVersion: o.reactionVersion,
        actionId: o.actionId,
        actionCode: o.actionCode ?? null,
        outcome: o.outcome,
        ...(o.skipped ? { skipped: o.skipped } : {}),
        ...(o.error ? { error: o.error } : {}),
      })),
      ...summary,
    })
    return { emitted: true, eventCode, funcionalidadeId, batchId: input.batchId ?? null, reactions: outcomes }
  } catch (fatal) {
    // Barreira final: nada — nunca — propaga ao chamador (padrão dos hooks).
    const error = fatal instanceof Error ? fatal.message : String(fatal)
    echo(deps, 'error', 'feature_event_failed', { ...echoBase(), stage: 'interno', error })
    return { emitted: false, failed: 'interno', error }
  }
}
