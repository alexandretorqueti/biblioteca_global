// @vitest-environment node
/**
 * GF14 (task-p2-1173, subtarefa 2) — ramo `feature_sync_conflict` da primitiva
 * `feature_create_fix_task` (`src/primitives/feature.ts`, §8.1 passos 2–5).
 *
 * Provas (critérios de aceite da subtarefa):
 * 1. conflito com AUTOFIX (contexto/metadata com eventCode sync) cria 1 tarefa
 *    `tipo='desenvolvimento'` (status DERIVADO 'planned') com briefing contendo arquivos,
 *    base@SHA e feat@SHA, e emite TASK_CREATED + TASK_RESUME_REQUESTED no outbox
 *    (taskId=external_id canônico, payload falhaClasse='conflito_sync');
 * 2. segundo conflito com tarefa ABERTA (outro baseSha) → skipped
 *    'open_fix_task_exists', zero INSERT, zero outbox;
 * 3. reentrega do MESMO conflito (portão deixa passar — tarefa anterior
 *    terminal) → dedup por external_id → duplicate:true, zero outbox;
 * 4. caminho deployfix (GF12) intacto: sem eventCode sync o handler exige
 *    batchId e usa external_id `deployfix-<batchId>` (a suite
 *    primitives-feature-gf13.test.ts segue verde sem alteração de casos);
 * 5. sem projeto resolvível → skip estruturado 'sem_projeto_id' (zero INSERT);
 * 6. erro de SQL injetado NUNCA propaga (handler envelope do §8.1 e do §8.2).
 */
import { describe, expect, it } from 'vitest'
import type { PrimitiveContext } from '../src/primitives/types.js'
import { createFeaturePrimitives } from '../src/primitives/feature.js'
import { externalIdTarefaCorrecaoSync } from '../src/features/sync-fix-task.js'

// ---------------------------------------------------------------------------
// Pool fake — mesmo mecanismo da suite GF13 (registra SQL, responde por regra)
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

/** Envelope do emitter GF13 (metadata com eventCode + campos do conflito). */
function syncCtx(pool: FakePool, metadata: Record<string, unknown>): PrimitiveContext {
  return {
    taskId: 'feature-event:feature_sync_conflict:77:310',
    executionId: 'feature-event:feature_sync_conflict:77:310',
    generation: 1,
    projectSlug: 'gerenteagentes',
    repoPath: '/repo',
    worktreePath: '/wt',
    branchName: 'feat/checkout',
    agentId: 'test-agent',
    db: pool,
    metadata,
  } as PrimitiveContext & { metadata: Record<string, unknown> }
}

const CONFLITO = {
  eventCode: 'feature_sync_conflict',
  funcionalidadeId: 77,
  batchId: '310',
  baseSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
  featSha: 'feedface1234567890abcdef1234567890abcdef',
  slug: 'checkout',
  branch: 'feat/checkout',
  arquivos: ['src/pagamento.ts', 'src/checkout/fluxo.ts', 'test/fluxo.test.ts'],
}

/** Wiring padrão do ramo sync: sem aberta, projeto via fallback, INSERT ok. */
function wireSync(pool: FakePool, state: { openRows?: unknown[]; tarefaRows: number; pcRows?: unknown[] }) {
  pool.setRule(/external_id LIKE/, () => rows(state.openRows ?? []))
  pool.setRule(/projetos_captados/, () => rows(state.pcRows ?? [{ id: 9 }]))
  pool.setRule(/SELECT slug,base_branch FROM funcionalidades/, () => rows([{ slug: 'checkout', base_branch: 'main' }]))
  pool.setRule(/INSERT INTO tarefas/, () => header(state.tarefaRows, state.tarefaRows > 0 ? 900 : 0))
  pool.setRule(/INSERT INTO motor_outbox/, () => header(1))
}

// ---------------------------------------------------------------------------
// 1. Criação no conflito (aceite 1)
// ---------------------------------------------------------------------------

