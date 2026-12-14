// @vitest-environment node
// ---------------------------------------------------------------------------
// Modo urgente (Fase B) — ramificação do TaskCoordinator (plano sintético sem
// análise) e varredura de lock órfã no ActiveExecutionSweeper.
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import { MessageBus } from '../src/bus/MessageBus.js'
import {
  TaskCoordinator,
  type TaskCoordinatorRepository,
  type TaskSnapshot,
} from '../src/coordinator/index.js'
import { ActiveExecutionSweeper } from '../src/monitor/ActiveExecutionSweeper.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-1', title: 'Tarefa', description: 'Descrição', taskType: 'desenvolvimento', agentId: 'agent-1',
    projectSlug: 'projeto', repoPath: '/tmp/projeto', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0, ...overrides,
  }
}

function command(): QueueMessage {
  return createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-1', executionId: 'source-exec', payload: {} })
}

const planOutcome = {
  kind: 'plan' as const,
  subtasks: [{ seq: 1, titulo: 'Subtarefa', scope: 'Escopo', acceptanceCriteria: ['OK'], deliverables: ['Entrega'], requirementsCovered: ['REQ-1'], dependsOn: [] }],
  coverage: { requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement: 'REQ-1', coveredBy: [1] }] },
}

function setupCoordinator(snapshot: TaskSnapshot | null, repositoryOverrides: Partial<TaskCoordinatorRepository> = {}) {
  const bus = new MessageBus()
  const repository: TaskCoordinatorRepository = {
    getTask: vi.fn(async () => snapshot),
    claimAnalysis: vi.fn(async () => true),
    releaseAnalysisClaim: vi.fn(async () => {}),
    persistAnalysis: vi.fn(async () => {}),
    ...repositoryOverrides,
  }
  const runner = { start: vi.fn(async () => planOutcome) }
  const coordinator = new TaskCoordinator(repository, runner, bus, {})
  return { bus, repository, runner, coordinator }
}

describe('TaskCoordinator — lane urgente', () => {
  it('urgente pula a análise: cria plano sintético único e emite TASK_READY com motivo urgent_direct', async () => {
    const ensureUrgentPlan = vi.fn(async () => ({ subtaskCount: 1, created: true }))
    const { coordinator, repository, runner, bus } = setupCoordinator(task({ urgente: true }), { ensureUrgentPlan })
    const ready = vi.fn()
    bus.on('EVENT_TASK_READY_FOR_PROGRAMMING', ready)

    await coordinator.handle(command())

    expect(repository.claimAnalysis).not.toHaveBeenCalled()
    expect(runner.start).not.toHaveBeenCalled()
    expect(ensureUrgentPlan).toHaveBeenCalledWith('task-1')
    expect(ready).toHaveBeenCalled()
    const emitted = ready.mock.calls[0][0] as { payload: Record<string, unknown> }
    expect(emitted.payload).toMatchObject({ reason: 'urgent_direct', subtaskCount: 1, urgente: true })
  })

  it('reentrega urgente com plano existente cai no caminho idempotente plan_exists (sem duplicar subtarefa)', async () => {
    const ensureUrgentPlan = vi.fn(async () => ({ subtaskCount: 1, created: false }))
    const { coordinator, bus } = setupCoordinator(task({ urgente: true, subtaskCount: 1 }), { ensureUrgentPlan })
    const ready = vi.fn()
    bus.on('EVENT_TASK_READY_FOR_PROGRAMMING', ready)

    await coordinator.handle(command())

    expect(ensureUrgentPlan).not.toHaveBeenCalled()
    const emitted = ready.mock.calls[0][0] as { payload: Record<string, unknown> }
    expect(emitted.payload).toMatchObject({ reason: 'plan_exists' })
  })

  it('urgente com motor sem capacidade ensureUrgentPlan falha explicitamente (nunca cai na análise)', async () => {
    const { coordinator, runner } = setupCoordinator(task({ urgente: true }))
    await expect(coordinator.handle(command())).rejects.toThrow(/ensureUrgentPlan/)
    expect(runner.start).not.toHaveBeenCalled()
  })

  it('tarefa não urgente nunca toca a lane urgente', async () => {
    const ensureUrgentPlan = vi.fn(async () => ({ subtaskCount: 1, created: true }))
    const { coordinator, repository } = setupCoordinator(task({ urgente: false }), { ensureUrgentPlan })

    await coordinator.handle(command())

    expect(ensureUrgentPlan).not.toHaveBeenCalled()
    expect(repository.claimAnalysis).toHaveBeenCalled()
  })
})

