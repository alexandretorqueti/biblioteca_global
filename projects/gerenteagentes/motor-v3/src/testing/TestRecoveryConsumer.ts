import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { QueueMessage } from '../queue/index.js'
import type { PrimitiveContext } from '../primitives/types.js'
import type { WorkerLauncher } from '../worker-launcher/index.js'
import type { GitWorktreePreparer } from '../execution/GitWorktreePreparer.js'
import { GitVerificationIntegrator } from '../execution/GitVerificationIntegrator.js'
import { resolveTaskLineageBase } from '../features/lineage-base.js'
import type { SubtaskExecutionContext } from '../execution/DevelopmentExecutionRepository.js'
import type { TestGateOrchestrator } from './TestGateOrchestrator.js'
import type { GovernedFailureHandler } from '../governance/GovernedFailureHandler.js'
import { RealtimeMutationBoundary } from '../realtime/RealtimeMutationBoundary.js'

interface RecoveryRow extends RowDataPacket {
  recovery_id: number
  project_id: number
  task_database_id: number
  task_id: string
  task_title: string
  project_slug: string
  repo_path: string
  branch_trabalho: string
  /** GF6: vínculo da tarefa com a funcionalidade (NULL = fluxo histórico). */
  funcionalidade_id: number | string | null
  /** GF6: slug da funcionalidade para a ref de linhagem feat/<slug>. */
  funcionalidade_slug: string | null
  build_command: string
  unit_test_command: string
  agent_id: string
  source_test_run_id: number
  failures_text: string | null
}

export class TestRecoveryConsumer {
  private readonly realtime: RealtimeMutationBoundary

  constructor(
    private readonly pool: Pool,
    private readonly worktrees: GitWorktreePreparer,
    private readonly worker: Pick<WorkerLauncher, 'executeTask'>,
    private readonly consoleApi: unknown,
    private readonly db: unknown,
    private readonly testGate: TestGateOrchestrator,
    private readonly governedFailureHandler?: GovernedFailureHandler,
  ) {
    this.realtime = new RealtimeMutationBoundary(pool)
  }

  async handle(message: QueueMessage): Promise<void> {
    if (message.type !== 'TEST_BASELINE_RECOVERY_REQUESTED') return
    const recoveryId = Number(message.payload.recoveryId)
    const recovery = await this.load(recoveryId)
    if (!recovery) return
    await this.pool.query(`UPDATE test_recovery_attempts SET status='running', attempt_count=attempt_count+1, started_at=NOW(3) WHERE id=? AND status='pending'`, [recoveryId])
    try {
      const models = await this.models(recovery.project_slug)
      if (models.length === 0) {
        return await this.fail(recovery, 'Nenhum modelo MONITOR está habilitado para o projeto. A recuperação automática não pode ser iniciada com um modelo implícito.')
      }
      // GF6: recovery de tarefa vinculada herda da feat; sem vínculo, idêntico a antes.
      const lineage = resolveTaskLineageBase({
        funcionalidadeId: recovery.funcionalidade_id,
        funcionalidadeSlug: recovery.funcionalidade_slug,
        baseBranch: recovery.branch_trabalho,
      })
      const workspace = await this.worktrees.prepare({
        taskId: `${recovery.task_id}-test-recovery-${recoveryId}`,
        subtaskId: recoveryId,
        repoPath: recovery.repo_path,
        ...(lineage
          ? { baseBranch: lineage.lineageBranch, lineageFallbackBase: recovery.branch_trabalho }
          : { baseBranch: recovery.branch_trabalho }),
      })
      await this.pool.query(`UPDATE test_recovery_attempts SET workspace_path=?, branch_name=? WHERE id=?`, [workspace.path, workspace.branch, recoveryId])
      const context: PrimitiveContext = {
        taskId: recovery.task_id, databaseTaskId: recovery.task_database_id, projectId: recovery.project_id,
        subtaskId: recoveryId, executionId: message.executionId, generation: 1, projectSlug: recovery.project_slug,
        repoPath: recovery.repo_path, worktreePath: workspace.path, branchName: workspace.branch,
        baseCommitSha: workspace.baseCommit, buildCommand: recovery.build_command, testCommand: recovery.unit_test_command,
        agentId: recovery.agent_id, db: this.db, consoleApi: this.consoleApi, logger: console,
      }
      const result = await this.worker.executeTask(context, this.prompt(recovery, workspace), models, undefined, async (gateContext) => {
        const run = await this.testGate.request({
          projectId: recovery.project_id, taskDatabaseId: recovery.task_database_id, phase: 'monitor_recovery',
          baselineRunId: recovery.source_test_run_id, commitSha: gateContext.baseCommitSha ?? workspace.baseCommit,
          baseCommitSha: workspace.baseCommit, branchName: workspace.branch, workspacePath: workspace.path,
          buildCommand: recovery.build_command, testCommand: recovery.unit_test_command,
        }, message)
        return {
          success: run.status === 'passed', runId: run.id, newFailureCount: run.failures.length,
          preExistingFailureCount: run.preExistingFailures.length, resolvedFailureCount: run.resolvedFailures.length,
          ...(run.status === 'passed' ? {} : { error: `O gate completo ainda possui ${run.failures.length} falha(s):\n${run.failures.map((failure, index) => `${index + 1}. ${failure.suite}: ${failure.normalizedMessage}`).join('\n')}` }),
        }
      })
      if (!result.success) {
        await this.routeRecoveryFailure(recovery, message, result.error ?? 'Monitor esgotou as tentativas sem deixar o gate verde')
        return await this.fail(recovery, result.error ?? 'Monitor esgotou as tentativas sem deixar o gate verde')
      }
      const integrator = new GitVerificationIntegrator(this.worktrees)
      await integrator.verifyAndIntegrate(this.integrationContext(recovery, workspace))
      await this.pool.query(
        `UPDATE test_recovery_attempts SET status='resolved', recovery_test_run_id=?, resolution=?, finished_at=NOW(3), updated_at=NOW(3) WHERE id=?`,
        [result.postDevRunId ?? null, result.response ?? 'Gate completo aprovado pelo Monitor', recoveryId],
      )
    } catch (error) {
      await this.fail(recovery, error instanceof Error ? error.message : String(error))
    }
  }

