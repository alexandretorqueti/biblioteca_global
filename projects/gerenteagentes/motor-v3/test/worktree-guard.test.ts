// @vitest-environment node
/**
 * Guarda anti-violação de worktree (incidente 2026-12-03 — npm na pasta base).
 * Reproduz o vetor da perícia: worktree com `node_modules` em symlink para a
 * pasta base + npm ci; e a hipótese alternativa de cwd errado (base direta).
 */
import { mkdtemp, mkdir, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  WorktreeViolationError,
  assertSafeNpmDirectory,
  buildPathRestrictionBriefing,
  isWorktreeViolation,
  registerBaseRepositoryPath,
  resetRegisteredBaseRepositoryPaths,
  configuredBaseRepositoryPaths,
  WORKTREE_VIOLATION_MARKER,
} from '../src/shared/worktreeGuard.js'
import { WorkspaceEnvironmentPreparer } from '../src/testing/WorkspaceEnvironmentPreparer.js'
import { installDependencies, runBuild } from '../src/primitives/git.js'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

describe('worktreeGuard — assertSafeNpmDirectory', () => {
  const roots: string[] = []
  afterEach(async () => {
    resetRegisteredBaseRepositoryPaths()
    vi.unstubAllEnvs()
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  })

  async function tempBase(): Promise<string> {
    const base = await mkdtemp(resolve(tmpdir(), 'wtguard-base-'))
    roots.push(base)
    return base
  }

  it('recusa o caminho exato da pasta base configurada (igualdade de realpath)', async () => {
    const base = await tempBase()
    registerBaseRepositoryPath(base)
    await expect(assertSafeNpmDirectory(base, { command: 'npm ci' })).rejects.toThrow(/base_repository_cwd/)
    await expect(assertSafeNpmDirectory(base, { extraBasePaths: [base] })).rejects.toBeInstanceOf(WorktreeViolationError)
  })

  it('recusa subdiretório do checkout principal da base (.git diretório)', async () => {
    const base = await tempBase()
    await mkdir(join(base, '.git'), { recursive: true })
    const nested = join(base, 'apps', 'web')
    await mkdir(nested, { recursive: true })
    await expect(assertSafeNpmDirectory(nested, { command: 'npm ci', extraBasePaths: [base] }))
      .rejects.toThrow(/base_repository_cwd/)
  })

  it('aceita worktree vinculado legítimo (.git arquivo "gitdir:")', async () => {
    const base = await tempBase()
    await mkdir(join(base, '.git', 'worktrees', 'x'), { recursive: true })
    const worktree = await mkdtemp(resolve(tmpdir(), 'wtguard-wt-'))
    roots.push(worktree)
    await writeFile(join(worktree, '.git'), `gitdir: ${join(base, '.git', 'worktrees', 'x')}\n`)
    await mkdir(join(worktree, 'node_modules'), { recursive: true })
    await expect(assertSafeNpmDirectory(worktree, { command: 'npm ci', extraBasePaths: [base] })).resolves.toBeUndefined()
  })

  it('recusa node_modules simbólico que resolve para fora do diretório (vetor do incidente)', async () => {
    const base = await tempBase()
    const baseModules = join(base, 'node_modules')
    await mkdir(baseModules, { recursive: true })
    await writeFile(join(baseModules, 'pacote.txt'), 'conteudo')
    const worktree = await mkdtemp(resolve(tmpdir(), 'wtguard-escape-'))
    roots.push(worktree)
    await symlink(baseModules, join(worktree, 'node_modules'), 'dir')
    registerBaseRepositoryPath(base)

    let thrown: unknown
    try {
      await assertSafeNpmDirectory(worktree, { command: 'npm ci' })
    } catch (error) {
      thrown = error
    }
    expect(isWorktreeViolation(thrown)).toBe(true)
    const violation = thrown as WorktreeViolationError
    expect(violation.reasonCode).toBe('node_modules_symlink_escape')
    expect(violation.message).toContain(WORKTREE_VIOLATION_MARKER)
    expect(violation.message).toContain('node_modules')
    // aponta a base explicitamente na mensagem (diagnóstico acionável)
    expect(violation.message).toContain('PASTA BASE')
    expect(violation.targetPath).toBe(await realpath(baseModules))
  })

  it('recusa symlink que escapa mesmo para fora de qualquer base registrada', async () => {
    const worktree = await mkdtemp(resolve(tmpdir(), 'wtguard-outside-'))
    roots.push(worktree)
    const external = await mkdtemp(resolve(tmpdir(), 'wtguard-external-'))
    roots.push(external)
    await symlink(external, join(worktree, 'node_modules'), 'dir')
    await expect(assertSafeNpmDirectory(worktree, { command: 'npm ci' }))
      .rejects.toThrow(/node_modules_symlink_escape/)
  })

  it('aceita node_modules simbólico contido no próprio diretório', async () => {
    const worktree = await mkdtemp(resolve(tmpdir(), 'wtguard-internal-'))
    roots.push(worktree)
    await mkdir(join(worktree, 'deps'), { recursive: true })
    await symlink(join(worktree, 'deps'), join(worktree, 'node_modules'), 'dir')
    await expect(assertSafeNpmDirectory(worktree, { command: 'npm ci' })).resolves.toBeUndefined()
  })

  it('inclui MOTOR_BASE_REPO_PATHS e DEFAULTS dos dois namespaces na configuração', async () => {
    vi.stubEnv('MOTOR_BASE_REPO_PATHS', '/custom/base-a,/custom/base-b')
    const paths = configuredBaseRepositoryPaths(['/extra/base-c'])
    expect(paths).toContain(resolve('/custom/base-a'))
    expect(paths).toContain(resolve('/custom/base-b'))
    expect(paths).toContain(resolve('/extra/base-c'))
    expect(paths.some(path => path.includes('biblioteca-global'))).toBe(true)
  })

  it('não lança para diretório inofensivo do /tmp sem node_modules', async () => {
    const worktree = await mkdtemp(resolve(tmpdir(), 'wtguard-ok-'))
    roots.push(worktree)
    await expect(assertSafeNpmDirectory(worktree)).resolves.toBeUndefined()
  })
})

