// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computeStableErrorSignature } from '../src/shared/failureSignature.js'
import {
  MonitorSolutionCatalog,
  normalizeErrorSignature,
} from '../src/monitor/MonitorSolutionCatalog.js'

// ---------------------------------------------------------------------------
// Helpers (padrão de mock de pool de active-execution-sweeper.test.ts)
// ---------------------------------------------------------------------------

type QueryMock = ReturnType<typeof vi.fn>

interface FakePool {
  pool: any
  query: QueryMock
  calls: Array<{ sql: string; params: unknown[] }>
}

/**
 * Pool falso: consome `results` em ordem, cada item é o primeiro elemento do
 * retorno do mysql2 (`[rows]` para SELECT, `[ResultSetHeader]` para escrita).
 */
function buildPool(results: unknown[]): FakePool {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  let i = 0
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params: params ?? [] })
    const res = results[Math.min(i, results.length - 1)]
    i += 1
    return [res]
  }) as QueryMock
  return { pool: { query } as any, query, calls }
}

function buildThrowingPool() {
  const query = vi.fn(async () => {
    throw new Error('boom: query fail')
  })
  return { pool: { query } as any, query }
}

const selectOf = (calls: FakePool['calls'], needle: string) =>
  calls.filter(c => c.sql.includes(needle))

const solutionRows = (ids: number[]) =>
  ids.map(id => ({
    id,
    error_signature: 'sig',
    error_summary: `erro ${id}`,
    solution_summary: `solucao ${id}`,
    cause_detail: null,
    correction_detail: null,
    category: 'db',
    resolved_by_agent: 'monitor',
    resolved_by_model: 'modelo-x',
    source_task_id: '1180',
    source_subtask_id: null,
    block_reason: null,
    resolved_count: 1,
    first_seen_at: null,
    last_resolved_at: null,
  }))

// ---------------------------------------------------------------------------
// normalizeErrorSignature
// ---------------------------------------------------------------------------

describe('normalizeErrorSignature', () => {
  it('produz SHA1 hex de 40 caracteres', () => {
    const sig = normalizeErrorSignature('qualquer erro de conexão')
    expect(sig).toMatch(/^[0-9a-f]{40}$/)
  })

  it('variantes com UUID, path e timestamp diferentes geram a mesma assinatura', () => {
    const a = 'Error ECONNREFUSED connecting worker 550e8400-e29b-41d4-a716-446655440000 at /var/lib/mysql/logs/2026-12-02/error.log on 2026-12-02T19:27:00-03:00'
    const b = 'error  ECONNREFUSED   connecting worker 6ba7b810-9dad-11d1-80b4-00c04fd430c8 at C:\\Users\\alex\\logs\\2026-12-03\\error.log on 2026-12-03 08:00:00'
    expect(normalizeErrorSignature(a)).toBe(normalizeErrorSignature(b))
  })

  it('colapsa whitespace e case', () => {
    expect(normalizeErrorSignature('Gate   FAILED\n\tno deploy'))
      .toBe(normalizeErrorSignature('gate failed no deploy'))
  })

  it('remove relógio puro hh:mm:ss', () => {
    expect(normalizeErrorSignature('job 42 failed at 10:00:00'))
      .toBe(normalizeErrorSignature('job 42 failed at 09:15:33'))
  })

  it('mantém assinaturas diferentes para erros distintas', () => {
    const a = normalizeErrorSignature('model not allowed in console')
    const b = normalizeErrorSignature('git worktree prune failed on base')
    expect(a).not.toBe(b)
  })
})

// ---------------------------------------------------------------------------
// computeStableErrorSignature (subtarefa 1 da tarefa monitor-solucoes-
// contagem-reuso-1): assinatura determinística derivada da CLASSE do erro.
// ---------------------------------------------------------------------------

/** Assinatura determinística da classe para os cenários deste arquivo. */
const stableSig = (category?: string | null, blockReason?: string | null, text?: string | null) =>
  computeStableErrorSignature({ category: category ?? null, blockReason: blockReason ?? null, text: text ?? null })

