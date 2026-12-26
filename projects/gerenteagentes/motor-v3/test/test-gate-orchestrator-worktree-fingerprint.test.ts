// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { TestGateOrchestrator } from '../src/testing/TestGateOrchestrator.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'
import type { TestGateInput } from '../src/testing/TestGateService.js'

/**
 * Bloqueio 5378 (2026-12-25, task-p2-1357 / subtarefa 2383): no caminho DEV o
 * gate recebe sempre `commitSha = baseCommitSha` (a entrega fica no working
 * tree até a integração), então `request_message_id` era constante por execução
 * e todo gate `phase='rework'` da mesma tentativa colidia na UNIQUE: a terceira
 * tentativa recebeu o resultado JÁ CONCLUÍDO (falho) do rework da segunda sem
 * rodar o gate de novo — `worker_exhausted` falso com suíte verde no worktree.
 *
 * A correção adiciona `workspaceStateFingerprint` (sha1 do diff + untracked) à
 * chave lógica e ao dedupe vivo. Regressos:
 *  (a) fingerprint diferente → job novo (1 INSERT efetivo + 1 outbox por job);
 *  (b) fingerprint igual → dedupe preservado (sem segundo job, sem republicar);
 *  (c) sem fingerprint → chave legada byte-idêntica;
 *  (d) UUID + commit 40 + fingerprint → ≤100 chars terminando em `:fp12`
 *      (truncamento recorta a base, nunca o fingerprint);
 *  (e) SELECT vivo só casa jobs com o MESMO fingerprint (legado '' casa legado '').
 *
 * O fake abaixo emula as quatro statements com estado (tabela in-memory com
 * UNIQUE em request_message_id), avaliando o predicado de fingerprint do
 * dedupe vivo como o MySQL (COALESCE(JSON_UNQUOTE(JSON_EXTRACT(...)),'')).
 */

interface FakeJobRow {
  id: number
  requestMessageId: string
  tarefaId: number
  subtaskId: number | null
  phase: string
  status: string
  input: TestGateInput
}

function fakePool(): { pool: Pool; rows: FakeJobRow[]; gateInserts: string[]; outbox: string[][] } {
  const rows: FakeJobRow[] = []
  const gateInserts: string[] = []
  const outbox: string[][] = []
  let nextId = 100
  const connection = {
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
    release: vi.fn(() => {}),
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const text = String(sql)
      if (text.includes('FROM tarefas')) return [[], []]
      if (text.includes('INSERT IGNORE INTO test_gate_jobs')) {
        const [requestMessageId, tarefaId, subtaskId, phase, inputJson] = params as string[]
        if (rows.some(row => row.requestMessageId === requestMessageId)) {
          return [{ insertId: 0, affectedRows: 0 } as ResultSetHeader, []]
        }
        gateInserts.push(requestMessageId)
        const row: FakeJobRow = {
          id: nextId++, requestMessageId, tarefaId: Number(tarefaId),
          subtaskId: subtaskId == null ? null : Number(subtaskId), phase,
          status: 'pending', input: JSON.parse(String(inputJson)) as TestGateInput,
        }
        rows.push(row)
        return [{ insertId: row.id, affectedRows: 1 } as ResultSetHeader, []]
      }
      if (text.includes("status IN ('pending','processing')")) {
        const [tarefaId, phase, subtaskId, commitSha, , fingerprint] = params as Array<number | string>
        const hit = rows
          .filter(row => row.status === 'pending' || row.status === 'processing')
          .filter(row => row.tarefaId === Number(tarefaId) && row.phase === String(phase))
          .filter(row => (row.subtaskId ?? 0) === Number(subtaskId))
          .filter(row => String(commitSha) !== '' && String(row.input.commitSha ?? '') === String(commitSha))
          .filter(row => String(row.input.workspaceStateFingerprint ?? '') === String(fingerprint))
          .sort((a, b) => a.id - b.id)[0]
        return [hit ? [{ id: hit.id } as RowDataPacket & { id: number }] : [], []]
      }
      if (text.includes('WHERE request_message_id=?')) {
        const hit = rows.find(row => row.requestMessageId === String(params[0]))
        return [hit ? [{ id: hit.id } as RowDataPacket & { id: number }] : [], []]
      }
      if (text.includes('INSERT INTO motor_outbox')) {
        outbox.push(params as string[])
        return [{ affectedRows: 1, insertId: 0 } as ResultSetHeader, []]
      }
      return [{ affectedRows: 1, insertId: 0 } as ResultSetHeader, []]
    }),
  } as unknown as PoolConnection
  return { pool: { getConnection: vi.fn(async () => connection) } as unknown as Pool, rows, gateInserts, outbox }
}

const COMMIT = '7f3a9c1d2e4b5a69788796a5b4c3d2e1f0a9b8c7'

function reworkInput(fingerprint?: string): TestGateInput {
  return {
    projectId: 640, taskDatabaseId: 1357, subtaskId: 2383, phase: 'rework',
    commitSha: COMMIT, baseCommitSha: COMMIT, branchName: 'motor-v3/task-p2-1357/2383',
    workspacePath: '/tmp/worktree-a1', buildCommand: 'npm run build', testCommand: 'npm test',
    ...(fingerprint ? { workspaceStateFingerprint: fingerprint } : {}),
  } as TestGateInput
}

function devMessage(messageId: string): QueueMessage {
  return createQueueMessage({
    messageId, type: 'SUBTASK_DEV_SESSION_COMPLETED', taskId: 'task-p2-1357',
    executionId: `exec-${messageId}`, payload: { subtaskId: 2383 },
  })
}

