// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { createQueueMessage } from '../src/queue/index.js'

/**
 * GF11 (subtarefa 4) — `promoteBlockMerge` com GIT REAL: compose do bloco
 * (subtarefa 3) → promote sem segundo merge → a base passa a conter o bloco
 * inteiro em EXATAMENTE 1 commit de merge, e `git revert -m 1 M` remove todo o
 * código do bloco (§8.2 item 4). Cobre também a reexecução idempotente
 * (crash entre push e start): nenhum segundo push, base intacta.
 */

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  return dir
}

const FIXTURE_PACKAGES = `${JSON.stringify({
  name: 'fixture-bloco',
  version: '1.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: { '': { name: 'fixture-bloco', version: '1.0.0' } },
}, null, 2)}\n`

interface BlockFixture {
  repo: string
  origin: string
  baseBranch: string
  featSlug: string
  taskASha: string
  taskBSha: string
  featOriginTip: string
  baseHeadBefore: string
}

/** Mesma topologia GF5–GF8 do compose: feat com 2 merges --no-ff de tarefas
 * irmãs; base avança um commit não relacionado após o push da feat. */
async function buildBlockFixture(): Promise<BlockFixture> {
  const origin = await makeTempDir('motor-block-promote-origin-')
  git(['init', '--bare', origin], origin)
  const repo = await makeTempDir('motor-block-promote-repo-')
  const baseBranch = 'base-desenvolvimento'
  const featSlug = 'revisao-analista'
  git(['init', '-b', baseBranch, repo], repo)
  git(['config', 'user.email', 'motor@test.local'], repo)
  git(['config', 'user.name', 'Motor Test'], repo)
  git(['config', 'commit.gpgsign', 'false'], repo)
  git(['remote', 'add', 'origin', origin], repo)

  const write = async (relPath: string, content: string) => {
    const abs = join(repo, relPath)
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, content)
  }

  await write('README.md', '# fixture bloco\n')
  await write('package.json', `${JSON.stringify({ name: 'fixture-bloco', version: '1.0.0' }, null, 2)}\n`)
  await write('package-lock.json', FIXTURE_PACKAGES)
  await write('.gitignore', 'node_modules/\n')
  await write('shared.ts', "export const value = 'original'\n")
  git(['add', '-A'], repo)
  git(['commit', '-m', 'merge-base'], repo)
  const mergeBase = git(['rev-parse', 'HEAD'], repo)

  git(['checkout', '-b', `feat/${featSlug}`, mergeBase], repo)
  git(['checkout', '-b', 'task-a', mergeBase], repo)
  await write('task-a.ts', 'export const a = 1\n')
  git(['add', '-A'], repo)
  git(['commit', '-m', 'tarefa A: código do bloco'], repo)
  const taskASha = git(['rev-parse', 'HEAD'], repo)
  git(['checkout', `feat/${featSlug}`], repo)
  git(['merge', '--no-ff', '-m', 'merge tarefa A → feat', taskASha], repo)

  git(['checkout', '-b', 'task-b', mergeBase], repo)
  await write('task-b.ts', 'export const b = 2\n')
  git(['add', '-A'], repo)
  git(['commit', '-m', 'tarefa B: código do bloco'], repo)
  const taskBSha = git(['rev-parse', 'HEAD'], repo)
  git(['checkout', `feat/${featSlug}`], repo)
  git(['merge', '--no-ff', '-m', 'merge tarefa B → feat', taskBSha], repo)

  git(['push', 'origin', `feat/${featSlug}`], repo)
  const featOriginTip = git(['rev-parse', `origin/feat/${featSlug}`], repo)

  git(['checkout', baseBranch], repo)
  await write('base-note.ts', 'export const base = true\n')
  git(['add', '-A'], repo)
  git(['commit', '-m', 'base: commit posterior ao merge-base'], repo)
  git(['push', 'origin', baseBranch], repo)

  const baseHeadBefore = git(['rev-parse', baseBranch], repo)
  return { repo, origin, baseBranch, featSlug, taskASha, taskBSha, featOriginTip, baseHeadBefore }
}

