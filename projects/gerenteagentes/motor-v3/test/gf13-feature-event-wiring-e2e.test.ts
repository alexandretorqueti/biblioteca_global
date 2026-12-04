/**
 * GF13 (subtarefa 4) — wiring E2E do FeatureEventEmitter nos dois pontos
 * preparados: GF8 (conflito da varredura, `DeployConsumer`) e GF12 (falha
 * definitiva de lote vinculado, `DeployRepository.completeBatch`).
 *
 * Este arquivo NÃO testa o emitter isolado (suíte própria:
 * `feature-event-emitter.test.ts`) nem os efeitos diretos da GF12/GF8 (já
 * cobertos por `gf12-block-deploy-failure-e2e` / `deploy-consumer-*`). Ele
 * prova as invariantes do WIRING, com a pilha real (emissor default →
 * flagResolver lendo `motor_configuracoes` → primitivas reais da T2 sobre um
 * pool stateful):
 *
 *  1. Emissão exatamente 1× por falha/conflito, SEMPRE pós-commit
 *     (rollback, early-return e caminho transitório nunca emitem);
 *  2. Ordem de reações §8.3 respeitada (code: revoke→fix→chat;
 *     infra: revoke→block→chat; sync: fix→chat);
 *  3. Idempotência com AUTOFIX ligada — nenhum duplicate de tarefa de
 *     correção (external_id), bloqueio (SELECT ativo) ou chat (âncora);
 *     revogação condicionada roda 2× mas só a primeira afeta 1 linha;
 *  4. Flags desligadas = zero efeito: nenhuma query de catálogo/primitiva,
 *     efeitos idênticos aos herdados da GF12/GF8;
 *  5. Emissor nunca derruba deploy/varredura/alerta — throw injetado vira
 *     eco `feature_event_emit_failed`, retorno intacto.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'
import { ActionExecutor } from '../src/executor/ActionExecutor.js'
import { registerAllPrimitives } from '../src/primitives/index.js'
import type { Catalog, CatalogAction, CatalogEvent, CatalogReaction } from '../src/catalog/CatalogLoader.js'
import type { FeatureEventLoaderLike } from '../src/features/feature-event-emitter.js'
import { featureSyncConflictMarker } from '../src/features/feature-sync-alert.js'
import type { FeatureSyncConflictAlert } from '../src/features/feature-sync-exec.js'
import { markerAlertaFalhaDeployBloco } from '../src/deploy/block-failure.js'

const BATCH = 'batch-gf13-1'
const FN_ID = 77
const BASE = 'base-desenvolvimento'
const MERGE_SHA = 'm'.repeat(40)
const FIX_EXTERNAL_ID = `deployfix-${BATCH}`
const CODE_REASON = 'Gate pre_deploy do commit composto falhou (vitest)'
const INFRA_REASON = 'script blue-green informou falha'

const AUTOFIX_FLAG = 'MOTOR_FEATURES_AUTOFIX_ENABLED'
const ENABLED_FLAG = 'MOTOR_FEATURES_ENABLED'

// ---------------------------------------------------------------------------
// Estado do "banco" — roteador SQL stateful (dedups reais, contadores)
// ---------------------------------------------------------------------------

interface FixRequest {
  external_id: string; task_id: number; projeto_id: number; status: string
  requested_at: Date; started_at: Date
}

interface St {
  fn: { id: number; slug: string; base_branch: string; deploy_autorizado: 0 | 1 }
  requests: FixRequest[]
  batchStatus: string
  linked: boolean
  flags: Record<string, string>
  tarefas: Array<{ id: number; external_id: string; projeto_id: number; funcionalidade_id: number }>
  bloqueios: Array<{ id: number; funcionalidade_id: number | null; tarefa_id: number | null; block_reason: string; block_command: string; resolved_at: Date | null }>
  chats: Array<{ id: number; tarefa_id: number; texto: string }>
  outbox: Array<{ params: unknown[] }>
  queries: Array<{ sql: string; params: unknown[]; via: 'pool' | 'conn' }>
  revokeCalls: number
  revokeAffected: number
  throwOnFlags: boolean
  throwOnOutbox: boolean
}

function seedState(overrides: Partial<Pick<St, 'flags' | 'linked' | 'batchStatus'>> = {}): St {
  const now = new Date('2026-12-04T10:00:00Z')
  return {
    fn: { id: FN_ID, slug: 'revisao-analista', base_branch: BASE, deploy_autorizado: 1 },
    requests: [
      { external_id: 'gf13-a', task_id: 101, projeto_id: 9, status: 'running', requested_at: now, started_at: now },
      { external_id: 'gf13-b', task_id: 102, projeto_id: 9, status: 'running', requested_at: now, started_at: now },
    ],
    batchStatus: overrides.batchStatus ?? 'running',
    linked: overrides.linked ?? true,
    flags: overrides.flags ?? {},
    tarefas: [],
    bloqueios: [],
    chats: [],
    outbox: [],
    queries: [],
    revokeCalls: 0,
    revokeAffected: 0,
    throwOnFlags: false,
    throwOnOutbox: false,
  }
}

const norm = (sql: string): string => sql.toLowerCase().replace(/\s+/g, ' ').trim()

let idSeq = 5000
const nextId = (): number => ++idSeq

/**
 * Roteador SQL: mapeia cadaStatement real do fluxo (completeBatch GF12,
 * emissor/primitivas GF13, alerta GF8) para o estado mutável `st`. Fallback
 * tolerante (SELECT → [], demais → header zero) para SQLs periféricos
 * (realtime best-effort, pending dispatches) — todos ficam registrados em
 * `st.queries` e as asserções contam fragmentos exatos.
 */