describe('TestGateOrchestrator — fingerprint do estado do worktree na chave (bloqueio 5378)', () => {
  it('(a) mesma mensagem/fase/subtarefa/commit com fingerprint diferente cria job novo, com 1 INSERT + 1 outbox por job', async () => {
    const fake = fakePool()
    const orchestrator = new TestGateOrchestrator(fake.pool)
    const source = devMessage('msg-5378')

    const first = await orchestrator.enqueue(reworkInput('f'.repeat(40)), source)
    const second = await orchestrator.enqueue(reworkInput('a'.repeat(40)), source)

    expect(second).not.toBe(first)
    expect(fake.gateInserts).toHaveLength(2)
    expect(fake.outbox).toHaveLength(2)
    // Cada chave termina com o sufixo do próprio fingerprint.
    expect(fake.gateInserts[0]).toMatch(/:ffffffffffff$/)
    expect(fake.gateInserts[1]).toMatch(/:aaaaaaaaaaaa$/)
  })

  it('(b) reentrega com fingerprint idêntico não cria job nem republica outbox (dedupe vivo)', async () => {
    const fake = fakePool()
    const orchestrator = new TestGateOrchestrator(fake.pool)
    const source = devMessage('msg-5378-reentrega')

    const first = await orchestrator.enqueue(reworkInput('c'.repeat(40)), source)
    const second = await orchestrator.enqueue(reworkInput('c'.repeat(40)), source)

    expect(second).toBe(first)
    expect(fake.gateInserts).toHaveLength(1)
    expect(fake.outbox).toHaveLength(1)
  })

  it('(b2) job concluído com a mesma chave → INSERT IGNORE sem efeito + SELECT de recovery, sem republicar', async () => {
    const fake = fakePool()
    const orchestrator = new TestGateOrchestrator(fake.pool)
    const source = devMessage('msg-5378-concluido')

    const first = await orchestrator.enqueue(reworkInput('d'.repeat(40)), source)
    fake.rows[0]!.status = 'completed'
    const recovered = await orchestrator.enqueue(reworkInput('d'.repeat(40)), source)

    expect(recovered).toBe(first)
    expect(fake.gateInserts).toHaveLength(1)
    expect(fake.outbox).toHaveLength(1)
  })

  it('(c) input sem fingerprint gera a chave legada byte-idêntica', async () => {
    const fake = fakePool()
    const orchestrator = new TestGateOrchestrator(fake.pool)
    const messageId = '5e6ebd40-msg'

    await orchestrator.enqueue(reworkInput(), devMessage(messageId))

    const legacy = `${messageId}:rework:2383:${COMMIT.slice(0, 12)}`
    expect(fake.gateInserts[0]).toBe(legacy.slice(0, 100))
  })

  it('(c2) messageId longo sem fingerprint mantém o slice legado de 100 chars', async () => {
    const fake = fakePool()
    const orchestrator = new TestGateOrchestrator(fake.pool)
    const longMessageId = 'm'.repeat(120)

    await orchestrator.enqueue(reworkInput(), devMessage(longMessageId))

    const legacy = `${longMessageId}:rework:2383:${COMMIT.slice(0, 12)}`.slice(0, 100)
    expect(fake.gateInserts[0]).toBe(legacy)
    expect(fake.gateInserts[0]!.length).toBe(100)
  })

  it('(d) UUID de 36 + commit de 40 + fingerprint: ≤100 chars terminando em :fp12 (recorta a base, nunca o fingerprint)', async () => {
    const fake = fakePool()
    const orchestrator = new TestGateOrchestrator(fake.pool)
    const uuid = 'c5aa1b0f-aa88-4ef8-9053-b7d2b30b409d'
    const fingerprint = '9d3f7ab12c4e5f60718293a4b5c6d7e8f90a1b2c'

    await orchestrator.enqueue(reworkInput(fingerprint), devMessage(uuid))

    const key = fake.gateInserts[0]!
    expect(key.length).toBeLessThanOrEqual(100)
    expect(key.endsWith(`:${fingerprint.slice(0, 12)}`)).toBe(true)

    // Caso extremo: base estourada — o recorte cai inteira sobre a base.
    const fakeLong = fakePool()
    await new TestGateOrchestrator(fakeLong.pool)
      .enqueue(reworkInput(fingerprint), devMessage('z'.repeat(120)))
    const longKey = fakeLong.gateInserts[0]!
    expect(longKey.length).toBe(100)
    expect(longKey.endsWith(`:${fingerprint.slice(0, 12)}`)).toBe(true)
  })

  it('(e) dedupe vivo: fingerprint diferente não reusa; igual reusa; legado "" casa legado ""', async () => {
    const fake = fakePool()
    const orchestrator = new TestGateOrchestrator(fake.pool)

    // Mensagens DIFERENTES, mesmo (tarefa, fase, subtarefa, commit): sem fingerprint
    // ambas caem no dedupe vivo legado ('' == '') → um único job.
    const legacyFirst = await orchestrator.enqueue(reworkInput(), devMessage('msg-e-1'))
    const legacySecond = await orchestrator.enqueue(reworkInput(), devMessage('msg-e-2'))
    expect(legacySecond).toBe(legacyFirst)
    expect(fake.gateInserts).toHaveLength(1)

    // Job vivo com fingerprint X: input com fingerprint Y NÃO casa → job novo.
    const withFp = await orchestrator.enqueue(reworkInput('e'.repeat(40)), devMessage('msg-e-3'))
    expect(withFp).not.toBe(legacyFirst)
    // E o mesmo Y em outra mensagem casa com o job vivo de Y.
    const sameFp = await orchestrator.enqueue(reworkInput('e'.repeat(40)), devMessage('msg-e-4'))
    expect(sameFp).toBe(withFp)
    expect(fake.gateInserts).toHaveLength(2)
  })
})
