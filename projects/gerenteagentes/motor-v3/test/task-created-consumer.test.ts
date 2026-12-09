import { describe, expect, it, vi } from 'vitest'
import { TaskCreatedConsumer, TASK_CREATED_COMMAND_TYPE } from '../src/coordinator/TaskCreatedConsumer.js'
import { createQueueMessage } from '../src/queue/index.js'
import type { OperationLogEntry } from '../src/commands/index.js'

/**
 * TaskCreatedConsumer (task-p2-1243, subtarefa 3 — incidente 1247):
 * `TASK_CREATED` era publicado pelos fluxos de correção de deploy e caía no
 * no-op silencioso do QueueConsumer (marcado `completed` sem efeito). O
 * consumidor dá destinatário vivo: auditoria + ponte canônica para
 * `TASK_RESUME_REQUESTED` quando a análise ainda não entrou no pipeline.
 */

interface TaskRow {
  id: number
  external_id: string | null
  paused_at: unknown
  analysis_started_at: unknown
  subtasks: number
  terminal_status: string | null
}

function created(taskId = 'deployfix-deploy-2672f9f9') {
  return createQueueMessage({ type: 'TASK_CREATED', taskId, executionId: `deployfix-2672f9f9`, payload: {} })
}

function setup(options: {
  taskRow?: TaskRow | null
  pendingResumeTotal?: number
} = {}) {
  const outboxInserts: Array<{ sql: string; params: unknown[] }> = []
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const text = String(sql)
      if (text.includes('FROM tarefas t') && text.includes('task_runtime_facts')) {
        const row = options.taskRow === undefined
          ? { id: 1247, external_id: 'deployfix-deploy-2672f9f9', paused_at: null, analysis_started_at: null, subtasks: 0, terminal_status: null }
          : options.taskRow
        return [row ? [row] : [], []]
      }
      if (text.includes('COUNT(*)') && text.includes('motor_outbox')) return [[{ total: options.pendingResumeTotal ?? 0 }], []]
      if (text.includes('INSERT INTO motor_outbox')) {
        outboxInserts.push({ sql: text, params: params ?? [] })
        return [{ affectedRows: 1 }, []]
      }
      return [[], []]
    }),
  }
  const entries: OperationLogEntry[] = []
  const logger = { append: vi.fn(async (entry: OperationLogEntry) => { entries.push(entry) }) }
  const events: Array<{ taskId: string; evento: string; payload: unknown }> = []
  const taskEvents = {
    record: vi.fn(async (taskId: string, evento: string, _ator?: string, payload?: unknown) => {
      events.push({ taskId, evento, payload })
    }),
  }
  const consumer = new TaskCreatedConsumer(pool as never, logger, taskEvents)
  return { pool, logger, taskEvents, consumer, entries, events, outboxInserts }
}

