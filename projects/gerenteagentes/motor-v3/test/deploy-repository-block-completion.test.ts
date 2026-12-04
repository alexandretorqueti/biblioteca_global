// @vitest-environment node
/**
 * GF11 (subtarefa 5) — encerramento atômico do bloco em `completeBatch`.
 *
 * Provas (§3.1/§4/§5/§9 GF11):
 * 1. sucesso de batch de bloco → `UPDATE funcionalidades SET status='concluida'`
 *    na MESMA transação dos requests `succeeded` (antes do commit), com
 *    `TASK_DEPLOYED` por membro e evento estruturado `feature_block_completed`
 *    (funcionalidadeId, batchId, mergeCommitSha) ecoado só após o commit;
 * 2. recondução (batch já terminal) → no-op idempotente: não reverte, não
 *    duplica UPDATE nem TASK_DEPLOYED; vínculo já `concluida` (0 rows no guard
 *    `AND status='em_andamento'`) → nenhuma escrita extra;
 * 3. falha do lote AVULSO → zero escrita em `funcionalidades`; `deploy_autorizado`,
 *    `sync_state`, `last_synced_base_sha` intocados; sem evento (falha de lote
 *    VINCULADO passou a revogar/bloquear a funcionalidade com a GF12 — provada em
 *    `deploy-repository-block-failure-gf12.test.ts`);
 * 4. lote sem vínculo (avulso/oportunista) → fluxo byte a byte, sem queries
 *    extras de bloco;
 * 5. mergeCommitSha: evidência do promote (`task_runtime_facts.merge_commit_sha`
 *    no escopo do batch) com fallback ao `expected_commit` do compose;
 * 6. convergência: `receiveResult` e `reconcile` (consumidor real sobre o
 *    repositório real) disparam a conclusão atômica; o
 *    `DeployOrphanBatchReconcilerCycle` nunca faz bypass — só reenfileira
 *    `DEPLOY_RECONCILIATION_REQUESTED` (que cai em `reconcile` → `completeBatch`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { DeployOrphanBatchReconcilerCycle } from '../src/deploy/DeployOrphanBatchReconcilerCycle.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'

const BATCH = 'batch-gf11-block'
const FN_ID = 77
const MERGE_FACTS = 'f'.repeat(40)
const COMPOSE_EXPECTED = 'e'.repeat(40)

interface FakeState {
  entries: Array<{ kind: 'begin' | 'query' | 'commit' | 'rollback'; sql?: string; params?: unknown[] }>
  batchAffected: number
  requestRows: Array<Record<string, unknown>>
  factRows: Array<Record<string, unknown>>
  featureAffected: number
  failOn?: string
}

function createRequestRows(linked: boolean): Array<Record<string, unknown>> {
  if (!linked) {
    return [
      { external_id: 'task-a', task_id: 11, requested_at: new Date(), started_at: new Date() },
      { external_id: 'task-b', task_id: 12, requested_at: new Date(), started_at: new Date() },
    ]
  }
  return [
    { external_id: 'task-a', task_id: 11, requested_at: new Date(), started_at: new Date(), batch_funcionalidade_id: FN_ID, batch_expected_commit: COMPOSE_EXPECTED },
    { external_id: 'task-b', task_id: 12, requested_at: new Date(), started_at: new Date(), batch_funcionalidade_id: FN_ID, batch_expected_commit: COMPOSE_EXPECTED },
  ]
}

function runningBatchRow(): Record<string, unknown> {
  return {
    batch_id: BATCH, funcionalidade_id: FN_ID, repo_path: '/repo/gf11', base_branch: 'base-desenvolvimento',
    expected_commit: COMPOSE_EXPECTED, status: 'running', remote_pid: '4242', remote_status_path: '/tmp/status-gf11',
    started_at: new Date(), workspace_path: null, gate_job_id: null, project_layout: 'monorepo',
    repo_path_host: null, git_remote: null, deploy_kind: 'blue-green-api', deploy_script: null,
  }
}

function fakeState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    entries: [],
    batchAffected: 1,
    requestRows: createRequestRows(true),
    factRows: [{ merge_commit_sha: MERGE_FACTS }],
    featureAffected: 1,
    ...overrides,
  }
}

/** Roteador de queries do lote de conclusão + infraestrutura do pool falso. */
function route(state: FakeState, sql: string, params: unknown[]): [unknown, unknown] {
  state.entries.push({ kind: 'query', sql, params })
  if (state.failOn && sql.includes(state.failOn)) throw new Error(`falha injetada: ${state.failOn}`)
  if (sql.includes('UPDATE deploy_batches SET status')) return [{ affectedRows: state.batchAffected }, []]
  if (sql.includes('SELECT t.external_id,dr.tarefa_id')) return [state.requestRows, []]
  if (sql.includes('UPDATE deploy_requests SET status')) return [{ affectedRows: state.requestRows.length }, []]
  if (sql.includes('INSERT INTO bloqueios')) return [{ affectedRows: state.requestRows.length }, []]
  if (sql.includes('INSERT INTO motor_outbox')) return [{ affectedRows: 1, insertId: state.entries.length }, []]
  if (sql.includes('SELECT f.merge_commit_sha')) return [state.factRows, []]
  if (sql.includes('UPDATE funcionalidades')) return [{ affectedRows: state.featureAffected }, []]
  if (sql.includes('depends_on_task_id IN')) return [[], []]
  if (sql.includes("WHERE dr.status='pending'")) return [[], []]
  if (sql.includes('UPDATE motor_deploy_lock')) return [{ affectedRows: 1 }, []]
  if (sql.includes('FROM deploy_batches db')) return [[runningBatchRow()], []]
  if (sql.includes('gate_job_id IS NULL')) return [[], []]
  if (/^\s*SELECT/i.test(sql)) return [[], []]
  return [{ affectedRows: 1 }, []]
}

