// @vitest-environment node
// ---------------------------------------------------------------------------
// task-p2-1234/1982 — a sessão revisora conta contra o limite do projeto
// (`motor.max_workers_per_project`) quando as flags de revisão estão ligadas
// (spec specs/politica-capacidade-provider.md + regra de ouro 2026-12-07:
// quem conta a cota tem que ser quem executa —gate em TODO caminho que abre
// sessão).
//
// Critérios de aceite cobertos:
//  (a) revisão habilitada + projeto sem vaga → FAIL-OPEN 'review_capacity_wait'
//      (nenhuma sessão, nenhum lease, espera level-triggered até o teto);
//  (b) revisão habilitada + vaga → roda, e a contagem do projeto é avaliada
//      ANTES do dispatch (mesma primitiva: leases phase='review' vivos);
//  (c) vaga liberada antes do teto → roda;
//  (d) revisão desabilitada (sem capacityPort = flag off no wiring) →
//      comportamento idêntico ao atual: nenhuma reserva, NENHUMA contagem
//      extra de projeto;
//  (e) a própria subtarefa em revisão não consome vaga extra (exclusão na SQL
//      — a sessão revisora herda a vaga da própria entrega), mas a revisão de
//      outra subtarefa conta;
//  (f) falha de infraestrutura na contagem → fail-open D2 (a revisão segue;
//      o gate de provider continua valendo).
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import {
  SubtaskReviewRunner,
  REVIEW_CAPACITY_WAIT_REASON,
  type ReviewConsoleApi,
  type ReviewConsoleSession,
  type ReviewConsoleSessionStatus,
} from '../src/review/SubtaskReviewRunner.js'

// ---------------------------------------------------------------------------
// Fixtures (mesmo harness das subtarefas 1–3)
// ---------------------------------------------------------------------------

const VALID_RESPONSE = [
  'VEREDITO: aprovado',
  'CONFIANÇA: 92',
  'RESUMO: Diff pequeno e legível.',
].join('\n')

const fastConfig = { pollIntervalMs: 1, timeoutMs: 5_000 }
const gateConfig = { capacityWaitCeilingMs: 60, capacityRetryIntervalMs: 10 }

interface Call { sql: string; params: readonly unknown[] }

interface DbOptions {
  chain?: Array<{ model: string; provider?: string | null }>
  limits?: Array<Record<string, unknown>>
  /** Teto de workers por projeto (`null` = chave ausente → default 1). */
  projectLimit?: number | null
  /** Reservas ativas devolvidas pela contagem; sequência = reavaliações. */
  active?: Array<{ subtasks: number; reviews: number }> | { subtasks: number; reviews: number }
  /** Simula erro de infraestrutura na contagem de projeto. */
  failProjectQuery?: boolean
}

function makeDb(options: DbOptions = {}) {
  const calls: Call[] = []
  const activeSeq = options.active
    ? (Array.isArray(options.active) ? options.active : [options.active])
    : [{ subtasks: 0, reviews: 0 }]
  let activeIdx = 0
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    calls.push({ sql, params })
    const normalized = sql.replace(/\s+/g, ' ').trim()
    if (normalized.includes('max_workers_per_project')) {
      if (options.failProjectQuery) throw new Error('MySQL indisponível')
      return [options.projectLimit === null || options.projectLimit === undefined
        ? []
        : [{ limite: options.projectLimit }], []]
    }
    if (normalized.includes('AS active_subtasks')) {
      if (options.failProjectQuery) throw new Error('MySQL indisponível')
      const slot = activeSeq[Math.min(activeIdx, activeSeq.length - 1)]
      activeIdx += 1
      return [[{ active_subtasks: slot.subtasks, active_reviews: slot.reviews }], []]
    }
    if (normalized.includes('project_model_selection')) {
      return [(options.chain ?? []).map(pair => ({ model: pair.model, provider: pair.provider ?? null })), []]
    }
    if (normalized.includes('FROM motor_provider_limits')) {
      return [options.limits ?? [], []]
    }
    if (normalized.includes('AS review_count') || normalized.includes('AS analysis_count')) {
      return [[{ analysis_count: 0, development_count: 0, monitor_count: 0, review_count: 0 }], []]
    }
    if (normalized.startsWith('SELECT tarefa_id FROM subtarefas')) {
      return [[{ tarefa_id: 77 }], []]
    }
    if (normalized.toUpperCase().startsWith('UPDATE')) {
      return [{ affectedRows: 0 }, []]
    }
    return [{ affectedRows: 1, insertId: 1 }, []]
  })
  return { query, calls }
}

