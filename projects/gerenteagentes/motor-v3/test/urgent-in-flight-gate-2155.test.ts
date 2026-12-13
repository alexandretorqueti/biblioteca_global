// @vitest-environment node
/**
 * Regressão do gate "urgente em voo" (task-p2-1278 / subtarefa 2155 — itens 1, 2, 3 e 5).
 *
 * Comportamento provado aqui (nível unitário, com o teste MySQL irmão
 * `urgent-in-flight-gate-2155-mysql.test.ts` provando o predicado EXISTS e a
 * ordem real do ORDER BY contra o schema real):
 *  (a) `wakeCapacityWaiters` abre o ORDER BY com `t.urgente DESC` antes dos
 *      critérios legados — urgente acorda primeiro; dedupe/correlação intactos.
 *  (b) `reserveNextSubtask`: claim NORMAL retido com urgente não-terminal do
 *      mesmo projeto → `{ kind: 'capacity_waiting', reason: 'urgent_in_flight' }`,
 *      wait queue gravado na MESMA transação, nenhum `pending → running`.
 *  (c) isenção por dono: a própria urgente NUNCA consulta o gate (a query
 *      `AS in_flight` nem é emitida) e o claim segue.
 *  (d) sem urgente em voo (ex.: `terminal_status='completed'`) o gate libera e
 *      o fluxo normal retoma — item 5.
 *  (e) `reserveNextSubtaskInTransaction` (avanço sequencial — 3ª porta da
 *      lição 1957): mesma retenção, devolvendo `'held'` sem emissão de claim.
 *  (f) `parkSubtaskForUrgentInFlight` (SubtaskExecutionConsumer): running →
 *      pending + wait queue (libera a capacidade do projeto que a urgente
 *      precisa — requeue puro deixaria zumbi segurando vaga), com isenção de
 *      dono e respeito a sessão DEV viva (item 3: a execução atual termina).
 *
 * Harness de pool falso segue o padrão de `subtask-iniciada-em-on-reserve.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import { OrphanCapacityQueueReconciler } from '../src/execution/OrphanCapacityQueueReconciler.js'
import type { SubtaskExecutionContext } from '../src/execution/DevelopmentExecutionRepository.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const source: QueueMessage = {
  messageId: 'ready-urgent-1', type: 'TASK_READY_FOR_PROGRAMMING', taskId: 'task-p1-normal',
  executionId: 'exec-urgent-1', payload: {}, timestamp: new Date().toISOString(), attempt: 1,
}

interface HarnessOptions {
  /** tarefas.urgente da tarefa que tenta claimar. */
  taskUrgente?: number
  /** Resultado do EXISTS de `hasUrgentInFlight` (1 = urgente do projeto em voo). */
  urgentInFlight?: number
}

function makeClaimHarness(opts: HarnessOptions = {}) {
  const taskRow = [[{
    id: 100, external_id: 'task-p1-normal', projeto_id: 7, tipo: 'desenvolvimento',
    urgente: opts.taskUrgente ?? 0,
  }]]
  const subtaskRows = [{ id: 501, seq: 1, titulo: 'Subtask 1', scope: 'scope' }]
  const limitRows = [
    { chave: 'motor.max_workers', limite: 4 },
    { chave: 'motor.max_workers_per_project', limite: 2 },
  ]
  const queries: Array<{ sql: string; params: unknown[] }> = []
  const queryFn = vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
    const normalizedSql = sql.replace(/\s+/g, ' ').trim()
    queries.push({ sql: normalizedSql, params: params ?? [] })
    if (normalizedSql.includes('AS in_flight')) return [[{ in_flight: opts.urgentInFlight ?? 0 }]]
    if (normalizedSql.includes('FROM tarefas t') && normalizedSql.includes('FOR UPDATE') && !normalizedSql.includes('subtarefas')) {
      return taskRow
    }
    if (normalizedSql.includes('COUNT(*) AS total') && normalizedSql.includes('SUM(status IN')) {
      return [[{ total: 0, finais: 0 }]]
    }    if (normalizedSql.includes('terminal_status') && normalizedSql.includes('task_runtime_facts') && normalizedSql.includes('FOR UPDATE')) {
      return [[]]
    }
    if (normalizedSql.includes('AS has_integrated_code')) return [[{ has_integrated_code: 0 }]]
    if (normalizedSql.includes('motor_configuracoes') && normalizedSql.includes('FOR UPDATE')) return [limitRows]
    if (normalizedSql.includes('COUNT(*) AS total') && normalizedSql.includes("'running', 'delivered', 'verifying'") && !normalizedSql.includes('projeto_id =')) {
      return [[{ total: 0 }]]
    }
    if (normalizedSql.includes('COUNT(*) AS total') && normalizedSql.includes('projeto_id =')) return [[{ total: 0 }]]
    if (normalizedSql.includes('FROM subtarefas s') && normalizedSql.includes("s.status = 'pending'")) return [subtaskRows]
    if (normalizedSql.includes('UPDATE subtarefas') && normalizedSql.includes("status = 'running'")) return [{ affectedRows: 1 }]
    if (normalizedSql.includes('DELETE FROM motor_execution_wait_queue')) return [{ affectedRows: 0 }]
    if (normalizedSql.includes('INSERT INTO motor_outbox')) return [{ affectedRows: 1 }]
    if (normalizedSql.includes('AS in_cooldown')) return [[]]
    return [{}]
  })
  const connection = {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
    query: queryFn,
  }
  const pool = {
    query: queryFn,
    getConnection: vi.fn().mockResolvedValue(connection),
  } as never
  return { pool, queries, connection }
}

