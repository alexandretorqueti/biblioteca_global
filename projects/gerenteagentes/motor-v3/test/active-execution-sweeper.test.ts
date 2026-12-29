// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { ActiveExecutionSweeper } from '../src/monitor/ActiveExecutionSweeper.js'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'

// ---------------------------------------------------------------------------
// Helpers — roteador de SQL (o ciclo executa DELETE monitor, COUNT remaining,
// DELETE leases de worker e — na MESMA transação de uma conexão — SELECT +
// DELETE de leases 'review').
// ---------------------------------------------------------------------------

type QueryMock = ReturnType<typeof vi.fn>

interface ReviewLeaseRow {
  execution_id: string
  tarefa_id: number
  subtarefa_id: number | null
  provider: string | null
}

interface MockOptions {
  monitorDeleted?: number
  remaining?: number
  workerDeleted?: number
  /** Linhas devolvidas pelo SELECT de leases 'review' vencidos. */
  reviewRows?: ReviewLeaseRow[]
  /** affectedRows do DELETE de leases 'review' (default: len(reviewRows)). */
  reviewDeleted?: number
  failOn?: 'monitor-delete' | 'count' | 'worker-delete' | 'review-select' | 'review-delete' | 'review-connection'
  /** Rastro de eventos para verificar ordem de transação (begin/select/delete/wake/commit). */
  trace?: string[]
}

function buildRouter(options: MockOptions = {}) {
  const reviewDeleted = options.reviewDeleted ?? options.reviewRows?.length ?? 0
  return vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
    const isDelete = sql.includes('DELETE FROM motor_active_executions')
    // task-p2-1398 subtarefa 1: a fase própria `plan_review` entra na MESMA varredura de revisão.
    const isReviewerPhaseSql = (s: string) => s.includes("'review'") || s.includes("'plan_review'")
    const isReviewDelete = isDelete && isReviewerPhaseSql(sql)
    const isReviewSelect = !isDelete && sql.includes('FROM motor_active_executions') && isReviewerPhaseSql(sql)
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
    if (isReviewSelect) {
      options.trace?.push('review-select')
      if (options.failOn === 'review-select') return Promise.reject(new Error('ER_LOCK_wait_timeout review'))
      return Promise.resolve([options.reviewRows ?? []])
    }
    if (isReviewDelete) {
      options.trace?.push('review-delete')
      if (options.failOn === 'review-delete') return Promise.reject(new Error('ER_LOCK_wait_timeout review delete'))
      return Promise.resolve([{ affectedRows: reviewDeleted }])
    }
    if (sql.includes('COUNT(*) AS remaining')) {
      if (options.failOn === 'count') return Promise.reject(new Error('mysql down'))
      return Promise.resolve([[{ remaining: options.remaining ?? 0 }]])
    }
    return Promise.resolve([[]])
  }) as QueryMock
}

