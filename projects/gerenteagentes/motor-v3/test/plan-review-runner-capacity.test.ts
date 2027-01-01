// @vitest-environment node
// ---------------------------------------------------------------------------
// plano-review-2-sessao-monitor / subtarefa 2481 — cenário 2 dos 5 do escopo:
// gate de capacidade (phase 'plan_review'). Cadeia toda saturada produz espera
// durável capacity_wait (facts com capacity_wait_phase='plan_review', reason
// 'plan_review_capacity_wait') sem consumir tentativa de subtarefa; ao liberar
// a cota (antes do teto), a revisão retoma level-triggered e roda. Com cota
// livre, a sessão roda sob lease phase='plan_review' (register + release —
// quem conta é quem executa).
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import {
  PlanReviewRunner,
  PLAN_REVIEW_CAPACITY_WAIT_REASON,
  PLAN_REVIEW_SKIPPED_SIGNATURE,
  type PlanReviewConsoleApi,
  type PlanReviewConsoleSession,
  type PlanReviewConsoleSessionStatus,
  type PlanReviewRunInput,
} from '../src/review/PlanReviewRunner.js'
import type { ResolvedPlanReviewPrompt } from '../src/review/PlanReviewPromptResolver.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function subtarefaPlano(seq: number): Record<string, unknown> {
  return {
    seq,
    titulo: `Subtarefa ${seq}`,
    scope: `Escopo da subtarefa ${seq}.`,
    acceptance_criteria: [`Critério verificável da ${seq}`],
    deliverables: [`Entrega ${seq}`],
    requirements_covered: ['REQ-F-001'],
    depends_on: [],
    completion_kind: 'code_change',
  }
}

const VALID_PLAN = JSON.stringify({ subtarefas: [subtarefaPlano(1)] })

const fastConfig = { pollIntervalMs: 1, timeoutMs: 5_000 }

interface DbOptions {
  chain: Array<{ model: string; provider?: string | null }>
  /** Limites por provider (linha em motor_provider_limits); ausente → sem linha (cota livre). */
  limits?: Record<string, Record<string, unknown>>
  /** Contagem de revisões vivas no momento da decisão (mutável — simula liberação). */
  reviewCount?: () => number
  /** Mapa external_id -> id numérico em `tarefas` (para resolução string→numérico). */
  taskIds?: Record<string, number>
}

function makeDb(options: DbOptions) {
  const calls: Array<{ sql: string; params: readonly unknown[] }> = []
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    calls.push({ sql, params })
    const normalized = sql.replace(/\s+/g, ' ').trim()
    if (normalized.includes('SELECT id FROM tarefas')) {
      const key = String(params[0] ?? '')
      const id = options.taskIds?.[key]
      return [id !== undefined ? [{ id }] : [], []]
    }
    if (normalized.includes('project_model_selection')) {
      return [options.chain.map(pair => ({ model: pair.model, provider: pair.provider ?? null })), []]
    }
    if (normalized.includes('FROM motor_provider_limits')) {
      const provider = String(params[0] ?? '')
      const row = options.limits?.[provider]
      return [row ? [row] : [], []]
    }
    if (normalized.includes('AS review_count') || normalized.includes('AS analysis_count')) {
      return [[{
        analysis_count: 0,
        development_count: 0,
        monitor_count: 0,
        review_count: options.reviewCount ? options.reviewCount() : 0,
      }], []]
    }
    if (normalized.includes('AS active_subtasks')) {
      return [[{ active_subtasks: 0, active_reviews: 0 }], []]
    }
    if (normalized.includes('motor_configuracoes')) return [[], []]
    if (normalized.toUpperCase().startsWith('UPDATE')) return [{ affectedRows: 1 }, []]
    return [{ affectedRows: 1, insertId: 1 }, []]
  })
  return { query, calls }
}

function capacityPort(db: { query: ReturnType<typeof vi.fn> }) {
  return {
    connection: vi.fn(async () => ({ query: db.query, release: vi.fn() }) as never),
  }
}

function makePrompt() {
  const prompt: ResolvedPlanReviewPrompt = {
    text: 'REVISTA o plano.',
    promptId: 10,
    versionId: 20,
    executionRowId: 30,
  }
  return { resolve: vi.fn(async (): Promise<ResolvedPlanReviewPrompt> => prompt) }
}

function makeConsole() {
  let n = 0
  const createSession = vi.fn(async (input: {
    key: string; agentId: string; model?: string; metadata: Record<string, unknown>
  }): Promise<PlanReviewConsoleSession> => ({
    sessionId: `sess-${++n}`, sessionKey: input.key, agentId: input.agentId,
  }))
  const consoleApi: PlanReviewConsoleApi = {
    createSession,
    sendMessage: vi.fn(async () => {}),
    getSessionStatus: vi.fn(async (): Promise<PlanReviewConsoleSessionStatus> =>
      ({ isComplete: true, lastResponse: VALID_PLAN })),
  }
  return { consoleApi, createSession }
}

