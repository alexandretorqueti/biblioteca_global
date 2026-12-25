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
 * Tarefa refazer-verificacao-posdeploy-1 (subtarefa 2383) — botão "refazer"
 * nas verificações pós-deploy 'failed'. Regressão contra MySQL REAL do
 * contrato entre a rota API (POST motor-v3/verificacoes-pos-deploy/:id/refazer)
 * e o PostDeployVerifier:
 *
 * (a) A mensagem publicada pelo endpoint (linha no motor_outbox com
 *     destination_queue='motor.postdeploy', tipo DEPLOY_BATCH_SUCCEEDED,
 *     payload {batchId, retry:true} e execution_id determinístico
 *     `postdeploy-refazer-<batchId>-<retryCount>`) é CLAIMÁVEL pelo
 *     consumidor: o claim CAS pending→running (claimRetryVerification) casa e
 *     a verificação RE-executa; duplicata da mensagem (e mensagem sobre linha
 *     já 'running') NÃO duplica execução (worker chamado uma única vez).
 *
 * (b) resumePendingRetries alcana a linha re-pendurada pelo caminho humano NO
 *     MESMO tick (predicate HUMAN_REDO_SQL: pending + marcador do refazer no
 *     outbox + sem lease viva), SEM depender da janela longa do
 *     MANUAL_PROMOTION_SQL (updated_at novo — retry_count=0 com veredito
 *     preservado não casa com nenhum predicate anterior).
 *
 * (c) O mesmo para a forma veredito NULL (falha técnica de 1ª rodada —
 *     persistVerification(batchId,'failed',null,0) do catch do handle).
 *
 * (d) Controle negativo: pending/retry_count=0/veredito preservado SEM linha
 *     do refazer no outbox (forma do hack manual antigo) NÃO é re-dirigida
 *     antes da janela stale — comportamento histórico preservado.
 *
 * (e) Lease viva 'postdeploy_monitor' protege a linha mesmo com marcador do
 *     refazer presente (execução em curso nunca é dobrada pela varredura).
 *
 * SUÍTE DE AMBIENTE: MySQL real via database scratch isolada; falha alto sem
 * MySQL (mesmo padrão de postdeploy-verifier-retry-resume-mysql.test.ts).
 */

