// @vitest-environment node
// ---------------------------------------------------------------------------
// postdeploy-bf66d649 / subtarefa 3 — retomada level-triggered das esperas de
// capacidade da REVISÃO DE PLANO (`capacity_wait_phase = 'plan_review'`) no
// OrphanCapacityQueueReconciler. Contrato: wake `TASK_RESUME_REQUESTED` roteado
// ao TaskCoordinator com o MESMO `analysis_execution_id` persistido no fato
// (ST1); NUNCA TASK_READY_FOR_PROGRAMMING (esse é o wake do desenvolvimento,
// via requeueCapacityWait). Escopo `project` reavalia via
// planReviewProjectCapacityDecision; escopo provider mantém a cadeia MONITOR.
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
    tarefa_id: 600, projeto_id: 7, project_slug: 'projeto-demo', requested_at: null, status: 'waiting',
    task_external_id: 'task-plan-rev-600',
    wait_since: new Date(), retry_at: null, alert_at: null,
    wait_phase: 'plan_review', wait_provider: 'vllm', reason_code: 'plan_review_capacity_wait',
    limit_scope: null, analysis_execution_id: 'exec-analyze-task-plan-rev-600-attempt-1',
    ...overrides,
  }
}

interface HarnessOptions {
  planReviewRows?: () => unknown[]
  reviewRows?: () => unknown[]
  providerLimits?: () => unknown[]
  counts?: () => Record<string, number>
  unfinishedReady?: () => unknown[]
  /** Contagem de subtarefas da tarefa (fallback sem identity). */
  subtaskCount?: () => unknown[]
  /** Resume pendente/em processamento no outbox (dedupe ST1). */
  pendingResume?: () => unknown[]
  /** Decisão de capacidade do escopo project (`motor.max_workers_per_project`). */
  projectCapacity?: () => unknown[][] | undefined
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
    // Escopo project da revisão de plano (subtarefa 3): limite + contagens.
    {
      match: ["WHERE chave = 'motor.max_workers_per_project' LIMIT 1"],
      params: p => options.projectCapacity !== undefined,
      result: () => [[{ limite: 2 }]],
    },
    {
      match: ['AS active_subtasks'],
      params: p => options.projectCapacity !== undefined,
      result: () => [options.projectCapacity ? options.projectCapacity() : [[{ active_subtasks: 0, active_reviews: 0 }]]],
    },
    { match: ['FROM project_model_selection'], result: () => [[{ model: 'qwen4-35b-a3b', provider: 'vllm' }]] },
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
    // Contagem de subtarefas (fallback sem identity do wake).
    { match: ['SELECT COUNT(*) AS total FROM subtarefas WHERE tarefa_id = ?'], result: () => options.subtaskCount ? options.subtaskCount() : [[{ total: 1 }]] },
    // Dedupe ST1: resume pendente/em processamento no outbox. Precisa vir ANTES
    // da rota genérica de motor_outbox abaixo.
    { match: ["o.type = 'TASK_RESUME_REQUESTED'"], result: () => options.pendingResume ? options.pendingResume() : [[{ total: 0 }]] },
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
  it('capacidade livre → wake TASK_RESUME_REQUESTED com o executionId persistido (ST1), limpa fact residual e aplica damping 2min', async () => {
    const h = buildHarness({
      planReviewRows: () => [planReviewWaiter()],
      providerLimits: () => [[{ limite_analises: 2, limite_desenvolvimento: 2, limite_revisoes: 1, limite_execucao_total: 4 }]],
      counts: () => ({ review_count: 0 }),
    })
    const res = await resumeLimits(h.reconciler)
    expect(res).toEqual({ resumed: 1, alerts: 0 })

    // Seleção inclui guardas de exclusão (terminal, pausada, bloqueio aberto, damping)
    // e os campos do contrato ST1/escopo.
    const selectCall = findCall(h.poolCalls, "f.capacity_wait_phase = 'plan_review'")
    expect(selectCall).toBeDefined()
    expect(selectCall!.sql).toContain("f.capacity_wait_reason_code = 'plan_review_capacity_wait'")
    expect(selectCall!.sql).toContain('f.terminal_status IS NULL')
    expect(selectCall!.sql).toContain('t.paused_at IS NULL')
    expect(selectCall!.sql).toContain('NOT EXISTS (SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL)')
    expect(selectCall!.sql).toContain('(f.capacity_wait_retry_at IS NULL OR f.capacity_wait_retry_at <= NOW())')
    expect(selectCall!.sql).toContain('f.analysis_execution_id')
    expect(selectCall!.sql).toContain('f.capacity_wait_limit_scope AS limit_scope')

    // Reavaliação usa cadeia MONITOR e domínio review_count (escopo provider legado)
    const modelCall = findCall(h.poolCalls, 'FROM project_model_selection')
    expect(modelCall?.params).toEqual([7, 'MONITOR'])
    expect(findCall(h.connCalls, 'AS review_count')).toBeDefined()

    // Wake reemitido é TASK_RESUME_REQUESTED — NUNCA TASK_READY_FOR_PROGRAMMING.
    const insertCall = findCall(h.connCalls, 'INSERT INTO motor_outbox')
    expect(insertCall).toBeDefined()
    const outboxParams = insertCall!.params as unknown[]
    expect(outboxParams[0]).toMatch(/[0-9a-f-]{36}/i) // messageId uuid
    expect(outboxParams[1]).toBe('TASK_RESUME_REQUESTED')
    expect(outboxParams[2]).toBe('motor.commands')
    expect(outboxParams[3]).toBe('task-plan-rev-600')
    // ST1: executionId da mensagem = o MESMO persistido no fato.
    expect(outboxParams[4]).toBe('exec-analyze-task-plan-rev-600-attempt-1')
    const payload = JSON.parse(String(outboxParams[5])) as Record<string, unknown>
    expect(payload.reason).toBe('orphaned_session_cleanup')
    expect(payload.waitReason).toBe('plan_review_capacity_wait')

    // Fact residual limpo com guarda de fase/motivo + damping 2min.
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

  it('resume pendente no outbox (TASK_RESUME_REQUESTED) → deduplica (não insere novo wake nem limpa fact)', async () => {
    const h = buildHarness({
      planReviewRows: () => [planReviewWaiter()],
      pendingResume: () => [[{ total: 1 }]],
      providerLimits: () => [[{ limite_analises: 2, limite_desenvolvimento: 2, limite_revisoes: 1, limite_execucao_total: 4 }]],
      counts: () => ({ review_count: 0 }),
    })
    const res = await resumeLimits(h.reconciler)
    expect(res).toEqual({ resumed: 0, alerts: 0 })
    // A consulta de dedupe foi feita e nenhum INSERT/wake/limpeza ocorreu.
    expect(findCall(h.connCalls, "o.type = 'TASK_RESUME_REQUESTED'")).toBeDefined()
    const insertCalls = h.connCalls.filter(q => q.sql.includes('INSERT INTO motor_outbox'))
    expect(insertCalls.length).toBe(0)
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

  it('não interfere com waits review (wake TASK_READY_FOR_PROGRAMMING e evento review_capacity_resumed preservados)', async () => {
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
    // O wake da revisão continua sendo o canônico do desenvolvimento.
    const insertCall = findCall(h.connCalls, 'INSERT INTO motor_outbox')
    expect(insertCall).toBeDefined()
    expect((insertCall!.params as unknown[])[1]).toBe('TASK_READY_FOR_PROGRAMMING')
    expect((h.events as { record: ReturnType<typeof vi.fn> }).record).toHaveBeenCalledWith(
      'task-rev-500',
      'review_capacity_resumed',
      'motor',
      expect.objectContaining({ reasonCode: 'review_capacity_wait' }),
    )
  })

  it("escopo project reavalia via planReviewProjectCapacityDecision (não pelo domínio DEV)", async () => {
    // Contagem saturada no domínio provider/DEV não importa; quem decide é a
    // decisão de projeto (limit=2, ativos=2 → sem vaga).
    const h = buildHarness({
      planReviewRows: () => [planReviewWaiter({ limit_scope: 'project' })],
      projectCapacity: () => [[{ active_subtasks: 1, active_reviews: 1 }]],
      providerLimits: () => [[{ limite_analises: 9, limite_desenvolvimento: 9, limite_revisoes: 9, limite_execucao_total: 9 }]],
      counts: () => ({ review_count: 0 }),
    })
    const res = await resumeLimits(h.reconciler)
    expect(res).toEqual({ resumed: 0, alerts: 0 })
    // A decisão de projeto foi consultada (limite + contagens por slug).
    const limitCall = findCall(h.poolCalls, "WHERE chave = 'motor.max_workers_per_project' LIMIT 1")
    expect(limitCall).toBeDefined()
    const countCall = findCall(h.poolCalls, 'AS active_subtasks')
    expect(countCall?.params).toEqual(['projeto-demo', 'projeto-demo'])
    // Nenhuma cadeia MONITOR nem wake — a espera permanece.
    expect(findCall(h.connCalls, 'INSERT INTO motor_outbox')).toBeUndefined()

    // Com vaga liberada (ativos=1 < limite=2), o wake ST1 sai normalmente.
    const h2 = buildHarness({
      planReviewRows: () => [planReviewWaiter({ limit_scope: 'project' })],
      projectCapacity: () => [[{ active_subtasks: 0, active_reviews: 1 }]],
      providerLimits: () => [[{ limite_analises: 9, limite_desenvolvimento: 9, limite_revisoes: 9, limite_execucao_total: 9 }]],
      counts: () => ({ review_count: 0 }),
    })
    const res2 = await resumeLimits(h2.reconciler)
    expect(res2).toEqual({ resumed: 1, alerts: 0 })
    const insertCall = findCall(h2.connCalls, 'INSERT INTO motor_outbox')
    expect(insertCall).toBeDefined()
    expect((insertCall!.params as unknown[])[1]).toBe('TASK_RESUME_REQUESTED')
    expect((insertCall!.params as unknown[])[4]).toBe('exec-analyze-task-plan-rev-600-attempt-1')
  })

  it('sem analysis_execution_id e sem subtasks → suprimite wake com alerta durável (nunca mensagem vazia)', async () => {
    const h = buildHarness({
      planReviewRows: () => [planReviewWaiter({ analysis_execution_id: null })],
      subtaskCount: () => [[{ total: 0 }]],
      providerLimits: () => [[{ limite_analises: 2, limite_desenvolvimento: 2, limite_revisoes: 1, limite_execucao_total: 4 }]],
      counts: () => ({ review_count: 0 }),
    })
    const res = await resumeLimits(h.reconciler)
    expect(res).toEqual({ resumed: 0, alerts: 0 })
    // Nenhum INSERT no outbox; evento de supressão registrado.
    expect(findCall(h.connCalls, 'INSERT INTO motor_outbox')).toBeUndefined()
    expect(findCall(h.poolCalls, 'SET capacity_wait_phase = NULL')).toBeUndefined()
    expect((h.events as { record: ReturnType<typeof vi.fn> }).record).toHaveBeenCalledWith(
      'task-plan-rev-600',
      'plan_review_resume_suppressed_no_identity',
      'motor',
      expect.objectContaining({ reasonCode: 'plan_review_capacity_wait' }),
    )

    // Com subtasks existentes o fallback mantém o comando atual (wake sai sem
    // executionId sintético — a mensagem leva o vazio e o coordinator rejeita
    // com gate próprio; aqui validamos apenas que NÃO é suprimido nem alerta).
    const h2 = buildHarness({
      planReviewRows: () => [planReviewWaiter({ analysis_execution_id: null })],
      subtaskCount: () => [[{ total: 3 }]],
      providerLimits: () => [[{ limite_analises: 2, limite_desenvolvimento: 2, limite_revisoes: 1, limite_execucao_total: 4 }]],
      counts: () => ({ review_count: 0 }),
    })
    const res2 = await resumeLimits(h2.reconciler)
    expect(res2).toEqual({ resumed: 1, alerts: 0 })
    const insertCall = findCall(h2.connCalls, 'INSERT INTO motor_outbox')
    expect(insertCall).toBeDefined()
    expect((insertCall!.params as unknown[])[1]).toBe('TASK_RESUME_REQUESTED')
  })

})