describe('worktreeGuard — WorkspaceEnvironmentPreparer (reprodução do incidente 2026-12-03)', () => {
  const roots: string[] = []
  afterEach(async () => {
    resetRegisteredBaseRepositoryPaths()
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  })

  it('npm ci dirigido à pasta base: erro tipado, installer NUNCA invocado, node_modules intacto', async () => {
    const base = await mkdtemp(resolve(tmpdir(), 'wtguard-prep-base-'))
    roots.push(base)
    await writeFile(join(base, 'package.json'), JSON.stringify({ name: 'base', private: true }))
    await writeFile(join(base, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }))
    await mkdir(join(base, 'node_modules'), { recursive: true })
    await writeFile(join(base, 'node_modules', 'pacote.txt'), 'conteudo original')
    registerBaseRepositoryPath(base)
    const install = vi.fn<(directory: string) => Promise<void>>()

    const error = await new WorkspaceEnvironmentPreparer(install).prepare(base).catch((e: unknown) => e)
    expect(isWorktreeViolation(error)).toBe(true)
    expect((error as Error).message).toMatch(/base_repository_cwd/)
    expect(install).not.toHaveBeenCalled()
    // nada tocou o node_modules da base
    await expect(readdir(join(base, 'node_modules'))).resolves.toEqual(['pacote.txt'])
  })

  it('vetor real da perícia: worktree com node_modules -> base é recusado ANTES do spawn; base intacta', async () => {
    const base = await mkdtemp(resolve(tmpdir(), 'wtguard-forensic-base-'))
    roots.push(base)
    await mkdir(join(base, 'node_modules', 'react'), { recursive: true })
    await writeFile(join(base, 'node_modules', 'react', 'index.js'), 'modulo')
    const worktree = await mkdtemp(resolve(tmpdir(), 'wtguard-forensic-wt-'))
    roots.push(worktree)
    await writeFile(join(worktree, 'package.json'), JSON.stringify({ name: 'wt', private: true }))
    await writeFile(join(worktree, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }))
    await symlink(join(base, 'node_modules'), join(worktree, 'node_modules'), 'dir')
    registerBaseRepositoryPath(base)
    const install = vi.fn<(directory: string) => Promise<void>>()

    const error = await new WorkspaceEnvironmentPreparer(install).prepare(worktree).catch((e: unknown) => e)
    expect(isWorktreeViolation(error)).toBe(true)
    expect((error as WorktreeViolationError).reasonCode).toBe('node_modules_symlink_escape')
    expect(install).not.toHaveBeenCalled()
    // o conteúdo da base sobreviveu intacto ao pedido de instalação no worktree
    await expect(readdir(join(base, 'node_modules', 'react'))).resolves.toEqual(['index.js'])
  })

  it('regressão: worktree legítimo com node_modules real continua instalando', async () => {
    const worktree = await mkdtemp(resolve(tmpdir(), 'wtguard-legal-wt-'))
    roots.push(worktree)
    await writeFile(join(worktree, 'package.json'), JSON.stringify({ name: 'wt-legitimo', private: true }))
    await writeFile(join(worktree, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }))
    await mkdir(join(worktree, 'node_modules'), { recursive: true })
    const install = vi.fn<(directory: string) => Promise<void>>().mockResolvedValue(undefined)

    const prepared = await new WorkspaceEnvironmentPreparer(install).prepare(worktree)
    expect(prepared).toEqual(['.'])
    expect(install).toHaveBeenCalledTimes(1)
    expect(install).toHaveBeenCalledWith(worktree)
  })
})

