import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { PrimitiveContext, FailureSignatureLike } from '../primitives/types.js'
import { truncateIdUtf8 } from '../shared/utf8Truncate.js'

/** varchar(40) — limite em bytes da coluna last_failure_signature (migration 0154). */
const FAILURE_SIGNATURE_MAX_BYTES = 40
import type { QueueMessage } from '../queue/index.js'
import type { SubtaskExecutionContext } from '../execution/DevelopmentExecutionRepository.js'
import type { PreparedWorktree } from '../execution/GitWorktreePreparer.js'
import type { WorkerLauncher } from '../worker-launcher/index.js'
import type { TestGateOrchestrator } from './TestGateOrchestrator.js'
import type { TestRunResult } from './TestGateService.js'

const execFileAsync = promisify(execFile)

export interface PreflightRecoveryResult {
  success: boolean
  baseline?: TestRunResult
  integrationCommit?: string
  error?: string
  sessionHandedOff?: boolean
  /**
   * Falha TRANSITÓRIA na criação da sessão do baseline_fix (503/502/504,
   * "Gateway connection closed", ECONN*): link console↔gateway caindo, não
   * baseline vermelho nem falha do modelo. Mesma classe da lane DEV
   * (task-p2-1283): o consumidor ADIA a execução via outbox, sem bloquear e
   * sem queimar tentativa (bloqueio 5370, 2026-12-24).
   */
  transientCreateFailure?: { error: string; createAttempts?: number }
}

export async function persistBaselineCorrection(
  integrationPath: string,
  baseCommit: string,
  message: string,
  baseBranch?: string,
): Promise<string | null> {
  await execFileAsync('git', ['add', '-A'], { cwd: integrationPath })
  const { stdout: staged } = await execFileAsync('git', ['diff', '--cached', '--name-only'], { cwd: integrationPath })
  if (staged.trim()) await execFileAsync('git', ['commit', '-m', message], { cwd: integrationPath })

  const { stdout: commit } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: integrationPath })
  const integrationCommit = commit.trim()
  if (integrationCommit !== baseCommit) return integrationCommit
  // O re-preparo do worktree registra como commit-base o HEAD atual, que pode
  // já conter a correção commitada por uma sessão anterior (handoff). Se a
  // branch de integração está adiante da branch base da tarefa, a correção
  // existe; o gate de baseline a seguir continua validando o estado real.
  if (baseBranch && await isAheadOfBaseBranch(integrationPath, baseBranch)) return integrationCommit
  return null
}

async function isAheadOfBaseBranch(integrationPath: string, baseBranch: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-list', '--count', `${baseBranch}..HEAD`], { cwd: integrationPath })
    return Number(stdout.trim()) > 0
  } catch {
    return false
  }
}

/** Corrige um baseline vermelho na integração antes de qualquer sessão DEV. */
export class BaselinePreflightRecovery {
  constructor(
    private readonly pool: Pool,
    private readonly worker: Pick<WorkerLauncher, 'executeTask'>,
    private readonly consoleApi: unknown,
    private readonly db: unknown,
    private readonly testGate: TestGateOrchestrator,
  ) {}

