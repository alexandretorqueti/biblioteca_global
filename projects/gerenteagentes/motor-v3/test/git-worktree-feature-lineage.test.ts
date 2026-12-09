// @vitest-environment node
/**
 * GF6 — a branch de integração da tarefa herda da `feat/<slug>` da funcionalidade.
 *
 * Cobre a subtarefa de execução (GitWorktreePreparer + linhagem feat):
 * - integração criada a partir da feat com commits exclusivos das irmãs;
 * - feat ausente criada idempotentemente da base da entidade (nunca resetada);
 * - sem origin (ou sem origin/feat) o sync degrada para o ref local sem exceção
 *   e sem bloquear preflight;
 * - com origin/feat a fonte do merge é origin/feat e o conflito mantém a
 *   semântica histórica (IntegrationBaseSyncConflictError);
 * - tarefa sem vínculo segue o fluxo histórico.
 *
 * Doc canônica: docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §3/§9 GF6.
 */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { GitWorktreePreparer, IntegrationBaseSyncConflictError } from '../src/execution/GitWorktreePreparer.js'

const execFileAsync = promisify(execFile)
const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

interface LineageEnv {
  root: string
  origin: string | null
  repo: string
  worktrees: string
  preparer: GitWorktreePreparer
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout
}

async function gitOk(args: string[], cwd: string): Promise<boolean> {
  return execFileAsync('git', args, { cwd }).then(() => true, () => false)
}

/**
 * Ambiente com ou sem remote. `withOrigin=true` espelha produção (origin com a
 * base promovida); `withOrigin=false` espelha estações/CI sem rede — a linhagem
 * precisa degradar para o ref local sem exceção.
 */
async function createEnv(options: { withOrigin: boolean }): Promise<LineageEnv> {
  const root = await mkdtemp(join(tmpdir(), 'motor-v3-gf6-'))
  temporaryPaths.push(root)
  const repo = join(root, 'repo')
  const worktrees = join(root, 'worktrees')
  let origin: string | null = null
  if (options.withOrigin) {
    origin = join(root, 'origin.git')
    await execFileAsync('git', ['init', '--bare', '-b', 'base-desenvolvimento', origin])
    await execFileAsync('git', ['clone', origin, repo])
  } else {
    await execFileAsync('git', ['init', '-b', 'base-desenvolvimento', repo])
  }
  await execFileAsync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo })
  await execFileAsync('git', ['config', 'user.name', 'Motor v3 test'], { cwd: repo })
  await writeFile(join(repo, 'shared.txt'), 'v1\n')
  await execFileAsync('git', ['add', 'shared.txt'], { cwd: repo })
  await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repo })
  if (origin) await execFileAsync('git', ['push', '-u', 'origin', 'base-desenvolvimento'], { cwd: repo })
  return { root, origin, repo, worktrees, preparer: new GitWorktreePreparer(worktrees) }
}

/** Cria `feat/<slug>` a partir da base e retorna um worktree para commitar nela. */
async function createFeatureBranch(env: LineageEnv, slug: string): Promise<string> {
  const branch = `feat/${slug}`
  await gitOk(['branch', branch, 'base-desenvolvimento'], env.repo)
  const wt = join(env.root, `wt-${slug}`)
  await git(['worktree', 'add', '--quiet', wt, branch], env.repo)
  await execFileAsync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: wt })
  await execFileAsync('git', ['config', 'user.name', 'Motor v3 test'], { cwd: wt })
  return wt
}

async function commitFile(worktreePath: string, file: string, content: string, message: string): Promise<string> {
  const target = join(worktreePath, file)
  await mkdir(join(target, '..'), { recursive: true })
  await writeFile(target, content)
  await git(['add', file], worktreePath)
  await git(['commit', '-m', message], worktreePath)
  return (await git(['rev-parse', 'HEAD'], worktreePath)).trim()
}

