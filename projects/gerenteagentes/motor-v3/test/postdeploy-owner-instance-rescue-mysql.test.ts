// @vitest-environment node
// Tarefa posdeploy-lease-morte-heartbeat-1 (subtarefa 3): reconciliação de sessões
// órfãs no boot/swap + resgate IMEDIATO de leases postdeploy_monitor de instância
// anterior (migration 0145 — motor_active_executions.owner_instance).
//
// Critérios de ataque (aceite R2):
//  (a) boot com sessão órfã DONE no Gateway → veredito coletado e persistido na
//      verificação pelo caminho canônico (rescueOrphanVerdict), sem abrir nova
//      sessão e sem esperar TTL; a lease do dono anterior é liberada no mesmo ciclo.
//  (b) boot com sessão órfã VIVA → a MESMA linha de lease é adotada (owner_instance
//      transferido para a instância atual) e o polling continua; nenhuma segunda
//      sessão é criada (worker.executeTask nunca chamado).
//  (c) lease com owner_instance NULL (pré-migration) + heartbeat fresco + TTL futuro
//      → comportamento histórico preservado: nunca candidata, nunca removida.
//  (d) migration 0145 aplica/reverte limpa (state pré-migration isolado) e o journal
//      registra o tag exatamente uma vez, idx==posição, `when` estritamente crescente.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Pool, RowDataPacket } from 'mysql2/promise'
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

const CONSISTENT = 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.'
const CURRENT_INSTANCE = 'current-instance@host'
const FOREIGN_INSTANCE = 'old-instance@dead-host'

/** Lease com heartbeat FRESCO (5s) e TTL futuro (20min) — o único gatilho possível é owner_instance. */
async function seedForeignOwnerLease(
  pool: Pool,
  batchId: string,
  ownerInstance: string | null,
): Promise<string> {
  const executionId = `postdeploy-${batchId}-foreign-owner-lease`
  await pool.query(
    `INSERT INTO motor_active_executions (execution_id,tarefa_id,subtarefa_id,phase,provider,model,owner_instance,started_at,heartbeat_at,expires_at)
     VALUES (?,1,NULL,'postdeploy_monitor','vllm','test-model',?,DATE_SUB(NOW(),INTERVAL 40 MINUTE),DATE_SUB(NOW(),INTERVAL 5 SECOND),DATE_ADD(NOW(),INTERVAL 20 MINUTE))`,
    [executionId, ownerInstance],
  )
  return executionId
}

type ConsoleMode = 'alive' | 'dead' | 'done' | 'none'

