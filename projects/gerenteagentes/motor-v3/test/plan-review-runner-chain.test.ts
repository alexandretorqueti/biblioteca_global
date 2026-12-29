// @vitest-environment node
// ---------------------------------------------------------------------------
// plano-review-2-sessao-monitor / subtarefa 2481 — cenário 1 dos 5 do escopo:
// cadeia MONITOR. A sessão abre no primeiro par habilitado da cadeia por
// `ordem`; com par reservado, `orderChainFromReserved` preserva a reserva na
// cabeça da cadeia (ordem relativa restante intacta). Cadeia lida via SQL do
// padrão loadAnalystChain com tipo='MONITOR' (project_model_selection,
// enabled=1, ORDER BY ordem) — nada de hardcode de modelo.
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import {
  PlanReviewRunner,
  PLAN_REVIEW_MODEL_TIPO,
  type PlanReviewConsoleApi,
  type PlanReviewConsoleSession,
  type PlanReviewConsoleSessionStatus,
  type PlanReviewRunInput,
} from '../src/review/PlanReviewRunner.js'
import type { ResolvedPlanReviewPrompt, PlanReviewPromptMarkers } from '../src/review/PlanReviewPromptResolver.js'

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
    depends_on: seq > 1 ? [seq - 1] : [],
    completion_kind: 'code_change',
  }
}

const VALID_PLAN = JSON.stringify({ subtarefas: [subtarefaPlano(1), subtarefaPlano(2)] })

const fastConfig = { pollIntervalMs: 1, timeoutMs: 5_000 }

interface ChainRow { model: string; provider?: string | null }

function makeDb(chain: ChainRow[]) {
  const calls: Array<{ sql: string; params: readonly unknown[] }> = []
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    calls.push({ sql, params })
    const normalized = sql.replace(/\s+/g, ' ').trim()
    if (normalized.includes('project_model_selection')) {
      return [chain.map(pair => ({ model: pair.model, provider: pair.provider ?? null })), []]
    }
    if (normalized.toUpperCase().startsWith('UPDATE')) return [{ affectedRows: 0 }, []]
    return [{ affectedRows: 1, insertId: 1 }, []]
  })
  return { query, calls }
}

function makePrompt() {
  const prompt: ResolvedPlanReviewPrompt = {
    text: 'REVISTA o plano e responda somente com o JSON do contrato.',
    promptId: 10,
    versionId: 20,
    executionRowId: 30,
  }
  return { resolve: vi.fn(async (): Promise<ResolvedPlanReviewPrompt> => prompt) }
}

function makeConsole(status?: PlanReviewConsoleSessionStatus) {
  const sessions: Array<{ key: string; model?: string }> = []
  const createSession = vi.fn(async (input: {
    key: string; agentId: string; model?: string; metadata: Record<string, unknown>
  }): Promise<PlanReviewConsoleSession> => {
    sessions.push({ key: input.key, model: input.model })
    return { sessionId: `sess-${sessions.length}`, sessionKey: input.key, agentId: input.agentId }
  })
  const consoleApi: PlanReviewConsoleApi = {
    createSession,
    sendMessage: vi.fn(async () => {}),
    getSessionStatus: vi.fn(async (): Promise<PlanReviewConsoleSessionStatus> =>
      status ?? { isComplete: true, lastResponse: VALID_PLAN }),
  }
  return { consoleApi, sessions }
}

const baseInput: PlanReviewRunInput = {
  projectSlug: 'gerenteagentes',
  agentId: 'agente-analista',
  taskId: 1391,
  executionId: 'exec-teste-1',
  markers: {
    tarefaTitulo: 'Tarefa de exemplo',
    tarefaDescricao: 'Descrição de exemplo',
    planoAnalista: { subtarefas: [subtarefaPlano(1)] },
    contextoFuncionalidade: 'Funcionalidade de exemplo',
  } satisfies PlanReviewPromptMarkers,
}

// ---------------------------------------------------------------------------
// (1) Abre no primeiro par habilitado por ordem
// ---------------------------------------------------------------------------

interface FakeClock {
  now: () => number
}

/** Relógio determinístico: cada chamada devolve o valor atual e avança STEP_MS.
 *  O primeiro consumo é `startedAtMs` em run(); leituras posteriores medem a duração. */
function makeFakeClock(start = 5_000, stepMs = 7): FakeClock {
  let t = start
  return { now: () => { const value = t; t += stepMs; return value } }
}

// ---------------------------------------------------------------------------
// Auditoria/calibração (task-p2-1402/2496) — durationMs + promptExecutionId no ramo revised
// --------------------------------------------------------------------------

describe('auditoria do revisor (task-p2-1402/2496) — durationMs e promptExecutionId em revised', () => {
  it('ramo revised devolve durationMs medido pelo relógio injetável e promptExecutionId da resolução do prompt', async () => {
    const db = makeDb([{ model: 'm1', provider: 'vllm' }])
    const { consoleApi } = makeConsole()
    // executionRowId=30 vem de makePrompt(); relógio determinístico (avanço fixo por chamada).
    const step = 7
    const runner = new PlanReviewRunner({
      consoleApi,
      db: db as never,
      promptResolver: makePrompt(),
      config: { ...fastConfig, now: makeFakeClock(5_000, step).now },
    })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('revised')
    if (outcome.status !== 'revised') return
    expect(typeof outcome.durationMs).toBe('number')
    expect(Number.isInteger(outcome.durationMs)).toBe(true)
    expect(outcome.durationMs!).toBeGreaterThanOrEqual(0)
    // Com um único consumo posterior a startedAt, durationMs == step exato.
    expect(outcome.durationMs).toBe(step)
    expect(outcome.promptExecutionId).toBe(30) // ResolvedPlanReviewPrompt.executionRowId do stub
  })
})

