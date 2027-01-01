// @vitest-environment node
// ---------------------------------------------------------------------------
// task-p2-1273 (subtarefa 2) — testes unitários do helper `AgentSessionRegistry`
// com connection/pool FAKE (padrão vi.fn de worker-console-adapter.test.ts),
// sem MySQL. Regressão do incidente 2026-12-11 (subtarefa 2109 / tarefa 1268):
// ao escalar de modelo a sessão DEV anterior ficava `active` para sempre
// (sessões 3305/3306/3307), inflando contagens e ambiguando o currentModel do
// Mapa de agentes.
//
// Cobertura estática do contrato (a metade MySQL real vive em
// agent-session-registry-escalation-2109-mysql.test.ts):
//  - UPDATE de fechamento ANTES do upsert, na MESMA connection do chamador;
//  - filtros do fechamento: subtarefa_id + purpose + status='active' +
//    session_key<>sucessora (caso a: retry na mesma chave não fecha a própria
//    linha; casos b/c/d: isolation por subtarefa/purpose);
//  - upsert por session_key reativa (closed_at=NULL, close_reason=NULL);
//  - close_reason auditável 'superseded_by:<sucessora>' ≤ varchar(100) sem
//    partir code point;
//  - propagação de erro do INSERT/UPDATE (base da garantia de transação —
//    caso e: sem commit o fechamento não sobrevive);
//  - extração de affectedRows no formato mysql2.
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import {
  CLOSE_REASON_MAX_CHARS,
  SUPERSEDED_BY_PREFIX,
  buildSupersededCloseReason,
  closeSupersededAgentSessions,
  registerAgentSession,
} from '../src/execution/AgentSessionRegistry.js'

interface RecordedQuery {
  sql: string
  params: unknown[]
}

/** Fake no formato mysql2: `query` resolve com tupla `[rows, fields]`. */
function fakeConnection(rows: unknown = [{ affectedRows: 0 }]) {
  const calls: RecordedQuery[] = []
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params })
    return [typeof rows === 'function' ? rows(sql) : rows, []]
  })
  return { query, calls, normalize: (index: number) => calls[index]!.sql.replace(/\s+/g, ' ').trim() }
}

/** Fake de Pool com getConnection — demonstra que o helper aceita qualquer porta `query`. */
function fakePool(rows?: unknown) {
  const connection = fakeConnection(rows)
  return { connection, query: connection.query, getConnection: vi.fn(async () => connection) }
}

const successorKey = 'dev-deepseek-v4-pro-1268-s2109'

