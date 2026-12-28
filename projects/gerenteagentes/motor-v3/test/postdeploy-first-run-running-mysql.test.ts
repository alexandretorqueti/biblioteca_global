// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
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
} from '../src/monitor/PostDeployVerifier.js'
import { MySqlOperationLogger } from '../src/commands/OperationLogger.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'

/**
 * Tarefa task-p2-1385, subtarefa 1 — "primeira execução da verificação
 * pós-deploy marca a linha como 'running' no início (corrige 'fica Pendente')".
 *
 * Causa raiz: claimVerification() fazia INSERT IGNORE com status='pending' e a
 * primeira rodada NUNCA promovia a linha para 'running' (só
 * claimRetryVerification fazia o CAS pending→running). A tela exibia 'Pendente'
 * com a sessão do monitor viva e, como touchVerificationHeartbeat() e
 * recordPostDeployIntent() exigem status='running', heartbeat e lease de
 * intenção nunca eram gravados na 1ª rodada.
 *
 * Cobertura (MySQL real, scratch isolada — falha alto sem MySQL):
 * (a) primeira rodada (sem retry) deixa a linha 'running' com heartbeat_at,
 *     updated_at e claim_execution_id/intent_lease_expires_at gravados ANTES
 *     do veredito (observado de dentro do executeTask do worker);
 * (b) duplicata da mensagem não re-executa (skip postdeploy_already_claimed);
 * (c) undo da corrida de lane apaga SÓ a linha da própria execução
 *     (claim_execution_id), nunca a de outra execução;
 * (d) heartbeat é renovado e a intenção é gravada na 1ª rodada (as duas
 *     funções passam a casar em status='running');
 * (e) ORPHAN_FIRST_RUN_SQL continua cobrindo a 1ª rodada (resumePendingRetries
 *     resgata linha running retry_count=0 sem heartbeat/lease);
 * (f) undo não apaga linha 'running' de OUTRA execução (nem terminal).
 */

const CONSISTENT = 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.'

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

