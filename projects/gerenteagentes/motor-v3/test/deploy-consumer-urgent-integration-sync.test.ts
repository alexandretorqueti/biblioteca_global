// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Regressão do bloqueio 5305 (task-p2-1277, lane urgente): o accept do
 * DEPLOY_REQUESTED re-derivava o commit do HEAD do worktree de integração —
 * que na lane urgente nunca recebe a entrega (commitada direto na base) e
 * ficava stale, sem node_modules da raiz. O gate pre_deploy rodava no commit
 * ERRADO e falhava falso com `Cannot find package '@nestjs/common'`.
 *
 * Correção: para tarefa urgente, `integrationContext` usa o commit de entrega
 * PERSISTIDO (task_runtime_facts.integration_commit_sha), sincroniza o worktree
 * de integração (cria se ausente, ff-only se atrás, preserva HEAD descendente)
 * e prepara o ambiente da raiz do monorepo antes do gate.
 */

type GitResult = { ok: boolean; stdout?: string }
let calls: string[][] = []
let npmCwds: string[] = []
let gitHandler: (args: string[]) => GitResult = () => ({ ok: true, stdout: '' })
let existingPaths = new Set<string>()

vi.mock('node:fs', () => ({
  existsSync: vi.fn((path: string) => existingPaths.has(path)),
}))

vi.mock('node:child_process', () => ({
  execFile: vi.fn((command: string, args: string[], options: { cwd?: string }, callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
    calls.push([command, ...args])
    if (command === 'npm') { npmCwds.push(String(options?.cwd ?? '')); return callback(null, { stdout: '', stderr: '' }) }
    if (command !== 'git') return callback(null, { stdout: '', stderr: '' })
    const result = gitHandler(args)
    if (result.ok) return callback(null, { stdout: result.stdout ?? '', stderr: '' })
    return callback(new Error(`git ${args.join(' ')}: ${result.stdout ?? 'falhou'}`), { stdout: result.stdout ?? '', stderr: '' })
  }),
}))

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import type { DeployTaskContext } from '../src/deploy/DeployRepository.js'

const STALE = 'a'.repeat(40)
const DELIVERED = 'b'.repeat(40)
const AHEAD = 'c'.repeat(40)
const BRANCH = 'motor-v3-work/integration-task-p2-1277'
const PATH = '/worktrees/task-p2-1277/integration'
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
    taskId: 'task-p2-1277', databaseTaskId: 1277, projectId: 2,
    repoPath: REPO, baseBranch: 'base-desenvolvimento',
    buildCommand: 'build', testCommand: 'test',
    urgente: true, deliveredCommitSha: DELIVERED,
    ...overrides,
  } as Omit<DeployTaskContext, 'integrationPath' | 'integrationBranch' | 'integrationCommit'>
}

interface Internals {
  integrationContext(raw: Omit<DeployTaskContext, 'integrationPath' | 'integrationBranch' | 'integrationCommit'>): Promise<DeployTaskContext>
}
const internals = (consumer: DeployConsumer): Internals => consumer as unknown as Internals
const newConsumer = () => new DeployConsumer(repository as never, {} as never, {} as never)

/** Handler com respostas por comando e fila opcional para `rev-parse HEAD`. */
function handler(map: Record<string, GitResult>, headQueue: string[] = []): (args: string[]) => GitResult {
  return args => {
    const key = args.join(' ')
    if (key === 'rev-parse HEAD' && headQueue.length > 0) return { ok: true, stdout: `${headQueue.shift()}\n` }
    return map[key] ?? { ok: true, stdout: '' }
  }
}

beforeEach(() => {
  calls = []; npmCwds = []
  gitHandler = () => ({ ok: true, stdout: '' })
  existingPaths = new Set([REPO, PATH])
})

