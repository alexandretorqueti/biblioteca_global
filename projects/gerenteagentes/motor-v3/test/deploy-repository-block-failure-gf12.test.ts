// @vitest-environment node
/**
 * GF12 (subtarefa 3, §8.2) — falha DEFINITIVA de deploy do bloco em `completeBatch`.
 *
 * Provas (espelho do stateful de `deploy-repository-block-completion.test.ts`):
 * 1. falha classe 'codigo' → `UPDATE funcionalidades SET deploy_autorizado=0`
 *    (condicionado, só a flag) ANTES do commit; UM `bloqueios` com
 *    `funcionalidade_id` e `tarefa_id`/`subtarefa_id` NULL; ZERO bloqueios por
 *    tarefa do lote; tarefa de correção (`deployfix-<batchId>`) na funcionalidade
 *    com `TASK_CREATED` + `TASK_RESUME_REQUESTED` no outbox da mesma transação;
 *    requests → `aguardando_bloco`/batch_id NULL na MESMA transação (§8.2.5 novo
 *    — nunca mais 'pending' despachável; loop 574/576); eco
 *    `feature_deploy_failed_code` só após o commit;
 * 2. falha classe 'infraestrutura' → revogação + bloqueio na funcionalidade +
 *    alerta de chat deduplicado, SEM nenhum INSERT em `tarefas` (negativa);
 * 3. reentrega (batch já terminal, affectedRows=0 no UPDATE de batches) → no-op
 *    completo: sem segundo bloqueio, sem segunda tarefa de correção, sem eco;
 * 4. lote avulso (vínculo NULL) → sequência de SQL do caminho de falha idêntica
 *    à atual (snapshot de queries; nenhuma query de bloco);
 * 5. tarefas do bloco permanecem completed: nenhum TASK_BLOCKED emitido no lote
 *    vinculado;
 * 6. fix-forward: nenhum comando/código de revert no caminho de falha do bloco
 *    (invariante por ausência — verificado no fonte do método) e nenhuma
 *    referência a git nas queries gravadas.
 *
 * Extensão GF15 (task-p2-1174, subtarefa 2) — portão "máximo 1 deployfix
 * ABERTA por funcionalidade" ANTES do INSERT em `failBlockBatchAtomically`
 * (mesma transação do `completeBatch`, espelho do gate da ST1 na primitiva
 * `feature_create_fix_task`):
 * 7. deployfix aberta de batch anterior → zero INSERT em `tarefas`, zero
 *    TASK_CREATED/TASK_RESUME_REQUESTED, eco reusa a tarefa existente com
 *    skipped='open_fix_task_exists' (bloqueio/revogação/reenfileiramento/
 *    alerta idênticos à GF12);
 * 8. deployfix anterior RESOLVIDA (completed/cancelled nos facts) → tarefa nova
 *    criada normalmente (gate só trava abertas);
 * 9. syncfix aberta na mesma funcionalidade → NÃO interfere: deployfix é
 *    criada (famílias não colidem — LIKE `deployfix-%`);
 * 10. classe infraestrutura → nenhum gate executado, nenhuma tarefa (paridade
 *     GF12: o portão pertence só ao ramo 'codigo').
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { CLAUSULA_SQL_TAREFA_ABERTA, PREFIXO_EXTERNAL_ID_DEPLOY_FIX, isTarefaAbertaPorTerminalStatus } from '../src/features/sync-fix-task.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const BATCH = 'batch-gf12-failure'
const FN_ID = 88
const PROJETO_ID = 5
const MERGE_FACTS = 'a'.repeat(40)

interface FakeState {
  entries: Array<{ kind: 'begin' | 'query' | 'commit' | 'rollback'; sql?: string; params?: unknown[] }>
  batchAffected: number
  requestRows: Array<Record<string, unknown>>
  factRows: Array<Record<string, unknown>>
  fnDeployAutorizado: number
  fnRow: { slug: string; base_branch: string } | null
  bloqueioInserts: Array<Record<string, unknown>>
  tarefaInserts: Array<Record<string, unknown>>
  chatInserts: Array<{ tarefaId: number; texto: string }>
  /**
   * GF15: candidatos do portão "máximo 1 deployfix aberta" — o roteador aplica o
   * predicado canônico (família do LIKE + `isTarefaAbertaPorTerminalStatus` +
   * escopo da funcionalidade), espelhando o SQL emitido sem duplicá-lo.
   */
  openFixTaskRows: Array<{ id: number; external_id: string; terminal_status: string | null; funcionalidade_id?: number }>
  failOn?: string
}

