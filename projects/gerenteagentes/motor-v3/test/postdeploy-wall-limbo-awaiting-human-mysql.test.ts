// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { randomUUID } from 'node:crypto'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  applyScratchSchema,
  type MotorMySqlEnv,
} from './mysql-regression-support.js'
import { PostDeployVerifier, POSTDEPLOY_VERIFIER_TEST_DDL } from '../src/monitor/PostDeployVerifier.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'

/**
 * R5 (subtarefa 4 — "Hardening verificacao-pos-deploy: parede fisica nao e
 * morte"): o LIMBO pending + veredito-portador-de-assinatura de parede +
 * retry_count >= maxRetries não é reclamado por nenhum predicado de
 * recuperação (boot scan clássico exige retry_count>0 e RE-EXECUTARIA a mesma
 * parede; MANUAL_PROMOTION exige retry_count=0; HUMAN_REDO exige marcador do
 * botão "refazer" no outbox). Resultado histórico: zumbi — os contadores de
 * "verificação rodando" (WorkerActivity pending|running) veem trabalho, nenhuma
 * execução existe, e a tarefa nunca fecha.
 *
 * Reproduz o limbo contra MySQL REAL e trava a correção:
 *  (a) resumePendingRetries terminaliza a linha do limbo pending→'awaiting_human'
 *      (migration 0151), SEM reemissão (nenhum outbox novo), COM alerta humano
 *      nomeado (notifier + evento 'postdeploy_wall_limbo_awaiting_human');
 *  (b) bootScan faz o MESMO no boot (a varredura executa inline — sem a
 *      interceptação, re-executaria a parede); worker nunca é chamado;
 *  (c) exceção de evidência: pedido humano do "refazer" pendente no outbox ⇒ a
 *      linha NÃO é terminalizada (cai no fluxo HUMAN_REDO normal);
 *  (d) veredito SEM assinatura de parede (retry>=max) segue o comportamento
 *      histórico (re-drive clássico) — nada é terminalizado;
 *  (e) retry_count < maxRetries com veredito de parede segue o fluxo histórico
 *      (pendente legítimo aguardando o retry);
 *  (f) contagens de "rodando" (pending|running) não veem 'awaiting_human' — a
 *      task deixa de esperar por um zumbi;
 *  (g) CAS sobre linha 'running' (execução viva) nunca terminaliza;
 *  (h) mensagem de retry entregue sobre linha já 'awaiting_human' não re-executa
 *      (claim CAS não casa) — o terminal é respeitado pelo consumidor.
 *
 * SUÍTE DE AMBIENTE: MySQL real via database scratch isolada; falha alto sem
 * MySQL (mesmo padrão de postdeploy-human-redo-refazer-mysql.test.ts).
 */

const WALL_VERDICT = { wall: true, signature: 'output_limit' }

