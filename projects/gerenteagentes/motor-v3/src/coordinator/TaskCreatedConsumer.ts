import { randomUUID } from 'node:crypto'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { OperationLogger } from '../commands/index.js'
import { createQueueMessage, insertOutboxMessage, type QueueMessage } from '../queue/index.js'
import type { TaskEventSink } from './TaskEventRecorder.js'

/** Tipo de comando consumido por este consumidor (contrato estático). */
export const TASK_CREATED_COMMAND_TYPE = 'TASK_CREATED'

/** Estado canônico de entrada da tarefa no pipeline de análise. */
interface CreatedTaskState {
  taskKey: string
  paused: boolean
  terminalStatus: string | null
  analysisStarted: boolean
  subtaskCount: number
}

/**
 * Consumidor idempotente de `TASK_CREATED` (task-p2-1243, subtarefa 3 —
 * incidente da tarefa 1247/deployfix-deploy-2672f9f9, 2026-12-09).
 *
 * REGRA DE PROJETO (documentada em `TaskEnqueuedConsumer`): nenhuma mensagem
 * de comando pode ser despachada sem consumidor. `TASK_CREATED` era publicado
 * pelos fluxos de correção de deploy (GF12/GF13/GF14/GF15, DeployRepository,
 * PostDeployVerifier, VerificationRouting) e caía no no-op silencioso do
 * QueueConsumer — marcado `completed` sem nunca gerar efeito observável.
 *
 * Este consumidor dá destinatário vivo ao comando:
 * - auditou: `motor_operation_log` por entrega + evento `task_created` em
 *   `tarefa_eventos` (alimenta o operational-feed — nunca silêncio);
 * - garante entrada: se a análise ainda não começou e não há resume pendente
 *   no outbox, faz a ponte para `TASK_RESUME_REQUESTED` (caminho canônico do
 *   v3, same padrão do bridge de `TASK_ENQUEUED`);
 * - respeita gates humanos: tarefa pausada/terminal NUNCA é destravada por
 *   este consumidor (pausa é sinal humano; o caminho é a API/scan).
 *
 * Idempotência (redelivery/retry não duplicam efeitos):
 * - ponte pulada quando já existe `TASK_RESUME_REQUESTED` pendente no outbox
 *   (o emissor do deployfix publica resume junto do TASK_CREATED);
 * - ponte pulada quando a análise já iniciou ou a tarefa já tem subtarefas;
 * - duplicatas que escapem caem nas guardas explícitas do TaskCoordinator
 *   (paused, terminal, claim de análise) — nunca iniciam duas análises.
 */
/** Configuração do consumidor (task-p2-1382). */
export interface TaskCreatedConsumerConfig {
  /** Idade mínima de uma linha pending para ser considerada PRESA e não suprimir a ponte. Default: 5 minutos. */
  stuckThresholdMs?: number
}

const OUTBOX_STUCK_THRESHOLD_MS_DEFAULT = 5 * 60_000

export class TaskCreatedConsumer {
  private readonly stuckThresholdMs: number

  constructor(
    private readonly pool: Pool,
    private readonly logger?: OperationLogger,
    private readonly taskEvents?: TaskEventSink,
    private readonly destinationQueue = 'motor.commands',
    config?: TaskCreatedConsumerConfig,
  ) {
    this.stuckThresholdMs = Math.max(0, config?.stuckThresholdMs ?? OUTBOX_STUCK_THRESHOLD_MS_DEFAULT)
  }

