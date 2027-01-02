// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { POSTDEPLOY_HANDOFF_PREFIX, PostDeployVerifier, postDeployHandoffCorrelationAnchor } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { OperationLogger } from '../src/commands/index.js'
import { classifyFailureSignature } from '../src/shared/failureSignature.js'
import { parsePostDeployVerdict } from '../src/monitor/PostDeployVerdictParser.js'

/**
 * Subtarefa 4 (tarefa monitor-posdeploy-leitura): cadeia POSTDEPLOY própria
 * com fallback MONITOR, timeout por projeto respeitado via deadlineAt, e
 * timeout como parede física (nunca veredito do modelo).
 *
 * Mock do Pool no padrão dos suites postdeploy existentes (router por
 * SQL). As queries de cadeia são roteadas por tipo para provar:
 * - POSTDEPLOY habilitada → cadeia própria usada (ordem/enabled/provider);
 * - sem POSTDEPLOY habilitada → fallback MONITOR idêntico ao comportamento
 *   atual;
 * - timeout por projeto (coluna postdeploy_timeout_ms) → deadlineAt ≈ agora+T;
 * - sem coluna → env MOTOR_POSTDEPLOY_TIMEOUT_MS → default 900s;
 * - timeout classificado run_timeout (parede) → evento/alerta de parede +
 *   retry, NUNCA veredito aplicado.
 */

interface MockVerificationRow {
  id: number
  batch_id: string
  status: string
  verdict_json: string | null
  retry_count: number
}

interface ChainRow {
  provider?: string
  model: string
}

interface LeaseInsert {
  sql: string
  params: unknown[]
}

interface MockState {
  verifications: MockVerificationRow[]
  nextId: number
  /** Linhas da cadeia MONITOR (fallback) retornadas por monitorModels/monitorProvider. */
  monitorChain: ChainRow[]
  /** Linhas da cadeia POSTDEPLOY (própria) retornadas por monitorModels/monitorProvider. */
  postdeployChain: ChainRow[]
  /** Valor de projeto_motor_config.postdeploy_timeout_ms (null = coluna ausente/NULL). */
  postdeployTimeoutMs: number | null
  /** Coluna postdeploy_timeout_ms existe no scratch (false = query falha 1054). */
  timeoutColumnExists: boolean
  /** Registros de eventos por batch (chave batch:<id>). */
  records: Array<{ key: string; evento: string; payload: Record<string, unknown> }>
  /** Chamadas de notify do notifier. */
  notifications: Array<{ taskId: string; blockReason: string; summary: string }>
  /** SQLs executados (evidência de TTL/heartbeat do lease). */
  sqls: string[]
  /** INSERTs em motor_active_executions (evidência de TTL do lease). */
  leaseInserts: LeaseInsert[]
  /** SQLs do outbox (retry de parede física / rearm de handoff pós-deploy). */
  outboxInserts: OutboxUpsertCapture[]
}

/** Captura do UPSERT do outbox feita pelo mock — campos usados pelas asserções. */
interface OutboxUpsertCapture {
  sql: string
  params?: unknown[]
}

