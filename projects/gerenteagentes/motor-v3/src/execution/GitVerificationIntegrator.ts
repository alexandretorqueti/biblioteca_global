import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import type { SubtaskExecutionContext } from './DevelopmentExecutionRepository.js'
import { createQueueMessage, type QueueMessage } from '../queue/QueueMessage.js'
import { insertOutboxMessage } from '../queue/outboxInsert.js'
import type { Pool } from 'mysql2/promise'
import { IntegrationBaseSyncConflictError, type GitWorktreePreparer } from './GitWorktreePreparer.js'
import { GitOperationStateDetector } from './GitOperationStateDetector.js'
import { resolveTaskLineageBase } from '../features/lineage-base.js'
import { assertAddedMigrationsHaveJournalEntries } from '../migrations/MigrationJournalIntegrity.js'

const execFileAsync = promisify(execFile)

export interface VerificationResult { commitSha: string; integrationCommitSha: string }

/**
 * Bloqueio 5343 (tarefa catalogo-config-flags-revisao-1): quando o replay de
 * verificação falha por conflito de cherry-pick e a branch de integração está
 * SUCIA com conteúdo que não pertence à entrega atual (resíduo de tentativa
 * interrompida), recriá-la de origin/<base> e repetir o replay UMA vez.
 * Sem isso o motor queima as tentativas da fila em loop determinístico e a
 * subtarefa bloqueia mesmo com a entrega íntegra no worktree do dev.
 */
const INTEGRATION_RESET_RETRY_EVENT = 'integration_reset_retry'

