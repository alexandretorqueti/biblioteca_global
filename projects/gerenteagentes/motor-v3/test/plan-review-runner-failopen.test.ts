// @vitest-environment node
// ---------------------------------------------------------------------------
// plano-review-2-sessao-monitor / subtarefa 2481 — cenário 4 dos 5 do escopo:
// política de falha fail-open. Paredes físicas (finishReason='length', timeout
// de run) e esgotamento da cadeia produzem 'sem revisão' com assinatura
// plan_review_skipped — SEM promoção de modelo (parede é orçamento, não
// capacidade — lição c6e66bd7), sem exceção que pendure a tarefa. Erro de
// transporte por sessão (createSession) consome tentativa, aplica cooldown ao
// esgotar o modelo e troca de modelo idêntico aos runners irmãos (cascata).
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import {
  PlanReviewRunner,
  PLAN_REVIEW_SKIPPED_SIGNATURE,
  type PlanReviewConsoleApi,
  type PlanReviewConsoleSession,
  type PlanReviewConsoleSessionStatus,
  type PlanReviewRunInput,
} from '../src/review/PlanReviewRunner.js'
import type { ResolvedPlanReviewPrompt } from '../src/review/PlanReviewPromptResolver.js'

const fastBase = { pollIntervalMs: 5, attemptsPerModel: 2 }

function makeDb(chain: Array<{ model: string; provider?: string | null }>) {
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
  const prompt: ResolvedPlanReviewPrompt = { text: 'PROMPT', promptId: 1, versionId: 1, executionRowId: 1 }
  return { resolve: vi.fn(async (): Promise<ResolvedPlanReviewPrompt> => prompt) }
}

function makeConsole(options: {
  status?: () => PlanReviewConsoleSessionStatus | Error
  failCreateSession?: Error
} = {}) {
  let n = 0
  const createSession = options.failCreateSession
    ? vi.fn(async (): Promise<PlanReviewConsoleSession> => { throw options.failCreateSession })
    : vi.fn(async (input: { key: string; agentId: string }): Promise<PlanReviewConsoleSession> => ({
        sessionId: `sess-${++n}`, sessionKey: input.key, agentId: input.agentId,
      }))
  const getSessionStatus = vi.fn(async (): Promise<PlanReviewConsoleSessionStatus> => {
    const produced = options.status ? options.status() : { isComplete: true, lastResponse: '{"subtarefas":[]}' }
    if (produced instanceof Error) throw produced
    return produced
  })
  const consoleApi: PlanReviewConsoleApi = {
    createSession,
    sendMessage: vi.fn(async () => {}),
    getSessionStatus,
  }
  return { consoleApi, createSession }
}

const baseInput: PlanReviewRunInput = {
  projectSlug: 'gerenteagentes',
  agentId: 'agente-analista',
  taskId: 1391,
  executionId: 'exec-falha-1',
  markers: { tarefaTitulo: 'T', tarefaDescricao: 'D', planoAnalista: {}, contextoFuncionalidade: 'C' },
}

// ---------------------------------------------------------------------------
// (4a) finishReason='length' — parede de saída: fail-open imediato, sem promoção
// ---------------------------------------------------------------------------