describe('GF14 feature_create_fix_task — origem feature_sync_conflict', () => {
  it('conflito cria 1 tarefa desenvolvimento/planned com briefing completo e emite TASK_CREATED+TASK_RESUME_REQUESTED', async () => {
    const pool = fakePool()
    wireSync(pool, { tarefaRows: 1 })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(syncCtx(pool, CONFLITO), undefined)

    expect(result.success).toBe(true)
    const expectedExternalId = externalIdTarefaCorrecaoSync(77, CONFLITO.baseSha)
    expect(result.data).toMatchObject({ created: true, externalId: expectedExternalId, databaseTaskId: 900, funcionalidadeId: 77 })
    expect(expectedExternalId).toMatch(/^syncfix-77-a1b2c3d4e5f60718293a4b5c6d7e8f9012345/)

    // Portão "máximo 1 aberta" executado ANTES do INSERT, com predicado canônico
    const gate = pool.calls.find(c => /external_id LIKE/.test(c.sql))!
    expect(gate.sql).toContain('LEFT JOIN task_runtime_facts f ON f.tarefa_id=t.id')
    expect(gate.sql).toContain('(f.terminal_status IS NULL OR f.terminal_status NOT IN (\'completed\',\'cancelled\'))')
    expect(gate.params).toEqual([77, 'syncfix-%'])
    expect(pool.calls.indexOf(gate)).toBeLessThan(pool.calls.findIndex(c => /INSERT INTO tarefas/.test(c.sql)))

    // INSERT canônico (mesma forma GF12): tipo literal, NOT EXISTS por external_id.
    // `tarefas` NÃO tem coluna `status` física (status derivado ⇒ tarefa nova 'planned').
    const taskInsert = pool.calls.find(c => /INSERT INTO tarefas/.test(c.sql))!
    expect(taskInsert.sql).toContain("'desenvolvimento'")
    expect(taskInsert.sql).not.toContain('status')
    expect(taskInsert.sql).toContain('WHERE NOT EXISTS (SELECT 1 FROM tarefas existing WHERE existing.external_id=?)')
    // intake automático (incidente 1247): nasce NÃO pausada e auto_start=1 —
    // o TASK_RESUME_REQUESTED publicado junto precisa ser claimável pelo coordenador.
    expect(taskInsert.sql).toMatch(/funcionalidade_id,auto_start,paused_at,created_at,updated_at\)\s+SELECT \?,\?,\?,\?, 'desenvolvimento',\?,1,NULL,NOW\(\),NOW\(\)/)
    expect(taskInsert.params[0]).toBe(expectedExternalId)
    expect(taskInsert.params[1]).toBe(9) // projeto resolvido pelo fallback pc.slug=f.project_slug
    expect(taskInsert.params[4]).toBe(77)
    expect(taskInsert.params[5]).toBe(expectedExternalId)

    // Briefing §8.1: arquivos, lado da base, lado da feat, SHAs
    const titulo = String(taskInsert.params[2])
    const descricao = String(taskInsert.params[3])
    expect(titulo).toContain('Correção de conflito base→feat: checkout')
    expect(titulo.length).toBeLessThanOrEqual(200)
    expect(descricao).toContain('- src/pagamento.ts')
    expect(descricao).toContain('- test/fluxo.test.ts')
    expect(descricao).toContain('`main` @ `a1b2c3d4e5f60718293a4b5c6d7e8f9012345678`')
    expect(descricao).toContain('`feat/checkout` @ `feedface1234567890abcdef1234567890abcdef`')
    expect(descricao).toContain('git merge a1b2c3d4e5f60718293a4b5c6d7e8f9012345678')
    expect(descricao).toContain('NÃO reverta nada na base')
    expect(descricao).toContain('gate diferencial')
    expect(descricao).toContain(`**Chave canônica (external_id da tarefa):** \`${expectedExternalId}\``)

    // Outbox: exatamente 2 eventos, taskId=externalId, payload falhaClasse='conflito_sync'
    const outbox = pool.calls.filter(c => /INSERT INTO motor_outbox/.test(c.sql))
    expect(outbox).toHaveLength(2)
    expect(outbox[0]!.params[1]).toBe('TASK_CREATED')
    expect(outbox[1]!.params[1]).toBe('TASK_RESUME_REQUESTED')
    expect(outbox[0]!.params[3]).toBe(expectedExternalId)
    expect(outbox[1]!.params[3]).toBe(expectedExternalId)
    const created = JSON.parse(String(outbox[0]!.params[5]))
    const resume = JSON.parse(String(outbox[1]!.params[5]))
    expect(created).toMatchObject({
      databaseTaskId: 900, funcionalidadeId: 77, batchId: '310',
      baseSha: CONFLITO.baseSha, actor: 'motor-v3-feature-sync-conflict', falhaClasse: 'conflito_sync',
    })
    expect(resume).toMatchObject({
      databaseTaskId: 900, funcionalidadeId: 77, baseSha: CONFLITO.baseSha,
      resumedBy: 'motor-v3-feature-sync-conflict',
    })
    // causation do resume é a messageId do TASK_CREATED (padrão GF12)
    expect(String(outbox[1]!.params[7])).toBe(String(outbox[0]!.params[0]))
  })

  it('projeto_id vem de params quando informado (fallback não roda)', async () => {
    const pool = fakePool()
    wireSync(pool, { tarefaRows: 1 })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(
      syncCtx(pool, { ...CONFLITO, projetoId: 42 }),
      undefined,
    )
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: true })
    expect(pool.calls.some(c => /projetos_captados/.test(c.sql))).toBe(false)
    const taskInsert = pool.calls.find(c => /INSERT INTO tarefas/.test(c.sql))!
    expect(taskInsert.params[1]).toBe(42)
  })
})

