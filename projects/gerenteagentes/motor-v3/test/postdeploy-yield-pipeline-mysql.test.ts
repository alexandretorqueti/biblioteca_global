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
import {
  PostDeployVerifier,
  POSTDEPLOY_VERIFIER_TEST_DDL,
  yieldCorrelationAnchor,
} from '../src/monitor/PostDeployVerifier.js'
import {
  PostDeployYieldReconciler,
  postDeployYieldReconcilerResourceKey,
} from '../src/monitor/PostDeployYieldReconciler.js'
import { MySqlOperationLogger } from '../src/commands/OperationLogger.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'

/**
 * task-p2-1385 subtarefa 4 — yield da verificação pós-deploy quando o pipeline
 * reativa (tarefa vai para 'análise' ou 'em andamento'). Requisito do usuário:
 * "Caso uma verificação pós deploy esteja rodando e uma tarefa for para análise
 * ou em andamento, ela deve ser pausada, e reiniciada quando o motor estiver
 * novamente em repouso."
 *
 * Cobertura (MySQL real em scratch — falha alto sem MySQL):
 * (a) pipeline OCUPADO + verificação 'running' com lease viva > grace →
 *     abortSession chamado (sonda 'alive'), lease purgada, linha volta a
 *     'pending' SEM consumir retry_count, mensagem retry re-enfileirada no
 *     outbox COM timestamp futuro (delay ≥ ~5min) âncora 'postdeploy-yield-',
 *     evento de auditoria 'postdeploy_yielded_pipeline_busy' gravado;
 * (b) motor em repouso → nada é pausado (reconciler no-op);
 * (c) verificação dentro do grace (lease recém-iniciada) → nada é pausado;
 * (d) linha terminal ('consistent') → nunca tocada;
 * (e) reconciler nunca lança em erro de banco (tick/reconcile fail-safe);
 * (f) idempotência entre ciclos: pausa vigente no outbox (pendente ainda não
 *     amadurecida) → segundo ciclo não re-abort nem duplica reemissão;
 * (i-j) task-p2-1401 subtarefa — gate `motor.postdeploy.require_idle` na lane de
 *     PAUSA: desligada ⇒ reconciler NÃO cede mesmo com pipeline ocupado; ligada/
 *     ausente ⇒ fluxo atual preservado bit-a-bit; falha de leitura da flag ⇒
 *     fail-safe ligado (cede normalmente).
 */

const CONSISTENT = 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.'
const QUEUE = 'motor.postdeploy'

