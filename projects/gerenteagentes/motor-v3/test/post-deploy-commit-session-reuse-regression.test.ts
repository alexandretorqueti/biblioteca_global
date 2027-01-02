// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { OperationLogger } from '../src/commands/index.js'

/**
 * Regressão (task-p2-1463, subtarefa 3): gate de reutilização de sessão
 * pós-deploy por `deploy_batches.expected_commit` em `PostDeployVerifier.handle`.
 *
 * Cobre os 5 ramos com pool e console mockados:
 *  1) candidato alive          ⇒ attach_and_wait (zero executeTask / session_create)
 *  2) candidato parado         ⇒ resumeInSameSession com mensagem de reenvio de veredicto + SHA
 *  3) candidato inconclusivo   ⇒ resumeInSameSession com mensagem de refazer análise + SHA
 *  4) sem candidato            ⇒ sessão nova criada (fluxo atual, newSessionCreated: true)
 *  5) candidato dead (404)     ⇒ sessão nova criada com auditoria (newSessionCreated: true)
 *
 * Estendido pela corretiva postdeploy-3ad93856 / sub 2 — o lookup por commit é
 * INDEPENDENTE DO SLUG DO MODELO E INCLUI O PRÓPRIO BATCH:
 *  - a varredura envia `includeCurrentBatch` ao findPostDeploySessionsByCommit;
 *    sessões anteriores do MESMO lote (lease vencida) são candidatas quando a key
 *    que seria gerada com o modelo corrente difere da persistida;
 *  - sonda usa o agentId DERIVADO DA PRÓPRIA KEY (R4), igual no caminho cross-batch.
 */

const EXPECTED_COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const PREV_BATCH_ID = 'batch-prev-commit-1'
const PREV_SESSION_KEY = `agent:programador-senior:analysis-monitor-${PREV_BATCH_ID}`

const VEREDICTO_CONSISTENTE = JSON.stringify({
  verdict: 'consistent',
  summary: 'veredito de regressão consistente',
  checks: [],
})

interface MockVerificationRow {
  id: number
  batch_id: string
  status: string
  verdict_json: string | null
  retry_count: number
  monitor_session_key: string | null
  session_key_expected: string | null
  budget_extends: number
}

interface MockCandidateRow {
  batch_id: string
  expected_commit: string
  session_key: string
  status: string
  has_verdict: number
  updated_at: string
}

type MockLookupCall = { sql: string; params?: unknown[] }

interface MockState {
  lookupCalls?: MockLookupCall[]
  verifications: MockVerificationRow[]
  candidates: MockCandidateRow[]
  expectedCommit: string | null
  nextId: number
  records: Array<{ key: string; evento: string; payload: Record<string, unknown> }>
  notifications: Array<{ taskId: string; blockReason: string; summary: string }>
  outboxInserts: Array<{ queue: string; executionId: string; payload: Record<string, unknown> }>
}

function createState(overrides?: Partial<MockState>): MockState {
  return {
    verifications: [],
    candidates: [],
    expectedCommit: EXPECTED_COMMIT,
    nextId: 1,
    records: [],
    notifications: [],
    outboxInserts: [],
    lookupCalls: [],
    ...overrides,
  }
}

function seedCurrentRow(state: MockState, batchId: string, fields?: Partial<MockVerificationRow>): MockVerificationRow {
  const row: MockVerificationRow = {
    id: state.nextId++,
    batch_id: batchId,
    status: 'pending',
    verdict_json: null,
    retry_count: 0,
    monitor_session_key: null,
    session_key_expected: null,
    budget_extends: 0,
    ...fields,
  }
  state.verifications.push(row)
  return row
}

