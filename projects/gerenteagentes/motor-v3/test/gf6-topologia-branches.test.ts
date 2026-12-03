// @vitest-environment node
/**
 * GF6 — aceite de topologia de branches (tarefa herda da feat).
 *
 * Simula o fluxo completo com repositórios git temporários:
 * `base-desenvolvimento` ← `feat/<slug>` recebendo merges `--no-ff` de duas
 * tarefas irmãs já integradas (padrão GF5) ← tarefa vinculada à funcionalidade
 * preparada via `prepareIntegration`/`prepare` (a mesma decisão de base que os
 * consumidores tomam com `resolveTaskLineageBase`).
 *
 * Asserções previstas no aceite (§9 GF6 da doc canônica):
 * 1. a integration branch da tarefa e o worktree da subtarefa enxergam os
 *    commits das irmãs (`merge-base --is-ancestor` / `branch --contains`);
 * 2. após sync de linhagem com commit novo na feat, o worktree da subtarefa é
 *    avançado por fast-forward e preserva commits próprios quando existirem;
 * 3. controle negativo: tarefa SEM vínculo no MESMO repo cria worktree da base
 *    sem os commits da feat (comportamento inalterado, byte a byte).
 *
 * Doc canônica: docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §3/§9 GF6.
 */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { GitWorktreePreparer } from '../src/execution/GitWorktreePreparer.js'
import { resolveTaskLineageBase } from '../src/features/lineage-base.js'

const execFileAsync = promisify(execFile)
const temporaryPaths: string[] = []

const BASE = 'base-desenvolvimento'
const FEATURE_SLUG = 'piloto'
const FEATURE = `feat/${FEATURE_SLUG}`

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

async function gitOk(args: string[], cwd: string): Promise<boolean> {
  return execFileAsync('git', args, { cwd }).then(() => true, () => false)
}

interface TopologyEnv {
  root: string
  repo: string
  featWt: string
  preparer: GitWorktreePreparer
}

/**
 * Repo com origin (espelha produção da API): base promovida no origin, branch
 * `feat/<slug>` criada a partir da base (padrão GF4) com worktree próprio para
 * receber os merges `--no-ff` das tarefas irmãs (padrão GF5).
 */
async function createEnv(): Promise<TopologyEnv> {
  const root = await mkdtemp(join(tmpdir(), 'motor-v3-gf6-topologia-'))
  temporaryPaths.push(root)
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  await execFileAsync('git', ['init', '--bare', '-b', BASE, origin])
  await execFileAsync('git', ['clone', origin, repo])
  await git(['config', 'user.email', 'test@example.invalid'], repo)
  await git(['config', 'user.name', 'Motor v3 test'], repo)
  await writeFile(join(repo, 'shared.txt'), 'v1\n')
  await git(['add', 'shared.txt'], repo)
  await git(['commit', '-m', 'base'], repo)
  await git(['push', '-u', 'origin', BASE], repo)

  await git(['branch', FEATURE, BASE], repo)
  const featWt = join(root, 'wt-feat')
  await git(['worktree', 'add', '--quiet', featWt, FEATURE], repo)
  await git(['push', '-u', 'origin', FEATURE], featWt)

  return { root, repo, featWt, preparer: new GitWorktreePreparer(join(root, 'worktrees')) }
}

async function commitFile(worktreePath: string, file: string, content: string, message: string): Promise<string> {
  const target = join(worktreePath, file)
  await mkdir(join(target, '..'), { recursive: true })
  await writeFile(target, content)
  await git(['add', file], worktreePath)
  await git(['commit', '-m', message], worktreePath)
  return git(['rev-parse', 'HEAD'], worktreePath)
}

/**
 * Irmã já integrada (padrão GF5): branch de integração própria com 1 commit e
 * merge `--no-ff` na feat, com push — exatamente o estado que a GF6 deve herdar.
 */
async function integrateSisterTask(env: TopologyEnv, name: string): Promise<string> {
  const taskBranch = `motor-v3-work/integration-irma-${name}`
  await git(['branch', taskBranch, BASE], env.repo)
  const wt = join(env.root, `wt-irma-${name}`)
  await git(['worktree', 'add', '--quiet', wt, taskBranch], env.repo)
  const tip = await commitFile(wt, `src/irma-${name}.txt`, name, `irma ${name}: codigo proprio`)
  await git(['merge', '--no-ff', '-m', `GF5: integra irma-${name} na feat`, taskBranch], env.featWt)
  await git(['push', 'origin', FEATURE], env.featWt)
  // Remove apenas o worktree da irmã; branch e commits ficam no grafo compartilhado.
  await git(['worktree', 'remove', '--force', wt], env.repo).catch(() => undefined)
  return tip
}