function route(st: St, sql: string, params: readonly unknown[], via: 'pool' | 'conn'): unknown {
  const n = norm(sql)
  st.queries.push({ sql: n, params: [...params], via })

  if (n.startsWith('select valor from motor_configuracoes')) {
    if (st.throwOnFlags) throw new Error('motor_configuracoes ilegível (simulado)')
    const key = String(params[0])
    return st.flags[key] !== undefined ? [[{ valor: st.flags[key] }], []] : [[], []]
  }
  if (n.startsWith('update deploy_batches set status=')) {
    const prev = st.batchStatus
    st.batchStatus = String(params[0])
    return [{ affectedRows: prev === 'pending' || prev === 'running' ? 1 : 0, insertId: 0 }]
  }
  if (n.includes('from deploy_requests dr inner join tarefas t on t.id=dr.tarefa_id inner join deploy_batches db')) {
    const rows = st.requests.map(r => ({
      external_id: r.external_id, task_id: r.task_id, requested_at: r.requested_at, started_at: r.started_at,
      batch_funcionalidade_id: st.linked ? st.fn.id : null,
      batch_expected_commit: MERGE_SHA, projeto_id: r.projeto_id,
    }))
    return [rows, []]
  }
  if (n.startsWith('update funcionalidades set deploy_autorizado=0')) {
    st.revokeCalls++
    if (st.fn.deploy_autorizado === 1) {
      st.fn.deploy_autorizado = 0
      st.revokeAffected += 1
      return [{ affectedRows: 1, insertId: 0 }]
    }
    return [{ affectedRows: 0, insertId: 0 }]
  }
  if (n.startsWith('select slug,base_branch from funcionalidades where id=')) {
    return [[{ slug: st.fn.slug, base_branch: st.fn.base_branch }], []]
  }
  if (n.startsWith('select id from bloqueios where funcionalidade_id=')) {
    const hit = st.bloqueios.find(b => b.funcionalidade_id === Number(params[0])
      && b.block_command === String(params[1]) && b.resolved_at === null)
    return hit ? [[{ id: hit.id }], []] : [[], []]
  }
  if (n.startsWith('insert into bloqueios (tarefa_id,subtarefa_id,funcionalidade_id')) {
    const id = nextId()
    st.bloqueios.push({
      id, funcionalidade_id: Number(params[0]), tarefa_id: null,
      block_reason: String(params[1]), block_command: String(params[2]), resolved_at: null,
    })
    return [{ affectedRows: 1, insertId: id }]
  }
  if (n.startsWith('insert into bloqueios (tarefa_id,subtarefa_id,block_reason')) {
    // Caminho LEGADO avulso: INSERT..SELECT um bloqueio por tarefa membro.
    const command = String(params[0])
    for (const r of st.requests) {
      st.bloqueios.push({ id: nextId(), funcionalidade_id: null, tarefa_id: r.task_id, block_reason: 'deploy_failed', block_command: command, resolved_at: null })
    }
    return [{ affectedRows: st.requests.length, insertId: 0 }]
  }
  if (n.includes("update deploy_requests set status='pending', batch_id=null")) {
    const running = st.requests.filter(r => r.status === 'running')
    for (const r of running) r.status = 'pending'
    return [{ affectedRows: running.length, insertId: 0 }]
  }
  if (n.startsWith('update deploy_requests set status=')) {
    const running = st.requests.filter(r => r.status === 'running')
    for (const r of running) r.status = 'failed'
    return [{ affectedRows: running.length, insertId: 0 }]
  }
  if (n.includes('from task_runtime_facts')) {
    return [[{ merge_commit_sha: MERGE_SHA }], []]
  }
  if (n.startsWith('insert into tarefas (external_id,projeto_id,titulo')) {
    const externalId = String(params[0])
    if (st.tarefas.some(t => t.external_id === externalId)) return [{ affectedRows: 0, insertId: 0 }]
    const id = nextId()
    st.tarefas.push({ id, external_id: externalId, projeto_id: Number(params[1]), funcionalidade_id: Number(params[4]) })
    return [{ affectedRows: 1, insertId: id }]
  }
  if (n.startsWith('insert into tarefa_chats')) {
    const taskId = Number(params[0])
    const marker = String(params[3]).replace(/^%+|%+$/g, '')
    if (st.chats.some(c => c.tarefa_id === taskId && c.texto.includes(marker))) return [{ affectedRows: 0, insertId: 0 }]
    const id = nextId()
    st.chats.push({ id, tarefa_id: taskId, texto: String(params[1]) })
    return [{ affectedRows: 1, insertId: id }]
  }
  if (n.startsWith('insert into motor_outbox')) {
    if (st.throwOnOutbox) throw new Error('outbox indisponível (simulado)')
    st.outbox.push({ params: [...params] })
    return [{ affectedRows: 1, insertId: nextId() }]
  }
  if (n.startsWith('select id from tarefas where external_id = ? limit 1')) {
    const hit = st.requests.find(r => r.external_id === String(params[0]))
    return hit ? [[{ id: hit.task_id }], []] : [[], []]
  }
  if (n.startsWith('update motor_deploy_lock')) return [{ affectedRows: 1, insertId: 0 }]
  // Periféricos (pending dispatches, realtime, locks internos): tolerados.
  if (n.startsWith('select') || n.startsWith('with') || /\bfrom\b/.test(n)) return [[], []]
  return [{ affectedRows: 0, insertId: 0 }]
}

