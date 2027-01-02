// @vitest-environment node
// ---------------------------------------------------------------------------
// Invariante de baseline limpo (bloqueio 5466, subtarefa 2605 da tarefa
// fix-baseline-fix-guard-dirty-worktree-2605 — 2027-01-02).
//
// O test_run 3798 rodou a suíte 7469/7469 sobre a working tree suja da sessão
// baseline_fix (4 arquivos não-commitados) e carimbou `commit_sha=cacca72d`
// (limpo, sem os fixes) como verde. O worktree da subtarefa nasceu do commit
// limpo e o post_dev (3803) reprovou as MESMAS 16 falhas como "regressões
// novas" → subtask_terminal_failure / bloqueio #5466.
//
// Regra fixada aqui: NENHUM runBaseline (phase='baseline',
// commit_sha=integration.baseCommit) e NENHUMA preparação de ambiente do gate
// sobre worktree de integração sujo. Sem sessão baseline_fix ativa → bloqueio
// de preflight acionável com wait_code estável
// `baseline_refused_dirty_integration_worktree` (nunca auto-limpeza destrutiva:
// o GitOperationStateDetector não classifica sujeira como órfã terminal).
// Worktree limpo → fluxo de baseline preservado integralmente (não-regressão).
// ---------------------------------------------------------------------------
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import { GitWorktreePreparer } from '../src/execution/GitWorktreePreparer.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const execFileAsync = promisify(execFile)
const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const WAIT_CODE = 'baseline_refused_dirty_integration_worktree'

const message: QueueMessage = {
  messageId: 'exec-dirty-guard-1', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'fix-baseline-fix-guard-dirty-worktree-2605',
  executionId: 'exec-subtask-1430-2605-2', payload: { subtaskId: 2605, seq: 2 },
  timestamp: new Date().toISOString(), correlationId: 'corr-d1', causationId: 'ready-d1', attempt: 1,
}

const context = {
  taskId: 'fix-baseline-fix-guard-dirty-worktree-2605', databaseTaskId: 1430, projectId: 640, subtaskId: 2605, seq: 2,
  taskTitle: 'Proteger baseline_fix ativa e bloquear baseline sobre worktree integration sujo',
  taskDescription: 'Invariante de baseline limpo', title: 'Invariante de baseline limpo',
  scope: 'motor-v3/src/execution', acceptanceCriteria: ['baseline nunca sobre worktree sujo'], deliverables: ['guarda + regressões'],
  projectSlug: 'gerenteagentes', repoPath: '/repo', baseBranch: 'base-desenvolvimento',
  buildCommand: 'npm run build', testCommand: 'npm test', agentId: 'programador-senior',
  workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null,
  completionKind: 'code_change', generation: 1,
}

function repository(overrides: Record<string, unknown> = {}) {
  return {
    getExecutionContext: vi.fn(async () => context),
    getDevelopmentModelChain: vi.fn(async () => ['modelo-a']),
    recordModelFailure: vi.fn(async () => undefined),
    recordWorkspace: vi.fn(async () => undefined),
    hasActiveDevelopmentSession: vi.fn(async () => false),
    hasActiveBaselineFixSession: vi.fn(async () => false),
    hasRecentCompletedDevelopmentSession: vi.fn(async () => false),
    deferExecutionMessage: vi.fn(async () => 'deferred' as const),
    blockExecution: vi.fn(async () => ({ ...message, messageId: 'blocked-d1', type: 'SUBTASK_EXECUTION_BLOCKED' })),
    finishExecution: vi.fn(async () => ({ ...message, messageId: 'failed-d1', type: 'SUBTASK_EXECUTION_FAILED' })),
    ...overrides,
  }
}

function buildConsumer(repo: ReturnType<typeof repository>, integration: Record<string, unknown>) {
  const logger = { append: vi.fn(async () => undefined) }
  const worktrees = {
    prepareIntegration: vi.fn(async () => integration),
    prepare: vi.fn(async () => ({ path: '/worktree', branch: 'dev', baseCommit: 'abc' })),
  }
  const worker = { executeTask: vi.fn(async () => ({ success: true, attempts: 1 })), recoverCompletedTask: vi.fn() }
  const testGate = { request: vi.fn(async () => ({ id: 3798, phase: 'baseline', status: 'passed', failures: [] })) }
  const environment = { prepare: vi.fn(async () => ['.']) }
  const consumer = new SubtaskExecutionConsumer(
    repo as never, worktrees as never, worker as never, {}, {}, logger as never,
    testGate as never, environment as never,
  )
  return { consumer, logger, worktrees, testGate, environment, worker }
}

