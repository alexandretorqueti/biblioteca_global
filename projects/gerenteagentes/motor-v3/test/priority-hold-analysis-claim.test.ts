// @vitest-environment node
// Hold de prioridade no claim de análise (task-p2-1224, subtarefa 2): tarefa COM
// funcionalidade não toma a vaga de espera SEM funcionalidade. O claim retorna
// 'capacity_waiting' (requeue com backoff via requeueForDeployRetry, sem consumir
// attempt — cobertura do roteamento em test/task-coordinator.test.ts) e registra
// recordCapacityWait com reasonCode 'priority_hold'. Waiter vivo de análise :=
// t2 sem funcionalidade, f2.capacity_wait_phase='analysis', reason_code NOT NULL,
// não terminal, não pausada, sem bloqueio ativo, sem análise em curso e com
// f2.updated_at dentro de 40min (teto de backoff de 30min + folga; waiters
// obsoletos deixam de segurar a vaga — sem starvation permanente).
import { describe, expect, it, vi } from 'vitest'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/index.js'

interface FakeWaiter {
  id: number
  funcionalidade_id?: number | null
  phase?: 'analysis' | 'development' | null
  reasonCode?: string | null
  terminal?: boolean
  paused?: boolean
  blocked?: boolean
  activeAnalysis?: boolean
  minutesSinceUpdate?: number
}

function lockedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 42, external_id: 'task-1', projeto_id: 7, funcionalidade_id: 9,
    paused_at: null, auto_start: 1, setup_status: 'verified',
    analysis_started_at: null, analysis_execution_id: null,
    terminal_status: null, subtask_count: 0, blocked_count: 0,
    ...overrides,
  }
}

/**
 * Simula o predicado SQL do waiter na mock: só waiters que passam por TODAS as
 * condições da query (sem funcionalidade, flags de espera de análise vivas, não
 * terminal/pausada/bloqueada/em análise, janela de 40min, excluída a própria
 * tarefa) são contados como vivos.
 */
function liveWaiters(waiters: FakeWaiter[], currentId: number): number {
  return waiters.filter(w =>
    w.id !== currentId
    && (w.funcionalidade_id ?? null) === null
    && w.phase === 'analysis'
    && (w.reasonCode ?? null) !== null
    && !w.terminal
    && !w.paused
    && !w.blocked
    && !w.activeAnalysis
    && (w.minutesSinceUpdate ?? 0) <= 40,
  ).length
}

function connectionMock(row: Record<string, unknown>, opts: {
  waiters?: FakeWaiter[]
  globalAnalysisCount?: number
} = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const connection = {
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
    release: vi.fn(),
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const sqlText = String(sql)
      calls.push({ sql: sqlText, params })
      // Consulta do gate de prioridade (task-p2-1224): precisa ser roteada
      // ANTES do ramo genérico de contagem (ambas usam COUNT(*) AS total).
      if (sqlText.includes('FROM tarefas t2')) {
        return [[{ total: liveWaiters(opts.waiters ?? [], Number(row.id)) }], []]
      }
      if (sqlText.includes('FOR UPDATE') && sqlText.includes('FROM tarefas t')) return [[row], []]
      if (sqlText.includes('FROM motor_configuracoes')) {
        return [[
          { chave: 'motor.max_workers', limite: 5 },
          { chave: 'motor.max_workers_per_project', limite: 5 },
        ], []]
      }
      if (sqlText.includes('active_task.projeto_id')) return [[{ total: 0 }], []]
      if (sqlText.includes('COUNT(*) AS total')) {
        return [[{ total: opts.globalAnalysisCount ?? 0 }], []]
      }
      if (sqlText.includes('project_model_selection')) return [[{ model: null, provider: null }], []]
      if (sqlText.includes('UPDATE task_runtime_facts') && sqlText.includes('analysis_execution_id = ?')) {
        return [{ affectedRows: 1 }, []]
      }
      return [[], []]
    }),
  }
  return { connection, calls }
}

function repositoryWith(connection: unknown) {
  const pool = { getConnection: vi.fn(async () => connection), query: vi.fn(async () => [[], []]) }
  return new MySqlTaskCoordinatorRepository(pool as any)
}

function capacityWaitUpdate(calls: Array<{ sql: string; params: unknown[] }>) {
  return calls.find(call =>
    call.sql.includes('UPDATE task_runtime_facts') && call.sql.includes('capacity_wait_reason_code=?'))
}

const liveWaiter: FakeWaiter = { id: 50, phase: 'analysis', reasonCode: 'global_limit', minutesSinceUpdate: 5 }