function buildPool(queryMock: QueryMock, options: MockOptions = {}) {
  const conn = {
    query: queryMock,
    beginTransaction: vi.fn(() => {
      options.trace?.push('begin')
      return Promise.resolve()
    }),
    commit: vi.fn(() => {
      options.trace?.push('commit')
      return Promise.resolve()
    }),
    rollback: vi.fn(() => {
      options.trace?.push('rollback')
      return Promise.resolve()
    }),
    release: vi.fn(),
  }
  return {
    query: queryMock,
    getConnection: vi.fn(() =>
      options.failOn === 'review-connection'
        ? Promise.reject(new Error('pool de conexões exaurido'))
        : Promise.resolve(conn),
    ),
    __conn: conn,
  } as any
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
      expect(first).toEqual({ swept: 3, remainingExpired: 0, workerLeasesSwept: 1, reviewLeasesSwept: 0, reviewWakesEmitted: 0, urgentLocksReleased: 0, urgentLockAuditsWritten: 0 })

      // Segundo ciclo com nada vencido.
      queryMock.mockImplementation(buildRouterImplementation({ monitorDeleted: 0, workerDeleted: 0 }))
      const second = await sweeper.reconcile()
      expect(second).toEqual({ swept: 0, remainingExpired: 0, workerLeasesSwept: 0, reviewLeasesSwept: 0, reviewWakesEmitted: 0, urgentLocksReleased: 0, urgentLockAuditsWritten: 0 })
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

      expect(second).toEqual({ swept: 0, remainingExpired: 0, workerLeasesSwept: 0, reviewLeasesSwept: 0, reviewWakesEmitted: 0, urgentLocksReleased: 0, urgentLockAuditsWritten: 0 })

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

      await expect(sweeper.reconcile()).resolves.toEqual({ swept: 0, remainingExpired: 0, workerLeasesSwept: 0, reviewLeasesSwept: 0, reviewWakesEmitted: 0, urgentLocksReleased: 0, urgentLockAuditsWritten: 0 })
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
      await expect(sweeper.reconcile()).resolves.toEqual({ swept: 7, remainingExpired: 0, workerLeasesSwept: 0, reviewLeasesSwept: 0, reviewWakesEmitted: 0, urgentLocksReleased: 0, urgentLockAuditsWritten: 0 })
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

      await expect(sweeper.reconcile()).resolves.toEqual({ swept: 2, remainingExpired: 0, workerLeasesSwept: 0, reviewLeasesSwept: 0, reviewWakesEmitted: 0, urgentLocksReleased: 0, urgentLockAuditsWritten: 0 })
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

// ---------------------------------------------------------------------------
// (e) Leases 'review' (task-p2-1235 subtarefa 1991): varridos por expiração
//     com janela de graça; SELECT + DELETE + wake pela porta injetada na
//     MESMA transação. Worker revisor morto não segura capacidade além da
//     janela.
// ---------------------------------------------------------------------------

const reviewLease = (
  id: string,
  taskId: number,
  subtaskId: number | null,
  provider: string | null,
): ReviewLeaseRow => ({ execution_id: id, tarefa_id: taskId, subtarefa_id: subtaskId, provider })

describe('ActiveExecutionSweeper — leases review vencidos', () => {
  it('SELECT+DELETE restritos a phase = review fora da janela de graça; wake uma vez por ciclo na mesma conexão/transação', async () => {
    const trace: string[] = []
    const options: MockOptions = {
      reviewRows: [
        reviewLease('rev-1', 11, 101, 'vllm'),
        reviewLease('rev-2', 12, 102, 'vllm'),
        reviewLease('rev-3', 13, null, null),
      ],
      trace,
    }
    const queryMock = buildRouter(options)
    const pool = buildPool(queryMock, options)
    const wakePort = vi.fn(() => {
      trace.push('wake')
      return Promise.resolve(2)
    })
    const sweeper = new ActiveExecutionSweeper(pool, { wakeOnReviewSweep: wakePort as any })

    const summary = await sweeper.reconcile()

    expect(summary.reviewLeasesSwept).toBe(3)
    expect(summary.reviewWakesEmitted).toBe(2)

    // SELECT: fase IN ('review','plan_review'), vencida além da janela (params [120] default).
    const select = queryMock.mock.calls.find(
      c => (String(c[0]).includes("'review'") || String(c[0]).includes("'plan_review'")) && String(c[0]).includes('SELECT'),
    )!
    expect(String(select[0])).toContain("phase IN ('review', 'plan_review')")
    expect(String(select[0])).toContain('expires_at < DATE_SUB(NOW(), INTERVAL ? SECOND)')
    expect(select[1]).toEqual([120])

    // DELETE: mesmo WHERE da seleção.
    const del = queryMock.mock.calls.find(
      c => String(c[0]).includes('DELETE FROM motor_active_executions') && (String(c[0]).includes("'review'") || String(c[0]).includes("'plan_review'")),
    )!
    expect(String(del[0])).toContain('expires_at < DATE_SUB(NOW(), INTERVAL ? SECOND)')
    expect(del[1]).toEqual([120])

    // Porta chamada uma única vez no ciclo, com a MESMA conexão da transação
    // e o contexto completo dos leases varridos (execution/provider/subtarefa).
    expect(wakePort).toHaveBeenCalledTimes(1)
    expect(wakePort.mock.calls[0]![0]).toBe(pool.__conn)
    expect(wakePort.mock.calls[0]![1]).toEqual([
      { executionId: 'rev-1', taskId: 11, subtaskId: 101, provider: 'vllm' },
      { executionId: 'rev-2', taskId: 12, subtaskId: 102, provider: 'vllm' },
      { executionId: 'rev-3', taskId: 13, subtaskId: null, provider: null },
    ])

    // DELETE + wake dentro da MESMA transação, selada por commit único.
    expect(trace).toEqual(['begin', 'review-select', 'review-delete', 'wake', 'commit'])
    expect(pool.__conn.rollback).not.toHaveBeenCalled()
    expect(pool.__conn.commit).toHaveBeenCalledTimes(1)
    expect(pool.__conn.release).toHaveBeenCalledTimes(1)
  })

  it('sem leases vencidos: ciclo é no-op idempotente (sem DELETE, sem wake, contadores 0 em série)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const queryMock = buildRouter({ reviewRows: [] })
      const pool = buildPool(queryMock)
      const wakePort = vi.fn(async () => 1)
      const sweeper = new ActiveExecutionSweeper(pool, { wakeOnReviewSweep: wakePort as any })

      const first = await sweeper.reconcile()
      const second = await sweeper.reconcile()

      for (const summary of [first, second]) {
        expect(summary.reviewLeasesSwept).toBe(0)
        expect(summary.reviewWakesEmitted).toBe(0)
      }
      expect(wakePort).not.toHaveBeenCalled()
      const reviewDeletes = queryMock.mock.calls.filter(
        c => String(c[0]).includes('DELETE FROM motor_active_executions') && (String(c[0]).includes("'review'") || String(c[0]).includes("'plan_review'")),
      )
      expect(reviewDeletes).toHaveLength(0)
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })

  it('janela de graça: default 120s; workerLeaseGraceMs propaga; reviewLeaseGraceMs tem precedência (arredondada para segundos)', async () => {
    const paramsOfReviewDelete = (queryMock: QueryMock) => {
      const call = queryMock.mock.calls.find(
        c => String(c[0]).includes('DELETE FROM motor_active_executions') && (String(c[0]).includes("'review'") || String(c[0]).includes("'plan_review'")),
      )
      return call?.[1]
    }
    const rows = [reviewLease('rev-1', 11, 101, null)]

    let queryMock = buildRouter({ reviewRows: rows })
    await new ActiveExecutionSweeper(buildPool(queryMock)).reconcile()
    expect(paramsOfReviewDelete(queryMock)).toEqual([120])

    queryMock = buildRouter({ reviewRows: rows })
    await new ActiveExecutionSweeper(buildPool(queryMock), { workerLeaseGraceMs: 90_000 }).reconcile()
    expect(paramsOfReviewDelete(queryMock)).toEqual([90])

    queryMock = buildRouter({ reviewRows: rows })
    await new ActiveExecutionSweeper(buildPool(queryMock), { workerLeaseGraceMs: 90_000, reviewLeaseGraceMs: 30_500 }).reconcile()
    expect(paramsOfReviewDelete(queryMock)).toEqual([31])
  })

  it('lease com heartbeat em dia nunca é alvo: predicate é expiração além da janela, nunca NOW() cru', async () => {
    const queryMock = buildRouter({ reviewRows: [reviewLease('rev-1', 11, 101, 'vllm')] })
    const sweeper = new ActiveExecutionSweeper(buildPool(queryMock))
    await sweeper.reconcile()
    const reviewCalls = queryMock.mock.calls.filter(c => String(c[0]).includes("'review'") || String(c[0]).includes("'plan_review'"))
    expect(reviewCalls.length).toBeGreaterThanOrEqual(2)
    for (const c of reviewCalls) {
      const sql = String(c[0])
      expect(sql).toContain('expires_at < DATE_SUB(NOW(), INTERVAL ? SECOND)')
      expect(sql).not.toContain('expires_at <= NOW()')
      expect(sql).not.toMatch(/expires_at < NOW\(\)/)
    }
  })

  it('sem porta injetada: DELETE de lease vencido ainda libera capacidade; woken 0', async () => {
    const queryMock = buildRouter({ reviewRows: [reviewLease('rev-1', 11, 101, null)], reviewDeleted: 1 })
    const sweeper = new ActiveExecutionSweeper(buildPool(queryMock))
    const summary = await sweeper.reconcile()
    expect(summary.reviewLeasesSwept).toBe(1)
    expect(summary.reviewWakesEmitted).toBe(0)
  })

  it('falha no SELECT de review: console.warn sem derrubar ciclo/timer; contadores parciais preservados; rollback e release', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const options: MockOptions = { monitorDeleted: 5, workerDeleted: 2, failOn: 'review-select' }
      const queryMock = buildRouter(options)
      const pool = buildPool(queryMock, options)
      const wakePort = vi.fn(async () => 1)
      const sweeper = new ActiveExecutionSweeper(pool, { wakeOnReviewSweep: wakePort as any })

      const summary = await sweeper.reconcile()
      expect(summary).toMatchObject({ swept: 5, workerLeasesSwept: 2, reviewLeasesSwept: 0, reviewWakesEmitted: 0 })
      expect(wakePort).not.toHaveBeenCalled()
      expect(pool.__conn.rollback).toHaveBeenCalledTimes(1)
      expect(pool.__conn.commit).not.toHaveBeenCalled()
      expect(pool.__conn.release).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls.at(-1)![1])).toContain('ER_LOCK_wait_timeout review')

      // Ciclo seguinte continua vivo após a falha.
      const recovered = await new ActiveExecutionSweeper(buildPool(buildRouter({ reviewRows: [] }))).reconcile()
      expect(recovered.reviewLeasesSwept).toBe(0)
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })

  it('falha na porta de wake faz rollback da transação inteira (DELETE não é reportado como varrido)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const options: MockOptions = { reviewRows: [reviewLease('rev-1', 11, 101, 'vllm')] }
      const queryMock = buildRouter(options)
      const pool = buildPool(queryMock, options)
      const sweeper = new ActiveExecutionSweeper(pool, {
        wakeOnReviewSweep: vi.fn(() => Promise.reject(new Error('outbox down'))) as any,
      })

      const summary = await sweeper.reconcile()
      expect(summary.reviewLeasesSwept).toBe(0)
      expect(summary.reviewWakesEmitted).toBe(0)
      expect(pool.__conn.rollback).toHaveBeenCalledTimes(1)
      expect(pool.__conn.commit).not.toHaveBeenCalled()
      expect(String(warnSpy.mock.calls.at(-1)![1])).toContain('outbox down')
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })

  it('log estruturado do ciclo inclui reviewLeasesSwept e contagem de woken', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const queryMock = buildRouter({ reviewRows: [reviewLease('rev-1', 11, 101, 'vllm'), reviewLease('rev-2', 12, 102, null)] })
      const sweeper = new ActiveExecutionSweeper(buildPool(queryMock), { wakeOnReviewSweep: vi.fn(async () => 1) as any })
      await sweeper.reconcile()
      const line = logSpy.mock.calls.map(c => String(c[0])).find(l => l.includes('active_execution_sweep'))
      expect(line).toBeDefined()
      expect(JSON.parse(line!)).toMatchObject({ reviewLeasesSwept: 2, reviewWakesEmitted: 1 })
    } finally {
      logSpy.mockRestore()
    }
  })

  it('strings SQL das fases existentes permanecem intactas; review usa constante separada', async () => {
    const queryMock = buildRouter({
      monitorDeleted: 1,
      workerDeleted: 1,
      reviewRows: [reviewLease('rev-1', 11, 101, null)],
    })
    const sweeper = new ActiveExecutionSweeper(buildPool(queryMock))
    await sweeper.reconcile()

    const deletes = deleteCalls(queryMock)
    const monitorDelete = deletes.find(s => s.includes("'monitor'"))!
    const workerDelete = deletes.find(s => s.includes("'analysis'"))!
    const reviewDelete = deletes.find(s => s.includes("'review'"))!
    expect(monitorDelete).toContain("phase IN ('monitor', 'postdeploy_monitor')")
    expect(monitorDelete).toContain('expires_at <= NOW()')
    expect(monitorDelete).not.toContain("'review'")
    expect(workerDelete).toContain("phase IN ('analysis', 'development')")
    expect(workerDelete).toContain('expires_at < DATE_SUB(NOW(), INTERVAL ? SECOND)')
    expect(workerDelete).not.toContain("'review'")
    expect(reviewDelete).toContain("phase IN ('review', 'plan_review')")
    expect(reviewDelete).not.toContain("'analysis'")
    expect(reviewDelete).not.toContain("'monitor'")
  })
})

