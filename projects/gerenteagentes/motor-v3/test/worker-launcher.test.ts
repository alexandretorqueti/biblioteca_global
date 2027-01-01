import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { WorkerLauncher, hasExternalOperationEvidence } from '../src/worker-launcher/WorkerLauncher.js'
import type { EscalationCapacityHook } from '../src/worker-launcher/WorkerLauncher.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

// Mock das primitivas
vi.mock('../src/primitives/index.js', () => ({
  createSession: {
    handler: vi.fn(),
  },
  sendMessage: {
    handler: vi.fn(),
  },
  waitForCompletion: {
    handler: vi.fn(),
  },
  parseReply: {
    handler: vi.fn(),
  },
  verifyGit: {
    handler: vi.fn(),
  },
  runBuild: {
    handler: vi.fn(),
  },
}))

describe('WorkerLauncher', () => {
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
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      branchName: 'motor-v3/task-123/sub-456/a1',
      agentId: 'test-agent',
      db: {},
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }
  })

  it('should execute task successfully on first attempt', async () => {
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({
      success: true,
      data: { response: 'Fiz as alterações. ::DONE::' },
    })
    mocks.parseReply.handler.mockResolvedValue({
      success: true,
      data: { hasDoneMarker: true },
    })
    mocks.verifyGit.handler.mockResolvedValue({
      success: true,
      data: { hasChanges: true },
    })
    mocks.runBuild.handler.mockResolvedValue({ success: true })

    const result = await launcher.executeTask(mockContext, 'Implementar feature X')

    expect(result.success).toBe(true)
    expect(result.attempts).toBe(1)
    expect(result.hasChanges).toBe(true)
    expect(result.buildPassed).toBe(true)
  })

  it('finaliza resposta de sessão recuperada sem criar ou reenviar prompt', async () => {
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true })

    const result = await launcher.recoverCompletedTask(mockContext, 'Recuperado ::DONE::')

    expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: true, buildPassed: true })
    expect(mocks.createSession.handler).not.toHaveBeenCalled()
    expect(mocks.sendMessage.handler).not.toHaveBeenCalled()
    expect(mocks.waitForCompletion.handler).not.toHaveBeenCalled()
  })

  // Regressão b3631/b3634: re-run após entrega externa commitada que virou a base do workspace.
  const makeDeliveredWorkspace = (subject: string) => {
    const repo = mkdtempSync(`${tmpdir()}/motor-delivered-base-`)
    execFileSync('git', ['init'], { cwd: repo })
    writeFileSync(`${repo}/entrega.txt`, 'conteúdo da subtarefa\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', subject], { cwd: repo })
    return { repo, commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim() }
  }

  it('aceita ::DONE:: sem diff na recuperação quando a base já é a entrega commitada da subtarefa (regressão b3634)', async () => {
    const { repo, commit } = makeDeliveredWorkspace('motor-v3: tarefa setup-x, subtarefa 1 — estrutura mínima')
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-setup-x-1718-a1'
      mockContext.subtaskId = 1718
      mockContext.baseCommitSha = commit
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, 'Re-run confirmou a entrega existente ::DONE::')

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: false, noChangesNeeded: true, buildPassed: true })
      expect(mocks.runBuild.handler).not.toHaveBeenCalled()
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  // Estado pós-resgate do resolvedor (solução #25 / bloqueio 5379): entrega
  // commitada na branch da subtarefa e pushada; base permanece ancorada.
  // syncSubjects/syncInFirstParent (bloqueio 5510): o reaproveitamento do
  // worktree pode trazer commits de OUTRAS tarefas — via merge de sync (2º
  // parent, pano de fundo) ou embutidos na própria linha da branch (anomalia).
  const makeRescuedWorkspace = (opts: {
    subtaskId: number
    subjects: string[]
    pushed?: boolean
    syncSubjects?: string[]
    syncInFirstParent?: boolean
    integrationRef?: boolean
  }) => {
    const repo = mkdtempSync(`${tmpdir()}/motor-rescued-`)
    execFileSync('git', ['init', '-b', 'base-desenvolvimento'], { cwd: repo })
    execFileSync('git', ['config', 'user.name', 'test'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
    writeFileSync(`${repo}/base.txt`, 'base\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'base sync'], { cwd: repo })
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim()
    const branch = `motor-v3-work/subtask-rescue-x-${opts.subtaskId}-a1`
    execFileSync('git', ['checkout', '-b', branch], { cwd: repo })
    opts.subjects.forEach((subject, i) => {
      writeFileSync(`${repo}/entrega-${i}.txt`, `${subject}\n`)
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['commit', '-m', subject], { cwd: repo })
    })
    if (opts.syncSubjects?.length) {
      if (opts.syncInFirstParent) {
        opts.syncSubjects.forEach((subject, i) => {
          writeFileSync(`${repo}/sync-${i}.txt`, `${subject}\n`)
          execFileSync('git', ['add', '.'], { cwd: repo })
          execFileSync('git', ['commit', '-m', subject], { cwd: repo })
        })
      } else {
        execFileSync('git', ['checkout', '-b', 'sync-side', base], { cwd: repo })
        opts.syncSubjects.forEach((subject, i) => {
          writeFileSync(`${repo}/sync-${i}.txt`, `${subject}\n`)
          execFileSync('git', ['add', '.'], { cwd: repo })
          execFileSync('git', ['commit', '-m', subject], { cwd: repo })
        })
        execFileSync('git', ['checkout', branch], { cwd: repo })
        execFileSync('git', ['merge', '--no-ff', '--no-edit', 'sync-side'], { cwd: repo })
      }
    }
    if (opts.integrationRef) {
      execFileSync('git', ['update-ref', 'refs/remotes/origin/motor-v3-work/integration-task-x', 'HEAD'], { cwd: repo })
    }
    if (opts.pushed !== false) {
      execFileSync('git', ['update-ref', `refs/remotes/origin/${branch}`, 'HEAD'], { cwd: repo })
    }
    return { repo, base, branch }
  }

  it('aceita ::DONE:: sem diff no estado pós-resgate (entrega na branch, pushada, base ancorada — regressão bloqueio 5379)', async () => {
    const { repo, base, branch } = makeRescuedWorkspace({
      subtaskId: 2383,
      subjects: ['motor-v3: tarefa refazer-verificacao-posdeploy-1, subtarefa 2383 — resgate do resolvedor (entrega não-commitada de sessão DEV esgotada)'],
    })
    try {
      mockContext.worktreePath = repo
      mockContext.repoPath = repo // irrelevante: a porta nova abre antes do diagnóstico
      mockContext.branchName = branch
      mockContext.subtaskId = 2383
      mockContext.baseCommitSha = base
      mocks.createSession.handler.mockResolvedValue({ success: true })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Validei com npx vitest: 33/33 OK e suíte mysql 5/5 OK. Sem commit: a entrega f737a393 já está no HEAD da branch pelo resgate. ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.executeTask(mockContext, 'Implementar rota refazer + HUMAN_REDO_SQL')

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: false, noChangesNeeded: true, buildPassed: true })
      expect(mocks.runBuild.handler).not.toHaveBeenCalled()
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  // Bloqueio 5510 (subtarefa 2645 / task-p2-1463): o resgate do 5506 deixou a
  // entrega na branch com a convenção canônica do Motor (subtarefa <seq>), e a
  // re-preparação do worktree FF'd a branch para o tip da integração — um merge
  // de sync cujo 2º parent traz commits de OUTRAS tarefas para a faixa.
  it('aceita entrega pela convenção SEQ com merge de sync na faixa (regressão bloqueio 5510)', async () => {
    const { repo, base, branch } = makeRescuedWorkspace({
      subtaskId: 2645,
      subjects: ['motor-v3: tarefa task-p2-1463, subtarefa 2 (resgate monitor: gate de reuso por commit + guarda de intent-lease no lookup)'],
      syncSubjects: [
        'motor-v3: tarefa 1501, subtarefa 1',
        'motor-v3: tarefa postdeploy-x-1394, subtarefa 6',
      ],
      integrationRef: true,
    })
    try {
      mockContext.worktreePath = repo
      mockContext.repoPath = repo
      mockContext.branchName = branch
      mockContext.subtaskId = 2645
      mockContext.subtaskSeq = 2
      mockContext.baseCommitSha = base
      mocks.createSession.handler.mockResolvedValue({ success: true })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Entrega confirmada: o HEAD já contém f1253c11. Rodei npx tsc --noEmit: 0 erros e npx vitest: 4725 testes passando. ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.executeTask(mockContext, 'Integrar gate de reuso de sessão pós-deploy')

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: false, noChangesNeeded: true, buildPassed: true })
      expect(mocks.runBuild.handler).not.toHaveBeenCalled()
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('mantém o bloqueio quando commit fora da convenção está na PRÓPRIA linha da branch (gate intacto — 5510)', async () => {
    const { repo, base, branch } = makeRescuedWorkspace({
      subtaskId: 2645,
      subjects: ['motor-v3: tarefa task-p2-1463, subtarefa 2 — entrega legítima'],
      syncSubjects: ['ajuste manual fora da convenção na linha da branch'],
      syncInFirstParent: true,
    })
    try {
      mockContext.worktreePath = repo
      mockContext.repoPath = repo
      mockContext.branchName = branch
      mockContext.subtaskId = 2645
      mockContext.subtaskSeq = 2
      mockContext.baseCommitSha = base
      mocks.createSession.handler.mockResolvedValue({ success: true })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Nada alterei, o worktree já tem tudo. ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.executeTask(mockContext, 'Integrar gate de reuso de sessão pós-deploy')

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/não alterou o worktree autorizado/)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('mantém o bloqueio quando a entrega na linha é de OUTRA subtarefa (seq/irmã alheia — 5510)', async () => {
    const { repo, base, branch } = makeRescuedWorkspace({
      subtaskId: 2646,
      subjects: ['motor-v3: tarefa task-p2-1463, subtarefa 2 — entrega da irmã 2645'],
    })
    try {
      mockContext.worktreePath = repo
      mockContext.repoPath = repo
      mockContext.branchName = branch
      mockContext.subtaskId = 2646
      mockContext.subtaskSeq = 3
      mockContext.baseCommitSha = base
      mocks.createSession.handler.mockResolvedValue({ success: true })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'O HEAD já traz tudo. ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.executeTask(mockContext, 'Testes de regressão dos quatro ramos')

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/não alterou o worktree autorizado/)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('mantém o bloqueio quando há commits fora da convenção da subtarefa em base..HEAD (gate intacto — 5379)', async () => {
    const { repo, base, branch } = makeRescuedWorkspace({
      subtaskId: 2383,
      subjects: [
        'motor-v3: tarefa refazer-verificacao-posdeploy-1, subtarefa 2383 — resgate do resolvedor',
        'ajuste manual fora da convenção',
      ],
    })
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = branch
      mockContext.subtaskId = 2383
      mockContext.baseCommitSha = base
      mocks.createSession.handler.mockResolvedValue({ success: true })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Nada alterei, o worktree já tem tudo. ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.executeTask(mockContext, 'Implementar rota refazer + HUMAN_REDO_SQL')

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/não alterou o worktree autorizado/)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('diagnóstico de repo principal sujo continua ensinando ::NO_CHANGES:: no re-brief corretivo (ensino hijackado — 5379)', async () => {
    const { repo, commit } = makeDeliveredWorkspace('base sync sem entrega do motor')
    const main = mkdtempSync(`${tmpdir()}/motor-main-dirty-`)
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: main })
      execFileSync('git', ['config', 'user.name', 'test'], { cwd: main })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: main })
      writeFileSync(`${main}/README.md`, 'x\n')
      execFileSync('git', ['add', '.'], { cwd: main })
      execFileSync('git', ['commit', '-m', 'main'], { cwd: main })
      // resíduos de sessão resolvedora: apenas untracked no checkout principal
      writeFileSync(`${main}/.motor-fix-scratch.txt`, 'lixo\n')

      mockContext.worktreePath = repo
      mockContext.repoPath = main
      mockContext.branchName = 'motor-v3-work/subtask-dirty-x-2383-a1'
      mockContext.subtaskId = 2383
      mockContext.baseCommitSha = commit
      mocks.createSession.handler.mockResolvedValue({ success: true })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Rodei npx vitest e tudo passou. Nada a alterar no worktree. ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.executeTask(mockContext, 'Implementar ajuste já entregue pelo resgate')

      expect(result.success).toBe(false)
      const secondPrompt = String(mocks.sendMessage.handler.mock.calls[1]?.[1]?.message ?? '')
      expect(secondPrompt).toMatch(/NO_CHANGES/)
      expect(secondPrompt).toMatch(/Mova ou refaça as alterações/)
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(main, { recursive: true, force: true })
    }
  })

  const makeMergedDeliveryWorkspace = () => {
    const repo = mkdtempSync(`${tmpdir()}/motor-merged-delivery-`)
    execFileSync('git', ['init', '-b', 'base-desenvolvimento'], { cwd: repo })
    execFileSync('git', ['config', 'user.name', 'test'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
    writeFileSync(`${repo}/App.ts`, 'BASE\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'base'], { cwd: repo })
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim()
    execFileSync('git', ['checkout', '-b', 'feat-side'], { cwd: repo })
    writeFileSync(`${repo}/App.ts`, 'FEAT\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'feat side'], { cwd: repo })
    execFileSync('git', ['checkout', '-b', 'motor-v3-work/subtask-syncfix-x-1965-a1', base], { cwd: repo })
    writeFileSync(`${repo}/App.ts`, 'BASE+FIX\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'dev side'], { cwd: repo })
    try {
      execFileSync('git', ['merge', '--no-ff', '--no-edit', 'feat-side'], { cwd: repo })
    } catch {
      // conflito esperado: é exatamente a situação de uma subtarefa de syncfix
    }
    writeFileSync(`${repo}/App.ts`, 'RESOLVED\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'merge resolvido'], { cwd: repo })
    return { repo, base }
  }

  it('reconhece merge commitado como entrega de sessão DEV comum (bloqueio 3677)', async () => {
    const { repo, base } = makeMergedDeliveryWorkspace()
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-syncfix-x-1965-a1'
      mockContext.subtaskId = 1965
      mockContext.baseCommitSha = base
      mocks.createSession.handler.mockResolvedValue({ success: true })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Reproduzi o merge base→feat e resolvi os conflitos. ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })
      mocks.runBuild.handler.mockResolvedValue({ success: true })

      const result = await launcher.executeTask(mockContext, 'Resolver conflitos base→feat')

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: true, buildPassed: true })
      expect(mocks.runBuild.handler).toHaveBeenCalledTimes(1)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('não confunde fast-forward de sync com entrega commitada (merge presente em outro ref)', async () => {
    const { repo, base } = makeMergedDeliveryWorkspace()
    try {
      // a preparação pode adiantar HEAD para o tip de outra branch (sync FF);
      // esse estado é ponto de partida, não entrega desta subtarefa
      execFileSync('git', ['branch', 'motor-v3-work/integration-syncfix-x', 'HEAD'], { cwd: repo })
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-syncfix-x-1965-a1'
      mockContext.subtaskId = 1965
      mockContext.baseCommitSha = base
      mocks.createSession.handler.mockResolvedValue({ success: true })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Nada a fazer, o merge já está aqui. ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })
      mocks.runBuild.handler.mockResolvedValue({ success: true })

      const result = await launcher.executeTask(mockContext, 'Resolver conflitos base→feat')

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/não alterou o worktree autorizado/)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('aceita entrega commitada também no caminho de sessão recuperada (bloqueio 3677)', async () => {
    const { repo, base } = makeMergedDeliveryWorkspace()
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-syncfix-x-1965-a1'
      mockContext.subtaskId = 1965
      mockContext.baseCommitSha = base
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })
      mocks.runBuild.handler.mockResolvedValue({ success: true })

      const result = await launcher.recoverCompletedTask(mockContext, 'Sessão perdida confirmou o merge resolvido ::DONE::')

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: true, buildPassed: true })
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('aceita ::DONE:: sem diff no fluxo normal quando a base já é a entrega da subtarefa', async () => {
    const { repo, commit } = makeDeliveredWorkspace('motor-v3: tarefa setup-x, subtarefa 1 — estrutura mínima')
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-setup-x-1718-a1'
      mockContext.subtaskId = 1718
      mockContext.baseCommitSha = commit
      mocks.createSession.handler.mockResolvedValue({ success: true })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Tudo já estava entregue ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.executeTask(mockContext, 'Reexecutar a subtarefa 1')

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: false, noChangesNeeded: true })
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('mantém a falha de conclusão sem diff quando a base não é uma entrega do motor (gate intacto)', async () => {
    const { repo, commit } = makeDeliveredWorkspace('ajuste avulso sem convenção de entrega')
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-setup-x-1718-a1'
      mockContext.subtaskId = 1718
      mockContext.baseCommitSha = commit
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, 'Concluí sem alterar nada ::DONE::')

      expect(result.success).toBe(false)
      expect(result.error).toContain('não alterou o worktree autorizado')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  // Regressão b3635: base re-preparada como merge de sync da integração — a
  // entrega pode estar no lineage do merge (chegou por outra task) em vez de
  // ser o assunto do HEAD.
  const makeDeliveredMergeWorkspace = (deliveredSubject: string | null) => {
    const repo = mkdtempSync(`${tmpdir()}/motor-delivered-merge-base-`)
    execFileSync('git', ['init'], { cwd: repo })
    writeFileSync(`${repo}/entrega.txt`, 'conteúdo da subtarefa\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', deliveredSubject ?? 'bootstrap inicial sem convenção'], { cwd: repo })
    const first = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo }).toString().trim()
    execFileSync('git', ['checkout', '-b', 'sync'], { cwd: repo })
    writeFileSync(`${repo}/sync.txt`, 'sync da base\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'ajuste de sync'], { cwd: repo })
    execFileSync('git', ['checkout', first], { cwd: repo })
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'merge', '--no-ff', '-m', "Merge remote-tracking branch 'origin/base-desenvolvimento' into motor-v3-work/integration-setup-x", 'sync'], { cwd: repo })
    return { repo, commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim() }
  }
  const evidencedDone = 'Conferi os critérios: npm ci na raiz exit 0; npm run db:generate → "No schema changes"; git status limpo — entrega já presente no histórico ::DONE::'

  it('aceita ::DONE:: sem diff quando a base é merge de sync com a entrega no lineage e o DEV traz evidência (regressão b3635)', async () => {
    const { repo, commit } = makeDeliveredMergeWorkspace('motor-v3: tarefa setup-x, subtarefa 1 — estrutura mínima')
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-setup-x-1719-a1'
      mockContext.subtaskId = 1719
      mockContext.baseCommitSha = commit
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, evidencedDone)

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: false, noChangesNeeded: true, buildPassed: true })
      expect(mocks.runBuild.handler).not.toHaveBeenCalled()
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('aceita ::DONE:: sem diff no fluxo normal com base de merge entregue e evidência na resposta', async () => {
    const { repo, commit } = makeDeliveredMergeWorkspace('motor-v3: tarefa setup-x, subtarefa 1 — estrutura mínima')
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-setup-x-1719-a1'
      mockContext.subtaskId = 1719
      mockContext.baseCommitSha = commit
      mocks.createSession.handler.mockResolvedValue({ success: true })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: evidencedDone } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.executeTask(mockContext, 'Gerar migrations e lockfile da subtarefa 2')

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: false, noChangesNeeded: true })
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('mantém o bloqueio em base de merge sem evidência de validação na resposta (gate intacto)', async () => {
    const { repo, commit } = makeDeliveredMergeWorkspace('motor-v3: tarefa setup-x, subtarefa 1 — estrutura mínima')
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-setup-x-1719-a1'
      mockContext.subtaskId = 1719
      mockContext.baseCommitSha = commit
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, 'Concluí sem alterar nada ::DONE::')

      expect(result.success).toBe(false)
      expect(result.error).toContain('não alterou o worktree autorizado')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('mantém o bloqueio em base de merge sem commit de entrega no lineage, mesmo com evidência', async () => {
    const { repo, commit } = makeDeliveredMergeWorkspace(null)
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-setup-x-1719-a1'
      mockContext.subtaskId = 1719
      mockContext.baseCommitSha = commit
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, evidencedDone)

      expect(result.success).toBe(false)
      expect(result.error).toContain('não alterou o worktree autorizado')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  // Entrega equivalente cross-task (incidente 1718, 2026-12-03): OUTRA tarefa
  // motor-v3 já commitou na base exatamente os paths do escopo desta subtarefa
  // (bootstrap idempotente já satisfeito). O tip da base é um commit avulso
  // posterior — a porta original (branch/subject desta subtarefa) falha e a
  // porta cross-task conservadora é a única via de aceitação.
  const makeCrossTaskWorkspace = () => {
    const repo = mkdtempSync(`${tmpdir()}/motor-crosstask-base-`)
    execFileSync('git', ['init'], { cwd: repo })
    mkdirSync(`${repo}/apps/web`, { recursive: true })
    writeFileSync(`${repo}/apps/web/Bootstrap.ts`, 'export const ready = true\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'motor-v3: tarefa macro-x, subtarefa 900 — bootstrap idempotente da estrutura'], { cwd: repo })
    writeFileSync(`${repo}/README.md`, 'sync posterior avulso\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'sync de base sem convenção de entrega'], { cwd: repo })
    return { repo, commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim() }
  }

  it('aceita ::DONE:: sem diff como entrega cross-task quando os paths do escopo já estão na base por outra tarefa motor-v3 (recuperação, incidente 1718)', async () => {
    const { repo, commit } = makeCrossTaskWorkspace()
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-setup-y-1718-a1'
      mockContext.subtaskId = 1718
      mockContext.baseCommitSha = commit
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, evidencedDone, undefined, false, ['Escopo: apps/web/Bootstrap.ts'])

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: false, noChangesNeeded: true, buildPassed: true })
      expect(mocks.runBuild.handler).not.toHaveBeenCalled()
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('aceita entrega cross-task equivalente no fluxo normal (função compartilhada entre os laços)', async () => {
    const { repo, commit } = makeCrossTaskWorkspace()
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-setup-y-1718-a1'
      mockContext.subtaskId = 1718
      mockContext.baseCommitSha = commit
      mocks.createSession.handler.mockResolvedValue({ success: true })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: evidencedDone } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.executeTask(mockContext, {
        header: 'Validar estrutura já entregue; escopo: apps/web/Bootstrap.ts.',
        context: null,
        scopeEvidence: ['apps/web/Bootstrap.ts'],
      })

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: false, noChangesNeeded: true })
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('mantém o bloqueio cross-task quando path citado do escopo está ausente da base (gate intacto)', async () => {
    const { repo, commit } = makeCrossTaskWorkspace()
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-setup-y-1718-a1'
      mockContext.subtaskId = 1718
      mockContext.baseCommitSha = commit
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, evidencedDone, undefined, false, ['Escopo: apps/web/NaoExisteNaBase.ts'])

      expect(result.success).toBe(false)
      expect(result.error).toContain('não alterou o worktree autorizado')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('mantém o bloqueio cross-task quando a resposta não traz evidência de validação', async () => {
    const { repo, commit } = makeCrossTaskWorkspace()
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-setup-y-1718-a1'
      mockContext.subtaskId = 1718
      mockContext.baseCommitSha = commit
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, 'Concluí sem alterar nada ::DONE::', undefined, false, ['Escopo: apps/web/Bootstrap.ts'])

      expect(result.success).toBe(false)
      expect(result.error).toContain('não alterou o worktree autorizado')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('rejeita entrega cross-task com escopo de evidência vazio (porta conservadora)', async () => {
    const { repo, commit } = makeCrossTaskWorkspace()
    try {
      mockContext.worktreePath = repo
      mockContext.branchName = 'motor-v3-work/subtask-setup-y-1718-a1'
      mockContext.subtaskId = 1718
      mockContext.baseCommitSha = commit
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, evidencedDone)

      expect(result.success).toBe(false)
      expect(result.error).toContain('não alterou o worktree autorizado')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('falha de git em qualquer check novo retorna bloqueio simples sem lançar exceção', async () => {
    const dir = mkdtempSync(`${tmpdir()}/motor-crosstask-nogit-`)
    try {
      mockContext.worktreePath = dir
      mockContext.branchName = 'motor-v3-work/subtask-setup-y-1718-a1'
      mockContext.subtaskId = 1718
      mockContext.baseCommitSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, evidencedDone, undefined, false, ['apps/web/Bootstrap.ts'])

      expect(result.success).toBe(false)
      expect(result.error).toContain('não alterou o worktree autorizado')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('envia o contexto longo antes do header e aguarda somente após o header', async () => {
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Pronto ::DONE::' } })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true })

    const result = await launcher.executeTask(mockContext, {
      header: 'Execute a subtarefa.', context: 'Descrição completa da missão:\n\n' + 'D'.repeat(12_001),
    })

    expect(result.success).toBe(true)
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(2)
    expect(mocks.sendMessage.handler.mock.calls.map(([, params]: [PrimitiveContext, { message: string }]) => params.message)).toEqual([
      expect.stringContaining('Descrição completa da missão'),
      'Execute a subtarefa.',
    ])
    expect(mocks.waitForCompletion.handler).toHaveBeenCalledTimes(1)
  })

  it('pede conclusão na mesma sessão quando não recebe ::DONE::', async () => {
    // Primeira tentativa: sem marcador
    mocks.createSession.handler.mockImplementation(async (context: PrimitiveContext) => {
      context.sessionId = 'sessao-original'
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({
      success: true,
      data: { response: 'Ainda trabalhando...' },
    })
    mocks.parseReply.handler.mockResolvedValueOnce({
      success: true,
      data: { hasDoneMarker: false },
    })

    // Segunda tentativa: com marcador
    mocks.parseReply.handler.mockResolvedValueOnce({
      success: true,
      data: { hasDoneMarker: true },
    })
    mocks.verifyGit.handler.mockResolvedValue({
      success: true,
      data: { hasChanges: true },
    })
    mocks.runBuild.handler.mockResolvedValue({ success: true })

    const result = await launcher.executeTask(mockContext, 'Implementar feature X')

    expect(result.success).toBe(true)
    expect(result.attempts).toBe(2)
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage.handler.mock.calls[1][1].message).toContain('Implementar feature X')
    expect(mocks.sendMessage.handler.mock.calls[1][1].message).toContain('/tmp/worktree')
    expect(mocks.sendMessage.handler.mock.calls[1][1].message).toContain('::DONE::')
  })

  it('preserva contexto e cabeçalho longos na solicitação de continuidade', async () => {
    mocks.createSession.handler.mockImplementation(async (context: PrimitiveContext) => {
      context.sessionId = 'sessao-original'
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Ainda trabalhando...' } })
    mocks.parseReply.handler
      .mockResolvedValueOnce({ success: true, data: { hasDoneMarker: false } })
      .mockResolvedValueOnce({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true })

    await launcher.executeTask(mockContext, {
      context: 'Contexto original da tarefa',
      header: 'Execute a alteração solicitada',
    })

    const continuation = mocks.sendMessage.handler.mock.calls[2][1].message
    expect(continuation).toContain('Contexto original da tarefa')
    expect(continuation).toContain('Execute a alteração solicitada')
  })

  it('should retry when build fails', async () => {
    // Primeira tentativa: build falha
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({
      success: true,
      data: { response: 'Pronto ::DONE::' },
    })
    mocks.parseReply.handler.mockResolvedValue({
      success: true,
      data: { hasDoneMarker: true },
    })
    mocks.verifyGit.handler.mockResolvedValue({
      success: true,
      data: { hasChanges: true },
    })
    mocks.runBuild.handler.mockResolvedValueOnce({ success: false, error: 'Test failed' })

    // Segunda tentativa: build passa
    mocks.runBuild.handler.mockResolvedValueOnce({ success: true })

    const result = await launcher.executeTask(mockContext, 'Implementar feature X')

    expect(result.success).toBe(true)
    expect(result.attempts).toBe(2)
    expect(result.buildPassed).toBe(true)
  })

  it('devolve somente a regressão nova ao DEV e repete o último modelo disponível', async () => {
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Pronto ::DONE::' } })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    const differentialGate = vi.fn()
      .mockResolvedValueOnce({ success: false, runId: 20, newFailureCount: 1, error: '1. tests/new.test.ts: erro novo' })
      .mockResolvedValueOnce({ success: true, runId: 21, newFailureCount: 0, preExistingFailureCount: 2 })

    const result = await launcher.executeTask(mockContext, 'Alterar texto', ['modelo-dev'], undefined, differentialGate)

    expect(result).toMatchObject({ success: true, attempts: 2, model: 'modelo-dev', postDevRunId: 21, preExistingFailureCount: 2 })
    expect(differentialGate).toHaveBeenNthCalledWith(1, expect.any(Object), 'post_dev')
    expect(differentialGate).toHaveBeenNthCalledWith(2, expect.any(Object), 'rework')
    const sent = mocks.sendMessage.handler.mock.calls.map(([, params]: [PrimitiveContext, { message: string }]) => params.message)
    expect(sent[1]).toContain('CORREÇÃO OBRIGATÓRIA DA TENTATIVA ANTERIOR')
    expect(sent[1]).toContain('tests/new.test.ts: erro novo')
  })

  it('should fail when no changes detected despite ::DONE::', async () => {
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({
      success: true,
      data: { response: 'Pronto ::DONE::' },
    })
    mocks.parseReply.handler.mockResolvedValue({
      success: true,
      data: { hasDoneMarker: true },
    })
    mocks.verifyGit.handler.mockResolvedValue({
      success: true,
      data: { hasChanges: false }, // Sem mudanças
    })

    const result = await launcher.executeTask(mockContext, 'Implementar feature X')

    expect(result.success).toBe(false)
    expect(result.error).toContain('Esgotado número máximo de tentativas')
    expect(mockContext.logger?.warn).toHaveBeenCalledWith(
      'Agente disse ::DONE:: mas não há mudanças no git'
    )
  })

  it('aceita correção de baseline já commitada no worktree autorizado', async () => {
    const repo = mkdtempSync(`${tmpdir()}/motor-baseline-committed-`)
    try {
      writeFileSync(`${repo}/baseline.txt`, 'red\n')
      execFileSync('git', ['init'], { cwd: repo })
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'base'], { cwd: repo })
      const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim()
      writeFileSync(`${repo}/baseline.txt`, 'green\n')
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'monitor correction'], { cwd: repo })

      mockContext.worktreePath = repo
      mockContext.sessionKind = 'baseline_fix'
      mockContext.baseCommitSha = baseCommit
      mocks.createSession.handler.mockResolvedValue({ success: true })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Baseline corrigido ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })
      mocks.runBuild.handler.mockResolvedValue({ success: true })

      const result = await launcher.executeTask(mockContext, 'Corrigir baseline')

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: true, buildPassed: true })
      expect(mocks.runBuild.handler).toHaveBeenCalledTimes(1)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('diagnostica diff relacionado no checkout principal sem modificar arquivos', async () => {
    const repo = mkdtempSync(`${tmpdir()}/motor-wrong-checkout-`)
    try {
      mkdirSync(`${repo}/src`)
      writeFileSync(`${repo}/src/Worker.ts`, 'export const value = 1\n')
      execFileSync('git', ['init'], { cwd: repo })
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'base'], { cwd: repo })
      writeFileSync(`${repo}/src/Worker.ts`, 'export const value = 2\n')
      launcher = new WorkerLauncher({ maxAttempts: 1 })
      mockContext.repoPath = repo
      mockContext.worktreePath = `${repo}-worktree`
      mocks.createSession.handler.mockResolvedValue({ success: true })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Feito ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.executeTask(mockContext, {
        header: 'Altere src/Worker.ts', context: null, scopeEvidence: ['src/Worker.ts'],
      }, [], undefined, undefined, false, undefined, true)

      expect(result.error).toContain('ALTERAÇÕES ENCONTRADAS NO REPOSITÓRIO PRINCIPAL: src/Worker.ts')
      expect(result.wrongCheckoutDiagnostic).toMatchObject({ kind: 'main_repo_related_changes', files: ['src/Worker.ts'] })
      expect(execFileSync('git', ['status', '--porcelain'], { cwd: repo }).toString()).toContain('src/Worker.ts')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('pede uma única evidência sem consumir tentativa para completion_kind legado sem diff', async () => {
    const repo = mkdtempSync(`${tmpdir()}/motor-legacy-no-code-`)
    try {
      execFileSync('git', ['init'], { cwd: repo })
      mockContext.repoPath = repo
      mockContext.worktreePath = `${repo}-worktree`
      mocks.createSession.handler.mockImplementation(async (primitiveContext: PrimitiveContext) => {
        primitiveContext.sessionId = 'legacy-evidence-session'
        return { success: true }
      })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler
        .mockResolvedValueOnce({ success: true, data: { response: 'Validação concluída ::DONE::' } })
        .mockResolvedValueOnce({ success: true, data: { response: 'Comando: npx vitest run\nResultado: 12 testes passaram. ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.executeTask(mockContext, 'Validar migration', [], undefined, undefined, false, undefined, true)

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: false, legacyNoCodeChange: true, noChangesNeeded: true })
      expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
      expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(2)
      expect(mocks.sendMessage.handler.mock.calls[1][1].message).toContain('comandos de validação executados e os respectivos resultados')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('pede conclusão na mesma sessão quando o run para sem resposta final, sem queimar tentativa', async () => {
    mocks.createSession.handler.mockImplementation(async (primitiveContext: PrimitiveContext) => {
      primitiveContext.sessionId = 'timeout-nudge-session'
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({ success: true, data: {} }) // `timeout` recuperável: run parou sem responder
      .mockResolvedValueOnce({ success: true, data: { response: 'Finalizei as validações pendentes. ::DONE::' } })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true })

    const result = await launcher.executeTask(mockContext, 'Implementar feature X')

    expect(result).toMatchObject({ success: true, attempts: 1 })
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(2)
    expect(mocks.sendMessage.handler.mock.calls[1][1].message).toContain('Inclua obrigatoriamente o marcador ::DONE::')
  })

  it('esgota o teto de nudges sem resposta e consome a tentativa para a cadeia poder evoluir', async () => {
    launcher = new WorkerLauncher({ maxAttempts: 1, timeoutMs: 1000, sandboxRoot: '/tmp/sandbox', maxNoAnswerNudges: 0 })
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: {} })

    const result = await launcher.executeTask(mockContext, 'Implementar feature Y')

    expect(result.success).toBe(false)
    expect(result.error).toContain('sem resposta final')
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
    expect(result.failures?.at(-1)?.error).toContain('sem resposta final')
  })

  it('mantém a falha por ausência de diff para code_change explícito', async () => {
    launcher = new WorkerLauncher({ maxAttempts: 1 })
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Pronto ::DONE::' } })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

    const result = await launcher.executeTask(mockContext, 'Implementar alteração code_change')

    expect(result.success).toBe(false)
    expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
  })

  it('conclui análise sem alteração Git quando o contrato permite no_code_change', async () => {
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Diagnóstico final ::DONE::' } })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

    const result = await launcher.executeTask(mockContext, 'Analisar arquitetura', ['modelo'], undefined, undefined, true)

    expect(result).toMatchObject({ success: true, hasChanges: false, buildPassed: true, attempts: 1 })
    expect(mocks.runBuild.handler).not.toHaveBeenCalled()
  })

  it('recusa ::DONE:: seco para external_operation', async () => {
    launcher = new WorkerLauncher({ maxAttempts: 1 })
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: '::DONE::' } })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

    const result = await launcher.executeTask(mockContext, 'Executar operação externa', [], undefined, undefined, true, undefined, false, 'external_operation')

    expect(result.success).toBe(false)
    expect(result.error).toContain('external_operation exige evidência estruturada')
    expect(mocks.verifyGit.handler).not.toHaveBeenCalled()
  })

  it('aceita external_operation com o que foi feito e como verificar, sem diff Git', async () => {
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({
      success: true,
      data: { response: 'O que foi feito: configurei a integração externa.\nComo verificar: consultar o estado da integração no painel.\n::DONE::' },
    })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

    const result = await launcher.executeTask(mockContext, 'Executar operação externa', [], undefined, undefined, true, undefined, false, 'external_operation')

    expect(result).toMatchObject({ success: true, hasChanges: false, buildPassed: true, attempts: 1 })
  })

  it('recusa external_operation sem evidência também na recuperação de sessão', async () => {
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })

    const result = await launcher.recoverCompletedTask(mockContext, '::DONE::', undefined, true, [], false, 'external_operation')

    expect(result.success).toBe(false)
    expect(result.error).toContain('external_operation exige evidência estruturada')
    expect(mocks.verifyGit.handler).not.toHaveBeenCalled()
  })

  // ── Re-brief corretivo único de evidência na sessão recuperada (incidente 3675, 2026-12-08) ──
  describe('recoverCompletedTask: re-brief corretivo de evidência external_operation na sessão recuperada', () => {
    const evidencedReply = 'O que foi feito: publiquei a URL no .env do host e re-deployei a stack\nComo verificar: printenv VITRINE_WEB_BASE_URL no container api retorna a URL https\n::DONE:: ::NO_CHANGES::'

    it('DONE seco recuperado recebe exatamente 1 re-brief na mesma sessão e é aceito após a evidência', async () => {
      mockContext.sessionId = 'sessao-recuperada-3675'
      mocks.parseReply.handler
        .mockResolvedValueOnce({ success: true, data: { hasDoneMarker: true, noChangesNeeded: false } })
        .mockResolvedValueOnce({ success: true, data: { hasDoneMarker: true, noChangesNeeded: true } })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: evidencedReply } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, '::DONE::', undefined, true, [], false, 'external_operation')

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: false, noChangesNeeded: true, buildPassed: true })
      // a resposta aceita (com rótulos) é a que segue para auditoria, não a original
      expect(result.response).toContain('Como verificar')
      expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
      const rebriefText = String(mocks.sendMessage.handler.mock.calls[0][1].message)
      expect(rebriefText).toContain('O que foi feito')
      expect(rebriefText).toContain('Como verificar')
      expect(rebriefText).toContain('reorientação corretiva única')
      expect(mockContext.sessionId).toBe('sessao-recuperada-3675')
      expect(mocks.createSession.handler).not.toHaveBeenCalled()
      expect(mocks.runBuild.handler).not.toHaveBeenCalled()
    })

    it('sem sessionId (sessão morta/ausente) mantém bloqueio simples, sem re-brief', async () => {
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })

      const result = await launcher.recoverCompletedTask(mockContext, '::DONE::', undefined, true, [], false, 'external_operation')

      expect(result.success).toBe(false)
      expect(result.error).toContain('external_operation exige evidência estruturada')
      expect(mocks.sendMessage.handler).not.toHaveBeenCalled()
      expect(mocks.waitForCompletion.handler).not.toHaveBeenCalled()
      expect(mocks.verifyGit.handler).not.toHaveBeenCalled()
    })

    it('re-brief ainda sem rótulos de evidência mantém o bloqueio original — nunca há 2º re-brief', async () => {
      mockContext.sessionId = 'sessao-recuperada-teimosa-3675'
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Achei tudo pronto. ::DONE::' } })

      const result = await launcher.recoverCompletedTask(mockContext, '::DONE::', undefined, true, [], false, 'external_operation')

      expect(result.success).toBe(false)
      expect(result.error).toContain('external_operation exige evidência estruturada')
      expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
      expect(mocks.waitForCompletion.handler).toHaveBeenCalledTimes(1)
      expect(mocks.verifyGit.handler).not.toHaveBeenCalled()
    })

    it('re-brief com evidência mas sem ::DONE:: mantém o bloqueio', async () => {
      mockContext.sessionId = 'sessao-recuperada-sem-marca-3675'
      mocks.parseReply.handler
        .mockResolvedValueOnce({ success: true, data: { hasDoneMarker: true } })
        .mockResolvedValueOnce({ success: true, data: { hasDoneMarker: false } })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({
        success: true,
        data: { response: 'O que foi feito: configurei o .env.\nComo verificar: printenv no container.' },
      })

      const result = await launcher.recoverCompletedTask(mockContext, '::DONE::', undefined, true, [], false, 'external_operation')

      expect(result.success).toBe(false)
      expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
      expect(mocks.verifyGit.handler).not.toHaveBeenCalled()
    })

    it('envio falho na sessão inativa mantém o bloqueio sem segundo re-brief', async () => {
      mockContext.sessionId = 'sessao-inativa-3675'
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.sendMessage.handler.mockResolvedValue({ success: false, error: 'sessão não encontrada' })

      const result = await launcher.recoverCompletedTask(mockContext, '::DONE::', undefined, true, [], false, 'external_operation')

      expect(result.success).toBe(false)
      expect(result.error).toContain('external_operation exige evidência estruturada')
      expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
      expect(mocks.waitForCompletion.handler).not.toHaveBeenCalled()
    })

    it('evidência já presente na primeira resposta recuperada é aceita direto, sem re-brief', async () => {
      mockContext.sessionId = 'sessao-recuperada-com-evidencia-3675'
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true, noChangesNeeded: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, evidencedReply, undefined, true, [], false, 'external_operation')

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: false, noChangesNeeded: true, buildPassed: true })
      expect(mocks.sendMessage.handler).not.toHaveBeenCalled()
      expect(mocks.waitForCompletion.handler).not.toHaveBeenCalled()
    })
  })

  it('should exhaust max attempts and fail', async () => {
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({
      success: true,
      data: { response: 'Trabalhando...' },
    })
    mocks.parseReply.handler.mockResolvedValue({
      success: true,
      data: { hasDoneMarker: false }, // Nunca indica conclusão
    })

    const result = await launcher.executeTask(mockContext, 'Implementar feature X')

    expect(result.success).toBe(false)
    expect(result.attempts).toBe(3)
    expect(result.error).toContain('Esgotado número máximo de tentativas (3)')
  })

  it('roteia o esgotamento do worker pelo catálogo sem alterar o resultado de falha', async () => {
    mocks.createSession.handler.mockResolvedValue({ success: true })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Ainda trabalhando...' } })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: false } })
    const governedFailureHandler = { handleFailure: vi.fn().mockResolvedValue({ governed: true }) }
    launcher = new WorkerLauncher({ maxAttempts: 2, governedFailureHandler: governedFailureHandler as any })

    const result = await launcher.executeTask(mockContext, 'Implementar feature X')

    expect(result).toMatchObject({ success: false, attempts: 2 })
    expect(governedFailureHandler.handleFailure).toHaveBeenCalledWith(
      'worker_exhausted',
      expect.objectContaining({ taskId: 'task-123', subtaskId: 456, metadata: expect.objectContaining({ maxAttempts: 2 }) }),
      expect.objectContaining({ code: 'WORKER_EXHAUSTED' }),
    )
  })

  it('should handle session creation failure', async () => {
    mocks.createSession.handler.mockResolvedValue({
      success: false,
      error: 'Sandbox unavailable',
    })

    const result = await launcher.executeTask(mockContext, 'Implementar feature X')

    expect(result.success).toBe(false)
    expect(mockContext.logger?.error).toHaveBeenCalledWith(
      'Falha ao criar sessão',
      { error: 'Sandbox unavailable' }
    )
  })

  it('entrega sessão DEV ainda ativa ao reconciliador em vez de falhar', async () => {
    launcher = new WorkerLauncher({
      maxAttempts: 3, timeoutMs: 1_000, globalTimeoutMs: 1_500,
      handoffSessionOnTimeout: true, sandboxRoot: '/tmp/sandbox',
    })
    mocks.createSession.handler.mockImplementation(async (context: PrimitiveContext) => {
      context.sessionId = 'sessao-longa'
      context.sessionKey = 'dev-modelo-task-123-s456'
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: false, error: 'Timeout aguardando conclusão do run' })

    const result = await launcher.executeTask(mockContext, 'Implementar feature X')

    expect(result).toMatchObject({ success: false, sessionHandedOff: true, attempts: 1 })
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
  })

  it('usa o próximo modelo e uma nova geração quando a sessão remota falha', async () => {
    const attempts: Array<{ model?: string; generation: number }> = []
    mocks.createSession.handler.mockImplementation(async (context: PrimitiveContext) => {
      attempts.push({ model: context.model, generation: context.generation })
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({ success: false, error: 'Run falhou: 429 quota exhausted' })
      .mockResolvedValueOnce({ success: true, data: { response: 'Feito ::DONE::' } })
    mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true })

    const onModelFailure = vi.fn().mockResolvedValue(undefined)
    const result = await launcher.executeTask(mockContext, 'Implementar feature X', ['modelo-sem-cota', 'modelo-reserva'], onModelFailure)

    expect(result.success).toBe(true)
    expect(result.attempts).toBe(2)
    expect(result.model).toBe('modelo-reserva')
    expect(attempts).toEqual([
      { model: 'modelo-sem-cota', generation: 1 },
      { model: 'modelo-reserva', generation: 2 },
    ])
    expect(onModelFailure).toHaveBeenCalledWith('modelo-sem-cota', 'Run falhou: 429 quota exhausted')
  })

  // ── Re-brief corretivo único na sessão recuperada (incidente 1718, 2026-12-03) ──
  describe('recoverCompletedTask: re-brief corretivo ::NO_CHANGES:: na sessão recuperada', () => {
    const recoveredDoneNoDiff = { success: true, data: { hasDoneMarker: true, noChangesNeeded: false } }
    const recoveredDoneNoChanges = { success: true, data: { hasDoneMarker: true, noChangesNeeded: true } }
    const noChangesReply = 'Relatório de validação: npm test → exit 0; git status limpo; bootstrap já satisfeito na base. ::DONE:: ::NO_CHANGES::'

    it('DONE sem diff na recuperada recebe exatamente 1 re-brief na mesma sessão e é aceito após o marcador', async () => {
      mockContext.sessionId = 'sessao-recuperada-1718'
      mockContext.consoleApi = { sendMessage: vi.fn(), getSessionStatus: vi.fn() }
      mocks.parseReply.handler
        .mockResolvedValueOnce(recoveredDoneNoDiff)
        .mockResolvedValueOnce(recoveredDoneNoChanges)
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: noChangesReply } })

      const result = await launcher.recoverCompletedTask(mockContext, 'Concluí sem alterar nada ::DONE::')

      expect(result).toMatchObject({
        success: true, attempts: 1, hasChanges: false, noChangesNeeded: true, buildPassed: true,
      })
      expect(result.response).toContain('::NO_CHANGES::')
      // um único re-brief, na MESMA sessão (sessionId original preservado)
      expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
      expect(mocks.sendMessage.handler).toHaveBeenCalledWith(mockContext, { message: expect.stringContaining('::NO_CHANGES::') })
      expect(mockContext.sessionId).toBe('sessao-recuperada-1718')
      expect(mocks.waitForCompletion.handler).toHaveBeenCalledTimes(1)
      expect(mocks.createSession.handler).not.toHaveBeenCalled()
      expect(mocks.runBuild.handler).not.toHaveBeenCalled()
      // o re-brief espelha o correctiveContext do laço principal: ensina o marcador
      // e lista os caminhos de evidência aceitos pelo gate
      const rebriefText = String(mocks.sendMessage.handler.mock.calls[0][1].message)
      expect(rebriefText).toContain('relatório de validação')
      expect(rebriefText).toContain('Entregas sem diff aceitas pelo gate')
      expect(rebriefText).toContain('reorientação corretiva única')
    })

    it('DONE + ::NO_CHANGES:: já na primeira resposta recuperada é aceito direto, sem re-brief (worktree limpo)', async () => {
      mockContext.sessionId = 'sessao-recuperada-com-marcador'
      mockContext.consoleApi = { sendMessage: vi.fn(), getSessionStatus: vi.fn() }
      mocks.parseReply.handler.mockResolvedValue(recoveredDoneNoChanges)
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, noChangesReply)

      expect(result).toMatchObject({ success: true, attempts: 1, hasChanges: false, noChangesNeeded: true, buildPassed: true })
      expect(mocks.sendMessage.handler).not.toHaveBeenCalled()
      expect(mocks.waitForCompletion.handler).not.toHaveBeenCalled()
      expect(mocks.createSession.handler).not.toHaveBeenCalled()
    })

    it('sem sessionId (sessão morta/ausente) mantém bloqueio simples, sem re-brief e sem nova sessão', async () => {
      // mockContext NÃO tem sessionId — recuperação de sessão que não sobreviveu
      mocks.parseReply.handler.mockResolvedValue(recoveredDoneNoDiff)
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

      const result = await launcher.recoverCompletedTask(mockContext, 'Concluí sem alterar nada ::DONE::')

      expect(result.success).toBe(false)
      expect(result.error).toContain('não alterou o worktree autorizado')
      expect(mocks.sendMessage.handler).not.toHaveBeenCalled()
      expect(mocks.waitForCompletion.handler).not.toHaveBeenCalled()
      expect(mocks.createSession.handler).not.toHaveBeenCalled()
    })

    it('envio falho na sessão inativa mantém o bloqueio original sem segundo re-brief', async () => {
      mockContext.sessionId = 'sessao-inativa'
      mocks.parseReply.handler.mockResolvedValue(recoveredDoneNoDiff)
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })
      mocks.sendMessage.handler.mockResolvedValue({ success: false, error: 'Erro ao enviar mensagem: sessão não encontrada' })

      const result = await launcher.recoverCompletedTask(mockContext, 'Concluí sem alterar nada ::DONE::')

      expect(result.success).toBe(false)
      expect(result.error).toContain('não alterou o worktree autorizado')
      expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
      expect(mocks.waitForCompletion.handler).not.toHaveBeenCalled()
      expect(mocks.createSession.handler).not.toHaveBeenCalled()
    })

    it('segunda resposta sem marcador leva bloqueio imediato — nunca há 2º re-brief', async () => {
      mockContext.sessionId = 'sessao-recuperada-teimosa'
      mocks.parseReply.handler.mockResolvedValue(recoveredDoneNoDiff)
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Achei tudo pronto. ::DONE::' } })

      const result = await launcher.recoverCompletedTask(mockContext, 'Concluí sem alterar nada ::DONE::')

      expect(result.success).toBe(false)
      expect(result.error).toContain('não alterou o worktree autorizado')
      expect(mocks.sendMessage.handler).toHaveBeenCalledTimes(1)
      expect(mocks.waitForCompletion.handler).toHaveBeenCalledTimes(1)
      // parseReply: primeira resposta + resposta do re-brief (sem nova rodada)
      expect(mocks.parseReply.handler).toHaveBeenCalledTimes(2)
      expect(mocks.createSession.handler).not.toHaveBeenCalled()
    })

    it('diagnóstico de checkout errado mantém bloqueio direto, sem re-brief', async () => {
      const mainRepo = mkdtempSync(`${tmpdir()}/motor-wrong-checkout-`)
      const worktree = mkdtempSync(`${tmpdir()}/motor-wrong-checkout-wt-`)
      try {
        execFileSync('git', ['init'], { cwd: mainRepo })
        writeFileSync(`${mainRepo}/fora-do-escopo.txt`, 'alteração no repositório principal\n')
        mockContext.sessionId = 'sessao-checkout-errado'
        mockContext.repoPath = mainRepo
        mockContext.worktreePath = worktree
        mocks.parseReply.handler.mockResolvedValue(recoveredDoneNoDiff)
        mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: false } })

        const result = await launcher.recoverCompletedTask(mockContext, 'Concluí sem alterar nada ::DONE::')

        expect(result.success).toBe(false)
        expect(result.wrongCheckoutDiagnostic).toBeDefined()
        expect(result.error).toContain('não alterou o worktree autorizado')
        // guard: wrongCheckout → bloqueio direto, nenhum re-brief enviado
        expect(mocks.sendMessage.handler).not.toHaveBeenCalled()
        expect(mocks.waitForCompletion.handler).not.toHaveBeenCalled()
        expect(mocks.createSession.handler).not.toHaveBeenCalled()
      } finally {
        rmSync(mainRepo, { recursive: true, force: true })
        rmSync(worktree, { recursive: true, force: true })
      }
    })
  })

  // ── Gate de capacidade na escalada (task-p2-1240, paridade claim/escalada) ──
  describe('escalationCapacity: gate pré-start no loop de tentativas', () => {
    // Helper: sucesso completo de um attempt (mocks padrão do fluxo feliz).
    const stubHappyAttempt = (captured: Array<{ order: string[]; model?: string }>) => {
      mocks.createSession.handler.mockImplementation(async (context: PrimitiveContext) => {
        context.sessionId = `sessao-${captured.length + 1}`
        context.sessionKey = `dev-${String(context.model ?? 'x')}-task-123-s456`
        captured[0].order.push('session')
        captured[0].model = context.model
        return { success: true }
      })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Feito ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
      mocks.runBuild.handler.mockResolvedValue({ success: true })
    }

    it('provider_limit: gate roda ANTES de qualquer createSession, sem sessão e sem consumir tentativa', async () => {
      const order: string[] = []
      const decide = vi.fn(async () => {
        order.push('decide')
        return { kind: 'provider_hold', provider: 'alibaba', limitValue: 2 } as const
      })
      mocks.createSession.handler.mockImplementation(async () => {
        order.push('session')
        return { success: true }
      })
      const hook: EscalationCapacityHook = { countedProvider: 'vllm', providerOf: () => 'alibaba', decide }
      const onModelFailure = vi.fn().mockResolvedValue(undefined)

      const result = await launcher.executeTask(
        mockContext, 'Implementar feature X', ['alibaba/qwen-escala'], onModelFailure,
        undefined, false, undefined, false, null, undefined, hook,
      )

      // Ordem da assinatura: gate → (updates na transação do hook) → createSession.
      // Com hold, o createSession NUNCA acontece.
      expect(order).toEqual(['decide'])
      expect(mocks.createSession.handler).not.toHaveBeenCalled()
      expect(onModelFailure).not.toHaveBeenCalled()
      expect(result).toMatchObject({
        success: false,
        attempts: 0,
        providerHold: { reason: 'provider_limit', provider: 'alibaba', limitValue: 2 },
      })
      expect(result.error).toContain('Sem cota no provider de destino da escalada')
      // A sub-cadeia começa no candidato, na ordem relativa do fixed start.
      expect(decide).toHaveBeenCalledWith(expect.anything(), 'alibaba/qwen-escala', ['alibaba/qwen-escala'], 'vllm')
    })

    it('selected com troca efetiva: modelo do par contado é usado ANTES do createSession', async () => {
      const trace: Array<{ order: string[]; model?: string }> = [{ order: [] }]
      stubHappyAttempt(trace)
      const decide = vi.fn(async () => {
        trace[0].order.push('decide')
        return { kind: 'selected', model: 'deepseek-ali', provider: 'alibaba' } as const
      })
      const hook: EscalationCapacityHook = { countedProvider: 'vllm', providerOf: () => 'alibaba', decide }

      const result = await launcher.executeTask(
        mockContext, 'Implementar feature X', ['modelo-fora-da-cadeia'], undefined,
        undefined, false, undefined, false, null, undefined, hook,
      )

      expect(trace[0].order).toEqual(['decide', 'session'])
      // O par devolvido pelo gate (não o candidato cru) é o modelo da sessão.
      expect(trace[0].model).toBe('deepseek-ali')
      expect(result.success).toBe(true)
      expect(result.model).toBe('deepseek-ali')
      expect(result.providerHold).toBeUndefined()
    })

    it('provider igual ao contado: gate não é invocado e a sessão abre direto', async () => {
      const trace: Array<{ order: string[]; model?: string }> = [{ order: [] }]
      stubHappyAttempt(trace)
      const decide = vi.fn()
      const hook: EscalationCapacityHook = { countedProvider: 'vllm', providerOf: () => 'vllm', decide }

      const result = await launcher.executeTask(
        mockContext, 'Implementar feature X', ['vllm/qwen4'], undefined,
        undefined, false, undefined, false, null, undefined, hook,
      )

      expect(decide).not.toHaveBeenCalled()
      expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
      expect(result.success).toBe(true)
    })

    it('unresolved_provider: nenhuma sessão abre e a saída é unresolved_hold (bloqueio é da transação da decisão)', async () => {
      const decide = vi.fn(async () => ({ kind: 'unresolved_hold' }) as const)
      const hook: EscalationCapacityHook = { countedProvider: 'vllm', providerOf: () => null, decide }
      const onModelFailure = vi.fn().mockResolvedValue(undefined)

      const result = await launcher.executeTask(
        mockContext, 'Implementar feature X', ['sem-provider'], onModelFailure,
        undefined, false, undefined, false, null, undefined, hook,
      )

      expect(mocks.createSession.handler).not.toHaveBeenCalled()
      expect(onModelFailure).not.toHaveBeenCalled()
      expect(result).toMatchObject({
        success: false,
        attempts: 0,
        providerHold: { reason: 'unresolved_provider' },
      })
    })

    it('hold em escalada posterior não infla a contagem de tentativas', async () => {
      mocks.createSession.handler.mockImplementation(async (context: PrimitiveContext) => {
        context.sessionId = 'sessao-1'
        context.sessionKey = 'dev-modelo-a-task-123-s456'
        return { success: true }
      })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler.mockResolvedValueOnce({ success: false, error: 'Run falhou: 429 quota exhausted' })
      const decide = vi.fn(async () => ({ kind: 'provider_hold', provider: 'alibaba', limitValue: 1 }) as const)
      const hook: EscalationCapacityHook = { countedProvider: 'vllm', providerOf: (m: string) => (m === 'vllm/a' ? 'vllm' : 'alibaba'), decide }
      const onModelFailure = vi.fn().mockResolvedValue(undefined)

      const result = await launcher.executeTask(
        mockContext, 'Implementar feature X', ['vllm/a', 'alibaba/b'], onModelFailure,
        undefined, false, undefined, false, null, undefined, hook,
      )

      // 1 tentativa real (falha) + hold: a tentativa retida NÃO foi consumida.
      expect(result.attempts).toBe(1)
      expect(mocks.createSession.handler).toHaveBeenCalledTimes(1)
      expect(onModelFailure).toHaveBeenCalledTimes(1)
      expect(decide).toHaveBeenCalledWith(expect.anything(), 'alibaba/b', ['alibaba/b'], 'vllm')
      expect(result.providerHold).toMatchObject({ reason: 'provider_limit', provider: 'alibaba', limitValue: 1 })
    })

    it('hook sem provider contado (seed NULL/legado) é no-op: cascata histórica intocada', async () => {
      mocks.createSession.handler.mockImplementation(async (context: PrimitiveContext) => {
        context.sessionId = 'sessao-1'
        context.sessionKey = 'dev-x-task-123-s456'
        return { success: true }
      })
      mocks.sendMessage.handler.mockResolvedValue({ success: true })
      mocks.waitForCompletion.handler
        .mockResolvedValueOnce({ success: false, error: 'Run falhou: 429 quota exhausted' })
        .mockResolvedValueOnce({ success: true, data: { response: 'Feito ::DONE::' } })
      mocks.parseReply.handler.mockResolvedValue({ success: true, data: { hasDoneMarker: true } })
      mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
      mocks.runBuild.handler.mockResolvedValue({ success: true })
      const decide = vi.fn()
      const hook: EscalationCapacityHook = { countedProvider: '', providerOf: () => 'alibaba', decide }

      const result = await launcher.executeTask(
        mockContext, 'Implementar feature X', ['m-a', 'm-b'], undefined,
        undefined, false, undefined, false, null, undefined, hook,
      )

      // Comportamento idêntico ao atual: cascade por falha real, gate jamais consultado.
      expect(decide).not.toHaveBeenCalled()
      expect(mocks.createSession.handler).toHaveBeenCalledTimes(2)
      expect(result.success).toBe(true)
      expect(result.attempts).toBe(2)
    })
  })
})

