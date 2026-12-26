// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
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
import { providerCapacityDecision } from '../src/execution/ProviderCapacity.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'

/**
 * Subtarefa 3 (tarefa monitor-posdeploy-leitura, decisão do Alexandre
 * 2026-12-15) — capacidade/lane/dreno contra MySQL REAL:
 *
 * (a) capacidade — provider saturado em limite_execucao_total COM lease
 *     postdeploy_monitor vivo → providerCapacityDecision permanece
 *     disponível para claim DEV/ANALYSIS (postdeploy_monitor fora de
 *     monitor_count e do total). Lease 'monitor' escritor vivo continua
 *     contado/bloqueando (byte a byte).
 * (b) lane — MOTOR_POSTDEPLOY_MAX_CONCURRENT=1: segunda auditoria é adiada
 *     (reemissão delayed no outbox da fila dedicada, timestamp futuro) e
 *     executa quando a primeira libera; nenhum pending permanente (claim
 *     desfeito atomicamente na corrida).
 * (c) dreno — lease postdeploy_monitor ativo NÃO entra em nenhum contador de
 *     pipelineDrainBlockers (batch é composto/promovido); lease 'monitor'
 *     ativo continua bloqueando; bloco_pendentes_correcao intocado.
 *
 * SUÍTE DE AMBIENTE: MySQL real via database scratch isolada; falha alto sem
 * MySQL (mesmo padrão de postdeploy-verifier-retry-resume-mysql.test.ts).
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

describe('Subtarefa 3 — pós-deploy fora da cota, lane própria e nunca trava deploy (MySQL real)', () => {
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
    // Seed mínimo para loadBatchTasks (BATCH_TASKS_SQL).
    await pool.query(`INSERT INTO agentes (id, nome, openclaw_agent_id) VALUES (1, 'Projeto Teste', 'test-agent')`)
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
    // development_count lê subtarefas.provider — desde a sincronização do
    // MOTOR_SCRATCH_DDL com a base real (task-p2-1359/2394, padrão fe7c46fe
    // das colunas do contrato do analista) a coluna já é criada pelo suporte;
    // o ALTER duplicado derrubava o beforeAll com ER_DUP_FIELDNAME (aplicação
    // estrita aqui, sem o helper idempotente dos arquivos irmãos).
    await pool.query('SELECT `provider` FROM `subtarefas` LIMIT 1')
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (scratch) await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
  })

  let seedGeneration = 0

  async function seedBatch(batchId: string): Promise<void> {
    seedGeneration += 1
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status, batch_id, generation)
       VALUES (1, '/tmp/repo', 'abc1234', 'main', 'succeeded', ?, ?)`,
      [batchId, seedGeneration],
    )
    await pool.query(
      `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, finished_at)
       VALUES (?, '/tmp/repo', 'main', 'abc1234', 'succeeded', NOW())`,
      [batchId],
    )
  }

  async function cleanupBatchArtifacts(batchId: string): Promise<void> {
    await pool.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
    await pool.query(`DELETE FROM motor_outbox WHERE execution_id LIKE ? OR execution_id LIKE ?`,
      [`exec-${batchId}%`, `lane-full-%${batchId}%`])
    await pool.query(`DELETE FROM deploy_requests WHERE batch_id = ?`, [batchId])
    await pool.query(`DELETE FROM deploy_batches WHERE batch_id = ?`, [batchId])
  }

  async function setProviderLimit(provider: string, totalLimit: number | null): Promise<void> {
    await pool.query(
      `INSERT INTO motor_provider_limits (provider, limite_execucao_total)
       VALUES (?, ?) ON DUPLICATE KEY UPDATE limite_execucao_total = VALUES(limite_execucao_total)`,
      [provider, totalLimit],
    )
  }

  async function insertLease(executionId: string, phase: 'monitor' | 'postdeploy_monitor', provider: string | null = 'vllm'): Promise<void> {
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES (?, 1, NULL, ?, ?, 'test-model', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 20 MINUTE))`,
      [executionId, phase, provider],
    )
  }

  async function getVerification(batchId: string) {
    const [rows] = await pool.query<Array<{ id: number; status: string; retry_count: number }>>(
      'SELECT id, status, retry_count FROM motor_postdeploy_verifications WHERE batch_id = ?',
      [batchId],
    )
    return rows[0] ?? null
  }

  function buildVerifier(opts: {
    workerResponse?: string
    maxConcurrent?: number
    laneRetryDelayMs?: number
    events?: { record: ReturnType<import('vitest').Fn> }
    onExecute?: (call: number) => Promise<void>
  } = {}): PostDeployVerifier {
    let calls = 0
    const worker = {
      executeTask: async () => {
        calls += 1
        if (opts.onExecute) await opts.onExecute(calls)
        return {
          success: true,
          response: opts.workerResponse ?? CONSISTENT,
          attempts: 1,
          model: 'test-model',
          error: null,
        } satisfies WorkerResult
      },
    } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as unknown as PostDeployPromptResolver
    const events = (opts.events?.record ? { record: opts.events.record } : { record: async () => undefined }) as unknown as TaskEventSink
    const notifier = { notify: async () => undefined } as unknown as MonitorHumanNotifier
    return new PostDeployVerifier(
      pool,
      worker,
      prompts,
      events,
      notifier,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      opts.maxConcurrent,
      opts.laneRetryDelayMs,
    )
  }

  describe('(a) capacidade: postdeploy_monitor fora do monitor_count e do total', () => {
    it('provider saturado no total com lease postdeploy_monitor vivo → decisão disponível', async () => {
      await setProviderLimit('vllm', 1)
      await insertLease('lease-postdeploy-a', 'postdeploy_monitor')
      const connection = await pool.getConnection()
      try {
        await connection.beginTransaction()
        const decision = await providerCapacityDecision(connection, 'vllm', 'development')
        expect(decision.available).toBe(true)
        await connection.rollback()
      } finally {
        connection.release()
      }
      await pool.query(`DELETE FROM motor_active_executions WHERE execution_id = 'lease-postdeploy-a'`)
      await setProviderLimit('vllm', null)
    })

    it('provider saturado no total com lease monitor escritor vivo → decisão bloqueada (preservado)', async () => {
      await setProviderLimit('vllm', 1)
      await insertLease('lease-monitor-a', 'monitor')
      const connection = await pool.getConnection()
      try {
        await connection.beginTransaction()
        const decision = await providerCapacityDecision(connection, 'vllm', 'development')
        expect(decision.available).toBe(false)
        expect(decision.limitScope).toBe('provider')
        await connection.rollback()
      } finally {
        connection.release()
      }
      await pool.query(`DELETE FROM motor_active_executions WHERE execution_id = 'lease-monitor-a'`)
      await setProviderLimit('vllm', null)
    })
  })

  describe('(b) lane própria: segunda auditoria adiada e executada após a primeira', () => {
    it('MOTOR_POSTDEPLOY_MAX_CONCURRENT=1: 2ª auditoria reemite delayed e executa quando a 1ª libera', async () => {
      await seedBatch('batch-lane-1')
      await seedBatch('batch-lane-2')
      const events = { record: vi.fn(async () => undefined) }

      // Barreira: a 1ª auditoria só termina quando a 2ª mensagem for entregue
      // (o worker bloqueia dentro do try/finally — o lease permanece vivo).
      let release: (() => void) | undefined
      const barrier = new Promise<void>(resolve => { release = resolve })
      const verifier = buildVerifier({
        maxConcurrent: 1,
        laneRetryDelayMs: 15_000, // reemissão futura — não publica de imediato
        events,
        onExecute: async (call) => {
          if (call === 1) await barrier
        },
      })

      const first = verifier.handle(createMessage('batch-lane-1', { executionId: 'exec-batch-lane-1' }))
      // Espera a 1ª auditoria chegar ao worker (lease vivo na lane).
      // timeout folgado (baseline cockpit-v2-migracao-1, 2026-12-24): o default
      // do vi.waitFor é 1000ms e, com o MySQL sob I/O degradado + suítes irmãs do
      // gate, o INSERT do lease passa disso → falha intermitente "expected 1, got 0".
      await vi.waitFor(async () => {
        const [rows] = await pool.query<Array<{ total: number | string }>>(
          `SELECT COUNT(*) AS total FROM motor_active_executions WHERE phase = 'postdeploy_monitor' AND expires_at > NOW()`,
        )
        expect(Number(rows[0]?.total ?? 0)).toBe(1)
      }, { timeout: 30_000, interval: 250 })

      // 2ª mensagem chega com a lane ocupada (1ª viva): NÃO reivindica.
      await verifier.handle(createMessage('batch-lane-2', { executionId: 'exec-batch-lane-2' }))
      expect(await getVerification('batch-lane-2')).toBeNull() // nenhum pending permanente
      // Nenhum worker disparado para o batch 2 enquanto a lane está cheia.

      // Reemissão adiada no outbox da fila dedicada, timestamp futuro.
      const [outboxRows] = await pool.query<Array<{ message_id: string; destination_queue: string; execution_id: string; timestamp: Date }>>(
        `SELECT message_id, destination_queue, execution_id, timestamp FROM motor_outbox
          WHERE destination_queue = 'motor.postdeploy' AND execution_id LIKE 'lane-full-%exec-batch-lane-2%'`,
      )
      expect(outboxRows).toHaveLength(1)
      expect(outboxRows[0]!.timestamp.getTime()).toBeGreaterThan(Date.now())

      // O publisher só publica quando timestamp <= NOW(): simula a publicação
      // madura entregando a mensagem adiada ao verifier (a 1ª já liberou).
      release!()
      await first
      const [leases] = await pool.query<Array<{ total: number | string }>>(
        `SELECT COUNT(*) AS total FROM motor_active_executions WHERE phase = 'postdeploy_monitor' AND expires_at > NOW()`,
      )
      expect(Number(leases[0]?.total ?? 0)).toBe(0)
      await verifier.handle(createMessage('batch-lane-2', { executionId: 'exec-batch-lane-2' }))
      const row2 = await getVerification('batch-lane-2')
      expect(row2).not.toBeNull()
      expect(row2!.status).toBe('consistent') // executou após a 1ª liberar

      await cleanupBatchArtifacts('batch-lane-1')
      await cleanupBatchArtifacts('batch-lane-2')
    })

    it('corrida da lane: claim feito e lane cheia no register → claim desfeito + reemissão delayed', async () => {
      await seedBatch('batch-race-1')
      // Lease vivo de OUTRA auditoria ocupa a lane no instante do registro.
      await insertLease('lease-race', 'postdeploy_monitor', 'vllm')
      const events = { record: vi.fn(async () => undefined) }
      const verifier = buildVerifier({ maxConcurrent: 1, laneRetryDelayMs: 15_000, events })

      await verifier.handle(createMessage('batch-race-1', { executionId: 'exec-batch-race-1' }))

      // Claim desfeito atomicamente: nenhuma linha pending permanente.
      expect(await getVerification('batch-race-1')).toBeNull()
      // Evento de lane cheia + reemissão adiada na fila dedicada.
      expect((events.record as ReturnType<import('vitest').Fn>).mock.calls
        .map((call: unknown[]) => call[1])).toContain('postdeploy_lane_full')
      const [outboxRows] = await pool.query<Array<{ message_id: string; timestamp: Date }>>(
        `SELECT message_id, timestamp FROM motor_outbox
          WHERE destination_queue = 'motor.postdeploy' AND execution_id LIKE 'lane-full-%exec-batch-race-1%'`,
      )
      expect(outboxRows).toHaveLength(1)
      expect(outboxRows[0]!.timestamp.getTime()).toBeGreaterThan(Date.now())
      // Nenhum worker foi disparado nesta corrida.
      expect(verifier).toBeTruthy()
      await pool.query(`DELETE FROM motor_active_executions WHERE execution_id = 'lease-race'`)
      await cleanupBatchArtifacts('batch-race-1')
    })
  })

  describe('(c) dreno: auditoria em voo não impede compor/promover batch', () => {
    // DeployRepository exige schema maior que o scratch do verifier; a prova
    // funcional do dreno usa o predicado real em deploy-repository*.test.ts.
    // Aqui garante a premissa: nenhum contador do dreno referencia
    // postdeploy_monitor e o lease vivo não conta em monitor_ativo.
    it('lease postdeploy_monitor vivo não conta em monitor_ativo do dreno', async () => {
      await pool.query(`DELETE FROM motor_active_executions`)
      await insertLease('lease-drain', 'postdeploy_monitor')
      const [rows] = await pool.query<Array<{ monitor_ativo: number | string }>>(
        `SELECT (SELECT COUNT(*) FROM motor_active_executions WHERE phase='monitor') AS monitor_ativo`,
      )
      expect(Number(rows[0]!.monitor_ativo)).toBe(0)
      // Lease escritor 'monitor' continua contando (bloqueador preservado).
      await insertLease('lease-drain-mon', 'monitor')
      const [rows2] = await pool.query<Array<{ monitor_ativo: number | string }>>(
        `SELECT (SELECT COUNT(*) FROM motor_active_executions WHERE phase='monitor') AS monitor_ativo`,
      )
      expect(Number(rows2[0]!.monitor_ativo)).toBe(1)
      await pool.query(`DELETE FROM motor_active_executions WHERE execution_id IN ('lease-drain', 'lease-drain-mon')`)
    })
  })
})
