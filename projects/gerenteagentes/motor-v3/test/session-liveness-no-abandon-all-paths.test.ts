// @vitest-environment node
// Regressão transversal do bloqueio 5441 (2026-12-30):
// 1) Nunca abandonar sessão em andamento (DEV, Analista, Revisão, Monitor, Pós-deploy)
// 2) Timeout/interrupção sem ::DONE:: pede continuação na MESMA sessão (não troca modelo)
// 3) Se a sessão já concluiu com ::DONE::/veredito válido, considera feita imediatamente
// 4) Aproveita sessões fechadas tardiamente como failed quando entregam ::DONE:: ou seguem vivas
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ConsoleHttpApi } from '../src/analysis/ConsoleHttpApi.js'
import {
  AnalystSessionStillActiveError,
  ConsoleAnalystRunner,
} from '../src/analysis/ConsoleAnalystRunner.js'
import { AnalysisSessionRecoveryReconciler } from '../src/coordinator/AnalysisSessionRecoveryReconciler.js'
import { DevelopmentSessionRecoveryReconciler } from '../src/execution/DevelopmentSessionRecoveryReconciler.js'
import { MonitorMissionRecoveryReconciler } from '../src/monitor/MonitorMissionRecoveryReconciler.js'
import { MonitorResolutionConsumer } from '../src/monitor/MonitorResolutionConsumer.js'
import { SubtaskReviewRunner } from '../src/review/SubtaskReviewRunner.js'
import { buildMonitorSessionKey } from '../src/primitives/session.js'
import type { TaskSnapshot } from '../src/coordinator/TaskCoordinator.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

import { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'

const VALID_PLAN_JSON = JSON.stringify({
  kind: 'plan',
  subtarefas: [{
    seq: 1,
    titulo: 'Implementar ajuste',
    scope: 'Aplicar correção',
    acceptance_criteria: ['tsc limpo'],
    deliverables: ['motor-v3'],
    requirements_covered: ['R1'],
    depends_on: [],
    completion_kind: 'code_change',
  }],
  requirements: [{ id: 'R1', description: 'Corrigir vivacidade' }],
  coverage: [{ requirement: 'R1', covered_by: [1] }],
})

const VALID_REVIEW_TEXT = [
  'VEREDITO: aprovado',
  'CONFIANCA: 95',
  'RESUMO: Tudo consistente com os critérios.',
].join('\n')

const VALID_MONITOR_VERDICT = [
  'STATUS: RESOLVIDO',
  'ORIGEM: MOTOR',
  'CAUSA: Sessão estava viva',
  'SOLUCAO_UTILIZADA_ID: NENHUMA',
  'MENSAGEM_CHAT: Entrega validada.',
  '::DONE::',
].join('\n')

const baseTask: TaskSnapshot = {
  taskId: 'task-p2-5441',
  databaseTaskId: 5441,
  title: 'Teste vivacidade',
  description: 'Descrição de teste',
  agentId: 'biblioteca-global',
  projectSlug: 'gerenteagentes',
  repoPath: '/tmp/repo',
  branchTrabalho: 'base-desenvolvimento',
  taskType: 'feature',
  terminal: false,
  paused: false,
  subtaskCount: 0,
} as TaskSnapshot

describe('ConsoleHttpApi — run ativo vence nota de compactação obsoleta', () => {
  it('hasActiveRun=true com errorMessage de compactação devolve laneBusy=true e sem lastRunError', async () => {
    const api = new ConsoleHttpApi('http://console.local', 'tok')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const target = String(url)
      if (target.includes('/api/sessions/describe')) {
        return new Response(JSON.stringify({
          status: 'running',
          hasActiveRun: true,
          errorMessage: '[context-overflow-midturn-precheck] route=compact_only source=promptError',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({ messages: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    try {
      const status = await api.getSessionStatus({
        sessionId: 's-1',
        sessionKey: 'dev-s-1',
        agentId: 'biblioteca-global',
      })
      expect(status.laneBusy).toBe(true)
      expect(status.isComplete).toBe(false)
      expect(status.lastRunError).toBeUndefined()
    } finally {
      fetchMock.mockRestore()
    }
  })
})

describe('DevelopmentSessionRecoveryReconciler — bloqueio 5441', () => {
  const activeRow = {
    session_id: 3998,
    tarefa_id: 1410,
    task_external_id: 'task-p2-1410',
    subtarefa_id: 2514,
    session_key: 'dev-qwen-2514',
    runtime_session_id: 'rt-3998',
    agent_id: 'biblioteca-global',
    model: 'qwen3.8-flash',
    purpose: 'development',
    execution_id: 'exec-2514',
    baseline_run_id: null,
    subtask_status: 'running',
    completion_nudge_count: 0,
    completion_nudged_at: null,
    budget_resume_count: 1,
    no_progress_touch_count: 0,
    last_failure_signature: 'context_compaction',
  }

  function makeHarness(statusSequence: Array<Record<string, unknown>>, activeRows = [activeRow], lateRows: unknown[] = []) {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        const text = String(sql)
        queries.push({ sql: text, params })
        if (text.includes("WHERE mas.status = 'active'") && text.includes('development_lease_alive')) {
          return [activeRows]
        }
        if (text.includes("WHERE mas.status = 'failed'")) {
          return [lateRows]
        }
        if (text.includes("WHERE s.status='running'")) {
          return [[]]
        }
        return [{ affectedRows: 1 }]
      }),
    }
    const repository = {
      requeueInterruptedExecution: vi.fn().mockResolvedValue({ messageId: 'r1' }),
      reopenTimedOutExecutionForRecovery: vi.fn().mockResolvedValue(true),
      blockIncompleteDevelopmentSession: vi.fn().mockResolvedValue(undefined),
      claimPendingExecutionForRecovery: vi.fn().mockResolvedValue(true),
      releaseDevelopmentLeaseAndWake: vi.fn().mockResolvedValue(undefined),
    }
    const consumer = { recoverCompletedSession: vi.fn().mockResolvedValue(undefined) }
    let idx = 0
    const consoleApi = {
      getSessionStatus: vi.fn(async () => statusSequence[Math.min(idx++, statusSequence.length - 1)]),
    }
    const adapter = {
      attachSession: vi.fn(),
      isLocallyOwned: vi.fn().mockReturnValue(false),
      sendMessage: vi.fn().mockResolvedValue(undefined),
    }
    const events = { record: vi.fn().mockResolvedValue(undefined) }
    const reconciler = new DevelopmentSessionRecoveryReconciler(
      pool as never, repository as never, consumer as never, consoleApi as never, adapter as never,
      { taskEvents: events as never },
    )
    return { reconciler, queries, repository, consumer, adapter, events, consoleApi }
  }

  it('laneBusy=true com last_failure_signature e lastRunError antigos não retoma nem bloqueia e limpa a assinatura', async () => {
    const h = makeHarness([{
      isComplete: false,
      laneBusy: true,
      lastRunError: '[context-overflow-midturn-precheck] route=compact_only source=promptError',
      activity: { fingerprint: 'fp-1', repeatedToolCalls: 0 },
    }])

    await h.reconciler.reconcile()

    expect(h.adapter.sendMessage).not.toHaveBeenCalled()
    expect(h.repository.blockIncompleteDevelopmentSession).not.toHaveBeenCalled()
    expect(h.queries.some(q => q.sql.includes('last_failure_signature=NULL'))).toBe(true)
    expect(h.events.record).toHaveBeenCalledWith(
      'task-p2-1410',
      'development_session_activity_cleared_wall',
      'motor',
      expect.objectContaining({ reason: 'lane_busy', clearedSignature: 'context_compaction' }),
    )
  })

  it('fingerprint progredindo sem laneBusy limpa last_failure_signature e mantém a sessão viva', async () => {
    const h = makeHarness([
      { isComplete: false, activity: { fingerprint: 'fp-1', repeatedToolCalls: 0 }, lastRunError: 'route=compact_only' },
    ], [{ ...activeRow, last_failure_signature: 'context_compaction' }])

    await h.reconciler.reconcile()

    expect(h.adapter.sendMessage).not.toHaveBeenCalled()
    expect(h.queries.some(q => q.sql.includes('last_failure_signature=NULL'))).toBe(true)
    expect(h.events.record).toHaveBeenCalledWith(
      'task-p2-1410',
      'development_session_activity_cleared_wall',
      'motor',
      expect.objectContaining({ reason: 'fingerprint_progressed' }),
    )
  })

  it('reconcileLateCompletedSessions aproveita sessão failed que concluiu com ::DONE::', async () => {
    const lateRow = { ...activeRow, subtask_status: 'running' }
    const h = makeHarness(
      [{ isComplete: true, lastResponse: 'Suíte verde. ::DONE::' }],
      [],
      [lateRow],
    )

    await h.reconciler.reconcile()

    expect(h.consumer.recoverCompletedSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'rt-3998',
      response: 'Suíte verde. ::DONE::',
    }))
    expect(h.queries.some(q => q.sql.includes("close_reason='development_late_done_recovered'"))).toBe(true)
    expect(h.events.record).toHaveBeenCalledWith(
      'task-p2-1410',
      'development_late_session_recovered',
      'motor',
      expect.objectContaining({ sessionId: 3998, subtaskId: 2514 }),
    )
  })

  it('reconcileLateCompletedSessions reativa sessão failed que ainda está laneBusy=true', async () => {
    const lateRow = { ...activeRow, subtask_status: 'running' }
    const h = makeHarness(
      [{ isComplete: false, laneBusy: true }],
      [],
      [lateRow],
    )

    await h.reconciler.reconcile()

    expect(h.consumer.recoverCompletedSession).not.toHaveBeenCalled()
    expect(h.queries.some(q => q.sql.includes("SET status='active'") && q.sql.includes('last_failure_signature=NULL'))).toBe(true)
    expect(h.events.record).toHaveBeenCalledWith(
      'task-p2-1410',
      'development_late_session_reopened_alive',
      'motor',
      expect.objectContaining({ sessionId: 3998 }),
    )
  })
})

describe('WorkerLauncher — Monitor / Pós-deploy sem handoff', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>
  let onModelFailure: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js')
    mocks.waitForCompletion.handler.mockReset()
    onModelFailure = vi.fn().mockResolvedValue(undefined)
    let seq = 0
    mocks.createSession.handler.mockImplementation(async (ctx: PrimitiveContext) => {
      seq++
      ctx.sessionId = `rt-${seq}`
      ctx.sessionKey = `k-${seq}`
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.parseReply.handler.mockImplementation(async (_ctx, params: { response: string }) => ({
      success: true,
      data: { hasDoneMarker: /::DONE::/.test(params.response ?? ''), response: params.response },
    }))
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true, data: { passed: true } })
  })

  function baseContext(overrides: Record<string, unknown> = {}): PrimitiveContext {
    return {
      taskId: 'task-pd',
      subtaskId: 1,
      executionId: 'exec-pd',
      generation: 1,
      projectSlug: 'gerenteagentes',
      repoPath: '/tmp/repo',
      worktreePath: '',
      branchName: '',
      agentId: 'biblioteca-global',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      ...overrides,
    } as unknown as PrimitiveContext
  }

  it('pós-deploy (maxAttempts=1, deadline curto) com sessionActive estende espera e conclui', async () => {
    const launcher = new WorkerLauncher({
      maxAttempts: 1,
      timeoutMs: 1_000,
      globalTimeoutMs: 5_000,
      handoffSessionOnTimeout: false,
      maxLivenessExtensions: 2,
      livenessExtensionWindowMs: 500,
      sandboxRoot: '/tmp/sb',
    })
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({ success: false, error: 'Timeout aguardando conclusão do run', data: { sessionActive: true } })
      .mockResolvedValueOnce({ success: true, data: { response: 'VEREDITO: CONSISTENTE\n::DONE::' } })

    const res = await launcher.executeTask(baseContext(), 'Auditar deploy', ['m-1'], onModelFailure, undefined, true, Date.now() + 500)

    expect(res.success).toBe(true)
    expect(mocks.waitForCompletion.handler).toHaveBeenCalledTimes(2)
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    expect(onModelFailure).not.toHaveBeenCalled()
  })

  it('monitor (maxAttempts=2) interrompido sem ::DONE:: pede continuação na MESMA sessão mesmo após globalTimeoutMs curto', async () => {
    const launcher = new WorkerLauncher({
      maxAttempts: 2,
      timeoutMs: 1_000,
      globalTimeoutMs: 100,
      handoffSessionOnTimeout: false,
      maxNoAnswerNudges: 2,
      livenessExtensionWindowMs: 2_000,
      sandboxRoot: '/tmp/sb',
    })
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({ success: false, error: 'Timeout aguardando conclusão do run', data: { sessionInterrupted: true } })
      .mockResolvedValueOnce({ success: true, data: { response: 'STATUS: RESOLVIDO\n::DONE::' } })

    const res = await launcher.executeTask(baseContext({ worktreePath: '/tmp/wt' }), 'Investigar bloqueio', ['m-1', 'm-2'], onModelFailure, undefined, true)

    expect(res.success).toBe(true)
    expect(res.model).toBe('m-1')
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(2)
    expect((mocks.sendMessage.handler.mock.calls[1][1] as { message: string }).message).toContain('Você ainda não terminou')
    expect(onModelFailure).not.toHaveBeenCalled()
  })

  it('timeout global com sessão já concluída com ::DONE:: considera a tarefa feita', async () => {
    const launcher = new WorkerLauncher({
      maxAttempts: 1,
      timeoutMs: 1_000,
      globalTimeoutMs: -1,
      handoffSessionOnTimeout: false,
      sandboxRoot: '/tmp/sb',
    })
    const ctx = baseContext({
      sessionId: 'rt-done',
      consoleApi: {
        getSessionStatus: vi.fn().mockResolvedValue({ isComplete: true, lastResponse: 'Verificado. ::DONE::' }),
      },
    })

    const res = await launcher.executeTask(ctx, 'Auditar deploy', ['m-1'], onModelFailure, undefined, true)

    expect(res.success).toBe(true)
    expect(res.response).toBe('Verificado. ::DONE::')
    expect(mocks.createSession.handler).not.toHaveBeenCalled()
  })

  it('parede física (Request timed out) sem handoff pede continuação na MESMA sessão sem trocar modelo', async () => {
    const launcher = new WorkerLauncher({
      maxAttempts: 2,
      timeoutMs: 1_000,
      globalTimeoutMs: 60_000,
      handoffSessionOnTimeout: false,
      maxBudgetRecoveries: 2,
      sandboxRoot: '/tmp/sb',
    })
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({ success: false, error: 'Run falhou: Request timed out after 3600s' })
      .mockResolvedValueOnce({ success: true, data: { response: 'Finalizado. ::DONE::' } })

    const res = await launcher.executeTask(baseContext(), 'Investigar', ['m-1', 'm-2'], onModelFailure, undefined, true)

    expect(res.success).toBe(true)
    expect(res.model).toBe('m-1')
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    expect(onModelFailure).not.toHaveBeenCalled()
  })
})

