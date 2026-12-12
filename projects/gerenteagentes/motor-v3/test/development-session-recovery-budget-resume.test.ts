// @vitest-environment node
// Regressão do incidente da subtarefa 2134 (task-p16-1269, 2026-12-12):
// o reconciliador deve retomar parede de orçamento na MESMA sessão com
// contador próprio, sem queimar o protocolo de conclusão nem requeue de modelo.
import { describe, expect, it, vi } from 'vitest'
import { DevelopmentSessionRecoveryReconciler } from '../src/execution/DevelopmentSessionRecoveryReconciler.js'

const COMPACTION_WARNING = '⚠️ Auto-compaction could not recover this turn. I kept this conversation mapped to the current session.'

const baseRow = {
  session_id: 7,
  tarefa_id: 1269,
  task_external_id: 'task-p16-1269',
  subtarefa_id: 2134,
  session_key: 'dev-qwen4-4090-task-p16-1269-s2134',
  runtime_session_id: 'runtime-7',
  agent_id: 'programador-senior',
  model: 'vllm-4090/qwen4-35b-a3b-4090',
  execution_id: 'exec-1269',
  baseline_run_id: 90,
  subtask_status: 'running',
  completion_nudge_count: 0,
  completion_nudged_at: null,
  budget_resume_count: 0,
  no_progress_touch_count: 0,
}

function setup(status: Record<string, unknown>, overrides: Record<string, unknown> = {}, row = baseRow) {
  const pool = {
    query: vi.fn()
      .mockResolvedValueOnce([[row]]) // SELECT de recuperação
      .mockResolvedValueOnce([{ affectedRows: 1 }]) // claim da retomada
      .mockResolvedValue([[]]),
  }
  const repository = {
    requeueInterruptedExecution: vi.fn().mockResolvedValue({ messageId: 'retry-1' }),
    reopenTimedOutExecutionForRecovery: vi.fn().mockResolvedValue(true),
    blockIncompleteDevelopmentSession: vi.fn().mockResolvedValue(undefined),
    claimPendingExecutionForRecovery: vi.fn().mockResolvedValue(true),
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
    { taskEvents: events as never, ...overrides },
  )
  return { reconciler, pool, repository, consumer, consoleApi, adapter, events }
}

function sqlCalls(pool: { query: ReturnType<typeof vi.fn> }): string[] {
  return pool.query.mock.calls.map(call => String(call[0]))
}

describe('DevelopmentSessionRecoveryReconciler — retomada por parede de orçamento (2134)', () => {
  it('retoma na mesma sessão quando a resposta é o aviso de compactação (caso 3329)', async () => {
    const { reconciler, pool, adapter, events, repository } = setup({ isComplete: true, lastResponse: COMPACTION_WARNING })

    await reconciler.reconcile()

    expect(adapter.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'runtime-7',
      message: expect.stringContaining('parede de contexto'),
    }))
    expect(sqlCalls(pool).some(sql => sql.includes('budget_resume_count=budget_resume_count+1'))).toBe(true)
    // Não confunde com violação de protocolo: nudge de conclusão intocado.
    expect(sqlCalls(pool).some(sql => sql.includes('completion_nudge_count=completion_nudge_count+1'))).toBe(false)
    expect(events.record).toHaveBeenCalledWith('task-p16-1269', 'development_budget_resume', 'motor', expect.objectContaining({ signature: 'context_compaction' }))
    expect(repository.blockIncompleteDevelopmentSession).not.toHaveBeenCalled()
    expect(repository.requeueInterruptedExecution).not.toHaveBeenCalled()
  })

  it('retoma quando o Console expõe finishReason=length sem marcador (caso 3330)', async () => {
    const { reconciler, adapter, events } = setup({
      isComplete: true,
      lastResponse: 'Agora tenho o mapa completo. Vou escrever a suíte funcional E2E da subtarefa 7:',
      finishReason: 'length',
    })

    await reconciler.reconcile()

    expect(adapter.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('limite de tokens de saída'),
    }))
    expect(events.record).toHaveBeenCalledWith('task-p16-1269', 'development_budget_resume', 'motor', expect.objectContaining({ signature: 'output_limit' }))
  })

  it('timeout de run reportado como falha vira retomada, não requeue de modelo (caso 3331)', async () => {
    const { reconciler, repository, adapter, events } = setup({ isFailed: true, error: 'Run falhou: Request timed out after 3600s' })

    await reconciler.reconcile()

    expect(repository.requeueInterruptedExecution).not.toHaveBeenCalled()
    expect(adapter.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('limite de tempo do Gateway'),
    }))
    expect(events.record).toHaveBeenCalledWith('task-p16-1269', 'development_budget_resume', 'motor', expect.objectContaining({ signature: 'run_timeout' }))
  })

  it('esgotar o orçamento de retomadas bloqueia com diagnóstico honesto da parede', async () => {
    const exhaustedRow = { ...baseRow, budget_resume_count: 2 }
    const { reconciler, repository, events } = setup(
      { isFailed: true, error: 'Run falhou: Request timed out after 3600s' },
      {},
      exhaustedRow,
    )

    await reconciler.reconcile()

    expect(repository.blockIncompleteDevelopmentSession).toHaveBeenCalledWith(
      'task-p16-1269', 2134, 'exec-1269',
      expect.stringContaining('parede de orçamento'),
    )
    expect(repository.blockIncompleteDevelopmentSession).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.anything(),
      expect.stringContaining('timeout de run do Gateway'),
    )
    expect(events.record).toHaveBeenCalledWith('task-p16-1269', 'development_budget_exhausted', 'motor', expect.objectContaining({ signature: 'run_timeout' }))
  })

  it('falha de provedor continua no caminho histórico (requeue com próximo modelo)', async () => {
    const { reconciler, repository, adapter } = setup({ isFailed: true, error: 'Run falhou: HTTP 429 Too Many Requests' })

    await reconciler.reconcile()

    expect(repository.requeueInterruptedExecution).toHaveBeenCalled()
    expect(adapter.sendMessage).not.toHaveBeenCalled()
  })

  it('desconhecido sem ::DONE:: mantém o protocolo de conclusão intacto', async () => {
    const { reconciler, pool, adapter, events } = setup({ isComplete: true, lastResponse: 'Terminei a maior parte do trabalho.' })

    await reconciler.reconcile()

    expect(sqlCalls(pool).some(sql => sql.includes('completion_nudge_count=completion_nudge_count+1'))).toBe(true)
    expect(sqlCalls(pool).some(sql => sql.includes('budget_resume_count=budget_resume_count+1'))).toBe(false)
    expect(adapter.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('::DONE::'),
    }))
    expect(events.record).toHaveBeenCalledWith('task-p16-1269', 'development_completion_protocol_requested', 'motor', expect.any(Object))
  })
})
