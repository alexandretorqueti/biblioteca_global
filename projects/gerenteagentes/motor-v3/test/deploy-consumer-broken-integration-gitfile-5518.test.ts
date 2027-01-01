// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Regressão do bloqueio 5518 (task 1458, 2027-01-01 — classe do bloqueio 5500):
 * o worktree de integração EXISTIA em disco, mas os metadados
 * `.git/worktrees/<nome>` tinham sido podados (prune no host poda registros com
 * caminhos do container e vice-versa). O gitfile ficou órfão; o
 * `ensureIntegrationWorktree` (fix do 5439) só testava `existsSync(path)` e
 * retornava cedo, então o checkout defensivo do `integrationContext` morria com
 * "fatal: gitfile does not point to a valid repository" →
 * deploy_preparation_failed em todo retry.
 *
 * Correção: probe de saúde (`git rev-parse --git-dir` com cwd no worktree).
 * Quebrado → quarentena por rename (`.orphan-<ts>`, preserva o conteúdo em
 * disco — mesmo padrão do GitWorktreePreparer.quarantine) e recriação pelo
 * caminho canônico do 5439 (branch persistida anexada; sem branch, nasce do
 * tip de origin/<base>). Worktree saudável segue intocado (legado 5439).
 */

type GitResult = { ok: boolean; stdout?: string }
let calls: string[][] = []
let gitHandler: (args: string[]) => GitResult = () => ({ ok: true, stdout: '' })
let existingPaths = new Set<string>()
let mkdirCalls: string[] = []
let renameCalls: Array<[string, string]> = []

vi.mock('node:fs', () => ({
  existsSync: vi.fn((path: string) => existingPaths.has(path)),
}))

vi.mock('node:fs/promises', () => ({
  appendFile: vi.fn(async () => undefined),
  mkdir: vi.fn(async (path: string) => { mkdirCalls.push(path) }),
  rename: vi.fn(async (from: string, to: string) => { renameCalls.push([from, to]) }),
  writeFile: vi.fn(async () => undefined),
}))

vi.mock('node:child_process', () => ({
  execFile: vi.fn((command: string, args: string[], options: { cwd?: string }, callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
    calls.push([command, ...args])
    if (command !== 'git') return callback(null, { stdout: '', stderr: '' })
    const result = gitHandler(args)
    if (result.ok) return callback(null, { stdout: result.stdout ?? '', stderr: '' })
    return callback(new Error(`git ${args.join(' ')}: ${result.stdout ?? 'falhou'}`), { stdout: result.stdout ?? '', stderr: '' })
  }),
}))

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import type { DeployTaskContext } from '../src/deploy/DeployRepository.js'

const COMMIT = 'd'.repeat(40)
const ORIGIN_BASE = 'e'.repeat(40)
const TASK = '1458'
const BRANCH = `motor-v3-work/integration-${TASK}`
const PATH = `/worktrees/${TASK}/integration`
const REPO = '/repo'

const repository = {
  withIntegration: (context: Omit<DeployTaskContext, 'integrationPath' | 'integrationBranch' | 'integrationCommit'>, integrationCommit: string): DeployTaskContext => ({
    ...context, integrationCommit,
    integrationPath: `/worktrees/${context.taskId}/integration`,
    integrationBranch: `motor-v3-work/integration-${context.taskId}`,
  }),
}

function rawContext(overrides: Partial<DeployTaskContext> = {}): Omit<DeployTaskContext, 'integrationPath' | 'integrationBranch' | 'integrationCommit'> {
  return {
    taskId: TASK, databaseTaskId: 1458, projectId: 640,
    repoPath: REPO, baseBranch: 'base-desenvolvimento',
    buildCommand: 'build', testCommand: 'test',
    urgente: false, deliveredCommitSha: null,
    ...overrides,
  } as Omit<DeployTaskContext, 'integrationPath' | 'integrationBranch' | 'integrationCommit'>
}

