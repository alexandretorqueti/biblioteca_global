// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { OperationLogger } from '../src/commands/index.js'

/**
 * R3 (tarefa "Hardening verificação pós-deploy: parede física não é morte",
 * subtarefa 3): no caminho de RETRY por parede física do handleRun, o
 * PostDeployVerifier reaproveita a sessão existente (attach + continue) quando
 * a sonda constata alive/done; abre sessão nova SOMENTE com prova de morte
 * (dead) ou indisponibilidade não-classificável (unknown), sempre com trilha
 * auditada. Regressão dos 4 status de sonda no caminho de parede:
 *
 *  • alive + retry legítimo  ⇒ attach na MESMA sessão (resumeExistingSession;
 *    NUNCA session_create; injeção em run vivo cabe ao guard lane-busy — 1137).
 *  • alive + wallExtend      ⇒ estende a espera (CAS budget_extends+1,
 *    retry_count intacto, veredito intocado) com teto; teto esgotado ⇒
 *    bloqueio honesto 'postdeploy_wall_exhausted' (falha+alerta), jamais loop.
 *  • done                    ⇒ veredito sobrevivente coletado pelo resgate
 *    órfão existente (porta allowWallVerdict: marcador de parede persistido NÃO
 *    bloqueia a evidência) ⇒ evento postdeploy_wall_retry_orphan_rescued.
 *  • dead (404) / unknown    ⇒ sessão NOVA com trilha auditada
 *    postdeploy_wall_retry_new_session (status+reason da sonda, assinatura).
 *
 * Mock de Pool no padrão postdeploy (router por SQL), derivado de
 * postdeploy-wall-budget-extends-r1.test.ts.
 */

const SESSION_KEY = 'agent:programador-senior:analysis-monitor-batch-r3-1'
const AGENT_FROM_KEY = 'programador-senior'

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

interface MockState {
  verifications: MockVerificationRow[]
  nextId: number
  records: Array<{ key: string; evento: string; payload: Record<string, unknown> }>
  notifications: Array<{ taskId: string; blockReason: string; summary: string }>
  outboxInserts: Array<{ queue: string; executionId: string; payload: Record<string, unknown> }>
  sqls: string[]
}

function createState(): MockState {
  return { verifications: [], nextId: 1, records: [], notifications: [], outboxInserts: [], sqls: [] }
}

/** Linha pós-parede: veredito-portador-de-assinatura (retry_count consumido pela parede anterior). */
function seedWallRow(state: MockState, batchId: string, fields?: Partial<MockVerificationRow>): MockVerificationRow {
  const row: MockVerificationRow = {
    id: state.nextId++,
    batch_id: batchId,
    status: 'pending',
    verdict_json: JSON.stringify({ wall: true, signature: 'run_timeout' }),
    retry_count: 1,
    monitor_session_key: SESSION_KEY,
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
      state.sqls.push(sql)
      const sqlLower = sql.toLowerCase().trim()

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
          agent_id: 'biblioteca-global',
        }]]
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
      if (sqlLower.includes('deploy_batches') && sqlLower.includes('where batch_id')) {
        return [[{ last_error: null, started_at: new Date(), finished_at: new Date() }]]
      }
      if (sqlLower.includes('insert into motor_active_executions')) return [{}]
      if (sqlLower.includes('delete from motor_active_executions')) return [{}]
      if (sqlLower.includes('update motor_active_executions')) return [{}]
      if (sqlLower.includes('insert into motor_outbox')) {
        const args = (params ?? []) as unknown[]
        state.outboxInserts.push({
          queue: String(args[2] ?? ''),
          executionId: String(args[4] ?? ''),
          payload: JSON.parse(String(args[5] ?? '{}')),
        })
        return [{}]
      }
      // CAS de extensão (R1/sub 2) — antes do CAS de promoção (também UPDATE na tabela).
      if (sqlLower.includes('update motor_postdeploy_verifications') && sqlLower.includes('budget_extends = budget_extends + 1')) {
        const batchId = String((params ?? [])[0])
        const row = state.verifications.find(v => v.batch_id === batchId)
        if (!row || row.status !== 'running') return [{ affectedRows: 0 }]
        row.status = 'pending'
        row.budget_extends += 1
        return [{ affectedRows: 1 }]
      }
      if (sqlLower.includes('insert ignore into motor_postdeploy_verifications')) {
        const batchId = String((params as unknown[])[0])
        if (state.verifications.some(v => v.batch_id === batchId)) return [{ affectedRows: 0 }]
        state.verifications.push({ id: state.nextId++, batch_id: batchId, status: 'pending', verdict_json: null, retry_count: 0, monitor_session_key: SESSION_KEY, session_key_expected: null, budget_extends: 0 })
        return [{ affectedRows: 1 }]
      }
      // Claim de retry: CAS pending→running.
      if (sqlLower.includes('update motor_postdeploy_verifications') && sqlLower.includes("set status = 'running'")) {
        const p = (params ?? []) as string[]
        const batchId = p[p.length - 1]
        const existing = state.verifications.find(v => v.batch_id === batchId)
        if (!existing || existing.status !== 'pending') return [{ affectedRows: 0 }]
        existing.status = 'running'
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
      if (sqlLower.includes('select') && sqlLower.includes('motor_postdeploy_verifications') && sqlLower.includes('where batch_id')) {
        const batchId = String((params as unknown[])[0])
        const row = state.verifications.find(v => v.batch_id === batchId)
        return [row ? [row] : []]
      }
      return [[]]
    }),
    getConnection: vi.fn(() => undefined),
  } as any
  return pool
}

