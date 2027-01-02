// @vitest-environment node
// ---------------------------------------------------------------------------
// Fluxo feliz do baseline_fix pós-guardas (bloqueio 5466, subtarefa 2605 —
// subtarefa 3 da tarefa fix-baseline-fix-guard-dirty-worktree-2605).
//
// As guardas novas (sessão ativa adiada; baseline recusado sobre integração
// suja) NÃO podem quebrar o caminho legítimo: sessão baseline_fix conduzida
// pelo reconciliador → recoverBaselineFixSession → persistBaselineCorrection
// COMMITA a correção → o baseline reexecuta sobre o NOVO commit limpo (o
// test_run phase='baseline' carrega o commit novo, nunca o antigo cacca72d) →
// o worktree de integração limpo passa pela guarda de sujeira → fluxo segue
// para a preparação do worktree DEV sem bloqueio nem adiamento residual.
//
// Cobre também o invariante adicionado na subtarefa 3:
//  - `ensureOnDemandBaseline` retry de ambiente respeita a sujeira (ramo de
//    retomada ~L1600, análogo do retry da lane normal coberto pela sub2);
//  - `BaselinePreflightRecovery.complete()` não re-pede phase='baseline' com o
//    worktree ainda sujo após o commit (corrida pós-`git add -A`).
// ---------------------------------------------------------------------------
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import { GitWorktreePreparer } from '../src/execution/GitWorktreePreparer.js'
import { BaselinePreflightRecovery } from '../src/testing/BaselinePreflightRecovery.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const execFileAsync = promisify(execFile)
const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const WAIT_CODE = 'baseline_refused_dirty_integration_worktree'

const TASK_ID = 'fix-baseline-fix-guard-dirty-worktree-2605'

const context = {
  taskId: TASK_ID, databaseTaskId: 1430, projectId: 640, subtaskId: 2605, seq: 2,
  taskTitle: 'Proteger baseline_fix ativa e bloquear baseline sobre worktree integration sujo',
  taskDescription: 'Invariante de baseline limpo', title: 'Fluxo feliz baseline_fix',
  scope: 'motor-v3/src/execution', acceptanceCriteria: ['baseline só sobre commit limpo'], deliverables: ['guardas + regressões'],
  projectSlug: 'gerenteagentes', repoPath: '/repo', baseBranch: 'base-desenvolvimento',
  buildCommand: 'npm run build', testCommand: 'npm test', agentId: 'programador-senior',
  workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null,
  completionKind: 'code_change', generation: 1,
}

function queueMessage(messageId: string, payload: Record<string, unknown> = {}): QueueMessage {
  return {
    messageId, type: 'SUBTASK_EXECUTION_REQUESTED', taskId: TASK_ID,
    executionId: `exec-${messageId}`, payload: { subtaskId: 2605, seq: 2, ...payload },
    timestamp: new Date().toISOString(), correlationId: `corr-${messageId}`, causationId: `ready-${messageId}`, attempt: 1,
  }
}

function passedRun(id: number) {
  return {
    id, phase: 'baseline', status: 'passed', comparisonStatus: 'no_regression', exitCode: 0,
    failures: [], newFailures: [], preExistingFailures: [], resolvedFailures: [], stdout: '', stderr: '',
  }
}

/** Origin bare + clone com branch base promovida (mesmo padrão do gate da subtarefa 2). */
async function createEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'motor-v3-happy-baseline-'))
  temporaryPaths.push(root)
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  await execFileAsync('git', ['init', '--bare', '-b', 'base-desenvolvimento', origin])
  await execFileAsync('git', ['clone', origin, repo])
  await execFileAsync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo })
  await execFileAsync('git', ['config', 'user.name', 'Motor v3 test'], { cwd: repo })
  await writeFile(join(repo, 'README.md'), 'base\n')
  await execFileAsync('git', ['add', 'README.md'], { cwd: repo })
  await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repo })
  await execFileAsync('git', ['push', '-u', 'origin', 'base-desenvolvimento'], { cwd: repo })
  const preparer = new GitWorktreePreparer(join(root, 'worktrees'))
  return { root, repo, preparer }
}