describe('cadeia MONITOR — sessão no primeiro par habilitado por ordem', () => {
  it('usa a cadeia na ordem configurada e abre a sessão no primeiro par', async () => {
    const db = makeDb([
      { model: 'llama-gpu-qwen4', provider: 'llama-gpu-qwen4' },
      { model: 'qwen3.8-flash', provider: 'alibaba' },
    ])
    const { consoleApi, sessions } = makeConsole()
    const runner = new PlanReviewRunner({ consoleApi, db: db as never, promptResolver: makePrompt(), config: fastConfig })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('revised')
    if (outcome.status !== 'revised') return
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.model).toBe('llama-gpu-qwen4')
    expect(outcome.provider).toBe('llama-gpu-qwen4')
    expect(outcome.attemptsMade).toBe(1)
  })

  it('a query da cadeia é o padrão loadAnalystChain com tipo MONITOR, enabled=1 e ORDER BY ordem', async () => {
    const db = makeDb([{ model: 'm1', provider: 'vllm' }])
    const { consoleApi } = makeConsole()
    const runner = new PlanReviewRunner({ consoleApi, db: db as never, promptResolver: makePrompt(), config: fastConfig })

    await runner.run(baseInput)

    const chainCall = db.calls.find(call => call.sql.includes('project_model_selection'))
    expect(chainCall).toBeDefined()
    const normalized = (chainCall?.sql ?? '').replace(/\s+/g, ' ')
    expect(normalized).toContain('enabled = 1')
    expect(normalized).toContain('ORDER BY selection.ordem ASC')
    expect(normalized).toContain('motor_model_cooldown') // cooldown excluído pela query
    expect(chainCall?.params).toEqual(['gerenteagentes', PLAN_REVIEW_MODEL_TIPO])
    expect(PLAN_REVIEW_MODEL_TIPO).toBe('MONITOR')
  })

  it('provider vem da coluna dedicada do par (nunca re-derivado do nome — Bug B/1388)', async () => {
    const db = makeDb([{ model: 'qwen4-35b-a3b-cpu', provider: 'llama-cpu-qwen4' }])
    const { consoleApi } = makeConsole()
    const runner = new PlanReviewRunner({ consoleApi, db: db as never, promptResolver: makePrompt(), config: fastConfig })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('revised')
    if (outcome.status !== 'revised') return
    expect(outcome.provider).toBe('llama-cpu-qwen4')
  })
})

// ---------------------------------------------------------------------------
// (2) Par reservado → cabeça da cadeia via orderChainFromReserved
// ---------------------------------------------------------------------------

describe('par reservado (contrato 1388) — ordem da reserva preservada na cabeça', () => {
  it('reservedModel no meio da cadeia → sessão abre no par reservado sem reordenar o restante', async () => {
    const db = makeDb([
      { model: 'm1', provider: 'vllm' },
      { model: 'm2', provider: 'llama-cpu-qwen4' },
      { model: 'm3', provider: 'alibaba' },
    ])
    const { consoleApi, sessions } = makeConsole()
    const runner = new PlanReviewRunner({ consoleApi, db: db as never, promptResolver: makePrompt(), config: fastConfig })

    const outcome = await runner.run({ ...baseInput, reservedModel: 'm2', reservedProvider: 'llama-cpu-qwen4' })

    expect(outcome.status).toBe('revised')
    expect(sessions[0]?.model).toBe('m2')
    // A sessão também carrega o par reservado no metadata (payload do runner irmão).
    const metadata = vi.mocked(consoleApi.createSession).mock.calls[0]?.[0]?.metadata
    expect(metadata).toMatchObject({ reservedModel: 'm2', reservedProvider: 'llama-cpu-qwen4', phase: 'plan_review' })
  })

  it('reserva fora da cadeia → ordem configurada vence (identidade, sem descartar modelos)', async () => {
    const db = makeDb([
      { model: 'm1', provider: 'vllm' },
      { model: 'm2', provider: 'alibaba' },
    ])
    const { consoleApi, sessions } = makeConsole()
    const runner = new PlanReviewRunner({ consoleApi, db: db as never, promptResolver: makePrompt(), config: fastConfig })

    const outcome = await runner.run({ ...baseInput, reservedModel: 'modelo-que-nao-existe-na-cadeia' })

    expect(outcome.status).toBe('revised')
    expect(sessions[0]?.model).toBe('m1')
  })

  it('reserva já na cabeça → sem alteração de ordem', async () => {
    const db = makeDb([
      { model: 'm1', provider: 'vllm' },
      { model: 'm2', provider: 'alibaba' },
    ])
    const { consoleApi, sessions } = makeConsole()
    const runner = new PlanReviewRunner({ consoleApi, db: db as never, promptResolver: makePrompt(), config: fastConfig })

    await runner.run({ ...baseInput, reservedModel: 'm1', reservedProvider: 'vllm' })

    expect(sessions[0]?.model).toBe('m1')
  })
})
