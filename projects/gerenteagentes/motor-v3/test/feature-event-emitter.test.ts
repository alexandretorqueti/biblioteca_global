// @vitest-environment node
/**
 * GF13 (task-p2-1172, subtarefa 3) — FeatureEventEmitter
 * (`src/features/feature-event-emitter.ts`): classificação pelo catálogo §8.3 e
 * execução das reações NA ORDEM, gateada por flag por evento.
 *
 * Provas (critérios da subtarefa):
 * 1. flag do evento desligada/ausente/ilegível → zero pool.query de catálogo,
 *    zero ação executada, retorno `{ emitted: false, skipped: 'flag_desativada' }`
 *    e eco `feature_event_skipped` (gate ANTES de qualquer query);
 * 2. flag ligada + catálogo seedado: cada um dos 4 eventos do §8.3 resolve
 *    exatamente o conjunto de reações e dispara as ações na ordem
 *    (spy registra 1→2, 1→2→3, 1→2→3, 1→2) numa ÚNICA emissão (modelo
 *    ordenado, não o progressivo do EventClassifier);
 * 3. falha de catálogo/SQL/execução é logada como eco estruturado e nunca
 *    propaga ao chamador;
 * 4. condition/version das reações respeitados: reação inativa, condição falsa
 *    ou sem ação válida é pulada com eco, sem quebrar a ordem das demais;
 * 5. mapeamento evento→flag (§8.3/seed 0117) e exportação de
 *    `MOTOR_FEATURES_AUTOFIX_ENABLED_FLAG` ao lado de `MOTOR_FEATURES_ENABLED_FLAG`;
 * 6. e2e com ActionExecutor + primitivas reais da subtarefa 2 sobre pool fake
 *    (fix_exhausted → feature_block → chat_notify, idempotente na reentrega).
 */
import { describe, expect, it, vi } from 'vitest'
import type { Catalog, CatalogAction, CatalogEvent, CatalogReaction } from '../src/catalog/CatalogLoader.js'
import { ActionExecutor } from '../src/executor/ActionExecutor.js'
import {
  emitFeatureEvent,
  featureFixExhaustedMarker,
  FEATURE_EVENT_FLAG_KEYS,
  type FeatureEventLoaderLike,
} from '../src/features/feature-event-emitter.js'
import { MOTOR_FEATURES_AUTOFIX_ENABLED_FLAG, MOTOR_FEATURES_ENABLED_FLAG } from '../src/features/feature-provision.js'
import { registerAllPrimitives } from '../src/primitives/index.js'
import type { MotorContext } from '../src/shared/context.js'

// ---------------------------------------------------------------------------
// Catálogo fixture — espelho fiel da seed 0117 (eventos/reações §8.3)
// ---------------------------------------------------------------------------

const ACTION_FOR: Record<string, number> = {
  feature_revoke_authorization: 911,
  feature_create_fix_task: 912,
  feature_block: 913,
  chat_notify: 914,
}

function fixtureCatalog(overrides: {
  reactions?: CatalogReaction[]
  events?: CatalogEvent[]
  actions?: CatalogAction[]
} = {}): Catalog {
  const events: CatalogEvent[] = overrides.events ?? [
    { id: 901, code: 'feature_sync_conflict', name: 'Conflito de merge', category: 'erro', scope: 'projeto', priority: 62, active: true },
    { id: 902, code: 'feature_deploy_failed_code', name: 'Falha de deploy (código)', category: 'erro', scope: 'projeto', priority: 63, active: true },
    { id: 903, code: 'feature_deploy_failed_infra', name: 'Falha de deploy (infra)', category: 'erro', scope: 'projeto', priority: 64, active: true },
    { id: 904, code: 'feature_fix_exhausted', name: 'Correção esgotada', category: 'erro', scope: 'projeto', priority: 65, active: true },
  ]
  const actions: CatalogAction[] = overrides.actions ?? [
    { id: 911, code: 'feature_revoke_authorization', name: 'Revogar autorização', description: null, primitives: [{ primitive: 'feature_revoke_authorization' }, { primitive: 'log', params: { level: 'warn', message: 'gf13_catalogo:feature_revoke_authorization' } }], onPartialFailure: 'continue', compensationActionId: null, isTerminal: false, version: 1, active: true },
    { id: 912, code: 'feature_create_fix_task', name: 'Criar tarefa de correção', description: null, primitives: [{ primitive: 'feature_create_fix_task' }, { primitive: 'log', params: { level: 'warn', message: 'gf13_catalogo:feature_create_fix_task' } }], onPartialFailure: 'continue', compensationActionId: null, isTerminal: false, version: 1, active: true },
    { id: 913, code: 'feature_block', name: 'Bloquear funcionalidade', description: null, primitives: [{ primitive: 'feature_block' }, { primitive: 'log', params: { level: 'error', message: 'gf13_catalogo:feature_block' } }], onPartialFailure: 'continue', compensationActionId: null, isTerminal: false, version: 1, active: true },
    { id: 914, code: 'chat_notify', name: 'Alertar no chat', description: null, primitives: [{ primitive: 'chat_notify' }, { primitive: 'log', params: { level: 'info', message: 'gf13_catalogo:chat_notify' } }], onPartialFailure: 'continue', compensationActionId: null, isTerminal: false, version: 1, active: true },
  ]
  const reaction = (id: number, eventId: number, occurrence: number, actionCode: string, extra: Partial<CatalogReaction> = {}): CatalogReaction => ({
    id, eventId, occurrence, actionId: ACTION_FOR[actionCode], version: 1, active: true,
    params: { flag: 'MOTOR_FEATURES_ENABLED' }, ...extra,
  })
  const reactions: CatalogReaction[] = overrides.reactions ?? [
    reaction(921, 901, 1, 'feature_create_fix_task'),
    reaction(922, 901, 2, 'chat_notify'),
    reaction(923, 902, 1, 'feature_revoke_authorization'),
    reaction(924, 902, 2, 'feature_create_fix_task'),
    reaction(925, 902, 3, 'chat_notify'),
    reaction(926, 903, 1, 'feature_revoke_authorization'),
    reaction(927, 903, 2, 'feature_block'),
    reaction(928, 903, 3, 'chat_notify'),
    reaction(929, 904, 1, 'feature_block'),
    reaction(930, 904, 2, 'chat_notify'),
  ]
  return { events, patterns: [], actions, reactions, loadedAt: new Date() }
}

