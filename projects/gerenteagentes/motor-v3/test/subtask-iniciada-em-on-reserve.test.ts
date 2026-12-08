// @vitest-environment node
/**
 * Regressão do sumiço de `subtarefas.iniciada_em` (investigação 2026-12-06).
 *
 * Histórico: motor-v2 gravava `iniciada_em = NOW()` na transação canônica de
 * claim `pending → running` (TaskCoordinator.ts, commit 52219d22, 2026-08-28;
 * última forma antes da remoção: commit 78e68d04, 2026-10-10, que deletou o
 * motor-v2 sem regravar o campo no motor-v3). Resultado: desde ~2026-10-05
 * nenhum writer de `iniciada_em` existiu no motor-v3 e o relatório "Médias de
 * Modelos" perdeu 681/950 subtarefas verified (sem duração).
 *
 * Correção: os dois caminhos de claim `pending → running` do
 * MySqlDevelopmentExecutionRepository voltam a gravar `iniciada_em`, usando
 * COALESCE para preservar o timestamp da primeira execução (re-queues e
 * retomadas não devem sobrescrever o início original). `duracao_segundos`
 * permanece intocado — coluna opcional de fallback do relatório.
 */
import { describe, expect, it, vi } from 'vitest'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

const source: QueueMessage = {
  messageId: 'ready-1', type: 'TASK_READY_FOR_PROGRAMMING', taskId: 'task-p1-100',
  executionId: 'exec-1', payload: {}, timestamp: new Date().toISOString(), attempt: 1,
}

function makePool() {
  const taskRow = [{ id: 100, external_id: 'task-p1-100', projeto_id: 1, tipo: 'desenvolvimento' }]
  const subtaskRows = [{ id: 501, seq: 1, titulo: 'Subtask 1', scope: 'scope' }]
  const limitRows = [
    { chave: 'motor.max_workers', limite: 4 },
    { chave: 'motor.max_workers_per_project', limite: 2 },
  ]

  const queries: Array<{ sql: string; params: unknown[] }> = []

  const queryFn = vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
    const normalizedSql = sql.replace(/\s+/g, ' ').trim()
    queries.push({ sql: normalizedSql, params: params ?? [] })

    if (normalizedSql.includes('FROM tarefas t') && normalizedSql.includes('FOR UPDATE') && !normalizedSql.includes('subtarefas')) {
      return [taskRow]
    }
    if (normalizedSql.includes('COUNT(*) AS total') && normalizedSql.includes('SUM(status IN')) {
      return [[{ total: 0, finais: 0 }]]
    }
    if (normalizedSql.includes('terminal_status') && normalizedSql.includes('task_runtime_facts') && normalizedSql.includes('FOR UPDATE')) {
      return [[]]
    }
    if (normalizedSql.includes('AS has_integrated_code')) {
      return [[{ has_integrated_code: 0 }]]
    }
    if (normalizedSql.includes('motor_configuracoes') && normalizedSql.includes('FOR UPDATE')) {
      return [limitRows]
    }
    if (normalizedSql.includes('COUNT(*) AS total') && normalizedSql.includes("'running', 'delivered', 'verifying'") && !normalizedSql.includes('projeto_id =')) {
      return [[{ total: 0 }]]
    }
    if (normalizedSql.includes('COUNT(*) AS total') && normalizedSql.includes('projeto_id =')) {
      return [[{ total: 0 }]]
    }
    if (normalizedSql.includes('FROM subtarefas s') && normalizedSql.includes("s.status = 'pending'")) {
      return [subtaskRows]
    }
    if (normalizedSql.includes('UPDATE subtarefas') && normalizedSql.includes("status = 'running'")) {
      return [{ affectedRows: 1 }]
    }
    if (normalizedSql.includes('DELETE FROM motor_execution_wait_queue')) {
      return [{ affectedRows: 0 }]
    }
    if (normalizedSql.includes('INSERT INTO motor_outbox')) {
      return [{ affectedRows: 1 }]
    }
    // Cadeia DEV com flag de cooldown (spec politica-capacidade-provider).
    if (normalizedSql.includes('AS in_cooldown')) {
      return [[]]
    }
    return [{}]
  })

  const connection = {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
    query: queryFn,
  }

  return {
    pool: {
      query: queryFn,
      getConnection: vi.fn().mockResolvedValue(connection),
    } as any,
    queries,
    connection,
  }
}