describe('hasExternalOperationEvidence', () => {
  it('aceita o protocolo de duas linhas com dois-pontos', () => {
    const r = 'O que foi feito: executei o UPDATE idempotente.\nComo verificar: SELECT retorna agente_id=1.\n::DONE::'
    expect(hasExternalOperationEvidence(r)).toBe(true)
  })

  it('aceita seções em Markdown com cabeçalho sem dois-pontos (regressão b3617)', () => {
    const r = [
      '**Subtarefa (Dados) — conclusão revalidada:**',
      '',
      '## O que foi feito',
      '',
      '1. UPDATE idempotente aplicado; 0 linhas nesta tentativa (vínculo já ativo).',
      '2. Verificação funcional: POST /tarefas → 201, sem BadRequest.',
      '',
      '## Como verificar',
      '',
      '- `SELECT agente_id FROM projetos_captados WHERE id=15` → 1.',
      '- logs da API sem novo episódio.',
      '',
      '::DONE::',
    ].join('\n')
    expect(hasExternalOperationEvidence(r)).toBe(true)
  })

  it('aceita rótulos com negrito, parênteses e variants em inglês', () => {
    expect(hasExternalOperationEvidence('**O que foi feito:** apliquei o script.\n**Como verificar:** consultar a tabela.\n::DONE::')).toBe(true)
    expect(hasExternalOperationEvidence('**O que foi feito (via SQL)**: PÓS-SELECT agente_id=1.\nComo verificar: reexecutar o script → 0 linhas.\n::DONE::')).toBe(true)
    expect(hasExternalOperationEvidence('What was done: ran the migration.\nHow to verify: SELECT shows row.\n::DONE::')).toBe(true)
  })

  it('recusa ::DONE:: seco e rótulos sem conteúdo', () => {
    expect(hasExternalOperationEvidence('::DONE::')).toBe(false)
    expect(hasExternalOperationEvidence('Trabalho concluído, tudo certo.\n::DONE::')).toBe(false)
    expect(hasExternalOperationEvidence('O que foi feito: executei o script.\n::DONE::')).toBe(false)
    expect(hasExternalOperationEvidence('O que foi feito:\n## Como verificar\n::DONE::')).toBe(false)
    expect(hasExternalOperationEvidence('O que foi feito: ::DONE::')).toBe(false)
  })

  it('não trata menção em prosa corrida como rótulo de seção', () => {
    expect(hasExternalOperationEvidence('Conforme combinamos o que foi feito e como verificar está no ticket.\n::DONE::')).toBe(false)
  })

})
// @vitest-environment node
