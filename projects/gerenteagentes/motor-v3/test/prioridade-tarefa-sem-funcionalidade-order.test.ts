// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import { OrphanCapacityQueueReconciler } from '../src/execution/OrphanCapacityQueueReconciler.js'
import { TaskExecutionReconciler } from '../src/execution/TaskExecutionReconciler.js'
import { OrphanWorkWakeReconciler } from '../src/execution/OrphanWorkWakeReconciler.js'

/**
 * Regressão da tarefa "Tarefas sem funcionalidades têm preferência" (2026-12-07):
 *
 * Quando o motor escolhe QUAL tarefa avança entre várias candidatas, tarefas sem
 * funcionalidade (`tarefas.funcionalidade_id IS NULL`) devem vir ANTES das tarefas
 * com funcionalidade, preservando a ordem FIFO anterior dentro de cada classe.
 *
 * Asserta a presença e a POSIÇÃO (primeiro critério) do termo
 * `(t.funcionalidade_id IS NULL) DESC` nos cinco ORDER BY do roteamento:
 *  (a) DevelopmentExecutionRepository.wakeCapacityWaiters
 *      (desde task-p2-1278/2155 o wake abre com `t.urgente DESC` — a urgência
 *       prioriza antes de todas as demais chaves; o termo sem-funcionalidade
 *       permanece como segundo critério, preservando o FIFO desta classe)
 *  (b) OrphanCapacityQueueReconciler.resumeDevModelCooldownWaits
 *  (c) OrphanCapacityQueueReconciler.resumeCapacityLimitWaits
 *  (d) TaskExecutionReconciler.reconcileAll
 *  (e) OrphanWorkWakeReconciler.findCandidates (listagem de ociosos)
 *
 * Padrão de harness de pool falso seguido de capacity-wake-level-triggered-1204.test.ts.
 */

const PRIORITY = '(t.funcionalidade_id IS NULL) DESC'

/** Último `ORDER BY` da query (todas têm um único ORDER BY no nível externo). */
function orderByClause(sql: string): string {
  const norm = sql.replace(/\s+/g, ' ').trim()
  const idx = norm.lastIndexOf('ORDER BY ')
  expect(idx, 'query deveria conter ORDER BY').toBeGreaterThan(-1)
  return norm.slice(idx + 'ORDER BY '.length)
}

/** A prioridade abre o ORDER BY e o critério FIFO anterior vem logo depois como desempate. */
function expectPriorityFirst(sql: string, fifoTail: string): void {
  const clause = orderByClause(sql)
  expect(clause.startsWith(`${PRIORITY}, ${fifoTail}`)).toBe(true)
}

function buildRecorder() {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  const recorder = async (sql: string, params?: unknown[]) => {
    queries.push({ sql, params: params ?? [] })
    return [[]]
  }
  return { queries, recorder }
}

