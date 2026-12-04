// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { ActiveExecutionSweeper } from '../src/monitor/ActiveExecutionSweeper.js'

// ---------------------------------------------------------------------------
// Helpers — roteador de SQL (o ciclo executa três statements: DELETE monitor,
// COUNT remaining, DELETE leases de worker).
// ---------------------------------------------------------------------------

type QueryMock = ReturnType<typeof vi.fn>

interface MockOptions {
  monitorDeleted?: number
  remaining?: number
  workerDeleted?: number
  failOn?: 'monitor-delete' | 'count' | 'worker-delete'
}

function buildRouter(options: MockOptions = {}) {
  return vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
    const isDelete = sql.includes('DELETE FROM motor_active_executions')
    const isWorkerDelete = isDelete && sql.includes("phase IN ('analysis', 'development')")
    const isMonitorDelete = isDelete && sql.includes("phase IN ('monitor', 'postdeploy_monitor')")
    if (isMonitorDelete) {
      if (options.failOn === 'monitor-delete') return Promise.reject(new Error('ER_LOCK_wait_timeout'))
      return Promise.resolve([{ affectedRows: options.monitorDeleted ?? 0 }])
    }
    if (isWorkerDelete) {
      if (options.failOn === 'worker-delete') return Promise.reject(new Error('ER_LOCK_wait_timeout'))
      return Promise.resolve([{ affectedRows: options.workerDeleted ?? 0 }])
    }
    if (sql.includes('COUNT(*) AS remaining')) {
      if (options.failOn === 'count') return Promise.reject(new Error('mysql down'))
      return Promise.resolve([[{ remaining: options.remaining ?? 0 }]])
    }
    return Promise.resolve([[]])
  }) as QueryMock
}

function buildPool(queryMock: QueryMock) {
  return { query: queryMock } as any
}

function deleteCalls(queryMock: QueryMock): string[] {
  return queryMock.mock.calls
    .filter((c: any[]) => typeof c[0] === 'string' && c[0].includes('DELETE FROM motor_active_executions'))
    .map((c: any[]) => c[0] as string)
}

function workerDeleteCall(queryMock: QueryMock): string {
  const call = deleteCalls(queryMock).find(sql => sql.includes("phase IN ('analysis', 'development')"))
  expect(call, 'expected a DELETE against worker lease phases').toBeDefined()
  return call!
}

// ---------------------------------------------------------------------------
// (a) Monitor/postdeploy: remoção restrita às fases com TTL fixo
// ---------------------------------------------------------------------------

