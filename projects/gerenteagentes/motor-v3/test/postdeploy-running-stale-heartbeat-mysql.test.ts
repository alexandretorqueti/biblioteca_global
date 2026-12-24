// @vitest-environment node
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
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
  resolvePostDeployHeartbeatStaleSeconds,
  POSTDEPLOY_HEARTBEAT_STALE_SECONDS_ENV,
} from '../src/monitor/PostDeployVerifier.js'
import { MySqlOperationLogger } from '../src/commands/OperationLogger.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'

/**
 * Subtarefa 3 (tarefa posdeploy-lane-full-backoff-1) — resgate de verificação
 * 'running' ÓRFÃ pelo frescor do heartbeat (classe 567 do incidente 23/12/2026,
 * deploy c913c9b8 / tarefa 1341): desde ~15:40 o motor logava
 * DEPLOY_BATCH_SUCCEEDED → skipped → postdeploy_lane_full em loop de reemissão
 * porque a verificação 567 (batch deploy-bf44e258, presa em 'running' desde
 * 01:10 UTC com sessão de monitor morta) mantinha a lane permanentemente
 * ocupada.
 *
 * Cobertura (contra MySQL real, scratch isolada — falha alto sem MySQL):
 * (a) 'running' com heartbeat vencido + lease-zumbi VIVA não conta como
 *     ocupação: a lane libera no ciclo seguinte e um batch novo é claimado e
 *     executado (sem lane_full);
 * (a2) 'running' com heartbeat FRESCO + lease viva continua ocupando a lane
 *     (execução viva protegida — retrocompatibilidade);
 * (b) resumePendingRetries: zumbi stale→retry via outbox (caminho do
 *     INCONCLUSIVO), lease órfã purgada, transição gravada UMA única vez em
 *     motor_operation_log — sem claim manual;
 * (c) exaustão de retries: terminal 'stale' com alerta nomeado
 *     'postdeploy_verification_stale' + veredito preservado + zero reemissão;
 * (d) bootScan resgata a mesma classe e reexecuta (claim grava heartbeat);
 * (e) linha PRÉ-mecanismo (heartbeat NULL) mantém a semântica antiga (lease
 *     viva protege; janela clássica intocada);
 * (f) claim pending→running grava heartbeat_at (frescor de toda execução);
 * (g) resolver do prazo (env override + default 2×timeout retrocompatível);
 * (h) migration 0143 aplicada 2× sem efeito (idempotência do arquivo real,
 *     inclusive o guard __bg_ensure_column_0143 com Procedure).
 *
 * LIÇÃO s2318 aplicada: os DELETEs das tabelas varridas ficam em afterEach —
 * varreduras são level-triggered e enxergam QUALQUER batch do scratch.
 */

const CONSISTENT = 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.'

/** Prazo de frescor nos testes: default do construtor com timeoutMs=900000
 *  ⇒ 1800s. Zumbi = heartbeat em NOW() - 3600s (além do prazo, determinístico
 *  — nenhum sleep de relógio wall-clock). */
const STALE_ZOMBIE_SECONDS = 3600
const FRESH_HEARTBEAT_SECONDS = 2

