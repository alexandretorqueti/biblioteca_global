import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { DerivedTaskStatusResolver, type DerivedTaskStatus } from '../status/DerivedTaskStatus.js'
import type { SqlQueryable } from '../status/DerivedTaskStatus.js'

export type RealtimeEventType =
  | 'task.status.changed' | 'task.counters.updated'
  | 'task.created' | 'task.updated' | 'task.deleted'
  | 'subtask.created' | 'subtask.updated' | 'subtask.deleted' | 'subtask.status.changed'
  | 'motor.activity.updated' | 'task.chat.message.created'
  | 'history.entry.created' | 'activity.created' | 'activity.updated' | 'deploy.diagnostics.updated'

export interface RealtimeOutboxEvent {
  eventId: string
  taskId: number
  sourceTaskId: string | null
  projectId: number
  subtaskId: number | null
  type: RealtimeEventType
  previousStatus: string | null
  status: string | null
  payload: Record<string, unknown>
  perTaskSeq: number
  createdAt: string
}

export interface RealtimeMutationContext {
  connection: PoolConnection
  taskId: number
  before: DerivedTaskStatus
  after: DerivedTaskStatus
  enqueue: (event: Omit<RealtimeOutboxEvent, 'eventId' | 'perTaskSeq' | 'createdAt'>) => Promise<void>
}

export interface RealtimeMutation {
  apply: (context: RealtimeMutationContext) => Promise<void>
  /** Dados adicionais do evento; contadores são sempre gravados no outbox. */
  counters?: Record<string, number>
  subtaskId?: number
}

interface TaskIdentity extends RowDataPacket {
  id: number
  external_id: string | null
  projeto_id: number
}

/**
 * Fronteira única para mutações operacionais. O callback recebe a mesma
 * conexão transacional: fato canônico e outbox nunca podem fazer commits
 * separados. Nenhuma publicação de rede acontece antes do commit.
 */
export class RealtimeMutationBoundary {
  private readonly resolver: DerivedTaskStatusResolver
  /** O Motor opera no tenant GerenteAgentes; projetos captados são metadados. */
  private readonly realtimeTenantProjectId = Number(process.env.MOTOR_REALTIME_TENANT_PROJECT_ID ?? 640)

  constructor(private readonly pool: Pool, resolver?: DerivedTaskStatusResolver) {
    this.resolver = resolver ?? new DerivedTaskStatusResolver(pool)
  }

