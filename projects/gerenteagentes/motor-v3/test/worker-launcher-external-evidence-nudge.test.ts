// @vitest-environment node
// ---------------------------------------------------------------------------
// Regressão — subtarefa 2147 (task 1276, 2026-12-12): subtarefa de lane NORMAL
// com completion_kind='external_operation'. Duas sessões concluíram com
// ::DONE:: legítimo sem os rótulos literais de evidência; o laço principal
// tratava isso como falha de modelo — queimava tentativa da cadeia e promovia
// (flash → qwen4-5090 → vllm-4090), exatamente a classe que o incidente 3675
// já consertara no caminho de recuperação (re-brief único na MESMA sessão).
//
// Contrato corrigido: primeira violação de evidência com ::DONE:: presente →
// re-brief corretivo na MESMA sessão com a tentativa estornada; descumprimento
// reiterado → comportamento histórico (falha registrada, correctiveContext,
// promoção pela cadeia).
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

const DONE_SEM_EVIDENCIA = 'Validação externa concluída. Tudo ok.\n\n::DONE::'
const DONE_COM_EVIDENCIA = [
  '## O que foi feito',
  'Executei deploy.sh e confirmei a stack ativa.',
  '## Como verificar',
  'curl http://host.docker.internal:3004/health → 200.',
  '::DONE::',
].join('\n')

describe('WorkerLauncher — external_operation: re-brief na mesma sessão antes de queimar cadeia (2147)', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>
  let mockContext: PrimitiveContext
  let onModelFailure: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js')
    onModelFailure = vi.fn().mockResolvedValue(undefined)

    let seq = 0
    mocks.createSession.handler.mockImplementation(async (ctx: PrimitiveContext) => {
      seq++
      ctx.sessionId = `runtime-${seq}`
      ctx.sessionKey = `dev-key-${seq}`
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.parseReply.handler.mockImplementation(async (_ctx, params: { response: string }) => ({
      success: true,
      data: { hasDoneMarker: /::DONE::/.test(params.response ?? ''), response: params.response },
    }))
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true, data: { passed: true } })

    mockContext = {
      taskId: 'task-1276',
      subtaskId: 2147,
      executionId: 'exec-2147',
      generation: 1,
      projectSlug: 'test-project',
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      branchName: 'motor-v3/task/1276/2147/a1',
      agentId: 'test-agent',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as PrimitiveContext
  })

  function buildLauncher(overrides: Record<string, unknown> = {}) {
    return new WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 1000,
      globalTimeoutMs: 5000,
      sandboxRoot: '/tmp/sandbox',
      ...overrides,
    })
  }

  const run = (models: readonly string[] = ['m-a', 'm-b', 'm-c']) =>
    buildLauncher().executeTask(
      mockContext,
      'Validar deploy externo',
      models,
      onModelFailure,
      undefined,
      false,
      undefined,
      false,
      'external_operation',
    )

  it('primeira recusa de evidência: re-brief na MESMA sessão, sem promover modelo, tentativa estornada', async () => {
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({ success: true, data: { response: DONE_SEM_EVIDENCIA } })
      .mockResolvedValueOnce({ success: true, data: { response: DONE_COM_EVIDENCIA } })

    const result = await run()

    expect(result.success).toBe(true)
    expect(result.model).toBe('m-a') // sem promoção de modelo
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1) // mesma sessão
    const nudge = mocks.sendMessage.handler.mock.calls[1][1] as { message: string }
    expect(nudge.message).toContain('O que foi feito')
    expect(nudge.message).toContain('Como verificar')
    expect(onModelFailure).not.toHaveBeenCalled() // violação de protocolo não é culpa do modelo
  })

  it('descumprimento reiterado após o re-brief: queima a tentativa e promove pela cadeia (teto do nudge)', async () => {
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({ success: true, data: { response: DONE_SEM_EVIDENCIA } }) // m-a → nudge
      .mockResolvedValueOnce({ success: true, data: { response: DONE_SEM_EVIDENCIA } }) // m-a de novo → burn
      .mockResolvedValueOnce({ success: true, data: { response: DONE_COM_EVIDENCIA } }) // m-b cumpre

    const result = await run()

    expect(result.success).toBe(true)
    expect(result.model).toBe('m-b')
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(2) // segunda sessão só após o nudge falhar
    const nudgeCalls = mocks.sendMessage.handler.mock.calls.filter(
      ([, p]) => typeof (p as { message?: string }).message === 'string' && (p as { message: string }).message.includes('reorientação corretiva única'),
    )
    expect(nudgeCalls).toHaveLength(1) // nunca um segundo nudge
    const burn = mocks.sendMessage.handler.mock.calls.filter(
      ([, p]) => typeof (p as { message?: string }).message === 'string' && (p as { message: string }).message.includes('CORREÇÃO OBRIGATÓRIA'),
    )
    expect(burn).toHaveLength(1) // promoção carrega o correctiveContext histórico
  })
})
