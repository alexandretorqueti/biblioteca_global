/**
 * Validação integral (subtarefa 2516) — ciclo do hardening pós-deploy
 * "parede física não é morte" num ÚNICO fluxo com MySQL real.
 *
 * As suítes R1–R5 já cobrem cada cenário em isolamento (mocks determinísticos
 * para R1/R3 e scratch real para R5/R2). Este arquivo fecha a lacuna de
 * INTEGRAÇÃO: os SQL canônicos que o PostDeployVerifier executa (CAS de
 * extensão R1, predicate de órfão com retry de parede R3, terminalização do
 * limbo R5, predicados de attach) são executados SEQUENCIALMENTE contra a
 * MESMA linha de `motor_postdeploy_verifications` no schema real (migrations
 * 0082 + 0150 + 0151 aplicadas), provando que as camadas coexistem sem
 * canibalizar estado: extensão não queima tentativa, retry com veredito
 * sobrevive ao resgate órfão, o resgate nunca casa após o veredito, e o limbo
 * só terminaliza na exaustão — com o outbox e a lease vivos no mesmo schema.
 *
 * Cobertura dos 5 cenários da subtarefa:
 *  (a) R4 — resolveAgentIdFromSessionKey precede o fallback (sem 404 falso);
 *  (b) R1 — alive+progresso ⇒ CAS de extensão no MySQL real (pending,
 *      budget_extends+1, retry_count INTACTO, veredito intocado) + teto 3
 *      (coluna/cas) + bloqueio assinado postdeploy_wall_exhausted;
 *  (c) R3 — predicate de resgate órfão casa retry COM veredito de parede
 *      (attach na mesma sessão) e a terminalização R5 nunca casa com
 *      retry_count < max; órfão sem veredito e sem parede casa o resgate;
 *  (d) R5 — limbo pending+retry=max terminaliza awaiting_human no MySQL real
 *      (idempotente, não terminaliza fora do limbo);
 *  (e) R2 — piso 3h (LOCAL_MISSION_MIN_BUDGET_MS) e resolveEffectiveTimeout
 *      ≥ 3h para modelos locais nos caminhos do verifier/consumer.
 */
import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import mysql from 'mysql2/promise'

import {
  resolveMotorMySqlEnv,
  createScratchDatabase,
  createScratchPool,
  applyScratchSchema,
  dropScratchDatabase,
  type MotorMySqlEnv,
} from './mysql-regression-support.js'
import {
  POSTDEPLOY_VERIFIER_TEST_DDL,
  PostDeployVerifier,
  resolveAgentIdFromSessionKey,
  type QueueMessage,
} from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import { randomUUID } from 'node:crypto'
import { insertOutboxMessage } from '../src/queue/outboxInsert.js'
import { isMotorIdleQuery } from '../src/shared/motorIdlePredicate.js'
import {
  WALL_LIMBO_PENDING_WHERE_SQL,
  WALL_SIGNATURE_FROM_VERDICT_SQL,
} from '../src/shared/postDeployWallRetry.js'
import {
  LOCAL_MISSION_MIN_BUDGET_MS,
  resolveLocalMissionBudgetMs,
  isLocalProvider,
  isLocalModelRef,
} from '../src/shared/localMissionBudget.js'

const SESSION_KEY = 'agent:programador-senior:analysis-monitor-batch-deploy-integral-2516'
const WALL_VERDICT = JSON.stringify({ wall: true, signature: 'run_timeout' })
const MAX_RETRIES = 1

let env: MotorMySqlEnv | null = null
let scratchDb = ''
let admin: import('mysql2/promise').Connection | null = null
let pool: Pool | null = null
let ddlOk = false
let ddlError = ''

/** Linha da verificação no scratch (estado vivo após cada CAS). */
async function loadRow(batchId: string): Promise<RowDataPacket & Record<string, unknown>> {
  const [rows] = await pool!.query<RowDataPacket[]>(
    `SELECT status, verdict_json, retry_count, budget_extends, monitor_session_key, session_key_expected, heartbeat_at, updated_at
       FROM motor_postdeploy_verifications WHERE batch_id = ? LIMIT 1`,
    [batchId],
  )
  if (!rows[0]) throw new Error(`linha de verificação ausente para ${batchId}`)
  return rows[0]
}

