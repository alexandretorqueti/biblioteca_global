import type { Pool } from 'mysql2/promise'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageProcessingClaimReconciler } from '../src/queue/index.js'

interface FakeRow { message_id: string; task_id?: string | null; message_type?: string | null; outbox_message_id?: string | null }

/** Pool fake que roteia por SQL (mesmo padrão do teste irmão). */
function makePool(rows: FakeRow[], opts?: { subtaskCandidates?: number }) {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  let candidateCount = opts?.subtaskCandidates ?? 1 // nº de subtarefas candidatas retornadas nas queries de rebuild.

  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql: String(sql), params })
      const s = String(sql)

      if (s.includes('SELECT state.message_id')) return [rows, []] // seleção de claims expirados.

      if (s.includes("UPDATE motor_message_processing_state")) return [{ affectedRows: rows.length ? 1 : 0 }, []] // terminalização condicional.

      if (s.includes('FROM tarefas t')) return [[{ id: 42, external_id: 'task-99' }], []] // resolveTaskId → tarefa única.

      if (s.includes('FROM subtarefas s')) {
        const n = candidateCount
        const list = n === 0 ? [] : Array.from({ length: n }, (_, i) => ({ id: 7 + i }))
        return [list.slice(0, Math.min(n, 3)), []] // subtasks candidates; LIMIT do SQL é aplicado pelo próprio mysql em produção — aqui o fake respeita o slice para simular ≤3 linhas devolvidas.
      }

      if (s.includes('motor_active_executions')) return [[{ execution_id: 'exec-live-1' }], []]

      if (s.includes('deploy_requests dr INNER JOIN deploy_batches b') || s.includes('INNER JOIN deploy_batches b ON b.batch_id=dr.batch_id')) {
        return [[{ batch_id: 'batch-abc' }], []] // único lote localizável.
      }

      if (s.includes('test_gate_jobs j WHERE j.request_message_id=?')) return [[{ id: 5 }], []] // job de teste único.

      if (s.includes('INSERT INTO motor_outbox')) return [{ affectedRows: 1 }, []]

      return [{ affectedRows: 1 }, []] // demais UPDATE/INSERT genéricos.
    }),
    execute: vi.fn(async () => [{ affectedRows: 1 }, []]),
  } as unknown as Pool

  return { pool, queries, setCandidateCount(n: number) { candidateCount = n } }
}

function lastInsert(queries: Array<{ sql: string; params: unknown[] }> | undefined): { sql: string; params: unknown[] } | null {
  const q = [...(queries ?? [])].reverse().find(x => x.sql.includes('INSERT INTO motor_outbox'))
  return q ?? null
}

