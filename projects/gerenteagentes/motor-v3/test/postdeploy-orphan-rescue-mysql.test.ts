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
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { AnalystConsole } from '../src/analysis/ConsoleAnalystRunner.js'

/**
 * Subtarefa 2277 (tarefa fix-postdeploy-classe-20261217) — RESGATE DE VEREDITO
 * ÓRFÃO, contra MySQL REAL (database scratch isolada; falha alto sem MySQL —
 * mesmo padrão postdeploy-verifier-retry-resume-mysql.test.ts).
 *
 * Reproduz o restart da API de 17/12 17:18:59 UTC: a primeira execução do
 * monitor foi claimada (INSERT IGNORE → linha pending/retry_count=0/sem
 * veredito), o processo morreu no meio, a sessão do Console SOBREVIVEU e
 * concluiu o veredito. Antes da correção, bootScan/resumePendingRetries só
 * casa retry_count>0 e a linha ficava pending para sempre (verificação 512).
 *
 * Cenários (critérios de aceite):
 *  (a) órfão pending retry_count=0 com sessão completed+parseável → resgate
 *      aplica applyVerdict SEM nova missão ao monitor (executeTask 0 chamadas,
 *      nenhum retry publicado no outbox, evento postdeploy_orphan_rescued);
 *  (b) resgate também pelo caminho do consumidor (mensagem retry:true +
 *      orphan_resume:true via handle — claim CAS funciona em retry_count=0);
 *  (c) órfão SEM sessão completed/parseável → re-dirigido exatamente uma vez
 *      (execução normal persiste veredito ⇒ predicate órfão nunca mais casa);
 *  (d) duas instâncias varrendo simultaneamente: o CAS pending→running só deixa
 *      UMA executar;
 *  (e) linhas terminalizadas ('consistent'/'failed') nunca são tocadas;
 *  (f) janela de varredura do bootScan/resume preservada (fonte configurável,
 *      default 336h — subtarefa 1 posdeploy-resgate-sem-janela-48h);
 *  (g) lease VIVA em motor_active_executions protege a linha (não é órfã);
 *  (h) retry histórico retry_count>0 mantém o comportamento anterior (sem
 *      flag orphan_resume, sem tentativa de resgate);
 *  (i) hook onSessionCreated da primitiva persiste a key na coluna
 *      monitor_session_key (migration 0141).
 */

const ORPHAN_VERDICT_INCONGRUENTE = `Inspecionei a produção após o deploy: front servido, API saudável, cofre íntegro.

VEREDITO: INCONGRUENTE

## Findings

### Tarefa: task-001 (detalhe da auditoria)
- Descrição: Botão "Regenerar" do drawer fica invisível no viewport 375×667.
- Evidência: inspeção empírica do bundle em produção (browser 375×667); o botão existe no DOM mas está fora do viewport por overflow.
- Severidade: medium

::DONE::`

const VERDICT_CONSISTENTE = `VEREDITO: CONSISTENTE

## Findings

Nenhum finding.

::DONE::`