// ---------------------------------------------------------------------------
// Fakes de deps
// ---------------------------------------------------------------------------

interface QueryCall { sql: string; params: unknown[] }

function fakePool(rules: Array<{ match: RegExp; handler: (sql: string, params: unknown[]) => unknown }> = []) {
  const calls: QueryCall[] = []
  return {
    calls,
    setRule(match: RegExp, handler: (sql: string, params: unknown[]) => unknown) { rules.push({ match, handler }) },
    async query(sql: string, params: readonly unknown[] = []) {
      calls.push({ sql, params: [...params] })
      const rule = rules.find(r => r.match.test(sql))
      if (!rule) throw new Error(`SQL inesperada no fake pool: ${sql.slice(0, 80)}`)
      return rule.handler(sql, params as unknown[])
    },
  }
}

type Pool = ReturnType<typeof fakePool>

function fakeLoader(catalog: Catalog, opts: { throwOn?: 'load' | 'getEventByCode' | 'getReactionsForEvent' | 'getActionById' } = {}): FeatureEventLoaderLike & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async load() {
      calls.push('load')
      if (opts.throwOn === 'load') throw new Error('catálogo fora do ar (injETADO)')
      return catalog
    },
    async getEventByCode(code) {
      calls.push(`getEventByCode:${code}`)
      if (opts.throwOn === 'getEventByCode') throw new Error('falha ao resolver evento (injetado)')
      return catalog.events.find(e => e.code === code && e.active)
    },
    async getReactionsForEvent(eventId) {
      calls.push(`getReactionsForEvent:${eventId}`)
      if (opts.throwOn === 'getReactionsForEvent') throw new Error('falha ao carregar reações (injetado)')
      return catalog.reactions.filter(r => r.eventId === eventId).sort((a, b) => a.occurrence - b.occurrence)
    },
    async getActionById(id) {
      calls.push(`getActionById:${id}`)
      if (opts.throwOn === 'getActionById') throw new Error('falha ao carregar ação (injetado)')
      return catalog.actions.find(a => a.id === id)
    },
  }
}