  private async load(recoveryId: number): Promise<RecoveryRow | null> {
    const [rows] = await this.pool.query<RecoveryRow[]>(
      `SELECT r.id recovery_id, r.projeto_id project_id, t.id task_database_id,
              COALESCE(t.external_id, CAST(t.id AS CHAR)) task_id, t.titulo task_title,
              pc.slug project_slug, pmc.repo_path, pmc.branch_trabalho,
              t.funcionalidade_id, fn.slug funcionalidade_slug,
              pmc.build_command,
              pmc.unit_test_command, COALESCE(NULLIF(a.openclaw_agent_id,''), pc.slug) agent_id,
              r.source_test_run_id,
              GROUP_CONCAT(CONCAT(tf.suite, ': ', tf.normalized_message) SEPARATOR '\n') failures_text
         FROM test_recovery_attempts r
         JOIN tarefas t ON t.id=r.source_tarefa_id
         JOIN projetos_captados pc ON pc.id=t.projeto_id
         JOIN projeto_motor_config pmc ON pmc.projeto_id=t.projeto_id
         LEFT JOIN funcionalidades fn ON fn.id=t.funcionalidade_id
         LEFT JOIN agentes a ON a.id=pc.agente_id
         LEFT JOIN test_failures tf ON tf.test_run_id=r.source_test_run_id AND tf.classification='pre_existing'
        WHERE r.id=? AND r.status='pending'
        GROUP BY r.id, t.id, t.external_id, t.titulo, pc.slug, pmc.repo_path, pmc.branch_trabalho,
                 t.funcionalidade_id, fn.slug,
                 pmc.build_command, pmc.unit_test_command, a.openclaw_agent_id, r.source_test_run_id`, [recoveryId],
    )
    return rows[0] ?? null
  }

