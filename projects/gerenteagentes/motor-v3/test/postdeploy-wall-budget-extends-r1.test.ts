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
 * R1 (tarefa hardening verificacao-pos-deploy: "parede física não é morte —
 * esperar sessão ativa e evoluindo"): antes de aplicar uma parede de
 * timeout/orçamento ao monitor pós-deploy, o PostDeployVerifier sondeia a
 * sessão (sonda canônica, agentId resolvido da chave — R4). Sessão viva COM
 * progresso recente ⇒ ESPERA: deadline estendido (CAS running→pending +
 * budget_extends+1, retry_count INTACTO) + reenvio da missão; extensão sem
 * teto seria loop infinito — o teto (MOTOR_POSTDEPLOY_WALL_EXTENDS, default 3)
 * esgotado vira bloqueio HONESTO com assinatura nomeada
 * 'postdeploy_wall_exhausted' (família FailureSignature), jamais uma sentença
 * 'session_died' silenciosa/falsa.
 *
 * Mock do Pool no padrão dos suites postdeploy existentes (router por SQL),
 * derivado de postdeploy-verifier-subtask4.test.ts.
 */

const SESSION_KEY = 'agent:programador-senior:analysis-monitor-batch-wall-1'
const WALL_ERROR = 'Timeout global do worker atingido após 900s (limite: 900s)'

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

function createState(overrides?: Partial<MockState>): MockState {
  return { verifications: [], nextId: 1, records: [], notifications: [], outboxInserts: [], sqls: [], ...overrides }
}

/** Linha pré-semeada (cenario de retomada de parede: verdict_json não-nulo ⇒ caminho de retry genuíno, sem resume-hold). */
function seedRunningPending(state: MockState, batchId: string, fields: Partial<MockVerificationRow>): MockVerificationRow {
  const row: MockVerificationRow = {
    id: state.nextId++,
    batch_id: batchId,
    status: 'pending',
    verdict_json: null,
    retry_count: 0,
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

      // isActive()
      if (sqlLower.includes('motor_configuracoes') && sqlLower.includes('motor.postdeploy_verification.active')) {
        return [[{ valor: true }]]
      }

      // Timeout por projeto
      if (sqlLower.includes('projeto_motor_config') && sqlLower.includes('postdeploy_timeout_ms')) {
        return [[{ postdeploy_timeout_ms: null }]]
      }

      // Cadeia de modelos
      if (sqlLower.includes('project_model_selection')) {
        const wantsProvider = sqlLower.includes('select provider')
        return [wantsProvider ? [{ provider: 'vllm', model: 'monitor-model' }] : [{ model: 'monitor-model' }]]
      }

      // loadBatchTasks — agente REAL do monitor é outro (chave agent:programador-senior:…):
      // o registro da tarefa cai no fallback; a sonda DEVE usar o agente da chave (R4).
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

      // Lease (registerMonitorExecution / heartbeat)
      if (sqlLower.includes('insert into motor_active_executions')) return [{}]
      if (sqlLower.includes('delete from motor_active_executions')) return [{}]
      if (sqlLower.includes('update motor_active_executions')) return [{}]

      // Outbox (reenvio de parede / retry / extensão)
      if (sqlLower.includes('insert into motor_outbox')) {
        const args = (params ?? []) as unknown[]
        state.outboxInserts.push({
          queue: String(args[2] ?? ''),
          executionId: String(args[4] ?? ''),
          payload: JSON.parse(String(args[5] ?? '{}')),
        })
        return [{}]
      }

      // CAS de EXTENSÃO de parede (R1): running→pending + budget_extends+1,
      // retry_count INTACTO, verdict_json intocado. Precisa ser casado ANTES do
      // CAS de promoção (também é UPDATE em motor_postdeploy_verifications).
      if (sqlLower.includes('update motor_postdeploy_verifications') && sqlLower.includes('budget_extends = budget_extends + 1')) {
        const batchId = String((params ?? [])[0])
        const row = state.verifications.find(v => v.batch_id === batchId)
        if (!row || row.status !== 'running') return [{ affectedRows: 0 }]
        row.status = 'pending'
        row.budget_extends += 1
        return [{ affectedRows: 1 }]
      }

      // Claim INSERT IGNORE (primeira rodada)
      if (sqlLower.includes('insert ignore into motor_postdeploy_verifications')) {
        const batchId = String((params as unknown[])[0])
        if (state.verifications.some(v => v.batch_id === batchId)) return [{ affectedRows: 0 }]
        // monitor_session_key já presente: no fluxo real a key é persistida por
        // onSessionCreated quando a sessão do monitor nasce (antes de qualquer parede).
        state.verifications.push({ id: state.nextId++, batch_id: batchId, status: 'pending', verdict_json: null, retry_count: 0, monitor_session_key: SESSION_KEY, session_key_expected: null, budget_extends: 0 })
        return [{ affectedRows: 1 }]
      }

      // Promoção pending→running (claimRetryVerification / promotePendingToRunning)
      if (sqlLower.includes('update motor_postdeploy_verifications') && sqlLower.includes("set status = 'running'")) {
        const p = (params ?? []) as string[]
        const batchId = p[p.length - 1]
        const existing = state.verifications.find(v => v.batch_id === batchId)
        if (!existing || existing.status !== 'pending') return [{ affectedRows: 0 }]
        existing.status = 'running'
        return [{ affectedRows: 1 }]
      }

      // persistVerification (ON DUPLICATE KEY UPDATE)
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

      // findVerification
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

interface WorkerResult {
  success: boolean
  response?: string
  attempts?: number
  model?: string
  error?: string | null
}

function createMocks(state: MockState, workerResult: Partial<WorkerResult>, opts?: {
  rescueConsoleApi?: unknown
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
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    opts?.rescueConsoleApi,
  )
  return { verifier, executeTask }
}

function createSuccessMessage(batchId: string, opts?: { retry?: boolean }): QueueMessage {
  return {
    messageId: `msg-${batchId}-${opts?.retry ? 'retry' : 'first'}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: 'task-001',
    executionId: opts?.retry ? `exec-${batchId}-retry-1` : `exec-${batchId}`,
    timestamp: new Date().toISOString(),
    payload: opts?.retry ? { batchId, retry: true } : { batchId },
    attempt: 1,
  }
}

/** Console fake: alive com fingerprint configurável (progresso controlável pelo teste). */
function consoleAlive(fingerprint: string | null) {
  return {
    getSessionStatus: vi.fn(async () => {
      if (fingerprint === null) return { isComplete: false, laneBusy: true }
      return { isComplete: false, laneBusy: true, activity: { fingerprint, repeatedToolCalls: 0 } }
    }),
  }
}

afterEach(() => {
  delete process.env.MOTOR_POSTDEPLOY_WALL_EXTENDS
})

describe('R1 — parede de timeout com sessão viva E evoluindo ⇒ espera (extensão), tentativa INTACTA', () => {
  it('alive+progresso ⇒ deadline estendido (pending + budget_extends=1), retry_count 0, reenvio wallExtend, nenhum failed/physical_wall', async () => {
    const state = createState()
    const consoleApi = consoleAlive('fp-1')
    const { verifier } = createMocks(state, { success: false, error: WALL_ERROR }, { rescueConsoleApi: consoleApi })

    await verifier.handle(createSuccessMessage('batch-wall-extendo'))

    const row = state.verifications.find(v => v.batch_id === 'batch-wall-extendo')!
    expect(row.status).toBe('pending')
    expect(row.retry_count).toBe(0) // tentativa NUNCA queimada
    expect(row.budget_extends).toBe(1)
    expect(row.verdict_json).toBeNull() // veredito intocado — não há veredito

    // Reenvio da missão pelo outbox da fila dedicada (retry:true + wallExtend).
    expect(state.outboxInserts.length).toBe(1)
    expect(state.outboxInserts[0]!.queue).toBe('motor.postdeploy')
    expect(state.outboxInserts[0]!.payload).toMatchObject({ batchId: 'batch-wall-extendo', retry: true, wallExtend: true })

    // Evidência da extensão: timestamp, progresso observado, contagem.
    const extended = state.records.find(r => r.evento === 'postdeploy_wall_extended')
    expect(extended).toBeDefined()
    const payload = extended!.payload as { budgetExtends: number; maxWallExtends: number; retryCountConsumed: boolean; extendedAt: string; novoDeadlineMs: number; probe: { status: string; progressedSinceLastProbe: boolean; sessionKey: string; agentId: string } }
    expect(payload.budgetExtends).toBe(1)
    expect(payload.maxWallExtends).toBe(3)
    expect(payload.retryCountConsumed).toBe(false)
    expect(typeof payload.extendedAt).toBe('string')
    expect(payload.novoDeadlineMs).toBeGreaterThan(0)
    expect(payload.probe.status).toBe('alive')
    expect(payload.probe.progressedSinceLastProbe).toBe(true)
    // R4: agente da CHAVE (programador-senior), não o fallback da tarefa.
    expect(payload.probe.agentId).toBe('programador-senior')
    expect(payload.probe.sessionKey).toBe(SESSION_KEY)

    // NENHUM desfecho de parede histórica: sem evento/alerta/failed.
    expect(state.records.some(r => r.evento === 'postdeploy_physical_wall')).toBe(false)
    expect(state.notifications.some(n => n.blockReason === 'postdeploy_physical_wall')).toBe(false)
    expect(row.status).not.toBe('failed')
  })

  it('sessão viva SEM progresso observável (mesmo fingerprint desde a última sondagem) ⇒ caminho histórico de parede (sem extensão)', async () => {
    const state = createState()
    const consoleApi = consoleAlive('fp-estavel')
    const { verifier } = createMocks(state, { success: false, error: WALL_ERROR }, { rescueConsoleApi: consoleApi })

    // Pré-sonda estabiliza a baseline (mesma instância de sonda do handle).
    await (verifier as unknown as {
      probeSessionForWall(batchId: string, row: { monitor_session_key: string | null; session_key_expected: string | null }): Promise<unknown>
    }).probeSessionForWall('batch-wall-sem-progresso', { monitor_session_key: SESSION_KEY, session_key_expected: null })

    // Retry genuíno (verdict_json de parede anterior ⇒ sem resume-hold) com a
    // key preservada — o worker volta com a MESMA parede.
    seedRunningPending(state, 'batch-wall-sem-progresso', {
      status: 'pending',
      verdict_json: JSON.stringify({ wall: true, signature: 'run_timeout' }),
    })
    await verifier.handle(createSuccessMessage('batch-wall-sem-progresso', { retry: true }))

    const row = state.verifications.find(v => v.batch_id === 'batch-wall-sem-progresso')!
    expect(state.records.some(r => r.evento === 'postdeploy_wall_extended')).toBe(false)
    // Caminho histórico: retry dentro de maxRetries (default 1) ⇒ failed técnico + retry_count 1.
    expect(row.status).toBe('failed')
    expect(row.retry_count).toBe(1)
    expect(state.outboxInserts.length).toBe(1)
    expect(state.outboxInserts[0]!.payload).toMatchObject({ retry: true })
    expect((state.outboxInserts[0]!.payload as { wallExtend?: boolean }).wallExtend).toBeUndefined()
  })

  it('sonda dead (404 canônico) ⇒ caminho histórico de parede com evidência da sondagem (nunca extensão)', async () => {
    const state = createState()
    const consoleApi = { getSessionStatus: vi.fn(async () => { throw new Error('Console HTTP 404: Session not found') }) }
    const { verifier } = createMocks(state, { success: false, error: WALL_ERROR }, { rescueConsoleApi: consoleApi })

    seedRunningPending(state, 'batch-wall-dead', {
      status: 'pending',
      verdict_json: JSON.stringify({ wall: true, signature: 'run_timeout' }),
    })
    await verifier.handle(createSuccessMessage('batch-wall-dead', { retry: true }))

    const row = state.verifications.find(v => v.batch_id === 'batch-wall-dead')!
    expect(state.records.some(r => r.evento === 'postdeploy_wall_extended')).toBe(false)
    const wallEvent = state.records.find(r => r.evento === 'postdeploy_physical_wall')
    expect(wallEvent).toBeDefined()
    expect((wallEvent!.payload as { probe: { status: string } | null }).probe?.status).toBe('dead')
    expect(row.status).toBe('failed')
    expect(row.retry_count).toBe(1)
  })
})

describe('R1 — extensões esgotadas ⇒ bloqueio honesto postdeploy_wall_exhausted (não session_died, não queima silenciosa)', () => {
  it('budget_extends no teto (3/3) + parede com sessão viva ⇒ failed com assinatura postdeploy_wall_exhausted, alerta nomeado, SEM reenvio', async () => {
    const state = createState()
    const consoleApi = consoleAlive('fp-2')
    const { verifier } = createMocks(state, { success: false, error: WALL_ERROR }, { rescueConsoleApi: consoleApi })

    // Verificação já estendida até o teto: verdict_json de parede anterior
    // (retry genuíno — sem resume-hold) e budget_extends=3.
    seedRunningPending(state, 'batch-wall-exausto', {
      status: 'pending',
      verdict_json: JSON.stringify({ wall: true, signature: 'run_timeout' }),
      budget_extends: 3,
    })
    await verifier.handle(createSuccessMessage('batch-wall-exausto', { retry: true }))

    const row = state.verifications.find(v => v.batch_id === 'batch-wall-exausto')!
    expect(row.status).toBe('failed')
    expect(row.retry_count).toBe(0) // exaustão NÃO consome retry adicional
    const verdict = JSON.parse(row.verdict_json!)
    expect(verdict.signature).toBe('postdeploy_wall_exhausted')
    expect(verdict.wallExtendsExhausted).toBe(true)
    expect(verdict.budgetExtends).toBe(3)

    const exhausted = state.records.find(r => r.evento === 'postdeploy_wall_exhausted')
    expect(exhausted).toBeDefined()
    expect((exhausted!.payload as { maxWallExtends: number }).maxWallExtends).toBe(3)
    const notify = state.notifications.find(n => n.blockReason === 'postdeploy_wall_exhausted')
    expect(notify).toBeDefined()
    expect(notify!.summary).toContain('esgotadas')
    // Bloqueio visível — jamais sentença de morte de sessão.
    expect(state.notifications.some(n => n.blockReason === 'postdeploy_session_died')).toBe(false)
    expect(state.notifications.some(n => n.blockReason === 'postdeploy_physical_wall')).toBe(false)
    // Sem reenvio: a missão não é reaberta para repetir a mesma parede.
    expect(state.outboxInserts.length).toBe(0)
  })

  it('teto configurável por env MOTOR_POSTDEPLOY_WALL_EXTENDS=0 ⇒ parede com sessão viva já bloqueia honestamente (sem extensão)', async () => {
    const state = createState()
    const consoleApi = consoleAlive('fp-3')
    const { verifier } = createMocks(state, { success: false, error: WALL_ERROR }, { rescueConsoleApi: consoleApi, wallExtends: '0' })

    seedRunningPending(state, 'batch-wall-teto0', {
      status: 'pending',
      verdict_json: JSON.stringify({ wall: true, signature: 'run_timeout' }),
    })
    await verifier.handle(createSuccessMessage('batch-wall-teto0', { retry: true }))

    const row = state.verifications.find(v => v.batch_id === 'batch-wall-teto0')!
    expect(row.status).toBe('failed')
    expect(row.budget_extends).toBe(0) // nenhuma extensão sorteada
    const verdict = JSON.parse(row.verdict_json!)
    expect(verdict.signature).toBe('postdeploy_wall_exhausted')
    expect(state.outboxInserts.length).toBe(0)
  })

  it('teto=1: primeira parede estende (budget_extends 0→1), segunda parede com teto atingido bloqueia honestamente', async () => {
    const state = createState()
    const consoleApi = consoleAlive('fp-4')
    const { verifier } = createMocks(state, { success: false, error: WALL_ERROR }, { rescueConsoleApi: consoleApi, wallExtends: '1' })

    // Rodada 1: extensão.
    await verifier.handle(createSuccessMessage('batch-wall-teto1'))
    const row = state.verifications.find(v => v.batch_id === 'batch-wall-teto1')!
    expect(row.status).toBe('pending')
    expect(row.budget_extends).toBe(1)
    expect(state.outboxInserts.length).toBe(1)

    // Rodada 2: mesmo batch, parede de novo com sessão viva — teto (1/1) atingido.
    // verdict_json segue nulo (extensão não toca veredito) ⇒ resume-holdsondaria
    // a sessão; para exercitar o caminho de parede do verifier, a missão foi
    // re-claimada e o worker voltou com parede — simula-se o estado pós-claim.
    row.verdict_json = JSON.stringify({ wall: true, signature: 'run_timeout' })
    row.status = 'pending'
    await verifier.handle(createSuccessMessage('batch-wall-teto1', { retry: true }))
    expect(row.status).toBe('failed')
    expect(row.retry_count).toBe(0)
    expect(JSON.parse(row.verdict_json!).signature).toBe('postdeploy_wall_exhausted')
    expect(state.notifications.some(n => n.blockReason === 'postdeploy_wall_exhausted')).toBe(true)
  })
})

describe('R1 — compatibilidade: sem Console consultável a parede segue o caminho histórico (unknown nunca zumbifica)', () => {
  it('sem rescueConsoleApi ⇒ física de parede histórica preservada (retry consumido, failed+wall)', async () => {
    const state = createState()
    const { verifier } = createMocks(state, { success: false, error: WALL_ERROR })

    await verifier.handle(createSuccessMessage('batch-wall-sem-console'))

    const row = state.verifications.find(v => v.batch_id === 'batch-wall-sem-console')!
    expect(state.records.some(r => r.evento === 'postdeploy_wall_extended')).toBe(false)
    expect(state.records.some(r => r.evento === 'postdeploy_physical_wall')).toBe(true)
    expect(row.status).toBe('failed')
    expect(row.retry_count).toBe(1)
    expect(state.outboxInserts.length).toBe(1)
  })
})