function makePool(state: FakeState) {
  const connection = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => route(state, sql, params)),
    beginTransaction: vi.fn(async () => { state.entries.push({ kind: 'begin' }) }),
    commit: vi.fn(async () => { state.entries.push({ kind: 'commit' }) }),
    rollback: vi.fn(async () => { state.entries.push({ kind: 'rollback' }) }),
    release: vi.fn(),
  }
  return { pool: { query: vi.fn(async (sql: string, params: unknown[] = []) => route(state, sql, params)), getConnection: vi.fn(async () => connection) } as never, connection }
}

function makeRepo(state: FakeState): DeployRepository {
  const { pool } = makePool(state)
  return new DeployRepository(pool, '/wt-gf11', {
    flagResolver: async () => false,
    baseHeadResolver: async () => 'unused-head',
  })
}

function sourceMessage(): QueueMessage {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'task-a',
    executionId: `deploy-result-${BATCH}`, payload: { batchId: BATCH, status: 'success' },
  })
}

function outboxTypes(state: FakeState): Array<{ type: string; taskId: string }> {
  return state.entries
    .filter(entry => entry.kind === 'query' && entry.sql?.includes('INSERT INTO motor_outbox'))
    .map(entry => ({ type: String((entry.params as unknown[])[1]), taskId: String((entry.params as unknown[])[3]) }))
}

function indexOfSql(state: FakeState, fragment: string): number {
  return state.entries.findIndex(entry => entry.kind === 'query' && entry.sql?.includes(fragment))
}

function sqlsWith(state: FakeState, fragment: string): string[] {
  return state.entries.filter(entry => entry.sql?.includes(fragment)).map(entry => String(entry.sql))
}

