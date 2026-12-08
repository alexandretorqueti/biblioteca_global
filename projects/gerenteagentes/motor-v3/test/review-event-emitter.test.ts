// @vitest-environment node
/**
 * T9 (task-p2-1214, subtarefa 3) — ReviewEventEmitter
 * (`src/review/review-event-emitter.ts`): gate de flag por ponto do §6 ANTES de
 * qualquer query de catálogo, classificação/reação pelo modelo PROGRESSIVO do
 * EventClassifier (occurrence 1→A, 2→B, fallback à última) e contrato
 * nunca-lança (padrão D2 fail-open), espelhando a GF13.
 *
 * Provas (critérios da subtarefa):
 * 1. `REVIEW_EVENT_FLAG_KEYS` cobre os 6 codes do §6 com as 4 flags verbatim
 *    (congelado, revisável por inspeção);
 * 2. flag desligada/ausente/ilegível → zero queries de catálogo (stub que falha
 *    se consultado), zero classificação, zero ação, `skipped: 'flag_desativada'`;
 *    evento fora do mapeamento → `evento_sem_flag_mapeada` sem query alguma;
 * 3. flag ligada → classifier e executor chamados com os argumentos corretos
 *    (escopo B13; code default = eventCode; payload → metadata);
 * 4. exceção interna (classifier/executor/loggers quebrando) → resultado
 *    discriminado `failed` SEM nunca lançar para o chamador.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Catalog, CatalogAction, CatalogEvent, CatalogReaction } from '../src/catalog/CatalogLoader.js'
import type { ClassificationResult, ErrorInput } from '../src/classifier/EventClassifier.js'
import type { ActionResult } from '../src/executor/ActionExecutor.js'
import type { MotorContext } from '../src/shared/context.js'
import {
  emitReviewEvent,
  MOTOR_REVIEW_ENABLED_FLAG,
  MOTOR_REVIEW_OUTCOMES_ENABLED_FLAG,
  MOTOR_REVIEW_REJECTION_ENABLED_FLAG,
  MOTOR_REVIEW_SECOND_OPINION_ENABLED_FLAG,
  REVIEW_EVENT_FLAG_KEYS,
  type ReviewClassifierLike,
} from '../src/review/review-event-emitter.js'

// ---------------------------------------------------------------------------
// Fixtures — espelho fiel do §6 / seed 0120 (2 occurrences por evento quando a
// cadeia define 2; fallback = última reação)
// ---------------------------------------------------------------------------

const EVENT_IDS: Record<string, number> = {
  review_verdict_rejected: 801,
  review_low_confidence: 802,
  review_citation_mismatch: 803,
  review_divergent_opinions: 804,
  review_chain_exhausted: 805,
  review_outcome_regressed: 806,
}

const ACTION_IDS: Record<string, number> = {
  review_return_to_dev: 811,
  review_second_opinion: 812,
  chat_notify: 813,
  audit_log: 814,
  chat_notify_divergence: 815,
  review_fail_open: 816,
  calibration_record: 817,
}

function actionFor(code: string, extra: Partial<CatalogAction> = {}): CatalogAction {
  return {
    id: ACTION_IDS[code], code, name: code, description: null,
    primitives: [{ primitive: 'log', params: { level: 'info', message: `t9_catalogo:${code}` } }],
    onPartialFailure: 'continue', compensationActionId: null, isTerminal: false, version: 1, active: true,
    ...extra,
  }
}

function reactionFor(eventCode: string, id: number, occurrence: number, actionCode: string, extra: Partial<CatalogReaction> = {}): CatalogReaction {
  return {
    id, eventId: EVENT_IDS[eventCode], occurrence, actionId: ACTION_IDS[actionCode],
    params: { flag: REVIEW_EVENT_FLAG_KEYS[eventCode] }, version: 1, active: true,
    ...extra,
  }
}

/** Cadeia §6: occurrence 1→A, 2→B (quando há). Ação "B" por evento. */
const CHAIN: Record<string, Array<[number, string]>> = {
  review_verdict_rejected: [[1, 'review_return_to_dev']],
  review_low_confidence: [[1, 'review_second_opinion'], [2, 'chat_notify']],
  review_citation_mismatch: [[1, 'review_second_opinion'], [2, 'audit_log']],
  review_divergent_opinions: [[1, 'chat_notify_divergence'], [2, 'audit_log']],
  review_chain_exhausted: [[1, 'review_fail_open']],
  review_outcome_regressed: [[1, 'calibration_record']],
}