async function sha(repo: string, ref: string): Promise<string> {
  return (await git(['rev-parse', '--verify', `${ref}^{commit}`], repo)).trim()
}

const linked = (taskId: string, subtaskId: number, slug = 'revisao') => ({
  taskId,
  repoPath: '', // preenchido pelo chamador
  baseBranch: `feat/${slug}`,
  lineageFallbackBase: 'base-desenvolvimento',
  subtaskId,
})

describe('GitWorktreePreparer — linhagem feat da funcionalidade (GF6)', () => {
  it('cria a integração a partir da feat e o worktree da subtarefa enxerga os commits das irmãs', async () => {
    const env = await createEnv({ withOrigin: true })
    const featWt = await createFeatureBranch(env, 'revisao')
    await commitFile(featWt, 'irma-1.txt', 'trabalho da tarefa irmã\n', 'feat: irmã 1')
    await git(['push', '--quiet', 'origin', 'feat/revisao'], env.repo)

    // Primeira preparação: a integração ainda não existe → a criação parte da
    // feat e o sync NÃO é mais pulado (correção task-p2-1245: integração
    // criada antes do sync → up_to_date, nunca skipped/integration_unavailable).
    const integration = await env.preparer.prepareIntegration({ ...linked('task-gf6-1', 11), repoPath: env.repo })
    expect(integration.integrationBranch).toBe('motor-v3-work/integration-task-gf6-1')
    expect(integration.lineageRef).toBe('feat/revisao')
    expect(integration.lineage?.status).toBe('up_to_date')
    expect(integration.lineage?.reason).toBeUndefined()
    expect(integration.lineage?.baseRef).toBe('origin/feat/revisao')

    const subtask = await env.preparer.prepare({
      taskId: 'task-gf6-1', subtaskId: 11, repoPath: env.repo,
      baseBranch: 'feat/revisao', lineageFallbackBase: 'base-desenvolvimento',
    })
    expect(subtask.lineageRef).toBe('feat/revisao')
    // Aceite: o worktree da subtarefa contém commit exclusivo da feat.
    await expect(git(['show', 'HEAD:irma-1.txt'], subtask.path)).resolves.toContain('trabalho da tarefa irmã')
    // A integração também herda a feat (feat ⊆ integração).
    expect(await gitOk(['merge-base', '--is-ancestor', 'feat/revisao', integration.integrationBranch], env.repo)).toBe(true)
  })

  it('feat inexistente é criada idempotentemente da base da entidade; re-execução não duplica nem reseta', async () => {
    const env = await createEnv({ withOrigin: true })
    await expect(gitOk(['show-ref', '--verify', '--quiet', 'refs/heads/feat/nova'], env.repo)).resolves.toBe(false)

    const subtask = await env.preparer.prepare({
      taskId: 'task-gf6-2', subtaskId: 21, repoPath: env.repo,
      baseBranch: 'feat/nova', lineageFallbackBase: 'base-desenvolvimento',
    })
    expect(subtask.lineageRef).toBe('feat/nova')
    const featSha = await sha(env.repo, 'feat/nova')
    const baseSha = await sha(env.repo, 'base-desenvolvimento')
    expect(featSha).toBe(baseSha)

    // A base avança (outra tarefa promoveu); a re-execução não pode resetar a feat
    // nem duplicar a branch de integração.
    await git(['checkout', '--quiet', 'base-desenvolvimento'], env.repo)
    await commitFile(env.repo, 'promovido.txt', 'outra tarefa\n', 'base: promoção de outra tarefa')
    await git(['push', '--quiet', 'origin', 'base-desenvolvimento'], env.repo)

    await env.preparer.prepareIntegration({ ...linked('task-gf6-2', 21), repoPath: env.repo })
    const again = await env.preparer.prepare({
      taskId: 'task-gf6-2', subtaskId: 21, repoPath: env.repo,
      baseBranch: 'feat/nova', lineageFallbackBase: 'base-desenvolvimento',
    })
    expect(again.integrationBranch).toBe('motor-v3-work/integration-task-gf6-2')
    expect(await sha(env.repo, 'feat/nova')).toBe(featSha)
    const refs = (await git(['for-each-ref', 'refs/heads/motor-v3-work/integration-task-gf6-2'], env.repo)).trim().split('\n').filter(Boolean)
    expect(refs).toHaveLength(1)
  })

  it('sem origin o sync degrada para o ref local da feat: sem exceção, sem bloqueio de preflight, com o trabalho das irmãs', async () => {
    const env = await createEnv({ withOrigin: false })
    const featWt = await createFeatureBranch(env, 'local')
    await commitFile(featWt, 'irma-a.txt', 'irmã A local\n', 'feat: irmã A')

    // Cria a integração a partir da feat local (fetch é best-effort). Sem
    // origin o sync não é mais pulado: integração existe antes do sync →
    // up_to_date na feat local (correção task-p2-1245).
    const first = await env.preparer.prepareIntegration({ ...linked('task-gf6-3', 31, 'local'), repoPath: env.repo })
    expect(first.lineage).toMatchObject({ status: 'up_to_date', baseRef: 'feat/local' })
    expect(first.lineage?.reason).toBeUndefined()
    expect(first.lineageRef).toBe('feat/local')

    // Irmã integra trabalho na feat local após a criação da integração.
    await commitFile(featWt, 'irma-b.txt', 'irmã B local\n', 'feat: irmã B')
    const second = await env.preparer.prepareIntegration({ ...linked('task-gf6-3', 31, 'local'), repoPath: env.repo })
    expect(second.lineage?.status).toBe('merged')
    expect(second.lineage?.baseRef).toBe('feat/local')
    expect(second.lineage?.reason).toBeUndefined()
    const integrationWt = join(env.worktrees, 'task-gf6-3', 'integration')
    await expect(git(['show', 'HEAD:irma-b.txt'], integrationWt)).resolves.toContain('irmã B local')
  })

  it('conflito com a feat APENAS local não lança IntegrationBaseSyncConflictError (skipped lineage_local_conflict)', async () => {
    const env = await createEnv({ withOrigin: false })
    const featWt = await createFeatureBranch(env, 'local')

    // Integração criada antes do sync (correção task-p2-1245): primeiro boot
    // não é mais pulado — nasce up_to_date na feat local.
    const first = await env.preparer.prepareIntegration({ ...linked('task-gf6-4', 41, 'local'), repoPath: env.repo })
    expect(first.lineage?.status).toBe('up_to_date')

    // Divergência real: feat e integração alteram a mesma linha do mesmo arquivo.
    await commitFile(featWt, 'shared.txt', 'FROM FEAT\n', 'feat: conflito planejado')
    const integrationWt = join(env.worktrees, 'task-gf6-4', 'integration')
    await commitFile(integrationWt, 'shared.txt', 'FROM INTEGRATION\n', 'integration: conflito planejado')

    const second = await env.preparer.prepareIntegration({ ...linked('task-gf6-4', 41, 'local'), repoPath: env.repo })
    expect(second.lineage?.status).toBe('skipped')
    expect(second.lineage?.reason).toBe('lineage_local_conflict')
    expect(second.lineage?.baseRef).toBe('feat/local')
  })

  it('com origin/feat disponível a fonte do merge é origin/feat (sem vínculo de tarefa com origin não muda nada)', async () => {
    const env = await createEnv({ withOrigin: true })
    const featWt = await createFeatureBranch(env, 'revisao')
    await commitFile(featWt, 'irma-1.txt', 'irmã 1 remota\n', 'feat: irmã 1')
    await git(['push', '--quiet', 'origin', 'feat/revisao'], env.repo)

    await env.preparer.prepareIntegration({ ...linked('task-gf6-5', 51), repoPath: env.repo })
    // Irmã publica direto na origin/feat (outro clone, como outra tarefa faria).
    const other = join(env.root, 'other-clone')
    await git(['clone', '--quiet', env.origin!, other], env.root)
    await execFileAsync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: other })
    await execFileAsync('git', ['config', 'user.name', 'Other task'], { cwd: other })
    await git(['checkout', '--quiet', '-b', 'feat/revisao', 'origin/feat/revisao'], other)
    await commitFile(other, 'irma-2.txt', 'irmã 2 via origin\n', 'feat: irmã 2')
    await git(['push', '--quiet', 'origin', 'feat/revisao'], other)

    const second = await env.preparer.prepareIntegration({ ...linked('task-gf6-5', 51), repoPath: env.repo })
    expect(second.lineage?.status).toBe('merged')
    expect(second.lineage?.baseRef).toBe('origin/feat/revisao')
    const integrationWt = join(env.worktrees, 'task-gf6-5', 'integration')
    await expect(git(['show', 'HEAD:irma-2.txt'], integrationWt)).resolves.toContain('irmã 2 via origin')
  })

  it('conflito vindo de origin/feat mantém a semântica histórica: IntegrationBaseSyncConflictError', async () => {
    const env = await createEnv({ withOrigin: true })
    const featWt = await createFeatureBranch(env, 'revisao')
    await git(['push', '--quiet', 'origin', 'feat/revisao'], env.repo)

    await env.preparer.prepareIntegration({ ...linked('task-gf6-6', 61), repoPath: env.repo })
    await commitFile(featWt, 'shared.txt', 'FROM ORIGIN FEAT\n', 'feat: conflito remoto')
    await git(['push', '--quiet', 'origin', 'feat/revisao'], env.repo)
    const integrationWt = join(env.worktrees, 'task-gf6-6', 'integration')
    await commitFile(integrationWt, 'shared.txt', 'FROM INTEGRATION\n', 'integration: conflito local')

    await expect(env.preparer.prepareIntegration({ ...linked('task-gf6-6', 61), repoPath: env.repo }))
      .rejects.toBeInstanceOf(IntegrationBaseSyncConflictError)
  })

  it('tarefa sem vínculo: nenhum comando de linhagem feat, lineageRef ausente e sequência da base preservada', async () => {
    const env = await createEnv({ withOrigin: true })
    await createFeatureBranch(env, 'revisao') // feat existe mas NÃO é usada sem vínculo

    const integration = await env.preparer.prepareIntegration({
      taskId: 'task-gf6-7', repoPath: env.repo, baseBranch: 'base-desenvolvimento', subtaskId: 71,
    })
    expect(integration.lineageRef).toBeUndefined()
    expect(integration.lineage?.baseRef).toBe('origin/base-desenvolvimento')
    expect(integration.integrationBranch).toBe('motor-v3-work/integration-task-gf6-7')

    const subtask = await env.preparer.prepare({
      taskId: 'task-gf6-7', subtaskId: 71, repoPath: env.repo, baseBranch: 'base-desenvolvimento',
    })
    expect(subtask.lineageRef).toBeUndefined()
    // A feat não foi movida nem tocada pela preparação sem vínculo.
    expect(await sha(env.repo, 'feat/revisao')).toBe(await sha(env.repo, 'base-desenvolvimento'))
  })

  it('slug inválido na ref feat falha antes de qualquer efeito no repositório', async () => {
    const env = await createEnv({ withOrigin: true })
    await expect(env.preparer.prepareIntegration({
      taskId: 'task-gf6-8', repoPath: env.repo, baseBranch: 'feat/../escape', lineageFallbackBase: 'base-desenvolvimento', subtaskId: 81,
    })).rejects.toThrow(/slug_invalido/)
    expect(await gitOk(['show-ref', '--verify', '--quiet', 'refs/heads/feat/escape'], env.repo)).toBe(false)
  })
})
