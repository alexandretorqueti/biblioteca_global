import type { Pool, RowDataPacket } from 'mysql2/promise'

interface ExpiredClaimRow extends RowDataPacket {
  message_id: string
  task_id: string | null
  message_type: string | null
  outbox_message_id: string | null
}

export interface MessageProcessingClaimReconcilerConfig {
  intervalMs?: number
  processingTimeoutSeconds?: number
}

export interface MessageProcessingClaimReconciliation {
  failed: number
  requeued: number
  withoutOutbox: number
}

/** Fila dos comandos de execução — MESMA fonte do produtor original (start.ts mainQueue / DevelopmentExecutionRepository). */
const COMMANDS_QUEUE_DEFAULT = 'motor.commands'
/** Espelho local de POSTDEPLOY_QUEUE_ENV/DEFAULT em monitor/PostDeployVerifier.ts (resolvePostDeployQueueName). */
const POSTDEPLOY_QUEUE_ENV = 'MOTOR_POSTDEPLOY_QUEUE'
const POSTDEPLOY_QUEUE_DEFAULT = 'motor.postdeploy'
/** Fila dedicada do monitor — MESMA fonte dos produtores TASK_BLOCKED ('motor.monitor'). */
const MONITOR_QUEUE_DEFAULT = 'motor.monitor'

/** Resolve a fila de destino por tipo, usando as MESMAS envs/fallbacks dos produtores originais. */
function resolveDestinationQueue(messageType: string): string | null {
  switch (messageType) {
    case 'SUBTASK_EXECUTION_REQUESTED': // SubtaskExecutionConsumer escuta na fila principal.
    case 'SUBTASK_VERIFICATION_REQUESTED': // TaskUnblockedConsumer publica SUBTASK_VERIFICATION_REQUESTED em motor.commands.
      return process.env.MOTOR_RABBITMQ_QUEUE || COMMANDS_QUEUE_DEFAULT
    case 'EXECUTION_COMPLETED': // Contrato da subtarefa citado no finding; consumidor permanece na fila principal.
      return process.env.MOTOR_RABBITMQ_QUEUE || COMMANDS_QUEUE_DEFAULT
    case 'DEPLOY_BATCH_SUCCEEDED': // DeployRepository usa insertOutboxMessage(..., resolvePostDeployQueueName()).
      return postDeployQueue()
    case 'DEPLOY_BATCH_FAILED': // O produtor original roteia pelo caminho padrão (fila principal).
      return process.env.MOTOR_RABBITMQ_QUEUE || COMMANDS_QUEUE_DEFAULT
    case 'TASK_BLOCKED': // MonitorResolutionConsumer/MonitorBlockerReconciler usam a fila dedicada do monitor.
      return process.env.MOTOR_MONITOR_QUEUE || MONITOR_QUEUE_DEFAULT
    case 'TEST_RUN_REQUESTED': // TestGateOrchestrator publica na gateQueue = MOTOR_TEST_GATE_QUEUE || 'motor.test-gates'.
      return process.env.MOTOR_TEST_GATE_QUEUE || 'motor.test-gates'
    default:
      return null // Tipo sem builder conhecido → não republicar.
  }
}

/** Mesma resolução de resolvePostDeployQueueName() (env trim + default canônico), sem importar o grafo do PostDeployVerifier. */
function postDeployQueue(): string {
  const value = process.env[POSTDEPLOY_QUEUE_ENV]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : POSTDEPLOY_QUEUE_DEFAULT
}

type Queryable = Pick<Pool, 'query'>

interface TaskRow extends RowDataPacket { id: number; external_id: string | null }

/** task_id do MPS pode ser external_id OU id numérico — mesmo padrão COLLATE de DevelopmentSessionRecoveryReconciler. */
async function findTasks(pool: Queryable, taskIdRaw: string): Promise<TaskRow[]> {
  if (!taskIdRaw) return []
  const [rows] = await pool.query<Array<TaskRow>>(
    `SELECT t.id, t.external_id FROM tarefas t
      WHERE t.external_id COLLATE utf8mb4_unicode_ci = ? OR CAST(t.id AS CHAR) COLLATE utf8mb4_unicode_ci = ?`,
    [taskIdRaw, taskIdRaw],
  )
  return rows ?? []
}

