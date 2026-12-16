// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/QueueMessage.js'

/**
 * Roteamento do outbox no encerramento de lote (tarefa monitor-posdeploy-
 * leitura-20261215, subtarefa 2 — fila dedicada do pós-deploy).
 *
 * Critério de aceite: completeBatch success → motor_outbox com
 * destination_queue='motor.postdeploy' (gatilho da auditoria read-only sai da
 * fila principal); failed → 'motor.commands'. Demais eventos do encerramento
 * (TASK_DEPLOYED/TASK_DEPLOY_BLOCKED, TASK_BLOCKED, TASK_RESUME_REQUESTED)
 * permanecem no roteamento padrão.
 *
 * Mock do pool/connection capturando os INSERTs em motor_outbox (mesmo padrão
 * de deploy-batch-critical-window.test.ts).
 */

interface OutboxInsert {
  type: string
  destinationQueue: string
  params: unknown[]
}

function createMockConnection(captured: { outbox: OutboxInsert[] }) {
  return {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const text = String(sql)
      if (text.includes('UPDATE deploy_batches SET status=?')) return [{ affectedRows: 1 }, []]
      if (text.includes('SELECT t.external_id,dr.tarefa_id')) return [[], []] // nenhum membro
      if (text.includes('INSERT INTO motor_outbox')) {
        captured.outbox.push({ type: String(params[1]), destinationQueue: String(params[2]), params })
        return [{ insertId: captured.outbox.length }, []]
      }
      return [[], []]
    }),
  }
}

function createMockPool(captured: { outbox: OutboxInsert[] }) {
  const connection = createMockConnection(captured)
  return {
    query: vi.fn(async (sql: string) => {
      const text = String(sql)
      // windowReleaseEnabled / demais SELECTs fora da transação capturada.
      if (text.includes('SELECT')) return [[], []]
      return [{ affectedRows: 0 }, []]
    }),
    getConnection: vi.fn().mockResolvedValue(connection),
    _connection: connection,
  }
}

function sourceMessage(executionId: string): QueueMessage {
  return createQueueMessage({
    type: 'DEPLOY_CONFIRMED',
    taskId: 'task-001',
    executionId,
    payload: { batchId: 'batch-rot-1' },
  })
}

describe('DeployRepository.completeBatch — roteamento do outbox (fila dedicada pós-deploy)', () => {
  it('sucesso: DEPLOY_BATCH_SUCCEEDED publicado com destino motor.postdeploy', async () => {
    const captured = { outbox: [] as OutboxInsert[] }
    const pool = createMockPool(captured)
    const repo = new DeployRepository(pool as never, '/tmp/worktrees')
    // Membro do batch: TASK_DEPLOYED (motor.commands) + TASK_RESUME_REQUESTED
    // de tarefa dependente (motor.commands) acompanham o caminho de sucesso.
    const connection = pool._connection
    connection.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const text = String(sql)
      if (text.includes('UPDATE deploy_batches SET status=?')) return [{ affectedRows: 1 }, []]
      if (text.includes('SELECT t.external_id,dr.tarefa_id')) return [[{ external_id: 'task-001', task_id: 1, requested_at: null, started_at: null, batch_funcionalidade_id: null, batch_expected_commit: null, projeto_id: null }], []]
      if (text.includes('INSERT INTO motor_outbox')) {
        captured.outbox.push({ type: String(params[1]), destinationQueue: String(params[2]), params })
        return [{ insertId: captured.outbox.length }, []]
      }
      return [[], []]
    })

    await repo.completeBatch('batch-rot-1', true, null, sourceMessage('exec-rot-1'))

    const batchEvents = captured.outbox.filter(e => e.type === 'DEPLOY_BATCH_SUCCEEDED' || e.type === 'DEPLOY_BATCH_FAILED')
    expect(batchEvents).toHaveLength(1)
    expect(batchEvents[0]!.type).toBe('DEPLOY_BATCH_SUCCEEDED')
    expect(batchEvents[0]!.destinationQueue).toBe('motor.postdeploy')
    // Demais eventos do sucesso permanecem fora da fila dedicada.
    const postdeploy = captured.outbox.filter(e => e.destinationQueue === 'motor.postdeploy')
    expect(postdeploy.map(e => e.type)).toEqual(['DEPLOY_BATCH_SUCCEEDED'])
    expect(captured.outbox.some(e => e.type === 'TASK_DEPLOYED' && e.destinationQueue === 'motor.commands')).toBe(true)
  })

  it('falha: DEPLOY_BATCH_FAILED permanece em motor.commands', async () => {
    const captured = { outbox: [] as OutboxInsert[] }
    const pool = createMockPool(captured)
    const repo = new DeployRepository(pool as never, '/tmp/worktrees')
    // Membro do batch: TASK_DEPLOY_BLOCKED + TASK_BLOCKED (motor.monitor) no
    // caminho de falha avulsa — nenhum pode migrar para a fila dedicada.
    const connection = pool._connection
    connection.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const text = String(sql)
      if (text.includes('UPDATE deploy_batches SET status=?')) return [{ affectedRows: 1 }, []]
      if (text.includes('SELECT t.external_id,dr.tarefa_id')) return [[{ external_id: 'task-002', task_id: 2, requested_at: null, started_at: null, batch_funcionalidade_id: null, batch_expected_commit: null, projeto_id: null }], []]
      if (text.includes('INSERT INTO motor_outbox')) {
        captured.outbox.push({ type: String(params[1]), destinationQueue: String(params[2]), params })
        return [{ insertId: captured.outbox.length }, []]
      }
      return [[], []]
    })

    await repo.completeBatch('batch-rot-2', false, 'boom', sourceMessage('exec-rot-2'))

    const batchEvents = captured.outbox.filter(e => e.type === 'DEPLOY_BATCH_FAILED')
    expect(batchEvents).toHaveLength(1)
    expect(batchEvents[0]!.destinationQueue).toBe('motor.commands')
    expect(captured.outbox.some(e => e.type === 'TASK_DEPLOY_BLOCKED' && e.destinationQueue === 'motor.commands')).toBe(true)
    // Nada foi para a fila dedicada em caminho de falha.
    expect(captured.outbox.filter(e => e.destinationQueue === 'motor.postdeploy')).toHaveLength(0)
  })
})
