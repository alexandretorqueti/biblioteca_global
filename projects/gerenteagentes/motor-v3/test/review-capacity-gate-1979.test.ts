// @vitest-environment node
// ---------------------------------------------------------------------------
// task-p2-1234/1979 — gate de capacidade de provider para revisões do analista
// (spec specs/politica-capacidade-provider.md; regra de ouro 2026-12-07: quem
// conta a cota é quem executa).
//
// Critérios de aceite desta subtarefa:
//  (1) collectOpinion consulta project_model_selection com model+provider e
//      chama selectProviderChainPair com phase='review' antes de cada tentativa;
//  (2) providerCapacityDecision conta sessões ativas com phase='review';
//  (3) provider sem linha em motor_provider_limits permanece sem restrição;
//  (4) migration 0122 cria limite_revisoes NULL (idempotente);
//  (5) toda sessão revisora que roda tem lease phase='review' (model+provider
//      do par selecionado) e o lease é liberado no fim;
//  (6) sem cota até o teto → FAIL-OPEN 'review_capacity_wait' (nunca bloqueia);
//  (7) sem capacityPort (legado) → paridade: nenhum lease, nenhum gate.
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import {
  SubtaskReviewRunner,
  REVIEW_CAPACITY_WAIT_REASON,
  type ReviewConsoleApi,
  type ReviewConsoleSession,
  type ReviewConsoleSessionStatus,
} from '../src/review/SubtaskReviewRunner.js'
import { providerCapacityDecision } from '../src/execution/ProviderCapacity.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const VALID_RESPONSE = [
  'VEREDITO: aprovado',
  'CONFIANÇA: 92',
  'RESUMO: Diff pequeno e legível.',
].join('\n')

const fastConfig = { pollIntervalMs: 1, timeoutMs: 5_000 }

interface Call { sql: string; params: readonly unknown[] }

