// task-p2-1359 (subtarefa 1 / bloqueio pós-deploy 2630) + postdeploy-3ad93856-1436/2819:
// supersede por status corrente + 'dead' como buraco terminal que NUNCA bloqueia.
// Evidência do incidente: tarefa 1409 id=199067 'dead' em seq 1 travava seq 2..24 permanentemente;
// 759/760 linhas pending do projeto 640 bloqueadas por antecessores 'dead'. 2630 tirou o bloqueio
// a qualquer distância mas ainda o mantinha DENTRO da janela N — como 'dead' nunca é resolvida,
// o head-of-line persistia para a cauda próxima (achado 3ad93856-1436). 2819: 'dead' não bloqueia
// em NENHUMA distância; supersede marca como obsoletas as linhas pendentes cujo
// destino difere do status corrente derivado pela fonte canônica (tarefas/DerivedTaskStatusResolver).
import { describe, expect, it, vi } from 'vitest'
import { RealtimeOutboxDispatcher, STATUS_CACHE_TTL_MS_DEFAULT } from '../src/realtime/RealtimeOutboxDispatcher.js'

const SELECT = 'FROM realtime_event_outbox o'
const UPDATE_SUPERSEDE = "SET o.delivery_status = 'superseded'"

interface LinhaFake {
  event_id: string
  task_id: number
  source_task_id?: number | null
  project_id?: number | null
  subtask_id?: number | null
  previous_status?: string | null
  per_task_seq: number
  attempts?: number
  next_attempt_ms?: number | null
  created_at?: string // ISO — sem isso o `new Date(row.created_at)` vira Invalid Time e a linha cai em 'failed'.
  payload?: Record<string, unknown> | string | null
  delivery_status: string
  type?: string
  status?: string | null
}

const AGORA_ISO_FAKE = new Date(Date.parse('2027-01-02T06:00:00.000Z')).toISOString()

function linha(eventId: string, taskId: number, perTaskSeq: number, opts?: Partial<LinhaFake>): LinhaFake {
  return {
    event_id: eventId, task_id: taskId, source_task_id: null, project_id: 640, subtask_id: null, previous_status: null,
    per_task_seq: perTaskSeq, attempts: 0, next_attempt_ms: null, created_at: AGORA_ISO_FAKE, payload: {},
    delivery_status: 'pending', type: 'task.status.changed', status: null, ...opts, // status NULL = evento de criação/planejamento inicial.
  }
}

/** Aplica a MESMA regra SQL da cláusula NOT EXISTS sobre a fila fake.
 * Espelho fiel do WHERE real (postdeploy-3ad93856-1436/2819): antecessor bloqueia se
 * NÃO publicado/superseded/dead E (dentro da janela N | pending em qualquer distância |
 * failed com next_attempt_at no futuro). 'dead' é buraco terminal e nunca bloqueia. */
/** Espelho fiel do WHERE da claim SQL (NOT EXISTS + gating IN ('pending','failed')). */
function elegiveis(rows: LinhaFake[], janelaN: number, opts?: { backoffVigenteIds?: Set<string> }): LinhaFake[] {
  const backoff = opts?.backoffVigenteIds ?? new Set<string>()
  // A query real só seleciona linhas delivery_status IN ('pending','failed') — dead/published/superseded nunca saem do SELECT.
  return rows.filter((o) => ['pending', 'failed'].includes(o.delivery_status)).filter((o) => !rows.some((e) => (
    e.task_id === o.task_id &&
    e.per_task_seq < o.per_task_seq &&
    !['published', 'superseded', 'dead'].includes(e.delivery_status) &&
    (
      e.per_task_seq > o.per_task_seq - janelaN ||
      e.delivery_status === 'pending' ||
      (e.delivery_status === 'failed' && backoff.has(String(e.event_id)))
    )
  )))
}


/** Converte o mapa por taskId no formato de chave usado pela seleção de tarefas do harness (`task-${id}`). */
function mapaChaves(mapa: Map<number, string>): Map<string, string> {
  return new Map([...mapa.entries()].map(([taskId, status]) => [`task-${taskId}`, status]))
}

