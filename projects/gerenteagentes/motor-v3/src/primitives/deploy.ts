/**
 * Primitivas de deploy (D4a — AUDITORIA-CATALOGO-EVENTOS-REACOES §3/§7).
 *
 * O bloqueio/isolamento de lote vivia exclusivamente em chamadas diretas do
 * DeployRepository (blockTask, blockBatchForMergeConflict, isolateGateFailureMembers).
 * Aqui essas gravações ganham identidade de catálogo (`motor_primitives`:
 * `deploy_block_task`, `deploy_block_batch`, `deploy_isolate_gate_members`) como
 * wrappers finos sobre os métodos existentes — nenhuma SQL é reescrita.
 *
 * Registro em start.ts via `registerDeployPrimitives` com repositório de late-binding:
 * o `DeployRepository` só nasce junto da fila (MOTOR_QUEUE_ENABLED), e o holder
 * permite que `validateCatalogPrimitives` da boot nunca veja divergência.
 */
import type { PrimitiveResult } from './types.js'
import type { MotorContext } from '../shared/context.js'
import type { ActionExecutor } from '../executor/ActionExecutor.js'

interface BlockBatchParams {
  batchId: string
  conflictData: {
    baseBranch: string
    taskBranch: string
    baseCommit: string
    taskCommit: string
    mergeBaseCommit: string
    conflictFiles: string[]
    command: string
  }
  source: unknown
}

interface IsolateGateParams {
  batchId: string
  culprits: Array<{ databaseTaskId: number; taskId: string }>
  reason: string
  excerpt: string
  evidence: Array<{ databaseTaskId: number; evidencePath: string; memberFile: string }>
  source: unknown
}

/** Superfície do DeployRepository consumida pelas primitivas (testável com fake). */
export interface DeployPrimitiveRepository {
  blockTask(taskId: string, reason: string, detail: string, source?: unknown): Promise<void>
  hasActiveBloqueio(databaseTaskId: number, blockReason: string): Promise<boolean>
  blockBatchForMergeConflict(
    batchId: string,
    conflictData: BlockBatchParams['conflictData'],
    source: never,
    options?: { governedRouted?: boolean },
  ): Promise<void>
  isolateGateFailureMembers(
    params: IsolateGateParams & { governedRouted?: boolean },
  ): Promise<{ isolated: number; recomposed: number }>
}

export interface DeployPrimitiveDeps {
  /** Late binding: resolvido no momento da execução (boot sem fila não quebra). */
  getRepository: () => DeployPrimitiveRepository | null
  logger?: { warn(message: string, meta?: Record<string, unknown>): void }
}

function readMetadata(context: MotorContext): Record<string, unknown> {
  return (context.metadata ?? {}) as Record<string, unknown>
}

/**
 * Cria as 3 primitivas nomeadas do domínio deploy. Os dados operacionais
 * (batchId, conflictData, culprits, source) vêm do `metadata` do contexto
 * governado — quem emite o evento é obrigado a carregá-lo (os pontos do
 * DeployRepository fazem exatamente isso).
 */
export function createDeployPrimitives(deps: DeployPrimitiveDeps): Array<{ code: string; handler: (context: MotorContext, params?: Record<string, unknown>) => Promise<PrimitiveResult> }> {
  const deployBlockTask = {
    code: 'deploy_block_task',
    handler: async (context: MotorContext): Promise<PrimitiveResult> => {
      const repository = deps.getRepository()
      if (!repository) return { success: false, message: 'deploy_block_task: repositório de deploy indisponível (fila desligada)' }
      const metadata = readMetadata(context)
      const reason = String(metadata.blockReason ?? metadata.code ?? 'deploy_batch_blocked')
      const detail = String(metadata.blockDetail ?? context.errorMessage ?? 'Falha definitiva no lote de deploy')
      type BlockedTask = { taskId: string; databaseTaskId: number | null }
      const blockedTasks: BlockedTask[] = Array.isArray(metadata.blockedTasks)
        ? (metadata.blockedTasks as Array<Record<string, unknown>>).map(row => ({
            taskId: String(row.taskId ?? ''),
            databaseTaskId: row.databaseTaskId === undefined || row.databaseTaskId === null ? null : Number(row.databaseTaskId),
          })).filter(task => task.taskId)
        : [{ taskId: String(metadata.taskId ?? context.taskId), databaseTaskId: null }]
      try {
        const blocked: string[] = []
        const deduped: string[] = []
        for (const task of blockedTasks) {
          // Dedupe: o bloqueio do lote pode ser atômico à transação que falhou o
          // batch (completeBatch); a primitiva nunca grva segunda linha ativa.
          if (task.databaseTaskId !== null && await repository.hasActiveBloqueio(task.databaseTaskId, reason)) {
            deduped.push(task.taskId)
            continue
          }
          await repository.blockTask(task.taskId, reason, detail)
          blocked.push(task.taskId)
        }
        return { success: true, data: { blocked, deduped, reason } }
      } catch (error) {
        return { success: false, message: `deploy_block_task falhou: ${error instanceof Error ? error.message : String(error)}` }
      }
    },
  }

  const deployBlockBatch = {
    code: 'deploy_block_batch',
    handler: async (context: MotorContext): Promise<PrimitiveResult> => {
      const repository = deps.getRepository()
      if (!repository) return { success: false, message: 'deploy_block_batch: repositório de deploy indisponível (fila desligada)' }
      const metadata = readMetadata(context)
      const batchId = String(metadata.batchId ?? '')
      const conflictData = metadata.conflictData as BlockBatchParams['conflictData'] | undefined
      const source = metadata.source as BlockBatchParams['source'] | undefined
      if (!batchId || !conflictData || !source) {
        return { success: false, message: 'deploy_block_batch: metadata incompleto (exige batchId, conflictData e source)' }
      }
      try {
        // governedRouted=true: o catálogo já decidiu esta gravação — o wrapper
        // entra direto no caminho de escrita sem reemitir o evento (sem loop).
        await repository.blockBatchForMergeConflict(batchId, conflictData, source as never, { governedRouted: true })
        return { success: true, data: { batchId } }
      } catch (error) {
        return { success: false, message: `deploy_block_batch falhou: ${error instanceof Error ? error.message : String(error)}` }
      }
    },
  }

  const deployIsolateGateMembers = {
    code: 'deploy_isolate_gate_members',
    handler: async (context: MotorContext): Promise<PrimitiveResult> => {
      const repository = deps.getRepository()
      if (!repository) return { success: false, message: 'deploy_isolate_gate_members: repositório de deploy indisponível (fila desligada)' }
      const metadata = readMetadata(context)
      const params = metadata.isolationParams as (IsolateGateParams & { governedRouted?: boolean }) | undefined
      if (!params || !params.batchId || !Array.isArray(params.culprits) || !params.source) {
        return { success: false, message: 'deploy_isolate_gate_members: metadata.isolationParams incompleto' }
      }
      try {
        const outcome = await repository.isolateGateFailureMembers({ ...params, governedRouted: true })
        return { success: true, data: { batchId: params.batchId, ...outcome } }
      } catch (error) {
        return { success: false, message: `deploy_isolate_gate_members falhou: ${error instanceof Error ? error.message : String(error)}` }
      }
    },
  }

  return [deployBlockTask, deployBlockBatch, deployIsolateGateMembers]
}

/** Registra as primitivas de deploy no executor (boot as espera via holder late-bound). */
export function registerDeployPrimitives(executor: ActionExecutor, deps: DeployPrimitiveDeps): void {
  for (const primitive of createDeployPrimitives(deps)) {
    executor.registerPrimitive(primitive.code, primitive.handler)
  }
}
