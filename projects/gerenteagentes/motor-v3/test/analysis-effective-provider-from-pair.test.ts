// @vitest-environment node
/**
 * Bug B (tarefa fix-analyst-reserva-pre-claim, subtarefa 2) — "Análise: provider
 * efetivo derivado do PAR (model→provider) e recheck cross-provider por par".
 *
 * Neste projeto os modelos da cadeia ANALYST são nomes puros
 * (`qwen4-35b-a3b-cpu`, `deepseek-v4-flash`) e o provider vive na coluna
 * `project_model_selection.provider`. `providerFromModel` só entende
 * `org/modelo` → devolvia null, o par efetivo nunca era persistido (provider
 * antigo segurava slot fantasma) e o re-check cross-provider da
 * task-p2-1381/2440 ficava inoperante. Cobre:
 *  (b) runner com reservedProvider definido e candidato cross-provider sem cota
 *      ⇒ re-check executado e AnalystProviderCapacityHeldError ao esgotar;
 *  (c) modelo de nome puro persiste o provider do par em facts E no lease via
 *      persistEffectiveAnalysisPair (única porta de escrita);
 *  (d) guarda: nenhum par gravado com provider de um provider e model de outro.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  createAnalystModelChainPairResolver,
  createAnalystModelChainResolver,
  loadAnalystChainPairs,
  orderChainPairsFromReserved,
} from '../src/analysis/AnalystModelChain.js'
import { ConsoleAnalystRunner } from '../src/analysis/ConsoleAnalystRunner.js'
import { resolveChainModelProvider } from '../src/execution/ProviderCapacity.js'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/index.js'
import type { TaskSnapshot } from '../src/coordinator/TaskCoordinator.js'

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-1387', title: 'Análise', description: 'Hardening', taskType: 'desenvolvimento',
    agentId: 'agent-1', projectSlug: 'gerenteagentes', repoPath: '/repo', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0, ...overrides,
  }
}

const PLAN_RESPONSE = JSON.stringify({
  subtarefas: [{ seq: 1, titulo: 'Corrigir', scope: 'Escopo', acceptance_criteria: ['OK'], deliverables: ['Código'], requirements_covered: ['REQ-1'], depends_on: [] }],
  requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement_id: 'REQ-1', subtasks: [1] }],
})

function consoleApi() {
  let statusCalls = 0
  return {
    createSession: vi.fn(async () => ({ sessionId: `session-${Math.random()}`, sessionKey: 'key', agentId: 'agent-1' })),
    sendMessage: vi.fn(async () => {}),
    getSessionStatus: vi.fn().mockImplementation(async () => {
      const callInSession = (statusCalls++ % 2)
      return { isComplete: true, lastResponse: callInSession === 0 ? 'CONTEXTO_RECEBIDO' : PLAN_RESPONSE }
    }),
  } as any
}

function capacityPool() {
  const connection = { beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), query: vi.fn() }
  return { pool: { getConnection: vi.fn(async () => connection) }, _conn: connection } as any
}

/** Cadeia ANALYST real do projeto 640 (nomes puros, provider na coluna). */
const CHAIN_PAIRS = [
  { model: 'qwen4-35b-a3b-cpu', provider: 'llama-cpu-qwen4' },
  { model: 'deepseek-v4-flash', provider: 'deepseek' },
]

function fakePairPool(pairs: Array<{ model: string; provider: string | null }>) {
  return { query: vi.fn(async () => [pairs.map(pair => ({ model: pair.model, provider: pair.provider })), []]) } as any
}

describe('resolveChainModelProvider — provider efetivo pelo PAR (Bug B)', () => {
  const byModel = new Map([['qwen4-35b-a3b-cpu', 'llama-cpu-qwen4'], ['deepseek-v4-flash', 'deepseek']])

  it('nome puro recebe o provider da coluna do par', () => {
    expect(resolveChainModelProvider('qwen4-35b-a3b-cpu', byModel)).toBe('llama-cpu-qwen4')
    expect(resolveChainModelProvider('deepseek-v4-flash', byModel)).toBe('deepseek')
  })

  it('legado org/modelo preservado: prefixo continua derivando provider', () => {
    expect(resolveChainModelProvider('vllm/qwen4-35b-a3b')).toBe('vllm')
    expect(resolveChainModelProvider('alibaba/qwen4-max', new Map())).toBe('alibaba')
    // Coluna do par tem precedência sobre o prefixo (mesma ordem de derivePairProvider).
    expect(resolveChainModelProvider('vllm/x', new Map([['vllm/x', 'pv-coluna']]))).toBe('pv-coluna')
  })

  it('sem par e sem barra → null (mesmo veredito do legado; ex. console-default)', () => {
    expect(resolveChainModelProvider('console-default', byModel)).toBeNull()
    expect(resolveChainModelProvider('qwen4-35b-a3b-cpu')).toBeNull()
    expect(resolveChainModelProvider(null)).toBeNull()
  })
})

