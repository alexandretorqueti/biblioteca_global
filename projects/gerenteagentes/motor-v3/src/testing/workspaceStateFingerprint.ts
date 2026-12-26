import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Limite de eco do `git diff --binary` (gate de entrega normal fica na casa dos KB). */
const DIFF_MAX_BUFFER_BYTES = 64 * 1024 * 1024

function sha1hex(input: string | Buffer): string {
  return createHash('sha1').update(input).digest('hex')
}

async function gitText(workspacePath: string, args: string[], maxBuffer = DIFF_MAX_BUFFER_BYTES): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', workspacePath, ...args], { maxBuffer })
  return stdout
}

/**
 * Identidade determinística do ESTADO VALIDADO de um worktree: o diff de
 * tracked files (`git diff HEAD --binary`) mais o manifesto ordenado dos
 * untracked não-ignorados (path + sha1 do conteúdo).
 *
 * Motivação (bloqueio 5378, task-p2-1357/subtarefa 2383, 2026-12-25): no
 * caminho DEV a entrega vive no working tree até a integração — `commitSha`
 * é constante por execução (`baseCommitSha`), então toda revalidação pós-
 * rework gerava a mesma chave lógica de gate e o segundo `rework` recebia o
 * resultado já concluído (falho) do anterior, sem rodar de novo. Este hash
 * entra na chave e distingue worktrees modificados entre tentativas.
 *
 * Garantias:
 * - worktree imutável → mesmo hash (determinístico);
 * - estado limpo (sem diff, sem untracked) → hash constante;
 * - untracked ordenado por path → independe da ordem de saída do `ls-files`;
 * - qualquer falha de git/leitura → `undefined` (nunca lança; o chamador
 *   cai no comportamento legado de chave).
 */
export async function computeWorkspaceStateFingerprint(workspacePath: string): Promise<string | undefined> {
  if (!workspacePath) return undefined
  try {
    const diff = await gitText(workspacePath, ['diff', 'HEAD', '--binary'])
    const othersRaw = await gitText(workspacePath, ['ls-files', '--others', '--exclude-standard', '-z'], 16 * 1024 * 1024)
    const untracked = othersRaw.split('\0').filter(entry => entry.length > 0).sort()
    const manifest: string[] = []
    for (const entry of untracked) {
      const content = await readFile(join(workspacePath, entry))
      manifest.push(`${entry}\u0000${sha1hex(content)}`)
    }
    return sha1hex(`diff\u0000${diff}\u0000untracked\u0000${manifest.join('\n')}`)
  } catch {
    return undefined
  }
}
