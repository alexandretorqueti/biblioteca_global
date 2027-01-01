import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { QueueMessage } from '../queue/index.js'
import { insertOutboxMessage } from '../queue/index.js'
import type { PrimitiveContext } from '../primitives/types.js'
import type { WorkerLauncher, WorkerResult } from '../worker-launcher/WorkerLauncher.js'
import type { GitWorktreePreparer } from '../execution/GitWorktreePreparer.js'
import { resolveTaskLineageBase } from '../features/lineage-base.js'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import { loadActiveBlocker, type ActiveBlockerRow } from './ActiveBlockerLookup.js'
import { parseNullableNumericId } from './MonitorSolutionCatalog.js'
import { TaskChatHumanNotifier, type MonitorHumanNotifier } from './HumanNotifier.js'
import { MonitorPromptResolver } from './MonitorPromptResolver.js'
import { providerHasCapacity } from '../execution/ProviderCapacity.js'
import { parseMonitorVerdict, type MonitorVerdict } from './MonitorVerdictParser.js'
import type { AnalystConsole } from '../analysis/ConsoleAnalystRunner.js'
import { buildMonitorSessionKey } from '../primitives/session.js'
import { MonitorSolutionCatalog, normalizeErrorSignature, type SolutionCatalogRow } from './MonitorSolutionCatalog.js'
import {
  TASK_BLOCKED_EVENT_TYPE,
  createTaskUnblockedMessage,
  type TaskBlockedPayload,
} from './TaskBlockedEvent.js'
import { RealtimeMutationBoundary } from '../realtime/RealtimeMutationBoundary.js'

interface TaskContextRow extends RowDataPacket {
  database_task_id: number
  task_id: string
  titulo: string
  projeto_id: number
  project_slug: string
  repo_path: string
  branch_trabalho: string
  /** GF6: vínculo da tarefa com a funcionalidade (NULL = fluxo histórico). */
  funcionalidade_id: number | string | null
  /** GF6: slug da funcionalidade para a ref de linhagem feat/<slug>. */
  funcionalidade_slug: string | null
  build_command: string | null
  unit_test_command: string | null
  agent_id: string
  paused_at: Date | null
}

/**
 * Monitor-Resolvedor de bloqueios (especificação:
 * gerenteagentes/docs/MONITOR-RESOLVEDOR-DE-BLOQUEIOS.md).
 *
 * Consome `TASK_BLOCKED`, carrega o contexto da tarefa/bloqueio, resolve o
 * prompt ativo `monitor.resolucao_bloqueio` da tabela de prompts e executa a
 * missão com a cadeia de modelos MONITOR do projeto.
 *
 * Fluxo completo (etapas 3+4):
 * - mensagem no chat da tarefa ao iniciar a investigação;
 * - execução da missão com auditoria em `tarefa_eventos`
 *   (`monitor_resolution_started` / `monitor_resolution_finished`);
 * - parse do veredito (STATUS/ORIGEM/CAUSA/.../MENSAGEM_CHAT);
 * - STATUS=RESOLVIDO → desbloqueio (`resolved_at`) + evento `TASK_UNBLOCKED`
 *   na mesma transação + mensagem de resolução no chat;
 * - demais status → bloqueio permanece + mensagem no chat explicando o que falta.
 *
 * Idempotência:
 * - bloqueio já resolvido → ignora (redelivery não re-executa);
 * - guarda em memória por blockId (instância única do Motor, mesma premissa
 *   de activeWorkers/finalizingExecutions — ver MEMORY.md).
 *
 * task-p2-1180 (documentação de soluções):
 * - na montagem da missão, consulta `MonitorSolutionCatalog.lookupSimilar`
 *   (categoria/motivo do bloqueio) e injeta as soluções conhecidas no prompt
 *   (marcador `{solucoes_conhecidas}`, ou apêndice quando o template não o
 *   traz); catálogo indisponível é tratado como "nenhuma solução conhecida";
 * - STATUS=RESOLVIDO com desbloqueio efetivo (`unblocked=true`, guarda de
 *   `resolved_at` já existente) → decide PRIMEIRO se há reuso: quando
 *   SOLUCAO_UTILIZADA_ID aponta para linha existente no catálogo, a aplicação é
 *   vinculada a ela (`used_existing=1`) sem registrar nada novo; senão,
 *   persiste via `registerResolution` (upsert por assinatura, com
 *   agente/modelo da execução). No caminho de REUSO o incremento idempotente
 *   (`recordReapplicationCount`, dedupe pelo par solution_id + block_event_id)
 *   roda ANTES do registro da aplicação: depois do INSERT da aplicação a checagem
 *   de dedupe encontraria sempre o próprio par recém-inserido e abortaria o UPDATE
 *   do resolved_count. Em seguida grava `recordApplication` (com a trilha de
 *   dedupe por bloqueio) e emite `tarefa_eventos` `monitor_solution_recorded`.
 *   Registro é best-effort: falha jamais impede ou atrasa o desbloqueio
 *   (mesma política do `safeRecord`).
 */