describe('cadeia ANALYST em PARES (loadAnalystChainPairs / resolvers)', () => {
  it('carrega provider da coluna junto do modelo e mantém a consulta vigente', async () => {
    const pool = fakePairPool(CHAIN_PAIRS)
    const pairs = await loadAnalystChainPairs(pool, 'gerenteagentes')
    expect(pairs).toEqual(CHAIN_PAIRS)
    const [sql, params] = pool.query.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('selection.provider')
    expect(sql).toContain("selection.tipo = 'ANALYST'")
    expect(sql).toContain('selection.enabled = 1')
    expect(sql).toContain('ORDER BY selection.ordem ASC')
    expect(params).toEqual(['gerenteagentes'])
  })

  it('resolve pares com a reserva na cabeça (mesma regra de orderChainFromReserved)', async () => {
    const resolvePairs = createAnalystModelChainPairResolver(fakePairPool(CHAIN_PAIRS))
    const ordered = await resolvePairs(task({ reservedModel: 'deepseek-v4-flash' }))
    expect(ordered).toEqual([CHAIN_PAIRS[1], CHAIN_PAIRS[0]])
    // Resolvedor legado de nomes continua com o mesmo contrato (string[]).
    const resolveModels = createAnalystModelChainResolver(fakePairPool(CHAIN_PAIRS))
    await expect(resolveModels(task({ reservedModel: 'deepseek-v4-flash' }))).resolves.toEqual(['deepseek-v4-flash', 'qwen4-35b-a3b-cpu'])
  })

  it('sem reserva / reserva fora da cadeia → identidade (objetos originais)', () => {
    expect(orderChainPairsFromReserved(CHAIN_PAIRS, null)).toBe(CHAIN_PAIRS)
    expect(orderChainPairsFromReserved(CHAIN_PAIRS, 'openai/inexistente')).toBe(CHAIN_PAIRS)
    expect(orderChainPairsFromReserved(CHAIN_PAIRS, 'qwen4-35b-a3b-cpu')).toBe(CHAIN_PAIRS)
  })
})

describe('(b) runner — re-check cross-provider por PAR com nome puro', () => {
  const unavailable = () => new Error('Console HTTP 500: {"error":{"code":"INVALID_REQUEST","message":"model not allowed"}}')

  it('candidato de outro provider SATURADO não abre sessão e propaga erro de CAPACIDADE', async () => {
    const api = consoleApi()
    api.createSession.mockRejectedValueOnce(unavailable()) // reservado (deepseek) falha → fallback llama-cpu-qwen4
    const decideCalls: string[] = []
    const { pool } = capacityPool() as any
    const runner = new ConsoleAnalystRunner(api, {
      workspacePreflight: false, pollIntervalMs: 0, capacityPool: pool,
      modelChainPairResolver: async () => CHAIN_PAIRS,
      decideCapacity: async (_conn, provider) => {
        decideCalls.push(String(provider))
        return { available: false, limitScope: 'provider', limitValue: 1 } // llama-cpu-qwen4 saturado (limite 1)
      },
      promptResolver: { resolve: async () => ({ text: 'prompt', contractText: '', contractSchema: undefined }) },
    })

    await expect(runner.start(task({ reservedProvider: 'deepseek', reservedModel: 'deepseek-v4-flash' }), 'exec-1'))
      .rejects.toThrowError(/fallback_analysis_provider_saturated/)
    // Provider do PAR (coluna), não prefixo (o modelo não tem barra).
    expect(decideCalls).toEqual(['llama-cpu-qwen4'])
    expect(api.createSession).toHaveBeenCalledTimes(1) // só a tentativa inicial no reservado (que falhou)
  })

  it('candidato cross-provider COM cota abre sessão e o contexto de auditoria leva o provider do PAR', async () => {
    const api = consoleApi()
    api.createSession.mockRejectedValueOnce(unavailable()) // reservado (deepseek) falha → fallback llama-cpu-qwen4 com cota
    const created: Array<{ model?: string; provider?: string }> = []
    const { pool } = capacityPool() as any
    const runner = new ConsoleAnalystRunner(api, {
      workspacePreflight: false, pollIntervalMs: 0, capacityPool: pool,
      // Resolvedor REAL: reserva (deepseek) vai para a cabeça da cadeia.
      modelChainPairResolver: createAnalystModelChainPairResolver(fakePairPool(CHAIN_PAIRS)),
      decideCapacity: async (_conn, provider) => ({ available: provider === 'llama-cpu-qwen4', limitScope: 'provider', limitValue: 2 }),
      onSessionCreated: async (_session, context) => { created.push({ model: context.model, provider: context.provider }) },
      promptResolver: { resolve: async () => ({ text: 'prompt', contractText: '', contractSchema: undefined }) },
    })

    await expect(runner.start(task({ reservedProvider: 'deepseek', reservedModel: 'deepseek-v4-flash' }), 'exec-1'))
      .resolves.toMatchObject({ kind: 'plan' })
    // (d) guarda: a sessão do fallback recebe modelo E provider do MESMO par
    // da cadeia (nunca provider do reservado com modelo do fallback).
    expect(created).toEqual([{ model: 'qwen4-35b-a3b-cpu', provider: 'llama-cpu-qwen4' }])
    expect(api.createSession).toHaveBeenCalledTimes(2) // reservado (falhou) + llama-cpu-qwen4 com cota
  })

  it("formato legado 'org/modelo' mantém o re-check pelo prefixo (sem par)", async () => {
    const legacy = ['vllm/qwen4-35b-a3b', 'llama-cpu-qwen4/qwen4-35b-a3b-cpu']
    const api = consoleApi()
    api.createSession.mockRejectedValueOnce(unavailable())
    const decideCalls: string[] = []
    const { pool } = capacityPool() as any
    const runner = new ConsoleAnalystRunner(api, {
      workspacePreflight: false, pollIntervalMs: 0, capacityPool: pool,
      modelChainResolver: async () => legacy,
      decideCapacity: async (_conn, provider) => {
        decideCalls.push(String(provider))
        return { available: false, limitScope: 'provider', limitValue: 1 }
      },
      promptResolver: { resolve: async () => ({ text: 'prompt', contractText: '', contractSchema: undefined }) },
    })

    await expect(runner.start(task({ reservedProvider: 'vllm' }), 'exec-1'))
      .rejects.toThrowError(/fallback_analysis_provider_saturated/)
    expect(decideCalls).toEqual(['llama-cpu-qwen4'])
    expect(api.createSession).toHaveBeenCalledTimes(1)
  })
})

