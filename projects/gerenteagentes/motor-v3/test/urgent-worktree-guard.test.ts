// @vitest-environment node
// ---------------------------------------------------------------------------
// Regressão — subtarefa 2143 (2026-12-12): a lane urgente trabalha diretamente
// no diretório-base, mas o worktreeGuard recusava TODO npm ali (checks 1/2),
// matando o gate de build após o ::DONE:: do agente. Resultado: 3 modelos
// queimados na cadeia morando na mesma parede, bloqueio `worker_exhausted` e
// entrega perdida (o código estava pronto no dirty tree).
//
// O contrato corrigido: com `allowBaseWorkspace` (só a lane urgente define),
// os controles de cwd-base são liberados; o controle de symlink escapando do
// workspace permanece ativo — o vetor exato do incidente 2026-12-03 continua
// protegido. O briefing do prompt também deixa de contrariar o regime.
// ---------------------------------------------------------------------------
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  assertSafeNpmDirectory,
  isWorktreeViolation,
  resetRegisteredBaseRepositoryPaths,
} from '../src/shared/worktreeGuard.js'
import { runBuild } from '../src/primitives/git.js'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

beforeEach(() => resetRegisteredBaseRepositoryPaths())

async function makeBaseWithGit(): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), 'urgente-guard-base-'))
  await mkdir(join(base, '.git')) // checkout PRINCIPAL → checks 1/2 violam
  await writeFile(join(base, 'package.json'), '{"name":"base"}')
  return base
}

describe('worktreeGuard × modo urgente (allowBaseWorkspace)', () => {
  it('sem a flag, npm na base viola (comportamento canônico preservado)', async () => {
    const base = await makeBaseWithGit()
    await expect(assertSafeNpmDirectory(base, { extraBasePaths: [base] })).rejects.toSatisfy(
      error => isWorktreeViolation(error) && error.reasonCode === 'base_repository_cwd',
    )
    const inside = join(base, 'projects', 'gerenteagentes')
    await mkdir(inside, { recursive: true })
    await expect(assertSafeNpmDirectory(inside, { extraBasePaths: [base] })).rejects.toSatisfy(
      (error: any) => error.reasonCode === 'base_repository_cwd',
    )
  })

  it('com a flag, base e subdiretórios viram workspace legítimo', async () => {
    const base = await makeBaseWithGit()
    await expect(assertSafeNpmDirectory(base, { extraBasePaths: [base], allowBaseWorkspace: true })).resolves.toBeUndefined()
    const inside = join(base, 'projects', 'gerenteagentes', 'motor-v3')
    await mkdir(inside, { recursive: true })
    await expect(assertSafeNpmDirectory(inside, { extraBasePaths: [base], allowBaseWorkspace: true })).resolves.toBeUndefined()
  })

  it('com a flag, node_modules simbólico PARA FORA continua vetado (incidente 1740 protegido)', async () => {
    const base = await makeBaseWithGit()
    const outside = await mkdtemp(join(tmpdir(), 'urgente-guard-fora-'))
    await symlink(outside, join(base, 'node_modules'), 'dir')
    await expect(assertSafeNpmDirectory(base, {
      extraBasePaths: [base],
      allowBaseWorkspace: true,
    })).rejects.toSatisfy((error: any) => error.reasonCode === 'node_modules_symlink_escape')
  })
})

describe('primitiva run_build no regime urgente', () => {
  const okCommand = 'node -e "process.exit(0)"'

  function contextFor(base: string, allow?: boolean): PrimitiveContext {
    return {
      taskId: 'task-p2-1277',
      executionId: 'exec-urgente-teste',
      generation: 1,
      projectSlug: 'gerenteagentes',
      repoPath: base,
      worktreePath: base,
      branchName: 'base-desenvolvimento',
      agentId: 'programador-senior',
      db: null,
      allowBaseWorkspace: allow,
    } as unknown as PrimitiveContext
  }

  it('sem a flag reproduz a parede da subtarefa 2143 (WORKTREE_VIOLATION no gate)', async () => {
    const base = await makeBaseWithGit()
    const result = await runBuild.handler(contextFor(base), { buildCommand: okCommand, testCommand: okCommand })
    expect(result.success).toBe(false)
    expect(result.error).toContain('WORKTREE_VIOLATION')
  })

  it('com a flag o gate roda no diretório-base e passa', async () => {
    const base = await makeBaseWithGit()
    const result = await runBuild.handler(contextFor(base, true), { buildCommand: okCommand, testCommand: okCommand })
    expect(result.success).toBe(true)
  })
})