/** Pool mysql2-compatível com conexão única (transações roteadas no estado). */
function makeStatefulPool(st: St) {
  const conn = {
    async beginTransaction() { st.queries.push({ sql: 'TX BEGIN', params: [], via: 'conn' }) },
    async commit() { st.queries.push({ sql: 'TX COMMIT', params: [], via: 'conn' }) },
    async rollback() { st.queries.push({ sql: 'TX ROLLBACK', params: [], via: 'conn' }) },
    release() { st.queries.push({ sql: 'TX RELEASE', params: [], via: 'conn' }) },
    query: async (sql: string, params: readonly unknown[] = []) => route(st, sql, params, 'conn'),
  }
  return {
    query: async (sql: string, params: readonly unknown[] = []) => route(st, sql, params, 'pool'),
    getConnection: async () => conn,
  }
}

// ---------------------------------------------------------------------------
// Catálogo seed 0117 (espelho) + loader/executor reais sobre pool stateful
// ---------------------------------------------------------------------------

const ACTION_FOR: Record<string, number> = {
  feature_revoke_authorization: 911,
  feature_create_fix_task: 912,
  feature_block: 913,
  chat_notify: 914,
}

function fixtureCatalog(): Catalog {
  const events: CatalogEvent[] = [
    { id: 901, code: 'feature_sync_conflict', name: 'Conflito de merge', category: 'erro', scope: 'projeto', priority: 62, active: true },
    { id: 902, code: 'feature_deploy_failed_code', name: 'Falha de deploy (código)', category: 'erro', scope: 'projeto', priority: 63, active: true },
    { id: 903, code: 'feature_deploy_failed_infra', name: 'Falha de deploy (infra)', category: 'erro', scope: 'projeto', priority: 64, active: true },
    { id: 904, code: 'feature_fix_exhausted', name: 'Correção esgotada', category: 'erro', scope: 'projeto', priority: 65, active: true },
  ]
  const action = (id: number, code: string, primitive: string): CatalogAction => ({
    id, code, name: code, description: null,
    primitives: [{ primitive }, { primitive: 'log', params: { level: 'warn', message: `gf13_wiring:${code}` } }],
    onPartialFailure: 'continue', compensationActionId: null, isTerminal: false, version: 1, active: true,
  })
  const actions: CatalogAction[] = [
    action(911, 'feature_revoke_authorization', 'feature_revoke_authorization'),
    action(912, 'feature_create_fix_task', 'feature_create_fix_task'),
    action(913, 'feature_block', 'feature_block'),
    action(914, 'chat_notify', 'chat_notify'),
  ]
  const reaction = (id: number, eventId: number, occurrence: number, actionCode: string): CatalogReaction => ({
    id, eventId, occurrence, actionId: ACTION_FOR[actionCode], version: 1, active: true,
    params: { flag: occurrence === 1 ? ENABLED_FLAG : AUTOFIX_FLAG },
  })
  const reactions: CatalogReaction[] = [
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

function fakeLoader(catalog: Catalog): FeatureEventLoaderLike & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async load() { calls.push('load') },
    async getEventByCode(code: string) { calls.push(`event:${code}`); return catalog.events.find(e => e.code === code && e.active) },
    async getReactionsForEvent(eventId: number) { calls.push(`reactions:${eventId}`); return catalog.reactions.filter(r => r.eventId === eventId && r.active !== false) },
    async getActionById(id: number) { calls.push(`action:${id}`); return catalog.actions.find(a => a.id === id) },
  }
}

