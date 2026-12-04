/**
 * GF14 (task-p2-1173, subtarefa 4) — §8.1.5: emissor de `feature_fix_exhausted`
 * no esgotamento do worker de tarefa de correção, via hook isolado do
 * WorkerLauncher. Resolvers fakeáveis (pool/emit) — zero MySQL real.
 *
 * Aceites cobertos:
 * - worker_exhausted em syncfix-* → emitFeatureEvent com briefing completo do
 *   evento (eventCode, funcionalidadeId, batchId null, taskId, databaseTaskId,
 *   diagnostico) — reações/blocking/chat são do catálogo (0117), testados em
 *   feature-event-emitter.test.ts;
 * - deployfix-<batchId> → batchId extraído do external_id;
 * - tarefa comum → zero query além da checagem (gate puro por prefixo), zero
 *   emissão;
 * - funcionalidade_id NULL / tarefa inexistente → nenhuma emissão;
 * - flag desligada → no-op repassado do gate existente do emissor;
 * - throw injetado no hook → resultado do worker idêntico + eco estruturado
 *   `feature_fix_exhausted_hook_failed`;
 * - hook ausente → comportamento byte a byte com o atual.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import { createFeatureFixExhaustedHook } from '../src/features/feature-fix-exhausted.js'
import type { PrimitiveContext } from '../src/primitives/types.js'
import type { FeatureEventEmissionResult } from '../src/features/feature-event-emitter.js'

vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

function buildContext(overrides: Partial<PrimitiveContext> = {}): PrimitiveContext {
  return {
    taskId: 'task-123',
    subtaskId: 456,
    executionId: 'exec-789',
    generation: 1,
    projectSlug: 'test-project',
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/worktree',
    branchName: 'motor-v3/task-123/sub-456/a1',
    agentId: 'test-agent',
    db: {},
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...overrides,
  }
}

/** Mesmo cenário do teste de regressão governada: nunca ::DONE:: → esgotamento. */
function mockNeverDone(mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>) {
  mocks.createSession.handler.mockResolvedValue({ success: true })
  mocks.sendMessage.handler.mockResolvedValue({ success: true })
  mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Ainda trabalhando...' } })
  mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: false } })
}

const emittedResult: FeatureEventEmissionResult = {
  emitted: true, eventCode: 'feature_fix_exhausted', funcionalidadeId: 42, batchId: null, reactions: [],
}