describe('PostDeployVerifier — R5 limbo pending+parede+retries esgotados → awaiting_human (subtarefa 4)', () => {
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
    await pool.query(
      `INSERT INTO agentes (id, nome, openclaw_agent_id) VALUES (1, 'Projeto Teste', 'test-agent')`,
    )
    await pool.query(
      `INSERT INTO projetos_captados (id, nome, slug, agente_id) VALUES (1, 'Projeto Teste', 'test-project', 1)`,
    )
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
    delete process.env.MOTOR_POSTDEPLOY_MAX_CONCURRENT
    if (pool) await pool.end().catch(() => undefined)
    if (scratch) await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
  })

  let seedGeneration = 0

  async function seedBatch(batchId: string, finishedAtOffsetHours = 2): Promise<void> {
    seedGeneration += 1
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status, batch_id, generation)
       VALUES (1, '/tmp/repo', 'abc1234', 'main', 'succeeded', ?, ?)`,
      [batchId, seedGeneration],
    )
    await pool.query(
      `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, finished_at)
       VALUES (?, '/tmp/repo', 'main', 'abc1234', 'succeeded', DATE_SUB(NOW(), INTERVAL ? HOUR))`,
      [batchId, finishedAtOffsetHours],
    )
  }

  /** Linha no estado do LIMBO: pending + veredito de parede + retry_count dado. */
  async function seedLimboRow(
    batchId: string,
    opts: { verdict: Record<string, unknown> | null; retryCount: number; status?: string },
  ): Promise<void> {
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, verdict_json, retry_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, DATE_SUB(NOW(), INTERVAL 6 HOUR), DATE_SUB(NOW(), INTERVAL 30 MINUTE))`,
      [
        batchId,
        opts.status ?? 'pending',
        opts.verdict === null ? null : JSON.stringify(opts.verdict),
        opts.retryCount,
      ],
    )
  }

  /** Espelho do INSERT da rota refazer (mesmo execution_id determinístico lido pelo HUMAN_REDO_SQL). */
  async function seedRefazerOutboxRow(batchId: string, retryCount: number): Promise<void> {
    const messageId = randomUUID()
    await pool.query(
      `INSERT INTO motor_outbox
         (message_id, type, destination_queue, task_id, execution_id, payload_json, timestamp,
          correlation_id, causation_id, status, attempt)
       VALUES (?, 'DEPLOY_BATCH_SUCCEEDED', 'motor.postdeploy', 'task-001', ?, ?, NOW(), ?, NULL, 'pending', 0)
       ON DUPLICATE KEY UPDATE message_id = message_id`,
      [messageId, `postdeploy-refazer-${batchId}-${retryCount}`, JSON.stringify({ batchId, retry: true }), messageId],
    )
  }

  async function getVerification(batchId: string) {
    const [rows] = await pool.query<Array<{ status: string; verdict_json: string | null; retry_count: number }>>(
      'SELECT status, verdict_json, retry_count FROM motor_postdeploy_verifications WHERE batch_id = ?',
      [batchId],
    )
    return rows[0] ?? null
  }

  async function outboxRows(prefix: string) {
    const [rows] = await pool.query<Array<{ execution_id: string }>>(
      'SELECT execution_id FROM motor_outbox WHERE execution_id LIKE ?',
      [`${prefix}%`],
    )
    return rows
  }

  interface Alert { taskId: string; blockReason: string; summary: string }

  function buildVerifier(maxRetries: number, alerts: Alert[]) {
    const worker = {
      executeTask: async (): Promise<WorkerResult> => {
        throw new Error('R5: o limbo nunca pode re-executar (repetiria a mesma parede)')
      },
    } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as unknown as PostDeployPromptResolver
    const events: TaskEventSink = {
      record: async (taskId, evento, ator, payload) => {
        if (evento === 'postdeploy_wall_limbo_awaiting_human') {
          alerts.push({ taskId, blockReason: String(payload?.blockReason ?? evento), summary: JSON.stringify(payload ?? {}) })
        }
      },
    }
    const notifier: MonitorHumanNotifier = {
      notify: async (input) => {
        alerts.push({ taskId: String(input.taskId), blockReason: String(input.blockReason), summary: String(input.summary) })
      },
    } as unknown as MonitorHumanNotifier
    // Slots posicionais: pool(1), worker(2), prompts(3), events(4), notifier(5),
    // logger(6), timeoutMs(7), maxRetries(8).
    const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, undefined, undefined, maxRetries)
    process.env.MOTOR_POSTDEPLOY_MAX_CONCURRENT = '4'
    return verifier
  }

  it('(a) resumePendingRetries: limbo pending+parede+retry>=max → awaiting_human, sem reemissão, com alerta nomeado', async () => {
    await seedBatch('wall-limbo-a')
    await seedLimboRow('wall-limbo-a', { verdict: WALL_VERDICT, retryCount: 1 })
    const alerts: Alert[] = []

    const verifier = buildVerifier(1, alerts)
    await verifier.resumePendingRetries()

    const row = await getVerification('wall-limbo-a')
    expect(row!.status).toBe('awaiting_human')
    // Evidência preservada: veredito e retry_count intactos (o terminal documenta, não apaga).
    expect(JSON.parse(row!.verdict_json as string).signature).toBe('output_limit')
    expect(row!.retry_count).toBe(1)
    // NENHUMA reemissão: nenhum outbox novo (retry/scan/refazer) referencing o batch.
    expect(await outboxRows('postdeploy-retry-scan-wall-limbo-a')).toHaveLength(0)
    const [qualquer] = await pool.query<Array<{ x: number }>>(
      `SELECT 1 AS x FROM motor_outbox WHERE execution_id LIKE '%wall-limbo-a%' OR payload_json LIKE '%wall-limbo-a%'`,
    )
    expect(qualquer).toHaveLength(0)
    // Alerta humano pelo canal existente (notifier) + evento de auditoria.
    expect(alerts.some(a => a.blockReason === 'postdeploy_wall_limbo_awaiting_human' && a.taskId === 'task-001')).toBe(true)
  })

  it('(b) bootScan: terminaliza no boot SEM executar o worker (a varredura roda inline)', async () => {
    await seedBatch('wall-limbo-b')
    await seedLimboRow('wall-limbo-b', { verdict: { wall: true, signature: 'context_compaction' }, retryCount: 2 })
    const alerts: Alert[] = []

    const verifier = buildVerifier(1, alerts)
    await verifier.bootScan()

    const row = await getVerification('wall-limbo-b')
    expect(row!.status).toBe('awaiting_human')
    expect(await outboxRows('postdeploy-retry-scan-wall-limbo-b')).toHaveLength(0)
    expect(alerts.some(a => a.blockReason === 'postdeploy_wall_limbo_awaiting_human')).toBe(true)
    // O worker lança se chamado — chegar aqui sem rejeição prova zero reexecução.
  })

  it('(c) exceção de evidência: pedido humano do "refazer" pendente NÃO terminaliza (fluxo HUMAN_REDO normal)', async () => {
    await seedBatch('wall-limbo-c')
    await seedLimboRow('wall-limbo-c', { verdict: WALL_VERDICT, retryCount: 1 })
    await seedRefazerOutboxRow('wall-limbo-c', 1)
    const alerts: Alert[] = []

    const verifier = buildVerifier(1, alerts)
    await verifier.resumePendingRetries()

    const row = await getVerification('wall-limbo-c')
    expect(row!.status).toBe('pending')
    expect(alerts.filter(a => a.blockReason === 'postdeploy_wall_limbo_awaiting_human')).toHaveLength(0)
    // Re-dirigida pelo caminho humano (predicate HUMAN_REDO_SQL), não terminalizada.
    expect((await outboxRows('postdeploy-retry-scan-wall-limbo-c')).length).toBeGreaterThanOrEqual(1)
  })

  it('(d) veredito SEM assinatura de parede (retry>=max) segue o comportamento histórico (re-drive clássico, nada terminalizado)', async () => {
    await seedBatch('wall-limbo-d')
    await seedLimboRow('wall-limbo-d', {
      verdict: { status: 'INCONGRUENTE', findings: [], raw: 'veredito do modelo', parseable: true },
      retryCount: 1,
    })
    const alerts: Alert[] = []

    const verifier = buildVerifier(1, alerts)
    await verifier.resumePendingRetries()

    const row = await getVerification('wall-limbo-d')
    expect(row!.status).toBe('pending')
    expect(alerts.filter(a => a.blockReason === 'postdeploy_wall_limbo_awaiting_human')).toHaveLength(0)
    expect((await outboxRows('postdeploy-retry-scan-wall-limbo-d')).length).toBeGreaterThanOrEqual(1)
  })

  it('(e) parede com retry_count < maxRetries permanece pendente legítima (nenhuma terminalização)', async () => {
    await seedBatch('wall-limbo-e')
    await seedLimboRow('wall-limbo-e', { verdict: WALL_VERDICT, retryCount: 1 })
    const alerts: Alert[] = []

    // maxRetries=2: retry_count=1 < 2 → o resgate automático NÃO toca.
    const verifier = buildVerifier(2, alerts)
    await verifier.resumePendingRetries()

    const row = await getVerification('wall-limbo-e')
    expect(row!.status).toBe('pending')
    expect(alerts.filter(a => a.blockReason === 'postdeploy_wall_limbo_awaiting_human')).toHaveLength(0)
  })

  it('(f) contagens de verificação rodando (pending|running) não veem awaiting_human — a task deixa de esperar zumbi', async () => {
    await seedBatch('wall-limbo-f')
    await seedLimboRow('wall-limbo-f', { verdict: WALL_VERDICT, retryCount: 1 })
    const alerts: Alert[] = []

    const verifier = buildVerifier(1, alerts)
    await verifier.resumePendingRetries()

    const [rows] = await pool.query<Array<{ rodando: number }>>(
      `SELECT COUNT(*) AS rodando FROM motor_postdeploy_verifications
        WHERE batch_id = 'wall-limbo-f' AND status IN ('pending', 'running')`,
    )
    expect(Number(rows[0]!.rodando)).toBe(0)
    const [total] = await pool.query<Array<{ t: number }>>(
      `SELECT COUNT(*) AS t FROM motor_postdeploy_verifications WHERE batch_id = 'wall-limbo-f'`,
    )
    expect(Number(total[0]!.t)).toBe(1) // a linha sobrevive como terminal visível
  })

  it('(g) execução viva: linha running com veredito de parede + retry>=max nunca é terminalizada pela varredura', async () => {
    await seedBatch('wall-limbo-g')
    await seedLimboRow('wall-limbo-g', { verdict: WALL_VERDICT, retryCount: 1, status: 'running' })
    await pool.query(
      `UPDATE motor_postdeploy_verifications SET heartbeat_at = NOW(), updated_at = NOW() WHERE batch_id = 'wall-limbo-g'`,
    )
    const alerts: Alert[] = []

    const verifier = buildVerifier(1, alerts)
    await verifier.resumePendingRetries()

    const row = await getVerification('wall-limbo-g')
    expect(row!.status).toBe('running')
    expect(alerts.filter(a => a.blockReason === 'postdeploy_wall_limbo_awaiting_human')).toHaveLength(0)
  })

  it('(h) mensagem de retry sobre linha awaiting_human não re-executa (claim CAS não casa no terminal)', async () => {
    await seedBatch('wall-limbo-h')
    await seedLimboRow('wall-limbo-h', { verdict: WALL_VERDICT, retryCount: 1 })
    const alerts: Alert[] = []
    const verifier = buildVerifier(1, alerts)
    await verifier.resumePendingRetries()
    expect((await getVerification('wall-limbo-h'))!.status).toBe('awaiting_human')

    const message = {
      messageId: `msg-wall-limbo-h-${Math.random().toString(36).slice(2, 8)}`,
      type: 'DEPLOY_BATCH_SUCCEEDED',
      taskId: 'task-001',
      executionId: 'postdeploy-late-wall-limbo-h',
      timestamp: new Date().toISOString(),
      payload: { batchId: 'wall-limbo-h', retry: true },
      attempt: 1,
    } as unknown as QueueMessage
    await verifier.handle(message)

    const row = await getVerification('wall-limbo-h')
    expect(row!.status).toBe('awaiting_human') // intocado — o terminal venceu a corrida
  })
})