/** Pilha real: ActionExecutor + primitivas da T2 (db nunca usado pelos handlers). */
function makeRealStack(): { loader: ReturnType<typeof fakeLoader>; executor: ActionExecutor } {
  const loader = fakeLoader(fixtureCatalog())
  const executor = new ActionExecutor({} as never, loader as never)
  registerAllPrimitives(executor)
  return { loader, executor }
}

// ---------------------------------------------------------------------------
// ecos de console (JSON estruturado) e índices de query
// ---------------------------------------------------------------------------

interface Echo { event: string; [key: string]: unknown }

function captureConsole() {
  const echoes: Echo[] = []
  const push = (level: 'log' | 'warn' | 'error') => (...args: unknown[]) => {
    void level
    const raw = args.map(a => (typeof a === 'string' ? a : '')).join(' ')
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && typeof (parsed as Echo).event === 'string') echoes.push(parsed as Echo)
    } catch { /* linha não-JSON (logger de primitiva/texto): fora do escopo */ }
  }
  const spies = [
    vi.spyOn(console, 'log').mockImplementation(push('log')),
    vi.spyOn(console, 'warn').mockImplementation(push('warn')),
    vi.spyOn(console, 'error').mockImplementation(push('error')),
  ]
  return {
    of: (event: string) => echoes.filter(e => e.event === event),
    restore: () => spies.forEach(s => s.mockRestore()),
  }
}

const indexOfQuery = (st: St, predicate: (q: { sql: string }) => boolean): number =>
  st.queries.findIndex(q => predicate(q))

let console_ : ReturnType<typeof captureConsole> | null = null
afterEach(() => { console_?.restore(); console_ = null; vi.restoreAllMocks() })

// ---------------------------------------------------------------------------
// PARTE A — GF12: `DeployRepository.completeBatch` (lote vinculado, falha)
// ---------------------------------------------------------------------------

function sourceMessage(executionId: string): QueueMessage {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'gf13-a', executionId,
    payload: { batchId: BATCH, status: 'failed' },
  })
}

async function runCompleteBatch(st: St, deps: Record<string, unknown> = {}, reason: string | null = CODE_REASON) {
  const pool = makeStatefulPool(st)
  const repository = new DeployRepository(pool as never, '/wt-gf13', deps as never)
  return repository.completeBatch(BATCH, false, reason, sourceMessage(`gf13-exec-${Math.random()}`))
}