/** Monta a linha de `tarefas` (+ facts) que faz DerivedTaskStatusResolver.resolve() derivar exatamente `statusEsperado`. */
function linhaTarefaFake(chave: string, statusEsperado: string): Record<string, unknown> {
  const idNumerico = Number(String(chave).replace(/\D/g, '')) || 1
  switch (statusEsperado) {
    case 'deployed': return { id: idNumerico, external_id: chave, paused_at: null, deploy_succeeded: 1 } // deploy ok → deployed.
    case 'blocked': return { id: idNumerico, external_id: chave, has_active_blocker: 1 }
    case 'motor_fix': return { id: idNumerico, external_id: chave, active_monitor_fix: 1 }
    case 'failed': return { id: idNumerico, external_id: chave }
    default: return { id: idNumerico, external_id: chave } // planned (tarefa não existe no fake) — destino differs do resolver default.
  }
}
function poolSupersede(opts: {
  linhasIniciais: LinhaFake[]
  /** external_id → status corrente que a fonte canônica (resolver real) deve derivar para essa chave. */
  statusPorChave?: Map<string, string>
}) {
  const estado = { rows: opts.linhasIniciais.map((r) => ({ ...r })), queries: [] as Array<{ sql: string; params?: unknown[] }> }
  let lockLivre = true
  // Envelope real do mysql2/promise: toda query devolve [rows]; o dispatcher destrutura `const [x] = await query(...)`.
  const wrap = <T>(rows: T[]): any[] => [rows as never] as any
  const query = vi.fn(async (sqlText: string, params?: unknown[]) => {
    const sql = String(sqlText)
    estado.queries.push({ sql, params })
    if (sql.includes('GET_LOCK')) return [[{ acquired: lockLivre ? 1 : 0 }]]
    if (sql.includes('RELEASE_LOCK')) return [[{ acquired: 1 }]]
    if (sql.includes(UPDATE_SUPERSEDE)) {
      let marcadas = 0 // espelha affectedRows REAL deste UPDATE específico.
      // Espelha o WHERE real do UPDATE supersede da implementação.
      const [taskIdParam, statusCorrente] = params ?? []
      for (const row of estado.rows) {
        if (row.task_id !== Number(taskIdParam)) continue
        if ((row.type ?? 'task.status.changed') !== 'task.status.changed') continue
        if (['published', 'superseded', 'dead'].includes(row.delivery_status)) continue
        if (row.status == null || row.status === statusCorrente) continue
        row.delivery_status = 'superseded'
        marcadas++
      }
      // Envelope REAL do mysql2/promise para DML: [ResultSetHeader]. O dispatcher destrutura
      // `const [marcado] = await query(...)` — devolvendo [[...]] aqui ele receberia um ARRAY
      // (sem 'affectedRows') e nunca emitiria o log estruturado.
      return [{ affectedRows: marcadas } as never] as any
    }
    if (sql.includes('SELECT DISTINCT o.task_id AS id, t.external_id')) {
      const ids = new Map<number, string | null>()
      for (const r of estado.rows) {
        if ((r.type ?? 'task.status.changed') === 'task.status.changed' && ['pending', 'failed'].includes(r.delivery_status)) {
          // external_id estável por tarefa — é a CHAVE que o dispatcher passará ao resolver canônico.
          ids.set(Number(r.task_id), `task-${Number(r.task_id)}`)
        }
      }return wrap([...ids.entries()].map(([id, external]) => ({ id, external_id: external })) as Array<Record<string,unknown>>)
    }
    if (/FROM tarefas t/.test(sql) && /WHERE t\.external_id/.test(sql)) {
      // Consulta REAL do DerivedTaskStatusResolver.resolve() exercida contra a conexão fake:
      // devolve uma tarefa mínima cujo terminal_status/características levam ao status esperado.
      const chave = String(params?.[0] ?? '')
      // espelha `WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ?`: aceita chave externa ou id numérico.
      const esperado = opts.statusPorChave?.get(chave) ?? opts.statusPorChave?.get(String(Number(chave.replace(/\D/g, '')) || 0))
      if (!esperado) return wrap([]) // tarefa não existe no fake → resolver real devolve 'planned'.
      return wrap([linhaTarefaFake(chave, esperado)] as Array<Record<string,unknown>>)
    }
    if (/SELECT status, completion_kind, workspace_status FROM subtarefas WHERE tarefa_id/.test(sql)) return wrap([]) // sem subtarefas no fake.
    if (sql.includes(SELECT)) {
      // Claim real do dispatcher: janela N vem dos params; espelha o gating pending/failed da query.
      const janelaN = Number(params?.[0] ?? 5)
      const elegiveisRows = elegiveis(estado.rows.filter((r) => ['pending','failed'].includes(r.delivery_status)), janelaN)
      // Linha completa como o SELECT real projeta (publishRow precisa de todos os campos),
      // incluindo a subcoluna correlacionada dead_anteccessor_seq (2819: log de bypass).
      return wrap(elegiveisRows.map((r) => ({
        event_id: r.event_id, task_id: r.task_id, source_task_id: r.source_task_id ?? null, project_id: r.project_id ?? null, subtask_id: r.subtask_id ?? null, type: r.type, previous_status: r.previous_status ?? null, status: r.status ?? null, payload: JSON.stringify(r.payload ?? {}), per_task_seq: r.per_task_seq, attempts: r.attempts ?? 0, next_attempt_ms: r.next_attempt_ms ?? null, created_at: r.created_at ?? AGORA_ISO_FAKE,
        dead_anteccessor_seq: estado.rows.filter((d) => d.task_id === r.task_id && d.delivery_status === 'dead' && d.per_task_seq < r.per_task_seq).reduce((m, d) => Math.max(m, d.per_task_seq), 0) || null,
      })))
    }
    if (sql.includes('INSERT INTO realtime_event_outbox')) return [{ affectedRows: 1 }] // projeções activity/diagnostics fora do escopo deste teste.
    throw new Error(`SQL inesperado: ${sql.slice(0, 80)}`)
  })

  /** Conexão fake com transação + query delegada ao mesmo mock. */
  const connection = {
    beginTransaction: vi.fn(async () => undefined), commit: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined), release: vi.fn(), query,
  }
  const pool = { getConnection: vi.fn(async () => connection), query } as any

  let agora = Date.parse('2027-01-02T06:00:00.000Z')
  return { estado, pool, connection, getAgora: () => agora, avancarRelogio: (ms: number) => { agora += ms }, setAgora: (v: number) => { agora = v } }
}

