// @vitest-environment node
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
import { PostDeployVerifier, POSTDEPLOY_VERIFIER_TEST_DDL } from '../src/monitor/PostDeployVerifier.js'
import { MySqlOperationLogger } from '../src/commands/OperationLogger.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { AnalystConsole } from '../src/analysis/ConsoleAnalystRunner.js'

/**
 * Subtarefa 2 (tarefa posdeploy-resgate-sem-janela-48h) — resgate CORRETO ao
 * reclamar zumbi na retomada ampliada (ordem do Alexandre 30/12/2026: "deploy
 * não pode interromper nada — o motor deveria voltar e puxar a sessão
 * correta"). Regressão direta dos zumbis 703/621/610/590 (projeto_640):
 *
 * T1 — batch succeeded há 72h com 'running' + claim morto e sessão 404 no
 *      Gateway → bootScan reclama e roda (janela ampliada da subtarefa 1 +
 *      claim canônico; a cremação determinística re-pende e o CAS
 *      promotePendingToRunning da urgente 1413 claima — nenhum CAS novo).
 * T2 — batch há 10 dias com retry_count=max e sonda `dead` (heartbeat pré-
 *      mecanismo NULL, fora da janela de frescor) → terminaliza HONESTO
 *      ('stale' via markStaleTerminal alargado pela evidência da sonda,
 *      reasonCode postdeploy_running_stale_terminal), nunca sobrevive
 *      'running' sem dono, zero reemissão.
 * T3 — sessão ORIGINAL VIVA na sonda (describe laneBusy sobre
 *      session_key_expected) → bootScan NÃO cria segunda sessão: hold com
 *      histerese (família postdeploy_resume_hold_active_run), linha
 *      re-pendenciada sem consumir retry_count, reemissão com timestamp
 *      futuro.
 * T4 — mesmas linhas com MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS=24 → excluídas
 *      de novo (config respected; sonda nem é chamada).
 *
 * SUÍTE DE AMBIENTE: MySQL real via scratch isolada (mesmo padrão dos
 * irmãos postdeploy-*-mysql); falha alto sem MySQL.
 */

const CONSISTENT = 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.'

