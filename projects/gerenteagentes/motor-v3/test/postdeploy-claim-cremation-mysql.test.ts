// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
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
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { AnalystConsole } from '../src/analysis/ConsoleAnalystRunner.js'

/**
 * Tarefa posdeploy-claim-lease-resiliencia-1 (subtarefa 3) — CLAIM-CREMAÇÃO
 * DETERMINÍSTICA contra MySQL REAL (mesmo harness do resgate órfão 2277).
 *
 * Predicado paralelo à janela longa: linha 'running' cuja sessão NÃO existe no
 * Console (describe → HTTP 404) E sem dono vivo (lease de intenção vigente em
 * motor_active_executions ou na linha) = claim queimado → re-pende IMEDIATAMENTE
 * com retry_count+1, sem esperar staleRunningMinutes (~20min). Incidente 22/12:
 * restart do MySQL matou o motor entre claim e criação de sessão; linhas 555/559/563
 * 'running' com sessão 404 em ciclo estéril sem limite.
 *
 * Cenários (critérios de aceite):
 *  (c) sequência de N cremações: retry_count incrementa 1 POR cremação e PARA em
 *      maxRetries com desfecho terminal explícito ('failed' técnico + alerta
 *      humano + auditoria); nenhum loop infinito de re-pendência;
 *  (neg) sessão VIVA (describe OK) nunca é crema-da;
 *  (neg) lease viva em motor_active_executions nunca é crema-da (nem candidata);
 *  (neg) lease de intenção vigente (claim recente, dono presumido vivo) nunca é
 *      crema-da;
 *  (fallback) describe com erro NÃO-404 (transiente 503) nunca crema;
 *  (fallback) consoleApi ausente → comportamento de hoje (janela longa/lease,
 *      sem incremento de cremação);
 *  (evento) cremação registra evento estruturado com batch_id, execution_id e
 *      motivo, usando a key gravada pela subtarefa 2 (monitor_session_key OU
 *      session_key_expected) para o describe;
 *  (varredura) bootScan crema e REEXECUTA na mesma passada (updated_at DENTRO
 *      da janela stale — prova de que a cremação não espera ~20min);
 *  (varredura) resumePendingRetries crema e re-dirige pelo predicate clássico
 *      (uma única mensagem de retry no outbox).
 */

const VERDICT_CONSISTENTE = `VEREDITO: CONSISTENTE

## Findings

Nenhum finding.

::DONE::`

const SESSION_404 = async (): Promise<never> => {
  throw new Error('Console HTTP 404: {"error":"not_found"}')
}

