// @vitest-environment node
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { DeployRepository, type IntegrationBranchSyncTarget } from '../src/deploy/DeployRepository.js'
import { GitVerificationIntegrator } from '../src/execution/GitVerificationIntegrator.js'
import { GitWorktreePreparer, type PreparedWorktree } from '../src/execution/GitWorktreePreparer.js'
import { createQueueMessage } from '../src/queue/index.js'
import type { SubtaskExecutionContext } from '../src/execution/DevelopmentExecutionRepository.js'

const execFileAsync = promisify(execFile)
const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('DeployRepository.integrationBranchesAwaitingBaseSync', () => {
  it('seleciona somente os estados interrompidos na mesma base do lote', async () => {
    const query = vi.fn(async () => [[
      { id: 12, external_id: 'task-p2-12', repo_path: '/repo', base_branch: 'base-desenvolvimento' },
    ]])
    const pool = { query } as never
    const repository = new DeployRepository(pool, '/worktrees')

    await expect(repository.integrationBranchesAwaitingBaseSync('batch-1')).resolves.toEqual([
      { taskId: 'task-p2-12', repoPath: '/repo', baseBranch: 'base-desenvolvimento' },
    ])

    const sql = String(query.mock.calls[0]?.[0])
    expect(sql).toContain('t.paused_at IS NOT NULL')
    expect(sql).toContain('clarification_pending_at IS NOT NULL')
    expect(sql).toContain("cix.estado='awaiting_human'")
    expect(sql).toContain("s.status='blocked'")
    expect(sql).toContain('pmc.repo_path=b.repo_path')
    expect(sql).toContain('pmc.branch_trabalho=b.base_branch')
  })

  it('GF6: traz o vínculo da funcionalidade via LEFT JOIN e resolve a base de linhagem por target', async () => {
    const query = vi.fn(async () => [[
      { id: 40, external_id: 'task-linked', repo_path: '/repo', base_branch: 'base-desenvolvimento', funcionalidade_id: 7, funcionalidade_slug: 'controle-temas' },
      { id: 41, external_id: 'task-plain', repo_path: '/repo', base_branch: 'base-desenvolvimento', funcionalidade_id: null, funcionalidade_slug: null },
    ]])
    const pool = { query } as never
    const repository = new DeployRepository(pool, '/worktrees')

    const targets = await repository.integrationBranchesAwaitingBaseSync('batch-gf6')

    const sql = String(query.mock.calls[0]?.[0])
    expect(sql).toContain('LEFT JOIN funcionalidades fn ON fn.id=t.funcionalidade_id')
    expect(sql).toContain('t.funcionalidade_id')
    expect(sql).toContain('fn.slug AS funcionalidade_slug')
    // Tarefa vinculada: base efetiva do sync é a feat; auditoria traz a linhagem.
    expect(targets[0]).toEqual({
      taskId: 'task-linked',
      repoPath: '/repo',
      baseBranch: 'feat/controle-temas',
      lineageBranch: 'feat/controle-temas',
    })
    // Tarefa sem vínculo: shape e valor históricos — nenhuma chave extra.
    expect(targets[1]).toEqual({ taskId: 'task-plain', repoPath: '/repo', baseBranch: 'base-desenvolvimento' })
    expect('lineageBranch' in (targets[1] as IntegrationBranchSyncTarget)).toBe(false)
  })
})

interface RepoEnvironment {
  root: string
  origin: string
  repo: string
  worktreesRoot: string
  preparer: GitWorktreePreparer
}

/** Ambiente com remote real, no padrão dos testes de linhagem da GF6. */
async function createEnvironment(prefix: string): Promise<RepoEnvironment> {
  const root = await mkdtemp(join(tmpdir(), `motor-v3-${prefix}-`))
  temporaryPaths.push(root)
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  const worktreesRoot = join(root, 'worktrees')
  await execFileAsync('git', ['init', '--bare', '-b', 'base-desenvolvimento', origin])
  await execFileAsync('git', ['clone', origin, repo])
  await execFileAsync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo })
  await execFileAsync('git', ['config', 'user.name', 'Motor v3 test'], { cwd: repo })
  await writeFile(join(repo, 'README.md'), 'base\n')
  await execFileAsync('git', ['add', 'README.md'], { cwd: repo })
  await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repo })
  await execFileAsync('git', ['push', '-u', 'origin', 'base-desenvolvimento'], { cwd: repo })
  return { root, origin, repo, worktreesRoot, preparer: new GitWorktreePreparer(worktreesRoot) }
}