/**
 * Espera de capacidade gravada na transação: linha no wait queue + motivo
 * marcado em `task_runtime_facts.capacity_wait_reason_code` (params do UPDATE).
 */
function capacityWaitRecorded(queries: Array<{ sql: string; params: unknown[] }>, reason: string) {
  const queued = queries.some(q => q.sql.includes('INSERT INTO motor_execution_wait_queue'))
  const marked = queries.some(q => q.sql.includes('capacity_wait_reason_code') && q.params.includes(reason))
  return queued && marked
}

const hasRunningFlip = (queries: Array<{ sql: string; params: unknown[] }>) =>
  queries.some(q => q.sql.includes('UPDATE subtarefas') && q.sql.includes("status = 'running'") && q.sql.includes("WHERE id = ? AND status = 'pending'"))

describe('gate "urgente em voo" no claim canônico (reserveNextSubtask)', () => {
  it('(b) claim NORMAL retido com urgente não-terminal: capacity_waiting + wait queue, sem flip running', async () => {
    const { pool, queries, connection } = makeClaimHarness({ taskUrgente: 0, urgentInFlight: 1 })
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    const result = await repo.reserveNextSubtask('task-p1-normal', source)

    expect(result).toEqual({ kind: 'capacity_waiting', reason: 'urgent_in_flight' })
    // Espera persistida na MESMA transação com o motivo canônico.
    expect(capacityWaitRecorded(queries, 'urgent_in_flight'), 'wait queue com urgent_in_flight').toBe(true)
    // Nenhum claim: a subtarefa jamais vai a running enquanto a urgente vive.
    expect(hasRunningFlip(queries)).toBe(false)
    // O gate ANTECEDE os limites de capacidade — nenhuma query de configuração
    // de limites é emitida (retenção não é disputa de cota).
    expect(queries.some(q => q.sql.includes('motor_configuracoes') && q.sql.includes('FOR UPDATE'))).toBe(false)
    expect(connection.commit).toHaveBeenCalledTimes(1)
    expect(connection.rollback).not.toHaveBeenCalled()
  })

  it('(c) isenção por dono: a própria urgente nem consulta o gate e claima normalmente', async () => {
    const { pool, queries } = makeClaimHarness({ taskUrgente: 1, urgentInFlight: 1 })
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    const result = await repo.reserveNextSubtask('task-urgente-1', source)

    expect(result).not.toBeNull()
    expect(result).not.toEqual(expect.objectContaining({ reason: 'urgent_in_flight' }))
    // Porta fechada: nenhuma emissão do EXISTS de urgência para o dono.
    expect(queries.some(q => q.sql.includes('AS in_flight'))).toBe(false)
    expect(hasRunningFlip(queries)).toBe(true)
  })

  it('(d) sem urgente em voo (terminal_status gravado) o gate libera e o fluxo normal retoma', async () => {
    const { pool, queries } = makeClaimHarness({ taskUrgente: 0, urgentInFlight: 0 })
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    const result = await repo.reserveNextSubtask('task-p1-normal', source)

    expect(result).not.toBeNull()
    expect(result).not.toEqual(expect.objectContaining({ reason: 'urgent_in_flight' }))
    // O gate FOI avaliado (query emitida) e respondeu "não há urgente" — não é isenção, é liberação.
    expect(queries.some(q => q.sql.includes('AS in_flight'))).toBe(true)
    expect(capacityWaitRecorded(queries, 'urgent_in_flight')).toBe(false)
    expect(hasRunningFlip(queries)).toBe(true)
  })
})

