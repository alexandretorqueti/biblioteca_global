import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { createTaskBlockedMessage } from '../monitor/TaskBlockedEvent.js'
import { insertOutboxMessage } from '../queue/outboxInsert.js'
import { insertBlockerChatAlert } from './blockerChatAlert.js'
import type { RealtimeMutationBoundary } from '../realtime/RealtimeMutationBoundary.js'
import type { GovernedFailureBridgeLike } from '../queue/GovernedTerminalFailureBridge.js'

/** `block_reason` canônico do bloqueio durável por provider não derivável. */
export const PROVIDER_CONFIG_UNRESOLVED_BLOCK_REASON = 'provider_config_unresolved'

/**
 * Regra de ouro da política de capacidade (specs/politica-capacidade-provider.md):
 * havendo modelo habilitado na cadeia cujo provider NÃO é derivável (coluna
 * `provider` vazia e modelo sem prefixo `org/model`), o gate não pode ser
 * isentado — isentar abre furo de cota (evidência: subtarefa 1954 × vllm
 * limite 1, 2026-12-07). O dispatch é rejeitado com bloqueio DURÁVEL da
 * tarefa, visível no Mapa:
 *
 * - `bloqueios` (tarefa, subtarefa NULL) idempotente por
 *   `block_reason` não resolvido — redelivery não duplica;
 * - `TASK_BLOCKED` no outbox `motor.monitor` na MESMA transação
 *   (Monitor-Resolvedor);
 * - alerta ao operador no chat da tarefa (marcador pelo blockId);
 * - `block_command` carrega a fase (`SUBTASK_EXECUTION_REQUESTED` para
 *   desenvolvimento, `TASK_RESUME_REQUESTED` para análise): o
 *   TaskUnblockedConsumer roteia a retomada por ele quando o operador
 *   resolve o bloqueio.
 *
 * O bloqueio também impede novos claims: a consulta de task do
 * `reserveNextSubtask` filtra `NOT EXISTS bloqueios ativo`, e o claim de
 * análise cai no `cannotStart` (status derivado `blocked`).
 */
export async function recordProviderConfigUnresolvedBlock(
  connection: PoolConnection,
  realtime: RealtimeMutationBoundary | null,
  params: {
    databaseTaskId: number
    taskId: string
    phase: 'analysis' | 'development'
    models: string[]
    correlationId?: string | null
    causationId?: string | null
    /** Pool do chamador: vai no contexto governado para a reação `chat_notify` (occurrence ≥2) conseguir gravar sem a conexão da fase. */
    pool?: Pool | null
    /** D1 (subtarefa 2151): ponte do catálogo governado. Ausente/desligada = caminho legado exato. */
    governedFailure?: GovernedFailureBridgeLike | null
  },
): Promise<boolean> {
  const blockReason = PROVIDER_CONFIG_UNRESOLVED_BLOCK_REASON

  // D1 (AUDITORIA-CATALOGO-EVENTOS-REACOES §3): a escolha da consequência
  // (bloquear + notificar) passa a ser política de tabela quando o ponto é
  // roteado. O skip do legado só acontece com `governed && action.success &&
  // isTerminal` (idioma de GovernedTerminalFailureBridge/TaskCoordinator);
  // qualquer outro resultado — flag off, sem padrão, primitiva falhou
  // (mark_dirty → success:false) — cai no SQL abaixo, byte a byte como antes.
  if (params.governedFailure) {
    const routed = await routeGovernedProviderConfigBlock(connection, realtime, params, params.governedFailure)
    if (routed) return true
  }

  const blockCommand = params.phase === 'development' ? 'SUBTASK_EXECUTION_REQUESTED' : 'TASK_RESUME_REQUESTED'
  const excerpt = JSON.stringify({
    phase: params.phase,
    models: params.models,
    detail: 'Modelo habilitado na cadeia sem provider derivável: a coluna `provider` de project_model_selection está vazia e o modelo não usa o formato `org/model`.',
  })
  const [inserted] = await connection.query<ResultSetHeader>(
    `INSERT INTO bloqueios (tarefa_id, subtarefa_id, block_reason, block_command, block_excerpt, blocked_at)
     SELECT ?, NULL, ?, ?, ?, NOW()
      WHERE NOT EXISTS (
        SELECT 1 FROM bloqueios
         WHERE tarefa_id = ? AND subtarefa_id IS NULL
           AND block_reason = ? AND resolved_at IS NULL
      )`,
    [params.databaseTaskId, blockReason, blockCommand, excerpt, params.databaseTaskId, blockReason],
  )
  if (inserted.affectedRows === 0) return false
  const [blockRows] = await connection.query<Array<RowDataPacket & { id: number }>>(
    `SELECT id FROM bloqueios
      WHERE tarefa_id = ? AND subtarefa_id IS NULL AND block_reason = ? AND resolved_at IS NULL
      ORDER BY id DESC LIMIT 1`,
    [params.databaseTaskId, blockReason],
  )
  const blockId = Number(blockRows[0]?.id ?? 0)
  const blocked = createTaskBlockedMessage({
    taskId: params.taskId,
    executionId: `exec-provider-config-${params.taskId}`,
    correlationId: params.correlationId ?? undefined,
    causationId: params.causationId ?? undefined,
    payload: {
      blockReason,
      blockCommand,
      blockExcerpt: excerpt.slice(0, 500),
      databaseTaskId: params.databaseTaskId,
      blockId,
    },
  })
  await insertOutboxMessage(connection, blocked, 'motor.monitor')
  const alert = await insertBlockerChatAlert(connection, {
    databaseTaskId: params.databaseTaskId,
    blockId,
    taskId: params.taskId,
    subtaskId: null,
    blockReason,
    cause: `Provider não derivável para o(s) modelo(s) habilitado(s): ${params.models.join(', ')}`,
    evidence: excerpt,
  })
  if (alert && realtime) {
    await realtime.appendChatMessage(connection, params.databaseTaskId, {
      id: alert.id, role: 'assistant', texto: alert.texto,
    })
  }
  return true
}