async function revParse(cwd: string, ref: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['rev-parse', ref], { cwd })
  return stdout.trim()
}

async function isAncestor(cwd: string, candidate: string, ref: string): Promise<boolean> {
  return execFileAsync('git', ['merge-base', '--is-ancestor', candidate, ref], { cwd }).then(() => true, () => false)
}

async function currentBranch(cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['branch', '--show-current'], { cwd })
  return stdout.trim()
}

async function isClean(cwd: string): Promise<boolean> {
  const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd })
  return stdout.trim() === ''
}

/** Commit em branch que não está check-outada no clone (worktree temporário; push opcional). */
async function commitOnBranch(env: RepoEnvironment, branch: string, file: string, content: string, message: string, push = true): Promise<string> {
  const dir = join(env.root, `push-${branch.replace(/\//g, '-')}-${Math.random().toString(36).slice(2, 8)}`)
  await execFileAsync('git', ['worktree', 'add', dir, branch], { cwd: env.repo })
  await writeFile(join(dir, file), content)
  await execFileAsync('git', ['add', file], { cwd: dir })
  await execFileAsync('git', ['commit', '-m', message], { cwd: dir })
  const sha = await revParse(dir, 'HEAD')
  if (push) await execFileAsync('git', ['push', 'origin', branch], { cwd: dir })
  await execFileAsync('git', ['worktree', 'remove', '--force', dir], { cwd: env.repo })
  return sha
}

/** Promove a base no origin (push explícito), como o promote de outra tarefa. */
async function advanceBase(env: RepoEnvironment, file: string, content: string, message: string): Promise<string> {
  await writeFile(join(env.repo, file), content)
  await execFileAsync('git', ['add', file], { cwd: env.repo })
  await execFileAsync('git', ['commit', '-m', message], { cwd: env.repo })
  await execFileAsync('git', ['push', 'origin', 'base-desenvolvimento'], { cwd: env.repo })
  return revParse(env.repo, 'HEAD')
}

interface SyncEvent {
  event: string
  taskId: string
  baseBranch: string
  lineageBranch?: string
  outcome: string
}

/**
 * Executa o caminho real completo da varredura pós-deploy: DeployRepository
 * (com as linhas que o SQL extendido devolve) → DeployConsumer.receiveResult →
 * GitWorktreePreparer.syncIntegrationBranch em um repositório git real.
 */
async function runPostDeploySync(env: RepoEnvironment, rows: SyncRow[]): Promise<SyncEvent[]> {
  const pool = { query: vi.fn(async () => [rows]) } as never
  const repository = new DeployRepository(pool, env.worktreesRoot)
  const completeBatch = vi.spyOn(repository, 'completeBatch').mockResolvedValue([])
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  const logger = { append: vi.fn(async () => {}) }
  try {
    const consumer = new DeployConsumer(
      repository, {} as never, {} as never, logger as never,
      undefined, undefined, undefined, undefined, env.preparer,
    )
    await consumer.handle(createQueueMessage({
      type: 'DEPLOY_BATCH_RESULT_RECEIVED', taskId: 'system', executionId: 'gf6-sync-test',
      payload: { batchId: 'batch-gf6', status: 'success' },
    }))
    return logSpy.mock.calls
      .map(call => String(call[0]))
      .filter(line => line.includes('"integration_branch_base_synced"'))
      .map(line => JSON.parse(line) as SyncEvent)
  } finally {
    logSpy.mockRestore()
    completeBatch.mockRestore()
  }
}

type SyncRow = Record<string, unknown>

function syncRow(taskId: string, env: RepoEnvironment, funcionalidadeId: number | null, funcionalidadeSlug: string | null): SyncRow {
  return {
    id: 40, external_id: taskId, repo_path: env.repo, base_branch: 'base-desenvolvimento',
    funcionalidade_id: funcionalidadeId, funcionalidade_slug: funcionalidadeSlug,
  }
}