/** test_gate_jobs: fora do MOTOR_SCRATCH_DDL; criada fiel ao predicado canônico (mesmo padrão gate-pipeline-idle). */
const TEST_GATE_JOBS_DDL = `CREATE TABLE \`test_gate_jobs\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`request_message_id\` varchar(100) NOT NULL,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`phase\` enum('baseline','post_dev','rework','monitor_recovery','pre_deploy') NOT NULL,
  \`status\` enum('pending','processing','completed','failed') NOT NULL DEFAULT 'pending',
  \`created_at\` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

/** Flag persistida em motor_configuracoes (mesmo padrão CAST AS JSON da suíte gate-pipeline-idle). */
const REQUIRE_IDLE_FLAG = 'motor.postdeploy.require_idle'
async function setRequireIdleFlag(pool: Pool, valorJson: string | null): Promise<void> {
  if (valorJson === null) {
    await pool.query(`DELETE FROM motor_configuracoes WHERE chave = ?`, [REQUIRE_IDLE_FLAG])
    return
  }
  await pool.query(
    `INSERT INTO motor_configuracoes (chave, tipo, valor, valor_padrao, regra_validacao, descricao)
     VALUES (?, 'boolean', CAST(? AS JSON), CAST('true' AS JSON), 'booleano', 'teste yield require_idle task-p2-1401')
     ON DUPLICATE KEY UPDATE valor = CAST(? AS JSON)`,
    [REQUIRE_IDLE_FLAG, valorJson, valorJson],
  )
}

/** mysql2-like com a flag ilegível (tabela fora do scratch) e o resto real. */
function createPoolWithBrokenFlagRead(realPool: Pool): { pool: Pool; brokenQueries: number[] } {
  const brokenQueries: number[] = []
  const wrapper = {
    query: vi.fn(async (rawSql: string, rawParams?: unknown[]) => {
      if (String(rawSql).toLowerCase().includes("'motor.postdeploy.require_idle'")) {
        brokenQueries.push(1)
        throw Object.assign(new Error('Table missing'), { code: 'ER_NO_SUCH_TABLE', errno: 1146 })
      }
      return await realPool.query(rawSql as never, rawParams as never) as never
    }),
  } as unknown as Pool & { query: ReturnType<typeof vi.fn> }
  return { pool: wrapper, brokenQueries }
}

/** motor_queue_leadership: lease do reconciler (tryAcquireIntegrationLease) — mesmo DDL dos testes de claim. */
const LEADERSHIP_DDL = `CREATE TABLE IF NOT EXISTS \`motor_queue_leadership\` (
  \`leadership_key\` varchar(191) NOT NULL,
  \`holder_id\` varchar(191) NOT NULL,
  \`lease_expires_at\` datetime(3) NOT NULL,
  \`acquired_at\` datetime(3) NOT NULL,
  \`updated_at\` datetime(3) NOT NULL,
  PRIMARY KEY (\`leadership_key\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const OPERATION_LOG_DDL = `CREATE TABLE IF NOT EXISTS \`motor_operation_log\` (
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
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

describe('postdeploy yield por reativação do pipeline (task-p2-1385 subtarefa 4)', () => {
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
    for (const ddl of [TEST_GATE_JOBS_DDL, LEADERSHIP_DDL, OPERATION_LOG_DDL]) {
      for (const statement of ddl.split(';').map(s => s.trim()).filter(Boolean)) {
        await pool.query(statement)
      }
    }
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
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (scratch) await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
  })

  // Varreduras são level-triggered e enxergam QUALQUER batch do scratch:
  // estado variável limpo a cada teste (lição s2319).
  afterEach(async () => {
    await pool.query(`DELETE FROM motor_postdeploy_verifications`)
    await pool.query(`DELETE FROM motor_active_executions`)
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`DELETE FROM motor_operation_log`)
    await pool.query(`DELETE FROM deploy_requests`)
    await pool.query(`DELETE FROM deploy_batches`)
    await pool.query(`DELETE FROM subtarefas`)
    await pool.query(`DELETE FROM task_runtime_facts`)
    await pool.query(`DELETE FROM test_gate_jobs`)
    await pool.query(`DELETE FROM motor_queue_leadership`)
    // Flag fora do vocabulário por default a cada teste (ausente ⇒ LIGADO fail-safe).
    await setRequireIdleFlag(pool, null)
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

  async function seedRunningVerification(batchId: string, sessionKey: string): Promise<void> {
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications
         (batch_id, status, verdict_json, retry_count, heartbeat_at, monitor_session_key, created_at, updated_at)
       VALUES (?, 'running', NULL, 0, NOW(), ?, DATE_SUB(NOW(), INTERVAL 4 HOUR), NOW())`,
      [batchId, sessionKey],
    )
  }

  /** Lease postdeploy_monitor VIVA; idade da execução controlada por `startedMinutesAgo` (grace). */
  async function seedLiveLease(batchId: string, startedMinutesAgo: number): Promise<string> {
    const executionId = `postdeploy-${batchId}-1700000000000`
    await pool.query(
      `INSERT INTO motor_active_executions
         (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES (?, 1, NULL, 'postdeploy_monitor', 'vllm', 'test-model',
         DATE_SUB(NOW(), INTERVAL ? MINUTE), NOW(), DATE_ADD(NOW(), INTERVAL 20 MINUTE))`,
      [executionId, startedMinutesAgo],
    )
    return executionId
  }

  /** Motor OCUPADO (pipeline reativado): subtarefa 'running' — mesmo fato lido pelo predicado canônico. */
  async function makePipelineBusy(): Promise<void> {
    await pool.query(
      `INSERT INTO subtarefas (id, tarefa_id, seq, titulo, status) VALUES (9101, 1, 1, 'Sub em andamento', 'running')`,
    )
  }

  async function getVerification(batchId: string) {
    const [rows] = await pool.query<Array<{
      status: string
      retry_count: number
      verdict_json: unknown
    }>>('SELECT status, retry_count, verdict_json FROM motor_postdeploy_verifications WHERE batch_id = ?', [batchId])
    return rows[0] ?? null
  }

  async function getYieldOutboxRows(batchId: string) {
    const [rows] = await pool.query<Array<{
      message_id: string
      type: string
      task_id: string
      correlation_id: string
      status: string
      futureSeconds: number | string
      payload_json: string
    }>>(
      `SELECT message_id, type, task_id, correlation_id, status,
              CAST(TIMESTAMPDIFF(SECOND, NOW(), timestamp) AS SIGNED) AS futureSeconds,
              CAST(payload_json AS CHAR) AS payload_json
         FROM motor_outbox
        WHERE destination_queue = ? AND correlation_id LIKE ?
        ORDER BY id ASC`,
      [QUEUE, `${yieldCorrelationAnchor(batchId)}%`],
    )
    return rows
  }

  async function countLeases(batchId: string): Promise<number> {
    const [rows] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_active_executions
        WHERE phase = 'postdeploy_monitor'
          AND LEFT(execution_id, CHAR_LENGTH(?) + 12) = CONCAT('postdeploy-', ?, '-')`,
      [batchId, batchId],
    )
    return Number(rows[0]?.total ?? 0)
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

  interface ConsoleModes { [sessionKey: string]: 'alive' | 'dead' | 'done' | 'unknown' }
  function buildVerifier(opts: { consoleModes?: ConsoleModes; noConsole?: boolean } = {}) {
    const worker = {
      executeTask: async () => ({ success: true, response: CONSISTENT, attempts: 1, model: 'test-model', error: null }),
    } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = {
      resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }),
    } as unknown as PostDeployPromptResolver
    const events = { record: vi.fn(async () => undefined) } as unknown as TaskEventSink & { record: ReturnType<typeof vi.fn> }
    const notifier = { notify: async () => undefined } as unknown as MonitorHumanNotifier
    const abortSession = vi.fn(async () => ({ aborted: true }))
    const rescueConsole = {
      getSessionStatus: vi.fn(async ({ sessionKey }: { sessionKey: string }) => {
        const mode = opts.consoleModes?.[sessionKey] ?? 'unknown'
        if (mode === 'alive') return { laneBusy: true }
        if (mode === 'done') return { isComplete: true, lastResponse: CONSISTENT }
        if (mode === 'dead') throw Object.assign(new Error('session not found: 404'), { status: 404 })
        return { isComplete: false }
      }),
      abortSession,
    }
    // Slots posicionais (mesma ordem dos testes-irmãos): pool, worker, prompts,
    // events, notifier, logger, timeoutMs, maxRetries, maxCorrections,
    // consoleApi, queueName, maxConcurrent, ... , rescueConsole no fim útil.
    const verifier = new PostDeployVerifier(
      pool,
      worker,
      prompts,
      events,
      notifier,
      new MySqlOperationLogger(pool),
      undefined, undefined, undefined, undefined,
      QUEUE,
      1,
      undefined, undefined, undefined,
      opts.noConsole ? undefined : (rescueConsole as never),
    )
    return { verifier, events, abortSession, rescueConsole }
  }

  // ── (a) pipeline ocupado + verificação running > grace → pausa completa ──
  it('(a) ocupado + running fora do grace: abort, lease purgada, pending sem retry_count, re-enfileirada com delay, auditoria', async () => {
    const batchId = 'deploy-yield-a'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'sk-yield-a')
    const executionId = await seedLiveLease(batchId, 40) // idade 40min > grace 5min
    await makePipelineBusy()

    const { verifier, events, abortSession } = buildVerifier({ consoleModes: { 'sk-yield-a': 'alive' } })
    const reconciler = new PostDeployYieldReconciler(pool, verifier, {
      intervalMs: 60_000, graceMs: 300_000, instanceIdOverride: 'yield-test-a',
    })
    const result = await reconciler.reconcile()

    expect(result.candidates).toBe(1)
    expect(result.yieldedProjects).toEqual(['test-project'])
    // Abort CANÔNICO via Console (nunca mensagem em sessão com run ativo — incidente 1137).
    expect(abortSession).toHaveBeenCalledTimes(1)
    expect(abortSession.mock.calls[0]?.[0]).toMatchObject({ sessionKey: 'sk-yield-a', agentId: 'test-agent' })
    // Lease postdeploy_monitor purgada (lane liberada para o pipeline).
    expect(await countLeases(batchId)).toBe(0)
    expect(await pool.query('SELECT 1 FROM motor_active_executions WHERE execution_id = ?', [executionId]).then(([r]) => (r as unknown[]).length)).toBe(0)
    // Pausa ≠ falha: linha 'pending', retry_count intacto, veredito intocado.
    const pv = await getVerification(batchId)
    expect(pv?.status).toBe('pending')
    expect(pv?.retry_count).toBe(0)
    expect(pv?.verdict_json).toBeNull()
    // Re-enfileiramento com histerese: mensagem retry futura (≥ ~5min), âncora canônica, fila dedicada.
    const outbox = await getYieldOutboxRows(batchId)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.type).toBe('DEPLOY_BATCH_SUCCEEDED')
    expect(outbox[0]?.status).toBe('pending')
    expect(outbox[0]?.task_id).toBe('task-001')
    expect(Number(outbox[0]?.futureSeconds)).toBeGreaterThanOrEqual(240)
    expect(JSON.parse(String(outbox[0]?.payload_json))).toMatchObject({ batchId, retry: true })
    // Auditoria: evento de domínio + linha no operation log.
    expect(events.record.mock.calls.some(c => String(c[1]) === 'postdeploy_yielded_pipeline_busy')).toBe(true)
    expect(await countOperationLog(batchId, 'postdeploy_yielded_pipeline_busy')).toBe(1)
  })

  // ── (b) motor em repouso → nada pausado ──
  it('(b) pipeline em repouso: reconciler não pausa nada', async () => {
    const batchId = 'deploy-yield-idle'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'sk-yield-idle')
    await seedLiveLease(batchId, 40)
    // Sem subtarefas/analise/gate jobs: predicado canônico = repouso.

    const { verifier, abortSession } = buildVerifier({ consoleModes: { 'sk-yield-idle': 'alive' } })
    const reconciler = new PostDeployYieldReconciler(pool, verifier, { instanceIdOverride: 'yield-test-b' })
    const result = await reconciler.reconcile()

    expect(result.candidates).toBe(0) // repouso: short-circuit do gate ANTES de contar/contar-qualquer-coisa
    expect(result.yieldedProjects).toEqual([])
    expect(abortSession).not.toHaveBeenCalled()
    const pv = await getVerification(batchId)
    expect(pv?.status).toBe('running')
    expect(await countLeases(batchId)).toBe(1)
    expect(await getYieldOutboxRows(batchId)).toHaveLength(0)
  })

  // ── (c) grace: corrida recém-iniciada nunca é abortada ──
  it('(c) verificação dentro do grace (lease < 5min): nada pausado', async () => {
    const batchId = 'deploy-yield-grace'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'sk-yield-grace')
    await seedLiveLease(batchId, 1) // idade 1min < grace 5min
    await makePipelineBusy()

    const { verifier, abortSession } = buildVerifier({ consoleModes: { 'sk-yield-grace': 'alive' } })
    const reconciler = new PostDeployYieldReconciler(pool, verifier, { graceMs: 300_000, instanceIdOverride: 'yield-test-c' })
    const result = await reconciler.reconcile()

    expect(result.candidates).toBe(1)
    expect(result.yieldedProjects).toEqual([])
    expect(abortSession).not.toHaveBeenCalled()
    const pv = await getVerification(batchId)
    expect(pv?.status).toBe('running')
    expect(await countLeases(batchId)).toBe(1)
    expect(await getYieldOutboxRows(batchId)).toHaveLength(0)
  })

  // ── (d) linha terminal nunca é tocada ──
  it('(d) linha terminal (consistent): reconciler ignora', async () => {
    const batchId = 'deploy-yield-terminal'
    await seedBatch(batchId)
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications
         (batch_id, status, verdict_json, retry_count, heartbeat_at, monitor_session_key, created_at, updated_at)
       VALUES (?, 'consistent', ?, 0, NOW(), 'sk-yield-term', DATE_SUB(NOW(), INTERVAL 4 HOUR), NOW())`,
      [batchId, JSON.stringify({ status: 'CONSISTENTE', raw: CONSISTENT })],
    )
    await seedLiveLease(batchId, 40)
    await makePipelineBusy()

    const { verifier, abortSession } = buildVerifier({ consoleModes: { 'sk-yield-term': 'alive' } })
    const reconciler = new PostDeployYieldReconciler(pool, verifier, { instanceIdOverride: 'yield-test-d' })
    const result = await reconciler.reconcile()

    expect(result.candidates).toBe(0)
    expect(abortSession).not.toHaveBeenCalled()
    const pv = await getVerification(batchId)
    expect(pv?.status).toBe('consistent')
    expect(await getYieldOutboxRows(batchId)).toHaveLength(0)
  })

  // ── (e) reconciler nunca lança em erro de banco ──
  it('(e) erro de banco no scan/predicado: tick não lança e ciclo é no-op', async () => {
    const brokenPool = {
      query: vi.fn(async () => { throw Object.assign(new Error('table missing'), { code: 'ER_NO_SUCH_TABLE', errno: 1146 }) }),
    } as unknown as Pool
    const seen: string[] = []
    const verifierStub = {
      yieldRunningForPipeline: async () => { seen.push('yield'); return { yielded: 1 } },
    }
    const reconciler = new PostDeployYieldReconciler(brokenPool, verifierStub, { instanceIdOverride: 'yield-test-e' })
    await expect(reconciler.tick()).resolves.toBeUndefined()
    const result = await reconciler.reconcile()
    expect(result).toEqual({ candidates: 0, yieldedProjects: [] })
    expect(seen).toEqual([]) // scan falhou ⇒ jamais delega o abort
  })

  // ── (f) idempotência: pausa vigente no outbox não duplica por ciclo ──
  it('(f) dois ciclos seguidos não duplicam abort nem reemissão', async () => {
    const batchId = 'deploy-yield-repeat'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'sk-yield-repeat')
    await seedLiveLease(batchId, 40)
    await makePipelineBusy()

    const { verifier, abortSession } = buildVerifier({ consoleModes: { 'sk-yield-repeat': 'alive' } })
    const reconciler = new PostDeployYieldReconciler(pool, verifier, { instanceIdOverride: 'yield-test-f' })

    const first = await reconciler.reconcile()
    expect(first.yieldedProjects).toEqual(['test-project'])

    // Cenário agressivo: a linha voltou a 'running' com lease viva (ex.: outro
    // caminho re-promoveu) enquanto a mensagem do yield ainda NÃO amadureceu no
    // outbox ⇒ pausa vigente; o ciclo deve AGUARDAR, sem re-abort nem 2ª mensagem.
    await pool.query(
      `UPDATE motor_postdeploy_verifications SET status = 'running', updated_at = NOW() WHERE batch_id = ?`,
      [batchId],
    )
    await seedLiveLease(batchId, 40)
    const second = await reconciler.reconcile()
    expect(second.yieldedProjects).toEqual([])
    expect(abortSession).toHaveBeenCalledTimes(1)
    expect(await getYieldOutboxRows(batchId)).toHaveLength(1)
    // O guard NÃO toca estado: apenas segura a pausa redundante; a linha fica
    // como está e a retomada acontece quando a mensagem do outbox amadurecer.
    const pv = await getVerification(batchId)
    expect(pv?.status).toBe('running')
  })

  // ── (g) sonda não-alive: nunca aborta, não pausa (regra R1 da sonda) ──
  it('(g) sonda done/unknown: Nenhuma pausa — abort jamais chamado', async () => {
    const batchId = 'yield-nonalive'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'sk-done')
    await seedLiveLease(batchId, 40)

    const { verifier, abortSession } = buildVerifier({ consoleModes: { 'sk-done': 'done' } })
    const summary = await verifier.yieldRunningForPipeline('pipeline_busy', { batchIds: [batchId] })

    expect(summary.candidates).toBe(1)
    expect(summary.aborted).toBe(0)
    expect(summary.yielded).toBe(0)
    expect(abortSession).not.toHaveBeenCalled()
    const pv = await getVerification(batchId)
    expect(pv?.status).toBe('running') // sessão terminou: quem decide é o resgate de veredito, não o yield
    expect(await getYieldOutboxRows(batchId)).toHaveLength(0)
  })

  // ── (i) task-p2-1401: flag DESLIGADA + pipeline ocupado ⇒ NÃO cede nada ──
  it('(i) require_idle=false + pipeline ocupado: reconciler não pausa nem loga anything', async () => {
    const batchId = 'deploy-yield-flag-off'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'sk-yield-flagoff')
    await seedLiveLease(batchId, 40) // idade > grace — se a lane pausasse, abortaria
    await makePipelineBusy()
    await setRequireIdleFlag(pool, 'false')

    const { verifier, events, abortSession } = buildVerifier({ consoleModes: { 'sk-yield-flagoff': 'alive' } })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const reconciler = new PostDeployYieldReconciler(pool, verifier, {
        intervalMs: 60_000, graceMs: 300_000, instanceIdOverride: 'yield-test-i',
      })
      const result = await reconciler.reconcile()

      // Short-circuit ANTES de contar candidatas (flag desligada ⇒ zero trabalho).
      expect(result).toEqual({ candidates: 0, yieldedProjects: [] })
      // Zero yield/abort/pausa de qualquer espécie.
      expect(abortSession).not.toHaveBeenCalled()
      expect(events.record.mock.calls.some(c => String(c[1]) === 'postdeploy_yielded_pipeline_busy')).toBe(false)
      expect(await getYieldOutboxRows(batchId)).toHaveLength(0)
      // Nada tocado no estado persistido: verificação segue running com lease viva.
      const pv = await getVerification(batchId)
      expect(pv?.status).toBe('running')
      expect(pv?.retry_count).toBe(0)
      expect(await countLeases(batchId)).toBe(1)
    } finally {
      warnSpy.mockRestore()
    }
  })

  // ── (j) task-p2-1401: flag LIGADA explicitamente ⇒ cede como hoje ──
  it('(j) require_idle=true explícito + pipeline ocupado: comportamento atual preservado', async () => {
    const batchId = 'deploy-yield-flag-on'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'sk-yield-flagon')
    await seedLiveLease(batchId, 40)
    await makePipelineBusy()
    await setRequireIdleFlag(pool, 'true')

    const { verifier, abortSession } = buildVerifier({ consoleModes: { 'sk-yield-flagon': 'alive' } })
    const reconciler = new PostDeployYieldReconciler(pool, verifier, {
      intervalMs: 60_000, graceMs: 300_000, instanceIdOverride: 'yield-test-j',
    })
    const result = await reconciler.reconcile()

    expect(result.candidates).toBe(1)
    expect(result.yieldedProjects).toEqual(['test-project'])
    expect(abortSession).toHaveBeenCalledTimes(1)
    const pv = await getVerification(batchId)
    expect(pv?.status).toBe('pending') // pausada (não é falha): retry_count intacto.
    expect(await getYieldOutboxRows(batchId)).toHaveLength(1)
  })

  // ── (k) task-p2-1401: leitura da flag FALHA ⇒ fail-safe LIGADO (cede) ──
  it('(k) require_idle ilegível + pipeline ocupado: fail-safe ligado — cede normalmente', async () => {
    const batchId = 'deploy-yield-flagerr'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'sk-yield-flagerr')
    await seedLiveLease(batchId, 40)
    await makePipelineBusy()

    const { pool: brokenPool } = createPoolWithBrokenFlagRead(pool)
    const seen: string[] = []
    const verifierStub = {
      yieldRunningForPipeline: async () => { seen.push('yield'); return { yielded: 1 } },
    }
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const reconciler = new PostDeployYieldReconciler(brokenPool, verifierStub, { instanceIdOverride: 'yield-test-k' })
      const result = await reconciler.reconcile()

      // Falha de leitura NÃO vira desligado: assume ligada e segue o fluxo atual.
      expect(result.candidates).toBe(1)
      expect(seen).toEqual(['yield'])
      expect(warnSpy).toHaveBeenCalled() // falha logada (fail-safe visível).
    } finally {
      warnSpy.mockRestore()
    }
  })

  // ── (h) chave de claim do reconciler (contrato de lease por projeto) ──
  it('(h) resource key do claim segue o padrão project:<slug>:postdeploy-yield-reconciler', () => {
    expect(postDeployYieldReconcilerResourceKey('test-project')).toBe('project:test-project:postdeploy-yield-reconciler')
  })
})
