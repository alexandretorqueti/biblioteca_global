// @vitest-environment node
// ---------------------------------------------------------------------------
// T6/ST2 — SubtaskReviewRunner: cadeia ANALYST com cooldown + 3 tentativas por
// modelo + sessão Console via porta stub + parse V1. Console 100% stubbed
// (nenhum acesso real); pool fake no formato mysql2 `[rows, fields]`.
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import {
  SubtaskReviewRunner,
  type ReviewConsoleApi,
  type ReviewConsoleSession,
  type ReviewConsoleSessionStatus,
} from '../src/review/SubtaskReviewRunner.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const VALID_RESPONSE = [
  'VEREDITO: aprovado',
  'CONFIANÇA: 92',
  'RESUMO: Diff pequeno e legível; critérios verificáveis cobertos por testes.',
].join('\n')

const UNPARSEABLE_RESPONSE = 'Achei o código razoável, mas não consigo afirmar nada com certeza.'

interface FakeDb {
  query: ReturnType<typeof vi.fn>
  selectSql: string[]
  updateSql: string[]
  insertSql: string[]
  calls: { sql: string; params: readonly unknown[] }[]
}

function makeDb(options: { chainModels?: string[]; updateAffectedRows?: number; failSelect?: boolean } = {}): FakeDb {
  const calls: { sql: string; params: readonly unknown[] }[] = []
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    calls.push({ sql, params })
    if (sql.includes('project_model_selection')) {
      if (options.failSelect) throw new Error('MySQL indisponível')
      return [(options.chainModels ?? []).map(model => ({ model })), []]
    }
    if (sql.trimStart().toUpperCase().startsWith('UPDATE')) {
      return [{ affectedRows: options.updateAffectedRows ?? 0 }, []]
    }
    return [{ affectedRows: 1, insertId: 1 }, []]
  })
  return {
    query,
    calls,
    selectSql: [],
    updateSql: [],
    insertSql: [],
  }
}

function cooldownCalls(db: FakeDb) {
  return {
    update: db.calls.filter(c => /UPDATE\s+motor_model_cooldown/i.test(c.sql)),
    insert: db.calls.filter(c => /INSERT\s+INTO\s+motor_model_cooldown/i.test(c.sql)),
  }
}

interface StubOptions {
  /** Status devolvido por getSessionStatus: array (por chamada global) ou função por chamada da sessão. */
  status?: (callIndex: number, sessionCall: number) => ReviewConsoleSessionStatus | Error
}

function makeConsole(options: StubOptions = {}) {
  let statusCall = 0
  let sessionCall = 0
  const createSession = vi.fn(async (input: { key: string; agentId: string; model?: string; metadata: Record<string, unknown> }): Promise<ReviewConsoleSession> => {
    sessionCall++
    return { sessionId: `sess-${sessionCall}`, sessionKey: input.key, agentId: input.agentId }
  })
  const sendMessage = vi.fn(async () => {})
  const getSessionStatus = vi.fn(async (): Promise<ReviewConsoleSessionStatus> => {
    const index = statusCall++
    const produced = options.status
      ? options.status(index, sessionCall)
      : { isComplete: true, lastResponse: VALID_RESPONSE }
    if (produced instanceof Error) throw produced
    return produced
  })
  const consoleApi: ReviewConsoleApi = { createSession, sendMessage, getSessionStatus }
  return { consoleApi, createSession, sendMessage, getSessionStatus }
}

const baseInput = {
  projectSlug: 'biblioteca',
  agentId: 'agente-analista',
  subtaskId: 555,
  round: 1,
  prompt: 'REVISÃO: analise o material e responda no contrato.',
}

const fastConfig = { pollIntervalMs: 1, timeoutMs: 5_000 }

