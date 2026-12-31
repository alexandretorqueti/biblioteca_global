// @vitest-environment node
/**
 * Subtarefa 4 da tarefa task-p2-1441 (Fantasmas C — Desvio 6): piso local de
 * missão (3h) no deadline da Análise, resolvido POR PAR (model, provider) do
 * candidato corrente via `shared/localMissionBudget.ts` (entregue na sub 2515
 * da #1410 e já usado em WorkerLauncher/PostDeployVerifier/
 * SubtaskExecutionConsumer, mas NÃO no ConsoleAnalystRunner).
 *
 * Evidência-alvo da tarefa: dezenas de sessões de análise cravadas em
 * ~1503–1505s pelo teto MOTOR_ANALYSIS_TIMEOUT_MS≈25min — o valor configurado
 * é TETO para pagos; pares locais (prefixos llama- ou ollama) nunca podem ser
 * cortados
 * abaixo de `MOTOR_LOCAL_MISSION_MIN_BUDGET_MS` (default 3h).
 *
 * Critérios cobertos:
 *  - candidato local recebe deadline ≥ 10.800.000 ms com config 1_500_000;
 *    candidato pago mantém o configurado;
 *  - resolução recalculada a cada candidato (2 candidatos, providers
 *    distintos, pisos distintos na mesma cadeia);
 *  - waitWithContinuation/waitForResult recebem o timeout do candidato
 *    corrente (nenhuma leitura residual de config.timeoutMs no caminho);
 *  - resolução (local/floored/budgetMs) registrada no audit da tentativa;
 *  - caminhos de retomada (resume/recovery e clarification_resume) também
 *    resolvem o piso pelo par/modelRef conhecido.
 */
import { describe, expect, it, vi } from 'vitest'
import { ConsoleAnalystRunner } from '../src/analysis/ConsoleAnalystRunner.js'
import type { AnalystSession } from '../src/analysis/ConsoleAnalystRunner.js'
import type { TaskSnapshot } from '../src/coordinator/TaskCoordinator.js'
import { LOCAL_MISSION_MIN_BUDGET_MS } from '../src/shared/localMissionBudget.js'

const PLAN = JSON.stringify({
  subtarefas: [{ seq: 1, titulo: 'Corrigir', scope: 'Escopo', acceptance_criteria: ['OK'], deliverables: ['Código'], requirements_covered: ['REQ-1'], depends_on: [] }],
  requirements: [{ id: 'REQ-1', description: 'Requisito' }],
  coverage: [{ requirement_id: 'REQ-1', subtasks: [1] }],
})

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-p2-1441-6', title: 'Análise', description: 'x', taskType: 'desenvolvimento',
    agentId: 'agent-1', projectSlug: 'gerenteagentes', repoPath: '/repo', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0, ...overrides,
  }
}

/**
 * Console fake com fila de status compartilhada. `ops` registra a ordem
 * create/status para provar qual sessão/deadline esteve em jogo.
 */
function makeApi(options: { statuses: Array<Record<string, unknown>>; ops?: string[] }) {
  const ops = options.ops ?? []
  let statusIndex = 0
  return {
    ops,
    createSession: vi.fn(async (input: { model?: string }) => {
      ops.push(`create:${input.model ?? 'default'}`)
      return { sessionId: `s-${input.model ?? 'default'}`, sessionKey: `k-${ops.length}`, agentId: 'agent-1' }
    }),
    sendMessage: vi.fn(async () => undefined),
    getSessionStatus: vi.fn(async (session: AnalystSession) => {
      ops.push(`status:${session.sessionId}`)
      const status = options.statuses[Math.min(statusIndex++, options.statuses.length - 1)]!
      return status
    }),
  }
}

/** Runner com cadeia de PARES explícita e config curto (25min ≈ produção). */
function makeRunner(api: ReturnType<typeof makeApi>, pairs: Array<{ model: string; provider: string | null }>, overrides: Record<string, unknown> = {}) {
  const budgetSpy = vi.fn()
  const runner = new ConsoleAnalystRunner(api as never, {
    workspacePreflight: false,
    pollIntervalMs: 0,
    timeoutMs: 1_500_000, // MOTOR_ANALYSIS_TIMEOUT_MS≈25min (evidência-alvo)
    modelChainPairResolver: async () => pairs,
    promptResolver: { resolve: async () => ({ text: 'prompt', contractText: 'JSON', contractSchema: undefined }) },
    ...overrides,
  })
  const internals = runner as unknown as {
    resolveCandidateBudgetMs: (model?: string | null, provider?: string | null) => { budgetMs: number; local: boolean; floored: boolean }
    waitWithContinuation: (session: AnalystSession, task: TaskSnapshot, send: (p: string, m: string) => Promise<unknown>, phase: string, timeoutMs: number) => Promise<string>
    waitForResult: (session: AnalystSession, task: TaskSnapshot, timeoutMs: number) => Promise<string>
  }
  // Espiona a resolução POR PAR sem alterar o comportamento (delegação).
  const original = internals.resolveCandidateBudgetMs.bind(runner)
  internals.resolveCandidateBudgetMs = (model, provider) => {
    const r = original(model, provider)
    budgetSpy({ model: model ?? null, provider: provider ?? null, ...r })
    return r
  }
  return { runner, budgetSpy }
}