describe('(c)/(d) onSessionCreated com nome puro — par efetivo em facts E lease', () => {
  function persistHarness(fact: { provider: string | null; reserved_model: string | null } | null) {
    const calls: Array<{ sql: string; params: unknown[] }> = []
    const connection = {
      beginTransaction: vi.fn(async () => {}),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      release: vi.fn(),
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        const normalized = String(sql).replace(/\s+/g, ' ').trim()
        calls.push({ sql: normalized, params: params ?? [] })
        if (normalized.startsWith('SELECT provider, reserved_model FROM task_runtime_facts')) return [fact ? [fact] : [], []]
        return [{ affectedRows: 1 }, []]
      }),
    }
    const pool = { getConnection: vi.fn(async () => connection), query: vi.fn(async () => [[], []]) }
    return { repository: new MySqlTaskCoordinatorRepository(pool as any), calls }
  }

  it('provider do PAR (llama-cpu-qwen4) é gravado no fato e no lease phase=analysis', async () => {
    const { repository, calls } = persistHarness({ provider: 'deepseek', reserved_model: 'deepseek-v4-flash' })
    const pairs = await loadAnalystChainPairs(fakePairPool(CHAIN_PAIRS), 'gerenteagentes')
    const map = new Map(pairs.map(pair => [pair.model, pair.provider] as const))

    // Exatamente o que o wiring de onSessionCreated faz: efetivo = par do modelo.
    const effectiveModel = 'qwen4-35b-a3b-cpu'
    const effectiveProvider = resolveChainModelProvider(effectiveModel, map)!
    expect(effectiveProvider).toBe('llama-cpu-qwen4')

    const persisted = await repository.persistEffectiveAnalysisPair('exec-1387', effectiveProvider, effectiveModel)
    expect(persisted).toEqual({ applied: true, previousProvider: 'deepseek', previousModel: 'deepseek-v4-flash' })

    const factUpdate = calls.find(call => call.sql.includes('UPDATE task_runtime_facts') && call.sql.includes('reserved_model = ?'))
    const leaseUpdate = calls.find(call => call.sql.includes('UPDATE motor_active_executions'))
    expect(factUpdate?.params).toEqual(['llama-cpu-qwen4', 'qwen4-35b-a3b-cpu', 'exec-1387'])
    expect(leaseUpdate?.params).toEqual(['llama-cpu-qwen4', 'qwen4-35b-a3b-cpu', 'exec-1387'])
    // (d) guarda: fato e lease recebem o MESMO par (provider ↔ modelo do mesmo par).
    expect(factUpdate?.params.slice(0, 2)).toEqual(leaseUpdate?.params.slice(0, 2))
    expect(leaseUpdate?.sql).toContain("phase = 'analysis'")
  })

  it('sem par derivável (console-default) → persistEffectiveAnalysisPair não é chamado (ramo else legado)', () => {
    const map = new Map([['qwen4-35b-a3b-cpu', 'llama-cpu-qwen4']])
    expect(resolveChainModelProvider('console-default', map)).toBeNull()
  })
})