describe('postdeploy resgate imediato de lease de instância anterior (subtarefa 3)', () => {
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
    await pool.query(`CREATE TABLE IF NOT EXISTS \`motor_operation_log\` (id bigint unsigned NOT NULL AUTO_INCREMENT, operation_id char(36) NOT NULL, sequence int unsigned NOT NULL, phase enum('received','decision','action','primitive','completed','failed','rejected') NOT NULL, outcome enum('pending','executed','skipped','rejected','succeeded','failed') NOT NULL, message_id varchar(200) NOT NULL, message_type varchar(200) NOT NULL, correlation_id varchar(200) NULL, causation_id varchar(200) NULL, tarefa_id varchar(100) NULL, subtarefa_id int NULL, command_code varchar(100) NULL, policy_code varchar(100) NULL, policy_version int unsigned NULL, action_code varchar(100) NULL, action_snapshot_json json NULL, primitive_code varchar(100) NULL, input_json json NULL, result_json json NULL, reason_code varchar(100) NULL, duration_ms int unsigned NULL, created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (\`id\`), UNIQUE KEY \`uq_op_seq\` (\`operation_id\`, \`sequence\`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
    await pool.query(`INSERT INTO agentes (id, nome, openclaw_agent_id) VALUES (1,'Teste','test-agent')`)
    await pool.query(`INSERT INTO projetos_captados (id,nome,slug,agente_id) VALUES (1,'Projeto Teste','test-project',1)`)
    await pool.query(`INSERT INTO projeto_motor_config (projeto_id,repo_path,branch_trabalho,build_command,unit_test_command) VALUES (1,'/tmp/repo','main','npm run build','npm test')`)
    await pool.query(`INSERT INTO tarefas (id,projeto_id,titulo,descricao,external_id) VALUES (1,1,'Tarefa origem','Descrição','task-001')`)
    await pool.query(`INSERT INTO project_model_selection (project_slug,tipo,ordem,provider,model,enabled) VALUES ('test-project','MONITOR',1,'vllm','test-model',true)`)
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (scratch) await dropScratchDatabase(scratch.admin!, scratch.database).catch(() => undefined)
  })

  afterEach(async () => {
    for (const t of ['motor_postdeploy_verifications', 'motor_active_executions', 'motor_outbox', 'motor_operation_log', 'deploy_requests', 'deploy_batches']) {
      await pool.query(`DELETE FROM \`${t}\``).catch(() => undefined)
    }
  })

  async function seedBatch(batchId: string): Promise<void> {
    const generation = 1000 + Math.abs(batchId.split('').reduce((a, c) => a + c.charCodeAt(0), 0) % 1000)
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id,repo_path,requested_commit,base_branch,status,batch_id,generation) VALUES (1,'/tmp/repo','abc1234','main','succeeded',?,?)`,
      [batchId, generation],
    )
    await pool.query(
      `INSERT INTO deploy_batches (batch_id,repo_path,base_branch,expected_commit,status,finished_at) VALUES (?,'/tmp/repo','main','abc1234','succeeded',DATE_SUB(NOW(),INTERVAL 3 HOUR))`,
      [batchId],
    )
  }

  /** Verificação 'running' com session_key do monitor (coluna da migration 0141). */
  async function seedRunningVerification(batchId: string, sessionKey: string): Promise<void> {
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id,status,verdict_json,retry_count,heartbeat_at,monitor_session_key,created_at,updated_at)
       VALUES (?, 'running', NULL, 0, NOW(), ?, DATE_SUB(NOW(),INTERVAL 40 MINUTE), DATE_SUB(NOW(),INTERVAL 5 SECOND))`,
      [batchId, sessionKey],
    )
  }

  async function getVerification(batchId: string) {
    const [r] = await pool.query<Array<RowDataPacket & { id: number; status: string; verdict_json: unknown }>>(
      `SELECT id, status, verdict_json FROM motor_postdeploy_verifications WHERE batch_id = ?`,
      [batchId],
    )
    return r[0] ?? null
  }

  async function getLease(executionId: string) {
    const [r] = await pool.query<Array<RowDataPacket & { execution_id: string; owner_instance: string | null }>>(
      `SELECT execution_id, owner_instance FROM motor_active_executions WHERE execution_id = ?`,
      [executionId],
    )
    return r[0] ?? null
  }

  /**
   * Console canônico injetado no slot `rescueConsoleApi` (fonte da sonda do
   * sweep e do resgate órfão). getSessionStatus keyed por sessionKey.
   */
  function buildConsoleMock(modes: Record<string, ConsoleMode>) {
    return {
      getSessionStatus: vi.fn(async ({ sessionKey }: { sessionKey: string }) => {
        const mode = modes[sessionKey] ?? 'none'
        if (mode === 'alive') return { laneBusy: true }
        if (mode === 'done') return { isComplete: true, lastResponse: CONSISTENT }
        throw new Error('fetch failed')
      }),
    }
  }

  /**
   * Construtor com slots canônicos (19 params):
   * 6 logger, 10 consoleApi, 11 queueName, 12 maxConcurrent, 16 rescueConsoleApi,
   * 17 heartbeatStaleSeconds, 18 leaseHeartbeatStaleSeconds, 19 instanceIdOverride.
   */
  function buildVerifier(opts: {
    consoleModes?: Record<string, ConsoleMode>
    console?: unknown
    executeCount?: { n: number }
  } = {}) {
    const executeTask = vi.fn(async () => {
      if (opts.executeCount) opts.executeCount.n += 1
      return { success: true, response: CONSISTENT, attempts: 1, model: 'test-model', error: null }
    })
    const verifier = new PostDeployVerifier(
      pool,
      { executeTask } as never,
      { resolve: async () => ({ text: '', promptId: 1, versionId: 1 }) } as never,
      { record: async () => undefined } as never,
      { notify: async () => undefined } as never,
      new MySqlOperationLogger(pool),
      undefined, // timeoutMs
      undefined, // maxRetries
      undefined, // maxCorrectionsPerTask
      undefined, // consoleApi (slot 10 — NÃO é a fonte da sonda)
      'motor.postdeploy-test', // postDeployQueueName
      1, // maxConcurrent
      undefined, // laneRetryDelayMs
      undefined, // postDeployTransport
      undefined, // timeoutCeilingMs
      (opts.console ?? buildConsoleMock(opts.consoleModes ?? {})) as never, // rescueConsoleApi (16)
      undefined, // heartbeatStaleSeconds
      360, // leaseHeartbeatStaleSeconds — heartbeat de 5s NUNCA é stale
      CURRENT_INSTANCE, // instanceIdOverride (19, migration 0145)
    )
    return { verifier, executeTask }
  }

  it('(a) boot com sessão órfã DONE → veredito coletado e persistido sem abrir nova sessão e sem esperar TTL; lease do dono anterior liberada', async () => {
    const batchId = 'deploy-rescue-done-a'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'session-key-orfa-done')
    const executionId = await seedForeignOwnerLease(pool, batchId, FOREIGN_INSTANCE)

    const executed = { n: 0 }
    const { verifier } = buildVerifier({
      consoleModes: { 'session-key-orfa-done': 'done' },
      executeCount: executed,
    })
    await verifier.sweepDeadOwnerPostDeployLeases()

    // Veredito coletado pelo caminho canônico, sem reexecução.
    const pv = await getVerification(batchId)
    expect(pv).not.toBeNull()
    expect(pv!.verdict_json).not.toBeNull()
    expect(pv!.status).not.toBe('running')
    expect(executed.n).toBe(0)
    // Lane liberada no mesmo ciclo (dono anterior + done) — não espera expires_at.
    expect(await getLease(executionId)).toBeNull()
  })

  it('(b) boot com sessão órfã VIVA → MESMA linha adotada (owner_instance transferido); nenhuma segunda sessão', async () => {
    const batchId = 'deploy-rescue-alive-b'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'session-key-viva-b')
    const executionId = await seedForeignOwnerLease(pool, batchId, FOREIGN_INSTANCE)

    const executed = { n: 0 }
    const { verifier } = buildVerifier({
      consoleModes: { 'session-key-viva-b': 'alive' },
      executeCount: executed,
    })
    const sweep = await verifier.sweepDeadOwnerPostDeployLeases()

    expect(sweep.adopted).toBe(1)
    const lease = await getLease(executionId)
    expect(lease).not.toBeNull() // mesma linha, nunca DELETE + INSERT
    expect(lease!.execution_id).toBe(executionId)
    expect(lease!.owner_instance).toBe(CURRENT_INSTANCE)
    expect(executed.n).toBe(0) // nenhuma sessão nova criada via worker
    // A verificação segue viva para o polling (não é cremada nem fechada).
    const pv = await getVerification(batchId)
    expect(pv?.status).toBe('running')
    expect(pv?.verdict_json).toBeNull()
  })

  it('(c) owner_instance NULL + heartbeat fresco + TTL futuro → intocada (comportamento histórico)', async () => {
    const batchId = 'deploy-rescue-null-c'
    await seedBatch(batchId)
    await seedRunningVerification(batchId, 'session-key-null-c')
    const executionId = await seedForeignOwnerLease(pool, batchId, null)

    const executed = { n: 0 }
    const { verifier } = buildVerifier({
      consoleModes: { 'session-key-null-c': 'alive' },
      executeCount: executed,
    })
    const sweep = await verifier.sweepDeadOwnerPostDeployLeases()

    expect(sweep.candidates).toBe(0)
    const lease = await getLease(executionId)
    expect(lease).not.toBeNull()
    expect(lease!.owner_instance).toBeNull()
    expect(executed.n).toBe(0)
  })

  it('(d) migration 0145 aplica/reverte limpa no estado pré-migration + journal íntegro', async () => {
    const migPath = fileURLToPath(new URL('../../migrations/0145_postdeploy_lease_owner_instance.sql', import.meta.url))
    const sql = (await readFile(migPath, 'utf8'))
      .split('--> statement-breakpoint')
      .map(chunk => chunk.replace(/--.*$/gm, '').trim())
      .filter(chunk => chunk.toUpperCase().includes('ALTER TABLE'))
      .join(';\n')

    // Estado PRÉ-migration isolado: a tabela do scratch deste arquivo já passou
    // pela DDL do verifier (com a coluna aplicada) — re-aplicar o ALTER contra
    // ela provaria duplicação; usamos uma tabela espelho pré-0145 para o ciclo
    // aplicar→reverter.
    const mirror = 'motor_active_executions_pre0145'
    await pool.query(
      `CREATE TABLE \`${mirror}\` (
        \`execution_id\` varchar(200) NOT NULL,
        \`tarefa_id\` bigint unsigned NOT NULL,
        \`subtarefa_id\` bigint unsigned DEFAULT NULL,
        \`phase\` varchar(20) NOT NULL,
        \`provider\` varchar(100) DEFAULT NULL,
        \`model\` varchar(200) DEFAULT NULL,
        \`started_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`heartbeat_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`expires_at\` timestamp NOT NULL,
        PRIMARY KEY (\`execution_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    )
    try {
      const apply = sql.replace(/motor_active_executions/g, mirror)
      await pool.query(apply)
      const [afterApply] = await pool.query<RowDataPacket[]>(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'owner_instance'`,
        [mirror],
      )
      expect(afterApply.length).toBe(1)

      // Reversão documentada no cabeçalho da migration.
      await pool.query(`ALTER TABLE \`${mirror}\` DROP COLUMN \`owner_instance\``)
      const [afterRevert] = await pool.query<RowDataPacket[]>(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'owner_instance'`,
        [mirror],
      )
      expect(afterRevert.length).toBe(0)
    } finally {
      await pool.query(`DROP TABLE IF EXISTS \`${mirror}\``)
    }

    // Journal: tag exatamente uma vez, idx == posição, `when` estritamente crescente.
    const journalPath = fileURLToPath(new URL('../../migrations/meta/_journal.json', import.meta.url))
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as { entries?: Array<{ idx: number; when: number; tag: string }> }
    const entries = journal.entries ?? []
    expect(entries.length).toBeGreaterThan(100)
    const tagCount = entries.filter(e => e.tag === '0145_postdeploy_lease_owner_instance').length
    expect(tagCount).toBe(1)
    entries.forEach((e, i) => expect(e.idx).toBe(i))
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i]!.when).toBeGreaterThan(entries[i - 1]!.when)
    }
    // O arquivo versionado existe exatamente com o tag do journal.
    const dirFiles = await (await import('node:fs/promises')).readdir(fileURLToPath(new URL('../../migrations', import.meta.url)))
    expect(dirFiles.filter(f => f.startsWith('0145_')).length).toBe(1)
  })
})
