// @vitest-environment node
/**
 * task-p2-1381 subtarefa 1 — "Limites por provider": o fallback modelo-a-modelo do
 * ANALYST deve re-verificar a capacidade do provider EFETIVO antes de abrir sessão.
 * Sem isso, um candidato de OUTRO provider já saturado abre sessão mesmo assim —
 * "contagem por uma porta, uso por outra" (mesma classe dos incidentes 08/12 e do
 * merge 539b4e1b; evidência viva na tarefa task-p2-1379). Quando a cadeia inteira
 * esgota em saturação cross-provider, o runner propaga erro de CAPACIDADE para o
 * coordinator re-enfileirar duravelmente — nunca bloqueia nem consome tentativa.
 */
import { describe, expect, it, vi } from 'vitest'
import { ConsoleAnalystRunner } from '../src/analysis/ConsoleAnalystRunner.js'
import type { TaskSnapshot } from '../src/coordinator/TaskCoordinator.js'

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-1381', title: 'Revisão do Analista v1.1', description: 'Hardening', taskType: 'desenvolvimento',
    agentId: 'agent-1', projectSlug: 'biblioteca', repoPath: '/repo', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0, ...overrides,
  }
}

const PLAN_RESPONSE = JSON.stringify({
  subtarefas: [{ seq: 1, titulo: 'Corrigir', scope: 'Escopo', acceptance_criteria: ['OK'], deliverables: ['Código'], requirements_covered: ['REQ-1'], depends_on: [] }],
  requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement_id: 'REQ-1', subtasks: [1] }],
})

/** Console fake. Por sessão o runner consulta getStatus duas vezes:
 * a 1ª confirma o bloco de contexto ('CONTEXTO_RECEBIDO'), a 2ª traz o plano.
 * Padrão copiado de test/analysis-reserved-model-chain.test.ts. */
function consoleApi() {
  let statusCalls = 0
  return {
    createSession: vi.fn(async () => ({ sessionId: `session-${statusCalls}-${Math.random()}`, sessionKey: 'key', agentId: 'agent-1' })),
    sendMessage: vi.fn(async () => {}),
    getSessionStatus: vi.fn().mockImplementation(async () => {
      const callInSession = (statusCalls++ % 2)
      return { isComplete: true, lastResponse: callInSession === 0 ? 'CONTEXTO_RECEBIDO' : PLAN_RESPONSE }
    }),
  } as any & { createSession: ReturnType<typeof vi.fn>; _sessions?: number; sessionsExpected?: number }
}

/** Pool MySQL fake — apenas para o re-check de capacidade (sem SQL real). */
function capacityPool() {
  const connection = { beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), query: vi.fn() }
  return { pool: { getConnection: vi.fn(async () => connection) }, _conn: connection } as any
}

const CHAIN = ['alibaba/qwen3.8-flash', 'llama-cpu-qwen4/qwen4-35b-a3b-cpu'] // reservado primeiro; fallback cruza provider

