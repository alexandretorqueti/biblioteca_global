// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
// registerResolution — dedupe por assinatura
// ---------------------------------------------------------------------------

describe('MonitorSolutionCatalog.registerResolution — dedupe', () => {
  const SIGNATURE_OK = 'a'.repeat(40)

  it('primeiro registro cria linha com resolved_count=1; repetição (variante UUID/path) incrementa a existente sem nova linha', async () => {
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
      task_id: '1180', subtask_id: 1725, block_reason: 'queue_timeout',
    })
    const r2 = await catalog.registerResolution({
      erro: erroB, solucao: 'reinciar container da fila (revisado)', agente: 'monitor', modelo: 'modelo-y',
      task_id: '1181', subtask_id: 1730,
    })

    expect(r1).toMatchObject({ solution_id: 101, created: true, resolved_count: 1 })
    expect(r2).toMatchObject({ solution_id: 101, created: false, resolved_count: 2 })
    expect(r1!.signature).toBe(r2!.signature) // variantes convergiram para a mesma assinatura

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

  it('usa signature pré-computada quando válida e deriva de erro quando ausente/inválida', async () => {
    const withSig = buildPool([[], { affectedRows: 1, insertId: 7 }])
    const catalog1 = new MonitorSolutionCatalog(withSig.pool)
    const r1 = await catalog1.registerResolution({
      erro: 'qualquer erro', solucao: 'qualquer solucao', signature: SIGNATURE_OK,
    })
    expect(r1!.signature).toBe(SIGNATURE_OK)
    expect(withSig.calls[0]!.params).toEqual([SIGNATURE_OK])

    const badSig = buildPool([[], { affectedRows: 1, insertId: 8 }])
    const catalog2 = new MonitorSolutionCatalog(badSig.pool)
    const r2 = await catalog2.registerResolution({
      erro: 'qualquer erro', solucao: 'qualquer solucao', signature: 'not-a-sha1',
    })
    expect(r2!.signature).toBe(normalizeErrorSignature('qualquer erro'))
    expect(badSig.calls[0]!.params).toEqual([normalizeErrorSignature('qualquer erro')])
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
      solution_id: 101, task_id: '1180', subtask_id: '1725',
      used_existing: true, agente: 'monitor', modelo: 'modelo-x', note: 'resolvido com solucao do catalogo',
    })
    expect(ok).toBe(true)
    const insert = calls[0]!
    expect(insert.sql).toContain('INSERT INTO motor_solution_applications')
    expect(insert.params).toEqual([101, '1180', 1725, 1, 'monitor', 'modelo-x', 'resolvido com solucao do catalogo'])

    const ok2 = await catalog.recordApplication({ solution_id: '202', used_existing: 0 })
    expect(ok2).toBe(true)
    expect(calls[1]!.params[3]).toBe(0)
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