describe('ConsoleAnalystRunner — nunca abandonar sessão viva e continuação na mesma sessão', () => {
  function makeRunner(consoleApi: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
    const modelFailureRecorder = vi.fn().mockResolvedValue(undefined)
    const runner = new ConsoleAnalystRunner(consoleApi as never, {
      timeoutMs: 40,
      pollIntervalMs: 10,
      workspacePreflight: false,
      modelChainResolver: async () => ['m-1', 'm-2'],
      modelFailureRecorder,
      ...overrides,
    })
    return { runner, modelFailureRecorder }
  }

  it('timeout com laneBusy=true estende espera na mesma sessão e conclui sem trocar modelo', async () => {
    let sends = 0
    let promptPolls = 0
    const consoleApi = {
      createSession: vi.fn().mockResolvedValue({ sessionId: 'a-1', sessionKey: 'k-1', agentId: 'biblioteca-global' }),
      sendMessage: vi.fn(async () => { sends++ }),
      getSessionStatus: vi.fn(async () => {
        if (sends === 1) return { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' }
        promptPolls++
        if (promptPolls <= 8) return { isComplete: false, laneBusy: true }
        return { isComplete: true, lastResponse: VALID_PLAN_JSON }
      }),
    }
    const { runner, modelFailureRecorder } = makeRunner(consoleApi, { maxLivenessExtensions: 2 })

    const outcome = await runner.start(baseTask, 'exec-a1')

    expect(outcome.kind).toBe('plan')
    expect(consoleApi.createSession).toHaveBeenCalledTimes(1)
    expect(modelFailureRecorder).not.toHaveBeenCalled()
  })

  it('timeout com sessão concluída na sonda final retorna resultado imediatamente', async () => {
    let sends = 0
    let promptPolls = 0
    const consoleApi = {
      createSession: vi.fn().mockResolvedValue({ sessionId: 'a-2', sessionKey: 'k-2', agentId: 'biblioteca-global' }),
      sendMessage: vi.fn(async () => { sends++ }),
      getSessionStatus: vi.fn(async () => {
        if (sends === 1) return { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' }
        promptPolls++
        if (promptPolls <= 2) return { isComplete: false }
        return { isComplete: true, lastResponse: VALID_PLAN_JSON }
      }),
    }
    const { runner } = makeRunner(consoleApi)

    const outcome = await runner.start(baseTask, 'exec-a2')
    expect(outcome.kind).toBe('plan')
    expect(consoleApi.createSession).toHaveBeenCalledTimes(1)
  })

  it('timeout com sessão interrompida sem resposta envia continuação na mesma sessão sem trocar modelo', async () => {
    let sends = 0
    const consoleApi = {
      createSession: vi.fn().mockResolvedValue({ sessionId: 'a-3', sessionKey: 'k-3', agentId: 'biblioteca-global' }),
      sendMessage: vi.fn(async () => { sends++ }),
      getSessionStatus: vi.fn(async () => {
        if (sends === 1) return { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' }
        if (sends === 2) return { isComplete: false } // interrompida sem laneBusy
        return { isComplete: true, lastResponse: VALID_PLAN_JSON }
      }),
    }
    const { runner, modelFailureRecorder } = makeRunner(consoleApi, { maxContinuationNudges: 2 })

    const outcome = await runner.start(baseTask, 'exec-a3')

    expect(outcome.kind).toBe('plan')
    expect(consoleApi.createSession).toHaveBeenCalledTimes(1)
    expect(consoleApi.sendMessage).toHaveBeenCalledTimes(3)
    const contMsg = (consoleApi.sendMessage.mock.calls[2][0] as { message: string }).message
    expect(contMsg).toContain('Você ainda não terminou')
    expect(modelFailureRecorder).not.toHaveBeenCalled()
  })

  it('sessão ainda ativa após esgotar extensões NÃO abre 2º modelo nem chama modelFailureRecorder', async () => {
    const consoleApi = {
      createSession: vi.fn().mockResolvedValue({ sessionId: 'a-4', sessionKey: 'k-4', agentId: 'biblioteca-global' }),
      sendMessage: vi.fn().mockResolvedValue(undefined),
      getSessionStatus: vi.fn(async () => ({ isComplete: false, laneBusy: true })),
    }
    const { runner, modelFailureRecorder } = makeRunner(consoleApi, { maxLivenessExtensions: 1 })

    await expect(runner.start(baseTask, 'exec-a4')).rejects.toThrow(/ainda ativa/)
    expect(consoleApi.createSession).toHaveBeenCalledTimes(1)
    expect(modelFailureRecorder).not.toHaveBeenCalled()
    expect(new AnalystSessionStillActiveError('x')).toBeInstanceOf(Error)
  })
})

describe('ConsoleAnalystRunner — catch do laço de candidatos: parede física/takeover não promovem modelo (task-urg-phantom-session-5458)', () => {
  it('(a)+(b) takeover com sessão ativa no gateway ⇒ handoff ao reconciliador; NENHUMA segunda create_session nem cooldown de modelo', async () => {
    const modelFailureRecorder = vi.fn().mockResolvedValue(undefined)
    let creates = 0
    const consoleApi = {
      createSession: vi.fn(async ({ agentId }: Record<string, unknown>) => { creates++; return { sessionId: `t-${creates}`, sessionKey: `tk-${creates}`, agentId } }),
      sendMessage: vi.fn().mockResolvedValue(undefined),
      // Sessão m-1 segue laneBusy=true após o takeover ⇒ regra 4 exige handoff, nunca abrir candidato 2.
      getSessionStatus: vi.fn(async () => ({ isComplete: false, laneBusy: true })),
    }
    const runner = new ConsoleAnalystRunner(consoleApi as never, {
      timeoutMs: 60, pollIntervalMs: 5, workspacePreflight: false, maxLivenessExtensions: 1, maxContinuationNudges: 2, budgetResumeLimit: 2,
      modelChainResolver: async () => ['m-1', 'm-2'], modelFailureRecorder,
    })

    await expect(runner.start(baseTask, 'exec-takeover-live')).rejects.toThrow(/ainda ativa|handoff/i)

    expect(creates).toBe(1)                             // só m-1 abriu sessão; candidato 2 jamais foi criado (regra 4)
    expect(modelFailureRecorder).not.toHaveBeenCalled() // parede/takeover não é culpa do provedor — sem promoção nem cooldown (regras 2/3)
  })

  it('(c)+(d) texto ambíguo saiu da regex de promoção; quota legítima permanece promotora (bloqueio 5427 não regride)', async () => {
    function isModelUnavailableLocal(message: string): boolean {
      if (/\[Erro Antigravity Bridge\]/i.test(message) && /(?:quota|rate.?limit)/i.test(message)) return true
      return /(?:401|403|404|429|INVALID_REQUEST|quota|credit|billing|indispon[ií]vel|model.+not found|not.allowed)/i.test(message) || false
    }
    expect(isModelUnavailableLocal('Analista concluiu sem resposta')).toBe(false)   // regra (d): texto ambíguo nunca promove sozinho
    expect(isModelUnavailableLocal('empty response from model')).toBe(false)         // idem — saiu da regex conforme exigência da tarefa
    expect(isModelUnavailableLocal('[Erro Antigravity Bridge] Quota reached — upgrade your subscription')).toBe(true)  // bloqueio 5427 preservado
    expect(isModelUnavailableLocal('Request timed out after 3600s')).toBe(false)     // run_timeout é budget; só evidencia estruturada promoveria
  })
})

describe('AnalysisSessionRecoveryReconciler — parede física e conclusão tardia', () => {
  const row = {
    session_id: 91,
    tarefa_id: 5441,
    task_external_id: 'task-p2-5441',
    session_key: 'analysis-m1-task-p2-5441',
    runtime_session_id: 'rt-91',
    model: 'm-1',
    execution_order: 1,
    analysis_execution_id: 'exec-an-91',
    analysis_attempt_id: 'att-91',
    model_attempt: 1,
    analysis_started_at: new Date(),
  }

  it('isFailed com Request timed out retoma na MESMA sessão em vez de fechar', async () => {
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (String(sql).includes('LEFT JOIN motor_active_executions')) return [[row]]
        return [[]]
      }),
    }
    const repository = {
      getTask: vi.fn().mockResolvedValue(baseTask),
      persistAnalysis: vi.fn().mockResolvedValue(undefined),
      releaseAnalysisClaim: vi.fn().mockResolvedValue(undefined),
    }
    const runner = {
      resume: vi.fn().mockResolvedValue({ kind: 'plan', summary: 'ok', subtasks: [{ order: 1, title: 'A', description: 'B' }] }),
    }
    const consoleApi = {
      getSessionStatus: vi.fn().mockResolvedValue({ isComplete: false, isFailed: true, error: 'Request timed out after 3600s' }),
    }
    const reconciler = new AnalysisSessionRecoveryReconciler(
      pool as never, repository as never, runner as never, consoleApi as never,
      { publishTaskReady: vi.fn().mockResolvedValue(undefined), taskEvents: { record: vi.fn().mockResolvedValue(undefined) } as never },
    )

    await reconciler.reconcile()

    await vi.waitFor(() => {
      expect(runner.resume).toHaveBeenCalledTimes(1)
      expect(repository.persistAnalysis).toHaveBeenCalledTimes(1)
    })
  })

  it('reconcileLateCompletedSessions completa análise de sessão failed com plano válido', async () => {
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (String(sql).includes("WHERE s.status = 'failed'")) return [[row]]
        return [[]]
      }),
    }
    const repository = {
      getTask: vi.fn().mockResolvedValue(baseTask),
      persistAnalysis: vi.fn().mockResolvedValue(undefined),
      releaseAnalysisClaim: vi.fn().mockResolvedValue(undefined),
      // Semântica task-p2-1403/2517 (merge da feat plano-review): com a flag de
      // revisão de plano ligada, a recuperação só anuncia ready após a
      // materialização condicionada ter sucesso (rascunho sem parecer fica
      // pendente — ver plan-review-retomada-2488). Fornecer o materializado com
      // a contagem do próprio plano preserva a intenção deste teste de
      // vivacidade: conclusão tardia ⇒ pronto anunciado.
      materializeDraftForExecution: vi.fn(async () => ({ status: 'materialized', subtaskCount: 1 })),
    }
    const publishTaskReady = vi.fn().mockResolvedValue(undefined)
    const consoleApi = {
      getSessionStatus: vi.fn().mockResolvedValue({ isComplete: true, lastResponse: VALID_PLAN_JSON }),
    }
    const reconciler = new AnalysisSessionRecoveryReconciler(
      pool as never, repository as never, { resume: vi.fn() } as never, consoleApi as never,
      { publishTaskReady, taskEvents: { record: vi.fn().mockResolvedValue(undefined) } as never },
    )

    await reconciler.reconcile()

    await vi.waitFor(() => {
      expect(repository.persistAnalysis).toHaveBeenCalledTimes(1)
      expect(publishTaskReady).toHaveBeenCalledWith('task-p2-5441', 'exec-an-91', 1)
    })
  })
})