function captureConsole() {
  const events: Array<Record<string, unknown>> = []
  const push = (arg: unknown) => {
    if (typeof arg !== 'string') return
    try {
      const parsed = JSON.parse(arg)
      if (parsed && typeof parsed === 'object' && typeof parsed.event === 'string') events.push(parsed)
    } catch { /* log não-JSON: ignora */ }
  }
  const spies = [
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => args.forEach(push)),
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => args.forEach(push)),
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => args.forEach(push)),
  ]
  return {
    events,
    has: (event: string) => events.some(entry => entry.event === event),
    find: (event: string) => events.find(entry => entry.event === event),
    restore: () => spies.forEach(spy => spy.mockRestore()),
  }
}

function makeConsumer() {
  const repository = {
    recordBatchMergeCommit: vi.fn().mockResolvedValue(undefined),
    deferBatchForDrain: vi.fn().mockResolvedValue(undefined),
    requeueForDeployRetry: vi.fn().mockResolvedValue(undefined),
    withIntegrationLease: vi.fn(),
  }
  const consumer = new DeployConsumer(repository as never, {} as never, {} as never)
  return { consumer, repository }
}

const message = createQueueMessage({
  type: 'DEPLOY_BATCH_DISPATCH_REQUESTED',
  taskId: '1170',
  executionId: 'deploy-block-promote-git',
  payload: { batchId: 'batch-bloco-promote' },
})

async function compose(fixture: BlockFixture, consumer: DeployConsumer) {
  return (consumer as any).composeBlockBatch(
    fixture.repo,
    fixture.baseBranch,
    'batch-bloco-promote',
    fixture.featSlug,
    [
      { requestedCommit: fixture.taskASha, taskId: 'task-101' },
      { requestedCommit: fixture.taskBSha, taskId: 'task-102' },
    ],
  ) as Promise<{ path: string; commit: string; conflicts: unknown[] }>
}