/**
 * Emite `provider_config_unresolved` (E68, seed 0131) e decide se o legado foi
 * substituído. A primitiva `provider_config_block` reentra neste mesmo writer
 * SEM a ponte no params (sem loop) usando a MESMA conexão — o bloqueio governado
 * commita junto dos demais efeitos da transação do claim. Falha no roteamento é
 * sempre trilha: warn-swallow → legado decide (a fila nunca perde o bloqueio).
 */
async function routeGovernedProviderConfigBlock(
  connection: PoolConnection,
  realtime: RealtimeMutationBoundary | null,
  params: Parameters<typeof recordProviderConfigUnresolvedBlock>[2],
  handler: GovernedFailureBridgeLike,
): Promise<boolean> {
  try {
    const result = await handler.handleFailure(
      'provider_config_unresolved',
      {
        taskId: params.taskId,
        subtaskId: null,
        executionId: `exec-provider-config-${params.taskId}`,
        generation: 1,
        pool: params.pool ?? null,
        metadata: {
          databaseTaskId: params.databaseTaskId,
          taskId: params.taskId,
          phase: params.phase,
          models: params.models,
          correlationId: params.correlationId ?? null,
          causationId: params.causationId ?? null,
          connection,
          realtime,
          marker: `provider-config-unresolved-${params.databaseTaskId}`,
          mensagem: `⚠️ Cadeia de modelos com provider não derivável (fase ${params.phase}): ${params.models.join(', ')}. Configure o provider em project_model_selection ou desabilite o modelo para retomar a tarefa.`,
        },
      },
      {
        code: 'PROVIDER_CONFIG_UNRESOLVED',
        // Mensagem determinística SEM corpo de evidência: é o texto que o
        // EventClassifier casa — não pode carregar substring alheia (ex.: '503').
        message: `Modelo habilitado na cadeia sem provider derivável: ${params.models.join(', ')}`.slice(0, 500),
        actionResult: JSON.stringify({ phase: params.phase, models: params.models }),
      },
    )
    return Boolean(
      result?.governed && result?.action?.success && result?.classification?.action?.isTerminal,
    )
  } catch {
    return false
  }
}
