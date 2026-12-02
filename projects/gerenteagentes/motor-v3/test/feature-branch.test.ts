/**
 * GF4 — aceíte de `ensureFeatureBranch` com repositório git temporário real.
 *
 * Cobre: criação 1x apontando para o HEAD da base; re-execução sem alteração
 * alguma (show-ref idêntico, created=false, sha inalterado); rejeição de slug
 * inválido sem tocar no repo; branch existente fora do HEAD da base não é movida.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { ensureFeatureBranch } from '../src/features/feature-branch.js'

const execFileAsync = promisify(execFile)
const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

/** Repo temporário com commits na base; retorna { repo, shas } na ordem dos commits. */
async function createTempRepo(commitCount = 1): Promise<{ repo: string; shas: string[] }> {
  const root = await mkdtemp(join(tmpdir(), 'motor-v3-feature-branch-'))
  temporaryPaths.push(root)
  const repo = join(root, 'repo')
  await git(['init', '-b', 'main', repo], root)
  await git(['config', 'user.email', 'test@example.invalid'], repo)
  await git(['config', 'user.name', 'Motor v3 test'], repo)
  const shas: string[] = []
  for (let i = 1; i <= commitCount; i++) {
    await writeFile(join(repo, `arquivo-${i}.txt`), `conteúdo ${i}\n`)
    await git(['add', '.'], repo)
    await git(['commit', '-m', `commit ${i}`], repo)
    shas.push(await git(['rev-parse', 'HEAD'], repo))
  }
  return { repo, shas }
}

describe('ensureFeatureBranch (GF4)', () => {
  it('cria feat/<slug> apontando exatamente para o HEAD da base na primeira chamada', async () => {
    const { repo } = await createTempRepo(2)
    const baseHead = await git(['rev-parse', 'main'], repo)

    const result = await ensureFeatureBranch({ repoPath: repo, baseBranch: 'main', slug: 'login-sso' })

    expect(result.branch).toBe('feat/login-sso')
    expect(result.created).toBe(true)
    expect(result.sha).toBe(baseHead)
    expect(await git(['rev-parse', 'feat/login-sso'], repo)).toBe(baseHead)
    // Não move o checkout da base: HEAD continua em main no mesmo commit.
    expect(await git(['rev-parse', '--abbrev-ref', 'HEAD'], repo)).toBe('main')
    expect(await git(['rev-parse', 'main'], repo)).toBe(baseHead)
  })

  it('re-execução não altera nada: created=false, mesmo sha e refs idênticos', async () => {
    const { repo } = await createTempRepo(2)
    const primeira = await ensureFeatureBranch({ repoPath: repo, baseBranch: 'main', slug: 'login-sso' })
    const showRefAntes = await git(['show-ref'], repo)
    const baseAntes = await git(['rev-parse', 'main'], repo)
    const countAntes = await git(['rev-list', '--all', '--count'], repo)

    const segunda = await ensureFeatureBranch({ repoPath: repo, baseBranch: 'main', slug: 'login-sso' })

    expect(segunda.created).toBe(false)
    expect(segunda.branch).toBe(primeira.branch)
    expect(segunda.sha).toBe(primeira.sha)
    expect(await git(['show-ref'], repo)).toBe(showRefAntes)
    expect(await git(['rev-parse', 'main'], repo)).toBe(baseAntes)
    expect(await git(['rev-list', '--all', '--count'], repo)).toBe(countAntes)
  })

  it('rejeita slug inválido sem tocar no repositório', async () => {
    const { repo } = await createTempRepo(1)
    const showRefAntes = await git(['show-ref'], repo)
    const invalidos = ['', '   ', 'com espaço', 'a..b', 'bad~name', 'bad:name', 'bad?*', '/lead', 'trail/', 'a//b', 'oculta.lock', '.inicio']

    for (const slug of invalidos) {
      await expect(ensureFeatureBranch({ repoPath: repo, baseBranch: 'main', slug })).rejects.toThrow(/slug_invalido/)
    }

    expect(await git(['show-ref'], repo)).toBe(showRefAntes)
    expect(await git(['branch', '--list', 'feat/*'], repo)).toBe('')
  })

  it('branch existente fora do HEAD da base não é recriada nem movida', async () => {
    const { repo, shas } = await createTempRepo(2)
    // feat/stale criada manualmente no commit antigo, divergindo do HEAD da base.
    await git(['branch', 'feat/stale', shas[0]], repo)
    const baseHead = await git(['rev-parse', 'main'], repo)
    expect(baseHead).not.toBe(shas[0])

    const result = await ensureFeatureBranch({ repoPath: repo, baseBranch: 'main', slug: 'stale' })

    expect(result.created).toBe(false)
    expect(result.sha).toBe(shas[0])
    expect(await git(['rev-parse', 'feat/stale'], repo)).toBe(shas[0])
    expect(await git(['rev-parse', 'main'], repo)).toBe(baseHead)
  })

  it('base inexistente gera erro sem criar a branch', async () => {
    const { repo } = await createTempRepo(1)

    await expect(ensureFeatureBranch({ repoPath: repo, baseBranch: 'nao-existe', slug: 'x' }))
      .rejects.toThrow(/base_branch_inexistente/)
    expect(await git(['branch', '--list', 'feat/x'], repo)).toBe('')
  })

  it('repo inacessível gera repo_inacessivel antes de qualquer git de branch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'motor-v3-fb-missing-'))
    temporaryPaths.push(root)

    await expect(ensureFeatureBranch({ repoPath: join(root, 'sem-repo'), baseBranch: 'main', slug: 'x' }))
      .rejects.toThrow(/repo_inacessivel/)
  })
})
