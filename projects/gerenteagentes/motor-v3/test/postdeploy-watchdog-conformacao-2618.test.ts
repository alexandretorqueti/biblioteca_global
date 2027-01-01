// @vitest-environment node

/**
 * Subtarefa 2 (conformação da recuperação) — task-p2-1385 / postdeploy-856224fe-1385.
 * Regressão do pedido explícito do usuário ("olhar a sessão a cada 15 minutos e,
 * sem avanço/mudança de contexto nesse período, interromper, limpar e reiniciar")
 * e dos hardening 2-3 do commit ad13f97c conformados à base atual:
 *
 *  (a) intervalo default 900_000ms, env MOTOR_POSTDEPLOY_WATCHDOG_INTERVAL_MS,
 *      piso de segurança 60s (clampa o env ao piso — nunca cai no default);
 *  (b) tick: fingerprint mudou ⇒ 'progress' renova heartbeat SEM restart;
 *      estagnação ⇒ restart canônico com evento postdeploy_watchdog_stagnant_restart;
 *  (c) parede com sonda inconclusiva (unknown) + Console presente ⇒ espera ativa
 *      holdWallIfSessionAlive retém a parede (evolving/alive_stagnant ⇒ evento
 *      postdeploy_wall_withheld_session_alive, sem physical_wall, sem retry);
 *  (d) guard de corrida do retry: sessão reviveu após a janela ⇒ re-proba e
 *      REAPROVEITA a sessão viva (postdeploy_wall_retry_reuses_live_session),
 *      nunca segunda sessão por cima da viva;
 *  (e) contratos R1/R3 vigentes preservados: dead/unknown após a janela ⇒
 *      caminho histórico de parede (physical_wall + retry), sem hold infinito;
 *  (f) 404 sob agente não-confiável nunca é morte (isUntrusted404Death).
 *
 * Pool mockado no padrão dos suites postdeploy (router por SQL); Console fake
 * com sequência determinística de respostas; sem MySQL real e sem Gateway.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  PostDeploySessionWatchdog,
  postdeployWatchdogCorrelationAnchor,
  type StagnationRestartTarget,
  type WatchdogDecision,
} from '../src/monitor/PostDeploySessionWatchdog.js'
import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { OperationLogger } from '../src/commands/index.js'

const SESSION_KEY = 'agent:…-2618-1'
const WALL_ERROR = 'Timeout global do worker atingido após 900s (limite: 900s)'

// ─── (a) intervalo: default 15min, env, piso de 60s ────────────────────────

describe('PostDeploySessionWatchdog — ciclo de 15 minutos (pedido explícito do usuário)', () => {
  const poolFake = { query: vi.fn(async () => [[]]) } as never

  afterEach(() => {
    delete process.env.MOTOR_POSTDEPLOY_WATCHDOG_INTERVAL_MS
  })

  it('sem env ⇒ intervalo default de 900.000 ms (15 min)', () => {
    delete process.env.MOTOR_POSTDEPLOY_WATCHDOG_INTERVAL_MS
    const wd = new PostDeploySessionWatchdog(poolFake, null)
    expect(wd.getIntervalMs()).toBe(900_000)
  })

  it('MOTOR_POSTDEPLOY_WATCHDOG_INTERVAL_MS configura o ciclo', () => {
    process.env.MOTOR_POSTDEPLOY_WATCHDOG_INTERVAL_MS = '120000'
    const wd = new PostDeploySessionWatchdog(poolFake, null)
    expect(wd.getIntervalMs()).toBe(120_000)
  })

  it('env abaixo do piso de segurança é clampado a 60.000 ms (nunca volta ao default)', () => {
    process.env.MOTOR_POSTDEPLOY_WATCHDOG_INTERVAL_MS = '5000'
    const wd = new PostDeploySessionWatchdog(poolFake, null)
    expect(wd.getIntervalMs()).toBe(60_000)
  })

  it('env inválido/ausente/vazio cai no default respeitando o piso', () => {
    for (const raw of ['', 'abc', '-10', '0']) {
      process.env.MOTOR_POSTDEPLOY_WATCHDOG_INTERVAL_MS = raw
      const wd = new PostDeploySessionWatchdog(poolFake, null)
      expect(wd.getIntervalMs()).toBe(900_000)
    }
  })
})

// ─── (b) tick: progresso renova heartbeat; estagnação reinicia ─────────────

interface TickState {
  heartbeats: string[]
  restarts: Array<{ batchId: string; decision: WatchdogDecision }>
}

function fakePoolForWatchdog(state: TickState, candidateBatchIds: string[]) {
  return {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const sqlLower = String(sql).toLowerCase()
      if (sqlLower.startsWith('select')) {
        return [candidateBatchIds.map(batchId => ({ batch_id: batchId, execution_id: `postdeploy-${batchId}-claim1` }))]
      }
      if (sqlLower.includes('update motor_postdeploy_verifications') && sqlLower.includes('heartbeat_at')) {
        state.heartbeats.push(String((params ?? [])[0]))
        return [{ affectedRows: 1 }]
      }
      return [[]]
    }),
  } as never
}

function fakeTarget(decisions: Record<string, WatchdogDecision>, state: TickState): StagnationRestartTarget {
  return {
    evaluateWatchdogStagnation: vi.fn(async (batchId: string): Promise<WatchdogDecision> => decisions[batchId] ?? { action: 'noop' }),
    restartStagnatedPostDeployBatch: vi.fn(async (batchId: string, decision: WatchdogDecision) => {
      state.restarts.push({ batchId, decision })
      return 'restarted' as const
    }),
  }
}

describe('PostDeploySessionWatchdog — tick: fingerprint × restart canônico', () => {
  afterEach(() => { delete process.env.MOTOR_POSTDEPLOY_WATCHDOG_INTERVAL_MS })

  it('fingerprint mudou (progress) ⇒ heartbeat renovado, NENHUM restart', async () => {
    const state: TickState = { heartbeats: [], restarts: [] }
    const wd = new PostDeploySessionWatchdog(
      fakePoolForWatchdog(state, ['b-1']),
      fakeTarget({ 'b-1': { action: 'progress', reason: 'fingerprint_mudou' } }, state),
    )
    await wd.tick()
    expect(state.heartbeats).toEqual(['b-1'])
    expect(state.restarts).toHaveLength(0)
  })

  it('estagnação ⇒ restart canônico via primitiva do verifier (interromper/limpar/reiniciar)', async () => {
    const state: TickState = { heartbeats: [], restarts: [] }
    const decision: WatchdogDecision = { action: 'stagnant_restart', reason: 'sessao_alive_sem_progresso_2_ciclos', consecutiveCyclesWithoutChange: 2 }
    const wd = new PostDeploySessionWatchdog(fakePoolForWatchdog(state, ['b-2']), fakeTarget({ 'b-2': decision }, state))
    await wd.tick()
    expect(state.restarts).toEqual([{ batchId: 'b-2', decision }])
    expect(state.heartbeats).toHaveLength(0)
  })

  it('noop (dead/unknown) ⇒ nada é feito (R1: ambiguidade jamais mata)', async () => {
    const state: TickState = { heartbeats: [], restarts: [] }
    const wd = new PostDeploySessionWatchdog(
      fakePoolForWatchdog(state, ['b-3']),
      fakeTarget({ 'b-3': { action: 'noop', reason: 'status_dead' } }, state),
    )
    await wd.tick()
    expect(state.restarts).toHaveLength(0)
    expect(state.heartbeats).toHaveLength(0)
  })

  it('guard inFlight: tick sobreposta não empilha sondas', async () => {
    const state: TickState = { heartbeats: [], restarts: [] }
    let release: (() => void) | null = null
    const target: StagnationRestartTarget = {
      evaluateWatchdogStagnation: async () => {
        await new Promise<void>(resolve => { release = resolve })
        return { action: 'noop' }
      },
      restartStagnatedPostDeployBatch: async () => 'skipped',
    }
    const wd = new PostDeploySessionWatchdog(fakePoolForWatchdog(state, ['b-4']), target)
    const primeira = wd.tick()
    await wd.tick() // deve ser engolida pelo inFlight
    await new Promise(resolve => setImmediate(resolve)) // deixa a 1ª chegar ao evaluate
    release!()
    await primeira
    expect(state.restarts).toHaveLength(0)
  })

  it('âncora de correlação é determinística por batch (usana no restart canônico)', () => {
    expect(postdeployWatchdogCorrelationAnchor('x1')).toBe(postdeployWatchdogCorrelationAnchor('x1'))
    expect(postdeployWatchdogCorrelationAnchor('x1')).not.toBe(postdeployWatchdogCorrelationAnchor('x2'))
  })
})

// ─── (c)(d)(e) parede: espera ativa + guard de retry reutilizando sessão viva ───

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
}

function createState(): MockState {
  return { verifications: [], nextId: 1, records: [], notifications: [], outboxInserts: [] }
}

function createMockPool(state: MockState) {
  return {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const sqlLower = sql.toLowerCase().trim()
      if (sqlLower.includes('motor_configuracoes') && sqlLower.includes('motor.postdeploy_verification.active')) return [[{ valor: true }]]
      if (sqlLower.includes('projeto_motor_config') && sqlLower.includes('postdeploy_timeout_ms')) return [[{ postdeploy_timeout_ms: null }]]
      if (sqlLower.includes('project_model_selection')) {
        const wantsProvider = sqlLower.includes('select provider')
        return [wantsProvider ? [{ provider: 'vllm', model: 'monitor-model' }] : [{ model: 'monitor-model' }]]
      }
      if (sqlLower.includes('deploy_requests') && sqlLower.includes('tarefas')) {
        return [[{
          database_task_id: 1, task_id: 'task-001', titulo: 'T', descricao: 'D', projeto_id: 1,
          project_slug: 'test-project', repo_path: '/tmp/repo', criterios_aceite: null, agent_id: 'biblioteca-global',
        }]]
      }
      if (sqlLower.includes('subtarefas') && sqlLower.includes('where tarefa_id')) return [[{ id: 1, titulo: 'S', completion_kind: 'code_change', status: 'done' }]]
      if (sqlLower.includes('motor_subtask_commits')) return [[{ commit_sha: 'abc1234', commit_message: 'fix', files_changed: 1, insertions: 5, deletions: 2 }]]
      if (sqlLower.includes('test_runs')) return [[{ id: 1, phase: 'build', status: 'passed', passed_count: 10, failed_count: 0, duration_ms: 5000 }]]
      if (sqlLower.includes('deploy_batches') && sqlLower.includes('where batch_id')) return [[{ last_error: null, started_at: new Date(), finished_at: new Date() }]]
      if (sqlLower.includes('insert into motor_active_executions')) return [{}]
      if (sqlLower.includes('delete from motor_active_executions')) return [{}]
      if (sqlLower.includes('update motor_active_executions')) return [{}]
      if (sqlLower.includes('insert into motor_outbox')) {
        const args = (params ?? []) as unknown[]
        state.outboxInserts.push({ queue: String(args[2] ?? ''), executionId: String(args[4] ?? ''), payload: JSON.parse(String(args[5] ?? '{}')) })
        return [{}]
      }
      if (sqlLower.includes('update motor_postdeploy_verifications') && sqlLower.includes('budget_extends = budget_extends + 1')) {
        const batchId = String((params ?? [])[0])
        const row = state.verifications.find(v => v.batch_id === batchId)
        if (!row || row.status !== 'running') return [{ affectedRows: 0 }]
        row.status = 'pending'; row.budget_extends += 1
        return [{ affectedRows: 1 }]
      }
      if (sqlLower.includes('insert ignore into motor_postdeploy_verifications')) {
        const batchId = String((params as unknown[])[0])
        if (state.verifications.some(v => v.batch_id === batchId)) return [{ affectedRows: 0 }]
        state.verifications.push({ id: state.nextId++, batch_id: batchId, status: 'pending', verdict_json: null, retry_count: 0, monitor_session_key: SESSION_KEY, session_key_expected: null, budget_extends: 0 })
        return [{ affectedRows: 1 }]
      }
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
        if (existing) { existing.status = status; existing.verdict_json = verdictJson; existing.retry_count = retryCount }
        else state.verifications.push({ id: state.nextId++, batch_id: batchId, status, verdict_json: verdictJson, retry_count: retryCount, monitor_session_key: null, session_key_expected: null, budget_extends: 0 })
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
  } as unknown as import('mysql2/promise').Pool
  return pool
}

/**
 * Console fake sequencial: as primeiras `ambiguousCalls` sondagens devolvem
 * payload ambíguo (sonda ⇒ 'unknown'); depois disso segue `after` (factory).
 * Contagem determinística: cada getSessionStatus é UMA sondagem.
 */