function blockEvents(logSpy: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  return logSpy.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.includes('"event":"feature_block_completed"'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

function makeConsumerHarness(state: FakeState, remoteState: 'success' | 'failed' = 'success') {
  const repository = makeRepo(state)
  const remote = { status: vi.fn(async () => ({ state: remoteState, status: remoteState === 'success' ? 0 : 1, diagnostic: null })) }
  const worktrees = { cleanup: vi.fn(async () => ({ artifactSalvage: [] })) }
  const consumer = new DeployConsumer(
    repository, {} as never, remote as never, undefined,
    undefined, undefined, undefined, undefined,
    worktrees as never, undefined, undefined, undefined, undefined, undefined, undefined,
    {},
  )
  return { consumer, repository }
}

afterEach(() => { vi.restoreAllMocks() })

describe('GF11 subtarefa 5 — completeBatch encerra o bloco atomicamente', () => {
  it('sucesso de batch de bloco: concluida na MESMA transação dos requests succeeded + TASK_DEPLOYED por membro + evento', async () => {
    const state = fakeState()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const taskIds = await makeRepo(state).completeBatch(BATCH, true, null, sourceMessage())

    expect(taskIds).toEqual(['task-a', 'task-b'])
    const idxRequestsSucceeded = indexOfSql(state, 'UPDATE deploy_requests SET status')
    const idxFeature = indexOfSql(state, 'UPDATE funcionalidades')
    const idxCommit = state.entries.findIndex(entry => entry.kind === 'commit')
    const idxBegin = state.entries.findIndex(entry => entry.kind === 'begin')
    // mesma transação: depois de marcar requests succeeded, antes do commit único
    expect(idxBegin).toBeGreaterThanOrEqual(0)
    expect(idxFeature).toBeGreaterThan(idxRequestsSucceeded)
    expect(idxFeature).toBeLessThan(idxCommit)
    expect(state.entries.filter(entry => entry.kind === 'commit')).toHaveLength(1)
    expect(sqlsWith(state, 'rollback')).toHaveLength(0)

    const featureSql = sqlsWith(state, 'UPDATE funcionalidades')[0]
    expect(featureSql).toContain("status='concluida'")
    expect(featureSql).toContain("AND status='em_andamento'") // idempotente: nunca reverte
    const featureParams = state.entries[idxFeature].params as unknown[]
    expect(featureParams).toEqual([FN_ID])
    // encerramento é só de status (§4): nada de deploy_autorizado/sync_state/branch
    const allSql = state.entries.map(entry => entry.sql ?? '').join('\n')
    expect(allSql).not.toContain('deploy_autorizado')
    expect(allSql).not.toContain('sync_state')
    expect(allSql).not.toContain('last_synced_base_sha')
    expect(allSql).not.toMatch(/DELETE\s+FROM\s+funcionalidades/i)

    // TASK_DEPLOYED por membro + batch succeeded
    const types = outboxTypes(state)
    expect(types.filter(t => t.type === 'TASK_DEPLOYED').map(t => t.taskId).sort()).toEqual(['task-a', 'task-b'])
    expect(types.some(t => t.type === 'DEPLOY_BATCH_SUCCEEDED')).toBe(true)

    // evento estruturado com os três campos exigidos (+ flag de idempotência)
    const events = blockEvents(logSpy)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      event: 'feature_block_completed', batchId: BATCH, funcionalidadeId: FN_ID, mergeCommitSha: MERGE_FACTS,
    })
  })

  it('mergeCommitSha: facts do promote têm prioridade; sem evidência, cai no expected_commit do compose', async () => {
    const withFacts = fakeState()
    const logA = vi.spyOn(console, 'log').mockImplementation(() => {})
    await makeRepo(withFacts).completeBatch(BATCH, true, null, sourceMessage())
    expect(blockEvents(logA)[0].mergeCommitSha).toBe(MERGE_FACTS)
    logA.mockRestore()

    const withoutFacts = fakeState({ factRows: [] })
    const logB = vi.spyOn(console, 'log').mockImplementation(() => {})
    await makeRepo(withoutFacts).completeBatch(BATCH, true, null, sourceMessage())
    expect(blockEvents(logB)[0].mergeCommitSha).toBe(COMPOSE_EXPECTED)
  })

  it('recondução do commit: segunda chamada é no-op — não reverte, não duplica, não reemite evento', async () => {
    const state = fakeState()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const repo = makeRepo(state)

    const first = await repo.completeBatch(BATCH, true, null, sourceMessage())
    expect(first).toEqual(['task-a', 'task-b'])
    const featureWritesAfterFirst = sqlsWith(state, 'UPDATE funcionalidades').length
    const deployedAfterFirst = outboxTypes(state).filter(t => t.type === 'TASK_DEPLOYED').length
    const commitsAfterFirst = state.entries.filter(entry => entry.kind === 'commit').length

    // recondução: o UPDATE guardado do batch não casa mais (status já terminal)
    state.batchAffected = 0
    const second = await repo.completeBatch(BATCH, true, null, sourceMessage())
    expect(second).toEqual([])
    expect(sqlsWith(state, 'UPDATE funcionalidades')).toHaveLength(featureWritesAfterFirst)
    expect(outboxTypes(state).filter(t => t.type === 'TASK_DEPLOYED')).toHaveLength(deployedAfterFirst)
    expect(blockEvents(logSpy)).toHaveLength(1) // um eco por conclusão real
    // transação da recondução é desfeita (guarda de idempotência), sem commit novo
    expect(state.entries.filter(entry => entry.kind === 'commit')).toHaveLength(commitsAfterFirst)
    expect(state.entries.filter(entry => entry.kind === 'rollback')).toHaveLength(1)
  })

  it('vínculo já concluído (UPDATE 0 rows no guard): fluxo termina normal sem escrita extra e sem reverter status', async () => {
    const state = fakeState({ featureAffected: 0 })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const taskIds = await makeRepo(state).completeBatch(BATCH, true, null, sourceMessage())
    expect(taskIds).toEqual(['task-a', 'task-b'])
    expect(sqlsWith(state, 'UPDATE funcionalidades')).toHaveLength(1)
    expect(sqlsWith(state, 'UPDATE funcionalidades')[0]).toContain("AND status='em_andamento'")
    expect(blockEvents(logSpy)).toHaveLength(1)
    expect(blockEvents(logSpy)[0].featureStatusUpdated).toBe(false)
  })

  it('falha de lote AVULSO (sem vínculo): zero escrita em funcionalidades, deploy_autorizado intacto, sem TASK_DEPLOYED e sem evento (falha de lote vinculado é GF12 — ver deploy-repository-block-failure-gf12.test.ts)', async () => {
    const state = fakeState({ requestRows: createRequestRows(false) })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const taskIds = await makeRepo(state).completeBatch(BATCH, false, 'script blue-green informou falha', sourceMessage())
    expect(taskIds).toEqual(['task-a', 'task-b'])
    expect(sqlsWith(state, 'funcionalidades')).toHaveLength(0)
    expect(sqlsWith(state, 'UPDATE funcionalidades')).toHaveLength(0)
    const allSql = state.entries.map(entry => entry.sql ?? '').join('\n')
    expect(allSql).not.toContain('deploy_autorizado')
    expect(allSql).not.toContain('sync_state')
    const types = outboxTypes(state)
    expect(types.some(t => t.type === 'TASK_DEPLOYED')).toBe(false)
    expect(types.filter(t => t.type === 'TASK_BLOCKED')).toHaveLength(2)
    expect(blockEvents(logSpy)).toHaveLength(0)
  })

  it('lote sem vínculo (avulso/oportunista): fluxo byte a byte — nenhuma query de bloco', async () => {
    const state = fakeState({ requestRows: createRequestRows(false), factRows: [] })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const taskIds = await makeRepo(state).completeBatch(BATCH, true, null, sourceMessage())
    expect(taskIds).toEqual(['task-a', 'task-b'])
    expect(sqlsWith(state, 'funcionalidades')).toHaveLength(0)
    expect(sqlsWith(state, 'SELECT f.merge_commit_sha')).toHaveLength(0)
    expect(outboxTypes(state).filter(t => t.type === 'TASK_DEPLOYED')).toHaveLength(2)
    expect(blockEvents(logSpy)).toHaveLength(0)
  })

  it('falha no meio da transação (UPDATE funcionalidades quebra): rollback, commit e evento nunca acontecem', async () => {
    const state = fakeState({ failOn: 'UPDATE funcionalidades' })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await expect(makeRepo(state).completeBatch(BATCH, true, null, sourceMessage())).rejects.toThrow('falha injetada')
    expect(state.entries.some(entry => entry.kind === 'rollback')).toBe(true)
    expect(state.entries.some(entry => entry.kind === 'commit')).toBe(false)
    expect(blockEvents(logSpy)).toHaveLength(0)
  })

  it('convergência receiveResult: consumidor real → completeBatch atômico do bloco (mesma transação)', async () => {
    const state = fakeState()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { consumer } = makeConsumerHarness(state)
    await consumer.handle(createQueueMessage({
      type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'task-a',
      executionId: `deploy-result-${BATCH}`, payload: { batchId: BATCH, status: 'success' },
    }))
    const idxFeature = indexOfSql(state, 'UPDATE funcionalidades')
    const idxCommit = state.entries.findIndex(entry => entry.kind === 'commit')
    expect(idxFeature).toBeGreaterThan(-1)
    expect(idxFeature).toBeLessThan(idxCommit)
    expect(blockEvents(logSpy)).toHaveLength(1)
    expect(outboxTypes(state).filter(t => t.type === 'TASK_DEPLOYED')).toHaveLength(2)
  })

  it('convergência reconcile (remote success): mesma conclusão atômica do bloco via completeBatch', async () => {
    const state = fakeState()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { consumer } = makeConsumerHarness(state)
    await consumer.handle(createQueueMessage({
      type: 'DEPLOY_RECONCILIATION_REQUESTED', taskId: 'system',
      executionId: `deploy-reconcile-${BATCH}`, payload: { batchId: BATCH },
    }))
    const idxFeature = indexOfSql(state, 'UPDATE funcionalidades')
    const idxCommit = state.entries.findIndex(entry => entry.kind === 'commit')
    expect(idxFeature).toBeGreaterThan(-1)
    expect(idxFeature).toBeLessThan(idxCommit)
    expect(blockEvents(logSpy)).toHaveLength(1)
  })

  it('auditoria DeployOrphanBatchReconcilerCycle: ciclo não conclui bloco por fora — só reenfileira reconcile', async () => {
    const state = fakeState()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { consumer } = makeConsumerHarness(state)
    const cycle = new DeployOrphanBatchReconcilerCycle(consumer, { logEvent: () => {} })
    const result = await cycle.runCycle()

    expect(result.ok).toBe(true)
    // nenhum bypass: o ciclo jamais escreve 'succeeded' em batch/requests nem
    // toca funcionalidades; a conclusão flui pela mensagem dequeada → reconcile
    expect(sqlsWith(state, 'funcionalidades')).toHaveLength(0)
    expect(sqlsWith(state, "status='succeeded'")).toHaveLength(0)
    expect(blockEvents(logSpy)).toHaveLength(0)
    const reconcileEnqueues = state.entries.filter(entry =>
      entry.sql?.includes('INSERT INTO motor_outbox') && (entry.params as unknown[])?.[1] === 'DEPLOY_RECONCILIATION_REQUESTED')
    expect(reconcileEnqueues.length).toBeGreaterThan(0)
  })
})