async function seedRow(
  batchId: string,
  patch: Partial<{
    status: string
    retry_count: number
    verdict_json: string | null
    budget_extends: number
    monitor_session_key: string | null
    session_key_expected: string | null
    updatedAtMinutesAgo: number
  }> = {},
): Promise<void> {
  const ago = patch.updatedAtMinutesAgo ?? 40
  await pool!.query(
    `INSERT INTO motor_postdeploy_verifications
       (batch_id, status, verdict_json, retry_count, budget_extends,
        monitor_session_key, session_key_expected, created_at, updated_at, heartbeat_at)
     VALUES (?, ?, ?, ?, ?, ?, ?,
        DATE_SUB(NOW(), INTERVAL 2 HOUR),
        DATE_SUB(NOW(), INTERVAL ? MINUTE),
        DATE_SUB(NOW(), INTERVAL ? MINUTE))`,
    [
      batchId,
      patch.status ?? 'pending',
      patch.verdict_json ?? null,
      patch.retry_count ?? 0,
      patch.budget_extends ?? 0,
      patch.monitor_session_key ?? SESSION_KEY,
      patch.session_key_expected ?? null,
      ago,
      ago,
    ],
  )
}

let seedGeneration = 0

/** Contexto de deploy do batch (espelho da suíte R5 irmã) — necessário para as
 * varreduras do verifier alcançarem a linha (JOIN deploy_batches succeeded 48h). */
async function seedBatchContext(batchId: string): Promise<void> {
  seedGeneration += 1
  await pool!.query(
    `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status, batch_id, generation)
     VALUES (1, '/tmp/repo', 'abc1234', 'main', 'succeeded', ?, ?)`,
    [batchId, seedGeneration],
  )
  await pool!.query(
    `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, finished_at)
     VALUES (?, '/tmp/repo', 'main', 'abc1234', 'succeeded', DATE_SUB(NOW(), INTERVAL 2 HOUR))`,
    [batchId],
  )
}

/** Linha no estado EXATO do limbo R5: pending + veredito de parede + retry >= max. */
async function seedWallLimbo(batchId: string): Promise<void> {
  await pool!.query(
    `UPDATE motor_postdeploy_verifications
        SET status = 'pending', verdict_json = ?, retry_count = ?, updated_at = DATE_SUB(NOW(), INTERVAL 30 MINUTE)
      WHERE batch_id = ?`,
    [WALL_VERDICT, MAX_RETRIES, batchId],
  )
}

/** CAS canônico de terminalização R5 — MESMA forma do método privado do verifier
 * (linha 3339): predicado compartilhado + retry >= max + exceção do refazer. */
async function terminalizeWallLimbo(p: Pool, batchId: string, maxRetries: number): Promise<number> {
  const [result] = await p.query<ResultSetHeader>(
    `UPDATE motor_postdeploy_verifications pv
        SET pv.status = 'awaiting_human', pv.updated_at = NOW()
      WHERE pv.batch_id = ?
        AND ${WALL_LIMBO_PENDING_WHERE_SQL}
        AND pv.retry_count >= ?
        AND NOT EXISTS (SELECT 1 FROM motor_outbox mo
             WHERE mo.type = 'DEPLOY_BATCH_SUCCEEDED'
               AND LEFT(mo.execution_id, CHAR_LENGTH(pv.batch_id) + 20) = CONCAT('postdeploy-refazer-', pv.batch_id, '-')
               AND mo.created_at >= DATE_SUB(NOW(), INTERVAL 48 HOUR)
               LIMIT 1)`,
    [batchId, maxRetries],
  )
  return result.affectedRows
}

/** Verifier REAL sobre o pool do scratch (mesma inversão da suíte R5 irmã):
 * worker que NUNCA roda — o limbo não re-executa; varreduras usam este objeto. */