async function headCommit(path: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path })
  return stdout.trim()
}

async function porcelain(path: string): Promise<string[]> {
  const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: path })
  return stdout.split('\n').map(line => line.trim()).filter(Boolean)
}

describe('fluxo feliz baseline_fix: reconciliador → persistBaselineCorrection → baseline no commit novo → DEV (bloqueio 5466/s2605 sub3)', () => {
  it('ciclo completo: reentrega com sessão ativa adia; recuperação comita e roda baseline só sobre o novo commit limpo; segue para DEV sem bloqueio', async () => {
    const { repo, preparer } = await createEnvironment()
    const ctx = { ...context, repoPath: repo }

    // Worktree de integração real com a sujeira não-commitada da sessão
    // baseline_fix (os "4 arquivos" do incidente, em miniatura).
    const firstIntegration = await preparer.prepareIntegration({
      taskId: TASK_ID, repoPath: repo, baseBranch: 'base-desenvolvimento',
    })
    const integrationPath = firstIntegration.integrationPath
    const oldCommit = await headCommit(integrationPath)
    await writeFile(join(integrationPath, 'src-fix-1.ts'), 'export const fix1 = true\n')
    await writeFile(join(integrationPath, 'README.md'), 'base corrigida\n')

    // Sessão baseline_fix ativa (4291-equivalente): o reconciliador ainda não
    // fechou; a guarda da lane deve adiar QUALQUER entrega normal.
    let baselineFixActive = true
    const repository = {
      getExecutionContext: vi.fn(async () => ctx),
      getLiveDevelopmentLease: vi.fn(async () => null),
      hasActiveDevelopmentSession: vi.fn(async () => false),
      hasActiveBaselineFixSession: vi.fn(async () => baselineFixActive),
      hasRecentCompletedDevelopmentSession: vi.fn(async () => false),
      deferExecutionMessage: vi.fn(async () => 'deferred' as const),
      blockExecution: vi.fn(async () => ({ ...context, messageId: 'blocked', type: 'SUBTASK_BLOCKED' })),
      finishExecution: vi.fn(async (_ctx: unknown, msg: QueueMessage) => ({ ...msg, messageId: 'finished', type: 'SUBTASK_EXECUTION_COMPLETED' })),
      recordWorkspace: vi.fn(async () => undefined),
      getDevelopmentModelChain: vi.fn(async () => ['modelo-a']),
      recordModelFailure: vi.fn(async () => undefined),
    }
    const worktrees = {
      prepareIntegration: vi.fn((input: Parameters<GitWorktreePreparer['prepareIntegration']>[0]) => preparer.prepareIntegration(input)),
      prepare: vi.fn(async () => ({ path: join(integrationPath, '..', 'dev-wt'), branch: 'motor-v3-work/dev', baseCommit: 'dev' })),
      worktreeDirtyStatus: (path: string) => preparer.worktreeDirtyStatus(path),
    }
    const worker = { executeTask: vi.fn(async () => ({ success: true, response: '::DONE::', attempts: 1 })), recoverCompletedTask: vi.fn() }
    const logger = { append: vi.fn(async () => undefined) }
    const environment = { prepare: vi.fn(async () => ['.']) }
    // Gate do CONSUMIDOR (runBaseline da lane) — o que grava o test_run que
    // carimba commit_sha: tem de ser o commit NOVO, nunca o antigo.
    const consumerGate = { request: vi.fn(async () => passedRun(9001)) }
    // Gate do RECOVERY (completeHandoff → phase 'baseline' com o commit do
    // persistBaselineCorrection) — duplo separado para distinguir os dois.
    const recoveryGate = { request: vi.fn(async () => passedRun(9002)) }
    const baselineRecovery = new BaselinePreflightRecovery(
      {} as never, {} as never, {} as never, {} as never, recoveryGate as never,
    )
    const consumer = new SubtaskExecutionConsumer(
      repository as never, worktrees as never, worker as never, {}, {}, logger as never,
      consumerGate as never, environment as never, baselineRecovery,
    )

    // ── Fase 1: reentrega com baseline_fix ATIVA → adiamento, zero efeito.
    await consumer.handle(queueMessage('exec-fase1'))
    expect(repository.deferExecutionMessage).toHaveBeenCalledTimes(1)
    expect(String(repository.deferExecutionMessage.mock.calls[0]?.[1])).toBe('baseline_fix_session_recovery_owned')
    expect(consumerGate.request).not.toHaveBeenCalled()
    expect(worker.executeTask).not.toHaveBeenCalled()
    expect(repository.blockExecution).not.toHaveBeenCalled()

    // ── Fase 2: reconciliador conduz recoverBaselineFixSession (mensagem com
    // recoveredSession=true; a sessão baseline_fix AINDA ativa no banco — o
    // close 'baseline_fix_recovered' vem depois — e o caminho legítimo NÃO pode
    // ser bloqueado pela guarda nova).
    await consumer.recoverBaselineFixSession({
      message: queueMessage('exec-fase2', { recoveredSession: true }),
      response: 'Corrigi as falhas do baseline ::DONE::',
    })

    // persistBaselineCorrection commitou a sujeira na branch de integração.
    const newCommit = await headCommit(integrationPath)
    expect(newCommit).not.toBe(oldCommit)
    const { stdout: subject } = await execFileAsync('git', ['log', '-1', '--pretty=%s'], { cwd: integrationPath })
    expect(subject.trim()).toBe(`motor-v3: corrigir baseline da tarefa ${TASK_ID}`)
    // O worktree ficou LIMPO — invariante do handoff.
    expect(await porcelain(integrationPath)).toEqual([])

    // Baseline do handoff: phase='baseline' com o commit NOVO (não o antigo).
    expect(recoveryGate.request).toHaveBeenCalledTimes(1)
    expect(recoveryGate.request).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'baseline', commitSha: newCommit, baseCommitSha: newCommit, workspacePath: integrationPath }),
      expect.objectContaining({ messageId: 'exec-fase2' }),
    )
    // Baseline da lane na reentrada: o re-preparo do worktree limpo devolve o
    // HEAD novo — o test_run NUNCA carimba o commit antigo.
    const baselineCalls = consumerGate.request.mock.calls
      .map(call => call[0] as { phase: string; commitSha: string })
      .filter(input => input.phase === 'baseline')
    expect(baselineCalls.length).toBeGreaterThanOrEqual(1)
    for (const call of baselineCalls) {
      expect(call.commitSha).toBe(newCommit)
      expect(call.commitSha).not.toBe(oldCommit)
    }
    // Passou pelas guardas (limpo pós-commit) e seguiu para o DEV.
    expect(worktrees.prepare).toHaveBeenCalledTimes(1)
    expect(worker.executeTask).toHaveBeenCalledTimes(1)
    expect(repository.finishExecution).toHaveBeenCalledTimes(1)
    expect(repository.blockExecution).not.toHaveBeenCalled()
    expect(repository.deferExecutionMessage).toHaveBeenCalledTimes(1) // só a fase 1

    // ── Fase 3: reconciliador fechou a sessão (close 'baseline_fix_recovered');
    // uma entrega normal seguinte não é mais adiada pela guarda e o baseline é
    // carimbado no commit novo, limpo.
    baselineFixActive = false
    await consumer.handle(queueMessage('exec-fase3'))
    expect(repository.deferExecutionMessage).toHaveBeenCalledTimes(1) // sem adiamento novo
    expect(repository.blockExecution).not.toHaveBeenCalled()
    expect(worker.executeTask).toHaveBeenCalledTimes(2)
    const fase3Baseline = (consumerGate.request.mock.calls.at(-1)?.[0]) as { phase: string; commitSha: string }
    expect(fase3Baseline.phase).toBe('baseline')
    expect(fase3Baseline.commitSha).toBe(newCommit)
  }, 120_000)
})