describe('computeStableErrorSignature', () => {
  it('produz SHA1 hex de 40 caracteres e é puro/determinístico', () => {
    const a = computeStableErrorSignature({ category: 'db', blockReason: 'ER_LOCK_WAIT_TIMEOUT', text: 'qualquer texto' })
    const b = computeStableErrorSignature({ category: 'DB', blockReason: 'er_lock_wait_timeout', text: 'outro texto qualquer' })
    expect(a).toMatch(/^[0-9a-f]{40}$/)
    // Prosa livre NÃO entra na assinatura; mesmo material estável ⇒ mesma classe.
    expect(a).toBe(b)
  })

  it('textos de veredito diferentes da MESMA classe convergem para UMA assinatura', () => {
    // Material estável idêntico ⇒ mesma classe ⇒ mesma assinatura, independentemente da prosa.
    const sigA = computeStableErrorSignature({ category: 'development_completion_protocol_exhausted', blockReason: 'protocol_exhausted', text: 'sessão DEV esgotou o contexto, sem ::DONE:: (tentativa 3)' })
    const sigB = computeStableErrorSignature({ category: 'development_completion_protocol_exhausted', blockReason: 'protocol_exhausted' })
    expect(sigA).toMatch(/^[0-9a-f]{40}$/)
    expect(sigB).toMatch(/^[0-9a-f]{40}$/)

    // O token do FailureSignature reflete apenas paredes físicas reconhecíveis;
    // textos sem evidência casam em 'unknown' e não fragmentam a classe declarada.
    const unknownTokenA = computeStableErrorSignature({ category: 'deploy_failed', blockReason: '', text: '' })
    const unknownTokenB = computeStableErrorSignature({ category: 'deploy_failed', blockReason: null, text: null })
    expect(unknownTokenA).toBe(unknownTokenB)

    // Classe diferente ⇒ assinatura diferente (mesmo texto disponível).
    const otherClass = computeStableErrorSignature({ category: 'queue_timeout', blockReason: '', text: '' })
    expect(otherClass).not.toBe(unknownTokenA)
  })

  it('classes diferentes produzem assinaturas diferentes e unknown é token estável válido', () => {
    const db = computeStableErrorSignature({ category: 'db', blockReason: null, text: null })
    const queue = computeStableErrorSignature({ category: 'queue_timeout', blockReason: null, text: null })
    expect(db).not.toBe(queue)
    // Sem evidência de classificação ⇒ token 'unknown' (estável, não ausente).
    const unk1 = computeStableErrorSignature({ category: 'x', blockReason: null, text: 'prosa sem padrão reconhecível' })
    const unk2 = computeStableErrorSignature({ category: 'x', blockReason: null, text: null })
    expect(unk1).toBe(unk2) // ambos caem em 'unknown' no classificador compartilhado
  })

  it('nunca lança com entradas não-string/ausentes (contrato defensivo)', () => {
    expect(() => computeStableErrorSignature({})).not.toThrow()
    expect(computeStableErrorSignature({}).length).toBe(40)
    // Entradas fora do contrato declarado não podem derrubar o classificador.
    const rogue = { category: undefined, blockReason: 123, text: {} } as unknown as Parameters<typeof computeStableErrorSignature>[0]
    expect(() => computeStableErrorSignature(rogue)).not.toThrow()
    expect(computeStableErrorSignature(rogue)).toMatch(/^[0-9a-f]{40}$/)
  })
})

// ---------------------------------------------------------------------------
// registerResolution — dedupe por assinatura
// ---------------------------------------------------------------------------