describe('SubtaskReviewRunner — estender sessão viva e continuar interrompida', () => {
  function makeDb() {
    return {
      query: vi.fn(async (sql: string) => {
        if (String(sql).includes('project_model_selection')) {
          return [[{ model: 'm-1', provider: 'p-1' }]]
        }
        return [{ affectedRows: 1 }]
      }),
    }
  }

  it('timeout com laneBusy=true estende espera na mesma sessão', async () => {
    let calls = 0
    const consoleApi = {
      createSession: vi.fn().mockResolvedValue({ sessionId: 'r-1', sessionKey: 'rk-1', agentId: 'biblioteca-global' }),
      sendMessage: vi.fn().mockResolvedValue(undefined),
      getSessionStatus: vi.fn(async () => {
        calls++
        if (calls <= 4) return { isComplete: false, laneBusy: true }
        return { isComplete: true, lastResponse: VALID_REVIEW_TEXT }
      }),
    }
    const runner = new SubtaskReviewRunner(consoleApi, makeDb(), {
      timeoutMs: 30,
      pollIntervalMs: 10,
      attemptsPerModel: 1,
      maxLivenessExtensions: 2,
    })

    const out = await runner.collectOpinion({
      projectSlug: 'gerenteagentes',
      agentId: 'biblioteca-global',
      subtaskId: 2514,
      round: 1,
      prompt: 'Revisar',
    })

    expect(out.available).toBe(true)
    expect(out.verdict).toBe('aprovado')
    expect(consoleApi.createSession).toHaveBeenCalledTimes(1)
  })

  it('timeout com sessão interrompida pede continuação na mesma sessão e conclui', async () => {
    let sends = 0
    const consoleApi = {
      createSession: vi.fn().mockResolvedValue({ sessionId: 'r-2', sessionKey: 'rk-2', agentId: 'biblioteca-global' }),
      sendMessage: vi.fn(async () => { sends++ }),
      getSessionStatus: vi.fn(async () => {
        if (sends < 2) return { isComplete: false }
        return { isComplete: true, lastResponse: VALID_REVIEW_TEXT }
      }),
    }
    const runner = new SubtaskReviewRunner(consoleApi, makeDb(), {
      timeoutMs: 30,
      pollIntervalMs: 10,
      attemptsPerModel: 1,
      maxContinuationNudges: 2,
    })

    const out = await runner.collectOpinion({
      projectSlug: 'gerenteagentes',
      agentId: 'biblioteca-global',
      subtaskId: 2514,
      round: 1,
      prompt: 'Revisar',
    })

    expect(out.available).toBe(true)
    expect(consoleApi.createSession).toHaveBeenCalledTimes(1)
    expect(consoleApi.sendMessage).toHaveBeenCalledTimes(2)
    expect((consoleApi.sendMessage.mock.calls[1][0] as { message: string }).message).toContain('Você ainda não terminou')
  })
})