  /**
   * task-p2-1439 subtarefa 3 — persiste a assinatura da falha da sessão de baseline_fix
   * em `motor_agent_sessions.last_failure_signature` para os ramos novos do launcher
   * (continuação na MESMA sessão / handoff ao reconciliador). Melhor esforço:
   * erro vira eco no logger e nunca altera o resultado da execução.
   */
  onFailureSignaturePersist = (info: {
    sessionId?: string | null
    sessionKey?: string | null
    agentId?: string | null
    branch: 'continuation' | 'handoff'
    signature: FailureSignatureLike
    reason: string
  }): void => {
    if (!this.pool || info.sessionKey == null) return
    const sql = `UPDATE motor_agent_sessions SET last_failure_signature=? WHERE session_key=? AND status='active'`
    // Coluna varchar(40): corte por BYTES antes de enviar (lição do incidente 1902);
    // `truncateIdUtf8` é o helper canônico para coluna VARCHAR curto.
    const signature = truncateIdUtf8(info.signature, FAILURE_SIGNATURE_MAX_BYTES)
    Promise.resolve(
      this.pool.query(sql, [signature ?? info.branch.slice(0, FAILURE_SIGNATURE_MAX_BYTES), String(info.sessionKey)]),
    ).catch((error: unknown) => {
      console.warn('[BaselinePreflightRecovery] Falha ao persistir assinatura da sessao', {
        branch: info.branch,
        signature,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  async recover(
    execution: SubtaskExecutionContext,
    integration: PreparedWorktree,
    failedBaseline: TestRunResult,
    source: QueueMessage,
  ): Promise<PreflightRecoveryResult> {
    const models = await this.models(execution.projectSlug)
    if (models.length === 0) return { success: false, error: 'Baseline vermelho e nenhum modelo MONITOR está habilitado para o projeto' }
    const context: PrimitiveContext = {
      taskId: execution.taskId,
      databaseTaskId: execution.databaseTaskId,
      projectId: execution.projectId,
      subtaskId: execution.subtaskId,
      executionId: source.executionId,
      generation: 1,
      sessionKind: 'baseline_fix',
      // task-p2-1439 desvio 6(f): persiste a assinatura dos ramos novos do launcher
      // (continuação/handoff) em motor_agent_sessions — melhor esforço.
      onFailureSignaturePersist: this.onFailureSignaturePersist,
      projectSlug: execution.projectSlug,
      repoPath: execution.repoPath,
      worktreePath: integration.integrationPath,
      branchName: integration.integrationBranch,
      baseCommitSha: integration.baseCommit,
      buildCommand: execution.buildCommand,
      testCommand: execution.testCommand,
      agentId: execution.agentId,
      db: this.db,
      consoleApi: this.consoleApi,
      logger: console,
    }
    const result = await this.worker.executeTask(
      context,
      await this.prompt(execution, integration, failedBaseline),
      models,
      undefined,
      async gateContext => {
        const run = await this.testGate.request({
          projectId: execution.projectId,
          taskDatabaseId: execution.databaseTaskId,
          subtaskId: execution.subtaskId,
          phase: 'monitor_recovery',
          commitSha: gateContext.baseCommitSha ?? integration.baseCommit,
          baseCommitSha: integration.baseCommit,
          branchName: integration.integrationBranch,
          workspacePath: integration.integrationPath,
          buildCommand: execution.buildCommand,
          testCommand: execution.testCommand,
        }, source)
        return {
          success: run.status === 'passed',
          runId: run.id,
          newFailureCount: run.failures.length,
          preExistingFailureCount: 0,
          resolvedFailureCount: failedBaseline.failures.length,
          ...(run.status === 'passed' ? {} : { error: this.failureSummary(run) }),
        }
      },
    )
    if (result.sessionHandedOff) return { success: false, sessionHandedOff: true, error: result.error }
    if (!result.success) {
      return {
        success: false,
        error: result.error ?? 'Monitor não deixou o baseline verde',
        ...(result.transientCreateFailure ? { transientCreateFailure: result.transientCreateFailure } : {}),
      }
    }

    const completed = await this.complete(execution, integration, source)
    await this.closeSession(context.sessionKey, completed.success)
    return completed
  }

  /** Pós-processamento idempotente da sessão entregue ao reconciliador. */
  async completeHandoff(
    execution: SubtaskExecutionContext,
    integration: PreparedWorktree,
    source: QueueMessage,
  ): Promise<PreflightRecoveryResult> {
    return this.complete(execution, integration, source)
  }

  private async complete(
    execution: SubtaskExecutionContext,
    integration: PreparedWorktree,
    source: QueueMessage,
  ): Promise<PreflightRecoveryResult> {

    const integrationCommit = await persistBaselineCorrection(
      integration.integrationPath,
      integration.baseCommit,
      `motor-v3: corrigir baseline da tarefa ${execution.taskId}`,
      execution.baseBranch,
    )
    if (!integrationCommit) return { success: false, error: 'Monitor informou conclusão, mas não produziu correção na integração' }
    // Bloqueio 5466/s2605 (subtarefa 3 — invariante de baseline limpo no handoff):
    // `persistBaselineCorrection` commita `git add -A`, mas nada garante que o
    // worktree ficou limpo — uma sessão baseline_fix concorrente (ou escrita
    // tardia) pode ter sujo o tree ENTRE o add e a re-leitura, e o gate a seguir
    // rodaria sobre a working tree carimbando `integrationCommit` como verde
    // (a classe do test_run 3798). Verificação barata pós-commit: sujeira →
    // recusa acionável, nunca falso verde. Limpo (caso canônico: o commit do
    // corrigendo absorveu tudo) → fluxo idêntico ao histórico.
    const postCommitStatus = await this.worktreeStatusAfterCorrection(integration.integrationPath)
    if (postCommitStatus.dirty) {
      const preview = postCommitStatus.entries.slice(0, 8).join(', ')
      return {
        success: false,
        integrationCommit,
        error: 'baseline_refused_dirty_integration_worktree: após o commit da correção, o worktree de integração '
          + `(${integration.integrationPath}) ainda contém ${postCommitStatus.entries.length} arquivo(s) sujo(s) `
          + `(${preview || 'listagem indisponível'}) fora do commit ${integrationCommit}. O baseline pós-handoff foi `
          + 'recusado para não gravar test_run verde sobre working tree suja. Ação: confirmar se a sessão baseline_fix '
          + 'está viva (o reconciliador conduz nova persistência) ou descartar a sujeira órfã, depois resolver o bloqueio.',
      }
    }
    const baseline = await this.testGate.request({
      projectId: execution.projectId,
      taskDatabaseId: execution.databaseTaskId,
      subtaskId: execution.subtaskId,
      phase: 'baseline',
      commitSha: integrationCommit,
      baseCommitSha: integrationCommit,
      branchName: integration.integrationBranch,
      workspacePath: integration.integrationPath,
      buildCommand: execution.buildCommand,
      testCommand: execution.testCommand,
    }, source)
    return baseline.status === 'passed'
      ? { success: true, baseline, integrationCommit }
      : { success: false, baseline, integrationCommit, error: `Baseline continuou vermelho após a correção do Monitor: ${this.failureSummary(baseline)}` }
  }

  /**
   * Bloqueio 5466/s2605 (subtarefa 3): estado do working tree pós-`persistBaselineCorrection`.
   * Mesma semântica do sinal do preparador (`worktreeDirtyStatus`): porcelain com
   * untracked incluído, ignorados do .gitignore fora; falha de leitura degrada como
   * limpo (paridade conservadora — o gate em si falharia alto depois, nunca falso
   * -verde por leitura de status).
   */
  private async worktreeStatusAfterCorrection(integrationPath: string): Promise<{ dirty: boolean; entries: string[] }> {
    try {
      const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: integrationPath, encoding: 'utf8' })
      const entries = stdout.split('\n').map(line => line.trim()).filter(Boolean)
      return { dirty: entries.length > 0, entries }
    } catch {
      return { dirty: false, entries: [] }
    }
  }

  private async models(projectSlug: string): Promise<string[]> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { model: string }>>(
      `SELECT model FROM project_model_selection WHERE project_slug=? AND tipo='MONITOR' AND enabled=1 ORDER BY ordem`, [projectSlug],
    )
    return rows.map(row => String(row.model)).filter(Boolean)
  }

  private async prompt(execution: SubtaskExecutionContext, integration: PreparedWorktree, baseline: TestRunResult): Promise<string> {
    const { stdout: dirty } = await execFileAsync('git', ['status', '--short'], { cwd: integration.integrationPath })
    return [
      'Corrija o baseline antes de o programador receber a subtarefa funcional.',
      `Tarefa: ${execution.taskTitle} (${execution.taskId})`,
      `Workspace de integração autorizado: ${integration.integrationPath}`,
      `Branch de integração: ${integration.integrationBranch}`,
      `Commit-base: ${integration.baseCommit}`,
      `Build: ${execution.buildCommand}`,
      `Testes: ${execution.testCommand}`,
      'Trabalhe exclusivamente na integração acima. Não implemente o requisito funcional da subtarefa.',
      ...(dirty.trim() ? [
        'ATENÇÃO: o worktree já contém mudanças não commitadas de uma tentativa anterior. Preserve-as e continue sobre esse estado; não descarte nem sobrescreva cegamente.',
        `Mudanças existentes:\n${dirty.trim()}`,
      ] : []),
      'Faça a menor correção segura para deixar o gate completo verde. Não faça push nem deploy.',
      this.failureSummary(baseline),
      'Ao deixar o gate verde, responda com ::DONE::.',
    ].join('\n\n')
  }

  private failureSummary(run: TestRunResult): string {
    return run.failures.length === 0
      ? 'O comando de baseline falhou sem falhas estruturadas; inspecione a saída completa no workspace.'
      : run.failures.map((failure, index) => `${index + 1}. ${failure.suite}: ${failure.normalizedMessage}`).join('\n')
  }

  private async closeSession(sessionKey: string | undefined, success: boolean): Promise<void> {
    if (!sessionKey) return
    await this.pool.query(
      `UPDATE motor_agent_sessions
          SET status=?, close_reason=?, closed_at=NOW(), last_activity_at=NOW()
        WHERE session_key=? AND purpose='baseline_fix' AND status='active'`,
      [success ? 'completed' : 'failed', success ? 'baseline_fix_completed' : 'baseline_fix_failed', sessionKey],
    )
  }
}