interface RebuildOk { ok: true; destination_queue: string; executionId: string; payload: Record<string, unknown> }
interface RebuildFail { ok: false; reason: string }
type RebuildResult = RebuildOk | RebuildFail

function fail(reason: string): RebuildResult { return { ok: false, reason } }

function isPositiveInt(value: unknown): value is number {
  const n = Number(value)
  return Number.isInteger(n) && n > 0
}

/** SUBTASK_EXECUTION_REQUESTED/SUBTASK_VERIFICATION_REQUESTED: subtarefa candidata ÚNICA com status compatível + subtaskId válido. */
async function rebuildSubtaskMessage(
  pool: Queryable, row: ExpiredClaimRow, messageType: 'SUBTASK_EXECUTION_REQUESTED' | 'SUBTASK_VERIFICATION_REQUESTED',
): Promise<RebuildResult> {
  const tasks = await findTasks(pool, String(row.task_id ?? '').trim())
  if (tasks.length !== 1) return fail(tasks.length === 0 ? 'task_not_found' : `task_ambiguous:${tasks.length}`)
  // Status compatível exigido pela spec: 'running' p/ execução; para verificação o consumer busca contexto
  // em getExecutionContext(taskId, subtaskId, 'delivered') — a subtarefa fica 'verifying' logo após o dispatch.
  const taskId = tasks[0]?.id ?? null
  if (!taskId) return fail('task_not_found')
  const wantedStatuses = messageType === 'SUBTASK_EXECUTION_REQUESTED' ? ['running'] : ['delivered', 'verifying']
  const [subtasks] = await pool.query<Array<RowDataPacket & { id: number }>>(
    `SELECT s.id FROM subtarefas s WHERE s.tarefa_id=? AND s.status IN (?) ORDER BY s.updated_at DESC LIMIT 3`,
    [taskId, wantedStatuses],
  )
  if ((subtasks ?? []).length !== 1) return fail(`no_unique_subtask_candidate:${(subtasks ?? []).length}`)
  const subtaskId = Number((subtasks as Array<{ id: number }>)[0]?.id)
  if (!isPositiveInt(subtaskId)) return fail('invalid_subtask_id')

  let executionId = `${messageType.toLowerCase()}-recovery-${row.message_id}`
  try {
    const [executions] = await pool.query<Array<RowDataPacket & { execution_id?: string | null }>>(
      `SELECT e.execution_id FROM motor_active_executions e WHERE e.subtarefa_id=? ORDER BY e.started_at DESC LIMIT 2`,
      [subtaskId],
    )
    const uniqueIds = [...new Set((executions ?? []).map(e => String(e?.execution_id ?? '')))].filter(Boolean)
    if (uniqueIds.length === 1 && uniqueIds[0]) executionId = uniqueIds[0]! // senão fica o identificador determinístico.
  } catch { /* tabela ausente em cenários reduzidos — segue com o identificador determinístico */ }

  return { ok: true, destination_queue: resolveDestinationQueue(messageType)!, executionId, payload: { subtaskId, recoveredFromExpiredClaim: true, originalMessageId: row.message_id } }
}

/** DEPLOY_BATCH_SUCCEEDED/FAILED: batchId derivado de deploy_requests⋈deploy_batches associado à tarefa da mensagem. */
async function rebuildDeployBatchMessage(pool: Queryable, row: ExpiredClaimRow): Promise<RebuildResult> {
  const tasks = await findTasks(pool, String(row.task_id ?? '').trim())
  if (tasks.length !== 1) return fail(tasks.length === 0 ? 'task_not_found' : `task_ambiguous:${tasks.length}`)
  const taskId = tasks[0]?.id
  if (!taskId) return fail('task_not_found')
  let batches: Array<RowDataPacket & { batch_id?: string | null }> = []
  try {
    ;[batches] = await pool.query<Array<RowDataPacket & { batch_id?: string | null }>>(
      `SELECT DISTINCT b.batch_id FROM deploy_requests dr INNER JOIN deploy_batches b ON b.batch_id=dr.batch_id WHERE dr.tarefa_id=? ORDER BY b.id DESC LIMIT 3`,
      [taskId],
    )
  } catch { /* tabelas ausentes em cenários reduzidos */ }
  const uniqueBatches = [...new Set((batches ?? []).map(b => String(b?.batch_id ?? '')).filter(Boolean))]
  if (uniqueBatches.length !== 1) return fail(uniqueBatches.length === 0 ? 'deploy_batch_not_localizable' : `deploy_batch_ambiguous:${uniqueBatches.length}`)
  // Contrato mínimo do PostDeployVerifier/queue consumer de motor.postdeploy: payload com batchId.
  return { ok: true, destination_queue: resolveDestinationQueue(String(row.message_type ?? ''))!, executionId: `recovery-${row.message_id}`, payload: { batchId: uniqueBatches[0], recoveredFromExpiredClaim: true, originalMessageId: row.message_id } }
}

