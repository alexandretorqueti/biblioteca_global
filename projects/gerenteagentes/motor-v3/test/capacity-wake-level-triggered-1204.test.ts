// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { OrphanCapacityQueueReconciler } from '../src/execution/OrphanCapacityQueueReconciler.js'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import { DevelopmentSessionRecoveryReconciler } from '../src/execution/DevelopmentSessionRecoveryReconciler.js'

/**
 * Regressão do incidente 2026-12-04 (motor parado ~9h):
 *
 * O worker da subtarefa 1765 morreu 00:50 sem emitir liberação de vaga. O
 * `wakeCapacityWaiters` é edge-triggered — só roda quando uma execução
 * terminal libera capacidade — e os waiters `provider_limit` ficaram em
 * starvation mesmo com a vaga livre. Além disso:
 *
 * - `OrphanCapacityQueueReconciler` reavaliava apenas `model_cooldown` e
 *   `deploy_drain`; esperas por limite nunca eram reacordadas level-triggered.
 * - `ActiveExecutionSweeper` varria só fases de monitor; o lease zumbi de
 *   `development` permanecia em `motor_active_executions` para sempre.
 * - O fechamento de sessão DEV por falha/exaustão de protocolo não libe­rava
 *   o lease nem reemitia o wake.
 */

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const waitRow = (overrides: Record<string, unknown> = {}) => ({
  tarefa_id: 1200,
  projeto_id: 2,
  requested_at: new Date(Date.now() - 5 * 60_000).toISOString(),
  status: 'waiting',
  task_external_id: 'task-p2-1200',
  wait_since: new Date(Date.now() - 5 * 60_000).toISOString(),
  retry_at: null,
  alert_at: null,
  wait_phase: 'development',
  wait_provider: null,
  reason_code: 'project_limit',
  ...overrides,
})

function buildReconcilerHarness(limitRows: Array<Record<string, unknown>> = [waitRow()]) {
  const queries: Array<{ sql: string; params: unknown[]; scope: string }> = []
  const outboxInserts: unknown[][] = []
  const events: Array<{ event: string; taskId: string }> = []

  const route = (sql: string, params: unknown[], scope: string): unknown => {
    queries.push({ sql, params, scope })
    const s = sql.replace(/\s+/g, ' ').trim()
    // Etapas anteriores do ciclo — devolver vazio para isolar o passo de limite.
    if (s.includes('FROM motor_agent_sessions mas')) return [[]]
    if (s.includes('AS has_pending_subtask')) return [[]]
    if (s.includes("capacity_wait_reason_code = 'model_cooldown'") && s.startsWith('SELECT')) return [[]]
    if (s.includes("capacity_wait_reason_code = 'deploy_drain'") && s.startsWith('SELECT')) return [[]]
    if (s.includes("chave = 'deploy_drain_threshold_minutes'")) return [[]]
    if (s.includes('FROM deploy_requests dr')) return [[]]
    // Passo de limite: listagem das esperas parked por limite.
    if (s.includes("IN ('provider_limit', 'global_limit', 'project_limit')") && s.startsWith('SELECT')) return [limitRows]
    // Reavaliação de capacidade — escopo global/projeto.
    if (s.includes('motor_configuracoes') && s.includes('motor.max_workers')) {
      return [[
        { chave: 'motor.max_workers', limite: 2 },
        { chave: 'motor.max_workers_per_project', limite: 1 },
      ]]
    }
    if (s.includes('FROM subtarefas s') && s.includes("tipo = 'desenvolvimento'")) return [[{ total: 0 }]]
    if (s.includes('analysis_started_at IS NOT NULL') && s.includes('AS total')) return [[{ total: 0 }]]
    // Reavaliação de capacidade — escopo provider.
    if (s.includes('FROM motor_provider_limits WHERE provider')) return [[{
      limite_execucao_total: 1, limite_analises: null, limite_desenvolvimento: 1,
    }]]
    if (s.includes('AS analysis_count')) return [[{ analysis_count: 0, development_count: 1, monitor_count: 0 }]]
    // Transação de retomada.
    if (s.includes('FROM tarefas t') && s.includes('FOR UPDATE')) {
      return [[{ id: 1200, external_id: 'task-p2-1200', paused_at: null, terminal_status: null }]]
    }
    if (s.includes('FROM motor_outbox o') && s.includes('AS total')) return [[{ total: 0 }]]
    if (s.includes('INSERT INTO motor_outbox')) {
      outboxInserts.push(params ?? [])
      return [{ affectedRows: 1 }]
    }
    if (s.includes('SET wake_count = wake_count + 1')) return [{ affectedRows: 1 }]
    if (s.includes('capacity_wait_retry_at = DATE_ADD')) return [{ affectedRows: 1 }]
    if (s.includes('SET capacity_wait_alert_at = NOW()')) return [{ affectedRows: 1 }]
    if (s.includes('INSERT INTO motor_task_events') || s.includes('motor_eventos')) {
      const payload = params?.[1] ?? params?.[2]
      try {
        const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload
        if (parsed?.event) events.push({ event: String(parsed.event), taskId: String(params?.[0] ?? '') })
      } catch { /* evento não-JSON */ }
      return [{ affectedRows: 1 }]
    }
    return [[]]
  }

  const connection = {
    query: vi.fn().mockImplementation(async (sql: string, params?: unknown[]) => route(sql, params ?? [], 'connection')),
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
  }
  const pool = {
    query: vi.fn().mockImplementation(async (sql: string, params?: unknown[]) => route(sql, params ?? [], 'pool')),
    getConnection: vi.fn().mockResolvedValue(connection),
  } as any
  const reconciler = new OrphanCapacityQueueReconciler(pool, { cooldownAlertMs: 30 * 60_000 })
  return { reconciler, pool, connection, queries, outboxInserts, events }
}