describe('DeployConsumer.integrationContext — lane urgente (bloqueio 5305)', () => {
  it('sincroniza worktree stale via ff-only até o commit de entrega persistido e prepara a raiz sem node_modules', async () => {
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      [`cat-file -e ${DELIVERED}^{commit}`]: { ok: true },
      'symbolic-ref -q HEAD': { ok: true, stdout: `refs/heads/${BRANCH}\n` },
      [`merge-base --is-ancestor ${DELIVERED} ${STALE}`]: { ok: false },
      [`merge --ff-only ${DELIVERED}`]: { ok: true },
    }, [STALE, DELIVERED])
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(DELIVERED)
    expect(calls.map(c => c.slice(1).join(' '))).toContain(`merge --ff-only ${DELIVERED}`)
    // Ambiente da raiz preparado (deps hoisted) — a falha falsa do gate era
    // `Cannot find package '@nestjs/common'` por node_modules ausente.
    expect(npmCwds).toContain(PATH)
  })

  it('worktree já no commit de entrega e com node_modules: nenhum merge, nenhum npm', async () => {
    existingPaths = new Set([REPO, PATH, `${PATH}/node_modules`])
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      [`cat-file -e ${DELIVERED}^{commit}`]: { ok: true },
      'symbolic-ref -q HEAD': { ok: true, stdout: `refs/heads/${BRANCH}\n` },
    }, [DELIVERED, DELIVERED])
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(DELIVERED)
    expect(calls.some(c => c.includes('merge'))).toBe(false)
    expect(npmCwds).toHaveLength(0)
  })

  it('integração à frente da entrega (HEAD descendente): preserva o HEAD, não faz ff', async () => {
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      [`cat-file -e ${DELIVERED}^{commit}`]: { ok: true },
      'symbolic-ref -q HEAD': { ok: true, stdout: `refs/heads/${BRANCH}\n` },
      [`merge-base --is-ancestor ${DELIVERED} ${AHEAD}`]: { ok: true },
    }, [AHEAD, AHEAD])
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(AHEAD)
    expect(calls.some(c => c.includes('merge'))).toBe(false)
  })

  it('worktree inexistente e branch inexistente: cria worktree com a branch no commit de entrega', async () => {
    existingPaths = new Set([REPO])
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      [`cat-file -e ${DELIVERED}^{commit}`]: { ok: true },
      [`show-ref --verify --quiet refs/heads/${BRANCH}`]: { ok: false },
    }, [DELIVERED])
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(DELIVERED)
    expect(calls.map(c => c.slice(1).join(' '))).toContain(`worktree add -b ${BRANCH} ${PATH} ${DELIVERED}`)
    expect(npmCwds).toContain(PATH)
  })

  it('commit de entrega ausente localmente: fetch best-effort da base antes de recusar', async () => {
    let catFileCalls = 0
    gitHandler = args => {
      const key = args.join(' ')
      if (key === 'rev-parse --show-toplevel') return { ok: true, stdout: `${REPO}\n` }
      if (key === `cat-file -e ${DELIVERED}^{commit}`) return { ok: ++catFileCalls > 1 }
      if (key === 'rev-parse HEAD') return { ok: true, stdout: `${DELIVERED}\n` }
      if (key === 'symbolic-ref -q HEAD') return { ok: true, stdout: `refs/heads/${BRANCH}\n` }
      return { ok: true, stdout: '' }
    }
    existingPaths = new Set([REPO, PATH, `${PATH}/node_modules`])
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(DELIVERED)
    expect(calls.map(c => c.slice(1).join(' '))).toContain('fetch --quiet origin base-desenvolvimento')
  })

  it('commit de entrega inexistente mesmo após fetch: falha explícita (nunca gateia commit errado)', async () => {
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      [`cat-file -e ${DELIVERED}^{commit}`]: { ok: false },
    })
    await expect(internals(newConsumer()).integrationContext(rawContext())).rejects.toThrow(/não existe no repositório/)
  })

  it('tarefa NÃO urgente: fluxo legado byte a byte (re-deriva HEAD, sem sync/npm)', async () => {
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      'symbolic-ref -q HEAD': { ok: true, stdout: `refs/heads/${BRANCH}\n` },
    }, [STALE])
    const context = await internals(newConsumer()).integrationContext(rawContext({ urgente: false, deliveredCommitSha: null }))
    expect(context.integrationCommit).toBe(STALE)
    expect(calls.some(c => c.includes('cat-file'))).toBe(false)
    expect(calls.some(c => c.includes('merge'))).toBe(false)
    expect(npmCwds).toHaveLength(0)
  })
})
