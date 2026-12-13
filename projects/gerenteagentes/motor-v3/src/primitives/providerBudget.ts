/**
 * Primitivas de capacidade/orçamento (D1 + D2 — AUDITORIA-CATALOGO-EVENTOS-REACOES §3,
 * subtarefa 2151, seed migration 0131).
 *
 * O bloqueio por `provider_config_unresolved` vivia só no SQL de
 * `execution/ProviderConfigBlock.ts`, e o bloqueio por parede de orçamento
 * (`development_budget_exhausted`, regra MEMORY 2026-12-12) só na chamada direta
 * de `blockIncompleteDevelopmentSession` no reconciler. Aqui essas gravações
 * ganham identidade de catálogo (`motor_primitives`: `provider_config_block`,
 * `dev_budget_block`) como wrappers finos sobre os escritores existentes —
 * nenhuma SQL é reescrita.
 *
 * Diferente das primitivas de deploy (2150), `provider_config_block` prefere a
 * `connection` carregada no metadata: o ponto de emissão vive MEIO de uma
 * transação de claim/reserva, e o bloqueio governado precisa commitar junto dos
 * demais efeitos da fase (paridade exata com o caminho legado). Sem connection
 * (uso isolado/teste), abre conexão própria e gerencia a transação.
 *
 * Registro em start.ts via `registerProviderBudgetPrimitives`; o repositório DEV
 * (para `dev_budget_block`) é late-bound — nasce junto da fila.
 */
import type { Pool, PoolConnection } from 'mysql2/promise'
import type { PrimitiveResult } from './types.js'
import type { MotorContext } from '../shared/context.js'
import type { ActionExecutor } from '../executor/ActionExecutor.js'
import { recordProviderConfigUnresolvedBlock } from '../execution/ProviderConfigBlock.js'
import type { RealtimeMutationBoundary } from '../realtime/RealtimeMutationBoundary.js'

/** Superfície do MySqlDevelopmentExecutionRepository consumida pela primitiva D2. */
export interface DevBudgetPrimitiveRepository {
  blockIncompleteDevelopmentSession(
    taskId: string,
    subtaskId: number,
    executionId: string,
    reason: string,
  ): Promise<void>
}

export interface ProviderBudgetPrimitiveDeps {
  /** Pool para o caminho sem conexão de chamada e para `chat_notify` (fallback). */
  pool?: Pool | null
  /** Late binding: o repositório DEV só existe quando a fila liga. */
  getRepository: () => DevBudgetPrimitiveRepository | null
  logger?: { warn(message: string, meta?: Record<string, unknown>): void }
}

function readMetadata(context: MotorContext): Record<string, unknown> {
  return (context.metadata ?? {}) as Record<string, unknown>
}

export function createProviderBudgetPrimitives(
  deps: ProviderBudgetPrimitiveDeps,
): Array<{ code: string; handler: (context: MotorContext, params?: Record<string, unknown>) => Promise<PrimitiveResult> }> {
  const providerConfigBlock = {
    code: 'provider_config_block',
    handler: async (context: MotorContext): Promise<PrimitiveResult> => {
      const metadata = readMetadata(context)
      const databaseTaskId = Number(metadata.databaseTaskId)
      const phase: 'analysis' | 'development' | null =
        metadata.phase === 'analysis' ? 'analysis' : metadata.phase === 'development' ? 'development' : null
      const models = Array.isArray(metadata.models) ? metadata.models.map(String) : []
      if (!Number.isInteger(databaseTaskId) || databaseTaskId <= 0 || !phase || models.length === 0) {
        return { success: false, message: 'provider_config_block: metadata incompleto (exige databaseTaskId, phase e models)' }
      }
      const params = {
        databaseTaskId,
        taskId: String(metadata.taskId ?? context.taskId),
        phase,
        models,
        correlationId: (metadata.correlationId as string | null | undefined) ?? null,
        causationId: (metadata.causationId as string | null | undefined) ?? null,
      }
      // SEM `governedFailure` nos params: reentrância no writer canônico sem
      // reemitir o evento (mesma regra do guard `governedRouted` em 2150).
      try {
        const connection = metadata.connection as PoolConnection | undefined
        const realtime = (metadata.realtime ?? null) as RealtimeMutationBoundary | null
        if (connection && typeof connection.query === 'function') {
          const inserted = await recordProviderConfigUnresolvedBlock(connection, realtime, params)
          return { success: true, data: { blocked: inserted, deduplicated: !inserted, databaseTaskId, phase } }
        }
        const pool = (metadata.pool ?? deps.pool) as Pool | null
        if (!pool) {
          return { success: false, message: 'provider_config_block: sem connection da fase nem pool injetado' }
        }
        const own = await pool.getConnection()
        try {
          await own.beginTransaction()
          const inserted = await recordProviderConfigUnresolvedBlock(own, realtime, params)
          await own.commit()
          return { success: true, data: { blocked: inserted, deduplicated: !inserted, databaseTaskId, phase } }
        } catch (error) {
          await own.rollback()
          throw error
        } finally {
          own.release()
        }
      } catch (error) {
        return { success: false, message: `provider_config_block falhou: ${error instanceof Error ? error.message : String(error)}` }
      }
    },
  }

  const devBudgetBlock = {
    code: 'dev_budget_block',
    handler: async (context: MotorContext): Promise<PrimitiveResult> => {
      const repository = deps.getRepository()
      if (!repository) return { success: false, message: 'dev_budget_block: repositório DEV indisponível (fila desligada)' }
      const metadata = readMetadata(context)
      const subtaskId = Number(metadata.subtaskId ?? context.subtaskId)
      const taskId = String(metadata.taskId ?? context.taskId)
      const executionId = String(metadata.executionId ?? context.executionId ?? '')
      const blockMessage = String(metadata.blockMessage ?? context.errorMessage ?? '')
      if (!taskId || !Number.isInteger(subtaskId) || subtaskId <= 0 || !blockMessage) {
        return { success: false, message: 'dev_budget_block: metadata incompleto (exige taskId, subtaskId e blockMessage)' }
      }
      try {
        // Idempotente por status: `blockIncompleteDevelopmentSession` só age em
        // subtarefa 'running' — repetição da reação não duplica bloqueio.
        await repository.blockIncompleteDevelopmentSession(taskId, subtaskId, executionId, blockMessage)
        return { success: true, data: { subtaskId, taskId } }
      } catch (error) {
        return { success: false, message: `dev_budget_block falhou: ${error instanceof Error ? error.message : String(error)}` }
      }
    },
  }

  return [providerConfigBlock, devBudgetBlock]
}

export function registerProviderBudgetPrimitives(
  executor: ActionExecutor,
  deps: ProviderBudgetPrimitiveDeps,
): void {
  for (const primitive of createProviderBudgetPrimitives(deps)) {
    executor.registerPrimitive(primitive.code, primitive.handler as never)
  }
}