function consoleSequence(ambiguousCalls: number, after: () => unknown) {
  const counter = { calls: 0 }
  return {
    counter,
    getSessionStatus: vi.fn(async () => {
      counter.calls += 1
      if (counter.calls <= ambiguousCalls) return { isComplete: false, laneBusy: false }
      return after()
    }),
  }
}

function alivePayload(fingerprint: string) {
  return { isComplete: false, laneBusy: true, activity: { fingerprint, repeatedToolCalls: 0 } }
}

function createMocks(state: MockState, opts: { rescueConsoleApi?: unknown }) {
  const pool = createMockPool(state)
  const executeTask = vi.fn(async () => ({ success: false, response: '', attempts: 1, model: 'test-model', error: WALL_ERROR }))
  const worker = { executeTask } as unknown as Pick<WorkerLauncher, 'executeTask'>
  const prompts = { resolve: vi.fn(async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 })) } as unknown as PostDeployPromptResolver
  const events = {
    record: vi.fn(async (key: string, evento: string, _actor: string, payload: Record<string, unknown>) => { state.records.push({ key, evento, payload }) }),
  } as unknown as TaskEventSink
  const notifier = { notify: vi.fn(async (input: { taskId: string; blockReason: string; summary: string }) => { state.notifications.push(input) }) } as unknown as MonitorHumanNotifier
  const logger = { append: vi.fn(async () => {}) } as unknown as OperationLogger
  const verifier = new PostDeployVerifier(
    pool, worker, prompts, events, notifier, logger,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    opts.rescueConsoleApi,
  )
  return { verifier, executeTask }
}

