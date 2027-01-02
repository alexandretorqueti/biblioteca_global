// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { DevelopmentSessionRecoveryReconciler } from '../src/execution/DevelopmentSessionRecoveryReconciler.js'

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
  completion_nudge_count: 0,
  completion_nudged_at: null,
  no_progress_touch_count: 0,
}

function setup(status: Record<string, unknown>, recoveryRow = row, config: Record<string, unknown> = {}) {
  const pool = { query: vi.fn().mockResolvedValue([[]]).mockResolvedValueOnce([[recoveryRow]]) }
  const repository = {
    requeueInterruptedExecution: vi.fn().mockResolvedValue({ messageId: 'retry-1' }),
    reopenTimedOutExecutionForRecovery: vi.fn().mockResolvedValue(true),
    blockIncompleteDevelopmentSession: vi.fn().mockResolvedValue(undefined),
    claimPendingExecutionForRecovery: vi.fn().mockResolvedValue(true),
  }
  const consumer = { recoverCompletedSession: vi.fn().mockResolvedValue(undefined) }
  const consoleApi = { getSessionStatus: vi.fn().mockResolvedValue(status) }
  const adapter = { attachSession: vi.fn(), isLocallyOwned: vi.fn().mockReturnValue(false), sendMessage: vi.fn().mockResolvedValue(undefined) }
  const events = { record: vi.fn().mockResolvedValue(undefined) }
  const reconciler = new DevelopmentSessionRecoveryReconciler(
    pool as never, repository as never, consumer as never, consoleApi as never, adapter as never, { taskEvents: events as never, ...config },
  )
  return { reconciler, pool, repository, consumer, consoleApi, adapter, events }
}

