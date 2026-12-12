import { randomUUID } from 'node:crypto'
import type { QueueMessage } from '../queue/QueueMessage.js'
import type { OperationLogger } from '../commands/OperationLogger.js'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import { DEPLOY_DRAIN_MODE_EVENT } from '../deploy/DeployDiagnostics.js'
import { MySqlDevelopmentExecutionRepository } from './DevelopmentExecutionRepository.js'

export const TASK_READY_FOR_PROGRAMMING = 'TASK_READY_FOR_PROGRAMMING'

/**
 * Porta de trava vista pelo claim. `getDeployLockOwner` é opcional (doubles
 * legados): quando presente, permite que a PRÓPRIA tarefa urgente passe pelo
 * gate com sua lock ativa — sem isso, uma reentrega de TASK_READY após crash
 * no meio da lane requeue-aria para sempre contra a própria trava (a subtarefa
 * fica `running` e o sweeper de locks órfãs não libera enquanto `running`).
 */
interface DevelopmentClaimLockPort {
  isDeployLocked(): Promise<boolean>
  requeueForDeployRetry(message: QueueMessage, reason: string): Promise<void>
  getDeployLockOwner?(): Promise<string | null>
}

/** Consome o fim da análise e transforma-o no primeiro comando de execução. */
export class DevelopmentExecutionConsumer {
  private readonly deployLock?: DevelopmentClaimLockPort

  constructor(
    private readonly repository: MySqlDevelopmentExecutionRepository,
    private readonly operationLogger?: OperationLogger,
    deployLock?: DevelopmentClaimLockPort,
    // task-p2-1272/2122: espelho canônico no chat da tarefa das retenções de
    // claim produzidas pelo dreno novo (deploy_swap/deploy_drain). Opcional:
    // chamadores/testes antigos continuam válidos; nunca trava o claim.
    private readonly taskEvents?: TaskEventSink,
  ) {
    this.deployLock = deployLock
  }

  async handle(message: QueueMessage): Promise<void> {
    if (message.type !== TASK_READY_FOR_PROGRAMMING) return

    // Deploy atômico: verifica se o lock de deploy está ativo antes de reservar subtarefa.
    // Se locked, loga 'deploy_in_progress' e reenfileira com delay de 30s.
    if (this.deployLock) {
      const locked = await this.deployLock.isDeployLocked()
      if (locked) {
        const owner = await this.deployLock.getDeployLockOwner?.() ?? null
        if (owner !== `urgente-${message.taskId}`) {
          const operationId = randomUUID()
          await this.operationLogger?.append({
            operationId, sequence: 1, phase: 'rejected', outcome: 'skipped',
            messageId: message.messageId, messageType: message.type,
            correlationId: message.correlationId, causationId: message.causationId,
            taskId: message.taskId, reasonCode: 'deploy_in_progress',
          })
          await this.deployLock.requeueForDeployRetry(message, 'deploy_in_progress')
          return
        }
        // Reentrega da própria urgente: o claim adiante é seguro — a lane é
        // idempotente (lease vivo guarda duplicata; acquire reentrante).
      }
    }

    const operationId = randomUUID()
    await this.operationLogger?.append({
      operationId, sequence: 1, phase: 'received', outcome: 'executed',
      messageId: message.messageId, messageType: message.type,
      correlationId: message.correlationId, causationId: message.causationId,
      taskId: message.taskId,
    })

    const reserved = await this.repository.reserveNextSubtask(message.taskId, message)
    if (!reserved) {
      await this.operationLogger?.append({
        operationId, sequence: 2, phase: 'rejected', outcome: 'skipped',
        messageId: message.messageId, messageType: message.type,
        correlationId: message.correlationId, causationId: message.causationId,
        taskId: message.taskId, reasonCode: 'no_eligible_subtask',
      })
      return
    }
    if ('kind' in reserved && reserved.kind === 'capacity_waiting') {
      await this.operationLogger?.append({
        operationId, sequence: 2, phase: 'rejected', outcome: 'skipped',
        messageId: message.messageId, messageType: message.type,
        correlationId: message.correlationId, causationId: message.causationId,
        taskId: message.taskId, reasonCode: reserved.reason,
        result: { queue: 'motor_execution_wait_queue' },
      })
      // task-p2-1272/2122: retenção pelo portão de dreno/swap ganha motivo
      // canônico no chat (DEPLOY_DRAIN_MODE), não só no operation log.
      if (reserved.reason === 'deploy_swap' || reserved.reason === 'deploy_drain') {
        try {
          await this.taskEvents?.record(message.taskId, DEPLOY_DRAIN_MODE_EVENT, 'motor', {
            mode: reserved.reason === 'deploy_swap' ? 'swap-window' : 'legacy-drain',
            action: 'claim_held', reasonCode: reserved.reason, phase: 'development',
          })
        } catch { /* chat é melhor-esforço: jamais derruba o claim */ }
      }
      return
    }
    if ('kind' in reserved && reserved.kind === 'task_completed') {
      // Camada B do invariante de conclusão: a tarefa tinha todas as subtarefas
      // finais sem terminal_status (escrita externa/bypass) e foi reconciliada.
      await this.operationLogger?.append({
        operationId, sequence: 2, phase: 'primitive', outcome: 'succeeded',
        messageId: message.messageId, messageType: message.type,
        correlationId: message.correlationId, causationId: message.causationId,
        taskId: message.taskId,
        primitiveCode: 'complete_task_by_reconciliation',
        result: { nextMessageId: reserved.message.messageId, nextMessageType: reserved.message.type },
      })
      await this.operationLogger?.append({
        operationId, sequence: 3, phase: 'completed', outcome: 'succeeded',
        messageId: message.messageId, messageType: message.type,
        correlationId: message.correlationId, causationId: message.causationId,
        taskId: message.taskId,
        result: { reason: 'reconciled_completion', nextMessageType: reserved.message.type },
      })
      return
    }
    if (!('subtaskId' in reserved)) return

    await this.operationLogger?.append({
      operationId, sequence: 2, phase: 'primitive', outcome: 'succeeded',
      messageId: message.messageId, messageType: message.type,
      correlationId: message.correlationId, causationId: message.causationId,
      taskId: message.taskId, subtaskId: reserved.subtaskId,
      primitiveCode: 'claim_subtask_atomic',
      result: { seq: reserved.seq, executionId: reserved.message.executionId },
    })
    await this.operationLogger?.append({
      operationId, sequence: 3, phase: 'completed', outcome: 'succeeded',
      messageId: message.messageId, messageType: message.type,
      correlationId: message.correlationId, causationId: message.causationId,
      taskId: message.taskId, subtaskId: reserved.subtaskId,
      result: { nextMessageId: reserved.message.messageId, nextMessageType: reserved.message.type, seq: reserved.seq },
    })
  }
}