describe('ActiveExecutionSweeper — fases de monitor', () => {
  it('emite DELETE restrito às fases monitor/postdeploy_monitor com expires_at <= NOW()', async () => {
    const queryMock = buildRouter({ monitorDeleted: 37 })
    const sweeper = new ActiveExecutionSweeper(buildPool(queryMock))

    const summary = await sweeper.reconcile()

    expect(summary.swept).toBe(37)
    expect(summary.remainingExpired).toBe(0)

    const sql = deleteCalls(queryMock)[0]!
    expect(sql).toContain("phase IN ('monitor', 'postdeploy_monitor')")
    expect(sql).toContain('expires_at <= NOW()')
    // Fases de lease nunca entram neste DELETE.
    expect(sql).not.toContain("'analysis'")
    expect(sql).not.toContain("'development'")
    // Parâmetros: a query usa apenas literais SQL seguros.
    expect(queryMock.mock.calls[0]![1]).toBeUndefined()
  })

  it('telemetria: cada ciclo emite log estruturado com swept, remainingExpired e workerLeasesSwept', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const queryMock = buildRouter({ monitorDeleted: 4, workerDeleted: 2 })
      const sweeper = new ActiveExecutionSweeper(buildPool(queryMock))

      await sweeper.reconcile()

      const line = logSpy.mock.calls.map(c => String(c[0])).find(l => l.includes('active_execution_sweep'))
      expect(line).toBeDefined()
      expect(JSON.parse(line!)).toMatchObject({
        event: 'active_execution_sweep', swept: 4, remainingExpired: 0, workerLeasesSwept: 2,
      })
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// (b) Leases de worker (analysis/development): varridos por expiração com
//     janela de graça — incidente 2026-12-04 (lease zumbi de worker morto)
// ---------------------------------------------------------------------------

describe('ActiveExecutionSweeper — leases de worker vencidos', () => {
  it('remove leases analysis/development vencidos além da janela de graça e reporta workerLeasesSwept', async () => {
    const queryMock = buildRouter({ workerDeleted: 3 })
    const sweeper = new ActiveExecutionSweeper(buildPool(queryMock))

    const summary = await sweeper.reconcile()

    expect(summary.workerLeasesSwept).toBe(3)
    const sql = workerDeleteCall(queryMock)
    expect(sql).toContain("phase IN ('analysis', 'development')")
    // Só remove o que venceu além da janela: nunca `expires_at <= NOW()` cru
    // nem `> NOW()` (protege heartbeat em renovação concorrente).
    expect(sql).toContain('expires_at < DATE_SUB(NOW(), INTERVAL ? SECOND)')
    expect(sql).not.toContain('heartbeat_at')
    // Janela de graça default: 120s.
    const params = queryMock.mock.calls.find(c => String(c[0]).includes("phase IN ('analysis', 'development')"))![1]
    expect(params).toEqual([120])
  })

  it('janela de graça é configurável e arredondada para segundos inteiros', async () => {
    const queryMock = buildRouter()
    const sweeper = new ActiveExecutionSweeper(buildPool(queryMock), { workerLeaseGraceMs: 45_000 })

    await sweeper.reconcile()

    const params = queryMock.mock.calls.find(c => String(c[0]).includes("phase IN ('analysis', 'development')"))![1]
    expect(params).toEqual([45])
  })

  it('DELETE de worker é restrito por phase + expiração no mesmo WHERE', async () => {
    const queryMock = buildRouter()
    const sweeper = new ActiveExecutionSweeper(buildPool(queryMock))

    await sweeper.reconcile()

    const sql = workerDeleteCall(queryMock)
    const phaseIdx = sql.indexOf("phase IN ('analysis', 'development')")
    const expiryIdx = sql.indexOf('DATE_SUB')
    expect(phaseIdx).toBeGreaterThan(-1)
    expect(expiryIdx).toBeGreaterThan(phaseIdx)
  })
})

// ---------------------------------------------------------------------------
// (c) Idempotência e ausência de linhas expiradas
// ---------------------------------------------------------------------------

describe('ActiveExecutionSweeper — idempotência', () => {
  it('ciclo repetido sem linhas expiradas retorna contadores zero sem erro (boot + ciclo)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const queryMock = buildRouter({ monitorDeleted: 3, workerDeleted: 1 })
      const sweeper = new ActiveExecutionSweeper(buildPool(queryMock))
      const first = await sweeper.reconcile()
      expect(first).toEqual({ swept: 3, remainingExpired: 0, workerLeasesSwept: 1 })

      // Segundo ciclo com nada vencido.
      queryMock.mockImplementation(buildRouterImplementation({ monitorDeleted: 0, workerDeleted: 0 }))
      const second = await sweeper.reconcile()
      expect(second).toEqual({ swept: 0, remainingExpired: 0, workerLeasesSwept: 0 })
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })

  it('guarda anti-reentrância: segundo reconcile concorrente não sobrepõe o primeiro', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      let release: (value: [{ affectedRows: number }]) => void = () => {}
      const deleteGate = new Promise<[{ affectedRows: number }]>(resolve => { release = resolve })
      const queryMock = vi.fn().mockImplementationOnce(() => deleteGate)
        .mockResolvedValueOnce([[{ remaining: 0 }]])
      const sweeper = new ActiveExecutionSweeper(buildPool(queryMock))

      const first = sweeper.reconcile()
      const second = await sweeper.reconcile() // entra enquanto o 1º está em andamento

      expect(second).toEqual({ swept: 0, remainingExpired: 0, workerLeasesSwept: 0 })

      release([{ affectedRows: 5 }])
      const firstSummary = await first
      // O ciclo foi abortado no COUNT? Não: DELETE ok, COUNT ok, worker delete
      // recebe mock exaurido (undefined) → catch registra warn e o resumo
      // parcial mantém swept=5.
      expect(firstSummary.swept).toBe(5)
      // Apenas um DELETE de monitor executado (ciclo concorrente ignorado).
      expect(deleteCalls(queryMock).filter(s => s.includes("'monitor'"))).toHaveLength(1)
    } finally {
      logSpy.mockRestore()
    }
  })
})

function buildRouterImplementation(options: { monitorDeleted: number; workerDeleted: number }) {
  return (sql: string) => {
    if (sql.includes('DELETE FROM motor_active_executions')) {
      if (sql.includes("phase IN ('monitor', 'postdeploy_monitor')")) return Promise.resolve([{ affectedRows: options.monitorDeleted }])
      return Promise.resolve([{ affectedRows: options.workerDeleted }])
    }
    if (sql.includes('COUNT(*) AS remaining')) return Promise.resolve([[{ remaining: 0 }]])
    return Promise.resolve([[]])
  }
}