describe('RealtimeOutboxDispatcher — dead terminal nunca bloqueia + supersede por status corrente (task-p2-1359/2630 + postdeploy-3ad93856-1436/2819)', () => {
  it('(A) antecessor dead FORA da janela de desordem NÃO bloqueia sucessor pending', async () => {
    const t = poolSupersede({ linhasIniciais: [linha('evt-dead-seq1', 42, 1, { delivery_status: 'dead' })] })
    const dispatcher = new RealtimeOutboxDispatcher(t.pool as never, { now: () => t.getAgora(), endpoint: undefined })

    // Regra SQL pura exercida diretamente (o mock do claim já aplica elegiveis()):
    // dead fora da janela NÃO bloqueia — antecessor seq=1 está a distância 6 > N=5
    // (e desde 2819 também não bloquearia DENTRO da janela).
    // Regra espelhada em `elegiveis()` abaixo prova o comportamento novo; o mock de claim já aplica essa regra.
    // O mock só devolve linhas pending/failed (gating IN real da query): dead fica fora do resultado — mas o ponto é que ELE NÃO BLOQUEIA mais.
    expect(elegiveis([linha('d', 42, 1, { delivery_status: 'dead' }), linha('s', 42, 7)], 5).map((r) => r.event_id)).toEqual(['s'])

    await dispatcher.flush()
    // A claim real usa NOT EXISTS + CAST(... AS SIGNED); identificar por esse trecho garante que estamos olhando para ela.
    const claim = t.estado.queries.find((q) => /earlier\.per_task_seq > CAST\(o\.per_task_seq AS SIGNED\)/.test(q.sql))!
    // postdeploy-3ad93856-1436/2819: a claim SQL emite UM ÚNICO placeholder da janela N
    // ('dead' não tem mais cláusula própria — buraco terminal nunca bloqueia).
    const paramsClaim = Array.isArray(claim.params) ? claim.params : []
    if (!Array.isArray(claim.params) || claim.params.length < 1) throw new Error(`params inválidos para a janela de desordem: ${JSON.stringify(claim.params)}`)
    expect(Number(paramsClaim[0])).not.toBeNaN()
    expect(String(claim.sql)).toContain("OR earlier.delivery_status = 'pending'")
    expect(String(claim.sql)).toContain("AND earlier.delivery_status NOT IN ('published', 'superseded', 'dead')")
    expect(String(claim.sql)).not.toContain("earlier.delivery_status IN ('dead')") // cláusula dead-dentro-da-janela removida pela 2819
  })

  it('(A) antecessor pending FORA da janela CONTINUA bloqueando (semântica preservada)', () => {
    const elegivel = elegiveis([linha('p', 42, 3), linha('s', 42, 8)], 5)
    expect(elegivel.map((r) => r.event_id)).not.toContain('s') // seq 8 está fora de [3..7] mas antecessor é pending → qualquer distância bloqueia.
  })

it('(A) antecessor dead DENTRO da janela NÃO bloqueia mais o sucessor pending (postdeploy-3ad93856-1436/2819)', async () => {
    // Evolução da política: 2630 liberou dead fora da janela mas ainda o mantinha bloqueador
    // DENTRO da janela N — como 'dead' nunca é resolvida, isso preservava um head-of-line
    // permanente para a cauda próxima. 2819: dead é buraco TERMINAL e nunca bloqueia,
    // em nenhuma distância (nem na janela N). O bypass é logado por linha/ciclo.
    expect(elegiveis([linha('d', 42, 3, { delivery_status: 'dead' }), linha('s', 42, 7)], 5).map((r) => r.event_id)).toEqual(['s'])

    const t = poolSupersede({ linhasIniciais: [
      linha('evt-dead-seq3', 42, 3, { delivery_status: 'dead' }),
      linha('evt-sucessor-seq7', 42, 7),
    ] })
    const logsErr = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const dispatcher = new RealtimeOutboxDispatcher(t.pool as never, { now: () => t.getAgora() })
      await dispatcher.flush()
      // Bypass registrado em log estruturado único por linha/ciclo (subcoluna dead_anteccessor_seq).
      const logsBypass = logsErr.mock.calls.map(([arg]) => String(arg)).filter((l) => l.includes('"event":"realtime_outbox_dead_bypass"'))
      expect(logsBypass.length).toBe(1)
      const logJson = JSON.parse(logsBypass[0]!) as { taskId?: number; perTaskSeqBloqueador?: number; linhaDestravada?: string }
      expect(logJson.taskId).toBe(42)
      expect(logJson.perTaskSeqBloqueador).toBe(3)
      expect(logJson.linhaDestravada).toBe('evt-sucessor-seq7')
    } finally { logsErr.mockRestore() }
})

it('(B/C) supersede marca apenas linhas com status <> corrente; published/superseded/dead nunca tocadas; log único por tarefa/ciclo', async () => {
    const t = poolSupersede({
      linhasIniciais: [
        linha('evt-diferente-pending', 77, 9, { status: 'planned' }),                     // planned ≠ deployed (corrente via mock task-77→deployed) → superseded.
        linha('evt-status-null-intocado', 77, 11),                                        // status NULL → NÃO tocado (`status IS NOT NULL` no WHERE real).
        linha('evt-dead-intocavel', 77, 6, { delivery_status: 'dead', status: 'blocked' }),       // dead NUNCA tocada (política do teto 2629).
        linha('evt-published-intocavel', 77, 5, { delivery_status: 'published', status: 'draft' }),// published NUNCA tocada.
        linha('evt-superseded-intocavel', 77, 4, { delivery_status: 'superseded', status: 'draft' }),// já superseded NUNCA tocada.
        linha('outro-tipo-nao-status', 77, 3, { type: 'task.counters.updated', status: 'x' }),      // outro tipo fora do escopo do supersede.
      ],
      statusPorChave: new Map([['task-77', 'deployed']]),
    })

    const logsErr = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const dispatcher = new RealtimeOutboxDispatcher(t.pool as never, { now: () => t.getAgora() })
      await dispatcher.flush()

      const porId = Object.fromEntries(t.estado.rows.map((r) => [r.event_id, r.delivery_status]))
      expect(porId['evt-diferente-pending']).toBe('superseded')       // planned ≠ corrente → marcado.
      expect(porId['evt-status-null-intocado']).toBe('pending')       // destino NULL não é comparável com segurança → intocado (espelha `status IS NOT NULL`).
      expect(porId['evt-dead-intocavel']).toBe('dead')                // dead NUNCA tocada.
      expect(porId['evt-published-intocavel']).toBe('published')
      expect(porId['evt-superseded-intocavel']).toBe('superseded')
      expect(porId['outro-tipo-nao-status']).toBe('pending')          // só task.status.changed entra no supersede.

      const updateSql = t.estado.queries.find((q) => q.sql.includes(UPDATE_SUPERSEDE))!
      expect(String(updateSql.sql)).toContain("NOT IN ('published', 'superseded', 'dead')")   // blindagem na cláusula também.
      expect(String(updateSql.sql)).toContain("o.type = 'task.status.changed'")               // escopo por tipo garantido NA cláusula do UPDATE também.

      // C: log estruturado único por tarefa/ciclo quando ≥1 linha marcada — affectedRows REAL espelhado pelo mock.

      const logsSupersede = logsErr.mock.calls.map(([arg]) => String(arg)).filter((l) => l.includes('"event":"realtime_outbox_supersede_aplicado"'))
      expect(logsSupersede.length).toBe(1)                            // UMA tarefa com linhas marcadas → UM registro (dedupe natural do loop).
      const logJson = JSON.parse(logsSupersede[0]!) as { taskId?: number; statusCorrente?: string; linhasMarcadas?: number }
      expect(logJson.taskId).toBe(77)
      expect(logJson.statusCorrente).toBe('deployed')
      expect(Number(logJson.linhasMarcadas)).toBeGreaterThanOrEqual(1) // pelo menos uma linha marcada → log emitido.
    } finally { logsErr.mockRestore() }
  })