describe('ActiveExecutionSweeper — lock urgente órfã', () => {
  interface UrgentRow {
    tarefa_id: number
    external_id: string | null
    locked_by: string
    locked_at: Date | null
  }
  function poolFake(options: { urgentRows?: UrgentRow[]; updateAffected?: number; failOn?: 'select' | 'update' | 'chat' } = {}) {
    const sqls: Array<{ sql: string; params?: unknown[] }> = []
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      sqls.push({ sql, params })
      if (options.failOn === 'select' && sql.includes('FROM motor_deploy_lock l')) throw new Error('select down')
      if (options.failOn === 'update' && sql.includes('UPDATE motor_deploy_lock')) throw new Error('update down')
      if (options.failOn === 'chat' && sql.includes('INSERT INTO tarefa_chats')) throw new Error('chat down')
      if (sql.includes('UPDATE motor_deploy_lock')) return [{ affectedRows: options.updateAffected ?? (options.urgentRows?.length ? 1 : 0) }]
      if (sql.includes('INSERT INTO tarefa_chats')) return [{ affectedRows: 1, insertId: 99 }]
      if (sql.includes('FROM motor_deploy_lock l')) return [options.urgentRows ?? []]
      if (sql.includes('DELETE FROM motor_active_executions')) return [{ affectedRows: 0 }]
      if (sql.includes('COUNT(*) AS remaining')) return [[{ remaining: 0 }]]
      return [[]]
    }) as any
    const conn = {
      query,
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
    }
    return { pool: { query, getConnection: vi.fn(async () => conn) } as any, sqls, conn }
  }

  it('emite a varredura da lock urgente com collation explícito, join tolerante a external_id/id, dupla checagem de órfã e janela de graça', async () => {
    const { pool, sqls } = poolFake()
    const sweeper = new ActiveExecutionSweeper(pool, {})
    await sweeper.reconcile()

    const urgentSweep = sqls.find(entry => entry.sql.includes('FROM motor_deploy_lock l'))
    expect(urgentSweep).toBeDefined()
    // Requisito 1 (task-p2-1283): COLLATE utf8mb4_unicode_ci explícito em toda
    // comparação com locked_by — sem isso o CAST herdava a colação da sessão
    // (utf8mb4_general_ci) e o statement inteiro morria em
    // ER_CANT_AGGREGATE_2COLLATIONS (lock nunca varrida; incidente 1281).
    expect(urgentSweep!.sql).toContain('t.external_id COLLATE utf8mb4_unicode_ci')
    expect(urgentSweep!.sql).toContain('SUBSTRING(l.locked_by, 9) COLLATE utf8mb4_unicode_ci')
    expect(urgentSweep!.sql).toContain('CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci')
    expect(urgentSweep!.sql).toContain("l.locked_by LIKE 'urgente-%' COLLATE utf8mb4_unicode_ci")
    expect(urgentSweep!.sql).toContain('SUBSTRING(l.locked_by, 9)')
    expect(urgentSweep!.sql).toContain("s.status = 'running'")
    // Requisito 2: órfã exige também ausência de execução ativa (não só
    // subtarefa running) — linha viva em motor_active_executions segura a lock.
    expect(urgentSweep!.sql).toContain('FROM motor_active_executions mae')
    expect(urgentSweep!.sql).toContain('mae.expires_at > NOW()')
    expect(urgentSweep!.params).toEqual([120])
  })

  it('lock urgente órfã simulada: libera em UM ciclo com guarda de dono e auditoria no chat da tarefa (nunca silencioso)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const lockedAt = new Date('2026-12-14T01:00:00Z')
      const { pool, sqls, conn } = poolFake({
        urgentRows: [{ tarefa_id: 1281, external_id: 'task-p16-1281', locked_by: 'urgente-task-p16-1281', locked_at: lockedAt }],
      })
      const sweeper = new ActiveExecutionSweeper(pool, {})

      const summary = await sweeper.reconcile()

      expect(summary.urgentLocksReleased).toBe(1)
      expect(summary.urgentLockAuditsWritten).toBe(1)

      // UPDATE guardado pelo dono lido no SELECT (fecha a janela de re-aquisição).
      const update = sqls.find(entry => entry.sql.includes('UPDATE motor_deploy_lock'))!
      expect(update.sql).toContain('locked_by = ? COLLATE utf8mb4_unicode_ci')
      expect(update.params).toEqual(['urgente-task-p16-1281'])

      // Auditoria: INSERT deduplicado por marcador na MESMA transação do release.
      const chat = sqls.find(entry => entry.sql.includes('INSERT INTO tarefa_chats'))!
      expect(chat).toBeDefined()
      expect(String(chat.params![0])).toBe('1281')
      expect(String(chat.params![1])).toContain('lock urgente órfã liberada')
      expect(String(chat.params![1])).toContain('task-p16-1281')
      expect(String(chat.params![1])).toContain('[motor-v3:urgent-lock-sweep:1281:2026-12-14T01:00:00.000Z]')
      // Release + auditoria na MESMA transação, selada por commit (o outro
      // begin/commit do par é o no-op do sweep de leases 'review').
      expect(conn.rollback).not.toHaveBeenCalled()
      expect(conn.commit).toHaveBeenCalledTimes(conn.beginTransaction.mock.calls.length)

      const line = logSpy.mock.calls.map(c => String(c[0])).find(l => l.includes('urgent_deploy_lock_swept'))
      expect(line).toBeDefined()
      expect(JSON.parse(line!)).toMatchObject({ event: 'urgent_deploy_lock_swept', released: 1, auditsWritten: 1 })
    } finally {
      logSpy.mockRestore()
    }
  })

  it('lock com execução viva/subtarefa running: SELECT não devolve candidato → UPDATE e chat intocados', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      // O NOT EXISTS (subtarefa running / execução ativa) filtra no próprio
      // SQL: o mock devolve zero linhas e o sweeper não deve tocar na lock.
      const { pool, sqls, conn } = poolFake({ urgentRows: [] })
      const sweeper = new ActiveExecutionSweeper(pool, {})

      const summary = await sweeper.reconcile()

      expect(summary.urgentLocksReleased).toBe(0)
      expect(summary.urgentLockAuditsWritten).toBe(0)
      expect(sqls.some(entry => entry.sql.includes('UPDATE motor_deploy_lock'))).toBe(false)
      expect(sqls.some(entry => entry.sql.includes('INSERT INTO tarefa_chats'))).toBe(false)
      // Transação aberta e commitada como no-op (sem rollback, sem UPDATE).
      expect(conn.rollback).not.toHaveBeenCalled()
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })

  it('falha na auditoria de chat faz ROLLBACK do release (lock nunca liberada em silêncio)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const { pool, sqls, conn } = poolFake({
        urgentRows: [{ tarefa_id: 1281, external_id: 'task-p16-1281', locked_by: 'urgente-task-p16-1281', locked_at: new Date() }],
        failOn: 'chat',
      })
      const sweeper = new ActiveExecutionSweeper(pool, {})

      const summary = await sweeper.reconcile()

      expect(summary.urgentLocksReleased).toBe(0)
      expect(summary.urgentLockAuditsWritten).toBe(0)
      // UPDATE chegou a ser tentado (candidato lido) e o rollback desfaz o
      // release junto com o chat — lock liberada sem auditoria não sai da
      // transação. (O único commit é o no-op do sweep de leases 'review'.)
      expect(sqls.some(entry => entry.sql.includes('UPDATE motor_deploy_lock'))).toBe(true)
      expect(conn.rollback).toHaveBeenCalledTimes(1)
      expect(conn.commit).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls.at(-1)![1])).toContain('chat down')
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })

  it('urgentLockGraceMs=0 desliga a varredura (escape hatch operacional)', async () => {
    const { pool, sqls } = poolFake()
    const sweeper = new ActiveExecutionSweeper(pool, { urgentLockGraceMs: 0 })
    await sweeper.reconcile()

    expect(sqls.some(entry => entry.sql.includes('motor_deploy_lock'))).toBe(false)
  })
})
