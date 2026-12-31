// @vitest-environment node
/**
 * Subtarefa 3 da tarefa task-p2-1441 (Fantasmas C — Desvio 5a/5b/5d).
 *
 * Cobre, no ConsoleAnalystRunner:
 *  (5a) isModelUnavailable sem patterns ambíguas de tempo/interrupção;
 *  (5d) catch do loop: sonda getSessionStatus ANTES de promover (laneBusy ⇒
 *       AnalystSessionStillActiveError, nenhuma createSession subsequente),
 *       classificação de parede/takeover ⇒ break sem cooldown;
 *       provider_unavailable estruturado ⇒ recorder + próximo candidato;
 *  (5b) abortSession? preventivo da sessão anterior exatamente uma vez antes do
 *       próximo createSession; nunca no caminho AnalystSessionStillActiveError.
 */
import { describe, expect, it, vi } from 'vitest'
import { ConsoleAnalystRunner, SESSION_TAKEOVER_SIGNATURE } from '../src/analysis/ConsoleAnalystRunner.js'
import type { TaskSnapshot } from '../src/coordinator/TaskCoordinator.js'

const PLAN = JSON.stringify({
  subtarefas: [{ seq: 1, titulo: 'Corrigir', scope: 'Escopo', acceptance_criteria: ['OK'], deliverables: ['Código'], requirements_covered: ['REQ-1'], depends_on: [] }],
  requirements: [{ id: 'REQ-1', description: 'Requisito' }],
  coverage: [{ requirement_id: 'REQ-1', subtasks: [1] }],
})

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-p2-1441', title: 'Análise', description: 'x', taskType: 'desenvolvimento',
    agentId: 'agent-1', projectSlug: 'gerenteagentes', repoPath: '/repo', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0, ...overrides,
  }
}

/** Console com fila de respostas por candidato; registra ordem das operações. */
function makeApi(options: {
  statuses: Array<Record<string, unknown>>
  createFails?: Array<Error | undefined>
  ops?: string[]
}) {
  const ops = options.ops ?? []
  let statusIndex = 0
  let createIndex = 0
  return {
    ops,
    abortSession: vi.fn(async (session: { sessionId: string }) => { ops.push(`abort:${session.sessionId}`) }),
    createSession: vi.fn(async (input: { model?: string }) => {
      const fail = options.createFails?.[createIndex]
      ops.push(`create:${input.model ?? 'default'}`)
      createIndex++
      if (fail) throw fail
      return { sessionId: `s-${input.model ?? 'default'}`, sessionKey: `k-${createIndex}`, agentId: 'agent-1' }
    }),
    sendMessage: vi.fn(async () => undefined),
    getSessionStatus: vi.fn(async (session: { sessionId: string }) => {
      ops.push(`status:${session.sessionId}:${statusIndex}`)
      const status = options.statuses[Math.min(statusIndex++, options.statuses.length - 1)]!
      return status
    }),
  }
}

function makeRunner(api: ReturnType<typeof makeApi>, overrides: Record<string, unknown> = {}) {
  return new ConsoleAnalystRunner(api as never, {
    workspacePreflight: false,
    pollIntervalMs: 0,
    modelChainResolver: async () => ['model-a', 'model-b'],
    promptResolver: { resolve: async () => ({ text: 'prompt', contractText: 'JSON', contractSchema: undefined }) },
    ...overrides,
  })
}

describe('Desvio 5a — isModelUnavailable() só reconhece indisponibilidade estruturada de provedor', () => {
  const runner = makeRunner(makeApi({ statuses: [{ isComplete: true, lastResponse: 'ok' }] }))
  const isModelUnavailable = (runner as unknown as { isModelUnavailable: (e: Error) => boolean }).isModelUnavailable.bind(runner)

  it('erros de tempo/interrupção e textos ambíguos NUNCA promovem', () => {
    for (const message of [
      'Run timeout',
      'Request timed out after 3600s',
      'timeout waiting for response',
      'Timeout aguardando análise da tarefa',
      'Gateway request timed out: sessions.create',
      'Analista concluiu sem resposta',
      'O modelo retornou sem resposta',
      'empty response from model',
      'no response received',
    ]) expect(isModelUnavailable(new Error(message))).toBe(false)
  })

  it('indisponibilidade estruturada permanece promotora (401/403/404/429, quota, rate limit, credit/billing, indisponível, model not found/allowed)', () => {
    for (const message of [
      'Console HTTP 401: Unauthorized',
      'Console HTTP 403: Forbidden',
      'Console HTTP 404: Not Found',
      'Console HTTP 429: Too Many Requests',
      'quota exceeded',
      'rate limit reached',
      'credit insufficient',
      'billing error',
      'model not found: deepseek-v4',
      'model not allowed for this project',
      'modelo indisponível',
    ]) expect(isModelUnavailable(new Error(message))).toBe(true)
  })

  it('bloco Antigravity Bridge (quota sem HTTP 429) continua promotor — bloqueio 5427 não regride', () => {
    expect(isModelUnavailable(new Error('[Erro Antigravity Bridge]: Individual quota reached. Please upgrade your subscription. Resets in 57m39s.'))).toBe(true)
    expect(isModelUnavailable(new Error('[Erro Antigravity Bridge]: rate-limit exceeded'))).toBe(true)
  })
})

