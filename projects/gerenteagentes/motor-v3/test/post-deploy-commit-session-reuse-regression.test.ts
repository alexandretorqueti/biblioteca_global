// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  buildPostDeployCommitSessionLookupSql,
  POST_DEPLOY_COMMIT_INTENT_LEASE_GUARD_SQL as POST_DEPLOY_COMMIT_INTENT_LEASE_GUARD_SQL_FOR_TEST,
  decidePostDeployCommitSessionAction,
  findPostDeploySessionsByCommit,
} from '../src/shared/postDeployCommitSessionLookup.js'
import { probePostDeploySessionStatus } from '../src/shared/postDeploySessionProbe.js'
import { resolveAgentIdFromSessionKey } from '../src/monitor/PostDeployVerifier.js'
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
 *
 * SUÍTE ADICIONAL da mesma corretiva (subtarefa 3): matriz de decisão PURA e
 * lookup REAL em pool injetado sob TROCA DE MODELO ENTRE LANÇAMENTOS — digital
 * exata do incidente deploy-e547d365: duas keys do MESMO expected_commit com
 * slugs distintos (`qwen3.8-flash-next-q8` × `qwen4-35b-a3b-cpu`). Cobre os 8
 * cenários (a)-(h) do escopo, incluindo as guardas negativas dead/unknown jamais
 * messageáveis e a regressão do cenário original mesmo-modelo/cross-batch.
 */

const EXPECTED_COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const PREV_BATCH_ID = 'batch-prev-commit-1'
const PREV_SESSION_KEY = `agent:programador-senior:analysis-monitor-${PREV_BATCH_ID}`