// ---------------------------------------------------------------------------
// 2. Portão "máximo 1 aberta" (aceite 2)
// ---------------------------------------------------------------------------

describe('GF14 — máximo 1 tarefa aberta por funcionalidade', () => {
  it('segundo conflito com tarefa aberta (outro baseSha) → skipped open_fix_task_exists, zero INSERT e zero outbox', async () => {
    const pool = fakePool()
    pool.setRule(/external_id LIKE/, () => rows([{ id: 812, external_id: 'syncfix-77-aaaaaaaa' }]))
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(
      syncCtx(pool, { ...CONFLITO, baseSha: 'ffffffffffffffffffffffffffffffffffffffff' }),
      undefined,
    )
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({
      created: false, skipped: 'open_fix_task_exists', existingTaskId: 812, existingExternalId: 'syncfix-77-aaaaaaaa',
    })
    // NENHUM outro efeito: nem projeto, nem briefing, nem INSERT, nem eventos
    expect(pool.calls).toHaveLength(1)
    expect(pool.calls.filter(c => /INSERT INTO/.test(c.sql))).toHaveLength(0)
  })

  it('existingTaskId cai para external_id quando a linha não traz id numérico', async () => {
    const pool = fakePool()
    pool.setRule(/external_id LIKE/, () => rows([{ id: null, external_id: 'syncfix-77-bbbbbbbb' }]))
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(
      syncCtx(pool, { ...CONFLITO, baseSha: 'cccccccccccccccccccccccccccccccccccccccc' }),
      undefined,
    )
    expect(result.data).toMatchObject({ skipped: 'open_fix_task_exists', existingTaskId: 'syncfix-77-bbbbbbbb' })
  })
})

// ---------------------------------------------------------------------------
// 3. Reentrega do MESMO conflito — dedup por external_id (aceite 3)
// ---------------------------------------------------------------------------