describe('AgentSessionRegistry — unit (connection/pool fake)', () => {
  it('fecha a sessão anterior ANTES do upsert e usa sempre a MESMA connection (transação do chamador)', async () => {
    const pool = fakePool()
    const db = await pool.getConnection()

    await registerAgentSession(db, {
      subtaskId: 2109,
      agentId: 'dev-agent',
      model: 'deepseek-v4-pro',
      sessionKey: successorKey,
      runtimeSessionId: 'rt-new',
      purpose: 'development',
    })

    expect(pool.getConnection).toHaveBeenCalledTimes(1)
    expect(db.query).toHaveBeenCalledTimes(2)
    const calls = pool.connection.calls
    expect(calls).toHaveLength(2)
    expect(calls[0]!.sql).toMatch(/^\s*UPDATE motor_agent_sessions/)
    expect(calls[1]!.sql).toMatch(/^\s*INSERT INTO motor_agent_sessions/)
  })

  it('UPDATE de fechamento vincula exatamente (subtarefa_id, purpose, status=active) e exclui a sucessora por chave', async () => {
    const { calls, normalize, ...db } = fakeConnection()

    await closeSupersededAgentSessions(db, {
      subtaskId: 2109,
      purpose: 'development',
      sessionKey: successorKey,
    })

    expect(calls).toHaveLength(1)
    const sql = normalize(0)
    // Casos b/c/d em nível de statement: escopo por subtarefa E por purpose;
    // caso a: a linha da sucessora (mesma chave do upsert) fica de fora.
    expect(sql).toContain('subtarefa_id=?')
    expect(sql).toContain('purpose=?')
    expect(sql).toContain("status='active'")
    expect(sql).toContain('session_key<>?')
    // Fechamento auditável: status, timestamp e motivo.
    expect(sql).toContain("status='closed'")
    expect(sql).toContain('closed_at=NOW()')
    expect(sql).toContain('close_reason=?')
    expect(sql).toContain('last_failure_signature=?')
    expect(calls[0]!.params).toEqual([
      `${SUPERSEDED_BY_PREFIX}${successorKey}`,
      'superseded_neutral',
      2109,
      'development',
      successorKey,
    ])
  })

  it('baseline_fix vincula o próprio purpose no fechamento e no upsert (não toca development/review)', async () => {
    const { calls, normalize, ...db } = fakeConnection()

    await registerAgentSession(db, {
      subtaskId: 2109,
      agentId: 'dev-agent',
      model: 'qwen4-max',
      sessionKey: 'analysis-baseline-fix-qwen4-max-1268-s2109',
      runtimeSessionId: 'rt-b',
      purpose: 'baseline_fix',
    })

    // Fechamento filtra por purpose='baseline_fix' (caso d em nível de statement).
    expect(normalize(0)).toContain('purpose=?')
    expect(calls[0]!.params).toContain('baseline_fix')
    expect(calls[0]!.params).not.toContain('development')
    // Upsert grava purpose='baseline_fix' nos valores e na cláusula ON DUPLICATE.
    expect(normalize(1)).toContain('purpose=VALUES(purpose)')
    expect(calls[1]!.params).toContain('baseline_fix')
  })

  it('upsert por session_key reativa a linha (closed_at/close_reason limpos) em vez de duplicar', async () => {
    const { calls, normalize } = fakeConnection()

    await registerAgentSession(
      { query: async (sql: string, params: unknown[] = []) => { calls.push({ sql, params }); return [{ affectedRows: 1 }] } },
      {
        subtaskId: 2109,
        agentId: 'dev-agent',
        model: 'deepseek-v4-pro',
        sessionKey: successorKey,
        runtimeSessionId: 'rt-new',
        purpose: 'development',
      },
    )

    const insertSql = normalize(1)
    expect(insertSql).toContain('ON DUPLICATE KEY UPDATE')
    expect(insertSql).toContain("status='active'")
    expect(insertSql).toContain('closed_at=NULL')
    expect(insertSql).toContain('close_reason=NULL')
    expect(insertSql).toContain('runtime_session_id=VALUES(runtime_session_id)')
    expect(insertSql).toContain('purpose=VALUES(purpose)')
    // INSERT também grava purpose explícito (não depende do default da coluna).
    expect(insertSql).toContain('purpose')
    // runtimeSessionId ausente vira NULL explícito na vinculação.
    expect(calls[1]!.params).toEqual([2109, 'dev-agent', 'deepseek-v4-pro', successorKey, 'rt-new', 'development'])
  })

  it('runtimeSessionId undefined é normalizado para NULL no insert', async () => {
    const { calls, ...db } = fakeConnection()

    await registerAgentSession(db, {
      subtaskId: 42,
      agentId: 'dev-agent',
      model: 'qwen4-35b',
      sessionKey: 'dev-qwen4-35b-1268-s42',
      runtimeSessionId: undefined,
      purpose: 'baseline_fix',
    })

    expect(calls[1]!.params).toEqual([42, 'dev-agent', 'qwen4-35b', 'dev-qwen4-35b-1268-s42', null, 'baseline_fix'])
    // Propósito do baseline_fix vai vinculado tanto ao fechamento quanto ao upsert.
    expect(calls[0]!.params).toContain('baseline_fix')
  })

  it('close_reason identifica a sucessora, respeita varchar(100) e não parte code point', () => {
    const reason = buildSupersededCloseReason('dev-qwen4-max-1268-s2109')
    expect(reason).toBe(`${SUPERSEDED_BY_PREFIX}dev-qwen4-max-1268-s2109`)

    // Chave absurdamente longa: limite duro de 100 code points, prefixo intacto.
    const long = buildSupersededCloseReason(`dev-${'modelo-'.repeat(40)}-1268-s2109`)
    expect(Array.from(long).length).toBe(CLOSE_REASON_MAX_CHARS)
    expect(long.startsWith(SUPERSEDED_BY_PREFIX)).toBe(true)

    // Sem surrogate órfão no truncamento (emoji = par surrogado no fim).
    const multibyte = buildSupersededCloseReason(`${'áé'.repeat(60)}🚀🚀`)
    expect(Array.from(multibyte).length).toBe(CLOSE_REASON_MAX_CHARS)
    const lastCode = multibyte.charCodeAt(multibyte.length - 1)
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false)
  })

  it('affectedRows aceita os formatos do mysql2 (tupla, objeto direto, ausente)', async () => {
    await expect(closeSupersededAgentSessions(
      { query: async () => [{ affectedRows: 2 }, []] },
      { subtaskId: 1, purpose: 'development', sessionKey: 'k' },
    )).resolves.toEqual({ affectedRows: 2 })

    await expect(closeSupersededAgentSessions(
      { query: async () => ({ affectedRows: 1 }) },
      { subtaskId: 1, purpose: 'development', sessionKey: 'k' },
    )).resolves.toEqual({ affectedRows: 1 })

    await expect(closeSupersededAgentSessions(
      { query: async () => undefined },
      { subtaskId: 1, purpose: 'development', sessionKey: 'k' },
    )).resolves.toEqual({ affectedRows: 0 })
  })

  it('falha no UPDATE de fechamento impede o upsert (nenhuma sessão nova registrada)', async () => {
    const boom = new Error('deadlock no fechamento')
    const query = vi.fn(async () => { throw boom })

    await expect(registerAgentSession({ query }, {
      subtaskId: 2109, agentId: 'dev-agent', model: 'x', sessionKey: successorKey,
      runtimeSessionId: 'rt', purpose: 'development',
    })).rejects.toBe(boom)
    expect(query).toHaveBeenCalledTimes(1)
    expect(query.mock.calls[0]![0]).toMatch(/UPDATE motor_agent_sessions/)
  })

  it('falha no INSERT propaga para o chamador (base do rollback do caso e)', async () => {
    const boom = new Error('Data too long for column \'agent_id\'')
    const { calls } = fakeConnection()
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params })
      if (/^INSERT/.test(sql.trim())) throw boom
      return [{ affectedRows: 1 }]
    })

    await expect(registerAgentSession({ query }, {
      subtaskId: 2109, agentId: 'dev-agent', model: 'x', sessionKey: successorKey,
      runtimeSessionId: 'rt', purpose: 'development',
    })).rejects.toBe(boom)
    // O fechamento chegou a ser emitido — por isso a transação do chamador é
    // obrigatória: sem commit, o rollback desfaz o close junto (coberto no
    // teste MySQL real de transação/rollback).
    expect(calls).toHaveLength(2)
  })
})
