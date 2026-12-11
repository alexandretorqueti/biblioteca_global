// @vitest-environment node
// ---------------------------------------------------------------------------
// task-p2-1273 (subtarefa 1) — regressão do fechamento da sessão DEV anterior
// ao escalar de modelo (incidente 2026-12-11, subtarefa 2109 / tarefa 1268:
// sessões 3305/3306/3307 todas `active`, closed_at NULL).
//
// Metade estática (sem MySQL): contrato do helper `registerAgentSession` —
// UPDATE de fechamento ANTES do upsert, na MESMA conexão/porta, com o filtro
// `session_key <> ?` (retry na mesma chave não fecha a linha reativada) e
// close_reason 'superseded_by:<sucessora>' limitado a varchar(100).
//
// Metade MySQL real (suíte de ambiente, padrão mysql-regression-support):
// escalada fechando a anterior, invariant "≤1 active por (subtarefa, purpose)",
// isolamento por subtarefa/purpose (review intocada), baseline_fix com o mesmo
// padrão, múltiplas ativas zumbis (cenário 2109) e atomicidade com a
// transação do chamador (rollback desfaz fechamento + insert).
// ---------------------------------------------------------------------------
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import {
  buildSupersededCloseReason,
  closeSupersededAgentSessions,
  registerAgentSession,
  CLOSE_REASON_MAX_CHARS,
  SUPERSEDED_BY_PREFIX,
} from '../src/execution/AgentSessionRegistry.js'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