describe('BaselinePreflightRecovery.completeHandoff — invariante de worktree limpo pós-commit (subtarefa 3)', () => {
  it('sujeira que sobrevive ao commit (corrida pós-`git add -A`): recusa acionável com wait_code, sem test_run verde', async () => {
    const { repo, preparer } = await createEnvironment()
    const integration = await preparer.prepareIntegration({
      taskId: TASK_ID, repoPath: repo, baseBranch: 'base-desenvolvimento',
    })
    await writeFile(join(integration.integrationPath, 'fix.ts'), 'export const fix = 1\n')
    // Reproduz a corrida de forma determinística: um post-commit hook cria um
    // arquivo NÃO rastreado logo após o commit da correção — exatamente o
    // estado que o baseline jamais pode ver (a classe do test_run 3798).
    const hookPath = join(repo, '.git', 'hooks', 'post-commit')
    await writeFile(hookPath, '#!/bin/sh\ntop=$(git rev-parse --show-toplevel)\nprintf \'race\\n\' > "$top/race-injetado.ts"\n')
    await chmod(hookPath, 0o755)

    const recoveryGate = { request: vi.fn(async () => passedRun(9101)) }
    const recovery = new BaselinePreflightRecovery(
      {} as never, {} as never, {} as never, {} as never, recoveryGate as never,
    )
    const result = await recovery.completeHandoff(
      context as never, integration as never, queueMessage('exec-hook'),
    )

    expect(result.success).toBe(false)
    expect(String(result.error)).toContain(WAIT_CODE)
    // O commit da correção existe (não se desfaz trabalho legítimo) — a recusa
    // é só do test_run; e o gate nunca foi chamado sobre o tree sujo.
    expect(result.integrationCommit).toBeTruthy()
    expect(await porcelain(integration.integrationPath)).toContain('?? race-injetado.ts')
    expect(recoveryGate.request).not.toHaveBeenCalled()
  }, 120_000)

  it('sem corrida (caso canônico): commita, worktree limpo, baseline roda com o commit novo', async () => {
    const { repo, preparer } = await createEnvironment()
    const integration = await preparer.prepareIntegration({
      taskId: TASK_ID, repoPath: repo, baseBranch: 'base-desenvolvimento',
    })
    const oldCommit = integration.baseCommit
    await writeFile(join(integration.integrationPath, 'fix.ts'), 'export const fix = 1\n')

    const recoveryGate = { request: vi.fn(async () => passedRun(9102)) }
    const recovery = new BaselinePreflightRecovery(
      {} as never, {} as never, {} as never, {} as never, recoveryGate as never,
    )
    const result = await recovery.completeHandoff(
      context as never, integration as never, queueMessage('exec-canonical'),
    )

    expect(result.success).toBe(true)
    const newCommit = await headCommit(integration.integrationPath)
    expect(newCommit).not.toBe(oldCommit)
    expect(result.integrationCommit).toBe(newCommit)
    expect(recoveryGate.request).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'baseline', commitSha: newCommit, baseCommitSha: newCommit }),
      expect.anything(),
    )
  }, 120_000)
})