describe('Desvio 5d — classificação antes de promover + sonda laneBusy', () => {
  it('erro de parede (run_timeout) NÃO chama modelFailureRecorder e NÃO abre outro candidato', async () => {
    const api = makeApi({ statuses: [{ isComplete: false, isFailed: true, error: 'Request timed out after 3600s' }, { isComplete: false, laneBusy: false }] })
    const modelFailureRecorder = vi.fn(async () => undefined)
    const runner = makeRunner(api, { modelFailureRecorder, budgetResumeLimit: 1, timeoutMs: 50 })

    await expect(runner.start(task(), 'exec-1')).rejects.toThrow(/parede física|Budget|budget/i)
    expect(modelFailureRecorder).not.toHaveBeenCalled()
    expect(api.createSession).toHaveBeenCalledTimes(1)
    expect(api.createSession.mock.calls.map(([i]) => (i as { model?: string }).model)).toEqual(['model-a'])
  })

  it('takeover (EmbeddedAttemptSessionTakeoverError) quebra sem cooldown e marca a assinatura de takeover', async () => {
    const api = makeApi({
      statuses: [
        { isComplete: false, isFailed: true, error: 'Run falhou: EmbeddedAttemptSessionTakeoverError' },
        { isComplete: false, laneBusy: false },
      ],
    })
    const modelFailureRecorder = vi.fn(async () => undefined)
    const runner = makeRunner(api, { modelFailureRecorder, budgetResumeLimit: 1, timeoutMs: 50 })

    await expect(runner.start(task(), 'exec-1')).rejects.toMatchObject({ name: 'AnalystBudgetWallExhaustedError', signature: SESSION_TAKEOVER_SIGNATURE })
    expect(modelFailureRecorder).not.toHaveBeenCalled()
    expect(api.createSession).toHaveBeenCalledTimes(1)
  })

  it('getSessionStatus reportando laneBusy ⇒ AnalystSessionStillActiveError e NENHUMA createSession subsequente', async () => {
    const api = makeApi({
      statuses: [
        { isComplete: false, isFailed: true, error: 'Console HTTP 429: Too Many Requests' },
        { isComplete: false, laneBusy: true },
      ],
    })
    const modelFailureRecorder = vi.fn(async () => undefined)
    const runner = makeRunner(api, { modelFailureRecorder })

    await expect(runner.start(task(), 'exec-1')).rejects.toThrow(/segue ativa|handoff/i)
    expect(api.createSession).toHaveBeenCalledTimes(1)
    expect(modelFailureRecorder).not.toHaveBeenCalled()
    expect(api.abortSession).not.toHaveBeenCalled()
  })

  it('provider_unavailable estruturado (429/quota) chama recorder e executa o próximo candidato', async () => {
    const api = makeApi({
      statuses: [
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },           // model-a: contexto ok
        { isComplete: false, isFailed: true, error: 'Console HTTP 429: Too Many Requests' }, // model-a: falha estruturada
        { isComplete: false, laneBusy: false },                             // sonda 5d
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },            // model-b: contexto ok
        { isComplete: true, lastResponse: PLAN },                           // model-b: plano
      ],
    })
    const modelFailureRecorder = vi.fn(async () => undefined)
    const runner = makeRunner(api, { modelFailureRecorder })

    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(modelFailureRecorder).toHaveBeenCalledTimes(1)
    expect(modelFailureRecorder.mock.calls[0]?.[0]).toBe('model-a')
    expect(api.createSession.mock.calls.map(([i]) => (i as { model?: string }).model)).toEqual(['model-a', 'model-b'])
  })
})

describe('Desvio 5b — abortSession preventivo do candidato anterior', () => {
  it('aborta a sessão anterior EXATAMENTE uma vez, antes do createSession do próximo candidato', async () => {
    const ops: string[] = []
    const api = makeApi({
      ops,
      statuses: [
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },
        { isComplete: false, isFailed: true, error: 'quota exceeded' },
        { isComplete: false, laneBusy: false },
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },
        { isComplete: true, lastResponse: PLAN },
      ],
    })
    const runner = makeRunner(api, { modelFailureRecorder: vi.fn(async () => undefined) })

    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(api.abortSession).toHaveBeenCalledTimes(1)
    expect(api.abortSession.mock.calls[0]?.[0]).toMatchObject({ sessionId: 's-model-a' })
    const abortAt = ops.indexOf('abort:s-model-a')
    const secondCreateAt = ops.indexOf('create:model-b')
    expect(abortAt).toBeGreaterThan(-1)
    expect(secondCreateAt).toBeGreaterThan(abortAt)
  })

  it('sem abortSession no console, o próximo candidato ainda executa (best-effort)', async () => {
    const api = makeApi({
      statuses: [
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },
        { isComplete: false, isFailed: true, error: 'quota exceeded' },
        { isComplete: false, laneBusy: false },
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },
        { isComplete: true, lastResponse: PLAN },
      ],
    })
    delete (api as unknown as { abortSession?: unknown }).abortSession
    const runner = makeRunner(api, { modelFailureRecorder: vi.fn(async () => undefined) })

    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(api.createSession).toHaveBeenCalledTimes(2)
  })

  it('falha na chamada de abortSession não impede o próximo candidato', async () => {
    const api = makeApi({
      statuses: [
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },
        { isComplete: false, isFailed: true, error: 'quota exceeded' },
        { isComplete: false, laneBusy: false },
        { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' },
        { isComplete: true, lastResponse: PLAN },
      ],
    })
    api.abortSession.mockRejectedValueOnce(new Error('abort failed'))
    const runner = makeRunner(api, { modelFailureRecorder: vi.fn(async () => undefined) })

    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(api.abortSession).toHaveBeenCalledTimes(1)
    expect(api.createSession).toHaveBeenCalledTimes(2)
  })
})
