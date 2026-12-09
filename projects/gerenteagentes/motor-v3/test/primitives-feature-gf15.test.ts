// @vitest-environment node
/**
 * GF15 (task-p2-1174, subtarefa 1) — ramo `feature_deploy_failed_code` da
 * primitiva `feature_create_fix_task` (`src/primitives/feature.ts`, §8.2 item 3
 * em catálogo — mesma mecânica da GF14 para o autofix de deploy por código).
 *
 * Provas (critérios de aceite da subtarefa):
 * 1. falha de deploy classe código (contexto/metadata com eventCode do emitter)
 *    cria 1 tarefa `tipo='desenvolvimento'` (status DERIVADO 'planned') com briefing
 *    canônico GF12 (diagnóstico do envelope, merge commit M, instruções §8.2 —
 *    corrigir na feat, NÃO reverter a base, re-autorizar após) e emite
 *    TASK_CREATED + TASK_RESUME_REQUESTED no outbox com executionIds
 *    `deployfix-<batchId>`/`deployfix-resume-<batchId>` e actor
 *    `motor-v3-deploy-failure` (dedup de logical key preservado com GF12/GF13);
 * 2. portão "máximo 1 deployfix ABERTA por funcionalidade" ANTES de qualquer
 *    escrita — aberta de OUTRO batchId → skipped 'open_fix_task_exists', zero
 *    INSERT e zero outbox (a única query do handler é o portão);
 * 3. reentrega do MESMO batch (portão deixa passar — tarefa anterior terminal)
 *    → dedup por external_id → duplicate:true, zero outbox;
 * 4. classe infraestrutura jamais gera tarefa (paridade GF12/GF13);
 * 5. batchId ausente → falha estruturada; sem projeto → 'sem_projeto_id';
 *    projeto_id explícito dispensa o fallback por slug;
 * 6. famílias independentes: syncfix aberta não trava deployfix e vice-versa
 *    (portão filtra pelo prefixo da própria família);
 * 7. sem eventCode, o caminho GF12 default permanece idêntico (nenhum portão
 *    `external_id LIKE` é executado) — as suítes primitives-feature-gf13 e
 *    deploy-repository-block-failure-gf12 seguem verdes sem alteração;
 * 8. handler nunca lança: pool ausente e erros de SQL viram falha estruturada.
 */
import { describe, expect, it } from 'vitest'
import type { PrimitiveContext } from '../src/primitives/types.js'
import { createFeaturePrimitives } from '../src/primitives/feature.js'

// ---------------------------------------------------------------------------
// Pool fake — mesmo mecanismo das suítes GF13/GF14 (registra SQL, responde por
// regra; regras avaliam em ordem de registro)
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