function linkedRows(): Array<Record<string, unknown>> {
  return [
    { external_id: 'task-a', task_id: 11, requested_at: new Date(), started_at: new Date(), batch_funcionalidade_id: FN_ID, batch_expected_commit: 'e'.repeat(40), projeto_id: PROJETO_ID },
    { external_id: 'task-b', task_id: 12, requested_at: new Date(), started_at: new Date(), batch_funcionalidade_id: FN_ID, batch_expected_commit: 'e'.repeat(40), projeto_id: PROJETO_ID },
  ]
}

function avulsoRows(): Array<Record<string, unknown>> {
  return linkedRows().map(row => {
    const copy = { ...row }
    delete copy.batch_funcionalidade_id
    delete copy.batch_expected_commit
    delete copy.projeto_id
    return copy
  })
}

function fakeState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    entries: [],
    batchAffected: 1,
    requestRows: linkedRows(),
    factRows: [{ merge_commit_sha: MERGE_FACTS }],
    fnDeployAutorizado: 1,
    fnRow: { slug: 'bloco-gf12', base_branch: 'base-desenvolvimento' },
    bloqueioInserts: [],
    tarefaInserts: [],
    chatInserts: [],
    openFixTaskRows: [],
    ...overrides,
  }
}

/** Roteador stateful do lote de falha GF11/GF12 + infraestrutura do pool falso. */
function route(state: FakeState, sql: string, params: unknown[]): [unknown, unknown] {
  const normalized = sql.replace(/\s+/g, ' ')
  state.entries.push({ kind: 'query', sql: normalized, params })
  if (state.failOn && normalized.includes(state.failOn)) throw new Error(`falha injetada: ${state.failOn}`)
  // task-p2-1359/2394: SELECT do DerivedTaskStatusResolver (captura do estado
  // derivado antes das escritas, no append realtime do completeBatch) — o
  // espaçamento do alias difere do gate GF15 e a resposta vazia deriva
  // 'planned', deixando o gate contável pelo fragmento próprio.
  if (normalized.includes('LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id')) return [[], []]
  if (normalized.includes('UPDATE deploy_batches SET status')) return [{ affectedRows: state.batchAffected }, []]
  if (normalized.includes('SELECT t.external_id,dr.tarefa_id')) return [state.requestRows, []]
  if (normalized.includes('UPDATE funcionalidades SET deploy_autorizado=0')) {
    const before = state.fnDeployAutorizado
    state.fnDeployAutorizado = 0
    return [{ affectedRows: before === 1 ? 1 : 0 }, []]
  }
  if (normalized.includes('SELECT slug,base_branch FROM funcionalidades')) return [state.fnRow ? [{ ...state.fnRow }] : [], []]
  if (normalized.includes('UPDATE funcionalidades')) return [{ affectedRows: 0 }, []]
  if (normalized.includes('UPDATE deploy_requests SET status')) return [{ affectedRows: state.requestRows.length }, []]
  if (normalized.includes('INSERT INTO bloqueios')) {
    // INSERT ... SELECT (caminho avulso) não expõe params de linha; o do bloco sim.
    state.bloqueioInserts.push(normalized.includes('VALUES (NULL,NULL') ? { funcionalidade_id: params[0], block_reason: params[1], block_command: params[2], block_excerpt: params[3] } : { por_tarefa: true })
    return [{ affectedRows: state.requestRows.length, insertId: 500 + state.bloqueioInserts.length }, []]
  }
  if (normalized.includes('INSERT INTO tarefas')) {
    state.tarefaInserts.push({ external_id: params[0], projeto_id: params[1], titulo: params[2], descricao: params[3], funcionalidade_id: params[4] })
    return [{ affectedRows: 1, insertId: 900 + state.tarefaInserts.length }, []]
  }
  if (normalized.includes('INSERT INTO tarefa_chats')) {
    state.chatInserts.push({ tarefaId: Number(params[0]), texto: String(params[1]) })
    return [{ affectedRows: 1, insertId: state.chatInserts.length }, []]
  }
  if (normalized.includes('INSERT INTO motor_outbox')) return [{ affectedRows: 1, insertId: state.entries.length }, []]
  if (normalized.includes('FROM tarefas t LEFT JOIN task_runtime_facts')) {
    // GF15 — portão "máximo 1 deployfix aberta": simula o predicado canônico do
    // SQL (LIKE da família paramêtrica + tarefa aberta + funcionalidade) usando o
    // espelho puro de sync-fix-task (a cláusula em si é assertada nos casos).
    const prefix = String(params[1] ?? '').replace(/%+$/g, '') || PREFIXO_EXTERNAL_ID_DEPLOY_FIX
    const rows = state.openFixTaskRows
      .filter(row => row.external_id.startsWith(prefix)
        && (row.funcionalidade_id ?? FN_ID) === Number(params[0])
        && isTarefaAbertaPorTerminalStatus(row.terminal_status))
      .map(row => ({ id: row.id, external_id: row.external_id }))
    return [rows, []]
  }
  if (normalized.includes('SELECT f.merge_commit_sha')) return [state.factRows, []]
  if (normalized.includes('depends_on_task_id IN')) return [[], []]
  if (normalized.includes("WHERE dr.status='pending'")) return [[], []]
  if (normalized.includes('UPDATE motor_deploy_lock')) return [{ affectedRows: 1 }, []]
  if (/^\s*SELECT/i.test(normalized)) return [[], []]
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
  return new DeployRepository(pool, '/wt-gf12', {
    flagResolver: async () => false,
    baseHeadResolver: async () => 'unused-head',
  })
}

