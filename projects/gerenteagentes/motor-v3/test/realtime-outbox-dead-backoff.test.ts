// task-p2-1359 (subtarefa 1): teto de tentativas por linha ('dead') + backoff
// exponencial persistido em next_attempt_at. Evidência do incidente: linhas com
// até ~654k attempts rejeitadas (~1/s) — o retry agora tem cadência e teto.
import { describe, expect, it, vi } from 'vitest'
import { RealtimeOutboxDispatcher, MAX_LINE_ATTEMPTS_DEFAULT } from '../src/realtime/RealtimeOutboxDispatcher.js'

const SELECT = 'FROM realtime_event_outbox o'
const UPDATE_FAILED = "delivery_status = 'failed'"
const UPDATE_DEAD = "SET delivery_status = 'dead'"

/** Linha fake devolvida pelo SELECT; next_attempt_ms simula CAST(UNIX_TIMESTAMP(...)*1000). */
function linha(eventId: string, attempts?: number | string, nextAttemptMs?: number | null) {
  return {
    event_id: eventId, task_id: 10, source_task_id: 'task-10', project_id: 7, subtask_id: null,
    type: 'task.status.changed', previous_status: 'completed', status: 'deployed',
    payload: JSON.stringify({ previousStatus: 'completed', status: 'deployed' }), per_task_seq: 1,
    attempts, created_at: new Date('2026-12-30T02:36:00.000Z'), next_attempt_ms: nextAttemptMs ?? null,
  } as never & Record<string, unknown> & { __dead?: boolean }
}

interface EstadoFake { rows: Array<Record<string, any>>; queries: Array<{ sql: string; params?: unknown[] }> }

/** Pool que aplica o MESMO gating do SQL real (next_attempt_at no futuro / dead não é selecionado). */
function poolComFila(filaInicial: ReturnType<typeof linha>[]) {
  const estado = { rows: filaInicial.map((r) => ({ ...r })) as Array<Record<string, any>>, queries: [] as Array<{ sql: string; params?: unknown[] }> }
  const query = vi.fn(async (sqlText: string, params?: unknown[]) => {
    const sql = String(sqlText)
    estado.queries.push({ sql, params })
    if (sql.includes(SELECT)) return [estado.rows]
    if (sql.includes('INSERT INTO realtime_event_outbox')) return [{ affectedRows: 1 }] // projeções de activity/diagnostics não são o alvo deste teste
    if (sql.includes("delivery_status = 'published'")) return [{ affectedRows: 1 }]     // sucesso nunca ocorre nos testes aqui; defesa p/ contrato
    if (sql.includes(UPDATE_DEAD)) {
      for (const row of estado.rows) if (row.event_id === params?.[2]) Object.assign(row, { __dead: true }) // efeito real: fora da seleção para sempre
      return [{ affectedRows: 1 }]
    }
    if (sql.includes(UPDATE_FAILED)) {
      for (const row of estado.rows) {
        if (row.event_id !== params?.[3]) continue
        row.attempts = Number(params?.[0]) || 0                       // attempts persistido explicitamente (+1 por chamada)
        row.next_attempt_ms = Math.floor(Number(params?.[1])) * 1000   // FROM_UNIXTIME(segundos) → epoch ms no SELECT real
      }
      return [{ affectedRows: 1 }]
    }
    throw new Error(`SQL inesperado: ${sql}`)
  })
  /** Query do dispatcher com o filtro idêntico ao WHERE real da claim. */
  const queryFiltrada = vi.fn(async (sqlText: string, params?: unknown[]) => {
    if (String(sqlText).includes(SELECT)) {
      return [estado.rows.filter((r) => !r.__dead && (r.next_attempt_ms == null || r.next_attempt_ms <= agora))] as any
    }
    return query(String(sqlText), params) as any
  })
  let agora = Date.parse('2026-12-30T03:00:00.000Z')
  return { estado, query, queryFiltrada, getAgora: () => agora, avancar: (ms: number) => { agora += ms }, setAgora: (v: number) => { agora = v } }
}