describe('DeployConsumer.promoteBlockMerge — push do merge único (git real)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('após promote: base contém o bloco inteiro em exatamente 1 merge commit e revert -m 1 remove todo o código do bloco', async () => {
    const fixture = await buildBlockFixture()
    const console_ = captureConsole()
    const { consumer, repository } = makeConsumer()
    try {
      // Gate do conjunto verde: M já existe (compose da subtarefa 3).
      const composed = await compose(fixture, consumer)
      const M = composed.commit
      const batch = {
        batchId: 'batch-bloco-promote',
        repoPath: fixture.repo,
        baseBranch: fixture.baseBranch,
        expectedCommit: M,
        status: 'pending',
        remotePid: null,
        remoteStatusPath: null,
        startedAt: null,
        workspacePath: composed.path,
        gateJobId: 11,
        funcionalidadeId: 7,
      }

      await expect((consumer as any).promoteBlockMerge(batch, message, 'op-promote-1')).resolves.toBe(true)

      // O push publicou exatamente M — nenhum outro commit na ponta da base.
      expect(git(['rev-parse', `origin/${fixture.baseBranch}`], fixture.repo)).toBe(M)
      // O ref local da base foi avançado para o mesmo M (sem segundo merge).
      expect(git(['rev-parse', fixture.baseBranch], fixture.repo)).toBe(M)

      // CRITÉRIO: o histórico da base contém o bloco inteiro em EXATAMENTE
      // 1 commit de merge — a cadeia first-parent de base_before→origin/base é
      // só M, e M é uma merge commit (2 pais: base_before e origin/feat).
      expect(git(['rev-list', '--first-parent', '--count', `${fixture.baseHeadBefore}..origin/${fixture.baseBranch}`], fixture.repo)).toBe('1')
      expect(git(['rev-list', '--first-parent', '--merges', `${fixture.baseHeadBefore}..origin/${fixture.baseBranch}`], fixture.repo)).toBe(M)
      const parents = git(['rev-list', '--parents', '-n', '1', M], fixture.repo).split(/\s+/).slice(1)
      expect(parents).toEqual([fixture.baseHeadBefore, fixture.featOriginTip])

      // Todo o código do bloco está na base promovida (tarefas irmãs inclusas).
      expect(git(['merge-base', '--is-ancestor', fixture.taskASha, `origin/${fixture.baseBranch}`], fixture.repo) || 'ok').toBeTruthy()
      expect(git(['merge-base', '--is-ancestor', fixture.taskBSha, `origin/${fixture.baseBranch}`], fixture.repo) || 'ok').toBeTruthy()
      expect(existsSync(join(fixture.repo, 'task-a.ts'))).toBe(true)
      expect(existsSync(join(fixture.repo, 'task-b.ts'))).toBe(true)

      // SHA gravado para rollback = M (§8.2 item 4), nunca um segundo merge.
      expect(repository.recordBatchMergeCommit).toHaveBeenCalledTimes(1)
      expect(repository.recordBatchMergeCommit).toHaveBeenCalledWith(batch.batchId, M)
      expect(console_.find('block_promote_merged')).toMatchObject({ mergeCommit: M, result: { pushed: true } })

      // Lease de integração da feat NUNCA adquirido (delegado ao deploy lock).
      expect(repository.withIntegrationLease).not.toHaveBeenCalled()

      // ROLLBACK: revert único do merge na base remove todo o código do bloco.
      git(['revert', '-m', '1', '--no-edit', M], fixture.repo)
      expect(existsSync(join(fixture.repo, 'task-a.ts'))).toBe(false)
      expect(existsSync(join(fixture.repo, 'task-b.ts'))).toBe(false)
      expect(() => git(['show', 'HEAD:task-a.ts'], fixture.repo)).toThrow()
      expect(() => git(['show', 'HEAD:task-b.ts'], fixture.repo)).toThrow()
      // Conteúdo alheio ao bloco sobrevive ao revert.
      expect(existsSync(join(fixture.repo, 'base-note.ts'))).toBe(true)
      expect(await readFile(join(fixture.repo, 'shared.ts'), 'utf8')).toContain("'original'")
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  }, 60_000)

  it('reexecução após push (crash entre push e start): idempotente — nenhum segundo push, base intacta', async () => {
    const fixture = await buildBlockFixture()
    const console_ = captureConsole()
    const { consumer, repository } = makeConsumer()
    try {
      const composed = await compose(fixture, consumer)
      const batch = {
        batchId: 'batch-bloco-promote',
        repoPath: fixture.repo,
        baseBranch: fixture.baseBranch,
        expectedCommit: composed.commit,
        status: 'pending',
        remotePid: null,
        remoteStatusPath: null,
        startedAt: null,
        workspacePath: composed.path,
        gateJobId: 11,
        funcionalidadeId: 7,
      }
      expect(await (consumer as any).promoteBlockMerge(batch, message, 'op-1')).toBe(true)
      const tipAfterFirst = git(['rev-parse', `origin/${fixture.baseBranch}`], fixture.repo)

      // Segunda tentativa do mesmo lote: M já é o tip de origin/base.
      expect(await (consumer as any).promoteBlockMerge(batch, message, 'op-2')).toBe(true)
      expect(git(['rev-parse', `origin/${fixture.baseBranch}`], fixture.repo)).toBe(tipAfterFirst)
      expect(console_.has('block_promote_already_on_base')).toBe(true)
      // Nada foi adiado/reagendado; M continua sendo o SHA de rollback gravado.
      expect(repository.deferBatchForDrain).not.toHaveBeenCalled()
      expect(repository.requeueForDeployRetry).not.toHaveBeenCalled()
      expect(repository.recordBatchMergeCommit).toHaveBeenLastCalledWith(batch.batchId, composed.commit)
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  }, 60_000)
})
