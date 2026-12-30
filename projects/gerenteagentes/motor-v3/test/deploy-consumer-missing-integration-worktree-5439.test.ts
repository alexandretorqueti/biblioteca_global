// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Regressão do bloqueio 5439 (task-p2-1403, 2026-12-30): tarefa de verificação
 * pura (zero subtarefas — nunca passou pelo preparer de worktrees) ficou
 * concluída sem worktree de integração. No restart do motor, o boot recovery
 * (`recoverPendingWork` → `enqueueCompletedRecoveries`) emitiu DEPLOY_REQUESTED,
 * e o `integrationContext` rodou `git symbolic-ref`/`checkout` com cwd
 * inexistente: o ENOENT foi engolido como "detached" e o checkout derrubou o
 * accept com `spawn git ENOENT` → deploy_preparation_failed em todo boot.
 *
 * Correção: `ensureIntegrationWorktree` cria o worktree faltante antes da
 * verificação defensiva de branch — anexando a branch persistida quando ela
 * existe, ou criando-a do tip de `origin/<base>` (fallback: ref local da base)
 * quando não existe. HEAD resultante = a própria base → o compose reconhece a
 * entrega como contida (no-op) em vez de bloquear a tarefa.
 */

type GitResult = { ok: boolean; stdout?: string }
let calls: string[][] = []
let gitHandler: (args: string[]) => GitResult = () => ({ ok: true, stdout: '' })
let existingPaths = new Set<string>()
let mkdirCalls: string[] = []

vi.mock('node:fs', () => ({
  existsSync: vi.fn((path: string) => existingPaths.has(path)),
}))

vi.mock('node:fs/promises', () => ({
  appendFile: vi.fn(async () => undefined),
  mkdir: vi.fn(async (path: string) => { mkdirCalls.push(path) }),
  rename: vi.fn(async () => undefined),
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
const TASK = 'task-p2-1403'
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
    taskId: TASK, databaseTaskId: 1403, projectId: 2,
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
  calls = []; mkdirCalls = []
  gitHandler = () => ({ ok: true, stdout: '' })
  existingPaths = new Set([REPO, PATH])
})

describe('DeployConsumer.integrationContext — worktree de integração ausente (bloqueio 5439)', () => {
  it('worktree ausente com branch persistida: recria anexando a branch antes da verificação de HEAD', async () => {
    existingPaths = new Set([REPO]) // PATH não existe
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      'show-ref --verify --quiet refs/heads/motor-v3-work/integration-task-p2-1403': { ok: true },
      [`worktree add ${PATH} ${BRANCH}`]: { ok: true },
      'symbolic-ref -q HEAD': { ok: true, stdout: `refs/heads/${BRANCH}\n` },
      'rev-parse HEAD': { ok: true, stdout: `${COMMIT}\n` },
    })
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(COMMIT)
    const joined = calls.map(c => c.slice(1).join(' '))
    expect(joined).toContain('worktree prune')
    expect(joined).toContain(`worktree add ${PATH} ${BRANCH}`)
    // a criação acontece ANTES do checkout/rev-parse do HEAD
    expect(joined.indexOf(`worktree add ${PATH} ${BRANCH}`)).toBeLessThan(joined.indexOf('rev-parse HEAD'))
    expect(mkdirCalls).toContain(`/worktrees/${TASK}`)
  })

  it('worktree e branch ausentes (verificação pura nunca preparada): cria a branch do tip de origin/<base>', async () => {
    existingPaths = new Set([REPO])
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      'show-ref --verify --quiet refs/heads/motor-v3-work/integration-task-p2-1403': { ok: false },
      'rev-parse --verify origin/base-desenvolvimento': { ok: true, stdout: `${ORIGIN_BASE}\n` },
      [`worktree add -b ${BRANCH} ${PATH} ${ORIGIN_BASE}`]: { ok: true },
      'symbolic-ref -q HEAD': { ok: true, stdout: `refs/heads/${BRANCH}\n` },
      'rev-parse HEAD': { ok: true, stdout: `${ORIGIN_BASE}\n` },
    })
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(ORIGIN_BASE)
    expect(calls.map(c => c.slice(1).join(' '))).toContain(`worktree add -b ${BRANCH} ${PATH} ${ORIGIN_BASE}`)
  })

  it('origin/<base> irresolvível: fallback para o ref local da base', async () => {
    existingPaths = new Set([REPO])
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      'show-ref --verify --quiet refs/heads/motor-v3-work/integration-task-p2-1403': { ok: false },
      'rev-parse --verify origin/base-desenvolvimento': { ok: false },
      [`worktree add -b ${BRANCH} ${PATH} base-desenvolvimento`]: { ok: true },
      'symbolic-ref -q HEAD': { ok: true, stdout: `refs/heads/${BRANCH}\n` },
      'rev-parse HEAD': { ok: true, stdout: `${COMMIT}\n` },
    })
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(COMMIT)
    expect(calls.map(c => c.slice(1).join(' '))).toContain(`worktree add -b ${BRANCH} ${PATH} base-desenvolvimento`)
  })

  it('worktree existente: comportamento legado byte a byte (nenhum worktree add, nenhum prune)', async () => {
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      'symbolic-ref -q HEAD': { ok: true, stdout: `refs/heads/${BRANCH}\n` },
      'rev-parse HEAD': { ok: true, stdout: `${COMMIT}\n` },
    })
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(COMMIT)
    const joined = calls.map(c => c.slice(1).join(' '))
    expect(joined.some(c => c.startsWith('worktree'))).toBe(false)
    expect(mkdirCalls).toHaveLength(0)
  })

  it('worktree existente detached: checkout da branch de integração (comportamento legado preservado)', async () => {
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      'symbolic-ref -q HEAD': { ok: false, stdout: '' },
      [`checkout ${BRANCH}`]: { ok: true },
      'rev-parse HEAD': { ok: true, stdout: `${COMMIT}\n` },
    })
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(COMMIT)
    const joined = calls.map(c => c.slice(1).join(' '))
    expect(joined).toContain(`checkout ${BRANCH}`)
    expect(joined.some(c => c.startsWith('worktree add'))).toBe(false)
  })
})