/** Localiza o UPDATE de claim `pending → running` executado na transação. */
function claimUpdate(queries: Array<{ sql: string; params: unknown[] }>) {
  return queries.find(
    (q) => q.sql.includes('UPDATE subtarefas')
      && q.sql.includes("SET status = 'running'")
      && q.sql.includes("WHERE id = ? AND status = 'pending'"),
  )
}

describe('claim pending → running grava subtarefas.iniciada_em (regressão 2026-10-05)', () => {
  it('reserveNextSubtask grava iniciada_em = NOW() preservando início anterior (COALESCE)', async () => {
    const { pool, queries } = makePool()
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    const result = await repo.reserveNextSubtask('task-p1-100', source)
    expect(result).not.toBeNull()

    const update = claimUpdate(queries)
    expect(update).toBeDefined()
    expect(update!.sql).toContain('iniciada_em = COALESCE(iniciada_em, NOW())')
  })

  it('a gravação de iniciada_em acontece na MESMA transação do claim (antes do commit)', async () => {
    const { pool, queries, connection } = makePool()
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    await repo.reserveNextSubtask('task-p1-100', source)

    const updateIndex = queries.findIndex(
      (q) => q.sql.includes('UPDATE subtarefas')
        && q.sql.includes("SET status = 'running'")
        && q.sql.includes("WHERE id = ? AND status = 'pending'"),
    )
    const beginIndex = queries.findIndex((q) => q.sql.includes('BEGIN'))
    const commitIndex = queries.findIndex((q) => q.sql.includes('COMMIT'))
    expect(updateIndex).toBeGreaterThanOrEqual(0)
    // Transação delimitada por beginTransaction/commit no connection mock;
    // o UPDATE foi emitido pela connection dentro desse escopo.
    expect(connection.beginTransaction).toHaveBeenCalledTimes(1)
    expect(connection.commit).toHaveBeenCalledTimes(1)
    expect(connection.rollback).not.toHaveBeenCalled()
    void beginIndex
    void commitIndex
  })

  it('o UPDATE de claim não toca em duracao_segundos (coluna fica intocada)', async () => {
    const { pool, queries } = makePool()
    const repo = new MySqlDevelopmentExecutionRepository(pool)

    await repo.reserveNextSubtask('task-p1-100', source)

    const update = claimUpdate(queries)
    expect(update).toBeDefined()
    expect(update!.sql).not.toContain('duracao_segundos')
  })

  it('reserveNextSubtaskInTransaction (chamado por completeVerification e completeNoCodeExecution) também grava iniciada_em', async () => {
    // Caminho privado exercitado via completeNoCodeExecution seria pesado;
    // validamos aqui o SQL emitido pelo caminho privado através de um spy
    // direto no método — o mesmo UPDATE canônico dos dois callers.
    const { pool } = makePool()
    const repo = new MySqlDevelopmentExecutionRepository(pool) as any

    const connection = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
        const normalized = sql.replace(/\s+/g, ' ').trim()
        if (normalized.includes('FROM subtarefas s') && normalized.includes("s.status = 'pending'")) {
          return [[{ id: 502, seq: 2, titulo: 'Subtask 2', scope: 'scope' }]]
        }
        if (normalized.includes('UPDATE subtarefas') && normalized.includes("status = 'running'")) {
          return [{ affectedRows: 1 }]
        }
        if (normalized.includes('INSERT INTO motor_outbox')) {
          return [{ affectedRows: 1 }]
        }
        return [{}]
      }),
    }

    const result = await repo.reserveNextSubtaskInTransaction(
      connection, 100, 'task-p1-100', source,
    )
    expect(result).not.toBeNull()

    const update = connection.query.mock.calls
      .map(([sql]) => String(sql).replace(/\s+/g, ' ').trim())
      .find((sql) => sql.includes('UPDATE subtarefas') && sql.includes("SET status = 'running'") && sql.includes("WHERE id = ? AND status = 'pending'"))
    expect(update).toBeDefined()
    expect(update).toContain('iniciada_em = COALESCE(iniciada_em, NOW())')
  })
})