const baseInput: PlanReviewRunInput = {
  projectSlug: 'gerenteagentes',
  agentId: 'agente-analista',
  taskId: 1391,
  executionId: 'exec-cap-1',
  markers: { tarefaTitulo: 'T', tarefaDescricao: 'D', planoAnalista: {}, contextoFuncionalidade: 'C' },
}

/** Limite de revisões 1 — saturado quando reviewCount >= 1 (phase plan_review conta no bucket review). */
const REVIEW_LIMIT_ONE = { limite_execucao_total: null, limite_analises: null, limite_desenvolvimento: null, limite_revisoes: 1 }

// ---------------------------------------------------------------------------
// (2a) saturação total até o teto → espera durável sem consumir tentativa
// ---------------------------------------------------------------------------

describe('cadeia saturada — espera durável plan_review sem consumir tentativa', () => {
  it('teto estourado: skipped capacity_wait + facts duráveis (phase plan_review), NENHUMA sessão criada', async () => {
    const db = makeDb({
      chain: [{ model: 'm1', provider: 'vllm' }, { model: 'm2', provider: 'alibaba' }],
      limits: { vllm: REVIEW_LIMIT_ONE, alibaba: REVIEW_LIMIT_ONE },
      reviewCount: () => 1,
    })
    const { consoleApi, createSession } = makeConsole()
    const signals: Array<{ code: string; payload: Record<string, unknown> }> = []
    const runner = new PlanReviewRunner({
      consoleApi,
      db: db as never,
      promptResolver: makePrompt(),
      capacityPort: capacityPort(db),
      config: {
        ...fastConfig,
        attemptsPerModel: 1,
        capacityWaitCeilingMs: 120,
        capacityRetryIntervalMs: 10,
        emitSignal: (code, payload) => signals.push({ code, payload }),
      },
    })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('skipped')
    if (outcome.status !== 'skipped') return
    expect(outcome.signature).toBe(PLAN_REVIEW_SKIPPED_SIGNATURE)
    expect(outcome.reason).toBe('capacity_wait')
    expect(outcome.error).toBe(PLAN_REVIEW_CAPACITY_WAIT_REASON)
    // fail-open nunca pendura a tarefa: devolve resultado, não exceção; e nenhuma
    // sessão foi despachada (cota não furada).
    expect(createSession).not.toHaveBeenCalled()

    // Evidência durável: task_runtime_facts com phase 'plan_review' e reason canônica.
    const waitSql = db.calls.filter(call =>
      call.sql.includes('task_runtime_facts') && call.sql.includes("capacity_wait_phase = 'plan_review'"))
    expect(waitSql.length).toBeGreaterThan(0)
    expect(waitSql[0]?.params).toContain(PLAN_REVIEW_CAPACITY_WAIT_REASON)
    expect(waitSql[0]?.params).toContain('provider')
    expect(waitSql[0]?.params).toContain(1391)

    // No ramo exhausted, a espera durável é limpa para não ficar órfã quando o
    // TaskCoordinator materializar o plano do analista em seguida.
    const waitClear = db.calls.filter(call =>
      call.sql.includes('task_runtime_facts') && call.sql.includes('capacity_wait_phase = NULL'))
    expect(waitClear.length).toBeGreaterThan(0)
    expect(waitClear[0]?.params).toContain(1391)
    expect(waitClear[0]?.params).toContain(PLAN_REVIEW_CAPACITY_WAIT_REASON)

    // Sinalização plan_review_skipped com reason capacity_wait.
    expect(signals.some(s => s.code === PLAN_REVIEW_SKIPPED_SIGNATURE && s.payload.reason === 'capacity_wait')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// (2b) liberação da cota antes do teto → retomada level-triggered e revisão roda
// ---------------------------------------------------------------------------

describe('liberação da cota — a revisão retoma e roda', () => {
  it('saturado nas primeiras rodadas, livre antes do teto → revised sem estourar o teto', async () => {
    let counts = 1
    const db = makeDb({
      chain: [{ model: 'm1', provider: 'vllm' }],
      limits: { vllm: REVIEW_LIMIT_ONE },
      reviewCount: () => counts,
    })
    // Libera a cota na 3ª avaliação da cadeia (level-triggered).
    let decisions = 0
    const originalQuery = db.query
    const releaseAfter = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.replace(/\s+/g, ' ').includes('AS review_count')) {
        decisions += 1
        if (decisions >= 3) counts = 0
      }
      return originalQuery(sql, params)
    })
    const port = { connection: vi.fn(async () => ({ query: releaseAfter, release: vi.fn() }) as never) }
    const { consoleApi, createSession } = makeConsole()
    const runner = new PlanReviewRunner({
      consoleApi,
      db: { query: originalQuery } as never,
      promptResolver: makePrompt(),
      capacityPort: port,
      config: { ...fastConfig, attemptsPerModel: 1, capacityWaitCeilingMs: 5_000, capacityRetryIntervalMs: 10 },
    })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('revised')
    expect(createSession).toHaveBeenCalledTimes(1)
  })

  it('cota livre → sessão roda sob lease phase=plan_review (register + release; quem conta executa)', async () => {
    const db = makeDb({
      chain: [{ model: 'm1', provider: 'vllm' }],
      limits: { vllm: { ...REVIEW_LIMIT_ONE } },
      reviewCount: () => 0,
    })
    const { consoleApi, createSession } = makeConsole()
    const runner = new PlanReviewRunner({
      consoleApi,
      db: db as never,
      promptResolver: makePrompt(),
      capacityPort: capacityPort(db),
      config: { ...fastConfig, attemptsPerModel: 1, capacityWaitCeilingMs: 1_000, capacityRetryIntervalMs: 10 },
    })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('revised')
    expect(createSession).toHaveBeenCalledTimes(1)
    // Lease plan_review registrado e liberado na fase própria (nunca 'review'/'monitor').
    const leaseInsert = db.calls.find(call =>
      call.sql.includes('INSERT INTO motor_active_executions') && call.sql.includes("'plan_review'"))
    const leaseRelease = db.calls.find(call =>
      call.sql.includes('DELETE FROM motor_active_executions') && call.sql.includes("'plan_review'"))
    expect(leaseInsert).toBeDefined()
    expect(leaseRelease).toBeDefined()
    // Sucesso limpa espera durável da fase (guarda pelo reason_code).
    const waitClear = db.calls.find(call =>
      call.sql.includes('task_runtime_facts') && call.sql.includes('capacity_wait_phase = NULL'))
    expect(waitClear?.params).toContain(PLAN_REVIEW_CAPACITY_WAIT_REASON)
  })
})

// ---------------------------------------------------------------------------
// (2c) external_id não-numérico — resolução string→id numérico (pós-deploy)
// ---------------------------------------------------------------------------

describe('external_id não-numérico — resolução tarefa_id para lease e capacity_wait', () => {
  it('resolve external_id string → grava lease phase=plan_review + persiste/limpa wait com id numérico sem erro de NaN', async () => {
    let callsCount = 0
    const db = makeDb({
      chain: [{ model: 'm1', provider: 'vllm' }],
      limits: { vllm: { ...REVIEW_LIMIT_ONE } },
      reviewCount: () => (++callsCount === 1 ? 1 : 0),
      taskIds: { 'task-p19-1448': 1448 },
    })
    const { consoleApi, createSession } = makeConsole()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const runner = new PlanReviewRunner({
        consoleApi,
        db: db as never,
        promptResolver: makePrompt(),
        capacityPort: capacityPort(db),
        config: { ...fastConfig, attemptsPerModel: 1, capacityWaitCeilingMs: 5_000, capacityRetryIntervalMs: 10 },
      })

      const outcome = await runner.run({ ...baseInput, taskId: 'task-p19-1448' })

      expect(outcome.status).toBe('revised')
      expect(createSession).toHaveBeenCalledTimes(1)

      const leaseInsert = db.calls.find(call =>
        call.sql.includes('INSERT INTO motor_active_executions') && call.sql.includes("'plan_review'"))
      expect(leaseInsert).toBeDefined()
      expect(leaseInsert?.params[1]).toBe(1448)

      const waitPersist = db.calls.find(call =>
        call.sql.includes('task_runtime_facts') && call.sql.includes("capacity_wait_phase = 'plan_review'"))
      expect(waitPersist).toBeDefined()
      expect(waitPersist?.params).toContain(1448)

      const waitClear = db.calls.find(call =>
        call.sql.includes('task_runtime_facts') && call.sql.includes('capacity_wait_phase = NULL'))
      expect(waitClear).toBeDefined()
      expect(waitClear?.params).toContain(1448)

      const leaseFailedWarn = warnSpy.mock.calls.some(args =>
        String(args[0] ?? '').includes('plan_review_lease_register_failed'))
      expect(leaseFailedWarn).toBe(false)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('ramo exhausted com external_id não-numérico limpa espera durável (sem capacity_wait órfão)', async () => {
    const db = makeDb({
      chain: [{ model: 'm1', provider: 'vllm' }],
      limits: { vllm: { ...REVIEW_LIMIT_ONE } },
      reviewCount: () => 1,
      taskIds: { 'task-p19-1448': 1448 },
    })
    const { consoleApi, createSession } = makeConsole()
    const runner = new PlanReviewRunner({
      consoleApi,
      db: db as never,
      promptResolver: makePrompt(),
      capacityPort: capacityPort(db),
      config: { ...fastConfig, attemptsPerModel: 1, capacityWaitCeilingMs: 40, capacityRetryIntervalMs: 10 },
    })

    const outcome = await runner.run({ ...baseInput, taskId: 'task-p19-1448' })

    expect(outcome.status).toBe('skipped')
    if (outcome.status === 'skipped') expect(outcome.reason).toBe('capacity_wait')
    expect(createSession).not.toHaveBeenCalled()

    const lastWaitOp = [...db.calls]
      .reverse()
      .find(call => call.sql.includes('task_runtime_facts'))
    expect(lastWaitOp?.sql).toContain('capacity_wait_phase = NULL')
    expect(lastWaitOp?.params).toContain(1448)
  })
})