  private async models(projectSlug: string): Promise<string[]> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { model: string }>>(
      `SELECT model FROM project_model_selection WHERE project_slug=? AND tipo='MONITOR' AND enabled=1 ORDER BY ordem`, [projectSlug],
    )
    return rows.map(row => String(row.model)).filter(Boolean)
  }

  private prompt(recovery: RecoveryRow, workspace: { path: string; branch: string; baseCommit: string }): string {
    return [
      'Corrija as falhas de teste preexistentes abaixo. Esta é uma recuperação pós-tarefa executada pelo Monitor.',
      `Tarefa de origem: ${recovery.task_title} (${recovery.task_id})`,
      `Workspace autorizado: ${workspace.path}`,
      `Branch autorizada: ${workspace.branch}`,
      `Commit-base: ${workspace.baseCommit}`,
      `Repositório de referência: ${recovery.repo_path}`,
      `Build: ${recovery.build_command}`,
      `Testes: ${recovery.unit_test_command}`,
      'Trabalhe exclusivamente no workspace autorizado acima. Não altere o checkout base nem outros worktrees.',
      'Não altere o requisito funcional já entregue. Investigue a causa, faça a menor correção segura e rode validações proporcionais.',
      recovery.failures_text ?? 'Consulte o gate no workspace para obter os erros.',
      'Não faça push nem deploy. Ao deixar o gate completo verde, responda com ::DONE::.',
    ].join('\n\n')
  }

  private integrationContext(recovery: RecoveryRow, workspace: { path: string; branch: string; baseCommit: string }): SubtaskExecutionContext {
    return {
      taskId: recovery.task_id, databaseTaskId: recovery.task_database_id, projectId: recovery.project_id,
      subtaskId: recovery.recovery_id, seq: recovery.recovery_id, taskTitle: recovery.task_title,
      taskDescription: '', title: 'Recuperação de testes preexistentes', scope: '', acceptanceCriteria: [], deliverables: [],
      projectSlug: recovery.project_slug, repoPath: recovery.repo_path, baseBranch: recovery.branch_trabalho,
      // GF6: o integrador resolve a linhagem efetiva (feat/<slug>) a partir do
      // contexto; sem repassar o vínculo, a recovery cairia no fluxo da base.
      funcionalidadeId: recovery.funcionalidade_id == null ? null : Number(recovery.funcionalidade_id),
      funcionalidadeSlug: recovery.funcionalidade_slug ? String(recovery.funcionalidade_slug) : null,
      buildCommand: recovery.build_command, testCommand: recovery.unit_test_command, agentId: recovery.agent_id,
      workspacePath: workspace.path, workspaceBranch: workspace.branch, workspaceBaseCommit: workspace.baseCommit,
      completionKind: 'code_change', generation: 1,
    }
  }

  private async fail(recovery: RecoveryRow, diagnosis: string): Promise<void> {
    const message = [
      'O Monitor tentou corrigir as falhas de teste preexistentes após a conclusão funcional da tarefa, mas não conseguiu deixar o gate verde.',
      '', 'Diagnóstico:', diagnosis.slice(0, 6000), '',
      'A tarefa funcional permanece concluída, porém o deploy está bloqueado até que o gate de testes seja aprovado.',
    ].join('\n')
    const [inserted] = await this.pool.query<any>(`INSERT INTO tarefa_chats (tarefa_id, role, texto, created_at) VALUES (?, 'assistant', ?, NOW())`, [recovery.task_database_id, message])
    await this.realtime.enqueueChatMessage(recovery.task_database_id, {
      id: Number(inserted.insertId), role: 'assistant', texto: message,
    })
    await this.pool.query(
      `UPDATE test_recovery_attempts SET status='awaiting_user', diagnosis=?, user_message_id=?, finished_at=NOW(3), updated_at=NOW(3) WHERE id=?`,
      [diagnosis.slice(0, 60_000), inserted.insertId ?? null, recovery.recovery_id],
    )
  }

  private async routeRecoveryFailure(recovery: RecoveryRow, message: QueueMessage, reason: string): Promise<void> {
    if (!this.governedFailureHandler) return
    try {
      await this.governedFailureHandler.handleFailure('monitor_recovery_failed', {
        taskId: recovery.task_id,
        subtaskId: recovery.recovery_id,
        executionId: message.executionId,
        generation: 1,
        repoPath: recovery.repo_path,
        agentId: recovery.agent_id,
        metadata: { phase: 'monitor_recovery', sourceTestRunId: recovery.source_test_run_id },
      }, {
        code: 'BASELINE_RED',
        message: reason,
        actionResult: JSON.stringify({ sourceTestRunId: recovery.source_test_run_id }),
      })
    } catch (error) {
      console.warn('[TestRecoveryConsumer] falha ao rotear recuperação de testes pelo catálogo:', error instanceof Error ? error.message : String(error))
    }
  }
}