describe('prioridade de tarefas sem funcionalidade nos ORDER BY de seleção', () => {
  it('(a) wakeCapacityWaiters prioriza urgente, depois sem-funcionalidade, e preserva requested_at/id + LIMIT 25 FOR UPDATE', async () => {
    const { queries, recorder } = buildRecorder()
    const connection = {
      query: vi.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
        const s = sql.replace(/\s+/g, ' ').trim()
        await recorder(sql, params)
        if (s.startsWith('DELETE FROM motor_active_executions')) return [{ affectedRows: 1 }]
        return [[]]
      }),
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
    }
    const pool = { getConnection: vi.fn().mockResolvedValue(connection) } as any
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    await repo.releaseDevelopmentLeaseAndWake(1765)

    const wake = queries.find(
      q => q.sql.includes('FROM motor_execution_wait_queue q') && q.sql.includes('LIMIT 25'),
    )
    expect(wake, 'SELECT do wakeCapacityWaiters deve ser emitido').toBeDefined()
    // task-p2-1278/2155 — item 1: a urgência abre o ORDER BY do wake; os
    // critérios legados permanecem na mesma ordem relativa logo depois.
    const wakeOrder = orderByClause(wake!.sql)
    expect(wakeOrder.startsWith('t.urgente DESC, ')).toBe(true)
    expect(wakeOrder.slice('t.urgente DESC, '.length).startsWith(`${PRIORITY}, q.requested_at ASC, q.id ASC`)).toBe(true)
    // demais cláusulas intactas
    expect(wake!.sql).toContain('LIMIT 25 FOR UPDATE')
    expect(wake!.sql).toContain("INNER JOIN tarefas t ON t.id = q.tarefa_id")
    expect(wake!.sql).toContain("q.status = 'waiting'")
    expect(wake!.sql).toContain('t.paused_at IS NULL')
  })

  it('(b)(c) resumeDevModelCooldownWaits e resumeCapacityLimitWaits priorizam sem-funcionalidade', async () => {
    const { queries, recorder } = buildRecorder()
    const pool = {
      query: vi.fn().mockImplementation(recorder),
      getConnection: vi.fn().mockResolvedValue({
        query: recorder,
        beginTransaction: vi.fn().mockResolvedValue(undefined),
        commit: vi.fn().mockResolvedValue(undefined),
        rollback: vi.fn().mockResolvedValue(undefined),
        release: vi.fn(),
      }),
    } as any
    const reconciler = new OrphanCapacityQueueReconciler(pool, { cooldownAlertMs: 30 * 60_000 })

    await reconciler.reconcile()

    // (b) cooldown — sem LIMIT originalmente; apenas o ORDER BY ganhou prefixo
    const cooldown = queries.find(
      q => q.sql.includes("capacity_wait_reason_code = 'model_cooldown'") && q.sql.trim().startsWith('SELECT'),
    )
    expect(cooldown, 'SELECT de cooldown deve ser emitido').toBeDefined()
    expectPriorityFirst(cooldown!.sql, 'q.requested_at ASC, q.id ASC')
    expect(cooldown!.sql).toContain('INNER JOIN tarefas t ON t.id = q.tarefa_id')

    // (c) limites — LIMIT 100 preservado
    const limit = queries.find(
      q => q.sql.includes("IN ('provider_limit', 'global_limit', 'project_limit')") && q.sql.trim().startsWith('SELECT'),
    )
    expect(limit, 'SELECT de esperas por limite deve ser emitido').toBeDefined()
    expectPriorityFirst(limit!.sql, 'q.requested_at ASC, q.id ASC')
    expect(limit!.sql).toContain('LIMIT 100')
    expect(limit!.sql).toContain('q.status = \'waiting\'')
  })

  it('(d) reconcileAll prioriza sem-funcionalidade mantendo t.id ASC como desempate', async () => {
    const { queries, recorder } = buildRecorder()
    const pool = {
      query: vi.fn().mockImplementation(recorder),
      getConnection: vi.fn().mockResolvedValue({
        query: recorder,
        beginTransaction: vi.fn().mockResolvedValue(undefined),
        commit: vi.fn().mockResolvedValue(undefined),
        rollback: vi.fn().mockResolvedValue(undefined),
        release: vi.fn(),
      }),
    } as any
    const reconciler = new TaskExecutionReconciler(pool)

    await reconciler.reconcileAll()

    const scan = queries.find(
      q => q.sql.includes('FROM tarefas t') && q.sql.includes('t.paused_at IS NULL') && q.sql.trim().startsWith('SELECT'),
    )
    expect(scan, 'SELECT de candidatos do reconcileAll deve ser emitido').toBeDefined()
    expectPriorityFirst(scan!.sql, 't.id ASC')
    expect(scan!.sql).toContain('t.paused_at IS NULL')
  })

  it('(e) listagem de ociosos do OrphanWorkWakeReconciler prioriza sem-funcionalidade antes do last_activity_at', async () => {
    const { queries, recorder } = buildRecorder()
    const pool = {
      query: vi.fn().mockImplementation(recorder),
      getConnection: vi.fn().mockResolvedValue({
        query: recorder,
        beginTransaction: vi.fn().mockResolvedValue(undefined),
        commit: vi.fn().mockResolvedValue(undefined),
        rollback: vi.fn().mockResolvedValue(undefined),
        release: vi.fn(),
      }),
    } as any
    const reconciler = new OrphanWorkWakeReconciler(pool, { cycleLimit: 50 })

    await reconciler.reconcile()

    const idle = queries.find(
      q => q.sql.includes('AS last_activity_at') && q.sql.includes('ORDER BY'),
    )
    expect(idle, 'SELECT de ociosos do OrphanWorkWakeReconciler deve ser emitido').toBeDefined()
    expectPriorityFirst(idle!.sql, 'last_activity_at ASC')
    expect(idle!.sql).toContain('LIMIT 50')
    expect(idle!.sql).toContain('FROM tarefas t')
  })
})
