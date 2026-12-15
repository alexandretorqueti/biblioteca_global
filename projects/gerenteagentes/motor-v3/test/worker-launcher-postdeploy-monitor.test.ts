// @vitest-environment node
// ---------------------------------------------------------------------------
// Regressão — tarefa 1284 (postdeploy-done-marker-preservar-veredito, 2026-12-15):
// Parede final da verificação pós-deploy — batch 1929 (deploy c3bab4a4): a
// sessão do monitor em marketing-global trabalhou 14min, produziu 8778 chars
// com 'VEREDITO: INCONGRUENTE' e findings reais, mas encerrou SEM ::DONE::;
// o WorkerLauncher devolveu sucesso=false com response vazio na exaustão e o
// PostDeployVerifier gravou INCONCLUSIVO com raw:"" — a evidência foi
// descartada.
//
// Três correções sob teste:
// (1) exaustão preserva a última resposta não-vazia da sessão no
//     WorkerResult.response (COEXISTINDO com error/failures);
// (2) missão sem workspace (PostDeployVerifier passa worktreePath:'') não
//     executa verifyGit/runBuild — o ::DONE:: conclui sucesso direto;
// (3) caminho monitor: primeira violação de formato gera re-brief ÚNICO na
//     MESMA sessão com tentativa estornada (contador próprio); reiteração cai
//     no comportamento histórico.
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

const VEREDITO_INCONGRUENTE = [
  'Verifiquei a produção após o deploy batch 1929.',
  'VEREDITO: INCONGRUENTE',
  '',
  '## Findings',
  '',
  '### Tarefa: 1281',
  '- Descrição: botão Regenerar do drawer peça 7 invisível no viewport.',
  '- Evidência: browser 375x667, bundle, DB inspecionados.',
  '- Severidade: high',
].join('\n')