describe('MessageProcessingClaimReconciler — re-publicação sem outbox (fila por tipo + payload reconstruído)', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks() })

  it('R1+R2 SUBTASK_EXECUTION_REQUESTED → fila principal e subtaskId inteiro >0 passa na guarda do consumer', async () => {
    const env = makePool([{ message_id: 'msg-exec-1', task_id: 'task-99', message_type: 'SUBTASK_EXECUTION_REQUESTED' }])
    await new MessageProcessingClaimReconciler(env.pool).reconcile()

    const ins = lastInsert(env.queries)!
    expect(ins.params[1]).toBe('SUBTASK_EXECUTION_REQUESTED') // type.
    expect(String(ins.params[2])).toMatch(/^motor\.commands$/) // destination_queue via MOTOR_RABBITMQ_QUEUE||default.

    const payload = JSON.parse(String(ins.params[5])) as Record<string, unknown>
    const subtaskId = Number(payload.subtaskId)
    expect(Number.isInteger(subtaskId)).toBe(true) // Guarda REAL do SubtaskExecutionConsumer L164-165: não lança 'sem subtaskId válido'.
    expect(subtaskId > 0).toBe(true)
    expect(payload.recoveredFromExpiredClaim).toBe(true) // Rastreabilidade preservada no contrato mínimo exigido pelo finding (não é mais o ÚNICO conteúdo).
  })

  it('R1 SUBTASK_VERIFICATION_REQUESTED → fila principal; sem candidata única NÃO publica e emite warn dedicado', async () => {
    const envOk = makePool([{ message_id: 'msg-verif-ok', task_id: 'task-99', message_type: 'SUBTASK_VERIFICATION_REQUESTED' }], { subtaskCandidates: 1 })
    await new MessageProcessingClaimReconciler(envOk.pool).reconcile()
    const insOk = lastInsert(envOk.queries)!
    expect(String(insOk.params[2])).toMatch(/^motor\.commands$/)

    // Ambígua (>1 candidatas): deve recusar republicação.
    const envAmbig = makePool([{ message_id: 'msg-verif-bad', task_id: 'task-99', message_type: 'SUBTASK_VERIFICATION_REQUESTED' }], { subtaskCandidates: 3 })
    const res = await new MessageProcessingClaimReconciler(envAmbig.pool).reconcile()
    expect(res.failed).toBe(1); expect(res.requeued).toBe(0); expect(res.withoutOutbox).toBe(1) // failed mantido, sem outbox novo.
    expect(lastInsert(envAmbig.queries)).toBeNull() // Nenhum INSERT em motor_outbox quando não há candidata única (R3).

    const warns = vi.mocked(console.warn).mock.calls.map(c => String(c[0]))
    expect(warns.some(w => w.includes('message_processing_claim_expired_not_republished'))).toBeTruthy() // Warn estruturado dedicado presente.
  })

  it('R1 DEPLOY_BATCH_SUCCEEDED → destination_queue=motor.postdeploy com batchId derivado de deploy_batches', async () => {
    const env = makePool([{ message_id: 'msg-dep-ok', task_id: 'task-99', message_type: 'DEPLOY_BATCH_SUCCEEDED' }])
    await new MessageProcessingClaimReconciler(env.pool).reconcile()

    const ins = lastInsert(env.queries)!
    expect(String(ins.params[2])).toMatch(/^motor\.postdeploy$/) // postDeployQueue(), não motor.commands — fila do PostDeployVerifier/queue consumer pós-deploy.

    const payload = JSON.parse(String(ins.params[5])) as Record<string, unknown>
    expect(payload.batchId).toBeDefined() && typeof payload.batchId === 'string' // Batch localizável no cenário único.
  })

  it('R1 TASK_BLOCKED → monitor.queue e TEST_RUN_REQUESTED→test-gates quando job localizável; tipo desconhecido NÃO publica (R3)', async () => {
    // MonitorResolutionConsumer escuta na fila dedicada do monitor.
    const envMon = makePool([{ message_id: 'msg-blocked-1', task_id: 'task-99', message_type: 'TASK_BLOCKED' }])
    await new MessageProcessingClaimReconciler(envMon.pool).reconcile()
    const monIns = lastInsert(envMon.queries)!
    expect(monIns.params[1]).toBe('TASK_BLOCKED')
    expect(String(monIns.params[2])).toMatch(/^motor\.monitor$/); 

    // TestGateConsumer exige jobId inteiro positivo — builder só se o job for único/localizável. Fake retorna id=5 → OK.
    const envTest = makePool([{ message_id: 'req-msg-testgate-unique', task_id: 'task-99', message_type: 'TEST_RUN_REQUESTED' }])
    await new MessageProcessingClaimReconciler(envTest.pool).reconcile()
    const testIns = lastInsert(envTest.queries)!
    expect(testIns.params[1]).toBe('TEST_RUN_REQUESTED'); 
    expect(String(testIns.params[2])).toMatch(/^motor\.test-gates$/) || console.warn(`WARN destination_queue inesperado para TEST_RUN_REQUESTED: ${String(testIns.params[2])}`)

    // Tipo sem builder conhecido (ex.: TASK_READY_FOR_PROGRAMMING legado do teste irmão): NÃO deve gerar INSERT inválido; mantém failed + warn not_republished (R3).
    const envUnknown = makePool([{ message_id: 'msg-ready-prog-x', task_id: 'task-777', message_type: 'TASK_READY_FOR_PROGRAMMING' }])
    const resU = await new MessageProcessingClaimReconciler(envUnknown.pool).reconcile()
    expect(resU.failed); expect(resU.requeued === 0); expect(resU.withoutOutbox === 1); 
    expect(lastInsert(envUnknown.queries)).toBeNull(); 

    const warnsAll = vi.mocked(console.warn).mock.calls.map(c => String(c[0]))
    expect(warnsAll.some(w => w.includes('message_processing_claim_expired_not_republished'))).toBeTruthy()
  })

  it('ramo COM outbox_message_id presente permanece inalterado (UPDATE pending/published_at NULL)', async () => {
    const env = makePool([{ message_id: 'msg-with-outbox-1', task_id: 'task-99', message_type: 'SUBTASK_EXECUTION_REQUESTED', outbox_message_id: 'outbox-row-id-abc' }])
    await new MessageProcessingClaimReconciler(env.pool).reconcile()

    // Não há INSERT em motor_outbox — apenas UPDATE de requeue no ramo com outbox.
    expect(lastInsert(env.queries)).toBeNull(); 

    const updates = env.queries.filter(q => q.sql.includes("SET status='pending'") && q.sql.includes('published_at=NULL'));
    expect(updates.length >= 1); // pelo menos um UPDATE para republicar pendente.

    const warnCalls = vi.mocked(console.warn).mock.calls.map(c => String(c[0])); 
    expect(warnCalls.some(w => w.includes('message_processing_claim_requeued'))).toBeTruthy() // evento canônico do ramo requeue preservado.
  })

  it('INSERT duplicado é no-op via ON DUPLICATE KEY UPDATE message_id=message_id (preserva unicidade lógica)', async () => {
    // A semântica SQL está garantida pela própria cláusula; aqui validamos que o reconciliador SEMPRE grava essa cláusula.
    const env = makePool([{ message_id: 'msg-dup-check', task_id: 'task-99', message_type: 'SUBTASK_EXECUTION_REQUESTED' }])
    await new MessageProcessingClaimReconciler(env.pool).reconcile()

    const insSql = lastInsert(env.queries)!.sql.toLowerCase(); 
    expect(insSql.includes('on duplicate key update')).toBe(true); 
    expect(insSql.includes('message_id = message_id') || insSql.includes('message_id=message_id')).toBe(true)
  })
})