describe('worktreeGuard — primitivas install_dependencies/run_build', () => {
  const roots: string[] = []
  afterEach(async () => {
    resetRegisteredBaseRepositoryPaths()
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  })

  function primitiveContext(worktreePath: string, repoPath: string): PrimitiveContext {
    return {
      taskId: 'task-guard-test',
      executionId: 'exec-guard-test',
      generation: 1,
      projectSlug: 'guard-test',
      repoPath,
      worktreePath,
      branchName: 'motor-v2/guard/test',
      agentId: 'test',
      db: null,
    } as unknown as PrimitiveContext
  }

  it('install_dependencies na pasta base retorna falha WORKTREE_VIOLATION sem spawn de npm', async () => {
    const base = await mkdtemp(resolve(tmpdir(), 'wtguard-prim-base-'))
    roots.push(base)
    await mkdir(join(base, '.git'), { recursive: true })
    registerBaseRepositoryPath(base)

    const result = await installDependencies.handler!(primitiveContext(base, base), { command: 'npm ci' })
    expect(result.success).toBe(false)
    expect(result.error).toContain(WORKTREE_VIOLATION_MARKER)
  })

  it('run_build com node_modules simbólico escapando retorna falha WORKTREE_VIOLATION', async () => {
    const base = await mkdtemp(resolve(tmpdir(), 'wtguard-prim2-base-'))
    roots.push(base)
    await mkdir(join(base, 'node_modules', 'react'), { recursive: true })
    const worktree = await mkdtemp(resolve(tmpdir(), 'wtguard-prim2-wt-'))
    roots.push(worktree)
    await symlink(join(base, 'node_modules'), join(worktree, 'node_modules'), 'dir')
    registerBaseRepositoryPath(base)

    const result = await runBuild.handler!(primitiveContext(worktree, base), { buildCommand: 'npm run build', testCommand: 'npm test' })
    expect(result.success).toBe(false)
    expect(result.error).toContain(WORKTREE_VIOLATION_MARKER)
    expect(result.error).toContain('node_modules_symlink_escape')
  })
})

describe('worktreeGuard — briefing absoluto no prompt do programador (critério B)', () => {
  it('buildHardcodedPrompt contém restrição absoluta de caminho para npm/git/build nos dois namespaces', () => {
    const consumer = new SubtaskExecutionConsumer(
      {} as never, {} as never, {} as never, {}, undefined,
    )
    const context = {
      taskId: 'task-1', subtaskId: 1, seq: 1, taskTitle: 't', taskDescription: 'd',
      title: 'sub', scope: 'escopo', deliverables: [], acceptanceCriteria: [],
      repoPath: '/data/workspace/projects/codigofonte/biblioteca-global',
      repoPathHost: '/home/alexandre/codigofonte/biblioteca-global',
      baseBranch: 'base-desenvolvimento', agentId: 'a', buildCommand: 'npm run build',
      testCommand: 'npm test', completionKind: 'code_change', generation: 1,
    }
    const prompt = (consumer as unknown as {
      buildHardcodedPrompt(c: unknown, w: string): { header: string }
    }).buildHardcodedPrompt(context, '/data/workspace/projects/agentes/gerenteagentes/worktrees/t/1/a1')
    expect(prompt.header).toContain('RESTRICAO ABSOLUTA DE CAMINHO')
    expect(prompt.header).toContain('npm')
    expect(prompt.header).toContain('node_modules')
    expect(prompt.header).toContain('SOMENTE-LEITURA')
    expect(prompt.header).toContain('/home/alexandre/codigofonte/biblioteca-global')
    expect(prompt.header).toContain('/data/workspace/projects/codigofonte/biblioteca-global')
  })

  it('buildPathRestrictionBriefing lista as duas bases e veda symlink de node_modules', () => {
    const text = buildPathRestrictionBriefing('/wt', ['/base-a', null, '/base-b'])
    expect(text).toContain('/base-a e /base-b')
    expect(text).toContain('ln -s')
  })
})