function createMessage(batchId: string): QueueMessage {
  return {
    messageId: `msg-${batchId}`, type: 'DEPLOY_BATCH_SUCCEEDED', taskId: 'task-001',
    executionId: `exec-${batchId}`, timestamp: new Date().toISOString(),
    payload: { batchId }, attempt: 1,
  }
}

/** Janela de espera mínima (1s por clamp de pollMs) — testes não esperam 5min reais. */
function setWaitEnv() {
  process.env.MOTOR_POSTDEPLOY_WALL_WAIT_POLL_MS = '1000'
  process.env.MOTOR_POSTDEPLOY_WALL_WAIT_MS = '1000'
}

afterEach(() => {
  delete process.env.MOTOR_POSTDEPLOY_WALL_WAIT_POLL_MS
  delete process.env.MOTOR_POSTDEPLOY_WALL_WAIT_MS
  delete process.env.MOTOR_POSTDEPLOY_WALL_EXTENDS
})

describe('parede (sub 2/5) — espera ativa retém a parede quando a sessão vive e evolui', () => {
  it('sonda unknown + sessão viva evoluindo na janela ⇒ postdeploy_wall_withheld_session_alive, SEM physical_wall/retry', async () => {
    const state = createState()
    // 1ª sondagem (R1 imediata) ambígua ⇒ unknown; 2ª (viva fp-A) e 3ª (viva fp-B)
    // dentro da waitForSessionEvolution ⇒ evolving ⇒ parede retida.
    const consoleApi = consoleSequence(1, () => (consoleApi.counter.calls === 2 ? alivePayload('fp-A') : alivePayload('fp-B')))
    const { verifier } = createMocks(state, { rescueConsoleApi: consoleApi })
    setWaitEnv()

    await verifier.handle(createMessage('batch-conform-hold'))

    const row = state.verifications.find(v => v.batch_id === 'batch-conform-hold')!
    expect(row.status).not.toBe('failed')
    expect(row.retry_count).toBe(0) // tentativa nunca queimada
    expect(state.records.some(r => r.evento === 'postdeploy_wall_withheld_session_alive')).toBe(true)
    expect(state.records.some(r => r.evento === 'postdeploy_physical_wall')).toBe(false)
    expect(state.notifications.some(n => n.blockReason === 'postdeploy_physical_wall')).toBe(false)
    expect(state.outboxInserts).toHaveLength(0)
  })

  it('sonda unknown + viva SEM progresso na janela ⇒ alive_stagnant também retém (R1: ambiguidade jamais mata)', async () => {
    const state = createState()
    const consoleApi = consoleSequence(1, () => alivePayload('fp-estavel'))
    const { verifier } = createMocks(state, { rescueConsoleApi: consoleApi })
    setWaitEnv()

    await verifier.handle(createMessage('batch-conform-stag'))

    expect(state.records.some(r => r.evento === 'postdeploy_wall_withheld_session_alive')).toBe(true)
    expect(state.records.some(r => r.evento === 'postdeploy_physical_wall')).toBe(false)
    expect(state.outboxInserts).toHaveLength(0)
  })
})