// ---------------------------------------------------------------------------
// Correção A — retomada level-triggered de esperas por limite
// ---------------------------------------------------------------------------

describe('OrphanCapacityQueueReconciler — retomada level-triggered de esperas por limite', () => {
  it('reacorda waiter project_limit quando há vaga, com payload capacity_available e damping', async () => {
    const { reconciler, outboxInserts, queries, connection } = buildReconcilerHarness()

    const summary = await reconciler.reconcile()

    expect(summary.limitWaitsResumed).toBe(1)
    const wake = outboxInserts.find(p => p[1] === 'TASK_READY_FOR_PROGRAMMING')
    expect(wake, 'wake should be published').toBeDefined()
    expect(wake![3]).toBe('task-p2-1200')
    expect(JSON.parse(String(wake![5]))).toMatchObject({ reason: 'capacity_available', recovered: true })
    expect(connection.commit).toHaveBeenCalled()
    // damping: retry_at adiado para evitar ping-pong wake/re-park no próximo ciclo
    expect(queries.some(q => q.sql.includes('capacity_wait_retry_at = DATE_ADD'))).toBe(true)
  })

  it('não reacorda provider_limit quando o provider continua no limite', async () => {
    const { reconciler, outboxInserts } = buildReconcilerHarness([
      waitRow({ reason_code: 'provider_limit', wait_provider: 'alibaba', wait_since: new Date().toISOString() }),
    ])

    const summary = await reconciler.reconcile()

    expect(summary.limitWaitsResumed).toBe(0)
    expect(outboxInserts.filter(p => p[1] === 'TASK_READY_FOR_PROGRAMMING')).toHaveLength(0)
  })

  it('deduplica: comando TASK_READY pendente no outbox suprimem novo wake', async () => {
    const { reconciler, outboxInserts, connection } = buildReconcilerHarness()
    // override: dedupe encontra comando pendente
    outboxInserts.length = 0
    const original = connection.query.getMockImplementation()!
    connection.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const s = sql.replace(/\s+/g, ' ').trim()
      if (s.includes('FROM motor_outbox o') && s.includes('AS total')) return [[{ total: 1 }]]
      return original(sql, params)
    })

    const summary = await reconciler.reconcile()

    expect(summary.limitWaitsResumed).toBe(0)
    expect(outboxInserts.filter(p => p[1] === 'TASK_READY_FOR_PROGRAMMING')).toHaveLength(0)
  })

  it('emite alerta único durável para espera por limite prolongada', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { reconciler, queries } = buildReconcilerHarness([
        waitRow({ wait_since: new Date(Date.now() - 2 * 3600_000).toISOString() }),
      ])
      // provider/count dirão que não há vaga: contagem de DEV acima do limite
      const original = reconciler as unknown as { hasCapacityForWait: (r: unknown) => Promise<boolean> }
      vi.spyOn(original as any, 'hasCapacityForWait').mockResolvedValue(false)

      const summary = await reconciler.reconcile()

      expect(summary.limitWaitsResumed).toBe(0)
      expect(summary.limitWaitAlertsEmitted).toBe(1)
      expect(queries.some(q => q.sql.includes('SET capacity_wait_alert_at = NOW()'))).toBe(true)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('aguardando capacidade (project_limit) há 120 min'))
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('espera de análise é reavaliada contra análises ativas, não contra subtarefas DEV', async () => {
    const { reconciler, queries } = buildReconcilerHarness([
      waitRow({ reason_code: 'global_limit', wait_phase: 'analysis' }),
    ])

    await reconciler.reconcile()

    expect(queries.some(q => q.sql.includes('analysis_started_at IS NOT NULL'))).toBe(true)
    expect(queries.some(q => q.sql.includes("tipo = 'desenvolvimento'"))).toBe(false)
  })

  it('a listagem só considera esperas vivas (sem bloqueio, não pausada, retry_at vencido)', async () => {
    const { reconciler, queries } = buildReconcilerHarness([])

    await reconciler.reconcile()

    const list = queries.find(q => q.sql.includes("IN ('provider_limit', 'global_limit', 'project_limit')") && q.sql.trim().startsWith('SELECT'))
    expect(list).toBeDefined()
    expect(list!.sql).toContain('q.status = \'waiting\'')
    expect(list!.sql).toContain('t.paused_at IS NULL')
    expect(list!.sql).toContain('f.terminal_status IS NULL')
    expect(list!.sql).toContain('b.resolved_at IS NULL')
    expect(list!.sql).toContain('capacity_wait_retry_at IS NULL OR f.capacity_wait_retry_at <= NOW()')
  })
})

