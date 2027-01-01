// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'

/** mysql2-like: código ER_* + errno + sqlState (mesma digital do prelog-guardian). */
function dbError(message: string): Error {
  return Object.assign(new Error(message), { code: 'ER_NO_SUCH_TABLE', errno: 1146 })
}

import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { PostDeployVerifier, POSTDEPLOY_VERIFIER_TEST_DDL, LANE_FULL_PREFIX } from '../src/monitor/PostDeployVerifier.js'
import { MySqlOperationLogger } from '../src/commands/OperationLogger.js'
import {
  isMotorIdleQuery as motorIdlePredicateIsMotorIdleQuery,
  postDeployRequiresIdleQuery as sharedPostDeployRequiresIdleQuery,
  resolvePostDeployGate,
} from '../src/shared/motorIdlePredicate.js'
import { createScratchDatabase, createScratchPool, dropScratchDatabase, resolveMotorMySqlEnv, applyScratchSchema, type MotorMySqlEnv } from './mysql-regression-support.js'
import type { QueueMessage } from '../src/queue/index.js'

const REQUIRE_IDLE_FLAG = 'motor.postdeploy.require_idle'

// test_gate_jobs não faz parte do MOTOR_SCRATCH_DDL: criado aqui fiel ao uso do
// predicado canônico (mesma redução documentada da dreno-batch/snapshot-claim).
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
  if (valorJson === null) {
    await pool.query(`DELETE FROM motor_configuracoes WHERE chave = ?`, [REQUIRE_IDLE_FLAG])
    return
  }
  await pool.query(
    `INSERT INTO motor_configuracoes (chave, tipo, valor, valor_padrao, regra_validacao, descricao)
     VALUES (?, 'boolean', CAST(? AS JSON), CAST('true' AS JSON), 'booleano', 'teste gate pipeline_idle task-p2-1385/2465')
     ON DUPLICATE KEY UPDATE valor = CAST(? AS JSON)`,
    [REQUIRE_IDLE_FLAG, valorJson, valorJson],
  )
}

function successMessage(batchId = 'batch-gate-idle'): QueueMessage {
  return {
    messageId: `msg-${batchId}`, type: 'DEPLOY_BATCH_SUCCEEDED', taskId: '', executionId: `exec-${batchId}`,
    timestamp: new Date().toISOString(), payload: { batchId }, attempt: 1,
  } as QueueMessage
}

interface Behavior {
  requireIdleFlagSqlError?: boolean
  /** Valor persistido da flag 'motor.postdeploy.require_idle' no harness (undefined ⇒ ausente ⇒ LIGADO por fail-safe). */
  requireIdleFlagValue?: string | null
  predicateSqlError?: boolean
  pipelineActive?: boolean
}

/** Roteamento mysql2-like compartilhado pelas queries do harness unitário. */
function routeQuery(sqlLower: string, behavior: Behavior): unknown {
  // isActive() — flag sempre ligada (fora do escopo deste gate).
  if (sqlLower.includes("'motor.postdeploy_verification.active'")) return [[{ valor: true }]]

  // Flag do gate pipeline_idle — comportamento configurável por caso de teste.
  if (sqlLower.includes("'motor.postdeploy.require_idle'")) {
    if (behavior.requireIdleFlagSqlError) throw dbError('Table missing')
    if (behavior.requireIdleFlagValue !== undefined) return [[{ valor: behavior.requireIdleFlagValue }]]
    return [[]] // ausente ⇒ default LIGADO por fail-safe
  }

  // Predicado canônico de ociosidade (fonte única compartilhada com DeployRepository.isMotorIdle).
  if (sqlLower.includes('exists(select 1 from subtarefas')) {
    if (behavior.predicateSqlError) throw dbError('Predicate table missing')
    return [[{ active: behavior.pipelineActive ? 1 : 0 }]] // repouso por padrão no harness unitário
  }

  // countLivePostDeployLeases via postDeployLaneHasCapacity → lane livre.
  if (sqlLower.includes('count(') && sqlLower.includes('motor_active_executions')) return [[{ total: 0 }]]

  // claimVerification (INSERT IGNORE pending).
  if (sqlLower.includes('insert ignore into motor_postdeploy_verifications')) return [{ affectedRows: 1 }]

  // promotePendingToRunning / claimRetryVerification (CAS pending→running).
  if (sqlLower.includes("update motor_postdeploy_verifications") && sqlLower.includes("'running'")) return [{ affectedRows: 1 }]

  // findVerification.
  if (sqlLower.includes('select') && sqlLower.includes('motor_postdeploy_verifications')) return [[]]

  // INSERT do upsertLaneFullDeferral — captura a reemissão adiada sem MySQL real.
  if (sqlLower.startsWith('insert into motor_outbox')) return [{ affectedRows: 1 }]

  return [[]]
}