describe('parede de saída (finishReason=length) — plan_review_skipped sem promoção de modelo', () => {
  it('run para em length: skipped technical_failure com assinatura output_limit, 1 sessão só, sem cooldown', async () => {
    const db = makeDb([
      { model: 'm1', provider: 'vllm' },
      { model: 'm2', provider: 'alibaba' },
    ])
    // Resposta truncada: run completo SEM mensagem final, stopReason='length'.
    const { consoleApi, createSession } = makeConsole({
      status: () => ({ isComplete: true, lastResponse: undefined, finishReason: 'length' }),
    })
    const signals: Array<{ code: string; payload: Record<string, unknown> }> = []
    const runner = new PlanReviewRunner({
      consoleApi,
      db: db as never,
      promptResolver: makePrompt(),
      config: { ...fastBase, timeoutMs: 2_000, emitSignal: (code, payload) => signals.push({ code, payload }) },
    })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('skipped')
    if (outcome.status !== 'skipped') return
    expect(outcome.signature).toBe(PLAN_REVIEW_SKIPPED_SIGNATURE)
    expect(outcome.reason).toBe('technical_failure')
    expect(outcome.failureSignature).toBe('output_limit')
    // Parede é orçamento: trocar modelo não ataca a causa → 1 sessão só, nenhum
    // cooldown gravado (somente o NOT EXISTS da SELECT da cadeia cita a tabela).
    expect(createSession).toHaveBeenCalledTimes(1)
    const cooldowns = db.calls.filter(call =>
      call.sql.includes('UPDATE motor_model_cooldown') || call.sql.includes('INSERT INTO motor_model_cooldown'))
    expect(cooldowns.length).toBe(0)
    expect(signals.some(s => s.code === PLAN_REVIEW_SKIPPED_SIGNATURE && s.payload.failure === 'output_limit')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// (4b) timeout de run — parede de tempo
// ---------------------------------------------------------------------------

describe('timeout de run — plan_review_skipped (parede de tempo)', () => {
  it('sessão nunca completa dentro do timeout: skipped technical_failure com assinatura run_timeout, sem lançar', async () => {
    const db = makeDb([{ model: 'm1', provider: 'vllm' }])
    const { consoleApi } = makeConsole({ status: () => ({ isComplete: false }) })
    const runner = new PlanReviewRunner({
      consoleApi,
      db: db as never,
      promptResolver: makePrompt(),
      config: { ...fastBase, timeoutMs: 40 },
    })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('skipped')
    if (outcome.status !== 'skipped') return
    expect(outcome.reason).toBe('technical_failure')
    expect(outcome.failureSignature).toBe('run_timeout')
    expect(outcome.signature).toBe(PLAN_REVIEW_SKIPPED_SIGNATURE)
  })
})

// ---------------------------------------------------------------------------
// (4c) esgotamento da cadeia — cascata modelo-a-modelo (troca idêntica aos
//      irmãos) e, ao fim, 'sem revisão' com assinatura; nunca lança.
// ---------------------------------------------------------------------------

describe('esgotamento da cadeia — cascata com cooldown e fail-open final', () => {
  it('erro de provider em todos os modelos: tentativas esgotadas, cooldown por modelo, skipped technical_failure', async () => {
    const db = makeDb([
      { model: 'm1', provider: 'vllm' },
      { model: 'm2', provider: 'alibaba' },
    ])
    const { consoleApi, createSession } = makeConsole({
      failCreateSession: new Error('Console HTTP 503 Gateway connection closed'),
    })
    const signals: Array<{ code: string; payload: Record<string, unknown> }> = []
    const runner = new PlanReviewRunner({
      consoleApi,
      db: db as never,
      promptResolver: makePrompt(),
      config: { ...fastBase, timeoutMs: 2_000, emitSignal: (code, payload) => signals.push({ code, payload }) },
    })

    const outcome = await runner.run(baseInput)

    // 2 tentativas por modelo × 2 modelos — cascata percorreu a cadeia toda.
    expect(createSession).toHaveBeenCalledTimes(4)
    expect(outcome.status).toBe('skipped')
    if (outcome.status !== 'skipped') return
    expect(outcome.reason).toBe('technical_failure')
    expect(outcome.signature).toBe(PLAN_REVIEW_SKIPPED_SIGNATURE)
    expect(outcome.attemptsMade).toBe(4)
    // Cooldown de 10 min nos modelos esgotados (padrão dos runners) antes do próximo da cadeia.
    const cooldowns = db.calls.filter(call => call.sql.includes('motor_model_cooldown'))
    expect(cooldowns.length).toBeGreaterThanOrEqual(2)
    // Sinal final com evidência da cadeia percorrida.
    const finalSignal = signals.find(s => s.code === PLAN_REVIEW_SKIPPED_SIGNATURE && Array.isArray(s.payload.chain))
    expect(finalSignal?.payload.modelsTried).toEqual(['m1', 'm2'])
  })
})

// ---------------------------------------------------------------------------
// (4d) cadeia ilegível/vazia — configuração nunca pendura a tarefa
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Auditoria/calibração (task-p2-1402/2496) — durationMs + promptExecutionId no ramo skipped
// ---------------------------------------------------------------------------

describe('auditoria do revisor (task-p2-1402/2496) — durationMs e promptExecutionId em skipped', () => {
  it('skipped configuration por prompt ausente: durationMs medido pelo relógio injetável e promptExecutionId null (falha antes da resolução)', async () => {
    const db = makeDb([{ model: 'm1', provider: 'vllm' }])
    const { consoleApi } = makeConsole()
    const resolver = { resolve: vi.fn(async (): Promise<ResolvedPlanReviewPrompt> => { throw new Error('prompt_configuration_missing') }) }
    // Relógio determinístico: 1º consumo = startedAtMs (5_000), 2º = retorno da medição (5_007).
    let t = 5_000
    const runner = new PlanReviewRunner({
      consoleApi, db: db as never, promptResolver: resolver,
      config: { ...fastBase, now: () => { const v = t; t += 7; return v } },
    })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('skipped')
    if (outcome.status !== 'skipped') return
    expect(outcome.reason).toBe('configuration')
    expect(outcome.durationMs).toBe(7)
    // Falha ANTES da resolução do prompt → vínculo nunca existe, null (nunca id inventado).
    expect(outcome.promptExecutionId).toBeNull()
  })

  it('skipped configuration por cadeia vazia (resolução do prompt OK): durationMs >= 0 e promptExecutionId da resolução (executionRowId=1)', async () => {
    const db = makeDb([])
    const { consoleApi } = makeConsole()
    let t = 10_000
    const runner = new PlanReviewRunner({
      consoleApi, db: db as never, promptResolver: makePrompt(),
      config: { ...fastBase, now: () => { const v = t; t += 3; return v } },
    })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('skipped')
    if (outcome.status !== 'skipped') return
    expect(outcome.reason).toBe('configuration')
    expect(typeof outcome.durationMs).toBe('number')
    expect(outcome.durationMs!).toBeGreaterThanOrEqual(0)
    expect(outcome.promptExecutionId).toBe(1) // executionRowId do stub makePrompt()
  })
})

// ---------------------------------------------------------------------------
// (fim)
// ---------------------------------------------------------------------------

describe('falha de configuração da cadeia — fail-open com skipped', () => {
  it('cadeia vazia (tudo em cooldown/sem seleção) → skipped configuration, nenhuma sessão', async () => {
    const db = makeDb([])
    const { consoleApi, createSession } = makeConsole()
    const runner = new PlanReviewRunner({ consoleApi, db: db as never, promptResolver: makePrompt(), config: fastBase })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('skipped')
    if (outcome.status !== 'skipped') return
    expect(outcome.reason).toBe('configuration')
    expect(createSession).not.toHaveBeenCalled()
  })

  it('prompt ausente (resolver lança prompt_configuration_missing) → skipped configuration, sem fallback silencioso', async () => {
    const db = makeDb([{ model: 'm1', provider: 'vllm' }])
    const { consoleApi, createSession } = makeConsole()
    const resolver = { resolve: vi.fn(async (): Promise<ResolvedPlanReviewPrompt> => { throw new Error('prompt_configuration_missing: analista.revisao_plano') }) }
    const runner = new PlanReviewRunner({ consoleApi, db: db as never, promptResolver: resolver, config: fastBase })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('skipped')
    if (outcome.status !== 'skipped') return
    expect(outcome.reason).toBe('configuration')
    expect(outcome.error).toContain('prompt_configuration_missing')
    expect(createSession).not.toHaveBeenCalled()
  })
})

describe('limpeza de espera durável capacity_wait_* nas falhas terminais', () => {
  it('parede de saída (skipped technical_failure) limpa waiter plan_review', async () => {
    const db = makeDb([{ model: 'm1', provider: 'vllm' }])
    const { consoleApi } = makeConsole({
      status: () => ({ isComplete: true, lastResponse: undefined, finishReason: 'length' }),
    })
    const runner = new PlanReviewRunner({ consoleApi, db: db as never, promptResolver: makePrompt(), config: fastBase })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('skipped')
    if (outcome.status !== 'skipped') return
    expect(outcome.reason).toBe('technical_failure')
    const clearCalls = db.calls.filter(call =>
      call.sql.includes('task_runtime_facts') && call.sql.includes('capacity_wait_phase = NULL'))
    expect(clearCalls).toHaveLength(1)
    expect(clearCalls[0].params).toEqual([1391, 'plan_review_capacity_wait'])
  })

  it('JSON inválido persistente (skipped invalid_response) limpa waiter plan_review', async () => {
    const db = makeDb([{ model: 'm1', provider: 'vllm' }])
    const { consoleApi } = makeConsole({
      status: () => ({ isComplete: true, lastResponse: 'resposta não json' }),
    })
    const runner = new PlanReviewRunner({ consoleApi, db: db as never, promptResolver: makePrompt(), config: fastBase })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('skipped')
    if (outcome.status !== 'skipped') return
    expect(outcome.reason).toBe('invalid_response')
    const clearCalls = db.calls.filter(call =>
      call.sql.includes('task_runtime_facts') && call.sql.includes('capacity_wait_phase = NULL'))
    expect(clearCalls).toHaveLength(1)
    expect(clearCalls[0].params).toEqual([1391, 'plan_review_capacity_wait'])
  })

  it('cadeia esgotada (skipped technical_failure) limpa waiter plan_review', async () => {
    const db = makeDb([{ model: 'm1', provider: 'vllm' }])
    const { consoleApi } = makeConsole({
      failCreateSession: new Error('network error'),
    })
    const runner = new PlanReviewRunner({ consoleApi, db: db as never, promptResolver: makePrompt(), config: fastBase })

    const outcome = await runner.run(baseInput)

    expect(outcome.status).toBe('skipped')
    if (outcome.status !== 'skipped') return
    expect(outcome.reason).toBe('technical_failure')
    const clearCalls = db.calls.filter(call =>
      call.sql.includes('task_runtime_facts') && call.sql.includes('capacity_wait_phase = NULL'))
    expect(clearCalls).toHaveLength(1)
    expect(clearCalls[0].params).toEqual([1391, 'plan_review_capacity_wait'])
  })
})