const VEREDICTO_TEXTO = [
  'VEREDITO: INCONCLUSIVO',
  '',
  'Motivo: evidência insuficiente para fecho (massa de teste).',
  '::DONE::',
].join('\n')

interface WorkerResult { success: boolean; response?: string; attempts?: number; model?: string; error?: string | null }

function createMocks(state: MockState, workerResult: Partial<WorkerResult>, opts?: {
  rescueConsoleApi?: unknown
  consoleApi?: unknown
  wallExtends?: string
}) {
  const pool = createMockPool(state)
  const executeTask = vi.fn(async () => ({
    success: workerResult.success ?? false,
    response: workerResult.response ?? '',
    attempts: workerResult.attempts ?? 1,
    model: workerResult.model ?? 'test-model',
    error: workerResult.error ?? null,
  }))
  const worker = { executeTask } as unknown as Pick<WorkerLauncher, 'executeTask'>
  const prompts = {
    resolve: vi.fn(async () => ({ text: 'prompt de teste', promptId: 1, versionId: 1, executionRowId: 1 })),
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
  if (opts?.wallExtends !== undefined) process.env.MOTOR_POSTDEPLOY_WALL_EXTENDS = opts.wallExtends
  else delete process.env.MOTOR_POSTDEPLOY_WALL_EXTENDS
  const verifier = new PostDeployVerifier(
    pool, worker, prompts, events, notifier, logger,
    undefined, undefined, undefined, opts?.consoleApi, undefined, undefined, undefined, undefined, undefined,
    opts?.rescueConsoleApi,
  )
  return { verifier, executeTask }
}

function createRetryMessage(batchId: string, opts?: { wallExtend?: boolean }): QueueMessage {
  return {
    messageId: `msg-${batchId}-retry${opts?.wallExtend ? '-extend' : ''}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: 'task-001',
    executionId: `exec-${batchId}-retry-1`,
    timestamp: new Date().toISOString(),
    payload: opts?.wallExtend ? { batchId, retry: true, wallExtend: true } : { batchId, retry: true },
    attempt: 1,
  }
}

/** alive: run ativo (laneBusy+fingerprint) — a sonda sempre decide alive nesse sinal. */
function consoleAlive() {
  return {
    getSessionStatus: vi.fn(async () => ({
      isComplete: false,
      laneBusy: true,
      activity: { fingerprint: 'fp-ativo', repeatedToolCalls: 0 },
    })),
  }
}

/** done: terminal COM resposta parseável (veredito sobrevivente da sessão). */
function consoleDone(lastResponse: string) {
  return {
    getSessionStatus: vi.fn(async () => ({ isComplete: true, laneBusy: false, lastResponse })),
  }
}

/** dead: 404 canônico do describe (morte provada). */
function consoleDead() {
  return {
    getSessionStatus: vi.fn(async () => {
      throw new Error('Console HTTP 404: Session not found')
    }),
  }
}

/** unknown: erro transitório (502) — primeira sondagem, contador < threshold. */
function consoleTransient() {
  return {
    getSessionStatus: vi.fn(async () => {
      throw new Error('Console HTTP 502: upstream unavailable')
    }),
  }
}

afterEach(() => {
  delete process.env.MOTOR_POSTDEPLOY_WALL_EXTENDS
})

describe('R3 — retry pós-parede com sonda alive (retry legítimo) ⇒ attach na MESMA sessão, nunca sessão nova', () => {
  it('alive ⇒ executeTask recebe resumeExistingSession + sessionKey/agentId preservados; evento postdeploy_wall_retry_same_session sem sessão nova', async () => {
    const state = createState()
    seedWallRow(state, 'batch-r3-alive')
    const { verifier, executeTask } = createMocks(
      state,
      { success: true, response: VEREDICTO_TEXTO },
      { rescueConsoleApi: consoleAlive() },
    )

    await verifier.handle(createRetryMessage('batch-r3-alive'))

    expect(executeTask).toHaveBeenCalledTimes(1)
    const context = executeTask.mock.calls[0]![0] as Record<string, unknown>
    expect(context.resumeExistingSession).toBe(true)
    expect(context.sessionKey).toBe(SESSION_KEY)
    expect(context.sessionId).toBe(`postdeploy-resume:${SESSION_KEY}`)

    const reuse = state.records.find(r => r.evento === 'postdeploy_wall_retry_same_session')
    expect(reuse).toBeDefined()
    expect(reuse!.payload).toMatchObject({
      sessionKey: SESSION_KEY,
      agentId: AGENT_FROM_KEY,
      probeStatus: 'alive',
      signature: 'run_timeout',
      newSessionCreated: false,
    })
    // Nunca sessão nova neste caminho.
    expect(state.records.some(r => r.evento === 'postdeploy_wall_retry_new_session')).toBe(false)
  })
})

describe('R3 — retry pós-parede com sonda alive em mensagem wallExtend ⇒ espera CAS (sem retry_count) com teto', () => {
  it('wallExtend vivo ⇒ budget_extends+1, retry_count intacto, veredito intocado, reenvio wallExtend; sem executeTask', async () => {
    const state = createState()
    const row = seedWallRow(state, 'batch-r3-extend')
    const { verifier, executeTask } = createMocks(
      state,
      { success: true, response: VEREDICTO_TEXTO },
      { rescueConsoleApi: consoleAlive(), wallExtends: '2' },
    )

    await verifier.handle(createRetryMessage('batch-r3-extend', { wallExtend: true }))

    expect(row.status).toBe('pending')
    expect(row.budget_extends).toBe(1)
    expect(row.retry_count).toBe(1) // intacto — espera não é falha
    expect(row.verdict_json).toBe(JSON.stringify({ wall: true, signature: 'run_timeout' })) // veredito intocado
    expect(executeTask).not.toHaveBeenCalled()
    expect(state.outboxInserts.some(o => o.payload.retry === true && o.payload.wallExtend === true)).toBe(true)
    const extended = state.records.find(r => r.evento === 'postdeploy_wall_extended')
    expect(extended).toBeDefined()
    expect(extended!.payload).toMatchObject({ budgetExtends: 1, maxWallExtends: 2, retryCountConsumed: false, origem: 'retry_parede_pos_extensao' })
  })

  it('wallExtend com teto esgotado ⇒ bloqueio honesto postdeploy_wall_exhausto persistido + alerta, sem loop e sem sessão nova', async () => {
    const state = createState()
    const row = seedWallRow(state, 'batch-r3-teto', { budget_extends: 2 })
    const { verifier, executeTask } = createMocks(
      state,
      { success: true, response: VEREDICTO_TEXTO },
      { rescueConsoleApi: consoleAlive(), wallExtends: '2' },
    )

    await verifier.handle(createRetryMessage('batch-r3-teto', { wallExtend: true }))

    expect(executeTask).not.toHaveBeenCalled()
    expect(row.status).toBe('failed')
    const verdict = JSON.parse(String(row.verdict_json))
    expect(verdict).toMatchObject({ wall: true, signature: 'postdeploy_wall_exhausted', wallExtendsExhausted: true, budgetExtends: 2 })
    expect(state.notifications.some(n => n.blockReason === 'postdeploy_wall_exhausted')).toBe(true)
    // retry_count NÃO foi consumido pela exaustão de espera (desfecho técnico honesto)
    expect(row.retry_count).toBe(1)
  })
})

describe('R3 — retry pós-parede com sonda done ⇒ veredito sobrevivente coletado pelo resgate órfão (porta allowWallVerdict)', () => {
  it('done com resposta parseável ⇒ postdeploy_wall_retry_orphan_rescued, veredito real substitui marcador, sem nova missão', async () => {
    const state = createState()
    const row = seedWallRow(state, 'batch-r3-done')
    const { verifier, executeTask } = createMocks(
      state,
      { success: true, response: VEREDICTO_TEXTO },
      { rescueConsoleApi: consoleDone(VEREDICTO_TEXTO) },
    )

    await verifier.handle(createRetryMessage('batch-r3-done'))

    expect(executeTask).not.toHaveBeenCalled()
    const rescued = state.records.find(r => r.evento === 'postdeploy_wall_retry_orphan_rescued')
    expect(rescued).toBeDefined()
    expect(rescued!.payload).toMatchObject({ sessionKey: SESSION_KEY, agentId: AGENT_FROM_KEY, origem: 'r3_retry_parede' })
    expect(rescued!.payload.marcadorSubstituido).toEqual({ wallSignature: 'run_timeout' })
    // Veredito real persistido sobre o marcador técnico (evidência > marcador)
    const verdict = JSON.parse(String(row.verdict_json))
    expect(verdict.status).toBe('INCONCLUSIVO')
    expect(verdict.wall).toBeUndefined()
    expect(row.status).toBe('inconclusive')
    expect(row.retry_count).toBe(1) // resgate preserva o contador da parede
  })
})

describe('R3 — retry pós-parede com sonda dead/unknown ⇒ sessão NOVA somente com prova/trilha auditada', () => {
  it('dead (404) ⇒ sem attach; evento postdeploy_wall_retry_new_session com probe auditado; missão roda como sessão nova', async () => {
    const state = createState()
    seedWallRow(state, 'batch-r3-dead')
    const { verifier, executeTask } = createMocks(
      state,
      { success: true, response: VEREDICTO_TEXTO },
      { rescueConsoleApi: consoleDead() },
    )

    await verifier.handle(createRetryMessage('batch-r3-dead'))

    expect(executeTask).toHaveBeenCalledTimes(1)
    const context = executeTask.mock.calls[0]![0] as Record<string, unknown>
    expect(context.resumeExistingSession).toBeUndefined()
    const news = state.records.find(r => r.evento === 'postdeploy_wall_retry_new_session')
    expect(news).toBeDefined()
    expect(news!.payload).toMatchObject({
      probeStatus: 'dead',
      signature: 'run_timeout',
      newSessionCreated: true,
    })
    expect(String(news!.payload.reason)).toContain('sessao_morta_no_gateway')
  })

  it('unknown (transitório) ⇒ sessão nova pela policy atual, trilha com status/reason da sonda e assinatura', async () => {
    const state = createState()
    seedWallRow(state, 'batch-r3-unknown')
    const { verifier, executeTask } = createMocks(
      state,
      { success: true, response: VEREDICTO_TEXTO },
      { rescueConsoleApi: consoleTransient() },
    )

    await verifier.handle(createRetryMessage('batch-r3-unknown'))

    expect(executeTask).toHaveBeenCalledTimes(1)
    const context = executeTask.mock.calls[0]![0] as Record<string, unknown>
    expect(context.resumeExistingSession).toBeUndefined()
    const news = state.records.find(r => r.evento === 'postdeploy_wall_retry_new_session')
    expect(news).toBeDefined()
    expect(news!.payload).toMatchObject({ probeStatus: 'unknown', signature: 'run_timeout', newSessionCreated: true })
    expect(String(news!.payload.reason)).toContain('sessao_indisponivel')
  })
})

describe('R3 — predicate: veredito SEM assinatura de parede não habilita a sondagem (nunca qualquer veredito)', () => {
  it('retry com veredito real (INCONCLUSIVO parseável) ⇒ fluxo histórico de retry, sem eventos de parede nem attach', async () => {
    const state = createState()
    seedWallRow(state, 'batch-r3-noparede', {
      verdict_json: JSON.stringify({ status: 'INCONCLUSIVO', findings: [], parseable: true }),
    })
    const probe = consoleAlive()
    const { verifier, executeTask } = createMocks(state, { success: true, response: VEREDICTO_TEXTO }, { rescueConsoleApi: probe })

    await verifier.handle(createRetryMessage('batch-r3-noparede'))

    // predicate relaxado exige assinatura de parede: sonda nem é chamada.
    expect(probe.getSessionStatus).not.toHaveBeenCalled()
    expect(state.records.some(r => String(r.evento).startsWith('postdeploy_wall_retry'))).toBe(false)
    expect(executeTask).toHaveBeenCalledTimes(1)
    const context = executeTask.mock.calls[0]![0] as Record<string, unknown>
    expect(context.resumeExistingSession).toBeUndefined()
  })
})