function sourceMessage(): QueueMessage {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'task-a',
    executionId: `deploy-result-${BATCH}`, payload: { batchId: BATCH, status: 'failed' },
  })
}

function outboxEntries(state: FakeState): Array<{ type: string; taskId: string; payload?: Record<string, unknown> }> {
  return state.entries
    .filter(entry => entry.kind === 'query' && entry.sql?.includes('INSERT INTO motor_outbox'))
    .map(entry => {
      const params = entry.params as unknown[]
      let payload: Record<string, unknown> | undefined
      try { payload = typeof params[5] === 'string' ? JSON.parse(params[5]) : undefined } catch { payload = undefined }
      return { type: String(params[1]), taskId: String(params[3]), payload }
    })
}

function sqlsWith(state: FakeState, fragment: string): string[] {
  return state.entries.filter(entry => entry.sql?.includes(fragment)).map(entry => String(entry.sql))
}

function indexOfSql(state: FakeState, fragment: string): number {
  return state.entries.findIndex(entry => entry.kind === 'query' && entry.sql?.includes(fragment))
}

function echoed(logSpy: ReturnType<typeof vi.spyOn>, event: string): Array<Record<string, unknown>> {
  return logSpy.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.includes(`"event":"${event}"`))
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

const REASON_CODIGO = 'Gate pre_deploy do commit composto falhou (exit=1 | build failed: 2 erros tsc)'
const REASON_INFRA = 'script blue-green retornou timeout: processo remoto não produziu resultado dentro do timeout'

afterEach(() => { vi.restoreAllMocks() })

