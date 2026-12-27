// @vitest-environment node
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  applyScratchSchema,
  type MotorMySqlEnv,
} from './mysql-regression-support.js'
import {
  PostDeployVerifier,
  POSTDEPLOY_VERIFIER_TEST_DDL,
  resolvePostDeployLeaseHeartbeatStaleSeconds,
  POSTDEPLOY_LEASE_HEARTBEAT_STALE_SECONDS_ENV,
  POSTDEPLOY_LEASE_HEARTBEAT_DEFAULT_CYCLES,
  POSTDEPLOY_LEASE_RENEW_MS,
} from '../src/monitor/PostDeployVerifier.js'
import { MySqlOperationLogger } from '../src/commands/OperationLogger.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'

/**
 * Tarefa posdeploy-lease-morte-heartbeat-1 (subtarefa 2) — dono morto na LANE
 * pós-deploy confirmado pela SONDAS de sessão (subtarefa 1) antes de qualquer
 * liberação. Evidência 26/12: postdeploy-deploy-877ea479 teve a linha deletada
 * manualmente ~20:32Z enquanto a sessão seguia VIVA no Gateway (111 min em
 * llama-cpu-125b, veredito nunca coletado); postdeploy-deploy-1ffd0de7 segurou
 * a lane até o TTL (budget+300s) porque o guard só olhava `expires_at`.
 *
 * Cobertura (MySQL real em scratch — falha alto sem MySQL):
 * (a) heartbeat da lease congelado + sessão RUNNING no Gateway → a lane NÃO é
 *     liberada; a lease é ADOTADA (heartbeat/expires renovados) com auditoria
 *     `postdeploy_lease_adopted_live_session` (R1 — trabalho vivo intocável);
 * (b) heartbeat vencido > k ciclos + sessão DEAD → guard da lane libera a vaga
 *     SEM esperar expires_at: lease removida, waiters lane-cheia acordados na
 *     MESMA transação, claim do batch seguinte passa e executa;
 * (c) heartbeat FRESCO → nunca candidata, nunca removida (execução viva);
 * (d) sessão morta sem veredito → bloqueio honesto `postdeploy_session_died`
 *     com evidência da sonda em verdict_json + alerta nomeado no chat — nunca
 *     DLQ silenciosa; veredito existente NUNCA é sobrescrito;
 * (e) sessão `done` → lease liberada SEM fechar a verificação (o veredito
 *     sobrevivente fica com o resgate órfão existente — subtarefa 3);
 * (f) `unknown` sem TTL vencido → intocada; com TTL vencido → purgada com
 *     auditoria; sem key de sessão → mesma regra conservadora;
 * (g) resolver da janela (env override + default k×45s).
 */

const CONSISTENT = 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.'
/** Heartbeat de LEASE congelado além da janela do teste (300s). */
const FROZEN_LEASE_SECONDS = 600
/** Frescor de lease que NUNCA pode ser candidata (critério (c)). */
const FRESH_LEASE_SECONDS = 30
/** Janela usada nos testes (dentro de 5–10min pedidos pela tarefa). */
const TEST_LEASE_WINDOW_SECONDS = 300

