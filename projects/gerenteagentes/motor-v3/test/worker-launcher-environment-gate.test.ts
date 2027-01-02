// @vitest-environment node
// ---------------------------------------------------------------------------
// Regressão do bloqueio 5489 / subtarefa 2760 (tarefa fix-nocode-worktree-env-5489):
// quando o run_build devolve resultado marcado como falha de AMBIENTE persistente
// (data.environmentFailure=true, após preparo sob demanda + UMA re-tentativa),
// o WorkerLauncher NÃO conta tentativa de cadeia, NÃO registra falha de modelo
// (sem cooldown) e NÃO promove modelo — devolve `environmentGateFailure` ao
// consumidor, que bloqueia com recomendação específica. Vale nos DOIS pontos
// que chamam runBuild.handler: laço principal e sessão recuperada.
// Espelha a estrutura de test/worker-launcher-session-create-transient.test.ts.
// ---------------------------------------------------------------------------
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

const ENV_GATE_FAILURE = {
  success: false,
  error: 'Build/testes falharam (build): Command failed: Cannot find package vitest',
  message: 'Falha de ambiente no worktree (build). Recomendação: verificar instalação das dependências do monorepo antes do gate.',
  data: { environmentFailure: true, stage: 'build', preparedOnDemand: true },
}
const CODE_GATE_FAILURE = {
  success: false,
  error: 'Build/testes falharam (test): erro de compilacao: tipo incompativel',
  data: { stdout: '', stderr: 'erro de compilacao' },
}

describe('WorkerLauncher — falha ambiental persistente no gate (bloqueio 5489)', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>
  let mockContext: PrimitiveContext
  let onModelFailure: ReturnType<typeof vi.fn>
  let handleFailure: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js')
    onModelFailure = vi.fn().mockResolvedValue(undefined)
    handleFailure = vi.fn().mockResolvedValue(undefined)
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Feito. ::DONE::' } })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true, response: 'Feito. ::DONE::' } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true, data: { passed: true } })

    mockContext = {
      taskId: 'task-env-5489',
      subtaskId: 2760,
      executionId: 'exec-2760',
      generation: 1,
      projectSlug: 'gerenteagentes',
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      branchName: 'motor-v3-work/subtask-env-5489-2760-a1',
      agentId: 'test-agent',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as PrimitiveContext
  })

  function buildLauncher(overrides: Record<string, unknown> = {}) {
    return new WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 1000,
      sandboxRoot: '/tmp/sandbox',
      handoffSessionOnTimeout: true,
      governedFailureHandler: { handleFailure },
      ...overrides,
    })
  }

  it('laço principal: resultado ambiental marcado estorna tentativa, sem cooldown/promoção, flag ao consumidor', async () => {
    mocks.runBuild.handler.mockResolvedValue(ENV_GATE_FAILURE)
    const launcher = buildLauncher()
    const recordSpy = vi.spyOn(launcher as unknown as { recordModelFailure: (...a: unknown[]) => unknown }, 'recordModelFailure')
      .mockImplementation(async () => undefined)

    const result = await launcher.executeTask(mockContext, 'Implementar suíte', ['m-a', 'm-b', 'm-c'], onModelFailure)

    expect(result.success).toBe(false)
    expect(result.environmentGateFailure).toBe(true)
    expect(result.buildPassed).toBe(false)
    expect(result.error).toContain('Cannot find package')
    // Tentativa ESTORNADA (precedente transientCreateFailure): nada consumido.
    expect(result.attempts).toBe(0)
    // Sem falha de modelo: nenhum cooldown, nenhum registro, nenhuma promoção.
    expect(recordSpy).not.toHaveBeenCalled()
    expect(onModelFailure).not.toHaveBeenCalled()
    expect(mockContext.generation).toBe(1)
    expect(result.model).toBe('m-a')
    // Sai imediatamente: um único gate, sem re-loop corretivo, sem esgotamento.
    expect(mocks.runBuild.handler).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
    expect(handleFailure).not.toHaveBeenCalled()
  })

  it('laço principal: falha de código SEM marca ambiental mantém o comportamento histórico (burn + cadeia)', async () => {
    mocks.runBuild.handler.mockResolvedValue(CODE_GATE_FAILURE)
    const launcher = buildLauncher({ maxAttempts: 2 })

    const result = await launcher.executeTask(mockContext, 'Implementar suíte', ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(false)
    expect(result.environmentGateFailure).toBeUndefined()
    expect(result.attempts).toBe(2)
    expect((result.failures ?? []).length).toBe(2)
    expect(mocks.runBuild.handler).toHaveBeenCalledTimes(2)
    expect(mockContext.generation).toBeGreaterThan(1)
  })

  it('sessão recuperada: gate ambiental marcado também devolve a flag (irmão do laço principal)', async () => {
    mocks.runBuild.handler.mockResolvedValue(ENV_GATE_FAILURE)
    const launcher = buildLauncher()

    const result = await launcher.recoverCompletedTask(mockContext, 'Feito. ::DONE::')

    expect(result.success).toBe(false)
    expect(result.environmentGateFailure).toBe(true)
    expect(result.buildPassed).toBe(false)
    expect(result.error).toContain('Cannot find package')
    expect(mocks.runBuild.handler).toHaveBeenCalledTimes(1)
  })

  it('sessão recuperada: falha de código sem marca mantém o retorno histórico', async () => {
    mocks.runBuild.handler.mockResolvedValue(CODE_GATE_FAILURE)
    const launcher = buildLauncher()

    const result = await launcher.recoverCompletedTask(mockContext, 'Feito. ::DONE::')

    expect(result.success).toBe(false)
    expect(result.environmentGateFailure).toBeUndefined()
    expect(result.error).toContain('erro de compilacao')
  })
})