describe('GF12 subtarefa 3 — completeBatch falha definitiva do bloco', () => {
  it('falha classe código: revogação ANTES do commit + bloqueio na funcionalidade (tarefa_id NULL) + tarefa de correção + requests pending + eco pós-commit', async () => {
    const state = fakeState()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const taskIds = await makeRepo(state).completeBatch(BATCH, false, REASON_CODIGO, sourceMessage())
    expect(taskIds).toEqual(['task-a', 'task-b'])

    const idxRevoke = indexOfSql(state, 'UPDATE funcionalidades SET deploy_autorizado=0')
    const idxCommit = state.entries.findIndex(entry => entry.kind === 'commit')
    const idxBegin = state.entries.findIndex(entry => entry.kind === 'begin')
    expect(idxBegin).toBeGreaterThanOrEqual(0)
    expect(idxRevoke).toBeGreaterThan(-1)
    expect(idxRevoke).toBeLessThan(idxCommit)
    expect(state.entries.filter(entry => entry.kind === 'commit')).toHaveLength(1)

    // revogação toca SÓ a flag (espelho do guard de completeFeatureBlock)
    const revokeSql = sqlsWith(state, 'UPDATE funcionalidades')[0]
    expect(revokeSql).toBe('UPDATE funcionalidades SET deploy_autorizado=0,updated_at=NOW() WHERE id=? AND deploy_autorizado=1')
    expect(state.entries[idxRevoke].params).toEqual([FN_ID])
    expect(sqlsWith(state, "status='concluida'")).toHaveLength(0)
    expect(sqlsWith(state, 'sync_state')).toHaveLength(0)
    expect(sqlsWith(state, 'last_synced_base_sha')).toHaveLength(0)

    // UM bloqueio da funcionalidade; ZERO bloqueios por tarefa do lote
    expect(state.bloqueioInserts).toHaveLength(1)
    expect(state.bloqueioInserts[0]).toMatchObject({
      funcionalidade_id: FN_ID, block_reason: 'feature_deploy_failed_code', block_command: `motor-v3:deploy:${BATCH}`,
    })
    expect(String(state.bloqueioInserts[0].block_excerpt)).toContain('Gate pre_deploy')
    expect(sqlsWith(state, "SELECT tarefa_id,NULL,'deploy_failed'")).toHaveLength(0)
    const bloqueioSql = sqlsWith(state, 'INSERT INTO bloqueios')[0]
    expect(bloqueioSql).toContain('(tarefa_id,subtarefa_id,funcionalidade_id,block_reason,block_command,block_excerpt,blocked_at)')
    expect(bloqueioSql).toContain('VALUES (NULL,NULL')

    // tarefa de correção na funcionalidade (linhaagem GF6) + eventos na mesma transação
    expect(state.tarefaInserts).toHaveLength(1)
    const fix = state.tarefaInserts[0]
    expect(fix.external_id).toBe(`deployfix-${BATCH}`)
    expect(Number(fix.projeto_id)).toBe(PROJETO_ID)
    expect(Number(fix.funcionalidade_id)).toBe(FN_ID)
    expect(String(fix.titulo)).toContain('Correção do deploy do bloco:')
    expect(String(fix.descricao)).toContain(MERGE_FACTS)
    expect(String(fix.descricao)).toContain('feat/bloco-gf12')
    expect(String(fix.descricao)).toContain(REASON_CODIGO)
    expect(String(fix.descricao)).toContain('base-desenvolvimento')
    const types = outboxEntries(state)
    expect(types.filter(t => t.type === 'TASK_CREATED').map(t => t.taskId)).toEqual([`deployfix-${BATCH}`])
    expect(types.filter(t => t.type === 'TASK_RESUME_REQUESTED').map(t => t.taskId)).toEqual([`deployfix-${BATCH}`])
    const idxFix = indexOfSql(state, 'INSERT INTO tarefas')
    expect(idxFix).toBeGreaterThan(-1)
    expect(idxFix).toBeLessThan(idxCommit)
    // intake automático (subtarefa 3, incidente 1247): INSERT NÃO pausa a tarefa
    // (paused_at NULL explícito) e declara auto_start=1 — o resume publicado
    // junto precisa ser claimável pelo coordenador; nascendo pausada morria em silêncio.
    expect(sqlsWith(state, 'INSERT INTO tarefas')[0]).toMatch(
      /funcionalidade_id,auto_start,paused_at,created_at,updated_at\)\s+SELECT \?,\?,\?,\?, 'desenvolvimento',\?,1,NULL,NOW\(\),NOW\(\)/,
    )

    // requests RETIDOS na MESMA transação (§8.2.5 novo): aguardando_bloco sem
    // batch + motivo canônico; batch segue failed com last_error
    const requeueSql = sqlsWith(state, "SET status='aguardando_bloco', batch_id=NULL")
    expect(requeueSql).toHaveLength(1)
    expect(requeueSql[0]).toContain('started_at=NULL')
    const requeueParams = state.entries[indexOfSql(state, "SET status='aguardando_bloco', batch_id=NULL")].params as unknown[]
    expect(String(requeueParams[0])).toContain('aguardando_bloco:autorizacao_pendente')
    expect(String(requeueParams[0])).toContain('deploy_bloco_codigo:')
    expect(sqlsWith(state, "UPDATE deploy_requests SET status=?,last_error=?,finished_at=NOW()")).toHaveLength(0)
    expect(state.entries.some(entry => entry.sql?.includes('UPDATE deploy_batches SET status=?') && (entry.params as unknown[])[0] === 'failed')).toBe(true)

    // eventos de falha mantidos COM o motivo do bloco no payload; TASK_BLOCKED suprimido
    expect(types.filter(t => t.type === 'DEPLOY_BATCH_FAILED')).toHaveLength(1)
    expect(types.filter(t => t.type === 'DEPLOY_BATCH_FAILED')[0].payload?.blockReason).toBe('feature_deploy_failed_code')
    expect(types.filter(t => t.type === 'TASK_DEPLOY_BLOCKED')).toHaveLength(2)
    expect(types.filter(t => t.type === 'TASK_DEPLOY_BLOCKED').every(t => t.payload?.blockReason === 'feature_deploy_failed_code')).toBe(true)
    expect(types.filter(t => t.type === 'TASK_BLOCKED')).toHaveLength(0)
    expect(types.filter(t => t.type === 'TASK_DEPLOYED')).toHaveLength(0)

    // alerta deduplicado no chat de cada tarefa membro, com âncora do módulo block-failure
    expect(state.chatInserts).toHaveLength(2)
    expect(state.chatInserts.map(c => c.tarefaId).sort()).toEqual([11, 12])
    expect(state.chatInserts.every(c => c.texto.includes(`[motor-v3:feature-deploy-failed:${FN_ID}:${BATCH}]`))).toBe(true)
    expect(state.chatInserts.every(c => /revogada/i.test(c.texto))).toBe(true)

    // eco estruturado só após o commit confirmado
    const events = echoed(logSpy, 'feature_deploy_failed_code')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      event: 'feature_deploy_failed_code',
      funcionalidadeId: FN_ID,
      batchId: BATCH,
      blockId: 501,
      fixTaskExternalId: `deployfix-${BATCH}`,
      requestsReenfileirados: 2,
    })
    const idxEcho = state.entries.findIndex(entry => entry.kind === 'commit')
    expect(idxEcho).toBeLessThan(state.entries.length) // commit aconteceu
    expect(echoed(logSpy, 'feature_block_completed')).toHaveLength(0)
  })

  it('falha classe infraestrutura: revogação + bloqueio na funcionalidade + alerta, SEM tarefa de correção (asserção negativa)', async () => {
    const state = fakeState()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await makeRepo(state).completeBatch(BATCH, false, REASON_INFRA, sourceMessage())

    expect(sqlsWith(state, 'UPDATE funcionalidades SET deploy_autorizado=0')).toHaveLength(1)
    expect(state.bloqueioInserts).toHaveLength(1)
    expect(state.bloqueioInserts[0]).toMatchObject({ funcionalidade_id: FN_ID, block_reason: 'feature_deploy_failed_infra' })
    expect(state.tarefaInserts).toHaveLength(0)
    expect(sqlsWith(state, 'INSERT INTO tarefas')).toHaveLength(0)
    const types = outboxEntries(state)
    expect(types.filter(t => t.type === 'TASK_CREATED')).toHaveLength(0)
    expect(types.filter(t => t.type === 'TASK_BLOCKED')).toHaveLength(0)
    expect(state.chatInserts).toHaveLength(2)
    expect(state.chatInserts[0].texto).toContain('infraestrutura')
    const events = echoed(logSpy, 'feature_deploy_failed_infra')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ funcionalidadeId: FN_ID, batchId: BATCH, fixTaskExternalId: null, requestsReenfileirados: 2 })
    // retenção imediata com motivo marcado por classe (rótulo canônico prefixado)
    const requeueParams = state.entries[indexOfSql(state, "SET status='aguardando_bloco', batch_id=NULL")].params as unknown[]
    expect(String(requeueParams[0])).toContain('aguardando_bloco:autorizacao_pendente')
    expect(String(requeueParams[0])).toContain('deploy_bloco_infraestrutura:')
  })

  it('reentrega: batch já terminal (affectedRows=0 no UPDATE de batches) → no-op completo', async () => {
    const state = fakeState()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const repo = makeRepo(state)

    const first = await repo.completeBatch(BATCH, false, REASON_CODIGO, sourceMessage())
    expect(first).toEqual(['task-a', 'task-b'])
    const bloqueiosAfterFirst = state.bloqueioInserts.length
    const tarefasAfterFirst = state.tarefaInserts.length
    const chatsAfterFirst = state.chatInserts.length
    const commitsAfterFirst = state.entries.filter(entry => entry.kind === 'commit').length
    const echoesAfterFirst = echoed(logSpy, 'feature_deploy_failed_code').length

    state.batchAffected = 0
    const second = await repo.completeBatch(BATCH, false, REASON_CODIGO, sourceMessage())
    expect(second).toEqual([])
    expect(state.bloqueioInserts).toHaveLength(bloqueiosAfterFirst)
    expect(state.tarefaInserts).toHaveLength(tarefasAfterFirst)
    expect(state.chatInserts).toHaveLength(chatsAfterFirst)
    expect(echoed(logSpy, 'feature_deploy_failed_code')).toHaveLength(echoesAfterFirst)
    expect(state.entries.filter(entry => entry.kind === 'commit')).toHaveLength(commitsAfterFirst)
    expect(state.entries.filter(entry => entry.kind === 'rollback')).toHaveLength(1)
    // nenhuma query de bloco depois do guard da reentrega
    const afterSecond = state.entries.slice(state.entries.length - 3)
    expect(afterSecond.some(entry => entry.sql?.includes('funcionalidades'))).toBe(false)
  })

  it('lote avulso (vínculo NULL): sequência SQL do caminho de falha idêntica à atual (snapshot)', async () => {
    const state = fakeState({ requestRows: avulsoRows(), factRows: [] })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const taskIds = await makeRepo(state).completeBatch(BATCH, false, 'script blue-green informou falha', sourceMessage())
    expect(taskIds).toEqual(['task-a', 'task-b'])

    const sequence = state.entries.map(entry => {
      if (entry.kind !== 'query') return entry.kind
      const sql = String(entry.sql)
      if (sql.includes('UPDATE deploy_batches SET status')) return 'update-batches'
      if (sql.includes('SELECT t.external_id,dr.tarefa_id')) return 'select-requests'
      if (sql.includes('LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id')) return 'realtime-antes'
      if (sql.includes('SELECT id, external_id, projeto_id FROM tarefas')) return 'realtime-identity'
      if (sql.includes("UPDATE deploy_requests SET status=?,last_error=?,finished_at=NOW()")) return 'update-requests-failed'
      if (sql.includes('INSERT INTO bloqueios')) return 'bloqueios-por-tarefa'
      if (sql.includes('INSERT INTO motor_outbox')) return `outbox:${String((entry.params as unknown[])[1])}`
      if (sql.includes('depends_on_task_id IN')) return 'dependents'
      if (sql.includes("WHERE dr.status='pending'")) return 'dispatch-groups'
      if (sql.includes('UPDATE motor_deploy_lock')) return 'lock-release'
      return 'other-query'
    })
    expect(sequence).toEqual([
      'begin',
      'update-batches',
      'select-requests',
      // task-p2-1359/2394: captura do status derivado ANTES das escritas por
      // membro (resolver) + leitura de identidade do append depois dos fatos.
      // No mock a identidade vem vazia ⇒ nenhum evento realtime gravado; em
      // MySQL real a emissão é provada em deploy-realtime-status-mysql.
      'realtime-antes',
      'realtime-antes',
      'update-requests-failed',
      'bloqueios-por-tarefa',
      'outbox:DEPLOY_BATCH_FAILED',
      'outbox:TASK_DEPLOY_BLOCKED',
      'outbox:TASK_BLOCKED',
      'realtime-identity',
      'outbox:TASK_DEPLOY_BLOCKED',
      'outbox:TASK_BLOCKED',
      'realtime-identity',
      'dispatch-groups',
      'lock-release',
      'commit',
    ])
    // nenhuma query de bloco no caminho avulso
    expect(sqlsWith(state, 'funcionalidades')).toHaveLength(0)
    expect(sqlsWith(state, 'INSERT INTO tarefas')).toHaveLength(0)
    expect(sqlsWith(state, 'INSERT INTO tarefa_chats')).toHaveLength(0)
    expect(echoed(logSpy, 'feature_deploy_failed_code')).toHaveLength(0)
    expect(echoed(logSpy, 'feature_deploy_failed_infra')).toHaveLength(0)
  })

  it('rollback (INSERT de bloqueio quebra): nenhuma escrita confirmada e nenhum eco', async () => {
    const state = fakeState({ failOn: 'INSERT INTO bloqueios' })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await expect(makeRepo(state).completeBatch(BATCH, false, REASON_CODIGO, sourceMessage())).rejects.toThrow('falha injetada')
    expect(state.entries.some(entry => entry.kind === 'rollback')).toBe(true)
    expect(state.entries.some(entry => entry.kind === 'commit')).toBe(false)
    expect(echoed(logSpy, 'feature_deploy_failed_code')).toHaveLength(0)
    expect(echoed(logSpy, 'feature_deploy_failed_infra')).toHaveLength(0)
  })

  it('fix-forward invariante: o caminho de falha do bloco não contém nenhum código de revert/git', () => {
    const sourcePath = fileURLToPath(new URL('../src/deploy/DeployRepository.ts', import.meta.url))
    const source = readFileSync(sourcePath, 'utf8')
    const start = source.indexOf('private async failBlockBatchAtomically(')
    expect(start).toBeGreaterThan(-1)
    const endMarker = source.indexOf('requestsReenfileirados: Number(requeued', start)
    expect(endMarker).toBeGreaterThan(start)
    const body = source.slice(start, endMarker)
    // nenhum mecanismo de revert/execução de git no método (fix-forward por ausência)
    expect(body).not.toMatch(/\bgit\b/i)
    expect(body).not.toMatch(/revertCommit|git\s+revert|execFile|spawn|child_process/)
    // a única menção a "revert" é a instrução EXPLÍCITA de NÃO reverter no briefing
    const revertLines = body.split('\n').filter(line => /revert/i.test(line))
    expect(revertLines.length).toBeGreaterThan(0)
    expect(revertLines.every(line => line.includes('NÃO faça revert'))).toBe(true)
  })
})