describe('ensureOnDemandBaseline — retry de ambiente no ramo de retomada também respeita a sujeira (subtarefa 3)', () => {
  it('1º baseline limpo falha por ambiente; corrida suja o tree antes do retry → 2º runBaseline recusado com wait_code', async () => {
    const message = queueMessage('exec-ondemand-retry')
    const integration = {
      path: '/integration', branch: 'motor-v3-work/integration-1430', baseCommit: 'cacca72d',
      integrationPath: '/integration', integrationBranch: 'motor-v3-work/integration-1430',
      integrationDirty: { dirty: false, entries: [] as string[] },
    }
    const repository = {
      getExecutionContext: vi.fn(async () => context),
      getLiveDevelopmentLease: vi.fn(async () => null),
      hasActiveDevelopmentSession: vi.fn(async () => false),
      hasActiveBaselineFixSession: vi.fn(async () => false),
      hasRecentCompletedDevelopmentSession: vi.fn(async () => false),
      deferExecutionMessage: vi.fn(async () => 'deferred' as const),
      blockExecution: vi.fn(async () => ({ ...message, messageId: 'blocked-o1', type: 'SUBTASK_EXECUTION_BLOCKED' })),
      finishExecution: vi.fn(async () => ({ ...message, messageId: 'completed-o1', type: 'SUBTASK_EXECUTION_COMPLETED' })),
      recordWorkspace: vi.fn(async () => undefined),
      getDevelopmentModelChain: vi.fn(async () => ['modelo-a']),
      recordModelFailure: vi.fn(async () => undefined),
    }
    const worktrees = {
      prepareIntegration: vi.fn(async () => integration),
      prepare: vi.fn(async () => ({ path: '/worktree', branch: 'dev', baseCommit: 'abc' })),
      // A corrida: entre o 1º baseline (falha ambiental) e o retry, o tree fica sujo.
      worktreeDirtyStatus: vi.fn(async () => ({ dirty: true, entries: ['M src/corrida.ts'] })),
    }
    const consumerGate = {
      request: vi.fn()
        .mockResolvedValueOnce({
          id: 9201, phase: 'baseline', status: 'failed',
          failures: [{ suite: 'x.test.ts', errorType: 'Error', normalizedMessage: "Cannot find package '@nestjs/common'" }],
        })
        .mockResolvedValue(passedRun(9202)),
    }
    // Contador do prepare na integração: o legítimo (pré-1º-baseline, tree
    // ainda limpo) é chamado 1×; o do RETRY (que rodaria npm ci sobre sujeira
    // antes do 2º runBaseline) é o que a guarda nova precisa suprimir.
    const integrationPrepares: string[] = []
    const environment = { prepare: vi.fn(async (path: string) => { integrationPrepares.push(path); return [path] }) }
    const logger = { append: vi.fn(async () => undefined) }
    let gateOutcome: Record<string, unknown> | undefined
    const worker = {
      recoverCompletedTask: vi.fn(),
      executeTask: vi.fn(async (_ctx: unknown, _prompt: unknown, _models: unknown, _onFailure: unknown, runGate?: (gateContext: unknown, phase: string) => Promise<Record<string, unknown>>) => {
        gateOutcome = await runGate!({ worktreePath: '/worktree', branchName: 'dev', baseCommitSha: 'abc' }, 'post_dev')
        return { success: true, response: 'ok ::DONE::', hasChanges: true, attempts: 1 }
      }),
    }
    const consumer = new SubtaskExecutionConsumer(
      repository as never, worktrees as never, worker as never, {}, {}, logger as never,
      consumerGate as never, environment as never,
    )

    // completionKind no_code_change: o baseline da lane é pulado e o gate pede
    // baseline sob demanda no worktree DEV — ramo de retomada da spec.
    ;(repository.getExecutionContext as ReturnType<typeof vi.fn>).mockResolvedValue({ ...context, completionKind: 'no_code_change' })

    await consumer.handle(message)

    // Apenas o 1º runBaseline rodou; o retry foi recusado ANTES do 2º gate.
    expect(consumerGate.request).toHaveBeenCalledTimes(1)
    // Bloqueio 5489/s2632 + contrato original: no_code_change COM testCommand
    // agora prepara o ambiente do worktree ANTES do dispatch (+1 chamada legítima,
    // antes de qualquer gate); depois o prepare da integração aconteceu só uma vez
    // (o legítimo, pré-1º-baseline) e o do retry — que instalaria ambiente sobre a
    // sujeira — segue suprimido pela guarda.
    expect(environment.prepare.mock.calls.map(call => call[0])).toEqual([
      '/worktree',
      integration.integrationPath,
    ])
    expect(environment.prepare).toHaveBeenCalledTimes(2)
    expect(gateOutcome).toBeDefined()
    expect(gateOutcome!.success).toBe(false)
    expect(String(gateOutcome!.error)).toContain(WAIT_CODE)
    // Sem sessão ativa, não há adiamento nem bloqueio de preflight — a recusa é
    // pela via do próprio gate (worker vivo).
    expect(repository.deferExecutionMessage).not.toHaveBeenCalled()
    expect(repository.blockExecution).not.toHaveBeenCalled()
  }, 60_000)
})