// ---------------------------------------------------------------------------
// Critério 1 — cadeia de 1 modelo com falhas: 3 tentativas, cooldown (UPDATE →
// fallback INSERT) e resultado final 'unavailable' (nunca 'aprovado')
// ---------------------------------------------------------------------------
describe('SubtaskReviewRunner — cadeia esgotada', () => {
  it('esgota as 3 tentativas do único modelo, grava cooldown e devolve unavailable', async () => {
    const db = makeDb({ chainModels: ['qwen3.8-flash'], updateAffectedRows: 0 })
    const { consoleApi, createSession } = makeConsole({
      status: () => ({ isComplete: false, isFailed: true, error: 'sessão falhou' }),
    })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, fastConfig)

    const outcome = await runner.collectOpinion(baseInput)

    // Exatamente 3 tentativas — mesmo orçamento de erros do motor (D1).
    expect(createSession).toHaveBeenCalledTimes(3)
    // Nunca aprovação silenciosa.
    expect(outcome.verdict).toBe('unavailable')
    expect(outcome.available).toBe(false)
    expect(outcome.model).toBeNull()
    expect(outcome.attemptsMade).toBe(3)
    expect(outcome.modelsTried).toEqual(['qwen3.8-flash'])

    // Cooldown no padrão start.ts: UPDATE com fallback INSERT.
    const { update, insert } = cooldownCalls(db)
    expect(update).toHaveLength(1)
    expect(update[0]!.sql).toMatch(/WHERE model = \? AND until > NOW\(\)/)
    expect(insert).toHaveLength(1)
    expect(insert[0]!.sql).toMatch(/DATE_ADD\(NOW\(\), INTERVAL 10 MINUTE\)/)
    // Coluna `model` gravada via normalizador do projeto (T1).
    expect(insert[0]!.params[0]).toBe('alibaba/qwen3.8-flash')
    expect(update[0]!.params[1]).toBe('alibaba/qwen3.8-flash')
  })

  it('resposta sem VEREDITO válido consome tentativa e termina em unavailable — jamais aprovado', async () => {
    const db = makeDb({ chainModels: ['m1'], updateAffectedRows: 1 })
    const { consoleApi, createSession } = makeConsole({
      status: () => ({ isComplete: true, lastResponse: UNPARSEABLE_RESPONSE }),
    })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, fastConfig)

    const outcome = await runner.collectOpinion(baseInput)

    expect(createSession).toHaveBeenCalledTimes(3)
    expect(outcome.available).toBe(false)
    expect(outcome.verdict).toBe('unavailable')
    expect(outcome.parsed?.raw).toContain('razoável')
    // UPDATE afetou linha viva → sem INSERT fallback.
    const { update, insert } = cooldownCalls(db)
    expect(update).toHaveLength(1)
    expect(insert).toHaveLength(0)
  })

  it('cadeia vazia → unavailable explícito sem tocar no Console', async () => {
    const db = makeDb({ chainModels: [] })
    const { consoleApi, createSession, getSessionStatus } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, fastConfig)

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.verdict).toBe('unavailable')
    expect(outcome.attemptsMade).toBe(0)
    expect(createSession).not.toHaveBeenCalled()
    expect(getSessionStatus).not.toHaveBeenCalled()
  })

  it('falha na query da cadeia → unavailable com erro registrado (nunca aprovação)', async () => {
    const db = makeDb({ failSelect: true })
    const { consoleApi, createSession } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, fastConfig)

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.verdict).toBe('unavailable')
    expect(outcome.available).toBe(false)
    expect(outcome.error).toContain('MySQL indisponível')
    expect(createSession).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Critério 2 — query da cadeia: exclusão de cooldown, ordem, parametrização
// ---------------------------------------------------------------------------
describe('SubtaskReviewRunner — query da cadeia ANALYST', () => {
  it('usa a mesma query do start.ts: NOT EXISTS cooldown until > NOW(), ORDER BY ordem ASC, tipo ANALYST', async () => {
    const db = makeDb({ chainModels: ['m1'] })
    const { consoleApi } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, fastConfig)

    await runner.collectOpinion(baseInput)

    const select = db.calls.find(c => c.sql.includes('project_model_selection'))
    expect(select).toBeDefined()
    expect(select!.sql).toMatch(/NOT EXISTS/i)
    expect(select!.sql).toMatch(/motor_model_cooldown/i)
    expect(select!.sql).toMatch(/until > NOW\(\)/)
    expect(select!.sql).toMatch(/ORDER BY selection\.ordem ASC/i)
    expect(select!.sql).toMatch(/enabled = 1/)
    // Slug e tipo parametrizados (nunca interpolados na string).
    expect(select!.params).toEqual(['biblioteca', 'ANALYST'])
    expect(select!.sql).not.toContain('biblioteca')
  })
})