function fakeExecutor(catalog: Catalog, opts: { failActionIds?: number[]; throwActionIds?: number[] } = {}) {
  const executed: Array<{ actionId: number; occurrenceSpy?: number; context: MotorContext }> = []
  return {
    executed,
    async execute(actionId: number, context: MotorContext) {
      executed.push({ actionId, context })
      const action = catalog.actions.find(a => a.id === actionId)
      const actionCode = action?.code ?? `unknown_${actionId}`
      if (opts.throwActionIds?.includes(actionId)) throw new Error(`executor lançou em ${actionCode} (injetado)`)
      if (opts.failActionIds?.includes(actionId)) {
        return { actionCode, success: false, primitivesExecuted: [], error: `falha injetada em ${actionCode}`, compensated: false }
      }
      return { actionCode, success: true, primitivesExecuted: action?.primitives.map(p => p.primitive) ?? [], compensated: false }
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

// Ordem esperada por evento (§8.3): ações na sequência de occurrences.
const EXPECTED_ORDER: Record<string, string[]> = {
  feature_sync_conflict: ['feature_create_fix_task', 'chat_notify'],
  feature_deploy_failed_code: ['feature_revoke_authorization', 'feature_create_fix_task', 'chat_notify'],
  feature_deploy_failed_infra: ['feature_revoke_authorization', 'feature_block', 'chat_notify'],
  feature_fix_exhausted: ['feature_block', 'chat_notify'],
}
// Flag governante por evento (§8.3 / seed 0117 params_json.flag).
const EXPECTED_FLAG: Record<string, string> = {
  feature_sync_conflict: 'MOTOR_FEATURES_AUTOFIX_ENABLED',
  feature_deploy_failed_code: 'MOTOR_FEATURES_AUTOFIX_ENABLED',
  feature_deploy_failed_infra: 'MOTOR_FEATURES_ENABLED',
  feature_fix_exhausted: 'MOTOR_FEATURES_ENABLED',
}

function setup(catalogOverrides: Parameters<typeof fixtureCatalog>[0] = {}, executorOpts: Parameters<typeof fakeExecutor>[1] = {}, loaderOpts: Parameters<typeof fakeLoader>[1] = {}) {
  const catalog = fixtureCatalog(catalogOverrides)
  const pool = fakePool()
  const loader = fakeLoader(catalog, loaderOpts)
  const executor = fakeExecutor(catalog, executorOpts)
  const log = loggerSpy()
  return { catalog, pool, loader, executor, log }
}

// ---------------------------------------------------------------------------
// 1. Gate de flag — antes de qualquer query
// ---------------------------------------------------------------------------

describe('GF13 FeatureEventEmitter — gate de flag por evento (§8.3)', () => {
  it.each(Object.keys(EXPECTED_ORDER))('%s com flag desligada: zero pool.query, zero ação, skipped flag_desativada', async (eventCode) => {
    const { pool, loader, executor, log } = setup()
    const flagKeysSeen: string[] = []
    const result = await emitFeatureEvent({
      eventCode, funcionalidadeId: 42, batchId: 7,
      deps: {
        pool,
        flagResolver: async (key) => { flagKeysSeen.push(key); return false },
        loader, executor, logger: log.logger,
      },
    })
    expect(result).toEqual({ emitted: false, skipped: 'flag_desativada' })
    expect(pool.calls).toHaveLength(0)           // zero query — gate vem antes de tudo
    expect(loader.calls).toHaveLength(0)         // catálogo nem foi tocado
    expect(executor.executed).toHaveLength(0)    // zero ação
    expect(flagKeysSeen).toEqual([EXPECTED_FLAG[eventCode]]) // flag correta por evento
    const skipped = log.eventsNamed('feature_event_skipped')
    expect(skipped).toHaveLength(1)
    expect(skipped[0].payload).toMatchObject({ reason: 'flag_desativada', flag: EXPECTED_FLAG[eventCode], eventCode, funcionalidadeId: 42 })
  })

  it('flag ilegível (resolver lança) = desligada por contrato: no-op sem propagar', async () => {
    const { pool, loader, executor, log } = setup()
    const result = await emitFeatureEvent({
      eventCode: 'feature_deploy_failed_code', funcionalidadeId: 42,
      deps: { pool, flagResolver: async () => { throw new Error('motor_configuracoes fora do ar') }, loader, executor, logger: log.logger },
    })
    expect(result).toEqual({ emitted: false, skipped: 'flag_desativada' })
    expect(pool.calls).toHaveLength(0)
    expect(executor.executed).toHaveLength(0)
    expect(log.eventsNamed('feature_event_skipped')).toHaveLength(1)
  })

  it('sem pool e sem flagResolver: flag ilegível → flag_desativada, nunca lança', async () => {
    const log = loggerSpy()
    const result = await emitFeatureEvent({
      eventCode: 'feature_sync_conflict', funcionalidadeId: 42,
      deps: { logger: log.logger },
    })
    expect(result).toEqual({ emitted: false, skipped: 'flag_desativada' })
    expect(log.eventsNamed('feature_event_skipped')).toHaveLength(1)
  })

  it('default createGovernanceFlagResolver(pool): valor "0" só lê motor_configuracoes e para', async () => {
    const catalog = fixtureCatalog()
    const pool = fakePool([
      { match: /motor_configuracoes/, handler: () => [[{ valor: '0' }]] },
    ])
    const loader = fakeLoader(catalog)
    const executor = fakeExecutor(catalog)
    const log = loggerSpy()
    const result = await emitFeatureEvent({
      eventCode: 'feature_fix_exhausted', funcionalidadeId: 42,
      deps: { pool: pool as never, loader, executor, logger: log.logger },
    })
    expect(result).toEqual({ emitted: false, skipped: 'flag_desativada' })
    // A única query é a leitura da flag (gate); nada de catálogo/reações.
    expect(pool.calls).toHaveLength(1)
    expect(pool.calls[0].sql).toMatch(/motor_configuracoes/)
    expect(pool.calls[0].params).toEqual(['MOTOR_FEATURES_ENABLED'])
    expect(loader.calls).toHaveLength(0)
    expect(executor.executed).toHaveLength(0)
  })

  it('evento fora do mapeamento §8.3: skipped sem flag_mapeada, zero query, resolver não é chamado', async () => {
    const { pool, loader, executor, log } = setup()
    const flagResolver = vi.fn(async () => true)
    const result = await emitFeatureEvent({
      eventCode: 'deploy_failed', funcionalidadeId: 42,
      deps: { pool, flagResolver, loader, executor, logger: log.logger },
    })
    expect(result).toEqual({ emitted: false, skipped: 'evento_sem_flag_mapeada' })
    expect(flagResolver).not.toHaveBeenCalled()
    expect(pool.calls).toHaveLength(0)
    expect(loader.calls).toHaveLength(0)
    expect(executor.executed).toHaveLength(0)
    expect(log.eventsNamed('feature_event_skipped')[0].payload).toMatchObject({ reason: 'evento_sem_flag_mapeada' })
  })

  it('mapeamento de flags do emitter é exatamente o §8.3 e usa as constantes exportadas', () => {
    expect(MOTOR_FEATURES_ENABLED_FLAG).toBe('MOTOR_FEATURES_ENABLED')
    expect(MOTOR_FEATURES_AUTOFIX_ENABLED_FLAG).toBe('MOTOR_FEATURES_AUTOFIX_ENABLED')
    expect({ ...FEATURE_EVENT_FLAG_KEYS }).toEqual(EXPECTED_FLAG)
  })

  it('entrada inválida sem I/O: eventCode vazio e funcionalidadeId ilegível', async () => {
    const { pool, loader, executor, log } = setup()
    const deps = { pool, flagResolver: async () => true, loader, executor, logger: log.logger }
    expect(await emitFeatureEvent({ eventCode: '  ', funcionalidadeId: 42, deps })).toEqual({ emitted: false, skipped: 'evento_ausente' })
    expect(await emitFeatureEvent({ eventCode: 'feature_fix_exhausted', funcionalidadeId: 0, deps })).toEqual({ emitted: false, skipped: 'funcionalidade_invalida' })
    expect(await emitFeatureEvent({ eventCode: 'feature_fix_exhausted', funcionalidadeId: Number.NaN, deps })).toEqual({ emitted: false, skipped: 'funcionalidade_invalida' })
    expect(pool.calls).toHaveLength(0)
    expect(executor.executed).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// 2. Modelo ordenado — cada evento resolve o conjunto exato do §8.3 na ordem
// ---------------------------------------------------------------------------

describe('GF13 FeatureEventEmitter — reações na ordem 1→2→3 numa única emissão', () => {
  it.each(Object.entries(EXPECTED_ORDER))('%s com flag ligada dispara exatamente %j na ordem', async (eventCode, expectedCodes) => {
    const { catalog, pool, loader, executor, log } = setup()
    const result = await emitFeatureEvent({
      eventCode, funcionalidadeId: 42, batchId: 7,
      diagnostico: 'gate vermelho: vitest falhou no bloco',
      databaseTaskId: 1043, tarefaIds: [1043, 1044], projetoId: 640,
      deps: { pool, flagResolver: async () => true, loader, executor, logger: log.logger },
    })
    expect(result.emitted).toBe(true)
    if (!result.emitted) throw new Error('unreachable')

    // Ordem do spy: occurrences 1→2(→3), um único passe (modelo ordenado).
    const executedCodes = executor.executed.map(c => catalog.actions.find(a => a.id === c.actionId)?.code)
    expect(executedCodes).toEqual(expectedCodes)
    expect(result.reactions.map(r => r.occurrence)).toEqual(expectedCodes.map((_, i) => i + 1))
    expect(result.reactions.every(r => r.outcome === 'executed')).toBe(true)

    // Reações vieram do catálogo do evento (nada de classifier progressivo).
    expect(loader.calls).toContain(`getEventByCode:${eventCode}`)
    expect(loader.calls.filter(c => c.startsWith('getReactionsForEvent:'))).toHaveLength(1)

    // Contexto injetado nas primitivas via metadata (contrato pick do envelope).
    const ctx = executor.executed[0].context as MotorContext & { pool?: unknown; eventCode?: string }
    expect(ctx.metadata).toMatchObject({
      eventCode, funcionalidadeId: 42, batchId: 7,
      diagnostico: 'gate vermelho: vitest falhou no bloco',
      databaseTaskId: 1043, tarefaIds: [1043, 1044], projetoId: 640,
    })
    expect(typeof ctx.metadata?.mensagem).toBe('string')
    expect(ctx.pool).toBe(pool)

    const emitted = log.eventsNamed('feature_event_emitted')
    expect(emitted).toHaveLength(1)
    expect(emitted[0].payload).toMatchObject({
      eventCode, funcionalidadeId: 42, batchId: 7, flag: EXPECTED_FLAG[eventCode],
      executed: expectedCodes.length, failed: 0, skipped: 0,
    })
    // Sem flag desligada não há eco de falha nem de skip global.
    expect(log.eventsNamed('feature_event_failed')).toHaveLength(0)
  })

  it('flag certa por evento: AUTOFIX governa sync_conflict/deploy_code mesmo com ENABLED desligada (e vice-versa)', async () => {
    for (const [eventCode, onKey] of [
      ['feature_sync_conflict', 'MOTOR_FEATURES_AUTOFIX_ENABLED'],
      ['feature_deploy_failed_code', 'MOTOR_FEATURES_AUTOFIX_ENABLED'],
      ['feature_deploy_failed_infra', 'MOTOR_FEATURES_ENABLED'],
      ['feature_fix_exhausted', 'MOTOR_FEATURES_ENABLED'],
    ] as const) {
      const { pool, loader, executor, log } = setup()
      const result = await emitFeatureEvent({
        eventCode, funcionalidadeId: 1,
        deps: { pool, flagResolver: async key => key === onKey, loader, executor, logger: log.logger },
      })
      expect(result.emitted, eventCode).toBe(true)

      const off = setup()
      const skipped = await emitFeatureEvent({
        eventCode, funcionalidadeId: 1,
        deps: { pool: off.pool, flagResolver: async () => false, loader: off.loader, executor: off.executor, logger: off.log.logger },
      })
      expect(skipped).toEqual({ emitted: false, skipped: 'flag_desativada' })
    }
  })
})

// ---------------------------------------------------------------------------
// 3. Resiliência — falha nunca propaga; pulos respeitam condição/ordem
// ---------------------------------------------------------------------------

describe('GF13 FeatureEventEmitter — falhas viram eco, ordem não quebra', () => {
  it('catálogo indisponível (load lança): feature_event_failed, sem throw, zero ação', async () => {
    const { pool, executor, log } = setup({}, {}, { throwOn: 'load' })
    const loader = fakeLoader(fixtureCatalog(), { throwOn: 'load' })
    const result = await emitFeatureEvent({
      eventCode: 'feature_deploy_failed_infra', funcionalidadeId: 42,
      deps: { pool, flagResolver: async () => true, loader, executor, logger: log.logger },
    })
    expect(result).toMatchObject({ emitted: false, failed: 'catalogo' })
    expect(executor.executed).toHaveLength(0)
    const failed = log.eventsNamed('feature_event_failed')
    expect(failed).toHaveLength(1)
    expect(failed[0].payload).toMatchObject({ stage: 'catalogo', eventCode: 'feature_deploy_failed_infra' })
  })

  it('evento presente no catálogo mas sem reação no catálogo: skipped evento_nao_encontrado / sem_reacoes_ativas', async () => {
    const missing = setup()
    const r1 = await emitFeatureEvent({
      eventCode: 'feature_fix_exhausted', funcionalidadeId: 42,
      deps: { pool: missing.pool, flagResolver: async () => true, loader: missing.loader, executor: missing.executor, logger: missing.log.logger },
    })
    expect(r1.emitted).toBe(true) // fixture padrão tem reações; sanity

    const noEvents = setup({ events: [] })
    const r2 = await emitFeatureEvent({
      eventCode: 'feature_sync_conflict', funcionalidadeId: 42,
      deps: { pool: noEvents.pool, flagResolver: async () => true, loader: noEvents.loader, executor: noEvents.executor, logger: noEvents.log.logger },
    })
    expect(r2).toEqual({ emitted: false, skipped: 'evento_nao_encontrado' })
    expect(noEvents.executor.executed).toHaveLength(0)

    const noReactions = setup({ reactions: [] })
    const r3 = await emitFeatureEvent({
      eventCode: 'feature_sync_conflict', funcionalidadeId: 42,
      deps: { pool: noReactions.pool, flagResolver: async () => true, loader: noReactions.loader, executor: noReactions.executor, logger: noReactions.log.logger },
    })
    expect(r3).toEqual({ emitted: false, skipped: 'sem_reacoes_ativas' })
    expect(noReactions.executor.executed).toHaveLength(0)
  })

  it('reação inativa, condition falsa e ação inexistente são puladas com eco sem quebrar a ordem', async () => {
    // deploy_failed_code: occ 1 inativa, occ 2 condition falsa, occ 3 ação removida.
    const reactions = fixtureCatalog().reactions.map(r => {
      if (r.id === 923) return { ...r, active: false }
      if (r.id === 924) return { ...r, condition: { field: 'batchId', op: 'eq', value: 999 } }
      return r
    })
    const catalog = fixtureCatalog({ reactions })
    const pool = fakePool()
    const loader = fakeLoader(catalog)
    const executor = fakeExecutor(catalog)
    const log = loggerSpy()
    const result = await emitFeatureEvent({
      eventCode: 'feature_deploy_failed_code', funcionalidadeId: 42, batchId: 7,
      deps: { pool, flagResolver: async () => true, loader, executor, logger: log.logger },
    })
    expect(result.emitted).toBe(true)
    if (!result.emitted) throw new Error('unreachable')

    // Ordem 1→2→3 preservada nos outcomes, com pulos discriminados.
    expect(result.reactions.map(r => [r.occurrence, r.outcome, r.skipped ?? null])).toEqual([
      [1, 'skipped', 'reacao_inativa'],
      [2, 'skipped', 'condicao_falsa'],
      [3, 'executed', null],
    ])
    // Somente a reação 3 (chat_notify) executou, na posição 3 da sequência.
    expect(executor.executed.map(e => e.actionId)).toEqual([ACTION_FOR.chat_notify])

    const skipped = log.eventsNamed('feature_event_skipped')
    expect(skipped.map(e => e.payload.reason)).toEqual(expect.arrayContaining(['reacao_inativa', 'condicao_falsa']))
    expect(skipped.every(e => e.payload.eventCode === 'feature_deploy_failed_code')).toBe(true)

    // Ação inexistente: reação apontando para id órfão pula com eco próprio.
    const orphan = fixtureCatalog({ reactions: [
      { id: 941, eventId: 904, occurrence: 1, actionId: 999, version: 1, active: true },
      { id: 942, eventId: 904, occurrence: 2, actionId: ACTION_FOR.chat_notify, version: 1, active: true },
    ] })
    const s2 = setup({ reactions: orphan.reactions, events: [{ id: 904, code: 'feature_fix_exhausted', name: '', category: 'erro', scope: 'projeto', priority: 65, active: true }] })
    const r2 = await emitFeatureEvent({
      eventCode: 'feature_fix_exhausted', funcionalidadeId: 42,
      deps: { pool: s2.pool, flagResolver: async () => true, loader: s2.loader, executor: s2.executor, logger: s2.log.logger },
    })
    expect(r2.emitted).toBe(true)
    if (!r2.emitted) throw new Error('unreachable')
    expect(r2.reactions.map(r => [r.occurrence, r.outcome, r.skipped])).toEqual([
      [1, 'skipped', 'acao_nao_encontrada'],
      [2, 'executed', undefined],
    ])
    expect(s2.executor.executed.map(e => e.actionId)).toEqual([ACTION_FOR.chat_notify])
    expect(s2.log.eventsNamed('feature_event_skipped').some(e => e.payload.reason === 'acao_nao_encontrada')).toBe(true)
  })

  it('reação com ação marcada inativa no catálogo pula com eco acao_inativa', async () => {
    const actions = fixtureCatalog().actions.map(a => a.id === ACTION_FOR.feature_block ? { ...a, active: false } : a)
    const { pool, executor, log } = setup()
    const loader = fakeLoader(fixtureCatalog({ actions }))
    const result = await emitFeatureEvent({
      eventCode: 'feature_fix_exhausted', funcionalidadeId: 42,
      deps: { pool, flagResolver: async () => true, loader, executor, logger: log.logger },
    })
    expect(result.emitted).toBe(true)
    if (!result.emitted) throw new Error('unreachable')
    expect(result.reactions.map(r => [r.occurrence, r.outcome, r.skipped])).toEqual([
      [1, 'skipped', 'acao_inativa'],
      [2, 'executed', undefined],
    ])
    expect(executor.executed.map(e => e.actionId)).toEqual([ACTION_FOR.chat_notify])
    expect(log.eventsNamed('feature_event_skipped').some(e => e.payload.reason === 'acao_inativa')).toBe(true)
  })

  it('falha de execução em uma ação: eco feature_event_failed, demais continuam na ordem, emitter não lança', async () => {
    const catalog = fixtureCatalog()
    const pool = fakePool()
    const loader = fakeLoader(catalog)
    // occ 2 lança (throw) e occ... usa dois cenários na mesma emissão:
    // deploy_failed_code: 1 falha (success=false), 2 lança, 3 executa normal.
    const executor = fakeExecutor(catalog, { failActionIds: [ACTION_FOR.feature_revoke_authorization], throwActionIds: [ACTION_FOR.feature_create_fix_task] })
    const log = loggerSpy()
    const result = await emitFeatureEvent({
      eventCode: 'feature_deploy_failed_code', funcionalidadeId: 42, batchId: 7,
      deps: { pool, flagResolver: async () => true, loader, executor, logger: log.logger },
    })
    expect(result.emitted).toBe(true)
    if (!result.emitted) throw new Error('unreachable')
    expect(result.reactions.map(r => [r.occurrence, r.outcome])).toEqual([[1, 'failed'], [2, 'failed'], [3, 'executed']])
    expect(executor.executed.map(e => e.actionId)).toEqual([
      ACTION_FOR.feature_revoke_authorization,
      ACTION_FOR.feature_create_fix_task,
      ACTION_FOR.chat_notify,
    ]) // ordem 1→2→3 respeitada apesar das falhas
    const failed = log.eventsNamed('feature_event_failed')
    expect(failed).toHaveLength(2)
    expect(failed.map(f => f.payload.actionCode)).toEqual(['feature_revoke_authorization', 'feature_create_fix_task'])
    expect(log.eventsNamed('feature_event_emitted')[0].payload).toMatchObject({ failed: 2, executed: 1 })
  })

  it('SQL quebrada com primitivas reais: executor degrada via continue e o emitter nunca lança', async () => {
    // E2e parcial: ActionExecutor real com primitivas reais sobre pool que recusa
    // toda SQL. O handler do envelope captura a falha (success=false) e a ação é
    // 'continue' (seed 0117) — a emissão termina sem exceção para o chamador.
    const catalog = fixtureCatalog()
    const pool = fakePool([]) // qualquer SQL → throw "SQL inesperada"
    const loader = fakeLoader(catalog)
    const dbStub = {} as never
    const executor = new ActionExecutor(dbStub, loader as never)
    registerAllPrimitives(executor)
    const log = loggerSpy()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const result = await emitFeatureEvent({
        eventCode: 'feature_fix_exhausted', funcionalidadeId: 42, databaseTaskId: 1043,
        deps: { pool: pool as never, flagResolver: async () => true, loader, executor, logger: log.logger },
      })
      // Nenhuma exceção chegou até aqui; a SQL foi tentada (falhou) e a ordem
      // 1→2 foi percorrida integralmente (continue não aborta a cadeia).
      expect(result.emitted).toBe(true)
      if (!result.emitted) throw new Error('unreachable')
      expect(result.reactions.map(r => r.outcome)).toEqual(['executed', 'executed'])
      expect(pool.calls.length).toBeGreaterThan(0) // tentou, falhou, não derrubou ninguém
      expect(log.eventsNamed('feature_event_emitted')).toHaveLength(1)
    } finally {
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it('sem pool e sem loader/executor com flag ligada: failed pool_indisponivel, nunca lança', async () => {
    const log = loggerSpy()
    const result = await emitFeatureEvent({
      eventCode: 'feature_sync_conflict', funcionalidadeId: 42,
      deps: { flagResolver: async () => true, logger: log.logger },
    })
    expect(result).toMatchObject({ emitted: false, failed: 'pool_indisponivel' })
    expect(log.eventsNamed('feature_event_failed')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// 4. E2E com executor/primitivas reais — fix_exhausted envelope GF13
// ---------------------------------------------------------------------------

describe('GF13 FeatureEventEmitter — e2e catálogo→ActionExecutor→primitivas reais', () => {
  const header = (affectedRows: number, insertId = 0) => [{ affectedRows, insertId }]
  const rows = (rowsValue: unknown[]) => [rowsValue]

  function realStack(pool: Pool) {
    const catalog = fixtureCatalog()
    const loader = fakeLoader(catalog)
    const executor = new ActionExecutor({} as never, loader as never)
    registerAllPrimitives(executor)
    const log = loggerSpy()
    return { loader, executor, log, pool }
  }

  it('feature_fix_exhausted: bloqueio da funcionalidade e alerta dedupado na ordem 1→2', async () => {
    const pool = fakePool([
      { match: /SELECT id FROM bloqueios/, handler: () => rows([]) },
      { match: /INSERT INTO bloqueios/, handler: () => header(1, 5501) },
      { match: /INSERT INTO tarefa_chats/, handler: () => header(1, 7701) },
    ])
    const { loader, executor, log } = realStack(pool)
    const result = await emitFeatureEvent({
      eventCode: 'feature_fix_exhausted', funcionalidadeId: 42,
      databaseTaskId: 1043, diagnostico: 'correção esgotou as tentativas (worker_exhausted na tarefa de fix)',
      deps: { pool: pool as never, flagResolver: async () => true, loader, executor, logger: log.logger },
    })
    expect(result.emitted).toBe(true)
    if (!result.emitted) throw new Error('unreachable')
    expect(result.reactions.map(r => [r.occurrence, r.outcome])).toEqual([[1, 'executed'], [2, 'executed']])

    // SQL na ordem canônica §8.3 (bloqueio antes do alerta).
    const bloqueioInsert = pool.calls.find(c => /INSERT INTO bloqueios/.test(c.sql))
    const chatInsert = pool.calls.find(c => /INSERT INTO tarefa_chats/.test(c.sql))
    expect(bloqueioInsert).toBeTruthy()
    expect(chatInsert).toBeTruthy()
    expect(pool.calls.indexOf(bloqueioInsert!)).toBeLessThan(pool.calls.indexOf(chatInsert!))
    expect(bloqueioInsert!.params).toEqual([42, 'feature_fix_exhausted', 'motor-v3:feature:42', expect.any(String)])
    expect(String(chatInsert!.params[1])).toContain('[motor-v3:feature-fix-exhausted:42]')

    // Marcador é determinístico e exported para testes/wiring.
    expect(featureFixExhaustedMarker(42)).toBe('[motor-v3:feature-fix-exhausted:42]')
    expect(featureFixExhaustedMarker(42, 7)).toBe('[motor-v3:feature-fix-exhausted:42:7]')

    expect(log.eventsNamed('feature_event_emitted')).toHaveLength(1)
    expect(log.eventsNamed('feature_event_failed')).toHaveLength(0)
  })

  it('reentrega do mesmo evento é idempotente (dedup de bloqueio e de chat), ordem preservada', async () => {
    let bloqueiosAtivos: unknown[] = []
    let mensagensInsertadas = 0
    const pool = fakePool([
      { match: /SELECT id FROM bloqueios/, handler: () => rows(bloqueiosAtivos) },
      {
        match: /INSERT INTO bloqueios/,
        handler: () => { bloqueiosAtivos = [{ id: 5501 }]; return header(1, 5501) },
      },
      {
        match: /INSERT INTO tarefa_chats/,
        handler: () => { mensagensInsertadas += 1; return mensagensInsertadas === 1 ? header(1, 7701) : header(0, 0) },
      },
    ])
    const { loader, executor, log } = realStack(pool)
    const args = {
      eventCode: 'feature_fix_exhausted', funcionalidadeId: 42, databaseTaskId: 1043,
      deps: { pool: pool as never, flagResolver: async () => true, loader, executor, logger: log.logger } as const,
    }
    const first = await emitFeatureEvent(args)
    const second = await emitFeatureEvent(args)
    expect(first.emitted && second.emitted).toBe(true)
    // Um único INSERT de bloqueio e dedup silencioso na segunda passada.
    expect(pool.calls.filter(c => /INSERT INTO bloqueios/.test(c.sql))).toHaveLength(1)
    expect(pool.calls.filter(c => /INSERT INTO tarefa_chats/.test(c.sql))).toHaveLength(2) // LIKE dedup → 0 rows na 2ª
    expect(second.emitted && second.reactions.every(r => r.outcome === 'executed')).toBe(true)
    expect(log.eventsNamed('feature_event_failed')).toHaveLength(0)
  })

  it('feature_deploy_failed_infra (e2e): revoga autorização, bloqueia e alerta — 1→2→3', async () => {
    const pool = fakePool([
      { match: /UPDATE funcionalidades SET deploy_autorizado=0/, handler: () => header(1) },
      { match: /SELECT id FROM bloqueios/, handler: () => rows([]) },
      { match: /INSERT INTO bloqueios/, handler: () => header(1, 5502) },
      { match: /INSERT INTO tarefa_chats/, handler: () => header(1, 7702) },
    ])
    const { loader, executor, log } = realStack(pool)
    const result = await emitFeatureEvent({
      eventCode: 'feature_deploy_failed_infra', funcionalidadeId: 42, batchId: 77,
      databaseTaskId: 1043, diagnostico: 'host caiu no meio do blue-green', classe: 'infraestrutura',
      deps: { pool: pool as never, flagResolver: async key => key === 'MOTOR_FEATURES_ENABLED', loader, executor, logger: log.logger },
    })
    expect(result.emitted).toBe(true)
    if (!result.emitted) throw new Error('unreachable')
    expect(result.reactions.map(r => [r.occurrence, r.outcome])).toEqual([[1, 'executed'], [2, 'executed'], [3, 'executed']])
    const sqls = pool.calls.map(c => c.sql)
    expect(sqls.findIndex(s => /UPDATE funcionalidades/.test(s)))
      .toBeLessThan(sqls.findIndex(s => /INSERT INTO bloqueios/.test(s)))
    expect(sqls.findIndex(s => /INSERT INTO bloqueios/.test(s)))
      .toBeLessThan(sqls.findIndex(s => /INSERT INTO tarefa_chats/.test(s)))
    // Âncora GF12 para o alerta de falha de deploy (funcionalidade+batch).
    const chat = pool.calls.find(c => /INSERT INTO tarefa_chats/.test(c.sql))
    expect(String(chat!.params[1])).toContain('[motor-v3:feature-deploy-failed:42:77]')
    expect(log.eventsNamed('feature_event_emitted')).toHaveLength(1)
  })
})
