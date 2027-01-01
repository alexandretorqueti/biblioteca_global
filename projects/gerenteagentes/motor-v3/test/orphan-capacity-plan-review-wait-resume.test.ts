// @vitest-environment node
// ---------------------------------------------------------------------------
// postdeploy-30836170 / subtarefa 2 — retomada level-triggered das esperas de
// capacidade da REVISÃO DE PLANO (`capacity_wait_phase = 'plan_review'`) no
// OrphanCapacityQueueReconciler.
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import { OrphanCapacityQueueReconciler } from '../src/execution/OrphanCapacityQueueReconciler.js'

type Route = { match: string[]; params?: (p: unknown[]) => boolean; result: () => unknown }

function router(routes: Route[], fallback: () => unknown = () => [[]]) {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const fn = vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
    const normalized = String(sql).replace(/\s+/g, ' ').trim()
    calls.push({ sql: normalized, params: params ?? [] })
    for (const route of routes) {
      if (route.match.every(fragment => normalized.includes(fragment))) {
        if (route.params && !route.params(params ?? [])) continue
        return route.result()
      }
    }
    return fallback()
  })
  return { fn, calls }
}

function findCall(calls: Array<{ sql: string; params: unknown[] }>, ...fragments: string[]) {
  return calls.find(q => fragments.every(fragment => q.sql.includes(fragment)))
}

function planReviewWaiter(overrides: Record<string, unknown> = {}) {
  return {
    tarefa_id: 600, projeto_id: 7, requested_at: null, status: 'waiting',
    task_external_id: 'task-plan-rev-600',
    wait_since: new Date(), retry_at: null, alert_at: null,
    wait_phase: 'plan_review', wait_provider: 'vllm', reason_code: 'plan_review_capacity_wait',
    ...overrides,
  }
}

interface HarnessOptions {
  planReviewRows?: () => unknown[]
  reviewRows?: () => unknown[]
  providerLimits?: () => unknown[]
  counts?: () => Record<string, number>
  unfinishedReady?: () => unknown[]
}

function buildHarness(options: HarnessOptions = {}) {
  const poolRoutes: Route[] = [
    { match: ["IN ('provider_limit', 'global_limit', 'project_limit')"], result: () => [[]] },
    {
      match: ['FROM task_runtime_facts f', "f.capacity_wait_reason_code = 'review_capacity_wait'"],
      result: () => [options.reviewRows ? options.reviewRows() : []],
    },
    {
      match: ['FROM task_runtime_facts f', "f.capacity_wait_reason_code = 'plan_review_capacity_wait'"],
      result: () => [options.planReviewRows ? options.planReviewRows() : []],
    },
    {
      match: ['FROM project_model_selection'],
      result: () => [[{ model: 'qwen4-35b-a3b', provider: 'vllm' }]],
    },
    { match: ['SET capacity_wait_phase = NULL'], result: () => [{ affectedRows: 1 }] },
    { match: ['SET capacity_wait_retry_at = DATE_ADD(NOW(), INTERVAL 2 MINUTE)'], result: () => [{ affectedRows: 1 }] },
    { match: ['SET capacity_wait_alert_at = NOW()'], result: () => [{ affectedRows: 1 }] },
  ]
  const connRoutes: Route[] = [
    { match: ['FROM motor_provider_limits'], result: () => options.providerLimits ? options.providerLimits() : [] },
    {
      match: ['AS review_count'],
      result: () => [[{
        analysis_count: 0, development_count: 0, monitor_count: 0,
        ...(options.counts ? options.counts() : { review_count: 0 }),
      }]],
    },
    {
      match: ['FROM tarefas t', 'FOR UPDATE'],
      result: () => [[{ id: 600, external_id: 'task-plan-rev-600', paused_at: null, terminal_status: null }]],
      params: p => p[0] === 600,
    },
    {
      match: ['FROM tarefas t', 'FOR UPDATE'],
      result: () => [[{ id: 500, external_id: 'task-rev-500', paused_at: null, terminal_status: null }]],
      params: p => p[0] === 500,
    },
    { match: ['COUNT(*) AS total', 'FROM motor_outbox o'], result: () => options.unfinishedReady ? options.unfinishedReady() : [[{ total: 0 }]] },
    { match: ['INSERT INTO motor_outbox'], result: () => [{ affectedRows: 1 }] },
    { match: ['UPDATE motor_execution_wait_queue'], result: () => [{ affectedRows: 0 }] },
  ]
  const { fn: poolQuery, calls: poolCalls } = router(poolRoutes)
  const { fn: connQuery, calls: connCalls } = router(connRoutes)
  const connection = {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
    query: connQuery,
  }
  const pool = { query: poolQuery, getConnection: vi.fn().mockResolvedValue(connection) } as never
  const events = { record: vi.fn().mockResolvedValue(undefined) } as never
  const reconciler = new OrphanCapacityQueueReconciler(pool, { taskEvents: events })
  return { reconciler, poolCalls, connCalls, events }
}

type ResumeResult = { resumed: number; alerts: number }

function resumeLimits(reconciler: OrphanCapacityQueueReconciler): Promise<ResumeResult> {
  return (reconciler as unknown as {
    resumeCapacityLimitWaits(): Promise<ResumeResult>
  }).resumeCapacityLimitWaits()
}