describe('WorkerLauncher — pós-deploy monitor: preservar veredito, sem worktree, re-brief de formato (1284)', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>
  let onModelFailure: ReturnType<typeof vi.fn>

  function makeMonitorContext(overrides: Partial<PrimitiveContext> = {}): PrimitiveContext {
    return {
      taskId: 'task-1284',
      databaseTaskId: 1284,
      projectId: 7,
      executionId: 'exec-1284',
      generation: 1,
      projectSlug: 'marketing-global',
      repoPath: '/tmp/repo',
      worktreePath: '',
      branchName: '',
      baseCommitSha: '',
      sessionKind: 'monitor' as const,
      agentId: 'marketing-global',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      ...overrides,
    } as unknown as PrimitiveContext
  }

  function buildLauncher(overrides: Record<string, unknown> = {}) {
    return new WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 1000,
      globalTimeoutMs: 5000,
      sandboxRoot: '/tmp/sandbox',
      ...overrides,
    })
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js')
    onModelFailure = vi.fn().mockResolvedValue(undefined)

    let seq = 0
    mocks.createSession.handler.mockImplementation(async (ctx: PrimitiveContext) => {
      seq++
      ctx.sessionId = `runtime-${seq}`
      ctx.sessionKey = `monitor-key-${seq}`
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.parseReply.handler.mockImplementation(async (_ctx, params: { response: string }) => ({
      success: true,
      data: { hasDoneMarker: /::DONE::/.test(params.response ?? ''), response: params.response },
    }))
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true })
  })

  // (1) + (3): monitor emite o veredito SEM ::DONE:: com maxAttempts=1.
  // Sem o re-brief, a exaustão precisa devolver a resposta preservada.
  it('exaustão com VEREDITO e sem ::DONE:: devolve a última resposta não-vazia junto com error', async () => {
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: VEREDITO_INCONGRUENTE } })

    // maxAttempts=1: sem re-brief de formato (counter só existe a partir da 2ª
    // violação), a tentativa é consumida e o laço esgota — a evidência DEVE
    // sobreviver no resultado.
    const launcher = buildLauncher({ maxAttempts: 1 })
    const context = makeMonitorContext()
    // Sem sessionId, o re-brief de formato não dispara (guard explícito).
    const result = await launcher.executeTask(context, VEREDITO_INCONGRUENTE, ['m-a'], onModelFailure)

    expect(result.success).toBe(false)
    expect(result.error).toContain('Esgotado número máximo de tentativas')
    expect(result.response).toBe(VEREDITO_INCONGRUENTE) // evidência preservada
    expect(result.response).toContain('VEREDITO: INCONGRUENTE')
    expect(Array.isArray(result.failures)).toBe(true)
    expect(result.failures!.length).toBeGreaterThan(0)
  })

  // (3): primeira violação de formato no caminho monitor → re-brief ÚNICO na
  // MESMA sessão com tentativa estornada; a segunda resposta cumpre.
  it('monitor sem ::DONE::: exatamente 1 re-brief same-session com tentativa estornada', async () => {
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({ success: true, data: { response: VEREDITO_INCONGRUENTE } })
      .mockResolvedValueOnce({ success: true, data: { response: `${VEREDITO_INCONGRUENTE}\n\n::DONE::` } })

    const context = makeMonitorContext()
    const result = await buildLauncher().executeTask(context, VEREDITO_INCONGRUENTE, ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(true)
    expect(result.model).toBe('m-a') // sem promoção de modelo por formato
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1) // MESMA sessão
    const nudge = mocks.sendMessage.handler.mock.calls[1][1] as { message: string }
    expect(nudge.message).toContain('::DONE::') // re-brief ensina o marcador
    expect(onModelFailure).not.toHaveBeenCalled() // violação de formato ≠ culpa do modelo
  })

  // (3): descumprimento reiterado → comportamento histórico (consome tentativa).
  it('monitor reiterado sem ::DONE:: cai no comportamento histórico preservando a resposta na exaustão', async () => {
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: VEREDITO_INCONGRUENTE } })

    const context = makeMonitorContext()
    // maxAttempts=2: primeira violação → re-brief (estorno, ainda tentativa 1);
    // segunda violação → histórico: consome a tentativa e esgota.
    const result = await buildLauncher({ maxAttempts: 2 }).executeTask(context, VEREDITO_INCONGRUENTE, ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(false)
    expect(result.error).toContain('Esgotado número máximo de tentativas')
    expect(result.response).toBe(VEREDITO_INCONGRUENTE) // evidência preservada mesmo na exaustão
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(2) // re-brief na MESMA sessão (1ª), burn abre nova
    const nudges = mocks.sendMessage.handler.mock.calls.filter(
      ([, p]) => typeof (p as { message?: string }).message === 'string'
        && (p as { message: string }).message.includes('protocolo de conclusão'),
    )
    // 1 re-brief de formato (monitor) + 1 nudge histórico que o próprio ramo
    // "sem ::DONE::" sempre emite antes de queimar — nunca um TERCEIRO.
    expect(nudges).toHaveLength(2)
  })

  // (2): ::DONE:: com worktreePath:'' conclui sucesso SEM verifyGit/runBuild
  // (o gate de git rodaria `git status` com cwd:'' e queimaria a tentativa).
  it('monitor com ::DONE:: e worktreePath vazio conclui sucesso sem executar verifyGit/runBuild', async () => {
    mocks.waitForCompletion.handler.mockResolvedValue({
      success: true,
      data: { response: `${VEREDITO_INCONGRUENTE}\n\n::DONE::` },
    })

    const context = makeMonitorContext()
    const result = await buildLauncher().executeTask(context, VEREDITO_INCONGRUENTE, ['m-a'], onModelFailure)

    expect(result.success).toBe(true)
    expect(result.hasChanges).toBe(false)
    expect(result.buildPassed).toBe(true)
    expect(result.response).toContain('VEREDITO: INCONGRUENTE')
    expect(mocks.verifyGit.handler).not.toHaveBeenCalled()
    expect(mocks.runBuild.handler).not.toHaveBeenCalled()
  })

  // (d): caminho DEV com worktree NÃO é afetado — o gate de git continua
  // obrigatório e a resposta de esgotamento não muda de forma.
  it('caminho DEV com worktree: verifyGit obrigatório e exaustão sem resposta vazia preservada (comportamento histórico)', async () => {
    mocks.waitForCompletion.handler.mockResolvedValue({
      success: true,
      data: { response: 'Fiz as alterações. ::DONE::' },
    })
    mocks.verifyGit.handler.mockResolvedValue({ success: false, error: 'fatal: not a git repository' })

    const context = {
      taskId: 'task-dev',
      subtaskId: 999,
      executionId: 'exec-dev',
      generation: 1,
      projectSlug: 'test-project',
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      branchName: 'motor-v3/task-dev/999/a1',
      agentId: 'test-agent',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as PrimitiveContext
    const result = await buildLauncher().executeTask(context, 'Implementar feature X', ['m-a'], onModelFailure)

    expect(mocks.verifyGit.handler).toHaveBeenCalled() // gate git NÃO foi pulado
    expect(result.success).toBe(false)
    // Evidência preservada vale para qualquer kind (veredito/relatório): a
    // última resposta não-vazia sobrevive à exaustão junto com error/failures.
    expect(result.response).toContain('Fiz as alterações')
  })
})