describe('gate de prioridade do claim de análise (tarefa com funcionalidade vs. espera sem funcionalidade)', () => {
  it('adianta waiters sem funcionalidade: claim é adiado com priority_hold mesmo com vaga livre', async () => {
    const { connection, calls } = connectionMock(lockedRow(), { waiters: [liveWaiter] })
    const repository = repositoryWith(connection)

    await expect(repository.claimAnalysis('task-1', 'exec-1')).resolves.toBe('capacity_waiting')

    // Espera registrada com o novo reasonCode (limitScope global, limite 0, provider null).
    const wait = capacityWaitUpdate(calls)
    expect(wait).toBeDefined()
    expect(wait?.params).toEqual([
      'priority_hold', 'priority_hold',
      'analysis', 'priority_hold', 'global', 0, null,
      null, null, null,
      42,
    ])
    // Transação commitada (fato durável), sem rollback, sem claim, sem bloqueio.
    expect(connection.commit).toHaveBeenCalledOnce()
    expect(connection.rollback).not.toHaveBeenCalled()
    expect(calls.some(call => call.sql.includes('SET analysis_started_at = NOW()'))).toBe(false)
    expect(calls.some(call => call.sql.includes('INSERT INTO bloqueios'))).toBe(false)
    // O adiamento não publica nada no outbox/filas (apenas flags de espera).
    expect(calls.some(call => call.sql.includes('INSERT INTO motor_outbox'))).toBe(false)
  })

  it('waiter vivo define a espera com janela de 40min e predicados completos na query', async () => {
    const { connection, calls } = connectionMock(lockedRow(), { waiters: [liveWaiter] })
    await repositoryWith(connection).claimAnalysis('task-1', 'exec-1')

    const waiterQuery = calls.find(call => call.sql.includes('FROM tarefas t2'))
    expect(waiterQuery).toBeDefined()
    expect(waiterQuery?.sql).toContain("f2.capacity_wait_phase = 'analysis'")
    expect(waiterQuery?.sql).toContain('f2.capacity_wait_reason_code IS NOT NULL')
    expect(waiterQuery?.sql).toContain('f2.terminal_status IS NULL')
    expect(waiterQuery?.sql).toContain('t2.paused_at IS NULL')
    expect(waiterQuery?.sql).toContain('t2.funcionalidade_id IS NULL')
    expect(waiterQuery?.sql).toContain('DATE_SUB(NOW(), INTERVAL 40 MINUTE)')
    expect(waiterQuery?.sql).toContain('b.resolved_at IS NULL')
    // Exclui a própria tarefa corrente.
    expect(waiterQuery?.params).toEqual([42])
  })

  it('sem waiters: tarefa com funcionalidade claima normalmente (comportamento atual preservado)', async () => {
    const { connection, calls } = connectionMock(lockedRow(), { waiters: [] })
    await expect(repositoryWith(connection).claimAnalysis('task-1', 'exec-1')).resolves.toEqual({ provider: null, reservedModel: null })
    expect(capacityWaitUpdate(calls)).toBeUndefined()
  })

  it('waiter fora da janela de 40min é obsoleto e não segura a vaga', async () => {
    const { connection } = connectionMock(lockedRow(), {
      waiters: [{ ...liveWaiter, minutesSinceUpdate: 41 }],
    })
    await expect(repositoryWith(connection).claimAnalysis('task-1', 'exec-1')).resolves.toEqual({ provider: null, reservedModel: null })
  })

  it('waiter pausado, bloqueado, terminal, em análise ativa, com funcionalidade ou em espera dev não seguram a vaga', async () => {
    const variants: Array<[string, FakeWaiter]> = [
      ['pausado', { ...liveWaiter, paused: true }],
      ['bloqueado', { ...liveWaiter, blocked: true }],
      ['terminal', { ...liveWaiter, terminal: true }],
      ['em análise ativa', { ...liveWaiter, activeAnalysis: true }],
      ['com funcionalidade', { ...liveWaiter, funcionalidade_id: 3 }],
      ['espera de desenvolvimento', { ...liveWaiter, phase: 'development' }],
      ['própria tarefa corrente', { ...liveWaiter, id: 42 }],
    ]
    for (const [label, waiter] of variants) {
      const { connection } = connectionMock(lockedRow(), { waiters: [waiter] })
      await expect(repositoryWith(connection).claimAnalysis('task-1', 'exec-1'), `waiter ${label}`).resolves.toEqual({ provider: null, reservedModel: null })
    }
  })

  it('tarefa SEM funcionalidade é imune ao hold: nem consulta waiters', async () => {
    const { connection, calls } = connectionMock(lockedRow({ funcionalidade_id: null }), {
      waiters: [liveWaiter],
    })
    await expect(repositoryWith(connection).claimAnalysis('task-1', 'exec-1')).resolves.toEqual({ provider: null, reservedModel: null })
    expect(calls.some(call => call.sql.includes('FROM tarefas t2'))).toBe(false)
    expect(calls.some(call => call.sql.includes('SET analysis_started_at = NOW()'))).toBe(true)
  })

  it('hold libera quando o flag do waiter é limpo (reason_code NULL = não está mais esperando)', async () => {
    const { connection } = connectionMock(lockedRow(), {
      waiters: [{ ...liveWaiter, reasonCode: null }],
    })
    await expect(repositoryWith(connection).claimAnalysis('task-1', 'exec-1')).resolves.toEqual({ provider: null, reservedModel: null })
  })

  it('gate roda por último: limite global real tem precedência e é registrado como global_limit', async () => {
    const { connection, calls } = connectionMock(lockedRow(), {
      waiters: [liveWaiter],
      globalAnalysisCount: 5,
    })
    await expect(repositoryWith(connection).claimAnalysis('task-1', 'exec-1')).resolves.toBe('capacity_waiting')
    expect(capacityWaitUpdate(calls)?.params.slice(0, 7)).toEqual([
      'global_limit', 'global_limit', 'analysis', 'global_limit', 'global', 5, null,
    ])
    // A consulta de waiters nem chega a rodar (capacidade já negada antes).
    expect(calls.some(call => call.sql.includes('FROM tarefas t2'))).toBe(false)
  })
})