describe('GF13 wiring — GF12 completeBatch (falha definitiva de lote vinculado)', () => {
  it('classe código com AUTOFIX LIGADA: 1 emissão pós-commit, reações 1→2→3 na ordem, zero duplicação', async () => {
    const st = seedState({ flags: { [AUTOFIX_FLAG]: 'true' } })
    const { loader, executor } = makeRealStack()
    console_ = captureConsole()

    const taskIds = await runCompleteBatch(st, { featureEventDeps: { loader, executor } })
    expect(taskIds).toEqual(['gf13-a', 'gf13-b'])

    // exatamente 1 emissão do evento da classe
    const emitted = console_.of('feature_event_emitted')
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.eventCode).toBe('feature_deploy_failed_code')
    expect(emitted[0]!.funcionalidadeId).toBe(FN_ID)
    expect(emitted[0]!.batchId).toBe(BATCH)

    // ordem canônica §8.3: revoke → create_fix_task → chat_notify, todas executadas
    const reactions = emitted[0]!.reactions as Array<{ occurrence: number; actionCode: string; outcome: string }>
    expect(reactions.map(r => r.actionCode)).toEqual([
      'feature_revoke_authorization', 'feature_create_fix_task', 'chat_notify',
    ])
    expect(reactions.map(r => r.occurrence)).toEqual([1, 2, 3])
    expect(reactions.every(r => r.outcome === 'executed')).toBe(true)

    // pós-commit, sem rollback: a 1ª leitura de flag vem DEPOIS do COMMIT
    const commitIdx = indexOfQuery(st, q => q.sql === 'TX COMMIT')
    const flagIdx = indexOfQuery(st, q => q.sql.startsWith('select valor from motor_configuracoes'))
    expect(commitIdx).toBeGreaterThan(-1)
    expect(flagIdx).toBeGreaterThan(commitIdx)
    expect(indexOfQuery(st, q => q.sql === 'TX ROLLBACK')).toBe(-1)

    // idempotência real (primitivas T2 sobre os efeitos diretos da GF12):
    // tarefa de correção única por external_id, bloqueio único, chats dedup.
    expect(st.tarefas.filter(t => t.external_id === FIX_EXTERNAL_ID)).toHaveLength(1)
    expect(st.bloqueios).toHaveLength(1)
    expect(st.bloqueios[0]!.block_reason).toBe('feature_deploy_failed_code')
    expect(st.chats).toHaveLength(2) // um por tarefa membro (âncora GF12), sem duplicatas
    expect(st.chats.every(c => c.texto.includes(markerAlertaFalhaDeployBloco(FN_ID, BATCH)))).toBe(true)

    // revogação condicionada: 2 queries (direta GF12 + primitiva), 1 linha afetada no total
    expect(st.revokeCalls).toBe(2)
    expect(st.revokeAffected).toBe(1)
    expect(st.fn.deploy_autorizado).toBe(0)

    // outbox: exatamente 1 TASK_CREATED (primitiva dedup por external_id)
    const createdEvents = st.queries.filter(q => q.sql.startsWith('insert into motor_outbox')
      && q.params.some(p => p === 'TASK_CREATED'))
    expect(createdEvents).toHaveLength(1)
    // loader foi consumido (catálogo real do fixture) — 1 evento deste emissão
    expect(loader.calls.filter(c => c === 'load')).toHaveLength(1)
    expect(executor).toBeInstanceOf(ActionExecutor)
  })

  it('classe infraestrutura com MOTOR_FEATURES_ENABLED: 1 emissão feature_deploy_failed_infra (revoke→block→chat); sem tarefa de código; bloqueio dedup', async () => {
    const st = seedState({ flags: { [ENABLED_FLAG]: 'true' } })
    const { loader, executor } = makeRealStack()
    console_ = captureConsole()

    const taskIds = await runCompleteBatch(st, { featureEventDeps: { loader, executor } }, INFRA_REASON)
    expect(taskIds).toEqual(['gf13-a', 'gf13-b'])

    const emitted = console_.of('feature_event_emitted')
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.eventCode).toBe('feature_deploy_failed_infra')
    const reactions = emitted[0]!.reactions as Array<{ actionCode: string; outcome: string }>
    expect(reactions.map(r => r.actionCode)).toEqual([
      'feature_revoke_authorization', 'feature_block', 'chat_notify',
    ])
    expect(reactions.every(r => r.outcome === 'executed')).toBe(true)

    // infra jamais gera tarefa de correção (nem GF12 nem catálogo)
    expect(st.tarefas).toHaveLength(0)
    // feature_block dedupa pelo bloqueio ativo canônico da GF12 (mesmo block_command)
    expect(st.bloqueios).toHaveLength(1)
    expect(st.bloqueios[0]!.block_command).toBe(`motor-v3:deploy:${BATCH}`)
    expect(st.chats).toHaveLength(2)
  })

  it('AUTOFIX DESLIGADA: nenhuma query extra do emitter — só a leitura da flag, pós-commit; efeitos da GF12 intactos', async () => {
    const st = seedState({ flags: {} }) // flag ausente = desligada
    const { loader, executor } = makeRealStack()
    console_ = captureConsole()

    const taskIds = await runCompleteBatch(st, { featureEventDeps: { loader, executor } })
    expect(taskIds).toEqual(['gf13-a', 'gf13-b'])

    const skipped = console_.of('feature_event_skipped')
    expect(skipped).toHaveLength(1)
    expect(skipped[0]!.reason).toBe('flag_desativada')
    expect(skipped[0]!.flag).toBe(AUTOFIX_FLAG)
    expect(console_.of('feature_event_emitted')).toHaveLength(0)

    // EXATAMENTE 1 query pós-commit (a leitura da flag); nada de catálogo/primitivas
    const commitIdx = indexOfQuery(st, q => q.sql === 'TX COMMIT')
    const afterCommit = st.queries.slice(commitIdx + 1).filter(q => !q.sql.startsWith('TX '))
    expect(afterCommit).toHaveLength(1)
    expect(afterCommit[0]!.sql).toContain('from motor_configuracoes')
    expect(loader.calls).toHaveLength(0)

    // efeitos diretos da GF12 idênticos ao comportamento herdado (byte a byte):
    // 1 revogação, 1 bloqueio, 1 tarefa de correção, 2 chats de alerta
    expect(st.revokeCalls).toBe(1)
    expect(st.bloqueios).toHaveLength(1)
    expect(st.tarefas.filter(t => t.external_id === FIX_EXTERNAL_ID)).toHaveLength(1)
    expect(st.chats).toHaveLength(2)
  })

  it('rollback (falha na transação) NÃO emite: flag nunca é lida, emitter nunca roda', async () => {
    const st = seedState({ flags: { [AUTOFIX_FLAG]: 'true' } })
    st.throwOnOutbox = true // estoura DENTRO da transação (TASK_CREATED do GF12)
    const { loader, executor } = makeRealStack()
    console_ = captureConsole()

    await expect(runCompleteBatch(st, { featureEventDeps: { loader, executor } })).rejects.toThrow(/outbox/)
    expect(indexOfQuery(st, q => q.sql === 'TX ROLLBACK')).toBeGreaterThan(-1)
    expect(st.queries.some(q => q.sql.startsWith('select valor from motor_configuracoes'))).toBe(false)
    expect(loader.calls).toHaveLength(0)
    expect(console_.of('feature_event_emitted')).toHaveLength(0)
  })

  it('caminhos transitórios NÃO emitem: batch já terminal (early-return) e lote avulso (sem vínculo) seguem o legado', async () => {
    const { loader, executor } = makeRealStack()

    // (a) batch já terminal → affectedRows 0 → rollback imediato, zero efeitos
    {
      const st = seedState({ flags: { [AUTOFIX_FLAG]: 'true' }, batchStatus: 'failed' })
      console_ = captureConsole()
      const taskIds = await runCompleteBatch(st, { featureEventDeps: { loader, executor } })
      expect(taskIds).toEqual([])
      expect(st.queries.some(q => q.sql.startsWith('select valor from motor_configuracoes'))).toBe(false)
      expect(console_.of('feature_event_emitted')).toHaveLength(0)
      console_.restore()
    }

    // (b) lote AVULSO (deploy_batches.funcionalidade_id NULL) → bloqueio por tarefa
    // legado; sem funcionalidade não há evento de catálogo (§8.3 é da entidade).
    {
      const st = seedState({ flags: { [AUTOFIX_FLAG]: 'true' }, linked: false })
      console_ = captureConsole()
      const taskIds = await runCompleteBatch(st, { featureEventDeps: { loader, executor } })
      expect(taskIds).toEqual(['gf13-a', 'gf13-b'])
      expect(st.queries.some(q => q.sql.startsWith('select valor from motor_configuracoes'))).toBe(false)
      expect(st.bloqueios.every(b => b.funcionalidade_id === null)).toBe(true)
      expect(console_.of('feature_event_emitted')).toHaveLength(0)
      expect(loader.calls).toHaveLength(0)
    }
  })

  it('isolamento: emissor que LANÇA não derruba nem altera a conclusão do deploy', async () => {
    const st = seedState({ flags: { [AUTOFIX_FLAG]: 'true' } })
    console_ = captureConsole()

    const taskIds = await runCompleteBatch(st, {
      featureEventEmitter: () => { throw new Error('emissor explodiu (injetado)') },
    })
    expect(taskIds).toEqual(['gf13-a', 'gf13-b']) // retorno preservado
    const failed = console_.of('feature_event_emit_failed')
    expect(failed).toHaveLength(1)
    expect(String(failed[0]!.error)).toContain('emissor explodiu')
    // efeitos diretos da GF12 permanecem os mesmos
    expect(st.bloqueios).toHaveLength(1)
    expect(st.tarefas.filter(t => t.external_id === FIX_EXTERNAL_ID)).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// PARTE B — GF8: hook de conflito do DeployConsumer (varredura pós-deploy)
// ---------------------------------------------------------------------------

const BASE_SHA = 'b'.repeat(40)
const FEAT_SHA = 'f'.repeat(40)

const ALERT: FeatureSyncConflictAlert = {
  funcionalidadeId: FN_ID,
  slug: 'revisao-analista',
  projectSlug: 'projeto-gf13',
  branch: 'feat/revisao-analista',
  arquivos: ['src/a.ts', 'src/b.ts'],
  baseSha: BASE_SHA,
  featSha: FEAT_SHA,
}

function makeConsumerHarness(st: St, featureSweepDeps: Record<string, unknown> = {}) {
  const pool = makeStatefulPool(st)
  const runSweep = vi.fn(async (_p: unknown, _input: unknown, ctx: { onConflict?: (a: FeatureSyncConflictAlert) => Promise<void> }) => {
    await ctx.onConflict?.(ALERT)
    return { enabled: true, planned: 1, synced: [], conflicts: [ALERT], failures: [] }
  })
  const repository = {
    completeBatch: vi.fn(async () => ['gf13-a', 'gf13-b']),
    batchProjectForFeatureSync: vi.fn(async () => ({
      projectSlug: 'projeto-gf13', repoPath: '/repo/gf13', repoPathHost: '/host/repo/gf13', projectLayout: 'monorepo',
    })),
    integrationBranchesAwaitingBaseSync: vi.fn(async () => []),
    repoPathForTask: vi.fn(async () => '/repo/gf13'),
    runningBatches: vi.fn(async () => []),
  }
  const cleanup = vi.fn(async () => ({ artifactSalvage: [] }))
  const logger = { append: vi.fn(async () => {}) }
  const consumer = new DeployConsumer(
    repository as never, {} as never, { status: vi.fn(async () => ({ state: 'success' as const, status: 0, diagnostic: null })) } as never,
    logger as never, undefined, undefined, undefined, undefined,
    { cleanup } as never, undefined, undefined, undefined, undefined, undefined, undefined,
    { pool, runSweep, ...featureSweepDeps } as never,
  )
  return { consumer, runSweep, repository }
}

function successMessage(): QueueMessage {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'gf13-a',
    executionId: `gf13-gf8-${Math.random()}`, payload: { batchId: BATCH, status: 'success' },
  })
}