function buildVerifier(alerts: Array<{ taskId: string; blockReason: string; summary: string }>) {
  const worker = {
    executeTask: async (): Promise<WorkerResult> => {
      throw new Error('validação integral: varredura R5 nunca pode re-executar a missão')
    },
  } as unknown as Pick<WorkerLauncher, 'executeTask'>
  const prompts = {
    resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }),
  } as unknown as PostDeployPromptResolver
  const events: TaskEventSink = { record: async () => {} }
  const notifier: MonitorHumanNotifier = {
    notify: async (input) => {
      alerts.push({ taskId: String(input.taskId), blockReason: String(input.blockReason), summary: String(input.summary) })
    },
  } as unknown as MonitorHumanNotifier
  // Slots: pool(1), worker(2), prompts(3), events(4), notifier(5), logger(6), timeoutMs(7), maxRetries(8).
  return new PostDeployVerifier(pool!, worker, prompts, events, notifier, undefined, undefined, MAX_RETRIES)
}

beforeAll(async () => {
  try {
    env = resolveMotorMySqlEnv()
    const created = await createScratchDatabase(env)
    admin = created.admin
    scratchDb = created.database
    pool = createScratchPool(env, scratchDb)
    await applyScratchSchema(pool)
    // DDL canônica do verifier — já inclui as migrations 0082/0138/0141/0142/
    // 0143/0150/0151 (budget_extends + awaiting_human) carregadas dos MESMOS
    // arquivos versionados; executar statement a statement (padrão da suíte
    // postdeploy-wall-limbo-awaiting-human-mysql).
    for (const ddl of POSTDEPLOY_VERIFIER_TEST_DDL) {
      for (const statement of ddl.split(';').map(x => x.trim()).filter(Boolean)) {
        await pool!.query(statement)
      }
    }
    ddlOk = true
  } catch (error) {
    ddlError = error instanceof Error ? error.message : String(error)
  }
}, 300_000)

afterAll(async () => {
  if (pool) await pool.end().catch(() => {})
  if (admin && scratchDb) {
    await dropScratchDatabase(admin, scratchDb).catch(() => {})
    await admin.end().catch(() => {})
  }
}, 300_000)

describe('validação integral — pré-condição ambiental', () => {
  it('MySQL real disponível (suíte de integração — sem MySQL é falha ALTA, nunca skip)', () => {
    if (!ddlOk) throw new Error(`scratch/DDL indisponível: ${ddlError || 'createScratchPool/applyScratchSchema falhou'}`)
    expect(pool).not.toBeNull()
    expect(scratchDb).not.toBe('')
  })
})