// ---------------------------------------------------------------------------
// Correção C — liberação de lease + wake no fechamento de sessão DEV
// ---------------------------------------------------------------------------

describe('releaseDevelopmentLeaseAndWake — liberação forçada de lease com wake', () => {
  function buildRepoHarness(affectedRows: number) {
    const calls: Array<{ sql: string; params: unknown[] }> = []
    const connection = {
      query: vi.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
        const s = sql.replace(/\s+/g, ' ').trim()
        calls.push({ sql: s, params: params ?? [] })
        if (s.startsWith('DELETE FROM motor_active_executions')) return [{ affectedRows }]
        if (s.includes('FROM motor_execution_wait_queue q') && s.includes('LIMIT 25')) {
          return [[{ tarefa_id: 1201, task_id: 'task-p2-1201' }]]
        }
        if (s.includes('INSERT INTO motor_outbox')) return [{ affectedRows: 1 }]
        if (s.includes('SET wake_count = wake_count + 1')) return [{ affectedRows: 1 }]
        return [[]]
      }),
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
    }
    const pool = { getConnection: vi.fn().mockResolvedValue(connection) } as any
    const repo = new MySqlDevelopmentExecutionRepository(pool)
    return { repo, connection, calls }
  }

  it('apaga o lease development da subtarefa e reemite o wake na mesma transação', async () => {
    const { repo, connection, calls } = buildRepoHarness(1)

    const result = await repo.releaseDevelopmentLeaseAndWake(1765)

    expect(result).toEqual({ deleted: 1, woken: 1 })
    const del = calls.find(c => c.sql.startsWith('DELETE FROM motor_active_executions'))
    expect(del!.sql).toContain("phase = 'development'")
    expect(del!.params).toEqual([1765])
    const wake = calls.find(c => c.sql.includes('INSERT INTO motor_outbox') && c.params[1] === 'TASK_READY_FOR_PROGRAMMING')
    expect(wake, 'wake must be re-emitted').toBeDefined()
    expect(wake!.params[2]).toBe('task-p2-1201')
    expect(connection.commit).toHaveBeenCalled()
    expect(connection.rollback).not.toHaveBeenCalled()
  })

  it('sem lease para apagar é no-op transacional (close canônico não duplica wake)', async () => {
    const { repo, connection, calls } = buildRepoHarness(0)

    const result = await repo.releaseDevelopmentLeaseAndWake(1765)

    expect(result).toEqual({ deleted: 0, woken: 0 })
    expect(connection.rollback).toHaveBeenCalled()
    expect(connection.commit).not.toHaveBeenCalled()
    expect(calls.some(c => c.sql.includes('INSERT INTO motor_outbox'))).toBe(false)
  })

  it('subtaskId inválido retorna zero sem tocar no banco', async () => {
    const { repo, connection } = buildRepoHarness(1)
    await expect(repo.releaseDevelopmentLeaseAndWake(0)).resolves.toEqual({ deleted: 0, woken: 0 })
    await expect(repo.releaseDevelopmentLeaseAndWake(1.5)).resolves.toEqual({ deleted: 0, woken: 0 })
    expect(connection.beginTransaction).not.toHaveBeenCalled()
  })
})