// ── Digitais da evidência de produção (incidente deploy-e547d365): o MESMO commit foi verificado por duas sessões concorrentes cujas keys embutiam slugs de modelo DIFERENTES porque a cadeia de capacidade trocou de modelo entre os lançamentos. ──
const BATCH_INCIDENTE_A = 'deploy-batch-incidente-qwen-flash' // sessão 1…qwen3.8-flash-next-q8-…-bpostdeploy-retry-scan-deploy-e547d365-…-1 (aberta 11:51:10Z→14:07:12Z)
const BATCH_INCIDENTE_B = 'deploy-batch-incidente-qwen4-cpu'   // segunda sessão …qwen4-35b-a3b-cpu-… criada 12:08:50Z com cada transcript contendo exatamente 1 mensagem user
const KEY_MODEL_A = `agent:programador-senior:analysis-monitor-qwen3.8-flash-next-q8-task-p2-1463-b${BATCH_INCIDENTE_A}-r1`
const KEY_MODEL_B = `agent:programador-senior:analysis-monitor-qwen4-35b-a3b-cpu-task-p2-1463-b${BATCH_INCIDENTE_B}-r1`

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

  it('(7) varredura cobre o batch corrente (guarda do lote) e mantém a guarda de lease', async () => {
    const batchId = 'batch-commit-scope'
    const state = createState({ candidates: [] })
    const { verifier } = createMocks(state, { rescueConsoleApi: consoleDead() })

    await verifier.handle(createMessage(batchId))

    const call = state.lookupCalls?.[0]
    expect(call).toBeDefined()
    const sql = String(call?.sql ?? '')
    // A guarda do lote corrente INCLUI o batch corrente por ramo dedicado
    // (`pv.batch_id = ?` com heartbeat fresco + sem veredito + não-intenção da
    // execução atual) — evolução da corretiva postdeploy-3ad93856/1798815213759
    // que unifica cobertura mesmo-batch + cross-batch numa única varredura.
    expect(sql).toContain('pv.batch_id = ?')
    // Guarda canônica de lease de intenção vencida/nula preservada (ramo cross-batch).
    expect(sql).toContain('(pv.intent_lease_expires_at IS NULL OR pv.intent_lease_expires_at < NOW())')
    // Critério 2: indicador de vida da lane (heartbeat fresco) gating o batch corrente.
    expect(sql).toContain('heartbeat_at')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// SUÍTE ADICIONAL (corretiva postdeploy-3ad93856 / subtarefa 3): matriz de decisão no cenário TROCA DE MODELO ENTRE LANÇAMENTOS — digital exata da evidência de produção deploy-e547d365 (duas keys do MESMO expected_commit com slugs `qwen3.8-flash-next-q8` × `qwen4-35b-a3b-cpu`). Injeção determinística: pool/probe/now/sleep simulados, SEM Gateway real.
// ─────────────────────────────────────────────────────────────────────────────
describe('postdeploy-commit-session-model-switch — troca de modelo entre lançamentos (digital deploy-e547d365)', () => {
  /** Porta REAL simulada do Gateway: describe keyed por PAR (sessionKey, agentId) — só responde ao dono; qualquer outro par ⇒ 404 canônico. */
  function consoleParExato(donoSessionKey: string, agenteDono = 'programador-senior', modo: 'alive' | 'done' = 'alive') {
    return {
      getSessionStatus: async ({ sessionKey, agentId }: { sessionId?: string; sessionKey: string; agentId: string }) => {
        if (!(sessionKey === donoSessionKey && agentId === agenteDono)) throw new Error('Console HTTP 404: Session not found')
        if (modo === 'alive') return { isComplete: false, laneBusy: true }
        return { isComplete: true, laneBusy: false, lastResponse: VEREDICTO_CONSISTENTE }
      },
    }
  }

  /** Pool injetado que devolve linhas candidatas cruas (formato da consulta SQL real). */
  function poolComLinhas(linhas: Array<Record<string, unknown>>) {
    const calls: MockLookupCall[] = []
    const executor = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params })
        return [linhas]
      }),
    }
    return { executor, calls } as never & { executor: typeof executor; calls: MockLookupCall[] }
  }

  it('(a) candidate VIVA de OUTRO batch com modelo diferente ⇒ attach_and_wait; a segunda sessão do mesmo commit não é produzida', async () => {
    // Lançamento corrente usaria qwen4-35b-a3b-cpu; mas o lookup por COMMIT encontra a sessão viva do outro lote gerada com qwen3.8-flash-next-q8 — slug diferente NÃO cega mais o lookup.
    const { executor } = poolComLinhas([{
      batch_id: BATCH_INCIDENTE_A,
      expected_commit: EXPECTED_COMMIT,
      session_key: KEY_MODEL_A,
      status: 'running',
      has_verdict: 0,
      updated_at: '2027-01-01T11:51:10Z',
    }])
    const candidates = await findPostDeploySessionsByCommit({
      pool: executor,
      expectedCommit: EXPECTED_COMMIT,
      excludeBatchId: BATCH_INCIDENTE_B,
      includeCurrentBatch: true,
    })
    expect(candidates).toHaveLength(1)
    // R4: agente derivado da PRÓPRIA key (slug do modelo não contamina o agentId).
    expect(candidates[0]?.agentId).toBe('programador-senior')

    const probe = await probePostDeploySessionStatus(consoleParExato(KEY_MODEL_A), {
      sessionId: '', sessionKey: KEY_MODEL_A, agentId: resolveAgentIdFromSessionKey(KEY_MODEL_A),
    })
    expect(probe.status).toBe('alive')

    const decision = decidePostDeployCommitSessionAction({ candidate: candidates[0], probeStatus: probe.status })
    expect(decision.action).toBe('attach_and_wait')
    expect(decision.audit.fallbackToCreateNew).toBe(false)
  })

  it('(b) candidate DONE com modelo diferente ⇒ send_redo_verdict_message', async () => {
    const { executor } = poolComLinhas([{
      batch_id: BATCH_INCIDENTE_A,
      expected_commit: EXPECTED_COMMIT,
      session_key: KEY_MODEL_A,
      status: 'consistent',
      has_verdict: 1,
      updated_at: '2027-01-01T14:07:12Z',
    }])
    const candidates = await findPostDeploySessionsByCommit({
      pool: executor, expectedCommit: EXPECTED_COMMIT, excludeBatchId: BATCH_INCIDENTE_B, includeCurrentBatch: true,
    })
    // Sonda contra a porta real simulada (par exato key+agentId derivado da key).
    const probe = await probePostDeploySessionStatus(consoleParExato(KEY_MODEL_A, 'programador-senior', 'done'), {
      sessionId: '', sessionKey: KEY_MODEL_A, agentId: resolveAgentIdFromSessionKey(KEY_MODEL_A),
    })
    expect(probe.status).toBe('done')

    const decision = decidePostDeployCommitSessionAction({ candidate: candidates[0], probeStatus: probe.status })
    expect(decision.action).toBe('send_redo_verdict_message')
    expect(decision.audit.fallbackToCreateNew).toBe(false)
  })

  it('(c) candidate DONE + status anterior inconclusive ⇒ send_retry_analysis_message', async () => {
    const { executor } = poolComLinhas([{
      batch_id: BATCH_INCIDENTE_A,
      expected_commit: EXPECTED_COMMIT,
      session_key: KEY_MODEL_A,
      status: 'inconclusive',
      has_verdict: 1,
      updated_at: '2027-01-01T14:07:12Z',
    }])
    const candidates = await findPostDeploySessionsByCommit({
      pool: executor, expectedCommit: EXPECTED_COMMIT, excludeBatchId: BATCH_INCIDENTE_B, includeCurrentBatch: true,
    })
    const probe = await probePostDeploySessionStatus(consoleParExato(KEY_MODEL_A, 'programador-senior', 'done'), {
      sessionId: '', sessionKey: KEY_MODEL_A, agentId: resolveAgentIdFromSessionKey(KEY_MODEL_A),
    })
    const decision = decidePostDeployCommitSessionAction({ candidate: candidates[0], probeStatus: probe.status })
    expect(decision.action).toBe('send_retry_analysis_message')
    expect(decision.audit.fallbackToCreateNew).toBe(false)
  })

  it('(d) candidate DEAD (404 canônico) ⇒ create_new com fallbackToCreateNew=true e SEM mensagem', async () => {
    // A sessão do outro modelo morreu no Gateway (digital da segunda sessão que o incidente criou em vão).
    const { executor } = poolComLinhas([{
      batch_id: BATCH_INCIDENTE_A,
      expected_commit: EXPECTED_COMMIT,
      session_key: KEY_MODEL_A,
      status: 'running',
      has_verdict: 0,
      updated_at: '2027-01-01T11:51:10Z',
    }])
    const candidates = await findPostDeploySessionsByCommit({
      pool: executor, expectedCommit: EXPECTED_COMMIT, excludeBatchId: BATCH_INCIDENTE_B, includeCurrentBatch: true,
    })
    // Porta real simulada só conhece a key B; sondar a key A morta devolve 404 canônico.
    const probe = await probePostDeploySessionStatus(consoleParExato(KEY_MODEL_B), {
      sessionId: '', sessionKey: KEY_MODEL_A, agentId: resolveAgentIdFromSessionKey(KEY_MODEL_A),
    })
    expect(probe.status).toBe('dead')

    const decision = decidePostDeployCommitSessionAction({ candidate: candidates[0], probeStatus: probe.status })
    expect(decision.action).toBe('create_new')
    expect(decision.audit.fallbackToCreateNew).toBe(true)
  })

  it('(e) sonda UNKNOWN (erro não-classificado/ambíguo) ⇒ create_new com fallbackToCreateNew=true e SEM mensagem', async () => {
    const { executor } = poolComLinhas([{
      batch_id: BATCH_INCIDENTE_A,
      expected_commit: EXPECTED_COMMIT,
      session_key: KEY_MODEL_A,
      status: 'running',
      has_verdict: 0,
      updated_at: '2027-01-01T11:51:10Z',
    }])
    const candidates = await findPostDeploySessionsByCommit({
      pool: executor, expectedCommit: EXPECTED_COMMIT, excludeBatchId: BATCH_INCIDENTE_B, includeCurrentBatch: true,
    })
    // Describe ambíguo (sessão existe mas sem sinal de run nem terminal) ⇒ unknown — nunca messageável.
    const apiAmbigua = {
      getSessionStatus: vi.fn(async () => ({ isComplete: false, laneBusy: false })),
    }
    const probe = await probePostDeploySessionStatus(apiAmbigua, {
      sessionId: '', sessionKey: KEY_MODEL_A, agentId: resolveAgentIdFromSessionKey(KEY_MODEL_A),
    })
    expect(probe.status).toBe('unknown')

    const decision = decidePostDeployCommitSessionAction({ candidate: candidates[0], probeStatus: probe.status })
    expect(decision.action).toBe('create_new')
    expect(decision.audit.fallbackToCreateNew).toBe(true)
  })

  it('(f) sessão anterior do PRÓPRIO batch (lease de intenção VENCIDA) com key de modelo antigo ⇒ candidata e reutilizada', async () => {
    // Digital exata da corretiva sub-2: o lançamento retry-scan do MESMO lote gera a key com qwen4…; a linha persistida carrega a key antiga qwen3.8-flash-next-q8… e lease já vencida ⇒ é candidata via includeCurrentBatch.
    const state = createState({
      candidates: [{
        batch_id: BATCH_INCIDENTE_B,
        expected_commit: EXPECTED_COMMIT,
        session_key: `agent:programador-senior:analysis-monitor-qwen3.8-flash-next-q8-task-p2-1463-b${BATCH_INCIDENTE_B}-r1`,
        status: 'running',
        has_verdict: 0,
        updated_at: '2027-01-01T11:51:10Z',
      }],
    })
    const { verifier, executeTask } = createMocks(state, { rescueConsoleApi: consoleAlive() })

    await verifier.handle(createMessage(BATCH_INCIDENTE_B))

    expect(executeTask).not.toHaveBeenCalled()
    const evt = state.records.find(r => r.evento === 'postdeploy_commit_session_attached_wait')
    expect(evt?.payload).toMatchObject({ batchId: BATCH_INCIDENTE_B, expectedCommit: EXPECTED_COMMIT, newSessionCreated: false })
    // A sessão do lote corrente foi PLUGADA na key antiga persistida (reutilização), não duplicada.
    const row = state.verifications.find(v => v.batch_id === BATCH_INCIDENTE_B)
    expect(row?.monitor_session_key).toContain('qwen3.8-flash-next-q8')
  })

  it('(g) intenção VIVA da execução corrente (lease vigente, mesmo batch) ⇒ NÃO é candidata dela mesma — guarda canônica exclui claim em andamento', async () => {
    // O lookup por COMMIT nunca devolve a linha cujo intent_lease_expires_at está no futuro: quem decide a corrida claim×gate é o CAS. Simulado na fonte real da guarda (SQL exportado).
    const { executor } = poolComLinhas([]) // banco já filtrou pela guarda; nada de lease vivo chega aqui.
    const sqlModoMesmoBatch = buildPostDeployCommitSessionLookupSql({ includeCurrentBatch: true })
    expect(sqlModoMesmoBatch).toContain(POST_DEPLOY_COMMIT_INTENT_LEASE_GUARD_SQL_FOR_TEST)
    expect(sqlModoMesmoBatch).not.toContain('pv.batch_id <> ?')

    const candidates = await findPostDeploySessionsByCommit({
      pool: executor, expectedCommit: EXPECTED_COMMIT, excludeBatchId: BATCH_INCIDENTE_B, includeCurrentBatch: true,
    })
    // Sem linhas com lease vencida/nula ⇒ zero candidatos ⇒ create_new puro (fallbackToCreateNew=false), NUNCA mensagem nem attach sobre a própria intenção viva.
    expect(candidates).toHaveLength(0)
    const decision = decidePostDeployCommitSessionAction({ candidate: null, probeStatus: 'unknown' })
    expect(decision.action).toBe('create_new')
  })

  it('(h) regressão do cenário ORIGINAL (mesmo modelo, outro batch) inalterada — cross-batch histórico exclui o batch corrente', async () => {
    // Modo default (includeCurrentBatch ausente/false): SQL mantém `<> ?` e envia excludeBatchId como 2º par — comportamento idêntico ao pré-corretiva.
    const { executor, calls } = poolComLinhas([{
      batch_id: PREV_BATCH_ID,
      expected_commit: EXPECTED_COMMIT,
      session_key: PREV_SESSION_KEY,
      status: 'running',
      has_verdict: 0,
      updated_at: '2027-01-01T08:00:00Z',
    }]) as unknown as ReturnType<typeof poolComLinhas>
    const candidates = await findPostDeploySessionsByCommit({
      pool: executor, expectedCommit: EXPECTED_COMMIT, excludeBatchId: BATCH_INCIDENTE_B,
    })
    expect(candidates).toHaveLength(1)
    expect(String(calls[0]?.sql ?? '')).toContain('pv.batch_id <> ?')
    expect((calls[0]?.params ?? []) as unknown[]).toEqual([EXPECTED_COMMIT, BATCH_INCIDENTE_B])

    // E no PostDeployVerifier o fluxo cross-batch clássico continua intacto (mesmo modelo ⇒ attach_and_wait).
    const state = createState({
      candidates: [{
        batch_id: PREV_BATCH_ID,
        expected_commit: EXPECTED_COMMIT,
        session_key: `agent:programador-senior:analysis-monitor-qwen4-35b-a3b-cpu-${PREV_BATCH_ID}`,
        status: 'running',
        has_verdict: 0,
        updated_at: '2027-01-01T08:00:00Z',
      }],
    })
    const { verifier, executeTask } = createMocks(state, { rescueConsoleApi: consoleAlive() })
    await verifier.handle(createMessage(BATCH_INCIDENTE_B))
    expect(executeTask).not.toHaveBeenCalled()
    expect(state.records.map(r => r.evento)).toContain('postdeploy_commit_session_attached_wait')
  })
})
