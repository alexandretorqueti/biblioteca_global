// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage, QueueTransport } from '../src/queue/index.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { OperationLogger } from '../src/commands/index.js'

/**
 * Guardião de exceções pré-log no PostDeployVerifier.handle (subtarefa 3 da
 * tarefa cadastro-banco-projeto-canonical-1, investigação 2026-12-22 —
 * memory/2026-12-22-investigacao-posdeploy.md).
 *
 * Antes: qualquer exceção de banco ANTES do primeiro logOperation (isActive,
 * guards de lane, claims) vazia nua do handler → QueueConsumer nack → DLQ →
 * DlqReconciler (family 'postdeploy') re-enfileira → o MESMO erro se repete
 * (loop publicar→DLQ→re-enfileirar), sem evidência persistida. Adicionalmente,
 * claimVerification/claimRetryVerification engoliam o erro (catch→false) e o
 * handle registrava o skip 'postdeploy_already_claimed' — falha de banco
 * mascarada de skip silencioso.
 *
 * Agora (comportamentos sob teste):
 *  - erro de BANCO/infra → handle RESOLVE (ack consciente): contexto
 *    persistido (operação 'failed' + evento estruturado + chat da tarefa
 *    vinculada), NENHUMA re-publicação (sem outbox, sem transport.publish),
 *    retomada level-triggered cuida do re-drive.
 *  - erro NÃO-classificado → handle RE-LANÇA (DLQ deliberada pela taxonomia do
 *    consumidor) após persistir o mesmo contexto.
 *  - duplicata legítima continua o skip honesto 'postdeploy_already_claimed'
 *    (sem prelog_failure, sem alerta).
 */

const BATCH_ID = 'batch-guardiao-2312'
const TASK_ID = 'task-912'

interface Behavior {
  laneCountError?: unknown
  claimError?: unknown
  claimRetryError?: unknown
  claimAffectedRows?: number
  claimRetryAffectedRows?: number
  findVerificationError?: unknown
  findVerificationRow?: Record<string, unknown> | null
}

/** mysql2-like: código ER_* + errno + sqlState (a digital do incidente 1146). */
function dbError(message: string, code: string, errno: number, sqlState: string): Error {
  return Object.assign(new Error(message), { code, errno, sqlState })
}

function createHarness(behavior: Behavior = {}) {
  const sqlCalls: Array<{ sql: string; params?: unknown[] }> = []
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      sqlCalls.push({ sql: String(sql), params })
      const sqlLower = String(sql).toLowerCase().trim()

      // isActive() — flag sempre ligada: o teste exercita os guardas seguintes.
      if (sqlLower.includes('motor_configuracoes')) return [[{ valor: true }]] as never

      // countLivePostDeployLeases via postDeployLaneHasCapacity.
      if (sqlLower.includes('count(') && sqlLower.includes('motor_active_executions')) {
        if (behavior.laneCountError) throw behavior.laneCountError
        return [[{ total: 0 }]] as never
      }

      // claimVerification (INSERT IGNORE pending).
      if (sqlLower.includes('insert ignore into motor_postdeploy_verifications')) {
        if (behavior.claimError) throw behavior.claimError
        return [{ affectedRows: behavior.claimAffectedRows ?? 1 }] as never
      }

      // claimRetryVerification (CAS pending→running).
      if (sqlLower.includes('update motor_postdeploy_verifications') && sqlLower.includes("'running'")) {
        if (behavior.claimRetryError) throw behavior.claimRetryError
        return [{ affectedRows: behavior.claimRetryAffectedRows ?? 1 }] as never
      }

      // findVerification (SELECT da linha de verificação).
      if (sqlLower.includes('select') && sqlLower.includes('motor_postdeploy_verifications')) {
        if (behavior.findVerificationError) throw behavior.findVerificationError
        const row = behavior.findVerificationRow ?? null
        return [row ? [row] : []] as never
      }

      return [[]] as never
    }),
  } as unknown as Pool & { query: ReturnType<typeof vi.fn> }

  const worker = {
    executeTask: vi.fn(async () => ({ success: true, response: 'VEREDITO: CONSISTENTE', attempts: 1, model: 'm' })),
  } as unknown as Pick<WorkerLauncher, 'executeTask'> & { executeTask: ReturnType<typeof vi.fn> }
  const prompts = {
    resolve: vi.fn(async () => ({ text: 'p', promptId: 1, versionId: 1, executionRowId: 1 })),
  } as unknown as PostDeployPromptResolver & { resolve: ReturnType<typeof vi.fn> }
  const events = { record: vi.fn(async () => {}) } as unknown as TaskEventSink & { record: ReturnType<typeof vi.fn> }
  const notifier = { notify: vi.fn(async () => {}) } as unknown as MonitorHumanNotifier & { notify: ReturnType<typeof vi.fn> }
  const logger = { append: vi.fn(async () => {}) } as unknown as OperationLogger & { append: ReturnType<typeof vi.fn> }
  const transport = {
    publish: vi.fn(async () => {}),
    ack: vi.fn(),
    nack: vi.fn(),
    deadLetter: vi.fn(async () => {}),
    connect: vi.fn(async () => {}),
    consume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  } as unknown as QueueTransport & { publish: ReturnType<typeof vi.fn> }

  // maxConcurrent=2 e delay explícitos; transporte injetado p/ provar que NADA
  // é re-publicado no caminho de ack. Slots intermediários ficam default.
  const verifier = new PostDeployVerifier(
    pool, worker, prompts, events, notifier, logger,
    undefined, undefined, undefined, undefined, undefined,
    2, 30_000, transport,
  )
  return { verifier, pool, worker, events, notifier, logger, transport, sqlCalls }
}

