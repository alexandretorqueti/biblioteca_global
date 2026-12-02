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
    // não se torna ancestral da branch de integração. `git cherry` identifica
    // o patch equivalente e evita repetir um cherry-pick idempotente.
    const patchAlreadyIntegrated = !alreadyIntegrated && await execFileAsync('git', ['cherry', 'HEAD', commit.trim()], { cwd: integration.path })
      .then(({ stdout }) => stdout.split('\n').some(line => line.startsWith('- ')), () => false)
    if (!alreadyIntegrated && !patchAlreadyIntegrated) {
      await this.operationState.recover(integration.path)
      try {
        await execFileAsync('git', ['cherry-pick', commit.trim()], { cwd: integration.path })
      } catch (error) {
        await this.operationState.recover(integration.path)
        throw error
      }
    }
    const { stdout: integrated } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: integration.path })
    return { commitSha: commit.trim(), integrationCommitSha: integrated.trim() }
  }
}
