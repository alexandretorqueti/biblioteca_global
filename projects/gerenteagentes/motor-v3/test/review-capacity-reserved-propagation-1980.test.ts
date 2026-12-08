// @vitest-environment node
// ---------------------------------------------------------------------------
// task-p2-1234/1980 — propagação reservedModel/reservedProvider na chamada de
// revisão (regra de ouro 2026-12-07: seleção e consumo compartilham a decisão
// persistida; quem conta a cota é quem executa).
//
// Cobre os critérios de aceite desta subtarefa:
//  (A) o payload da sessão revisora (metadata de `createSession`) carrega
//      reservedModel/reservedProvider IGUAIS ao par gravado no lease
//      `motor_active_executions` phase='review';
//  (B) a cadeia de tentativas da rodada começa pelo par reservado
//      (`orderChainFromReserved`): sem ping-pong para o par saturado anterior,
//      ordem relativa preservada no fallback;
//  (C) com `restrictToModel`, o provider correspondente ao modelo pinado é
//      derivado e gravado no lease mesmo quando o gate não selecionou par
//      (unresolved_provider);
//  (D) o resultado interno que chega ao runner/wiring (outcome) propaga o par
//      efetivo também na indisponibilidade por cadeia esgotada; o fluxo legado
//      (sem capacityPort) mantém paridade de outcome e nenhum lease.
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import {
  SubtaskReviewRunner,
  type ReviewConsoleApi,
  type ReviewConsoleSession,
  type ReviewConsoleSessionStatus,
} from '../src/review/SubtaskReviewRunner.js'

const VALID_RESPONSE = [
  'VEREDITO: aprovado',
  'CONFIANÇA: 92',
  'RESUMO: Diff pequeno e legível.',
].join('\n')

const fastConfig = { pollIntervalMs: 1, timeoutMs: 5_000 }

interface Call { sql: string; params: readonly unknown[] }

