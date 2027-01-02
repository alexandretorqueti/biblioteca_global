// Regressão do incidente post-deploy batch deploy-e547d365 (subtarefa 1):
// linhas cujo task tem external_id NULL partiam como `sourceTaskId: null` no
// corpo POST e o ingresso respondia HTTP 400 → attempts=20 → linha 'dead'.
// Critério de aceite: publish de linha com source_task_id NULL produz POST SEM
// campo nulo e conclui published; o corpo idêntico ao das linhas dead reais é aceito.
import { describe, expect, it, vi } from 'vitest'
import { RealtimeOutboxDispatcher } from '../src/realtime/RealtimeOutboxDispatcher.js'

// Espelha os fakes do teste irmão de resiliência (mesma classe de SQL).
// O dispatcher recebe um POOL com .query() — não a função direto.
const SELECT = 'FROM realtime_event_outbox o'
const UPDATE_PUBLISHED = "delivery_status = 'published'"
const UPDATE_FAILED = "delivery_status = 'failed'"

function linhaSemExternalId(eventId: string) {
  return {
    event_id: eventId, task_id: 1500, source_task_id: null, project_id: 640,
    subtask_id: null, type: 'task.counters.updated', previous_status: null, status: null,
    // Payload idêntico ao das linhas dead reais do batch deploy-e547d365.
    payload: JSON.stringify({ total: 0, pending: 0, running: 0, completed: 0, failed: 0, managedProjectId: 2 }),
    per_task_seq: 1, attempts: 0, created_at: new Date('2027-01-02T08:48:00.000Z'),
  } as never
}

function poolComLinha(rows: Array<Record<string, unknown>>) {
  let entregue = false
  // mysql2 devolve [rows, fields] — o dispatcher desestrutura `[rows] = await
  // pool.query(...)`. Sem o envelope externo, `rows` viraria o primeiro objeto
  // de linha e o spread em tomarFilaDoCiclo lançaria TypeError (falha
  // transitória silenciosa, fetch nunca chamado). Mesmo padrão do irmão
  // realtime-outbox-dispatcher-resiliencia.test.ts.
  const queryFn = vi.fn(async (sql: string) => {
    if (String(sql).includes(SELECT)) {
      if (entregue) return [[]]
      entregue = true
      return [rows.splice(0)]
    }
    return [{ affectedRows: 1 }]
  })
  // Pool fake no formato que o dispatcher consome ({ query }).
  const pool = { query: queryFn } as never & { query: ReturnType<typeof vi.fn> }
  ;(pool as unknown as { __queryFn: typeof queryFn }).__queryFn = queryFn
  return pool
}

function chamadasDe(queryPool: { query: ReturnType<typeof vi.fn> }, token: string) {
  return queryPool.query.mock.calls.filter(call => String(call[0]).includes(token))
}

describe('RealtimeOutboxDispatcher — nunca envia sourceTaskId/subtaskId nulos ao ingresso (subtarefa 1)', () => {
  it('linha com source_task_id NULL publica sem campo null no corpo e conclui published', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 204 })) as unknown as typeof globalThis.fetch
    const query = poolComLinha([linhaSemExternalId('evt-null-source')])

    const dispatcher = new RealtimeOutboxDispatcher(query, { endpoint: 'http://api/realtime/ingress', token: 'tok', fetchImpl })
    await dispatcher.flush()

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const chamada = fetchImpl.mock.calls[0] as [string, RequestInit | undefined] | undefined
    expect(String(chamada?.[0])).toBe('http://api/realtime/ingress')

    const corpoBruto = String(chamada?.[1]?.body ?? '')
    // Nenhum valor JSON null em campos de identidade do evento.
    expect(corpoBruto.includes('"sourceTaskId":null')).toBe(false)
    expect(corpoBruto.includes('"subtaskId":null')).toBe(false)

    const corpo = JSON.parse(corpoBruto) as Record<string, unknown>
    expect(Object.keys(corpo)).not.toContain('sourceTaskId')
    expect(Object.keys(corpo)).not.toContain('subtaskId')
    // Resto do contrato preservado (evento idêntico ao das linhas dead reais).
    expect(corpo).toMatchObject({ eventId: 'evt-null-source', taskId: 1500, projectId: 640, type: 'task.counters.updated' })
    expect(corpo.payload).toMatchObject({ total: 0, managedProjectId: 2 })

    // Concluiu published — nunca failed/dead por causa do campo nulo.
    const publicados = chamadasDe(query, UPDATE_PUBLISHED)
    const falhas = chamadasDe(query, UPDATE_FAILED)
    expect(publicados.length).toBeGreaterThan(0)
    expect(falhas).toHaveLength(0)
  })

  it('linha com source_task_id string continua enviando o campo normalmente', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 204 })) as unknown as typeof globalThis.fetch
    const linha = { ...(linhaSemExternalId('evt-com-string') as Record<string, unknown>), source_task_id: 'task-p2-1500' } as never
    const query = poolComLinha([linha])

    const dispatcher = new RealtimeOutboxDispatcher(query, { endpoint: 'http://api/realtime/ingress', token: 'tok', fetchImpl })
    await dispatcher.flush()

    const corpo = JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit | undefined])[1]?.body ?? '')) as Record<string, unknown>
    expect(corpo.sourceTaskId).toBe('task-p2-1500')
  })

  it('HTTP 2xx para tarefa sem external_id conclui published (evidência de produção invertida)', async () => {
    // Antes do fix: mesmo corpo → HTTP 400 → dead. Agora: omitido → 2xx → published.
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 })) as unknown as typeof globalThis.fetch
    const query = poolComLinha([linhaSemExternalId('evt-invertida')])

    const dispatcher = new RealtimeOutboxDispatcher(query, { endpoint: 'http://api/realtime/ingress', token: 'tok', fetchImpl })
    await dispatcher.flush()

    const publicados = chamadasDe(query, UPDATE_PUBLISHED)
    expect(publicados.length).toBeGreaterThan(0)
  })
})