function capacityPort(db: ReturnType<typeof makeDb>) {
  return {
    connection: vi.fn(async () => ({ query: db.query, release: vi.fn() }) as never),
  }
}

function makeConsole() {
  let call = 0
  const createSession = vi.fn(async (input: { key: string; agentId: string; model?: string; metadata: Record<string, unknown> }): Promise<ReviewConsoleSession> => ({
    sessionId: `sess-${call}`, sessionKey: input.key, agentId: input.agentId,
  }))
  const getSessionStatus = vi.fn(async (): Promise<ReviewConsoleSessionStatus> => ({
    isComplete: true, lastResponse: VALID_RESPONSE,
  }))
  const consoleApi: ReviewConsoleApi = { createSession, sendMessage: vi.fn(async () => {}), getSessionStatus }
  return { consoleApi, createSession, getSessionStatus }
}

const baseInput = {
  projectSlug: 'biblioteca',
  agentId: 'agente-analista',
  subtaskId: 555,
  round: 1,
  prompt: 'REVISÃO: analise o material e responda no contrato.',
}

// ---------------------------------------------------------------------------
// (a) projeto sem vaga → fail-open 'review_capacity_wait'
// ---------------------------------------------------------------------------

describe('revisão habilitada + projeto sem vaga → fail-open review_capacity_wait', () => {
  it('subtarefas ativas do projeto no teto → nenhuma sessão, nenhum lease, espera level-triggered', async () => {
    const db = makeDb({
      chain: [{ model: 'm1', provider: 'vllm' }],
      projectLimit: 1,
      active: { subtasks: 1, reviews: 0 }, // outra subtarefa ocupa a única vaga
    })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      ...gateConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(false)
    expect(outcome.verdict).toBe('unavailable')
    expect(outcome.capacityWaitReason).toBe(REVIEW_CAPACITY_WAIT_REASON)
    expect(outcome.error ?? '').toContain(REVIEW_CAPACITY_WAIT_REASON)
    expect(createSession).not.toHaveBeenCalled()
    expect(db.calls.some(c => /INSERT INTO motor_active_executions/.test(c.sql))).toBe(false)
    // Retomada level-triggered: a contagem do projeto é reavaliada mais de uma
    // vez até o teto (liberação de vaga acorda o gate sem evento dedicado).
    expect(db.calls.filter(c => /AS active_subtasks/.test(c.sql)).length).toBeGreaterThan(1)
  })

  it('a contagem inclui os leases phase=review vivos do projeto e exclui a própria subtarefa (SQL)', async () => {
    const db = makeDb({
      chain: [{ model: 'm1', provider: 'vllm' }],
      projectLimit: 1,
      active: { subtasks: 0, reviews: 1 }, // revisão de outra subtarefa em curso
    })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      ...gateConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.capacityWaitReason).toBe(REVIEW_CAPACITY_WAIT_REASON)
    expect(createSession).not.toHaveBeenCalled()
    const countQuery = db.calls.find(c => /AS active_subtasks/.test(c.sql))!
    const normalized = countQuery.sql.replace(/\s+/g, ' ')
    expect(normalized).toContain("e.phase IN ('review', 'plan_review')")
    expect(normalized).toContain('e.expires_at > NOW()')
    // Predicado de exclusão da própria entrega revisada (a sessão revisora herda
    // a vaga da própria subtarefa — sem isso, max=1 nunca revisaria nada).
    expect(normalized).toContain('s.id <> ?')
    expect(normalized).toContain('e.subtarefa_id <> ?')
    expect(countQuery.params).toEqual(['biblioteca', 555, 'biblioteca', 555])
  })
})

