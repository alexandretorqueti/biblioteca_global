// @vitest-environment node
// ---------------------------------------------------------------------------
// task-p2-1235/1992 — visibilidade durável do waiter de revisão no domínio
// `capacity_wait_*` da tarefa dona, gravada no caminho fail-open do round.
//
// Sem este ponto de persistência o waiter existia apenas em
// `motor_subtask_reviews.warnings` (evidência por rodada) — nenhuma superfície
// que o OrphanCapacityQueueReconciler consiga reavaliar sem evento edge.
// Casos:
//  (1) teto estourado → UPDATE com phase 'review' + reason 'review_capacity_wait',
//      relógio/alerta preservados entre reentradas pelo MESMO motivo (guarda
//      `<=>` no SET, espelho de `recordCapacityWait` do claim), sem linha nova
//      no wait-queue e sem valor de limite (projeção de UI ignora — sem
//      contrato novo);
//  (2) veredito real → limpeza condicional da espera (guarda pelo reason_code:
//      nunca toca esperas de outros fluxos);
//  (3) unavailable por infra (sem motivo de capacidade) → nenhum dos dois;
//  (4) D2: erro na escrita de visibilidade NÃO altera o veredito nem o round.
// Paridade 1982: persistRound só é alcançado com a revisão ligada (o callback
// de revisão nem é construído com a flag desligada) — flag off = zero queries.
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import {
  SubtaskReviewRunner,
  REVIEW_CAPACITY_WAIT_REASON,
  type ReviewConsoleApi,
  type ReviewConsoleSession,
  type RunReviewRoundInput,
} from '../src/review/SubtaskReviewRunner.js'

const VALID_RESPONSE = ['VEREDITO: aprovado', 'CONFIANÇA: 92', 'RESUMO: ok.'].join('\n')
const fastConfig = { pollIntervalMs: 1, timeoutMs: 5_000 }
const SATURATED_LIMITS = [{ limite_execucao_total: null, limite_analises: null, limite_desenvolvimento: null, limite_revisoes: 1 }]

interface Call { sql: string; params: readonly unknown[] }

function makeDb(options: { chain?: Array<{ model: string; provider?: string | null }>; limits?: Array<Record<string, unknown>>; reviewCount?: number } = {}) {
  const calls: Call[] = []
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    calls.push({ sql, params })
    const normalized = sql.replace(/\s+/g, ' ').trim()
    if (normalized.includes('project_model_selection')) {
      return [(options.chain ?? []).map(pair => ({ model: pair.model, provider: pair.provider ?? null })), []]
    }
    if (normalized.includes('FROM motor_provider_limits')) return [options.limits ?? [], []]
    if (normalized.includes('AS review_count') || normalized.includes('AS analysis_count')) {
      return [[{ analysis_count: 0, development_count: 0, monitor_count: 0, review_count: options.reviewCount ?? 0 }], []]
    }
    if (normalized.startsWith('SELECT tarefa_id FROM subtarefas')) return [[{ tarefa_id: 77 }], []]
    if (normalized.toUpperCase().startsWith('UPDATE')) return [{ affectedRows: 0 }, []]
    return [{ affectedRows: 1, insertId: 1 }, []]
  })
  return { query, calls }
}

function capacityPort(db: ReturnType<typeof makeDb>) {
  return {
    connection: vi.fn(async () => ({ query: db.query, release: vi.fn() }) as never),
  }
}

function makeConsole(response: string) {
  const createSession = vi.fn(async (input: { key: string; agentId: string; model?: string; metadata: Record<string, unknown> }): Promise<ReviewConsoleSession> => ({
    sessionId: 'sess-1', sessionKey: input.key, agentId: input.agentId,
  }))
  const getSessionStatus = vi.fn(async () => ({ isComplete: true, lastResponse: response }))
  const consoleApi: ReviewConsoleApi = { createSession, sendMessage: vi.fn(async () => {}), getSessionStatus }
  return { consoleApi }
}

const roundInput: RunReviewRoundInput & { projectSlug: string; agentId: string } = {
  projectSlug: 'biblioteca',
  agentId: 'agente-analista',
  subtaskId: 555,
  round: 1,
  prompt: 'REVISÃO: analise o material e responda no contrato.',
  criterios: ['Cobrir o escopo da subtarefa'],
  material: 'diff --git a/x.ts b/x.ts\n+linha nova',
  materialKind: 'diff',
}

const record = { executionId: 'exec-111', taskId: '77', generation: 1 }

function waitVisibilityCalls(db: ReturnType<typeof makeDb>) {
  return db.calls.filter(c =>
    /UPDATE task_runtime_facts/i.test(c.sql) && c.sql.includes('s.id = ?') && c.sql.includes('INNER JOIN subtarefas'),
  )
}

