// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Sincronização da branch-base local com origin antes de compose/promote (b3585).
 * O promote publica HEAD:base a partir de worktree temporário e nunca avança o
 * ref local; sem o sync, um lote re-dispatchado após a base ter se movido
 * reproduz patches já promovidos e o push é rejeitado (non-fast-forward).
 */

type GitResult = { ok: boolean; stdout?: string }
let calls: string[][] = []
let gitHandler: (args: string[]) => GitResult = () => ({ ok: true, stdout: '' })

vi.mock('node:child_process', () => ({
  execFile: vi.fn((command: string, args: string[], _options: unknown, callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
    calls.push([command, ...args])
    if (command !== 'git') return callback(null, { stdout: '', stderr: '' })
    const result = gitHandler(args)
    if (result.ok) return callback(null, { stdout: result.stdout ?? '', stderr: '' })
    return callback(new Error(`git ${args.join(' ')}: ${result.stdout ?? 'falhou'}`), { stdout: result.stdout ?? '', stderr: '' })
  }),
}))

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'

const BRANCH = 'base-desenvolvimento'
const LOCAL = 'a'.repeat(40)
const REMOTE = 'b'.repeat(40)
const EXPECTED = 'c'.repeat(40)

function baseHandler(map: Record<string, GitResult>): (args: string[]) => GitResult {
  return args => map[args.join(' ')] ?? { ok: true, stdout: '' }
}

beforeEach(() => { calls = []; gitHandler = () => ({ ok: true, stdout: '' }) })

// Fachada tipada para os métodos privados (sem `any`, padrão do monorepo).
interface ComposeMember { requestedCommit: string; taskId: string; databaseTaskId: number; index: number }
interface Internals {
  syncBaseBranchWithOrigin(repo: string, baseBranch: string): Promise<void>
  promote(repoPath: string, baseBranch: string, expectedCommit: string, options?: { projectLayout?: 'monorepo' | 'standalone'; gitRemote?: string | null }): Promise<void>
  composeBatch(repoPath: string, baseBranch: string, batchId: string, commitsOrMembers: (string | ComposeMember)[]): Promise<{ path: string; commit: string; conflicts: unknown[] }>
}
const internals = (consumer: DeployConsumer): Internals => consumer as unknown as Internals
const consumerSync = (consumer: DeployConsumer) => ((repo: string, branch: string) => internals(consumer).syncBaseBranchWithOrigin(repo, branch))
const consumerPromote = (consumer: DeployConsumer) => ((repo: string, branch: string, commit: string) => internals(consumer).promote(repo, branch, commit))
const consumerCompose = (consumer: DeployConsumer) => ((repo: string, branch: string, batchId: string, members: (string | ComposeMember)[]) => internals(consumer).composeBatch(repo, branch, batchId, members))

