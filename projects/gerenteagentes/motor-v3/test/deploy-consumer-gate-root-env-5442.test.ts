// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Regressão do bloqueio 5442 (task-p2-1403, 2026-12-30): o fix do 5439 criou o
 * worktree de integração ausente no accept do deploy, mas o worktree nasce sem
 * `node_modules` da RAIZ do monorepo. `@nestjs/common` é dep hoisted pelos npm
 * workspaces (vive só na raiz), então o gate pre_deploy falhou falso em
 * `test/funcionalidades-crud.test.ts` com `Cannot find package
 * '@nestjs/common'` — exatamente a classe do incidente 1902 e da lane urgente
 * 5305, cujo `syncUrgentIntegration` já tinha a guarda de ambiente; o caminho
 * não-urgente (criado pelo 5439) ficou sem ela.
 *
 * Correção: `ensureRootNodeModulesForGate` roda `npm ci` na raiz do worktree
 * antes do gate quando `node_modules` ausente (tolerante a falha; no-op quando
 * o ambiente já existe ou quando não há package.json raiz). Guarda
 * anti-violação antes do spawn (mesmo padrão do compose/urgente).
 */

type GitResult = { ok: boolean; stdout?: string }
let calls: string[][] = []
let npmCwds: string[] = []
let npmFail = false
let gitHandler: (args: string[]) => GitResult = () => ({ ok: true, stdout: '' })
let existingPaths = new Set<string>()

vi.mock('node:fs', () => ({
  existsSync: vi.fn((path: string) => existingPaths.has(path)),
}))

vi.mock('node:fs/promises', () => ({
  appendFile: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  rename: vi.fn(async () => undefined),
  writeFile: vi.fn(async () => undefined),
  // worktreeGuard usa apenas lstat/realpath/stat; paths de teste não existem no
  // disco → rejeitam, e o guard trata como "nada a proteger" (mesmo efeito do
  // teste irmão da lane urgente que não mocka este módulo).
  realpath: vi.fn(async () => { throw new Error('ENOENT') }),
  lstat: vi.fn(async () => { throw new Error('ENOENT') }),
  stat: vi.fn(async () => { throw new Error('ENOENT') }),
}))

vi.mock('node:child_process', () => ({
  execFile: vi.fn((command: string, args: string[], options: { cwd?: string }, callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
    calls.push([command, ...args])
    if (command === 'npm') {
      npmCwds.push(String(options?.cwd ?? ''))
      if (npmFail) return callback(new Error('npm ci exploded'), { stdout: '', stderr: '' })
      return callback(null, { stdout: '', stderr: '' })
    }
    if (command !== 'git') return callback(null, { stdout: '', stderr: '' })
    const result = gitHandler(args)
    if (result.ok) return callback(null, { stdout: result.stdout ?? '', stderr: '' })
    return callback(new Error(`git ${args.join(' ')}: ${result.stdout ?? 'falhou'}`), { stdout: result.stdout ?? '', stderr: '' })
  }),
}))

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import type { DeployTaskContext } from '../src/deploy/DeployRepository.js'

const COMMIT = 'f'.repeat(40)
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
  calls = []; npmCwds = []; npmFail = false
  gitHandler = handler({
    'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
    'symbolic-ref -q HEAD': { ok: true, stdout: `refs/heads/${BRANCH}\n` },
    'rev-parse HEAD': { ok: true, stdout: `${COMMIT}\n` },
  })
})

describe('DeployConsumer.integrationContext — ambiente da raiz para o gate pre_deploy (bloqueio 5442)', () => {
  it('worktree existente sem node_modules na raiz: npm ci da raiz roda ANTES do gate resolver o commit', async () => {
    existingPaths = new Set([REPO, PATH, `${PATH}/package.json`])
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(COMMIT)
    expect(npmCwds).toContain(PATH)
    const joined = calls.map(c => c.slice(1).join(' '))
    const npmIdx = calls.findIndex(c => c[0] === 'npm')
    const headIdx = calls.findIndex(c => c[0] === 'git' && c.slice(1).join(' ') === 'rev-parse HEAD')
    expect(npmIdx).toBeGreaterThanOrEqual(0)
    expect(npmIdx).toBeLessThan(headIdx)
    expect(calls[npmIdx].slice(1).join(' ')).toBe('ci --prefer-offline --no-audit --no-fund')
  })

  it('worktree com node_modules na raiz (preparer/verificação já instalaram): nenhum npm ci (no-op barato)', async () => {
    existingPaths = new Set([REPO, PATH, `${PATH}/package.json`, `${PATH}/node_modules`])
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(COMMIT)
    expect(npmCwds).toHaveLength(0)
  })

  it('repo sem package.json na raiz do worktree: nada instalado (projeto sem workspaces segue intocado)', async () => {
    existingPaths = new Set([REPO, PATH])
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(COMMIT)
    expect(npmCwds).toHaveLength(0)
  })

  it('npm ci da raiz falhando não derruba o accept (gate continua o diagnóstico real)', async () => {
    npmFail = true
    existingPaths = new Set([REPO, PATH, `${PATH}/package.json`])
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(COMMIT)
    expect(npmCwds).toContain(PATH)
  })

  it('worktree recriado do zero (caminho do 5439) também ganha o ambiente da raiz antes do gate', async () => {
    // PATH originally doesn't exist; branch exists → ensureIntegrationWorktree creates it.
    existingPaths = new Set([REPO])
    gitHandler = handler({
      'rev-parse --show-toplevel': { ok: true, stdout: `${REPO}\n` },
      'show-ref --verify --quiet refs/heads/motor-v3-work/integration-task-p2-1403': { ok: true },
      [`worktree add ${PATH} ${BRANCH}`]: { ok: true },
      'symbolic-ref -q HEAD': { ok: true, stdout: `refs/heads/${BRANCH}\n` },
      'rev-parse HEAD': { ok: true, stdout: `${COMMIT}\n` },
    })
    // existsSync é consultada dinamicamente (Set vivo): simula o worktree criado
    // aparecendo com package.json mas sem node_modules (estado pós `worktree add`).
    const prevHandler = gitHandler
    gitHandler = args => {
      const r = prevHandler(args)
      if (args.join(' ') === `worktree add ${PATH} ${BRANCH}`) {
        existingPaths.add(PATH)
        existingPaths.add(`${PATH}/package.json`)
      }
      return r
    }
    const context = await internals(newConsumer()).integrationContext(rawContext())
    expect(context.integrationCommit).toBe(COMMIT)
    expect(calls.map(c => c.slice(1).join(' '))).toContain(`worktree add ${PATH} ${BRANCH}`)
    expect(npmCwds).toContain(PATH)
  })
})
