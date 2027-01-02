// @vitest-environment node
/**
 * Subtarefa 2 (postdeploy-de7810db-1464-high): regressão COM CONSTRAINT REAL do
 * MySQL para a classe "gate corrigido num ponto, irmãos esquecidos" nos caminhos
 * de reemissão DEPLOY_BATCH_SUCCEEDED do PostDeployVerifier.
 *
 * O bug original: reagendamentos (wallExtend/retry/handoff) reutilizavam a âncora
 * da mensagem consumida (`correlationId = message.correlationId ?? messageId`),
 * colidindo com a linha JÁ PUBLICADA na chave única lógica
 * motor_outbox_logical_key_unique(type, task_id, correlation_id). O INSERT virava
 * no-op silencioso (`ON DUPLICATE KEY UPDATE message_id = message_id`) e o
 * reagendamento era descartado. Os mocks em memória dos suites R1/R3/subtask4 não
 * aplicam essa constraint — por isso este harness roda contra scratch MySQL real.
 *
 * Cobre o MECANISMO das correções desta subtarefa via API pública real:
 *   - insertOutboxMessage(...) sobre pool scratch (constraint UNIQUE aplicada);
 *   - postDeployWallExtendCorrelationAnchor / postDeployRetryCorrelationAnchor;
 *   - POSTDEPLOY_WALL_EXTEND_PREFIX.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { applyScratchSchema, createScratchDatabase, createScratchPool, dropScratchDatabase, resolveMotorMySqlEnv } from './mysql-regression-support.js'
import type { MotorMySqlEnv } from './mysql-regression-support.js'
import { insertOutboxMessage } from '../src/queue/outboxInsert.js'
import { createQueueMessage } from '../src/queue/index.js'
import { POSTDEPLOY_WALL_EXTEND_PREFIX, postDeployRetryCorrelationAnchor, postDeployWallExtendCorrelationAnchor } from '../src/monitor/PostDeployVerifier.js'

const BATCH = 'batch-anclas-sub2-1464'
const TASK_ID = 'task-p2-1464'
/** Âncora da mensagem ORIGINAL consumida (o que os caminhos antigos reutilizavam). */
const CONSUMED_ANCHOR = `${BATCH}-consumed-msg-anchor`

interface OutboxRow {
  id: number
  message_id: string
  correlation_id: string | null
  status: 'pending' | 'published'
}

async function rowsFor(correlationId: string): Promise<OutboxRow[]> {
  const [rows] = await POOL.query<Array<OutboxRow>>(
    `SELECT id, message_id, correlation_id, status FROM motor_outbox WHERE task_id = ? AND correlation_id = ? ORDER BY id`,
    [TASK_ID, correlationId],
  )
  return rows
}

let env: MotorMySqlEnv
let scratch: { database: string; admin: import('mysql2/promise').Connection } | null = null
let POOL!: Pool

beforeAll(async () => {
  env = resolveMotorMySqlEnv()
  scratch = await createScratchDatabase(env)
  POOL = createScratchPool(env, scratch.database)
  await applyScratchSchema(POOL) // inclui motor_outbox com as duas UNIQUE keys reais.

  // Linha ORIGINAL publicada — o estado de produção que causava a colisão.
  await insertOutboxMessage(POOL, createQueueMessage({
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: TASK_ID,
    executionId: 'exec-consumed-original',
    payload: { batchId: BATCH },
    correlationId: CONSUMED_ANCHOR,
  }), 'motor.postdeploy')
  await POOL.query(`UPDATE motor_outbox SET status = 'published' WHERE task_id = ? AND correlation_id = ?`, [TASK_ID, CONSUMED_ANCHOR])
})

afterAll(async () => {
  if (scratch) await dropScratchDatabase(scratch.admin, scratch.database)
})

