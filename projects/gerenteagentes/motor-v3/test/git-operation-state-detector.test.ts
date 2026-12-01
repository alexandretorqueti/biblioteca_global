import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { GitOperationBlockedError, GitOperationStateDetector } from '../src/execution/GitOperationStateDetector.js'

const execFileAsync = promisify(execFile)

async function repository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'motor-v3-git-state-'))
  await execFileAsync('git', ['init', '-b', 'main', root])
  await execFileAsync('git', ['config', 'user.email', 'motor@example.test'], { cwd: root })
  await execFileAsync('git', ['config', 'user.name', 'Motor Test'], { cwd: root })
  await writeFile(join(root, 'file.txt'), 'base\n')
  await execFileAsync('git', ['add', 'file.txt'], { cwd: root })
  await execFileAsync('git', ['commit', '-m', 'base'], { cwd: root })
  return root
}

describe('GitOperationStateDetector', () => {
  it.each([
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['MERGE_HEAD', 'merge'],
    ['REBASE_HEAD', 'rebase'],
  ] as const)('detecta %s pelo marcador do .git', async (marker, operation) => {
    const repo = await repository()
    await writeFile(join(repo, '.git', marker), 'pending\n')
    const state = await new GitOperationStateDetector().detect(repo)
    expect(state).toMatchObject({ marker, operation, markerPath: join(repo, '.git', marker) })
  })

  it('mantém abort e continue idempotentes sem operação pendente', async () => {
    const detector = new GitOperationStateDetector()
    const repo = await repository()
    await expect(detector.abort(repo)).resolves.toBe(false)
    await expect(detector.abort(repo)).resolves.toBe(false)
    await expect(detector.continue(repo)).resolves.toBe(false)
    await expect(detector.continue(repo)).resolves.toBe(false)
  })

  it('expõe arquivos conflitantes no bloqueio acionável', async () => {
    const repo = await repository()
    await writeFile(join(repo, '.git', 'CHERRY_PICK_HEAD'), 'pending\n')
    await writeFile(join(repo, 'conflict.txt'), 'conflict\n')
    const detector = new GitOperationStateDetector()
    await expect(detector.recover(repo)).rejects.toBeInstanceOf(GitOperationBlockedError)
  })

  // Regressão b3614 (task-p16-1159): cherry-pick com conflito modify/delete
  // (arquivo ausente em "ours") crashava `git checkout --ours -- .` antes de
  // o detector classificar o estado. Agora resolve por arquivo individual
  // (checkout --ours ou git rm) e avança para o próximo commit (skip).
  it('tolera conflito modify/delete em cherry-pick (arquivo ausente em ours → git rm → skip)', async () => {
    const repo = await repository()
    // main: cria, modifica, remove o arquivo (base "ours" sem o arquivo)
    await writeFile(join(repo, 'feature.ts'), 'v1\n')
    await execFileAsync('git', ['add', 'feature.ts'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'add feature'], { cwd: repo })
    await writeFile(join(repo, 'feature.ts'), 'v2\n')
    await execFileAsync('git', ['add', 'feature.ts'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'modify feature'], { cwd: repo })
    await execFileAsync('git', ['rm', 'feature.ts'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'remove feature'], { cwd: repo })

    // theirs: a partir do commit 'add feature' (v1), recria com conteúdo diferente
    const addCommit = (await execFileAsync('git', ['rev-list', '--all', '--', 'feature.ts'], { cwd: repo }))
      .stdout.trim().split('\n').pop()! // commit mais antigo que tocou feature.ts
    await execFileAsync('git', ['checkout', '-b', 'theirs', addCommit], { cwd: repo })
    await writeFile(join(repo, 'feature.ts'), 'v3\n')
    await execFileAsync('git', ['add', 'feature.ts'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 're-add feature v3'], { cwd: repo })
    const theirsTip = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim()

    // Volta para main e inicia cherry-pick de theirs → conflito modify/delete
    await execFileAsync('git', ['checkout', 'main'], { cwd: repo })
    const cherryResult = await execFileAsync('git', ['cherry-pick', theirsTip], { cwd: repo })
      .then(() => null)
      .catch((err: Error) => err)
    // Se não houver conflito (git resolveu), o teste não é aplicável
    if (!cherryResult) {
      // Cherry-pick aplicou sem conflito — abortar e pular
      await execFileAsync('git', ['cherry-pick', '--abort'], { cwd: repo }).catch(() => {})
      return
    }

    const detector = new GitOperationStateDetector()
    const result = await detector.recover(repo)
    expect(result).toBe('skipped')
    // Após skip, não há operação pendente
    await expect(detector.detect(repo)).resolves.toBeNull()
  })
})