export class MonitorResolutionConsumer {
  private readonly inFlight = new Set<number>()
  private readonly realtime: RealtimeMutationBoundary
  private readonly notifier: MonitorHumanNotifier
  private readonly solutions: MonitorSolutionCatalog

  constructor(
    private readonly pool: Pool,
    private readonly worktrees: GitWorktreePreparer,
    private readonly worker: Pick<WorkerLauncher, 'executeTask'>,
    private readonly prompts: MonitorPromptResolver,
    private readonly events: TaskEventSink,
    private readonly consoleApi: unknown,
    private readonly db: unknown,
    notifier?: MonitorHumanNotifier,
    solutions?: MonitorSolutionCatalog,
    private readonly probeConsole?: Pick<AnalystConsole, 'getSessionStatus'>,
  ) {
    this.realtime = new RealtimeMutationBoundary(pool)
    // Notificador humano real (tarefa 1043): alerta deduplicado no chat da
    // tarefa; plugável via injeção (testes/outros canais).
    this.notifier = notifier ?? new TaskChatHumanNotifier(pool)
    // Catálogo de soluções (task-p2-1180): plugável em testes; por padrão lê
    // as tabelas do catálogo na mesma pool do consumidor.
    this.solutions = solutions ?? new MonitorSolutionCatalog(pool)
  }

  async handle(message: QueueMessage): Promise<void> {
    if (message.type !== TASK_BLOCKED_EVENT_TYPE) return
    const payload = (message.payload ?? {}) as Partial<TaskBlockedPayload>
    const blocker = await this.findActiveBlocker(message.taskId, payload)
    // Bloqueio já resolvido (ou tarefa inexistente): redelivery não age.
    if (!blocker) return
    if (this.inFlight.has(Number(blocker.id))) return
    this.inFlight.add(Number(blocker.id))
    try {
      await this.runMission(message, blocker)
    } finally {
      this.inFlight.delete(Number(blocker.id))
    }
  }

