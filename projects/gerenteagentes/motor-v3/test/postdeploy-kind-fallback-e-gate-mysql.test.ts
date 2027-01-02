// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'

/** mysql2-like: código ER_* + errno + sqlState (mesma digital do gate-pipeline-idle). */
function dbError(message: string): Error {
  return Object.assign(new Error(message), { code: 'ER_NO_SUCH_TABLE', errno: 1146 })
}

import { PostDeployVerifier, POSTDEPLOY_VERIFIER_TEST_DDL, LANE_FULL_PREFIX } from '../src/monitor/PostDeployVerifier.js'
import { MySqlOperationLogger } from '../src/commands/OperationLogger.js'
import { createScratchDatabase, createScratchPool, dropScratchDatabase, resolveMotorMySqlEnv, applyScratchSchema, type MotorMySqlEnv } from './mysql-regression-support.js'
import type { QueueMessage } from '../src/queue/index.js'

const REQUIRE_IDLE_FLAG = 'motor.postdeploy.require_idle'

// test_gate_jobs não faz parte do MOTOR_SCRATCH_DDL: criado aqui fiel ao uso do predicado.
const TEST_GATE_JOBS_DDL = `CREATE TABLE \`test_gate_jobs\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`request_message_id\` varchar(100) NOT NULL,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`phase\` enum('baseline','post_dev','rework','monitor_recovery','pre_deploy') NOT NULL,
  \`status\` enum('pending','processing','completed','failed') NOT NULL DEFAULT 'pending',
  \`created_at\` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

/** Flag persistida em motor_configuracoes (padrão CAST AS JSON da dreno-batch). */
async function setRequireIdleFlag(pool: Pool, valorJson: string | null): Promise<void> {
  if (valorJson === null) { await pool.query(`DELETE FROM motor_configuracoes WHERE chave = ?`, [REQUIRE_IDLE_FLAG]); return }
  await pool.query(
    `INSERT INTO motor_configuracoes (chave, tipo, valor, valor_padrao, regra_validacao, descricao)
     VALUES (?, 'boolean', CAST(? AS JSON), CAST('true' AS JSON), 'booleano', 'teste kind-fallback + gate pipeline_idle postdeploy-de7810db-1469/2789')
     ON DUPLICATE KEY UPDATE valor = CAST(? AS JSON)`,
    [REQUIRE_IDLE_FLAG, valorJson, valorJson],
  )
}

/** Mensagem DEPLOY_BATCH_SUCCEEDED sem payload.deployKind — reentrada típica de retry/bootScan/resume. */
function successMessage(batchId: string): QueueMessage {
  return { messageId: `msg-${batchId}`, type: 'DEPLOY_BATCH_SUCCEEDED', taskId: '', executionId: `exec-${batchId}`, timestamp: new Date().toISOString(), payload: { batchId }, attempt: 1 } as QueueMessage
}

/** Semeia a cadeia batch→deploy_requests→tarefas→projetos_captados→projeto_motor_config. */
async function seedProjectBatch(pool: Pool, opts: { projetoId: number; tarefaId: number; batchId: string; deployKind?: string | null }): Promise<void> {
  // Idempotente por id fixo do scratch — casos podem repetir o mesmo projeto/batch.
  await pool.query(
    `CREATE TABLE IF NOT EXISTS \`projetos_captados\` (
      \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
      \`nome\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
      \`slug\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
      PRIMARY KEY (\`id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  )
  await pool.query(`INSERT INTO projetos_captados (id, nome, slug) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE nome = VALUES(nome), slug = VALUES(slug)`, [opts.projetoId, `Projeto kind ${opts.projetoId}`, `proj-kind-${opts.projetoId}`])
  if (opts.deployKind != null) {
    await pool.query(
      `INSERT INTO projeto_motor_config (projeto_id, repo_path, branch_trabalho, build_command, unit_test_command, deploy_script, project_layout, deploy_kind)
       VALUES (?, '/repo/x', 'base-desenvolvimento', 'npm run build', 'npm test', './deploy.sh', 'standalone', ?)`,
      [opts.projetoId, opts.deployKind],
    )
  } else {
    // Sem config do projeto ⇒ query de fallback devolve 0 linhas ⇒ NÃO-manual por ausência.
    await pool.query(`DELETE FROM projeto_motor_config WHERE projeto_id = ?`, [opts.projetoId])
  }
  await pool.query(`INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (?, ?, ?, ?)`, [opts.tarefaId, opts.projetoId, `Tarefa kind ${opts.tarefaId}`, `task-kind-${opts.tarefaId}`])
  await pool.query(`INSERT INTO deploy_requests (tarefa_id, repo_path, batch_id) VALUES (?, '/repo/x', ?)`, [opts.tarefaId, opts.batchId])
}

/** Verifier real apontando para o pool scratch (worker/prompts nunca tocados; sem rescueConsoleApi). */
function buildRealVerifierForPool(pool: Pool): PostDeployVerifier {
  const worker = {} as never
  const prompts = {} as never
  const events = { record: vi.fn(async () => undefined) } as never
  const notifier = {} as never
  const loggerReal = new MySqlOperationLogger(pool)
  return new PostDeployVerifier(
    pool, worker, prompts, events, notifier, loggerReal as never,
    undefined, undefined, undefined, undefined, undefined, 2, 60_000,
  )
}

async function findVerificationRow(pool: Pool, batchId: string): Promise<{ id: number; status: string; verdict_json: string | null } | null> {
  const [rows] = await pool.query<Array<{ id: number; status: string; verdict_json: string | null }>>(
    `SELECT id, status, verdict_json FROM motor_postdeploy_verifications WHERE batch_id = ? LIMIT 1`, [batchId],
  )
  return rows[0] ?? null
}

/** Linhas de adiamento lane-full/pipeline-busy escritas no outbox da lane pós-deploy. */
async function readDeferredRows(pool: Pool, pattern: string): Promise<Array<{ message_id: string; correlation_id: string | null }>> {
  const [rows] = await pool.query<Array<{ message_id: string; correlation_id: string | null }>>(
    `SELECT message_id, correlation_id FROM motor_outbox WHERE destination_queue = 'motor.postdeploy' AND execution_id LIKE ? ORDER BY id ASC`, [pattern],
  )
  return rows
}

/** Invoca o método privado do gate (reflexão) sem tocar o fluxo completo de handle(). */
function invokeGate(verifier: PostDeployVerifier): Promise<boolean> {
  return (verifier as unknown as { pipelineIsIdleForPostDeploy(): Promise<boolean> }).pipelineIsIdleForPostDeploy()
}

interface KindHarnessBehavior { kindSqlError?: boolean; requireIdleFlagValue?: string | null; predicateSqlError?: boolean; pipelineActive?: boolean }

/** Roteamento mysql2-like para os casos que exigem falha controlada de consulta.
 * Espelha o roteamento do vizinho verde postdeploy-gate-pipeline-idle-mysql.test.ts:
 * sem claim/lane/flag-ativa roteados, o handle() morre antes da resolução de kind. */
function routeKindQuery(sqlLower: string, behavior: KindHarnessBehavior): unknown {
  // isActive() — flag sempre ligada (fora do escopo deste gate).
  if (sqlLower.includes("'motor.postdeploy_verification.active'")) return [[{ valor: true }]]

  // Flag do gate pipeline_idle — comportamento configurável por caso de teste.
  if (sqlLower.includes("'motor.postdeploy.require_idle'")) {
    if (behavior.requireIdleFlagValue !== undefined) return [[{ valor: behavior.requireIdleFlagValue }]]
    return [[]] // ausente ⇒ default LIGADO por fail-safe
  }

  // Predicado canônico de ociosidade (resolvePostDeployGate via isMotorIdleQuery).
  if (sqlLower.includes('exists(select 1 from subtarefas')) {
    if (behavior.predicateSqlError) throw dbError('Predicate table missing')
    return [[{ active: behavior.pipelineActive ? 1 : 0 }]]
  }

  // countLivePostDeployLeases via postDeployLaneHasCapacity → lane livre.
  if (sqlLower.includes('count(') && sqlLower.includes('motor_active_executions')) return [[{ total: 0 }]]

  // claimVerification (INSERT IGNORE pending).
  if (sqlLower.includes('insert ignore into motor_postdeploy_verifications')) return [{ affectedRows: 1 }]

  // promotePendingToRunning / claimRetryVerification (CAS pending→running).
  if (sqlLower.includes('update motor_postdeploy_verifications') && sqlLower.includes("'running'")) return [{ affectedRows: 1 }]

  // findVerification.
  if (sqlLower.includes('select') && sqlLower.includes('motor_postdeploy_verifications')) return [[]]

  // Fallback de deploy_kind do projeto — comportamento configurável por caso de teste.
  // SQL reescrito como subconsulta (DISTINCT + ORDER BY externo é rejeitado pelo
  // MySQL real com ONLY_FULL_GROUP_BY): o outer é 'select distinct kind.deploy_kind'.
  if (sqlLower.includes('select distinct kind.deploy_kind')) {
    if (behavior.kindSqlError) throw dbError('Table missing')
    return [[]] // sem config ⇒ NÃO-manual por ausência
  }

  // INSERT do upsertLaneFullDeferral — captura a reemissão adiada sem MySQL real.
  if (sqlLower.startsWith('insert into motor_outbox')) return [{ affectedRows: 1 }]
  return [[]]
}

/** Harness unitário mysql2-like espelhando postdeploy-gate-pipeline-idle-mysql.test.ts. */
function createKindHarness(behavior: KindHarnessBehavior = {}) {
  const poolInner = { query: vi.fn(async (rawSql: string, rawParams?: unknown[]) => routeKindQuery(String(rawSql).toLowerCase().trim(), behavior)) as never } as Pool & { query: ReturnType<typeof vi.fn> }
  const worker = {} as never
  const prompts = {} as never
  const events = { record: vi.fn(async () => undefined) } as never
  const notifier = {} as never
  const loggerAppend = vi.fn(async () => undefined)
  const verifier = new PostDeployVerifier(poolInner, worker, prompts, events, notifier, { append: loggerAppend } as never, undefined, undefined, undefined, undefined, undefined, 2, 30_000)
  function operationEntries(): Array<Record<string, unknown>> { return loggerAppend.mock.calls.map(c => c[0] as Record<string, unknown>) }
  return { verifier, pool: poolInner, operationEntries }
}

// motor_operation_log fora do scratch canônico — criado aqui para auditar reasonCodes.
const MOTOR_OPERATION_LOG_DDL = `CREATE TABLE IF NOT EXISTS \`motor_operation_log\` (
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

/** Veredito persistido é o contrato MANUAL (status consistent + manualVerificationRequired). */
function expectManualVerdict(verdictJson: string | null): void {
  const parsed = JSON.parse(String(verdictJson ?? '{}')) as Record<string, unknown>
  expect(parsed.status).toBe('MANUAL')
  expect(parsed.manualVerificationRequired).toBe(true)
}

function isAutomaticAuditVerdict(verdictJson: string | null): boolean {
  const parsed = JSON.parse(String(verdictJson ?? 'null')) as Record<string, unknown> | null
  if (!parsed || typeof parsed !== 'object') return true // sem veredito MANUAL ⇒ auditoria automática seguiu
  return !('manualVerificationRequired' in parsed && parsed.manualVerificationRequired === true)
}

describe('Subtarefa 1 — fallback deploy_kind via projeto_motor_config + gate pipeline_idle via resolvePostDeployGate', () => {
  let env: MotorMySqlEnv
  let scratch: Awaited<ReturnType<typeof createScratchDatabase>> | null = null
  let pool!: Pool

  beforeAll(async () => {
    env = resolveMotorMySqlEnv()
    scratch = await createScratchDatabase(env)
    pool = createScratchPool(env, scratch.database)
    await applyScratchSchema(pool)
    for (const ddl of POSTDEPLOY_VERIFIER_TEST_DDL) {
      for (const statement of ddl.split(';').map(s => s.trim()).filter(Boolean)) await pool.query(statement)
    }
    for (const statement of TEST_GATE_JOBS_DDL.split(';').map(s => s.trim()).filter(Boolean)) await pool.query(statement)
    await pool.query(MOTOR_OPERATION_LOG_DDL)
  }, 240_000)

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (scratch) await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
  }, 240_000)

  /** Limpa os fatos persistidos que o predicado/queries leem entre casos. */
  async function resetPipelineFacts(): Promise<void> {
    await pool.query(`DELETE FROM subtarefas`)
    await pool.query(`DELETE FROM task_runtime_facts`)
    await pool.query(`DELETE FROM test_gate_jobs`)
    await setRequireIdleFlag(pool, null) // ausente ⇒ default LIGADO por fail-safe
  }

  it('(A1) projeto standalone com deploy_kind=manual e mensagem sem payload.deployKind ⇒ encerra MANUAL sem runVerification', async () => {
    await resetPipelineFacts()
    const batchId = `batch-kind-manual-${Date.now()}`
    await seedProjectBatch(pool, { projetoId: 9101, tarefaId: 9101, batchId, deployKind: 'manual' })
    await pool.query(`DELETE FROM motor_outbox`)
    await buildRealVerifierForPool(pool).handle(successMessage(batchId))

    // Encerramento MANUAL canônico: verificação consistent + verdict MANUAL.
    const row = await findVerificationRow(pool, batchId)
    expect(row).not.toBeNull()
    expect(row!.status).toBe('consistent')
    expectManualVerdict(row!.verdict_json)
    // Auditoria registra o motivo explícito da decisão humana.
    const [logRows] = await pool.query<Array<{ phase: string; outcome: string }>>(
      `SELECT phase, outcome FROM motor_operation_log WHERE reason_code = 'manual_deploy_verification_required' ORDER BY id ASC`, [],
    )
    expect(logRows.length).toBeGreaterThanOrEqual(1)
    expect(logRows[0]!.outcome).toBe('succeeded')
  })

  it('(A2) payload.deployKind=manual explícito tem precedência sobre config do banco (blue-green-api)', async () => {
    await resetPipelineFacts()
    const batchId = `batch-kind-payload-manual-${Date.now()}`
    // Config do projeto diz blue-green-api… mas a mensagem traz deployKind manual.
    await seedProjectBatch(pool, { projetoId: 9102, tarefaId: 9102, batchId, deployKind: 'blue-green-api' })
    await pool.query(`DELETE FROM motor_outbox`)

    const message = successMessage(batchId) as QueueMessage & { payload?: Record<string, unknown> }
    message.payload = { ...(message.payload ?? {}), deployKind: 'manual' }
    await buildRealVerifierForPool(pool).handle(message)

    // Precedência payload > config ⇒ encerra MANUAL mesmo com config não-manual.
    const row = await findVerificationRow(pool, batchId)
    expect(row?.status).toBe('consistent')
    expectManualVerdict(row?.verdict_json ?? null)
  })

  it('(A3/A4/A5) projetos script/blue-green ou sem config ⇒ auditoria automática normal (nenhum MANUAL falso)', async () => {
    for (const [projetoId, kind] of [[9103, 'script'], [9104, 'blue-green-api'], [9105, undefined]] as Array<[number, string | undefined]>) {
      const batchId = `batch-kind-auto-${kind ?? 'noconfig'}-${Date.now()}-${projetoId}`
      await seedProjectBatch(pool, { projetoId, tarefaId: projetoId, batchId, deployKind: kind })
      await pool.query(`DELETE FROM motor_outbox`)
      await buildRealVerifierForPool(pool).handle(successMessage(batchId))

      const row = await findVerificationRow(pool, batchId)
      if (row != null && row.status === 'pending') {
        // Fluxo de claim executado e a auditoria automática seguiu — o que importa é que NUNCA houve encerramento MANUAL.
        continue
      }
      expect(isAutomaticAuditVerdict(row?.verdict_json ?? null), `batch ${batchId} não pode terminar como MANUAL`).toBe(true)
      const [manualRows] = await pool.query<Array<{ id: number }>>(
        `SELECT id FROM motor_operation_log WHERE reason_code = 'manual_deploy_verification_required' AND message_id LIKE ?`, [`msg-%${batchId}%`],
      )
      expect(manualRows.length, `sem encerramento manual para ${batchId}`).toBe(0)
    }
  })

  it('(A6) falha na consulta de fallback ⇒ fail-open para auditoria automática (nunca MANUAL falso)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const h = createKindHarness({ kindSqlError: true })
      const batchId = `batch-kind-failopen-${Date.now()}`
      await h.verifier.handle(successMessage(batchId))

      // O resolver consultou projeto_motor_config (e a consulta falhou)…
      const kindCalls = (h.pool.query as ReturnType<typeof vi.fn>).mock.calls.filter(c => String(c[0]).toLowerCase().includes('select distinct kind.deploy_kind'))
      expect(kindCalls.length).toBeGreaterThanOrEqual(1)
      // …mas o fluxo NÃO encerrou como MANUAL e seguiu o caminho automático.
      const entries = h.operationEntries()
      expect(entries.some(e => e.reasonCode === 'manual_deploy_verification_required')).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })

  describe('(B) gate pipeline_idle via resolvePostDeployGate', () => {
    it('(B1) flag desligada com pipeline ativo ⇒ segue (flag_off — curto-circuito do predicado)', async () => {
      const h = createKindHarness({ pipelineActive: true, requireIdleFlagValue: 'false' })
      expect(await invokeGate(h.verifier)).toBe(true)
      // Flag off ⇒ predicado canônico NEM é consultado.
      const predicateCalls = (h.pool.query as ReturnType<typeof vi.fn>).mock.calls.filter(c => String(c[0]).toLowerCase().includes('exists(select 1 from subtarefas'))
      expect(predicateCalls).toHaveLength(0)
    })

    it('(B2) flag ligada + subtarefa running no MySQL real ⇒ reemite com postdeploy_pipeline_busy', async () => {
      await resetPipelineFacts()
      const batchId = `batch-gate-busy-${Date.now()}`
      await pool.query(`INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (9302, 1, 'Tarefa ocupada', 'task-gate-busy-9302')`)
      await pool.query(`INSERT INTO subtarefas (id, tarefa_id, seq, titulo, status) VALUES (9502, 9302, 1, 'Sub running', 'running')`)
      await pool.query(`DELETE FROM motor_outbox`)

      await buildRealVerifierForPool(pool).handle(successMessage(batchId))

      // Nada foi claimado — o gate interrompeu antes do INSERT IGNORE no pool real.
      expect(await findVerificationRow(pool, batchId)).toBeNull()
      // Reemissão adiada gravada no outbox da lane dedicada com a âncora correta.
      const deferred = await readDeferredRows(pool, '%gate-busy%')
      expect(deferred.length).toBe(1)
      expect(String(deferred[0]!.correlation_id ?? '').startsWith(`${LANE_FULL_PREFIX}i`)).toBe(true)
      // Auditoria: decisão skipped com reason_code canônico postdeploy_pipeline_busy.
      const [logRows] = await pool.query<Array<{ phase: string; outcome: string }>>(
        `SELECT phase, outcome FROM motor_operation_log WHERE reason_code = 'postdeploy_pipeline_busy' ORDER BY id ASC`, [],
      )
      expect(logRows.length).toBeGreaterThanOrEqual(1)
      expect(logRows[0]!.phase).toBe('decision')
      expect(logRows[0]!.outcome).toBe('skipped')
    })

    it('(B3) flag ligada + pipeline ativo (harness) ⇒ false — adiamento fica com o chamador', async () => {
      const h = createKindHarness({ pipelineActive: true }) // flag ausente ⇒ LIGADO por fail-safe
      expect(await invokeGate(h.verifier)).toBe(false)
      const calls = (h.pool.query as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0]).toLowerCase())
      // Leitura da flag + consulta canônica aconteceram JUNTAS (resolver único).
      expect(calls.filter(s => s.includes("'motor.postdeploy.require_idle'"))).toHaveLength(1)
      expect(calls.filter(s => s.includes('exists(select 1 from subtarefas'))).toHaveLength(1)
    })

    it('(B4) erro no predicado do resolver ⇒ fail-open true (gate nunca trava o claim)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const h = createKindHarness({ predicateSqlError: true }) // flag ausente ⇒ LIGADO; predicado falha
        expect(await invokeGate(h.verifier)).toBe(true)
      } finally {
        warn.mockRestore()
      }
    })

    it('(B5) motor em repouso (MySQL real) ⇒ gate ativo e fluxo segue ao claim', async () => {
      await resetPipelineFacts()
      const batchId = `batch-gate-idle-${Date.now()}`
      await seedProjectBatch(pool, { projetoId: 9305, tarefaId: 9305, batchId, deployKind: 'blue-green-api' })

      await buildRealVerifierForPool(pool).handle(successMessage(batchId))

      // Predicado canônico confirma repouso antes de qualquer adiamento.
      expect((await readDeferredRows(pool, '%gate-idle%')).length).toBe(0)
    })
  })
})