function createMockPool(state: MockState) {
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const sqlLower = sql.toLowerCase().trim()

      // Lookup de candidatos por commit (findPostDeploySessionsByCommit) —
      // registra a chamada para asserções do escopo mesmo-batch.
      if (sqlLower.includes('from motor_postdeploy_verifications pv') && sqlLower.includes('inner join deploy_batches db')) {
        state.lookupCalls?.push({ sql, params })
        return [state.candidates]
      }
      // resolveExpectedCommitForBatch
      if (sqlLower.includes('select expected_commit') && sqlLower.includes('from deploy_batches')) {
        return [state.expectedCommit ? [{ expected_commit: state.expectedCommit }] : []]
      }
      if (sqlLower.includes('motor_configuracoes') && sqlLower.includes('motor.postdeploy_verification.active')) {
        return [[{ valor: true }]]
      }
      if (sqlLower.includes('projeto_motor_config') && sqlLower.includes('postdeploy_timeout_ms')) {
        return [[{ postdeploy_timeout_ms: null }]]
      }
      if (sqlLower.includes('project_model_selection')) {
        const wantsProvider = sqlLower.includes('select provider')
        return [wantsProvider ? [{ provider: 'vllm', model: 'monitor-model' }] : [{ model: 'monitor-model' }]]
      }
      if (sqlLower.includes('deploy_requests') && sqlLower.includes('tarefas')) {
        return [[{
          database_task_id: 1,
          task_id: 'task-001',
          titulo: 'Test task',
          descricao: 'Test description',
          projeto_id: 1,
          project_slug: 'test-project',
          repo_path: '/tmp/repo',
          criterios_aceite: null,
          agent_id: 'programador-senior',
        }]]
      }
      if (sqlLower.includes('deploy_batches') && sqlLower.includes('where batch_id')) {
        return [[{ last_error: null, started_at: new Date(), finished_at: new Date(), expected_commit: state.expectedCommit }]]
      }
      if (sqlLower.includes('subtarefas') && sqlLower.includes('where tarefa_id')) {
        return [[{ id: 1, titulo: 'Subtask 1', completion_kind: 'code_change', status: 'done' }]]
      }
      if (sqlLower.includes('motor_subtask_commits')) {
        return [[{ commit_sha: 'abc1234', commit_message: 'fix', files_changed: 1, insertions: 5, deletions: 2 }]]
      }
      if (sqlLower.includes('test_runs')) {
        return [[{ id: 1, phase: 'build', status: 'passed', passed_count: 10, failed_count: 0, duration_ms: 5000 }]]
      }
      if (sqlLower.includes('insert into motor_active_executions')) return [{}]
      if (sqlLower.includes('delete from motor_active_executions')) return [{}]
      if (sqlLower.includes('update motor_active_executions')) return [{}]
      if (sqlLower.includes('insert ignore into motor_postdeploy_verifications')) {
        const batchId = String((params as unknown[])[0])
        if (state.verifications.some(v => v.batch_id === batchId)) return [{ affectedRows: 0 }]
        state.verifications.push({ id: state.nextId++, batch_id: batchId, status: 'pending', verdict_json: null, retry_count: 0, monitor_session_key: null, session_key_expected: null, budget_extends: 0 })
        return [{ affectedRows: 1 }]
      }
      if (sqlLower.includes('insert into motor_postdeploy_verifications') && sqlLower.includes('on duplicate key update')) {
        const [batchId, status, verdictJson, retryCount] = params as [string, string, string | null, number]
        const existing = state.verifications.find(v => v.batch_id === batchId)
        if (existing) {
          existing.status = status
          existing.verdict_json = verdictJson
          existing.retry_count = retryCount
        } else {
          state.verifications.push({ id: state.nextId++, batch_id: batchId, status, verdict_json: verdictJson, retry_count: retryCount, monitor_session_key: null, session_key_expected: null, budget_extends: 0 })
        }
        return [{}]
      }
      if (sqlLower.includes('from motor_postdeploy_verifications') && sqlLower.includes('select')) {
        const batchId = String(params?.[0] ?? '')
        const row = state.verifications.find(v => v.batch_id === batchId)
        return [row ? [row] : []]
      }
      if (sqlLower.includes('update motor_postdeploy_verifications')) {
        if (sqlLower.includes("set status = 'running'")) {
          const p = (params ?? []) as string[]
          const batchId = p[p.length - 1]
          const row = state.verifications.find(v => v.batch_id === batchId)
          if (row && (row.status === 'pending' || row.status === 'failed')) {
            row.status = 'running'
            return [{ affectedRows: 1 }]
          }
          return [{ affectedRows: 0 }]
        }
        if (sqlLower.includes("set status = 'pending'")) {
          const p = (params ?? []) as string[]
          const batchId = p[p.length - 1]
          const row = state.verifications.find(v => v.batch_id === batchId)
          if (row && row.status === 'running') {
            row.status = 'pending'
            return [{ affectedRows: 1 }]
          }
          return [{ affectedRows: 0 }]
        }
        if (sqlLower.includes('monitor_session_key')) {
          const sessionKey = String(params?.[0] ?? '')
          const batchId = String(params?.[1] ?? '')
          const row = state.verifications.find(v => v.batch_id === batchId)
          if (row) {
            row.monitor_session_key = sessionKey
            return [{ affectedRows: 1 }]
          }
          return [{ affectedRows: 0 }]
        }
        return [{ affectedRows: 1 }]
      }
      if (sqlLower.includes('realtime_event_outbox') || sqlLower.includes('motor_outbox')) {
        state.outboxInserts.push({
          queue: String(params?.[0] ?? ''),
          executionId: String(params?.[1] ?? ''),
          payload: { raw: params },
        })
        return [{ affectedRows: 1, insertId: 1 }]
      }
      return [[]]
    }),
    getConnection: vi.fn(() => undefined),
  }
  return pool as never
}