  async handle(message: QueueMessage): Promise<void> {
    if (message.type !== TASK_CREATED_COMMAND_TYPE) return
    const operationId = randomUUID()
    // Sequência fixa por caminho (received=1; primeiro passo pós-carga=2;
    // decisão→2/ação→3/conclusão→4 no caminho de ponte).
    await this.log(operationId, 1, 'received', 'executed', message)

    const task = await this.loadTask(message.taskId)
    if (!task) {
      await this.log(operationId, 2, 'rejected', 'rejected', message, { reasonCode: 'task_not_found' })
      return
    }

    const skipReason = this.skipReason(task)
    if (skipReason) {
      await this.log(operationId, 2, 'completed', 'skipped', message, {
        reasonCode: skipReason,
        result: { bridged: false },
      })
      await this.recordEvent(message.taskId, message.messageId, false, skipReason)
      return
    }

    const pendingResume = await this.hasPendingCommand(task.taskKey, 'TASK_RESUME_REQUESTED')
    if (pendingResume) {
      // Redelivery ou emissão conjunta (deployfix publica resume junto):
      // o comando canônico de retomada já está na fila.
      await this.log(operationId, 2, 'completed', 'skipped', message, {
        reasonCode: 'resume_already_pending',
        result: { bridged: false },
      })
      await this.recordEvent(message.taskId, message.messageId, false, 'resume_already_pending')
      return
    }

    await this.log(operationId, 2, 'decision', 'executed', message, {
      result: { actionCode: 'bridge_to_task_resume', reason: 'task_created_bridge' },
    })
    const resume = createQueueMessage({
      type: 'TASK_RESUME_REQUESTED',
      taskId: message.taskId,
      executionId: `created-resume-${message.messageId}`,
      correlationId: message.correlationId ?? message.messageId,
      causationId: message.messageId,
      payload: { reason: 'task_created_bridge', sourceMessageId: message.messageId },
    })
    // Falha na inserção do outbox propaga para o QueueConsumer (retry/DLQ):
    // a ponte é o efeito durável deste comando e não pode ser perdida em
    // silêncio.
    await insertOutboxMessage(this.pool, resume, this.destinationQueue)
    await this.log(operationId, 3, 'action', 'succeeded', message, {
      primitiveCode: 'bridge_task_created_to_resume',
      result: { resumeMessageId: resume.messageId },
    })
    await this.recordEvent(message.taskId, message.messageId, true, 'task_created_bridge')
    console.log(
      `[Motor v3] TASK_CREATED consumido: task=${message.taskId} → TASK_RESUME_REQUESTED (reason=task_created_bridge, messageId=${resume.messageId})`,
    )
    await this.log(operationId, 4, 'completed', 'executed', message, { result: { bridged: true } })
  }

  /** Motivo de skip (nunca destrava gate humano); null = elegível à ponte. */
  private skipReason(task: CreatedTaskState): string | null {
    if (task.paused) return 'task_paused'
    if (task.terminalStatus) return 'task_terminal'
    if (task.analysisStarted || task.subtaskCount > 0) return 'pipeline_already_started'
    return null
  }

  /** Chave canônica da tarefa + estado de entrada no pipeline. */
  private async loadTask(taskId: string): Promise<CreatedTaskState | null> {
    const numeric = /^\d+$/.test(taskId)
    const [rows] = await this.pool.query<Array<RowDataPacket & {
      id: number
      external_id: string | null
      paused_at: unknown
      analysis_started_at: unknown
      subtasks: number | string
      terminal_status: string | null
    }>>(
      numeric
        ? `SELECT t.id, t.external_id, t.paused_at, f.analysis_started_at,
                  (SELECT COUNT(*) FROM subtarefas s WHERE s.tarefa_id = t.id) AS subtasks,
                  f.terminal_status
             FROM tarefas t
             LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
            WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ?
            LIMIT 1`
        : `SELECT t.id, t.external_id, t.paused_at, f.analysis_started_at,
                  (SELECT COUNT(*) FROM subtarefas s WHERE s.tarefa_id = t.id) AS subtasks,
                  f.terminal_status
             FROM tarefas t
             LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
            WHERE t.external_id = ?
            LIMIT 1`,
      numeric ? [taskId, taskId] : [taskId],
    )
    const row = rows[0]
    if (!row) return null
    return {
      taskKey: String(row.external_id ?? row.id),
      paused: row.paused_at != null,
      terminalStatus: row.terminal_status == null ? null : String(row.terminal_status),
      analysisStarted: row.analysis_started_at != null,
      subtaskCount: Number(row.subtasks ?? 0),
    }
  }