describe('MonitorSolutionCatalog.registerResolution — dedupe', () => {
  const SIGNATURE_OK = 'a'.repeat(40)

  it('primeiro registro cria linha com resolved_count=1; repetição (variante UUID/path) incrementa a existente sem nova linha', async () => {
    // Sem category/block_reason informados, a assinatura determinística usa apenas
    // o token do FailureSignature compartilhado — variantes da MESMA classe (fila,
    // timeout ⇒ run_timeout) convergem mesmo com prosa/UUID/path diferentes.
    const erroA = 'Timeout ao conectar fila 550e8400-e29b-41d4-a716-446655440000 em /run/rabbitmq/2026-12-02/queue.sock as 2026-12-02T10:00:00Z'
    const erroB = 'timeout ao conectar fila 6ba7b810-9dad-11d1-80b4-00c04fd430c8 em c:\\run\\rabbitmq\\2026-12-03\\queue.sock as 2026-12-03 11:22:33'
    const { pool, calls } = buildPool([
      [],                                                  // SELECT 1: sem assinatura
      { affectedRows: 1, insertId: 101 },                  // INSERT 1
      [{ id: 101, resolved_count: 1 }],                    // SELECT 2: achou a linha
      { affectedRows: 1 },                                  // UPDATE (dedupe)
    ])
    const catalog = new MonitorSolutionCatalog(pool)

    const r1 = await catalog.registerResolution({
      erro: erroA, solucao: 'reinciar container da fila', agente: 'monitor', modelo: 'modelo-x',
      task_id: '1180', subtask_id: 1725,
    })
    const r2 = await catalog.registerResolution({
      erro: erroB, solucao: 'reinciar container da fila (revisado)', agente: 'monitor', modelo: 'modelo-y',
      task_id: '1181', subtask_id: 1730,
    })

    expect(r1).toMatchObject({ solution_id: 101, created: true, resolved_count: 1 })
    expect(r2).toMatchObject({ solution_id: 101, created: false, resolved_count: 2 })
    // Material estável do r1: category ausente + block_reason 'queue_timeout' informado no input.
    expect(r1!.signature).toBe(stableSig(null, null, erroA))
    expect(r1!.signature).toBe(r2!.signature) // variantes da MESMA classe convergem
    expect(r1!.signature).not.toBe(normalizeErrorSignature(erroA)) // não é mais o SHA1 da prosa

    // 1 única INSERT e 1 única UPDATE em motor_error_solutions no total
    const inserts = selectOf(calls, 'INSERT INTO motor_error_solutions')
    const updates = selectOf(calls, 'UPDATE motor_error_solutions')
    expect(inserts).toHaveLength(1)
    expect(updates).toHaveLength(1)

    // A única atualização de last_resolved_at é a do dedupe, com incremento atômico
    expect(updates[0]!.sql).toContain('resolved_count = resolved_count + 1')
    expect(updates[0]!.sql).toContain('last_resolved_at = NOW()')
    // Campos da solução vigente são substituídos na linha existente
    expect(updates[0]!.params).toContain('reinciar container da fila (revisado)')
    expect(updates[0]!.params).toContain('modelo-y')

    // INSERT inicial grava resolved_count=1 e first/last com NOW()
    expect(inserts[0]!.sql).toContain('VALUES')
    expect(inserts[0]!.sql).toContain('1, NOW(), NOW())')
  })

  it('dois textos de veredito diferentes da MESMA classe produzem UMA linha (resolved_count incrementa a existente)', async () => {
    // Material estável da CLASSE: category + block_reason normalizados. Os textos de
    // veredito só participam quando há evidência física reconhecível (token do
    // FailureSignature); sem ela ambos caem em 'unknown' e convergem — a prosa livre
    // fica apenas em error_summary.
    const sameClass = stableSig('development_completion_protocol_exhausted', 'protocol_exhausted')

    const vA = buildPool([[], { affectedRows: 1, insertId: 50 }])
    const catalogA = new MonitorSolutionCatalog(vA.pool)
    const rA = await catalogA.registerResolution({
      erro: 'sessao DEV esgotou o contexto na tentativa 3 sem ::DONE:: [prosa A]', solucao: 'retomar do checkpoint',
      category: 'development_completion_protocol_exhausted', block_reason: 'protocol_exhausted',
    })
    expect(rA!.signature).toBe(sameClass)

    // Mesma classe ⇒ mesma assinatura determinística ⇒ UPDATE da linha vigente.
    const vB = buildPool([[{ id: 50, resolved_count: 1 }], { affectedRows: 1 }])
    const catalogB = new MonitorSolutionCatalog(vB.pool)
    const rB = await catalogB.registerResolution({
      erro: 'o run terminou de forma inesperada e nao gravou saida final [prosa B]', solucao: 'retomar com janela menor',
      category: 'development_completion_protocol_exhausted', block_reason: 'protocol_exhausted',
    })
    // MESMA assinatura ⇒ UPDATE da linha vigente, nunca INSERT duplicado.
    expect(rB!.solution_id).toBe(50)
    expect(rB!.created).toBe(false)
    expect(rB!.resolved_count).toBe(2)
    const inserts = selectOf(vB.calls, 'INSERT INTO motor_error_solutions')
    const updates = selectOf(vB.calls, 'UPDATE motor_error_solutions')
    expect(inserts).toHaveLength(0)
    expect(updates).toHaveLength(1)
  })

  it('idempotência por block_event_id: mesmo bloqueio re-registrado não incrementa nem cria linha', async () => {
    // SELECT por block_event_id encontra a linha já registrada → retorno direto.
    const { pool, calls } = buildPool([[{ id: 77, resolved_count: 3 }]])
    const catalog = new MonitorSolutionCatalog(pool)
    const r = await catalog.registerResolution({
      erro: 'texto diferente agora', solucao: 'outra solucao qualquer', category: 'db', block_reason: 'er_x', block_event_id: 42, signature: null,
    })
    expect(r).toMatchObject({ solution_id: 77, created: false, resolved_count: 3 })
    // Nenhuma escrita no catálogo para o re-registro do MESMO bloqueio.
    expect(selectOf(calls, 'INSERT INTO motor_error_solutions')).toHaveLength(0)
    expect(selectOf(calls, 'UPDATE motor_error_solutions')).toHaveLength(0)
    // Consulta feita pela chave de idempotência.
    expect(calls[0]!.sql).toContain('block_event_id = ?')
    expect(calls[0]!.params).toEqual([42])

    // Sem block_event_id (ou inválido): nunca consulta por essa chave.
    const noBlock = buildPool([[], { affectedRows: 1, insertId: 80 }])
    const catalogNoBlock = new MonitorSolutionCatalog(noBlock.pool)
    const r2 = await catalogNoBlock.registerResolution({ erro: 'e', solucao: 's' })
    expect(r2!.created).toBe(true)
    expect(noBlock.calls.some(c => c.sql.includes('block_event_id = ?'))).toBe(false)
  })

  it('usa signature pré-computada quando válida e deriva da classe quando ausente/inválida', async () => {
    const withSig = buildPool([[], { affectedRows: 1, insertId: 7 }])
    const catalog1 = new MonitorSolutionCatalog(withSig.pool)
    const r1 = await catalog1.registerResolution({
      erro: 'qualquer erro', solucao: 'qualquer solucao', signature: SIGNATURE_OK,
    })
    expect(r1!.signature).toBe(SIGNATURE_OK)
    expect(withSig.calls[0]!.params).toEqual([SIGNATURE_OK])

    const badSig = buildPool([[], { affectedRows: 1, insertId: 8 }])
    const catalog2 = new MonitorSolutionCatalog(badSig.pool)
    // Signature inválida ⇒ cai na assinatura determinística da CLASSE (não mais
    // no SHA1 da prosa livre); sem category/block_reason os tokens são só o token.
    const expectedStable = computeStableErrorSignature({ text: 'qualquer erro' })
    const r2 = await catalog2.registerResolution({
      erro: 'qualquer erro', solucao: 'qualquer solucao', signature: 'not-a-sha1',
    })
    expect(r2!.signature).toBe(expectedStable)
    expect(badSig.calls[0]!.params).toEqual([expectedStable])
  })

  it('truncateia error_summary a 500 caracteres', async () => {
    const { pool, calls } = buildPool([[], { affectedRows: 1, insertId: 9 }])
    const catalog = new MonitorSolutionCatalog(pool)
    const long = 'x'.repeat(900)
    const r = await catalog.registerResolution({ erro: long, solucao: 'ok' })
    expect(r).not.toBeNull()
    const inserted = calls.find(c => c.sql.includes('INSERT INTO motor_error_solutions'))!
    expect(String(inserted.params[1])).toHaveLength(500)
  })
})

