import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { createQueueMessage, insertOutboxMessage, type QueueMessage } from '../queue/index.js'
import { createTaskUnblockedMessage } from './TaskBlockedEvent.js'
import { cancelUnstartedDeployRequests } from '../deploy/DeployRequestFinalizer.js'
import {
  defaultGitRunner,
  refreshStaleRequestedCommit,
  type GitRunner,
} from '../deploy/StaleRequestedCommitRefresh.js'
import { CAPACITY_WAIT_CLEAR_ASSIGNMENTS } from '../shared/capacityWait.js'
import { RealtimeMutationBoundary } from '../realtime/RealtimeMutationBoundary.js'
import { DerivedTaskStatusResolver } from '../status/DerivedTaskStatus.js'

/**
 * Resolução externa governada (camada C do invariante de conclusão).
 *
 * Incidente da tarefa 820 (2026-09-25): um ator externo resolveu bloqueios e
 * marcou a última subtarefa como 'verified' via SQL direto, contornando a
 * transação de conclusão do motor. O estado ficou impossível: todas as
 * subtarefas finais, sem fatos de conclusão, sem deploy, presa em 'ready'.
 *
 * Este handler é o caminho canônico para intervenções externas: resolve
 * bloqueios, opcionalmente finaliza uma subtarefa e reconcilia a conclusão da
 * tarefa — tudo na mesma transação, com auditoria (tarefa_eventos) e outbox.
 * Com ele, ninguém precisa (nem deve) escrever SQL direto nas tabelas do motor.
 *
 * Idempotente: bloqueios já resolvidos não contam; subtarefa já finalizada não
 * é re-atualizada; conclusão com terminal_status já gravado é no-op.
 */

export interface ExternalResolutionInput {
  /** external_id ('task-p2-820') ou id numérico como string. */
  taskId: string
  /** Motivo humano da intervenção (obrigatório). */
  motivo: string
  /** Identificação do ator externo (obrigatório). */
  resolvedBy: string
  /** Bloqueios específicos a resolver; ausente = todos os ativos da tarefa. */
  blockIds?: number[]
  /** Subtarefa a marcar como verified (opcional; já deve pertencer à tarefa). */
  subtaskId?: number
  /**
   * true → emite DEPLOY_REQUESTED (o motor integra/deploya pelo fluxo normal).
   * false/ausente → só conclui; se a integração já foi deployada por fora,
   * nada é re-disparado aqui (a recuperação de boot pode reavaliar depois).
   */
  requestDeploy?: boolean
}

export interface ExternalResolutionResult {
  ok: true
  taskId: string
  databaseTaskId: number
  blockersResolved: number
  subtaskVerified: boolean
  completed: boolean
  deployRequested: boolean
  requeued: boolean
  /** Tarefa 972: indica se um request failed foi reativado para pending. */
  failedRequestReactivated: boolean
  messageIds: string[]
}

export type ExternalResolutionErrorCode = 'not_found' | 'invalid_input' | 'subtask_not_found'

export class ExternalResolutionError extends Error {
  constructor(readonly code: ExternalResolutionErrorCode, message: string) {
    super(message)
    this.name = 'ExternalResolutionError'
  }
}

interface TaskRow extends RowDataPacket {
  id: number
  external_id: string | null
  tipo: string
}

export class ExternalResolutionHandler {
  // task-p2-1298/2212 (B6): projeção realtime best-effort do fato de
  // external_resolution já persistido (history.entry.created).
  private readonly realtime: RealtimeMutationBoundary

  constructor(
    private readonly pool: Pool,
    private readonly git: GitRunner = defaultGitRunner,
  ) {
    this.realtime = new RealtimeMutationBoundary(pool)
  }