describe('reemissão DEPLOY_BATCH_SUCCEEDED — âncoras próprias vs constraint real (subtarefa 2)', () => {
  it('âncoras novas são determinísticas por fase/batch e distintas da mensagem consumida', () => {
    const wallA = postDeployWallExtendCorrelationAnchor(BATCH)
    const wallB = postDeployWallExtendCorrelationAnchor(BATCH)
    const retryA = postDeployRetryCorrelationAnchor(BATCH)
    expect(wallA).toBe(wallB) // estável entre chamadas do mesmo batch.
    expect(retryA).not.toBe(wallA) // fases diferentes nunca colidem entre si.
    expect(wallA.startsWith(POSTDEPLOY_WALL_EXTEND_PREFIX)).toBe(true)
    for (const anchor of [wallA, retryA]) {
      expect(anchor).not.toContain(CONSUMED_ANCHOR.slice(-8)) // não deriva da consumida.
      expect(anchor.length).toBeLessThanOrEqual(190) // cabe na coluna correlation_id varchar(200) com caudas curtas.
    }
  })

  it('REEMISSÃO COM ÂNCORA PRÓPRIA cria NOVA linha pendente sem tocar a original publicada', async () => {
    const before = await rowsFor(CONSUMED_ANCHOR)
    expect(before).toHaveLength(1)
    expect(before[0]!.status).toBe('published')

    const reemitCorrelation = `${postDeployWallExtendCorrelationAnchor(BATCH)}e2` // padrão corrigido: âncora própria + cauda por ciclo.
    await insertOutboxMessage(POOL, createQueueMessage({
      type: 'DEPLOY_BATCH_SUCCEEDED',
      taskId: TASK_ID,
      executionId: 'exec-wall-extend-e2',
      payload: { batchId: BATCH, retry: true, wallExtend: true },
      correlationId: reemitCorrelation,
    }), 'motor.postdeploy')

    const reemitted = await rowsFor(reemitCorrelation)
    expect(reemitted).toHaveLength(1) // o reagendamento EXISTE (não virou no-op).
    expect(reemitted[0]!.status).toBe('pending')

    const after = await rowsFor(CONSUMED_ANCHOR)
    expect(after).toEqual(before) // linha original intacta — mesmo id/message_id/status.
  })

  it('ciclo EQUIVALENTE converge na mesma tupla (rearm idempotente), sem duplicar nem corromper a linha', async () => {
    const corr = `${postDeployWallExtendCorrelationAnchor(BATCH)}e2`
    const first = await rowsFor(corr)
    expect(first).toHaveLength(1)

    // Segunda chamada do MESMO ciclo (ex.: duplo claim/retry concorrente): outra
    // mensagem nova colide de propósito nesta chave e cai no ON DUPLICATE — mas a
    // linha existente permanece íntegra (message_id preservado), não some nem vira lixo.
    await insertOutboxMessage(POOL, createQueueMessage({
      type: 'DEPLOY_BATCH_SUCCEEDED',
      taskId: TASK_ID,
      executionId: 'exec-wall-extend-e2-dup',
      payload: { batchId: BATCH, retry: true, wallExtend: true },
      correlationId: corr,
    }), 'motor.postdeploy')

    const after = await rowsFor(corr)
    expect(after).toHaveLength(1)
    expect(after[0]!.id).toBe(first[0]!.id)
    expect(after[0]!.message_id).toBe(first[0]!.message_id) // UPDATE message_id=message_id preserva o primeiro writer.
  })

  it('ciclos DISTINTOS produzem chaves distintas (cada nível de parede é um reagendamento próprio)', async () => {
    const e3 = `${postDeployWallExtendCorrelationAnchor(BATCH)}e3`
    await insertOutboxMessage(POOL, createQueueMessage({
      type: 'DEPLOY_BATCH_SUCCEEDED',
      taskId: TASK_ID,
      executionId: 'exec-wall-extend-e3',
      payload: { batchId: BATCH, retry: true, wallExtend: true },
      correlationId: e3,
    }), 'motor.postdeploy')

    const r2 = `${postDeployRetryCorrelationAnchor(BATCH)}r2`
    await insertOutboxMessage(POOL, createQueueMessage({
      type: 'DEPLOY_BATCH_SUCCEEDED',
      taskId: TASK_ID,
      executionId: 'exec-retry-r2',
      payload: { batchId: BATCH, retry: true },
      correlationId: r2,
    }), 'motor.postdeploy')

    expect(await rowsFor(e3)).toHaveLength(1)
    expect(await rowsFor(r2)).toHaveLength(1) // retry técnico não colide com wall-extend nem entre fases.

    // Prova do bug ORIGINAL (regressão da classe): reutilizar a âncora da mensagem
    // consumida NO-OP SILENCIOSAMENTE contra a linha publicada — exatamente o que os
    // caminhos corrigidos desta subtarefa deixaram de fazer.
    await insertOutboxMessage(POOL, createQueueMessage({
      type: 'DEPLOY_BATCH_SUCCEEDED',
      taskId: TASK_ID,
      executionId: 'exec-old-bug-pattern',
      payload: { batchId: BATCH, retry: true },
      correlationId: CONSUMED_ANCHOR, // padrão antigo (message.correlationId ?? messageId).
    }), 'motor.postdeploy')
    const consumed = await rowsFor(CONSUMED_ANCHOR)
    expect(consumed).toHaveLength(1) // nenhuma nova linha: o descarte silencioso permanece demonstrável aqui como contraste.
  })
})