describe('gate "urgente em voo" no avanço sequencial (reserveNextSubtaskInTransaction)', () => {
  function makeSequentialHarness(opts: HarnessOptions) {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const connection = {
      query: vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
        const normalized = sql.replace(/\s+/g, ' ').trim()
        queries.push({ sql: normalized, params: params ?? [] })
        if (normalized.includes('AS in_flight')) return [[{ in_flight: opts.urgentInFlight ?? 0 }]]
        if (normalized.includes('SELECT id, external_id, projeto_id, urgente FROM tarefas WHERE id = ?')) {
          return [[{ id: 100, external_id: 'task-p1-normal', projeto_id: 7, urgente: opts.taskUrgente ?? 0 }]]
        }
        if (normalized.includes('FROM subtarefas s') && normalized.includes("s.status = 'pending'")) {
          return [[{ id: 502, seq: 2, titulo: 'Subtask 2', scope: 'scope' }]]
        }
        if (normalized.includes('UPDATE subtarefas') && normalized.includes("status = 'running'")) return [{ affectedRows: 1 }]
        if (normalized.includes('INSERT INTO motor_outbox')) return [{ affectedRows: 1 }]
        if (normalized.includes('AS in_cooldown')) return [[]]
        return [{}]
      }),
    }
    return { connection, queries }
  }

  it('veredito de uma subtarefa verified NÃO claima a sucessora NORMAL com urgente em voo (held + wait)', async () => {
    const { connection, queries } = makeSequentialHarness({ taskUrgente: 0, urgentInFlight: 1 })
    const repo = new MySqlDevelopmentExecutionRepository({} as never)

    const result = await (repo as unknown as {
      reserveNextSubtaskInTransaction: (c: unknown, id: number, t: string, s: QueueMessage) => Promise<unknown>
    }).reserveNextSubtaskInTransaction(connection, 100, 'task-p1-normal', source)

    expect(result).toBe('held')
    expect(capacityWaitRecorded(queries, 'urgent_in_flight')).toBe(true)
    // Sem claim: nada de UPDATE pending→running nem SUBTASK_EXECUTION_REQUESTED.
    expect(queries.some(q => q.sql.includes('UPDATE subtarefas') && q.sql.includes("status = 'running'"))).toBe(false)
    expect(queries.some(q => q.sql.includes('INSERT INTO motor_outbox'))).toBe(false)
  })

  it('avanço sequencial da própria urgente é isento (gate não consultado)', async () => {
    const { connection, queries } = makeSequentialHarness({ taskUrgente: 1, urgentInFlight: 1 })
    const repo = new MySqlDevelopmentExecutionRepository({} as never)

    const result = await (repo as unknown as {
      reserveNextSubtaskInTransaction: (c: unknown, id: number, t: string, s: QueueMessage) => Promise<unknown>
    }).reserveNextSubtaskInTransaction(connection, 100, 'task-urgente-1', source)

    expect(result).not.toBe('held')
    expect(queries.some(q => q.sql.includes('AS in_flight'))).toBe(false)
  })
})