/** TASK_BLOCKED: sem builder de payload dedicado na spec — o MonitorResolutionConsumer opera a partir do bloqueio ativo da tarefa. */
async function rebuildTaskBlockedMessage(pool: Queryable, row: ExpiredClaimRow): Promise<RebuildResult> {
  const tasks = await findTasks(pool, String(row.task_id ?? '').trim())
  if (tasks.length !== 1) return fail(tasks.length === 0 ? 'task_not_found' : `task_ambiguous:${tasks.length}`)
  const taskId = tasks[0]?.id
  if (!taskId) return fail('task_not_found')
  let blocks: Array<RowDataPacket & { id?: number }> = []
  try {
    ;[blocks] = await pool.query<Array<RowDataPacket & { id?: number }>>(
      `SELECT b.id FROM bloqueios b WHERE b.tarefa_id=? AND b.resolved_at IS NULL ORDER BY b.created_at DESC LIMIT 3`,
      [taskId],
    )
  } catch { /* tabela ausente em cenários reduzidos */ }
  // Payload mínimo honesto (blockReason opcional no contrato TaskBlockedPayload); taskId via coluna task_id do outbox.
  void blocks // Existência de bloqueio não é pré-requisito do consumer (findActiveBlocker redireciona). Mantém fila correta.
  return { ok: true, destination_queue: resolveDestinationQueue('TASK_BLOCKED')!, executionId: `recovery-${row.message_id}`, payload: { recoveredFromExpiredClaim: true, originalMessageId: row.message_id } }
}

/** TEST_RUN_REQUESTED: jobId localizável por request_message_id; sem builder conhecido para o restante → não publicar. */
async function rebuildTestRunMessage(pool: Queryable, row: ExpiredClaimRow): Promise<RebuildResult> {
  let jobs: Array<RowDataPacket & { id?: number }> = []
  try {
    ;[jobs] = await pool.query<Array<RowDataPacket & { id?: number }>>(
      `SELECT j.id FROM test_gate_jobs j WHERE j.request_message_id=? LIMIT 3`,
      [String(row.message_id ?? '').trim()],
    )
  } catch { /* tabela ausente em cenários reduzidos */ }
  const uniqueJobs = [...new Set((jobs ?? []).map(j => Number(j?.id)).filter(isPositiveInt))]
  if (uniqueJobs.length !== 1) return fail(uniqueJobs.length === 0 ? 'test_job_not_localizable' : `test_job_ambiguous:${uniqueJobs.length}`)
  // TestGateConsumer exige payload.jobId inteiro positivo e claim do job pendente — reproduzido aqui.
  return { ok: true, destination_queue: resolveDestinationQueue('TEST_RUN_REQUESTED')!, executionId: `recovery-${row.message_id}`, payload: { jobId: uniqueJobs[0], recoveredFromExpiredClaim: true, originalMessageId: row.message_id } }
}

/** Recupera claims de mensagens que ficaram processing após a morte do consumidor. */
export class MessageProcessingClaimReconciler {
  private timer: NodeJS.Timeout | null = null
  private running = false
  private readonly intervalMs: number
  private readonly processingTimeoutSeconds: number

  constructor(
    private readonly pool: Pool,
    config: MessageProcessingClaimReconcilerConfig = {},
  ) {
    this.intervalMs = config.intervalMs ?? 300_000
    this.processingTimeoutSeconds = config.processingTimeoutSeconds ?? 300
  }

