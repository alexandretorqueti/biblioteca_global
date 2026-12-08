// @vitest-environment node
// ---------------------------------------------------------------------------
// task-p2-1234/1981 — espera com teto + FAIL-OPEN 'review_capacity_wait' na
// revisão do analista (preservando D2: falha de capacidade NUNCA bloqueia a
// entrega; spec specs/politica-capacidade-provider.md + regra de ouro
// 2026-12-07: quem conta a cota é quem executa — sem dispatch às cegas).
//
// Critérios de aceite cobertos:
//  (a) teto configurável via `MOTOR_REVIEW_CAPACITY_WAIT_MAX_MS` (config
//      explícita tem precedência); espera level-triggered reavaliando a cadeia
//      inteira a cada poll;
//  (b) cota livre → roda; liberação antes do teto → roda; sem cota até o teto
//      → fail-open 'review_capacity_wait' com EVIDÊNCIA DURÁVEL:
//      motor_subtask_reviews.warnings + motor_operation_log (result) + payload
//      do evento §6 (review_chain_exhausted) + error do mapeamento ao launcher;
//  (c) `unresolved_provider` sem provider derivável → fail-open com motivo
//      durável `review_provider_unresolved` e NENHUMA sessão despachada;
//      derivável via pin (org/) → paridade com a subtarefa 2 (roda com lease);
//  (d) `defer_chain` mantém o comportamento atual (roda; sem motivo de teto).
// ---------------------------------------------------------------------------
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SubtaskReviewRunner,
  REVIEW_CAPACITY_WAIT_REASON,
  REVIEW_PROVIDER_UNRESOLVED_REASON,
  type ReviewConsoleApi,
  type ReviewConsoleSession,
  type ReviewConsoleSessionStatus,
  type ReviewRoundOutcome,
  type RunReviewRoundInput,
} from '../src/review/SubtaskReviewRunner.js'
import { mapOutcomeToReviewResult, recordReviewRoundAudit } from '../src/review/reviewWiring.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

// ---------------------------------------------------------------------------
// Fixtures (mesmo harness da subtarefa 1/2)
// ---------------------------------------------------------------------------

const VALID_RESPONSE = [
  'VEREDITO: aprovado',
  'CONFIANÇA: 92',
  'RESUMO: Diff pequeno e legível.',
].join('\n')

const fastConfig = { pollIntervalMs: 1, timeoutMs: 5_000 }
const ENV_CEILING_KEY = 'MOTOR_REVIEW_CAPACITY_WAIT_MAX_MS'
const originalEnvCeiling = process.env[ENV_CEILING_KEY]

afterEach(() => {
  if (originalEnvCeiling === undefined) delete process.env[ENV_CEILING_KEY]
  else process.env[ENV_CEILING_KEY] = originalEnvCeiling
})

interface Call { sql: string; params: readonly unknown[] }

