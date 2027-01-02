// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import {
  findPostDeployBatchOrCommitSessions,
  decidePostDeployGuardedSessionAction,
  POST_DEPLOY_BATCH_SESSION_GUARD_SQL,
} from '../src/shared/postDeployCommitSessionLookup.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { OperationLogger } from '../src/commands/index.js'

/**
 * Regressão (task-p2-1463, subtarefa 1 — correção pós-deploy batch
 * deploy-e547d365): anti-duplicação de sessão de verificação pós-deploy
 * INDEPENDENTE do modelo.
 *
 * Causas corrigidas:
 *  (1) a chave canônica embutia o slug do modelo — troca de modelo na cadeia
 *      entre lançamentos do MESMO batch/commit gerava chave nova e nenhuma das
 *      portas de reuso achava a sessão viva;
 *  (2) o gate de reuso por commit EXCLUÍA o batch corrente (excludeBatchId) e o
 *      único caminho que achava a sessão do próprio lote era o probe da
 *      preservedKey, cujo fallback unknown/dead era fail-open para create_new.
 *
 * Cobertura:
 *  A) guarda do batch corrente (findPostDeployBatchOrCommitSessions): SQL cobre
 *     a linha do próprio lote (heartbeat fresco, sem veredito, não-intenção da
 *     execução atual) e parameters casam com os placeholders;
 *  B) decisão: unknown + indicador vivo na linha do lote ⇒ hold_for_probe_unknown
 *     (JAMAIS create_new); sem indicador vivo, matriz canônica intacta;
 *  C) verifier end-to-end: troca de modelo flash → qwen4 no mesmo batch/commit
 *     (key persistida do modelo anterior) com sonda unknown e heartbeat fresco
 *     ⇒ Nenhuma sessão nova: hold/re-pendência com histerese + trilha auditada
 *     (reasonCode + probeReason + candidate);
 *  D) retry legítimo (linha corrente sem heartbeat fresco) continua reexecutando
 *     (contrato do resgate órfão preservado).
 */

const EXPECTED_COMMIT = 'e547d365'.padEnd(40, '0')
const BATCH_ID = 'deploy-e547d365-ffa9-44ae-baf3-539ee2a11c7b'
const FLASH_KEY = 'agent:programador-senior:analysis-monitor-qwen3.8-flash-next-q8-postdeploy-e7252fef-bpostdeploy-retry-scan-deploy-e547d365-1'

const VEREDICTO_CONSISTENTE = JSON.stringify({ verdict: 'consistent', summary: 'ok', checks: [] })

interface GuardRow {
  batch_id: string
  expected_commit: string
  session_key: string
  status: string
  has_verdict: number
  updated_at: string
  live_owner: number
  heartbeat_fresh: number
}

interface MockState {
  guardRows: GuardRow[]
  records: Array<{ key: string; evento: string; payload: Record<string, unknown> }>
  outboxInserts: Array<{ executionId: string; payload: Record<string, unknown> }>
  logOps: Array<Record<string, unknown>>
  status: string
}

function createState(overrides?: Partial<MockState>): MockState {
  return { guardRows: [], records: [], outboxInserts: [], logOps: [], status: 'pending', ...overrides }
}

function guardRowCurrent(overrides?: Partial<GuardRow>): GuardRow {
  return {
    batch_id: BATCH_ID,
    expected_commit: EXPECTED_COMMIT,
    session_key: FLASH_KEY,
    status: 'running',
    has_verdict: 0,
    updated_at: new Date().toISOString(),
    live_owner: 0,
    heartbeat_fresh: 1,
    ...overrides,
  }
}