function createMessage(batchId: string, payloadExtra?: Record<string, unknown>): QueueMessage {
  return {
    messageId: `msg-${batchId}-${Math.random().toString(36).slice(2, 8)}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: '',
    executionId: `exec-${batchId}-${Date.now()}`,
    timestamp: new Date().toISOString(),
    payload: { batchId, ...(payloadExtra ?? {}) },
    attempt: 1,
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('PostDeployVerifier — resgate de veredito órfão (subtarefa 2277, MySQL real)', () => {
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
    // Seed mínimo para loadBatchTasks (BATCH_TASKS_SQL) — espelha o harness da
    // suíte retry-resume (deploy_requests → tarefas → projetos_captados →
    // projeto_motor_config + agentes + cadeia MONITOR).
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

  /** Linha órfã da primeira rodada: pending, retry_count=0, sem veredito, updated_at vencido. */
  async function seedOrphanRow(
    batchId: string,
    overrides?: { status?: string; retryCount?: number; verdictJson?: string | null; updatedAtMinutesAgo?: number; sessionKey?: string | null },
  ): Promise<void> {
    const status = overrides?.status ?? 'pending'
    const retryCount = overrides?.retryCount ?? 0
    const verdictJson = overrides?.verdictJson ?? null
    const updatedAtMinutesAgo = overrides?.updatedAtMinutesAgo ?? 120
    const sessionKey = overrides?.sessionKey === undefined ? `analysis-monitor-test-${batchId}` : overrides.sessionKey
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, verdict_json, retry_count, monitor_session_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, DATE_SUB(NOW(), INTERVAL ? MINUTE), DATE_SUB(NOW(), INTERVAL ? MINUTE))`,
      [batchId, status, verdictJson, retryCount, sessionKey, updatedAtMinutesAgo + 30, updatedAtMinutesAgo],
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
    const [rows] = await pool.query<Array<{ id: number; status: string; verdict_json: string | null; retry_count: number; monitor_session_key: string | null }>>(
      'SELECT id, status, verdict_json, retry_count, monitor_session_key FROM motor_postdeploy_verifications WHERE batch_id = ?',
      [batchId],
    )
    return rows[0] ?? null
  }

  async function outboxScanRows(batchId: string) {
    const [rows] = await pool.query<Array<{ message_id: string; type: string; execution_id: string; payload_json: unknown }>>(
      'SELECT message_id, type, execution_id, payload_json FROM motor_outbox WHERE execution_id LIKE ?',
      [`%${batchId}%`],
    )
    return rows
  }

  function buildVerifier(opts: {
    workerResponse?: string
    workerSuccess?: boolean
    /** Quando true, o mock worker invoca o hook onSessionCreated (simula a primitiva session_create). */
    workerInvokesHook?: boolean
    rescue?: { getSessionStatus: AnalystConsole['getSessionStatus'] } | null
    events?: { record: ReturnType<typeof vi.fn> }
    notifier?: { notify: ReturnType<typeof vi.fn> }
  }): { verifier: PostDeployVerifier; executeTask: ReturnType<typeof vi.fn>; sessionStatus: ReturnType<typeof vi.fn> } {
    const executeTask = vi.fn(async (context: any): Promise<WorkerResult> => {
      if (opts.workerInvokesHook) {
        context.onSessionCreated?.({ sessionId: 'sess-hook-1', sessionKey: 'analysis-monitor-hooked-key', model: 'test-model' })
        await sleep(50) // deixa o UPDATE fire-and-forget do hook completar no scratch
      }
      return {
        success: opts.workerSuccess ?? true,
        response: opts.workerResponse ?? VERDICT_CONSISTENTE,
        attempts: 1,
        model: 'test-model',
        error: null,
      }
    })
    const worker = { executeTask } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as unknown as PostDeployPromptResolver
    const events = (opts.events?.record
      ? { record: opts.events.record }
      : { record: async () => undefined }) as unknown as TaskEventSink
    const notifier = (opts.notifier?.notify
      ? { notify: opts.notifier.notify }
      : { notify: async () => undefined }) as unknown as MonitorHumanNotifier
    const sessionStatus = vi.fn(opts.rescue?.getSessionStatus ?? (async () => ({ isComplete: false })))
    const rescueConsoleApi = (opts.rescue === null ? null : { getSessionStatus: sessionStatus }) as unknown as AnalystConsole | undefined
    // Assinatura: pool, worker, prompts, events, notifier, logger, timeoutMs,
    // maxRetries, maxCorrections, consoleApi, queueName, maxConcurrent,
    // laneRetryDelayMs, transport, timeoutCeiling, rescueConsoleApi.
    const verifier = new PostDeployVerifier(
      pool, worker, prompts, events, notifier,
      undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined,
      rescueConsoleApi ?? undefined,
    )
    return { verifier, executeTask, sessionStatus }
  }

  async function eventCalls(events: { record: ReturnType<typeof vi.fn> }, evento: string) {
    return events.record.mock.calls.filter((call: unknown[]) => call[1] === evento)
  }

  it('(a) bootScan: órfão pending retry_count=0 com sessão completed+parseável é RESGATADO sem nova missão', async () => {
    await seedBatch('orphan-boot-a')
    await seedOrphanRow('orphan-boot-a')
    const events = { record: vi.fn(async () => undefined) }
    const { verifier, executeTask, sessionStatus } = buildVerifier({
      events,
      rescue: { getSessionStatus: async () => ({ isComplete: true, lastResponse: ORPHAN_VERDICT_INCONGRUENTE }) },
    })

    await verifier.bootScan()

    // Nenhum dispatch ao monitor — o veredito sobrevivente foi aplicado direto.
    expect(executeTask).not.toHaveBeenCalled()
    expect(sessionStatus).toHaveBeenCalledTimes(1)
    // Consulta pela key persistida (mesma fonte da criação — coluna 0141).
    expect(sessionStatus.mock.calls[0]![0]).toMatchObject({ sessionKey: 'analysis-monitor-test-orphan-boot-a', agentId: 'test-agent' })

    const row = await getVerification('orphan-boot-a')
    expect(row!.status).toBe('incongruent')
    const verdict = JSON.parse(row!.verdict_json!)
    expect(verdict.status).toBe('INCONGRUENTE')
    expect(verdict.parseable).toBe(true)
    expect(verdict.findings[0].taskId).toBe('task-001')
    expect(row!.retry_count).toBe(0)

    // Evento de auditoria do resgate.
    const rescuedEvents = await eventCalls(events, 'postdeploy_orphan_rescued')
    expect(rescuedEvents).toHaveLength(1)
    expect((rescuedEvents[0]![3] as Record<string, unknown>).newMissionDispatched).toBe(false)

    // applyVerdict rodou DE FACTO: tarefa corretiva criada para o finding medium.
    const [corrRows] = await pool.query<Array<{ id: number }>>(
      `SELECT id FROM tarefas WHERE titulo LIKE 'Correção pós-deploy%' AND tipo = 'desenvolvimento'`,
    )
    expect(corrRows.length).toBeGreaterThanOrEqual(1)

    // Nenhuma NOVA MISSÃO do monitor (DEPLOY_BATCH_SUCCEEDED/retry) publicada.
    // As únicas linhas de outbox do batch são os eventos legítimos da tarefa
    // corretiva criada pelo applyVerdict (TASK_CREATED + TASK_RESUME_REQUESTED).
    const missionRows = (await outboxScanRows('orphan-boot-a')).filter(
      r => String(r.type) === 'DEPLOY_BATCH_SUCCEEDED',
    )
    expect(missionRows).toHaveLength(0)
    const correctionRows = (await outboxScanRows('orphan-boot-a')).filter(
      r => String(r.type) === 'TASK_CREATED',
    )
    expect(correctionRows).toHaveLength(1)

    // Resgate não registra lease de monitor (nenhuma execução foi dirigida).
    const [leaseRows] = await pool.query<Array<{ total: number }>>(
      `SELECT COUNT(*) AS total FROM motor_active_executions WHERE phase = 'postdeploy_monitor'`,
    )
    expect(Number(leaseRows[0]!.total)).toBe(0)
  })

  it('(b) consumidor: mensagem retry:true + orphan_resume:true resgata via handle (CAS em retry_count=0)', async () => {
    await seedBatch('orphan-handle-b')
    await seedOrphanRow('orphan-handle-b')
    const events = { record: vi.fn(async () => undefined) }
    const { verifier, executeTask } = buildVerifier({
      events,
      rescue: { getSessionStatus: async () => ({ isComplete: true, lastResponse: VERDICT_CONSISTENTE }) },
    })

    await verifier.handle(createMessage('orphan-handle-b', { retry: true, orphan_resume: true }))

    expect(executeTask).not.toHaveBeenCalled()
    const row = await getVerification('orphan-handle-b')
    expect(row!.status).toBe('consistent')
    expect(JSON.parse(row!.verdict_json!).status).toBe('CONSISTENTE')
    expect(await eventCalls(events, 'postdeploy_orphan_rescued')).toHaveLength(1)
  })

  it('(c) órfão sem sessão completed/parseável é re-dirigido exatamente uma vez (sem loop)', async () => {
    await seedBatch('orphan-nosession-c')
    await seedOrphanRow('orphan-nosession-c')
    const events = { record: vi.fn(async () => undefined) }
    const { verifier, executeTask } = buildVerifier({
      workerResponse: VERDICT_CONSISTENTE,
      events,
      // Sessão sobreviveu mas NÃO concluiu com veredito parseável.
      rescue: { getSessionStatus: async () => ({ isComplete: true, lastResponse: 'ainda analisando os arquivos…' }) },
    })

    await verifier.bootScan()

    // Re-dirigiu a execução UMA vez; a execução concluiu e persistiu veredito.
    expect(executeTask).toHaveBeenCalledTimes(1)
    const row = await getVerification('orphan-nosession-c')
    expect(row!.status).toBe('consistent')

    // Verdict_json preenchido ⇒ predicate órfão nunca mais casa: novas
    // varreduras (bootScan/resume) não reemitem missão nem reexecutam.
    await verifier.bootScan()
    await verifier.resumePendingRetries()
    expect(executeTask).toHaveBeenCalledTimes(1)
    expect((await outboxScanRows('orphan-nosession-c')).filter(r => r.execution_id.includes('retry-scan'))).toHaveLength(0)
  })

  it('(d) duas instâncias varrendo ao mesmo tempo: CAS pending→running deixa exatamente UMA processar', async () => {
    await seedBatch('orphan-cas-d')
    await seedOrphanRow('orphan-cas-d')
    const a = buildVerifier({
      workerResponse: VERDICT_CONSISTENTE,
      rescue: { getSessionStatus: async () => ({ isComplete: false }) },
    })
    const b = buildVerifier({
      workerResponse: VERDICT_CONSISTENTE,
      rescue: { getSessionStatus: async () => ({ isComplete: false }) },
    })

    await Promise.all([
      a.verifier.handle(createMessage('orphan-cas-d', { retry: true, orphan_resume: true })),
      b.verifier.handle(createMessage('orphan-cas-d', { retry: true, orphan_resume: true })),
    ])

    // A claim CAS (UPDATE pending→running) é o mutually exclusive: exatamente
    // uma instância executou; a outra viu 'running' e saltou.
    expect(a.executeTask.mock.calls.length + b.executeTask.mock.calls.length).toBe(1)
    const row = await getVerification('orphan-cas-d')
    expect(row!.status).toBe('consistent')
  })

  it('(e) linhas terminalizadas consistent/failed nunca são tocadas pela retomada', async () => {
    await seedBatch('terminal-consistent-e')
    await seedBatch('terminal-failed-e')
    await seedOrphanRow('terminal-consistent-e', { status: 'consistent', verdictJson: '{"status":"CONSISTENTE"}' })
    await seedOrphanRow('terminal-failed-e', { status: 'failed', verdictJson: '{"wall":true}' })
    const events = { record: vi.fn(async () => undefined) }
    const { verifier, executeTask, sessionStatus } = buildVerifier({ events, rescue: { getSessionStatus: async () => ({ isComplete: true, lastResponse: VERDICT_CONSISTENTE }) } })

    await verifier.bootScan()
    await verifier.resumePendingRetries()

    expect(executeTask).not.toHaveBeenCalled()
    expect(sessionStatus).not.toHaveBeenCalled()
    expect((await getVerification('terminal-consistent-e'))!.status).toBe('consistent')
    expect((await getVerification('terminal-failed-e'))!.status).toBe('failed')
    expect(await eventCalls(events, 'postdeploy_orphan_rescued')).toHaveLength(0)
  })

  it('(f) janela de varredura preservada: batch fora da janela (default 336h) não é resgatado nem re-dirigido', async () => {
    // Subtarefa 1 (posdeploy-resgate-sem-janela-48h): a janela saiu do literal
    // 48h para a fonte configurável default 336h — "fora da janela" agora é
    // >336h. A proteção anti-histórico continua existindo, só mais larga.
    await seedBatch('orphan-old-f', 340) // finished há ~14 dias e pouco
    await seedOrphanRow('orphan-old-f')
    const events = { record: vi.fn(async () => undefined) }
    const { verifier, executeTask, sessionStatus } = buildVerifier({ events, rescue: { getSessionStatus: async () => ({ isComplete: true, lastResponse: VERDICT_CONSISTENTE }) } })

    await verifier.bootScan()
    await verifier.resumePendingRetries()

    expect(executeTask).not.toHaveBeenCalled()
    expect(sessionStatus).not.toHaveBeenCalled()
    expect((await getVerification('orphan-old-f'))!.status).toBe('pending')
  })

  it('(g) lease viva em motor_active_executions protege a linha (execução em curso não é órfã)', async () => {
    await seedBatch('orphan-leased-g')
    await seedOrphanRow('orphan-leased-g')
    await seedLiveLease('orphan-leased-g')
    const events = { record: vi.fn(async () => undefined) }
    const { verifier, executeTask, sessionStatus } = buildVerifier({ events, rescue: { getSessionStatus: async () => ({ isComplete: true, lastResponse: VERDICT_CONSISTENTE }) } })

    await verifier.bootScan()
    await verifier.resumePendingRetries()

    expect(executeTask).not.toHaveBeenCalled()
    expect(sessionStatus).not.toHaveBeenCalled()
    const row = await getVerification('orphan-leased-g')
    expect(row!.status).toBe('pending')
    expect(row!.retry_count).toBe(0)

    // Com a lease vencida (expiração), a mesma linha passa a ser alcançada.
    await pool.query(
      `UPDATE motor_active_executions SET expires_at = DATE_SUB(NOW(), INTERVAL 5 MINUTE) WHERE phase = 'postdeploy_monitor' AND execution_id LIKE ?`,
      [`postdeploy-orphan-leased-g-%`],
    )
    await verifier.handle(createMessage('orphan-leased-g', { retry: true, orphan_resume: true }))
    expect((await getVerification('orphan-leased-g'))!.status).toBe('consistent')
    // Resíduo deste teste: a lease vencida/reatada (agora terminal) NÃO pode
    // vazar para (h) — o sweep de boot em `resumePendingRetries` (subtarefa 3)
    // a encontraria como candidata (TTL vencido) e sondaria a sessão, rompendo
    // a hermeticidade da asserção "sem resgate" de (h).
    await pool.query(`DELETE FROM motor_active_executions WHERE phase = 'postdeploy_monitor' AND execution_id LIKE ?`, [`postdeploy-orphan-leased-g-%`])
  })

  it('(h) retry legítimo retry_count>0 mantém o fluxo anterior: mensagem sem orphan_resume, sem tentativa de resgate', async () => {
    await seedBatch('legit-retry-h')
    // verdict_json preenchido (INCONCLUSIVO aplicado) ⇒ NÃO é órfão de primeira rodada.
    await seedOrphanRow('legit-retry-h', { retryCount: 1, verdictJson: '{"status":"INCONCLUSIVO","parseable":true,"raw":"","findings":[]}', updatedAtMinutesAgo: 120 })
    const { verifier, executeTask, sessionStatus } = buildVerifier({
      workerResponse: VERDICT_CONSISTENTE,
      rescue: { getSessionStatus: async () => ({ isComplete: true, lastResponse: ORPHAN_VERDICT_INCONGRUENTE }) },
    })

    await verifier.resumePendingRetries()

    const rows = (await outboxScanRows('legit-retry-h')).filter(r => r.execution_id.includes('retry-scan'))
    expect(rows).toHaveLength(1)
    const raw = rows[0]!.payload_json as unknown
    const payload = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { payload?: Record<string, unknown> }
    const flat = (payload.payload ?? payload) as Record<string, unknown>
    expect(flat.retry).toBe(true)
    expect(flat.orphan_resume).toBeUndefined()

    await verifier.handle(createMessage('legit-retry-h', { retry: true }))
    // Retry legítimo REEXECUTA (fluxo atual) e jamais passa pelo resgate.
    // NÃO se consulta o Console PELA SESSÃO DESTE BATCH (contrato do resgate
    // órfão). O gate de lane R3 (subtarefa 4 — posdeploy-lease-morte-heartbeat-1)
    // pode sondar linhas órfas de OUTROS batches no compartilhamento do arquivo
    // (sem cleanup de pv entre testes) — isso não é tentativa de resgate.
    expect(executeTask).toHaveBeenCalledTimes(1)
    expect(sessionStatus.mock.calls.some(c => String((c[0] as { sessionKey?: string })?.sessionKey ?? '').includes('legit-retry-h'))).toBe(false)
    expect((await getVerification('legit-retry-h'))!.status).toBe('consistent')
  })

  it('(i) hook onSessionCreated persiste a key na coluna monitor_session_key (migration 0141)', async () => {
    await seedBatch('hook-key-i')
    // Sem key e sem sessão resgatável: caminho de re-execução normal — o hook
    // da primitiva (simulado pelo worker) deve gravar a key real da sessão.
    await seedOrphanRow('hook-key-i', { sessionKey: null })
    const { verifier, executeTask, sessionStatus } = buildVerifier({
      workerResponse: VERDICT_CONSISTENTE,
      workerInvokesHook: true,
      rescue: { getSessionStatus: async () => ({ isComplete: false }) },
    })

    await verifier.handle(createMessage('hook-key-i', { retry: true, orphan_resume: true }))

    // Sem key persistida o resgate nem consulta o Console (nunca se chuta a
    // key por reconstrução — vínculo é a mesma fonte da criação). A asserção é
    // sobre a SESSÃO DESTE BATCH: o gate de lane R3 (subtarefa 4) sonda linhas
    // órfas de outros fixtures compartilhados no arquivo — nunca chuta key por
    // batch (só usa keys persistidas), então nenhum alvo 'hook-key-i' pode
    // aparecer nas chamadas.
    expect(sessionStatus.mock.calls.some(c => String((c[0] as { sessionKey?: string })?.sessionKey ?? '').includes('hook-key-i'))).toBe(false)
    expect(executeTask).toHaveBeenCalledTimes(1)
    const row = await getVerification('hook-key-i')
    expect(row!.status).toBe('consistent')
    expect(row!.monitor_session_key).toBe('analysis-monitor-hooked-key')
  })
})