function stripSqlComments(chunk: string): string {
  return chunk
    .split('\n')
    .filter(line => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim()
}

describe('Subtarefa 2 — resgate por sonda + exaustão honesta na retomada ampliada (MySQL real)', () => {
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

  afterEach(async () => {
    await pool.query(`DELETE FROM motor_postdeploy_verifications`)
    await pool.query(`DELETE FROM motor_active_executions`)
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM deploy_requests`)
    await pool.query(`DELETE FROM deploy_batches`)
  })

  let gen = 0
  /** Batch succeeded com `finishedAtHoursAgo` configurável (72h/240h — os
   *  zumbis 703 (68h) e 621/610/590 (124–159h>48h) da evidência da tarefa). */
  async function seedBatch(batchId: string, finishedAtHoursAgo: number): Promise<void> {
    gen += 1
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status, batch_id, generation)
       VALUES (1, '/tmp/repo', 'abc1234', 'main', 'succeeded', ?, ?)`,
      [batchId, gen],
    )
    await pool.query(
      `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, finished_at)
       VALUES (?, '/tmp/repo', 'main', 'abc1234', 'succeeded', DATE_SUB(NOW(), INTERVAL ? HOUR))`,
      [batchId, finishedAtHoursAgo],
    )
  }

  /** Linha 'running' com claim morto: key de sessão persistida (monitor_session_key
   *  ou session_key_expected — a sonda lê o COALESCE das duas), lease AUSENTE em
   *  motor_active_executions (dono morto), updated_at vencido, heartbeat opcional. */
  async function seedZombieRunning(batchId: string, opts: {
    retryCount: number
    sessionKey?: string | null
    sessionKeyColumn?: 'monitor_session_key' | 'session_key_expected'
    heartbeatSecondsAgo?: number | null
    updatedMinutesAgo?: number
    intentFuture?: boolean
    verdict?: Record<string, unknown> | null
  }): Promise<void> {
    const keyColumn = opts.sessionKeyColumn ?? 'monitor_session_key'
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications
         (batch_id, status, verdict_json, retry_count, heartbeat_at,
          monitor_session_key, session_key_expected, intent_lease_expires_at,
          claim_execution_id, created_at, updated_at)
       VALUES (?, 'running', ?, ?,
         ${opts.heartbeatSecondsAgo ? 'DATE_SUB(NOW(), INTERVAL ? SECOND)' : 'NULL'},
         ?, ?,
         ${opts.intentFuture ? 'DATE_ADD(NOW(), INTERVAL 30 MINUTE)' : 'NULL'},
         ?, DATE_SUB(NOW(), INTERVAL 10 HOUR), DATE_SUB(NOW(), INTERVAL 60 MINUTE))`,
      [
        batchId,
        opts.verdict ? JSON.stringify(opts.verdict) : null,
        opts.retryCount,
        ...(opts.heartbeatSecondsAgo ? [opts.heartbeatSecondsAgo] : []),
        keyColumn === 'monitor_session_key' ? opts.sessionKey ?? null : null,
        keyColumn === 'session_key_expected' ? opts.sessionKey ?? null : null,
        `exec-${batchId}`,
      ],
    )
    if (opts.updatedMinutesAgo !== undefined) {
      await pool.query(
        `UPDATE motor_postdeploy_verifications SET updated_at = DATE_SUB(NOW(), INTERVAL ? MINUTE) WHERE batch_id = ?`,
        [opts.updatedMinutesAgo, batchId],
      )
    }
  }

  async function getVerification(batchId: string) {
    const [rows] = await pool.query<Array<{
      id: number
      status: string
      retry_count: number
      verdict_json: unknown
      monitor_session_key: string | null
      session_key_expected: string | null
    }>>(
      `SELECT id, status, retry_count, verdict_json, monitor_session_key, session_key_expected
         FROM motor_postdeploy_verifications WHERE batch_id = ?`,
      [batchId],
    )
    return rows[0] ?? null
  }

  async function countOperationLog(batchId: string, reasonCode: string): Promise<number> {
    const [rows] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_operation_log
        WHERE reason_code = ? AND CAST(result_json AS CHAR) LIKE ?`,
      [reasonCode, `%${batchId}%`],
    )
    return Number(rows[0]?.total ?? 0)
  }

  async function outboxRows(batchId: string): Promise<Array<{ execution_id: string; timestamp: Date; payload_json: unknown }>> {
    const [rows] = await pool.query<Array<{ execution_id: string; timestamp: Date; payload_json: unknown }>>(
      `SELECT execution_id, timestamp, payload_json FROM motor_outbox WHERE execution_id LIKE ?`,
      [`%${batchId}%`],
    )
    return rows
  }

  /** Sondas canônicas fake (mesmo contrato AnalystConsole — describe keyed por
   *  key+agentId; 404 canônico = `Console HTTP 404: …`, fonte de
   *  isSessionNotFoundError). */
  const describeDead = async (): Promise<never> => {
    throw new Error('Console HTTP 404: session não existe')
  }
  const describeAlive = async () => ({ laneBusy: true, isComplete: false })

  function buildVerifier(opts: {
    describeImpl?: () => Promise<unknown>
    maxRetries?: number
    notify?: ReturnType<typeof vi.fn>
    onExecute?: () => void | Promise<void>
  } = {}): {
    verifier: PostDeployVerifier
    executeTask: ReturnType<typeof vi.fn>
    sessionStatus: ReturnType<typeof vi.fn>
  } {
    const executeTask = vi.fn(async (): Promise<WorkerResult> => {
      await opts.onExecute?.()
      return { success: true, response: CONSISTENT, attempts: 1, model: 'test-model', error: null }
    })
    const worker = { executeTask } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = {
      resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }),
    } as unknown as PostDeployPromptResolver
    const events = { record: async () => undefined } as unknown as TaskEventSink
    const notifier = (opts.notify
      ? { notify: opts.notify }
      : { notify: async () => undefined }) as unknown as MonitorHumanNotifier
    const sessionStatus = vi.fn(opts.describeImpl ?? describeDead)
    const rescueConsoleApi = { getSessionStatus: sessionStatus } as unknown as AnalystConsole
    // Assinatura posicional (mesma dos irmãos): pool, worker, prompts, events,
    // notifier, logger, timeoutMs, maxRetries, maxCorrections, consoleApi,
    // queueName, maxConcurrent, laneRetryDelayMs, transport, ceiling,
    // rescueConsoleApi.
    const verifier = new PostDeployVerifier(
      pool, worker, prompts, events, notifier,
      new MySqlOperationLogger(pool),
      undefined, opts.maxRetries ?? 1, undefined, undefined, undefined,
      1, undefined, undefined, undefined,
      rescueConsoleApi,
    )
    return { verifier, executeTask, sessionStatus }
  }

  it('T1: batch succeeded há 72h com running + claim morto e sessão 404 → bootScan reclama e roda (regressão da janela)', async () => {
    const batchId = 'deploy-resgate-t1-72h'
    await seedBatch(batchId, 72)
    await seedZombieRunning(batchId, {
      retryCount: 0,
      sessionKey: 'postdeploy-deploy-resgate-t1-72h-1700000000000',
    })

    const { verifier, executeTask, sessionStatus } = buildVerifier({ describeImpl: describeDead })
    await verifier.bootScan()

    // Reclamada e executada: caminho canônico (cremação/re-pendencia + CAS
    // promotePendingToRunning da urgente 1413) — a sonda 404 confirmou morte.
    expect(sessionStatus).toHaveBeenCalled()
    expect(executeTask).toHaveBeenCalledTimes(1)
    const row = await getVerification(batchId)
    expect(row?.status).toBe('consistent')
  })

  it('T2: batch há 10 dias com retry_count=max e sonda dead → terminal honesto (stale), nunca running sem dono, zero reemissão', async () => {
    const batchId = 'deploy-resgate-t2-240h'
    await seedBatch(batchId, 240) // 10 dias — fora da janela antiga de 48h
    await seedZombieRunning(batchId, {
      retryCount: 1, // == maxRetries default
      sessionKey: 'postdeploy-deploy-resgate-t2-240h-1700000000001',
      sessionKeyColumn: 'session_key_expected', // pré-session_create: sonda lê o COALESCE
      heartbeatSecondsAgo: null, // pré-mecanismo: NUNCA passaria pela janela de heartbeat
      intentFuture: true, // cremação não atua (lease de intenção vigente) → caminho da varredura
      verdict: { status: 'INCONCLUSIVO', parseable: true, findings: [], raw: 'evidência do zumbi' },
    })
    const notify = vi.fn(async () => undefined)

    const { verifier, executeTask } = buildVerifier({ describeImpl: describeDead, notify })
    await verifier.resumePendingRetries()
    await verifier.bootScan()

    const row = await getVerification(batchId)
    expect(row?.status).toBe('stale') // terminal honesto — a tela já renderiza 'stale'
    expect(row?.verdict_json).not.toBeNull() // evidência preservada
    expect(executeTask).not.toHaveBeenCalled() // sem segunda sessão/missão
    const [outbox] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_outbox WHERE execution_id LIKE ?`,
      [`%${batchId}%`],
    )
    expect(Number(outbox[0]?.total ?? 0)).toBe(0)
    expect(await countOperationLog(batchId, 'postdeploy_running_stale_terminal')).toBe(1)
    expect(notify).toHaveBeenCalledTimes(1)
    const notifyArg = notify.mock.calls[0]?.[0] as { blockReason: string }
    expect(notifyArg.blockReason).toBe('postdeploy_verification_stale')

    // Terminal nunca é re-casado (predicate exige 'running').
    await verifier.resumePendingRetries()
    await verifier.bootScan()
    expect((await getVerification(batchId))?.status).toBe('stale')
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('T3: sessão original VIVA na sonda → hold/reatar com histerese, SEM criar segunda sessão e sem consumir retry', async () => {
    const batchId = 'deploy-resgate-t3-viva'
    await seedBatch(batchId, 72)
    await seedZombieRunning(batchId, {
      retryCount: 0,
      sessionKey: 'postdeploy-deploy-resgate-t3-viva-1700000000002',
      sessionKeyColumn: 'session_key_expected', // critério: session_key_expected batendo com describe ativo
      heartbeatSecondsAgo: null,
    })

    const { verifier, executeTask, sessionStatus } = buildVerifier({ describeImpl: describeAlive })
    await verifier.bootScan()

    // NENHUMA segunda sessão (worker não roda) e a sonda foi consultada.
    expect(sessionStatus).toHaveBeenCalled()
    expect(executeTask).not.toHaveBeenCalled()

    const row = await getVerification(batchId)
    expect(row?.status).toBe('pending') // CAS da pausa (sem consumir retry_count)
    expect(row?.retry_count).toBe(0)

    // Reemissão com histerese: timestamp FUTURO (outbox só publica quando amadurece).
    const rowsOutbox = await outboxRows(batchId)
    expect(rowsOutbox).toHaveLength(1)
    expect(new Date(rowsOutbox[0]!.timestamp).getTime()).toBeGreaterThan(Date.now() - 60_000)

    // Auditoria da família de adoção/reatamento (nunca segunda sessão).
    expect(await countOperationLog(batchId, 'postdeploy_resume_hold_active_run')).toBe(1)

    // Level-triggered: segundo ciclo re-sonda e NÃO empilha hold (linha pending
    // não é mais 'running' — adjudicação só decide zumbis 'running').
    await verifier.bootScan()
    expect(executeTask).not.toHaveBeenCalled()
    expect(await countOperationLog(batchId, 'postdeploy_resume_hold_active_run')).toBe(1)
  })

  it('T4: mesmas linhas com MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS=24 → excluídas de novo (config respected)', async () => {
    await seedBatch('deploy-resgate-t4-72h', 72)
    await seedZombieRunning('deploy-resgate-t4-72h', { retryCount: 0, sessionKey: 'postdeploy-deploy-resgate-t4-72h-1' })
    await seedBatch('deploy-resgate-t4-240h', 240)
    await seedZombieRunning('deploy-resgate-t4-240h', {
      retryCount: 1,
      sessionKey: 'postdeploy-deploy-resgate-t4-240h-1',
      sessionKeyColumn: 'session_key_expected',
      heartbeatSecondsAgo: null,
      intentFuture: true,
      verdict: { status: 'INCONCLUSIVO', parseable: true, findings: [], raw: 'x' },
    })

    const { verifier, executeTask, sessionStatus } = buildVerifier({ describeImpl: describeDead })
    process.env.MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS = '24'
    try {
      await verifier.resumePendingRetries()
      await verifier.bootScan()
    } finally {
      delete process.env.MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS
    }

    // Fora da janela: nada reclamado, nada terminalizado, sonda nem chamada.
    expect(executeTask).not.toHaveBeenCalled()
    expect(sessionStatus).not.toHaveBeenCalled()
    expect((await getVerification('deploy-resgate-t4-72h'))?.status).toBe('running')
    expect((await getVerification('deploy-resgate-t4-240h'))?.status).toBe('running')
    const [outbox] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_outbox`,
    )
    expect(Number(outbox[0]?.total ?? 0)).toBe(0)
  })
})