/** Fluxo do consumidor para tarefa vinculada: resolveTaskLineageBase → feat. */
function linkedLineage() {
  const lineage = resolveTaskLineageBase({
    funcionalidadeId: 42,
    funcionalidadeSlug: FEATURE_SLUG,
    baseBranch: BASE,
  })
  expect(lineage).not.toBeNull()
  expect(lineage?.lineageBranch).toBe(FEATURE)
  return lineage as NonNullable<ReturnType<typeof resolveTaskLineageBase>>
}

describe('GF6 — topologia: tarefa vinculada herda commits das irmãs da feat', () => {
  it('integration branch da tarefa e worktree da subtarefa enxergam as irmãs integradas', async () => {
    const env = await createEnv()
    const tipA = await integrateSisterTask(env, 'a')
    const tipB = await integrateSisterTask(env, 'b')

    const lineage = linkedLineage()
    const preparedIntegration = await env.preparer.prepareIntegration({
      taskId: 'tarefa-vinculada',
      repoPath: env.repo,
      baseBranch: lineage.lineageBranch,
      lineageFallbackBase: BASE,
    })
    const preparedSubtask = await env.preparer.prepare({
      taskId: 'tarefa-vinculada',
      subtaskId: 11,
      repoPath: env.repo,
      baseBranch: lineage.lineageBranch,
      lineageFallbackBase: BASE,
    })

    // Ref de linhagem feat efetivamente usada, reportada na saída (GF6).
    expect(preparedIntegration.lineageRef).toBe(FEATURE)
    expect(preparedSubtask.lineageRef).toBe(FEATURE)

    for (const tip of [tipA, tipB]) {
      // (1a) ancestry na integration branch e no worktree da subtarefa.
      expect(await gitOk(['merge-base', '--is-ancestor', tip, preparedIntegration.branch], env.repo)).toBe(true)
      expect(await gitOk(['merge-base', '--is-ancestor', tip, preparedSubtask.branch], env.repo)).toBe(true)
      // (1b) `branch --contains` visto de dentro do worktree da subtarefa.
      const contains = await git(['branch', '--contains', tip], preparedSubtask.path)
      expect(contains).toContain(preparedSubtask.branch)
    }
    // Os arquivos das irmãs estão no checkout da subtarefa.
    expect(await readFile(join(preparedSubtask.path, 'src', 'irma-a.txt'), 'utf8')).toBe('a')
    expect(await readFile(join(preparedSubtask.path, 'src', 'irma-b.txt'), 'utf8')).toBe('b')
    // Topologia completa: a base também é ancestral (feat se insere ENTRE base e tarefa).
    expect(await gitOk(['merge-base', '--is-ancestor', BASE, preparedSubtask.branch], env.repo)).toBe(true)

    // Ensure idempotente (§3): re-preparar não recria nada nem move a feat.
    const featBefore = await git(['rev-parse', FEATURE], env.repo)
    const again = await env.preparer.prepare({
      taskId: 'tarefa-vinculada',
      subtaskId: 11,
      repoPath: env.repo,
      baseBranch: lineage.lineageBranch,
      lineageFallbackBase: BASE,
    })
    expect(again.branch).toBe(preparedSubtask.branch)
    expect(again.baseCommit).toBe(preparedSubtask.baseCommit)
    expect(await git(['rev-parse', FEATURE], env.repo)).toBe(featBefore)
  }, 120_000)
})

