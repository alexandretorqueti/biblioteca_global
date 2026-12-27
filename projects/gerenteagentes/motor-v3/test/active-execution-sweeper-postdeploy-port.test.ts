// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { ActiveExecutionSweeper } from '../src/monitor/ActiveExecutionSweeper.js'

/**
 * Tarefa posdeploy-lease-morte-heartbeat-1 (subtarefa 2) — a porta
 * `postDeployZombieSweep` do ActiveExecutionSweeper:
 * 1. é invocada ANTES do DELETE legado por expiração (sessões vivas são
 *    adotadas/renovadas antes que a varredura antiga possa alcançá-las);
 * 2. espelha os contadores do verificador no resumo do ciclo;
 * 3. falha da porta NUNCA bloqueia as varreduras legadas (cascata controlada:
 *    o caminho antigo continua);
 * 4. sem a porta, o resumo mantém o shape anterior (retrocompatibilidade
 *    byte-idêntica dos testes históricos do sweeper).
 */

function buildMockPool(trace: string[]) {
  const route = async (sql: string) => {
    if (sql.includes('DELETE FROM motor_active_executions')) {
      trace.push('monitor-or-worker-delete')
      return [{ affectedRows: 0 }]
    }
    if (sql.includes('COUNT(*) AS remaining')) {
      trace.push('count')
      return [{ remaining: 0 }]
    }
    return []
  }
  const conn = {
    query: vi.fn(async (sql: string) => {
      trace.push(`conn:${sql.slice(0, 40)}`)
      return [await route(sql)]
    }),
    beginTransaction: vi.fn(async () => undefined),
    commit: vi.fn(async () => undefined),
    rollback: vi.fn(async () => undefined),
    release: vi.fn(),
  }
  const query = vi.fn(async (sql: string) => [await route(sql)]) as unknown as Pool['query']
  const pool = {
    query,
    getConnection: vi.fn(async () => conn),
  } as unknown as Pool
  return { pool, conn }
}

describe('ActiveExecutionSweeper — porta postDeployZombieSweep (subtarefa 2)', () => {
  it('invoca a porta ANTES dos DELETEs e espelha contadores no resumo', async () => {
    const trace: string[] = []
    const { pool } = buildMockPool(trace)
    const sweep = vi.fn(async () => {
      trace.push('zombie-sweep')
      return { candidates: 2, probed: 2, adopted: 1, released: 1, blocked: 1, woken: 3, kept: 0 }
    })
    const sweeper = new ActiveExecutionSweeper(pool, { postDeployZombieSweep: sweep })

    const summary = await sweeper.reconcile()

    expect(trace.indexOf('zombie-sweep')).toBe(0)
    expect(trace.indexOf('monitor-or-worker-delete')).toBeGreaterThan(-1)
    expect(trace.indexOf('zombie-sweep')).toBeLessThan(trace.indexOf('monitor-or-worker-delete'))
    expect(summary.postdeployLeasesAdopted).toBe(1)
    expect(summary.postdeployLeasesReleased).toBe(1)
    expect(summary.postdeploySessionDiedBlocked).toBe(1)
    expect(summary.postdeployWaitersWoken).toBe(3)
  })

  it('falha da porta é isolada: varreduras legadas seguem o ciclo', async () => {
    const trace: string[] = []
    const { pool } = buildMockPool(trace)
    const sweep = vi.fn(async () => {
      throw new Error('mysql down during zombie adjudication')
    })
    const sweeper = new ActiveExecutionSweeper(pool, { postDeployZombieSweep: sweep })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const summary = await sweeper.reconcile()
      expect(sweep).toHaveBeenCalledTimes(1)
      expect(summary.swept).toBe(0)
      // Contadores da porta ficam ausentes (sem porta seria idêntico).
      expect(summary.postdeployLeasesAdopted).toBeUndefined()
      expect(trace).toContain('monitor-or-worker-delete')
      expect(warnSpy.mock.calls.some(c => String(c[0]).includes('dono morto'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('sem a porta: shape do resumo idêntico ao histórico (sem chaves novas)', async () => {
    const trace: string[] = []
    const { pool } = buildMockPool(trace)
    const sweeper = new ActiveExecutionSweeper(pool)
    const summary = await sweeper.reconcile()
    expect(summary).toEqual({
      swept: 0, remainingExpired: 0, workerLeasesSwept: 0, reviewLeasesSwept: 0,
      reviewWakesEmitted: 0, urgentLocksReleased: 0, urgentLockAuditsWritten: 0,
    })
  })
})