  async handle(input: ExternalResolutionInput): Promise<ExternalResolutionResult> {
    const motivo = String(input.motivo ?? '').trim()
    const resolvedBy = String(input.resolvedBy ?? '').trim()
    if (!motivo) throw new ExternalResolutionError('invalid_input', 'motivo é obrigatório')
    if (!resolvedBy) throw new ExternalResolutionError('invalid_input', 'resolvedBy é obrigatório')
    const blockIds = Array.isArray(input.blockIds)
      ? input.blockIds.map(id => Number(id)).filter(id => Number.isInteger(id) && id > 0)
      : undefined

    const connection: PoolConnection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      // Suprime o trigger de conclusão (camada A): esta transação já reconcilia
      // os fatos por conta própria, com auditoria completa.
      await connection.query('SET @motor_completing := 1')

      const [taskRows] = await connection.query<TaskRow[]>(
        `SELECT t.id, t.external_id, t.tipo
           FROM tarefas t
          WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ?
          LIMIT 1 FOR UPDATE`,
        [input.taskId, input.taskId],
      )
      const task = taskRows[0]
      if (!task) {
        await connection.rollback()
        throw new ExternalResolutionError('not_found', `Tarefa ${input.taskId} não encontrada`)
      }
      const databaseTaskId = Number(task.id)
      const taskId = String(task.external_id ?? task.id)
      const messageIds: string[] = []
      // task-p2-1359/2394: a adjudicação administrativa (conclusão sem deploy)
      // cancela pedidos e pode projetar 'closed' no resolver; o diff realtime
      // é medido a partir do estado derivado ANTES das escritas da transação.
      const statusAntes = await new DerivedTaskStatusResolver(connection).resolve(taskId)

      // 1) Bloqueios
      // Guarde o vínculo com a subtarefa antes de resolver. Para bloqueios de
      // baseline, resolver apenas `bloqueios.resolved_at` deixava a subtarefa
      // em `blocked`; o TASK_READY seguinte não encontrava trabalho elegível.
      // IDs explícitos também permitem repetir idempotentemente uma resolução
      // que foi parcialmente aplicada por uma versão anterior do motor.
      const [selectedBlocks] = await connection.query<Array<RowDataPacket & {
        id: number
        subtarefa_id: number | null
        block_reason: string
      }>>(
        blockIds && blockIds.length > 0
          ? `SELECT id, subtarefa_id, block_reason FROM bloqueios
              WHERE tarefa_id = ? AND id IN (${blockIds.map(() => '?').join(',')})
              FOR UPDATE`
          : `SELECT id, subtarefa_id, block_reason FROM bloqueios
              WHERE tarefa_id = ? AND resolved_at IS NULL
              FOR UPDATE`,
        blockIds && blockIds.length > 0 ? [databaseTaskId, ...blockIds] : [databaseTaskId],
      )
      const [blockers] = await connection.query<ResultSetHeader>(
        blockIds && blockIds.length > 0
          ? `UPDATE bloqueios SET resolved_at = NOW()
              WHERE tarefa_id = ? AND resolved_at IS NULL AND id IN (${blockIds.map(() => '?').join(',')})`
          : 'UPDATE bloqueios SET resolved_at = NOW() WHERE tarefa_id = ? AND resolved_at IS NULL',
        blockIds && blockIds.length > 0 ? [databaseTaskId, ...blockIds] : [databaseTaskId],
      )
      const blockersResolved = Number(blockers?.affectedRows ?? 0)

      const baselineSubtaskIds = [...new Set(selectedBlocks
        .filter(block => block.block_reason === 'baseline_preflight_failed' && block.subtarefa_id != null)
        .map(block => Number(block.subtarefa_id))
        .filter(id => Number.isInteger(id) && id > 0))]
      if (baselineSubtaskIds.length > 0) {
        await connection.query(
          `UPDATE subtarefas
              SET status = 'pending', resultado = NULL, updated_at = NOW()
            WHERE tarefa_id = ? AND status = 'blocked'
              AND id IN (${baselineSubtaskIds.map(() => '?').join(',')})`,
          [databaseTaskId, ...baselineSubtaskIds],
        )
      }

      // 2) Subtarefa (opcional)
      let subtaskVerified = false
      if (input.subtaskId != null) {
        const subtaskId = Number(input.subtaskId)
        if (!Number.isInteger(subtaskId) || subtaskId <= 0) {
          await connection.rollback()
          throw new ExternalResolutionError('invalid_input', 'subtaskId inválido')
        }
        const [updated] = await connection.query<ResultSetHeader>(
          `UPDATE subtarefas
              SET status = 'verified',
                  resultado = ?,
                  finalizada_em = NOW(),
                  updated_at = NOW()
            WHERE id = ? AND tarefa_id = ?
              AND status NOT IN ('verified', 'superseded')`,
          [`Resolução externa (${resolvedBy}): ${motivo}`.slice(0, 60_000), subtaskId, databaseTaskId],
        )
        if (Number(updated.affectedRows) === 1) {
          subtaskVerified = true
        } else {
          const [existing] = await connection.query<Array<RowDataPacket & { id: number }>>(
            'SELECT id FROM subtarefas WHERE id = ? AND tarefa_id = ? LIMIT 1',
            [subtaskId, databaseTaskId],
          )
          if (existing.length === 0) {
            await connection.rollback()
            throw new ExternalResolutionError('subtask_not_found', `Subtarefa ${subtaskId} não pertence à tarefa ${taskId}`)
          }
          // Já estava finalizada: idempotência, segue o fluxo.
        }
      }

      // 3) Conclusão, se todas as subtarefas estiverem finais
      const [countRows] = await connection.query<Array<RowDataPacket & { total: number | string; finais: number | string | null }>>(
        `SELECT COUNT(*) AS total,
                SUM(status IN ('verified', 'superseded')) AS finais
           FROM subtarefas
          WHERE tarefa_id = ?
          FOR UPDATE`,
        [databaseTaskId],
      )
      const total = Number(countRows[0]?.total ?? 0)
      const finais = Number(countRows[0]?.finais ?? 0)
      let completed = false
      let deployRequested = false
      let requeued = false
      let failedRequestReactivated = false
      let requestedCommitRefresh: { from: string | null; to: string | null } | null = null

      if (total > 0 && finais === total) {
        const [factRows] = await connection.query<Array<RowDataPacket & { terminal_status: string | null }>>(
          'SELECT terminal_status FROM task_runtime_facts WHERE tarefa_id = ? LIMIT 1 FOR UPDATE',
          [databaseTaskId],
        )
        const alreadyTerminal = factRows.length > 0 && factRows[0]?.terminal_status != null
        if (input.requestDeploy !== true) {
          await cancelUnstartedDeployRequests(connection, databaseTaskId, {
            blocker: blockIds && blockIds.length > 0 ? blockIds.join(',') : 'external_resolution',
            resolvedBy,
            motivo,
            createTombstone: true,
          })
        }
        // task-p2-1059: resolução externa é transição terminal — limpa os 8
        // flags capacity_wait_* na mesma escrita (incidentes 1023/1047).
        await connection.query(
          `INSERT INTO task_runtime_facts (tarefa_id, terminal_status, terminal_at, integration_confirmed_at, created_at, updated_at)
           VALUES (?, 'completed', NOW(), NOW(), NOW(), NOW())
           ON DUPLICATE KEY UPDATE terminal_status = 'completed', terminal_at = COALESCE(terminal_at, NOW()),
             integration_confirmed_at = COALESCE(integration_confirmed_at, NOW()),
             ${CAPACITY_WAIT_CLEAR_ASSIGNMENTS}, updated_at = NOW()`,
          [databaseTaskId],
        )
        completed = true

        const taskCompleted = createQueueMessage({
          type: 'TASK_EXECUTION_COMPLETED', taskId,
          executionId: `exec-external-resolution-${taskId}-${Date.now()}`,
          payload: { reason: 'external_resolution', resolvedBy, motivo: motivo.slice(0, 500), reconciled: !alreadyTerminal },
        })
        await insertOutboxMessage(connection, taskCompleted)
        messageIds.push(taskCompleted.messageId)

        if (input.requestDeploy === true && String(task.tipo ?? '') === 'desenvolvimento') {
          // Tarefa 972: Verificar se existe request failed para reativar
          const [failedRequests] = await connection.query<Array<RowDataPacket & {
            id: number
            status: string
            last_error: string | null
            batch_id: string | null
            repo_path: string
            base_branch: string
            requested_commit: string
          }>>(
            `SELECT id, status, last_error, batch_id, repo_path, base_branch, requested_commit
               FROM deploy_requests
              WHERE tarefa_id = ? AND status = 'failed'
              ORDER BY id DESC LIMIT 1
              FOR UPDATE`,
            [databaseTaskId],
          )

          // Verificar se existe tombstone administrativo (cancelled com adjudicação)
          const [tombstoneCheck] = await connection.query<Array<RowDataPacket & { has_tombstone: number | string }>>(
            `SELECT EXISTS(
               SELECT 1 FROM deploy_requests
                WHERE tarefa_id = ? AND status = 'cancelled'
                  AND last_error LIKE 'Adjudicação administrativa sem deploy%'
             ) AS has_tombstone`,
            [databaseTaskId],
          )
          const hasTombstone = Number(tombstoneCheck[0]?.has_tombstone ?? 0) !== 0

          if (failedRequests.length > 0 && !hasTombstone) {
            // Reativar request failed para pending
            const failedRequest = failedRequests[0]!
            await connection.query(
              `UPDATE deploy_requests
                  SET status = 'pending',
                      last_error = NULL,
                      finished_at = NULL,
                      updated_at = NOW()
                WHERE id = ?`,
              [failedRequest.id],
            )
            failedRequestReactivated = true

            // Incidente task-p2-1056 (2026-11-01): reativar preservando o
            // requested_commit obsoleto fazia o dispatch recompor a cadeia
            // antiga e o gate pre_deploy reprovar em loop pelo mesmo motivo —
            // o Monitor commita a correção na branch de integração ANTES de
            // desbloquear. Fast-forward para o HEAD da integração (mesma
            // transação; só descendente, divergência mantém o gravado).
            const refresh = await refreshStaleRequestedCommit(connection, {
              databaseTaskId,
              taskId,
              repoPath: failedRequest.repo_path ?? null,
              staleCommit: failedRequest.requested_commit ?? null,
              git: this.git,
            })
            if (refresh.refreshed) {
              requestedCommitRefresh = {
                from: failedRequest.requested_commit,
                to: refresh.headCommit,
              }
            }
            const expectedCommit = refresh.refreshed && refresh.headCommit
              ? refresh.headCommit
              : failedRequest.requested_commit

            // Enfileirar dispatch diretamente (não depende de novo DEPLOY_REQUESTED)
            const dispatchMessage = createQueueMessage({
              type: 'DEPLOY_BATCH_DISPATCH_REQUESTED',
              taskId,
              executionId: `deploy-reactivation-${taskId}-${Date.now()}`,
              causationId: taskCompleted.messageId,
              payload: {
                reason: 'external_resolution_retry',
                resolvedBy,
                repository: failedRequest.repo_path,
                baseBranch: failedRequest.base_branch,
                expectedCommit,
                reactivatedFromFailed: true,
              },
            })
            await insertOutboxMessage(connection, dispatchMessage, 'motor.commands')
            messageIds.push(dispatchMessage.messageId)
            deployRequested = true
          } else if (!hasTombstone) {
            // Sem request failed, emitir DEPLOY_REQUESTED normal
            const deployRequest = createQueueMessage({
              type: 'DEPLOY_REQUESTED', taskId,
              executionId: `deploy-external-${taskId}-${Date.now()}`,
              causationId: taskCompleted.messageId,
              payload: { reason: 'external_resolution', resolvedBy },
            })
            await insertOutboxMessage(connection, deployRequest)
            messageIds.push(deployRequest.messageId)
            deployRequested = true
          }
          // Se hasTombstone=true, não faz nada (preserva adjudicação administrativa)
        }

        await connection.query('DELETE FROM motor_execution_wait_queue WHERE tarefa_id = ?', [databaseTaskId])
        // task-p2-1359/2394: fatos terminais da adjudicação já gravados nesta
        // transação (cancelamento/tombstone de pedidos + terminal completed) —
        // emite o diff real do resolver no MESMO commit: 'closed' quando a
        // conclusão dispensa deploy; nada quando o status já era o projeto.
        await this.realtime.append(connection, databaseTaskId, statusAntes)
      } else {
        // Sem subtarefas ainda não existe plano executável: retome a análise.
        const nextType = total === 0 ? 'TASK_RESUME_REQUESTED' : 'TASK_READY_FOR_PROGRAMMING'
        const ready = createQueueMessage({
          type: nextType, taskId,
          executionId: `exec-external-resolution-${taskId}-${Date.now()}`,
          payload: { reason: 'external_resolution', resolvedBy, resumeAnalysis: total === 0 },
        })
        await insertOutboxMessage(connection, ready)
        messageIds.push(ready.messageId)
        requeued = true
        // task-p2-1359/2395 (f): sem conclusão terminal nesta transação, a
        // resolução dos bloqueios pode reabrir o derivado (blocked →
        // analyzing/ready). Diff realtime no MESMO commit; sem mudança de
        // status derivado, nenhum evento é emitido. O ramo concluído já é
        // coberto pelo append da adjudicação (subtarefa 2).
        await this.realtime.append(connection, databaseTaskId, statusAntes)
      }

      // 4) TASK_UNBLOCKED para o fluxo de auditoria/retomada do monitor.
      // Bug do noop (incidente 1047, 2026-10-31): o payload usava
      // blockReason='external_resolution', mas o TaskUnblockedConsumer
      // despacha a retomada pelo motivo ORIGINAL do bloqueio
      // (subtask_terminal_failure → reabre subtarefa failed; deploy_* →
      // re-enfileira deploy; etc.). Com o motivo perdido, a retomada caía
      // no ramo noop e a tarefa seguia presa. Agora emite UMA mensagem por
      // motivo distinto dos bloqueios selecionados, com o blockId e o
      // resolvedBy reais. Emitimos mesmo quando blockersResolved=0 em
      // chamada repetida com blockIds explícitos (retomada idempotente:
      // os ramos do consumidor são condicionais — UPDATE ... WHERE
      // status='failed' não duplica trabalho).
      if (selectedBlocks.length > 0) {
        const seenReasons = new Map<string, number>()
        for (const block of selectedBlocks) {
          const originalReason = String(block.block_reason ?? '') || 'external_resolution'
          if (!seenReasons.has(originalReason)) seenReasons.set(originalReason, Number(block.id))
        }
        for (const [originalReason, blockId] of seenReasons) {
          const unblocked = createTaskUnblockedMessage({
            taskId,
            executionId: `external-resolution-${taskId}-${blockId}-${Date.now()}`,
            payload: {
              blockId,
              blockReason: originalReason,
              databaseTaskId,
              resolvedBy: 'usuario',
              verdictOrigin: `external_resolution:${resolvedBy}`.slice(0, 255),
            },
          })
          await insertOutboxMessage(connection, unblocked)
          messageIds.push(unblocked.messageId)
        }
      }

      // 5) Auditoria na trilha da tarefa (mesma transação)
      const [resolutionEvento] = await connection.query<ResultSetHeader>(
        `INSERT INTO tarefa_eventos (tarefa_id, tarefa_external_id, evento, ator, origem, payload)
         VALUES (?, ?, 'external_resolution', ?, 'api', ?)`,
        [databaseTaskId, task.external_id, resolvedBy.slice(0, 255),
          JSON.stringify({
            motivo: motivo.slice(0, 500), resolvedBy, blockIds: blockIds ?? null,
            subtaskId: input.subtaskId ?? null, blockersResolved, subtaskVerified,
            completed, deployRequested, requeued, failedRequestReactivated,
            requestedCommitRefresh, messageIds,
          })],
      )

      await connection.commit()

      // task-p2-1298/2212 (B6): projeção realtime do fato já commitado
      // (best-effort; nunca derruba o fluxo de resolução).
      await this.realtime.projetarFatoHistorico({
        insertId: resolutionEvento?.insertId,
        taskId: databaseTaskId,
        tarefaExternalId: task.external_id,
        evento: 'external_resolution',
        ator: resolvedBy.slice(0, 255),
        origem: 'api',
        payload: {
          motivo: motivo.slice(0, 500), resolvedBy, blockIds: blockIds ?? null,
          subtaskId: input.subtaskId ?? null, blockersResolved, subtaskVerified,
          completed, deployRequested, requeued, failedRequestReactivated,
          requestedCommitRefresh, messageIds,
        },
      })
      return {
        ok: true, taskId, databaseTaskId, blockersResolved, subtaskVerified,
        completed, deployRequested, requeued, failedRequestReactivated, messageIds,
      }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      try { await connection.query('SET @motor_completing := NULL') } catch { /* não impede a liberação */ }
      connection.release()
    }
  }
}