describe('Desvio 6 — piso local por PAR (model, provider) no deadline da Análise (subtarefa 4, task-p2-1441)', () => {
  it('candidato em provider local recebe deadline ≥ 10.800.000 ms mesmo com MOTOR_ANALYSIS_TIMEOUT_MS=1500000', async () => {
    const api = makeApi({
      statuses: [
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },
        { isComplete: true, lastResponse: PLAN },
      ],
    })
    const { runner, budgetSpy } = makeRunner(api, [{ model: 'qwen3.8-flash-next-q8', provider: 'llama-cpu-125b' }])
    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    const local = budgetSpy.mock.calls.map(c => c[0]).find(c => c.provider === 'llama-cpu-125b')
    expect(local).toBeDefined()
    expect(local!.local).toBe(true)
    expect(local!.floored).toBe(true)
    expect(local!.budgetMs).toBeGreaterThanOrEqual(LOCAL_MISSION_MIN_BUDGET_MS)
    expect(local!.budgetMs).toBe(10_800_000)
  })

  it('candidato pago mantém exatamente o configurado (piso não se aplica)', async () => {
    const api = makeApi({
      statuses: [
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },
        { isComplete: true, lastResponse: PLAN },
      ],
    })
    const { runner, budgetSpy } = makeRunner(api, [{ model: 'deepseek-v4-pro', provider: 'deepseek' }])
    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(budgetSpy).toHaveBeenCalledTimes(1)
    const paid = budgetSpy.mock.calls[0]![0]
    expect(paid.local).toBe(false)
    expect(paid.floored).toBe(false)
    expect(paid.budgetMs).toBe(1_500_000) // configurado preservado integralmente
  })

  it('a resolução é RECALCULADA a cada candidato — pisos diferentes na mesma cadeia (2 providers distintos)', async () => {
    // Ordem: pago primeiro (falha estruturada 429 → promove), local depois.
    const api = makeApi({
      statuses: [
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },                       // pago: contexto ok
        { isComplete: false, isFailed: true, error: 'Console HTTP 429: Too Many Requests' }, // pago: falha promotora
        { isComplete: false, laneBusy: false },                                          // sonda 5d
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },                       // local: contexto ok
        { isComplete: true, lastResponse: PLAN },                                      // local: plano
      ],
    })
    const { runner, budgetSpy } = makeRunner(
      api,
      [
        { model: 'deepseek-v4-pro', provider: 'deepseek' },
        { model: 'qwen4-35b-a3b', provider: 'llama-cpu-qwen4' },
      ],
      { modelFailureRecorder: vi.fn(async () => undefined) },
    )
    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    // Uma resolução POR candidato — nunca um valor único capturado do config.
    expect(budgetSpy).toHaveBeenCalledTimes(2)
    expect(budgetSpy.mock.calls[0]![0]).toMatchObject({ provider: 'deepseek', local: false, budgetMs: 1_500_000 })
    expect(budgetSpy.mock.calls[1]![0]).toMatchObject({ provider: 'llama-cpu-qwen4', local: true, floored: true, budgetMs: 10_800_000 })
    expect(api.createSession).toHaveBeenCalledTimes(2)
  })

  it('o timeout do candidato corrente chega a waitForResult (sem leitura residual de config.timeoutMs no caminho de espera)', async () => {
    const api = makeApi({
      statuses: [
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },
        { isComplete: true, lastResponse: PLAN },
      ],
    })
    const { runner } = makeRunner(api, [{ model: 'qwen4-35b-a3b', provider: 'llama-gpu-qwen4' }])
    const internals = runner as unknown as {
      waitWithContinuation: (session: AnalystSession, task: TaskSnapshot, send: (p: string, m: string) => Promise<unknown>, phase: string, timeoutMs: number) => Promise<string>
    }
    const seen: number[] = []
    const originalWait = internals.waitWithContinuation.bind(runner)
    internals.waitWithContinuation = (session, t, send, phase, timeoutMs) => {
      seen.push(timeoutMs)
      return originalWait(session, t, send, phase, timeoutMs)
    }
    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(seen.length).toBeGreaterThanOrEqual(2) // contexto + resposta do prompt
    // Todo wait recebeu o piso local (par llama-*), nunca o config 1.500.000.
    for (const timeoutMs of seen) expect(timeoutMs).toBe(10_800_000)
  })

  it('config.timeoutMs minúsculo NÃO corta par local: resolução sempre vale pelo piso (ollama)', async () => {
    const api = makeApi({
      statuses: [
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },
        { isComplete: true, lastResponse: PLAN },
      ],
    })
    const { runner, budgetSpy } = makeRunner(api, [{ model: 'modelo-ollama', provider: 'ollama' }], { timeoutMs: 5 })
    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    const resolution = budgetSpy.mock.calls[0]![0]
    expect(resolution).toMatchObject({ provider: 'ollama', local: true, floored: true })
    expect(resolution.budgetMs).toBe(LOCAL_MISSION_MIN_BUDGET_MS) // 3h, não 5ms
  })

  it('a resolução (timeoutMs/local/floored) é registrada no audit da tentativa (onSessionCreated/onMessageSent)', async () => {
    const api = makeApi({
      statuses: [
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },
        { isComplete: true, lastResponse: PLAN },
      ],
    })
    const onSessionCreated = vi.fn(async () => undefined)
    const onResponseReceived = vi.fn(async () => undefined)
    const { runner } = makeRunner(api, [{ model: 'qwen4-35b-a3b-cpu', provider: 'llama-cpu-qwen4' }], { onSessionCreated, onResponseReceived })
    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(onSessionCreated).toHaveBeenCalledTimes(1)
    expect(onSessionCreated.mock.calls[0]![1]).toMatchObject({
      timeoutMs: 10_800_000, budgetLocal: true, budgetFloored: true, provider: 'llama-cpu-qwen4',
    })
    expect(onResponseReceived.mock.calls.at(-1)![2]).toMatchObject({ timeoutMs: 10_800_000, budgetLocal: true })
  })

  it('waitForResult usa o deadline do PAR passado como parâmetro (nenhuma leitura residual de config)', async () => {
    // Prova comportamental determinística: config.timeoutMs = 1.500.000 (25min)
    // e deadline explícito de 50ms. Se restasse leitura de config no caminho,
    // o laço interno giraria 25min; com o parâmetro, a sonda final (laneBusy)
    // dispara a extensão e o StillActive em milissegundos.
    const api = makeApi({ statuses: [] })
    const { runner } = makeRunner(api, [{ model: 'qwen4-35b-a3b', provider: 'llama-cpu-qwen4' }], {
      timeoutMs: 1_500_000,
      maxLivenessExtensions: 1,
    })
    let calls = 0
    api.getSessionStatus.mockImplementation(async () => {
      calls++
      return { isComplete: false, laneBusy: true, activity: { fingerprint: `f-${calls}` } } as never
    })
    const waitForResult = (runner as unknown as {
      waitForResult: (session: AnalystSession, task: TaskSnapshot, timeoutMs: number) => Promise<string>
    }).waitForResult.bind(runner)
    const session: AnalystSession = { sessionId: 's-p', sessionKey: 'k-p', agentId: 'agent-1' }
    await expect(waitForResult(session, task(), 50)).rejects.toThrow(/ainda ativa/i)
    expect(calls).toBeGreaterThan(0)
  })
})

