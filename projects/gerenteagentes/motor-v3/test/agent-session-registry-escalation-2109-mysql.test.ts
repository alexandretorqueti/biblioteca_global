// @vitest-environment node
// ---------------------------------------------------------------------------
// task-p2-1273 (subtarefa 2) — regressão MySQL REAL do fechamento da sessão
// anterior ao escalar de modelo (incidente 2026-12-11, subtarefa 2109 / tarefa
// 1268: sessões 3305/3306/3307 todas `active`, closed_at NULL).
//
// Padrão mysql-regression-support: database scratch isolada
// (motor_v3_scratch<x>), DDL fiel de `motor_agent_sessions` via
// `applyAgentSessionsScratchSchema`, falha ALTO sem MySQL (sem skip
// silencioso). O cenário central reproduz o incidente com o padrão ANTIGO do
// runner (INSERTs diretos, sem helper → 3 sessões active da mesma subtarefa —
// exatamente o estado que o código pré-fix deixava persistir) e então registra
// a sucessora via `registerAgentSession`: contra o código antigo a asserção
// final (`activeCount == 1` + anteriores `closed` com `closed_at`) FALHA; com o
// fix passa.
//
// Casos da especificação:
//  central — escalada fecha a anterior (closed+closed_at+close_reason), nova active;
//  (a) re-registro na MESMA chave reativa sem fechar (upsert);
//  (b) sessão active de OUTRA subtarefa não é fechada;
//  (c) sessão purpose='review' da mesma subtarefa não é fechada;
//  (d) baseline_fix fecha apenas anteriores baseline_fix;
//  (e) transação do chamador: INSERT que falha + rollback não deixa a anterior fechada.
// ---------------------------------------------------------------------------
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import {
  SUPERSEDED_BY_PREFIX,
  registerAgentSession,
} from '../src/execution/AgentSessionRegistry.js'
import {
  applyAgentSessionsScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()
let database = ''
let admin: import('mysql2/promise').Connection | null = null
let pool: Pool | null = null

interface SessionRow extends RowDataPacket {
  session_key: string
  subtarefa_id: number
  purpose: string
  status: string
  closed_at: string | null
  close_reason: string | null
  runtime_session_id: string | null
}

async function sessionRow(sessionKey: string): Promise<SessionRow | undefined> {
  const [rows] = await pool!.query<SessionRow[]>(
    `SELECT session_key, subtarefa_id, purpose, status, closed_at, close_reason, runtime_session_id
       FROM motor_agent_sessions WHERE session_key=?`,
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

/**
 * INSERT cru no padrão ANTIGO do runner (sem helper): usado para semear o
 * estado zumbi do incidente 2109 e sessões de propósitos não geridos pelo
 * registro (review).
 */
async function seedLegacyActiveSession(input: {
  subtaskId: number; sessionKey: string; model: string; purpose?: string; agentId?: string
}): Promise<void> {
  await pool!.query(
    `INSERT INTO motor_agent_sessions
      (subtarefa_id, agent_id, model, session_key, runtime_session_id, status, purpose, opened_at, last_activity_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, NOW(), NOW())`,
    [input.subtaskId, input.agentId ?? 'dev-agent', input.model, input.sessionKey,
      `rt-${input.sessionKey}`, input.purpose ?? 'development'],
  )
}

describe('AgentSessionRegistry — escalada 2109 fecha a sessão anterior (MySQL real)', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    await applyAgentSessionsScratchSchema(pool)
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('cenário central (incidente 2109): 3 sessões active legadas + sucessora via helper → anteriores closed (closed_at/close_reason), sucessora active, ≤1 active', async () => {
    const subtaskId = 2109
    const legacyKeys = [
      'dev-qwen4-max-1268-s2109',
      'dev-gpt-5.6-sol-1268-s2109',
      'dev-gpt-5.6-terra-1268-s2109',
    ]
    // Estado deixado pelo código ANTIGO: INSERTs diretos encadeados (escalada
    // de modelo sem fechamento) → 2+ sessões active da mesma subtarefa. Contra
    // o código antigo este é o resultado persistido (a asserção abaixo de
    // activeCount==1 após a sucessora é a que falhava).
    for (const [index, key] of legacyKeys.entries()) {
      await seedLegacyActiveSession({ subtaskId, sessionKey: key, model: `m${index}` })
    }
    expect(await activeCount(subtaskId, 'development')).toBe(3)

    const successorKey = 'dev-deepseek-v4-pro-1268-s2109'
    await registerAgentSession(pool!, {
      subtaskId, agentId: 'dev-agent', model: 'deepseek-v4-pro',
      sessionKey: successorKey, runtimeSessionId: 'rt-3307', purpose: 'development',
    })

    for (const key of legacyKeys) {
      const row = await sessionRow(key)
      expect(row, `sessão legada ${key}`).toMatchObject({ status: 'closed', purpose: 'development' })
      expect(row!.closed_at).not.toBeNull()
      expect(row!.close_reason).toBe(`${SUPERSEDED_BY_PREFIX}${successorKey}`)
    }
    const successor = await sessionRow(successorKey)
    expect(successor).toMatchObject({ status: 'active', purpose: 'development' })
    expect(successor!.closed_at).toBeNull()
    expect(successor!.close_reason).toBeNull()
    expect(await activeCount(subtaskId, 'development')).toBe(1)
  })

  it('caso (a): re-registro na MESMA session_key reativa/upsert sem fechar; e a ativa corrente sobrevive ao próprio retry', async () => {
    const subtaskId = 2201
    const key = 'dev-gpt-5.6-sol-1268-s2201'

    // Retry na chave ativa (re-brief): continua active, closed_at NULL, runtime atualizado.
    await registerAgentSession(pool!, { subtaskId, agentId: 'dev-agent', model: 'gpt-5.6-sol', sessionKey: key, runtimeSessionId: 'rt-a', purpose: 'development' })
    await registerAgentSession(pool!, { subtaskId, agentId: 'dev-agent', model: 'gpt-5.6-sol', sessionKey: key, runtimeSessionId: 'rt-b', purpose: 'development' })
    const retried = await sessionRow(key)
    expect(retried).toMatchObject({ status: 'active', runtime_session_id: 'rt-b' })
    expect(retried!.closed_at).toBeNull()
    expect(retried!.close_reason).toBeNull()
    expect(await activeCount(subtaskId, 'development')).toBe(1)

    // Re-registro de chave FECHADA anteriormente (mesma linha, upsert): reativa
    // limpando closed_at/close_reason — sem criar linha nova.
    await registerAgentSession(pool!, { subtaskId, agentId: 'dev-agent', model: 'deepseek-v4-pro', sessionKey: 'dev-deepseek-1268-s2201', runtimeSessionId: 'rt-c', purpose: 'development' })
    expect(await sessionRow(key)).toMatchObject({ status: 'closed' })
    await registerAgentSession(pool!, { subtaskId, agentId: 'dev-agent', model: 'gpt-5.6-sol', sessionKey: key, runtimeSessionId: 'rt-d', purpose: 'development' })
    const reactivated = await sessionRow(key)
    expect(reactivated).toMatchObject({ status: 'active', runtime_session_id: 'rt-d' })
    expect(reactivated!.closed_at).toBeNull()
    expect(reactivated!.close_reason).toBeNull()
    expect(await activeCount(subtaskId, 'development')).toBe(1)
  })

  it('caso (b): sessão active de OUTRA subtarefa não é tocada pela escalada', async () => {
    const otherKey = 'dev-qwen4-max-1268-s2302'
    await seedLegacyActiveSession({ subtaskId: 2302, sessionKey: otherKey, model: 'qwen4-max' })

    await registerAgentSession(pool!, { subtaskId: 2301, agentId: 'dev-agent', model: 'qwen4-max', sessionKey: 'dev-qwen4-max-1268-s2301', runtimeSessionId: 'rt-1', purpose: 'development' })
    await registerAgentSession(pool!, { subtaskId: 2301, agentId: 'dev-agent', model: 'deepseek-v4-pro', sessionKey: 'dev-deepseek-1268-s2301', runtimeSessionId: 'rt-2', purpose: 'development' })

    expect(await sessionRow(otherKey)).toMatchObject({ status: 'active' })
    const untouched = await sessionRow(otherKey)
    expect(untouched!.closed_at).toBeNull()
    expect(untouched!.close_reason).toBeNull()
    expect(await activeCount(2302, 'development')).toBe(1)
  })

  it('caso (c): sessão purpose=review active da MESMA subtarefa não é fechada pela escalada development', async () => {
    const subtaskId = 2303
    const reviewKey = `review-1268-s${subtaskId}-r1`
    await seedLegacyActiveSession({ subtaskId, sessionKey: reviewKey, model: 'gpt-5.6-sol', purpose: 'review', agentId: 'review-agent' })
    await seedLegacyActiveSession({ subtaskId, sessionKey: 'dev-qwen4-max-1268-s2303', model: 'qwen4-max' })

    await registerAgentSession(pool!, { subtaskId, agentId: 'dev-agent', model: 'deepseek-v4-pro', sessionKey: 'dev-deepseek-1268-s2303', runtimeSessionId: 'rt-2', purpose: 'development' })

    expect(await sessionRow(reviewKey)).toMatchObject({ status: 'active', purpose: 'review' })
    const review = await sessionRow(reviewKey)
    expect(review!.closed_at).toBeNull()
    expect(await activeCount(subtaskId, 'review')).toBe(1)
    expect(await activeCount(subtaskId, 'development')).toBe(1)
  })

  it('caso (d): escalada baseline_fix fecha apenas as anteriores baseline_fix (development/review intactos)', async () => {
    const subtaskId = 2304
    await seedLegacyActiveSession({ subtaskId, sessionKey: 'dev-qwen4-max-1268-s2304', model: 'qwen4-max' })
    await seedLegacyActiveSession({ subtaskId, sessionKey: `review-1268-s${subtaskId}-r1`, model: 'gpt-5.6-sol', purpose: 'review', agentId: 'review-agent' })
    await seedLegacyActiveSession({
      subtaskId, sessionKey: 'analysis-baseline-fix-gpt-5.6-sol-1268-s2304',
      model: 'gpt-5.6-sol', purpose: 'baseline_fix',
    })

    await registerAgentSession(pool!, { subtaskId, agentId: 'dev-agent', model: 'deepseek-v4-pro', sessionKey: 'analysis-baseline-fix-deepseek-1268-s2304', runtimeSessionId: 'rt-b1', purpose: 'baseline_fix' })

    const oldBaseline = await sessionRow('analysis-baseline-fix-gpt-5.6-sol-1268-s2304')
    expect(oldBaseline).toMatchObject({ status: 'closed', purpose: 'baseline_fix' })
    expect(oldBaseline!.closed_at).not.toBeNull()
    expect(oldBaseline!.close_reason).toBe(`${SUPERSEDED_BY_PREFIX}analysis-baseline-fix-deepseek-1268-s2304`)
    expect(await sessionRow('dev-qwen4-max-1268-s2304')).toMatchObject({ status: 'active', purpose: 'development' })
    expect(await sessionRow(`review-1268-s${subtaskId}-r1`)).toMatchObject({ status: 'active', purpose: 'review' })
    expect(await sessionRow('analysis-baseline-fix-deepseek-1268-s2304')).toMatchObject({ status: 'active', purpose: 'baseline_fix' })
    expect(await activeCount(subtaskId, 'baseline_fix')).toBe(1)
    expect(await activeCount(subtaskId, 'development')).toBe(1)
  })

  it('caso (e): INSERT do upsert falha dentro da transação do chamador → rollback não deixa a anterior fechada', async () => {
    const subtaskId = 2305
    const previousKey = 'dev-qwen4-35b-1268-s2305'
    await registerAgentSession(pool!, { subtaskId, agentId: 'dev-agent', model: 'qwen4-35b', sessionKey: previousKey, runtimeSessionId: 'rt-old', purpose: 'development' })

    const connection = await pool!.getConnection()
    try {
      await connection.beginTransaction()
      // agent_id com 120 chars estoura varchar(100): o INSERT (2º statement)
      // falha DEPOIS do UPDATE de fechamento ter sido emitido na transação.
      await expect(registerAgentSession(connection, {
        subtaskId,
        agentId: 'x'.repeat(120),
        model: 'deepseek-v4-pro',
        sessionKey: 'dev-deepseek-1268-s2305',
        runtimeSessionId: 'rt-new',
        purpose: 'development',
      })).rejects.toThrow(/Data too long|too long/i)
      await connection.rollback()
    } finally {
      connection.release()
    }

    // Sem commit, o fechamento não pode ter sobrevivido.
    const previous = await sessionRow(previousKey)
    expect(previous).toMatchObject({ status: 'active', closed_at: null, close_reason: null })
    // E a linha da sucessora não foi criada.
    expect(await sessionRow('dev-deepseek-1268-s2305')).toBeUndefined()
    expect(await activeCount(subtaskId, 'development')).toBe(1)
  })
})
