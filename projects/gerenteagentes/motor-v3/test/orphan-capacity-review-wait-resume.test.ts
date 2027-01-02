// @vitest-environment node
// ---------------------------------------------------------------------------
// task-p2-1235/1992 — retomada level-triggered das esperas de capacidade da
// REVISÃO no OrphanCapacityQueueReconciler.
//
// A espera revisora é in-process com teto (SubtaskReviewRunner.
// acquireReviewCapacity); o fail-open não tem linha no wait-queue e, antes
// desta subtarefa, nenhum waiter visível — a retomada dependia do evento edge
// (`wakeCapacityWaiters`). Estes testes provam o caminho level-triggered:
//  (a) o waiter 'review_capacity_wait' (phase 'review') é selecionado e
//      reavaliado contra o MESMO domínio que conta leases 'review'
//      (`providerCapacityDecision` fase review, cadeia ANALYST) — sem
//      contagem paralela;
//  (b) wake canônico reemitido com damping ~2min (`capacity_wait_retry_at`),
//      deduplicado contra o outbox, SEM nenhum evento edge disparado no
//      teste (morte do publicador não starveia a espera);
//  (c) alerta durável ÚNICO após 30min (`capacity_wait_alert_at`), estendendo
//      o WHERE do padrão existente sem regressão dos motivos anteriores;
//  (d) nenhum caminho novo tranca a subtarefa: sem capacidade o round segue
//      fail-open (D2) — o reconciler apenas reacorda, nunca bloqueia.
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

function reviewWaiter(overrides: Record<string, unknown> = {}) {
  return {
    tarefa_id: 500, projeto_id: 7, requested_at: null, status: 'waiting',
    task_external_id: 'task-rev-500',
    wait_since: new Date(), retry_at: null, alert_at: null,
    wait_phase: 'review', wait_provider: 'vllm', reason_code: 'review_capacity_wait',
    ...overrides,
  }
}

interface HarnessOptions {
  reviewRows?: () => unknown[]
  providerLimits?: () => unknown[]
  counts?: () => Record<string, number>
  unfinishedReady?: () => unknown[]
}