/** Harness unitário mysql2-like espelhando postdeploy-verifier-prelog-guardian.test.ts. */
function createHarness(behavior: Behavior = {}) {
  const sqlCalls: Array<{ sql: string; params?: unknown[] }> = []
  const deferredOutboxWrites: Array<{ message_id?: string; correlation_id?: string | null }> = []
  const poolInner = {
    query: vi.fn(async (rawSql: string, rawParams?: unknown[]) => {
      const lower = String(rawSql).toLowerCase().trim()
      sqlCalls.push({ sql: String(rawSql), params: rawParams })
      if (lower.startsWith('insert into motor_outbox')) {
        deferredOutboxWrites.push({ message_id: String(rawParams?.[0] ?? ''), correlation_id: (rawParams?.[7] as string | null) ?? null })
      }
      return routeQuery(lower, behavior) as never
    }),
  } as unknown as Pool & { query: ReturnType<typeof vi.fn> }

  const worker = {} as never
  const prompts = {} as never
  const events = { record: vi.fn(async () => undefined) } as never
  const notifier = {} as never
  const loggerAppend = vi.fn(async () => undefined)

  // maxConcurrent=2 e delay explícitos; slots intermediários ficam default. Sem
  // rescueConsoleApi o gate de sessões vivas é hasCapacity=true por construção.
  const verifier = new PostDeployVerifier(
    poolInner, worker, prompts, events, notifier, { append: loggerAppend } as never,
    undefined, undefined, undefined, undefined, undefined,
    2, 30_000,
  )

  /** Entradas gravadas no operation log (logger fake). */
  function operationEntries(): Array<Record<string, unknown>> {
    return loggerAppend.mock.calls.map(c => c[0] as Record<string, unknown>)
  }

  /** Linhas de adiamento lane-full/pipeline-busy escritas no outbox do harness. */
  function deferredRows(): Array<{ message_id?: string; correlation_id?: string | null }> {
    return [...deferredOutboxWrites]
  }

  return { verifier, pool: poolInner, sqlCalls, operationEntries, deferredRows }
}

/** Verifier real apontando para o pool do scratch (worker/prompts nunca são tocados nos casos deste arquivo). */
function buildRealVerifierForPool(pool: Pool): PostDeployVerifier {
  const worker = {} as never
  const prompts = {} as never
  const events = { record: vi.fn(async () => undefined) } as never
  const notifier = {} as never
  const loggerReal = new MySqlOperationLogger(pool)
  // maxConcurrent=2 e delay explícito; sem rescueConsoleApi o gate de sessões é passivo.
  return new PostDeployVerifier(
    pool, worker, prompts, events, notifier, loggerReal as never,
    undefined, undefined, undefined, undefined, undefined, 2, 60_000,
  )
}

async function findVerificationRow(pool: Pool, batchId: string): Promise<{ id: number; status: string } | null> {
  const [rows] = await pool.query<Array<{ id: number; status: string }>>(
    `SELECT id, status FROM motor_postdeploy_verifications WHERE batch_id = ? LIMIT 1`, [batchId],
  )
  return rows[0] ?? null
}

async function readDeferredRows(pool: Pool, pattern: string): Promise<Array<{ message_id: string; correlation_id: string | null }>> {
  const [rows] = await pool.query<Array<{ message_id: string; correlation_id: string | null }>>(
    `SELECT message_id, correlation_id FROM motor_outbox WHERE destination_queue = 'motor.postdeploy' AND execution_id LIKE ? ORDER BY id ASC`, [pattern],
  )
  return rows
}

// motor_operation_log não faz parte do scratch canônico: criado aqui para
// auditar os reasonCodes do adiamento (mesmo padrão da dreno-batch/spam-dedupe).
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