function createMocks(
  state: MockState,
  opts?: { rescueConsoleApi?: unknown },
) {
  const pool = createMockPool(state)
  const executeTask = vi.fn(async () => ({
    success: true,
    response: VEREDICTO_CONSISTENTE,
    attempts: 1,
    model: 'monitor-model',
    error: null,
  }))
  const worker = { executeTask } as unknown as Pick<WorkerLauncher, 'executeTask'>
  const prompts = {
    resolve: vi.fn(async () => ({ text: 'prompt padrao gerenciado', promptId: 1, versionId: 1, executionRowId: 1 })),
  } as unknown as PostDeployPromptResolver
  const events = {
    record: vi.fn(async (key: string, evento: string, _actor: string, payload: Record<string, unknown>) => {
      state.records.push({ key, evento, payload })
    }),
  } as unknown as TaskEventSink
  const notifier = {
    notify: vi.fn(async (input: { taskId: string; blockReason: string; summary: string }) => {
      state.notifications.push(input)
    }),
  } as unknown as MonitorHumanNotifier
  const logger = { append: vi.fn(async () => {}) } as unknown as OperationLogger
  const verifier = new PostDeployVerifier(
    pool, worker, prompts, events, notifier, logger,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    opts?.rescueConsoleApi as never,
  )
  return { verifier, executeTask, prompts }
}

function createMessage(batchId: string): QueueMessage {
  return {
    messageId: `msg-${batchId}-1`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: 'task-001',
    executionId: `exec-${batchId}-1`,
    timestamp: new Date().toISOString(),
    payload: { batchId },
    attempt: 1,
  }
}

function consoleAlive() {
  return {
    getSessionStatus: vi.fn(async () => ({
      isComplete: false,
      laneBusy: true,
      activity: { fingerprint: 'fp-ativo', repeatedToolCalls: 0 },
    })),
  }
}

function consoleDone(lastResponse = VEREDICTO_CONSISTENTE) {
  return {
    getSessionStatus: vi.fn(async () => ({ isComplete: true, laneBusy: false, lastResponse })),
  }
}

function consoleDead() {
  return {
    getSessionStatus: vi.fn(async () => {
      throw new Error('Console HTTP 404: Session not found')
    }),
  }
}