/** Envelope do emitter GF13 para o evento de deploy (§8.3): metadata com eventCode + campos. */
function deployCtx(pool: FakePool, metadata: Record<string, unknown>): PrimitiveContext {
  return {
    taskId: 'feature-event:feature_deploy_failed_code:77:310',
    executionId: 'feature-event:feature_deploy_failed_code:77:310',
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

const FALHA_DEPLOY = {
  eventCode: 'feature_deploy_failed_code',
  funcionalidadeId: 77,
  batchId: 310,
  classe: 'codigo',
  diagnostico: 'Build quebrou no gate do bloco: error TS2345 em src/pagamento.ts',
  reason: 'reason_nao_deve_vencer_o_diagnostico',
}

/** Wiring padrão do ramo deploy: sem aberta, projeto via fallback, INSERT ok. */
function wireDeploy(pool: FakePool, state: {
  openRows?: unknown[]
  tarefaRows: number
  pcRows?: unknown[]
  factRows?: unknown[]
}) {
  pool.setRule(/external_id LIKE/, () => rows(state.openRows ?? []))
  pool.setRule(/projetos_captados/, () => rows(state.pcRows ?? [{ id: 9 }]))
  pool.setRule(/SELECT slug,base_branch FROM funcionalidades/, () => rows([{ slug: 'checkout', base_branch: 'main' }]))
  pool.setRule(/deploy_requests/, () => rows(state.factRows ?? [{ merge_commit_sha: 'MSHA1234' }]))
  pool.setRule(/INSERT INTO tarefas/, () => header(state.tarefaRows, state.tarefaRows > 0 ? 900 : 0))
  pool.setRule(/INSERT INTO motor_outbox/, () => header(1))
}

// ---------------------------------------------------------------------------
// 1. Criação na falha de deploy classe código (aceite 1)
// ---------------------------------------------------------------------------

describe('GF15 feature_create_fix_task — origem feature_deploy_failed_code', () => {
  it('deploy falho classe código cria 1 tarefa desenvolvimento/planned com briefing canônico e emite TASK_CREATED+TASK_RESUME_REQUESTED', async () => {
    const pool = fakePool()
    wireDeploy(pool, { tarefaRows: 1 })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(deployCtx(pool, FALHA_DEPLOY), undefined)

    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({
      created: true, externalId: 'deployfix-310', databaseTaskId: 900,
      funcionalidadeId: 77, batchId: '310',
    })

    // Portão "máximo 1 deployfix aberta" executado ANTES de qualquer INSERT,
    // com o predicado canônico da subtarefa 1 da GF14 e o prefixo da família.
    const gate = pool.calls.find(c => /external_id LIKE/.test(c.sql))!
    expect(gate.sql).toContain('LEFT JOIN task_runtime_facts f ON f.tarefa_id=t.id')
    expect(gate.sql).toContain('(f.terminal_status IS NULL OR f.terminal_status NOT IN (\'completed\',\'cancelled\'))')
    expect(gate.params).toEqual([77, 'deployfix-%'])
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
    expect(taskInsert.params[0]).toBe('deployfix-310')
    expect(taskInsert.params[1]).toBe(9) // projeto resolvido pelo fallback pc.slug=f.project_slug
    expect(taskInsert.params[4]).toBe(77) // funcionalidade_id (linhagem GF6 → feat)
    expect(taskInsert.params[5]).toBe('deployfix-310')

    // Briefing §8.2: diagnóstico do envelope vence o reason; M vem dos facts do
    // lote (params não trouxe); instruções fix-forward + re-autorização.
    const titulo = String(taskInsert.params[2])
    const descricao = String(taskInsert.params[3])
    expect(titulo).toContain('Correção do deploy do bloco: Build quebrou no gate do bloco')
    expect(titulo.length).toBeLessThanOrEqual(200)
    expect(descricao).toContain('**Funcionalidade:** `checkout` (id 77) · **Base:** main')
    expect(descricao).toContain('**Batch:** 310')
    expect(descricao).toContain('**Merge commit (M):** MSHA1234')
    expect(descricao).toContain('### Diagnóstico da falha')
    expect(descricao).toContain(FALHA_DEPLOY.diagnostico)
    expect(descricao).not.toContain('reason_nao_deve_vencer_o_diagnostico')
    expect(descricao).toContain('Corrija a causa na branch `feat/checkout`')
    expect(descricao).toContain('NÃO faça revert do merge na base')
    expect(descricao).toContain('RE-AUTORIZAÇÃO humana')

    // Outbox: exatamente 2 eventos, taskId=externalId, executionIds canônicos
    // e actor GF12/GF13 (dedup de logical key preservado com a chamada direta).
    const outbox = pool.calls.filter(c => /INSERT INTO motor_outbox/.test(c.sql))
    expect(outbox).toHaveLength(2)
    expect(outbox[0]!.params[1]).toBe('TASK_CREATED')
    expect(outbox[1]!.params[1]).toBe('TASK_RESUME_REQUESTED')
    expect(outbox[0]!.params[3]).toBe('deployfix-310')
    expect(outbox[0]!.params[4]).toBe('deployfix-310')
    expect(outbox[1]!.params[3]).toBe('deployfix-310')
    expect(outbox[1]!.params[4]).toBe('deployfix-resume-310')
    const created = JSON.parse(String(outbox[0]!.params[5]))
    const resume = JSON.parse(String(outbox[1]!.params[5]))
    expect(created).toMatchObject({
      databaseTaskId: 900, funcionalidadeId: 77, batchId: '310',
      actor: 'motor-v3-deploy-failure', falhaClasse: 'codigo',
    })
    expect(resume).toMatchObject({
      databaseTaskId: 900, funcionalidadeId: 77, batchId: '310',
      resumedBy: 'motor-v3-deploy-failure',
    })
    // causation do resume é a messageId do TASK_CREATED (padrão GF12)
    expect(String(outbox[1]!.params[7])).toBe(String(outbox[0]!.params[0]))
  })

  it('merge commit M vem de params quando informado (query de facts do lote não roda)', async () => {
    const pool = fakePool()
    wireDeploy(pool, { tarefaRows: 1 })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(
      deployCtx(pool, { ...FALHA_DEPLOY, mergeCommitSha: 'PARAMSHA999' }),
      undefined,
    )
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: true })
    expect(pool.calls.some(c => /deploy_requests/.test(c.sql))).toBe(false)
    const taskInsert = pool.calls.find(c => /INSERT INTO tarefas/.test(c.sql))!
    expect(String(taskInsert.params[3])).toContain('**Merge commit (M):** PARAMSHA999')
  })

  it('sem M em lugar nenhum → briefing registra a ausência honestamente', async () => {
    const pool = fakePool()
    wireDeploy(pool, { tarefaRows: 1, factRows: [] })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(deployCtx(pool, FALHA_DEPLOY), undefined)
    expect(result.success).toBe(true)
    const taskInsert = pool.calls.find(c => /INSERT INTO tarefas/.test(c.sql))!
    expect(String(taskInsert.params[3])).toContain('**Merge commit (M):** não registrado neste lote')
  })
})