function makeDb(options: {
  chain?: Array<{ model: string; provider?: string | null }>
  limits?: Array<Record<string, unknown>>
  reviewCount?: number
} = {}) {
  const calls: Call[] = []
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    calls.push({ sql, params })
    const normalized = sql.replace(/\s+/g, ' ').trim()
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

function capacityPort(db: ReturnType<typeof makeDb>, options: { failConnection?: boolean } = {}) {
  return {
    connection: vi.fn(async () => {
      if (options.failConnection) throw new Error('MySQL indisponível')
      return { query: db.query, release: vi.fn() } as never
    }),
  }
}

/** Limite de revisões 1 sempre saturado (review_count=1) — nenhuma cota livre. */
const SATURATED_LIMITS = [{ limite_execucao_total: null, limite_analises: null, limite_desenvolvimento: null, limite_revisoes: 1 }]

function makeConsole(status?: () => ReviewConsoleSessionStatus | Error) {
  let call = 0
  const createSession = vi.fn(async (input: { key: string; agentId: string; model?: string; metadata: Record<string, unknown> }): Promise<ReviewConsoleSession> => ({
    sessionId: `sess-${call}`, sessionKey: input.key, agentId: input.agentId,
  }))
  const getSessionStatus = vi.fn(async (): Promise<ReviewConsoleSessionStatus> => {
    const produced = status ? status() : { isComplete: true, lastResponse: VALID_RESPONSE }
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

const roundInput: RunReviewRoundInput = {
  ...baseInput,
  criterios: ['Cobrir o escopo da subtarefa'],
  material: 'diff --git a/x.ts b/x.ts\n+linha nova',
  materialKind: 'diff',
}

// ---------------------------------------------------------------------------
// (a) teto via env + retomada level-triggered
// ---------------------------------------------------------------------------

describe('teto de espera configurável (MOTOR_REVIEW_CAPACITY_WAIT_MAX_MS)', () => {
  it('cota livre → revisão roda normalmente com gate ativo (sem motivo de capacidade)', async () => {
    const db = makeDb({ chain: [{ model: 'm1', provider: 'vllm' }] })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(outcome.verdict).toBe('aprovado')
    expect(outcome.capacityWaitReason ?? null).toBeNull()
    expect(createSession).toHaveBeenCalledTimes(1)
  })

  it('env define o teto: saturado constante → fail-open rápido (sem session) no teto do env', async () => {
    process.env[ENV_CEILING_KEY] = '60'
    const db = makeDb({ chain: [{ model: 'm1', provider: 'vllm' }], limits: SATURATED_LIMITS, reviewCount: 1 })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
      capacityRetryIntervalMs: 10,
    })

    const started = Date.now()
    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(false)
    expect(outcome.capacityWaitReason).toBe(REVIEW_CAPACITY_WAIT_REASON)
    expect(createSession).not.toHaveBeenCalled()
    // O teto veio do env (60 ms): sem o env o default seria 4 min — o teste
    // inteiro estouraria o timeout próprio se o env fosse ignorado.
    expect(Date.now() - started).toBeLessThan(4_000)
    // Reavaliação level-triggered: mais de uma passada pela cadeia completa.
    expect(db.calls.filter(c => /FROM motor_provider_limits/.test(c.sql)).length).toBeGreaterThan(1)
  })

  it('config explícita tem precedência sobre o env; liberação durante a espera → roda', async () => {
    process.env[ENV_CEILING_KEY] = '600000' // ignorado: config vence
    const db = makeDb({ chain: [{ model: 'm1', provider: 'vllm' }], limits: SATURATED_LIMITS })
    // primeira contagem saturada; seguintes liberadas (cota voltou antes do teto).
    let saturated = 1
    const countingDb = {
      query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
        const normalized = sql.replace(/\s+/g, ' ').trim()
        if (normalized.includes('AS review_count')) {
          const busy = saturated > 0
          if (busy) saturated -= 1
          return [[{ analysis_count: 0, development_count: 0, monitor_count: 0, review_count: busy ? 1 : 0 }], []]
        }
        return db.query(sql, params)
      }),
    }
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, countingDb as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
      capacityWaitCeilingMs: 5_000,
      capacityRetryIntervalMs: 10,
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(outcome.capacityWaitReason ?? null).toBeNull()
    expect(createSession).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// (b) fail-open com EVIDÊNCIA DURÁVEL na rodada (tabela + oplog + evento §6)
// ---------------------------------------------------------------------------

describe('estouro do teto → fail-open com evidência durável (D2 preservado)', () => {
  async function runExhaustedRound() {
    const db = makeDb({ chain: [{ model: 'm1', provider: 'vllm' }], limits: SATURATED_LIMITS, reviewCount: 1 })
    const emitted: Array<Record<string, unknown>> = []
    const { consoleApi } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
      capacityWaitCeilingMs: 60,
      capacityRetryIntervalMs: 10,
      emitEvent: input => {
        emitted.push(input as unknown as Record<string, unknown>)
        return {}
      },
    })
    const outcome = await runner.runReviewRound(roundInput)
    await runner.persistRound(roundInput, outcome, { executionId: 'exec-111', taskId: '77', generation: 1, filesChanged: ['x.ts'] })
    return { runner, db, outcome, emitted }
  }

  it('round vira unavailable com motivo no outcome, nos warnings persistidos e no evento §6', async () => {
    const { db, outcome, emitted } = await runExhaustedRound()

    expect(outcome.firstOpinion.capacityWaitReason).toBe(REVIEW_CAPACITY_WAIT_REASON)
    expect(outcome.resolution.effective_verdict).toBe('unavailable')
    expect(outcome.warnings).toContain(REVIEW_CAPACITY_WAIT_REASON)

    // Linha da rodada em motor_subtask_reviews: warnings (índice 21) persistem
    // o motivo — evidência visível NA RODADA.
    const reviewInsert = db.calls.find(c => /INSERT INTO motor_subtask_reviews/.test(c.sql))
    expect(reviewInsert).toBeDefined()
    const warningsParam = reviewInsert!.params[21]
    expect(String(warningsParam)).toContain(REVIEW_CAPACITY_WAIT_REASON)

    // Evento §6 (review_chain_exhausted) carrega o motivo durável no payload.
    const exhausted = emitted.find(e => e.eventCode === 'review_chain_exhausted')
    expect(exhausted).toBeDefined()
    const payload = (exhausted as { payload?: Record<string, unknown> }).payload ?? {}
    expect(payload.capacityWaitReason).toBe(REVIEW_CAPACITY_WAIT_REASON)
    expect((payload.warnings as string[] | undefined)).toContain(REVIEW_CAPACITY_WAIT_REASON)
  })

  it('motor_operation_log da auditoria registra o motivo durável da rodada', async () => {
    const { outcome } = await runExhaustedRound()
    const entries: Array<Record<string, unknown>> = []
    const context = {
      taskId: '77',
      subtaskId: 555,
      executionId: 'exec-111',
      generation: 1,
      projectSlug: 'biblioteca',
    } as unknown as PrimitiveContext

    const warnings = await recordReviewRoundAudit({
      audit: { log: { append: async (entry: Record<string, unknown>) => { entries.push(entry) } } },
      operationId: 'op-review-1981',
      context,
      subtaskId: 555,
      round: 1,
      materialKind: 'diff',
      outcome: outcome as ReviewRoundOutcome,
    })

    expect(warnings).toEqual([])
    expect(entries).toHaveLength(1)
    const result = entries[0]!.result as Record<string, unknown>
    expect(result.verdict).toBe('unavailable')
    expect(result.capacityWaitReason).toBe(REVIEW_CAPACITY_WAIT_REASON)
    expect(result.warnings).toContain(REVIEW_CAPACITY_WAIT_REASON)
  })

  it('falha de capacidade não altera o veredito entregue ao launcher (D2): unavailable + error, nunca throw', async () => {
    const { outcome } = await runExhaustedRound()
    const mapped = mapOutcomeToReviewResult(outcome)
    expect(mapped.verdict).toBe('unavailable')
    expect(mapped.error).toContain(REVIEW_CAPACITY_WAIT_REASON)
  })
})

// ---------------------------------------------------------------------------
// (c) unresolved_provider — fail-open durável SEM dispatch às cegas
// ---------------------------------------------------------------------------

describe('unresolved_provider — nunca despacha com provider NULL', () => {
  it('cadeia sem provider derivável → fail-open review_provider_unresolved (nenhuma sessão, nenhum lease)', async () => {
    const db = makeDb({ chain: [{ model: 'gpt-5.6-sol', provider: null }] })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
      capacityWaitCeilingMs: 60,
      capacityRetryIntervalMs: 10,
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(false)
    expect(outcome.verdict).toBe('unavailable')
    expect(outcome.capacityWaitReason).toBe(REVIEW_PROVIDER_UNRESOLVED_REASON)
    expect(outcome.error).toContain(REVIEW_PROVIDER_UNRESOLVED_REASON)
    // Sem dispatch às cegas: nenhuma sessão, nenhum lease fantasma.
    expect(createSession).not.toHaveBeenCalled()
    expect(db.calls.some(c => /INSERT INTO motor_active_executions/.test(c.sql))).toBe(false)
  })

  it('pin com prefixo org/ deriva o provider → paridade com a subtarefa 2 (roda com lease no par derivado)', async () => {
    const db = makeDb({ chain: [{ model: 'gpt-5.6-sol', provider: null }] })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
    })

    const outcome = await runner.collectOpinion({ ...baseInput, restrictToModel: 'openai/gpt-5.6-sol' })

    expect(outcome.available).toBe(true)
    expect(outcome.capacityWaitReason ?? null).toBeNull()
    const metadata = createSession.mock.calls[0]![0].metadata as Record<string, unknown>
    expect(metadata.reservedProvider).toBe('openai')
    const register = db.calls.find(c => /INSERT INTO motor_active_executions/.test(c.sql))
    expect(register?.params).toContain('openai')
  })
})

// ---------------------------------------------------------------------------
// (d) defer_chain — comportamento atual mantido
// ---------------------------------------------------------------------------

describe('defer_chain mantém o comportamento atual (sem motivo de teto)', () => {
  it('falha de infraestrutura no gate → defer_chain: sessão roda, sem capacityWaitReason', async () => {
    const db = makeDb({ chain: [{ model: 'm1', provider: 'vllm' }] })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db, { failConnection: true }),
      capacityWaitCeilingMs: 60,
      capacityRetryIntervalMs: 10,
    })

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(outcome.verdict).toBe('aprovado')
    expect(outcome.capacityWaitReason ?? null).toBeNull()
    expect(createSession).toHaveBeenCalledTimes(1)
  })
})