describe('park do SubtaskExecutionConsumer (item 3: subtarefa em andamento termina, nova vai para a fila)', () => {
  interface ParkOptions extends HarnessOptions {
    activeSessions?: number
    flipAffected?: number
  }

  function makeParkHarness(opts: ParkOptions) {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const connection = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
        const normalized = sql.replace(/\s+/g, ' ').trim()
        queries.push({ sql: normalized, params: params ?? [] })
        if (normalized.includes('AS in_flight')) return [[{ in_flight: opts.urgentInFlight ?? 0 }]]
        if (normalized.includes('FROM tarefas t') && normalized.includes('FOR UPDATE')) {
          return [[{ id: 200, external_id: 'task-p1-normal', projeto_id: 7, tipo: 'desenvolvimento', urgente: opts.taskUrgente ?? 0 }]]
        }
        if (normalized.includes('FROM motor_agent_sessions')) return [[{ total: opts.activeSessions ?? 0 }]]
        if (normalized.includes('SUM(status IN')) return [[{ total: 1, finais: 0 }]]
        if (normalized.includes("UPDATE subtarefas") && normalized.includes("status = 'pending'")) {
          return [{ affectedRows: opts.flipAffected ?? 1 }]
        }
        if (normalized.includes('INSERT INTO motor_execution_wait_queue')) return [{ affectedRows: 1 }]
        if (normalized.includes('INSERT INTO motor_outbox')) return [{ affectedRows: 1 }]
        return [{}]
      }),
    }
    const pool = { getConnection: vi.fn().mockResolvedValue(connection) } as never
    return { pool, connection, queries }
  }

  const context = {
    taskId: 'task-p1-normal', databaseTaskId: 200, projectId: 7, subtaskId: 900, seq: 1,
    taskTitle: 'T', taskDescription: '', title: 'S', scope: 'sc', acceptanceCriteria: [],
    deliverables: [], projectSlug: 'p', repoPath: '/r', baseBranch: 'b', buildCommand: 'build',
    testCommand: 'test', agentId: 'a', workspacePath: null, workspaceBranch: null,
    workspaceBaseCommit: null, completionKind: 'code_change', generation: 1, urgente: false,
  } as unknown as SubtaskExecutionContext

  it('NORMAL running com urgente em voo e sem sessão ativa → parka (running→pending + wait queue)', async () => {
    const { pool, queries, connection } = makeParkHarness({ taskUrgente: 0, urgentInFlight: 1, activeSessions: 0 })
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    await expect(repo.parkSubtaskForUrgentInFlight(context, source)).resolves.toBe(true)

    expect(queries.some(q => q.sql.includes("UPDATE subtarefas") && q.sql.includes("status = 'pending'") && q.sql.includes("status = 'running'"))).toBe(true)
    expect(capacityWaitRecorded(queries, 'urgent_in_flight')).toBe(true)
    expect(connection.commit).toHaveBeenCalledTimes(1)
    // Park NÃO emite mensagem de claim — a retomada vem pelo wake/reconciler.
    expect(queries.some(q => q.sql.includes('INSERT INTO motor_outbox'))).toBe(false)
  })

  it('isenção por dono: tarefa urgente nunca é parqueada por si mesma', async () => {
    const { pool, queries, connection } = makeParkHarness({ taskUrgente: 1, urgentInFlight: 1 })
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    await expect(repo.parkSubtaskForUrgentInFlight(context, source)).resolves.toBe(false)

    expect(queries.some(q => q.sql.includes('AS in_flight'))).toBe(false)
    expect(connection.rollback).toHaveBeenCalledTimes(1)
    expect(connection.commit).not.toHaveBeenCalled()
  })

  it('sem urgente em voo (gate liberado) → não parka, fluxo segue', async () => {
    const { pool, queries } = makeParkHarness({ taskUrgente: 0, urgentInFlight: 0 })
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    await expect(repo.parkSubtaskForUrgentInFlight(context, source)).resolves.toBe(false)

    expect(queries.some(q => q.sql.includes("UPDATE subtarefas") && q.sql.includes("status = 'pending'"))).toBe(false)
  })

  it('item 3: sessão DEV ativa não é parqueada — a execução atual termina', async () => {
    const { pool, queries, connection } = makeParkHarness({ taskUrgente: 0, urgentInFlight: 1, activeSessions: 1 })
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    await expect(repo.parkSubtaskForUrgentInFlight(context, source)).resolves.toBe(false)

    expect(queries.some(q => q.sql.includes("UPDATE subtarefas") && q.sql.includes("status = 'pending'"))).toBe(false)
    expect(connection.rollback).toHaveBeenCalledTimes(1)
  })

  it('consumidor chama o gate para execução NORMAL e pula para a urgente; parkado → skip sem worker', async () => {
    const baseExecution = {
      taskId: 'task-p1-normal', databaseTaskId: 200, projectId: 7, subtaskId: 900, seq: 1,
      taskTitle: 'T', taskDescription: '', title: 'S', scope: 'sc', acceptanceCriteria: [],
      deliverables: [], projectSlug: 'p', repoPath: '/r', baseBranch: 'b', buildCommand: 'build',
      testCommand: 'test', agentId: 'a', workspacePath: null, workspaceBranch: null,
      workspaceBaseCommit: null, completionKind: 'code_change', generation: 1,
    } as unknown as SubtaskExecutionContext
    const message: QueueMessage = {
      messageId: 'exec-900', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-p1-normal',
      executionId: 'exec-900-1', payload: { subtaskId: 900, seq: 1 },
      timestamp: new Date().toISOString(), attempt: 1,
    }

    // NORMAL: gate consultado; park=true → log skipped com reasonCode urgent_in_flight e NENHUM worker.
    const parkNormal = vi.fn().mockResolvedValue(true)
    const loggerNormal = { append: vi.fn().mockResolvedValue(undefined) }
    const repositoryNormal = {
      getExecutionContext: vi.fn().mockResolvedValue(baseExecution),
      parkSubtaskForUrgentInFlight: parkNormal,
      getLiveDevelopmentLease: vi.fn().mockResolvedValue(null),
    }
    const worktrees = { prepare: vi.fn() }
    const worker = { executeTask: vi.fn() }
    const consumerNormal = new SubtaskExecutionConsumer(
      repositoryNormal as never, worktrees as never, worker as never, {}, {}, loggerNormal,
    )
    await consumerNormal.handle(message)
    expect(parkNormal).toHaveBeenCalledTimes(1)
    expect(loggerNormal.append).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'rejected', outcome: 'skipped', reasonCode: 'urgent_in_flight',
    }))
    expect(worktrees.prepare).not.toHaveBeenCalled()
    expect(worker.executeTask).not.toHaveBeenCalled()

    // URGENTE (dono): o gate nem é consultado (a urgente nunca se retém).
    const parkUrgent = vi.fn().mockResolvedValue(true)
    const repositoryUrgent = {
      getExecutionContext: vi.fn().mockResolvedValue({ ...baseExecution, urgente: true }),
      parkSubtaskForUrgentInFlight: parkUrgent,
      getLiveDevelopmentLease: vi.fn().mockResolvedValue(null),
      // Encerra o fluxo cedo pela porta de sessão de recuperação — o aceite aqui
      // é a NÃO consulta do gate, não o caminho posterior.
      hasActiveDevelopmentSession: vi.fn().mockResolvedValue(true),
    }
    const workerUrgent = { executeTask: vi.fn() }
    const consumerUrgent = new SubtaskExecutionConsumer(
      repositoryUrgent as never, worktrees as never, workerUrgent as never, {}, {}, { append: vi.fn().mockResolvedValue(undefined) },
    )
    await consumerUrgent.handle(message)
    expect(parkUrgent).not.toHaveBeenCalled()
    expect(workerUrgent.executeTask).not.toHaveBeenCalled()
  })
})

