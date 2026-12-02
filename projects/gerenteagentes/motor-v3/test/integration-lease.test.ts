// @vitest-environment node
/**
 * GF5 (parte b) — `withIntegrationLease`: helper reutilizável extraído do loop
 * de `feature-provision.ts` sem alteração de comportamento.
 *
 * Provas (mesmo pool fake canônico dos testes da GF4):
 * - ordem acquire → fn → release e chave/holder corretos;
 * - liberação SEMPRE no finally: sucesso, conflito (retorno normal) e exceção;
 * - lease ocupado até o deadline → `lease_indisponivel` sem executar fn e sem
 *   liberar hold alheio;
 * - retry com sleep injetável entre disputas.
 */
import { describe, expect, it, vi } from 'vitest'
import { withIntegrationLease } from '../src/features/integration-lease.js'

interface FakeOptions {
  /** holder inicial por chave (simula lease ocupado por outra instância). */
  holders?: Record<string, string>
  /** true: o UPDATE de liberação falha (ramo de log do finally). */
  failRelease?: boolean
}

function createFakePool(options: FakeOptions = {}) {
  const holders: Record<string, string> = { ...(options.holders ?? {}) }
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).trim()
    calls.push({ sql: s, params })
    if (s.startsWith('INSERT INTO motor_queue_leadership')) {
      const key = String(params[0]); const holder = String(params[1])
      if (!holders[key] || holders[key] === holder) holders[key] = holder
      return [{ affectedRows: 1 }, []]
    }
    if (s.startsWith('SELECT holder_id FROM motor_queue_leadership')) {
      const holder = holders[String(params[0])]
      return [holder ? [{ holder_id: holder }] : [], []]
    }
    if (s.startsWith('UPDATE motor_queue_leadership')) {
      if (options.failRelease) throw new Error('mysql down no release')
      const key = String(params[0]); const holder = String(params[1])
      if (holders[key] === holder) delete holders[key]
      return [{ affectedRows: 1 }, []]
    }
    throw new Error(`SQL inesperado no mock: ${s.slice(0, 80)}`)
  })
  return { query, calls, holders }
}

const fastDeps = {
  instanceId: 'test@host',
  leaseRetryDelayMs: 0,
  leaseWaitTimeoutMs: 20,
  sleep: () => new Promise<void>(resolve => setTimeout(resolve, 1)),
}

describe('withIntegrationLease (extração GF5b)', () => {
  it('adquire a chave dada, executa fn e libera no fim com o mesmo holder', async () => {
    const pool = createFakePool()
    const result = await withIntegrationLease(
      pool as never, 'project:meu-projeto:integration:login-sso', async () => 'ok', fastDeps,
    )
    expect(result).toBe('ok')
    const acquire = pool.calls.find(call => call.sql.startsWith('INSERT INTO motor_queue_leadership'))
    expect(acquire?.params[0]).toBe('project:meu-projeto:integration:login-sso')
    const release = pool.calls.find(call => call.sql.startsWith('UPDATE motor_queue_leadership'))
    expect(release?.params).toEqual(['project:meu-projeto:integration:login-sso', 'test@host'])
    // ordem: acquire antes de fn (liberação só depois — ver caso de exceção)
    const acquireIndex = pool.calls.indexOf(acquire!)
    const releaseIndex = pool.calls.indexOf(release!)
    expect(acquireIndex).toBeLessThan(releaseIndex)
  })

  it('libera no finally quando fn retorna conflito (valor normal de saída)', async () => {
    const pool = createFakePool()
    const outcome = await withIntegrationLease(pool as never, 'k1', async () => ({ ok: false, isMergeConflict: true }), fastDeps)
    expect(outcome).toEqual({ ok: false, isMergeConflict: true })
    expect(pool.calls.some(call => call.sql.startsWith('UPDATE motor_queue_leadership'))).toBe(true)
    expect(pool.holders['k1']).toBeUndefined()
  })

  it('libera no finally quando fn lança, e o erro original propaga', async () => {
    const pool = createFakePool()
    await expect(withIntegrationLease(pool as never, 'k2', async () => {
      throw new Error('repo_inacessivel: boom')
    }, fastDeps)).rejects.toThrow(/repo_inacessivel/)
    const release = pool.calls.find(call => call.sql.startsWith('UPDATE motor_queue_leadership'))
    expect(release?.params).toEqual(['k2', 'test@host'])
    expect(pool.holders['k2']).toBeUndefined()
  })

  it('erro na liberação não mascara o erro do bloco', async () => {
    const pool = createFakePool({ failRelease: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await expect(withIntegrationLease(pool as never, 'k3', async () => {
        throw new Error('falha-interna')
      }, fastDeps)).rejects.toThrow(/falha-interna/)
      expect(warn.mock.calls.some(call => String(call[0]).includes('falha ao liberar lease'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('lease ocupado por outra instância → lease_indisponivel, fn nunca executada, hold alheio intacto', async () => {
    const pool = createFakePool({ holders: { 'project:p:integration:f': 'outra@host' } })
    const fn = vi.fn()
    await expect(withIntegrationLease(pool as never, 'project:p:integration:f', fn, {
      ...fastDeps, leaseWaitTimeoutMs: 5,
    })).rejects.toThrow(/lease_indisponivel/)
    expect(fn).not.toHaveBeenCalled()
    expect(pool.holders['project:p:integration:f']).toBe('outra@host')
    expect(pool.calls.some(call => call.sql.startsWith('UPDATE motor_queue_leadership'))).toBe(false)
  })

  it('disputa com retry: adquire na segunda rodada após sleep injetado', async () => {
    const pool = createFakePool({ holders: { 'k4': 'outra@host' } })
    const seq: string[] = []
    const originalQuery = pool.query
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      if (String(sql).trim().startsWith('INSERT INTO motor_queue_leadership')) {
        seq.push('acquire')
        if (seq.length >= 2) delete pool.holders['k4'] // outra instância libera
      }
      return originalQuery(sql, params)
    })
    const latePool = { ...pool, query }
    const result = await withIntegrationLease(latePool as never, 'k4', async () => {
      seq.push('fn')
      return 42
    }, fastDeps)
    expect(result).toBe(42)
    expect(seq).toEqual(['acquire', 'acquire', 'fn'])
    expect(latePool.calls.some(call => call.sql.startsWith('UPDATE motor_queue_leadership'))).toBe(true)
  })
})