// ---------------------------------------------------------------------------
// 2. Portão "máximo 1 deployfix aberta" (aceite 2)
// ---------------------------------------------------------------------------

describe('GF15 — máximo 1 tarefa deployfix aberta por funcionalidade', () => {
  it('deployfix ABERTA de OUTRO batchId → skipped open_fix_task_exists, zero INSERT e zero outbox', async () => {
    const pool = fakePool()
    pool.setRule(/external_id LIKE/, () => rows([{ id: 812, external_id: 'deployfix-299' }]))
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(
      deployCtx(pool, { ...FALHA_DEPLOY, batchId: 311 }),
      undefined,
    )
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({
      created: false, skipped: 'open_fix_task_exists', existingTaskId: 812, existingExternalId: 'deployfix-299',
    })
    // NENHUM outro efeito: nem classe adiante do portão, nem projeto, nem
    // briefing, nem INSERT, nem eventos — a única query é o portão.
    expect(pool.calls).toHaveLength(1)
    expect(pool.calls.filter(c => /INSERT INTO/.test(c.sql))).toHaveLength(0)
  })

  it('syncfix ABERTA não trava deployfix (famílias independentes — portão vê só deployfix-)', async () => {
    const pool = fakePool()
    // Fake "stateful": o DB tem 1 syncfix aberta; o portão deployfix (LIKE
    // 'deployfix-%') não a enxerga e o handler segue para a criação.
    pool.setRule(/external_id LIKE/, (_sql, params) => rows(
      String(params[1] ?? '').startsWith('syncfix-') ? [{ id: 800, external_id: 'syncfix-77-aaaa' }] : [],
    ))
    wireDeploy(pool, { tarefaRows: 1 })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(deployCtx(pool, FALHA_DEPLOY), undefined)
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: true, externalId: 'deployfix-310' })
    const gate = pool.calls.find(c => /external_id LIKE/.test(c.sql))!
    expect(gate.params[1]).toBe('deployfix-%')
  })

  it('deployfix ABERTA não trava syncfix (inverso — ramo GF14 vê só syncfix-)', async () => {
    const pool = fakePool()
    pool.setRule(/external_id LIKE/, (_sql, params) => rows(
      String(params[1] ?? '').startsWith('deployfix-') ? [{ id: 812, external_id: 'deployfix-310' }] : [],
    ))
    pool.setRule(/projetos_captados/, () => rows([{ id: 9 }]))
    pool.setRule(/SELECT slug,base_branch FROM funcionalidades/, () => rows([{ slug: 'checkout', base_branch: 'main' }]))
    pool.setRule(/INSERT INTO tarefas/, () => header(1, 950))
    pool.setRule(/INSERT INTO motor_outbox/, () => header(1))
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(deployCtx(pool, {
      eventCode: 'feature_sync_conflict', funcionalidadeId: 77,
      baseSha: 'a1b2c3d4', featSha: 'feedface', slug: 'checkout', branch: 'feat/checkout', arquivos: ['a.ts'],
    }), undefined)
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: true, origin: 'sync_conflict' })
    expect(String((result.data as Record<string, unknown>).externalId)).toMatch(/^syncfix-77-/)
  })
})