// ---------------------------------------------------------------------------
// lookupSimilar — top 5 com assinatura exata primeiro
// ---------------------------------------------------------------------------

describe('MonitorSolutionCatalog.lookupSimilar', () => {
  const [row1, row2, row3, row4, row5, row6] = solutionRows([1, 2, 3, 4, 5, 6])

  it('retorna a assinatura exata antes das correspondências parciais, sem duplicar e limitado a 5', async () => {
    const { pool, calls } = buildPool([
      [row1],                                    // SELECT assinatura exata
      [row2, row1, row3, row4, row5, row6],      // SELECT parcial (inclui a exata de novo)
    ])
    const catalog = new MonitorSolutionCatalog(pool)

    const out = await catalog.lookupSimilar({
      signature: 'b'.repeat(40),
      termos: 'fila timeout',
      category: 'queue',
    })

    expect(out).not.toBeNull()
    expect(out).toHaveLength(5)
    expect(out![0]!.id).toBe(1) // assinatura exata primeiro
    const ids = out!.map(r => r.id)
    expect(new Set(ids).size).toBe(ids.length) // sem duplicatas
    expect(ids).toEqual([1, 2, 3, 4, 5])

    const [exactSql, partialSql] = calls.map(c => c.sql)
    expect(exactSql).toContain('error_signature = ?')
    expect(partialSql).toContain('category = ?')
    expect(partialSql).toContain('ORDER BY COALESCE(last_resolved_at, created_at) DESC')
    // LIMIT nunca acima de 5
    expect(exactSql).toMatch(/LIMIT 5/)
    const partialLimit = partialSql.match(/LIMIT (\d+)/)![1]
    expect(Number(partialLimit)).toBeLessThanOrEqual(5)
    // termos viram LIKE escapado
    expect(calls[1]!.params).toContain('%fila%')
    expect(calls[1]!.params).toContain('%timeout%')
  })

  it('com apenas signature não emite consulta parcial', async () => {
    const { pool, calls } = buildPool([[row1]])
    const catalog = new MonitorSolutionCatalog(pool)
    const out = await catalog.lookupSimilar({ signature: 'c'.repeat(40) })
    expect(out).toEqual([row1])
    expect(calls).toHaveLength(1)
  })

  it('sem critério algum retorna lista vazia sem consultar o banco', async () => {
    const { pool, calls } = buildPool([])
    const catalog = new MonitorSolutionCatalog(pool)
    const out = await catalog.lookupSimilar({})
    expect(out).toEqual([])
    expect(calls).toHaveLength(0)
  })

  it('aceita termos como string única ou lista e limita a busca', async () => {
    const { pool, calls } = buildPool([[]])
    const catalog = new MonitorSolutionCatalog(pool)
    await catalog.lookupSimilar({ termos: ['git lock', 'worktree'] })
    const params = calls[0]!.params.map(String)
    expect(params.some(p => p.includes('%git lock%'))).toBe(true)
    expect(params.some(p => p.includes('%worktree%'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// recordApplication
// ---------------------------------------------------------------------------

describe('MonitorSolutionCatalog.recordApplication', () => {
  it('insere no histórico com used_existing normalizado para 1/0', async () => {
    const { pool, calls } = buildPool([{ affectedRows: 1 }])
    const catalog = new MonitorSolutionCatalog(pool)

    const ok = await catalog.recordApplication({
      solution_id: 101, task_id: '1180', subtask_id: '1725', applied_block_event_id: '9001',
      used_existing: true, agente: 'monitor', modelo: 'modelo-x', note: 'resolvido com solucao do catalogo',
    })
    expect(ok).toBe(true)
    const insert = calls[0]!
    expect(insert.sql).toContain('INSERT INTO motor_solution_applications')
    // Subtarefa 2 (monitor-solucoes-contagem-reuso-1): applied_block_event_id é a 5a coluna da trilha de dedupe.
    expect(insert.params).toEqual([101, '1180', 1725, 1, 9001, 'monitor', 'modelo-x', 'resolvido com solucao do catalogo'])

    const ok2 = await catalog.recordApplication({ solution_id: '202', used_existing: 0 })
    expect(ok2).toBe(true)
    expect(calls[1]!.params[3]).toBe(0)
    // Sem block_event_id informado a coluna fica NULL (linhas antigas seguem válidas).
    expect(calls[1]!.params[4]).toBeNull()
  })

  it('solution_id invalido nao chega ao banco', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { pool, calls } = buildPool([{ affectedRows: 1 }])
      const catalog = new MonitorSolutionCatalog(pool)
      const ok = await catalog.recordApplication({ solution_id: 'abc' })
      expect(ok).toBe(false)
      expect(calls).toHaveLength(0)
      expect(warnSpy.mock.calls.some(c => String(c[0]).includes('MonitorSolutionCatalog'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe('MonitorSolutionCatalog.recordReapplicationCount', () => {
  it('incrementa resolved_count e last_resolved_at da linha reaplicada quando o bloqueio ainda nao foi contabilizado', async () => {
    // buildPool devolve cada resultado cru como [res]: rows=[{total}] e result={affectedRows}.
    const { pool, calls } = buildPool([{ total: 0 }, { affectedRows: 1 }])
    const catalog = new MonitorSolutionCatalog(pool)

    const ok = await catalog.recordReapplicationCount({ solution_id: '7', block_event_id: '9001' })

    expect(ok).toBe(true)
    expect(calls).toHaveLength(2)
    expect(calls[0]!.sql).toContain('SELECT COUNT(*) AS total FROM motor_solution_applications')
    expect(calls[0]!.params).toEqual([7, 9001])
    expect(calls[1]!.sql).toContain('UPDATE motor_error_solutions')
    expect(calls[1]!.sql).toContain('resolved_count = resolved_count + 1')
    expect(calls[1]!.sql).toContain('last_resolved_at = NOW()')
    expect(calls[1]!.params).toEqual([7])
  })

  it('nao incrementa quando ja existe aplicacao anterior com o mesmo par (solution_id, applied_block_event_id)', async () => {
    // Segunda entrega do MESMO bloqueio: a checagem de dedupe barra o UPDATE. O SELECT devolve uma linha com total=1; como buildPool embrulha cada resultado em [res], passamos a linha inteira ({total}) — não um array dentro de array.
    const { pool, calls } = buildPool({ total: 1 })
    const catalog = new MonitorSolutionCatalog(pool)

    await expect(catalog.recordReapplicationCount({ solution_id: 7, block_event_id: 9001 })).resolves.toBe(false)

    expect(calls).toHaveLength(1) // apenas o SELECT de dedupe; nenhum UPDATE disparado
    expect(calls.some(call => call.sql.includes('UPDATE motor_error_solutions'))).toBe(false)
  })

  it('sem id de bloqueio ou solution_id invalido nao toca no banco', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { pool, calls } = buildPool([])
      const catalog = new MonitorSolutionCatalog(pool)

      // Sem chave de dedupe confiável o incremento é pulado silenciosamente (redelivery sem id não conta).
      await expect(catalog.recordReapplicationCount({ solution_id: 7 })).resolves.toBe(false)
      expect(calls).toHaveLength(0)

      // Entradas inválidas são logadas e também não tocam no banco.
      await expect(catalog.recordReapplicationCount({ solution_id: 'abc', block_event_id: 9001 })).resolves.toBe(false)
      await expect(catalog.recordReapplicationCount({ solution_id: null, block_event_id: 9001 })).resolves.toBe(false)

      expect(calls).toHaveLength(0)
      expect(warnSpy.mock.calls.some(call => String(call[0]).includes('recordReapplicationCount ignorado'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('sequencia fiel ao consumidor: recordReapplicationCount antes de recordApplication incrementa; depois do INSERT e tratado como ja contabilizado', async () => {
    const applications: Array<{ solution_id: number; applied_block_event_id: number | null }> = []
    const solutions = new Map<number, { resolved_count: number; last_resolved_at: Date | null }>([
      [7, { resolved_count: 0, last_resolved_at: null }],
    ])
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        const normalized = String(sql).replace(/\s+/g, ' ').trim()
        if (normalized.includes('SELECT COUNT(*) AS total FROM motor_solution_applications')) {
          const total = applications.filter(
            app => app.solution_id === Number(params[0]) && app.applied_block_event_id === Number(params[1]),
          ).length
          return [[{ total }], []]
        }
        if (normalized.includes('INSERT INTO motor_solution_applications')) {
          applications.push({
            solution_id: Number(params[0]),
            applied_block_event_id: params[4] == null ? null : Number(params[4]),
          })
          return [{ affectedRows: 1, insertId: applications.length }, []]
        }
        if (normalized.includes('UPDATE motor_error_solutions') && normalized.includes('resolved_count = resolved_count + 1')) {
          const row = solutions.get(Number(params[0]))
          if (row) {
            row.resolved_count += 1
            row.last_resolved_at = new Date()
          }
          return [{ affectedRows: row ? 1 : 0 }, []]
        }
        return [{ affectedRows: 1 }, []]
      }),
    } as unknown as Pool
    const catalog = new MonitorSolutionCatalog(pool)

    // Ordem correta: dedupe + incremento ANTES do INSERT em motor_solution_applications.
    await expect(catalog.recordReapplicationCount({ solution_id: 7, block_event_id: 9001 })).resolves.toBe(true)
    expect(solutions.get(7)!.resolved_count).toBe(1)
    expect(solutions.get(7)!.last_resolved_at).toBeInstanceOf(Date)

    await expect(catalog.recordApplication({
      solution_id: 7,
      applied_block_event_id: 9001,
      task_id: 'task-p1-1',
      used_existing: true,
    })).resolves.toBe(true)

    // Chamada fora da ordem documentada (depois do INSERT do mesmo bloqueio) é tratada como já contabilizada.
    await expect(catalog.recordReapplicationCount({ solution_id: 7, block_event_id: 9001 })).resolves.toBe(false)
    expect(solutions.get(7)!.resolved_count).toBe(1)
  })

  it('falha de query simulada retorna false e loga warning (best-effort)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { pool } = buildThrowingPool()
      const catalog = new MonitorSolutionCatalog(pool)

      await expect(catalog.recordReapplicationCount({ solution_id: 7, block_event_id: 9001 })).resolves.toBe(false)

      expect(warnSpy.mock.calls.some(call => String(call[0]).includes('falha ao incrementar reuso'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// Contrato: nenhum método lança exceção (falha → null/false + warn)
// ---------------------------------------------------------------------------

describe('MonitorSolutionCatalog — contrato de nao-propagacao de excecao', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => { warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => { warnSpy.mockRestore() })

  it('erro de query simulado em registerResolution retorna null e loga warn', async () => {
    const { pool } = buildThrowingPool()
    const catalog = new MonitorSolutionCatalog(pool)
    await expect(catalog.registerResolution({ erro: 'x', solucao: 'y' })).resolves.toBeNull()
    expect(warnSpy.mock.calls.some(c => String(c[0]).includes('falha ao registrar solucao'))).toBe(true)
  })

  it('erro de query simulado em lookupSimilar retorna null e loga warn', async () => {
    const { pool } = buildThrowingPool()
    const catalog = new MonitorSolutionCatalog(pool)
    await expect(catalog.lookupSimilar({ signature: 'd'.repeat(40) })).resolves.toBeNull()
    expect(warnSpy.mock.calls.some(c => String(c[0]).includes('falha na consulta de solucoes'))).toBe(true)
  })

  it('erro de query simulado em recordApplication retorna false e loga warn', async () => {
    const { pool } = buildThrowingPool()
    const catalog = new MonitorSolutionCatalog(pool)
    await expect(catalog.recordApplication({ solution_id: 1 })).resolves.toBe(false)
    expect(warnSpy.mock.calls.some(c => String(c[0]).includes('falha ao registrar aplicacao'))).toBe(true)
  })

  it('entrada vazia em registerResolution e logada sem consultar o banco', async () => {
    const { pool, calls } = buildPool([[]])
    const catalog = new MonitorSolutionCatalog(pool)
    await expect(catalog.registerResolution({ erro: '   ', solucao: 'y' })).resolves.toBeNull()
    expect(calls).toHaveLength(0)
    expect(warnSpy.mock.calls.some(c => String(c[0]).includes('vazios'))).toBe(true)
  })
})