it('(B) cache TTL evita reconsulta à fonte canônica dentro da mesma janela', async () => {
    // Tarefa 88 corrente 'blocked'; duas linhas obsoletas em ciclos diferentes → UMA consulta ao resolver (cache por taskId + TTL default ~5s).
    const t = poolSupersede({
      linhasIniciais: [linha('evt-x', 88, 5, { status: 'deployed' })], // deployed ≠ blocked (corrente via mock task-88→blocked) → superseded no ciclo 1.
      statusPorChave: new Map([['task-88', 'blocked']]),
    })

    let agora = Date.parse('2027-01-02T06:00:00.000Z')
    const dispatcher = new RealtimeOutboxDispatcher(t.pool as never, { now: () => agora })

    await dispatcher.flush()
    expect(t.estado.rows.find((r) => r.event_id === 'evt-x')!.delivery_status).toBe('superseded')
    const resolversCicloUm = t.estado.queries.filter((q) => /FROM tarefas t/.test(q.sql)).length
    expect(resolversCicloUm).toBe(1) // UMA derivação canônica para a tarefa no ciclo.

    // Ciclo seguinte DENTRO do TTL (<5s) com NOVA linha obsoleta da MESMA tarefa: usa o cache — zero reconsulta.
    agora += 4_000
    t.estado.rows.push(linha('evt-y', 88, 6, { status: 'planned' })) // planned ≠ blocked → supersede via cache.
    await dispatcher.flush()
    expect(t.estado.rows.find((r) => r.event_id === 'evt-y')!.delivery_status).toBe('superseded') // supersede usando valor em cache.
    const resolversAteAgora = t.estado.queries.filter((q) => /FROM tarefas t/.test(q.sql)).length
    expect(resolversAteAgora).toBe(1) // NENHUMA segunda consulta dentro do TTL — é isso que o cache garante.

    expect(STATUS_CACHE_TTL_MS_DEFAULT).toBe(5_000) // default documentado (~5s conforme escopo).
  })