describe('SubtaskExecutionConsumer — invariante de baseline limpo (bloqueio 5466/s2605)', () => {
  it('worktree integration sujo sem sessão baseline_fix ativa: bloqueio acionável, sem runBaseline/test_run/ambiente/DEV', async () => {
    const repo = repository()
    const integration = {
      path: '/integration', branch: 'motor-v3-work/integration-1430', baseCommit: 'cacca72d',
      integrationPath: '/integration', integrationBranch: 'motor-v3-work/integration-1430',
      integrationDirty: {
        dirty: true,
        entries: ['M src/shared/failureSignature.ts', 'M src/runtime/runtimeConfig.ts', 'M src/execution/TaskReadyForProgrammingProducer.ts', 'M src/execution/GitVerificationIntegrator.ts'],
      },
    }
    const { consumer, testGate, environment, worker } = buildConsumer(repo, integration)

    await consumer.handle(message)

    // Nenhum runBaseline: o gate nunca recebeu phase='baseline' (critério (a)).
    expect(testGate.request).not.toHaveBeenCalled()
    // Nenhuma preparação de ambiente sobre o worktree sujo.
    expect(environment.prepare).not.toHaveBeenCalled()
    // Nenhuma sessão DEV paralela.
    expect(worker.executeTask).not.toHaveBeenCalled()
    // Bloqueio de preflight com wait_code estável + caminho + ação do monitor.
    expect(repo.blockExecution).toHaveBeenCalledTimes(1)
    const reason = String((repo.blockExecution as ReturnType<typeof vi.fn>).mock.calls[0][2])
    expect(reason).toContain(WAIT_CODE)
    expect(reason).toContain('/integration')
    expect(reason).toContain('cacca72d')
    // Nunca terminaliza como falha de execução do dev (sem worker_exhausted).
    expect(repo.finishExecution).not.toHaveBeenCalled()
    expect(repo.deferExecutionMessage).not.toHaveBeenCalled()
  }, 60_000)

  it('sujeira detectada pelo lineage skip (integration_worktree_dirty) sem integrationDirty: mesmo bloqueio', async () => {
    const repo = repository()
    const integration = {
      path: '/integration', branch: 'motor-v3-work/integration-1430', baseCommit: 'cacca72d',
      integrationPath: '/integration', integrationBranch: 'motor-v3-work/integration-1430',
      lineage: { status: 'skipped', reason: 'integration_worktree_dirty' },
    }
    const { consumer, testGate } = buildConsumer(repo, integration)

    await consumer.handle(message)

    expect(testGate.request).not.toHaveBeenCalled()
    expect(repo.blockExecution).toHaveBeenCalledTimes(1)
    expect(String((repo.blockExecution as ReturnType<typeof vi.fn>).mock.calls[0][2])).toContain(WAIT_CODE)
  }, 60_000)

  it('sujeira sem sinal do preparador: fallback worktreeDirtyStatus confirma e bloqueia', async () => {
    const repo = repository()
    const integration = {
      path: '/integration', branch: 'motor-v3-work/integration-1430', baseCommit: 'cacca72d',
      integrationPath: '/integration', integrationBranch: 'motor-v3-work/integration-1430',
    }
    const { consumer, testGate, worktrees } = buildConsumer(repo, integration)
    ;(worktrees as Record<string, unknown>).worktreeDirtyStatus = vi.fn(async () => ({ dirty: true, entries: ['?? leftover.ts'] }))

    await consumer.handle(message)

    expect(testGate.request).not.toHaveBeenCalled()
    expect(repo.blockExecution).toHaveBeenCalledTimes(1)
  }, 60_000)

  it('baseline_fix ativa na corrida entre a guarda da lane e o baseline: adia (reconciliador conduz), nunca bloqueia', async () => {
    // A sessão baseline_fix abre DEPOIS da guarda da lane (linha ~236) e antes
    // do runBaseline — a corrida real do incidente. O guard interno deve adiamento
    // durável (nunca blockExecution) para o reconciliador concluir
    // recoverBaselineFixSession + persistBaselineCorrection.
    let fixCalls = 0
    const repo = repository({
      hasActiveBaselineFixSession: vi.fn(async () => {
        fixCalls += 1
        return fixCalls > 1 // lane guard: false (passa); guard interno: true (adia)
      }),
    })
    const integration = {
      path: '/integration', branch: 'motor-v3-work/integration-1430', baseCommit: 'cacca72d',
      integrationPath: '/integration', integrationBranch: 'motor-v3-work/integration-1430',
      integrationDirty: { dirty: true, entries: ['M src/x.ts'] },
    }
    const { consumer, testGate, worker } = buildConsumer(repo, integration)

    await consumer.handle(message)

    // Adiamento durável — o reconciliador conclui recoverBaselineFixSession +
    // persistBaselineCorrection e a reentegração roda baseline sobre o commit limpo.
    expect(repo.deferExecutionMessage).toHaveBeenCalledTimes(1)
    expect(String((repo.deferExecutionMessage as ReturnType<typeof vi.fn>).mock.calls[0][1])).toBe('baseline_fix_session_recovery_owned')
    expect(repo.blockExecution).not.toHaveBeenCalled()
    expect(testGate.request).not.toHaveBeenCalled()
    expect(worker.executeTask).not.toHaveBeenCalled()
  }, 60_000)

  it('caminho análogo ensureOnDemandBaseline (noCode com diff): baseline sob demanda recusado sobre integração suja', async () => {
    // Na subtarefa noCode com diff real o gate pós-dev pede baseline sob
    // demanda — é o único ponto que gravaria phase='baseline' da execução. A
    // recusa deve retornar erro acionável com o wait_code e jamais chamar o
    // gate ou preparar ambiente na integração suja.
    const repo = repository({
      finishExecution: vi.fn(async () => ({ ...message, messageId: 'completed-d2', type: 'SUBTASK_EXECUTION_COMPLETED' })),
    })
    const integration = {
      path: '/integration', branch: 'motor-v3-work/integration-1430', baseCommit: 'cacca72d',
      integrationPath: '/integration', integrationBranch: 'motor-v3-work/integration-1430',
      integrationDirty: { dirty: true, entries: ['M src/on-demand.ts'] },
    }
    const { consumer, testGate, environment, worker } = buildConsumer(repo, integration)
    const noCodeContext = { ...context, completionKind: 'no_code_change' }
    ;(repo.getExecutionContext as ReturnType<typeof vi.fn>).mockResolvedValue(noCodeContext)
    let gateOutcome: Record<string, unknown> | undefined
    ;(worker.executeTask as ReturnType<typeof vi.fn>).mockImplementation(async (
      _ctx: unknown, _prompt: unknown, _models: unknown, _onFailure: unknown,
      runGate?: (gateContext: unknown, phase: string) => Promise<Record<string, unknown>>,
    ) => {
      gateOutcome = await runGate!({ worktreePath: '/worktree', branchName: 'dev', baseCommitSha: 'abc' }, 'post_dev')
      return { success: true, response: 'ok ::DONE::', hasChanges: true, attempts: 1 }
    })

    await consumer.handle(message)

    expect(gateOutcome).toBeDefined()
    expect(gateOutcome!.success).toBe(false)
    expect(String(gateOutcome!.error)).toContain(WAIT_CODE)
    expect(testGate.request).not.toHaveBeenCalled()
    expect(environment.prepare).not.toHaveBeenCalledWith('/integration')
    // Sem sessão ativa, o bloqueio de preflight não se aplica ao gate sob
    // demanda (o worker está vivo conduzindo) — a recusa é pela via do gate.
    expect(repo.blockExecution).not.toHaveBeenCalled()
  }, 60_000)

  it('worktree limpo (integrationDirty.dirty=false): baseline roda normalmente — não-regressão', async () => {
    const repo = repository({
      finishExecution: vi.fn(async () => ({ ...message, messageId: 'completed-d1', type: 'SUBTASK_EXECUTION_COMPLETED' })),
    })
    const integration = {
      path: '/integration', branch: 'motor-v3-work/integration-1430', baseCommit: 'cacca72d',
      integrationPath: '/integration', integrationBranch: 'motor-v3-work/integration-1430',
      integrationDirty: { dirty: false, entries: [] },
    }
    const { consumer, testGate, environment, worker } = buildConsumer(repo, integration)

    await consumer.handle(message)

    expect(testGate.request).toHaveBeenCalledTimes(1)
    expect(testGate.request).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'baseline', workspacePath: '/integration', branchName: 'motor-v3-work/integration-1430', commitSha: 'cacca72d',
    }), message)
    expect(environment.prepare).toHaveBeenCalledWith('/integration')
    expect(repo.blockExecution).not.toHaveBeenCalled()
    expect(worker.executeTask).toHaveBeenCalledTimes(1)
  }, 60_000)

  it('retry de ambiente após baseline ambiental-vermelho: reavalia sujeira e recusa o 2º runBaseline', async () => {
    // 1º baseline: worktree limpo, falha AMBIENTAL (Cannot find package) → o
    // retry reavalia o estado e encontra sujeira (sessão concorrente). Ele deve
    // bloquear ANTES do prepare de ambiente e do 2º runBaseline — o invariante
    // vale para as duas chamadas da spec (linha ~344 e retry ~351).
    const repo = repository()
    const integration = {
      path: '/integration', branch: 'motor-v3-work/integration-1430', baseCommit: 'cacca72d',
      integrationPath: '/integration', integrationBranch: 'motor-v3-work/integration-1430',
      integrationDirty: { dirty: false, entries: [] },
    }
    const { consumer, testGate, environment, worktrees } = buildConsumer(repo, integration)
    testGate.request
      .mockResolvedValueOnce({
        id: 3797, phase: 'baseline', status: 'failed',
        failures: [{ suite: 'x.test.ts', errorType: 'Error', normalizedMessage: "Cannot find package '@nestjs/common'" }],
      })
      .mockResolvedValue({ id: 3798, phase: 'baseline', status: 'passed', failures: [] })
    ;(worktrees as Record<string, unknown>).worktreeDirtyStatus = vi.fn(async () => ({ dirty: true, entries: ['M src/race.ts'] }))

    await consumer.handle(message)

    // Apenas o 1º baseline rodou; o retry não re-carimbou o commit sobre sujeira.
    expect(testGate.request).toHaveBeenCalledTimes(1)
    expect(environment.prepare).toHaveBeenCalledTimes(1) // só o prepare inicial, não o do retry
    expect(repo.blockExecution).toHaveBeenCalledTimes(1)
    expect(String((repo.blockExecution as ReturnType<typeof vi.fn>).mock.calls[0][2])).toContain(WAIT_CODE)
  }, 60_000)
})