function createMessage(batchId: string, overrides?: Partial<QueueMessage>): QueueMessage {
  return {
    messageId: `msg-${batchId}-${Math.random().toString(36).slice(2, 8)}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: '',
    executionId: `exec-${batchId}-${Date.now()}`,
    timestamp: new Date().toISOString(),
    payload: { batchId },
    attempt: 1,
    ...overrides,
  }
}

/** Strip local de comentários SQL (mesma regra do loader de produção — o
 *  rollback documentado da migration contém `;` que quebraria split ingênuo). */
function stripSqlComments(chunk: string): string {
  return chunk
    .split('\n')
    .filter(line => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim()
}

describe('Subtarefa 3 — resgate de verificação running órfã por frescor (MySQL real)', () => {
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
    // motor_operation_log (migration 0054) não faz parte do scratch canônico:
    // criado aqui para as asserções de "transição gravada uma única vez".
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
    // Seed canônico do contexto do lote (mesmo padrão retry-resume-mysql).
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

  // Varreduras enxergam todos os batches do scratch: limpar o estado variável
  // a cada teste (lição s2319 — sem isso, um resgate do teste anterior
  // contamina a contagem do seguinte).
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

  /**
   * Linha de verificação no formato do INCIDENTE: 'running' com heartbeat
   * vencido (ou NULL = pré-mecanismo) e updated_at configurável — o caso 567
   * usou updated_at NOVO (2 min) para provar que a branche de heartbeat é o
   * que libera a lane, não a janela clássica.
   */
  async function seedVerification(batchId: string, opts: {
    status: string
    heartbeatSecondsAgo: number | null
    updatedMinutesAgo: number
    retryCount: number
    verdict?: Record<string, unknown> | null
  }): Promise<void> {
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications
         (batch_id, status, verdict_json, retry_count, heartbeat_at, created_at, updated_at)
       VALUES (?, ?, ?, ?,
         ${opts.heartbeatSecondsAgo === null ? 'NULL' : 'DATE_SUB(NOW(), INTERVAL ? SECOND)'},
         DATE_SUB(NOW(), INTERVAL 10 HOUR),
         COALESCE(DATE_SUB(NOW(), INTERVAL ? MINUTE), NOW()))`,
      opts.heartbeatSecondsAgo === null
        ? [batchId, opts.status, opts.verdict ? JSON.stringify(opts.verdict) : null, opts.retryCount, opts.updatedMinutesAgo]
        : [batchId, opts.status, opts.verdict ? JSON.stringify(opts.verdict) : null, opts.retryCount, opts.heartbeatSecondsAgo, opts.updatedMinutesAgo],
    )
    // updated_at é envelhecido por UPDATE explícito (mesma regra do seed de
    // promoção manual do spec retry-resume — funciona com ou sem ON UPDATE).
    if (opts.updatedMinutesAgo > 0) {
      await pool.query(
        `UPDATE motor_postdeploy_verifications SET updated_at = DATE_SUB(NOW(), INTERVAL ? MINUTE) WHERE batch_id = ?`,
        [opts.updatedMinutesAgo, batchId],
      )
    }
  }

  /** Lease VIVA do padrão buildPostdeployMonitorExecutionId (fase
   *  postdeploy_monitor, expira em +20min) — o "zumbi que renova às cegas". */
  async function seedLiveLease(batchId: string, suffix = '1700000000000'): Promise<string> {
    const executionId = `postdeploy-${batchId}-${suffix}`
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES (?, 1, NULL, 'postdeploy_monitor', 'vllm', 'test-model', DATE_SUB(NOW(), INTERVAL 40 MINUTE), DATE_SUB(NOW(), INTERVAL 1 MINUTE), DATE_ADD(NOW(), INTERVAL 20 MINUTE))`,
      [executionId],
    )
    return executionId
  }

  async function getVerification(batchId: string) {
    const [rows] = await pool.query<Array<{
      id: number
      status: string
      retry_count: number
      heartbeat_at: string | Date | null
      verdict_json: unknown
      updated_at: string | Date
    }>>(
      'SELECT id, status, retry_count, heartbeat_at, verdict_json, updated_at FROM motor_postdeploy_verifications WHERE batch_id = ?',
      [batchId],
    )
    return rows[0] ?? null
  }

  async function countLeases(batchId: string): Promise<number> {
    const [rows] = await pool.query<Array<{ total: number | string }>>(
      'SELECT COUNT(*) AS total FROM motor_active_executions WHERE phase = ? AND LEFT(execution_id, ?) = ?',
      ['postdeploy_monitor', `postdeploy-${batchId}-`.length, `postdeploy-${batchId}-`],
    )
    return Number(rows[0]?.total ?? 0)
  }

  async function countOperationLog(batchId: string, reasonCode: string): Promise<number> {
    // motor_operation_log não tem coluna batch_id (migration 0054): a
    // transição carrega o batchId em result_json — CAST porque a coluna é JSON
    // (lição s2318: LIKE em JSON exige CAST(... AS CHAR)).
    const [rows] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_operation_log
        WHERE reason_code = ? AND CAST(result_json AS CHAR) LIKE ?`,
      [reasonCode, `%${batchId}%`],
    )
    return Number(rows[0]?.total ?? 0)
  }

  function asPayload(value: unknown): Record<string, unknown> {
    if (typeof value === 'string') return JSON.parse(value) as Record<string, unknown>
    return (value ?? {}) as Record<string, unknown>
  }

  function buildVerifier(opts: {
    maxConcurrent?: number
    heartbeatStaleSeconds?: number
    notify?: ReturnType<typeof vi.fn>
    workerResponse?: string
    onExecute?: () => void | Promise<void>
  } = {}): PostDeployVerifier {
    const worker = {
      executeTask: async () => {
        await opts.onExecute?.()
        return {
          success: true,
          response: opts.workerResponse ?? CONSISTENT,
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
    // Assinatura posicional: pool, worker, prompts, events, notifier, logger,
    // timeoutMs, maxRetries, maxCorrections, consoleApi, queueName,
    // maxConcurrent, laneRetryDelayMs, transport, ceiling, rescueConsole,
    // heartbeatStaleSeconds (subtarefa 3).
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
      undefined,
      opts.heartbeatStaleSeconds,
    )
  }

  it('(a) zumbi running com heartbeat vencido + lease viva NÃO ocupa a lane — batch novo é claimado e executado', async () => {
    const zombieBatch = 'deploy-zombie-lane-a'
    await seedBatch(zombieBatch)
    await seedVerification(zombieBatch, {
      status: 'running',
      heartbeatSecondsAgo: STALE_ZOMBIE_SECONDS,
      updatedMinutesAgo: 2, // updated_at NOVO: só o frescor do heartbeat identifica o zumbi
      retryCount: 1,
    })
    await seedLiveLease(zombieBatch)

    const newBatch = 'deploy-fresh-lane-a'
    await seedBatch(newBatch)
    let executed = 0
    const verifier = buildVerifier({ onExecute: () => { executed += 1 } })
    await verifier.handle(createMessage(newBatch))

    expect(executed).toBe(1)
    const fresh = await getVerification(newBatch)
    expect(fresh?.status).toBe('consistent')
    // Nenhum adiamento lane-full foi publicado para o batch novo.
    const [laneFullRows] = await pool.query<Array<{ id: number }>>(
      `SELECT id FROM motor_outbox WHERE execution_id LIKE ?`,
      [`%lane-full-%${newBatch}%`],
    )
    expect(laneFullRows.length).toBe(0)
    const [lfLog] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_operation_log
        WHERE reason_code = 'postdeploy_lane_full' AND message_id LIKE ?`,
      [`msg-${newBatch}%`],
    )
    expect(Number(lfLog[0]?.total ?? 0)).toBe(0)
  })

  it('(a2) running com heartbeat FRESCO + lease viva continua ocupando a lane (execução viva protegida)', async () => {
    const liveBatch = 'deploy-live-lane-a2'
    await seedBatch(liveBatch)
    await seedVerification(liveBatch, {
      status: 'running',
      heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS,
      updatedMinutesAgo: 2,
      retryCount: 0,
    })
    await seedLiveLease(liveBatch)

    const blockedBatch = 'deploy-blocked-a2'
    await seedBatch(blockedBatch)
    let executed = 0
    const verifier = buildVerifier({ onExecute: () => { executed += 1 } })
    await verifier.handle(createMessage(blockedBatch))

    expect(executed).toBe(0)
    const [lfRows] = await pool.query<Array<{ id: number; payload_json: unknown }>>(
      `SELECT id, payload_json FROM motor_outbox WHERE execution_id LIKE ?`,
      [`%${blockedBatch}%`],
    )
    expect(lfRows.length).toBe(1)
    expect(asPayload(lfRows[0]?.payload_json).batchId).toBe(blockedBatch)
    // A linha viva não foi tocada.
    const live = await getVerification(liveBatch)
    expect(live?.status).toBe('running')
  })

  it('(b) resumePendingRetries: stale→retry via outbox, lease purgada, transição única no operation log', async () => {
    const batchId = 'deploy-zombie-resume-b'
    await seedBatch(batchId)
    await seedVerification(batchId, {
      status: 'running',
      heartbeatSecondsAgo: STALE_ZOMBIE_SECONDS,
      updatedMinutesAgo: 2,
      retryCount: 0,
    })
    await seedLiveLease(batchId)

    const verifier = buildVerifier()
    await verifier.resumePendingRetries()

    const row = await getVerification(batchId)
    expect(row?.status).toBe('pending')
    expect(await countLeases(batchId)).toBe(0)

    const [outboxRows] = await pool.query<Array<{ execution_id: string; payload_json: unknown }>>(
      `SELECT execution_id, payload_json FROM motor_outbox WHERE execution_id LIKE ?`,
      [`%${batchId}%`],
    )
    expect(outboxRows.length).toBe(1)
    const payload = asPayload(outboxRows[0]?.payload_json)
    expect(payload.batchId).toBe(batchId)
    expect(payload.retry).toBe(true)

    // Transição gravada UMA única vez (CAS vencedor) — e continua única após
    // um segundo ciclo (a linha pending não re-casa com o predicate).
    expect(await countOperationLog(batchId, 'postdeploy_running_stale_rescued')).toBe(1)
    await verifier.resumePendingRetries()
    expect(await countOperationLog(batchId, 'postdeploy_running_stale_rescued')).toBe(1)
    const after = await getVerification(batchId)
    expect(after?.status).toBe('pending')
    const [outboxRows2] = await pool.query<Array<{ id: number }>>(
      `SELECT id FROM motor_outbox WHERE execution_id LIKE ?`,
      [`%${batchId}%`],
    )
    expect(outboxRows2.length).toBe(1)
  })

  it('(c) exaustão de retries: terminal stale + alerta nomeado, veredito preservado, zero reemissão', async () => {
    const batchId = 'deploy-zombie-exhausted-c'
    await seedBatch(batchId)
    await seedVerification(batchId, {
      status: 'running',
      heartbeatSecondsAgo: STALE_ZOMBIE_SECONDS,
      updatedMinutesAgo: 2,
      retryCount: 1, // == maxRetries default (1) ⇒ esgotado
      verdict: { status: 'INCONCLUSIVO', parseable: true, findings: [], raw: 'evidência do zumbi' },
    })
    const notify = vi.fn(async () => undefined)
    await seedLiveLease(batchId)

    const verifier = buildVerifier({ notify })
    await verifier.resumePendingRetries()

    const row = await getVerification(batchId)
    expect(row?.status).toBe('stale')
    expect(row?.verdict_json).not.toBeNull() // evidência preservada
    expect(await countLeases(batchId)).toBe(0)
    expect(notify).toHaveBeenCalledTimes(1)
    const notifyArg = notify.mock.calls[0]?.[0] as { blockReason: string }
    expect(notifyArg.blockReason).toBe('postdeploy_verification_stale')
    expect(await countOperationLog(batchId, 'postdeploy_running_stale_terminal')).toBe(1)
    const [outboxRows] = await pool.query<Array<{ id: number }>>(
      `SELECT id FROM motor_outbox WHERE execution_id LIKE ?`,
      [`%${batchId}%`],
    )
    expect(outboxRows.length).toBe(0)

    // Terminal nunca é re-casado pelas varreduras (predicate exige 'running').
    await verifier.resumePendingRetries()
    await verifier.bootScan()
    const after = await getVerification(batchId)
    expect(after?.status).toBe('stale')
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('(d) bootScan resgata a classe 567 e reexecuta (claim grava frescor novo)', async () => {
    const batchId = 'deploy-zombie-boot-d'
    await seedBatch(batchId)
    await seedVerification(batchId, {
      status: 'running',
      heartbeatSecondsAgo: STALE_ZOMBIE_SECONDS,
      updatedMinutesAgo: 2,
      retryCount: 0,
    })
    await seedLiveLease(batchId)

    let executed = 0
    const verifier = buildVerifier({ onExecute: () => { executed += 1 } })
    await verifier.bootScan()

    expect(executed).toBe(1)
    const row = await getVerification(batchId)
    expect(row?.status).toBe('consistent')
    expect(await countLeases(batchId)).toBe(0) // lease antiga purgada; a nova foi liberada no fim
    expect(await countOperationLog(batchId, 'postdeploy_running_stale_rescued')).toBe(1)
    // Claim da retomada gravou heartbeat (frescor de toda execução 'running').
    expect(row?.heartbeat_at).not.toBeNull()
  })

  it('(e) linha pré-mecanismo (heartbeat NULL) mantém semântica antiga: lease viva protege', async () => {
    const batchId = 'deploy-legacy-e'
    await seedBatch(batchId)
    await seedVerification(batchId, {
      status: 'running',
      heartbeatSecondsAgo: null,
      // Dentro da janela clássica (staleRunningMinutes = 20min default): 'live'
      // pela semântica ANTIGA. O resgate novo exige heartbeat NOT NULL, então
      // nenhuma varredura toca a linha — nem a lane libera (lease viva conta).
      updatedMinutesAgo: 5,
      retryCount: 1,
    })
    await seedLiveLease(batchId)

    const blockedBatch = 'deploy-blocked-e'
    await seedBatch(blockedBatch)
    let executed = 0
    const verifier = buildVerifier({ onExecute: () => { executed += 1 } })
    await verifier.handle(createMessage(blockedBatch))
    // Sem heartbeat o zumbi não é declarável pelo mecanismo novo — a lane
    // continua ocupada (comportamento pré-migração preservado; só o caminho
    // clássico de updated_at vencido resgata linhas antigas, intocado aqui).
    expect(executed).toBe(0)

    const legacy = await getVerification(batchId)
    expect(legacy?.status).toBe('running')
    await verifier.resumePendingRetries()
    const after = await getVerification(batchId)
    expect(after?.status).toBe('running')
    expect(await countLeases(batchId)).toBe(1) // lease não purgada (sem resgate)
    const [rescued] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_operation_log WHERE reason_code = 'postdeploy_running_stale_rescued'`,
    )
    expect(Number(rescued[0]?.total ?? 0)).toBe(0)
  })

  it('(f) claim pending→running grava heartbeat_at na própria linha', async () => {
    const batchId = 'deploy-claim-fresh-f'
    await seedBatch(batchId)
    await seedVerification(batchId, {
      status: 'pending',
      heartbeatSecondsAgo: null,
      updatedMinutesAgo: 0,
      retryCount: 1, // pending retry_count>0 ⇒ bootScan faz claim CAS
    })

    let heartbeatDuringRun: boolean | null = null
    const verifier = buildVerifier({
      onExecute: async () => {
        const row = await getVerification(batchId)
        heartbeatDuringRun = row?.heartbeat_at != null
      },
    })
    await verifier.bootScan()

    expect(heartbeatDuringRun).toBe(true)
    const row = await getVerification(batchId)
    expect(row?.status).toBe('consistent')
  })

  it('(g) resolver do prazo: default 2×timeoutMs retrocompatível, env override, inválido ⇒ default', () => {
    expect(resolvePostDeployHeartbeatStaleSeconds(900_000, {})).toBe(1800)
    expect(resolvePostDeployHeartbeatStaleSeconds(1_800_000, {})).toBe(3600)
    expect(resolvePostDeployHeartbeatStaleSeconds(Number.NaN, {})).toBe(1800) // default seguro
    expect(resolvePostDeployHeartbeatStaleSeconds(900_000, { [POSTDEPLOY_HEARTBEAT_STALE_SECONDS_ENV]: '45' })).toBe(45)
    expect(resolvePostDeployHeartbeatStaleSeconds(900_000, { [POSTDEPLOY_HEARTBEAT_STALE_SECONDS_ENV]: '0' })).toBe(1800)
    expect(resolvePostDeployHeartbeatStaleSeconds(900_000, { [POSTDEPLOY_HEARTBEAT_STALE_SECONDS_ENV]: 'abc' })).toBe(1800)
    expect(resolvePostDeployHeartbeatStaleSeconds(10_000, {})).toBe(60) // piso 60s
  })

  it('(h) migration 0143 (arquivo real) roda 2× sem efeito: guard __bg_ensure_column + ENUM aditivo', async () => {
    const sql = readFileSync(
      fileURLToPath(new URL('../../migrations/0143_postdeploy_lane_defer_state.sql', import.meta.url)),
      'utf8',
    )
    const chunks = sql
      .split('--> statement-breakpoint')
      .map(stripSqlComments)
      .filter(s => s.length > 0)

    // Dados vivos antes da re-aplicação (o guard não pode regravar nada).
    const batchId = 'deploy-migration-idem-h'
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, retry_count, lane_defer_count, created_at, updated_at)
       VALUES (?, 'consistent', 2, 7, NOW(), NOW())`,
      [batchId],
    )

    await expect((async () => {
      for (const chunk of chunks) await pool.query(chunk)
    })()).resolves.toBeUndefined()
    await expect((async () => {
      for (const chunk of chunks) await pool.query(chunk)
    })()).resolves.toBeUndefined()

    const [cols] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name = 'motor_postdeploy_verifications'
          AND column_name IN ('heartbeat_at', 'lane_defer_count', 'lane_last_defer_at')`,
    )
    expect(Number(cols[0]?.total ?? 0)).toBe(3)
    const [enumRows] = await pool.query<Array<{ column_type: string }>>(
      `SELECT COLUMN_TYPE AS column_type FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name = 'motor_postdeploy_verifications' AND column_name = 'status'`,
    )
    expect(String(enumRows[0]?.column_type)).toContain('stale')
    const [data] = await pool.query<Array<{ status: string; retry_count: number; lane_defer_count: number }>>(
      `SELECT status, retry_count, lane_defer_count FROM motor_postdeploy_verifications WHERE batch_id = ?`,
      [batchId],
    )
    expect(data[0]).toMatchObject({ status: 'consistent', retry_count: 2, lane_defer_count: 7 })
    const [procs] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM information_schema.routines
        WHERE routine_schema = DATABASE() AND routine_name = '__bg_ensure_column_0143'`,
    )
    expect(Number(procs[0]?.total ?? 0)).toBe(0) // procedure sempre removida ao final
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
  })
})