describe('wakeCapacityWaiters — prioridade urgente (item 1)', () => {
  it('(a) ORDER BY abre com t.urgente DESC antes dos critérios legados, mantendo LIMIT 25 FOR UPDATE', async () => {
    const rows = [
      { tarefa_id: 11, task_id: 'task-urgente-x' },
      { tarefa_id: 12, task_id: 'task-p1-normal' },
    ]
    const outbox: Array<{ params: unknown[] }> = []
    const connection = {
      query: vi.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
        const normalized = sql.replace(/\s+/g, ' ').trim()
        if (normalized.startsWith('SELECT q.tarefa_id')) return [rows]
        if (normalized.includes('INSERT INTO motor_outbox')) {
          outbox.push({ params: params ?? [] })
          return [{ affectedRows: 1 }]
        }
        return [{ affectedRows: 0 }]
      }),
    }
    const repo = new MySqlDevelopmentExecutionRepository({} as never)

    const woken = await (repo as unknown as {
      wakeCapacityWaiters: (c: unknown, s: { messageId: string }) => Promise<number>
    }).wakeCapacityWaiters(connection, { messageId: 'release-1' })

    expect(woken).toBe(2)
    const wakeSelect = (connection.query as ReturnType<typeof vi.fn>).mock.calls
      .map(call => String(call[0]).replace(/\s+/g, ' '))
      .find(sql => sql.includes('FROM motor_execution_wait_queue q'))
    expect(wakeSelect).toBeDefined()
    const orderByIdx = wakeSelect!.lastIndexOf('ORDER BY ')
    const orderBy = wakeSelect!.slice(orderByIdx + 'ORDER BY '.length)
    // Urgente primeiro; ordem relativa dos critérios legados preservada (item 5:
    // sem urgente na fila, o comportamento é idêntico ao anterior).
    expect(orderBy.startsWith('t.urgente DESC, (t.funcionalidade_id IS NULL) DESC, q.requested_at ASC, q.id ASC')).toBe(true)
    expect(wakeSelect).toContain('LIMIT 25 FOR UPDATE')
    // Uma mensagem de wake por tarefa acordada, na ordem devolvida pelo ORDER BY.
    expect(outbox.map(o => String(o.params[2]))).toEqual(['task-urgente-x', 'task-p1-normal'])
  })
})