  async executar(taskId: string | number, mutation: RealtimeMutation): Promise<RealtimeOutboxEvent[]> {
    const connection = await this.pool.getConnection()
    const queued: RealtimeOutboxEvent[] = []
    try {
      await connection.beginTransaction()
      const identity = await this.lockTask(connection, taskId)
      if (!identity) throw new Error(`Tarefa ${taskId} não encontrada para mutação realtime`)

      const before = await new DerivedTaskStatusResolver(connection).resolve(String(identity.external_id ?? identity.id))
      const context: RealtimeMutationContext = {
        connection, taskId: identity.id, before, after: before,
        enqueue: async event => {
          const queuedEvent = await this.insertEvent(connection, identity, event)
          queued.push(queuedEvent)
        },
      }
      await mutation.apply(context)
      context.after = await new DerivedTaskStatusResolver(connection).resolve(String(identity.external_id ?? identity.id))

      if (context.after !== before) {
        await context.enqueue({
          taskId: identity.id, sourceTaskId: identity.external_id, projectId: this.realtimeTenantProjectId,
          subtaskId: mutation.subtaskId ?? null, type: 'task.status.changed',
          previousStatus: before, status: context.after,
          payload: { previousStatus: before, status: context.after },
        })
      }
      const counters: Record<string, number> | undefined = mutation.counters
        ?? (context.after !== before ? await this.readCounters(connection, identity.id) : undefined)
      if (counters) {
        await context.enqueue({
          taskId: identity.id, sourceTaskId: identity.external_id, projectId: this.realtimeTenantProjectId,
          subtaskId: mutation.subtaskId ?? null, type: 'task.counters.updated',
          previousStatus: null, status: context.after, payload: { ...counters },
        })
      }
      await connection.commit()
      return queued
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /**
   * Acrescenta a projeção numa transação que já pertence ao repositório.
   * É a API usada pelos caminhos que também gravam motor_outbox: não abre
   * uma segunda transação e, portanto, fato operacional e realtime têm o
   * mesmo commit.
   */
  async append(
    connection: PoolConnection,
    taskId: number,
    before: DerivedTaskStatus | null,
    options: {
      type?: RealtimeEventType
      subtaskId?: number | null
      previousSubtaskStatus?: string | null
      subtaskStatus?: string | null
      payload?: Record<string, unknown>
      counters?: Record<string, number>
      after?: DerivedTaskStatus
      /** task-p2-1359/2631: âncora de sequência/reaproveitamento vindos de publicarSeDivergente. */
      perTaskSeq?: number
      reutilizarEventoId?: string
      reutilizarPreviousStatus?: string | null
    } = {},
  ): Promise<RealtimeOutboxEvent[]> {
    const identityResult = await connection.query<TaskIdentity[]>(
      'SELECT id, external_id, projeto_id FROM tarefas WHERE id = ? LIMIT 1', [taskId],
    )
    const rows = identityResult?.[0] ?? []
    const identity = rows[0]
    // Alguns consumidores legados executam a mutação contra uma réplica/mock
    // que não expõe a identidade; o fato canônico continua sendo confirmado
    // pelo repositório. Em produção, a identidade sempre existe após o lock.
    if (!identity) return []
    const after = options.after ?? await new DerivedTaskStatusResolver(connection).resolve(String(identity.external_id ?? identity.id))
    const events: RealtimeOutboxEvent[] = []
    const enqueue = async (
      event: Omit<RealtimeOutboxEvent, 'eventId' | 'perTaskSeq' | 'createdAt'>,
      reutilizarEventoId?: string,
      perTaskSeqOverride?: number,
    ) => {
      events.push(await this.insertEvent(connection, identity, event, reutilizarEventoId, perTaskSeqOverride))
    }
    if (options.type?.startsWith('subtask.') && options.subtaskId != null) {
      await enqueue({
        taskId: identity.id, sourceTaskId: identity.external_id, projectId: this.realtimeTenantProjectId,
        subtaskId: options.subtaskId, type: options.type,
        previousStatus: options.previousSubtaskStatus ?? null, status: options.subtaskStatus ?? null,
        payload: { ...(options.payload ?? {}), previousStatus: options.previousSubtaskStatus, status: options.subtaskStatus },
      })
    }
    if (after !== before) {
      await enqueue({
        taskId: identity.id, sourceTaskId: identity.external_id, projectId: this.realtimeTenantProjectId,
        subtaskId: options.subtaskId ?? null, type: 'task.status.changed',
        previousStatus: options.reutilizarPreviousStatus ?? before, status: after,
        payload: { previousStatus: options.reutilizarPreviousStatus ?? before, status: after },
      }, options.reutilizarEventoId, options.perTaskSeq)
    }
    const counters = options.counters ?? (options.type?.startsWith('subtask.') ? await this.readCounters(connection, identity.id) : undefined)
    if (counters) {
      // task-p2-1359/2631: contadores seguem LOGICAMENTE o transportador de
      // status, nunca a sua própria sequência física. Se uma linha de status
      // viva foi reaproveitada/ancorada para `after`, a de contadores é
      // reancorada JUNTO (seq imediatamente posterior) — otherwise ela viraria
      // o buraco novo da sequência (pendente em seq low prendendo o transportador
      // em seq high pelo gate R3 do dispatcher).
      const countersSeq = options.perTaskSeq != null
        ? (after !== before ? options.perTaskSeq + 1 : options.perTaskSeq)
        : undefined
      await enqueue({
        taskId: identity.id, sourceTaskId: identity.external_id, projectId: this.realtimeTenantProjectId,
        subtaskId: options.subtaskId ?? null, type: 'task.counters.updated',
        previousStatus: null, status: after, payload: counters,
      }, undefined, countersSeq)
    }
    return events
  }

  /**
   * Rede de segurança level-triggered (task-p2-1359/2396): publica
   * `task.status.changed` (+ contadores) quando o status DERIVADO diverge do
   * último status PUBLICADO, mesmo quando o fato foi gravado por um caminho
   * sem append (trigger `trg_subtarefas_completion_net`, SQL manual de
   * emergência, writers futuros). Comparação e emissão acontecem na MESMA
   * transação, sob `FOR UPDATE` da tarefa — o mesmo lock dos fluxos canônicos
   * — portanto reentregas e concorrência com writers legítimos não duplicam
   * nem publicam valor superado.
   *
   * task-p2-1359/2631 (subtarefa 3): ao re-emitir após evento preso, a fronteira
   * REANCLA a sequência publicada em vez de acumular:
   * - linhas NÃO publicadas da tarefa cujo destino foi superado pela re-emissão
   *   (e do mesmo tipo) viram 'superseded' ANTES do append; um transportador vivo
   *   com o MESMO destino (pending/failed com next_attempt_at vencido — pronto
   *   para nova tentativa) é REAPROVEITADO em vez de acumular linha nova;
   *   pending em backoff ('failed' futuro) é respeitado — o destino já está
   *   em trânsito e nada é re-emitido;
   * - drift continua medido contra `realtime_task_status_state.last_status`
   *   (última escrita CONFIRMADA pelo despachante). Enquanto a linha do destino
   *   corrente não for entregue, o reconciliador não cria segunda linha nem
   *   queima attempts contra buraco conhecido — o loop da evidência 1415/1416;
   * - a sequência da re-emissão é REANCORADA para além de qualquer bloqueadora VIVA que o gate R3 do dispatcher ainda considere em QUALQUER distância ('pending'; 'failed' conta enquanto viva na fila; postdeploy-3ad93856-1436/2819: 'dead' é buraco terminal e não conta mais). Sem isso, com buracos antigos published em seq high, a linha nova (pending) ficaria em seq low e a subtração unsigned `per_task_seq - N` do gate estouraria ER_DATA_OUT_OF_RANGE, derrubando o ciclo inteiro de entrega.
   * Eventos canônicos de status também supersede obsoletas da própria tarefa,
   * mantendo um único transportador vivo por destino.
   * Retorna o evento publicado ou `null` (sem divergência / tarefa inexistente).
   */
  async publicarSeDivergente(taskId: string | number): Promise<RealtimeOutboxEvent | null> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const identity = await this.lockTask(connection, taskId)
      if (!identity) {
        await connection.rollback()
        return null
      }
      const [stateRows] = await connection.query<Array<RowDataPacket & { last_status: string | null }>>(
        'SELECT last_status FROM realtime_task_status_state WHERE task_id = ? LIMIT 1', [identity.id],
      )
      const published = stateRows[0] ? stateRows[0].last_status : null
      const current = await new DerivedTaskStatusResolver(connection)
        .resolve(String(identity.external_id ?? identity.id))
      if (published === current) {
        // Sem drift: nenhuma linha é gravada (idempotência por construção).
        await connection.rollback()
        return null
      }
      const counters = await this.readCounters(connection, identity.id)
      const previousForEvent = published as DerivedTaskStatus | null
      // Reancoragem ANTES do append (task-p2-1359/2631): o transportador vivo do
      // destino corrente é reaproveitado; obsoletas presas viram 'superseded'; a
      // sequência passa a viver além de qualquer bloqueador que o gate R3 do
      // dispatcher ainda considera vivo. Sem transportador elegível (nenhum vivo,
      // ou pending em backoff), nenhuma linha nova é criada neste ciclo.
      const transportador = await this.reancorarSequencia(connection, identity.id, current)
      if (!transportador) {
        await connection.rollback()
        return null
      }
      const events = await this.append(connection, identity.id, previousForEvent as DerivedTaskStatus | null, {
        after: current,
        counters,
        perTaskSeq: transportador.novaSeq,
        reutilizarEventoId: transportador.reutilizarEventoId,
        reutilizarPreviousStatus: transportador.previousStatusAtual,
      })
      await connection.commit()
      return events.find(event => event.type === 'task.status.changed') ?? events[0] ?? null
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  /** Enfileira uma mensagem de chat sem recalcular status nem contadores. */
  async appendChatMessage(
    connection: PoolConnection,
    taskId: number,
    message: { id: number; role: string; texto: string; createdAt?: string },
  ): Promise<RealtimeOutboxEvent | null> {
    const [rows] = await connection.query<TaskIdentity[]>(
      'SELECT id, external_id, projeto_id FROM tarefas WHERE id = ? LIMIT 1', [taskId],
    )
    const identity = rows[0]
    if (!identity) return null
    const createdAt = message.createdAt ?? new Date().toISOString()
    return this.insertEvent(connection, identity, {
      taskId: identity.id, sourceTaskId: identity.external_id, projectId: this.realtimeTenantProjectId,
      subtaskId: null, type: 'task.chat.message.created', previousStatus: null, status: null,
      payload: { id: Number(message.id), role: message.role, texto: message.texto, createdAt },
    })
  }

  /** Variante para inserts já confirmados fora de uma transação do consumidor. */
  async enqueueChatMessage(
    taskId: number,
    message: { id: number; role: string; texto: string; createdAt?: string },
  ): Promise<RealtimeOutboxEvent | null> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const event = await this.appendChatMessage(connection, taskId, message)
      await connection.commit()
      return event
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  // ── task-p2-1298/2212 (B5/B6): eventos derivados de fatos persistidos ──
  //
  // history.entry.created / activity.* / deploy.diagnostics.updated são
  // eventos de projeção: o fato canônico (tarefa_eventos, motor_operation_log,
  // estado de deploy) já está gravado quando o evento é enfileirado. O
  // eventId é DETERMINÍSTICO (derivado do id do fato persistido), então
  // reentrega do dispatcher após restart não duplica a entrada no front —
  // a deduplicação por eventId do RealtimeService/API é o que garante isso.

  /**
   * history.entry.created a partir de um fato já gravado em `tarefa_eventos`.
   * `eventId` determinístico `hist:<id do evento>` sobrevive a restart e
   * reentrega. Payload compatível com o handler do front (aba Histórico).
   * Idempotente por construction: reprocessar o mesmo fato não cria segundo
   * evento (dedup por eventId no serviço + INSERT IGNORE implícito do
   * dispatcher via unique key não é necessária — o outbox não tem unique em
   * event_id, mas a reentrega com mesmo eventId é ignorada no ingresso).
   */
  async enqueueHistoryEntry(
    event: { id: number; taskId?: number | null; tarefaExternalId: string | null; evento: string; ator: string; origem: string; payload: unknown; createdAt: Date | string },
  ): Promise<RealtimeOutboxEvent | null> {
    const taskId = event.taskId != null
      ? Number(event.taskId)
      : await this.resolveTaskIdForHistoryEntry(event.tarefaExternalId)
    if (taskId == null) return null
    const payload = {
      id: Number(event.id),
      type: event.evento,
      evento: event.evento,
      ator: event.ator,
      origem: event.origem,
      ...(event.payload != null && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {}),
    }
    return this.enqueueDerived({
      taskId,
      sourceTaskId: event.tarefaExternalId,
      type: 'history.entry.created',
      payload,
      eventId: `hist:${event.id}`,
      occurredAt: new Date(event.createdAt).toISOString(),
    })
  }

  /**
   * Projeção best-effort de um fato recém-gravado em `tarefa_eventos`
   * (INSERT direto com RETURN insertId). Usada pelos pontos do motor que
   * gravam fora do recorder canônico (review, external-resolution,
   * verification-routing, plano de subtarefas). Nunca lança: falha de
   * projeção não derruba o fluxo que já persistiu o fato.
   */
  async projetarFatoHistorico(input: {
    insertId: number | string | null | undefined
    taskId?: number | null
    tarefaExternalId: string | null
    evento: string
    ator: string
    origem: string
    payload: unknown
    createdAt?: Date | string
  }): Promise<void> {
    if (input.insertId == null) return
    try {
      await this.enqueueHistoryEntry({
        id: Number(input.insertId),
        taskId: input.taskId ?? null,
        tarefaExternalId: input.tarefaExternalId,
        evento: input.evento,
        ator: input.ator,
        origem: input.origem,
        payload: input.payload,
        createdAt: input.createdAt ?? new Date(),
      })
    } catch {
      // Best-effort: o fato canônico já está persistido; a aba Histórico
      // recarrega via REST e o snapshot de detalhe cobre a lacuna.
    }
  }

  /**
   * activity.created/activity.updated a partir de um fato já gravado em
   * `motor_operation_log` (trilha de operações exibida pela aba Operações).
   * `eventId` determinístico `op:<operation_id>`. O dispatcher usa
   * `occurredAt` (created_at do fato), preservando a ordenação lógica.
   */
  async enqueueOperationActivity(
    operation: { operationId: string; taskId: string | null; phase: string; outcome: string; messageType?: string | null; reasonCode?: string | null; durationMs?: number | null; createdAt: Date | string },
  ): Promise<RealtimeOutboxEvent | null> {
    const taskId = await this.resolveTaskIdForHistoryEntry(operation.taskId)
    if (taskId == null) return null
    const payload = {
      operationId: operation.operationId,
      phase: operation.phase,
      outcome: operation.outcome,
      ...(operation.messageType ? { messageType: operation.messageType } : {}),
      ...(operation.reasonCode ? { reasonCode: operation.reasonCode } : {}),
      ...(operation.durationMs != null ? { durationMs: Number(operation.durationMs) } : {}),
    }
    return this.enqueueDerived({
      taskId,
      sourceTaskId: operation.taskId,
      type: 'activity.created',
      payload,
      eventId: `op:${operation.operationId}`,
      occurredAt: new Date(operation.createdAt).toISOString(),
    })
  }

  /**
   * deploy.diagnostics.updated a partir do estado PERSISTIDO de deploy.
   * `taskId` 0 é a convenção de projeção sem tarefa (mesma do
   * motor.activity.updated): o dispatcher publica com taskId=1 para satisfazer
   * o envelope compartilhado; o front usa o payload global (canal map).
   * `eventId` determinístico `diag:<canStart>:<pendingRequests>:<reasons-hash>`
   * — reprocessar o mesmo estado não gera evento novo (dedup no servidor).
   */
  async enqueueDeployDiagnostics(diagnostics: { canStart: boolean; pendingRequests: number; reasons: string[] }): Promise<RealtimeOutboxEvent | null> {
    const reasons = diagnostics.reasons.map(String)
    return this.enqueueDerived({
      taskId: 0,
      sourceTaskId: 'motor',
      type: 'deploy.diagnostics.updated',
      payload: {
        canStart: Boolean(diagnostics.canStart),
        pendingRequests: Number(diagnostics.pendingRequests ?? 0),
        reasons,
        managedProjectId: null,
      },
      eventId: deployDiagnosticsEventId({
        canStart: Boolean(diagnostics.canStart),
        pendingRequests: Number(diagnostics.pendingRequests ?? 0),
        reasons,
      }),
    })
  }

  /**
   * Núcleo comum: grava no realtime_event_outbox com eventId informado
   * (determinístico) e perTaskSeq por tarefa (task_id 0 usa sequência
   * própria, mesma convenção do motor.activity.updated).
   */
  private async enqueueDerived(input: {
    taskId: number
    sourceTaskId: string | null
    type: RealtimeEventType
    payload: Record<string, unknown>
    eventId: string
    occurredAt?: string
  }): Promise<RealtimeOutboxEvent> {
    const connection = await this.pool.getConnection()
    try {
      let identity: TaskIdentity | null = null
      if (input.taskId !== 0) {
        const [identityRows] = await connection.query<TaskIdentity[]>(
          'SELECT id, external_id, projeto_id FROM tarefas WHERE id = ? LIMIT 1', [input.taskId],
        )
        identity = identityRows?.[0] ?? null
        if (!identity) throw new Error(`Tarefa ${input.taskId} não encontrada para evento derivado`)
      }
      const [sequenceRows] = await connection.query<RowDataPacket[]>(
        'SELECT COALESCE(MAX(per_task_seq), 0) + 1 AS next_seq FROM realtime_event_outbox WHERE task_id = ? FOR UPDATE',
        [input.taskId],
      ) as [RowDataPacket[], unknown]
      const perTaskSeq = Number(sequenceRows[0]?.next_seq ?? 1)
      const createdAt = mysqlDateTimeValue(input.occurredAt ?? new Date().toISOString())
      const payload = { ...input.payload, managedProjectId: identity ? Number(identity.projeto_id) : input.payload.managedProjectId ?? null }
      await connection.query<ResultSetHeader>(
        `INSERT INTO realtime_event_outbox
         (event_id, task_id, source_task_id, project_id, subtask_id, type, previous_status, status,
          payload, per_task_seq, delivery_status, attempts, created_at)
         VALUES (?, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?, 'pending', 0, ?)`,
        [input.eventId, input.taskId, input.sourceTaskId ?? identity?.external_id ?? null,
          this.realtimeTenantProjectId, input.type, JSON.stringify(payload), perTaskSeq, createdAt],
      )
      return {
        eventId: input.eventId, taskId: input.taskId, sourceTaskId: input.sourceTaskId,
        projectId: this.realtimeTenantProjectId, subtaskId: null, type: input.type,
        previousStatus: null, status: null, payload, perTaskSeq, createdAt: createdAt ?? new Date().toISOString(),
      }
    } finally {
      connection.release()
    }
  }

  /**
   * Resolve o id numérico de `tarefas` a partir do external_id (ou do próprio
   * id numérico). Usado pelos eventos derivados: o fato persistido referencia
   * a tarefa pelo external_id, mas o envelope/subscription do canal task usa
   * o id numérico (contrato zod `taskId: int > 0`).
   */
  private async resolveTaskIdForHistoryEntry(taskId: string | null | undefined): Promise<number | null> {
    if (taskId == null || taskId === '') return null
    if (/^\d+$/.test(taskId)) return Number(taskId)
    const [rows] = await this.pool.query<TaskIdentity[]>(
      'SELECT id, external_id, projeto_id FROM tarefas WHERE external_id = ? LIMIT 1', [taskId],
    )
    return rows?.[0] ? Number(rows[0].id) : null
  }

  private async readCounters(connection: PoolConnection, taskId: number): Promise<Record<string, number>> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS total,
          COALESCE(SUM(status = 'pending'), 0) AS pending,
          COALESCE(SUM(status IN ('running', 'delivered', 'verifying')), 0) AS running,
          COALESCE(SUM(status IN ('verified', 'superseded')), 0) AS completed,
          COALESCE(SUM(status IN ('failed', 'blocked')), 0) AS failed
         FROM subtarefas WHERE tarefa_id = ?`, [taskId],
    )
    const row = (rows[0] ?? {}) as Record<string, unknown>
    return Object.fromEntries(['total', 'pending', 'running', 'completed', 'failed']
      .map(key => [key, Number(row[key] ?? 0)]))
  }

  private async lockTask(connection: PoolConnection, taskId: string | number): Promise<TaskIdentity | null> {
    const [rows] = await connection.query<TaskIdentity[]>(
      `SELECT id, external_id, projeto_id FROM tarefas
       WHERE external_id = ? OR CAST(id AS CHAR) = ? LIMIT 1 FOR UPDATE`, [taskId, taskId],
    )
    return rows[0] ?? null
  }

  private async insertEvent(
    connection: PoolConnection,
    identity: TaskIdentity,
    event: Omit<RealtimeOutboxEvent, 'eventId' | 'perTaskSeq' | 'createdAt'>,
    reutilizarEventoId?: string,
    perTaskSeqOverride?: number,
  ): Promise<RealtimeOutboxEvent> {
    const createdAt = new Date().toISOString()
    const payload = { ...event.payload, managedProjectId: Number(identity.projeto_id) }
    // task-p2-1359/2631 (subtarefa 3): re-emissão da fronteira reaproveita a
    // linha viva em vez de acumular — a linha passa a Carregar a transição
    // corrente (mesmo destino já em trânsito: refresh; destino novo: UPDATE
    // completo com a sequência reancorada por `append`). Linhas published e
    // non-status nunca são tocadas. attempts NÃO são resetadas quando a linha
    // em trânsito é atualizada — pertencem às tentativas de entrega dela.
    if (reutilizarEventoId) {
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT per_task_seq FROM realtime_event_outbox
          WHERE event_id = ? AND delivery_status IN ('pending', 'failed') LIMIT 1 FOR UPDATE`,
        [reutilizarEventoId],
      )
      const perTaskSeq = Number(rows[0]?.per_task_seq ?? perTaskSeqOverride ?? 1)
      await connection.query<ResultSetHeader>(
        `UPDATE realtime_event_outbox
            SET previous_status = ?, status = ?, payload = ?, per_task_seq = ?,
                delivery_status = 'pending', next_attempt_at = NULL, last_error = NULL,
                created_at = NOW()
          WHERE event_id = ? AND delivery_status IN ('pending', 'failed')`,
        [event.previousStatus, event.status, JSON.stringify(payload), perTaskSeq, reutilizarEventoId],
      )
      await this.registrarStatusPublicado(connection, identity, event)
      return { ...event, payload, eventId: reutilizarEventoId, perTaskSeq, createdAt }
    }
    let perTaskSeq = perTaskSeqOverride
    if (perTaskSeq == null) {
      const [sequenceRows] = await connection.query<RowDataPacket[]>(
        'SELECT COALESCE(MAX(per_task_seq), 0) + 1 AS next_seq FROM realtime_event_outbox WHERE task_id = ? FOR UPDATE',
        [identity.id],
      )
      perTaskSeq = Number(sequenceRows[0]?.next_seq ?? 1)
    }
    const eventId = randomUUID()
    // Toda emissão canônica de status supersede obsoletas da própria tarefa
    // ANTES do append: re-emitir/reconciliar nunca deixa buraco defunto
    // prendendo a sequência nova atrás dele. A chamada é idempotente — quando
    // `publicarSeDivergente` já reancorou na mesma transação, é no-op.
    if (identity.id > 0 && event.type === 'task.status.changed') {
      await this.supersedeObsoletas(connection, identity.id, event.status)
    }
    await connection.query<ResultSetHeader>(
      `INSERT INTO realtime_event_outbox
       (event_id, task_id, source_task_id, project_id, subtask_id, type, previous_status, status,
        payload, per_task_seq, delivery_status, attempts, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NOW())`,
      [eventId, event.taskId, event.sourceTaskId, event.projectId, event.subtaskId, event.type,
        event.previousStatus, event.status, JSON.stringify(payload), perTaskSeq],
    )
    await this.registrarStatusPublicado(connection, identity, event)
    return { ...event, payload, eventId, perTaskSeq, createdAt }
  }

  /**
   * Registro fiel do último status publicado por tarefa
   * (`realtime_task_status_state`, migration 0017). Alimenta o reconciliador
   * de drift na MESMA transação do outbox: se o commit do fato/evento não
   * acontecer, o registro também não. Só eventos de tarefa carregam o status
   * derivado (`task.status.changed` e `task.counters.updated` trazem o
   * `status` resolvido pela fronteira); eventos de subtarefa/projeção ficam
   * fora — seu `status` não é o status da tarefa.
   */
  private async registrarStatusPublicado(
    connection: PoolConnection,
    identity: TaskIdentity,
    event: { type: RealtimeEventType; status: string | null },
  ): Promise<void> {
    if (event.type !== 'task.status.changed' && event.type !== 'task.counters.updated') return
    if (!event.status) return
    await connection.query(
      `INSERT INTO realtime_task_status_state (task_id, last_status, updated_at)
       VALUES (?, ?, NOW())
       ON DUPLICATE KEY UPDATE last_status = VALUES(last_status), updated_at = NOW()`,
      [identity.id, event.status],
    )
  }

  /**
   * task-p2-1359/2631 (subtarefa 3): marca como 'superseded' as linhas NÃO
   * publicadas da tarefa cujo DESTINO (`status`) foi superado pela transição
   * corrente — apenas entre as que compartilham o MESMO tipo do transportador
   * re-emitido. Linhas published/superseded nunca são tocadas; eventos de outro
   * tipo ficam fora (preservam semântica histórica — p.ex. contadores emitidos
   * por caminhos que não reancoram).
   *
   * Efeito no caminho de entrega: sem esta reancoragem, cada ciclo do
   * reconciliador acrescentava OUTRO pending idêntico ao destino — o loop
   * infinito de emissão-sem-entrega da evidência 1415/1416 (~35.000 attempts em
   * ~1h). Com supersede antes do append, só a linha corrente sobrevive.
   */
  private async supersedeObsoletas(
    connection: PoolConnection,
    taskId: number,
    destinoCorrente: string | null,
    tipo: 'task.status.changed' | 'task.counters.updated' = 'task.status.changed',
  ): Promise<void> {
    if (taskId <= 0) return
    await connection.query(
      `UPDATE realtime_event_outbox o
          SET o.delivery_status = 'superseded'
         WHERE o.task_id = ?
           AND o.type = ?
           AND o.delivery_status NOT IN ('published', 'superseded')
           AND (o.status IS NULL OR o.status <> ?)`,
      [taskId, tipo, destinoCorrente],
    )
  }

  /**
   * task-p2-1359/2631 (subtarefa 3): decide o transportador da transição
   * CORRENTE antes do append, dentro da MESMA transação sob lock da tarefa:
   *
   * 1. `failed` pronto (next_attempt_at vencido/NULL) com o destino corrente →
   *    RESGATE: a linha própria do incidente (attempts altíssimos, HTTP 429/400
   *    em loop) é trazida de volta como a transição corrente, reancorada para
   *    além de qualquer bloqueador vivo.
   * 2. `pending` com o destino corrente → destino já está em trânsito; não
   *    re-emite (sem acúmulo de linha, sem attempts queimados). A entrega
   *    posterior dela confirma o registro.
   * 3. `failed` em backoff com o destino corrente → idem, aguarda a janela.
   * 4. Nenhum transportador do destino: obsoletas do mesmo tipo viram
   *    'superseded' e a nova linha é inserida REANCORADA — `MAX(per_task_seq)`
   *    entre as bloqueadoras VIVAS da tarefa (gate R3 do dispatcher: 'pending';
   *    postdeploy-3ad93856-1436/2819: 'failed' conta enquanto viva na fila) + 1.
   *    Assim a subtração unsigned `per_task_seq - N` do gate jamais recebe linha
   *    nova em seq low (causa da regressão ER_DATA_OUT_OF_RANGE do ciclo de entrega
   *    observado no primeiro run desta subtarefa). Linhas 'dead' não ancoram mais:
   *    são buracos terminais já destravados pelo bypass — segurar o apêndice atrás
   *    delas era exatamente o head-of-line permanente corrigido nesta subtarefa.
   * Linhas com `status IS NULL` (contadores, eventos antigos) nunca são
   * escolhidas como transportador de status.
   */
  private async reancorarSequencia(
    connection: PoolConnection,
    taskId: number,
    current: DerivedTaskStatus | null,
  ): Promise<{ reutilizarEventoId?: string; novaSeq: number; previousStatusAtual: string | null } | null> {
    if (taskId <= 0) {
      const [seqRows] = await connection.query<RowDataPacket[]>(
        'SELECT COALESCE(MAX(per_task_seq), 0) + 1 AS next_seq FROM realtime_event_outbox WHERE task_id = ?',
        [taskId],
      )
      return { novaSeq: Number(seqRows[0]?.next_seq ?? 1), previousStatusAtual: null }
    }
    const [rows] = await connection.query<Array<RowDataPacket & {
      event_id: string; delivery_status: string; per_task_seq: number; previous_status: string | null
    }>>(
      `SELECT event_id, delivery_status, per_task_seq, previous_status
         FROM realtime_event_outbox
        WHERE task_id = ? AND type = 'task.status.changed'
          AND status = ? AND delivery_status IN ('pending', 'failed', 'dead')
        ORDER BY per_task_seq ASC
        FOR UPDATE`,
      [taskId, current],
    )
    // (1) resgate de failed pronto — a linha do incidente volta como corrente.
    const resgate = rows.find(r =>
      r.delivery_status === 'failed' && r.event_id !== undefined,
    )
    if (resgate) {
      const ancora = await this.seqAncora(connection, taskId)
      return { reutilizarEventoId: resgate.event_id, novaSeq: ancora, previousStatusAtual: resgate.previous_status }
    }
    const pending = rows.find(r => r.delivery_status === 'pending')
    if (pending) return null // (2) destino já em trânsito: não acumula linha nem queima attempts
    const failedBackoff = rows.find(r => r.delivery_status === 'failed')
    if (failedBackoff) {
      // (3) 'failed': só há transportador elegível se a janela de backoff do
      // despachante já venceu (next_attempt_at NULL/atrasado). Em backoff vivo,
      // o destino está em trânsito e nada é re-emitido neste ciclo.
      const [frows] = await connection.query<Array<RowDataPacket & { pronto: number }>>(
        `SELECT COUNT(*) AS pronto FROM realtime_event_outbox
          WHERE task_id = ? AND type = 'task.status.changed' AND status = ?
            AND delivery_status = 'failed' AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())`,
        [taskId, current],
      )
      if (Number(frows[0]?.pronto ?? 0) === 0) return null
      const ancora = await this.seqAncora(connection, taskId)
      return { reutilizarEventoId: failedBackoff.event_id, novaSeq: ancora, previousStatusAtual: failedBackoff.previous_status }
    }
    // (4) nenhum transportador do destino corrente.
    await this.supersedeObsoletas(connection, taskId, current)
    const [seqRows] = await connection.query<RowDataPacket[]>(
      'SELECT COALESCE(MAX(per_task_seq), 0) + 1 AS next_seq FROM realtime_event_outbox WHERE task_id = ?',
      [taskId],
    )
    const maxSeq = Number(seqRows[0]?.next_seq ?? 1) - 1
    const ancora = await this.seqAncora(connection, taskId)
    // A ancora só cresce: se houver vivo em seq high (dead/pending de outro
    // destino), a nova linha vai para além dele; caso contrário é o apêndice
    // natural da sequência.
    return { novaSeq: Math.max(maxSeq, ancora - 1) + 1, previousStatusAtual: null }
  }

  /**
   * Sequência-alvo para reancoragem: 1 + MAX(per_task_seq) entre as linhas da
   * tarefa que o gate R3 do dispatcher ainda trata como bloqueadoras VIVAS a qualquer distância ('pending'; postdeploy-3ad93856-1436/2819: 'failed' conta enquanto viva na fila; 'dead' é buraco terminal e nunca mais conteia). Sem linhas assim, devolve 0 (sentinela: "sem âncora").
   */
  private async seqAncora(connection: PoolConnection, taskId: number): Promise<number> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT COALESCE(MAX(per_task_seq), 0) AS max_viva
         FROM realtime_event_outbox
        WHERE task_id = ? AND delivery_status IN ('pending', 'failed')`,
      [taskId],
    )
    const maxViva = Number(rows[0]?.max_viva ?? 0)
    return maxViva > 0 ? maxViva + 1 : 0
  }
}

export type RealtimeMutationQueryable = Pool | PoolConnection | SqlQueryable

/**
 * eventId determinístico de deploy.diagnostics.updated (B6): derivado do
 * estado persistido (canStart/pendingRequests/reasons). Reprocessar o mesmo
 * estado produz o mesmo eventId → dedup no servidor/restart não duplica.
 */
export function deployDiagnosticsEventId(diagnostics: { canStart: boolean; pendingRequests: number; reasons: string[] }): string {
  const hash = createHash('sha256').update(JSON.stringify(diagnostics.reasons.map(String))).digest('hex').slice(0, 16)
  return `diag:${diagnostics.canStart ? 1 : 0}:${Number(diagnostics.pendingRequests ?? 0)}:${hash}`
}

/**
 * task-p2-1402/2498 — MySQL 8.4 (host real) rejeita ISO-8601 com `T`/`Z` em
 * coluna TIMESTAMP sob STRICT_TRANS_TABLES (`Incorrect datetime value`), e a
 * projeção `history.entry.created` morria silenciosamente no catch best-effort
 * do chamador. Converte para o formato canônico `YYYY-MM-DD HH:MM:SS(.sss)`
 * (UTC do servidor, mesmo instante); valores já compatíveis passam intactos.
 */
export function mysqlDateTimeValue(value: string | Date | null | undefined): string | null {
  if (value == null) return null
  const iso = value instanceof Date ? value.toISOString() : String(value)
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})?$/.exec(iso.trim())
  if (!match) return iso
  const [, date, time, frac, zone] = match
  if (!zone || zone === 'Z') return `${date} ${time}${frac ?? ''}`
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return `${date} ${time}${frac ?? ''}`
  return `${parsed.getUTCFullYear()}-${String(parsed.getUTCMonth() + 1).padStart(2, '0')}-${String(parsed.getUTCDate()).padStart(2, '0')} ${parsed.toISOString().slice(11, 23)}`
}