  async reconcile(): Promise<MessageProcessingClaimReconciliation> {
    if (this.running) return { failed: 0, requeued: 0, withoutOutbox: 0 }
    this.running = true
    try {
      const [rows] = await this.pool.query<ExpiredClaimRow[]>(
        `SELECT state.message_id, state.task_id, state.message_type, outbox.message_id AS outbox_message_id
           FROM motor_message_processing_state state
           LEFT JOIN motor_outbox outbox ON outbox.message_id COLLATE utf8mb4_unicode_ci = state.message_id
          WHERE state.status = 'processing'
            AND (
              state.timeout_at < NOW()
              OR (state.timeout_at IS NULL AND state.started_at < DATE_SUB(NOW(), INTERVAL ? SECOND))
            )
          ORDER BY state.started_at, state.message_id`,
        [this.processingTimeoutSeconds],
      )
      const result: MessageProcessingClaimReconciliation = { failed: 0, requeued: 0, withoutOutbox: 0 }
      for (const row of rows) {
        const [updated] = await this.pool.query<any>(
          `UPDATE motor_message_processing_state
              SET status = 'failed', completed_at = NULL, timeout_at = NULL,
                  error_message = 'Claim de processamento expirado; mensagem recuperada pelo reconciliador'
            WHERE message_id = ? AND status = 'processing'
              AND (
                timeout_at < NOW()
                OR (timeout_at IS NULL AND started_at < DATE_SUB(NOW(), INTERVAL ? SECOND))
              )`,
          [row.message_id, this.processingTimeoutSeconds],
        )
        if (Number(updated?.affectedRows ?? 0) === 0) continue

        result.failed++
        if (row.outbox_message_id) {
          // Ramo COM outbox — preservado integralmente (requeue pending).
          await this.pool.query(
            `UPDATE motor_outbox
                SET status = 'pending', published_at = NULL,
                    last_error = 'Republicada após expiração do claim de processamento', updated_at = NOW()
              WHERE message_id = ?`,
            [row.outbox_message_id],
          )
          result.requeued++
          console.warn(JSON.stringify({ event: 'message_processing_claim_requeued', message_id: row.message_id }))
        } else {
          const taskId = row.task_id?.trim() || null
          const messageType = row.message_type?.trim() || null

          let rebuild: RebuildResult | null = null
          try {
            switch (messageType) {
              case 'SUBTASK_EXECUTION_REQUESTED':
              case 'SUBTASK_VERIFICATION_REQUESTED': rebuild = await rebuildSubtaskMessage(this.pool, row, messageType); break;
              case 'DEPLOY_BATCH_SUCCEEDED': case 'DEPLOY_BATCH_FAILED': rebuild = await rebuildDeployBatchMessage(this.pool, row); break;
              case 'TASK_BLOCKED': rebuild = await rebuildTaskBlockedMessage(this.pool, row); break;
              case 'TEST_RUN_REQUESTED': rebuild = await rebuildTestRunMessage(this.pool, row); break;
              default: rebuild = fail('sem_builder_para_tipo'); break; // Tipo sem builder conhecido → não publicar.
            }
          } catch (error) {
            rebuild = fail(`rebuild_error:${error instanceof Error ? error.message : String(error)}`)
          }

          if (!rebuild.ok) {
            // R3: reconstrução impossível/ambígua — NÃO publica payload sintético inválido. Mantém failed + warn dedicado.
            result.withoutOutbox++
            console.warn(JSON.stringify({ event: 'message_processing_claim_expired_not_republished', message_id: row.message_id, task_id: taskId, message_type: messageType, reason: rebuild.reason }))
            continue
          }

          const destinationQueue = resolveDestinationQueue(messageType ?? '')! // Reavalia envs no momento do insert (fonte única).
          await this.pool.query(
            `INSERT INTO motor_outbox
               (message_id, type, destination_queue, task_id, execution_id, payload_json, timestamp, correlation_id, causation_id, status, attempt)
             VALUES (?, ?, ?, ?, ?, ?, NOW(), NULL, NULL, 'pending', 0)
             ON DUPLICATE KEY UPDATE message_id = message_id`,
            [row.message_id, messageType!, destinationQueue, taskId!, rebuild.executionId, JSON.stringify(rebuild.payload)],
          )
          result.withoutOutbox++
          console.warn(JSON.stringify({ event: 'message_processing_claim_expired_without_outbox_rebuilt', message_id: row.message_id, task_id: taskId, message_type: messageType }))
        }
      }
      return result
    } catch (error) {
      console.error('[MessageProcessingClaimReconciler] falha na reconciliação:', error instanceof Error ? error.message : error)
      return { failed: 0, requeued: 0, withoutOutbox: 0 }
    } finally {
      this.running = false
    }
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.reconcile(), this.intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