function createMockPool(state: MockState) {
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const sqlLower = sql.toLowerCase().trim()
      if (sqlLower.includes('as live_owner')) return [state.guardRows]
      if (sqlLower.includes('select expected_commit') && sqlLower.includes('from deploy_batches')) {
        return [[{ expected_commit: EXPECTED_COMMIT }]]
      }
      if (sqlLower.includes('motor_configuracoes') && sqlLower.includes('motor.postdeploy_verification.active')) return [[{ valor: true }]]
      if (sqlLower.includes('projeto_motor_config') && sqlLower.includes('postdeploy_timeout_ms')) return [[{ postdeploy_timeout_ms: null }]]
      if (sqlLower.includes('project_model_selection')) return [[{ model: 'qwen4-35b-a3b-cpu' }]]
      if (sqlLower.includes('deploy_requests') && sqlLower.includes('tarefas')) {
        return [[{ database_task_id: 1, task_id: 'task-001', titulo: 't', descricao: 'd', projeto_id: 1, project_slug: 'gerenteagentes', repo_path: '/tmp/repo', criterios_aceite: null, agent_id: 'programador-senior' }]]
      }
      if (sqlLower.includes('deploy_batches') && sqlLower.includes('where batch_id')) {
        return [[{ last_error: null, started_at: new Date(), finished_at: new Date(), expected_commit: EXPECTED_COMMIT }]]
      }
      if (sqlLower.includes('subtarefas') && sqlLower.includes('where tarefa_id')) return [[{ id: 1, titulo: 's', completion_kind: 'code_change', status: 'done' }]]
      if (sqlLower.includes('motor_subtask_commits')) return [[{ commit_sha: 'e547d365', commit_message: 'f', files_changed: 1, insertions: 1, deletions: 0 }]]
      if (sqlLower.includes('test_runs')) return [[{ id: 1, phase: 'build', status: 'passed', passed_count: 1, failed_count: 0, duration_ms: 1 }]]
      if (sqlLower.includes('insert ignore into motor_postdeploy_verifications')) return [{ affectedRows: 1 }]
      if (sqlLower.includes('update motor_postdeploy_verifications')) {
        if (sqlLower.includes("set status = 'running'")) { state.status = 'running'; return [{ affectedRows: 1 }] }
        if (sqlLower.includes("set status = 'pending'")) {
          // hold do gate: só casa em running (CAS do yield)
          if (state.status === 'running') { state.status = 'pending'; return [{ affectedRows: 1 }] }
          return [{ affectedRows: 0 }]
        }
        return [{ affectedRows: 1 }]
      }
      if (sqlLower.includes('motor_outbox')) {
        state.outboxInserts.push({ executionId: String(params?.[1] ?? ''), payload: { raw: params } })
        return [{ affectedRows: 1, insertId: 1 }]
      }
      return [[]]
    }),
    getConnection: vi.fn(() => undefined),
  }
  return pool as never
}

function createMocks(state: MockState, opts?: { consoleThrows?: 'generic' | 'notfound' | 'alive' }) {
  const pool = createMockPool(state)
  const executeTask = vi.fn(async () => ({
    success: true, response: VEREDICTO_CONSISTENTE, attempts: 1, model: 'qwen4-35b-a3b-cpu', error: null,
  }))
  const worker = { executeTask } as unknown as Pick<WorkerLauncher, 'executeTask'>
  const prompts = { resolve: vi.fn(async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 })) } as unknown as PostDeployPromptResolver
  const events = {
    record: vi.fn(async (key: string, evento: string, _actor: string, payload: Record<string, unknown>) => {
      state.records.push({ key, evento, payload })
    }),
  } as unknown as TaskEventSink
  const notifier = { notify: vi.fn(async () => undefined) } as unknown as MonitorHumanNotifier
  const logger = { append: vi.fn(async (entry: Record<string, unknown>) => { state.logOps.push(entry) }) } as unknown as OperationLogger
  const rescueConsoleApi = {
    getSessionStatus: vi.fn(async () => {
      if (opts?.consoleThrows === 'notfound') throw new Error('Console HTTP 404: Session not found')
      if (opts?.consoleThrows === 'alive') {
        return { isComplete: false, laneBusy: true, activity: { fingerprint: 'fp-vivo', repeatedToolCalls: 0 } }
      }
      throw new Error('Console HTTP 502: gateway indisponível')
    }),
  }
  const verifier = new PostDeployVerifier(
    pool, worker, prompts, events, notifier, logger,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    rescueConsoleApi as never,
  )
  return { verifier, executeTask }
}

