import { describe, it, expect, vi, beforeEach } from 'vitest'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import { WorkerLauncher, buildContinuationPrompt } from '../src/worker-launcher/WorkerLauncher.js'
import { NO_CHANGES_MARKER_SENTENCE } from '../src/shared/noChangesInstruction.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

/**
 * Incidente da subtarefa 1718 (2026-12-03): o gate aceita ::DONE:: sem diff
 * (marcador ::NO_CHANGES::, allowNoChanges, base já entregue, evidência
 * legacy), mas o briefing de missão DEV só ensinava ::DONE::. O DEV respondeu
 * corretamente ::DONE:: sem diff e foi bloqueado duas vezes por usar um
 * protocolo que nunca lhe foi ensinado. Estes testes travam o ensino do
 * marcador no briefing (code_change e legado), na continuação e na
 * re-orientação do laço principal.
 */

vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

function briefingPara(completionKind: string | null): string {
  const consumer = new SubtaskExecutionConsumer(
    {} as never, {} as never, {} as never, {}, undefined,
  )
  const context = {
    taskId: 'task-1', subtaskId: 1, seq: 1, taskTitle: 't', taskDescription: 'd',
    title: 'sub', scope: 'escopo', deliverables: [], acceptanceCriteria: [],
    repoPath: '/data/workspace/projects/codigofonte/biblioteca-global',
    repoPathHost: '/home/alexandre/codigofonte/biblioteca-global',
    baseBranch: 'base-desenvolvimento', agentId: 'a', buildCommand: 'npm run build',
    testCommand: 'npm test', completionKind, generation: 1,
  }
  return (consumer as unknown as {
    buildHardcodedPrompt(c: unknown, w: string): { header: string }
  }).buildHardcodedPrompt(context, '/data/workspace/projects/agentes/gerenteagentes/worktrees/t/1/a1').header
}

describe('briefing DEV ensina o marcador ::NO_CHANGES:: (incidente 1718)', () => {
  it('code_change: briefing contem ::NO_CHANGES::, relatorio por extenso e marcador na ultima linha', () => {
    const header = briefingPara('code_change')
    expect(header).toContain('::NO_CHANGES::')
    expect(header).toContain('relatório de validação por extenso')
    expect(header).toContain('comandos executados')
    expect(header).toContain('última linha')
    expect(header).toContain('não altere o código apenas para produzir diff')
    expect(header).toContain('::DONE:: ::NO_CHANGES::')
  })

  it('legado/NULL: briefing tambem ensina o marcador (antes so analiticas recebiam o ensino)', () => {
    const header = briefingPara(null)
    expect(header).toContain('::NO_CHANGES::')
    expect(header).toContain('relatório de validação por extenso')
    expect(header).toContain('::DONE:: ::NO_CHANGES::')
  })

  it('consistencia com a formulacao existente (linha 812): mesma frase do marcador em todos os kinds', () => {
    // A formulação canônica é a mesma já usada para subtarefas analíticas.
    expect(briefingPara('no_code_change')).toContain(NO_CHANGES_MARKER_SENTENCE)
    expect(briefingPara('analysis')).toContain(NO_CHANGES_MARKER_SENTENCE)
    expect(briefingPara('code_change')).toContain(NO_CHANGES_MARKER_SENTENCE)
    expect(briefingPara(null)).toContain(NO_CHANGES_MARKER_SENTENCE)
  })

  it('external_operation mantem o proprio protocolo de evidencia estruturada', () => {
    const header = briefingPara('external_operation')
    expect(header).toContain('operação externa')
    expect(header).toContain('O que foi feito')
    expect(header).toContain('Como verificar')
  })
})

describe('buildContinuationPrompt ensina o marcador', () => {
  const context = { worktreePath: '/tmp/worktree' } as PrimitiveContext

  it('continuacao de sessao inclui ::NO_CHANGES:: e o relatorio por extenso', () => {
    const prompt = buildContinuationPrompt('Implementar feature X', context)
    expect(prompt).toContain('::DONE::')
    expect(prompt).toContain('::NO_CHANGES::')
    expect(prompt).toContain('relatório de validação por extenso')
    expect(prompt).toContain(NO_CHANGES_MARKER_SENTENCE)
  })
})

describe('re-orientacao do laco principal para DONE sem diff', () => {
  let launcher: WorkerLauncher
  let mockContext: PrimitiveContext
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js')
    launcher = new WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 1000,
      sandboxRoot: '/tmp/sandbox',
    })
    mockContext = {
      taskId: 'task-123',
      subtaskId: 456,
      executionId: 'exec-789',
      generation: 1,
      projectSlug: 'test-project',
      repoPath: '/tmp/repo-inexistente',
      worktreePath: '/tmp/worktree-inexistente',
      branchName: 'motor-v3/task-123/sub-456/a1',
      agentId: 'test-agent',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }
  })

  it('DONE sem diff gera re-brief corretivo que ensina ::NO_CHANGES:: (nao apenas "alterou o worktree")', async () => {
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({ success: true, data: { response: 'Bootstrap ja satisfeito na base. ::DONE::' } })
      .mockResolvedValueOnce({ success: true, data: { response: 'Validacao: git status limpo. ::DONE:: ::NO_CHANGES::' } })
    mocks.parseReply.handler
      .mockResolvedValueOnce({ success: true, data: { hasDoneMarker: true, noChangesNeeded: false } })
      .mockResolvedValueOnce({ success: true, data: { hasDoneMarker: true, noChangesNeeded: true } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })
    mocks.runBuild.handler.mockResolvedValue({ success: true })

    const result = await launcher.executeTask(mockContext, 'Setup idempotente ja entregue pela base')

    expect(result.success).toBe(true)
    expect(result.noChangesNeeded).toBe(true)
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(2)
    const rebrief = String(mocks.sendMessage.handler.mock.calls[1]?.[1]?.message ?? '')
    // A re-orientação precisa ensinar o marcador e o relatório — não apenas
    // repetir que "não alterou o worktree" (comportamento anterior).
    expect(rebrief).toContain('CORREÇÃO OBRIGATÓRIA DA TENTATIVA ANTERIOR')
    expect(rebrief).toContain('::NO_CHANGES::')
    expect(rebrief).toContain('relatório de validação por extenso')
    expect(rebrief).toContain('não altere o código apenas para produzir diff')
  })

  it('DONE + ::NO_CHANGES:: com worktree limpo e aceito pelo gate', async () => {
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({ success: true, data: { response: 'Nada a alterar. ::DONE::' } })
      .mockResolvedValueOnce({ success: true, data: { response: 'Validado. ::DONE:: ::NO_CHANGES::' } })
    mocks.parseReply.handler
      .mockResolvedValueOnce({ success: true, data: { hasDoneMarker: true, noChangesNeeded: false } })
      .mockResolvedValueOnce({ success: true, data: { hasDoneMarker: true, noChangesNeeded: true } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })
    mocks.runBuild.handler.mockResolvedValue({ success: true })

    const result = await launcher.executeTask(mockContext, 'Verificacao pura na base')
    expect(result).toMatchObject({ success: true, hasChanges: false, noChangesNeeded: true, buildPassed: true })
    // Uma única re-orientação: a segunda tentativa conclui via marcador.
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(2)
  })
})
