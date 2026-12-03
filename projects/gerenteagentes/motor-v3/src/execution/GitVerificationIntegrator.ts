import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { SubtaskExecutionContext } from './DevelopmentExecutionRepository.js'
import type { GitWorktreePreparer } from './GitWorktreePreparer.js'
import { GitOperationStateDetector } from './GitOperationStateDetector.js'
import { resolveTaskLineageBase } from '../features/lineage-base.js'
import { assertAddedMigrationsHaveJournalEntries } from '../migrations/MigrationJournalIntegrity.js'

const execFileAsync = promisify(execFile)

export interface VerificationResult { commitSha: string; integrationCommitSha: string }

/** Verifica, commita e integra sem alterar o checkout base nem publicar branches. */
export class GitVerificationIntegrator {
  constructor(private readonly worktrees: GitWorktreePreparer, private readonly operationState = new GitOperationStateDetector()) {}

  async verifyAndIntegrate(context: SubtaskExecutionContext): Promise<VerificationResult> {
    if (!context.workspacePath || !context.workspaceBranch || !context.workspaceBaseCommit) throw new Error('Subtarefa sem workspace persistido')
    // Gate diferencial adicional: uma migration introduzida pela entrega só
    // pode seguir para integração se o journal do mesmo projeto tiver a tag.
    await assertAddedMigrationsHaveJournalEntries(context.workspacePath, context.workspaceBaseCommit)
    // O gate já foi executado e comparado com o baseline antes da transição
    // para `delivered`. Reexecutá-lo aqui perderia a semântica diferencial e
    // voltaria a reprovar a tarefa por falhas preexistentes.
    const { stdout: status } = await execFileAsync('git', ['status', '--porcelain'], { cwd: context.workspacePath })
    if (status.trim()) {
      await execFileAsync('git', ['add', '-A'], { cwd: context.workspacePath })
      // O commit técnico do Motor não pode executar hooks fornecidos pelo
      // código ainda em avaliação. Hooks do projeto continuam ativos para
      // commits normais e devem ser validados explicitamente pelos gates.
      await execFileAsync('git', [
        '-c', 'core.hooksPath=/dev/null',
        'commit', '-m', `motor-v3: tarefa ${context.taskId}, subtarefa ${context.seq}`,
      ], { cwd: context.workspacePath })
    }
    const { stdout: commit } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: context.workspacePath })
    if (commit.trim() === context.workspaceBaseCommit) throw new Error('Programador concluiu sem alterações no worktree')
    // GF6: tarefa vinculada a funcionalidade → a integração efetiva parte de
    // `feat/<slug>` (herda as irmãs já integradas), com a base da tarefa como
    // fallback explícito de criação da feat. Sem vínculo, o contexto segue
    // idêntico ao histórico: prepareIntegration recebe a base e o merge do
    // preparer continua origin/<base>.
    const lineage = resolveTaskLineageBase({
      funcionalidadeId: context.funcionalidadeId,
      funcionalidadeSlug: context.funcionalidadeSlug,
      baseBranch: context.baseBranch,
    })
    const integration = await this.worktrees.prepareIntegration(lineage
      ? {
          taskId: context.taskId,
          repoPath: context.repoPath,
          repoPathHost: context.repoPathHost,
          projectLayout: context.projectLayout,
          subtaskId: context.subtaskId,
          baseBranch: lineage.lineageBranch,
          lineageFallbackBase: context.baseBranch,
        }
      : context)
    const alreadyIntegrated = await execFileAsync('git', ['merge-base', '--is-ancestor', commit.trim(), 'HEAD'], { cwd: integration.path })
      .then(() => true, () => false)
    // O cherry-pick cria um novo SHA, portanto o commit original do worktree
    // não se torna ancestral da branch de integração. Entregas com mais de um
    // commit pendente (ex.: entrega do dev + correção do monitor sobre o mesmo
    // arquivo) não podem integrar apenas o tip: o diff do tip contra um pai que
    // nunca foi aplicado gera conflito modify/delete (b3633, família b3615).
    // `git cherry` continua sendo o atalho de idempotência quando todos os
    // patches já estão na integração.
    if (!alreadyIntegrated) {
      const pending = await this.pendingCommits(integration.path, context.workspaceBaseCommit, commit.trim())
      if (pending.length) {
        await this.operationState.recover(integration.path)
        for (const sha of pending) {
          try {
            await execFileAsync('git', ['cherry-pick', sha], { cwd: integration.path })
          } catch (error) {
            const detail = `${error instanceof Error ? error.message : String(error)} ${(error as { stderr?: string }).stderr ?? ''}`
            // Patch já aplicado por outro caminho (conteúdo igual, patch-id
            // diferente) produz cherry-pick vazio: pular mantém o progresso do
            // intervalo em vez de bloquear em loop.
            if (/now empty/i.test(detail)) {
              await execFileAsync('git', ['cherry-pick', '--skip'], { cwd: integration.path }).catch(() => undefined)
              continue
            }
            await this.operationState.recover(integration.path)
            throw error
          }
        }
      }
    }
    const { stdout: integrated } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: integration.path })
    return { commitSha: commit.trim(), integrationCommitSha: integrated.trim() }
  }

  /**
   * Commits de `base..tip` ainda sem patch equivalente na integração, do mais
   * antigo ao mais novo (ordem de aplicação). Quando `git cherry` não reporta
   * nenhum pendente, a entrega já está integrada e nada é aplicado; quando os
   * comandos auxiliares falham, preserva-se o comportamento histórico de
   * aplicar somente o tip (o erro então aparece alto, nunca silencioso).
   */
  private async pendingCommits(integrationPath: string, baseCommit: string, tipCommit: string): Promise<string[]> {
    const { stdout: cherry } = await execFileAsync('git', ['cherry', 'HEAD', tipCommit], { cwd: integrationPath }).catch(() => ({ stdout: null as string | null }))
    if (cherry !== null && !cherry.split('\n').some(line => line.startsWith('+ '))) return []
    const { stdout: revList } = await execFileAsync('git', ['rev-list', '--reverse', '--no-merges', `${baseCommit}..${tipCommit}`], { cwd: integrationPath }).catch(() => ({ stdout: null as string | null }))
    const commits = (revList ?? '').split('\n').map(line => line.trim()).filter(Boolean)
    return commits.length ? commits : [tipCommit]
  }
}