describe('TaskCreatedConsumer', () => {
  it('expõe o tipo de comando consumido (contrato estático com os emissores)', () => {
    expect(TASK_CREATED_COMMAND_TYPE).toBe('TASK_CREATED')
  })

  it('ignora mensagens de outros tipos', async () => {
    const { consumer, pool, outboxInserts } = setup()

    await consumer.handle(createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 't', executionId: 'e', payload: {} }))

    expect(pool.query).not.toHaveBeenCalled()
    expect(outboxInserts).toHaveLength(0)
  })

  it('consome TASK_CREATED de tarefa elegível: audita e faz a ponte para TASK_RESUME_REQUESTED no outbox', async () => {
    const { consumer, outboxInserts, events, entries } = setup()
    const message = created()

    await consumer.handle(message)

    expect(outboxInserts).toHaveLength(1)
    const params = outboxInserts[0].params
    expect(params[1]).toBe('TASK_RESUME_REQUESTED')
    expect(params[2]).toBe('motor.commands')
    expect(params[3]).toBe('deployfix-deploy-2672f9f9') // task_id
    expect(String(params[5])).toContain('"reason":"task_created_bridge"')
    expect(String(params[5])).toContain(message.messageId) // sourceMessageId p/ rastreio
    expect(events).toHaveLength(1)
    expect(events[0].evento).toBe('task_created')
    expect(events[0].payload).toMatchObject({ bridged: true, bridgeCommand: 'TASK_RESUME_REQUESTED' })
    expect(entries.some(e => e.phase === 'received')).toBe(true)
    expect(entries.some(e => e.phase === 'completed' && e.outcome === 'executed')).toBe(true)
  })

  it('é idempotente: redelivery com resume já pendente no outbox não duplica a ponte', async () => {
    const { consumer, outboxInserts, events, entries } = setup({ pendingResumeTotal: 1 })

    await consumer.handle(created())

    expect(outboxInserts).toHaveLength(0)
    expect(events).toHaveLength(1)
    expect(events[0].payload).toMatchObject({ bridged: false, reason: 'resume_already_pending' })
    expect(entries.some(e => e.phase === 'completed' && (e as { reasonCode?: string }).reasonCode === 'resume_already_pending')).toBe(true)
  })

  it('não destrava gate humano: tarefa pausada → skip auditado, zero ponte', async () => {
    const { consumer, outboxInserts, events, entries } = setup({
      taskRow: { id: 1247, external_id: 'deployfix-x', paused_at: new Date(), analysis_started_at: null, subtasks: 0, terminal_status: null },
    })

    await consumer.handle(created('deployfix-x'))

    expect(outboxInserts).toHaveLength(0)
    expect(events[0].payload).toMatchObject({ bridged: false, reason: 'task_paused' })
    expect(entries.some(e => e.phase === 'completed' && (e as { reasonCode?: string }).reasonCode === 'task_paused')).toBe(true)
  })

  it('tarefa terminal → skip task_terminal, zero ponte', async () => {
    const { consumer, outboxInserts, events } = setup({
      taskRow: { id: 1247, external_id: 'deployfix-x', paused_at: null, analysis_started_at: new Date(), subtasks: 3, terminal_status: 'completed' },
    })

    await consumer.handle(created('deployfix-x'))

    expect(outboxInserts).toHaveLength(0)
    expect(events[0].payload).toMatchObject({ bridged: false, reason: 'task_terminal' })
  })

  it('pipeline já iniciado (análise iniciada OU subtarefas) → skip, zero ponte', async () => {
    const started = setup({
      taskRow: { id: 1247, external_id: 'deployfix-x', paused_at: null, analysis_started_at: new Date(), subtasks: 0, terminal_status: null },
    })
    await started.consumer.handle(created('deployfix-x'))
    expect(started.outboxInserts).toHaveLength(0)
    expect(started.events[0].payload).toMatchObject({ bridged: false, reason: 'pipeline_already_started' })

    const withSubtasks = setup({
      taskRow: { id: 1247, external_id: 'deployfix-x', paused_at: null, analysis_started_at: null, subtasks: 2, terminal_status: null },
    })
    await withSubtasks.consumer.handle(created('deployfix-x'))
    expect(withSubtasks.outboxInserts).toHaveLength(0)
    expect(withSubtasks.events[0].payload).toMatchObject({ bridged: false, reason: 'pipeline_already_started' })
  })

  it('tarefa inexistente → rejeição auditada, sem evento, sem ponte', async () => {
    const { consumer, outboxInserts, events, entries } = setup({ taskRow: null })

    await consumer.handle(created('deployfix-fantasma'))

    expect(outboxInserts).toHaveLength(0)
    expect(events).toHaveLength(0)
    expect(entries.some(e => e.phase === 'rejected' && (e as { reasonCode?: string }).reasonCode === 'task_not_found')).toBe(true)
  })

  it('falha no outbox propaga (QueueConsumer decide retry/DLQ — nunca silêncio)', async () => {
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (String(sql).includes('FROM tarefas t')) {
          return [[{ id: 1, external_id: 'deployfix-x', paused_at: null, analysis_started_at: null, subtasks: 0, terminal_status: null }], []]
        }
        if (String(sql).includes('motor_outbox') && String(sql).includes('COUNT(*)')) return [[{ total: 0 }], []]
        throw new Error('boom-outbox')
      }),
    }
    const consumer = new TaskCreatedConsumer(pool as never)

    await expect(consumer.handle(created('deployfix-x'))).rejects.toThrow('boom-outbox')
  })
})