/** Verifica, commita e integra sem alterar o checkout base nem publicar branches. */
export class GitVerificationIntegrator {
  constructor(
    private readonly worktrees: GitWorktreePreparer,
    private readonly operationState = new GitOperationStateDetector(),
    /** Pool para auditar o reset emergencial via evento best-effort (opcional). */
    private readonly pool?: Pool,
  ) {}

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
    // B3692 / task-p2-1245 (subtarefa 2): antes de qualquer avaliação de replay,
    // a integração precisa conter a base promovida. Quando a semente ficou atrás
    // de origin/<base> (re-preparo sobre ref obsoleto, ou base promovida depois
    // do boot), o replay linear reescreve linhagem já promovida contra a
    // integração velha — conflito artificial em migrations/meta/_journal.json
    // (família 3678/3680/3689-3692). O pré-merge traz origin/<base> para a
    // integração; conflito não é engolido nem re-tentado às cegas: o merge é
    // abortado e vira {@link IntegrationBaseSyncConflictError} (bloqueio
    // acionável para o monitor). Ref ausente ou já contida = no-op exato
    // (comportamento histórico preservado).
    await this.syncIntegrationWithPromotedBase(integration.path, integration.branch, context)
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
      // Bloqueio 3677 (subtarefa 1965, syncfix base→feat): quando a ponta
      // entregue é um MERGE com a base registrada como ancestral, o replay por
      // cherry-pick é estruturalmente errado — `rev-list --no-merges` descarta
      // justamente o commit que carrega a resolução dos conflitos (a árvore
      // mesclada só existe no merge) e a reaplicação linear dos patches
      // laterais recria o conflito que a entrega resolveu (simulado com os
      // commits reais de 1965: 2554707b → CONFLICT em
      // SubtaskExecutionConsumer.ts). O caminho honesto é absorver o merge na
      // integração (fast-forward quando possível), preservando a resolução e a
      // linhagem dos dois lados. Fora desse predicado, o replay histórico
      // segue intacto — erro alto, nunca silencioso.
      const [isMergeTip, baseIsAncestorOfTip] = await Promise.all([
        execFileAsync('git', ['rev-parse', '-q', '--verify', `${commit.trim()}^2`], { cwd: integration.path })
          .then(() => true, () => false),
        execFileAsync('git', ['merge-base', '--is-ancestor', context.workspaceBaseCommit, commit.trim()], { cwd: integration.path })
          .then(() => true, () => false),
      ])
      if (isMergeTip && baseIsAncestorOfTip) {
        await this.operationState.recover(integration.path)
        try {
          await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'merge', '--no-edit', commit.trim()], { cwd: integration.path })
        } catch (error) {
          await this.operationState.recover(integration.path)
          throw new Error(`Integração não absorveu o merge entregue (${commit.trim().slice(0, 12)}): ${(error instanceof Error ? error.message : String(error)).slice(0, 2_000)}`)
        }
        const { stdout: mergedHead } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: integration.path })
        return { commitSha: commit.trim(), integrationCommitSha: mergedHead.trim() }
      }
      // A faixa de integração parte da base registrada; se o registro estiver
      // corrompido (reuso de worktree gravou um commit da própria entrega como
      // base — b3649), a faixa efetiva é o fork point real entre o tip da
      // entrega e a integração, nunca o tip sozinho.
      const rangeStart = await this.resolveRangeStart(integration.path, context.workspaceBaseCommit, commit.trim())
      const promotedBase = await this.resolvePromotedBaseRef(integration.path, context.baseBranch)
      const pending = await this.pendingCommits(integration.path, rangeStart, commit.trim(), promotedBase)
      if (pending.length) {
        try {
          await this.applyPendingReplay(integration.path, pending)
        } catch (error) {
          // Bloqueio 5343: conflito determinístico com integração suja/residual.
          // Uma única tentativa de recuperação: reset da integração para a base
          // promovida + replay. Falha do reset ou novo conflito no replay seguem
          // para o fluxo histórico (erro alto → fila conta tentativas).
          const recovered = await this.tryResetIntegrationAndRetryReplay(context, integration.path, rangeStart, commit.trim())
          if (!recovered) throw error
        }
      }
    }
    const { stdout: integrated } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: integration.path })
    return { commitSha: commit.trim(), integrationCommitSha: integrated.trim() }
  }

  /** Aplica os patches pendentes em ordem; cherry-pick vazio é pulado (família b3615). */
  private async applyPendingReplay(integrationPath: string, pending: string[]): Promise<void> {
    await this.operationState.recover(integrationPath)
    for (const sha of pending) {
      try {
        await execFileAsync('git', ['cherry-pick', sha], { cwd: integrationPath })
      } catch (error) {
        const detail = `${error instanceof Error ? error.message : String(error)} ${(error as { stderr?: string }).stderr ?? ''}`
        // Patch já aplicado por outro caminho (conteúdo igual, patch-id
        // diferente) produz cherry-pick vazio: pular mantém o progresso do
        // intervalo em vez de bloquear em loop.
        if (/now empty/i.test(detail)) {
          await execFileAsync('git', ['cherry-pick', '--skip'], { cwd: integrationPath }).catch(() => undefined)
          continue
        }
        await this.operationState.recover(integrationPath)
        throw error
      }
    }
  }

  /**
   * Recuperação única pós-conflito (bloqueio 5343): reseta a branch de integração
   * para origin/<base> (somente quando ela NÃO contém a base promovida e está
   * limpa — guardas dentro do preparer), re-resolve a faixa pendente contra o
   * estado novo e refaz o replay. Retorna false quando qualquer passo não se
   * aplica ou falha; nesse caso quem chama propaga o erro original.
   */
  private async tryResetIntegrationAndRetryReplay(
    context: SubtaskExecutionContext,
    integrationPath: string,
    rangeStart: string,
    tipCommit: string,
  ): Promise<boolean> {
    try {
      const reset = await this.worktrees.resetDirtyIntegrationToOriginBase(context.taskId, context.repoPath, context.baseBranch)
      if (reset.status !== 'reset') return false
      console.warn(JSON.stringify({
        event: INTEGRATION_RESET_RETRY_EVENT, taskId: context.taskId, subtaskId: context.subtaskId,
        repoPath: context.repoPath, detail: reset.detail ?? null,
      }))
      await this.recordIntegrationResetEvent(context, reset.detail ?? null)
      // Re-resolve faixa/replay sobre a integração recém-criada; sem patches
      // pendentes no estado novo, nada é aplicado (a entrega já estava contida).
      const promotedBase = await this.resolvePromotedBaseRef(integrationPath, context.baseBranch)
      const pendingAgain = await this.pendingCommits(integrationPath, rangeStart, tipCommit, promotedBase)
      if (!pendingAgain.length) return true
      await this.applyPendingReplay(integrationPath, pendingAgain)
      return true
    } catch (error) {
      console.warn(`[GitVerificationIntegrator] recuperação pós-conflito não aplicada (taskId=${context.taskId}): ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /** Auditoria best-effort do reset emergencial; falha nunca interfere na verificação. */
  private async recordIntegrationResetEvent(
    context: SubtaskExecutionContext,
    detail: string | null,
  ): Promise<void> {
    if (!this.pool) return
    try {
      const message: QueueMessage = createQueueMessage({
        type: 'TASK_INTEGRATION_RESET', taskId: context.taskId, executionId: `integration-reset-${randomUUID()}`,
        payload: { subtaskId: context.subtaskId, repoPath: context.repoPath, baseBranch: context.baseBranch, detail },
      })
      await insertOutboxMessage(this.pool as never, message)
    } catch (error) {
      console.warn(`[GitVerificationIntegrator] auditoria do reset falhou (best-effort): ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Início honesto da faixa base..tip. A base registrada só é confiável se ela
   * já está na integração (ancestral de HEAD); caso contrário o registro foi
   * avançado para um commit da própria entrega (reuso de worktree, b3649) e o
   * ponto de fork `merge-base tip HEAD` é o único marco que preserva todos os
   * commits pendentes. Sem fork point resolvível, mantém a base registrada
   * (comportamento histórico) para o erro aparecer alto, nunca silencioso.
   */
  private async resolveRangeStart(integrationPath: string, recordedBase: string, tipCommit: string): Promise<string> {
    const stillAncestor = await execFileAsync('git', ['merge-base', '--is-ancestor', recordedBase, 'HEAD'], { cwd: integrationPath }).then(() => true, () => false)
    if (stillAncestor) return recordedBase
    const { stdout } = await execFileAsync('git', ['merge-base', tipCommit, 'HEAD'], { cwd: integrationPath }).catch(() => ({ stdout: '' }))
    return stdout.trim() || recordedBase
  }

  /**
   * Commits de `base..tip` ainda sem patch equivalente na integração, do mais
   * antigo ao mais novo (ordem de aplicação). Quando `git cherry` não reporta
   * nenhum pendente, a entrega já está integrada e nada é aplicado; quando os
   * comandos auxiliares falham, preserva-se o comportamento histórico de
   * aplicar somente o tip (o erro então aparece alto, nunca silencioso).
   *
   * B3691 (task-p2-1240, subtarefa 1994): o replay usava a faixa completa do
   * `rev-list`, incluindo commits já absorvidos pela integração via merge de
   * linhagem (`git cherry` os marca com `-`). Reaplicar esses commits produz
   * conflito contra o próprio conteúdo (journal/snapshots de migration e
   * arquivos tocados duas vezes), o `recover` tenta `cherry-pick --continue`, falha com
   * "unmerged files" e bloqueia a verificação em loop — mesmo com a entrega
   * limpa. O replay deve ser a INTERSECÇÃO da faixa com os pendentes (`+`) que
   * o próprio `git cherry` já identificou.
   *
   * B3692 (fix-forja-personalidade-timeout-120s-1, subtarefa 1997): a
   * interseção com `git cherry` só exclui patches já presentes na INTEGRAÇÃO.
   * Quando a integração está desatualizada em relação à base oficial, commits
   * já promovidos a `origin/<base>` (de outras tarefas concluídas) não estão
   * lá, o `cherry` os marca `+` e o replay reescreve a linhagem da base sobre
   * a integração velha — conflito nos mesmos arquivos quentes (journal de
   * migration e testes de backfill). Commits alcançáveis por
   * `origin/<baseBranch>` não são entrega desta subtarefa: chegam à
   * integração pelo merge oficial da base. A faixa passa a ser
   * `tip ^base ^originBase`; sem a ref resolvível, o comportamento histórico
   * segue intacto.
   */
  private async pendingCommits(integrationPath: string, baseCommit: string, tipCommit: string, promotedBaseRef?: string): Promise<string[]> {
    const { stdout: cherry } = await execFileAsync('git', ['cherry', 'HEAD', tipCommit], { cwd: integrationPath }).catch(() => ({ stdout: null as string | null }))
    if (cherry !== null && !cherry.split('\n').some(line => line.startsWith('+ '))) return []
    const revListArgs = ['rev-list', '--reverse', '--no-merges', `${baseCommit}..${tipCommit}`]
    if (promotedBaseRef) revListArgs.push('--not', promotedBaseRef)
    const { stdout: revList } = await execFileAsync('git', revListArgs, { cwd: integrationPath }).catch(() => ({ stdout: null as string | null }))
    const commits = (revList ?? '').split('\n').map(line => line.trim()).filter(Boolean)
    // Exclusão de base ativa e rev-list válido: faixa vazia significa que tudo
    // o que não é base já está integrado — não há nada a reaplicar. Cair no
    // fallback do tip reintroduziria o replay da linhagem promovida (b3692).
    if (promotedBaseRef && revList !== null && !commits.length) return []
    if (!commits.length) return [tipCommit]
    if (cherry === null) return commits
    // Com `git cherry` disponível, só entram no replay patches sem equivalente
    // na integração. A ordem relativa do rev-list (mais antigo → mais novo) é
    // preservada pela filtragem.
    const pending = new Set(
      cherry
        .split('\n')
        .filter(line => line.startsWith('+ '))
        .map(line => line.slice(2).trim()),
    )
    const replay = commits.filter(sha => pending.has(sha))
    // Faixa sem interseção com os pendentes (ex.: merges absorveram tudo e o
    // `+` reporta apenas commits fora de `base..tip`): aplicar o tip mantém o
    // comportamento histórico e faz o erro aparecer alto, nunca silencioso.
    // Com a exclusão de base ativa, `+` sem interseção fora da base significa
    // que os pendentes reportados são só linhagem promovida: nada a replay.
    if (promotedBaseRef && !replay.length) return []
    return replay.length ? replay : [tipCommit]
  }

  /**
   * Funde `refs/remotes/origin/<baseBranch>` na branch de integração quando o
   * ref existe e não é ancestral do HEAD da integração. Sem ref resolvível ou
   * com a base já contida, não faz nada (comportamento histórico intacto).
   * Falha/conflito do merge: `git merge --abort` best-effort e
   * {@link IntegrationBaseSyncConflictError} — bloqueio acionável, nunca retry
   * cego que queima tentativas da subtarefa.
   */
  private async syncIntegrationWithPromotedBase(
    integrationPath: string,
    integrationBranch: string,
    context: SubtaskExecutionContext,
  ): Promise<void> {
    const promotedBase = await this.resolvePromotedBaseRef(integrationPath, context.baseBranch)
    if (!promotedBase) return
    const containsBase = await execFileAsync('git', ['merge-base', '--is-ancestor', promotedBase, 'HEAD'], { cwd: integrationPath })
      .then(() => true, () => false)
    if (containsBase) return
    await this.operationState.recover(integrationPath)
    try {
      // Hooks do repositório não participam de merge técnico do Motor (mesma
      // política do commit de entrega e da absorção de merge-tip).
      await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'merge', '--no-edit', promotedBase], { cwd: integrationPath })
    } catch (error) {
      await execFileAsync('git', ['merge', '--abort'], { cwd: integrationPath }).catch(() => undefined)
      const detail = `${error instanceof Error ? error.message : String(error)} ${(error as { stderr?: string }).stderr ?? ''}`
      throw new IntegrationBaseSyncConflictError(
        context.taskId, integrationBranch, `origin/${context.baseBranch}`, detail.slice(0, 2_000),
      )
    }
  }

  /**
   * SHA de `refs/remotes/origin/<baseBranch>` quando existe no repositório
   * comum à integração. Usado por `pendingCommits` para manter fora do replay
   * os commits já promovidos à base oficial (b3692). Ref ausente ou branch não
   * informada → `undefined` (comportamento histórico preservado).
   */
  private async resolvePromotedBaseRef(integrationPath: string, baseBranch?: string): Promise<string | undefined> {
    if (!baseBranch) return undefined
    const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${baseBranch}`], { cwd: integrationPath }).catch(() => ({ stdout: '' }))
    return stdout.trim() || undefined
  }
}