function buildHarness(options: HarnessOptions = {}) {
  // A lista de waiters de LIMITES (dev/analysis) fica vazia — este arquivo
  // cobre apenas o ramo novo; a regressão do ramo original vive em
  // capacity-wake-level-triggered-1204.test.ts / provider-chain-*.
  const poolRoutes: Route[] = [
    { match: ["IN ('provider_limit', 'global_limit', 'project_limit')"], result: () => [[]] },
    {
      match: ['FROM task_runtime_facts f', "f.capacity_wait_reason_code = 'review_capacity_wait'"],
      result: () => [options.reviewRows ? options.reviewRows() : []],
    },
    {
      match: ['FROM project_model_selection'],
      result: () => [[{ model: 'qwen4-35b-a3b', provider: 'vllm' }]],
    },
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
    { match: ['FROM tarefas t', 'FOR UPDATE'], result: () => [[{ id: 500, external_id: 'task-rev-500', paused_at: null, terminal_status: null }]] },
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

describe('waiter de revisão é reavaliado contra o domínio que conta leases review (sem contagem paralela)', () => {
  it('capacidade livre → wake TASK_READY reemitido + damping 2min, sem nenhum evento edge', async () => {
    let first = true
    const { reconciler, poolCalls, connCalls, events } = buildHarness({
      reviewRows: () => {
        if (first) { first = false; return [reviewWaiter()] }
        return []
      },
      // limite de revisões 1 com review_count 0 → cota livre AGORA (alguém
      // liberou a vaga sem publicar evento — exatamente o cenário do
      // incidente 2026-12-04 aplicado à fase review).
      providerLimits: () => [[{
        limite_execucao_total: null, limite_analises: null,
        limite_desenvolvimento: null, limite_revisoes: 1,
      }]],
      counts: () => ({ review_count: 0 }),
    })

    const summary = await resumeLimits(reconciler)
    expect(summary).toEqual({ resumed: 1, alerts: 0 })

    // (a) mesma fonte de verdade: providerCapacityDecision consultou limites e
    // a contagem que JÁ inclui review_count — e apenas uma vez por candidato
    // (nenhuma query paralela de contagem de revisão foi criada).
    expect(connCalls.filter(c => c.sql.includes('FROM motor_provider_limits'))).toHaveLength(1)
    expect(connCalls.filter(c => c.sql.includes('AS review_count'))).toHaveLength(1)
    // Cadeia da REVISÃO = ANALYST do projeto (D4), não DEV.
    const chainCall = findCall(poolCalls, 'FROM project_model_selection')
    expect(chainCall).toBeDefined()
    expect(chainCall!.params).toContain('ANALYST')

    // (b) wake canônico reemitido via outbox com reason de capacidade.
    const outbox = findCall(connCalls, 'INSERT INTO motor_outbox')
    expect(outbox).toBeDefined()
    expect(outbox!.params.some(p => String(p).includes('capacity_available'))).toBe(true)
    // Damping no padrão existente: próxima reavaliação só após ~2min.
    const damping = findCall(poolCalls, 'SET capacity_wait_retry_at = DATE_ADD(NOW(), INTERVAL 2 MINUTE)')
    expect(damping).toBeDefined()
    expect(damping!.params).toContain(500)
    // Evento de auditoria do wake revisor.
    expect(events.record).toHaveBeenCalled()
    expect(JSON.stringify(events.record.mock.calls)).toContain('review_capacity_resumed')

    // Level-triggered comprovado estruturalmente: NENHUM publicador de wake
    // foi chamado neste teste — o reconciler sozinho reavaliou e reacordou.
    // Ciclo seguinte (fila já com damping/sem linhas prontas) não re-wakeia.
    const second = await resumeLimits(reconciler)
    expect(second.resumed).toBe(0)
    expect(connCalls.filter(c => c.sql.includes('INSERT INTO motor_outbox'))).toHaveLength(1)
  })

  it('cota ainda saturada por leases review → SEM wake (D2: nada tranca), alerta único após 30min', async () => {
    const longAgo = new Date(Date.now() - 40 * 60_000)
    let alertFired = false
    const { reconciler, poolCalls, connCalls } = buildHarness({
      reviewRows: () => [reviewWaiter({ wait_since: longAgo, alert_at: alertFired ? new Date() : null })],
      providerLimits: () => [[{
        limite_execucao_total: null, limite_analises: null,
        limite_desenvolvimento: null, limite_revisoes: 1,
      }]],
      // A vaga de revisão está ocupada (lease 'review' vivo) → decision
      // indisponível. Se a propagação da fase estivesse errada (ex.:
      // 'development'), a decisão compararia development_count=0 e acordaria
      // às cegas — este caso trava o espelhamento review→fase review.
      counts: () => ({ review_count: 1 }),
    })

    const first = await resumeLimits(reconciler)
    expect(first).toEqual({ resumed: 0, alerts: 1 })
    // Sem wake, sem damping — apenas o alerta durável (relógio de 30min).
    expect(connCalls.some(c => c.sql.includes('INSERT INTO motor_outbox'))).toBe(false)
    expect(poolCalls.some(c => c.sql.includes('SET capacity_wait_retry_at = DATE_ADD'))).toBe(false)
    const alertUpdate = findCall(poolCalls, 'SET capacity_wait_alert_at = NOW()')
    expect(alertUpdate).toBeDefined()
    // WHERE estendido cobre o motivo da revisão SEM perder os motivos
    // existentes (padrão maybeAlertProlongedLimitWait). 'deploy_swap' entrou na
    // lista com o gate de janela de swap (task-p2-1272/2121); 'urgent_in_flight'
    // com o gate de urgente em voo (task-p2-1278/2155) — espera longa por
    // urgência também merece alerta durável único.
    expect(alertUpdate!.sql).toContain("IN ('provider_limit', 'global_limit', 'project_limit', 'review_capacity_wait', 'plan_review_capacity_wait', 'deploy_swap', 'urgent_in_flight')")
    expect(alertUpdate!.params).toContain(500)
    alertFired = true

    // Alerta ÚNICO: com alert_at persistido, o ciclo seguinte não re-alerta.
    const second = await resumeLimits(reconciler)
    expect(second).toEqual({ resumed: 0, alerts: 0 })
    expect(poolCalls.filter(c => c.sql.includes('SET capacity_wait_alert_at = NOW()'))).toHaveLength(1)
  })

  it('wake deduplicado: comando ready inacabado no outbox → nenhum re-wake, nenhum damping', async () => {
    const { reconciler, poolCalls, connCalls, events } = buildHarness({
      reviewRows: () => [reviewWaiter()],
      providerLimits: () => [[]], // sem linha de limite → cota livre
      unfinishedReady: () => [[{ total: 1 }]],
    })

    const summary = await resumeLimits(reconciler)
    expect(summary).toEqual({ resumed: 0, alerts: 0 })
    expect(connCalls.some(c => c.sql.includes('INSERT INTO motor_outbox'))).toBe(false)
    expect(poolCalls.some(c => c.sql.includes('SET capacity_wait_retry_at = DATE_ADD'))).toBe(false)
    expect(events.record).not.toHaveBeenCalled()
  })

  it('lista sem linhas de revisão → zero efeitos (paridade: nenhum query de wake)', async () => {
    const { reconciler, connCalls, events } = buildHarness({ reviewRows: () => [] })
    const summary = await resumeLimits(reconciler)
    expect(summary).toEqual({ resumed: 0, alerts: 0 })
    expect(connCalls.some(c => c.sql.includes('INSERT INTO motor_outbox'))).toBe(false)
    expect(events.record).not.toHaveBeenCalled()
  })
})

describe('regressão zero do ramo original', () => {
  it('a listagem de limites continua exigindo o trio exato (sem review no IN) — seleção de revisão é ramo separado', async () => {
    const { reconciler, poolCalls } = buildHarness({ reviewRows: () => [] })
    await resumeLimits(reconciler)
    const mainListing = findCall(poolCalls, 'FROM motor_execution_wait_queue q', "IN ('provider_limit', 'global_limit', 'project_limit')")
    expect(mainListing).toBeDefined()
    // O substring canônico do harness 1204 (fecha com `')` após project_limit)
    // permanece intacto — estender o IN da lista original era proibido.
    expect(mainListing!.sql).toContain("IN ('provider_limit', 'global_limit', 'project_limit')")
    expect(mainListing!.sql).not.toContain('review_capacity_wait')
  })
})