describe('GF14 — reentrega do mesmo conflito', () => {
  it('INSERT 0 rows (external_id existente) → duplicate:true, nenhum evento de outbox', async () => {
    const pool = fakePool()
    // Portão não encontra aberta (ex.: tarefa anterior terminou), mas o
    // external_id do MESMO conflito já está gravado → NOT EXISTS zera o INSERT.
    wireSync(pool, { tarefaRows: 0 })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(syncCtx(pool, CONFLITO), undefined)
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({
      created: false, duplicate: true, externalId: externalIdTarefaCorrecaoSync(77, CONFLITO.baseSha),
    })
    expect(pool.calls.filter(c => /INSERT INTO motor_outbox/.test(c.sql))).toHaveLength(0)
    expect(pool.calls.filter(c => /INSERT INTO tarefas/.test(c.sql))).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// 4. Sem projeto — skip estruturado (padrão GF12)
// ---------------------------------------------------------------------------

describe('GF14 — projeto indisponível', () => {
  it('sem projetoId em lugar nenhum → skipped sem_projeto_id, zero INSERT', async () => {
    const pool = fakePool()
    pool.setRule(/external_id LIKE/, () => rows([]))
    pool.setRule(/projetos_captados/, () => rows([]))
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(syncCtx(pool, CONFLITO), undefined)
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: false, skipped: 'sem_projeto_id', funcionalidadeId: 77 })
    expect(pool.calls.filter(c => /INSERT INTO/.test(c.sql))).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// 5. Fronteira §8.1 × §8.2 — origem deployfix intacta (aceite 4)
// ---------------------------------------------------------------------------

describe('GF14 — fronteira com o caminho GF12 (deployfix)', () => {
  it('sem eventCode sync: batchId continua obrigatório e external_id é deployfix', async () => {
    const pool = fakePool()
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(
      { ...syncCtx(pool, { funcionalidadeId: 5 }), metadata: undefined } as PrimitiveContext,
      { funcionalidadeId: 5 },
    )
    expect(result.success).toBe(false)
    expect(result.message).toContain('batchId')
    expect(pool.calls).toHaveLength(0)
  })

  it('eventCode de OUTRO evento sem ramo (deploy_failed_infra) NÃO cai no ramo sync', async () => {
    // GF15 (task-p2-1174): `feature_deploy_failed_code` passou a ter ramo
    // próprio (`runFeatureDeployFixTask`, porta de entrada da família
    // deployfix) — coberto em primitives-feature-gf15.test.ts. Aqui o objetivo
    // é manter a prova de que um eventCode sem ramo cai no caminho GF12
    // default byte a byte (nenhuma query de portão `external_id LIKE`).
    const pool = fakePool()
    pool.setRule(/SELECT slug,base_branch FROM funcionalidades/, () => rows([{ slug: 'checkout', base_branch: 'main' }]))
    pool.setRule(/task_runtime_facts/, () => rows([{ merge_commit_sha: 'MSHA' }]))
    pool.setRule(/INSERT INTO tarefas/, () => header(1, 777))
    pool.setRule(/INSERT INTO motor_outbox/, () => header(1))
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(
      syncCtx(pool, { eventCode: 'feature_deploy_failed_infra', funcionalidadeId: 5, batchId: 42, projetoId: 3, diagnostico: 'build quebrou' }),
      undefined,
    )
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: true, externalId: 'deployfix-42' })
    expect(pool.calls.some(c => /external_id LIKE/.test(c.sql))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 6. Invariante de falha — SQL quebrado nunca lança
// ---------------------------------------------------------------------------

describe('GF14 — handler nunca lança', () => {
  it('erro no SELECT do portão aberto → success=false com message, sem exceção', async () => {
    const pool = fakePool()
    pool.setRule(/external_id LIKE/, () => { throw new Error('boom-gate') })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(syncCtx(pool, CONFLITO), undefined)
    expect(result.success).toBe(false)
    expect(result.message).toContain('boom-gate')
  })

  it('erro no INSERT → success=false com message (nenhum evento publicado)', async () => {
    const pool = fakePool()
    pool.setRule(/external_id LIKE/, () => rows([]))
    pool.setRule(/projetos_captados/, () => rows([{ id: 9 }]))
    pool.setRule(/SELECT slug,base_branch FROM funcionalidades/, () => rows([{ slug: 'checkout', base_branch: 'main' }]))
    pool.setRule(/INSERT INTO tarefas/, () => { throw new Error('boom-insert') })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(syncCtx(pool, CONFLITO), undefined)
    expect(result.success).toBe(false)
    expect(result.message).toContain('boom-insert')
    expect(pool.calls.filter(c => /INSERT INTO motor_outbox/.test(c.sql))).toHaveLength(0)
  })

  it('metadata sem baseSha/arquivos não quebra: briefing defensivo e external_id determinístico', async () => {
    const pool = fakePool()
    wireSync(pool, { tarefaRows: 1 })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(
      syncCtx(pool, { eventCode: 'feature_sync_conflict', funcionalidadeId: 77, slug: 'checkout' }),
      undefined,
    )
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: true, externalId: externalIdTarefaCorrecaoSync(77, '') })
    const taskInsert = pool.calls.find(c => /INSERT INTO tarefas/.test(c.sql))!
    expect(String(taskInsert.params[3])).toContain('(sha da base não registrado)')
    expect(String(taskInsert.params[3])).toContain('(lista indisponível')
  })
})