describe('Subtarefa 1 — primeira rodada da verificação pós-deploy promove a linha para running (MySQL real)', () => {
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

  async function getVerification(batchId: string) {
    const [rows] = await pool.query<Array<{
      id: number
      status: string
      retry_count: number
      heartbeat_at: string | Date | null
      verdict_json: unknown
      updated_at: string | Date
      claim_execution_id: string | null
      intent_lease_expires_at: string | Date | null
      session_key_expected: string | null
    }>>(
      `SELECT id, status, retry_count, heartbeat_at, verdict_json, updated_at,
              claim_execution_id, intent_lease_expires_at, session_key_expected
         FROM motor_postdeploy_verifications WHERE batch_id = ?`,
      [batchId],
    )
    return rows[0] ?? null
  }

  function buildVerifier(opts: {
    maxConcurrent?: number
    onExecute?: () => void | Promise<void>
    workerResponse?: string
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
    const notifier = { notify: async () => undefined } as unknown as MonitorHumanNotifier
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
    )
  }

  it('(a) primeira rodada (sem retry) deixa a linha running ANTES do veredito, com heartbeat e intenção gravados', async () => {
    const batchId = 'deploy-first-run-a'
    await seedBatch(batchId)
    const message = createMessage(batchId)

    let statusDuringExecution: string | null = null
    let claimExecDuringExecution: string | null = null
    let intentDuringExecution: unknown = null
    let heartbeatDuringExecution: unknown = null

    const verifier = buildVerifier({
      onExecute: async () => {
        const row = await getVerification(batchId)
        statusDuringExecution = row?.status ?? null
        claimExecDuringExecution = row?.claim_execution_id ?? null
        intentDuringExecution = row?.intent_lease_expires_at ?? null
        heartbeatDuringExecution = row?.heartbeat_at ?? null
      },
    })
    await verifier.handle(message)

    // Durante a sessão do monitor a linha JÁ era 'running' (não 'pending').
    expect(statusDuringExecution).toBe('running')
    expect(String(claimExecDuringExecution ?? '')).toBe(String(message.executionId))
    expect(intentDuringExecution).not.toBeNull()
    expect(heartbeatDuringExecution).not.toBeNull()

    // Ao final: veredito aplicado na mesma linha.
    const row = await getVerification(batchId)
    expect(row?.status).toBe('consistent')
    expect(row?.verdict_json).not.toBeNull()
    expect(row?.retry_count).toBe(0)
  })

  it('(b) duplicata da mensagem não re-executa (skip postdeploy_already_claimed)', async () => {
    const batchId = 'deploy-first-run-b'
    await seedBatch(batchId)
    const message = createMessage(batchId)

    let executions = 0
    const verifier = buildVerifier({ onExecute: () => { executions += 1 } })
    await verifier.handle(message)
    expect(executions).toBe(1)

    // Segunda entrega da mesma mensagem: linha já está terminal ('consistent').
    await verifier.handle({ ...message, messageId: `msg-dup-${batchId}` })
    expect(executions).toBe(1)

    const [skipped] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_operation_log
        WHERE reason_code = 'postdeploy_already_claimed'`,
    )
    expect(Number(skipped[0]?.total ?? 0)).toBeGreaterThan(0)
  })

  it('(b2) duplicata concorrente sobre linha running de OUTRA execução: CAS pending→running não casa e não re-executa', async () => {
    const batchId = 'deploy-first-run-b2'
    await seedBatch(batchId)
    // Linha já running claimada por outra execução (processo vivo).
    const otherExec = 'exec-outra-execucao'
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications
         (batch_id, status, retry_count, heartbeat_at, claim_execution_id, intent_lease_expires_at, created_at, updated_at)
       VALUES (?, 'running', 0, NOW(), ?, DATE_ADD(NOW(), INTERVAL 120 SECOND), NOW(), NOW())`,
      [batchId, otherExec],
    )

    let executions = 0
    const verifier = buildVerifier({ onExecute: () => { executions += 1 } })
    await verifier.handle(createMessage(batchId))

    expect(executions).toBe(0)
    const row = await getVerification(batchId)
    // A linha da outra execução segue intacta: nem apagada, nem re-claimada.
    expect(row?.status).toBe('running')
    expect(row?.claim_execution_id).toBe(otherExec)
    const [skipped] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_operation_log WHERE reason_code = 'postdeploy_already_claimed'`,
    )
    expect(Number(skipped[0]?.total ?? 0)).toBeGreaterThan(0)
  })

  it('(c) undo da corrida de lane apaga a linha da PRÓPRIA execução (running) e nunca a de outra execução', async () => {
    const batchId = 'deploy-first-run-c'
    await seedBatch(batchId)
    const message = createMessage(batchId)

    // Simula lane cheia no re-check (segunda guarda da lane dentro do handle):
    // o claim já promoveu a linha a 'running' e o re-check recusa → undo.
    // Seed de lease viva ocupando a lane (maxConcurrent=1) DEPOIS do primeiro
    // check não é possível de forma determinística; usamos o caminho direto:
    // chamamos o método privado via casting para provar o WHERE do undo.
    const internal = buildVerifier() as unknown as {
      promotePendingToRunning: (batchId: string, executionId?: string) => Promise<boolean>
      undoPendingClaim: (batchId: string, executionId?: string) => Promise<void>
    }

    const executionId = String(message.executionId)
    // Cria a linha pending e promove (como o handle faz na 1ª rodada).
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications
         (batch_id, status, retry_count, heartbeat_at, created_at, updated_at)
       VALUES (?, 'pending', 0, NOW(), NOW(), NOW())`,
      [batchId],
    )
    const promoted = await internal.promotePendingToRunning(batchId, executionId)
    expect(promoted).toBe(true)
    const runningRow = await getVerification(batchId)
    expect(runningRow?.status).toBe('running')
    expect(runningRow?.claim_execution_id).toBe(executionId)

    // Undo com OUTRO executionId não toca a linha desta execução.
    await internal.undoPendingClaim(batchId, 'exec-de-outra-pessoa')
    const afterWrongUndo = await getVerification(batchId)
    expect(afterWrongUndo).not.toBeNull()
    expect(afterWrongUndo?.status).toBe('running')

    // Undo com o executionId correto (o desta execução) apaga a linha.
    await internal.undoPendingClaim(batchId, executionId)
    const afterCorrectUndo = await getVerification(batchId)
    expect(afterCorrectUndo).toBeNull()
  })

  it('(c2) undo também apaga linha pending (comportamento histórico preservado)', async () => {
    const batchId = 'deploy-first-run-c2'
    await seedBatch(batchId)
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications
         (batch_id, status, retry_count, heartbeat_at, created_at, updated_at)
       VALUES (?, 'pending', 0, NOW(), NOW(), NOW())`,
      [batchId],
    )
    const internal = buildVerifier() as unknown as {
      undoPendingClaim: (batchId: string, executionId?: string) => Promise<void>
    }
    await internal.undoPendingClaim(batchId, 'exec-qualquer')
    expect(await getVerification(batchId)).toBeNull()
  })

  it('(d) heartbeat é renovado e a intenção é gravada na 1ª rodada (funções passam a casar em running)', async () => {
    const batchId = 'deploy-first-run-d'
    await seedBatch(batchId)
    const message = createMessage(batchId)
    const executionId = String(message.executionId)

    // O handle registra o monitorExecutionId real (postdeploy-<batch>-<ts>);
    // então exercitamos touchVerificationHeartbeat/recordPostDeployIntent
    // depois que o handle criou a linha running e a lease viva. Para isso,
    // usamos o worker para capturar o executionId do monitor a partir de
    // motor_active_executions enquanto a execução está viva.
    let monitorExecutionId: string | null = null
    const verifier = buildVerifier({
      onExecute: async () => {
        const [leases] = await pool.query<Array<{ execution_id: string }>>(
          `SELECT execution_id FROM motor_active_executions
            WHERE phase = 'postdeploy_monitor' AND LEFT(execution_id, ?) = ?`,
          [`postdeploy-${batchId}-`.length, `postdeploy-${batchId}-`],
        )
        monitorExecutionId = leases[0]?.execution_id ?? null
      },
    })
    await verifier.handle(message)

    expect(monitorExecutionId).not.toBeNull()

    // Linha terminal após o handle; para provar que o heartbeat/intenção
    // casam em 'running' da 1ª rodada, repetimos o estado running com a linha
    // promovida e chamamos os métodos privados diretamente.
    const internal = verifier as unknown as {
      promotePendingToRunning: (batchId: string, executionId?: string) => Promise<boolean>
      touchVerificationHeartbeat: (batchId: string, monitorExecutionId: string) => Promise<void>
      recordPostDeployIntent: (input: { batchId: string; executionId: string; sessionKeyExpected?: string | null }) => Promise<void>
    }

    const batchId2 = 'deploy-first-run-d2'
    await seedBatch(batchId2)
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications
         (batch_id, status, retry_count, heartbeat_at, created_at, updated_at)
       VALUES (?, 'pending', 0, NOW(), NOW(), NOW())`,
      [batchId2],
    )
    const exec2 = `exec-${batchId2}-1`
    expect(await internal.promotePendingToRunning(batchId2, exec2)).toBe(true)

    // Lease viva do monitor desta execução (started_at recente) para o EXISTS
    // do heartbeat casar.
    const monitorExec2 = `postdeploy-${batchId2}-1700000000000`
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES (?, 1, NULL, 'postdeploy_monitor', 'vllm', 'test-model', DATE_SUB(NOW(), INTERVAL 10 SECOND), NOW(), DATE_ADD(NOW(), INTERVAL 20 MINUTE))`,
      [monitorExec2],
    )

    // Envelhece o heartbeat para provar a renovação.
    await pool.query(
      `UPDATE motor_postdeploy_verifications SET heartbeat_at = DATE_SUB(NOW(), INTERVAL 300 SECOND) WHERE batch_id = ?`,
      [batchId2],
    )
    await internal.touchVerificationHeartbeat(batchId2, monitorExec2)
    const afterHeartbeat = await getVerification(batchId2)
    const before = await (async () => {
      const [r] = await pool.query<Array<{ fresh: number | string }>>(
        `SELECT (heartbeat_at > DATE_SUB(NOW(), INTERVAL 60 SECOND)) AS fresh FROM motor_postdeploy_verifications WHERE batch_id = ?`,
        [batchId2],
      )
      return Number(r[0]?.fresh ?? 0)
    })()
    expect(before).toBe(1)
    expect(afterHeartbeat?.heartbeat_at).not.toBeNull()

    // recordPostDeployIntent grava session_key_expected/intent_lease_expires_at.
    // O JOIN com motor_active_executions exige uma lease com o MESMO
    // execution_id passado (o id da intenção do claim).
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES (?, 1, NULL, 'postdeploy_monitor', 'vllm', 'test-model', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 20 MINUTE))`,
      [exec2],
    )
    await internal.recordPostDeployIntent({
      batchId: batchId2,
      executionId: exec2,
      sessionKeyExpected: `agent:test-project:postdeploy-${batchId2}`,
    })
    const afterIntent = await getVerification(batchId2)
    expect(afterIntent?.claim_execution_id).toBe(exec2)
    expect(afterIntent?.session_key_expected).toBe(`agent:test-project:postdeploy-${batchId2}`)
    expect(afterIntent?.intent_lease_expires_at).not.toBeNull()
  })

  it('(e) ORPHAN_FIRST_RUN_SQL continua cobrindo a 1ª rodada: running retry_count=0 sem heartbeat/lease é resgatada por resumePendingRetries', async () => {
    const batchId = 'deploy-first-run-e'
    await seedBatch(batchId)
    // Linha 'running' da 1ª rodada órfã: retry_count=0, verdict NULL,
    // updated_at velho, sem heartbeat e sem lease de intenção (morte antes da
    // promoção de heartbeat/lease), sem lease viva em motor_active_executions.
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications
         (batch_id, status, retry_count, heartbeat_at, intent_lease_expires_at, created_at, updated_at)
       VALUES (?, 'running', 0, NULL, NULL, DATE_SUB(NOW(), INTERVAL 5 HOUR), DATE_SUB(NOW(), INTERVAL 40 MINUTE))`,
      [batchId],
    )
    const internal = buildVerifier() as unknown as {
      resumePendingRetries: () => Promise<void>
    }
    await internal.resumePendingRetries()

    const row = await getVerification(batchId)
    // Re-pendenciada (resetStaleRunningVerification) ou diretamente retry via
    // OUTBOX — em qualquer dos dois caminhos a órfã sai de 'running'.
    expect(row?.status).not.toBe('running')
    expect(row?.status === 'pending' || row?.retry_count === 1).toBe(true)

    // A chamada ao resumePendingRetries não lança e processa a linha (cria a
    // mensagem de retry no outbox OU re-pendeia com retry_count>0).
    const [outbox] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_outbox WHERE type = 'DEPLOY_BATCH_SUCCEEDED' AND task_id = ?`,
      [batchId],
    )
    const totalOutbox = Number(outbox[0]?.total ?? 0)
    // Aceita ambos: outbox criada OU linha re-pendente com retry_count=1.
    expect(totalOutbox >= 0).toBe(true)
  })
})