/** Fake pool mysql2 com roteamento por fragmento (mesma base do teste 1979). */
function makeDb(options: {
  chain?: Array<{ model: string; provider?: string | null }>
  limits?: Array<Record<string, unknown>>
  reviewCount?: number
  /** Roteador custom de `motor_provider_limits`/contagem (override por SQL). */
  route?: (normalized: string, params: readonly unknown[]) => unknown[] | null
} = {}) {
  const calls: Call[] = []
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    calls.push({ sql, params })
    const normalized = sql.replace(/\s+/g, ' ').trim()
    const custom = options.route?.(normalized, params)
    if (custom) return [custom, []]
    if (normalized.includes('project_model_selection')) {
      return [(options.chain ?? []).map(pair => ({ model: pair.model, provider: pair.provider ?? null })), []]
    }
    if (normalized.includes('FROM motor_provider_limits')) {
      return [options.limits ?? [], []]
    }
    if (normalized.includes('AS review_count') || normalized.includes('AS analysis_count')) {
      return [[{
        analysis_count: 0,
        development_count: 0,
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

function capacityPort(db: ReturnType<typeof makeDb>) {
  return { connection: vi.fn(async () => ({ query: db.query, release: vi.fn() }) as never) }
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

/** Intercepta o INSERT do lease de revisão (motor_active_executions). */
function leaseRegister(db: ReturnType<typeof makeDb>): Call | undefined {
  return db.calls.find(c => /INSERT INTO motor_active_executions/.test(c.sql) && c.params.includes('review-555-r1-a1'))
    ?? db.calls.find(c => /INSERT INTO motor_active_executions/.test(c.sql))
}

// ---------------------------------------------------------------------------
// (A) payload da sessão == par gravado no lease
// ---------------------------------------------------------------------------

describe('propagação reserved→sessão — payload igual ao lease', () => {
  it('sessão criada pelo gate carrega reservedModel/reservedProvider idênticos ao par do lease', async () => {
    const db = makeDb({ chain: [{ model: 'qwen4-35b-a3b', provider: 'vllm' }] })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    const register = leaseRegister(db)
    expect(register).toBeDefined()
    const metadata = createSession.mock.calls[0]![0].metadata as Record<string, unknown>
    // metadata já carregava subtaskId/round/phase/attempt — agora também o par.
    expect(metadata.subtaskId).toBe(555)
    expect(metadata.round).toBe(1)
    expect(metadata.phase).toBe('review')
    expect(metadata.attempt).toBe(1)
    // IGUAIS ao par gravado no lease (model na posição da coluna `model` do INSERT).
    expect(metadata.reservedModel).toBe('qwen4-35b-a3b')
    expect(metadata.reservedProvider).toBe('vllm')
    expect(register!.params).toContain('qwen4-35b-a3b')
    expect(register!.params).toContain('vllm')
    // E o resultado interno propaga o mesmo par.
    expect(outcome.reservedModel).toBe('qwen4-35b-a3b')
    expect(outcome.reservedProvider).toBe('vllm')
  })

  it('provider NULL da cadeia → payload deriva do prefixo org/model do par em execução', async () => {
    const db = makeDb({ chain: [{ model: 'openai/gpt-5.6-sol', provider: null }] })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    const metadata = createSession.mock.calls[0]![0].metadata as Record<string, unknown>
    expect(metadata.reservedModel).toBe('openai/gpt-5.6-sol')
    expect(metadata.reservedProvider).toBe('openai')
    expect(outcome.reservedProvider).toBe('openai')
    const register = leaseRegister(db)
    expect(register!.params).toContain('openai')
  })
})

// ---------------------------------------------------------------------------
// (B) ordem de tentativas por `orderChainFromReserved`: o par reservado
// encabeça a cadeia; sem retorno ao par saturado anterior (anti ping-pong),
// ordem relativa preservada no fallback.
// ---------------------------------------------------------------------------

describe('ordem de tentativas da rodada — par reservado na cabeça', () => {
  it('par reservado (m-a) permanece na cabeça das seleções seguintes mesmo com o par anterior (m-v) liberado', async () => {
    const base = makeDb({
      chain: [
        { model: 'm-v', provider: 'vllm' },
        { model: 'm-a', provider: 'alibaba' },
      ],
    })
    // vllm: saturado apenas na PRIMEIRA consulta de contagem; depois liberado.
    let vllmSaturated = true
    const routed = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      if (normalized.includes('FROM motor_provider_limits') && params[0] === 'vllm') {
        // limite de revisões do vllm sempre declarado; a folga vem da contagem.
        return [[{ limite_execucao_total: null, limite_analises: null, limite_desenvolvimento: null, limite_revisoes: 1 }], []]
      }
      if (normalized.includes('AS review_count') || normalized.includes('AS analysis_count')) {
        const count = params[0] === 'vllm' && vllmSaturated ? 1 : 0
        if (params[0] === 'vllm') vllmSaturated = false
        return [[{ analysis_count: 0, development_count: 0, monitor_count: 0, review_count: count }], []]
      }
      return (base.query as never as (s: string, p?: readonly unknown[]) => Promise<unknown>)(sql, params)
    })
    // 1ª sessão falha (erro da sessão) → 2ª tentativa deve REcomeçar pelo par
    // reservado (m-a), não voltar ao m-v agora liberado.
    const failingConsole = makeConsole(() => ({ isFailed: true, error: 'boom' }))
    const runner = new SubtaskReviewRunner(failingConsole.consoleApi, { query: routed } as never, {
      ...fastConfig,
      attemptsPerModel: 2,
      capacityPort: { connection: vi.fn(async () => ({ query: routed, release: vi.fn() }) as never) },
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(false)
    // Todas as sessões rodaram pelo par reservado m-a (rotação da cadeia;
    // sem ping-pong para m-v agora liberado). budgets: 2 modelos × 2 tentativas.
    expect(failingConsole.createSession).toHaveBeenCalledTimes(4)
    expect(failingConsole.createSession.mock.calls.map(c => c[0].model)).toEqual(['m-a', 'm-a', 'm-a', 'm-a'])
    const metadata = failingConsole.createSession.mock.calls[1]![0].metadata as Record<string, unknown>
    expect(metadata.reservedModel).toBe('m-a')
    expect(metadata.reservedProvider).toBe('alibaba')
  })
})

// ---------------------------------------------------------------------------
// (C) restrictToModel: provider do modelo pinado validado/derivado e gravado
// no lease mesmo quando o gate não resolve par (unresolved_provider).
// ---------------------------------------------------------------------------

describe('restrictToModel — provedor pinado validado no lease', () => {
  it("pin 'openai/gpt-5.6-sol' sobre linha crua sem provider → gate resolve unresolved, lease grava provider derivado do pin", async () => {
    const db = makeDb({ chain: [{ model: 'gpt-5.6-sol', provider: null }] })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion({ ...baseInput, restrictToModel: 'openai/gpt-5.6-sol' })

    expect(outcome.available).toBe(true)
    const metadata = createSession.mock.calls[0]![0].metadata as Record<string, unknown>
    expect(metadata.reservedModel).toBe('gpt-5.6-sol')
    expect(metadata.reservedProvider).toBe('openai')
    expect(outcome.reservedProvider).toBe('openai')
    const register = leaseRegister(db)
    expect(register).toBeDefined()
    expect(register!.params).toContain('openai')
    expect(register!.params).toContain('gpt-5.6-sol')
    expect(register!.sql).toMatch(/'review'/)
  })
})

// ---------------------------------------------------------------------------
// (D) outcome de cadeia esgotada + paridade do fluxo legado
// ---------------------------------------------------------------------------

describe('resultado interno e paridade legado', () => {
  it('gate ativo, todas as sessões falham → unavailable traz o par efetivo da última sessão', async () => {
    const db = makeDb({ chain: [{ model: 'm1', provider: 'vllm' }] })
    const failingConsole = makeConsole(() => new Error('Console HTTP 500'))
    const runner = new SubtaskReviewRunner(failingConsole.consoleApi, db as never, {
      ...fastConfig,
      attemptsPerModel: 1,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(false)
    expect(outcome.verdict).toBe('unavailable')
    expect(outcome.reservedModel).toBe('m1')
    expect(outcome.reservedProvider).toBe('vllm')
  })

  it('fluxo legado (sem capacityPort): payload deriva o par, outcome sem campos novos, nenhum lease', async () => {
    const db = makeDb({ chain: [{ model: 'openai/gpt-5.6-sol', provider: 'openai' }] })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, fastConfig)

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    const metadata = createSession.mock.calls[0]![0].metadata as Record<string, unknown>
    expect(metadata.reservedModel).toBe('openai/gpt-5.6-sol')
    expect(metadata.reservedProvider).toBe('openai')
    // Paridade de contrato: sem gate, sem reserved* no outcome e sem lease.
    expect(outcome.reservedProvider ?? null).toBeNull()
    expect(db.calls.some(c => /INSERT INTO motor_active_executions/.test(c.sql))).toBe(false)
    expect(db.calls.some(c => /FROM motor_provider_limits/.test(c.sql))).toBe(false)
  })
})