describe('DevelopmentSessionRecoveryReconciler — close libera lease e acorda waiters', () => {
  const row = {
    session_id: 7,
    tarefa_id: 905,
    task_external_id: 'task-p2-905',
    subtarefa_id: 1219,
    session_key: 'dev-gpt-terra-task-p2-905-s1219',
    runtime_session_id: 'runtime-7',
    agent_id: 'programador-senior',
    model: 'openai/gpt-terra',
    execution_id: 'exec-905',
    baseline_run_id: 88,
    subtask_status: 'running',
    completion_nudge_count: 2,
    completion_nudged_at: null,
    no_progress_touch_count: 0,
  }

  function setup(status: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
    const release = vi.fn().mockResolvedValue({ deleted: 1, woken: 2 })
    const recoveryRow = { ...row, ...overrides }
    const pool = { query: vi.fn().mockResolvedValue([[]]).mockResolvedValueOnce([[recoveryRow]]) }
    const repository = {
      requeueInterruptedExecution: vi.fn().mockResolvedValue({ messageId: 'retry-1' }),
      reopenTimedOutExecutionForRecovery: vi.fn().mockResolvedValue(true),
      blockIncompleteDevelopmentSession: vi.fn().mockResolvedValue(undefined),
      claimPendingExecutionForRecovery: vi.fn().mockResolvedValue(true),
      releaseDevelopmentLeaseAndWake: release,
    }
    const consumer = { recoverCompletedSession: vi.fn().mockResolvedValue(undefined) }
    const consoleApi = { getSessionStatus: vi.fn().mockResolvedValue(status) }
    const adapter = {
      attachSession: vi.fn(),
      isLocallyOwned: vi.fn().mockReturnValue(false),
      sendMessage: vi.fn().mockResolvedValue(undefined),
    }
    const events = { record: vi.fn().mockResolvedValue(undefined) }
    const reconciler = new DevelopmentSessionRecoveryReconciler(
      pool as never, repository as never, consumer as never, consoleApi as never, adapter as never,
      { taskEvents: events as never, maxCompletionNudges: 2 },
    )
    return { reconciler, pool, repository, consumer, consoleApi, adapter, events, release }
  }

  it('exaustão de protocolo fecha a sessão, bloqueia e libera o lease com wake', async () => {
    const { reconciler, repository, release } = setup({ isComplete: true, lastResponse: 'sem marcador nenhum' })

    await reconciler.reconcile()

    expect(repository.blockIncompleteDevelopmentSession).toHaveBeenCalled()
    expect(release).toHaveBeenCalledWith(1219)
  })

  it('sessão concluída (close canônico) também libera o lease — no-op quando já removido', async () => {
    const { reconciler, consumer, release } = setup({ isComplete: true, lastResponse: 'Pronto ::DONE::' })

    await reconciler.reconcile()

    expect(consumer.recoverCompletedSession).toHaveBeenCalled()
    expect(release).toHaveBeenCalledWith(1219)
  })

  it('falha na liberação do lease não derruba o ciclo de recuperação', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { reconciler, release } = setup({ isComplete: true, lastResponse: 'sem marcador nenhum' })
      release.mockRejectedValue(new Error('ER_LOCK_wait_timeout'))

      await expect(reconciler.reconcile()).resolves.toBeUndefined()
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Falha ao liberar lease de desenvolvimento'),
        expect.stringContaining('ER_LOCK_wait_timeout'),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('repository sem o método (mock antigo) não quebra close — degrada com warn', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { reconciler, repository } = setup({ isComplete: true, lastResponse: 'Pronto ::DONE::' })
      delete (repository as Record<string, unknown>).releaseDevelopmentLeaseAndWake

      await expect(reconciler.reconcile()).resolves.toBeUndefined()
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
})