const CATALOG_EVENTS: CatalogEvent[] = Object.entries(EVENT_IDS).map(([code, id]) => ({
  id, code, name: code, category: 'verificacao', scope: 'subtarefa', priority: 66 + (id - EVENT_IDS.review_verdict_rejected), active: true,
}))

// ---------------------------------------------------------------------------
// Fakes de deps
// ---------------------------------------------------------------------------

interface QueryCall { sql: string; params: unknown[] }

function fakePool(rules: Array<{ match: RegExp; handler: (sql: string, params: unknown[]) => unknown }> = []) {
  const calls: QueryCall[] = []
  return {
    calls,
    async query(sqlLike: unknown, params: readonly unknown[] = []) {
      // drizzle chama pool.query({ sql, ... }, values); chamadores diretos
      // (createGovernanceFlagResolver, primitivas) chamam com string SQL.
      const sql = typeof sqlLike === 'string' ? sqlLike : String((sqlLike as { sql?: unknown })?.sql ?? '')
      calls.push({ sql, params: [...(Array.isArray(params) ? params : [])] })
      const rule = rules.find(r => r.match.test(sql))
      if (!rule) throw new Error(`SQL inesperada no fake pool: ${sql.slice(0, 80)}`)
      return rule.handler(sql, params as unknown[])
    },
  }
}

/** Classifier stub — modelo progressivo: occurrence N → reação N, fallback à última. */
function fakeClassifier(catalog: Catalog, opts: { throwOn?: boolean; forceEventCode?: string; forceNull?: boolean } = {}) {
  const calls: Array<{ taskId: string; subtaskId: number | null; generation: number; error: ErrorInput; context?: MotorContext }> = []
  let occurrenceSeq = 0
  const classifier: ReviewClassifierLike = {
    async classify(taskId, subtaskId, generation, error, context) {
      calls.push({ taskId, subtaskId, generation, error, context })
      if (opts.throwOn) throw new Error('catálogo fora do ar (injetado)')
      if (opts.forceNull) return null
      const eventCode = opts.forceEventCode ?? String(error.code)
      const event = catalog.events.find(e => e.code === eventCode)
      if (!event) return null
      const reactions = catalog.reactions
        .filter(r => r.eventId === event.id)
        .sort((a, b) => a.occurrence - b.occurrence)
      if (reactions.length === 0) return null
      // Escopo B13 simulado: contador por (event, task, subtask, generation).
      const key = `${event.id}:${taskId}:${subtaskId}:${generation}`
      counters.set(key, (counters.get(key) ?? 0) + 1)
      const occurrence = counters.get(key)!
      const reaction = reactions.find(r => r.occurrence === occurrence) ?? reactions[reactions.length - 1]
      const action = catalog.actions.find(a => a.id === reaction.actionId)
      if (!action) return null
      return { event, occurrence, reaction, action }
    },
  }
  const counters = new Map<string, number>()
  return { classifier, calls, counters }
}

function fakeExecutor(opts: { failActionIds?: number[]; throwActionIds?: number[] } = {}) {
  const executed: Array<{ actionId: number; context: MotorContext }> = []
  return {
    executed,
    async execute(actionId: number, context: MotorContext): Promise<ActionResult> {
      executed.push({ actionId, context })
      const actionCode = Object.keys(ACTION_IDS).find(k => ACTION_IDS[k] === actionId) ?? `unknown_${actionId}`
      if (opts.throwActionIds?.includes(actionId)) throw new Error(`executor lançou em ${actionCode} (injetado)`)
      if (opts.failActionIds?.includes(actionId)) {
        return { actionCode, success: false, primitivesExecuted: [], error: `falha injetada em ${actionCode}`, compensated: false }
      }
      return { actionCode, success: true, primitivesExecuted: ['log'], compensated: false }
    },
  }
}