describe('Desvio 6 — caminhos de retomada também resolvem o piso pelo par (sem config cru no wait)', () => {
  const session: AnalystSession = { sessionId: 's-r', sessionKey: 'k-r', agentId: 'agent-1' }

  it('resume() com provider local usa deadline ≥ piso e registra no audit', async () => {
    const api = makeApi({
      statuses: [
        { isComplete: true, lastResponse: PLAN },
      ],
    })
    const onSessionResumed = vi.fn(async () => undefined)
    const { runner } = makeRunner(api, [{ model: 'unused', provider: 'unused' }], { onSessionResumed })
    await expect(
      runner.resume(task(), 'exec-r', session, {
        taskId: 'task-p2-1441-6', executionId: 'exec-r', analysisAttemptId: 'a-1', modelAttempt: 1,
        model: 'qwen4-35b-a3b', provider: 'llama-cpu-qwen4', phase: 'recovery_claimed',
      }),
    ).resolves.toMatchObject({ kind: 'plan' })
    expect(onSessionResumed.mock.calls[0]![1]).toMatchObject({
      timeoutMs: LOCAL_MISSION_MIN_BUDGET_MS, budgetLocal: true, budgetFloored: true,
    })
  })

  it('resumeClarification() com modelRef local (ollama/…) resolve o piso pelo prefixo', async () => {
    const api = makeApi({ statuses: [{ isComplete: true, lastResponse: PLAN }] })
    const onResponseReceived = vi.fn(async () => undefined)
    const { runner } = makeRunner(api, [], { onResponseReceived })
    await expect(
      runner.resumeClarification(task(), 'exec-c', {
        checkpointId: 1, roundNumber: 1, sessionKey: 'k-r', runtimeSessionId: 's-r',
        model: 'ollama/qwen4-35b-a3b', modelAttempt: 1, analysisAttemptId: 'a-2',
        questions: [], answer: null,
      }),
    ).resolves.toMatchObject({ kind: 'plan' })
    expect(onResponseReceived.mock.calls[0]![2]).toMatchObject({
      timeoutMs: LOCAL_MISSION_MIN_BUDGET_MS, budgetLocal: true,
    })
  })
})