function createMessage(overrides?: Partial<QueueMessage>): QueueMessage {
  return {
    messageId: `msg-${BATCH_ID}-1`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: 'task-001',
    executionId: 'exec-qwen4-lancamento-2',
    timestamp: new Date().toISOString(),
    payload: { batchId: BATCH_ID },
    attempt: 1,
    ...overrides,
  }
}

describe('task-p2-1463 sub 1 — guarda do batch corrente (lookup independente de modelo)', () => {
  it('(A) SQL cobre a linha do próprio batch com guardas nomeadas e sem SELECT *', () => {
    expect(POST_DEPLOY_BATCH_SESSION_GUARD_SQL).toContain('pv.batch_id = ?')
    expect(POST_DEPLOY_BATCH_SESSION_GUARD_SQL).toContain('pv.heartbeat_at')
    expect(POST_DEPLOY_BATCH_SESSION_GUARD_SQL).toContain('claim_execution_id')
    expect(POST_DEPLOY_BATCH_SESSION_GUARD_SQL).not.toMatch(/select\s+\*/i)
  })

  it('(A2) findPostDeployBatchOrCommitSessions normaliza candidata do lote com indicadores de vida', async () => {
    const state = createState({ guardRows: [guardRowCurrent()] })
    const pool = createMockPool(state)
    const candidates = await findPostDeployBatchOrCommitSessions({
      pool, expectedCommit: EXPECTED_COMMIT, batchId: BATCH_ID,
      currentExecutionId: 'exec-qwen4-lancamento-2', heartbeatStaleSeconds: 1800,
    })
    expect(candidates).toHaveLength(1)
    expect(candidates[0].isCurrentBatch).toBe(true)
    expect(candidates[0].heartbeatFresh).toBe(true)
    expect(candidates[0].liveOwner).toBe(false)
    // R4: agentId derivado da CHAVE (não do modelo nem do registro da tarefa)
    expect(candidates[0].agentId).toBe('programador-senior')
    // parâmetros: batch em 3 termos (entra-guarda, exclui-histórico, ordenação);
    // execução atual em 2 (lease irmã + intenção da execução atual);
    // janela de heartbeat em 2 (coluna frescor + guarda da linha corrente).
    const params = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0][1] as unknown[]
    expect(params.filter(p => p === BATCH_ID)).toHaveLength(3)
    expect(params.filter(p => p === 'exec-qwen4-lancamento-2')).toHaveLength(2)
    expect(params.filter(p => p === 1800)).toHaveLength(2)
  })

  it('(B) unknown + heartbeat fresco na linha do lote ⇒ hold (JAMAIS create_new)', () => {
    const state = createState({ guardRows: [guardRowCurrent()] })
    const pool = createMockPool(state)
    void pool
    const candidate = {
      batchId: BATCH_ID, expectedCommit: EXPECTED_COMMIT, sessionKey: FLASH_KEY,
      agentId: 'programador-senior', status: 'running', hasVerdict: false, updatedAt: null,
      isCurrentBatch: true, liveOwner: false, heartbeatFresh: true,
    }
    const decision = decidePostDeployGuardedSessionAction({ candidate, probeStatus: 'unknown' })
    expect(decision.action).toBe('hold_for_probe_unknown')
    expect(decision.audit.fallbackToCreateNew).toBe(false)
    expect(decision.audit.sessionKey).toBe(FLASH_KEY)
  })

  it('(B2) unknown sem indicador vivo na linha do lote ⇒ matriz canônica (create_new auditado)', () => {
    const candidate = {
      batchId: BATCH_ID, expectedCommit: EXPECTED_COMMIT, sessionKey: FLASH_KEY,
      agentId: 'programador-senior', status: 'failed', hasVerdict: true, updatedAt: null,
      isCurrentBatch: true, liveOwner: false, heartbeatFresh: false,
    }
    const decision = decidePostDeployGuardedSessionAction({ candidate, probeStatus: 'unknown' })
    expect(decision.action).toBe('create_new')
    expect(decision.audit.fallbackToCreateNew).toBe(true)
  })
})