// ---------------------------------------------------------------------------
// Critério 3 — segunda tentativa bem-sucedida do MESMO modelo
// ---------------------------------------------------------------------------
describe('SubtaskReviewRunner — recuperação dentro do mesmo modelo', () => {
  it('tentativa 2 do mesmo modelo retorna opinião parseada sem mudar de modelo e sem cooldown', async () => {
    const db = makeDb({ chainModels: ['qwen3.8-flash', 'segundo-modelo'] })
    const { consoleApi, createSession } = makeConsole({
      status: (_call, session) =>
        session === 1
          ? { isComplete: false, isFailed: true, error: 'run abortado' }
          : { isComplete: true, lastResponse: VALID_RESPONSE },
    })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, fastConfig)

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(outcome.verdict).toBe('aprovado')
    expect(outcome.confidence).toBe(92)
    expect(outcome.model).toBe('alibaba/qwen3.8-flash')
    expect(outcome.attemptsMade).toBe(2)
    // Não mudou de modelo: segundo modelo da cadeia nunca foi usado.
    expect(createSession).toHaveBeenCalledTimes(2)
    expect(createSession.mock.calls.map(c => c[0].model)).toEqual(['qwen3.8-flash', 'qwen3.8-flash'])
    const { update, insert } = cooldownCalls(db)
    expect(update).toHaveLength(0)
    expect(insert).toHaveLength(0)
  })

  it('cria sessão com key review-{model}-{subtaskId}-r{round} e agentId do analista', async () => {
    const db = makeDb({ chainModels: ['m1'] })
    const { consoleApi, createSession, sendMessage } = makeConsole()
    const runner = new SubtaskReviewRunner(consoleApi, db as never, fastConfig)

    await runner.collectOpinion({ ...baseInput, subtaskId: 'st-9', round: 2 })

    expect(createSession).toHaveBeenCalledTimes(1)
    expect(createSession.mock.calls[0]![0]).toMatchObject({
      key: 'review-m1-st-9-r2',
      agentId: 'agente-analista',
      model: 'm1',
    })
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage.mock.calls[0]![0].message).toBe(baseInput.prompt)
  })
})

// ---------------------------------------------------------------------------
// Critério 4 — 503 transitório no polling não decrementa tentativas
// ---------------------------------------------------------------------------
describe('SubtaskReviewRunner — tolerância a erros transitórios do Console', () => {
  it('502/503/504 consecutivos no getSessionStatus não queimam tentativa', async () => {
    const db = makeDb({ chainModels: ['m1'] })
    const transient = [
      new Error('Console HTTP 503: Gateway connection closed'),
      new Error('Console HTTP 502: Bad Gateway'),
      new Error('Console HTTP 504: Gateway request timed out'),
    ]
    const { consoleApi, createSession, getSessionStatus } = makeConsole({
      status: call => transient[call] ?? { isComplete: true, lastResponse: VALID_RESPONSE },
    })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, fastConfig)

    const outcome = await runner.collectOpinion(baseInput)

    expect(outcome.available).toBe(true)
    expect(outcome.verdict).toBe('aprovado')
    expect(outcome.attemptsMade).toBe(1)
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(getSessionStatus).toHaveBeenCalledTimes(4) // 3 transitórios + 1 ok
    const { update } = cooldownCalls(db)
    expect(update).toHaveLength(0)
  })

  it('erro não-transitório no getSessionStatus encerra a tentativa (e esgota o modelo)', async () => {
    const db = makeDb({ chainModels: ['m1'], updateAffectedRows: 1 })
    const { consoleApi, createSession } = makeConsole({
      status: () => { throw new Error('Console HTTP 400: payload inválido') },
    })
    const runner = new SubtaskReviewRunner(consoleApi, db as never, fastConfig)

    const outcome = await runner.collectOpinion(baseInput)

    // 400 não é transitório: cada tentativa morre no primeiro status.
    expect(createSession).toHaveBeenCalledTimes(3)
    expect(outcome.verdict).toBe('unavailable')
  })
})