describe('ConsoleAnalystRunner — re-check de capacidade no fallback cross-provider (task-p2-1381/2440)', () => {
  it('candidato sem par reservado abre sessão normalmente (comportamento legado intacto)', async () => {
    // Sem reservedProvider → não há candidato cross-provider a disputar cota nova.
    const api = consoleApi()
    const runner = new ConsoleAnalystRunner(api, { workspacePreflight: false, pollIntervalMs: 0 })
    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(api.createSession).toHaveBeenCalledTimes(1)
  })

  it('fallback para provider SATURADO não cria sessão e propaga erro de CAPACIDADE', async () => {
    const unavailable = new Error(`Console HTTP 500: {"error":{"code":"INVALID_REQUEST","message":"model not allowed"}}`)
    const api = consoleApi()
    api.createSession.mockRejectedValueOnce(unavailable) // candidato reservado falha → cai no fallback
    const decideCalls: Array<string> = []
    const { pool } = capacityPool() as any
    // Nenhum provider com cota neste cenário: o único restante está saturado.
    const availableByProvider: Record<string, boolean> = {}
    const runner = new ConsoleAnalystRunner(api, {
      workspacePreflight: false, pollIntervalMs: 0, capacityPool: pool,
      modelChainResolver: async () => CHAIN,
      decideCapacity: async (_conn, provider) => {
        decideCalls.push(provider!)
        return { available: !!availableByProvider[provider!], limitScope: 'provider', limitValue: 1 }
      },
      promptResolver: { resolve: async () => ({ text: 'prompt', contractText: '', contractSchema: undefined }) },
    })

    await expect(runner.start(task({ reservedProvider: 'alibaba' }), 'exec-1')).rejects.toThrowError(/fallback_analysis_provider_saturated/)
    // Decidiu do candidato cross-provider antes de abrir qualquer sessão extra.
    expect(decideCalls).toContain('llama-cpu-qwen4')
    // Nenhuma sessão criada em provider saturado; só a tentativa inicial no reservado que falhou.
    expect(api.createSession).toHaveBeenCalledTimes(1)
  })

  it('candidato cross-provider COM cota abre sessão e conclui a análise (reservado falha → fallback com capacidade)', async () => {
    const unavailable = new Error(`Console HTTP 500: {"error":{"code":"INVALID_REQUEST","message":"model not allowed"}}`)
    const api = consoleApi()
    api.createSession.mockRejectedValueOnce(unavailable) // reservado (alibaba) falha → fallback para llama-cpu-qwen4 com cota
    const decideCalls: Array<string> = []
    const { pool } = capacityPool() as any
    const availableByProvider: Record<string, boolean> = { alibaba: false, ['llama-cpu-qwen4']: true } // só o segundo tem cota
    const runner = new ConsoleAnalystRunner(api, {
      workspacePreflight: false, pollIntervalMs: 0, capacityPool: pool,
      modelChainResolver: async () => CHAIN,
      decideCapacity: async (_conn, provider) => {
        decideCalls.push(provider!)
        return { available: !!availableByProvider[provider!], limitScope: 'provider', limitValue: 1 }
      },
      promptResolver: { resolve: async () => ({ text: 'prompt', contractText: '', contractSchema: undefined }) },
    })

    await expect(runner.start(task({ reservedProvider: 'alibaba' }), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(decideCalls).toContain('llama-cpu-qwen4') // re-check do candidato cross-provider antes da sessão
    expect(api.createSession).toHaveBeenCalledTimes(2) // reservado (falhou) + llama-cpu-qwen4 com cota (sucesso)
  })

  it('sem capacityPool configurado o fluxo é idêntico ao legado (nenhum gate novo)', async () => {
    const unavailable = new Error(`Console HTTP 500: {"error":{"code":"INVALID_REQUEST","message":"model not allowed"}}`)
    const api = consoleApi()
    api.createSession.mockRejectedValueOnce(unavailable) // sem re-check → ambos os candidatos tentados normalmente
    const runner = new ConsoleAnalystRunner(api, {
      workspacePreflight: false, pollIntervalMs: 0, modelChainResolver: async () => CHAIN,
      promptResolver: { resolve: async () => ({ text: 'prompt', contractText: '', contractSchema: undefined }) },
    })

    await expect(runner.start(task({ reservedProvider: 'alibaba' }), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(api.createSession).toHaveBeenCalledTimes(2) // sem re-check → segundo candidato tentado mesmo assim
  })
})

describe('providerCapacityWait — helpers puros do re-check', () => {
  it('analystFallbackEffectiveProvider deriva provider do prefixo org/model', async () => {
    const { analystFallbackEffectiveProvider } = await import('../src/shared/providerCapacityWait.js')
    expect(analystFallbackEffectiveProvider({ model: 'vllm/qwen4-35b-a3b' })).toBe('vllm')
    expect(analystFallbackEffectiveProvider({ model: 'llama-cpu-qwen4/qwen4-35b-a3b-cpu' })).toBe('llama-cpu-qwen4')
    expect(analystFallbackEffectiveProvider({ model: 'sem-prefixo' })).toBeNull()
  })

  it('isCrossProviderFallback detecta candidato de outro provider vs reservado', async () => {
    const { isCrossProviderFallback } = await import('../src/shared/providerCapacityWait.js')
    expect(isCrossProviderFallback({ model: 'vllm/x' }, 'alibaba')).toBe(true)
    expect(isCrossProviderFallback({ model: 'alibaba/x' }, 'alibaba')).toBe(false) // mesmo provider → não disputa cota nova aqui
    expect(isCrossProviderFallback({ model: 'x' }, null)).toBe(false) // sem reservado → legado intacto
  })

  it('recheckAnalystFallbackCapacity propaga decisão saturada e respeita conexão do chamador', async () => {
    const { recheckAnalystFallbackCapacity, AnalystProviderCapacityHeldError } = await import('../src/shared/providerCapacityWait.js')
    const connection = {} as any
    let calledWithConnection = false
    let seenProvider: string | null = null
    let seenPhase = ''
    const decide = vi.fn(async (conn: unknown, provider: string | null, phase: string) => {
      calledWithConnection = conn === connection
      seenProvider = provider
      seenPhase = phase
      return { available: false, limitScope: null, limitValue: 1 }
    })
    expect(await recheckAnalystFallbackCapacity(connection, { model: 'vllm/x' }, { decide })).toBe('saturated')
    expect(calledWithConnection).toBe(true)
    expect(seenProvider).toBe('vllm') // provider efetivo derivado do prefixo org/model
    expect(seenPhase).toBe('analysis')
    // Erro de capacidade é instância própria com detail p/ o coordinator.
    const held = new AnalystProviderCapacityHeldError('msg', { reasonCode: 'provider_limit_held' })
    expect(held.detail.reasonCode).toBe('provider_limit_held')
  })
})