  private async runMission(message: QueueMessage, blocker: ActiveBlockerRow): Promise<void> {
    const taskId = message.taskId
    const monitorExecutionId = `monitor-${blocker.id}-${Date.now()}`
    let registered = false
    try {
      const context = await this.loadContext(taskId)
      if (!context) {
        await this.safeRecord(taskId, 'monitor_resolution_skipped', { blockId: blocker.id, reason: 'tarefa_nao_encontrada' })
        return
      }
      if (context.paused_at) {
        // Pausa é decisão do usuário: o Monitor não mexe na tarefa. O resume
        // (TASK_RESUME_REQUESTED) reemite TASK_BLOCKED e o Monitor é chamado.
        await this.safeRecord(taskId, 'monitor_resolution_skipped', { blockId: blocker.id, reason: 'tarefa_pausada' })
        return
      }
      const models = await this.monitorModels(context.project_slug)
      if (models.length === 0) {
        // Sem cadeia MONITOR configurada o bloqueio permanece e o humano é a
        // última ratio: além da auditoria, o alerta vai para o chat da tarefa
        // (tarefa 1043 — sem_modelos_monitor não pode ficar só em tarefa_eventos).
        await this.safeRecord(taskId, 'monitor_resolution_skipped', { blockId: blocker.id, reason: 'sem_modelos_monitor' })
        await this.safeNotify(
          taskId,
          blocker.block_reason,
          `Nenhuma cadeia de modelos MONITOR habilitada para o projeto ${context.project_slug}: o bloqueio não foi investigado automaticamente.`,
          blocker.id,
        )
        return
      }
      // Bloqueio 5441 (2026-12-30): em retomada (ou se já houve tentativa
      // anterior registrada para o mesmo bloqueio), sonda a sessão anterior
      // antes de criar nova execução: se já terminou com ::DONE:: ou veredito
      // parseável, aplica direto; se ainda está viva, aguarda sem abrir outra.
      const probeApi = this.resolveProbeConsole()
      const isRecovery = (message.payload as { resumeReason?: unknown } | undefined)?.resumeReason === 'monitor_mission_recovery'
      if (probeApi && (isRecovery || await this.hasPreviousMissionStart(Number(blocker.tarefa_id), Number(blocker.id)))) {
        const probeOutcome = await this.tryRescueOrAwaitExistingSession(probeApi, taskId, context, blocker, models)
        if (probeOutcome === 'handled') return
      }
      const devBranch = await this.devBranches(Number(blocker.tarefa_id))
      // GF6: tarefa vinculada a funcionalidade resolve a linhagem feat/<slug>;
      // sem vínculo o objeto passado ao preparer é idêntico ao histórico.
      const lineage = resolveTaskLineageBase({
        funcionalidadeId: context.funcionalidade_id,
        funcionalidadeSlug: context.funcionalidade_slug,
        baseBranch: context.branch_trabalho,
      })
      const workspace = await this.worktrees.prepareIntegration({
        taskId: context.task_id,
        repoPath: context.repo_path,
        ...(lineage
          ? { baseBranch: lineage.lineageBranch, lineageFallbackBase: context.branch_trabalho }
          : { baseBranch: context.branch_trabalho }),
      })
      const prompt = await this.prompts.resolve(taskId, {
        taskId: context.task_id,
        taskTitle: context.titulo,
        subtaskId: blocker.subtarefa_id != null ? String(blocker.subtarefa_id) : '—',
        repository: context.repo_path,
        baseBranch: context.branch_trabalho,
        devBranch: devBranch || '—',
        integrationBranch: workspace.branch,
        workspace: workspace.path,
        blockReason: blocker.block_reason,
        blockCommand: blocker.block_command ?? '—',
        evidence: (payloadExcerpt(blocker) ?? '—').slice(0, 4000),
      })
      // task-p2-1180: o Monitor confere o catálogo antes de agir — soluções
      // conhecidas para a classificação/motivo do bloqueio entram na missão.
      const knownSolutions = await this.lookupKnownSolutions(blocker)
      const missionText = renderKnownSolutions(prompt.text, knownSolutions)
      await this.safeRecord(taskId, 'monitor_resolution_started', {
        blockId: blocker.id, blockReason: blocker.block_reason, models, promptExecutionId: prompt.executionRowId,
      })
      await this.safePostChat(Number(blocker.tarefa_id), [
        `🔧 Monitor: investigando bloqueio \`${blocker.block_reason}\`.`,
        blocker.block_excerpt ? `Evidência: ${String(blocker.block_excerpt).slice(0, 500)}` : null,
      ].filter(Boolean).join('\n'))
      // Registra a execução do monitor em motor_active_executions para que
      // o WorkerActivityService possa reportar o Monitor como ativo.
      // Modelo conhecido: o inicial da cadeia MONITOR; o heartbeat abaixo o
      // atualiza quando o WorkerLauncher expuser o modelo do attempt corrente.
      const provider = await this.monitorProvider(context.project_slug)
      if (!await this.registerMonitorExecution(monitorExecutionId, Number(context.database_task_id), blocker.subtarefa_id, provider, models[0] ?? null)) {
        await this.safeRecord(taskId, 'monitor_resolution_capacity_waiting', { blockId: blocker.id, provider })
        return
      }
      registered = true
      const execution: PrimitiveContext = {
        taskId: context.task_id,
        databaseTaskId: Number(context.database_task_id),
        projectId: Number(context.projeto_id),
        subtaskId: blocker.subtarefa_id != null ? Number(blocker.subtarefa_id) : undefined,
        sessionKind: 'monitor',
        monitorBlockerId: Number(blocker.id),
        executionId: message.executionId,
        generation: 1,
        projectSlug: context.project_slug,
        repoPath: context.repo_path,
        worktreePath: workspace.path,
        branchName: workspace.branch,
        baseCommitSha: workspace.baseCommit,
        buildCommand: context.build_command ?? undefined,
        testCommand: context.unit_test_command ?? undefined,
        agentId: context.agent_id,
        db: this.db,
        consoleApi: this.consoleApi,
        logger: console,
      }
      // allowNoChanges: o Monitor pode concluir sem alterar arquivos (ex.:
      // origem EXTERNO, ou decidir apenas desbloquear a tarefa).
      // task-p2-1116: propaga o modelo do attempt corrente (context.model,
      // mutado pelo WorkerLauncher) para a linha de execução ativa; nunca
      // inventa modelo (mantém o inicial conhecido quando ainda indefinido).
      const modelHeartbeat = setInterval(() => {
        void this.updateMonitorExecutionModel(monitorExecutionId, execution.model ?? models[0] ?? null).catch(error => {
          console.warn('[MonitorResolutionConsumer] falha ao atualizar modelo da execução:', error instanceof Error ? error.message : String(error))
        })
      }, 30_000)
      modelHeartbeat.unref?.()
      let result: WorkerResult
      try {
        result = await this.worker.executeTask(execution, missionText, models, undefined, undefined, true)
      } finally {
        clearInterval(modelHeartbeat)
      }
      // Lanes sem handoffSessionOnTimeout (monitorResolutionWorker): se o
      // launcher devolveu sessionHandedOff=true, a sessão anterior segue viva
      // no Gateway e nenhuma sessão concorrente foi aberta. Não chamar
      // applyVerdict/parseMonitorVerdict, não tratar como 'worker_sem_sucesso'
      // e não registrar falha de capacidade/cooldown.
      if (result.sessionHandedOff) {
        await this.safeRecord(taskId, 'monitor_resolution_handed_off', {
          blockId: blocker.id,
          blockReason: blocker.block_reason,
          previousSessionId: execution.sessionId ?? null,
          candidateModel: result.model ?? models[0] ?? null,
          attempts: result.attempts,
          error: result.error ?? null,
        })
        await this.safeNotify(
          taskId,
          blocker.block_reason,
          'A sessão anterior do Monitor segue viva em execução (handoff seguro; nenhuma segunda sessão concorrente foi aberta). O bloqueio permanece ativo para reavaliação posterior.',
          blocker.id,
        )
        return
      }
      await this.safeRecord(taskId, 'monitor_resolution_finished', {
        blockId: blocker.id,
        blockReason: blocker.block_reason,
        success: result.success,
        attempts: result.attempts,
        model: result.model ?? null,
        error: result.error ?? null,
        response: result.response != null ? String(result.response).slice(0, 4000) : null,
      })
      await this.applyVerdict(taskId, blocker, result.success, result.response ?? null, result.error ?? null, {
        agentId: context.agent_id ?? null,
        // Modelo realmente usado na resolução: o do attempt corrente quando o
        // launcher o expõe; senão o inicial conhecido da cadeia (nunca inventa).
        model: result.model ?? models[0] ?? null,
      })
    } catch (error) {
      // Falha da missão não propaga para a fila (evita loop de redelivery):
      // o bloqueio permanece ativo e o evento registra a causa.
      const errorMessage = error instanceof Error ? error.message : String(error)
      await this.safeRecord(taskId, 'monitor_resolution_failed', {
        blockId: blocker.id,
        blockReason: blocker.block_reason,
        error: errorMessage,
      })
      // Falha final do Monitor também notifica o humano via chat (tarefa 1043).
      await this.safeNotify(
        taskId,
        blocker.block_reason,
        `A missão do Monitor falhou antes de produzir veredito: ${errorMessage.slice(0, 500)}`,
        blocker.id,
      )
    } finally {
      // Remove o registro do monitor em motor_active_executions
      if (registered) {
        await this.unregisterMonitorExecution(monitorExecutionId)
      }
    }
  }