describe('GF15 subtarefa 2 — portão antipilha "máximo 1 deployfix aberta" no failBlockBatchAtomically', () => {
  const GATE_FRAGMENT = 'FROM tarefas t LEFT JOIN task_runtime_facts f ON f.tarefa_id=t.id'

  it('(a) deployfix aberta de batch anterior: zero INSERT/zero eventos de tarefa + reuso no eco, com bloqueio/revogação/reenfileiramento/alerta idênticos à GF12', async () => {
    const state = fakeState({
      openFixTaskRows: [{ id: 777, external_id: 'deployfix-batch-anterior', terminal_status: null }],
    })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const taskIds = await makeRepo(state).completeBatch(BATCH, false, REASON_CODIGO, sourceMessage())
    expect(taskIds).toEqual(['task-a', 'task-b'])

    // Gate: predicado canônico reusado (mesma cláusula da ST1), família
    // deployfix- e escopo da funcionalidade — sem SQL duplicado.
    const gateSql = sqlsWith(state, GATE_FRAGMENT)
    expect(gateSql).toHaveLength(1)
    expect(gateSql[0]).toContain(CLAUSULA_SQL_TAREFA_ABERTA)
    const gateParams = state.entries[indexOfSql(state, GATE_FRAGMENT)].params as unknown[]
    expect(gateParams).toEqual([FN_ID, `${PREFIXO_EXTERNAL_ID_DEPLOY_FIX}%`])
    // Roda DENTRO da transação (mesma conexão: begin < gate < commit).
    const idxBegin = state.entries.findIndex(entry => entry.kind === 'begin')
    const idxGate = indexOfSql(state, GATE_FRAGMENT)
    const idxCommit = state.entries.findIndex(entry => entry.kind === 'commit')
    expect(idxBegin).toBeLessThan(idxGate)
    expect(idxGate).toBeLessThan(idxCommit)

    // Antipilha: nenhum INSERT em tarefas, nenhum TASK_CREATED/TASK_RESUME_REQUESTED.
    expect(state.tarefaInserts).toHaveLength(0)
    expect(sqlsWith(state, 'INSERT INTO tarefas')).toHaveLength(0)
    const types = outboxEntries(state)
    expect(types.filter(t => t.type === 'TASK_CREATED')).toHaveLength(0)
    expect(types.filter(t => t.type === 'TASK_RESUME_REQUESTED')).toHaveLength(0)

    // Demais efeitos da GF12 inalterados: revogação, UM bloqueio da
    // funcionalidade, reenfileiramento, alerta por membro, TASK_BLOCKED suprimido.
    expect(sqlsWith(state, 'UPDATE funcionalidades SET deploy_autorizado=0')).toHaveLength(1)
    expect(state.bloqueioInserts).toHaveLength(1)
    expect(state.bloqueioInserts[0]).toMatchObject({
      funcionalidade_id: FN_ID, block_reason: 'feature_deploy_failed_code', block_command: `motor-v3:deploy:${BATCH}`,
    })
    const requeueParams = state.entries[indexOfSql(state, "SET status='aguardando_bloco', batch_id=NULL")].params as unknown[]
    expect(String(requeueParams[0])).toContain('deploy_bloco_codigo:')
    expect(state.chatInserts).toHaveLength(2)
    expect(state.chatInserts.every(c => c.texto.includes(`[motor-v3:feature-deploy-failed:${FN_ID}:${BATCH}]`))).toBe(true)
    expect(types.filter(t => t.type === 'TASK_BLOCKED')).toHaveLength(0)
    expect(types.filter(t => t.type === 'DEPLOY_BATCH_FAILED')).toHaveLength(1)

    // Eco: reuso da tarefa existente + marcador de skip.
    const events = echoed(logSpy, 'feature_deploy_failed_code')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      funcionalidadeId: FN_ID,
      batchId: BATCH,
      fixTaskExternalId: 'deployfix-batch-anterior',
      skipped: 'open_fix_task_exists',
      existingTaskId: 777,
    })
  })

  it('(b) deployfix anterior resolvida (completed/cancelled nos facts): gate não trava e a tarefa do lote é criada normalmente, sem skipped no eco', async () => {
    const state = fakeState({
      openFixTaskRows: [
        { id: 700, external_id: 'deployfix-batch-passado', terminal_status: 'completed' },
        { id: 701, external_id: 'deployfix-batch-abortado', terminal_status: 'cancelled' },
      ],
    })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await makeRepo(state).completeBatch(BATCH, false, REASON_CODIGO, sourceMessage())

    expect(sqlsWith(state, GATE_FRAGMENT)).toHaveLength(1)
    expect(state.tarefaInserts).toHaveLength(1)
    expect(state.tarefaInserts[0]).toMatchObject({ external_id: `deployfix-${BATCH}`, funcionalidade_id: FN_ID })
    const types = outboxEntries(state)
    expect(types.filter(t => t.type === 'TASK_CREATED').map(t => t.taskId)).toEqual([`deployfix-${BATCH}`])
    expect(types.filter(t => t.type === 'TASK_RESUME_REQUESTED').map(t => t.taskId)).toEqual([`deployfix-${BATCH}`])
    const events = echoed(logSpy, 'feature_deploy_failed_code')
    expect(events).toHaveLength(1)
    expect(events[0].fixTaskExternalId).toBe(`deployfix-${BATCH}`)
    // Caminho sem tarefa aberta: eco byte a byte o da GF12 (sem chaves extras).
    expect(events[0]).not.toHaveProperty('skipped')
    expect(events[0]).not.toHaveProperty('existingTaskId')
  })

  it('(c) lote com syncfix aberta na mesma funcionalidade: famílias não colidem e a deployfix é criada', async () => {
    const state = fakeState({
      openFixTaskRows: [{ id: 800, external_id: 'syncfix-88-abc123', terminal_status: null }],
    })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await makeRepo(state).completeBatch(BATCH, false, REASON_CODIGO, sourceMessage())

    // O gate pergunta SÓ a família deployfix- (LIKE paramétrico) — a syncfix
    // aberta não interfere.
    const gateParams = state.entries[indexOfSql(state, GATE_FRAGMENT)].params as unknown[]
    expect(String(gateParams[1])).toBe(`${PREFIXO_EXTERNAL_ID_DEPLOY_FIX}%`)
    expect(state.tarefaInserts).toHaveLength(1)
    expect(state.tarefaInserts[0]).toMatchObject({ external_id: `deployfix-${BATCH}`, funcionalidade_id: FN_ID })
    const types = outboxEntries(state)
    expect(types.filter(t => t.type === 'TASK_CREATED')).toHaveLength(1)
    expect(types.filter(t => t.type === 'TASK_RESUME_REQUESTED')).toHaveLength(1)
    const events = echoed(logSpy, 'feature_deploy_failed_code')
    expect(events[0]).not.toHaveProperty('skipped')
  })

  it('(d) classe infraestrutura: continua sem tarefa e sem nenhum gate', async () => {
    const state = fakeState({
      // Mesmo com uma deployfix aberta seeded, o ramo infra jamais consulta o gate.
      openFixTaskRows: [{ id: 777, external_id: 'deployfix-batch-anterior', terminal_status: null }],
    })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await makeRepo(state).completeBatch(BATCH, false, REASON_INFRA, sourceMessage())

    expect(sqlsWith(state, GATE_FRAGMENT)).toHaveLength(0)
    expect(sqlsWith(state, 'INSERT INTO tarefas')).toHaveLength(0)
    expect(state.tarefaInserts).toHaveLength(0)
    expect(state.bloqueioInserts).toHaveLength(1)
    const types = outboxEntries(state)
    expect(types.filter(t => t.type === 'TASK_CREATED')).toHaveLength(0)
    const events = echoed(logSpy, 'feature_deploy_failed_infra')
    expect(events).toHaveLength(1)
    expect(events[0].fixTaskExternalId).toBeNull()
    expect(events[0]).not.toHaveProperty('skipped')
  })
})