describe('fail-open por teto → waiter review nos capacity_wait_* da tarefa dona', () => {
  it('persiste phase review + reason, com guarda de relógio e sem valor de limite', async () => {
    const db = makeDb({ chain: [{ model: 'm1', provider: 'vllm' }], limits: SATURATED_LIMITS, reviewCount: 1 })
    const { consoleApi } = makeConsole(VALID_RESPONSE)
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
      capacityWaitCeilingMs: 60,
      capacityRetryIntervalMs: 10,
    })
    const outcome = await runner.runReviewRound(roundInput)
    expect(outcome.firstOpinion.capacityWaitReason).toBe(REVIEW_CAPACITY_WAIT_REASON)
    expect(outcome.resolution.effective_verdict).toBe('unavailable')

    await runner.persistRound(roundInput, outcome, record)

    const writes = waitVisibilityCalls(db)
    expect(writes).toHaveLength(1)
    const sql = writes[0].sql
    // Waiter canônico para o reconciler (migração 0125 amplia o ENUM):
    expect(sql).toContain("f.capacity_wait_phase = 'review'")
    expect(sql).toContain("f.capacity_wait_reason_code = 'review_capacity_wait'")
    // Relógio cumulative + alerta único preservados em reentradas do MESMO
    // motivo (padrão recordCapacityWait do claim):
    expect(sql).toContain("IF(f.capacity_wait_reason_code <=> 'review_capacity_wait' AND f.capacity_wait_since IS NOT NULL, f.capacity_wait_since, NOW())")
    expect(sql).toContain("IF(f.capacity_wait_reason_code <=> 'review_capacity_wait', f.capacity_wait_alert_at, NULL)")
    // Sem linha no wait-queue (espera in-process) e sem limite efetivo (UI
    // ignora espera sem valor — nenhum contrato novo de projeção):
    expect(sql).not.toContain('motor_execution_wait_queue')
    expect(sql).toContain('f.capacity_wait_limit_value = NULL')
    // Params: scope da cota estourada, provider reservado, subtarefa dona.
    const params = writes[0].params
    expect(['provider', 'project']).toContain(String(params[0]))
    expect(params[1]).toBe('vllm')
    expect(params[2]).toBe(555)
  })
})

describe('veredito real limpa a espera; infra não cria nada', () => {
  it('round aprovado → UPDATE condicional de limpeza (guarda pelo reason_code), sem persist', async () => {
    const db = makeDb({ chain: [{ model: 'm1', provider: 'vllm' }] })
    const { consoleApi } = makeConsole(VALID_RESPONSE)
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
    })
    const outcome = await runner.runReviewRound(roundInput)
    expect(outcome.resolution.effective_verdict).toBe('aprovado')

    await runner.persistRound(roundInput, outcome, record)

    const writes = waitVisibilityCalls(db)
    expect(writes).toHaveLength(1)
    const clear = writes[0].sql
    expect(clear).toContain('f.capacity_wait_phase = NULL')
    // Guarda: nunca sobrescreve esperas de claim/avanço (dev/analysis).
    expect(clear).toContain("AND f.capacity_wait_reason_code = 'review_capacity_wait'")
    expect(clear).not.toContain("f.capacity_wait_phase = 'review'")
    expect(writes[0].params).toEqual([555])
  })

  it('unavailable por contrato inválido (sem motivo de capacidade) → nenhuma escrita de visibilidade', async () => {
    const db = makeDb({ chain: [{ model: 'm1', provider: 'vllm' }] })
    const { consoleApi } = makeConsole('texto qualquer sem o contrato de veredito')
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
    })
    const outcome = await runner.runReviewRound(roundInput)
    expect(outcome.resolution.effective_verdict).toBe('unavailable')
    expect(outcome.firstOpinion.capacityWaitReason ?? null).toBeNull()

    await runner.persistRound(roundInput, outcome, record)

    expect(waitVisibilityCalls(db)).toHaveLength(0)
  })
})

describe('D2: falha na visibilidade não altera veredito nem round', () => {
  it('erro no UPDATE capacity_wait_* → persistRound resolve, rodada continua registrada', async () => {
    const inner = makeDb({ chain: [{ model: 'm1', provider: 'vllm' }], limits: SATURATED_LIMITS, reviewCount: 1 })
    const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
      if (/UPDATE task_runtime_facts/.test(sql)) throw new Error("Data truncated for column 'capacity_wait_phase'")
      return inner.query(sql, params)
    })
    const db = { query, calls: inner.calls }
    const { consoleApi } = makeConsole(VALID_RESPONSE)
    const runner = new SubtaskReviewRunner(consoleApi, db as never, {
      ...fastConfig,
      capacityPort: capacityPort(db),
      capacityWaitCeilingMs: 60,
      capacityRetryIntervalMs: 10,
    })
    const outcome = await runner.runReviewRound(roundInput)
    // Se a escrita de visibilidade vazar erro, o round inteiro falha — D2 exige
    // que ela seja best-effort.
    await runner.persistRound(roundInput, outcome, record)
    // A rodada em si continua persistida (veredito unavailable inalterado).
    expect(inner.calls.some(c => c.sql.includes('INSERT INTO motor_subtask_reviews'))).toBe(true)
  })
})