describe('PostDeployVerifier — claim-cremação determinística (subtarefa 3, MySQL real)', () => {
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
    // Seed mínimo (mesmo harness postdeploy-orphan-rescue-mysql): loadBatchTasks
    // e cadeia MONITOR para a reexecução real do bootScan.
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
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (scratch) await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
  })

  let seedGeneration = 0

  // Isolamento: as varreduras alcançam TODAS as linhas da scratch — cada teste
  // começa com as tabelas de verificação/lease/outbox/lote limpas (mantém as
  // seeds de projeto/tarefa da suíte).
  beforeEach(async () => {
    await pool.query('DELETE FROM motor_postdeploy_verifications')
    await pool.query('DELETE FROM motor_outbox')
    await pool.query('DELETE FROM motor_active_executions')
    await pool.query('DELETE FROM deploy_requests')
    await pool.query('DELETE FROM deploy_batches')
  })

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
   * Claim queimada: 'running' com updated_at AGORA (DENTRO da janela stale de
   * ~20min — o predicate clássico NÃO a alcança) e lease de intenção VENCIDA
   * (morte pós-claim). Keys configuráveis para os dois rastros da subtarefa 2.
   */
  async function seedBurnedClaim(
    batchId: string,
    opts?: {
      retryCount?: number
      sessionKey?: string | null
      expectedKey?: string | null
      claimExecutionId?: string | null
      intent?: 'expired' | 'null' | 'alive'
    },
  ): Promise<void> {
    const intent = opts?.intent ?? 'expired'
    const intentSql =
      intent === 'null'
        ? 'NULL'
        : intent === 'alive'
          ? 'DATE_ADD(NOW(), INTERVAL 120 SECOND)'
          : 'DATE_SUB(NOW(), INTERVAL 60 SECOND)'
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications
         (batch_id, status, verdict_json, retry_count,
          monitor_session_key, session_key_expected, claim_execution_id, intent_lease_expires_at,
          created_at, updated_at)
       VALUES (?, 'running', NULL, ?, ?, ?, ?, ${intentSql}, NOW(), NOW())`,
      [
        batchId,
        opts?.retryCount ?? 0,
        opts?.sessionKey === undefined ? `analysis-monitor-${batchId}` : opts.sessionKey,
        opts?.expectedKey ?? null,
        opts?.claimExecutionId === undefined ? `postdeploy-${batchId}-claim-1` : opts.claimExecutionId,
      ],
    )
  }

  /** Simula uma NOVA claim (CAS pending→running da subtarefa 2) seguida de morte. */
  async function reClaimAndKill(batchId: string, claimExecutionId: string): Promise<void> {
    await pool.query(
      `UPDATE motor_postdeploy_verifications
          SET status = 'running',
              claim_execution_id = ?,
              intent_lease_expires_at = DATE_SUB(NOW(), INTERVAL 60 SECOND),
              updated_at = NOW()
        WHERE batch_id = ?`,
      [claimExecutionId, batchId],
    )
  }

  async function seedLiveLease(batchId: string): Promise<void> {
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
       VALUES (?, 1, NULL, 'postdeploy_monitor', 'vllm', 'test-model', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 10 MINUTE))`,
      [`postdeploy-${batchId}-${Date.now()}`],
    )
  }

  async function getVerification(batchId: string) {
    const [rows] = await pool.query<Array<{
      status: string
      verdict_json: string | null
      retry_count: number
      monitor_session_key: string | null
      session_key_expected: string | null
      claim_execution_id: string | null
    }>>(
      `SELECT status, verdict_json, retry_count, monitor_session_key, session_key_expected, claim_execution_id
         FROM motor_postdeploy_verifications WHERE batch_id = ?`,
      [batchId],
    )
    return rows[0] ?? null
  }

  function buildVerifier(opts: {
    maxRetries?: number
    workerResponse?: string
    describeImpl?: () => Promise<unknown>
    rescue?: 'off' | 'on'
  }): {
    verifier: PostDeployVerifier
    executeTask: ReturnType<typeof vi.fn>
    sessionStatus: ReturnType<typeof vi.fn>
    events: { record: ReturnType<typeof vi.fn> }
    notifier: { notify: ReturnType<typeof vi.fn> }
  } {
    const executeTask = vi.fn(async (): Promise<WorkerResult> => ({
      success: true,
      response: opts.workerResponse ?? VERDICT_CONSISTENTE,
      attempts: 1,
      model: 'test-model',
      error: null,
    }))
    const worker = { executeTask } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = {
      resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }),
    } as unknown as PostDeployPromptResolver
    const events = { record: vi.fn(async () => undefined) }
    const notifier = { notify: vi.fn(async () => undefined) }
    const sessionStatus = vi.fn(opts.describeImpl ?? SESSION_404)
    const rescueConsoleApi = opts.rescue === 'off'
      ? undefined
      : ({ getSessionStatus: sessionStatus } as unknown as AnalystConsole)
    // Assinatura posicional: pool, worker, prompts, events, notifier, logger,
    // timeoutMs, maxRetries, maxCorrections, consoleApi, queueName,
    // maxConcurrent, laneRetryDelayMs, transport, timeoutCeiling, rescueConsoleApi.
    const verifier = new PostDeployVerifier(
      pool, worker, prompts,
      { record: events.record } as unknown as TaskEventSink,
      { notify: notifier.notify } as unknown as MonitorHumanNotifier,
      undefined, undefined, opts.maxRetries, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined,
      rescueConsoleApi,
    )
    return { verifier, executeTask, sessionStatus, events, notifier }
  }

  function eventCalls(events: { record: ReturnType<typeof vi.fn> }, evento: string) {
    return events.record.mock.calls.filter((call: unknown[]) => call[1] === evento)
  }

  it('(c) sequência de claim-cremações: +1 retry por cremação, PARA em maxRetries com desfecho terminal (sem loop)', async () => {
    await seedBatch('crema-seq')
    await seedBurnedClaim('crema-seq')
    const { verifier, events, notifier, sessionStatus } = buildVerifier({ maxRetries: 3 })

    // Cremação 1: retry_count 0→1, pending, intenções da claim queimada limpas,
    // monitor_session_key PRESERVADA (âncora do próximo describe).
    expect(await verifier.cremateBurnedClaims()).toBe(1)
    let row = await getVerification('crema-seq')
    expect(row!.status).toBe('pending')
    expect(row!.retry_count).toBe(1)
    expect(row!.claim_execution_id).toBeNull()
    expect(row!.session_key_expected).toBeNull()
    expect(row!.monitor_session_key).toBe('analysis-monitor-crema-seq')

    // Kill após cada claim (novo CAS da subtarefa 2) + describe 404 = crema 2 e 3.
    await reClaimAndKill('crema-seq', 'postdeploy-crema-seq-claim-2')
    expect(await verifier.cremateBurnedClaims()).toBe(1)
    row = await getVerification('crema-seq')
    expect(row!.status).toBe('pending')
    expect(row!.retry_count).toBe(2)

    await reClaimAndKill('crema-seq', 'postdeploy-crema-seq-claim-3')
    expect(await verifier.cremateBurnedClaims()).toBe(1)
    row = await getVerification('crema-seq')
    expect(row!.status).toBe('pending')
    expect(row!.retry_count).toBe(3)

    // Exaustão (retry_count=3 >= maxRetries=3): desfecho TERMINAL explícito —
    // NUNCA re-pende; veredito marcador claimBurned + alerta humano + auditoria.
    await reClaimAndKill('crema-seq', 'postdeploy-crema-seq-claim-4')
    expect(await verifier.cremateBurnedClaims()).toBe(1)
    row = await getVerification('crema-seq')
    expect(row!.status).toBe('failed')
    expect(row!.retry_count).toBe(3) // PARA em maxRetries — não estoura
    expect(JSON.parse(row!.verdict_json!)).toMatchObject({ claimBurned: true, motivo: 'console_404_sem_lease_viva' })
    expect(eventCalls(events, 'postdeploy_claim_cremation')).toHaveLength(3)
    const exhausted = eventCalls(events, 'postdeploy_claim_cremation_exhausted')
    expect(exhausted).toHaveLength(1)
    expect(exhausted[0]![3]).toMatchObject({ batchId: 'crema-seq', motivo: 'console_404_sem_lease_viva', retryCount: 3, maxRetries: 3 })
    expect(notifier.notify).toHaveBeenCalledTimes(1)
    expect(notifier.notify.mock.calls[0]![0]).toMatchObject({ blockReason: 'postdeploy_claim_cremation_exhausted' })

    // Pós-terminal: varredura nenhuma toca a linha (sem loop, sem novo describe).
    const describesBefore = sessionStatus.mock.calls.length
    expect(await verifier.cremateBurnedClaims()).toBe(0)
    expect(sessionStatus.mock.calls.length).toBe(describesBefore)
    expect(notifier.notify).toHaveBeenCalledTimes(1)
    const afterTerminal = await getVerification('crema-seq')
    expect(afterTerminal!.status).toBe('failed')
    expect(afterTerminal!.retry_count).toBe(3)
  })

  it('(neg) linha running com sessão VIVA (describe OK) nunca é crema-da', async () => {
    await seedBatch('crema-alive')
    await seedBurnedClaim('crema-alive')
    const { verifier, events } = buildVerifier({
      maxRetries: 3,
      describeImpl: async () => ({ isComplete: false, laneBusy: true }),
    })

    expect(await verifier.cremateBurnedClaims()).toBe(0)
    const row = await getVerification('crema-alive')
    expect(row!.status).toBe('running')
    expect(row!.retry_count).toBe(0)
    expect(eventCalls(events, 'postdeploy_claim_cremation')).toHaveLength(0)
  })

  it('(neg) lease VIVA em motor_active_executions protege a linha (nem candidata, nem describe)', async () => {
    await seedBatch('crema-lease')
    await seedBurnedClaim('crema-lease')
    await seedLiveLease('crema-lease')
    const { verifier, sessionStatus } = buildVerifier({ maxRetries: 3 })

    expect(await verifier.cremateBurnedClaims()).toBe(0)
    expect(sessionStatus).not.toHaveBeenCalled()
    const row = await getVerification('crema-lease')
    expect(row!.status).toBe('running')
    expect(row!.retry_count).toBe(0)
  })

  it('(neg) lease de intenção VIGENTE (claim recente, dono presumido vivo) nunca é crema-da', async () => {
    await seedBatch('crema-intent')
    await seedBurnedClaim('crema-intent', { intent: 'alive' })
    const { verifier, sessionStatus } = buildVerifier({ maxRetries: 3 })

    expect(await verifier.cremateBurnedClaims()).toBe(0)
    expect(sessionStatus).not.toHaveBeenCalled()
    const row = await getVerification('crema-intent')
    expect(row!.status).toBe('running')
    expect(row!.retry_count).toBe(0)
  })

  it('(fallback) describe com erro NÃO-404 (503 transiente) nunca crema — incerteza preserva o claim', async () => {
    await seedBatch('crema-transient')
    await seedBurnedClaim('crema-transient')
    const { verifier, events } = buildVerifier({
      maxRetries: 3,
      describeImpl: async () => {
        throw new Error('Console HTTP 503: Gateway connection closed')
      },
    })

    expect(await verifier.cremateBurnedClaims()).toBe(0)
    const row = await getVerification('crema-transient')
    expect(row!.status).toBe('running')
    expect(row!.retry_count).toBe(0)
    expect(eventCalls(events, 'postdeploy_claim_cremation')).toHaveLength(0)
  })

  it('(fallback) consoleApi ausente → comportamento de hoje: resgate pela lease SEM incremento de cremação', async () => {
    await seedBatch('crema-noconsole')
    await seedBurnedClaim('crema-noconsole')
    const { verifier } = buildVerifier({ maxRetries: 3, rescue: 'off' })

    // A cremação determinística é no-op sem Console injetado.
    expect(await verifier.cremateBurnedClaims()).toBe(0)

    // A retomada existente segue alcançando a órfã pela lease vencida
    // (subtarefa 2): re-pende SEM tocar retry_count (comportamento atual).
    await verifier.resumePendingRetries()
    const row = await getVerification('crema-noconsole')
    expect(row!.status).toBe('pending')
    expect(row!.retry_count).toBe(0)
  })

  it('(evento) cremação usa a key da subtarefa 2 p/ describe e registra batch_id + execution_id + motivo', async () => {
    await seedBatch('crema-evento')
    // Forma "morreu na tentativa de criação": só session_key_expected gravada.
    await seedBurnedClaim('crema-evento', {
      sessionKey: null,
      expectedKey: 'analysis-monitor-prevista-xyz',
      claimExecutionId: 'postdeploy-crema-evento-123',
    })
    const { verifier, events, sessionStatus } = buildVerifier({ maxRetries: 3 })

    expect(await verifier.cremateBurnedClaims()).toBe(1)
    // describe pela key PREVISTA (migration 0142), agentId da tarefa do lote.
    expect(sessionStatus.mock.calls[0]![0]).toMatchObject({
      sessionKey: 'analysis-monitor-prevista-xyz',
      agentId: 'test-agent',
    })
    const crema = eventCalls(events, 'postdeploy_claim_cremation')
    expect(crema).toHaveLength(1)
    expect(crema[0]![0]).toBe('batch:crema-evento')
    expect(crema[0]![3]).toMatchObject({
      batchId: 'crema-evento',
      executionId: 'postdeploy-crema-evento-123',
      motivo: 'console_404_sem_lease_viva',
      retryCount: 1,
      maxRetries: 3,
    })
    const row = await getVerification('crema-evento')
    expect(row!.status).toBe('pending')
    expect(row!.retry_count).toBe(1)
  })

  it('(varredura) bootScan crema e REEXECUTA na mesma passada, sem esperar a janela stale', async () => {
    await seedBatch('crema-boot')
    await seedBurnedClaim('crema-boot', { intent: 'expired' })
    const { verifier, executeTask, events } = buildVerifier({ maxRetries: 3, workerResponse: VERDICT_CONSISTENTE })

    // updated_at AGORA (dentro dos ~20min de stale): sem a cremação, nenhum
    // predicate da varredura alcançaria esta linha nesta passada.
    await verifier.bootScan()

    expect(executeTask).toHaveBeenCalledTimes(1) // reexecução REAL, não casca
    expect(eventCalls(events, 'postdeploy_claim_cremation')).toHaveLength(1)
    const row = await getVerification('crema-boot')
    expect(row!.status).toBe('consistent')
    expect(row!.retry_count).toBe(1) // o retry consumido pela cremação permanece
  })

  it('(varredura) resumePendingRetries crema e re-dirige pelo predicate clássico (uma única mensagem)', async () => {
    await seedBatch('crema-resume')
    await seedBurnedClaim('crema-resume')
    const { verifier, executeTask, events } = buildVerifier({ maxRetries: 3 })

    await verifier.resumePendingRetries()

    expect(executeTask).not.toHaveBeenCalled() // resume apenas PUBLICA; quem executa é o consumidor
    expect(eventCalls(events, 'postdeploy_claim_cremation')).toHaveLength(1)
    const row = await getVerification('crema-resume')
    expect(row!.status).toBe('pending')
    expect(row!.retry_count).toBe(1)

    const [outboxRows] = await pool.query<Array<{ message_id: string; type: string; payload_json: unknown }>>(
      `SELECT message_id, type, payload_json FROM motor_outbox WHERE execution_id LIKE ?`,
      ['%crema-resume%'],
    )
    const retryMessages = outboxRows.filter(r => String(r.type) === 'DEPLOY_BATCH_SUCCEEDED')
    expect(retryMessages).toHaveLength(1)
    const payload = typeof retryMessages[0]!.payload_json === 'string'
      ? JSON.parse(retryMessages[0]!.payload_json as string)
      : retryMessages[0]!.payload_json
    expect((payload as { payload?: Record<string, unknown> }).payload ?? payload).toMatchObject({
      batchId: 'crema-resume',
      retry: true,
    })
  })
})
