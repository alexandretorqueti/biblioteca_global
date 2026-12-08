// @vitest-environment node
/**
 * task-p2-1239 (subtarefa 3): a cadeia ANALYST do runner deve COMEÇAR no par
 * reservado pelo claim de capacidade (espelho do fix DEV 2554707b —
 * `orderChainFromReserved`). Incidente 08/12: 4 tarefas com slots reservados em
 * providers diferentes (vllm, vllm-4090, alibaba) rodaram todas o modelo da
 * cabeça da cadeia (vllm/qwen4-35b-a3b) — contagem por uma porta, uso por outra.
 */
import { describe, expect, it, vi } from 'vitest'
import { createAnalystModelChainResolver } from '../src/analysis/AnalystModelChain.js'
import { ConsoleAnalystRunner } from '../src/analysis/ConsoleAnalystRunner.js'
import type { TaskSnapshot } from '../src/coordinator/TaskCoordinator.js'

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-1239', title: 'Revisão do Analista v1.1', description: 'Hardening', taskType: 'desenvolvimento',
    agentId: 'agent-1', projectSlug: 'biblioteca', repoPath: '/repo', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0,
    ...overrides,
  }
}

/** Fake pool devolve a cadeia ANALYST na ordem `ordem` (cabeça = vllm). */
function fakePool(chain: string[]) {
  return {
    query: vi.fn(async () => [chain.map(model => ({ model })), []]),
  } as any
}

const CHAIN = ['vllm/qwen4-35b-a3b', 'vllm-4090/qwen4-35b-a3b-4090', 'alibaba/qwen4-max']

describe('createAnalystModelChainResolver — par reservado (reserved→runner, caminho ANALYST)', () => {
  it('reservedModel na cauda vira cabeça e mantém a ordem relativa dos demais', async () => {
    const pool = fakePool(CHAIN)
    const resolve = createAnalystModelChainResolver(pool)
    await expect(resolve(task({ reservedModel: 'alibaba/qwen4-max' }))).resolves.toEqual([
      'alibaba/qwen4-max', 'vllm/qwen4-35b-a3b', 'vllm-4090/qwen4-35b-a3b-4090',
    ])
  })

  it('sem reserva (null, ausente ou vazio) a cadeia é idêntica ao comportamento atual', async () => {
    for (const reservedModel of [null, undefined, '', '   ']) {
      const resolve = createAnalystModelChainResolver(fakePool(CHAIN))
      await expect(resolve(task({ reservedModel }))).resolves.toEqual(CHAIN)
    }
  })

  it('reserva fora da cadeia ou já na cabeça = identidade', async () => {
    const fora = createAnalystModelChainResolver(fakePool(CHAIN))
    await expect(fora(task({ reservedModel: 'openai/inexistente' }))).resolves.toEqual(CHAIN)
    const cabeca = createAnalystModelChainResolver(fakePool(CHAIN))
    await expect(cabeca(task({ reservedModel: CHAIN[0] }))).resolves.toEqual(CHAIN)
  })

  it('mantém a consulta vigente: tipo ANALYST, enabled, cooldown excluído pela query e ordem crescente', async () => {
    const pool = fakePool(CHAIN)
    const resolve = createAnalystModelChainResolver(pool)
    const chain = await resolve(task({ reservedModel: 'vllm-4090/qwen4-35b-a3b-4090', projectSlug: 'biblioteca' }))
    expect(chain[0]).toBe('vllm-4090/qwen4-35b-a3b-4090')
    const [sql, params] = pool.query.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain("selection.tipo = 'ANALYST'")
    expect(sql).toContain('selection.enabled = 1')
    expect(sql).toContain('motor_model_cooldown')
    expect(sql).toContain('cooldown.until > NOW()')
    expect(sql).toContain('ORDER BY selection.ordem ASC')
    expect(params).toEqual(['biblioteca'])
  })

  it('sem projectSlug não consulta e devolve cadeia vazia', async () => {
    const pool = fakePool(CHAIN)
    const resolve = createAnalystModelChainResolver(pool)
    await expect(resolve(task({ projectSlug: undefined }))).resolves.toEqual([])
    expect(pool.query).not.toHaveBeenCalled()
  })
})