// ---------------------------------------------------------------------------
// (b) vaga disponível → roda com a contagem avaliada antes do dispatch
// ---------------------------------------------------------------------------

describe('revisão habilitada + vaga no projeto → roda', () => {
  it('contagem de projeto antes da sessão; lease registrado; sem motivo de capacidade', async () => {
    const db = makeDb({
      chain: [{ model: 'm1', provider: 'vllm' }],
      projectLimit: 2,
      active: { subtasks: 1, reviews: 0 }, // a própria revisada ficou de fora: 1 < 2
    })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      ...gateConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(outcome.verdict).toBe('aprovado')
    expect(outcome.capacityWaitReason ?? null).toBeNull()
    expect(createSession).toHaveBeenCalledTimes(1)
    const firstCount = db.calls.findIndex(c => /AS active_subtasks/.test(c.sql))
    const firstInsert = db.calls.findIndex(c => /INSERT INTO motor_active_executions/.test(c.sql))
    expect(firstCount).toBeGreaterThanOrEqual(0)
    expect(firstInsert).toBeGreaterThan(firstCount)
    // Teto lido da config com a MESMA chave do claim (`motor.max_workers_per_project`).
    expect(db.calls.some(c => /max_workers_per_project/.test(c.sql))).toBe(true)
  })

  it('chave ausente em motor_configuracoes → default 1; com vaga livre roda', async () => {
    const db = makeDb({
      chain: [{ model: 'm1', provider: 'vllm' }],
      projectLimit: null, // sem linha → default REVIEW_PROJECT_LIMIT_DEFAULT = 1
      active: { subtasks: 0, reviews: 0 }, // exclusão da própria subtarefa
    })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      ...gateConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(createSession).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// (c) vaga liberada antes do teto → roda
// ---------------------------------------------------------------------------

describe('liberação de vaga durante a espera → roda', () => {
  it('primeira contagem sem vaga, segunda com vaga → sessão despachada sem motivo', async () => {
    const db = makeDb({
      chain: [{ model: 'm1', provider: 'vllm' }],
      projectLimit: 1,
      active: [{ subtasks: 1, reviews: 0 }, { subtasks: 0, reviews: 0 }],
    })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      ...gateConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(outcome.capacityWaitReason ?? null).toBeNull()
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(db.calls.filter(c => /AS active_subtasks/.test(c.sql)).length).toBeGreaterThanOrEqual(2)
  })
})

// ---------------------------------------------------------------------------
// (d) revisão desabilitada → comportamento idêntico ao atual
// ---------------------------------------------------------------------------

describe('revisão desabilitada (sem gate no wiring) → nenhuma reserva, nenhuma contagem extra', () => {
  it('sem capacityPort: roda como antes, sem lease e SEM nenhuma query de projeto', async () => {
    const db = makeDb({ chain: [{ model: 'm1', provider: 'vllm' }] })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, { ...fastConfig })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(outcome.verdict).toBe('aprovado')
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(db.calls.some(c => /AS active_subtasks/.test(c.sql))).toBe(false)
    expect(db.calls.some(c => /max_workers_per_project/.test(c.sql))).toBe(false)
    expect(db.calls.some(c => /FROM motor_provider_limits/.test(c.sql))).toBe(false)
    expect(db.calls.some(c => /INSERT INTO motor_active_executions/.test(c.sql))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// (f) falha de infraestrutura na contagem → fail-open D2 (nunca bloqueia)
// ---------------------------------------------------------------------------

describe('erro de leitura da capacidade do projeto → revisão segue (D2)', () => {
  it('contagem indecifrável NÃO é "sem vaga": sessão roda pelo gate de provider', async () => {
    const db = makeDb({
      chain: [{ model: 'm1', provider: 'vllm' }],
      failProjectQuery: true,
    })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      ...gateConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(outcome.verdict).toBe('aprovado')
    expect(outcome.capacityWaitReason ?? null).toBeNull()
    expect(createSession).toHaveBeenCalledTimes(1)
    // O gate de provider seguiu valendo (lease registrado normalmente).
    expect(db.calls.some(c => /INSERT INTO motor_active_executions/.test(c.sql))).toBe(true)
  })
})