/** Fake pool no formato mysql2 `[rows, fields]` com roteamento por fragmento. */
function makeDb(options: {
  chain?: Array<{ model: string; provider?: string | null }>
  /** Linhas de `motor_provider_limits` (default: vazio = sem restrição). */
  limits?: Array<Record<string, unknown>>
  /** Contagem de leases phase='review' (default 0). */
  reviewCount?: number
  /** Contagem de development_count (default 0). */
  developmentCount?: number
  failChainSelect?: boolean
} = {}) {
  const calls: Call[] = []
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    calls.push({ sql, params })
    const normalized = sql.replace(/\s+/g, ' ').trim()
    if (normalized.includes('project_model_selection')) {
      if (options.failChainSelect) throw new Error('MySQL indisponível')
      return [(options.chain ?? []).map(pair => ({
        model: pair.model,
        provider: pair.provider ?? null,
      })), []]
    }
    if (normalized.includes('FROM motor_provider_limits')) {
      return [options.limits ?? [], []]
    }
    if (normalized.includes('AS review_count') || normalized.includes('AS analysis_count')) {
      return [[{
        analysis_count: 0,
        development_count: options.developmentCount ?? 0,
        monitor_count: 0,
        review_count: options.reviewCount ?? 0,
      }], []]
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

function connectionOf(db: ReturnType<typeof makeDb>) {
  return {
    query: db.query,
    release: vi.fn(),
  }
}

function capacityPort(db: ReturnType<typeof makeDb>) {
  return { connection: vi.fn(async () => connectionOf(db) as never) }
}

function makeConsole(status?: (call: number) => ReviewConsoleSessionStatus | Error) {
  let call = 0
  const createSession = vi.fn(async (input: { key: string; agentId: string; model?: string; metadata: Record<string, unknown> }): Promise<ReviewConsoleSession> => ({
    sessionId: `sess-${call}`, sessionKey: input.key, agentId: input.agentId,
  }))
  const getSessionStatus = vi.fn(async (): Promise<ReviewConsoleSessionStatus> => {
    const produced = status ? status(call++) : { isComplete: true, lastResponse: VALID_RESPONSE }
    if (produced instanceof Error) throw produced
    return produced
  })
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
// (1) cadeia com model+provider + seleção phase='review' por tentativa
// ---------------------------------------------------------------------------

describe('gate de capacidade — cadeia ANALYST com provider e seleção de par', () => {
  it('consulta project_model_selection com model E provider e chama selectProviderChainPair com phase review antes da sessão', async () => {
    const db = makeDb({ chain: [{ model: 'qwen4-35b-a3b', provider: 'vllm' }] })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(outcome.verdict).toBe('aprovado')
    // A query da cadeia seleciona model E provider (não mais só model).
    const chainQuery = db.calls.find(c => c.sql.includes('project_model_selection'))
    expect(chainQuery).toBeDefined()
    expect(chainQuery!.sql).toMatch(/SELECT selection\.model, selection\.provider/i)
    expect(chainQuery!.params).toEqual(['biblioteca', 'ANALYST'])
    // selectProviderChainPair consultou motor_provider_limits (gate ativo).
    const limitQuery = db.calls.find(c => c.sql.includes('FROM motor_provider_limits'))
    expect(limitQuery).toBeDefined()
    expect(limitQuery!.params[0]).toBe('vllm')
    expect(createSession).toHaveBeenCalledTimes(1)
  })

  it('provider NULL deriva do prefixo org/model (derivePairProvider dentro da seleção)', async () => {
    const db = makeDb({ chain: [{ model: 'openai/gpt-5.6-sol', provider: null }] })
    const { consoleApi } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    // Provider derivado do prefixo — consulta de cota no provider openai.
    const limitQuery = db.calls.find(c => c.sql.includes('FROM motor_provider_limits'))
    expect(limitQuery!.params[0]).toBe('openai')
    // Par efetivo propagado no outcome (reserved*).
    expect(outcome.reservedProvider).toBe('openai')
    expect(outcome.reservedModel).toBeTruthy()
  })
})

// ---------------------------------------------------------------------------
// (1.b) consumo alinhado à seleção (regra 2026-12-07): quando o gate escolhe o
// segundo par da cadeia (primeiro provider saturado), a sessão roda com o par
// SELECIONADO — lease e console usam o mesmo model/provider, nunca o modelo
// iterado da cadeia ("contagem por uma porta, uso por outra" é a violação).
// ---------------------------------------------------------------------------

describe('gate de capacidade — consumo alinhado ao par selecionado', () => {
  it('primeiro provider saturado → sessão e lease usam o segundo par (m-a/alibaba), não o iterado (m-v/vllm)', async () => {
    const base = makeDb({
      chain: [
        { model: 'm-v', provider: 'vllm' },
        { model: 'm-a', provider: 'alibaba' },
      ],
    })
    const routed = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      if (normalized.includes('FROM motor_provider_limits')) {
        // Só vllm tem limite (saturado); alibaba sem linha = sem restrição.
        if (params[0] === 'vllm') {
          return [[{ limite_execucao_total: null, limite_analises: null, limite_desenvolvimento: null, limite_revisoes: 1 }], []]
        }
        return [[], []]
      }
      if (normalized.includes('AS review_count') || normalized.includes('AS analysis_count')) {
        return [[{ analysis_count: 0, development_count: 0, monitor_count: 0, review_count: 1 }], []]
      }
      return (base.query as never as (s: string, p?: readonly unknown[]) => Promise<unknown>)(sql, params)
    })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, { query: routed } as never, {
      ...fastConfig,
      capacityPort: { connection: vi.fn(async () => ({ query: routed, release: vi.fn() }) as never) },
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(outcome.verdict).toBe('aprovado')
    // A sessão abriu com o modelo selecionado pelo gate — nunca com o iterado.
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(createSession.mock.calls[0][0].model).toBe('m-a')
    expect(outcome.model).toBe('m-a')
    expect(outcome.reservedModel).toBe('m-a')
    expect(outcome.reservedProvider).toBe('alibaba')
    // Lease gravado com o MESMO par do consumo (contagem = execução).
    const register = base.calls.find(c => /INSERT INTO motor_active_executions/.test(c.sql))
    expect(register).toBeDefined()
    expect(register!.params).toContain('m-a')
    expect(register!.params).toContain('alibaba')
    expect(register!.params).not.toContain('m-v')
    expect(register!.params).not.toContain('vllm')
  })
})

// ---------------------------------------------------------------------------
// (5) lease phase='review' com par selecionado + liberação no fim
// ---------------------------------------------------------------------------

describe('gate de capacidade — lease de revisão em motor_active_executions', () => {
  it('sessão que roda registra lease phase=review com model/provider do par e libera no fim (sucesso)', async () => {
    const db = makeDb({ chain: [{ model: 'qwen4-35b-a3b', provider: 'vllm' }] })
    const { consoleApi } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    const register = db.calls.find(c => /INSERT INTO motor_active_executions/.test(c.sql) && c.params.includes('review-555-r1-a1'))
    expect(register).toBeDefined()
    expect(register!.sql).toMatch(/'review'/)
    // Par selecionado gravado no lease (model + provider).
    expect(register!.params).toContain('qwen4-35b-a3b')
    expect(register!.params).toContain('vllm')
    expect(register!.params).toContain(77) // tarefa_id resolvido via subtarefas
    const release = db.calls.find(c => /DELETE FROM motor_active_executions/.test(c.sql) && c.params.includes('review-555-r1-a1'))
    expect(release).toBeDefined()
    expect(release!.sql).toMatch(/phase='review'/)
  })

  it('sessão que falha (erro de transporte) também libera o lease', async () => {
    const db = makeDb({ chain: [{ model: 'm1', provider: 'vllm' }] })
    const { consoleApi } = makeConsole(() => new Error('Console HTTP 400: payload inválido'))
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(false)
    const register = db.calls.find(c => /INSERT INTO motor_active_executions/.test(c.sql))
    expect(register).toBeDefined()
    const release = db.calls.find(c => /DELETE FROM motor_active_executions/.test(c.sql))
    expect(release).toBeDefined()
  })

  it('sem capacityPort (fluxo legado): nenhum lease e nenhum gate — paridade byte a byte', async () => {
    const db = makeDb({ chain: [{ model: 'm1', provider: 'vllm' }] })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, fastConfig)

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(db.calls.some(c => /INSERT INTO motor_active_executions/.test(c.sql))).toBe(false)
    expect(db.calls.some(c => /FROM motor_provider_limits/.test(c.sql))).toBe(false)
    expect(outcome.reservedProvider ?? null).toBeNull()
    expect(outcome.capacityWaitReason ?? null).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// (2)+(3) contagem phase='review' e provider sem linha de limite = livre
// ---------------------------------------------------------------------------

describe('providerCapacityDecision — fase review', () => {
  it('conta leases phase=review e respeita limite_revisoes', async () => {
    const db = makeDb({
      limits: [{ limite_execucao_total: null, limite_analises: null, limite_desenvolvimento: null, limite_revisoes: 1 }],
      reviewCount: 1,
    })
    const connection = { query: db.query } as never
    const decision = await providerCapacityDecision(connection, 'vllm', 'review')
    expect(decision.available).toBe(false)
    expect(decision.limitScope).toBe('provider')
    expect(decision.limitValue).toBe(1)
    const countQuery = db.calls.find(c => c.sql.includes('AS review_count'))
    expect(countQuery).toBeDefined()
    expect(countQuery!.sql).toMatch(/e\.phase IN \('review', 'plan_review'\)/)
    expect(countQuery!.sql).toMatch(/e\.expires_at > NOW\(\)/)
  })

  it('provider sem linha em motor_provider_limits permanece sem restrição', async () => {
    const db = makeDb({ limits: [] })
    const decision = await providerCapacityDecision({ query: db.query } as never, 'desconhecido', 'review')
    expect(decision).toEqual({ available: true, limitScope: null, limitValue: null })
  })

  it('lease de revisão conta também no limite_execucao_total (reserva compartilhada)', async () => {
    const db = makeDb({
      limits: [{ limite_execucao_total: 2, limite_analises: null, limite_desenvolvimento: null, limite_revisoes: null }],
      reviewCount: 2,
    })
    const decision = await providerCapacityDecision({ query: db.query } as never, 'vllm', 'development')
    expect(decision.available).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// task-p2-1398 subtarefa 1 — fase PRÓPRIA `plan_review` na mesma política:
// lease vivo phase='plan_review' ocupa vaga em limite_revisoes E no total;
// release/sweeper devolvem a vaga; capacity_wait durável usa phase 'plan_review'.
// ---------------------------------------------------------------------------
describe('providerCapacityDecision — fase plan_review (revisor de plano)', () => {
  it('lease vivo plan_review ocupa vaga: review_count inclui IN(review, plan_review) e satura limite_revisoes', async () => {
    const db = makeDb({
      limits: [{ limite_execucao_total: null, limite_analises: null, limite_desenvolvimento: null, limite_revisoes: 1 }],
      reviewCount: 1,
    })
    const decision = await providerCapacityDecision({ query: db.query } as never, 'vllm', 'plan_review')
    expect(decision.available).toBe(false)
    expect(decision.limitScope).toBe('provider')
    expect(decision.limitValue).toBe(1)
    const countQuery = db.calls.find(c => c.sql.includes('AS review_count'))!
    // MESMA contagem da fase irmã: leases vivos phase IN ('review','plan_review').
    expect(countQuery.sql).toMatch(/e\.phase IN \('review', 'plan_review'\)/)
  })

  it('plan_review também conta no limite_execucao_total compartilhado (satura com review_count=2)', async () => {
    const db = makeDb({
      limits: [{ limite_execucao_total: 2, limite_analises: null, limite_desenvolvimento: null, limite_revisoes: null }],
      reviewCount: 2,
    })
    const decision = await providerCapacityDecision({ query: db.query } as never, 'vllm', 'plan_review')
    expect(decision.available).toBe(false)
    expect(decision.limitScope).toBe('provider')
    expect(decision.limitValue).toBe(2)
  })

  it('release devolve a vaga: sem lease vivo → sessão plan_review roda', async () => {
    const db = makeDb({
      limits: [{ limite_execucao_total: null, limite_analises: null, limite_desenvolvimento: null, limite_revisoes: 1 }],
      reviewCount: 0,
    })
    const decision = await providerCapacityDecision({ query: db.query } as never, 'vllm', 'plan_review')
    expect(decision.available).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// (6) sem cota até o teto → FAIL-OPEN 'review_capacity_wait'
// ---------------------------------------------------------------------------

describe('gate de capacidade — espera com teto e fail-open', () => {
  it('liberação antes do teto → sessão roda (retomada level-triggered)', async () => {
    // review_count 1 → saturado (limite 1); após 2 reavalições, cota livre.
    let reviewCount = 1
    const db = makeDb({
      chain: [{ model: 'm1', provider: 'vllm' }],
      limits: [{ limite_execucao_total: null, limite_analises: null, limite_desenvolvimento: null, limite_revisoes: 1 }],
    })
    const countingDb = {
      query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
        const normalized = sql.replace(/\s+/g, ' ').trim()
        const result = await (db.query as never as (s: string, p?: readonly unknown[]) => Promise<unknown>)(sql, params)
        if (normalized.includes('AS review_count')) {
          // primeira contagem saturada; nas seguintes, liberado.
          if (reviewCount > 0) {
            reviewCount -= 1
            return [[{ analysis_count: 0, development_count: 0, monitor_count: 0, review_count: 1 }], []]
          }
          return [[{ analysis_count: 0, development_count: 0, monitor_count: 0, review_count: 0 }], []]
        }
        return result
      }),
    }
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, countingDb as never, {
      ...fastConfig,
      capacityPort: { connection: vi.fn(async () => ({ query: countingDb.query, release: vi.fn() }) as never) },
      capacityWaitCeilingMs: 2_000,
      capacityRetryIntervalMs: 10,
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(outcome.verdict).toBe('aprovado')
    expect(outcome.capacityWaitReason ?? null).toBeNull()
    expect(createSession).toHaveBeenCalledTimes(1)
  })

  it('sem cota até o teto → fail-open com motivo durável review_capacity_wait (nunca bloqueia)', async () => {
    const db = makeDb({
      chain: [{ model: 'm1', provider: 'vllm' }],
      limits: [{ limite_execucao_total: null, limite_analises: null, limite_desenvolvimento: null, limite_revisoes: 1 }],
      reviewCount: 1, // sempre saturado
    })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
      capacityWaitCeilingMs: 60,
      capacityRetryIntervalMs: 5,
    })

    const outcome = await runner.collectOpinion(baseInput)

    // FAIL-OPEN: veredito unavailable explícito (nunca aprovação silenciosa),
    // motivo durável registrado — a rodada segue sem opinião (D2).
    expect(outcome.available).toBe(false)
    expect(outcome.verdict).toBe('unavailable')
    expect(outcome.capacityWaitReason).toBe(REVIEW_CAPACITY_WAIT_REASON)
    expect(outcome.error).toContain(REVIEW_CAPACITY_WAIT_REASON)
    // Nenhuma sessão abriu sem cota (violação de vRAM impossível).
    expect(createSession).not.toHaveBeenCalled()
  })
})