describe('parede (sub 2/5) — guard de corrida: retry re-proba e REAPROVEITA sessão viva', () => {
  it('sessão reviveu após a janela ⇒ postdeploy_wall_retry_reuses_live_session, sem reemissão de retry (nunca 2ª sessão por cima da viva)', async () => {
    const state = createState()
    // call1: R1 imediata ambígua (unknown) → entra na espera ativa;
    // calls 2–3: espera esgota com ambíguo ⇒ outcome unknown (hold=false, key preservada);
    // call 4+: sessão reviveu (alive) ⇒ guard de corrida re-proba e reaproveita.
    const consoleApi = consoleSequence(3, () => alivePayload('fp-novo'))
    const { verifier } = createMocks(state, { rescueConsoleApi: consoleApi })
    setWaitEnv()

    await verifier.handle(createMessage('batch-conform-reuse'))

    const row = state.verifications.find(v => v.batch_id === 'batch-conform-reuse')!
    const reuse = state.records.find(r => r.evento === 'postdeploy_wall_retry_reuses_live_session')
    expect(reuse).toBeDefined()
    expect((reuse!.payload as { sessionKey: string }).sessionKey).toBe(SESSION_KEY)
    // A linha segue viva (running) — SEM failed técnico, SEM reemissão, SEM segunda sessão.
    expect(row.status).not.toBe('failed')
    expect(row.retry_count).toBe(0)
    expect(state.outboxInserts).toHaveLength(0)
  })
})