describe('DeployConsumer.syncBaseBranchWithOrigin', () => {
  it('adianta o checkout via merge --ff-only quando a base local está em lag puro e checked-out', async () => {
    gitHandler = baseHandler({
      [`fetch --quiet origin ${BRANCH}`]: { ok: true },
      [`rev-parse --verify refs/remotes/origin/${BRANCH}`]: { ok: true, stdout: `${REMOTE}\n` },
      [`rev-parse ${BRANCH}`]: { ok: true, stdout: `${LOCAL}\n` },
      [`merge-base --is-ancestor ${LOCAL} ${REMOTE}`]: { ok: true },
      'symbolic-ref -q --short HEAD': { ok: true, stdout: `${BRANCH}\n` },
      [`merge --ff-only ${REMOTE}`]: { ok: true },
    })
    const consumer = new DeployConsumer({} as never, {} as never, {} as never)
    await consumerSync(consumer)('/repo', BRANCH)

    expect(calls.map(c => c.slice(1).join(' '))).toContain(`merge --ff-only ${REMOTE}`)
    expect(calls.some(c => c[1] === 'update-ref')).toBe(false)
    // Regressão 0e989d68: o sync NUNCA lê FETCH_HEAD (global do repositório,
    // sobrescrevível por fetch concorrente de outra branch entre o fetch e o
    // rev-parse). A fonte é a ref rastreada por-branch.
    expect(calls.some(c => c.includes('FETCH_HEAD'))).toBe(false)
    expect(calls.map(c => c.slice(1).join(' '))).toContain(`rev-parse --verify refs/remotes/origin/${BRANCH}`)
  })

  it('move apenas o ref (update-ref) quando a branch não está checked-out em nenhum worktree', async () => {
    gitHandler = baseHandler({
      [`rev-parse --verify refs/remotes/origin/${BRANCH}`]: { ok: true, stdout: `${REMOTE}\n` },
      [`rev-parse ${BRANCH}`]: { ok: true, stdout: `${LOCAL}\n` },
      [`merge-base --is-ancestor ${LOCAL} ${REMOTE}`]: { ok: true },
      'symbolic-ref -q --short HEAD': { ok: true, stdout: 'outra-branch\n' },
      'worktree list --porcelain': { ok: true, stdout: 'worktree /repo\nHEAD 123\nbranch refs/heads/outra-branch\n' },
    })
    const consumer = new DeployConsumer({} as never, {} as never, {} as never)
    await consumerSync(consumer)('/repo', BRANCH)

    expect(calls.map(c => c.slice(1).join(' '))).toContain(`update-ref refs/heads/${BRANCH} ${REMOTE}`)
    expect(calls.some(c => c.slice(1).join(' ').startsWith('merge --ff-only'))).toBe(false)
  })

  it('não toca no ref quando a base local divergiu de origin (não-ff)', async () => {
    gitHandler = baseHandler({
      [`rev-parse --verify refs/remotes/origin/${BRANCH}`]: { ok: true, stdout: `${REMOTE}\n` },
      [`rev-parse ${BRANCH}`]: { ok: true, stdout: `${LOCAL}\n` },
      [`merge-base --is-ancestor ${LOCAL} ${REMOTE}`]: { ok: false },
    })
    const consumer = new DeployConsumer({} as never, {} as never, {} as never)
    await consumerSync(consumer)('/repo', BRANCH)

    expect(calls.some(c => c.slice(1).join(' ').startsWith('merge --ff-only'))).toBe(false)
    expect(calls.some(c => c[1] === 'update-ref')).toBe(false)
  })

  it('degrada em silêncio quando o fetch falha (rede fora): nada mais é tentado', async () => {
    gitHandler = args => (args[0] === 'fetch' ? { ok: false, stdout: 'could not read from remote repository' } : { ok: true, stdout: '' })
    const consumer = new DeployConsumer({} as never, {} as never, {} as never)
    await expect(consumerSync(consumer)('/repo', BRANCH)).resolves.toBeUndefined()
    expect(calls.some(c => c.slice(1).join(' ').startsWith('merge --ff-only'))).toBe(false)
    expect(calls.some(c => c[1] === 'update-ref')).toBe(false)
  })

  it('não mexe em checkout alheio: branch ocupada por outro worktree é ignorada', async () => {
    gitHandler = baseHandler({
      [`rev-parse --verify refs/remotes/origin/${BRANCH}`]: { ok: true, stdout: `${REMOTE}\n` },
      [`rev-parse ${BRANCH}`]: { ok: true, stdout: `${LOCAL}\n` },
      [`merge-base --is-ancestor ${LOCAL} ${REMOTE}`]: { ok: true },
      'symbolic-ref -q --short HEAD': { ok: false, stdout: '' },
      'worktree list --porcelain': { ok: true, stdout: `worktree /outro\nHEAD 123\nbranch refs/heads/${BRANCH}\n` },
    })
    const consumer = new DeployConsumer({} as never, {} as never, {} as never)
    await consumerSync(consumer)('/repo', BRANCH)
    expect(calls.some(c => c[1] === 'update-ref')).toBe(false)
    expect(calls.some(c => c.slice(1).join(' ').startsWith('merge --ff-only'))).toBe(false)
  })
})