function createMessage(batchId: string): QueueMessage {
  return {
    messageId: `msg-${batchId}-${Math.random().toString(36).slice(2, 8)}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: '',
    executionId: `exec-${batchId}-${Date.now()}`,
    timestamp: new Date().toISOString(),
    payload: { batchId },
    attempt: 1,
  }
}

describe('postdeploy dono morto por lease: sonda antes de liberar (subtarefa 2)', () => {
  let env: MotorMySqlEnv
  let scratch: { database: string; admin: import('mysql2/promise').Connection } | null = null
  let pool: Pool

  beforeAll(async () => {
    env = resolveMotorMySqlEnv()
    scratch = await createScratchDatabase(env)
    pool = createScratchPool(env, scratch.database)
    await applyScratchSchema(pool)
    for (const ddl of POSTDEPLOY_VERIFIER_TEST_DDL) {
      for (const statement of ddl.split(';').map(s => s.trim()).filter(Boolean)) {
        await pool.query(statement)
      }
    }
    // motor_operation_log (migration 0054) — auditoria de adoção/liberação.
    await pool.query(`CREATE TABLE IF NOT EXISTS \`motor_operation_log\` (
      \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
      \`operation_id\` char(36) NOT NULL,
      \`sequence\` int unsigned NOT NULL,
      \`phase\` enum('received','decision','action','primitive','completed','failed','rejected') NOT NULL,
      \`outcome\` enum('pending','executed','skipped','rejected','succeeded','failed') NOT NULL,
      \`message_id\` varchar(200) NOT NULL,
      \`message_type\` varchar(200) NOT NULL,
      \`correlation_id\` varchar(200) NULL,
      \`causation_id\` varchar(200) NULL,
      \`tarefa_id\` varchar(100) NULL,
      \`subtarefa_id\` int NULL,
      \`command_code\` varchar(100) NULL,
      \`policy_code\` varchar(100) NULL,
      \`policy_version\` int unsigned NULL,
      \`action_code\` varchar(100) NULL,
      \`action_snapshot_json\` json NULL,
      \`primitive_code\` varchar(100) NULL,
      \`input_json\` json NULL,
      \`result_json\` json NULL,
      \`reason_code\` varchar(100) NULL,
      \`duration_ms\` int unsigned NULL,
      \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (\`id\`),
      UNIQUE KEY \`motor_operation_log_sequence_unique\` (\`operation_id\`,\`sequence\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
    await pool.query(`INSERT INTO agentes (id, nome, openclaw_agent_id) VALUES (1, 'Teste', 'test-agent')`)
    await pool.query(`INSERT INTO projetos_captados (id, nome, slug, agente_id) VALUES (1, 'Projeto Teste', 'test-project', 1)`)
    await pool.query(
      `INSERT INTO projeto_motor_config (projeto_id, repo_path, branch_trabalho, build_command, unit_test_command)
       VALUES (1, '/tmp/repo', 'main', 'npm run build', 'npm test')`,
    )
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, descricao, external_id)
       VALUES (1, 1, 'Tarefa origem', 'Descrição', 'task-001')`,
    )
    await pool.query(
      `INSERT INTO project_model_selection (project_slug, tipo, ordem, provider, model, enabled)
       VALUES ('test-project', 'MONITOR', 1, 'vllm', 'test-model', true)`,
    )
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (scratch) await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
  })

  // Varreduras são level-triggered e enxergam QUALQUER batch do scratch
  // (lição s2319): estado variável limpo a cada teste.
  afterEach(async () => {
    await pool.query(`DELETE FROM motor_postdeploy_verifications`)
    await pool.query(`DELETE FROM motor_active_executions`)
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM deploy_requests`)
    await pool.query(`DELETE FROM deploy_batches`)
  })

  let gen = 0
  async function seedBatch(batchId: string): Promise<void> {
    gen += 1
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status, batch_id, generation)
       VALUES (1, '/tmp/repo', 'abc1234', 'main', 'succeeded', ?, ?)`,
      [batchId, gen],
    )
    await pool.query(
      `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, finished_at)
       VALUES (?, '/tmp/repo', 'main', 'abc1234', 'succeeded', DATE_SUB(NOW(), INTERVAL 3 HOUR))`,
      [batchId],
    )
  }

  /** pv 'running' com heartbeat FRESCO do MOTOR (o guard clássico de subtarefa 3
   *  NÃO descarta a linha: a lane está de fato ocupada) + key de sessão para a sonda. */
  async function seedRunningVerification(
    batchId: string,
    sessionKey: string,
    opts: { verdict?: Record<string, unknown> | null } = {},
  ): Promise<void> {
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications
         (batch_id, status, verdict_json, retry_count, heartbeat_at, monitor_session_key, created_at, updated_at)
       VALUES (?, 'running', ?, 0, NOW(), ?, DATE_SUB(NOW(), INTERVAL 4 HOUR), NOW())`,
      [batchId, opts.verdict ? JSON.stringify(opts.verdict) : null, sessionKey],
    )
  }

  /** Lease 'postdeploy_monitor' VIVA (expires futuro) com heartbeat de LEASE
   *  congelado há `heartbeatSecondsAgo` — o formato do incidente 877ea479. */
  async function seedLeaseWithHeartbeatAge(
    batchId: string,
    heartbeatSecondsAgo: number,
    opts: { expiresMinutes?: number } = {},
  ): Promise<string> {
    const executionId = `postdeploy-${batchId}-1700000000000`
    await pool.query(
      `INSERT INTO motor_active_executions
         (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES (?, 1, NULL, 'postdeploy_monitor', 'vllm', 'test-model',
         DATE_SUB(NOW(), INTERVAL 40 MINUTE), DATE_SUB(NOW(), INTERVAL ? SECOND),
         DATE_ADD(NOW(), INTERVAL ? MINUTE))`,
      [executionId, heartbeatSecondsAgo, opts.expiresMinutes ?? 20],
    )
    return executionId
  }

  async function getLease(executionId: string) {
    const [rows] = await pool.query<Array<{
      execution_id: string
      heartbeatAgeSec: number | null
      expiresAgeSec: number | null
    }>>(
      `SELECT execution_id,
              TIMESTAMPDIFF(SECOND, heartbeat_at, NOW()) AS heartbeatAgeSec,
              TIMESTAMPDIFF(SECOND, NOW(), expires_at) AS expiresAgeSec
         FROM motor_active_executions WHERE execution_id = ?`,
      [executionId],
    )
    return rows[0] ?? null
  }

  async function getVerification(batchId: string) {
    const [rows] = await pool.query<Array<{
      id: number
      status: string
      verdict_json: unknown
    }>>('SELECT id, status, verdict_json FROM motor_postdeploy_verifications WHERE batch_id = ?', [batchId])
    return rows[0] ?? null
  }

  async function countOperationLog(batchId: string, reasonCode: string): Promise<number> {
    // result_json é JSON: LIKE exige CAST (lição s2318).
    const [rows] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_operation_log
        WHERE reason_code = ? AND CAST(result_json AS CHAR) LIKE ?`,
      [reasonCode, `%${batchId}%`],
    )
    return Number(rows[0]?.total ?? 0)
  }

  /** Waiter lane-cheia no formato de upsertLaneFullDeferral (timestamp futuro). */
  async function seedLaneFullWaiter(batchId: string, queueName: string): Promise<void> {
    await pool.query(
      `INSERT INTO motor_outbox
         (message_id, type, destination_queue, task_id, execution_id, payload_json, timestamp, status, attempt, defer_count)
       VALUES (?, 'DEPLOY_BATCH_SUCCEEDED', ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 600 SECOND), 'pending', 0, 1)`,
      [
        `msg-lane-full-waiter-${batchId}`,
        queueName,
        batchId,
        `exec-lane-full-i0-${batchId}`,
        JSON.stringify({ batchId }),
      ],
    )
  }

  type ProbeMode = 'alive' | 'dead' | 'done' | 'unknown' | 'error' | 'none'
  function buildConsoleMock(modes: Record<string, ProbeMode>) {
    return {
      getSessionStatus: vi.fn(async ({ sessionKey }: { sessionKey: string }) => {
        const mode = modes[sessionKey] ?? 'none'
        if (mode === 'alive') return { laneBusy: true }
        if (mode === 'done') return { isComplete: true, lastResponse: CONSISTENT }
        if (mode === 'dead') return { isComplete: true, lastResponse: null }
        if (mode === 'unknown') return { isComplete: false }
        // 'error' e 'none' simulam Gateway inacessível/linha sem key: NUNCA
        // evidência de morte (a sonda exige 404 explícito ou falhas
        // consecutivas classificáveis).
        throw new Error('fetch failed: gateway timeout')
      }),
    }
  }

  function buildVerifier(opts: {
    maxConcurrent?: number
    consoleModes?: Record<string, ProbeMode>
    leaseWindowSeconds?: number
    notify?: ReturnType<typeof vi.fn>
    onExecute?: () => void | Promise<void>
  } = {}): PostDeployVerifier {
    const worker = {
      executeTask: async () => {
        await opts.onExecute?.()
        return {
          success: true,
          response: CONSISTENT,
          attempts: 1,
          model: 'test-model',
          error: null,
        } satisfies WorkerResult
      },
    } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = {
      resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }),
    } as unknown as PostDeployPromptResolver
    const events = { record: async () => undefined } as unknown as TaskEventSink
    const notifier = (opts.notify
      ? { notify: opts.notify }
      : { notify: async () => undefined }) as unknown as MonitorHumanNotifier
    // Assinatura posicional (subtarefa 2 acrescenta leaseHeartbeatStaleSeconds
    // no FIM, sem deslocar os slots existentes): pool, worker, prompts, events,
    // notifier, logger, timeoutMs, maxRetries, maxCorrections, consoleApi,
    // queueName, maxConcurrent, laneRetryDelayMs, transport, ceiling,
    // rescueConsole, heartbeatStaleSeconds, leaseHeartbeatStaleSeconds.
    return new PostDeployVerifier(
      pool,
      worker,
      prompts,
      events,
      notifier,
      new MySqlOperationLogger(pool),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      opts.maxConcurrent ?? 1,
      undefined,
      undefined,
      undefined,
      buildConsoleMock(opts.consoleModes ?? {}) as never,
      undefined,
      opts.leaseWindowSeconds ?? TEST_LEASE_WINDOW_SECONDS,
    )
  }

  it('(a) heartbeat congelado + sessão RUNNING: lane NÃO liberada; lease adotada com auditoria (R1)', async () => {
    const batchId = 'deploy-frozen-live-a'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'session-key-viva-a')
    const executionId = await seedLeaseWithHeartbeatAge(batchId, FROZEN_LEASE_SECONDS)

    const blockedBatch = 'deploy-blocked-a'
    await seedBatch(blockedBatch)

    let executed = 0
    const verifier = buildVerifier({
      consoleModes: { 'session-key-viva-a': 'alive' },
      onExecute: () => { executed += 1 },
    })
    await verifier.handle(createMessage(blockedBatch))

    // (a) sessão viva: a lane continua ocupada — nada executou.
    expect(executed).toBe(0)
    // A lease foi ADOTADA: heartbeat renovado (agora fresquíssimo), expires estendido.
    const lease = await getLease(executionId)
    expect(lease).not.toBeNull()
    expect(Number(lease?.heartbeatAgeSec ?? 9999)).toBeLessThanOrEqual(5)
    expect(Number(lease?.expiresAgeSec ?? 0)).toBeGreaterThan(TEST_LEASE_WINDOW_SECONDS)
    // Auditoria da adoção + verificação intacta (nada fechado).
    expect(await countOperationLog(batchId, 'postdeploy_lease_adopted_live_session')).toBe(1)
    const pv = await getVerification(batchId)
    expect(pv?.status).toBe('running')
    expect(pv?.verdict_json).toBeNull()
  })

  it('(b) heartbeat vencido > k + sessão DEAD: claim passa sem esperar TTL, waiters acordados na mesma transação', async () => {
    const batchId = 'deploy-dead-lease-b'
    const queueName = 'motor.postdeploy'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'session-key-morta-b')
    const executionId = await seedLeaseWithHeartbeatAge(batchId, FROZEN_LEASE_SECONDS)
    await seedLaneFullWaiter('deploy-other-waiter-b', queueName)

    const nextBatch = 'deploy-next-b'
    await seedBatch(nextBatch)

    let executed = 0
    const verifier = buildVerifier({
      consoleModes: { 'session-key-morta-b': 'dead' },
      onExecute: () => { executed += 1 },
    })
    await verifier.handle(createMessage(nextBatch))

    // A vaga abriu SEM esperar expires_at: o batch seguinte executou.
    expect(executed).toBe(1)
    // Lease do dono morto removida.
    expect(await getLease(executionId)).toBeNull()
    // Waiter lane-cheia acordado na MESMA transação do DELETE (timestamp maduro).
    const [waiters] = await pool.query<Array<{ late: number | string }>>(
      `SELECT TIMESTAMPDIFF(SECOND, NOW(), timestamp) AS late FROM motor_outbox WHERE execution_id = ?`,
      ['exec-lane-full-i0-deploy-other-waiter-b'],
    )
    expect(Number(waiters[0]?.late ?? 9999)).toBeLessThanOrEqual(1)
    // Verificação morta fechada com bloqueio honesto (evidência no (d)).
    const pv = await getVerification(batchId)
    expect(pv?.status).toBe('failed')
  })

  it('(c) heartbeat FRESCO: nunca candidata, nunca removida (execução viva intocada)', async () => {
    const batchId = 'deploy-fresh-lease-c'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'session-key-fresca-c')
    const executionId = await seedLeaseWithHeartbeatAge(batchId, FRESH_LEASE_SECONDS)
    let probed = false

    const verifier = buildVerifier({
      consoleModes: {},
    })
    // Espiona a sonda: com heartbeat fresco ela NÃO pode ser invocada.
    const internalConsole = (verifier as unknown as {
      rescueConsoleApi: { getSessionStatus: ReturnType<typeof vi.fn> }
    }).rescueConsoleApi
    const original = internalConsole.getSessionStatus
    internalConsole.getSessionStatus = vi.fn(async (target: { sessionKey: string }) => {
      probed = true
      return original(target)
    })

    const summary = await verifier.sweepDeadOwnerPostDeployLeases()
    expect(summary.candidates).toBe(0)
    expect(summary.released).toBe(0)
    expect(probed).toBe(false)
    const lease = await getLease(executionId)
    expect(lease).not.toBeNull()
    // Intocada: o heartbeat continua congelado nos 30s do seed (NÃO foi
    // renovado por adoção — ela nunca virou candidata).
    expect(Number(lease?.heartbeatAgeSec ?? 9999)).toBeGreaterThanOrEqual(FRESH_LEASE_SECONDS - 5)
    expect(Number(lease?.heartbeatAgeSec ?? 9999)).toBeLessThan(TEST_LEASE_WINDOW_SECONDS)
  })

  it('(d) sessão DEAD sem veredito: bloqueio postdeploy_session_died com evidência + alerta, nunca DLQ silenciosa', async () => {
    const batchId = 'deploy-died-blocked-d'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'session-key-morta-d')
    const executionId = await seedLeaseWithHeartbeatAge(batchId, FROZEN_LEASE_SECONDS)
    const notify = vi.fn(async () => undefined)
    const verifier = buildVerifier({
      consoleModes: { 'session-key-morta-d': 'dead' },
      notify,
    })

    const summary = await verifier.sweepDeadOwnerPostDeployLeases()
    expect(summary).toMatchObject({ candidates: 1, probed: 1, adopted: 0, released: 1, blocked: 1 })
    expect(await getLease(executionId)).toBeNull()

    const pv = await getVerification(batchId)
    expect(pv?.status).toBe('failed')
    const marker = (typeof pv?.verdict_json === 'string'
      ? JSON.parse(pv.verdict_json)
      : pv?.verdict_json) as Record<string, unknown> | null
    expect(marker?.postdeploySessionDied).toBe(true)
    expect(marker?.reasonCode).toBe('postdeploy_session_died')
    expect(marker?.sessionKey).toBe('session-key-morta-d')
    expect((marker?.evidence as Record<string, unknown> | undefined)?.probe).toBe('postDeploySessionProbe')
    // Alerta nomeado no chat da tarefa primária (padrão dos bloqueios estruturados).
    expect(notify).toHaveBeenCalledTimes(1)
    const alert = notify.mock.calls[0]?.[0] as { blockReason?: string; summary?: string }
    expect(alert?.blockReason).toBe('postdeploy_session_died')
    expect(alert?.summary).toContain('session-key-morta-d')
    // Auditoria persistente (nunca silenciosa).
    expect(await countOperationLog(batchId, 'postdeploy_session_died')).toBe(1)
  })

  it('(d2) veredito EXISTENTE nunca é sobrescrito pelo marcador de morte', async () => {
    const batchId = 'deploy-died-with-verdict-d2'
    await seedBatch(batchId)
    const preserved = { veredito: 'preservado', status: 'inconclusive' }
    await seedRunningVerification(batchId, 'session-key-morta-d2', { verdict: preserved })
    await seedLeaseWithHeartbeatAge(batchId, FROZEN_LEASE_SECONDS)

    const verifier = buildVerifier({ consoleModes: { 'session-key-morta-d2': 'dead' } })
    const summary = await verifier.sweepDeadOwnerPostDeployLeases()
    expect(summary.released).toBe(1)
    const pv = await getVerification(batchId)
    const verdict = (typeof pv?.verdict_json === 'string'
      ? JSON.parse(pv.verdict_json)
      : pv?.verdict_json) as Record<string, unknown>
    // Veredito existente intocado; a linha NÃO é fechada neste caminho (a
    // coleta do veredito pertence ao resgate órfão existente — subtarefa 3).
    expect(verdict).toEqual(preserved)
    expect(pv?.status).toBe('running')
    expect(await countOperationLog(batchId, 'postdeploy_session_died')).toBe(1)
  })

  it('(e) sessão DONE: lease liberada SEM fechar a verificação (veredito fica com o resgate órfão)', async () => {
    const batchId = 'deploy-done-lease-e'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'session-key-concluida-e')
    const executionId = await seedLeaseWithHeartbeatAge(batchId, FROZEN_LEASE_SECONDS)

    const verifier = buildVerifier({ consoleModes: { 'session-key-concluida-e': 'done' } })
    const summary = await verifier.sweepDeadOwnerPostDeployLeases()
    expect(summary).toMatchObject({ released: 1, blocked: 0, adopted: 0 })
    expect(await getLease(executionId)).toBeNull()
    const pv = await getVerification(batchId)
    expect(pv?.status).toBe('running')
    expect(pv?.verdict_json).toBeNull()
    expect(await countOperationLog(batchId, 'postdeploy_lease_released_session_done')).toBe(1)
  })

  it('(f) unknown sem TTL vencido: intocada; TTL vencido: purgada com auditoria; sem key: conservadora', async () => {
    const unknownBatch = 'deploy-unknown-f1'
    await seedBatch(unknownBatch)
    await seedRunningVerification(unknownBatch, 'session-key-ambigua-f1')
    const unknownLease = await seedLeaseWithHeartbeatAge(unknownBatch, FROZEN_LEASE_SECONDS)

    const verifier = buildVerifier({ consoleModes: { 'session-key-ambigua-f1': 'unknown' } })
    const first = await verifier.sweepDeadOwnerPostDeployLeases()
    expect(first).toMatchObject({ candidates: 1, released: 0, kept: 1 })
    expect(await getLease(unknownLease)).not.toBeNull()

    // TTL completamente vencido: purga com auditoria (sem veredito a perder —
    // a verificação segue viva p/ os guards canônicos).
    await pool.query(
      `UPDATE motor_active_executions SET expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE execution_id = ?`,
      [unknownLease],
    )
    const second = await verifier.sweepDeadOwnerPostDeployLeases()
    expect(second.released).toBe(1)
    expect(await getLease(unknownLease)).toBeNull()
    expect(await countOperationLog(unknownBatch, 'postdeploy_lease_purged_expired')).toBe(1)

    // Linha sem key de sessão (sem monitor_session_key nem session_key_expected)
    // e TTL futuro: conservadora — nunca liberada sem evidência.
    const noKeyBatch = 'deploy-nokey-f2'
    await seedBatch(noKeyBatch)
    await seedRunningVerification(noKeyBatch, '')
    const noKeyLease = await seedLeaseWithHeartbeatAge(noKeyBatch, FROZEN_LEASE_SECONDS)
    const third = await verifier.sweepDeadOwnerPostDeployLeases()
    expect(third).toMatchObject({ candidates: 1, probed: 0, released: 0, kept: 1 })
    expect(await getLease(noKeyLease)).not.toBeNull()
  })

  it('(g) janela default = k ciclos × POSTDEPLOY_LEASE_RENEW_MS; env override respeitado', () => {
    const previous = process.env[POSTDEPLOY_LEASE_HEARTBEAT_STALE_SECONDS_ENV]
    try {
      delete process.env[POSTDEPLOY_LEASE_HEARTBEAT_STALE_SECONDS_ENV]
      expect(resolvePostDeployLeaseHeartbeatStaleSeconds()).toBe(
        POSTDEPLOY_LEASE_HEARTBEAT_DEFAULT_CYCLES * (POSTDEPLOY_LEASE_RENEW_MS / 1000),
      )
      process.env[POSTDEPLOY_LEASE_HEARTBEAT_STALE_SECONDS_ENV] = '120'
      expect(resolvePostDeployLeaseHeartbeatStaleSeconds()).toBe(120)
    } finally {
      if (previous === undefined) delete process.env[POSTDEPLOY_LEASE_HEARTBEAT_STALE_SECONDS_ENV]
      else process.env[POSTDEPLOY_LEASE_HEARTBEAT_STALE_SECONDS_ENV] = previous
    }
  })
})