interface Internals {
  integrationContext(raw: Omit<DeployTaskContext, 'integrationPath' | 'integrationBranch' | 'integrationCommit'>): Promise<DeployTaskContext>
}
const internals = (consumer: DeployConsumer): Internals => consumer as unknown as Internals
const newConsumer = () => new DeployConsumer(repository as never, {} as never, {} as never)

function handler(map: Record<string, GitResult>): (args: string[]) => GitResult {
  return args => map[args.join(' ')] ?? { ok: true, stdout: '' }
}

beforeEach(() => {
  calls = []; mkdirCalls = []; renameCalls = []
  gitHandler = () => ({ ok: true, stdout: '' })
  existingPaths = new Set([REPO, PATH])
})

describe('DeployConsumer.integrationContext — gitfile quebrado no worktree existente (bloqueio 5518)', () => {
  it('diretório existe mas gitfile órfão: quarentena por rename e recria anexando a branch persistida', async () => {
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      'rev-parse --git-dir': { ok: false, stdout: 'fatal: gitfile does not point to a valid repository' },
      'show-ref --verify --quiet refs/heads/motor-v3-work/integration-1458': { ok: true },
      [`worktree add ${PATH} ${BRANCH}`]: { ok: true },
      'symbolic-ref -q HEAD': { ok: true, stdout: `refs/heads/${BRANCH}\n` },
      'rev-parse HEAD': { ok: true, stdout: `${COMMIT}\n` },
    })
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(COMMIT)
    // quarentena preserva o conteúdo: rename do diretório quebrado para .orphan-<ts>
    expect(renameCalls).toHaveLength(1)
    expect(renameCalls[0][0]).toBe(PATH)
    expect(renameCalls[0][1]).toMatch(/^\/worktrees\/1458\/integration\.orphan-\d+$/)
    const joined = calls.map(c => c.slice(1).join(' '))
    expect(joined).toContain('worktree prune')
    expect(joined).toContain(`worktree add ${PATH} ${BRANCH}`)
    // recriação acontece ANTES da leitura do HEAD (checkout defensivo não pode morrer no gitfile órfão)
    expect(joined.indexOf(`worktree add ${PATH} ${BRANCH}`)).toBeLessThan(joined.indexOf('rev-parse HEAD'))
  })

  it('gitfile órfão e branch inexistente: recria a branch do tip de origin/<base>', async () => {
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      'rev-parse --git-dir': { ok: false, stdout: 'fatal: gitfile does not point to a valid repository' },
      'show-ref --verify --quiet refs/heads/motor-v3-work/integration-1458': { ok: false },
      'rev-parse --verify origin/base-desenvolvimento': { ok: true, stdout: `${ORIGIN_BASE}\n` },
      [`worktree add -b ${BRANCH} ${PATH} ${ORIGIN_BASE}`]: { ok: true },
      'symbolic-ref -q HEAD': { ok: true, stdout: `refs/heads/${BRANCH}\n` },
      'rev-parse HEAD': { ok: true, stdout: `${ORIGIN_BASE}\n` },
    })
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(ORIGIN_BASE)
    expect(renameCalls).toHaveLength(1)
    expect(calls.map(c => c.slice(1).join(' '))).toContain(`worktree add -b ${BRANCH} ${PATH} ${ORIGIN_BASE}`)
  })

  it('worktree saudável: probe passa e nada é movido/recriado (legado 5439 preservado)', async () => {
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      'rev-parse --git-dir': { ok: true, stdout: `${REPO}/.git/worktrees/integration7\n` },
      'symbolic-ref -q HEAD': { ok: true, stdout: `refs/heads/${BRANCH}\n` },
      'rev-parse HEAD': { ok: true, stdout: `${COMMIT}\n` },
    })
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(COMMIT)
    expect(renameCalls).toHaveLength(0)
    const joined = calls.map(c => c.slice(1).join(' '))
    expect(joined.some(c => c.startsWith('worktree'))).toBe(false)
    expect(mkdirCalls).toHaveLength(0)
  })
})