describe('task-p2-1463 sub 1 — verifier: troca de modelo no mesmo batch/commit nunca abre 2ª sessão', () => {
  it('(C) flash→qwen4, sonda unknown (502) com heartbeat fresco ⇒ hold/re-pendência, zero create_new, trilha auditada', async () => {
    const state = createState({ guardRows: [guardRowCurrent()] })
    const { verifier, executeTask } = createMocks(state, { consoleThrows: 'generic' })

    await verifier.handle(createMessage())

    // nenhuma missão ao monitor ⇒ nenhuma sessão nova criada
    expect(executeTask).not.toHaveBeenCalled()
    // linha devolvida a pending (histerese level-triggered — próximo ciclo re-sonda)
    expect(state.status).toBe('pending')
    // reemissão futura agendada
    expect(state.outboxInserts.length).toBeGreaterThanOrEqual(1)
    // journal + operation log com reasonCode + probeReason + candidate
    const journal = state.records.find(r => r.evento === 'postdeploy_commit_session_hold_unknown')
    expect(journal).toBeTruthy()
    expect(journal!.payload.newSessionCreated).toBe(false)
    expect(journal!.payload.probeReason).toBeTruthy()
    expect(journal!.payload.sessionKey ?? (journal!.payload as { candidate?: { sessionKey?: string } }).candidate?.sessionKey).toBeTruthy()
    const opLog = state.logOps.find(l => JSON.stringify(l).includes('postdeploy_commit_session_hold_unknown'))
    expect(opLog).toBeTruthy()
  })

  it('(C2) morte comprovada (404) continua criando sessão nova com auditoria', async () => {
    const state = createState({ guardRows: [guardRowCurrent()] })
    const { verifier, executeTask } = createMocks(state, { consoleThrows: 'notfound' })

    await verifier.handle(createMessage())

    expect(executeTask).toHaveBeenCalledTimes(1)
    const createTrail = state.records.find(r => r.evento === 'postdeploy_commit_session_create_new')
    expect(createTrail).toBeTruthy()
    expect(createTrail!.payload.newSessionCreated).toBe(true)
  })

  it('(C3) troca de modelo com sessão flash AINDA VIVA (sonda alive) ⇒ attach_and_wait, zero create_new', async () => {
    const state = createState({ guardRows: [guardRowCurrent()] })
    const { verifier, executeTask } = createMocks(state, { consoleThrows: 'alive' })

    await verifier.handle(createMessage())

    expect(executeTask).not.toHaveBeenCalled()
    expect(state.status).toBe('pending')
    const attach = state.records.find(r => r.evento === 'postdeploy_commit_session_attached_wait')
    expect(attach).toBeTruthy()
    expect(attach!.payload.sessionKey ?? (attach!.payload as { candidate?: { sessionKey?: string } }).candidate?.sessionKey).toBe(FLASH_KEY)
  })

  it('(D) linha corrente sem heartbeat fresco (intenção antiga) não segura o retry legítimo', async () => {
    const state = createState({ guardRows: [] }) // guarda SQL real excluiria a linha (heartbeat vencido)
    const { verifier, executeTask } = createMocks(state, { consoleThrows: 'generic' })

    await verifier.handle(createMessage())

    expect(executeTask).toHaveBeenCalledTimes(1)
  })
})