describe('subtarefa 3 — verificação pós-deploy só inicia com o motor em repouso (gate pipeline_idle)', () => {
  let env: MotorMySqlEnv
  let scratch: Awaited<ReturnType<typeof createScratchDatabase>> | null = null
  let pool: Pool

  beforeAll(async () => {
    env = resolveMotorMySqlEnv()
    scratch = await createScratchDatabase(env)
    pool = createScratchPool(env, scratch.database)
    await applyScratchSchema(pool)
    // DDL complementar do predicado canônico + tabela de configurações usada pela flag.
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

  /** Limpa os fatos persistidos que o predicado lê entre casos. */
  async function resetPipelineFacts(): Promise<void> {
    await pool.query(`DELETE FROM subtarefas`)
    await pool.query(`DELETE FROM task_runtime_facts`)
    await pool.query(`DELETE FROM test_gate_jobs`)
    await setRequireIdleFlag(pool, null) // ausente ⇒ default LIGADO por fail-safe
  }

  it('(regressão da extração) DeployRepository.isMotorIdle e o helper compartilhado devolvem a MESMA decisão', async () => {
    const repo = new DeployRepository(pool, '/tmp/worktrees-task-p2-1385-2465')

    // Motor em repouso (nenhum fato ativo).
    expect(await motorIdlePredicateIsMotorIdleQuery(pool)).toBe(true)
    expect(await repo.isMotorIdle()).toBe(true)

    // Subtarefa 'running' ⇒ NÃO idle nos DOIS caminhos.
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (901, 1, 'Tarefa gate idle', 'task-gate-idle-901')`,
    )
    await pool.query(
      `INSERT INTO subtarefas (id, tarefa_id, seq, titulo, status) VALUES (9001, 901, 1, 'Sub rodando', 'running')`,
    )
    expect(await motorIdlePredicateIsMotorIdleQuery(pool)).toBe(false)
    expect(await repo.isMotorIdle()).toBe(false)

    await resetPipelineFacts()
  })

  // task-p2-1401 subtarefa: o gate pipeline_idle do verifier agora DELEGA à fonte
  // ÚNICA compartilhada (postDeployRequiresIdleQuery) — os casos abaixo provam que
  // a leitura da flag existe em UM único lugar e mantém a semântica fail-safe.
  it('(regressão da delegação) reader compartilhado devolve a MESMA decisão dos valores persistidos', async () => {
    const valorEsperado = new Map<string | null, boolean>([
      [null, true],   // ausente ⇒ LIGADO por default (fail-safe)
      ['false', false],
      ['true', true],
      ['"false"', false],
      ['"true"', true],
      ['0', false],
      ['1', true],
    ])
    for (const [valorJson, esperado] of valorEsperado.entries()) {
      await setRequireIdleFlag(pool, valorJson)
      expect(await sharedPostDeployRequiresIdleQuery(pool)).toBe(esperado)
    }

    await resetPipelineFacts()
  })

  it('(a) subtarefa running ⇒ mensagem NÃO claima e é reemitida com reasonCode postdeploy_pipeline_busy', async () => {
    await resetPipelineFacts()
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (902, 1, 'Tarefa ocupada', 'task-gate-idle-902')`)
    await pool.query(`INSERT INTO subtarefas (id, tarefa_id, seq, titulo, status) VALUES (9002, 902, 1, 'Sub running', 'running')`)

    const verifier = buildRealVerifierForPool(pool)
    await pool.query(`DELETE FROM motor_operation_log`) // isola a auditoria deste caso
    await verifier.handle(successMessage('batch-gate-a'))

    // Nada foi claimado — o gate interrompeu antes do INSERT IGNORE no pool real.
    expect(await findVerificationRow(pool, 'batch-gate-a')).toBeNull()
    // Reemissão adiada gravada no outbox da lane dedicada com a âncora correta.
    const deferred = await readDeferredRows(pool, '%gate-a%')
    expect(deferred.length).toBe(1)
    expect(String(deferred[0]!.correlation_id ?? '').startsWith(`${LANE_FULL_PREFIX}i`)).toBe(true)
    // Auditoria no motor_operation_log: MySqlOperationLogger grava o motivo na coluna canônica `reason_code`.
    const [logRows] = await pool.query<Array<{ phase: string; outcome: string }>>(
      `SELECT phase, outcome FROM motor_operation_log WHERE reason_code = 'postdeploy_pipeline_busy' ORDER BY id ASC`, [],
    )
    expect(logRows.length, 'linha de decisão com reason_code postdeploy_pipeline_busy').toBeGreaterThanOrEqual(1)
    expect(logRows[0]!.phase).toBe('decision')
    expect(logRows[0]!.outcome).toBe('skipped')
  })

  it('(b) análise em voo (analysis_started_at NOT NULL) ⇒ idem: não claima e reemite', async () => {
    await resetPipelineFacts()
    await pool.query(`DELETE FROM motor_outbox`)
    await pool.query(`INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (903, 1, 'Tarefa analisando', 'task-gate-idle-903')`)
    await pool.query(`INSERT INTO task_runtime_facts (tarefa_id, analysis_started_at) VALUES (903, NOW())`)

    const verifier = buildRealVerifierForPool(pool)
    await verifier.handle(successMessage('batch-gate-b'))

    expect(await findVerificationRow(pool, 'batch-gate-b')).toBeNull()
    expect((await readDeferredRows(pool, '%gate-b%')).length).toBe(1)
  })

  it('(c) motor idle ⇒ claim normal (fluxo de claim idêntico ao atual)', async () => {
    await resetPipelineFacts()
    // O predicado canônico confirma repouso antes do handle.
    expect(await motorIdlePredicateIsMotorIdleQuery(pool)).toBe(true)

    const verifier = buildRealVerifierForPool(pool)
    await verifier.handle(successMessage('batch-gate-c'))

    // Claim executado no pool real: linha da verificação existe.
    expect(await findVerificationRow(pool, 'batch-gate-c')).not.toBeNull()
    // Nenhuma reemissão de adiamento para este batch.
    expect((await readDeferredRows(pool, '%gate-c%')).length).toBe(0)
  })

  it('(d) flag desligada (motor.postdeploy.require_idle=false) ⇒ gate ignorado mesmo com pipeline ocupado', async () => {
    await resetPipelineFacts()
    await setRequireIdleFlag(pool, 'false')
    await pool.query(`INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (904, 1, 'Tarefa ocupada flag off', 'task-gate-idle-904')`)
    await pool.query(`INSERT INTO subtarefas (id, tarefa_id, seq, titulo, status) VALUES (9004, 904, 1, 'Sub running', 'running')`)

    const verifier = buildRealVerifierForPool(pool)
    await verifier.handle(successMessage('batch-gate-d'))

    // Comportamento histórico: claim acontece apesar do pipeline ocupado.
    expect(await findVerificationRow(pool, 'batch-gate-d')).not.toBeNull()
    expect((await readDeferredRows(pool, '%gate-d%')).length).toBe(0)
  })

  it('(e) erro de leitura da flag/predicado ⇒ fail-open: claim normal nunca é travado pelo gate', async () => {
    // Flag ilegível (tabela fora do scratch): assume ligada e segue para o predicado.
    const hFlagError = createHarness({ requireIdleFlagSqlError: true })
    await hFlagError.verifier.handle(successMessage('batch-gate-e-flagerr'))
    expect(hFlagError.sqlCalls.filter(c => c.sql.toLowerCase().includes('insert ignore into motor_postdeploy_verifications'))).toHaveLength(1)
    expect(hFlagError.deferredRows()).toHaveLength(0)

    // Predicado também falhando ⇒ fail-open explícito: o claim NÃO é travado.
    const hPredicateError = createHarness({ predicateSqlError: true })
    await hPredicateError.verifier.handle(successMessage('batch-gate-e-prederr'))
    expect(hPredicateError.sqlCalls.filter(c => c.sql.toLowerCase().includes('insert ignore into motor_postdeploy_verifications'))).toHaveLength(1)
    expect(hPredicateError.deferredRows()).toHaveLength(0)

    await resetPipelineFacts()
  })

  // ── Refatoração para o resolver ÚNICO (resolvePostDeployGate) — os 4 cenários
  // do gate pipeline_idle provados no método privado via harness mysql2-like.
  describe('resolver único resolvePostDeployGate consumido por pipelineIsIdleForPostDeploy', () => {
    /** Invoca o método privado (reflexão; sem tocar o fluxo completo de handle()). */
    function invokeGate(verifier: PostDeployVerifier): Promise<boolean> {
      return (verifier as unknown as { pipelineIsIdleForPostDeploy(): Promise<boolean> }).pipelineIsIdleForPostDeploy()
    }

    it('(a) flag desligada com pipeline ativo => true (flag_off — segue sem esperar)', async () => {
      const h = createHarness({ pipelineActive: true, requireIdleFlagValue: 'false' })
      expect(await invokeGate(h.verifier)).toBe(true)
      // Flag off ⇒ curto-circuito: predicado canônico NEM é consultado.
      expect(h.sqlCalls.filter(c => c.sql.toLowerCase().includes('exists(select 1 from subtarefas'))).toHaveLength(0)
    })

    it('(b) flag ligada + pipeline ativo ⇒ false (adiamento postdeploy_pipeline_busy fica com o chamador)', async () => {
      const h = createHarness({ pipelineActive: true })
      expect(await invokeGate(h.verifier)).toBe(false)
      // Leitura da flag + consulta canônica aconteceram (flag ausente ⇒ LIGADO por fail-safe).
      expect(h.sqlCalls.filter(c => c.sql.toLowerCase().includes("'motor.postdeploy.require_idle'"))).toHaveLength(1)
      expect(h.sqlCalls.filter(c => c.sql.toLowerCase().includes('exists(select 1 from subtarefas'))).toHaveLength(1)
    })

    it('(c) flag ligada + motor em repouso ⇒ true', async () => {
      const h = createHarness({ pipelineActive: false })
      expect(await invokeGate(h.verifier)).toBe(true)
    })

    it('(d) erro da consulta canônica ⇒ fail-open true com console.warn', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const h = createHarness({ predicateSqlError: true })
        expect(await invokeGate(h.verifier)).toBe(true)
        expect(warn.mock.calls.some(c => String(c[0] ?? '').includes('[PostDeployVerifier] Gate pipeline_idle indisponível'))).toBe(true)
      } finally {
        warn.mockRestore()
      }
    })
  })
})
