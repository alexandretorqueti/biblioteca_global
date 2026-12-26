// @vitest-environment node
import { describe, expect, it, beforeAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeWorkspaceStateFingerprint } from '../src/testing/workspaceStateFingerprint.js'

/**
 * Regresso (g) do bloqueio 5378: o helper de fingerprint do estado do worktree
 * deve ser determinístico, sensível a diff e a untracked (conteúdo e nome),
 * independente da ordem do ls-files e nunca lançar — falha de git vira
 * undefined (o chamador cai na chave legada).
 */

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=gate-test', '-c', 'user.email=gate@test.local', ...args],
    { encoding: 'utf8' }).toString()
}

async function freshRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wsfp-'))
  git(dir, 'init', '-q', '-b', 'main')
  await writeFile(join(dir, 'base.txt'), 'conteúdo base\n')
  await writeFile(join(dir, 'tracked.txt'), 'linha 1\nlinha 2\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'baseline')
  return dir
}

describe('computeWorkspaceStateFingerprint (bloqueio 5378)', () => {
  let repo: string
  beforeAll(async () => { repo = await freshRepo() })

  it('(g1) worktree imutável → mesmo hash; estado limpo → hash constante', async () => {
    const h1 = await computeWorkspaceStateFingerprint(repo)
    const h2 = await computeWorkspaceStateFingerprint(repo)
    expect(h1).toMatch(/^[0-9a-f]{40}$/)
    expect(h2).toBe(h1)

    // Outro repositório limpo (diff vazio, nenhum untracked) → mesmo hash constante.
    const other = await freshRepo()
    expect(await computeWorkspaceStateFingerprint(other)).toBe(h1)
    await rm(other, { recursive: true, force: true })
  })

  it('(g2) muda quando `git diff HEAD --binary` muda (e distingue edições diferentes)', async () => {
    const clean = await computeWorkspaceStateFingerprint(repo)
    await writeFile(join(repo, 'tracked.txt'), 'linha 1 editada\nlinha 2\n')
    const edited = await computeWorkspaceStateFingerprint(repo)
    expect(edited).not.toBe(clean)

    await writeFile(join(repo, 'tracked.txt'), 'linha 1\nlinha 2\nlinha 3 nova\n')
    const edited2 = await computeWorkspaceStateFingerprint(repo)
    expect(edited2).not.toBe(clean)
    expect(edited2).not.toBe(edited)

    // Desfez o diff → volta ao hash do estado limpo.
    git(repo, 'checkout', '--', 'tracked.txt')
    expect(await computeWorkspaceStateFingerprint(repo)).toBe(clean)
  })

  it('(g3) muda quando conteúdo ou nome de untracked muda', async () => {
    const base = await computeWorkspaceStateFingerprint(repo)
    await writeFile(join(repo, 'novo.py'), 'print("a")\n')
    const withUntracked = await computeWorkspaceStateFingerprint(repo)
    expect(withUntracked).not.toBe(base)

    await writeFile(join(repo, 'novo.py'), 'print("b")\n')
    const withContent = await computeWorkspaceStateFingerprint(repo)
    expect(withContent).not.toBe(withUntracked)

    await rm(join(repo, 'novo.py'))
    await writeFile(join(repo, 'outro.py'), 'print("b")\n')
    const withRename = await computeWorkspaceStateFingerprint(repo)
    expect(withRename).not.toBe(withContent)

    await rm(join(repo, 'outro.py'))
    expect(await computeWorkspaceStateFingerprint(repo)).toBe(base)
  })

  it('(g4) ordenação de untracked é determinística independentemente da ordem de criação', async () => {
    await writeFile(join(repo, 'zz.txt'), 'z\n')
    await writeFile(join(repo, 'aa.txt'), 'a\n')
    const hAb = await computeWorkspaceStateFingerprint(repo)

    // Recria os mesmos arquivos (mesmo nome/conteúdo) em ordem inversa.
    await rm(join(repo, 'zz.txt'))
    await rm(join(repo, 'aa.txt'))
    await writeFile(join(repo, 'aa.txt'), 'a\n')
    await writeFile(join(repo, 'zz.txt'), 'z\n')
    const hBa = await computeWorkspaceStateFingerprint(repo)
    expect(hBa).toBe(hAb)

    // Subdiretórios: manifesto ordenado por path, independe da ordem de criação.
    await mkdir(join(repo, 'sub'), { recursive: true })
    await writeFile(join(repo, 'sub/m.txt'), 'm\n')
    const withSub = await computeWorkspaceStateFingerprint(repo)
    expect(withSub).not.toBe(hAb)
    await rm(join(repo, 'aa.txt'))
    await writeFile(join(repo, 'aa.txt'), 'a\n')
    expect(await computeWorkspaceStateFingerprint(repo)).toBe(withSub)

    await rm(join(repo, 'zz.txt'), { recursive: true, force: true })
    await rm(join(repo, 'sub'), { recursive: true, force: true })
  })

  it('(g5) git falha (diretório sem repositório) → undefined, sem throw', async () => {
    const notRepo = await mkdtemp(join(tmpdir(), 'wsfp-nogit-'))
    await expect(computeWorkspaceStateFingerprint(notRepo)).resolves.toBeUndefined()
    await expect(computeWorkspaceStateFingerprint('')).resolves.toBeUndefined()
    await rm(notRepo, { recursive: true, force: true })
  })
})