describe('ConsoleAnalystRunner + resolver — regressão do incidente 08/12', () => {
  it('primeira sessão usa EXATAMENTE o modelo reservado (não a cabeça da cadeia)', async () => {
    const consoleApi = {
      createSession: vi.fn(async () => ({ sessionId: 'session-1', sessionKey: 'key', agentId: 'agent-1' })),
      sendMessage: vi.fn(async () => {}),
      getSessionStatus: vi.fn()
        .mockResolvedValueOnce({ isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' })
        .mockResolvedValueOnce({ isComplete: true, lastResponse: JSON.stringify({
          subtarefas: [{ seq: 1, titulo: 'Corrigir', scope: 'Escopo', acceptance_criteria: ['OK'], deliverables: ['Código'], requirements_covered: ['REQ-1'], depends_on: [] }],
          requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement_id: 'REQ-1', subtasks: [1] }],
        }) }),
    }
    const runner = new ConsoleAnalystRunner(consoleApi, {
      workspacePreflight: false,
      pollIntervalMs: 0,
      modelChainResolver: createAnalystModelChainResolver(fakePool(CHAIN)),
      promptResolver: { resolve: async () => ({ text: 'prompt', contractText: 'JSON', contractSchema: undefined }) },
    })

    await expect(runner.start(task({ reservedModel: 'alibaba/qwen4-max' }), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(consoleApi.createSession).toHaveBeenCalledTimes(1)
    expect(consoleApi.createSession.mock.calls[0][0]).toEqual(expect.objectContaining({ model: 'alibaba/qwen4-max' }))
  })

  it('falha no reservado cai em cascata na ordem relativa remanescente (fallback intacto)', async () => {
    const unavailable = (model: string) => new Error(`Console HTTP 500: {"error":{"code":"INVALID_REQUEST","message":"model not allowed: ${model}"}}`)
    const consoleApi = {
      createSession: vi.fn()
        .mockRejectedValueOnce(unavailable('alibaba/qwen4-max'))
        .mockRejectedValueOnce(unavailable('vllm/qwen4-35b-a3b'))
        .mockResolvedValueOnce({ sessionId: 'session-3', sessionKey: 'key-3', agentId: 'agent-1' }),
      sendMessage: vi.fn(async () => {}),
      getSessionStatus: vi.fn()
        .mockResolvedValueOnce({ isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' })
        .mockResolvedValueOnce({ isComplete: true, lastResponse: JSON.stringify({
          subtarefas: [{ seq: 1, titulo: 'Corrigir', scope: 'Escopo', acceptance_criteria: ['OK'], deliverables: ['Código'], requirements_covered: ['REQ-1'], depends_on: [] }],
          requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement_id: 'REQ-1', subtasks: [1] }],
        }) }),
    }
    const recordFailure = vi.fn(async () => {})
    const runner = new ConsoleAnalystRunner(consoleApi, {
      workspacePreflight: false,
      pollIntervalMs: 0,
      modelChainResolver: createAnalystModelChainResolver(fakePool(CHAIN)),
      modelFailureRecorder: recordFailure,
      promptResolver: { resolve: async () => ({ text: 'prompt', contractText: 'JSON', contractSchema: undefined }) },
    })

    await expect(runner.start(task({ reservedModel: 'alibaba/qwen4-max' }), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    // Reservado primeiro; depois o restante da cadeia na ordem original.
    const attempted = consoleApi.createSession.mock.calls.map(([input]) => (input as { model?: string }).model)
    expect(attempted).toEqual(['alibaba/qwen4-max', 'vllm/qwen4-35b-a3b', 'vllm-4090/qwen4-35b-a3b-4090'])
    expect(recordFailure).toHaveBeenCalledWith('alibaba/qwen4-max', expect.objectContaining({ message: expect.stringContaining('INVALID_REQUEST') }))
    expect(recordFailure).toHaveBeenCalledWith('vllm/qwen4-35b-a3b', expect.objectContaining({ message: expect.stringContaining('INVALID_REQUEST') }))
  })
})