it('(B) config statusCacheTtlMs aceita override', () => {
    const poolFake = { query: vi.fn(async () => [[]]) } as never
    const d1 = new RealtimeOutboxDispatcher(poolFake, {})
    expect(d1).toBeDefined()
    const d2 = new RealtimeOutboxDispatcher(poolFake, { statusCacheTtlMs: 1000 })
    expect(d2).toBeDefined()
  })

  it('flush() nunca rejeita quando getConnection falha durante o supersede (best-effort)', async () => {
    const t = poolSupersede({ linhasIniciais: [] })
    ;(t.pool.getConnection as any).mockRejectedValueOnce(new Error('ER_GET_CONNECTION_TIMEOUT'))
    const dispatcher = new RealtimeOutboxDispatcher(t.pool as never, { now: () => t.getAgora(), endpoint: undefined })

    await expect(dispatcher.flush()).resolves.toBeUndefined() // contrato inalterado: supersede é best-effort; ciclo segue com claim normal.
  })

  it('SELECT mantém CAST(... AS SIGNED) na aritmética de seq — zero ER_DATA_OUT_OF_RANGE potencial', async () => {
    const queries: string[] = []
    const pool = { query: vi.fn(async (sqlText: string) => { queries.push(String(sqlText)); return [[]] }), getConnection: vi.fn(async () => ({ beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, query: async () => [[{ acquired: 1 }]] })) } as any
    const dispatcher = new RealtimeOutboxDispatcher(pool, {})
    await dispatcher.flush()
    const claim = queries.find((s) => s.includes(SELECT))!
    expect(claim.match(/CAST\(o\.per_task_seq AS SIGNED\)/g)?.length ?? 0).toBeGreaterThanOrEqual(1) // janela geral (2819 removeu a cláusula do dead).
    expect(claim).not.toMatch(/o\.per_task_seq - \?/) // nunca subtração sem cast.
  })
})