describe('WorkerLauncher — hook onFeatureFixExhausted (§8.1.5)', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js') as never
  })

  it('chama o hook após o handleFailure governado, com contexto e diagnóstico, sem alterar o resultado', async () => {
    const order: string[] = []
    const governedFailureHandler = { handleFailure: vi.fn().mockImplementation(async () => { order.push('handleFailure'); return { governed: true } }) }
    const onFeatureFixExhausted = vi.fn().mockImplementation(async () => { order.push('hook') })
    const launcher = new WorkerLauncher({ maxAttempts: 2, governedFailureHandler, onFeatureFixExhausted } as never)
    mockNeverDone(mocks)

    const context = buildContext()
    const result = await launcher.executeTask(context, 'Implementar feature X')

    expect(result).toMatchObject({ success: false, attempts: 2 })
    expect(result.error).toContain('Esgotado número máximo de tentativas (2)')
    expect(onFeatureFixExhausted).toHaveBeenCalledTimes(1)
    const input = onFeatureFixExhausted.mock.calls[0][0]
    expect(input.context).toBe(context)
    expect(typeof input.errorMessage).toBe('string')
    expect(input.errorMessage.length).toBeGreaterThan(0)
    // Ordem canônica: handleFailure existente primeiro, hook depois.
    expect(order).toEqual(['handleFailure', 'hook'])
  })

  it('throw injetado no hook → eco feature_fix_exhausted_hook_failed e resultado idêntico ao atual', async () => {
    mockNeverDone(mocks)
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue({ governed: true }) }

    const withHook = new WorkerLauncher({
      maxAttempts: 2, governedFailureHandler,
      onFeatureFixExhausted: vi.fn().mockRejectedValue(new Error('pool explodiu')),
    } as never)
    const contextA = buildContext()
    const resultA = await withHook.executeTask(contextA, 'Implementar feature X')

    expect(resultA).toMatchObject({ success: false, attempts: 2 })
    expect(resultA.error).toContain('Esgotado número máximo de tentativas (2)')
    expect(governedFailureHandler.handleFailure).toHaveBeenCalledTimes(1)
    expect(contextA.logger?.warn).toHaveBeenCalledWith(
      'feature_fix_exhausted_hook_failed',
      expect.objectContaining({ taskId: 'task-123', subtaskId: 456, error: 'pool explodiu' }),
    )

    // Paridade byte a byte com o launcher sem hook (mesmo cenário, mesmos mocks).
    vi.clearAllMocks()
    mockNeverDone(mocks)
    const withoutHook = new WorkerLauncher({ maxAttempts: 2, governedFailureHandler } as never)
    const resultB = await withoutHook.executeTask(buildContext(), 'Implementar feature X')
    expect(resultA.error).toBe(resultB.error)
    expect(resultA.attempts).toBe(resultB.attempts)
    expect(resultA.success).toBe(resultB.success)
  })

  it('falha do handleFailure governado não impede o hook (isolamento nos dois sentidos)', async () => {
    mockNeverDone(mocks)
    const governedFailureHandler = { handleFailure: vi.fn().mockRejectedValue(new Error('catálogo fora')) }
    const onFeatureFixExhausted = vi.fn().mockResolvedValue(undefined)
    const launcher = new WorkerLauncher({
      maxAttempts: 2, governedFailureHandler, onFeatureFixExhausted,
    } as never)

    const result = await launcher.executeTask(buildContext(), 'Implementar feature X')

    expect(result.success).toBe(false)
    expect(onFeatureFixExhausted).toHaveBeenCalledTimes(1)
  })

  it('sem hook injetado (default no-op) → comportamento atual preservado, nenhum eco', async () => {
    mockNeverDone(mocks)
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue({ governed: true }) }
    const launcher = new WorkerLauncher({ maxAttempts: 2, governedFailureHandler } as never)
    const context = buildContext()

    const result = await launcher.executeTask(context, 'Implementar feature X')

    expect(result).toMatchObject({ success: false, attempts: 2 })
    expect(governedFailureHandler.handleFailure).toHaveBeenCalledWith(
      'worker_exhausted',
      expect.objectContaining({ taskId: 'task-123' }),
      expect.objectContaining({ code: 'WORKER_EXHAUSTED' }),
    )
    expect(context.logger?.warn).not.toHaveBeenCalledWith('feature_fix_exhausted_hook_failed', expect.anything())
  })

  it('ponta a ponta: worker_exhausted em syncfix-* com hook real + pool/emit fakeados emite o evento; tarefa comum não consulta', async () => {
    mockNeverDone(mocks)
    const pool = { query: vi.fn().mockResolvedValue([[{ funcionalidade_id: 42, external_id: 'syncfix-42-abc123' }], []]) }
    const emit = vi.fn().mockResolvedValue(emittedResult)
    const onFeatureFixExhausted = createFeatureFixExhaustedHook({ pool: pool as never, emit: emit as never })
    const launcher = new WorkerLauncher({
      maxAttempts: 2,
      governedFailureHandler: { handleFailure: vi.fn().mockResolvedValue({ governed: true }) } as never,
      onFeatureFixExhausted,
    })

    const result = await launcher.executeTask(
      buildContext({ taskId: 'syncfix-42-abc123', databaseTaskId: 1043 }),
      'Corrigir conflito de merge',
    )

    expect(result.success).toBe(false)
    expect(pool.query).toHaveBeenCalledTimes(1)
    expect(pool.query.mock.calls[0][0]).toContain('SELECT funcionalidade_id, external_id FROM tarefas WHERE external_id = ?')
    expect(pool.query.mock.calls[0][1]).toEqual(['syncfix-42-abc123'])
    expect(emit).toHaveBeenCalledTimes(1)
    const input = emit.mock.calls[0][0]
    expect(input).toMatchObject({
      eventCode: 'feature_fix_exhausted',
      funcionalidadeId: 42,
      batchId: null,
      taskId: 'syncfix-42-abc123',
      databaseTaskId: 1043,
    })
    expect(typeof input.diagnostico).toBe('string')
    expect(input.diagnostico.length).toBeGreaterThan(0)
    expect(input.deps.pool).toBe(pool)

    // Tarefa comum: zero query, zero emissão (além do primeiro cenário).
    const resultComum = await launcher.executeTask(buildContext({ taskId: 'task-123' }), 'Implementar feature X')
    expect(resultComum.success).toBe(false)
    expect(pool.query).toHaveBeenCalledTimes(1) // nenhuma query NOVA
    expect(emit).toHaveBeenCalledTimes(1) // nenhuma emissão NOVA
  })
})