function successMessage(payload: Record<string, unknown> = { batchId: BATCH_ID }): QueueMessage {
  return {
    messageId: `msg-${BATCH_ID}`, type: 'DEPLOY_BATCH_SUCCEEDED', taskId: TASK_ID,
    executionId: `exec-${BATCH_ID}`, timestamp: new Date().toISOString(),
    payload, attempt: 1,
  }
}

function operationEntries(logger: { append: ReturnType<typeof vi.fn> }): Array<Record<string, unknown>> {
  return logger.append.mock.calls.map(c => c[0] as Record<string, unknown>)
}

function prelogEntries(logger: { append: ReturnType<typeof vi.fn> }): Array<Record<string, unknown>> {
  return operationEntries(logger).filter(e => e.reasonCode === 'postdeploy_prelog_failure')
}

describe('PostDeployVerifier — guardião pré-log do handle (subtarefa 3, cadastro-banco-projeto-canonical-1)', () => {
  it('erro de banco na guarda de lane ANTES do primeiro logOperation: ack consciente, sem relançar, sem re-publicar, contexto persistido', async () => {
    const m = createHarness({
      laneCountError: Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' }),
    })

    // Sem exceção nua ⇒ o QueueConsumer acka (não nack, não DLQ, não loop).
    await expect(m.verifier.handle(successMessage())).resolves.toBeUndefined()

    // Contexto persistido como operação 'failed'/'failed' com stage e decisão.
    const prelogs = prelogEntries(m.logger)
    expect(prelogs).toHaveLength(1)
    const entry = prelogs[0]!
    expect(entry.phase).toBe('failed')
    expect(entry.outcome).toBe('failed')
    expect(entry.batchId).toBe(BATCH_ID)
    expect(entry.messageId).toBe(`msg-${BATCH_ID}`)
    expect((entry.input as Record<string, unknown>).stage).toBe('lane_capacity')
    const result = entry.result as Record<string, unknown>
    expect(result.database).toBe(true)
    expect(result.decision).toBe('ack')
    expect(String(result.error)).toContain('Connection lost')

    // Evento estruturado no sink de tarefas.
    expect(m.events.record).toHaveBeenCalledWith(
      `batch:${BATCH_ID}`,
      'postdeploy_prelog_failure',
      'motor',
      expect.objectContaining({ stage: 'lane_capacity', database: true, decision: 'ack' }),
    )

    // Chat da tarefa vinculada — humano vê na hora que a auditoria não rodou.
    expect(m.notifier.notify).toHaveBeenCalledTimes(1)
    const notify = m.notifier.notify.mock.calls[0]![0] as Record<string, unknown>
    expect(notify.taskId).toBe(TASK_ID)
    expect(notify.blockReason).toBe('postdeploy_prelog_failure')
    expect(String(notify.summary)).toContain('ack consciente')

    // SEM loop publicar→DLQ→re-enfileirar: nenhuma mensagem nova publicada
    // (nem por outbox, nem por transporte direto) e nenhuma verificação iniciada.
    expect(m.transport.publish).not.toHaveBeenCalled()
    expect(m.sqlCalls.filter(c => c.sql.toLowerCase().includes('motor_outbox'))).toHaveLength(0)
    expect(m.worker.executeTask).not.toHaveBeenCalled()
  })

  it('erro 1146 no claim (ER_NO_SUCH_TABLE): falha classificada com ack — nunca mais o skip postdeploy_already_claimed como máscara', async () => {
    const m = createHarness({
      claimError: dbError("Table 'core.motor_postdeploy_verifications' doesn't exist", 'ER_NO_SUCH_TABLE', 1146, '42S02'),
    })

    await expect(m.verifier.handle(successMessage())).resolves.toBeUndefined()

    const prelogs = prelogEntries(m.logger)
    expect(prelogs).toHaveLength(1)
    expect((prelogs[0]!.input as Record<string, unknown>).stage).toBe('claim')
    const result = prelogs[0]!.result as Record<string, unknown>
    expect(result.database).toBe(true)
    expect(result.decision).toBe('ack')
    expect(String(result.error)).toContain("doesn't exist")

    // O engano antigo: catch→false virava 'postdeploy_already_claimed'.
    const entries = operationEntries(m.logger)
    expect(entries.some(e => e.reasonCode === 'postdeploy_already_claimed')).toBe(false)

    // Alerta humano + sem re-publicação.
    expect(m.notifier.notify).toHaveBeenCalledTimes(1)
    expect(m.transport.publish).not.toHaveBeenCalled()
    expect(m.sqlCalls.filter(c => c.sql.toLowerCase().includes('motor_outbox'))).toHaveLength(0)
  })

  it('erro de banco no claim de retry (payload.retry=true): stage claim_retry, ack classificado', async () => {
    const m = createHarness({
      claimRetryError: dbError('Lock wait timeout exceeded; try restarting transaction', 'ER_LOCK_WAIT_TIMEOUT', 1205, 'HY000'),
    })

    await expect(m.verifier.handle(successMessage({ batchId: BATCH_ID, retry: true }))).resolves.toBeUndefined()

    const prelogs = prelogEntries(m.logger)
    expect(prelogs).toHaveLength(1)
    expect((prelogs[0]!.input as Record<string, unknown>).stage).toBe('claim_retry')
    const result = prelogs[0]!.result as Record<string, unknown>
    expect(result.database).toBe(true)
    expect(result.decision).toBe('ack')
    expect(operationEntries(m.logger).some(e => e.reasonCode === 'postdeploy_already_claimed')).toBe(false)
    expect(m.worker.executeTask).not.toHaveBeenCalled()
  })

  it('erro de conexão (ECONNREFUSED — infra pela taxonomia canônica) na consulta de leases: ack sem republicação', async () => {
    const m = createHarness({
      laneCountError: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3308'), { code: 'ECONNREFUSED', errno: 'ECONNREFUSED', syscall: 'connect' }),
    })

    await expect(m.verifier.handle(successMessage())).resolves.toBeUndefined()

    const prelogs = prelogEntries(m.logger)
    expect(prelogs).toHaveLength(1)
    const result = prelogs[0]!.result as Record<string, unknown>
    expect(result.database).toBe(true)
    expect(result.decision).toBe('ack')
    expect(m.transport.publish).not.toHaveBeenCalled()
  })

  it('erro NÃO-DB antes do primeiro logOperation: re-lança (DLQ deliberada pela taxonomia do consumidor) após persistir operação+evento+chat', async () => {
    const boom = new TypeError("Cannot read properties of undefined (reading 'lane')")
    const m = createHarness({ laneCountError: boom })

    // Caminho explícito de DLQ: a exceção original sobe para o consumidor.
    await expect(m.verifier.handle(successMessage())).rejects.toBe(boom)

    const prelogs = prelogEntries(m.logger)
    expect(prelogs).toHaveLength(1)
    const result = prelogs[0]!.result as Record<string, unknown>
    expect(result.database).toBe(false)
    expect(result.decision).toBe('dlq')
    expect((prelogs[0]!.input as Record<string, unknown>).stage).toBe('lane_capacity')

    // Contexto ainda assim persistido nos três destinos antes de relançar.
    expect(m.events.record).toHaveBeenCalledWith(
      `batch:${BATCH_ID}`,
      'postdeploy_prelog_failure',
      'motor',
      expect.objectContaining({ decision: 'dlq', database: false }),
    )
    expect(m.notifier.notify).toHaveBeenCalledTimes(1)
    expect(String((m.notifier.notify.mock.calls[0]![0] as Record<string, unknown>).summary)).toContain('DLQ deliberada')
  })

  it('duplicata legítima (claim false por linha existente) continua o skip honesto postdeploy_already_claimed, sem prelog_failure nem alerta', async () => {
    const m = createHarness({
      claimAffectedRows: 0,
      findVerificationRow: { id: 7, batch_id: BATCH_ID, status: 'running', verdict_json: null, retry_count: 0 },
    })

    await expect(m.verifier.handle(successMessage())).resolves.toBeUndefined()

    const entries = operationEntries(m.logger)
    const claimed = entries.filter(e => e.reasonCode === 'postdeploy_already_claimed')
    expect(claimed).toHaveLength(1)
    expect(claimed[0]!.phase).toBe('decision')
    expect(claimed[0]!.outcome).toBe('skipped')
    expect(claimed[0]!.result).toEqual({ verificationId: 7, status: 'running' })
    expect(prelogEntries(m.logger)).toHaveLength(0)
    expect(m.notifier.notify).not.toHaveBeenCalled()
    expect(m.worker.executeTask).not.toHaveBeenCalled()
  })

  it('erro de banco no findVerification do caminho de skip: stage already_claimed_lookup vira falha classificada (ack), não silêncio', async () => {
    const m = createHarness({
      claimAffectedRows: 0,
      findVerificationError: dbError('Server shutdown in progress', 'ER_SERVER_SHUTDOWN', 1053, '08S01'),
    })

    await expect(m.verifier.handle(successMessage())).resolves.toBeUndefined()

    const prelogs = prelogEntries(m.logger)
    expect(prelogs).toHaveLength(1)
    expect((prelogs[0]!.input as Record<string, unknown>).stage).toBe('already_claimed_lookup')
    expect((prelogs[0]!.result as Record<string, unknown>).decision).toBe('ack')
    expect(m.notifier.notify).toHaveBeenCalledTimes(1)
  })

  it('sem batchId confirmado: falha do registro ainda produz operação (sentinela unknown) + evento estruturado + chat; erro de DB ⇒ ack', async () => {
    const m = createHarness()
    // O primeiro append (postdeploy_missing_batch_id) falha com erro de banco —
    // é exatamente o cenário "sem batchId confirmado" do guardião; o registro
    // da evidência pelo próprio guardião (2º append) tem sucesso.
    m.logger.append
      .mockRejectedValueOnce(dbError("Unknown database 'core'", 'ER_BAD_DB_ERROR', 1049, '42000'))
      .mockResolvedValueOnce(undefined as never)

    await expect(m.verifier.handle(successMessage({}))).resolves.toBeUndefined()

    const entries = operationEntries(m.logger)
    // Tentou a operação original E a do guardião, ambas com a sentinela.
    expect(entries[0]!.batchId).toBe('unknown')
    expect(entries[0]!.reasonCode).toBe('postdeploy_missing_batch_id')
    const prelogs = entries.filter(e => e.reasonCode === 'postdeploy_prelog_failure')
    expect(prelogs).toHaveLength(1)
    expect(prelogs[0]!.batchId).toBe('unknown')
    expect((prelogs[0]!.input as Record<string, unknown>).stage).toBe('missing_batch_id_log')
    expect((prelogs[0]!.result as Record<string, unknown>).decision).toBe('ack')

    expect(m.events.record).toHaveBeenCalledWith(
      'batch:unknown',
      'postdeploy_prelog_failure',
      'motor',
      expect.objectContaining({ batchId: null, database: true, decision: 'ack' }),
    )
    expect(m.notifier.notify).toHaveBeenCalledTimes(1)
    expect(m.transport.publish).not.toHaveBeenCalled()
  })
})