function loggerSpy() {
  const echoes: Array<{ event: string; level: 'info' | 'warn' | 'error'; payload: Record<string, unknown> }> = []
  const capture = (level: 'info' | 'warn' | 'error') => (message: string, meta?: Record<string, unknown>) => {
    echoes.push({ event: message, level, payload: meta ?? {} })
  }
  return {
    echoes,
    logger: { info: capture('info'), warn: capture('warn'), error: capture('error') },
    eventsNamed(name: string) { return echoes.filter(e => e.event === name) },
  }
}

function fullCatalog(): Catalog {
  const actions = [...new Set(Object.values(CHAIN).flat().map(([, code]) => code))].map(code => actionFor(code))
  const reactions: CatalogReaction[] = []
  let nextId = 900
  for (const [eventCode, chain] of Object.entries(CHAIN)) {
    for (const [occurrence, actionCode] of chain) {
      reactions.push(reactionFor(eventCode, nextId++, occurrence, actionCode))
    }
  }
  return { events: CATALOG_EVENTS, patterns: [], actions, reactions, loadedAt: new Date() }
}

function setup(opts: Parameters<typeof fakeClassifier>[1] = {}, executorOpts: Parameters<typeof fakeExecutor>[0] = {}) {
  const catalog = fullCatalog()
  // pool sem regras: QUALQUER query derruba o stub — prova de que o gate vem
  // antes de qualquer leitura de catálogo.
  const pool = fakePool()
  const { classifier, calls: classifyCalls } = fakeClassifier(catalog, opts)
  const executor = fakeExecutor(executorOpts)
  const log = loggerSpy()
  return { catalog, pool, classifier, classifyCalls, executor, log }
}

const BASE_INPUT = { taskId: 'task-9', subtaskId: 1909, generation: 1 }

// ---------------------------------------------------------------------------
// 1. Mapeamento evento → flag (§6) — revisável por inspeção
// ---------------------------------------------------------------------------