describe('DeployConsumer.syncInterruptedIntegrations — GF6 sync da feat', () => {
  it('tarefa vinculada: mergeia origin/feat na integration branch, nunca origin/<base>, e não toca o checkout da base', async () => {
    const env = await createEnvironment('gf6-sync-linked')
    await execFileAsync('git', ['branch', 'feat/irmas', 'base-desenvolvimento'], { cwd: env.repo })
    await execFileAsync('git', ['push', 'origin', 'feat/irmas'], { cwd: env.repo })
    // Integração interrompida: branch/worktree existentes criados a partir da feat.
    await env.preparer.prepareIntegration({ taskId: 'task-gf6-linked', repoPath: env.repo, baseBranch: 'feat/irmas', lineageFallbackBase: 'base-desenvolvimento' })
    const sisterCommit = await commitOnBranch(env, 'feat/irmas', 'IRMA.md', 'código da irmã\n', 'feat: irmã integrada')
    const baseOnlyCommit = await advanceBase(env, 'BASE-ONLY.md', 'deploy de outro projeto\n', 'base: outro projeto')
    const baseShaBefore = await revParse(env.repo, 'base-desenvolvimento')
    const baseHeadBefore = await revParse(env.repo, 'HEAD')

    const events = await runPostDeploySync(env, [syncRow('task-gf6-linked', env, 7, 'irmas')])

    expect(events).toEqual([
      { event: 'integration_branch_base_synced', taskId: 'task-gf6-linked', baseBranch: 'feat/irmas', lineageBranch: 'feat/irmas', outcome: 'merged' },
    ])
    const integrationBranch = 'motor-v3-work/integration-task-gf6-linked'
    // A irmã integrada na feat chegou à integração da tarefa (topologia de herança).
    expect(await isAncestor(env.repo, sisterCommit, integrationBranch)).toBe(true)
    await expect(revParse(join(env.worktreesRoot, 'task-gf6-linked', 'integration'), 'HEAD')).resolves.toMatch(/^[a-f0-9]{40}$/)
    // O commit exclusivo da base NÃO entrou: a fonte do merge foi a feat, nunca origin/<base>.
    expect(await isAncestor(env.repo, baseOnlyCommit, integrationBranch)).toBe(false)
    expect(await isAncestor(env.repo, 'origin/feat/irmas', integrationBranch)).toBe(true)
    // Invariantes de segurança: o checkout compartilhado da base permanece intocado.
    expect(await currentBranch(env.repo)).toBe('base-desenvolvimento')
    expect(await revParse(env.repo, 'base-desenvolvimento')).toBe(baseShaBefore)
    expect(await revParse(env.repo, 'HEAD')).toBe(baseHeadBefore)
    expect(await isClean(env.repo)).toBe(true)
    expect(await isClean(join(env.worktreesRoot, 'task-gf6-linked', 'integration'))).toBe(true)
  })

  it('tarefa vinculada sem origin/feat disponível: degrada para o ref local da feat (best-effort/local fallback)', async () => {
    const env = await createEnvironment('gf6-sync-localfeat')
    await execFileAsync('git', ['branch', 'feat/local-irmas', 'base-desenvolvimento'], { cwd: env.repo })
    await env.preparer.prepareIntegration({ taskId: 'task-gf6-local', repoPath: env.repo, baseBranch: 'feat/local-irmas', lineageFallbackBase: 'base-desenvolvimento' })
    // Irmã integrada apenas localmente na feat (nunca publicada no origin).
    const sisterCommit = await commitOnBranch(env, 'feat/local-irmas', 'LOCAL-IRMA.md', 'irmã local\n', 'feat: irmã local', false)

    const events = await runPostDeploySync(env, [syncRow('task-gf6-local', env, 9, 'local-irmas')])

    expect(events).toEqual([
      { event: 'integration_branch_base_synced', taskId: 'task-gf6-local', baseBranch: 'feat/local-irmas', lineageBranch: 'feat/local-irmas', outcome: 'merged' },
    ])
    const integrationBranch = 'motor-v3-work/integration-task-gf6-local'
    expect(await isAncestor(env.repo, sisterCommit, integrationBranch)).toBe(true)
    // A feat local não publicada jamais virou ref remota e a base ficou intocada.
    await expect(revParse(env.repo, 'refs/remotes/origin/feat/local-irmas')).rejects.toThrow()
    expect(await currentBranch(env.repo)).toBe('base-desenvolvimento')
    expect(await isClean(env.repo)).toBe(true)
  })

  it('tarefa sem vínculo: resultado idêntico ao comportamento histórico (merge de origin/<base>, log sem lineageBranch)', async () => {
    const env = await createEnvironment('gf6-sync-plain')
    await env.preparer.prepareIntegration({ taskId: 'task-gf6-plain', repoPath: env.repo, baseBranch: 'base-desenvolvimento' })
    const promotedBase = await advanceBase(env, 'PROMOVIDO.md', 'base promovida\n', 'base: promote de outra tarefa')
    const baseShaBefore = await revParse(env.repo, 'base-desenvolvimento')

    const events = await runPostDeploySync(env, [syncRow('task-gf6-plain', env, null, null)])

    expect(events).toEqual([
      { event: 'integration_branch_base_synced', taskId: 'task-gf6-plain', baseBranch: 'base-desenvolvimento', outcome: 'merged' },
    ])
    const integrationBranch = 'motor-v3-work/integration-task-gf6-plain'
    expect(await isAncestor(env.repo, promotedBase, integrationBranch)).toBe(true)
    expect(await isAncestor(env.repo, 'origin/base-desenvolvimento', integrationBranch)).toBe(true)
    // Sequência histórica: fetch de origin/<base> + merge, sem movimentar o checkout.
    expect(await currentBranch(env.repo)).toBe('base-desenvolvimento')
    expect(await revParse(env.repo, 'base-desenvolvimento')).toBe(baseShaBefore)
    expect(await isClean(env.repo)).toBe(true)
  })
})