describe('task-p2-1463 — regressão do gate de reutilização de sessão por commit no PostDeployVerifier', () => {
  it('(1) candidato alive ⇒ attach_and_wait, zero executeTask/session_create e auditoria gravada', async () => {
    const batchId = 'batch-commit-alive'
    const state = createState({
      candidates: [{
        batch_id: PREV_BATCH_ID,
        expected_commit: EXPECTED_COMMIT,
        session_key: PREV_SESSION_KEY,
        status: 'running',
        has_verdict: 0,
        updated_at: '2027-01-01T08:00:00Z',
      }],
    })
    const { verifier, executeTask } = createMocks(state, { rescueConsoleApi: consoleAlive() })

    await verifier.handle(createMessage(batchId))

    expect(executeTask).not.toHaveBeenCalled()
    expect(state.records.map(r => r.evento)).toContain('postdeploy_commit_session_attached_wait')
    const attached = state.records.find(r => r.evento === 'postdeploy_commit_session_attached_wait')
    expect(attached).toBeDefined()
    expect(attached?.payload).toMatchObject({
      batchId,
      expectedCommit: EXPECTED_COMMIT,
      newSessionCreated: false,
    })
    const row = state.verifications.find(v => v.batch_id === batchId)
    expect(row?.monitor_session_key).toBe(PREV_SESSION_KEY)
    expect(row?.status).toBe('pending')
  })

  it('(2) candidato parado (não inconclusivo) ⇒ envia mensagem de reenvio de veredicto com SHA na mesma sessão', async () => {
    const batchId = 'batch-commit-stopped'
    const state = createState({
      candidates: [{
        batch_id: PREV_BATCH_ID,
        expected_commit: EXPECTED_COMMIT,
        session_key: PREV_SESSION_KEY,
        status: 'consistent',
        has_verdict: 1,
        updated_at: '2027-01-01T08:00:00Z',
      }],
    })
    const { verifier, executeTask, prompts } = createMocks(state, { rescueConsoleApi: consoleDone() })

    await verifier.handle(createMessage(batchId))

    expect(executeTask).toHaveBeenCalledTimes(1)
    expect(prompts.resolve).not.toHaveBeenCalled()
    const callArg = executeTask.mock.calls[0]?.[0] as unknown as Record<string, unknown>
    const promptSent = String(executeTask.mock.calls[0]?.[1] ?? '')
    expect(callArg.resumeExistingSession).toBe(true)
    expect(promptSent).toContain(EXPECTED_COMMIT)
    expect(promptSent.toLowerCase()).toContain('veredicto')
    const evt = state.records.find(r => r.evento === 'postdeploy_commit_session_redo_verdict')
    expect(evt).toBeDefined()
    expect(evt?.payload).toMatchObject({
      batchId,
      expectedCommit: EXPECTED_COMMIT,
      newSessionCreated: false,
    })
  })

  it('(3) candidato inconclusivo (parado) ⇒ envia mensagem de refazer análise com SHA na mesma sessão', async () => {
    const batchId = 'batch-commit-inconclusive'
    const state = createState({
      candidates: [{
        batch_id: PREV_BATCH_ID,
        expected_commit: EXPECTED_COMMIT,
        session_key: PREV_SESSION_KEY,
        status: 'inconclusive',
        has_verdict: 1,
        updated_at: '2027-01-01T08:00:00Z',
      }],
    })
    const { verifier, executeTask, prompts } = createMocks(state, { rescueConsoleApi: consoleDone() })

    await verifier.handle(createMessage(batchId))

    expect(executeTask).toHaveBeenCalledTimes(1)
    expect(prompts.resolve).not.toHaveBeenCalled()
    const callArg = executeTask.mock.calls[0]?.[0] as unknown as Record<string, unknown>
    const promptSent = String(executeTask.mock.calls[0]?.[1] ?? '')
    expect(callArg.resumeExistingSession).toBe(true)
    expect(promptSent).toContain(EXPECTED_COMMIT)
    expect(promptSent.toLowerCase()).toContain('inconclusivo')
    const evt = state.records.find(r => r.evento === 'postdeploy_commit_session_retry_analysis')
    expect(evt).toBeDefined()
    expect(evt?.payload).toMatchObject({
      batchId,
      expectedCommit: EXPECTED_COMMIT,
      newSessionCreated: false,
    })
  })

  it('(4) sem candidato ⇒ cria sessão nova (fluxo atual, prompt gerenciado) com auditoria', async () => {
    const batchId = 'batch-commit-none'
    const state = createState({ candidates: [] })
    const { verifier, executeTask, prompts } = createMocks(state, { rescueConsoleApi: consoleDone() })

    await verifier.handle(createMessage(batchId))

    expect(executeTask).toHaveBeenCalledTimes(1)
    expect(prompts.resolve).toHaveBeenCalledTimes(1)
    const callArg = executeTask.mock.calls[0]?.[0] as unknown as Record<string, unknown>
    expect(callArg.resumeExistingSession).toBeFalsy()
    const evt = state.records.find(r => r.evento === 'postdeploy_commit_session_create_new')
    expect(evt).toBeDefined()
    expect(evt?.payload).toMatchObject({
      batchId,
      expectedCommit: EXPECTED_COMMIT,
      newSessionCreated: true,
    })
  })

  it('(5) candidato dead (404) ⇒ cria sessão nova com auditoria preservando probeReason', async () => {
    const batchId = 'batch-commit-dead'
    const state = createState({
      candidates: [{
        batch_id: PREV_BATCH_ID,
        expected_commit: EXPECTED_COMMIT,
        session_key: PREV_SESSION_KEY,
        status: 'consistent',
        has_verdict: 1,
        updated_at: '2027-01-01T08:00:00Z',
      }],
    })
    const { verifier, executeTask, prompts } = createMocks(state, { rescueConsoleApi: consoleDead() })

    await verifier.handle(createMessage(batchId))

    expect(executeTask).toHaveBeenCalledTimes(1)
    expect(prompts.resolve).toHaveBeenCalledTimes(1)
    const callArg = executeTask.mock.calls[0]?.[0] as unknown as Record<string, unknown>
    expect(callArg.resumeExistingSession).toBeFalsy()
    const evt = state.records.find(r => r.evento === 'postdeploy_commit_session_create_new')
    expect(evt).toBeDefined()
    expect(evt?.payload).toMatchObject({
      batchId,
      expectedCommit: EXPECTED_COMMIT,
      newSessionCreated: true,
    })
    expect(String(evt?.payload?.probeReason ?? '')).not.toBe('')
  })

  // ── Corretiva postdeploy-3ad93856 / sub 2: lookup independente do slug de modelo e mesmo-batch ──

  it('(6) sessão anterior do MESMO batch com outro slug na key ⇒ sonda + attach_and_wait (nenhuma segunda sessão)', async () => {
    const batchId = 'batch-commit-mesmo-modelo-trocado'
    // A própria linha do lote corrente carrega a sessionKey da rodada ANTERIOR,
    // gerada com OUTRO modelo (slug diferente no meio da chave) — exatamente o
    // cenário de troca de modelo na cadeia de capacidade que cegava o lookup.
    const state = createState({
      candidates: [{
        batch_id: batchId,
        expected_commit: EXPECTED_COMMIT,
        session_key: `agent:programador-senior:analysis-monitor-qwen4-35b-a3b-cpu-${batchId}`,
        status: 'running',
        has_verdict: 0,
        updated_at: '2027-01-01T08:00:00Z',
      }],
    })
    const { verifier, executeTask } = createMocks(state, { rescueConsoleApi: consoleAlive() })

    await verifier.handle(createMessage(batchId))

    expect(executeTask).not.toHaveBeenCalled()
    const evt = state.records.find(r => r.evento === 'postdeploy_commit_session_attached_wait')
    expect(evt?.payload).toMatchObject({ batchId, expectedCommit: EXPECTED_COMMIT, newSessionCreated: false })
  })

  it('(7) varredura envia includeCurrentBatch ao lookup por commit', async () => {
    const batchId = 'batch-commit-scope'
    const state = createState({ candidates: [] })
    const { verifier } = createMocks(state, { rescueConsoleApi: consoleDead() })

    await verifier.handle(createMessage(batchId))

    const call = state.lookupCalls?.[0]
    expect(call).toBeDefined()
    // O SQL do mesmo-batch NÃO exclui o batch corrente (`<> ?` ausente)... 
    expect(String(call?.sql ?? '')).not.toContain('pv.batch_id <> ?')
    // ...mas mantém a guarda canônica de lease de intenção vencida/nula.
    expect(String(call?.sql ?? '')).toContain('(pv.intent_lease_expires_at IS NULL OR pv.intent_lease_expires_at < NOW())')
  })
})
