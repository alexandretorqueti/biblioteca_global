// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { TestGateOrchestrator } from '../src/testing/TestGateOrchestrator.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'
import type { TestGateInput } from '../src/testing/TestGateService.js'

/**
 * Incidente 2026-12-16 (task-p2-1298, bloqueio 5320): um deploy da própria
 * frota reiniciou a API com gates em voo; o reconciliador de recuperação de
 * deploy publicou um segundo DEPLOY_REQUESTED para a mesma tarefa e o TOCTOU
 * entre `needsRequestPreparation` e o INSERT do request fez AMBOS os caminhos
 * chamarem `gate.enqueue` — dois jobs pre_deploy (2907/2908) rodaram em
 * paralelo e saturaram o pool de databases scratch, falhando o gate com
 * "Can't create database ... database exists" (4 e 9 falhas).
 *
 * A deduplicação por (tarefa, fase, subtarefa, commit) em status
 * pending/processing garante um único job de gate por estado validado, mesmo
 * quando mensagens distintas chegam ao mesmo tempo. Jobs já concluídos
 * (completed/failed) NUNCA são reusados — regra nascida do incidente
 * 2026-11-24 (task-p2-1100): revalidação pós-correção precisa de resultado novo.
 */

interface CapturedQuery { sql: string; params: unknown[] }

interface FakeOptions {
  /** ids que o SELECT de dedupe (status pending/processing) deve devolver em cada chamada, em ordem. */
  dedupeHits: Array<number | null>
  insertId?: number
}

function fakePool(opts: FakeOptions): { pool: Pool; queries: CapturedQuery[] } {
  const queries: CapturedQuery[] = []
  let dedupeCall = 0
  const connection = {
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
    release: vi.fn(() => {}),
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql: String(sql), params: params ?? [] })
      if (String(sql).includes('INSERT IGNORE INTO test_gate_jobs')) {
        return [{ insertId: opts.insertId ?? 4321, affectedRows: 1 } as ResultSetHeader, []]
      }
      if (String(sql).includes('FROM test_gate_jobs') && String(sql).includes("status IN ('pending','processing')")) {
        const hit = opts.dedupeHits[dedupeCall++]
        const rows = hit ? [{ id: hit } as RowDataPacket & { id: number }] : []
        return [rows, []]
      }
      if (String(sql).includes('SELECT id FROM test_gate_jobs')) {
        return [[], []]
      }
      return [{ affectedRows: 1, insertId: 0 } as ResultSetHeader, []]
    }),
  } as unknown as PoolConnection
  const pool = { getConnection: vi.fn(async () => connection) } as unknown as Pool
  return { pool, queries }
}

function preDeployInput(commitSha: string): TestGateInput {
  return {
    projectId: 640, taskDatabaseId: 1298, phase: 'pre_deploy',
    commitSha, baseCommitSha: commitSha, branchName: 'base-desenvolvimento',
    workspacePath: '/tmp/integration', buildCommand: 'npm run build', testCommand: 'npm test',
  } as TestGateInput
}

function deployMessage(messageId: string, taskId: string): QueueMessage {
  return createQueueMessage({
    messageId, type: 'DEPLOY_REQUESTED', taskId,
    executionId: `exec-${messageId}`, payload: {},
  })
}

describe('TestGateOrchestrator — dedupe de job vivo por tarefa+fase+commit (bloqueio 5320)', () => {
  it('segunda mensagem com o mesmo commit reusa o job pending/processing e não publica segundo comando', async () => {
    const fake = fakePool({ dedupeHits: [null, 2907], insertId: 2907 })
    const orchestrator = new TestGateOrchestrator(fake.pool)
    const commit = '7f3a9c1d2e4b5a69788796a5b4c3d2e1f0a9b8c7'

    const first = await orchestrator.enqueue(preDeployInput(commit), deployMessage('msg-normal', 'task-p2-1298'))
    const second = await orchestrator.enqueue(preDeployInput(commit), deployMessage('msg-recovery', 'task-p2-1298'))

    expect(first).toBe(2907)
    expect(second).toBe(2907)
    const gateInserts = fake.queries.filter(q => q.sql.includes('INSERT IGNORE INTO test_gate_jobs'))
    expect(gateInserts).toHaveLength(1)
    const outbox = fake.queries.filter(q => q.sql.includes('INSERT INTO motor_outbox'))
    expect(outbox).toHaveLength(1)
  })

  it('não reusa job de outra fase/commit — dedupe só vale para o mesmo estado validado', async () => {
    const fake = fakePool({ dedupeHits: [null, null], insertId: 2909 })
    const orchestrator = new TestGateOrchestrator(fake.pool)

    const first = await orchestrator.enqueue(preDeployInput('aaaa1111bbbb2222cccc3333dddd4444eeee5555'), deployMessage('msg-1', 'task-p2-1298'))
    const second = await orchestrator.enqueue(preDeployInput('ffff6666eeee5555dddd4444cccc3333bbbb2222'), deployMessage('msg-2', 'task-p2-1298'))

    expect(first).toBe(2909)
    expect(second).toBe(2909) // dois INSERT distintos: dedupe não interferiu quando o SELECT voltou vazio
    const gateInserts = fake.queries.filter(q => q.sql.includes('INSERT IGNORE INTO test_gate_jobs'))
    expect(gateInserts).toHaveLength(2)
    // Params do dedupe carregam (tarefa, fase, subtarefa=0, commit, commit)
    const dedupeParams = fake.queries.find(q => q.sql.includes("status IN ('pending','processing')"))!.params
    expect(dedupeParams[0]).toBe(1298)
    expect(dedupeParams[1]).toBe('pre_deploy')
    expect(dedupeParams[2]).toBe(0)
    expect(dedupeParams[3]).toBe('aaaa1111bbbb2222cccc3333dddd4444eeee5555')
  })

  it('trava a linha da tarefa antes do dedupe (âncora de serialização)', async () => {
    const fake = fakePool({ dedupeHits: [null], insertId: 2910 })
    const orchestrator = new TestGateOrchestrator(fake.pool)
    await orchestrator.enqueue(preDeployInput('ab'.repeat(20)), deployMessage('msg-ancora', 'task-p2-1298'))
    const lockIdx = fake.queries.findIndex(q => q.sql.includes('FROM tarefas') && q.sql.includes('FOR UPDATE'))
    const insertIdx = fake.queries.findIndex(q => q.sql.includes('INSERT IGNORE INTO test_gate_jobs'))
    expect(lockIdx).toBeGreaterThanOrEqual(0)
    expect(lockIdx).toBeLessThan(insertIdx)
  })
})