  /**
   * Registra a execução do monitor em motor_active_executions para que o
   * WorkerActivityService possa reportar o Monitor como ativo no Mapa.
   * `model` é o modelo inicial conhecido da cadeia (NULL quando não há —
   * o contrato nunca inventa fallback).
   */
  private async registerMonitorExecution(executionId: string, databaseTaskId: number, subtaskId: number | null | undefined, provider: string | null, model: string | null): Promise<boolean> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      await connection.query(`SELECT chave FROM motor_configuracoes WHERE chave IN ('motor.max_workers', 'motor.max_workers_per_project') ORDER BY chave FOR UPDATE`)
      if (!await providerHasCapacity(connection, provider, 'monitor')) { await connection.rollback(); return false }
      await connection.query(
        `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
         VALUES (?, ?, ?, 'monitor', ?, ?, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 10 MINUTE))`,
        [executionId, databaseTaskId, subtaskId ?? null, provider, model]
      )
      await connection.commit()
      return true
    } catch (error) {
      await connection.rollback()
      // Falha no registro não deve bloquear a execução do monitor
      console.warn('[MonitorResolutionConsumer] Falha ao registrar execução:', error)
      return false
    } finally {
      connection.release()
    }
  }

  /**
   * Atualiza somente a coluna `model` da execução ativa do monitor. Não toca
   * heartbeat/TTL: a missão usa TTL fixo e o MonitorMissionRecoveryReconciler
   * depende dessa semântica para detectar missões órfãs.
   */
  private async updateMonitorExecutionModel(executionId: string, model: string | null): Promise<void> {
    await this.pool.query(
      'UPDATE motor_active_executions SET model=? WHERE execution_id=? AND phase=\'monitor\'',
      [model, executionId],
    )
  }

  /**
   * Remove o registro da execução do monitor de motor_active_executions.
   */
  private async unregisterMonitorExecution(executionId: string): Promise<void> {
    try {
      await this.pool.query(
        'DELETE FROM motor_active_executions WHERE execution_id = ?',
        [executionId]
      )
    } catch (error) {
      // Falha na remoção não é crítica
      console.warn('[MonitorResolutionConsumer] Falha ao remover registro:', error)
    }
  }

  /**
   * Etapa 4 — aplica o veredito do Monitor:
   * - RESOLVIDO (com worker success) → desbloqueia + TASK_UNBLOCKED + chat;
   * - PARCIALMENTE_RESOLVIDO / NAO_RESOLVIDO / resposta fora do contrato /
   *   worker sem sucesso → bloqueio permanece + chat explica o que falta.
   */
  private async applyVerdict(
    taskId: string,
    blocker: ActiveBlockerRow,
    workerSuccess: boolean,
    response: string | null,
    workerError: string | null,
    resolution: { agentId: string | null; model: string | null },
  ): Promise<void> {
    if (!workerSuccess || response == null) {
      const summary = workerError ? `Erro na execução: ${workerError.slice(0, 500)}` : 'O worker não retornou resposta.'
      await this.safePostChat(Number(blocker.tarefa_id), [
        `❌ Monitor: não foi possível resolver o bloqueio \`${blocker.block_reason}\`.`,
        summary,
        'O bloqueio permanece ativo para revisão.',
      ].join('\n'))
      await this.safeNotify(taskId, blocker.block_reason, summary, blocker.id)
      await this.safeRecord(taskId, 'monitor_resolution_kept_blocked', { blockId: blocker.id, reason: 'worker_sem_sucesso' })
      return
    }
    const verdict = parseMonitorVerdict(response)
    if (verdict.status === 'RESOLVIDO') {
      const unblocked = await this.resolveBlocker(taskId, blocker, verdict)
      await this.safePostChat(Number(blocker.tarefa_id), [
        `✅ Monitor: bloqueio \`${blocker.block_reason}\` resolvido (origem: ${verdict.origin}).`,
        verdict.chatMessage,
      ].join('\n\n'))
      await this.safeRecord(taskId, 'monitor_resolution_unblocked', {
        blockId: blocker.id, origin: verdict.origin, unblocked,
      })
      // Registro no catálogo só quando este fluxo de fato desbloqueou: corrida
      // benigna/redelivery do MESMO bloqueio (resolved_at já preenchido) não
      // duplica application nem contador (idempotência exigida em task-p2-1180).
      if (unblocked) await this.persistResolution(taskId, blocker, verdict, resolution)
      return
    }
    // PARCIALMENTE_RESOLVIDO, NAO_RESOLVIDO ou resposta não parseável:
    // conservador — o bloqueio permanece para revisão humana/outra tentativa.
    await this.safePostChat(Number(blocker.tarefa_id), [
      `⚠️ Monitor: bloqueio \`${blocker.block_reason}\` NÃO resolvido completamente (status: ${verdict.status}, origem: ${verdict.origin}).`,
      verdict.chatMessage,
      verdict.resumption ? `Retomada: ${verdict.resumption}` : null,
    ].filter(Boolean).join('\n\n'))
    await this.safeNotify(taskId, blocker.block_reason, `status=${verdict.status} origem=${verdict.origin} parseable=${verdict.parseable}. ${verdict.cause || verdict.chatMessage}`.slice(0, 1000), blocker.id)
    await this.safeRecord(taskId, 'monitor_resolution_kept_blocked', {
      blockId: blocker.id, status: verdict.status, origin: verdict.origin, parseable: verdict.parseable,
    })
  }

  /**
   * Desbloqueia gravando `resolved_at` e emitindo `TASK_UNBLOCKED` na MESMA
   * transação (atomicidade fato+evento). Retorna true se a linha foi atualizada
   * (false quando outro fluxo já havia resolvido — corrida benigna).
   */
  private async resolveBlocker(taskId: string, blocker: ActiveBlockerRow, verdict: MonitorVerdict): Promise<boolean> {
    const unblocked = createTaskUnblockedMessage({
      taskId,
      executionId: `unblock-${blocker.id}-${Date.now()}`,
      payload: {
        blockId: Number(blocker.id),
        blockReason: blocker.block_reason,
        databaseTaskId: Number(blocker.tarefa_id),
        verdictStatus: verdict.status,
        verdictOrigin: verdict.origin,
        resolvedBy: 'monitor',
      },
    })
    const connection: PoolConnection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [result] = await connection.query<ResultSetHeader>(
        'UPDATE bloqueios SET resolved_at = NOW() WHERE id = ? AND resolved_at IS NULL',
        [blocker.id],
      )
      const updated = result.affectedRows > 0
      if (updated) await insertOutboxMessage(connection, unblocked)
      await connection.commit()
      return updated
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /** Mensagem no chat da tarefa (mesmo padrão do TestRecoveryConsumer). */
  private async safePostChat(databaseTaskId: number, texto: string): Promise<void> {
    try {
      const chatText = texto.slice(0, 8000)
      const [chatInsert] = await this.pool.query<ResultSetHeader>(
        `INSERT INTO tarefa_chats (tarefa_id, role, texto, created_at) VALUES (?, 'assistant', ?, NOW())`,
        [databaseTaskId, chatText],
      )
      await this.realtime.enqueueChatMessage(databaseTaskId, {
        id: Number(chatInsert.insertId), role: 'assistant', texto: chatText,
      })
    } catch {
      // Chat nunca derruba o fluxo principal; o evento de auditoria permanece.
    }
  }

  /** Notificação humana quando o Monitor não resolve; nunca derruba o fluxo. */
  private async safeNotify(taskId: string, blockReason: string, summary: string, blockId?: number | string | null): Promise<void> {
    try {
      await this.notifier.notify({ taskId, blockReason, summary, blockId: blockId ?? null })
    } catch {
      // Notificação é melhor-esforço.
    }
  }

  /** Localiza o bloqueio ativo (resolved_at IS NULL) referente ao evento. */
  private async findActiveBlocker(taskId: string, payload: Partial<TaskBlockedPayload>): Promise<ActiveBlockerRow | null> {
    return loadActiveBlocker(this.pool, taskId, { blockId: payload.blockId, blockReason: payload.blockReason })
  }

  /**
   * Soluções conhecidas para o bloqueio (task-p2-1180). Best-effort: o catálogo
   * nunca lança; o try/catch é defesa extra — indisponível ⇒ `null` e a missão
   * segue sem o bloco ("nenhuma solução conhecida").
   */
  private async lookupKnownSolutions(blocker: ActiveBlockerRow): Promise<SolutionCatalogRow[] | null> {
    try {
      return await this.solutions.lookupSimilar({
        category: blocker.block_reason,
        termos: blocker.block_reason,
      })
    } catch (error) {
      console.warn('[MonitorResolutionConsumer] falha ao consultar catalogo de solucoes:', error instanceof Error ? error.message : String(error))
      return null
    }
  }

  /** Checa existência da linha do catálogo (SOLUCAO_UTILIZADA_ID). Nunca lança. */
  private async solutionExists(id: number): Promise<boolean> {
    try {
      const [rows] = await this.pool.query<RowDataPacket[]>(
        'SELECT id FROM motor_error_solutions WHERE id = ? LIMIT 1',
        [id],
      )
      return Array.isArray(rows) && rows.length > 0
    } catch {
      return false
    }
  }

  /**
   * Persiste a resolução no catálogo e vincula à tarefa/subtarefa
   * (task-p2-1180). Best-effort por contrato: qualquer falha (incluindo
   * exceção forçada no catálogo) é logada e jamais impede/atrasa o desbloqueio
   * já efetuado em `resolveBlocker`.
   */
  private async persistResolution(
    taskId: string,
    blocker: ActiveBlockerRow,
    verdict: MonitorVerdict,
    resolution: { agentId: string | null; model: string | null },
  ): Promise<void> {
    try {
      const erro = verdict.errorSummary || verdict.cause || blocker.block_reason
      // Decisão ANTES de registrar (subtarefa corretiva pós-deploy de
      // monitor-solucoes-contagem-reuso-1): quando SOLUCAO_UTILIZADA_ID aponta
      // para uma linha existente no catálogo, essa É a solução usada —
      // revalidado aqui contra o banco. Nesse caminho NÃO se chama
      // registerResolution: um upsert por assinatura criaria linha espúria ou
      // incrementaria outra classe quando a assinatura difere da reaplicada,
      // e causaria dupla contagem (+2 para um único bloqueio) quando coincide.
      let registered: Awaited<ReturnType<MonitorSolutionCatalog['registerResolution']>> = null
      let solutionId: number | null = null
      let usedExisting = false
      if (verdict.usedSolutionId != null && await this.solutionExists(verdict.usedSolutionId)) {
        solutionId = verdict.usedSolutionId
        usedExisting = true
      } else {
        registered = await this.solutions.registerResolution({
          erro,
          solucao: verdict.solutionSummary || verdict.correction || verdict.cause,
          causa: verdict.cause || null,
          correcao: verdict.correction || null,
          agente: resolution.agentId,
          modelo: resolution.model,
          category: blocker.block_reason,
          task_id: taskId,
          subtask_id: blocker.subtarefa_id,
          block_reason: blocker.block_reason,
          block_event_id: blocker.id,
        })
        solutionId = registered?.solution_id ?? null
      }
      if (solutionId == null || !Number.isInteger(solutionId) || solutionId <= 0) return
      const appliedBlockEventId = parseNullableNumericId(blocker.id) ?? undefined
      // Subtarefa 2 da tarefa monitor-solucoes-contagem-reuso-1 + correção pós-deploy:
      // no caminho de REUSO (registerResolution pulado acima) a linha reaplicada é quem
      // ganha o incremento — não uma nova linha nem a assinatura da resolução atual.
      // O incremento roda ANTES do INSERT da aplicação porque a dedupe do catálogo consulta
      // `motor_solution_applications` pelo par `(solution_id, applied_block_event_id)`:
      // depois do INSERT essa checagem sempre encontraria o próprio par recém-inserido e o
      // UPDATE do resolved_count ficaria inalcançável. Redelivery do MESMO block_event_id
      // não conta duas vezes (a segunda entrega vê o par gravado na primeira). Best-effort.
      if (usedExisting && typeof this.solutions.recordReapplicationCount === 'function') {
        try {
          await this.solutions.recordReapplicationCount({ solution_id: solutionId, block_event_id: blocker.id })
        } catch {
          // Nunca transforma um reuso já registrado em falha visível ao desbloqueio.
        }
      }
      const applied = await this.solutions.recordApplication({
        solution_id: solutionId,
        // Trilha de dedupe do incremento de reuso por bloqueio (migration 0015). Persistida em toda aplicação; sem ela um redelivery não tem chave confiável para deduplicar.
        applied_block_event_id: appliedBlockEventId,
        task_id: taskId,
        subtask_id: blocker.subtarefa_id,
        used_existing: usedExisting,
        agente: resolution.agentId,
        modelo: resolution.model,
        note: `bloqueio=${blocker.block_reason} blockId=${blocker.id}${verdict.usedSolutionId != null ? ` solucao_utilizada_id=${verdict.usedSolutionId}` : ''}`,
      })
      if (!applied) return
      const signature = registered?.signature ?? normalizeErrorSignature(erro)
      await this.safeRecord(taskId, 'monitor_solution_recorded', { solutionId, usedExisting, signature })
      // Subtarefa 7 (task-p2-1180): linha curta de resolução no chat da tarefa
      // com o resumo da solução registrada e âncora para a tela Erros e
      // Soluções. Melhor-esforço: ausência do método ou falha do notificador
      // jamais transformam um registro bem-sucedido em bloqueio.
      if (typeof this.notifier.notifyResolution === 'function') {
        try {
          await this.notifier.notifyResolution({
            taskId,
            solutionId,
            solutionSummary: verdict.solutionSummary || verdict.correction || verdict.cause || '',
            errorSummary: erro,
            usedExisting,
            blockId: blocker.id,
            agent: resolution.agentId,
            model: resolution.model,
          })
        } catch {
          // Notificação de resolução é melhor-esforço (mesma política do safeNotify).
        }
      }
    } catch (error) {
      // Registro jamais bloqueia o desbloqueio (contrato da subtarefa 3).
      console.warn('[MonitorResolutionConsumer] falha ao registrar solucao (best-effort):', error instanceof Error ? error.message : String(error))
    }
  }

  private async loadContext(taskId: string): Promise<TaskContextRow | null> {
    const [rows] = await this.pool.query<TaskContextRow[]>(
      `SELECT t.id AS database_task_id, COALESCE(NULLIF(t.external_id,''), CAST(t.id AS CHAR)) AS task_id,
              t.titulo, t.projeto_id, pc.slug AS project_slug, pmc.repo_path, pmc.branch_trabalho,
              t.funcionalidade_id, fn.slug AS funcionalidade_slug,
              pmc.build_command, pmc.unit_test_command,
              COALESCE(NULLIF(a.openclaw_agent_id,''), 'biblioteca-global') AS agent_id, t.paused_at
         FROM tarefas t
         JOIN projetos_captados pc ON pc.id = t.projeto_id
         JOIN projeto_motor_config pmc ON pmc.projeto_id = t.projeto_id
         LEFT JOIN funcionalidades fn ON fn.id = t.funcionalidade_id
         LEFT JOIN agentes a ON a.id = pc.agente_id
        WHERE ${taskWhere(taskId)} LIMIT 1`,
      taskParamsFor(taskId),
    )
    return rows[0] ?? null
  }

  /** Cadeia de modelos MONITOR do projeto (mesma fonte do TestRecoveryConsumer). */
  private async monitorModels(projectSlug: string): Promise<string[]> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { model: string }>>(
      `SELECT model FROM project_model_selection WHERE project_slug=? AND tipo='MONITOR' AND enabled=1 ORDER BY ordem`,
      [projectSlug],
    )
    return rows.map(row => String(row.model)).filter(Boolean)
  }

  private async monitorProvider(projectSlug: string): Promise<string | null> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { provider: string | null; model: string }>>(
      `SELECT provider, model FROM project_model_selection WHERE project_slug=? AND tipo='MONITOR' AND enabled=1 ORDER BY ordem LIMIT 1`, [projectSlug],
    )
    if (rows[0]?.provider) return String(rows[0].provider)
    const model = String(rows[0]?.model ?? '')
    const slash = model.indexOf('/')
    return slash > 0 ? model.slice(0, slash) : null
  }

  /** Branches de trabalho das subtarefas (contexto para o prompt). */
  private async devBranches(databaseTaskId: number): Promise<string> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { workspace_branch: string }>>(
      `SELECT DISTINCT workspace_branch FROM subtarefas
        WHERE tarefa_id = ? AND workspace_branch IS NOT NULL AND workspace_branch <> ''
        ORDER BY workspace_branch`,
      [databaseTaskId],
    )
    return rows.map(row => String(row.workspace_branch)).join('\n')
  }

  private resolveProbeConsole(): Pick<AnalystConsole, 'getSessionStatus'> | null {
    if (this.probeConsole && typeof this.probeConsole.getSessionStatus === 'function') {
      return this.probeConsole
    }
    const candidate = this.consoleApi as Partial<AnalystConsole> | null | undefined
    if (candidate && typeof candidate.getSessionStatus === 'function') {
      return candidate as Pick<AnalystConsole, 'getSessionStatus'>
    }
    return null
  }

  private async hasPreviousMissionStart(databaseTaskId: number, blockId: number): Promise<boolean> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { id: number }>>(
        `SELECT id FROM tarefa_eventos
          WHERE tarefa_id = ?
            AND evento = 'monitor_resolution_started'
            AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.blockId')) = ?
          LIMIT 1`,
        [databaseTaskId, String(blockId)],
      )
      return Array.isArray(rows) && rows.length > 0
    } catch {
      return false
    }
  }

  private async tryRescueOrAwaitExistingSession(
    probeApi: Pick<AnalystConsole, 'getSessionStatus'>,
    taskId: string,
    context: TaskContextRow,
    blocker: ActiveBlockerRow,
    models: string[],
  ): Promise<'handled' | 'none'> {
    for (const model of models) {
      const sessionKey = buildMonitorSessionKey(model, context.task_id, blocker.id)
      let status
      try {
        status = await probeApi.getSessionStatus({ sessionId: '', sessionKey, agentId: context.agent_id })
      } catch {
        continue
      }
      if (status?.isComplete && status.lastResponse && (/::DONE::/i.test(status.lastResponse) || parseMonitorVerdict(status.lastResponse).parseable)) {
        await this.safeRecord(taskId, 'monitor_resolution_rescued_done', {
          blockId: blocker.id,
          sessionKey,
          model,
        })
        await this.safeRecord(taskId, 'monitor_resolution_finished', {
          blockId: blocker.id,
          blockReason: blocker.block_reason,
          success: true,
          attempts: 0,
          model,
          error: null,
          response: String(status.lastResponse).slice(0, 4000),
          rescuedFromExistingSession: true,
        })
        await this.applyVerdict(taskId, blocker, true, status.lastResponse, null, {
          agentId: context.agent_id ?? null,
          model,
        })
        return 'handled'
      }
      if (status?.laneBusy === true) {
        await this.safeRecord(taskId, 'monitor_resolution_deferred_alive', {
          blockId: blocker.id,
          sessionKey,
          model,
        })
        return 'handled'
      }
    }
    return 'none'
  }

  private async safeRecord(taskId: string, evento: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.events.record(taskId, evento, 'motor', payload)
    } catch {
      // Auditoria nunca derruba o fluxo principal (contrato do TaskEventSink).
    }
  }
}