// ---------------------------------------------------------------------------
// (f) Porta do sweeper no repositório DEV: wakeCapacityAfterReviewLeaseSweep
//     reutiliza a primitiva canônica (wakeCapacityWaiters) — dedup contra
//     comando pendente no outbox, raiz de correlação própria por wake
//     (incidente 1070) e limpeza canônica dos flags capacity_wait.
// ---------------------------------------------------------------------------

describe('MySqlDevelopmentExecutionRepository — porta de wake do sweeper (review)', () => {
  function buildWakeConnection(waiters: Array<{ tarefa_id: number; task_id: string }>) {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const connection = {
      release: vi.fn(),
      beginTransaction: vi.fn(async () => {}),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params })
        if (sql.includes('UPDATE task_runtime_facts')) return [{ affectedRows: 1 }]
        if (sql.includes('DELETE FROM motor_active_executions')) return [{ affectedRows: 1 }]
        if (sql.includes('FROM motor_execution_wait_queue q') && sql.includes('LIMIT 25')) return [waiters]
        if (sql.includes('INSERT INTO motor_outbox')) return [{ affectedRows: 1 }]
        if (sql.includes('UPDATE motor_execution_wait_queue')) return [{ affectedRows: 1 }]
        return [[]]
      }),
    }
    return { connection: connection as any, queries }
  }

  it('limpa flags capacity_wait por tarefa única, acorda cada waiter uma vez, com raiz própria e dedup por outbox', async () => {
    const { connection, queries } = buildWakeConnection([
      { tarefa_id: 21, task_id: 'ext-21' },
      { tarefa_id: 22, task_id: '22' },
    ])
    const repository = new MySqlDevelopmentExecutionRepository({} as any)

    const woken = await repository.wakeCapacityAfterReviewLeaseSweep(connection, [
      { taskId: 11 },
      { taskId: 11 },
      { taskId: 12 },
    ])

    expect(woken).toBe(2)

    // UPDATE canônico (shared/capacityWait.ts) exatamente uma vez por tarefa
    // varrida (ids duplicados deduplicados antes do UPDATE).
    const clears = queries.filter(q => q.sql.includes('UPDATE task_runtime_facts') && q.sql.includes('capacity_wait_phase = NULL'))
    expect(clears).toHaveLength(2)
    expect(clears.map(c => c.params[0])).toEqual([11, 12])

    // Wake deduplicado contra TASK_READY_FOR_PROGRAMMING pendente/em
    // processamento no outbox (cláusula opt-in da primitiva).
    const wakeSelect = queries.find(q => q.sql.includes('FROM motor_execution_wait_queue q') && q.sql.includes('LIMIT 25'))!
    expect(wakeSelect.sql).toContain('SELECT 1 FROM motor_outbox o')
    expect(wakeSelect.sql).toContain("o.type = 'TASK_READY_FOR_PROGRAMMING'")
    expect(wakeSelect.sql).toContain('motor_message_processing_state')

    // Uma mensagem por tarefa acordada; raiz de correlação própria (null →
    // messageId novo por wake — incidente 1070) e causation do sweep.
    const inserts = queries.filter(q => q.sql.includes('INSERT INTO motor_outbox'))
    expect(inserts).toHaveLength(2)
    for (const ins of inserts) {
      expect(ins.params[1]).toBe('TASK_READY_FOR_PROGRAMMING')
      expect(ins.params[6] ?? null).toBeNull()
      expect(String(ins.params[7])).toMatch(/^review-lease-sweep-\d+$/)
    }
    expect(String(inserts[0]!.params[0])).not.toBe(String(inserts[1]!.params[0]))

    // wake_count/last_woken_at por tarefa acordada.
    expect(queries.filter(q => q.sql.includes('UPDATE motor_execution_wait_queue'))).toHaveLength(2)
  })

  it('caminho de borda existente (releaseDevelopmentLeaseAndWake) mantém a SQL do wake sem a cláusula de dedup', async () => {
    const { connection, queries } = buildWakeConnection([{ tarefa_id: 31, task_id: 'ext-31' }])
    const pool = { getConnection: async () => connection } as any
    const repository = new MySqlDevelopmentExecutionRepository(pool)

    const result = await repository.releaseDevelopmentLeaseAndWake(77)
    expect(result).toEqual({ deleted: 1, woken: 1 })

    const wakeSelect = queries.find(q => q.sql.includes('FROM motor_execution_wait_queue q') && q.sql.includes('LIMIT 25'))!
    // Cláusula de dedup é opt-in: o caminho de borda do DEV não ganha o NOT
    // EXISTS contra motor_outbox/motor_message_processing_state.
    expect(wakeSelect.sql).not.toContain('SELECT 1 FROM motor_outbox o')
    expect(wakeSelect.sql).not.toContain('motor_message_processing_state')
    const insert = queries.find(q => q.sql.includes('INSERT INTO motor_outbox'))!
    expect(insert!.params[1]).toBe('TASK_READY_FOR_PROGRAMMING')
    expect(String(insert!.params[7])).toMatch(/^lease-release-77-/)
  })

  it('start.ts injeta a porta wakeOnReviewSweep apontando para o repositório do caminho DEV', async () => {
    const start = await readFile(new URL('../src/start.ts', import.meta.url), 'utf8')
    expect(start).toContain('wakeOnReviewSweep')
    expect(start).toContain('developmentRepository.wakeCapacityAfterReviewLeaseSweep')
  })
})
