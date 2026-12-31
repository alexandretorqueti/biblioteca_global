import { describe, expect, it, vi } from 'vitest'
import { RealtimeMutationBoundary, deployDiagnosticsEventId } from '../src/realtime/RealtimeMutationBoundary.js'
import { RealtimeOutboxDispatcher } from '../src/realtime/RealtimeOutboxDispatcher.js'

function connectionStub(handler: (sql: string) => unknown[]) {
  return {
    query: vi.fn(async (sql: string) => handler(sql)),
    beginTransaction: vi.fn(async () => undefined),
    commit: vi.fn(async () => undefined),
    rollback: vi.fn(async () => undefined),
    release: vi.fn(),
  }
}

function poolStub(connection: any, handler?: (sql: string) => unknown[]) {
  return {
    query: vi.fn(async (sql: string) => handler ? handler(sql) : [[]]),
    getConnection: vi.fn(async () => connection),
  } as any
}

describe('RealtimeMutationBoundary — eventos derivados de fatos persistidos (task-p2-1298/2212)', () => {
  it('history.entry.created usa eventId determinístico hist:<id do fato>', async () => {
    const connection = connectionStub((sql) => {
      if (sql.includes('FROM tarefas')) return [[{ id: 42, external_id: 'task-p2-42', projeto_id: 7 }]]
      if (sql.includes('MAX(per_task_seq)')) return [[{ next_seq: 3 }]]
      return [{ affectedRows: 1 }]
    })
    const boundary = new RealtimeMutationBoundary(poolStub(connection, (sql) => {
      if (sql.includes('WHERE external_id')) return [[{ id: 42, external_id: 'task-p2-42', projeto_id: 7 }]]
      return [[]]
    }))

    const event = await boundary.enqueueHistoryEntry({
      id: 77,
      tarefaExternalId: 'task-p2-42',
      evento: 'started',
      ator: 'alexandre',
      origem: 'usuario',
      payload: { motivo: null },
      createdAt: '2026-12-15T20:00:00.000Z',
    })

    expect(event).toMatchObject({
      eventId: 'hist:77',
      taskId: 42,
      sourceTaskId: 'task-p2-42',
      projectId: 640,
      type: 'history.entry.created',
      payload: { id: 77, type: 'started', evento: 'started', ator: 'alexandre', origem: 'usuario', motivo: null, managedProjectId: 7 },
    })
    const insert = connection.query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO realtime_event_outbox'))
    expect(insert?.[1]?.[0]).toBe('hist:77')
    // task-p2-1402/2498: created_at sai no formato canônico MySQL (8.4 rejeita
    // ISO com T/Z em TIMESTAMP sob STRICT_TRANS_TABLES — mesma classe da projeção
    // history.entry.created que morria silenciosa no catch best-effort).
    expect(insert?.[1]?.[7]).toBe('2026-12-15 20:00:00.000')
  })

  it('activity.created usa eventId determinístico op:<operation_id>', async () => {
    const connection = connectionStub((sql) => {
      if (sql.includes('FROM tarefas')) return [[{ id: 42, external_id: 'task-p2-42', projeto_id: 7 }]]
      if (sql.includes('MAX(per_task_seq)')) return [[{ next_seq: 1 }]]
      return [{ affectedRows: 1 }]
    })
    const boundary = new RealtimeMutationBoundary(poolStub(connection, (sql) => {
      if (sql.includes('WHERE external_id')) return [[{ id: 42, external_id: 'task-p2-42', projeto_id: 7 }]]
      return [[]]
    }))

    const event = await boundary.enqueueOperationActivity({
      operationId: 'op-abc-123',
      taskId: 'task-p2-42',
      phase: 'development',
      outcome: 'success',
      durationMs: 1200,
      createdAt: '2026-12-15T20:01:00.000Z',
    })

    expect(event).toMatchObject({
      eventId: 'op:op-abc-123',
      taskId: 42,
      type: 'activity.created',
      payload: { operationId: 'op-abc-123', phase: 'development', outcome: 'success', durationMs: 1200, managedProjectId: 7 },
    })
  })

  it('deploy.diagnostics.updated usa eventId determinístico derivado do estado (dedup por restart)', async () => {
    const connection = connectionStub((sql) => {
      if (sql.includes('MAX(per_task_seq)')) return [[{ next_seq: 1 }]]
      return [{ affectedRows: 1 }]
    })
    const boundary = new RealtimeMutationBoundary(poolStub(connection))

    const event = await boundary.enqueueDeployDiagnostics({ canStart: false, pendingRequests: 2, reasons: ['bloqueio A', 'bloqueio B'] })

    expect(event).toMatchObject({
      eventId: deployDiagnosticsEventId({ canStart: false, pendingRequests: 2, reasons: ['bloqueio A', 'bloqueio B'] }),
      taskId: 0,
      type: 'deploy.diagnostics.updated',
      payload: { canStart: false, pendingRequests: 2, reasons: ['bloqueio A', 'bloqueio B'], managedProjectId: null },
    })
    // Mesmo estado → mesmo eventId (reentrega/restart não duplica no front).
    expect(event?.eventId).toBe(deployDiagnosticsEventId({ canStart: false, pendingRequests: 2, reasons: ['bloqueio A', 'bloqueio B'] }))
    // Estado diferente → eventId diferente.
    expect(event?.eventId).not.toBe(deployDiagnosticsEventId({ canStart: true, pendingRequests: 2, reasons: ['bloqueio A', 'bloqueio B'] }))
  })
})

describe('RealtimeOutboxDispatcher — flushDiagnostics (task-p2-1298/2212)', () => {
  it('grava deploy.diagnostics.updated apenas quando o estado muda (assinatura)', async () => {
    const query = vi.fn(async (sql: string) => {
      if (String(sql).includes('INSERT INTO realtime_event_outbox')) return [{ affectedRows: 1 }]
      return [[]]
    })
    const pool = { query } as any
    let canStart = false
    const dispatcher = new RealtimeOutboxDispatcher(pool, {
      endpoint: 'http://api/realtime/ingress',
      diagnosticsProvider: async () => ({ canStart, pendingRequests: 0, reasons: [] }),
    })

    await dispatcher.flush()
    expect(query.mock.calls.filter(([sql]) => String(sql).includes("'deploy.diagnostics.updated'"))).toHaveLength(1)

    // Mesmo estado → nenhuma nova gravação (dedup por assinatura).
    await dispatcher.flush()
    expect(query.mock.calls.filter(([sql]) => String(sql).includes("'deploy.diagnostics.updated'"))).toHaveLength(1)

    // Estado mudou → nova gravação com novo eventId determinístico.
    canStart = true
    await dispatcher.flush()
    const diagInserts = query.mock.calls.filter(([sql]) => String(sql).includes("'deploy.diagnostics.updated'"))
    expect(diagInserts).toHaveLength(2)
    expect(diagInserts[1]?.[1]?.[0]).not.toBe(diagInserts[0]?.[1]?.[0])
  })

  it('sem diagnosticsProvider nenhum evento de diagnostics é gravado', async () => {
    const query = vi.fn(async () => [[]])
    const dispatcher = new RealtimeOutboxDispatcher({ query } as any, { endpoint: 'http://api/realtime/ingress' })
    await dispatcher.flush()
    expect(query.mock.calls.filter(([sql]) => String(sql).includes('deploy.diagnostics'))).toHaveLength(0)
  })
})