  /**
   * Verifica se já existe comando do tipo pendente (não publicado) no outbox
   * para a mesma tarefa — proteção de idempotência contra redelivery.
   *
   * task-p2-1382 (subtarefa 1): linhas pending cuja idade já ultrapassou
   * `stuckThresholdMs` NÃO contam como "em andamento" — a mensagem presa não deve
   * suprimir a ponte TASK_CREATED→TASK_RESUME_REQUESTED. O re-drive da linha
   * presa é responsabilidade do OutboxStuckReconciler; aqui apenas deixamos de
   * tratá-la como deduplicação válida enquanto estiver além do limiar.
   */
  private async hasPendingCommand(taskKey: string, type: string): Promise<boolean> {
    if (this.stuckThresholdMs <= 0) return this.hasAnyPendingCommand(taskKey, type)
    const thresholdSec = Math.floor(this.stuckThresholdMs / 1000)
    const [rows] = await this.pool.query<Array<RowDataPacket & { total: number | string }>>(
      `SELECT COUNT(*) AS total
         FROM motor_outbox o
        WHERE o.type = ?
          AND o.status = 'pending'
          AND TIMESTAMPDIFF(SECOND, COALESCE(o.updated_at, o.created_at), NOW()) < ?
          AND (
            o.task_id COLLATE utf8mb4_unicode_ci = ? COLLATE utf8mb4_unicode_ci
            OR o.task_id COLLATE utf8mb4_unicode_ci = CAST(
              (SELECT id FROM tarefas WHERE external_id = ? COLLATE utf8mb4_unicode_ci LIMIT 1)
              AS CHAR CHARACTER SET utf8mb4
            ) COLLATE utf8mb4_unicode_ci
          )`,
      [type, thresholdSec, taskKey, taskKey],
    )
    return Number(rows[0]?.total ?? 0) > 0
  }

  /** Conta QUALQUER linha pending sem filtro de idade — comportamento anterior. */
  private async hasAnyPendingCommand(taskKey: string, type: string): Promise<boolean> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { total: number | string }>>(
      `SELECT COUNT(*) AS total
         FROM motor_outbox o
        WHERE o.type = ?
          AND o.status = 'pending'
          AND (
            o.task_id COLLATE utf8mb4_unicode_ci = ? COLLATE utf8mb4_unicode_ci
            OR o.task_id COLLATE utf8mb4_unicode_ci = CAST(
              (SELECT id FROM tarefas WHERE external_id = ? COLLATE utf8mb4_unicode_ci LIMIT 1)
              AS CHAR CHARACTER SET utf8mb4
            ) COLLATE utf8mb4_unicode_ci
          )`,
      [type, taskKey, taskKey],
    )
    return Number(rows[0]?.total ?? 0) > 0
  }

  /** Auditoria best-effort em `tarefa_eventos` (nunca derruba o consumo). */
  private async recordEvent(taskId: string, messageId: string, bridged: boolean, reason: string): Promise<void> {
    if (!this.taskEvents) return
    try {
      await this.taskEvents.record(taskId, 'task_created', 'motor', {
        messageId,
        bridged,
        bridgeCommand: bridged ? 'TASK_RESUME_REQUESTED' : null,
        reason,
      })
    } catch (error) {
      console.warn(
        `[TaskCreatedConsumer] falha ao registrar evento task_created da tarefa ${taskId}:`,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  private async log(operationId: string, sequence: number, phase: 'received' | 'decision' | 'action' | 'primitive' | 'completed' | 'failed' | 'rejected', outcome: 'pending' | 'executed' | 'skipped' | 'rejected' | 'succeeded' | 'failed', message: QueueMessage, extra: Omit<Parameters<OperationLogger['append']>[0], 'operationId' | 'sequence' | 'phase' | 'outcome' | 'messageId' | 'messageType' | 'correlationId' | 'causationId' | 'taskId'> = {}): Promise<void> {
    if (!this.logger) return
    await this.logger.append({ operationId, sequence, phase, outcome, messageId: message.messageId, messageType: message.type, correlationId: message.correlationId, causationId: message.causationId, taskId: message.taskId, ...extra })
  }
}