describe('createFeatureFixExhaustedHook — resolução e gate §8.1.5', () => {
  const baseInput = (overrides: Partial<PrimitiveContext> = {}) => ({
    context: buildContext(overrides),
    errorMessage: 'Esgotado número máximo de tentativas (3): erro do worker',
  })

  it('syncfix-* com funcionalidade → 1 emissão com batchId null e contexto completo', async () => {
    const pool = { query: vi.fn().mockResolvedValue([[{ funcionalidade_id: 7, external_id: 'syncfix-7-deadbeef' }], []]) }
    const emit = vi.fn().mockResolvedValue(emittedResult)
    const hook = createFeatureFixExhaustedHook({ pool: pool as never, emit: emit as never })

    const out = await hook({ ...baseInput({ taskId: 'syncfix-7-deadbeef', databaseTaskId: 900 }) })

    expect(out).toEqual({ ran: true, emission: emittedResult })
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit.mock.calls[0][0]).toMatchObject({
      eventCode: 'feature_fix_exhausted', funcionalidadeId: 7, batchId: null,
      taskId: 'syncfix-7-deadbeef', databaseTaskId: 900,
      diagnostico: 'Esgotado número máximo de tentativas (3): erro do worker',
    })
  })

  it('deployfix-<batchId> → batchId extraído do external_id', async () => {
    const pool = { query: vi.fn().mockResolvedValue([[{ funcionalidade_id: 9, external_id: 'deployfix-555' }], []]) }
    const emit = vi.fn().mockResolvedValue({ ...emittedResult, batchId: '555' })
    const hook = createFeatureFixExhaustedHook({ pool: pool as never, emit: emit as never })

    const out = await hook(baseInput({ taskId: 'deployfix-555', databaseTaskId: 901 }))

    expect(out).toMatchObject({ ran: true })
    expect(emit.mock.calls[0][0]).toMatchObject({
      eventCode: 'feature_fix_exhausted', funcionalidadeId: 9, batchId: '555', taskId: 'deployfix-555',
    })
  })

  it('tarefa comum → skipped not_fix_task com ZERO query e ZERO emissão', async () => {
    const pool = { query: vi.fn() }
    const emit = vi.fn()
    const hook = createFeatureFixExhaustedHook({ pool: pool as never, emit: emit as never })

    const out = await hook(baseInput({ taskId: 'refatorar-login' }))

    expect(out).toEqual({ ran: false, skipped: 'not_fix_task' })
    expect(pool.query).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
  })

  it('funcionalidade_id NULL → nenhuma emissão (zero efeito novo)', async () => {
    const pool = { query: vi.fn().mockResolvedValue([[{ funcionalidade_id: null, external_id: 'syncfix-1-aaa' }], []]) }
    const emit = vi.fn()
    const hook = createFeatureFixExhaustedHook({ pool: pool as never, emit: emit as never })

    const out = await hook(baseInput({ taskId: 'syncfix-1-aaa' }))

    expect(out).toEqual({ ran: false, skipped: 'no_funcionalidade' })
    expect(emit).not.toHaveBeenCalled()
  })

  it('tarefa inexistente no external_id → task_not_found, nenhuma emissão', async () => {
    const pool = { query: vi.fn().mockResolvedValue([[], []]) }
    const emit = vi.fn()
    const hook = createFeatureFixExhaustedHook({ pool: pool as never, emit: emit as never })

    const out = await hook(baseInput({ taskId: 'syncfix-2-bbb' }))

    expect(out).toEqual({ ran: false, skipped: 'task_not_found' })
    expect(emit).not.toHaveBeenCalled()
  })

  it('flag desligada → no-op repassado do gate do emissor, sem efeito próprio', async () => {
    const pool = { query: vi.fn().mockResolvedValue([[{ funcionalidade_id: 42, external_id: 'syncfix-42-abc' }], []]) }
    const emit = vi.fn().mockResolvedValue({ emitted: false, skipped: 'flag_desativada' })
    const hook = createFeatureFixExhaustedHook({ pool: pool as never, emit: emit as never })

    const out = await hook(baseInput({ taskId: 'syncfix-42-abc' }))

    expect(out).toEqual({ ran: true, emission: { emitted: false, skipped: 'flag_desativada' } })
  })

  it('databaseTaskId ausente no contexto → null (emissor decide o alvo do chat)', async () => {
    const pool = { query: vi.fn().mockResolvedValue([[{ funcionalidade_id: 3, external_id: 'syncfix-3-zzz' }], []]) }
    const emit = vi.fn().mockResolvedValue(emittedResult)
    const hook = createFeatureFixExhaustedHook({ pool: pool as never, emit: emit as never })

    await hook({ context: buildContext({ taskId: 'syncfix-3-zzz' }), errorMessage: 'x' })

    expect(emit.mock.calls[0][0].databaseTaskId).toBeNull()
  })
})