describe('PostDeployVerifier — refazer humano pós-deploy (subtarefa 2383, HUMAN_REDO_SQL)', () => {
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
    // Seed mínimo para loadBatchTasks (BATCH_TASKS_SQL) e capacidade MONITOR —
    // mesmo padrão do spec de retry/resume.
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

  /**
   * Linha no estado produzido pelo endpoint: failed→pending com retry_count e
   * verdict_json preservados e updated_at NOVO (a coluna tem ON UPDATE
   * CURRENT_TIMESTAMP — a própria transição reinicia o relógio, e é exatamente
   * por isso que o window do MANUAL_PROMOTION_SQL não pode ser a rede do
   * botão).
   */
  async function seedRefazerRow(
    batchId: string,
    opts: { verdict: Record<string, unknown> | null; retryCount: number },
  ): Promise<void> {
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, verdict_json, retry_count, created_at, updated_at)
       VALUES (?, 'pending', ?, ?, DATE_SUB(NOW(), INTERVAL 6 HOUR), NOW())`,
      [batchId, opts.verdict === null ? null : JSON.stringify(opts.verdict), opts.retryCount],
    )
  }

  /**
   * Espelho EXATO do INSERT que a rota API executa na mesma transação do
   * failed→pending (gerenteagentes.service.ts — refazerVerificacaoPosDeploy):
   * mesma lista de colunas, mesmos valores canônicos (destination_queue da
   * fila dedicada, correlation_id = message_id, status 'pending', attempt 0).
   */
  async function seedRefazerOutboxRow(batchId: string, taskId: string, retryCount: number): Promise<string> {
    const messageId = randomUUID()
    const executionId = `postdeploy-refazer-${batchId}-${retryCount}`
    await pool.query(
      `INSERT INTO motor_outbox
         (message_id, type, destination_queue, task_id, execution_id, payload_json, timestamp,
          correlation_id, causation_id, status, attempt)
       VALUES (?, 'DEPLOY_BATCH_SUCCEEDED', 'motor.postdeploy', ?, ?, ?, NOW(), ?, NULL, 'pending', 0)
       ON DUPLICATE KEY UPDATE message_id = message_id`,
      [messageId, taskId, executionId, JSON.stringify({ batchId, retry: true }), messageId],
    )
    return messageId
  }

  async function getVerification(batchId: string) {
    const [rows] = await pool.query<Array<{ id: number; status: string; verdict_json: string | null; retry_count: number; updated_at: Date }>>(
      'SELECT id, status, verdict_json, retry_count, updated_at FROM motor_postdeploy_verifications WHERE batch_id = ?',
      [batchId],
    )
    return rows[0] ?? null
  }

  function retryMessage(batchId: string, executionId: string, overrides?: Partial<QueueMessage>): QueueMessage {
    return {
      messageId: `msg-${batchId}-${Math.random().toString(36).slice(2, 8)}`,
      type: 'DEPLOY_BATCH_SUCCEEDED',
      taskId: 'task-001',
      executionId,
      timestamp: new Date().toISOString(),
      payload: { batchId, retry: true },
      attempt: 1,
      ...overrides,
    } as QueueMessage
  }

  let workerCalls = 0

  function buildVerifier(): PostDeployVerifier {
    workerCalls = 0
    const worker = {
      executeTask: async () => {
        workerCalls += 1
        return {
          success: true,
          // INCONCLUSIVO com maxRetries=0 → terminal 'inconclusive' SEM
          // re-agendamento (o applyVerdict não incrementa retry nem publica
          // mensagem extra — assertions limpas).
          response: 'A inspeção não produziu veredito conclusivo.\n\nVEREDITO: INCONCLUSIVO\n\n## Findings\n\n(nenhum)',
          attempts: 1,
          model: 'test-model',
          error: null,
        } satisfies WorkerResult
      },
    } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as unknown as PostDeployPromptResolver
    const events = { record: async () => undefined } as unknown as TaskEventSink
    // Notifier com notify no-op: com maxRetries=0 o caminho INCONCLUSIVO chama
    // this.notifier.notify (postdeploy_inconclusivo); um stub {} lançaria
    // TypeError e o catch do handle rebaixaria a linha para 'failed'. Nenhum
    // caso deste arquivo assera a notificação — o que importa é a linha
    // persistida e os outbox rows.
    const notifier = { notify: async () => undefined } as unknown as MonitorHumanNotifier
    // Slots posicionais do construtor: pool(1), worker(2), prompts(3),
    // events(4), notifier(5), logger(6)=undefined, timeoutMs(7)=undefined →
    // default 900s. maxRetries é o slot 8 e PRECISA ser 0 explícito:
    // INCONCLUSIVO com retry_count=0 < maxRetries cairia no caminho de
    // re-agendamento (persistVerification('pending', retry+1)) e a linha não
    // terminaria 'inconclusive'. Com 0 o applyVerdict segue direto para a
    // notificação humana e o status persistido por mapStatus é terminal.
    const verifier = new PostDeployVerifier(
      pool,
      worker,
      prompts,
      events,
      notifier,
      undefined,
      undefined,
      0,
    )
    // A lane própria tem limite próprio (MOTOR_POSTDEPLOY_MAX_CONCURRENT default
    // 1) e os casos compartilham a MESMA database scratch deste arquivo — leases
    // vivos residuais entre casos podem provocar falso 'lane_full'; a folga via
    // env evita isso sem afetar os predicates sob teste (limpeza no afterAll).
    process.env.MOTOR_POSTDEPLOY_MAX_CONCURRENT = '4'
    return verifier
  }

  async function outboxRows(executionIdPrefix: string) {
    const [rows] = await pool.query<Array<{ message_id: string; type: string; destination_queue: string; task_id: string; execution_id: string; payload_json: unknown }>>(
      'SELECT message_id, type, destination_queue, task_id, execution_id, payload_json FROM motor_outbox WHERE execution_id LIKE ?',
      [`${executionIdPrefix}%`],
    )
    return rows
  }

  function asPayload(value: unknown): Record<string, unknown> {
    if (typeof value === 'string') return JSON.parse(value) as Record<string, unknown>
    return (value ?? {}) as Record<string, unknown>
  }

  it('(a) mensagem do refazer é claimável (CAS pending→running) e duplicata não duplica execução', async () => {
    await seedBatch('batch-refazer-a')
    await seedRefazerRow('batch-refazer-a', {
      verdict: { status: 'INCONCLUSIVO', findings: [], raw: 'veredito antigo — falha prévia', parseable: true },
      retryCount: 0,
    })
    const messageId = await seedRefazerOutboxRow('batch-refazer-a', 'task-001', 0)
    // A linha do outbox nasce 'pending' e madura (timestamp NOW()) — o
    // OutboxPublisher a entregaria; aqui o consumidor é exercido direto.
    const [pending] = await pool.query<Array<{ status: string }>>(
      'SELECT status FROM motor_outbox WHERE message_id = ?',
      [messageId],
    )
    expect((pending as unknown as Array<{ status: string }>)[0]?.status ?? (pending as { status: string }).status).toBe('pending')

    const verifier = buildVerifier()
    await verifier.handle(retryMessage('batch-refazer-a', 'postdeploy-refazer-batch-refazer-a-0'))

    // Claim CAS casou e a verificação RE-executou (mensagem claimável).
    expect(workerCalls).toBe(1)
    const row = await getVerification('batch-refazer-a')
    expect(row!.status).toBe('inconclusive') // terminal do novo ciclo (maxRetries=0)

    // Duplicata (redelivery/reemissão) sobre linha terminal: o CAS
    // pending→running não casa e o worker NÃO roda de novo.
    await verifier.handle(retryMessage('batch-refazer-a', 'postdeploy-refazer-batch-refazer-a-0'))
    expect(workerCalls).toBe(1)

    // Corrida clássica: linha 'running' (outra instância claimou) → duplicata
    // vê 'running', CAS não casa, nenhuma execução extra.
    await pool.query(
      `UPDATE motor_postdeploy_verifications SET status = 'running', updated_at = NOW(), heartbeat_at = NOW() WHERE batch_id = ?`,
      ['batch-refazer-a'],
    )
    const verifier2 = buildVerifier()
    await verifier2.handle(retryMessage('batch-refazer-a', 'postdeploy-refazer-batch-refazer-a-1'))
    expect(workerCalls).toBe(0)
  })

  it('(b) resumePendingRetries re-dirige a linha do botão NO MESMO tick (sem janela stale) — veredito preservado', async () => {
    await seedBatch('batch-refazer-b')
    await seedRefazerRow('batch-refazer-b', {
      verdict: { status: 'INCONGRUENTE', findings: [], raw: 'evidência antiga', parseable: true },
      retryCount: 0,
    })
    await seedRefazerOutboxRow('batch-refazer-b', 'task-001', 0)

    const verifier = buildVerifier()
    await verifier.resumePendingRetries()

    const rows = await outboxRows('postdeploy-retry-scan-batch-refazer-b')
    expect(rows.length).toBeGreaterThanOrEqual(1)
    const message = rows[rows.length - 1]!
    expect(message.type).toBe('DEPLOY_BATCH_SUCCEEDED')
    expect(message.destination_queue).toBe('motor.postdeploy')
    // taskId canônico nunca vazio (tarefa primária do lote — mesma forma do SCAN_TASK_ID_SUBSQL)
    expect(message.task_id).toBe('task-001')
    const payload = asPayload(message.payload_json)
    expect(payload.batchId).toBe('batch-refazer-b')
    expect(payload.retry).toBe(true)
    // Veredito preservado ⇒ re-execução pura (SEM resgate órfão).
    expect(payload.orphan_resume).toBeUndefined()

    // A linha segue pending intacta (reemissão não claima; updated_at novo —
    // prova de que foi o HUMAN_REDO_SQL e não o MANUAL_PROMOTION_SQL que a
    // alcancou: nenhum outro predicate casa com retry_count=0 + updated_at fresco).
    const row = await getVerification('batch-refazer-b')
    expect(row!.status).toBe('pending')
    expect(row!.retry_count).toBe(0)
  })

  it('(c) forma veredito NULL (falha técnica de 1ª rodada) também é re-dirigida imediatamente', async () => {
    await seedBatch('batch-refazer-c')
    await seedRefazerRow('batch-refazer-c', { verdict: null, retryCount: 0 })
    await seedRefazerOutboxRow('batch-refazer-c', 'task-001', 0)

    const verifier = buildVerifier()
    await verifier.resumePendingRetries()

    const rows = await outboxRows('postdeploy-retry-scan-batch-refazer-c')
    expect(rows.length).toBeGreaterThanOrEqual(1)
    const payload = asPayload(rows[rows.length - 1]!.payload_json)
    expect(payload.retry).toBe(true)
    // retry_count=0 + veredito NULL cai na semântica de resgate existente
    // (o consumidor tenta o veredito sobrevivente da sessão ANTES de re-dirigir).
    expect(payload.orphan_resume).toBe(true)
  })

  it('(d) controle: pending/retry_count=0/veredito SEM marcador do refazer não é tocada antes da janela', async () => {
    await seedBatch('batch-refazer-d')
    await seedRefazerRow('batch-refazer-d', {
      verdict: { status: 'INCONGRUENTE', findings: [], raw: 'promoção manual clássica (hack documentado)', parseable: true },
      retryCount: 0,
    })

    const verifier = buildVerifier()
    await verifier.resumePendingRetries()

    expect(await outboxRows('postdeploy-retry-scan-batch-refazer-d')).toHaveLength(0)
    const row = await getVerification('batch-refazer-d')
    expect(row!.status).toBe('pending')
  })

  it('(e) lease viva postdeploy_monitor protege a linha mesmo com marcador do refazer presente', async () => {
    await seedBatch('batch-refazer-e')
    await seedRefazerRow('batch-refazer-e', {
      verdict: { status: 'INCONCLUSIVO', findings: [], raw: 'execução em curso', parseable: true },
      retryCount: 0,
    })
    await seedRefazerOutboxRow('batch-refazer-e', 'task-001', 0)
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES (?, 1, NULL, 'postdeploy_monitor', 'vllm', 'test-model', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 10 MINUTE))`,
      [`postdeploy-batch-refazer-e-${Date.now()}`],
    )

    const verifier = buildVerifier()
    await verifier.resumePendingRetries()

    expect(await outboxRows('postdeploy-retry-scan-batch-refazer-e')).toHaveLength(0)
    // Limpeza para não interferir em varreduras de outros casos.
    await pool.query(`DELETE FROM motor_active_executions WHERE execution_id LIKE 'postdeploy-batch-refazer-e-%'`)
  })
})