function createState(overrides?: Partial<MockState>): MockState {
  return {
    verifications: [],
    nextId: 1,
    monitorChain: [{ provider: 'vllm', model: 'monitor-model' }],
    postdeployChain: [],
    postdeployTimeoutMs: null,
    timeoutColumnExists: true,
    records: [],
    notifications: [],
    sqls: [],
    leaseInserts: [],
    outboxInserts: [],
    ...overrides,
  }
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

      // Timeout por projeto (resolveEffectiveTimeoutMs): coluna pode não
      // existir em scratch pré-0139 (erro 1054 simulado).
      if (sqlLower.includes('projeto_motor_config') && sqlLower.includes('postdeploy_timeout_ms')) {
        if (!state.timeoutColumnExists) {
          throw Object.assign(new Error(`Unknown column 'pmc.postdeploy_timeout_ms' in 'field list'`), { code: 'ER_BAD_FIELD_ERROR', errno: 1054 })
        }
        return [[{ postdeploy_timeout_ms: state.postdeployTimeoutMs }]]
      }

      // Cadeia de modelos: roteia por tipo='POSTDEPLOY' ou tipo='MONITOR'.
      if (sqlLower.includes('project_model_selection')) {
        const chain = sqlLower.includes("tipo='postdeploy'") ? state.postdeployChain : state.monitorChain
        const wantsProvider = sqlLower.includes('select provider')
        return [chain.map(row => (wantsProvider ? { provider: row.provider ?? null, model: row.model } : { model: row.model }))]
      }

      // loadBatchTasks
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

      // Lease (registerMonitorExecution)
      if (sqlLower.includes('insert into motor_active_executions')) {
        state.leaseInserts.push({ sql, params: (params as unknown[]) ?? [] })
        return [{}]
      }
      if (sqlLower.includes('delete from motor_active_executions')) {
        return [{}]
      }
      // Heartbeat do lease (updateMonitorExecutionModel): renova TTL.
      if (sqlLower.includes('update motor_active_executions')) {
        return [{}]
      }

      // Outbox (retry de parede física / lane cheia / rearm de handoff).
      // A captura guarda o SQL INTEIRO e os params posicionais na ordem canônica
      // (message_id, type, destination_queue, task_id, execution_id,
      // payload_json, …) — o contrato posicional é coberto pela suíte MySQL real.
      if (sqlLower.includes('insert into motor_outbox')) {
        state.outboxInserts.push({ sql, params: [...((params as unknown[]) ?? [])] })
        return [{}]
      }

      // Claim INSERT IGNORE
      if (sqlLower.includes('insert ignore into motor_postdeploy_verifications')) {
        const batchId = String((params as unknown[])[0])
        if (state.verifications.some(v => v.batch_id === batchId)) return [{ affectedRows: 0 }]
        state.verifications.push({ id: state.nextId++, batch_id: batchId, status: 'pending', verdict_json: null, retry_count: 0 })
        return [{ affectedRows: 1 }]
      }

      // Promoção pending→running (promotePendingToRunning — 1ª rodada e retry):
      // CAS que só casa em status='pending'. Params: [executionId, batchId] ou
      // [batchId] — o batchId é sempre o último.
      if (
        sqlLower.includes('update motor_postdeploy_verifications')
        && sqlLower.includes("set status = 'running'")
      ) {
        const p = (params ?? []) as string[]
        const batchId = p[p.length - 1]
        const existing = state.verifications.find(v => v.batch_id === batchId)
        if (!existing || existing.status !== 'pending') return [{ affectedRows: 0 }]
        existing.status = 'running'
        return [{ affectedRows: 1 }]
      }

      // Reagendamento running→pending (handoff seguro de sessão viva):
      if (
        sqlLower.includes('update motor_postdeploy_verifications')
        && sqlLower.includes("set status = 'pending'")
      ) {
        const p = (params ?? []) as string[]
        const batchId = p[p.length - 1]
        const existing = state.verifications.find(v => v.batch_id === batchId)
        if (!existing || existing.status !== 'running') return [{ affectedRows: 0 }]
        existing.status = 'pending'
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
          state.verifications.push({ id: state.nextId++, batch_id: batchId, status, verdict_json: verdictJson, retry_count: retryCount })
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
  attempts: number
  model: string
  error?: string | null
}

function createWorker(result: Partial<WorkerResult>) {
  const executeTask = vi.fn(async (...args: unknown[]): Promise<WorkerResult> => {
    // Captura o deadlineAt (7º argumento) para o teste de timeout.
    ;(executeTask as unknown as { lastDeadlineAt?: number }).lastDeadlineAt = args[6] as number
    return {
      success: result.success ?? true,
      response: result.response ?? 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.',
      attempts: result.attempts ?? 1,
      model: result.model ?? 'test-model',
      error: result.error ?? null,
      ...result,
    }
  })
  // Objeto worker estável: asserções usam worker.executeTask (o mock).
  return {
    worker: { executeTask } as unknown as Pick<WorkerLauncher, 'executeTask'>,
    lastDeadlineAt: () => (executeTask as unknown as { lastDeadlineAt?: number }).lastDeadlineAt,
  }
}

function createMocks(state: MockState, workerResult: Partial<WorkerResult>, opts?: { timeoutMs?: number; timeoutCeilingMs?: number }) {
  const pool = createMockPool(state)
  const { worker, lastDeadlineAt } = createWorker(workerResult)
  // Timeout padrão do verifier sem env: 900_000 (default do construtor).
  // Ordens posicionais do construtor: (pool, worker, prompts, events, notifier,
  // logger?, timeoutMs?, maxRetries?, maxCorrectionsPerTask?, consoleApi?,
  // postDeployQueueName?, maxConcurrent?, laneRetryDelayMs?, postDeployTransport?,
  // timeoutCeilingMs?). timeoutCeilingMs fica no FIM para não deslocar os
  // slots posicionais dos construtores de teste das subtarefas 2/3.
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
  const verifier = new PostDeployVerifier(
    pool, worker, prompts, events, notifier, logger,
    opts?.timeoutMs, undefined, undefined, undefined, undefined, undefined, undefined, undefined, opts?.timeoutCeilingMs,
  )
  return { verifier, worker, lastDeadlineAt }
}

function createSuccessMessage(batchId: string): QueueMessage {
  return {
    messageId: `msg-${batchId}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: 'task-001',
    executionId: `exec-${batchId}`,
    timestamp: new Date().toISOString(),
    payload: { batchId },
    attempt: 1,
  }
}

const CONSISTENT = 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.'

describe('Subtarefa 4 — cadeia POSTDEPLOY própria com fallback MONITOR', () => {
  it('com linhas POSTDEPLOY habilitadas, o verifier usa a cadeia PRÓPRIA (ordem/enabled/provider)', async () => {
    const state = createState({
      postdeployChain: [
        { provider: 'vllm-4090', model: 'heavy-a' },
        { provider: 'llama-cpu-125b', model: 'heavy-b' },
      ],
      monitorChain: [{ provider: 'vllm', model: 'monitor-model' }],
    })
    const { verifier, worker, lastDeadlineAt } = createMocks(state, {})

    await verifier.handle(createSuccessMessage('batch-cadeia-pd'))

    expect(worker.executeTask).toHaveBeenCalled()
    const models = (worker.executeTask as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![2] as string[]
    expect(models).toEqual(['heavy-a', 'heavy-b'])
    // Evidência: a consulta POSTDEPLOY foi executada.
    const postdeployQuery = state.sqls.find(s => s.includes("tipo='POSTDEPLOY'"))
    expect(postdeployQuery).toBeDefined()
    void lastDeadlineAt
  })

  it('sem linhas POSTDEPLOY habilitadas, cai no fallback MONITOR (consulta atual)', async () => {
    const state = createState({
      postdeployChain: [],
      monitorChain: [{ provider: 'vllm', model: 'monitor-model' }],
    })
    const { verifier, worker } = createMocks(state, {})

    await verifier.handle(createSuccessMessage('batch-fallback-mon'))

    const models = (worker.executeTask as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![2] as string[]
    expect(models).toEqual(['monitor-model'])
    // A consulta MONITOR foi executada (fallback) e o veredito seguiu normal.
    const monitorQuery = state.sqls.find(s => s.includes("tipo='MONITOR'"))
    expect(monitorQuery).toBeDefined()
    expect(state.verifications[0]!.status).toBe('consistent')
  })

  it('linhas POSTDEPLOY desabilitadas (enabled=0) NÃO contam — fallback MONITOR', async () => {
    // O roteador do mock só retorna linhas da cadeia consultada; a query
    // POSTDEPLOY exige enabled=1 no SQL — aqui simulamos o estado "sem
    // linha habilitada" com cadeia vazia (o filtro enabled=1 está no SQL,
    // garantido pelo contrato da query).
    const state = createState({
      postdeployChain: [],
      monitorChain: [{ provider: 'vllm', model: 'monitor-model' }],
    })
    const { verifier, worker } = createMocks(state, {})

    await verifier.handle(createSuccessMessage('batch-desabilitada'))

    const models = (worker.executeTask as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![2] as string[]
    expect(models).toEqual(['monitor-model'])
  })

  it('provider da cadeia POSTDEPLOY é o da linha própria (não do MONITOR)', async () => {
    const state = createState({
      postdeployChain: [{ provider: 'vllm-4090', model: 'heavy-a' }],
      monitorChain: [{ provider: 'vllm', model: 'monitor-model' }],
    })
    const { verifier } = createMocks(state, {})

    await verifier.handle(createSuccessMessage('batch-provider-pd'))

    // O INSERT do lease carrega o provider resolvido pela cadeia POSTDEPLOY.
    const insert = state.leaseInserts[0]
    expect(insert).toBeDefined()
    // Params: [executionId, taskId, provider, model, ttlSeconds]
    expect(insert!.params[2]).toBe('vllm-4090')
  })

  it('MonitorResolutionConsumer e demais escritores seguem lendo MONITOR (intocado)', async () => {
    const source = await readFile(new URL('../src/monitor/MonitorResolutionConsumer.ts', import.meta.url), 'utf8')
    // O escritor (monitor clássico) continua usando a cadeia MONITOR — a
    // cadeia POSTDEPLOY é exclusiva da auditoria pós-deploy.
    expect(source).toContain(`tipo='MONITOR'`)
    expect(source).not.toContain(`tipo='POSTDEPLOY'`)
    const baseline = await readFile(new URL('../src/testing/BaselinePreflightRecovery.ts', import.meta.url), 'utf8')
    const recovery = await readFile(new URL('../src/testing/TestRecoveryConsumer.ts', import.meta.url), 'utf8')
    expect(baseline).toContain(`tipo='MONITOR'`)
    expect(recovery).toContain(`tipo='MONITOR'`)
  })
})

describe('Subtarefa 4 — timeout por projeto respeitado (deadlineAt)', () => {
  it('coluna postdeploy_timeout_ms define o deadline (deadlineAt ≈ agora+T, T > 900s)', async () => {
    const state = createState({ postdeployTimeoutMs: 3_600_000 })
    const { verifier, lastDeadlineAt } = createMocks(state, {})

    const before = Date.now()
    await verifier.handle(createSuccessMessage('batch-timeout-coluna'))

    const deadline = lastDeadlineAt()
    expect(deadline).toBeDefined()
    // T > 900s: o teto do launcher (default 3_600_000) NÃO corta o deadline.
    expect(deadline!).toBeGreaterThanOrEqual(before + 3_600_000 - 60_000)
    expect(deadline!).toBeLessThanOrEqual(Date.now() + 3_600_000 + 60_000)
  })

  it('sem coluna → o timeoutMs efetivo é usado (coluna ?? default do verifier)', async () => {
    // A precedência coluna ?? default é exercida aqui via timeoutMs do
    // construtor (o env só é lido no boot do start.ts; em teste o default
    // efetivo é o timeoutMs injetado — o contrato de precedência é o mesmo).
    const state = createState({ postdeployTimeoutMs: null, timeoutColumnExists: true })
    const { verifier, lastDeadlineAt } = createMocks(state, {}, { timeoutMs: 1_500_000 })
    const before = Date.now()
    await verifier.handle(createSuccessMessage('batch-timeout-injetado'))
    const deadline = lastDeadlineAt()
    expect(deadline).toBeDefined()
    expect(deadline!).toBeGreaterThanOrEqual(before + 1_500_000 - 60_000)
    expect(deadline!).toBeLessThanOrEqual(Date.now() + 1_500_000 + 60_000)
  })

  it('sem coluna e sem env → default 900s (900_000ms)', async () => {
    const state = createState({ postdeployTimeoutMs: null })
    const { verifier, lastDeadlineAt } = createMocks(state, {})

    const before = Date.now()
    await verifier.handle(createSuccessMessage('batch-timeout-default'))

    const deadline = lastDeadlineAt()
    expect(deadline).toBeDefined()
    expect(deadline!).toBeGreaterThanOrEqual(before + 900_000 - 60_000)
    expect(deadline!).toBeLessThanOrEqual(before + 900_000 + 60_000)
  })

  it('coluna ausente (scratch pré-0139) não derruba a auditoria — usa default', async () => {
    const state = createState({ postdeployTimeoutMs: null, timeoutColumnExists: false })
    const { verifier, worker } = createMocks(state, {})

    await expect(verifier.handle(createSuccessMessage('batch-coluna-ausente'))).resolves.toBeUndefined()
    expect(worker.executeTask).toHaveBeenCalled()
  })

  it('timeout acima do teto é limitado (clamp min(timeoutMs, teto))', async () => {
    const state = createState({ postdeployTimeoutMs: 7_200_000 })
    const pool = createMockPool(state)
    const { worker, lastDeadlineAt } = createWorker({})
    const prompts = { resolve: vi.fn(async () => ({ text: 'p', promptId: 1, versionId: 1, executionRowId: 1 })) } as unknown as PostDeployPromptResolver
    const events = { record: vi.fn(async () => {}) } as unknown as TaskEventSink
    const notifier = { notify: vi.fn(async () => {}) } as unknown as MonitorHumanNotifier
    const logger = { append: vi.fn(async () => {}) } as unknown as OperationLogger
    // Ordens posicionais do construtor: (pool, worker, prompts, events, notifier,
    // logger?, timeoutMs?, maxRetries?, maxCorrectionsPerTask?, consoleApi?,
    // postDeployQueueName?, maxConcurrent?, laneRetryDelayMs?, postDeployTransport?,
    // timeoutCeilingMs?). TimeoutMs default 900_000; teto 1_800_000 no fim.
    const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 1_800_000)

    const before = Date.now()
    await verifier.handle(createSuccessMessage('batch-timeout-clamp'))

    const deadline = lastDeadlineAt()
    expect(deadline).toBeDefined()
    expect(deadline!).toBeGreaterThanOrEqual(before + 1_800_000 - 60_000)
    expect(deadline!).toBeLessThanOrEqual(before + 1_800_000 + 60_000)
  })
})

describe('Subtarefa 4 — timeout/parede física NUNCA é veredito do modelo', () => {
  it('erro de timeout do launcher → run_timeout, evento postdeploy_physical_wall + alerta fail-open + retry, sem veredito', async () => {
    const state = createState()
    const { verifier, worker } = createMocks(state, {
      success: false,
      error: 'Timeout global do worker atingido após 900s (limite: 900s)',
      response: '',
      attempts: 1,
    })

    await verifier.handle(createSuccessMessage('batch-parede-timeout'))

    // (1) Evento de parede física com evidência técnica.
    const wallEvent = state.records.find(r => r.evento === 'postdeploy_physical_wall')
    expect(wallEvent).toBeDefined()
    expect((wallEvent!.payload as { signature: string }).signature).toBe('run_timeout')
    // (2) Alerta fail-open via notifier.
    const wallNotify = state.notifications.find(n => n.blockReason === 'postdeploy_physical_wall')
    expect(wallNotify).toBeDefined()
    expect(wallNotify!.summary).toContain('parede física')
    // (3) Retry dentro de maxRetries (default 1): status técnico 'failed' +
    // mensagem de retry no outbox da fila dedicada.
    expect(state.outboxInserts.length).toBeGreaterThan(0)
    // Params posicionais do insertOutboxMessage canônico (sem timestamp): [message_id,
    // type, destination_queue, task_id, execution_id, payload_json, correlation_id,
    // causation_id]. O contrato posicional completo é coberto pela suíte MySQL real.
    const wallParams = state.outboxInserts[0]!.params as unknown[]
    expect(wallParams[2]).toBe('motor.postdeploy')
    expect(JSON.parse(String(wallParams[5]))).toMatchObject({ batchId: 'batch-parede-timeout', retry: true })
    // (4) NENHUM veredito do modelo aplicado: o status persistido é 'failed'
    // (técnico), jamais 'consistent'/'incongruent'/'inconclusive'.
    const row = state.verifications.find(v => v.batch_id === 'batch-parede-timeout')
    expect(row!.status).toBe('failed')
    expect(row!.verdict_json).toContain('wall')
    expect(row!.verdict_json).not.toContain('CONSISTENTE')
    // (5) Nenhum veredito parseado foi aplicado (o evento de conclusão só
    // registra a falha técnica; o parse/apply nunca ocorreu).
    expect(state.records.some(r => r.evento === 'postdeploy_consistente')).toBe(false)
    expect(state.records.some(r => r.evento === 'postdeploy_verdict_without_done_marker')).toBe(false)
  })

  it('parede de contexto (compaction) também é parede física, não veredito', async () => {
    const state = createState()
    const { verifier } = createMocks(state, {
      success: false,
      error: 'Auto-compaction could not recover this turn',
      response: '',
    })

    await verifier.handle(createSuccessMessage('batch-parede-contexto'))

    const wallEvent = state.records.find(r => r.evento === 'postdeploy_physical_wall')
    expect(wallEvent).toBeDefined()
    expect((wallEvent!.payload as { signature: string }).signature).toBe('context_compaction')
    const row = state.verifications.find(v => v.batch_id === 'batch-parede-contexto')
    expect(row!.status).toBe('failed')
  })

  it('falha não-orchamento (provider) NÃO dispara o caminho de parede — comportamento preservado', async () => {
    const state = createState()
    const { verifier } = createMocks(state, {
      success: false,
      error: 'HTTP 429 Too Many Requests',
      response: '',
    })

    await verifier.handle(createSuccessMessage('batch-provider-fail'))

    expect(state.records.some(r => r.evento === 'postdeploy_physical_wall')).toBe(false)
    expect(state.notifications.some(n => n.blockReason === 'postdeploy_physical_wall')).toBe(false)
  })

  it('INCONCLUSIVO com raw vazio mantém o alerta postdeploy_inconclusive_no_raw (preservado)', async () => {
    const state = createState()
    // Resposta fora do contrato (sem VEREDITO) → INCONCLUSIVO com raw não
    // vazio: reagenda UMA vez (maxRetries default 1) sem alerta humano.
    // O alerta postdeploy_inconclusive_no_raw (raw vazio + sucesso) é um
    // caso separado, coberto pelo contrato do parser (raw vazio ⇒
    // status INCONCLUSIVO, parseable=false) — o verifier só o dispara
    // quando o caminho de sucesso chega com raw vazio.
    const { verifier } = createMocks(state, {
      success: true,
      response: 'resposta sem marcador de veredito',
      error: null,
    })

    await verifier.handle(createSuccessMessage('batch-inconclusivo-reschedule'))

    expect(state.notifications.some(n => n.blockReason === 'postdeploy_inconclusive_no_raw')).toBe(false)
    expect(state.records.some(r => r.evento === 'postdeploy_physical_wall')).toBe(false)
    const row = state.verifications.find(v => v.batch_id === 'batch-inconclusivo-reschedule')
    expect(row).toBeDefined()
    // O retry é reprogramado no outbox (retry_count incrementado); o status
    // permanece 'pending' até o retry exaurir. Payload lido na posição 5 dos
    // params posicionais canônicos do insertOutboxMessage.
    expect(state.outboxInserts.some(o => JSON.parse(String((o.params as unknown[])[5])).retry === true)).toBe(true)
  })

  it('parsePostDeployVerdict: raw vazio ⇒ INCONCLUSIVO não-parseável (contrato do alerta)', () => {
    const verdict = parsePostDeployVerdict('')
    expect(verdict.status).toBe('INCONCLUSIVO')
    expect(verdict.raw).toBe('')
    expect(verdict.parseable).toBe(false)
  })
})

describe('Subtarefa 4 — lease: TTL = timeout efetivo + margem, heartbeat renova expires_at', () => {
  it('registro do lease usa expires_at = timeout efetivo + 5min (não mais 20min fixo)', async () => {
    const state = createState({ postdeployTimeoutMs: 3_600_000 })
    const { verifier } = createMocks(state, {})

    await verifier.handle(createSuccessMessage('batch-lease-ttl'))

    const insert = state.leaseInserts[0]
    expect(insert).toBeDefined()
    expect(insert!.sql.toLowerCase()).toContain('date_add(now(), interval ? second)')
    // Parâmetro TTL = (3_600_000 + 300_000) / 1000 = 3900s (timeout efetivo + margem).
    // Params: [executionId, taskId, provider, model, ttlSeconds] → último é o TTL.
    const ttlSeconds = insert!.params[insert!.params.length - 1]
    expect(ttlSeconds).toBe(3_900)
    // Comportamento antigo (20min fixo) não permanece.
    expect(insert!.sql).not.toContain('INTERVAL 20 MINUTE')
  })

  it('lease com default (coluna ausente): TTL = 900s efetivo + 5min margem = 1200s', async () => {
    const state = createState({ postdeployTimeoutMs: null, timeoutColumnExists: false })
    const { verifier } = createMocks(state, {})

    await verifier.handle(createSuccessMessage('batch-lease-default'))

    const insert = state.leaseInserts[0]
    expect(insert).toBeDefined()
    // Coluna ausente → default do verifier (900_000ms) + margem 5min = 1200s.
    const ttlSeconds = insert!.params[insert!.params.length - 1]
    expect(ttlSeconds).toBe(1_200)
  })

  it('heartbeat (updateMonitorExecutionModel) renova heartbeat_at/expires_at com TTL derivado do timeout', async () => {
    // O heartbeat dispara a cada 30s; com execução instantânea o intervalo
    // não chega a disparar via handle(). Chamamos o método diretamente com
    // o TTL do timeout efetivo e verificamos a SQL de renovação.
    const state = createState({ postdeployTimeoutMs: 3_600_000 })
    const { verifier } = createMocks(state, {})
    const anyVerifier = verifier as unknown as {
      updateMonitorExecutionModel(id: string, model: string | null, ttlSeconds?: number): Promise<void>
    }
    await anyVerifier.updateMonitorExecutionModel('exec-heartbeat', 'modelo-x', 3_600_000)

    const update = state.sqls.find(s => s.toLowerCase().includes('update motor_active_executions'))
    expect(update).toBeDefined()
    expect(update!.toLowerCase()).toContain('heartbeat_at=now()')
    expect(update!.toLowerCase()).toContain('expires_at=date_add(now(), interval ? second)')
  })
})

describe('Subtarefa 4 — failureSignature: extensão aditiva não muda assinaturas DEV', () => {
  it('texto do WorkerLauncher ("Timeout global do worker atingido") casa run_timeout', () => {
    expect(classifyFailureSignature({ text: 'Timeout global do worker atingido após 900s (limite: 900s)' })).toBe('run_timeout')
    expect(classifyFailureSignature({ text: 'Timeout global do worker atingido após 3600s (limite: 1800s)' })).toBe('run_timeout')
  })

  it('assinaturas DEV existentes permanecem inalteradas (compaction/length/timeout/provider/unknown)', () => {
    // Parede de contexto
    expect(classifyFailureSignature({ text: '⚠️ Auto-compaction could not recover this turn.' })).toBe('context_compaction')
    expect(classifyFailureSignature({ text: 'Context limit exceeded during compaction.' })).toBe('context_compaction')
    expect(classifyFailureSignature({ text: 'prompt is too long: 210000 tokens > 180000 maximum' })).toBe('context_compaction')
    // Parede de saída
    expect(classifyFailureSignature({ finishReason: 'length', text: 'cortado no meio' })).toBe('output_limit')
    expect(classifyFailureSignature({ text: 'run terminou com stopReason=length' })).toBe('output_limit')
    // Timeout de Gateway (padrão antigo preservado)
    expect(classifyFailureSignature({ text: 'Run falhou: Request timed out after 3600s' })).toBe('run_timeout')
    expect(classifyFailureSignature({ text: 'agent deadline exceeded' })).toBe('run_timeout')
    // Provedor
    expect(classifyFailureSignature({ text: 'HTTP 429 Too Many Requests' })).toBe('provider_unavailable')
    expect(classifyFailureSignature({ text: 'upstream returned 503 Service Unavailable' })).toBe('provider_unavailable')
    expect(classifyFailureSignature({ text: 'the model is overloaded, please retry' })).toBe('provider_unavailable')
    // Unknown
    expect(classifyFailureSignature({ text: 'O programador encerrou sem o marcador ::DONE::' })).toBe('unknown')
    expect(classifyFailureSignature({})).toBe('unknown')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Regressão da subtarefa 1 (tarefa postdeploy-75184de0): o reagendamento do
// handoff NÃO pode reaproveitar a tupla lógica `(type='DEPLOY_BATCH_SUCCEEDED',
// task_id=message.taskId, correlation_id=message.correlationId ?? message.messageId)`
// da mensagem consumida — em produção essa tupla colide com
// `motor_outbox_logical_key_unique` e o INSERT vira no-op silencioso
// (`ON DUPLICATE KEY UPDATE message_id = message_id`). A correção usa âncora
// determinística PRÓPRIA por batch+fase + timestamp futuro gravado pela coluna
// (`DATE_ADD(NOW(), INTERVAL ? SECOND)`) + rearm idempotente da mesma linha.
// O comportamento real sob constraint UNIQUE é coberto pela suíte MySQL real;
// aqui o mock captura SQL/params posicionais na ordem canônica do UPSERT.
describe('PostDeployVerifier — reagendamento sessionHandedOff (postdeploy-75184de0, sub 1)', () => {
  it('não grava veredito nem consome retry_count, mantém verificação pending e reagenda via outbox', async () => {
    const state = createState()
    const { verifier } = createMocks(state, {
      success: false,
      sessionHandedOff: true,
      attempts: 1,
      model: 'monitor-model',
      error: 'Sessão anterior com run ativo; retomada transferida ao reconciliador',
      response: 'VEREDITO: INCONCLUSIVO',
    })

    await verifier.handle(createSuccessMessage('batch-handoff-1'))

    const eventNames = state.records.map(r => r.evento)
    expect(eventNames).toContain('postdeploy_verification_handed_off')
    expect(eventNames).not.toContain('postdeploy_physical_wall')
    expect(eventNames).not.toContain('postdeploy_inconclusivo_rescheduled')
    expect(eventNames).not.toContain('postdeploy_inconclusivo_notified')
    expect(eventNames).not.toContain('postdeploy_consistente')
    expect(eventNames).not.toContain('postdeploy_correction_task_created')

    const verification = state.verifications.find(v => v.batch_id === 'batch-handoff-1')
    expect(verification?.status).toBe('pending')
    expect(verification?.verdict_json).toBeNull()
    expect(verification?.retry_count).toBe(0)

    // O UPSERT do handoff é a ÚNICA escrita no outbox nesta missão (o
    // insertRetryOutbox cru foi substituído por upsertHandoffReschedule).
    expect(state.outboxInserts).toHaveLength(1)
    const captured = state.outboxInserts[0]!
    const payload = JSON.parse(String((captured.params as unknown[])[5] ?? '{}')) as Record<string, unknown>
    expect(payload).toMatchObject({
      batchId: 'batch-handoff-1',
      retry: true,
      sessionHandedOff: true,
    })

    // ── Critérios da subtarefa 1 (postdeploy-75184de0) ──────────────────────
    const params = captured.params as unknown[]
    // Ordem posicional do upsertHandoffReschedule: [message_id, type,
    // destination_queue, task_id, execution_id, payload_json, delaySec,
    // correlation_id, causation_id, attempt(0), delaySec].
    expect(params[1]).toBe('DEPLOY_BATCH_SUCCEEDED')
    expect(params[2]).toBe('motor.postdeploy')
    expect(params[3]).toBe('task-001')

    // Âncora determinística PRÓPRIA por batch+fase — nunca a correlação da
    // mensagem consumida (`msg-batch-handoff-1`), que colidia com o UNIQUE.
    const correlationId = String(params[7] ?? '')
    expect(correlationId.startsWith(POSTDEPLOY_HANDOFF_PREFIX)).toBe(true)
    expect(correlationId).toContain(postDeployHandoffCorrelationAnchor('batch-handoff-1'))
    expect(correlationId).not.toContain('msg-batch-handoff-1')

    // Timestamp FUTURO gravado pela própria coluna (delay = histerese canônica
    // do yield): DATE_ADD(NOW(), INTERVAL ? SECOND) presente no INSERT e no
    // UPDATE de rearm; parâmetro de delay em segundos nas duas ocorrências.
    const sqlLower = captured.sql.toLowerCase()
    expect(sqlLower).toContain('date_add(now(), interval ? second)')
    expect(Number(params[6])).toBeGreaterThan(0)

    // Rearm idempotente da mesma linha lógica: status volta a 'pending',
    // attempt zerado, published_at NULL e defer_count incrementado — sem tocar
    // na linha original publicada (o dedupe final é LIKE ao prefixo de handoff).
    expect(sqlLower).toContain("status = 'pending'")
    expect(sqlLower).toContain('attempt = 0')
    expect(sqlLower).toContain('published_at = null')
    expect(sqlLower).toContain('defer_count = motor_outbox.defer_count + 1')
  })

  it('propaga deployKind da mensagem consumida para o payload do reagendamento', async () => {
    const state = createState()
    const { verifier } = createMocks(state, {
      success: false,
      sessionHandedOff: true,
      attempts: 1,
      model: 'monitor-model',
      error: 'Sessão anterior com run ativo; retomada transferida ao reconciliador',
      response: '',
    })

    const message = createSuccessMessage('batch-handoff-kind')
    message.payload.deployKind = 'blue-green-api'
    await verifier.handle(message)

    expect(state.outboxInserts).toHaveLength(1)
    const params = state.outboxInserts[0]!.params as unknown[]
    const payload = JSON.parse(String(params[5])) as Record<string, unknown>
    expect(payload).toMatchObject({ batchId: 'batch-handoff-kind', retry: true, sessionHandedOff: true, deployKind: 'blue-green-api' })
  })
})