// ── GitWorktreePreparer: exposição do sinal no prepareIntegration (fonte única)
describe('GitWorktreePreparer — integrationDirty no resultado de prepareIntegration', () => {
  async function createEnvironment() {
    const root = await mkdtemp(join(tmpdir(), 'motor-v3-dirty-integration-'))
    temporaryPaths.push(root)
    const origin = join(root, 'origin.git')
    const repo = join(root, 'repo')
    const worktrees = join(root, 'worktrees')
    await execFileAsync('git', ['init', '--bare', '-b', 'base-desenvolvimento', origin])
    await execFileAsync('git', ['clone', origin, repo])
    await execFileAsync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Motor v3 test'], { cwd: repo })
    await writeFile(join(repo, 'README.md'), 'base\n')
    await execFileAsync('git', ['add', 'README.md'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repo })
    await execFileAsync('git', ['push', '-u', 'origin', 'base-desenvolvimento'], { cwd: repo })
    return { root, repo, preparer: new GitWorktreePreparer(worktrees) }
  }

  it('prepareIntegration expõe integrationDirty limpo e reflete sujeira real (modificado + untracked) no re-preparo', async () => {
    const { repo, preparer } = await createEnvironment()
    const input = { taskId: 'task-dirty-signal', repoPath: repo, baseBranch: 'base-desenvolvimento' }

    const first = await preparer.prepareIntegration(input)
    expect(first.integrationDirty).toEqual({ dirty: false, entries: [] })

    const integrationPath = first.integrationPath
    await writeFile(join(integrationPath, 'README.md'), 'dirty\n')
    await writeFile(join(integrationPath, 'novo-arquivo.ts'), 'export const x = 1\n')

    const second = await preparer.prepareIntegration(input)
    expect(second.integrationDirty?.dirty).toBe(true)
    expect(second.integrationDirty?.entries.sort()).toEqual(['?? novo-arquivo.ts', 'M README.md'])

    // Pasta ignorada (.gitignore) não conta como sujeira — mesmo escopo do
    // `git add -A` do persistBaselineCorrection.
    await writeFile(join(integrationPath, '.gitignore'), 'node_modules/\n')
    await mkdir(join(integrationPath, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(integrationPath, 'node_modules', 'pkg', 'index.js'), '')
    await execFileAsync('git', ['add', '.gitignore', 'README.md', 'novo-arquivo.ts'], { cwd: integrationPath })
    await execFileAsync('git', ['commit', '-m', 'wip'], { cwd: integrationPath })
    const status = await preparer.worktreeDirtyStatus(integrationPath)
    expect(status.dirty).toBe(false)
  }, 120_000)
})