function payloadExcerpt(blocker: ActiveBlockerRow): string | null {
  return blocker.block_excerpt != null ? String(blocker.block_excerpt) : null
}

/**
 * Injeta as soluções conhecidas na missão: substitui o marcador
 * `{solucoes_conhecidas}` quando o template o traz; sem marcador e com
 * resultados, acrescenta o bloco ao final. Lista: id | erro | solucao | nº de
 * resoluções (padrão exigido na especificação da subtarefa 3).
 */
function renderKnownSolutions(text: string, rows: SolutionCatalogRow[] | null): string {
  const hasMarker = text.includes('{solucoes_conhecidas}')
  if (!rows || rows.length === 0) {
    return hasMarker ? text.split('{solucoes_conhecidas}').join('Nenhuma solução conhecida registrada.') : text
  }
  const lines = rows.map(row =>
    `- #${row.id} | ${oneLine(row.error_summary, 160)} | ${oneLine(row.solution_summary, 240)} | resolucoes: ${Number(row.resolved_count ?? 0)}`,
  )
  const block = [
    'SOLUÇÕES CONHECIDAS (catálogo do Monitor — confira se alguma se aplica antes de agir; se usar uma, informe SOLUCAO_UTILIZADA_ID no veredito):',
    ...lines,
  ].join('\n')
  if (hasMarker) return text.split('{solucoes_conhecidas}').join(block)
  return `${text}\n\n${block}`
}

function oneLine(value: unknown, max: number): string {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

function taskWhere(taskId: string): string {
  return /^\d+$/.test(taskId) ? '(t.external_id = ? OR CAST(t.id AS CHAR) = ?)' : 't.external_id = ?'
}

function taskParamsFor(taskId: string): unknown[] {
  return /^\d+$/.test(taskId) ? [taskId, taskId] : [taskId]
}