describe('T9 ReviewEventEmitter — REVIEW_EVENT_FLAG_KEYS (§6, verbatim)', () => {
  it('cobre exatamente os 6 codes do §6 com as 4 flags verbatim', () => {
    expect(Object.freeze({ ...REVIEW_EVENT_FLAG_KEYS })).toEqual({
      review_verdict_rejected: 'MOTOR_REVIEW_REJECTION_ENABLED',
      review_low_confidence: 'MOTOR_REVIEW_SECOND_OPINION_ENABLED',
      review_citation_mismatch: 'MOTOR_REVIEW_SECOND_OPINION_ENABLED',
      review_divergent_opinions: 'MOTOR_REVIEW_ENABLED',
      review_chain_exhausted: 'MOTOR_REVIEW_ENABLED',
      review_outcome_regressed: 'MOTOR_REVIEW_OUTCOMES_ENABLED',
    })
  })

  it('constantes de nome das 4 flags exportadas e usadas no mapeamento', () => {
    expect(MOTOR_REVIEW_ENABLED_FLAG).toBe('MOTOR_REVIEW_ENABLED')
    expect(MOTOR_REVIEW_REJECTION_ENABLED_FLAG).toBe('MOTOR_REVIEW_REJECTION_ENABLED')
    expect(MOTOR_REVIEW_SECOND_OPINION_ENABLED_FLAG).toBe('MOTOR_REVIEW_SECOND_OPINION_ENABLED')
    expect(MOTOR_REVIEW_OUTCOMES_ENABLED_FLAG).toBe('MOTOR_REVIEW_OUTCOMES_ENABLED')
    expect(new Set(Object.values(REVIEW_EVENT_FLAG_KEYS))).toEqual(new Set([
      MOTOR_REVIEW_ENABLED_FLAG,
      MOTOR_REVIEW_REJECTION_ENABLED_FLAG,
      MOTOR_REVIEW_SECOND_OPINION_ENABLED_FLAG,
      MOTOR_REVIEW_OUTCOMES_ENABLED_FLAG,
    ]))
  })

  it('mapeamento congelado', () => {
    expect(Object.isFrozen(REVIEW_EVENT_FLAG_KEYS)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 2. Gate de flag — antes de qualquer query de catálogo
// ---------------------------------------------------------------------------

describe('T9 ReviewEventEmitter — gate de flag antes do catálogo', () => {
  it.each(Object.keys(CHAIN))('%s com flag desligada: zero queries, zero classificação, zero ação', async (eventCode) => {
    const { pool, classifier, classifyCalls, executor, log } = setup()
    const flagKeysSeen: string[] = []
    const result = await emitReviewEvent({
      eventCode, ...BASE_INPUT,
      deps: {
        pool,
        flagResolver: async (key) => { flagKeysSeen.push(key); return false },
        classifier, executor, logger: log.logger,
      },
    })
    expect(result).toEqual({ emitted: false, skipped: 'flag_desativada' })
    expect(pool.calls).toHaveLength(0)
    expect(classifyCalls).toHaveLength(0)
    expect(executor.executed).toHaveLength(0)
    expect(flagKeysSeen).toEqual([REVIEW_EVENT_FLAG_KEYS[eventCode]])
    const skipped = log.eventsNamed('review_event_skipped')
    expect(skipped).toHaveLength(1)
    expect(skipped[0].payload).toMatchObject({ reason: 'flag_desativada', flag: REVIEW_EVENT_FLAG_KEYS[eventCode], eventCode, taskId: 'task-9', subtaskId: 1909 })
  })

  it('flag ilegível (resolver lança) = desligada por contrato: no-op sem propagar', async () => {
    const { pool, classifyCalls, executor, log } = setup()
    const result = await emitReviewEvent({
      eventCode: 'review_low_confidence', ...BASE_INPUT,
      deps: { pool, flagResolver: async () => { throw new Error('motor_configuracoes fora do ar') }, classifier: fakeClassifier(fullCatalog()).classifier, executor, logger: log.logger },
    })
    expect(result).toEqual({ emitted: false, skipped: 'flag_desativada' })
    expect(pool.calls).toHaveLength(0)
    expect(classifyCalls).toHaveLength(0)
    expect(executor.executed).toHaveLength(0)
  })

  it('evento fora do mapeamento → evento_sem_flag_mapeada sem query alguma (nem de flag)', async () => {
    const { pool, classifyCalls, executor, log } = setup()
    const resolver = vi.fn(async () => true)
    const result = await emitReviewEvent({
      eventCode: 'worker_exhausted', ...BASE_INPUT,
      deps: { pool, flagResolver: resolver, classifier: fakeClassifier(fullCatalog()).classifier, executor, logger: log.logger },
    })
    expect(result).toEqual({ emitted: false, skipped: 'evento_sem_flag_mapeada' })
    expect(resolver).not.toHaveBeenCalled()
    expect(pool.calls).toHaveLength(0)
    expect(classifyCalls).toHaveLength(0)
    expect(executor.executed).toHaveLength(0)
    expect(log.eventsNamed('review_event_skipped')[0].payload).toMatchObject({ reason: 'evento_sem_flag_mapeada' })
  })

  it('eventCode vazio → evento_ausente sem I/O', async () => {
    const { pool, classifyCalls, executor } = setup()
    const result = await emitReviewEvent({
      eventCode: '   ', ...BASE_INPUT,
      deps: { pool, flagResolver: async () => true, classifier: fakeClassifier(fullCatalog()).classifier, executor },
    })
    expect(result).toEqual({ emitted: false, skipped: 'evento_ausente' })
    expect(pool.calls).toHaveLength(0)
    expect(classifyCalls).toHaveLength(0)
  })

  it('default createGovernanceFlagResolver(pool): valor "0" lê só motor_configuracoes e para (gate ANTES do catálogo)', async () => {
    const pool = fakePool([
      { match: /motor_configuracoes/, handler: () => [[{ valor: '0' }]] },
    ])
    const { classifier, classifyCalls, executor } = setup()
    const log = loggerSpy()
    const result = await emitReviewEvent({
      eventCode: 'review_verdict_rejected', ...BASE_INPUT,
      // Sem classifier/executor injetados? Não: injetamos só para garantir que
      // não serão tocados; o resolver default usa o pool.
      deps: { pool: pool as never, classifier, executor, logger: log.logger },
    })
    expect(result).toEqual({ emitted: false, skipped: 'flag_desativada' })
    expect(pool.calls).toHaveLength(1)
    expect(pool.calls[0].sql).toMatch(/motor_configuracoes WHERE chave = \? LIMIT 1/)
    expect(pool.calls[0].params).toEqual(['MOTOR_REVIEW_REJECTION_ENABLED'])
    expect(classifyCalls).toHaveLength(0)
    expect(executor.executed).toHaveLength(0)
  })

  it('default createGovernanceFlagResolver(pool): flag ausente (0 linhas) = desligada', async () => {
    const pool = fakePool([
      { match: /motor_configuracoes/, handler: () => [[]] },
    ])
    const { classifier, executor } = setup()
    const result = await emitReviewEvent({
      eventCode: 'review_outcome_regressed', ...BASE_INPUT,
      deps: { pool: pool as never, classifier, executor },
    })
    expect(result).toEqual({ emitted: false, skipped: 'flag_desativada' })
    expect(pool.calls).toHaveLength(1)
  })

  it('identificadores inválidos → identificadores_invalidos ANTES de qualquer I/O', async () => {
    const { pool, classifyCalls, executor, log } = setup()
    const cases = [
      { eventCode: 'review_verdict_rejected', subtaskId: 1, generation: 1, deps: {} },       // taskId ausente
      { eventCode: 'review_verdict_rejected', taskId: 't', subtaskId: Number.NaN, deps: {} }, // subtaskId ilegível
      { eventCode: 'review_verdict_rejected', taskId: 't', generation: 0, deps: {} },          // generation <= 0
    ]
    for (const c of cases) {
      const result = await emitReviewEvent({
        ...BASE_INPUT, ...c,
        taskId: c.taskId ?? null,
        deps: { pool, flagResolver: async () => true, classifier: fakeClassifier(fullCatalog()).classifier, executor, logger: log.logger },
      })
      expect(result).toEqual({ emitted: false, skipped: 'identificadores_invalidos' })
    }
    expect(pool.calls).toHaveLength(0)
    expect(classifyCalls).toHaveLength(0)
    expect(executor.executed).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// 3. Flag ligada → modelo progressivo (classifier) e execução (executor)
// ---------------------------------------------------------------------------

describe('T9 ReviewEventEmitter — modelo progressivo §6 (occurrence → ação)', () => {
  it('flag ligada: classifier recebe escopo B13 e code default = eventCode; executor recebe a ação da ocorrência', async () => {
    const { pool, classifier, classifyCalls, executor, log } = setup()
    const payload = { diagnostico: 'veredito rejected: faltam 2 critérios', sessaoDevId: 'sess-77' }
    const result = await emitReviewEvent({
      eventCode: 'review_verdict_rejected', taskId: 'task-9', subtaskId: 1909, generation: 3, payload,
      deps: { pool, flagResolver: async () => true, classifier, executor, logger: log.logger },
    })
    expect(result.emitted).toBe(true)
    if (!result.emitted) throw new Error('unreachable')
    expect(result.flagKey).toBe('MOTOR_REVIEW_REJECTION_ENABLED')
    expect(result.occurrence).toBe(1)
    expect(result.actionCode).toBe('review_return_to_dev')
    expect(result.actionResult.success).toBe(true)

    expect(classifyCalls).toHaveLength(1)
    expect(classifyCalls[0].taskId).toBe('task-9')
    expect(classifyCalls[0].subtaskId).toBe(1909)
    expect(classifyCalls[0].generation).toBe(3)
    expect(classifyCalls[0].error.code).toBe('review_verdict_rejected')
    // Ponte GF13 item 4: payload vira metadata; chaves canônicas preservadas.
    const ctx = classifyCalls[0].context!
    expect(ctx.metadata).toMatchObject({ ...payload, eventCode: 'review_verdict_rejected', source: 't9-review-event-emitter', taskId: 'task-9', subtaskId: 1909, generation: 3 })
    expect(ctx.errorCode).toBe('review_verdict_rejected')
    expect(ctx.errorMessage).toContain('veredito rejected')

    expect(executor.executed).toHaveLength(1)
    expect(executor.executed[0].actionId).toBe(ACTION_IDS.review_return_to_dev)
    expect(executor.executed[0].context.metadata).toMatchObject({ occurrence: 1, actionCode: 'review_return_to_dev' })
    expect(pool.calls).toHaveLength(0) // pool não é tocado quando classifier/executor vêm prontos
    expect(log.eventsNamed('review_event_emitted')).toHaveLength(1)
    expect(log.eventsNamed('review_event_emitted')[0].payload).toMatchObject({ flag: 'MOTOR_REVIEW_REJECTION_ENABLED', occurrence: 1, actionCode: 'review_return_to_dev' })
  })

  it('progressivo: 1ª ocorrência → ação A, 2ª → ação B (uma ação por emissão)', async () => {
    const { pool, classifier, executor, log } = setup()
    const base = { eventCode: 'review_low_confidence', taskId: 'task-9', subtaskId: 1909, generation: 1 }
    const deps = { pool, flagResolver: async () => true, classifier, executor, logger: log.logger }

    const first = await emitReviewEvent({ ...base, deps })
    expect(first.emitted).toBe(true)
    if (!first.emitted) throw new Error('unreachable')
    expect(first.occurrence).toBe(1)
    expect(first.actionCode).toBe('review_second_opinion')

    const second = await emitReviewEvent({ ...base, deps })
    expect(second.emitted).toBe(true)
    if (!second.emitted) throw new Error('unreachable')
    expect(second.occurrence).toBe(2)
    expect(second.actionCode).toBe('chat_notify')

    // cada emissão dispara exatamente UMA ação (não a cascata 1→2 da GF13)
    expect(executor.executed.map(e => e.actionId)).toEqual([ACTION_IDS.review_second_opinion, ACTION_IDS.chat_notify])

    // 3ª ocorrência: sem reação 3 → fallback à última reação existente (B)
    const third = await emitReviewEvent({ ...base, deps })
    expect(third.emitted).toBe(true)
    if (!third.emitted) throw new Error('unreachable')
    expect(third.occurrence).toBe(3)
    expect(third.actionCode).toBe('chat_notify')
  })

  it.each(Object.keys(CHAIN))('%s: flag correta é a do mapeamento §6 (inspeção por evento)', async (eventCode) => {
    const { pool, classifier, executor } = setup()
    const flagSeen: string[] = []
    const result = await emitReviewEvent({
      eventCode, ...BASE_INPUT,
      deps: { pool, flagResolver: async (k) => { flagSeen.push(k); return true }, classifier, executor },
    })
    expect(result.emitted).toBe(true)
    expect(flagSeen).toEqual([REVIEW_EVENT_FLAG_KEYS[eventCode]])
    expect(executor.executed).toHaveLength(1)
  })

  it('code explícito do chamador é usado na classificação (padrão do seed: exact code)', async () => {
    const { pool, classifier, classifyCalls, executor } = setup()
    const result = await emitReviewEvent({
      eventCode: 'review_citation_mismatch', code: 'review_citation_mismatch', ...BASE_INPUT,
      deps: { pool, flagResolver: async () => true, classifier, executor },
    })
    expect(result.emitted).toBe(true)
    expect(classifyCalls[0].error.code).toBe('review_citation_mismatch')
  })
})

// ---------------------------------------------------------------------------
// 4. Barreiras de segurança do catálogo (reação/ação) e classificação
// ---------------------------------------------------------------------------

describe('T9 ReviewEventEmitter — barreiras de classificação e do catálogo', () => {
  it('classifier retorna null (sem pattern) → skipped nao_classificado', async () => {
    const { pool, classifyCalls, executor, log } = setup({ forceNull: true })
    const result = await emitReviewEvent({
      eventCode: 'review_chain_exhausted', ...BASE_INPUT,
      deps: { pool, flagResolver: async () => true, classifier: fakeClassifier(fullCatalog(), { forceNull: true }).classifier, executor, logger: log.logger },
    })
    expect(result).toEqual({ emitted: false, skipped: 'nao_classificado' })
    expect(executor.executed).toHaveLength(0)
    expect(log.eventsNamed('review_event_skipped')[0].payload).toMatchObject({ reason: 'nao_classificado' })
    void classifyCalls
  })

  it('classificação de OUTRO evento não executa ação fora do gate → classificacao_divergente', async () => {
    const catalog = fullCatalog()
    const { pool, classifyCalls, executor, log } = setup({ forceEventCode: 'review_divergent_opinions' })
    const result = await emitReviewEvent({
      eventCode: 'review_low_confidence', ...BASE_INPUT,
      deps: { pool, flagResolver: async () => true, classifier: fakeClassifier(catalog, { forceEventCode: 'review_divergent_opinions' }).classifier, executor, logger: log.logger },
    })
    expect(result).toEqual({ emitted: false, skipped: 'classificacao_divergente' })
    expect(executor.executed).toHaveLength(0)
    expect(log.eventsNamed('review_event_skipped')[0].payload).toMatchObject({ reason: 'classificacao_divergente', classifiedEventCode: 'review_divergent_opinions' })
    void classifyCalls
  })

  it('reação inativa → reacao_inativa sem execução', async () => {
    const catalog = fullCatalog()
    const reaction = catalog.reactions.find(r => r.eventId === EVENT_IDS.review_chain_exhausted)!
    reaction.active = false
    const { pool, executor, log } = setup()
    const result = await emitReviewEvent({
      eventCode: 'review_chain_exhausted', ...BASE_INPUT,
      deps: { pool, flagResolver: async () => true, classifier: fakeClassifier(catalog).classifier, executor, logger: log.logger },
    })
    expect(result).toEqual({ emitted: false, skipped: 'reacao_inativa' })
    expect(executor.executed).toHaveLength(0)
  })

  it('ação inativa → acao_inativa sem execução', async () => {
    const catalog = fullCatalog()
    catalog.actions.find(a => a.code === 'calibration_record')!.active = false
    const { pool, executor } = setup()
    const result = await emitReviewEvent({
      eventCode: 'review_outcome_regressed', ...BASE_INPUT,
      deps: { pool, flagResolver: async () => true, classifier: fakeClassifier(catalog).classifier, executor },
    })
    expect(result).toEqual({ emitted: false, skipped: 'acao_inativa' })
    expect(executor.executed).toHaveLength(0)
  })

  it('D1: ação terminal no catálogo é recusada (acao_terminal) — bloqueio só via worker_exhausted', async () => {
    const catalog = fullCatalog()
    catalog.actions.find(a => a.code === 'review_fail_open')!.isTerminal = true
    const { pool, executor, log } = setup()
    const result = await emitReviewEvent({
      eventCode: 'review_chain_exhausted', ...BASE_INPUT,
      deps: { pool, flagResolver: async () => true, classifier: fakeClassifier(catalog).classifier, executor, logger: log.logger },
    })
    expect(result).toEqual({ emitted: false, skipped: 'acao_terminal' })
    expect(executor.executed).toHaveLength(0)
    expect(log.eventsNamed('review_event_skipped')[0].level).toBe('error')
  })
})

// ---------------------------------------------------------------------------
// 5. Contrato nunca-lança (D2 fail-open)
// ---------------------------------------------------------------------------

describe('T9 ReviewEventEmitter — contrato nunca-lança', () => {
  it('classifier lança → failed classificacao com eco, sem propagação', async () => {
    const catalog = fullCatalog()
    const { pool, executor, log } = setup()
    const result = await emitReviewEvent({
      eventCode: 'review_low_confidence', ...BASE_INPUT,
      deps: { pool, flagResolver: async () => true, classifier: fakeClassifier(catalog, { throwOn: true }).classifier, executor, logger: log.logger },
    })
    expect(result).toMatchObject({ emitted: false, failed: 'classificacao' })
    if ('failed' in result && result.failed === 'classificacao') expect(result.error).toContain('injetado')
    expect(log.eventsNamed('review_event_failed')[0].payload).toMatchObject({ stage: 'classificacao' })
  })

  it('executor lança → failed execucao, sem propagação', async () => {
    const { pool, classifier, executor, log } = setup({}, { throwActionIds: [ACTION_IDS.review_second_opinion] })
    const result = await emitReviewEvent({
      eventCode: 'review_low_confidence', ...BASE_INPUT,
      deps: { pool, flagResolver: async () => true, classifier, executor, logger: log.logger },
    })
    expect(result).toMatchObject({ emitted: false, failed: 'execucao' })
    if ('failed' in result && result.failed === 'execucao') expect(result.error).toContain('review_second_opinion')
    expect(log.eventsNamed('review_event_failed')[0].payload).toMatchObject({ stage: 'execucao', actionCode: 'review_second_opinion' })
  })

  it('ação retorna success=false → failed execucao (D2: chamador decide, nada lança)', async () => {
    const { pool, classifier, executor, log } = setup({}, { failActionIds: [ACTION_IDS.chat_notify_divergence] })
    const result = await emitReviewEvent({
      eventCode: 'review_divergent_opinions', ...BASE_INPUT,
      deps: { pool, flagResolver: async () => true, classifier, executor, logger: log.logger },
    })
    expect(result).toMatchObject({ emitted: false, failed: 'execucao', error: 'falha injetada em chat_notify_divergence' })
    expect(executor.executed).toHaveLength(1)
  })

  it('sem pool e sem par classifier+executor → failed pool_indisponivel, sem throw', async () => {
    const log = loggerSpy()
    const result = await emitReviewEvent({
      eventCode: 'review_verdict_rejected', ...BASE_INPUT,
      deps: { flagResolver: async () => true, logger: log.logger },
    })
    expect(result).toMatchObject({ emitted: false, failed: 'pool_indisponivel' })
    expect(log.eventsNamed('review_event_failed')).toHaveLength(1)
  })

  it('logger quebrando no eco não derruba o emissor (invariante do módulo)', async () => {
    const catalog = fullCatalog()
    const { pool, classifier, executor } = setup()
    const boom = () => { throw new Error('logger quebrado') }
    const result = await emitReviewEvent({
      eventCode: 'review_verdict_rejected', ...BASE_INPUT,
      deps: { pool, flagResolver: async () => false, classifier: fakeClassifier(catalog).classifier, executor, logger: { info: boom, warn: boom, error: boom } },
    })
    expect(result).toEqual({ emitted: false, skipped: 'flag_desativada' })
  })

  it('input totalmente malformado (undefined campos) nunca lança', async () => {
    await expect(emitReviewEvent(undefined as never)).resolves.toMatchObject({ emitted: false, skipped: 'evento_ausente' })
    await expect(emitReviewEvent({ eventCode: 'review_chain_exhausted', deps: undefined as never })).resolves.toMatchObject({ emitted: false, skipped: 'identificadores_invalidos' })
  })
})

// ---------------------------------------------------------------------------
// 6. Inércia do caminho default (pool-only) — prova mínima sem tocar produção
// ---------------------------------------------------------------------------

describe('T9 ReviewEventEmitter — defaults construídos do pool', () => {
  it('pool-only com catálogo vazio: flag lida primeiro, classificação default → nao_classificado, sem throw', async () => {
    const pool = fakePool([
      { match: /motor_configuracoes/, handler: () => [[{ valor: '1' }]] },
      { match: /from `?motor_(events|patterns|actions|reactions)`?/i, handler: () => [[]] },
      { match: /motor_occurrences/i, handler: () => [[]] },
    ])
    const log = loggerSpy()
    const result = await emitReviewEvent({
      eventCode: 'review_chain_exhausted', ...BASE_INPUT,
      deps: { pool: pool as never, logger: log.logger },
    })
    // Gate primeiro: a 1ª query é SEMPRE a da flag.
    expect(pool.calls[0].sql).toMatch(/motor_configuracoes/)
    expect(result).toEqual({ emitted: false, skipped: 'nao_classificado' })
    expect(log.eventsNamed('review_event_skipped')).toHaveLength(1)
  })
})