// DDL fiel de `motor_agent_sessions` (SHOW CREATE TABLE na base real do motor,
// 2026-12-11; AUTO_INCREMENT de runtime removido). A tabela não tem FK física.
const MOTOR_AGENT_SESSIONS_DDL = `CREATE TABLE \`motor_agent_sessions\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`subtarefa_id\` bigint unsigned NOT NULL,
  \`agent_id\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`model\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`session_key\` varchar(300) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`runtime_session_id\` varchar(300) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`status\` varchar(30) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'active',
  \`purpose\` varchar(30) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'development',
  \`opened_at\` timestamp NOT NULL DEFAULT (now()),
  \`last_activity_at\` timestamp NOT NULL DEFAULT (now()),
  \`no_progress_touch_count\` int unsigned NOT NULL DEFAULT '0',
  \`completion_nudge_count\` int unsigned NOT NULL DEFAULT '0',
  \`completion_nudged_at\` timestamp NULL DEFAULT NULL,
  \`approved_at\` timestamp NULL DEFAULT NULL,
  \`closed_at\` timestamp NULL DEFAULT NULL,
  \`close_reason\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`tool_result_chars_total\` bigint unsigned DEFAULT NULL,
  \`estimated_prompt_tokens_max\` bigint unsigned DEFAULT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT (now()),
  \`updated_at\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`motor_agent_sessions_key_unique\` (\`session_key\`),
  KEY \`motor_agent_sessions_subtask_status_idx\` (\`subtarefa_id\`,\`status\`),
  KEY \`motor_agent_sessions_activity_idx\` (\`last_activity_at\`),
  KEY \`motor_agent_sessions_purpose_status_idx\` (\`purpose\`,\`status\`,\`subtarefa_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// ---------------------------------------------------------------------------
// Metade estática — ordem/parâmetros na porta `query` (sem MySQL)
// ---------------------------------------------------------------------------

describe('AgentSessionRegistry — contrato do helper (sem MySQL)', () => {
  it('fecha ANTES do upsert, na mesma connection, com purpose explícito e filtro session_key<>?', async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = []
    const db = {
      query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
        calls.push({ sql, params })
        return [{ affectedRows: 1 }]
      }),
    }

    await registerAgentSession(db, {
      subtaskId: 2109,
      agentId: 'dev-agent',
      model: 'qwen4-35b',
      sessionKey: 'dev-deepseek-v4-pro-1268-s2109',
      runtimeSessionId: 'rt-3',
      purpose: 'development',
    })

    expect(calls).toHaveLength(2)
    const [closeCall, insertCall] = calls
    expect(closeCall.sql.replace(/\s+/g, ' ').trim()).toMatch(/^UPDATE motor_agent_sessions/)
    expect(closeCall.sql).toContain("status='closed'")
    expect(closeCall.sql).toContain('closed_at=NOW()')
    expect(closeCall.sql).toContain('session_key<>?')
    // close_reason auditável identificando a sucessora + chave nova no filtro.
    expect(closeCall.params).toEqual([
      `${SUPERSEDED_BY_PREFIX}dev-deepseek-v4-pro-1268-s2109`, 2109, 'development', 'dev-deepseek-v4-pro-1268-s2109',
    ])
    const normalizedInsert = insertCall!.sql.replace(/\s+/g, ' ').trim()
    expect(normalizedInsert).toMatch(/^INSERT INTO motor_agent_sessions/)
    expect(normalizedInsert).toContain('ON DUPLICATE KEY UPDATE')
    expect(normalizedInsert).toContain('purpose')
    expect(insertCall!.params).toEqual([2109, 'dev-agent', 'qwen4-35b', 'dev-deepseek-v4-pro-1268-s2109', 'rt-3', 'development'])
  })

  it('baseline_fix propaga o próprio purpose no fechamento e no upsert', async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = []
    const db = { query: vi.fn(async (sql: string, params: readonly unknown[] = []) => { calls.push({ sql, params }); return [{ affectedRows: 0 }] }) }

    await registerAgentSession(db, {
      subtaskId: 42, agentId: 'dev-agent', model: 'gpt-5.6-sol',
      sessionKey: 'analysis-baseline-fix-gpt-5.6-sol-99-s42', runtimeSessionId: 'rt-1', purpose: 'baseline_fix',
    })

    expect(calls[0]!.params).toContain('baseline_fix')
    expect(calls[1]!.params).toContain('baseline_fix')
  })

  it('close_reason identifica a sucessora e respeita varchar(100) sem partir code point', () => {
    const short = buildSupersededCloseReason('dev-qwen4-35b-1268-s2109')
    expect(short).toBe(`${SUPERSEDED_BY_PREFIX}dev-qwen4-35b-1268-s2109`)

    const long = buildSupersededCloseReason(`dev-${'-mode'.repeat(80)}-1268-s2109`)
    expect(Array.from(long).length).toBeLessThanOrEqual(CLOSE_REASON_MAX_CHARS)
    expect(long.startsWith(SUPERSEDED_BY_PREFIX)).toBe(true)
  })

  it('closeSupersededAgentSessions reporta affectedRows no formato mysql2', async () => {
    const db = { query: vi.fn(async () => [{ affectedRows: 2 }, []]) }
    const result = await closeSupersededAgentSessions(db, { subtaskId: 1, purpose: 'development', sessionKey: 'dev-x-1-s1' })
    expect(result.affectedRows).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// Metade MySQL real — suíte de ambiente (falha alto sem MySQL, sem skip)
// ---------------------------------------------------------------------------

const env = resolveMotorMySqlEnv()
let database = ''
let admin: import('mysql2/promise').Connection | null = null
let pool: Pool | null = null

interface SessionRow extends RowDataPacket {
  session_key: string
  status: string
  purpose: string
  closed_at: string | null
  close_reason: string | null
}

async function sessionRow(sessionKey: string): Promise<SessionRow | undefined> {
  const [rows] = await pool!.query<SessionRow[]>(
    'SELECT session_key, status, purpose, closed_at, close_reason FROM motor_agent_sessions WHERE session_key=?',
    [sessionKey],
  )
  return rows[0]
}

async function activeCount(subtaskId: number, purpose: string): Promise<number> {
  const [rows] = await pool!.query<RowDataPacket[]>(
    "SELECT COUNT(*) AS n FROM motor_agent_sessions WHERE subtarefa_id=? AND purpose=? AND status='active'",
    [subtaskId, purpose],
  )
  return Number(rows[0]!.n)
}

async function seed(input: {
  subtaskId: number; sessionKey: string; model: string; purpose: string;
  status?: string; closedAt?: boolean; closeReason?: string;
}): Promise<void> {
  await pool!.query(
    `INSERT INTO motor_agent_sessions
      (subtarefa_id, agent_id, model, session_key, runtime_session_id, status, purpose, opened_at, last_activity_at,
       closed_at, close_reason)
     VALUES (?, 'dev-agent', ?, ?, ?, ?, ?, NOW(), NOW(), ?, ?)`,
    [
      input.subtaskId, input.model, input.sessionKey, `rt-${input.sessionKey}`,
      input.status ?? 'active', input.purpose,
      input.closedAt ? new Date() : null, input.closeReason ?? null,
    ],
  )
}

describe('AgentSessionRegistry — escalada fecha a sessão anterior (MySQL real)', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    await pool.query(MOTOR_AGENT_SESSIONS_DDL)
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('1. escalada de modelo: sessão development anterior fica closed com closed_at e close_reason; a nova fica active', async () => {
    const keyOld = 'dev-qwen4-max-1268-s2109'
    const keyNew = 'dev-deepseek-v4-pro-1268-s2109'
    await registerAgentSession(pool!, { subtaskId: 2109, agentId: 'dev-agent', model: 'qwen4-max', sessionKey: keyOld, runtimeSessionId: 'rt-old', purpose: 'development' })
    await registerAgentSession(pool!, { subtaskId: 2109, agentId: 'dev-agent', model: 'deepseek-v4-pro', sessionKey: keyNew, runtimeSessionId: 'rt-new', purpose: 'development' })

    const old = await sessionRow(keyOld)
    expect(old).toMatchObject({ status: 'closed', purpose: 'development' })
    expect(old!.closed_at).not.toBeNull()
    expect(old!.close_reason).toBe(`${SUPERSEDED_BY_PREFIX}${keyNew}`)

    const next = await sessionRow(keyNew)
    expect(next).toMatchObject({ status: 'active', purpose: 'development' })
    expect(next!.closed_at).toBeNull()
    expect(next!.close_reason).toBeNull()

    // Invariant: no máximo 1 active por (subtarefa, purpose).
    expect(await activeCount(2109, 'development')).toBe(1)
  })

  it('2. retry/re-brief na MESMA session_key reativa a mesma linha sem fechá-la (filtro session_key<>?)', async () => {
    const key = 'dev-gpt-5.6-sol-1268-s2110'
    await registerAgentSession(pool!, { subtaskId: 2110, agentId: 'dev-agent', model: 'gpt-5.6-sol', sessionKey: key, runtimeSessionId: 'rt-a', purpose: 'development' })
    await registerAgentSession(pool!, { subtaskId: 2110, agentId: 'dev-agent', model: 'gpt-5.6-sol', sessionKey: key, runtimeSessionId: 'rt-b', purpose: 'development' })

    const row = await sessionRow(key)
    expect(row).toMatchObject({ status: 'active' })
    expect(row!.closed_at).toBeNull()
    expect(row!.close_reason).toBeNull()
    expect(await activeCount(2110, 'development')).toBe(1)

    const [runtimeRows] = await pool!.query<RowDataPacket[]>(
      'SELECT runtime_session_id FROM motor_agent_sessions WHERE session_key=?', [key],
    )
    expect(runtimeRows[0]!.runtime_session_id).toBe('rt-b')
  })

  it('3. baseline_fix aplica o mesmo padrão; sessões development/review e de outra subtarefa não são tocadas', async () => {
    await seed({ subtaskId: 2111, sessionKey: 'dev-gpt-5.6-terra-1268-s2111', model: 'gpt-5.6-terra', purpose: 'development' })
    await seed({ subtaskId: 2111, sessionKey: 'review-1268-s2111-r1', model: 'gpt-5.6-sol', purpose: 'review' })
    await seed({ subtaskId: 2112, sessionKey: 'dev-gpt-5.6-terra-1268-s2112', model: 'gpt-5.6-terra', purpose: 'development' })
    await registerAgentSession(pool!, { subtaskId: 2111, agentId: 'dev-agent', model: 'qwen4-max', sessionKey: 'analysis-baseline-fix-qwen4-max-1268-s2111', runtimeSessionId: 'rt-b1', purpose: 'baseline_fix' })

    // development active da MESMA subtarefa permanece intacta (purpose distinto).
    expect(await sessionRow('dev-gpt-5.6-terra-1268-s2111')).toMatchObject({ status: 'active' })
    // review intacta.
    expect(await sessionRow('review-1268-s2111-r1')).toMatchObject({ status: 'active' })
    // outra subtarefa intacta.
    expect(await sessionRow('dev-gpt-5.6-terra-1268-s2112')).toMatchObject({ status: 'active' })
    // baseline_fix nova active.
    expect(await sessionRow('analysis-baseline-fix-qwen4-max-1268-s2111')).toMatchObject({ status: 'active', purpose: 'baseline_fix' })

    // Escalada do baseline (nova chave) fecha só a baseline_fix anterior.
    await registerAgentSession(pool!, { subtaskId: 2111, agentId: 'dev-agent', model: 'deepseek-v4-pro', sessionKey: 'analysis-baseline-fix-deepseek-1268-s2111', runtimeSessionId: 'rt-b2', purpose: 'baseline_fix' })
    const oldBaseline = await sessionRow('analysis-baseline-fix-qwen4-max-1268-s2111')
    expect(oldBaseline).toMatchObject({ status: 'closed' })
    expect(oldBaseline!.closed_at).not.toBeNull()
    expect(oldBaseline!.close_reason).toBe(`${SUPERSEDED_BY_PREFIX}analysis-baseline-fix-deepseek-1268-s2111`.slice(0, CLOSE_REASON_MAX_CHARS))
    expect(await activeCount(2111, 'baseline_fix')).toBe(1)
    expect(await activeCount(2111, 'development')).toBe(1)
    expect(await sessionRow('dev-gpt-5.6-terra-1268-s2111')).toMatchObject({ status: 'active' })
  })

  it('4. cenário 2109: múltiplas ativas zumbis — o registro da sucessora fecha todas as anteriores', async () => {
    const subtaskId = 2113
    const keys = ['dev-qwen4-max-1268-s2113', 'dev-gpt-5.6-sol-1268-s2113', 'dev-gpt-5.6-terra-1268-s2113']
    for (const [index, key] of keys.entries()) {
      await seed({ subtaskId, sessionKey: key, model: `m${index}`, purpose: 'development' })
    }
    expect(await activeCount(subtaskId, 'development')).toBe(3)

    await registerAgentSession(pool!, { subtaskId, agentId: 'dev-agent', model: 'deepseek-v4-pro', sessionKey: 'dev-deepseek-v4-pro-1268-s2113', runtimeSessionId: 'rt-x', purpose: 'development' })

    expect(await activeCount(subtaskId, 'development')).toBe(1)
    for (const key of keys) {
      const row = await sessionRow(key)
      expect(row!.status).toBe('closed')
      expect(row!.closed_at).not.toBeNull()
      expect(row!.close_reason).toBe(`${SUPERSEDED_BY_PREFIX}dev-deepseek-v4-pro-1268-s2113`)
    }
  })

  it('5. fechamento participa da transação do chamador: rollback desfaz close + insert juntos', async () => {
    const subtaskId = 2114
    const keyOld = 'dev-qwen4-35b-1268-s2114'
    await registerAgentSession(pool!, { subtaskId, agentId: 'dev-agent', model: 'qwen4-35b', sessionKey: keyOld, runtimeSessionId: 'rt-old', purpose: 'development' })

    const connection = await pool!.getConnection()
    try {
      await connection.beginTransaction()
      await registerAgentSession(connection, { subtaskId, agentId: 'dev-agent', model: 'gpt-5.6-sol', sessionKey: 'dev-gpt-5.6-sol-1268-s2114', runtimeSessionId: 'rt-new', purpose: 'development' })
      // Dentro da transação não confirmada já vale o invariant.
      const [pendingRows] = await connection.query<RowDataPacket[]>(
        "SELECT COUNT(*) AS n FROM motor_agent_sessions WHERE subtarefa_id=? AND status='active'", [subtaskId],
      )
      expect(Number(pendingRows[0]!.n)).toBe(1)
      await connection.rollback()
    } finally {
      connection.release()
    }

    // Rollback não pode ter fechado a sessão anterior nem gravado a nova.
    expect(await sessionRow(keyOld)).toMatchObject({ status: 'active', closed_at: null })
    expect(await sessionRow('dev-gpt-5.6-sol-1268-s2114')).toBeUndefined()
  })
})