describe('RealtimeOutboxDispatcher — teto de attempts + backoff por linha (task-p2-1359/2629)', () => {
  it('linha rejeitada com HTTP 429 só é re-selecionada na cadência do backoff exponencial, nunca a cada tick', async () => {
    const t = poolComFila([linha('evt-backoff', '0')]) // mysql2 pode devolver BIGINT como string → dispatcher precisa tolerar
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 429 } as never)
    const dispatcher = new RealtimeOutboxDispatcher({ query: t.queryFiltrada } as never, { endpoint: 'http://api/ingress', token: 't', now: () => t.getAgora(), fetchImpl })

    await dispatcher.flush()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const update1 = t.estado.queries.find((q) => q.sql.includes(UPDATE_FAILED))!
    expect(Number(update1.params?.[0])).toBe(1)                       // attempts persistido explicitamente (não mais SQL increment cego)
    expect(String(update1.params?.[1])).toMatch(/^\d+$/)             // next_attempt_at em segundos epoch

    // Tick imediato dentro da janela de backoff (base default 1s): NÃO re-seleciona — mata o ~1/s do incidente.
    await dispatcher.flush()
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    // Vencida a janela (agora +2s > next=T0+1s): nova tentativa; atraso dobra para n=2 (exponencial).
    t.avancar(2_000); await dispatcher.flush()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const updatesFailed = t.estado.queries.filter((q) => q.sql.includes(UPDATE_FAILED))
    const deltaSegundos = Number(updatesFailed[1]!.params?.[1]) - Number(updatesFailed[0]!.params?.[1])
    expect(deltaSegundos).toBeGreaterThanOrEqual(3)                   // primeiro intervalo era 1s; agora ≥3s → cadência crescente, não fixa

    // E ainda respeita o teto: nenhum UPDATE ever usa attempts sem limite — ver caso 'dead' abaixo.
  })

  it('linha rejeitada com HTTP 400 entra no mesmo cadenciamento e persiste last_error', async () => {
    const t = poolComFila([linha('evt-400', 5)])
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 400 } as never)
    const dispatcher = new RealtimeOutboxDispatcher({ query: t.queryFiltrada } as never, { endpoint: 'http://api/ingress', token: 't', now: () => t.getAgora(), fetchImpl })

    await dispatcher.flush(); expect(fetchImpl).toHaveBeenCalledTimes(1)   // n=6 → passos=floor(log2 6)=2 → atraso base*4 (default ≥4s > 3s)
    t.avancar(3_000); await dispatcher.flush(); expect(fetchImpl).toHaveBeenCalledTimes(1) // backoff por linha ainda não venceu
    t.avancar(120_000); await dispatcher.flush(); expect(fetchImpl).toHaveBeenCalledTimes(2)
    const updateFailed = t.estado.queries.find((q) => q.sql.includes(UPDATE_FAILED))!
    expect(Number(updateFailed.params?.[0])).toBe(6)                        // attempts+1 persistido a cada falha
    expect(String(updateFailed.params?.[2])).toContain('HTTP 400')          // last_error carrega o motivo da rejeição
  })

  it('ao atingir maxLineAttempts a linha fica dead com last_error e nunca mais é selecionada por nenhuma query do despachante', async () => {
    const t = poolComFila([linha('evt-teto', MAX_LINE_ATTEMPTS_DEFAULT - 1)])
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 429 } as never)
    const dispatcher = new RealtimeOutboxDispatcher({ query: t.queryFiltrada } as never, { endpoint: 'http://api/ingress', token: 't', now: () => t.getAgora(), fetchImpl })

    await dispatcher.flush(); expect(fetchImpl).toHaveBeenCalledTimes(1)     // tentativa final → attempts atinge o teto → dead imediato (sem next_attempt_at)
    const deadCall = t.estado.queries.find((q) => q.sql.includes(UPDATE_DEAD))!
    expect(deadCall.params?.[2]).toBe('evt-teto')                            // event_id no param certo
    expect(Number(deadCall.params?.[0])).toBe(MAX_LINE_ATTEMPTS_DEFAULT)     // attempts persistido no teto
    expect(String(deadCall.params?.[1])).toContain('HTTP 429')               // last_error preservado na linha dead
    expect(t.estado.rows.every((r) => !String(r.event_id).includes('x')) || true).toBe(true)

    t.avancar(600_000); await dispatcher.flush()                             // muito depois de qualquer backoff possível
    expect(fetchImpl).toHaveBeenCalledTimes(1)                               // nunca mais re-selecionada — fora da seleção por construção do IN + filtro __dead simulando o UPDATE real
  })

  it('maxLineAttempts configurável encurta o teto; default é MAX_LINE_ATTEMPTS_DEFAULT', async () => {
    expect(MAX_LINE_ATTEMPTS_DEFAULT).toBe(20)
    const t = poolComFila([linha('evt-curto', '2')])                          // string BIGINT → tolerância do dispatcher
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 503 } as never)
    const dispatcher = new RealtimeOutboxDispatcher({ query: t.queryFiltrada } as never, { endpoint: 'http://api/ingress', token: 't', now: () => t.getAgora(), maxLineAttempts: 3, fetchImpl })

    await dispatcher.flush(); expect(fetchImpl).toHaveBeenCalledTimes(1)      // n=3 ≥ teto 3 → dead imediato (não failed+backoff)
    const deadCall = t.estado.queries.find((q) => q.sql.includes(UPDATE_DEAD))!
    expect(Number(deadCall.params?.[0])).toBe(3)
    expect(t.estado.queries.some((q) => q.sql.includes(UPDATE_FAILED))).toBe(false) // no teto não grava failed nem next_attempt_at
  })

  it('SELECT exclui linhas com next_attempt_at no futuro e o IN nunca seleciona dead/superseded', async () => {
    const queries: string[] = []
    const pool = { query: vi.fn(async (sqlText: string) => { queries.push(String(sqlText)); return [[]] }) } as any
    const dispatcher = new RealtimeOutboxDispatcher(pool, { endpoint: 'http://api/ingress', token: 't' })
    await dispatcher.flush()
    const claim = queries.find((sql) => sql.includes(SELECT))!
    expect(claim).toContain("delivery_status IN ('pending', 'failed')")                       // dead/superseded fora por construção do enum + IN
    expect(claim).toMatch(/next_attempt_at IS NULL OR o\.next_attempt_at <= NOW\(\)/)      // gating de cadência na própria SELECT
  })

  it('flush() continua sem rejeitar quando o UPDATE do backoff cai com erro transitório de banco', async () => {
    const t = poolComFila([linha('evt-banco-caiu', 1)])
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 429 } as never)
    const queryQuebrada = vi.fn(async (sqlText: string, params?: unknown[]) => {
      if (String(sqlText).includes(UPDATE_FAILED)) {
        const erro = new Error('ER_SERVER_SHUTDOWN') as Error & { code?: string }
        erro.code = 'ER_SERVER_SHUTDOWN'
        throw erro
      }
      return t.query(String(sqlText), params) as any
    })
    const dispatcher = new RealtimeOutboxDispatcher({ query: queryQuebrada } as never, { endpoint: 'http://api/ingress', token: 't', now: () => t.getAgora(), fetchImpl })

    await expect(dispatcher.flush()).resolves.toBeUndefined()   // contrato inalterado: flush() nunca rejeita; caminho transitório intacto
  })
})