describe('GF13 wiring — GF8 hook de conflito do DeployConsumer (varredura base→feat)', () => {
  it('AUTOFIX LIGADA: exatamente 1 emissão feature_sync_conflict APÓS o eco+alerta; reações 1→2; chat dedup pela âncora do baseSha', async () => {
    const st = seedState({ flags: { [AUTOFIX_FLAG]: 'true' } })
    const { loader, executor } = makeRealStack()
    console_ = captureConsole()
    const { consumer, runSweep } = makeConsumerHarness(st, { featureEventDeps: { loader, executor } })

    await consumer.handle(successMessage())
    expect(runSweep).toHaveBeenCalledTimes(1)

    // eco do conflito (existente) + alerta (existente) + 1 emissão de catálogo
    expect(console_.of('feature_sync_conflict')).toHaveLength(1)
    const emitted = console_.of('feature_event_emitted')
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.eventCode).toBe('feature_sync_conflict')
    expect(emitted[0]!.funcionalidadeId).toBe(FN_ID)
    const reactions = emitted[0]!.reactions as Array<{ occurrence: number; actionCode: string; outcome: string }>
    expect(reactions.map(r => r.actionCode)).toEqual(['feature_create_fix_task', 'chat_notify'])
    expect(reactions.map(r => r.occurrence)).toEqual([1, 2])
    expect(reactions.every(r => r.outcome === 'executed')).toBe(true)

    // ordem temporal real: alerta INSERT no chat ANTES da leitura da flag do emissor
    const alertIdx = indexOfQuery(st, q => q.sql.startsWith('insert into tarefa_chats'))
    const flagIdx = indexOfQuery(st, q => q.sql.startsWith('select valor from motor_configuracoes'))
    expect(alertIdx).toBeGreaterThan(-1)
    expect(flagIdx).toBeGreaterThan(alertIdx)
    expect(st.queries.filter(q => q.sql.startsWith('select valor from motor_configuracoes'))).toHaveLength(1)

    // idempotência com a flag ligada: o chat_notify do catálogo usa a MESMA
    // âncora canônica do alerta direto (featureSyncConflictMarker) → dedup.
    expect(st.chats).toHaveLength(1)
    expect(st.chats[0]!.texto).toContain(featureSyncConflictMarker(FN_ID, BASE_SHA))
    // projeto_id não faz parte do envelope do conflito §8.1 → primitiva de tarefa
    // registra a ausência de forma inofensiva (sem projeto_id) e NÃO cria nada.
    expect(st.tarefas).toHaveLength(0)
    // nenhuma query de primitiva de bloqueio/revogação passou (reações do sync)
    expect(st.queries.some(q => q.sql.startsWith('select id from bloqueios'))).toBe(false)
    expect(st.revokeCalls).toBe(0)
  })

  it('AUTOFIX DESLIGADA: eco+alerta intocados, 1 leitura de flag e zero queries de catálogo/primitiva (suites GF8 byte a byte)', async () => {
    const st = seedState({ flags: {} })
    const { loader, executor } = makeRealStack()
    console_ = captureConsole()
    const { consumer } = makeConsumerHarness(st, { featureEventDeps: { loader, executor } })

    await consumer.handle(successMessage())

    expect(console_.of('feature_sync_conflict')).toHaveLength(1)
    const skipped = console_.of('feature_event_skipped')
    expect(skipped).toHaveLength(1)
    expect(skipped[0]!.reason).toBe('flag_desativada')
    expect(console_.of('feature_event_emitted')).toHaveLength(0)

    expect(st.queries.filter(q => q.sql.startsWith('select valor from motor_configuracoes'))).toHaveLength(1)
    expect(loader.calls).toHaveLength(0)
    // alerta GF8 puro: 1 chat, 0 tarefa, 0 bloqueio
    expect(st.chats).toHaveLength(1)
    expect(st.tarefas).toHaveLength(0)
    expect(st.bloqueios).toHaveLength(0)
  })

  it('isolamento: flag ilegível (query estoura) e emissor que lança NÃO quebram varredura nem alerta', async () => {
    // (a) motor_configuracoes ilegível → resolver trata como desligada → skip
    const st = seedState({ flags: { [AUTOFIX_FLAG]: 'true' } })
    st.throwOnFlags = true
    const { loader, executor } = makeRealStack()
    console_ = captureConsole()
    const { consumer, runSweep } = makeConsumerHarness(st, { featureEventDeps: { loader, executor } })
    await expect(consumer.handle(successMessage())).resolves.toBeUndefined()
    expect(runSweep).toHaveBeenCalledTimes(1)
    expect(console_.of('feature_event_skipped').some(e => e.reason === 'flag_desativada')).toBe(true)
    expect(st.chats).toHaveLength(1)
    expect(loader.calls).toHaveLength(0)
    console_.restore()

    // (b) emissor injetado que lança → eco feature_event_emit_failed, fluxo intacto
    const st2 = seedState({ flags: { [AUTOFIX_FLAG]: 'true' } })
    console_ = captureConsole()
    const { consumer: consumer2 } = makeConsumerHarness(st2, {
      emitFeatureEvent: () => { throw new Error('emissor explodiu (injetado)') },
    })
    await expect(consumer2.handle(successMessage())).resolves.toBeUndefined()
    expect(console_.of('feature_event_emit_failed')).toHaveLength(1)
    expect(st2.chats).toHaveLength(1) // alerta persistido antes do emit, preservado
  })
})