describe('OrphanCapacityQueueReconciler — espera durável capacity_wait_phase=plan_review', () => {
  it('capacidade livre → reemite wake TASK_READY_FOR_PROGRAMMING com cadeia MONITOR, limpa fact residual e aplica damping 2min', async () => {
    const h = buildHarness({
      planReviewRows: () => [planReviewWaiter()],
      providerLimits: () => [[{ limite_analises: 2, limite_desenvolvimento: 2, limite_revisoes: 1, limite_execucao_total: 4 }]],
      counts: () => ({ review_count: 0 }),
    })
    const res = await resumeLimits(h.reconciler)
    expect(res).toEqual({ resumed: 1, alerts: 0 })

    // Seleção inclui guardas de exclusão (terminal, pausada, bloqueio aberto, damping)
    const selectCall = findCall(h.poolCalls, "f.capacity_wait_phase = 'plan_review'")
    expect(selectCall).toBeDefined()
    expect(selectCall!.sql).toContain("f.capacity_wait_reason_code = 'plan_review_capacity_wait'")
    expect(selectCall!.sql).toContain('f.terminal_status IS NULL')
    expect(selectCall!.sql).toContain('t.paused_at IS NULL')
    expect(selectCall!.sql).toContain('NOT EXISTS (SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL)')
    expect(selectCall!.sql).toContain('(f.capacity_wait_retry_at IS NULL OR f.capacity_wait_retry_at <= NOW())')

    // Reavaliação usa cadeia MONITOR e domínio review_count
    const modelCall = findCall(h.poolCalls, 'FROM project_model_selection')
    expect(modelCall?.params).toEqual([7, 'MONITOR'])
    expect(findCall(h.connCalls, 'AS review_count')).toBeDefined()

    // Wake reemitido + fact residual limpo com guarda + damping 2min
    expect(findCall(h.connCalls, 'INSERT INTO motor_outbox')).toBeDefined()
    const clearCall = findCall(h.poolCalls, 'SET capacity_wait_phase = NULL')
    expect(clearCall).toBeDefined()
    expect(clearCall!.sql).toContain("capacity_wait_phase = 'plan_review'")
    expect(clearCall!.sql).toContain('capacity_wait_retry_at = DATE_ADD(NOW(), INTERVAL 2 MINUTE)')
    expect(clearCall!.params).toEqual([600, 'plan_review_capacity_wait'])

    expect((h.events as { record: ReturnType<typeof vi.fn> }).record).toHaveBeenCalledWith(
      'task-plan-rev-600',
      'plan_review_capacity_resumed',
      'motor',
      expect.objectContaining({ reasonCode: 'plan_review_capacity_wait' }),
    )
  })

  it('comando já pendente no outbox → deduplica (não insere novo wake nem limpa fact)', async () => {
    const h = buildHarness({
      planReviewRows: () => [planReviewWaiter()],
      unfinishedReady: () => [[{ total: 1 }]],
    })
    const res = await resumeLimits(h.reconciler)
    expect(res).toEqual({ resumed: 0, alerts: 0 })
    expect(findCall(h.connCalls, 'INSERT INTO motor_outbox')).toBeUndefined()
    expect(findCall(h.poolCalls, 'SET capacity_wait_phase = NULL')).toBeUndefined()
  })

  it('sem capacidade após 30min → emite alerta durável único; com alert_at já gravado não reemite', async () => {
    const oldSince = new Date(Date.now() - 35 * 60_000)
    const h1 = buildHarness({
      planReviewRows: () => [planReviewWaiter({ wait_since: oldSince })],
      providerLimits: () => [[{ limite_analises: 2, limite_desenvolvimento: 2, limite_revisoes: 1, limite_execucao_total: 4 }]],
      counts: () => ({ review_count: 1 }),
    })
    const res1 = await resumeLimits(h1.reconciler)
    expect(res1).toEqual({ resumed: 0, alerts: 1 })
    const alertCall = findCall(h1.poolCalls, 'SET capacity_wait_alert_at = NOW()')
    expect(alertCall).toBeDefined()
    expect(alertCall!.sql).toContain("'plan_review_capacity_wait'")
    expect(findCall(h1.connCalls, 'INSERT INTO motor_outbox')).toBeUndefined()

    const h2 = buildHarness({
      planReviewRows: () => [planReviewWaiter({ wait_since: oldSince, alert_at: new Date() })],
      providerLimits: () => [[{ limite_analises: 2, limite_desenvolvimento: 2, limite_revisoes: 1, limite_execucao_total: 4 }]],
      counts: () => ({ review_count: 1 }),
    })
    const res2 = await resumeLimits(h2.reconciler)
    expect(res2).toEqual({ resumed: 0, alerts: 0 })
    expect(findCall(h2.poolCalls, 'SET capacity_wait_alert_at = NOW()')).toBeUndefined()
  })

  it('não interfere com waits review (cadeia ANALYST e evento review_capacity_resumed preservados)', async () => {
    const h = buildHarness({
      reviewRows: () => [{
        tarefa_id: 500, projeto_id: 7, requested_at: null, status: 'waiting',
        task_external_id: 'task-rev-500',
        wait_since: new Date(), retry_at: null, alert_at: null,
        wait_phase: 'review', wait_provider: 'vllm', reason_code: 'review_capacity_wait',
      }],
      planReviewRows: () => [],
      providerLimits: () => [[{ limite_analises: 2, limite_desenvolvimento: 2, limite_revisoes: 1, limite_execucao_total: 4 }]],
      counts: () => ({ review_count: 0 }),
    })
    const res = await resumeLimits(h.reconciler)
    expect(res).toEqual({ resumed: 1, alerts: 0 })
    const modelCall = findCall(h.poolCalls, 'FROM project_model_selection')
    expect(modelCall?.params).toEqual([7, 'ANALYST'])
    expect((h.events as { record: ReturnType<typeof vi.fn> }).record).toHaveBeenCalledWith(
      'task-rev-500',
      'review_capacity_resumed',
      'motor',
      expect.objectContaining({ reasonCode: 'review_capacity_wait' }),
    )
  })
})