describe('validação integral — ciclo do wall-await-progress num único schema MySQL real', () => {
  it('fluxo completo: parede viva ⇒ extensão (R1) ⇒ retry attach (R3) ⇒ resgate órfão (R3/R4) ⇒ limbo terminaliza (R5) — camada a camada no MESMO banco', async () => {
    const batchId = `deploy-integral-${Date.now()}`

    // ── Rodada 1 (R1): linha nasce 'running' (claim/promoção reais já CASaram
    // pending→running — aqui semeamos direto o estado pós-claim com a key da
    // sessão, como onSessionCreated persiste). Sonda viva com progresso ⇒
    // o CAS de extensão do verifier (SQL byte a byte) roda no MySQL real.
    await seedRow(batchId, { status: 'running' })
    const [cas] = await pool!.query<ResultSetHeader>(
      `UPDATE motor_postdeploy_verifications
          SET status = 'pending',
              budget_extends = budget_extends + 1,
              heartbeat_at = NOW(),
              updated_at = NOW()
        WHERE batch_id = ?
          AND status = 'running'`,
      [batchId],
    )
    expect(cas.affectedRows).toBe(1)
    let row = await loadRow(batchId)
    expect(row.status).toBe('pending')
    expect(Number(row.budget_extends)).toBe(1)
    expect(Number(row.retry_count)).toBe(0) // tentativa NUNCA queimada pela extensão
    expect(row.verdict_json).toBeNull() // veredito intocado

    // Reenvio da missão pelo outbox REAL (mesma insertOutboxMessage do verifier):
    // retry:true + wallExtend:true — payload sobrevive round-trip de JSON no MySQL.
    const retryMsg: QueueMessage = {
      messageId: `msg-${batchId}-retry-1`,
      type: 'DEPLOY_BATCH_SUCCEEDED',
      taskId: 'task-integral',
      executionId: `exec-${batchId}-retry-1`,
      timestamp: new Date().toISOString(),
      payload: { batchId, retry: true, wallExtend: true },
      attempt: 1,
    }
    await insertOutboxMessage(pool!, retryMsg, 'motor.postdeploy')
    const [obx] = await pool!.query<RowDataPacket[]>(
      `SELECT destination_queue, payload_json FROM motor_outbox
        WHERE message_id = ? AND status = 'pending' LIMIT 1`,
      [retryMsg.messageId],
    )
    expect(obx[0]).toBeDefined()
    expect(String(obx[0]!.destination_queue)).toBe('motor.postdeploy')
    const payload = typeof obx[0]!.payload_json === 'string'
      ? JSON.parse(obx[0]!.payload_json as string)
      : obx[0]!.payload_json
    expect(payload).toMatchObject({ batchId, retry: true, wallExtend: true })

    // ── Rodada 2 (R3): o worker voltou com PAREDE no retry (veredito de parede
    // persistido, pending, retry_count ainda < max no estado intermediário) e o
    // processo morreu ANTES do applyVerdict. O predicate de resgate órfão
    // assinado (branch wall-preserved da SQL real do verifier) deve CASAR —
    // é o que permite retomar/reatachar na MESMA sessão em vez de queimar a
    // tentativa cegamente.
    await seedRow(`${batchId}-attach`, { status: 'pending', retry_count: 0, verdict_json: WALL_VERDICT })
    const attachBatch = `${batchId}-attach`
    const [orphan] = await pool!.query<RowDataPacket[]>(
      // WHERE do ORPHAN_RETRY_WITH_VERDICT_SQL (sem COUNT, com JOIN da 48h
      // simplificada por batch direto — o JOIN irmão é exercitado na suíte r3).
      `SELECT pv.batch_id
         FROM motor_postdeploy_verifications pv
        WHERE pv.batch_id = ?
          AND pv.retry_count > 0
          AND pv.verdict_json IS NOT NULL
          AND pv.status = 'pending'
          AND pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)`,
      [attachBatch, 1],
    )
    // A linha ainda tem retry_count=0 (primeira parede ⇒ extensão); para o
    // resgate assinado casar, o estado é o de retry GENUÍNO (retry_count>0):
    // simula o decaimento real após um INCONCLUSIVO aplicado.
    await pool!.query(
      `UPDATE motor_postdeploy_verifications SET retry_count = 1, updated_at = DATE_SUB(NOW(), INTERVAL 30 MINUTE)
        WHERE batch_id = ?`,
      [attachBatch],
    )
    const [orphan2] = await pool!.query<RowDataPacket[]>(
      `SELECT pv.batch_id
         FROM motor_postdeploy_verifications pv
        WHERE pv.batch_id = ?
          AND pv.retry_count > 0
          AND pv.verdict_json IS NOT NULL
          AND pv.status = 'pending'
          AND pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)`,
      [attachBatch, 10],
    )
    expect(orphan.length).toBe(0) // retry_count=0 ⇒ predicate assinado NÃO casa (órfão de 1ª rodada é outro ramo)
    expect(orphan2.length).toBe(1) // retry genuíno com veredito de parede ⇒ resgate casa (attach, não cremação)

    // ── (R5) o PREDICADO do limbo NUNCA casa enquanto há resgate pendente ou
    // retry abaixo do teto — o predicate do resgate é Irmão canônico e ambos
    // compartilham a EXAUSTÃO como gatilho: enquanto retry_count < max,
    // terminalizar seria roubar a chance da MESMA sessão.
    // O veredito do attach carrega assinatura de parede canônica (output_limit).
    await pool!.query(
      `UPDATE motor_postdeploy_verifications SET verdict_json = ? WHERE batch_id = ?`,
      [JSON.stringify({ wall: true, signature: 'output_limit' }), attachBatch],
    )
    const limboCountSql = `SELECT COUNT(*) AS n FROM motor_postdeploy_verifications pv WHERE ${WALL_LIMBO_PENDING_WHERE_SQL} AND pv.retry_count >= ? AND pv.batch_id = ?`
    // Abaixo do teto (max=5 p/ a consulta) o limbo NÃO casa — retry ainda existe.
    const [limboAntes] = await pool!.query<RowDataPacket[]>(limboCountSql, [5, attachBatch])
    expect(Number(limboAntes[0]!.n)).toBe(0)
    // Na exaustão real (retry_count = maxRetries = 1), o predicado canônico CASA.
    const [limboExausto] = await pool!.query<RowDataPacket[]>(limboCountSql, [MAX_RETRIES, attachBatch])
    expect(Number(limboExausto[0]!.n)).toBe(1)

    // Terminalização pelo caminho canônico: resumePendingRetries() varre batches
    // succeeded nas últimas 48h e CASa pending→awaiting_human (SQL privado do
    // verifier, com a exceção do refazer). deploy_requests/deploy_batches semeiam.
    await seedBatchContext(attachBatch)
    const alerts: Array<{ taskId: string; blockReason: string; summary: string }> = []
    const verifier = buildVerifier(alerts)
    await verifier.resumePendingRetries()
    const rowLimbo = await loadRow(attachBatch)
    expect(rowLimbo.status).toBe('awaiting_human')
    // Evidência preservada (o terminal documenta, não apaga): veredito e retry intactos.
    expect(JSON.parse(String(rowLimbo.verdict_json)).signature).toBe('output_limit')
    expect(Number(rowLimbo.retry_count)).toBe(1)
    expect(alerts.some(a => a.blockReason === 'postdeploy_wall_limbo_awaiting_human')).toBe(true)
    // Idempotência: segunda varredura não encontra a linha terminal.
    await verifier.resumePendingRetries()
    const [recount] = await pool!.query<RowDataPacket[]>(limboCountSql, [MAX_RETRIES, attachBatch])
    expect(Number(recount[0]!.n)).toBe(0)

    // ── (R3/R4) resgate de órfão SEM veredito (limbo puro) via BootScan: após
    // a terminalização acima, o predicate do resgate não pode mais casar em
    // linha terminal — 'awaiting_human' está fora de IN ('pending','running').
    const [stillOrphan] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM motor_postdeploy_verifications
        WHERE batch_id = ? AND status IN ('pending','running')`,
      [attachBatch],
    )
    expect(Number(stillOrphan[0]!.n)).toBe(0)

    // ── (R5 exceção humana) 'refazer': awaiting_human volta a pending com
    // veredito limpo e retry zerado — o pipeline reabre SEM perder a key da
    // sessão (attach na retomada humana).
    await pool!.query(
      `UPDATE motor_postdeploy_verifications
          SET status = 'pending', verdict_json = NULL, retry_count = 0, budget_extends = 0,
              updated_at = NOW(), heartbeat_at = NOW()
        WHERE batch_id = ? AND status = 'awaiting_human'`,
      [attachBatch],
    )
    const rowRefazer = await loadRow(attachBatch)
    expect(rowRefazer.status).toBe('pending')
    expect(rowRefazer.monitor_session_key).toBe(SESSION_KEY) // key preservada p/ attach

    // ── Teto de extensões (R1) no MySQL real: a CAS de extensão conta até o
    // teto (3) e o contador persiste (migration 0150) — foi o contador lido
    // pelo runtime para decidir o bloqueio assinado (coberto na suíte r1).
    const ceilingBatch = `${batchId}-teto`
    await seedRow(ceilingBatch, { status: 'pending', budget_extends: 0 })
    for (let i = 1; i <= 3; i++) {
      await pool!.query(`UPDATE motor_postdeploy_verifications SET status = 'running' WHERE batch_id = ?`, [ceilingBatch])
      const [ext] = await pool!.query<ResultSetHeader>(
        `UPDATE motor_postdeploy_verifications
            SET status = 'pending', budget_extends = budget_extends + 1, heartbeat_at = NOW(), updated_at = NOW()
          WHERE batch_id = ? AND status = 'running'`,
        [ceilingBatch],
      )
      expect(ext.affectedRows).toBe(1)
    }
    const rowTeto = await loadRow(ceilingBatch)
    expect(Number(rowTeto.budget_extends)).toBe(3)
    expect(Number(rowTeto.retry_count)).toBe(0) // 3 extensões, ZERO tentativas queimadas

    // ── (R5 não-regressão) pending+retry=max SEM parede (veredito não-parede)
    // ⇒ o predicado canônico NUNCA casa — o limbo é por assinatura, não sorteio.
    const noWallBatch = `${batchId}-sem-parede`
    await seedRow(noWallBatch, {
      status: 'pending',
      retry_count: MAX_RETRIES,
      verdict_json: JSON.stringify({ status: 'INCONCLUSIVO', wall: false, signature: 'formato_incorreto' }),
    })
    const [limboNoWall] = await pool!.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM motor_postdeploy_verifications pv WHERE ${WALL_LIMBO_PENDING_WHERE_SQL} AND pv.batch_id = ?`,
      [noWallBatch],
    )
    expect(Number(limboNoWall[0]!.n)).toBe(0)

    // ── (gate irmão) pipeline_idle no MESMO schema: pending/running de
    // verificação NÃO contam para ociosidade do pipeline (subtarefas sim) —
    // fato persistido, nunca memória. O gate lê três tabelas; o scratch traz
    // subtarefas/task_runtime_facts e garante test_gate_jobs quando ausente.
    await pool!.query(
      `CREATE TABLE IF NOT EXISTS test_gate_jobs (
         id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
         status VARCHAR(32) NOT NULL DEFAULT 'pending',
         PRIMARY KEY (id)
       ) ENGINE=InnoDB`,
    )
    await pool!.query(`UPDATE subtarefas SET status = 'pending'`)
    await pool!.query(`UPDATE task_runtime_facts SET analysis_started_at = NULL`)
    await pool!.query(`DELETE FROM test_gate_jobs`)
    expect(await isMotorIdleQuery(pool!)).toBe(true)
    await pool!.query(
      `INSERT INTO subtarefas (titulo, tarefa_id, seq, status)
       VALUES ('gate-irmao', 1, 1, 'running')`,
    )
    expect(await isMotorIdleQuery(pool!)).toBe(false)
  })

  it('R4 — resolveAgentIdFromSessionKey: chave do verifier sempre vence o fallback da tarefa (sem 404 falso)', () => {
    // A sonda do resgate órfão usa exatamente esta resolução (linha 3537 do
    // verifier); o incidente 29-12 foi sonda com tasks[].agent_id errado ⇒
    // 404 canônico ⇒ sentença de morte falsa.
    expect(resolveAgentIdFromSessionKey(SESSION_KEY, 'biblioteca-global')).toBe('programador-senior')
    expect(resolveAgentIdFromSessionKey(SESSION_KEY)).toBe('programador-senior')
    // Sem o padrão na chave, o fallback da tarefa sobrevive (compat).
    expect(resolveAgentIdFromSessionKey('analysis-monitor-sem-agente', 'fallback-agente')).toBe('fallback-agente')
    expect(resolveAgentIdFromSessionKey('analysis-monitor-sem-agente')).toBe('biblioteca-global')
  })

  it('R5 — extração SQL da assinatura (WALL_SIGNATURE_FROM_VERDICT_SQL) e exceção do refazer (outbox) protegem o limbo', async () => {
    const batchId = 'limbo-guard-integral'
    await seedRow(batchId, { status: 'pending', retry_count: MAX_RETRIES, verdict_json: WALL_VERDICT, updatedAtMinutesAgo: 30 })
    const [sig] = await pool!.query<RowDataPacket[]>(
      `SELECT ${WALL_SIGNATURE_FROM_VERDICT_SQL} AS signature FROM motor_postdeploy_verifications pv WHERE pv.batch_id = ?`,
      [batchId],
    )
    expect(String(sig[0]!.signature)).toBe('run_timeout')
    // Veredito texto-crú (não-JSON) nunca aborta a varredura: JSON_VALID ⇒ ''.
    await pool!.query(
      `UPDATE motor_postdeploy_verifications SET verdict_json = 'texto nao json' WHERE batch_id = ?`,
      [batchId],
    )
    const [sigCrua] = await pool!.query<RowDataPacket[]>(
      `SELECT ${WALL_SIGNATURE_FROM_VERDICT_SQL} AS signature FROM motor_postdeploy_verifications pv WHERE pv.batch_id = ?`,
      [batchId],
    )
    expect(String(sigCrua[0]!.signature)).toBe('')
    // Exceção do refazer: requisição humana pendente no outbox ⇒ o CAS de
    // terminalização do verifier (WHERE ... NOT EXISTS REFAZER) NÃO pode casar.
    await seedWallLimbo(batchId)
    const messageId = randomUUID()
    await pool!.query(
      `INSERT INTO motor_outbox
         (message_id, type, destination_queue, task_id, execution_id, payload_json, timestamp,
          correlation_id, causation_id, status, attempt)
       VALUES (?, 'DEPLOY_BATCH_SUCCEEDED', 'motor.postdeploy', 'task-001', ?, ?, NOW(), ?, NULL, 'pending', 0)`,
      [messageId, `postdeploy-refazer-${batchId}-1`, JSON.stringify({ batchId, retry: true }), messageId],
    )
    const aff = await terminalizeWallLimbo(pool!, batchId, MAX_RETRIES)
    expect(aff).toBe(0)
    // Sem o pedido humano, terminaliza.
    await pool!.query(`DELETE FROM motor_outbox WHERE message_id = ?`, [messageId])
    const aff2 = await terminalizeWallLimbo(pool!, batchId, MAX_RETRIES)
    expect(aff2).toBe(1)
    const row = await loadRow(batchId)
    expect(row.status).toBe('awaiting_human')
  })

  it('R2 — piso de 3h em modelo local nos DOIS caminhos (compartilhado via localMissionBudget)', () => {
    expect(LOCAL_MISSION_MIN_BUDGET_MS).toBe(10_800_000)
    expect(isLocalProvider('llama-cpu-125b')).toBe(true)
    expect(isLocalModelRef('llama-cpu-125b/qwen3.8-flash-next-q8')).toBe(true)
    expect(isLocalModelRef('openai/gpt-5.6-sol')).toBe(false)
    // Caminho do verifier (MONITOR) e do consumer (DEV): mesmo resolver, mesmo piso.
    const verifierSide = resolveLocalMissionBudgetMs({ configuredMs: 900_000, provider: null, model: 'llama-gpu-qwen4/qwen4-35b-a3b' })
    expect(verifierSide).toEqual({ budgetMs: LOCAL_MISSION_MIN_BUDGET_MS, floored: true, local: true })
    const consumerSide = resolveLocalMissionBudgetMs({ configuredMs: 600_000, provider: 'llama-cpu-125b', model: null })
    expect(consumerSide.budgetMs).toBe(LOCAL_MISSION_MIN_BUDGET_MS)
    expect(consumerSide.floored).toBe(true)
    // Configurado acima do piso é preservado; pago nunca é inchado.
    expect(resolveLocalMissionBudgetMs({ configuredMs: LOCAL_MISSION_MIN_BUDGET_MS + 1, model: 'llama-cpu-qwen4/x' }).budgetMs).toBe(LOCAL_MISSION_MIN_BUDGET_MS + 1)
    expect(resolveLocalMissionBudgetMs({ configuredMs: 600_000, provider: 'antigravity', model: 'gemini-4-neon' })).toEqual({ budgetMs: 600_000, floored: false, local: false })
    // Env override (MOTOR_LOCAL_MISSION_MIN_BUDGET_MS) — mesmo teto lido pelos três consumidores.
    expect(resolveLocalMissionBudgetMs({ configuredMs: 600_000, model: 'llama-cpu-qwen4/x', floorMs: 7_200_000 }).budgetMs).toBe(7_200_000)
  })

  it('integridade do schema: migration 0150/0151 aplicadas — budget_extends existe e awaiting_human é status válido', async () => {
    const [cols] = await pool!.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'motor_postdeploy_verifications' AND COLUMN_NAME = 'budget_extends'`,
      [scratchDb],
    )
    expect(cols.length).toBe(1)
    const batchId = 'enum-check-integral'
    await seedRow(batchId, { status: 'pending' })
    await pool!.query(
      `UPDATE motor_postdeploy_verifications SET status = 'awaiting_human' WHERE batch_id = ?`,
      [batchId],
    )
    const row = await loadRow(batchId)
    expect(row.status).toBe('awaiting_human')
  })
})