describe('DevelopmentSessionRecoveryReconciler', () => {
  it('mantém a mesma sessão quando o run ainda está ativo', async () => {
    const { reconciler, pool, consumer, repository, adapter } = setup({
      isComplete: false, activity: { repeatedToolCalls: 0, hasNewActivity: true },
    })

    await reconciler.reconcile()

    expect(adapter.attachSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'runtime-7' }))
    expect(consumer.recoverCompletedSession).not.toHaveBeenCalled()
    expect(repository.requeueInterruptedExecution).not.toHaveBeenCalled()
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('last_activity_at=NOW()'), [7])
  })

  it('processa a resposta concluída e retorna ao fluxo normal', async () => {
    const { reconciler, consumer, repository } = setup({ isComplete: true, lastResponse: 'Concluído ::DONE::' })

    await reconciler.reconcile()

    expect(consumer.recoverCompletedSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'runtime-7', sessionKey: row.session_key, baselineRunId: 88,
      response: 'Concluído ::DONE::',
    }))
    expect(repository.requeueInterruptedExecution).not.toHaveBeenCalled()
  })

  it('roteia uma sessão baseline_fix concluída ao pós-processamento de baseline, não ao DEV', async () => {
    const baseline = { ...row, purpose: 'baseline_fix' as const, session_key: 'analysis-baseline-fix-terra-task-p2-905-s1219' }
    const { reconciler, consumer } = setup({ isComplete: true, lastResponse: 'Baseline corrigido ::DONE::' }, baseline)
    ;(consumer as Record<string, unknown>).recoverBaselineFixSession = vi.fn().mockResolvedValue(undefined)

    await reconciler.reconcile()

    expect((consumer as Record<string, ReturnType<typeof vi.fn>>).recoverBaselineFixSession).toHaveBeenCalledWith(expect.objectContaining({
      response: 'Baseline corrigido ::DONE::',
    }))
    expect(consumer.recoverCompletedSession).not.toHaveBeenCalled()
  })

  it('pede ::DONE:: na mesma sessão quando ela encerra sem resposta final', async () => {
    const { reconciler, adapter, consumer, pool, events } = setup({ isComplete: true })
    pool.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM motor_agent_sessions mas')) return [[row]]
      if (sql.includes('completion_nudge_count=completion_nudge_count+1')) return [{ affectedRows: 1 }]
      return [[]]
    })

    await reconciler.reconcile()

    expect(adapter.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'runtime-7', message: expect.stringContaining('::DONE::'),
    }))
    expect(consumer.recoverCompletedSession).not.toHaveBeenCalled()
    expect(events.record).toHaveBeenCalledWith('task-p2-905', 'development_completion_protocol_requested', 'motor', expect.objectContaining({
      reason: 'missing_final_response', attempt: 1,
    }))
  })

  it('bloqueia sem criar outro DEV ao esgotar continuações sem ::DONE::', async () => {
    const exhausted = { ...row, completion_nudge_count: 2 }
    const { reconciler, repository, adapter, consumer, events } = setup({ isComplete: true, lastResponse: 'sem conclusão' }, exhausted)

    await reconciler.reconcile()

    expect(repository.blockIncompleteDevelopmentSession).toHaveBeenCalledWith(
      'task-p2-905', 1219, 'exec-905', expect.stringContaining('intervenção humana'),
    )
    expect(adapter.sendMessage).not.toHaveBeenCalled()
    expect(consumer.recoverCompletedSession).not.toHaveBeenCalled()
    expect(events.record).toHaveBeenCalledWith('task-p2-905', 'development_completion_protocol_exhausted', 'motor', expect.any(Object))
  })

  it('encerra o checkpoint e reenfileira quando a sessão falhou', async () => {
    const { reconciler, repository, consumer } = setup({ isComplete: false, isFailed: true, error: 'SESSION_FAILED' })

    await reconciler.reconcile()

    expect(repository.requeueInterruptedExecution).toHaveBeenCalledWith(
      'task-p2-905', 1219, 'exec-905', expect.stringContaining('SESSION_FAILED'),
    )
    expect(consumer.recoverCompletedSession).not.toHaveBeenCalled()
  })

  it('reassume subtarefa pending com sessão ativa e processa a conclusão', async () => {
    const pendingRow = { ...row, subtask_status: 'pending' }
    const { reconciler, repository, consumer, events } = setup({ isComplete: true, lastResponse: 'Concluído ::DONE::' }, pendingRow)

    await reconciler.reconcile()

    expect(repository.claimPendingExecutionForRecovery).toHaveBeenCalledWith(1219)
    expect(consumer.recoverCompletedSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'runtime-7', response: 'Concluído ::DONE::',
    }))
    expect(events.record).toHaveBeenCalledWith(
      'task-p2-905', 'development_pending_session_reclaimed', 'motor',
      expect.objectContaining({ subtaskId: 1219, executionId: 'exec-905' }),
    )
  })

  it('não recupera sessão pending se o claim falhar', async () => {
    const pendingRow = { ...row, subtask_status: 'pending' }
    const { reconciler, repository, consumer } = setup({ isComplete: true, lastResponse: 'Concluído ::DONE::' }, pendingRow)
    repository.claimPendingExecutionForRecovery.mockResolvedValue(false)

    await reconciler.reconcile()

    expect(repository.claimPendingExecutionForRecovery).toHaveBeenCalledWith(1219)
    expect(consumer.recoverCompletedSession).not.toHaveBeenCalled()
  })

  it('reenfileira subtarefa running antiga que caiu antes de persistir sessão', async () => {
    const { reconciler, pool, repository } = setup({ isComplete: false })
    pool.query.mockReset()
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([[{ tarefa_id: 905, task_external_id: 'task-p2-905', subtarefa_id: 1219 }]])

    await reconciler.reconcile()

    expect(repository.requeueInterruptedExecution).toHaveBeenCalledWith(
      'task-p2-905', 1219, 'orphan-dev-1219', 'running_without_persisted_session',
    )
  })

  it('fecha sessão DEV active órfã stale sem lease e libera a recuperação da subtarefa', async () => {
    const orphan = {
      ...row,
      runtime_session_id: null,
      execution_id: null,
      last_activity_at: new Date(Date.now() - 60 * 60_000),
      development_lease_alive: 0,
    }
    const { reconciler, pool, repository, events } = setup({ isComplete: false }, orphan, { staleMinutes: 35 })
    pool.query.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes('FROM motor_agent_sessions mas')) return [[orphan]]
      if (sql.includes('FROM subtarefas s')) {
        return [[{ tarefa_id: 905, task_external_id: 'task-p2-905', subtarefa_id: 1219 }]]
      }
      return [[]]
    })

    await reconciler.reconcile()

    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('SET status=?'), [
      'failed', 'development_orphan_session', 7,
    ])
    expect(events.record).toHaveBeenCalledWith(
      'task-p2-905', 'development_orphan_session_closed', 'motor',
      expect.objectContaining({ sessionId: 7, subtaskId: 1219 }),
    )
    expect(repository.requeueInterruptedExecution).toHaveBeenCalledTimes(1)
    expect(repository.requeueInterruptedExecution).toHaveBeenCalledWith(
      'task-p2-905', 1219, 'orphan-dev-1219', 'running_without_persisted_session',
    )
  })

  it('não fecha sessão órfã stale enquanto houver lease DEV viva', async () => {
    const leased = {
      ...row,
      runtime_session_id: null,
      execution_id: null,
      last_activity_at: new Date(Date.now() - 60 * 60_000),
      development_lease_alive: 1,
    }
    const { reconciler, pool, repository, events } = setup({ isComplete: false }, leased)
    await reconciler.reconcile()

    expect(pool.query).not.toHaveBeenCalledWith(expect.stringContaining('SET status=?'), expect.anything())
    expect(repository.requeueInterruptedExecution).not.toHaveBeenCalled()
    expect(events.record).not.toHaveBeenCalledWith('task-p2-905', 'development_orphan_session_closed', 'motor', expect.anything())
  })

  it('reabre timeout legado antes de processar a sessão concluída', async () => {
    const legacy = { ...row, subtask_status: 'failed' }
    const { reconciler, repository, consumer, events } = setup({ isComplete: true, lastResponse: 'Recuperado ::DONE::' }, legacy)

    await reconciler.reconcile()

    expect(repository.reopenTimedOutExecutionForRecovery).toHaveBeenCalledWith('task-p2-905', 1219)
    expect(consumer.recoverCompletedSession).toHaveBeenCalledWith(expect.objectContaining({ response: 'Recuperado ::DONE::' }))
    expect(events.record).toHaveBeenCalledWith('task-p2-905', 'development_legacy_timeout_reopened', 'motor', expect.any(Object))
  })

  it('aborta e reenfileira somente após confirmar loop de ferramentas', async () => {
    const { reconciler, repository, consoleApi, events } = setup({
      isComplete: false, activity: { fingerprint: 'hash-da-acao', repeatedToolCalls: 5 },
    })
    consoleApi.abortSession = vi.fn().mockResolvedValue({ aborted: true })

    await reconciler.reconcile()

    expect(consoleApi.abortSession).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: row.session_key }))
    expect(repository.requeueInterruptedExecution).toHaveBeenCalledWith(
      'task-p2-905', 1219, 'exec-905', expect.stringContaining('development_session_loop_detected'),
    )
    expect(events.record).toHaveBeenCalledWith('task-p2-905', 'development_session_loop_requeued', 'motor', expect.objectContaining({ repetitions: 5 }))
  })

  it('fecha e reencaminha no teto de ciclos sem progresso', async () => {
    const { reconciler, pool, repository } = setup({ isComplete: false }, row, {
      maxNoProgressTouches: 3, noProgressAlertThreshold: 2,
    })
    let noProgressCount = 0
    pool.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM motor_agent_sessions mas')) {
        return [[{ ...row, no_progress_touch_count: noProgressCount }]]
      }
      if (sql.includes('no_progress_touch_count=no_progress_touch_count+1')) {
        noProgressCount++
        return [{ affectedRows: 1 }]
      }
      return [[]]
    })

    await reconciler.reconcile()
    await reconciler.reconcile()
    await reconciler.reconcile()

    expect(repository.requeueInterruptedExecution).toHaveBeenCalledWith(
      'task-p2-905', 1219, 'exec-905', 'development_session_no_progress_limit:3',
    )
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('SET status=?'), [
      'failed', 'development_session_no_progress_limit:3', 7,
    ])
  })

  it('zera o contador e renova o lease quando há atividade nova', async () => {
    const recoveryRow = { ...row, no_progress_touch_count: 2 }
    const { reconciler, pool } = setup({
      isComplete: false, activity: { repeatedToolCalls: 0, hasNewActivity: true },
    }, recoveryRow)

    await reconciler.reconcile()

    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('SET no_progress_touch_count=0'), [7])
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('last_activity_at=NOW()'), [7])
  })

  it('emite alerta antes de atingir o teto de ciclos sem progresso', async () => {
    const recoveryRow = { ...row, no_progress_touch_count: 1 }
    const { reconciler, events, pool } = setup({ isComplete: false }, recoveryRow, {
      maxNoProgressTouches: 4, noProgressAlertThreshold: 2,
    })

    await reconciler.reconcile()

    expect(events.record).toHaveBeenCalledWith('task-p2-905', 'development_session_touch_no_progress', 'motor', {
      sessionId: 7, subtaskId: 1219, count: 2,
    })
    expect(pool.query).not.toHaveBeenCalledWith(expect.stringContaining('last_activity_at=NOW()'), [7])
  })

  it('modelo local aplica folga derivada do piso local (>= 90 ciclos) antes de encerrar por no_progress', async () => {
    const localRow = { ...row, model: 'qwen4-35b-a3b-cpu', subtask_provider: 'llama-cpu-qwen4', no_progress_touch_count: 29 }
    const { reconciler, repository } = setup({ isComplete: false }, localRow, {
      maxNoProgressTouches: 30, noProgressAlertThreshold: 5,
    })

    await reconciler.reconcile()

    // No 30º ciclo um modelo pago já teria sofrido requeue; modelo local continua aguardando
    expect(repository.requeueInterruptedExecution).not.toHaveBeenCalled()
  })

  it('no teto de no_progress, aborta no Gateway antes de requeue; se abort falhar, RETÉM a sessão sem duplicar', async () => {
    // 1) abort falha ⇒ retém (não chama requeueInterruptedExecution)
    const rowAtLimit = { ...row, no_progress_touch_count: 2 }
    const s1 = setup({ isComplete: false }, rowAtLimit, { maxNoProgressTouches: 3, noProgressAlertThreshold: 2 })
    ;(s1.consoleApi as { abortSession?: unknown }).abortSession = vi.fn().mockResolvedValue({ aborted: false, error: 'gateway_timeout' })

    await s1.reconciler.reconcile()

    expect((s1.consoleApi as { abortSession: ReturnType<typeof vi.fn> }).abortSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: row.session_key }),
    )
    expect(s1.repository.requeueInterruptedExecution).not.toHaveBeenCalled()
    expect(s1.events.record).toHaveBeenCalledWith(
      'task-p2-905',
      'development_session_no_progress_abort_failed',
      'motor',
      expect.objectContaining({ sessionId: 7, count: 3, effectiveLimit: 3 }),
    )

    // 2) abort confirmado ⇒ prossegue com requeue
    const s2 = setup({ isComplete: false }, rowAtLimit, { maxNoProgressTouches: 3, noProgressAlertThreshold: 2 })
    ;(s2.consoleApi as { abortSession?: unknown }).abortSession = vi.fn().mockResolvedValue({ aborted: true })

    await s2.reconciler.reconcile()

    expect((s2.consoleApi as { abortSession: ReturnType<typeof vi.fn> }).abortSession).toHaveBeenCalledTimes(1)
    expect(s2.repository.requeueInterruptedExecution).toHaveBeenCalledWith(
      'task-p2-905', 1219, 'exec-905', 'development_session_no_progress_limit:3',
    )
  })

  it('re-adota a lease DEV quando sub=running sem lease viva mas sessão ativa está com laneBusy=true', async () => {
    const noLeaseRow = { ...row, development_lease_alive: 0, subtask_provider: 'vllm' }
    const { reconciler, repository, events, consumer } = setup(
      { isComplete: false, laneBusy: true, activity: { repeatedToolCalls: 0, fingerprint: 'fp-1' } },
      noLeaseRow,
    )
    ;(repository as Record<string, unknown>).registerDevelopmentLease = vi.fn().mockResolvedValue(undefined)

    await reconciler.reconcile()

    expect((repository as Record<string, ReturnType<typeof vi.fn>>).registerDevelopmentLease).toHaveBeenCalledWith(
      expect.objectContaining({
        executionId: 'exec-905',
        taskDatabaseId: 905,
        subtaskId: 1219,
        model: 'openai/gpt-terra',
        provider: 'vllm',
      }),
    )
    expect(events.record).toHaveBeenCalledWith(
      'task-p2-905',
      'development_lease_readopted',
      'motor',
      expect.objectContaining({
        sessionId: 7,
        subtaskId: 1219,
        executionId: 'exec-905',
        sessionKey: row.session_key,
        runtimeSessionId: 'runtime-7',
        reason: 'lane_busy',
      }),
    )
    expect(repository.requeueInterruptedExecution).not.toHaveBeenCalled()
    expect(consumer.recoverCompletedSession).not.toHaveBeenCalled()
  })

  it('re-adota a lease DEV quando sub=running sem lease viva mas há nova atividade explícita', async () => {
    const noLeaseRow = { ...row, development_lease_alive: 0, subtask_provider: 'vllm' }
    const { reconciler, repository, events } = setup(
      { isComplete: false, isFailed: false, activity: { repeatedToolCalls: 0, hasNewActivity: true } },
      noLeaseRow,
    )
    ;(repository as Record<string, unknown>).registerDevelopmentLease = vi.fn().mockResolvedValue(undefined)

    await reconciler.reconcile()

    expect((repository as Record<string, ReturnType<typeof vi.fn>>).registerDevelopmentLease).toHaveBeenCalledWith(
      expect.objectContaining({
        executionId: 'exec-905',
        taskDatabaseId: 905,
        subtaskId: 1219,
      }),
    )
    expect(events.record).toHaveBeenCalledWith(
      'task-p2-905',
      'development_lease_readopted',
      'motor',
      expect.objectContaining({ reason: 'explicit_new_activity' }),
    )
    expect(repository.requeueInterruptedExecution).not.toHaveBeenCalled()
  })

  it('não re-adota nem reenfileira quando sub=running JÁ possui lease viva (regressão)', async () => {
    const liveLeaseRow = { ...row, development_lease_alive: 1, subtask_provider: 'vllm' }
    const { reconciler, repository, events } = setup(
      { isComplete: false, laneBusy: true, activity: { repeatedToolCalls: 0 } },
      liveLeaseRow,
    )
    ;(repository as Record<string, unknown>).registerDevelopmentLease = vi.fn().mockResolvedValue(undefined)

    await reconciler.reconcile()

    expect((repository as Record<string, ReturnType<typeof vi.fn>>).registerDevelopmentLease).not.toHaveBeenCalled()
    expect(events.record).not.toHaveBeenCalledWith(
      'task-p2-905',
      'development_lease_readopted',
      'motor',
      expect.anything(),
    )
    expect(repository.requeueInterruptedExecution).not.toHaveBeenCalled()
  })
})