function buildContext(overrides: {
  taskId: string
  subtaskId: number
  repoPath: string
  baseBranch: string
  workspace: PreparedWorktree
  funcionalidadeId?: number | null
  funcionalidadeSlug?: string | null
}): SubtaskExecutionContext {
  return {
    taskId: overrides.taskId,
    databaseTaskId: 55,
    projectId: 1,
    subtaskId: overrides.subtaskId,
    seq: 1,
    taskTitle: 'T',
    taskDescription: '',
    title: 'S',
    scope: '',
    acceptanceCriteria: [],
    deliverables: [],
    projectSlug: 'p',
    repoPath: overrides.repoPath,
    baseBranch: overrides.baseBranch,
    funcionalidadeId: overrides.funcionalidadeId ?? null,
    funcionalidadeSlug: overrides.funcionalidadeSlug ?? null,
    buildCommand: 'true',
    testCommand: 'true',
    agentId: 'a',
    workspacePath: overrides.workspace.path,
    workspaceBranch: overrides.workspace.branch,
    workspaceBaseCommit: overrides.workspace.baseCommit,
    completionKind: 'code_change',
    generation: 1,
  }
}

describe('GitVerificationIntegrator — GF6 base efetiva de integração', () => {
  it('contexto vinculado: prepareIntegration recebe feat/<slug> como baseBranch e a integração herda as irmãs', async () => {
    const env = await createEnvironment('gf6-verify-linked')
    await execFileAsync('git', ['branch', 'feat/heranca', 'base-desenvolvimento'], { cwd: env.repo })
    await execFileAsync('git', ['push', 'origin', 'feat/heranca'], { cwd: env.repo })
    await commitOnBranch(env, 'feat/heranca', 'IRMA.md', 'código da irmã\n', 'feat: irmã')
    const workspace = await env.preparer.prepare({
      taskId: 'task-gf6-verify', subtaskId: 5, repoPath: env.repo,
      baseBranch: 'feat/heranca', lineageFallbackBase: 'base-desenvolvimento',
    })
    await writeFile(join(workspace.path, 'MUDANCA.md'), 'minha entrega\n')
    const inputs: Array<Record<string, unknown>> = []
    const spyPreparer = {
      prepareIntegration: (input: { taskId: string; repoPath: string; baseBranch: string }) => {
        inputs.push(input as unknown as Record<string, unknown>)
        return env.preparer.prepareIntegration(input)
      },
    } as unknown as GitWorktreePreparer
    const baseShaBefore = await revParse(env.repo, 'base-desenvolvimento')

    const result = await new GitVerificationIntegrator(spyPreparer).verifyAndIntegrate(
      buildContext({
        taskId: 'task-gf6-verify', subtaskId: 5, repoPath: env.repo, baseBranch: 'base-desenvolvimento',
        workspace, funcionalidadeId: 7, funcionalidadeSlug: 'heranca',
      }),
    )

    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatchObject({
      taskId: 'task-gf6-verify', subtaskId: 5,
      baseBranch: 'feat/heranca', lineageFallbackBase: 'base-desenvolvimento',
    })
    expect(result.commitSha).toMatch(/^[a-f0-9]{40}$/)
    expect(result.integrationCommitSha).toMatch(/^[a-f0-9]{40}$/)
    // Topologia GF6: integração e worktree da subtarefa enxergam o commit da irmã na feat.
    const integrationPath = join(env.worktreesRoot, 'task-gf6-verify', 'integration')
    await expect(readFile(join(integrationPath, 'IRMA.md'), 'utf8')).resolves.toBe('código da irmã\n')
    await expect(readFile(join(integrationPath, 'MUDANCA.md'), 'utf8')).resolves.toBe('minha entrega\n')
    await expect(readFile(join(workspace.path, 'IRMA.md'), 'utf8')).resolves.toBe('código da irmã\n')
    // A base não recebe nada da tarefa/feat.
    expect(await currentBranch(env.repo)).toBe('base-desenvolvimento')
    expect(await revParse(env.repo, 'base-desenvolvimento')).toBe(baseShaBefore)
    await expect(execFileAsync('git', ['cat-file', '-e', 'base-desenvolvimento:MUDANCA.md'], { cwd: env.repo })).rejects.toThrow()
    expect(await isClean(env.repo)).toBe(true)
  })

  it('contexto sem vínculo: prepareIntegration recebe exatamente o contexto histórico (base, sem fallback de linhagem)', async () => {
    const env = await createEnvironment('gf6-verify-plain')
    const workspace = await env.preparer.prepare({ taskId: 'task-gf6-plain-verify', subtaskId: 6, repoPath: env.repo, baseBranch: 'base-desenvolvimento' })
    await writeFile(join(workspace.path, 'MUDANCA.md'), 'entrega sem feat\n')
    const inputs: Array<Record<string, unknown>> = []
    const spyPreparer = {
      prepareIntegration: (input: { taskId: string; repoPath: string; baseBranch: string }) => {
        inputs.push(input as unknown as Record<string, unknown>)
        return env.preparer.prepareIntegration(input)
      },
    } as unknown as GitWorktreePreparer
    const context = buildContext({
      taskId: 'task-gf6-plain-verify', subtaskId: 6, repoPath: env.repo, baseBranch: 'base-desenvolvimento', workspace,
    })

    await new GitVerificationIntegrator(spyPreparer).verifyAndIntegrate(context)

    expect(inputs).toHaveLength(1)
    // Sem vínculo o integrador repassa o próprio contexto (fluxo byte a byte histórico).
    expect(inputs[0]).toBe(context as unknown as Record<string, unknown>)
    expect(inputs[0]).toMatchObject({ baseBranch: 'base-desenvolvimento' })
    expect('lineageFallbackBase' in (inputs[0] as Record<string, unknown>)).toBe(false)
    const integrationPath = join(env.worktreesRoot, 'task-gf6-plain-verify', 'integration')
    await expect(readFile(join(integrationPath, 'MUDANCA.md'), 'utf8')).resolves.toBe('entrega sem feat\n')
    expect(await currentBranch(env.repo)).toBe('base-desenvolvimento')
    expect(await isClean(env.repo)).toBe(true)
  })
})