// ---------------------------------------------------------------------------
// (d) Tolerância a falha
// ---------------------------------------------------------------------------

describe('ActiveExecutionSweeper — tolerância a falha', () => {
  it('erro no DELETE de monitor é logado via console.warn e não derruba o ciclo', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const queryMock = buildRouter({ failOn: 'monitor-delete' })
      const sweeper = new ActiveExecutionSweeper(buildPool(queryMock))

      await expect(sweeper.reconcile()).resolves.toEqual({ swept: 0, remainingExpired: 0, workerLeasesSwept: 0 })
      expect(warnSpy).toHaveBeenCalled()
      expect(String(warnSpy.mock.calls[0]![1])).toContain('ER_LOCK_wait_timeout')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('erro no COUNT após DELETE bem-sucedido também não propaga', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const queryMock = buildRouter({ monitorDeleted: 7, failOn: 'count' })
      const sweeper = new ActiveExecutionSweeper(buildPool(queryMock))

      // O DELETE removeu 7 linhas antes do COUNT falhar; o resumo preserva o
      // sucesso parcial e apenas os contadores posteriores ficam 0.
      await expect(sweeper.reconcile()).resolves.toEqual({ swept: 7, remainingExpired: 0, workerLeasesSwept: 0 })
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })

  it('erro no DELETE de worker não perde o resultado do DELETE de monitor', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const queryMock = buildRouter({ monitorDeleted: 2, failOn: 'worker-delete' })
      const sweeper = new ActiveExecutionSweeper(buildPool(queryMock))

      await expect(sweeper.reconcile()).resolves.toEqual({ swept: 2, remainingExpired: 0, workerLeasesSwept: 0 })
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })

  it('reconcile pode rodar de novo após falha (timer segue vivo)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const queryMock = vi.fn().mockRejectedValueOnce(new Error('transient'))
        .mockImplementation(buildRouterImplementation({ monitorDeleted: 1, workerDeleted: 1 }))
      const sweeper = new ActiveExecutionSweeper(buildPool(queryMock))

      const failed = await sweeper.reconcile()
      const recovered = await sweeper.reconcile()
      expect(failed.swept).toBe(0)
      expect(recovered.swept).toBe(1)
      expect(recovered.workerLeasesSwept).toBe(1)
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// Lifecycle start/stop
// ---------------------------------------------------------------------------

describe('ActiveExecutionSweeper — lifecycle', () => {
  it('start cria timer periódico, stop limpa e duplo stop é seguro', async () => {
    const queryMock = buildRouter()
    const sweeper = new ActiveExecutionSweeper(buildPool(queryMock), { intervalMs: 10_000 })

    sweeper.start()
    sweeper.start() // duplicado não cria segundo timer nem crasha
    sweeper.stop()
    sweeper.stop() // duplo stop não crasha
    expect(queryMock).not.toHaveBeenCalled() // timer não dispara imediato
  })

  it('timer periódico dispara reconcile no intervalo', async () => {
    vi.useFakeTimers()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const queryMock = buildRouter()
      const sweeper = new ActiveExecutionSweeper(buildPool(queryMock), { intervalMs: 300_000 })

      sweeper.start()
      await vi.advanceTimersByTimeAsync(300_000)

      expect(deleteCalls(queryMock).length).toBeGreaterThan(0)
      sweeper.stop()
    } finally {
      logSpy.mockRestore()
      vi.useRealTimers()
    }
  })
})

// ---------------------------------------------------------------------------
// Wiring no start.ts (boot + periodicidade + shutdown)
// ---------------------------------------------------------------------------

describe('ActiveExecutionSweeper — wiring no boot do motor', () => {
  it('start.ts instancia o sweeper, roda reconcile no boot, start() e stop() no shutdown', async () => {
    const start = await readFile(new URL('../src/start.ts', import.meta.url), 'utf8')

    expect(start).toContain('ActiveExecutionSweeper')
    // Boot: reconcile síncrono ao startup + resumo logado + timer periódico.
    expect(start).toContain('await activeExecutionSweeper.reconcile()')
    expect(start).toContain('activeExecutionSweeper.start()')
    // Intervalo configurável via env com default 5 min.
    expect(start).toContain('MOTOR_ACTIVE_EXECUTION_SWEEP_INTERVAL_MS')
    // Shutdown garante parada.
    expect(start).toContain('activeExecutionSweeper?.stop()')
  })

  it('motor-v3 default de intervalMs é 5 minutos', async () => {
    const src = await readFile(new URL('../src/monitor/ActiveExecutionSweeper.ts', import.meta.url), 'utf8')
    expect(src).toContain('300_000')
  })
})