describe('DeployConsumer.promote — sincroniza a base antes de decidir', () => {
  it('após o sync, considera o commit já promovido e pula merge/push', async () => {
    gitHandler = baseHandler({
      'rev-parse --show-toplevel': { ok: true, stdout: '/repo\n' },
      [`rev-parse --verify refs/remotes/origin/${BRANCH}`]: { ok: true, stdout: `${REMOTE}\n` },
      [`rev-parse ${BRANCH}`]: { ok: true, stdout: `${LOCAL}\n` },
      [`merge-base --is-ancestor ${LOCAL} ${REMOTE}`]: { ok: true },
      'symbolic-ref -q --short HEAD': { ok: true, stdout: `${BRANCH}\n` },
      [`merge --ff-only ${REMOTE}`]: { ok: true },
      [`merge-base --is-ancestor ${EXPECTED} refs/remotes/origin/${BRANCH}`]: { ok: true },
    })
    const consumer = new DeployConsumer({} as never, {} as never, {} as never)
    await expect(consumerPromote(consumer)('/repo', BRANCH, EXPECTED)).resolves.toBeUndefined()

    const joined = calls.map(c => c.slice(1).join(' '))
    expect(joined).toContain('fetch --quiet origin base-desenvolvimento')
    expect(joined.indexOf('merge --ff-only bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'))
      .toBeLessThan(joined.indexOf(`merge-base --is-ancestor ${EXPECTED} refs/remotes/origin/${BRANCH}`))
    expect(calls.some(c => c[1] === 'worktree' && c[2] === 'add')).toBe(false)
    expect(calls.some(c => c[1] === 'push')).toBe(false)
  })

  it('sem sync possível (fetch falho), mantém o fluxo vigente de merge+push', async () => {
    gitHandler = args => {
      if (args[0] === 'fetch') return { ok: false, stdout: 'offline' }
      if (args.join(' ') === 'rev-parse --show-toplevel') return { ok: true, stdout: '/repo\n' }
      // Base local ainda não contém o commit esperado → fluxo de merge+push vigente.
      if (args.join(' ') === `merge-base --is-ancestor ${EXPECTED} ${BRANCH}`) return { ok: false }
      return { ok: true, stdout: '' }
    }
    const consumer = new DeployConsumer({} as never, {} as never, {} as never)
    await consumerPromote(consumer)('/repo', BRANCH, EXPECTED)

    const joined = calls.map(c => c.slice(1).join(' '))
    expect(joined).toContain(`merge --no-ff --no-commit ${EXPECTED}`)
    expect(joined.some(j => j.startsWith('push origin HEAD:'))).toBe(true)
  })
})

describe('DeployConsumer.composeBatch — compõe sobre a base sincronizada', () => {
  it('sincroniza antes do worktree add e não reempilha patches já presentes na base', async () => {
    gitHandler = baseHandler({
      'rev-parse --show-toplevel': { ok: true, stdout: '/repo\n' },
      [`rev-parse --verify refs/remotes/origin/${BRANCH}`]: { ok: true, stdout: `${REMOTE}\n` },
      [`rev-parse ${BRANCH}`]: { ok: true, stdout: `${LOCAL}\n` },
      [`merge-base --is-ancestor ${LOCAL} ${REMOTE}`]: { ok: true },
      'symbolic-ref -q --short HEAD': { ok: true, stdout: `${BRANCH}\n` },
      [`merge --ff-only ${REMOTE}`]: { ok: true },
      [`merge-base --is-ancestor ${EXPECTED} HEAD`]: { ok: false },
      [`cherry ${REMOTE} ${EXPECTED}`]: { ok: true, stdout: `- ${EXPECTED}\n` },
      'rev-parse HEAD': { ok: true, stdout: `${REMOTE}\n` },
    })
    const consumer = new DeployConsumer({} as never, {} as never, {} as never)
    const composed = await consumerCompose(consumer)('/repo', BRANCH, 'batch-sync', [{
      requestedCommit: EXPECTED, taskId: 'task-1', databaseTaskId: 1, index: 0,
    }])

    const joined = calls.map(c => c.slice(1).join(' '))
    const fetchIdx = joined.indexOf('fetch --quiet origin base-desenvolvimento')
    const addIdx = joined.findIndex(j => j.startsWith('worktree add'))
    expect(fetchIdx).toBeGreaterThanOrEqual(0)
    expect(addIdx).toBeGreaterThan(fetchIdx)
    // Patch '-' (equivalente à base): nada é cherry-picado e o commit composto é o tip.
    expect(calls.some(c => c[1] === 'cherry-pick')).toBe(false)
    expect(composed.commit).toBe(REMOTE)
    expect(composed.conflicts).toHaveLength(0)
  })
})