describe('retomada level-triggered das esperas urgent_in_flight (OrphanCapacityQueueReconciler)', () => {
  interface SweepOptions {
    rows: Array<Record<string, unknown>>
  }

  function makeReconcilerHarness(opts: SweepOptions) {
    const outboxInserts: Array<{ sql: string; params: unknown[] }> = []
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const queryFn = vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      queries.push({ sql: normalized, params: params ?? [] })
      if (normalized.includes("capacity_wait_reason_code = 'urgent_in_flight'")) return [opts.rows]
      if (normalized.includes('FROM tarefas t') && normalized.includes('FOR UPDATE')) {
        return [[{ id: 300, external_id: 'task-p1-normal', paused_at: null, terminal_status: null }]]
      }
      if (normalized.includes('FROM motor_outbox o') && normalized.includes('AS total')) return [[{ total: 0 }]]
      if (normalized.includes('INSERT INTO motor_outbox')) {
        outboxInserts.push({ sql: normalized, params: params ?? [] })
        return [{ affectedRows: 1 }]
      }
      return normalized.startsWith('SELECT') ? [[]] : [{ affectedRows: 0 }]
    })
    const connection = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: queryFn,
    }
    const pool = { query: queryFn, getConnection: vi.fn().mockResolvedValue(connection) } as never
    return { pool, queries, outboxInserts, connection }
  }

  const waitingRow = {
    tarefa_id: 300, projeto_id: 7, task_external_id: 'task-p1-normal',
    wait_since: new Date(), requested_at: new Date(), retry_at: null, alert_at: null,
    wait_phase: 'development', wait_provider: null, reason_code: 'urgent_in_flight', status: 'waiting',
  }

  it('sem urgente em voo (SQL filtra EXISTS) → reemite TASK_READY_FOR_PROGRAMMING com reason urgent_released', async () => {
    const { pool, outboxInserts } = makeReconcilerHarness({ rows: [waitingRow] })
    const reconciler = new OrphanCapacityQueueReconciler(pool, { cooldownAlertMs: 30 * 60_000 })

    const resumed = await (reconciler as unknown as {
      resumeUrgentInFlightWaits: () => Promise<number>
    }).resumeUrgentInFlightWaits()

    expect(resumed).toBe(1)
    expect(outboxInserts).toHaveLength(1)
    // insertOutboxMessage: [messageId, type, destination, taskId, executionId, payload_json, ...]
    const payload = JSON.parse(String(outboxInserts[0].params[5]))
    expect(payload.reason).toBe('urgent_released')
    expect(outboxInserts[0].params[1]).toBe('TASK_READY_FOR_PROGRAMMING')
  })

  it('enquanto a urgente vive o SELECT não devolve linha — nenhuma reemissão (retenção é o objetivo)', async () => {
    const { pool, outboxInserts, queries } = makeReconcilerHarness({ rows: [] })
    const reconciler = new OrphanCapacityQueueReconciler(pool, { cooldownAlertMs: 30 * 60_000 })

    const resumed = await (reconciler as unknown as {
      resumeUrgentInFlightWaits: () => Promise<number>
    }).resumeUrgentInFlightWaits()

    expect(resumed).toBe(0)
    expect(outboxInserts).toHaveLength(0)
    // O predicado level-triggered mora na própria query: só reemite quando NÃO
    // existe urgente não-terminal/pausada/bloqueada no projeto do wait row.
    const sweep = queries.find(q => q.sql.includes("capacity_wait_reason_code = 'urgent_in_flight'"))
    expect(sweep).toBeDefined()
    expect(sweep!.sql).toContain('u.urgente = 1')
    expect(sweep!.sql).toContain('uf.terminal_status IS NULL')
    expect(sweep!.sql).toContain('u.projeto_id = q.projeto_id')
  })

  it('reconcile() expurga contadores e integra o novo sweep (urgentWaitsResumed no sumário)', async () => {
    const { pool } = makeReconcilerHarness({ rows: [] })
    const reconciler = new OrphanCapacityQueueReconciler(pool, { cooldownAlertMs: 30 * 60_000 })
    const summary = await reconciler.reconcile()
    expect(summary).toEqual(expect.objectContaining({ urgentWaitsResumed: 0 }))
  })
})