describe('parede (sub 2/5) — contratos R1/R3 da base permanecem (sem hold infinito)', () => {
  it('morte confirmada (404) ⇒ caminho histórico: physical_wall com evidência + retry técnico, sem hold', async () => {
    const state = createState()
    const consoleApi = { getSessionStatus: vi.fn(async () => { throw new Error('Console HTTP 404: Session not found') }) }
    const { verifier } = createMocks(state, { rescueConsoleApi: consoleApi })
    setWaitEnv()

    await verifier.handle(createMessage('batch-conform-dead'))

    expect(state.records.some(r => r.evento === 'postdeploy_wall_withheld_session_alive')).toBe(false)
    expect(state.records.some(r => r.evento === 'postdeploy_wall_retry_reuses_live_session')).toBe(false)
    const wallEvent = state.records.find(r => r.evento === 'postdeploy_physical_wall')
    expect(wallEvent).toBeDefined()
    expect((wallEvent!.payload as { probe: { status: string } | null }).probe?.status).toBe('dead')
    const row = state.verifications.find(v => v.batch_id === 'batch-conform-dead')!
    expect(row.status).toBe('failed')
    expect(row.retry_count).toBe(1)
    expect(state.outboxInserts.length).toBe(1)
    expect(state.outboxInserts[0]!.payload).toMatchObject({ retry: true })
  })

  it('sem Console consultável ⇒ parede histórica preservada (gate nunca roda sem evidência)', async () => {
    const state = createState()
    const { verifier } = createMocks(state, {})
    await verifier.handle(createMessage('batch-conform-noconsole'))
    expect(state.records.some(r => r.evento === 'postdeploy_physical_wall')).toBe(true)
    expect(state.records.some(r => r.evento === 'postdeploy_wall_withheld_session_alive')).toBe(false)
    const row = state.verifications.find(v => v.batch_id === 'batch-conform-noconsole')!
    expect(row.status).toBe('failed')
  })
})

// ─── (f) 404 sob agente não-confiável nunca é morte ────────────────────────

describe('hardening 1 — 404 de agente não-confiável não é morte', () => {
  it('isUntrusted404Death: dead+404+trusted=false ⇒ true; trusted=true ⇒ false; outras reasons ⇒ false', () => {
    const fn = (PostDeployVerifier as unknown as {
      isUntrusted404Death(probe: { status: string; reason: string } | null, trusted: boolean): boolean
    }).isUntrusted404Death.bind(PostDeployVerifier)
    const dead404 = { status: 'dead', reason: 'sessao_inexistente_no_gateway_404' }
    expect(fn(dead404 as never, false)).toBe(true)
    expect(fn(dead404 as never, true)).toBe(false)
    expect(fn({ status: 'dead', reason: 'terminal_sem_veredito' } as never, false)).toBe(false)
    expect(fn(null, false)).toBe(false)
  })

  it('eventos canônicos do hardening 1 existem no verificador (cremação/zumbi rebaixam 404 não-confiável)', async () => {
    const src = await import('node:fs').then(fs => fs.readFileSync(new URL('../src/monitor/PostDeployVerifier.ts', import.meta.url), 'utf8'))
    expect(src).toContain('postdeploy_cremation_skipped_untrusted_agent')
    expect(src).toContain('postdeploy_probe_404_untrusted_agent')
  })
})