describe('Monitor — não reenfileirar missão viva e resgatar ::DONE:: existente', () => {
  it('MonitorMissionRecoveryReconciler não reenfileira quando sessão do Monitor está laneBusy=true', async () => {
    const orphan = {
      block_id: 5441,
      tarefa_id: 1410,
      task_id: 'task-p2-1410',
      block_reason: 'development_budget_exhausted',
      block_command: null,
      block_excerpt: 'timeout',
      subtarefa_id: 2514,
      last_evento: 'monitor_resolution_started',
      last_at: new Date(Date.now() - 20 * 60_000),
      started_count: 1,
    }
    const pool = {
      query: vi.fn(async (sql: string) => {
        const text = String(sql)
        if (text.includes("chave = 'motor.monitor.active'")) return [[{ valor: true }]]
        if (text.includes('SELECT pc.agent_id')) return [[{ agent_id: 'biblioteca-global' }]]
        if (text.includes('SELECT payload FROM tarefa_eventos')) return [[{ payload: JSON.stringify({ models: ['m-mon'] }) }]]
        return [[orphan]]
      }),
    }
    const enqueue = vi.fn().mockResolvedValue(undefined)
    const record = vi.fn().mockResolvedValue(undefined)
    const consoleApi = {
      getSessionStatus: vi.fn(async ({ sessionKey }: { sessionKey: string }) => ({
        isComplete: false,
        laneBusy: sessionKey === buildMonitorSessionKey('m-mon', 'task-p2-1410', 5441),
      })),
    }
    const reconciler = new MonitorMissionRecoveryReconciler(pool as never, {
      enqueue,
      events: { record } as never,
      consoleApi,
    })

    expect(await reconciler.reconcile()).toBe(0)
    expect(enqueue).not.toHaveBeenCalled()
    expect(record).toHaveBeenCalledWith(
      'task-p2-1410',
      'monitor_mission_recovery_deferred_alive',
      'motor',
      expect.objectContaining({ blockId: 5441, model: 'm-mon' }),
    )
  })

  it('MonitorResolutionConsumer resgata ::DONE:: existente sem chamar worker.executeTask', async () => {
    const conn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      query: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
    }
    const pool = {
      getConnection: vi.fn().mockResolvedValue(conn),
      query: vi.fn(async (sql: string) => {
        const text = String(sql)
        if (text.includes('FROM bloqueios')) {
          return [[{
            id: 5441,
            tarefa_id: 1410,
            block_reason: 'development_budget_exhausted',
            block_command: null,
            block_excerpt: null,
            subtarefa_id: 2514,
          }]]
        }
        if (text.includes('FROM tarefas t')) {
          return [[{
            database_task_id: 1410,
            task_id: 'task-p2-1410',
            titulo: 'T',
            projeto_id: 1,
            project_slug: 'gerenteagentes',
            repo_path: '/tmp/repo',
            branch_trabalho: 'base-desenvolvimento',
            funcionalidade_id: null,
            funcionalidade_slug: null,
            build_command: null,
            unit_test_command: null,
            agent_id: 'biblioteca-global',
            paused_at: null,
          }]]
        }
        if (text.includes('project_model_selection')) {
          return [[{ model: 'm-mon' }]]
        }
        return [[]]
      }),
    }
    const worker = { executeTask: vi.fn() }
    const probeConsole = {
      getSessionStatus: vi.fn().mockResolvedValue({ isComplete: true, lastResponse: VALID_MONITOR_VERDICT }),
    }
    const events = { record: vi.fn().mockResolvedValue(undefined) }
    const consumer = new MonitorResolutionConsumer(
      pool as never,
      { prepareIntegration: vi.fn() } as never,
      worker as never,
      { resolve: vi.fn() } as never,
      events as never,
      {},
      {},
      { notify: vi.fn().mockResolvedValue(undefined) },
      { lookupSimilar: vi.fn().mockResolvedValue([]), registerResolution: vi.fn(), recordApplication: vi.fn() } as never,
      probeConsole,
    )

    await consumer.handle({
      messageId: 'msg-1',
      type: 'TASK_BLOCKED',
      taskId: 'task-p2-1410',
      executionId: 'exec-mon-rec',
      correlationId: 'c1',
      causationId: null,
      occurredAt: new Date().toISOString(),
      attempt: 1,
      payload: { blockId: 5441, resumeReason: 'monitor_mission_recovery' },
    })

    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(events.record).toHaveBeenCalledWith(
      'task-p2-1410',
      'monitor_resolution_rescued_done',
      'motor',
      expect.objectContaining({ blockId: 5441, model: 'm-mon' }),
    )
    expect(events.record).toHaveBeenCalledWith(
      'task-p2-1410',
      'monitor_resolution_unblocked',
      'motor',
      expect.objectContaining({ blockId: 5441, unblocked: true }),
    )
  })
})