describe('briefing do prompt no modo urgente (sem instruções contraditórias)', () => {
  const consumer = new SubtaskExecutionConsumer(
    {}, {}, {}, {}, {}, { append: async () => undefined }, undefined, undefined, undefined, {},
  ) as any

  const executionContext = {
    taskId: 'task-p2-1277',
    taskTitle: 'Campo Urgente',
    taskDescription: 'adicionar campo',
    subtaskId: 2143,
    seq: 1,
    title: 'URGENTE: Campo Urgente',
    scope: 'telas',
    deliverables: [],
    acceptanceCriteria: [],
    repoPath: '/data/workspace/projects/codigofonte/biblioteca-global/projects/gerenteagentes',
    baseBranch: 'base-desenvolvimento',
    agentId: 'programador-senior',
    completionKind: 'code_change',
  }

  it('workspace === repoPath → variante urgente, sem "SOMENTE-LEITURA" nem proibição da base', () => {
    const prompt = consumer.buildHardcodedPrompt(executionContext, executionContext.repoPath)
    expect(prompt.header).toContain('modo urgente')
    expect(prompt.header).not.toContain('SOMENTE-LEITURA')
    expect(prompt.header).not.toContain('É proibido editar o checkout principal')
    // Invariante do template gerenciado: o marcador de restrição continua presente.
    expect(prompt.header).toContain('RESTRICAO ABSOLUTA DE CAMINHO')
  })

  it('workspace !== repoPath → briefing canônico preservado', () => {
    const worktree = `${executionContext.repoPath}/.motor-v3-worktrees/1277/2143/a1`
    const prompt = consumer.buildHardcodedPrompt(executionContext, worktree)
    expect(prompt.header).toContain('É proibido editar o checkout principal')
    expect(prompt.header).toContain('SOMENTE-LEITURA')
    expect(prompt.header).not.toContain('modo urgente')
  })

  it('urgente=true → variante urgente mesmo com workspace na RAIZ do repo (≠ repo_path)', () => {
    // 2ª parede da 2143: o workspace urgente é a raiz do git repo (comandos de
    // build são relativos a ela), não o repo_path (subpasta do projeto) — a
    // detecção não pode depender de igualdade de caminhos.
    const root = '/data/workspace/projects/codigofonte/biblioteca-global'
    const prompt = consumer.buildHardcodedPrompt({ ...executionContext, urgente: true }, root)
    expect(prompt.header).toContain('modo urgente')
    expect(prompt.header).not.toContain('SOMENTE-LEITURA')
  })
})

describe('normalização do workspace urgente para a raiz do repositório', () => {
  it('gitTopLevel resolve a raiz a partir de subpasta do projeto', async () => {
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const run = promisify(execFile)
    const repo = await mkdtemp(join(tmpdir(), 'urgente-root-'))
    await run('git', ['init', '-q', repo])
    await run('git', ['-C', repo, 'config', 'user.email', 'teste@local'])
    await run('git', ['-C', repo, 'config', 'user.name', 'teste'])
    const sub = join(repo, 'projects', 'gerenteagentes')
    await mkdir(sub, { recursive: true })
    await writeFile(join(repo, 'package.json'), '{"name":"raiz"}')
    await run('git', ['-C', repo, 'add', '-A'])
    await run('git', ['-C', repo, 'commit', '-qm', 'base'])
    const instance = new SubtaskExecutionConsumer(
      {}, {}, {}, {}, {}, { append: async () => undefined }, undefined, undefined, undefined, {},
    ) as any
    const top = await instance.gitTopLevel(sub)
    // macOS resolve /var → /private/var; compara via realpath do esperado.
    const { realpath } = await import('node:fs/promises')
    expect(await realpath(top)).toBe(await realpath(repo))
  }, 30_000)
})
