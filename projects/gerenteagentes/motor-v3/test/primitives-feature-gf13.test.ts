// @vitest-environment node
/**
 * GF13 (task-p2-1172, subtarefa 2) — primitivas de feature do catálogo §8.3
 * (`src/primitives/feature.ts`), delegação envelope das lógicas GF12/GF8.
 *
 * Provas (critérios da subtarefa):
 * 1. idempotência por primitiva: executar 2x com o mesmo contexto não duplica
 *    tarefa, bloqueio nem mensagem de chat (rows 0 / dedup por âncora);
 * 2. erro injetado no handler NÃO propaga — resultado estruturado
 *    (success=false + message) e o ActionExecutor segue o on_partial_failure
 *    da ação (continue executa as seguintes; compensate aborta com erro);
 * 3. nenhum comando git é executado por nenhuma primitiva (guarda estática +
 *    único canal de efeito = pool.query injetado);
 * 4. briefing/revogação/bloqueio/âncoras espelham os canônicos da GF12/GF8;
 * 5. registro no índice pelo mesmo mecanismo (`registerPrimitive`).
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { getPrimitiveByCode, ALL_PRIMITIVES } from '../src/primitives/index.js'
import type { PrimitiveContext } from '../src/primitives/types.js'
import {
  createFeaturePrimitives,
  buildFeatureFixBriefing,
  featureRevokeAuthorization,
  featureCreateFixTask,
  featureBlock,
  chatNotify,
} from '../src/primitives/feature.js'
import { ActionExecutor } from '../src/executor/ActionExecutor.js'
import type { CatalogAction, CatalogLoader } from '../src/catalog/CatalogLoader.js'

// ---------------------------------------------------------------------------
// Pool fake — registra toda SQL executada e responde por padrão configurável
// ---------------------------------------------------------------------------

interface QueryCall { sql: string; params: unknown[] }

type QueryHandler = (sql: string, params: unknown[]) => unknown

interface FakePool {
  calls: QueryCall[]
  query: (sql: string, params?: readonly unknown[]) => Promise<unknown>
  rules: Array<{ match: RegExp; handler: QueryHandler }>
  setRule: (match: RegExp, handler: QueryHandler) => void
}

function fakePool(): FakePool {
  const calls: QueryCall[] = []
  const rules: FakePool['rules'] = []
  return {
    calls,
    rules,
    setRule(match, handler) { rules.push({ match, handler }) },
    async query(sql, params = []) {
      calls.push({ sql, params: [...params] })
      const rule = rules.find(r => r.match.test(sql))
      if (!rule) throw new Error(`SQL inesperada no fake pool: ${sql.slice(0, 80)}`)
      return rule.handler(sql, params)
    },
  }
}

const header = (affectedRows: number, insertId = 0) => [{ affectedRows, insertId }]
const rows = (rowsValue: unknown[]) => [rowsValue]

const ctx = (overrides: Partial<PrimitiveContext> = {}): PrimitiveContext => ({
  taskId: 'task-p2-1172',
  executionId: 'exec-gf13-test',
  generation: 1,
  projectSlug: 'gerenteagentes',
  repoPath: '/repo',
  worktreePath: '/wt',
  branchName: 'feat/teste',
  agentId: 'test-agent',
  db: {},
  ...overrides,
})

// ---------------------------------------------------------------------------
// 1. Registro no índice (mesmo mecanismo de registerPrimitive)
// ---------------------------------------------------------------------------

describe('GF13 primitivas de feature — registro', () => {
  it('registra as 4 primitivas canônicas do §8.3 no catálogo de primitivas', () => {
    expect(getPrimitiveByCode('feature_revoke_authorization')).toBe(featureRevokeAuthorization)
    expect(getPrimitiveByCode('feature_create_fix_task')).toBe(featureCreateFixTask)
    expect(getPrimitiveByCode('feature_block')).toBe(featureBlock)
    expect(getPrimitiveByCode('chat_notify')).toBe(chatNotify)
    for (const code of ['feature_revoke_authorization', 'feature_create_fix_task', 'feature_block', 'chat_notify']) {
      const primitive = ALL_PRIMITIVES.find(p => p.code === code)
      expect(primitive, `primitiva ${code} ausente em ALL_PRIMITIVES`).toBeDefined()
      expect(primitive!.domain).toBe('db')
      expect(typeof primitive!.handler).toBe('function')
    }
  })

  it('handler registrado é o mesmo mecanismo (registerPrimitive recebe a função)', () => {
    const executor = { registered: [] as string[], registerPrimitive(code: string, handler: unknown) { this.registered.push(code); expect(typeof handler).toBe('function') } }
    for (const primitive of [featureRevokeAuthorization, featureCreateFixTask, featureBlock, chatNotify]) {
      executor.registerPrimitive(primitive.code, primitive.handler)
    }
    expect(executor.registered).toEqual(['feature_revoke_authorization', 'feature_create_fix_task', 'feature_block', 'chat_notify'])
  })
})

// ---------------------------------------------------------------------------
// 2. Nenhuma primitiva executa comando git (critério 3)
// ---------------------------------------------------------------------------

describe('GF13 primitivas de feature — ausência de git', () => {
  it('o módulo não importa child_process nem primitivas de git (guarda estática)', async () => {
    const source = await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'primitives', 'feature.ts'), 'utf8')
    expect(source).not.toMatch(/child_process/)
    expect(source).not.toMatch(/\bexecSync\b|\bexecFile\b|\bspawn\b/)
    expect(source).not.toMatch(/primitives\/git\.js/)
  })

  it('único canal de efeito das 4 primitivas é pool.query (nenhum outro I/O)', async () => {
    const pool = fakePool()
    pool.setRule(/UPDATE funcionalidades/, () => header(1))
    pool.setRule(/SELECT slug,base_branch FROM funcionalidades/, () => rows([{ slug: 'checkout', base_branch: 'main' }]))
    pool.setRule(/task_runtime_facts/, () => rows([{ merge_commit_sha: 'sha-m' }]))
    pool.setRule(/INSERT INTO tarefas/, () => header(1, 777))
    pool.setRule(/INSERT INTO motor_outbox/, () => header(1))
    pool.setRule(/SELECT id FROM bloqueios/, () => rows([]))
    pool.setRule(/INSERT INTO bloqueios/, () => header(1, 91))
    pool.setRule(/INSERT INTO tarefa_chats/, () => header(1))
    const primitives = createFeaturePrimitives({ pool })
    await primitives.featureRevokeAuthorization.handler(ctx(), { funcionalidadeId: 5 })
    await primitives.featureCreateFixTask.handler(ctx(), { funcionalidadeId: 5, batchId: 42, projetoId: 3, diagnostico: 'build quebrou' })
    await primitives.featureBlock.handler(ctx(), { funcionalidadeId: 5, batchId: 42 })
    await primitives.chatNotify.handler(ctx(), { funcionalidadeId: 5, batchId: 42, databaseTaskId: 7, mensagem: 'alerta' })
    expect(pool.calls.length).toBeGreaterThan(0)
    for (const call of pool.calls) {
      expect(typeof call.sql).toBe('string')
      // toda SQL é DML canônico do envelope (nenhuma shell/comando externo)
      expect(call.sql.trim()).toMatch(/^(SELECT|INSERT|UPDATE)/)
    }
  })
})

// ---------------------------------------------------------------------------
// 3. feature_revoke_authorization — UPDATE condicionado, reentrega 0 rows
// ---------------------------------------------------------------------------

describe('feature_revoke_authorization', () => {
  it('executa apenas o UPDATE condicionado; reentrega → 0 rows e nada mais tocado', async () => {
    const pool = fakePool()
    let autorizado = 1
    pool.setRule(/UPDATE funcionalidades/, (sql, params) => {
      // semântica MySQL: só conta affectedRows quando a flag estava ligada
      const id = Number(params[0])
      if (id === 5 && autorizado === 1) { autorizado = 0; return header(1) }
      return header(0)
    })
    const { featureRevokeAuthorization: revoke } = createFeaturePrimitives({ pool })

    const first = await revoke.handler(ctx(), { funcionalidadeId: 5 })
    expect(first.success).toBe(true)
    expect(first.data).toMatchObject({ revoked: true, affectedRows: 1, alreadyRevoked: false })

    const second = await revoke.handler(ctx(), { funcionalidadeId: 5 })
    expect(second.success).toBe(true)
    expect(second.data).toMatchObject({ revoked: false, affectedRows: 0, alreadyRevoked: true })

    // exatamente 2 statements (1 por execução) — nenhuma outra tabela tocada (§4)
    expect(pool.calls).toHaveLength(2)
    for (const call of pool.calls) {
      expect(call.sql).toBe('UPDATE funcionalidades SET deploy_autorizado=0,updated_at=NOW() WHERE id=? AND deploy_autorizado=1')
      expect(call.params).toEqual([5])
    }
  })

  it('erro injetado no pool não propaga: success=false com message', async () => {
    const pool = fakePool()
    pool.setRule(/UPDATE funcionalidades/, () => { throw new Error('boom-revoke') })
    const result = await featureRevokeAuthorization.handler(ctx({ db: pool }), { funcionalidadeId: 5 })
    expect(result.success).toBe(false)
    expect(result.message ?? (result as { error?: string }).error).toContain('boom-revoke')
  })

  it('funcionalidadeId ausente/inválido → falha estruturada sem SQL', async () => {
    const pool = fakePool()
    const result = await featureRevokeAuthorization.handler(ctx({ db: pool }), {})
    expect(result.success).toBe(false)
    expect(pool.calls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// 4. feature_create_fix_task — external_id deployfix-<batchId>, briefing GF12
// ---------------------------------------------------------------------------

describe('feature_create_fix_task', () => {
  const wire = (pool: FakePool, state: { tarefaRows: number }) => {
    pool.setRule(/SELECT slug,base_branch FROM funcionalidades/, () => rows([{ slug: 'checkout', base_branch: 'main' }]))
    pool.setRule(/task_runtime_facts/, () => rows([{ merge_commit_sha: 'MSHA123' }]))
    pool.setRule(/INSERT INTO tarefas/, () => header(state.tarefaRows, state.tarefaRows > 0 ? 777 : 0))
    pool.setRule(/INSERT INTO motor_outbox/, () => header(1))
  }

  it('1a execução cria tarefa idempotente (external_id canônico) + TASK_CREATED/TASK_RESUME_REQUESTED', async () => {
    const pool = fakePool()
    wire(pool, { tarefaRows: 1 })
    const result = await featureCreateFixTask.handler(ctx({ db: pool }), {
      funcionalidadeId: 5, batchId: 42, projetoId: 3, diagnostico: 'build quebrou no gate\nlinha2',
    })
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: true, externalId: 'deployfix-42', databaseTaskId: 777 })

    const taskInsert = pool.calls.find(c => /INSERT INTO tarefas/.test(c.sql))!
    expect(taskInsert.sql).toContain('WHERE NOT EXISTS (SELECT 1 FROM tarefas existing WHERE existing.external_id=?)')
    // intake automático (incidente 1247): nasce NÃO pausada e auto_start=1 —
    // o TASK_RESUME_REQUESTED publicado junto precisa ser claimável pelo coordenador.
    expect(taskInsert.sql).toMatch(/funcionalidade_id,auto_start,paused_at,created_at,updated_at\)\s+SELECT \?,\?,\?,\?, 'desenvolvimento',\?,1,NULL,NOW\(\),NOW\(\)/)
    expect(taskInsert.params[0]).toBe('deployfix-42')
    expect(taskInsert.params[1]).toBe(3)
    expect(taskInsert.params[4]).toBe(5)
    expect(taskInsert.params[5]).toBe('deployfix-42')
    const descricao = String(taskInsert.params[3])
    // briefing igual ao da GF12: diagnóstico, merge commit M e fix-forward
    expect(descricao).toContain('## Correção do deploy do bloco (falha definitiva — GF12, §8.2)')
    expect(descricao).toContain('### Diagnóstico da falha\nbuild quebrou no gate\nlinha2')
    expect(descricao).toContain('**Merge commit (M):** MSHA123')
    expect(descricao).toContain('NÃO faça revert do merge na base')
    expect(descricao).toContain('RE-AUTORIZAÇÃO humana (§8.2.5)')
    expect(descricao).toContain('fix-forward, §8.2.4')
    expect(String(taskInsert.params[2])).toBe('Correção do deploy do bloco: build quebrou no gate')

    const outbox = pool.calls.filter(c => /INSERT INTO motor_outbox/.test(c.sql))
    expect(outbox).toHaveLength(2)
    const created = JSON.parse(String(outbox[0]!.params[5]))
    const resume = JSON.parse(String(outbox[1]!.params[5]))
    expect(created).toMatchObject({ databaseTaskId: 777, funcionalidadeId: 5, batchId: '42', actor: 'motor-v3-deploy-failure', falhaClasse: 'codigo' })
    expect(resume).toMatchObject({ databaseTaskId: 777, resumedBy: 'motor-v3-deploy-failure' })
    expect(outbox[0]!.params[1]).toBe('TASK_CREATED')
    expect(outbox[1]!.params[1]).toBe('TASK_RESUME_REQUESTED')
    expect(outbox[0]!.params[3]).toBe('deployfix-42')
  })

  it('reexecução com mesmo contexto → 0 rows no INSERT, NENHUM evento de outbox novo', async () => {
    const pool = fakePool()
    const state = { tarefaRows: 1 }
    wire(pool, state)
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const first = await createFix.handler(ctx(), { funcionalidadeId: 5, batchId: 42, projetoId: 3, diagnostico: 'build quebrou' })
    const outboxAfterFirst = pool.calls.filter(c => /INSERT INTO motor_outbox/.test(c.sql)).length

    // reentrega: NOT EXISTS zera o INSERT (mesma linha canônica do deployfix)
    state.tarefaRows = 0
    const second = await createFix.handler(ctx(), { funcionalidadeId: 5, batchId: 42, projetoId: 3, diagnostico: 'build quebrou' })
    expect(first.success).toBe(true)
    expect(second.success).toBe(true)
    expect(second.data).toMatchObject({ created: false, duplicate: true, externalId: 'deployfix-42' })
    expect(pool.calls.filter(c => /INSERT INTO motor_outbox/.test(c.sql))).toHaveLength(outboxAfterFirst)
    expect(pool.calls.filter(c => /INSERT INTO tarefas/.test(c.sql))).toHaveLength(2)
  })

  it('classe infraestrutura nunca gera tarefa (semântica GF12)', async () => {
    const pool = fakePool()
    const result = await featureCreateFixTask.handler(ctx({ db: pool }), {
      funcionalidadeId: 5, batchId: 42, projetoId: 3, classe: 'infraestrutura',
    })
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: false, skipped: 'classe_infraestrutura' })
    expect(pool.calls).toHaveLength(0)
  })

  it('sem projeto_id legível: sem tarefa e sem exceção (decisão humana via alerta/bloqueio)', async () => {
    const pool = fakePool()
    const result = await featureCreateFixTask.handler(ctx({ db: pool }), { funcionalidadeId: 5, batchId: 42 })
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: false, skipped: 'sem_projeto_id', externalId: 'deployfix-42' })
    expect(pool.calls).toHaveLength(0)
  })

  it('erro injetado não propaga + briefing puro é canônico', async () => {
    const pool = fakePool()
    pool.setRule(/SELECT slug,base_branch FROM funcionalidades/, () => { throw new Error('boom-fixtask') })
    const result = await featureCreateFixTask.handler(ctx({ db: pool }), { funcionalidadeId: 5, batchId: 42, projetoId: 3 })
    expect(result.success).toBe(false)
    expect(result.message).toContain('boom-fixtask')

    const briefing = buildFeatureFixBriefing({
      funcionalidadeId: 9, slug: 'relatorio', baseBranch: '', batchId: 7,
      diagnostico: 'tsc falhou', mergeCommitSha: null,
    })
    expect(briefing.descricao).toContain('**Base:** —')
    expect(briefing.descricao).toContain('**Merge commit (M):** não registrado neste lote')
    expect(briefing.descricao).toContain('`feat/relatorio`')
    expect(briefing.titulo.length).toBeLessThanOrEqual(200)
  })
})

// ---------------------------------------------------------------------------
// 5. feature_block — UM bloqueio da funcionalidade, dedup por block_command ativo
// ---------------------------------------------------------------------------

describe('feature_block', () => {
  it('1a execução grava bloqueio com tarefa/subtarefa NULL e block_command canônico; reentrega com bloqueio ativo não duplica', async () => {
    const pool = fakePool()
    let activeId: number | null = null
    pool.setRule(/SELECT id FROM bloqueios/, () => rows(activeId ? [{ id: activeId }] : []))
    pool.setRule(/INSERT INTO bloqueios/, () => { activeId = 91; return header(1, 91) })
    const { featureBlock: block } = createFeaturePrimitives({ pool })

    const first = await block.handler(ctx(), { funcionalidadeId: 5, batchId: 42, excerpt: 'host caiu no meio do gate' })
    expect(first.success).toBe(true)
    expect(first.data).toMatchObject({ blocked: true, blockId: 91 })
    const insert = pool.calls.find(c => /INSERT INTO bloqueios/.test(c.sql))!
    expect(insert.sql).toContain('(tarefa_id,subtarefa_id,funcionalidade_id,block_reason,block_command,block_excerpt,blocked_at)')
    expect(insert.sql).toContain('VALUES (NULL,NULL,?,?,?,?,NOW())')
    expect(insert.params).toEqual([5, 'feature_deploy_failed_infra', 'motor-v3:deploy:42', 'host caiu no meio do gate'])

    const second = await block.handler(ctx(), { funcionalidadeId: 5, batchId: 42, excerpt: 'host caiu no meio do gate' })
    expect(second.success).toBe(true)
    expect(second.data).toMatchObject({ blocked: false, duplicate: true, existingBlockId: 91 })
    // nenhuma segunda INSERT; dedup comprovado pela consulta de ativo
    expect(pool.calls.filter(c => /INSERT INTO bloqueios/.test(c.sql))).toHaveLength(1)
    const dedupSelect = pool.calls.find(c => /SELECT id FROM bloqueios/.test(c.sql))!
    expect(dedupSelect.sql).toContain('resolved_at IS NULL')
    expect(dedupSelect.params).toEqual([5, 'motor-v3:deploy:42'])
  })

  it('fix_exhausted (sem batch): block_command por funcionalidade e reason canônica; excerpt ≤500', async () => {
    const pool = fakePool()
    pool.setRule(/SELECT id FROM bloqueios/, () => rows([]))
    pool.setRule(/INSERT INTO bloqueios/, () => header(1, 120))
    const result = await featureBlock.handler(ctx({ db: pool }), { funcionalidadeId: 7, excerpt: 'x'.repeat(900) })
    expect(result.success).toBe(true)
    const insert = pool.calls.find(c => /INSERT INTO bloqueios/.test(c.sql))!
    expect(insert.params[1]).toBe('feature_fix_exhausted')
    expect(insert.params[2]).toBe('motor-v3:feature:7')
    expect(String(insert.params[3]).length).toBe(500)
  })

  it('erro injetado não propaga; funcionalidadeId ausente falha estruturado', async () => {
    const pool = fakePool()
    pool.setRule(/SELECT id FROM bloqueios/, () => { throw new Error('boom-block') })
    const failed = await featureBlock.handler(ctx({ db: pool }), { funcionalidadeId: 5 })
    expect(failed.success).toBe(false)
    expect(failed.message).toContain('boom-block')

    const empty = fakePool()
    const missing = await featureBlock.handler(ctx({ db: empty }), {})
    expect(missing.success).toBe(false)
    expect(empty.calls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// 6. chat_notify — insertDeduplicatedChatMessage com as âncoras existentes
// ---------------------------------------------------------------------------

describe('chat_notify', () => {
  const chatRule = (affected: () => number) => ({
    match: /INSERT INTO tarefa_chats/,
    handler: () => header(affected(), affected() > 0 ? 500 : 0),
  })

  it('usa a âncora GF12 [motor-v3:feature-deploy-failed:<func>:<batch>] e reentrega deduplica', async () => {
    const pool = fakePool()
    let insertedOnce = false
    pool.rules.push({
      match: /INSERT INTO tarefa_chats/,
      handler: () => {
        const first = !insertedOnce
        insertedOnce = true
        return header(first ? 1 : 0, first ? 500 : 0)
      },
    })
    const first = await chatNotify.handler(ctx({ db: pool }), {
      funcionalidadeId: 5, batchId: 42, databaseTaskId: 7, mensagem: '🚨 falha no deploy',
    })
    expect(first.success).toBe(true)
    expect(first.data).toMatchObject({ marker: '[motor-v3:feature-deploy-failed:5:42]', deduplicated: 0 })
    const insert = pool.calls.find(c => /INSERT INTO tarefa_chats/.test(c.sql))!
    expect(insert.params).toEqual([7, '🚨 falha no deploy', 7, '%[motor-v3:feature-deploy-failed:5:42]%'])

    const second = await chatNotify.handler(ctx({ db: pool }), {
      funcionalidadeId: 5, batchId: 42, databaseTaskId: 7, mensagem: '🚨 falha no deploy',
    })
    expect(second.success).toBe(true)
    expect(second.data).toMatchObject({ created: [], deduplicated: 1 })
    expect(pool.calls.filter(c => /INSERT INTO tarefa_chats/.test(c.sql))).toHaveLength(2)
  })

  it('usa a âncora GF8 feature-sync-conflict:<func>:<sha> quando há baseSha', async () => {
    const pool = fakePool()
    pool.rules.push(chatRule(() => 1))
    const result = await chatNotify.handler(ctx({ db: pool }), {
      funcionalidadeId: 9, baseSha: 'deadbeef', databaseTaskId: 11, mensagem: 'conflito na varredura',
    })
    expect(result.success).toBe(true)
    expect(result.data.marker).toBe('[motor-v3:feature-sync-conflict:9:deadbeef]')
  })

  it('notifica CADA tarefa membro (padrão GF12) e marker explícito tem precedência', async () => {
    const pool = fakePool()
    pool.rules.push(chatRule(() => 1))
    const result = await chatNotify.handler(ctx({ db: pool }), {
      tarefaIds: [7, 8, 7], marker: '[motor-v3:custom:1]', databaseTaskId: 99, mensagem: 'aviso',
    })
    expect(result.success).toBe(true)
    expect(result.data.targets).toEqual([7, 8])
    expect(result.data.created).toHaveLength(2)
    expect(pool.calls.filter(c => /INSERT INTO tarefa_chats/.test(c.sql))).toHaveLength(2)
  })

  it('sem âncora derivável / sem mensagem / sem alvo → falhas estruturadas sem SQL', async () => {
    const pool = fakePool()
    pool.rules.push(chatRule(() => 1))
    const noAnchor = await chatNotify.handler(ctx({ db: pool }), { databaseTaskId: 7, mensagem: 'oi' })
    expect(noAnchor.success).toBe(false)
    expect(noAnchor.message).toContain('âncora')
    const noText = await chatNotify.handler(ctx({ db: pool }), { funcionalidadeId: 5, batchId: 1, databaseTaskId: 7 })
    expect(noText.success).toBe(false)
    const noTarget = await chatNotify.handler(ctx({ db: pool }), { funcionalidadeId: 5, batchId: 1, mensagem: 'oi' })
    expect(noTarget.success).toBe(false)
    expect(pool.calls).toHaveLength(0)
  })

  it('erro injetado no INSERT não propaga', async () => {
    const pool = fakePool()
    pool.rules.push({ match: /INSERT INTO tarefa_chats/, handler: () => { throw new Error('boom-chat') } })
    const result = await chatNotify.handler(ctx({ db: pool }), {
      funcionalidadeId: 5, batchId: 42, databaseTaskId: 7, mensagem: 'x',
    })
    expect(result.success).toBe(false)
    expect(result.message).toContain('boom-chat')
  })
})

// ---------------------------------------------------------------------------
// 7. Integração com ActionExecutor — erro não propaga; on_partial_failure segue
// ---------------------------------------------------------------------------

describe('GF13 primitivas × ActionExecutor', () => {
  const action = (onPartialFailure: CatalogAction['onPartialFailure']): CatalogAction => ({
    id: 1,
    code: 'feature_deploy_failed_infra',
    name: 'Ação teste §8.3',
    primitives: [
      { primitive: 'chat_notify', params: { funcionalidadeId: 5, batchId: 42, databaseTaskId: 7, mensagem: 'x' } },
      { primitive: 'log', params: { level: 'warn', message: 'gf13_catalogo:eco' } },
    ],
    onPartialFailure,
    compensationActionId: null,
    isTerminal: false,
    active: true,
  })

  const mockLoader = (actions: CatalogAction[]): CatalogLoader => ({
    load: vi.fn().mockResolvedValue({ events: [], patterns: [], actions, reactions: [], loadedAt: new Date() }),
    reload: vi.fn(),
    getEventByCode: vi.fn(),
    getPatternsForEvent: vi.fn(),
    getActionById: vi.fn().mockImplementation((id: number) => Promise.resolve(actions.find(a => a.id === id))),
    getReactionsForEvent: vi.fn(),
    clearCache: vi.fn(),
  })

  it('chat_notify falho (pool quebrado) não derruba o executor: "continue" executa a primitiva seguinte', async () => {
    const broken = { query: async () => { throw new Error('db fora do ar') } }
    const executor = new ActionExecutor({} as never, mockLoader([action('continue')]))
    executor.registerPrimitive('chat_notify', chatNotify.handler)
    const logCalls: string[] = []
    executor.registerPrimitive('log', async (_c, params) => { logCalls.push(String(params?.message)); return { success: true } })
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const result = await executor.execute(1, { taskId: 'task-p2-1172', subtaskId: null, executionId: 'exec', generation: 1, pool: broken } as never)
    // "continue": o executor loga a causa (vinda de `message`) e SEGUe para a próxima primitiva
    expect(warns.mock.calls.some(call => String(call[0]).includes('db fora do ar'))).toBe(true)
    expect(logCalls).toEqual(['gf13_catalogo:eco'])
    expect(result.primitivesExecuted).toContain('chat_notify')
    expect(result.primitivesExecuted).toContain('log')
  })

  it('ação com on_partial_failure ausente/compensate aborta com ActionResult.success=false e mensagem', async () => {
    const broken = { query: async () => { throw new Error('db fora do ar') } }
    const executor = new ActionExecutor({} as never, mockLoader([action('compensate')]))
    executor.registerPrimitive('chat_notify', chatNotify.handler)
    executor.registerPrimitive('log', async () => ({ success: true }))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const result = await executor.execute(1, { taskId: 'task-p2-1172', subtaskId: null, executionId: 'exec', generation: 1, pool: broken } as never)
    expect(result.success).toBe(false)
    expect(result.error).toContain('db fora do ar')
    expect(result.compensated).toBe(true)
    expect(result.primitivesExecuted).toEqual(['chat_notify'])
  })
})