// ---------------------------------------------------------------------------
// 3. Reentrega do MESMO batch — dedup por external_id (aceite 3)
// ---------------------------------------------------------------------------

describe('GF15 — reentrega do mesmo batch', () => {
  it('INSERT 0 rows (external_id existente) → duplicate:true, nenhum evento de outbox', async () => {
    const pool = fakePool()
    // Portão não encontra aberta (ex.: a tarefa do batch terminou), mas o
    // external_id do MESMO batch já está gravado → NOT EXISTS zera o INSERT.
    wireDeploy(pool, { tarefaRows: 0 })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(deployCtx(pool, FALHA_DEPLOY), undefined)
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: false, duplicate: true, externalId: 'deployfix-310', funcionalidadeId: 77 })
    expect(pool.calls.filter(c => /INSERT INTO motor_outbox/.test(c.sql))).toHaveLength(0)
    expect(pool.calls.filter(c => /INSERT INTO tarefas/.test(c.sql))).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// 4. Classe, batchId e projeto (aceites 4 e 5)
// ---------------------------------------------------------------------------

describe('GF15 — classe da causa e dependências de entrada', () => {
  it('classe infraestrutura → skipped classe_infraestrutura com zero INSERT e zero outbox (paridade GF12/GF13)', async () => {
    const pool = fakePool()
    wireDeploy(pool, { tarefaRows: 1 })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(
      deployCtx(pool, { ...FALHA_DEPLOY, classe: 'infraestrutura' }),
      undefined,
    )
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({
      created: false, skipped: 'classe_infraestrutura', funcionalidadeId: 77, externalId: 'deployfix-310',
    })
    expect(pool.calls.filter(c => /INSERT INTO/.test(c.sql))).toHaveLength(0)
  })

  it('batchId ausente → failure estruturada (nenhum INSERT, mensagem canônica GF12)', async () => {
    const pool = fakePool()
    wireDeploy(pool, { tarefaRows: 1 })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const { batchId: _omit, ...semBatch } = FALHA_DEPLOY
    const result = await createFix.handler(deployCtx(pool, semBatch), undefined)
    expect(result.success).toBe(false)
    expect(result.message).toContain('batchId')
    expect(result.message).toContain('deployfix-<batchId>')
    expect(pool.calls.filter(c => /INSERT INTO/.test(c.sql))).toHaveLength(0)
  })

  it('sem projetoId nem fallback por slug → skipped sem_projeto_id, zero INSERT', async () => {
    const pool = fakePool()
    pool.setRule(/external_id LIKE/, () => rows([]))
    pool.setRule(/projetos_captados/, () => rows([]))
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(deployCtx(pool, FALHA_DEPLOY), undefined)
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: false, skipped: 'sem_projeto_id', funcionalidadeId: 77, externalId: 'deployfix-310' })
    expect(pool.calls.filter(c => /INSERT INTO/.test(c.sql))).toHaveLength(0)
  })

  it('projeto_id vem de params quando informado (fallback projetos_captados não roda)', async () => {
    const pool = fakePool()
    wireDeploy(pool, { tarefaRows: 1 })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(deployCtx(pool, { ...FALHA_DEPLOY, projetoId: 42 }), undefined)
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: true })
    expect(pool.calls.some(c => /projetos_captados/.test(c.sql))).toBe(false)
    const taskInsert = pool.calls.find(c => /INSERT INTO tarefas/.test(c.sql))!
    expect(taskInsert.params[1]).toBe(42)
  })
})