describe('GF6 — sync de linhagem feat avança o worktree da subtarefa', () => {
  it('avança por fast-forward quando a subtarefa não tem commits próprios', async () => {
    const env = await createEnv()
    await integrateSisterTask(env, 'a')
    await integrateSisterTask(env, 'b')
    const lineage = linkedLineage()
    const prepared = await env.preparer.prepare({
      taskId: 'tarefa-sinc',
      subtaskId: 21,
      repoPath: env.repo,
      baseBranch: lineage.lineageBranch,
      lineageFallbackBase: BASE,
    })
    const integrationBranch = prepared.integrationBranch

    // Irmã C é integrada na feat DEPOIS da criação da tarefa (commit novo na linhagem).
    const tipC = await integrateSisterTask(env, 'c')
    const resynced = await env.preparer.prepareIntegration({
      taskId: 'tarefa-sinc',
      repoPath: env.repo,
      baseBranch: lineage.lineageBranch,
      subtaskId: 21,
      lineageFallbackBase: BASE,
    })

    expect(resynced.lineage?.status).toBe('merged')
    expect(resynced.lineage?.baseRef).toBe(`origin/${FEATURE}`)
    // O worktree da subtarefa foi AVANÇADO por fast-forward: sem merge commit
    // extra, HEAD da subtarefa == HEAD da integração já sincronizada.
    expect(await gitOk(['merge-base', '--is-ancestor', tipC, prepared.branch], env.repo)).toBe(true)
    expect(await git(['rev-parse', prepared.branch], env.repo)).toBe(await git(['rev-parse', integrationBranch], env.repo))
    expect(await git(['rev-list', '--count', `${prepared.branch}..${integrationBranch}`], env.repo)).toBe('0')
    expect(await readFile(join(prepared.path, 'src', 'irma-c.txt'), 'utf8')).toBe('c')
  }, 120_000)

  it('preserva commits próprios da subtarefa (sync não os descarta)', async () => {
    const env = await createEnv()
    await integrateSisterTask(env, 'a')
    const lineage = linkedLineage()
    const prepared = await env.preparer.prepare({
      taskId: 'tarefa-propria',
      subtaskId: 31,
      repoPath: env.repo,
      baseBranch: lineage.lineageBranch,
      lineageFallbackBase: BASE,
    })

    // A subtarefa desenvolveu commit próprio.
    const ownCommit = await commitFile(prepared.path, 'src/minha-correcao.txt', 'dev', 'subtarefa: trabalho proprio')
    const integrationBefore = await git(['rev-parse', prepared.integrationBranch], env.repo)

    // Novo commit na feat (irmã B integrada após o trabalho próprio).
    const tipB = await integrateSisterTask(env, 'b')
    const resynced = await env.preparer.prepareIntegration({
      taskId: 'tarefa-propria',
      repoPath: env.repo,
      baseBranch: lineage.lineageBranch,
      subtaskId: 31,
      lineageFallbackBase: BASE,
    })

    // Segurança histórica preservada: com commits próprios o sync não força nada.
    expect(resynced.lineage?.status).toBe('skipped')
    expect(resynced.lineage?.reason).toBe('subtask_has_commits')
    // O commit próprio continua no worktree/branch da subtarefa.
    expect(await gitOk(['merge-base', '--is-ancestor', ownCommit, prepared.branch], env.repo)).toBe(true)
    expect(await readFile(join(prepared.path, 'src', 'minha-correcao.txt'), 'utf8')).toBe('dev')
    // Nada foi movido: integração intacta, commit novo da feat ainda não incorporado.
    expect(await git(['rev-parse', prepared.integrationBranch], env.repo)).toBe(integrationBefore)
    expect(await gitOk(['merge-base', '--is-ancestor', tipB, prepared.branch], env.repo)).toBe(false)
  }, 120_000)
})

describe('GF6 — controle negativo: tarefa sem vínculo permanece na base', () => {
  it('worktree da tarefa sem funcionalidade NÃO contém commits da feat (mesmo repo)', async () => {
    const env = await createEnv()
    const tipA = await integrateSisterTask(env, 'a')
    const tipB = await integrateSisterTask(env, 'b')

    // Decisão do consumidor sem vínculo: lineage null → baseBranch original,
    // sem lineageFallbackBase nem ref feat (caminho intocado).
    expect(resolveTaskLineageBase({ funcionalidadeId: null, funcionalidadeSlug: null, baseBranch: BASE })).toBeNull()

    const prepared = await env.preparer.prepare({
      taskId: 'tarefa-livre',
      subtaskId: 41,
      repoPath: env.repo,
      baseBranch: BASE,
    })

    expect(prepared.lineageRef).toBeUndefined()
    // Criado da base, ponta a ponta: integração e subtarefa == HEAD da base promovida.
    expect(prepared.baseCommit).toBe(await git(['rev-parse', `origin/${BASE}`], env.repo))
    expect(await git(['rev-parse', prepared.integrationBranch], env.repo)).not.toBe(await git(['rev-parse', FEATURE], env.repo))
    for (const tip of [tipA, tipB]) {
      expect(await gitOk(['merge-base', '--is-ancestor', tip, prepared.branch], env.repo)).toBe(false)
      expect(await gitOk(['merge-base', '--is-ancestor', tip, prepared.integrationBranch], env.repo)).toBe(false)
      const contains = await git(['branch', '--contains', tip], prepared.path)
      expect(contains).not.toContain(prepared.branch)
    }
    // Sem herança de feat: o worktree não traz os arquivos das irmãs.
    await expect(readFile(join(prepared.path, 'src', 'irma-a.txt'), 'utf8')).rejects.toThrow()
    expect(await gitOk(['merge-base', '--is-ancestor', BASE, prepared.branch], env.repo)).toBe(true)
  }, 120_000)
})