// ---------------------------------------------------------------------------
// 5. Fronteira com o caminho legado (aceite 7)
// ---------------------------------------------------------------------------

describe('GF15 — fronteira com o caminho GF12 default', () => {
  it('sem eventCode: caminho legado intacto (nenhum portão external_id LIKE; batchId direto, external_id deployfix)', async () => {
    const pool = fakePool()
    pool.setRule(/SELECT slug,base_branch FROM funcionalidades/, () => rows([{ slug: 'checkout', base_branch: 'main' }]))
    pool.setRule(/deploy_requests/, () => rows([{ merge_commit_sha: 'MSHA1234' }]))
    pool.setRule(/INSERT INTO tarefas/, () => header(1, 777))
    pool.setRule(/INSERT INTO motor_outbox/, () => header(1))
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(
      { ...deployCtx(pool, { funcionalidadeId: 5, batchId: 42, projetoId: 3, diagnostico: 'build quebrou' }), metadata: undefined } as PrimitiveContext,
      { funcionalidadeId: 5, batchId: 42, projetoId: 3, diagnostico: 'build quebrou' },
    )
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ created: true, externalId: 'deployfix-42' })
    // O default GF12 não conhece o portão da GF15 nem o fallback da GF14:
    expect(pool.calls.some(c => /external_id LIKE/.test(c.sql))).toBe(false)
    expect(pool.calls.some(c => /projetos_captados/.test(c.sql))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 6. Invariante de falha — handler nunca lança (aceite 8)
// ---------------------------------------------------------------------------

describe('GF15 — handler nunca lança', () => {
  it('pool ausente (sem deps e sem db no contexto) → failure estruturada, zero query', async () => {
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({})
    const ctx = {
      taskId: 'feature-event:feature_deploy_failed_code:77:310',
      executionId: 'feature-event:feature_deploy_failed_code:77:310',
      metadata: FALHA_DEPLOY,
    } as PrimitiveContext & { metadata: Record<string, unknown> }
    const result = await createFix.handler(ctx, undefined)
    expect(result.success).toBe(false)
    expect(result.message).toContain('pool não disponível')
  })

  it('erro no SELECT do portão aberto → success=false com message, sem exceção', async () => {
    const pool = fakePool()
    pool.setRule(/external_id LIKE/, () => { throw new Error('boom-gate-deploy') })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(deployCtx(pool, FALHA_DEPLOY), undefined)
    expect(result.success).toBe(false)
    expect(result.message).toContain('boom-gate-deploy')
  })

  it('erro no INSERT → success=false com message (nenhum evento publicado)', async () => {
    const pool = fakePool()
    pool.setRule(/external_id LIKE/, () => rows([]))
    pool.setRule(/projetos_captados/, () => rows([{ id: 9 }]))
    pool.setRule(/SELECT slug,base_branch FROM funcionalidades/, () => rows([{ slug: 'checkout', base_branch: 'main' }]))
    pool.setRule(/deploy_requests/, () => rows([{ merge_commit_sha: 'MSHA1234' }]))
    pool.setRule(/INSERT INTO tarefas/, () => { throw new Error('boom-insert-deploy') })
    const { featureCreateFixTask: createFix } = createFeaturePrimitives({ pool })
    const result = await createFix.handler(deployCtx(pool, FALHA_DEPLOY), undefined)
    expect(result.success).toBe(false)
    expect(result.message).toContain('boom-insert-deploy')
    expect(pool.calls.filter(c => /INSERT INTO motor_outbox/.test(c.sql))).toHaveLength(0)
  })
})
