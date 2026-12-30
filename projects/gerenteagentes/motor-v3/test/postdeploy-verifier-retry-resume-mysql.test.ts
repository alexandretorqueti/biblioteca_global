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
import { PostDeployVerifier, POSTDEPLOY_VERIFIER_TEST_DDL } from '../src/monitor/PostDeployVerifier.js'
import { insertOutboxMessage } from '../src/queue/outboxInsert.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'

/**
 * Tarefa "Parede ::DONE:: da verificação pós-deploy" (subtarefa 2184,
 * 2026-12-15) — regressão do PostDeployVerifier contra MySQL REAL:
 *
 * (a) Veredito parseável (VEREDITO: INCONGRUENTE + finding) SEM ::DONE::
 *     chega com success:false (exaustão por marcador) → veredito é
 *     PERSISTIDO E APLICADO (status incongruent, verdict_json.raw preenchido,
 *     tarefa corretiva criada), aviso de protocolo postdeploy_verdict_
 *     without_done_marker registrado e alerta postdeploy_inconclusive_no_raw
 *     NÃO disparado. Payload real do incidente (batch 1929, linha 457).
 *
 * (b) Mensagem DEPLOY_BATCH_SUCCEEDED retry:true sobre linha pending com
 *     retry_count>0 → claim CAS pending→running (migration 0138) sucede e a
 *     verificação RE-executa; mensagem duplicada concorrente vê 'running' e
 *     salta (affectedRows=0), sem execução paralela. Exaustão: 2º
 *     INCONCLUSIVO (retry_count==maxRetries) notifica humano e NÃO reagenda
 *     (o retry_count preservado no persist garante o esgotamento).
 *
 * (c) Retomada level-triggered (resumePendingRetries + bootScan): linhas
 *     pending com retry_count>0 de batches succeeded dentro da janela de
 *     varredura (fonte única MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS, default 336h —
 *     subtarefa 1 posdeploy-resgate-sem-janela-48h) reemitem retry;
 *     'running' ÓRFÃ vencida (updated_at além de timeoutMs+margem) é
 *     re-pendenciada e re-executada; 'running' viva NÃO é tocada. Linhas
 *     HISTÓRICAS pending retry_count=0 (~54 linhas do incidente) ficam
 *     intocadas; retry fora da janela de varredura também.
 *
 * (d) Raw realmente vazio → alerta postdeploy_inconclusive_no_raw continua
 *     disparando (comportamento do incidente 2026-12-13 preservado).
 *
 * SUÍTE DE AMBIENTE: MySQL real via database scratch isolada; falha alto sem
 * MySQL (mesmo padrão de postdeploy-done-protocol-migration-0137-mysql.test.ts).
 */

/** Resposta real do incidente (batch 1929, 15/12): monitor inspecionou produção
 *  por ~14min e emitiu VEREDITO parseável, mas a sessão terminou sem ::DONE::
 *  e o WorkerLauncher devolveu success=false com response preservada (8778
 *  chars) após o fix da subtarefa 2. */
const INCIDENT_RESPONSE = `Inspecionei a produção: bundle servido em 375×667, cofre intacto, backups recentes, DB acessível.

VEREDITO: INCONGRUENTE

## Findings

### Tarefa: task-001
- Descrição: Botão "Regenerar" do drawer da peça 7 fica invisível no viewport 375×667.
- Evidência: inspeção empírica do bundle em produção (browser 375×667); o botão existe no DOM mas está fora do viewport por overflow.
- Severidade: medium`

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

describe('PostDeployVerifier — veredito sem ::DONE:: + retry com retomada real (subtarefa 2184)', () => {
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
    // Seed mínimo para loadBatchTasks (BATCH_TASKS_SQL): deploy_requests →
    // tarefas → projetos_captados → projeto_motor_config (+ agentes LEFT JOIN).
    await pool.query(
      `INSERT INTO agentes (id, nome, openclaw_agent_id) VALUES (1, 'Marketing Global', 'marketing-global')`,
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
    // Cadeia MONITOR do projeto (registerMonitorExecution/monitorModels) e
    // limite de capacidade ausente (motor_provider_limits vazio ⇒ capacidade
    // irrestrita, caminho canônico de provider sem limite configurado).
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

  async function seedPendingRetryRow(batchId: string, retryCount: number, status = 'pending', updatedAtMinutesAgo?: number): Promise<void> {
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, verdict_json, retry_count, created_at, updated_at)
       VALUES (?, ?, NULL, ?, NOW(), COALESCE(DATE_SUB(NOW(), INTERVAL ? MINUTE), NOW()))`,
      [batchId, status, retryCount, updatedAtMinutesAgo ?? null],
    )
  }

  /**
   * Linha PROMOVIDA MANUALMENTE de volta a 'pending' (subtarefa 4,
   * cadastro-banco-projeto-canonical-1): veredito antigo preservado como
   * evidência, retry_count e idade do updated_at configuráveis — as três
   * formas da operação real de 2026-12-22 (552/494/488/485). O backdating é
   * um UPDATE explícito (a coluna tem ON UPDATE CURRENT_TIMESTAMP; atribuir
   * updated_at no próprio INSERT seria sobrescrito pelo UPDATE seguinte).
   */
  async function seedManualPromotionRow(batchId: string, opts: {
    retryCount: number
    keepVerdict: boolean
    ageMinutes: number
  }): Promise<void> {
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, verdict_json, retry_count, created_at, updated_at)
       VALUES (?, 'pending', ?, ?, NOW(), NOW())`,
      [
        batchId,
        opts.keepVerdict
          ? JSON.stringify({ status: 'INCONGRUENTE', parseable: true, findings: [], raw: 'veredito antigo — promoção manual (subtarefa 4)' })
          : null,
        opts.retryCount,
      ],
    )
    if (opts.ageMinutes > 0) {
      await pool.query(
        `UPDATE motor_postdeploy_verifications SET updated_at = DATE_SUB(NOW(), INTERVAL ? MINUTE) WHERE batch_id = ?`,
        [opts.ageMinutes, batchId],
      )
    }
  }

  async function getScanOutboxRows(batchId: string) {
    const [rows] = await pool.query<Array<{ message_id: string; task_id: string; execution_id: string; payload_json: unknown }>>(
      'SELECT message_id, task_id, execution_id, payload_json FROM motor_outbox WHERE execution_id LIKE ?',
      [`%${batchId}%`],
    )
    return rows
  }

  function asPayload(value: unknown): Record<string, unknown> {
    if (typeof value === 'string') return JSON.parse(value) as Record<string, unknown>
    return (value ?? {}) as Record<string, unknown>
  }

  function buildVerifier(opts: {
    workerResponse: string
    workerSuccess?: boolean
    workerError?: string
    events?: { record: ReturnType<import('vitest').Fn> }
    notifier?: { notify: ReturnType<import('vitest').Fn> }
  }): PostDeployVerifier {
    const worker = {
      executeTask: async () => ({
        success: opts.workerSuccess ?? true,
        response: opts.workerResponse,
        attempts: 1,
        model: 'test-model',
        error: opts.workerError ?? null,
      } satisfies WorkerResult),
    } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as unknown as PostDeployPromptResolver
    const events = (opts.events?.record
      ? { record: opts.events.record }
      : { record: async () => undefined }) as unknown as TaskEventSink
    const notifier = (opts.notifier?.notify
      ? { notify: opts.notifier.notify }
      : { notify: async () => undefined }) as unknown as MonitorHumanNotifier
    return new PostDeployVerifier(pool, worker, prompts, events, notifier)
  }

  async function getVerification(batchId: string) {
    const [rows] = await pool.query<Array<{ id: number; status: string; verdict_json: string | null; retry_count: number }>>(
      'SELECT id, status, verdict_json, retry_count FROM motor_postdeploy_verifications WHERE batch_id = ?',
      [batchId],
    )
    return rows[0] ?? null
  }

  async function getOutboxMessages(executionIdLike: string) {
    const [rows] = await pool.query<Array<{ message_id: string; type: string; execution_id: string; payload_json: unknown }>>(
      'SELECT message_id, type, execution_id, payload_json FROM motor_outbox WHERE execution_id LIKE ?',
      [`%${executionIdLike}%`],
    )
    return rows
  }

  async function eventCalls(events: { record: ReturnType<import('vitest').Fn> }, evento: string) {
    return (events.record as ReturnType<import('vitest').Fn>).mock.calls
      .filter((call: unknown[]) => call[1] === evento)
  }

  it('(a) veredito INCONGRUENTE parseável sem ::DONE:: (success:false) é registrado e aplicado', async () => {
    await seedBatch('batch-2184-a')
    const events = { record: vi.fn(async () => undefined) }
    const notifier = { notify: vi.fn(async () => undefined) }
    const verifier = buildVerifier({
      workerResponse: INCIDENT_RESPONSE,
      workerSuccess: false, // exaustão por marcador ausente — resposta preservada (subtarefa 2)
      workerError: 'protocolo: ::DONE:: ausente após rebrief na mesma sessão',
      events,
      notifier,
    })

    await verifier.handle(createMessage('batch-2184-a'))

    const row = await getVerification('batch-2184-a')
    expect(row).not.toBeNull()
    // Veredito parseável → status terminal 'incongruent' MESMO com success:false.
    expect(row!.status).toBe('incongruent')
    const verdict = JSON.parse(row!.verdict_json!)
    expect(verdict.status).toBe('INCONGRUENTE')
    expect(verdict.parseable).toBe(true)
    expect(verdict.raw).toContain('VEREDITO: INCONGRUENTE')
    expect(verdict.findings).toHaveLength(1)
    expect(verdict.findings[0].taskId).toBe('task-001')

    // Aviso de protocolo auditado.
    const protocolEvents = await eventCalls(events, 'postdeploy_verdict_without_done_marker')
    expect(protocolEvents).toHaveLength(1)

    // Alerta de raw vazio NÃO dispara (raw tem 8k chars no incidente real).
    const notifyBlocks = (notifier.notify as ReturnType<import('vitest').Fn>).mock.calls
      .map((call: unknown[]) => (call[0] as { blockReason?: string })?.blockReason)
    expect(notifyBlocks).not.toContain('postdeploy_inconclusive_no_raw')

    // Veredito APLICADO: tarefa corretiva criada (applyVerdict INCONGRUENTE).
    // Subtarefa 2 (classe 1320): o external_id passou à forma compacta
    // `postdeploy-{hash8(batch)}-{taskId}-{sev}-{ms}` (≤64 chars/bytes —
    // tarefas.external_id varchar(64)); o batch literal 'batch-2184-a' não
    // aparece mais no id, então a seleção usa o titulo canônico.
    const [corrRows] = await pool.query<Array<{ external_id: string; titulo: string }>>(
      `SELECT external_id, titulo FROM tarefas WHERE titulo LIKE 'Correção pós-deploy%' AND tipo = 'desenvolvimento'`,
    )
    expect(corrRows).toHaveLength(1)
    expect(corrRows[0]!.titulo).toContain('Correção pós-deploy')
    expect(corrRows[0]!.external_id).toMatch(/^postdeploy-[0-9a-f]{8}-1-/)
    expect(Buffer.byteLength(corrRows[0]!.external_id, 'utf8')).toBeLessThanOrEqual(64)
  })

  it('(b1) mensagem retry:true sobre linha pending retry_count=1 re-executa via claim atômico', async () => {
    await seedBatch('batch-2184-b1')
    await seedPendingRetryRow('batch-2184-b1', 1)
    const verifier = buildVerifier({ workerResponse: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.' })

    await verifier.handle(createMessage('batch-2184-b1', { payload: { batchId: 'batch-2184-b1', retry: true } }))

    const row = await getVerification('batch-2184-b1')
    // Re-executou: status terminal consistente (não ficou mais pending).
    expect(row!.status).toBe('consistent')
  })

  it('(b2) duplicata concorrente do retry não executa em paralelo (claim CAS pending→running)', async () => {
    await seedBatch('batch-2184-b2')
    await seedPendingRetryRow('batch-2184-b2', 1)
    // Worker bloqueia em barreira: enquanto a primeira execução está viva, a
    // linha permanece 'running' (claim da migration 0138). A segunda mensagem
    // vê status≠pending, o UPDATE condicional não casa (affectedRows=0) e a
    // duplicata salta — sem depender de resolução de relógio/segundo.
    let release: (() => void) | undefined
    const barrier = new Promise<void>(resolve => { release = resolve })
    let executeCalls = 0
    const worker = {
      executeTask: async () => {
        executeCalls += 1
        await barrier
        return { success: true, response: 'VEREDITO: CONSISTENTE', attempts: 1, model: 'test-model' } as WorkerResult
      },
    } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as unknown as PostDeployPromptResolver
    const verifier = new PostDeployVerifier(pool, worker, prompts, { record: async () => undefined } as unknown as TaskEventSink, { notify: async () => undefined } as unknown as MonitorHumanNotifier)

    const msg = createMessage('batch-2184-b2', { payload: { batchId: 'batch-2184-b2', retry: true } })
    const first = verifier.handle(msg)
    // Pequena pausa garante que a segunda mensagem chegue ao claim enquanto a
    // primeira ainda segura a execução (linha 'running' na barreira).
    await new Promise(resolve => setTimeout(resolve, 30))
    const second = verifier.handle(msg)
    release!()
    await Promise.all([first, second])

    expect(executeCalls).toBe(1)
    const row = await getVerification('batch-2184-b2')
    expect(row!.status).toBe('consistent')
  })

  it('(b3) exaustão: 2º INCONCLUSIVO (retry_count==maxRetries) notifica humano e NÃO reagenda', async () => {
    await seedBatch('batch-2184-b3')
    await seedPendingRetryRow('batch-2184-b3', 1) // retry já consumido (maxRetries=1)
    const events = { record: vi.fn(async () => undefined) }
    const notifier = { notify: vi.fn(async () => undefined) }
    const verifier = buildVerifier({
      workerResponse: 'VEREDITO: INCONCLUSIVO\n\n## Findings\n\nSem.',
      events,
      notifier,
    })

    await verifier.handle(createMessage('batch-2184-b3', { payload: { batchId: 'batch-2184-b3', retry: true } }))

    const row = await getVerification('batch-2184-b3')
    // retry_count preservado no persist (não zerado) ⇒ esgotamento real.
    expect(row!.status).toBe('inconclusive')
    expect(row!.retry_count).toBe(1)
    const notifyBlocks = (notifier.notify as ReturnType<import('vitest').Fn>).mock.calls
      .map((call: unknown[]) => (call[0] as { blockReason?: string })?.blockReason)
    expect(notifyBlocks).toContain('postdeploy_inconclusivo')
    // Nenhuma nova mensagem de retry no outbox para este batch.
    const [outboxRows] = await pool.query<Array<{ id: number }>>(
      `SELECT id FROM motor_outbox WHERE execution_id LIKE '%batch-2184-b3-retry%'`,
    )
    expect(outboxRows).toHaveLength(0)
    expect(await eventCalls(events, 'postdeploy_inconclusivo_notified')).toHaveLength(1)
  })

  it('(c1) resumePendingRetries reemite retry para linha pending retry_count>0 <48h', async () => {
    await seedBatch('batch-2184-c1', 5)
    await seedPendingRetryRow('batch-2184-c1', 1)
    await pool.query(`DELETE FROM motor_outbox WHERE execution_id LIKE '%batch-2184-c1%'`)
    const verifier = buildVerifier({ workerResponse: 'VEREDITO: CONSISTENTE' })

    await verifier.resumePendingRetries()

    const messages = await getOutboxMessages('postdeploy-retry-scan-batch-2184-c1')
    expect(messages).toHaveLength(1)
    expect(messages[0]!.type).toBe('DEPLOY_BATCH_SUCCEEDED')
    expect(JSON.parse(String((messages[0]!.payload_json as { retry?: boolean }).retry ?? 'false'))).toBe(true)
  })

  it('(c2) resumePendingRetries NÃO toca linha histórica pending retry_count=0 nem retry fora da janela', async () => {
    await seedBatch('batch-2184-c2-hist')
    await seedPendingRetryRow('batch-2184-c2-hist', 0) // ~54 linhas históricas do incidente
    // Fora da janela de varredura (fonte única, default 336h — subtarefa 1
    // posdeploy-resgate-sem-janela-48h): antes do fix bastavam 72h.
    await seedBatch('batch-2184-c2-old', 340)
    await seedPendingRetryRow('batch-2184-c2-old', 2)
    await pool.query(`DELETE FROM motor_outbox WHERE execution_id LIKE '%batch-2184-c2%'`)
    const verifier = buildVerifier({ workerResponse: 'VEREDITO: CONSISTENTE' })

    await verifier.resumePendingRetries()

    // Nenhuma mensagem de retomada para os batches c2: histórico retry_count=0
    // intocado e retry fora da janela de 48h intocado. A proteção contra
    // reexecução dupla entre scans é o claim CAS pending→running no
    // consumidor — a re-emissão em si é idempotente por ser apenas um hint.
    const [rows] = await pool.query<Array<{ execution_id: string }>>(
      `SELECT execution_id FROM motor_outbox WHERE execution_id LIKE '%batch-2184-c2%'`,
    )
    expect(rows).toHaveLength(0)
    // Linhas permanecem pending (intocadas).
    expect((await getVerification('batch-2184-c2-hist'))!.status).toBe('pending')
    expect((await getVerification('batch-2184-c2-old'))!.status).toBe('pending')
  })

  it('(c3) boot scan processa linha pending retry_count>0 (re-emite claim de retry e re-executa)', async () => {
    await seedBatch('batch-2184-c3', 1)
    await seedPendingRetryRow('batch-2184-c3', 1)
    const verifier = buildVerifier({ workerResponse: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.' })

    await verifier.bootScan()

    const row = await getVerification('batch-2184-c3')
    expect(row!.status).toBe('consistent')
  })

  it('(c4) boot scan recupera linha running ÓRFÃ vencida (processo morto no meio da execução)', async () => {
    await seedBatch('batch-2184-c4', 1)
    // 'running' com updated_at 60min atrás ≫ timeoutMs (15min) + margem (5min)
    await seedPendingRetryRow('batch-2184-c4', 1, 'running', 60)
    const verifier = buildVerifier({ workerResponse: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.' })

    await verifier.bootScan()

    const row = await getVerification('batch-2184-c4')
    expect(row!.status).toBe('consistent')
  })

  it('(c5) boot scan/retomada NÃO quebram execução viva: running com updated_at novo fica intocada', async () => {
    await seedBatch('batch-2184-c5', 1)
    // 'running' recém-claimada (updated_at=NOW) — dentro de timeoutMs+margem.
    await seedPendingRetryRow('batch-2184-c5', 1, 'running')
    let executeCalls = 0
    const worker = {
      executeTask: async () => {
        executeCalls += 1
        return { success: true, response: 'VEREDITO: CONSISTENTE', attempts: 1, model: 'test-model' } as WorkerResult
      },
    } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as unknown as PostDeployPromptResolver
    const verifier = new PostDeployVerifier(pool, worker, prompts, { record: async () => undefined } as unknown as TaskEventSink, { notify: async () => undefined } as unknown as MonitorHumanNotifier)

    await verifier.bootScan()
    await verifier.resumePendingRetries()

    expect(executeCalls).toBe(0)
    const row = await getVerification('batch-2184-c5')
    expect(row!.status).toBe('running')
    const [outboxRows] = await pool.query<Array<{ id: number }>>(
      `SELECT id FROM motor_outbox WHERE execution_id LIKE '%batch-2184-c5%'`,
    )
    expect(outboxRows).toHaveLength(0)
  })

  it('(d) raw realmente vazio → alerta postdeploy_inconclusive_no_raw dispara (preservado)', async () => {
    await seedBatch('batch-2184-d')
    const events = { record: vi.fn(async () => undefined) }
    const notifier = { notify: vi.fn(async () => undefined) }
    const verifier = buildVerifier({
      workerResponse: '',
      workerSuccess: false,
      workerError: 'session_create falhou — Console API indisponível',
      events,
      notifier,
    })

    await verifier.handle(createMessage('batch-2184-d'))

    const notifyBlocks = (notifier.notify as ReturnType<import('vitest').Fn>).mock.calls
      .map((call: unknown[]) => (call[0] as { blockReason?: string })?.blockReason)
    expect(notifyBlocks).toContain('postdeploy_inconclusive_no_raw')
    // Sem veredito parseável não há aviso de protocolo.
    expect(await eventCalls(events, 'postdeploy_verdict_without_done_marker')).toHaveLength(0)
    // Fluxo INCONCLUSIVO existente: retry_count 0 < maxRetries 1 → reagenda pending.
    const row = await getVerification('batch-2184-d')
    expect(row!.status).toBe('pending')
    expect(row!.retry_count).toBe(1)
  })

  // ── (e) Subtarefa 4 (cadastro-banco-projeto-canonical-1): predicados
  // compatíveis com linhas PROMOVIDAS MANUALMENTE + fim do loop DLQ
  // 'invalid-message' (scans publicavam taskId vazio; o QueueConsumer rejeitava
  // antes do handler — motor_dlq_archive com deadLetterReason 'invalid-message'
  // é a digital da investigação 2026-12-22). ──

  it('(e1) promoção manual com veredito preservado e retry_count=0 é reemitida pela retomada com taskId válido', async () => {
    // Forma natural da operação manual: status='pending', retry_count=0,
    // verdict_json velho mantido como evidência. Não casava com NENHUM
    // predicate (clássico exige retry>0; órfão exige verdict NULL).
    await seedBatch('batch2313e1', 6)
    await seedManualPromotionRow('batch2313e1', { retryCount: 0, keepVerdict: true, ageMinutes: 60 })
    const verifier = buildVerifier({ workerResponse: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.' })

    await verifier.resumePendingRetries()

    const rows = await getScanOutboxRows('batch2313e1')
    expect(rows).toHaveLength(1)
    // A digital do loop: task_id vazio → 'invalid-message' na DLQ. Agora a
    // mensagem carry a tarefa primária do lote (resolvível pelo consumidor).
    expect(rows[0]!.task_id).toBe('task-001')
    const payload = asPayload(rows[0]!.payload_json)
    expect(payload.batchId).toBe('batch2313e1')
    expect(payload.retry).toBe(true)
    // Veredito antigo preservado ⇒ verificação NOVA, não resgate de sessão.
    expect(payload.orphan_resume).toBeUndefined()
    // Varredura é hint: não claima a linha nem apaga a evidência.
    const row = await getVerification('batch2313e1')
    expect(row!.status).toBe('pending')
    expect(row!.retry_count).toBe(0)
    expect(row!.verdict_json).toContain('INCONGRUENTE')
  })

  it('(e2) bootScan reexecuta linha promovida manualmente e substitui o veredito antigo', async () => {
    await seedBatch('batch2313e2', 3)
    await seedManualPromotionRow('batch2313e2', { retryCount: 0, keepVerdict: true, ageMinutes: 60 })
    const verifier = buildVerifier({ workerResponse: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.' })

    await verifier.bootScan()

    const row = await getVerification('batch2313e2')
    expect(row!.status).toBe('consistent')
    const verdict = JSON.parse(row!.verdict_json!) as { status: string }
    expect(verdict.status).toBe('CONSISTENTE')
  })

  it('(e3) promoção recém-feita (updated_at novo) NÃO é tocada — janela stale protege o caminho de mensagem', async () => {
    await seedBatch('batch2313e3', 3)
    await seedManualPromotionRow('batch2313e3', { retryCount: 0, keepVerdict: true, ageMinutes: 0 })
    const verifier = buildVerifier({ workerResponse: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.' })

    await verifier.resumePendingRetries()
    await verifier.bootScan()

    const rows = await getScanOutboxRows('batch2313e3')
    expect(rows).toHaveLength(0)
    const row = await getVerification('batch2313e3')
    expect(row!.status).toBe('pending')
  })

  it('(e4) retry_count divergente (promovida com retry_count=1 e veredito) casa na branche clássica, sem orphan_resume', async () => {
    // O HACK de 2026-12-22 (promotion + retry_count=1) já era alcançável pela
    // branche `retry_count > 0 AND pending`; travado aqui para garantir que a
    // nova branche não o sequestra nem liga resgate de sessão indevido.
    await seedBatch('batch2313e4', 6)
    await seedManualPromotionRow('batch2313e4', { retryCount: 1, keepVerdict: true, ageMinutes: 60 })
    const verifier = buildVerifier({ workerResponse: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.' })

    await verifier.resumePendingRetries()

    const rows = await getScanOutboxRows('batch2313e4')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.execution_id).toBe(`postdeploy-retry-scan-batch2313e4-1`)
    expect(rows[0]!.task_id).toBe('task-001')
    expect(asPayload(rows[0]!.payload_json).orphan_resume).toBeUndefined()
  })

  it('(e5) redelivery não duplica verificação: duas mensagens sobre a mesma linha promovida → CAS deixa uma só executar', async () => {
    await seedBatch('batch2313e5', 3)
    await seedManualPromotionRow('batch2313e5', { retryCount: 0, keepVerdict: true, ageMinutes: 60 })
    let release: (() => void) | undefined
    const barrier = new Promise<void>(resolve => { release = resolve })
    let executeCalls = 0
    const worker = {
      executeTask: async () => {
        executeCalls += 1
        await barrier
        return { success: true, response: 'VEREDITO: CONSISTENTE', attempts: 1, model: 'test-model' } as WorkerResult
      },
    } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as unknown as PostDeployPromptResolver
    const verifier = new PostDeployVerifier(pool, worker, prompts, { record: async () => undefined } as unknown as TaskEventSink, { notify: async () => undefined } as unknown as MonitorHumanNotifier)

    // Duas mensagens DISTINTAS (redelivery da DLQ + reemissão do scan) sobre o
    // mesmo batch: a primeira vira 'running' via CAS; a segunda vê status≠pending
    // e salta — veredito não é processado duas vezes.
    const payload = { batchId: 'batch2313e5', retry: true }
    const first = verifier.handle(createMessage('batch2313e5', { taskId: 'task-001', payload }))
    await new Promise(resolve => setTimeout(resolve, 30))
    const second = verifier.handle(createMessage('batch2313e5', { taskId: 'task-001', payload }))
    release!()
    await Promise.all([first, second])

    expect(executeCalls).toBe(1)
    const row = await getVerification('batch2313e5')
    expect(row!.status).toBe('consistent')
  })

  it('(e6) lease viva em motor_active_executions protege linha promovida (scans não a tocam)', async () => {
    await seedBatch('batch2313e6', 3)
    await seedManualPromotionRow('batch2313e6', { retryCount: 0, keepVerdict: true, ageMinutes: 60 })
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, phase, expires_at)
       VALUES (?, 1, 'postdeploy_monitor', DATE_ADD(NOW(), INTERVAL 10 MINUTE))`,
      [`postdeploy-batch2313e6-${Date.now()}`],
    )
    const verifier = buildVerifier({ workerResponse: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.' })

    await verifier.resumePendingRetries()
    await verifier.bootScan()

    expect(await getScanOutboxRows('batch2313e6')).toHaveLength(0)
    const row = await getVerification('batch2313e6')
    expect(row!.status).toBe('pending')
  })

  it('(e7) batch fora da janela de varredura (default 336h): scans NÃO alcançam a linha promovida (caminho manual documentado)', async () => {
    // 485/488/494 da investigação (batches de 15-16/12, 146-163h) hoje CASEM na
    // janela ampliada — é o propósito do fix (zumbis 703/621/610/590). A
    // proteção anti-histórico permanece para batches além da janela
    // configurável (aqui 340h); a re-injeção via motor_outbox (payload canônico
    // com retry:true e task_id não-vazio) segue o caminho do consumidor, que
    // NÃO consulta a janela. Documentado em docs/POSTDEPLOY-VERIFIER.md.
    await seedBatch('batch2313e7', 340)
    await seedManualPromotionRow('batch2313e7', { retryCount: 0, keepVerdict: true, ageMinutes: 60 })
    const verifier = buildVerifier({ workerResponse: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.' })

    await verifier.resumePendingRetries()
    await verifier.bootScan()

    expect(await getScanOutboxRows('batch2313e7')).toHaveLength(0)
    const row = await getVerification('batch2313e7')
    expect(row!.status).toBe('pending')
  })
})

// ───────────────────────────────────────────────────────────────────────────
// Task-p2-1397/2489 (clarificação 29/12, inverte "Reinício = NOVA sessão"):
// a pausa (yield) PRESERVA monitor_session_key e a retomada CONTINUA NA MESMA
// SESSÃO quando a sonda canônica prova que ela é retomável. Sessão morta ou
// indisponível ⇒ sessão nova com auditoria do motivo.
// ───────────────────────────────────────────────────────────────────────────
describe('PostDeployVerifier — retomada pós-yield NA MESMA sessão (task-p2-1397/2489)', () => {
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
    await pool.query(`INSERT INTO agentes (id, nome, openclaw_agent_id) VALUES (1, 'Monitor', 'test-agent')`)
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
    await pool.query('DELETE FROM motor_postdeploy_verifications')
    await pool.query('DELETE FROM motor_active_executions')
    await pool.query('DELETE FROM motor_outbox')
    
    await pool.query('DELETE FROM deploy_requests')
    await pool.query('DELETE FROM deploy_batches')
  })

  let gen = 0
  async function seedBatchAndPendingVerification(batchId: string, sessionKey: string, retryCount = 0): Promise<void> {
    gen += 1
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status, batch_id, generation)
       VALUES (1, '/tmp/repo', 'abc1234', 'main', 'succeeded', ?, ?)`,
      [batchId, gen],
    )
    await pool.query(
      `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, finished_at)
       VALUES (?, '/tmp/repo', 'main', 'abc1234', 'succeeded', DATE_SUB(NOW(), INTERVAL 2 HOUR))`,
      [batchId],
    )
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications
         (batch_id, status, verdict_json, retry_count, heartbeat_at, monitor_session_key, created_at, updated_at)
       VALUES (?, 'pending', NULL, ?, NOW(), ?, DATE_SUB(NOW(), INTERVAL 1 HOUR), NOW())`,
      [batchId, retryCount, sessionKey],
    )
  }

  type ProbeMode = 'alive' | 'done' | 'dead' | 'unknown'
  function buildVerifierWithProbe(mode: ProbeMode, response = 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.') {
    const seenContexts: Array<{ sessionId?: string; sessionKey?: string; resumeExistingSession?: boolean; sessionKind?: string }> = []
    const attachSession = vi.fn(async (session: { sessionId: string; sessionKey: string; agentId: string }) => {
      // WorkerConsoleAdapter: registra o pseudônimo → sessão para sendMessage.
      void session
    })
    const worker = {
      executeTask: async (context: Record<string, unknown>) => {
        seenContexts.push({
          sessionId: context.sessionId as string | undefined,
          sessionKey: context.sessionKey as string | undefined,
          resumeExistingSession: context.resumeExistingSession as boolean | undefined,
          sessionKind: context.sessionKind as string | undefined,
        })
        return { success: true, response, attempts: 1, model: 'test-model', error: null } satisfies WorkerResult
      },
    } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as unknown as PostDeployPromptResolver
    const events = { record: vi.fn(async () => undefined) } as unknown as TaskEventSink & { record: ReturnType<typeof vi.fn> }
    const notifier = { notify: async () => undefined } as unknown as MonitorHumanNotifier
    const getSessionStatus = vi.fn(async () => {
      if (mode === 'alive') return { laneBusy: true }
      if (mode === 'done') return { isComplete: true, lastResponse: response }
      if (mode === 'dead') throw Object.assign(new Error('Console HTTP 404: sessão não encontrada'), { status: 404 })
      return { isComplete: false }
    })
    const rescueConsole = { getSessionStatus, abortSession: vi.fn(async () => ({ aborted: true })) }
    const consoleApi = { attachSession }
    const verifier = new PostDeployVerifier(
      pool,
      worker,
      prompts,
      events,
      notifier,
      undefined, undefined, undefined, undefined,
      consoleApi as never,
      'test.postdeploy.queue',
      1,
      undefined, undefined, undefined,
      rescueConsole as never,
    )
    return { verifier, events, seenContexts, attachSession }
  }

  it('(r1) sessão preservada termina sem run (done, sem veredito coletável) ⇒ retomada NA MESMA sessão', async () => {
    const batchId = 'batch-2489-r1'
    const preservedKey = 'analysis-monitor-retomada-r1'
    await seedBatchAndPendingVerification(batchId, preservedKey)
    // Sonda 'done': isComplete=true + lastResponse parseável ⇒ o resgate órfão
    // coleta o veredito. Para provar o caminho de RETOMADA (continuar na mesma
    // sessão) usamos resposta NÃO-veredito (não-parseável ⇒ continuação).
    const { verifier, events, seenContexts, attachSession } = buildVerifierWithProbe('done', 'ainda trabalhando, resposta sem veredito')

    await verifier.handle(createMessage(batchId, { payload: { batchId, retry: true } }))

    // Retomada na mesma sessão: contexto do worker recebeu a key preservada e a flag.
    expect(seenContexts).toHaveLength(1)
    expect(seenContexts[0]?.sessionKey).toBe(preservedKey)
    expect(seenContexts[0]?.resumeExistingSession).toBe(true)
    expect(seenContexts[0]?.sessionKind).toBe('monitor')
    // Adapter notificado (attachSession) — o pseudônimo da sessão é conhecido.
    expect(attachSession).toHaveBeenCalledTimes(1)
    expect(attachSession.mock.calls[0]?.[0]).toMatchObject({ sessionKey: preservedKey })
    // Auditoria do evento de retomada na mesma sessão.
    expect(events.record.mock.calls.some(c => String(c[1]) === 'postdeploy_resumed_same_session')).toBe(true)
  })

  it('(r2) sessão preservada com run ativo (alive) ⇒ NUNCA abre outra: re-enfileira e não consome retry_count', async () => {
    const batchId = 'batch-2489-r2'
    await seedBatchAndPendingVerification(batchId, 'analysis-monitor-ativa-r2', 2)
    const { verifier, seenContexts, events } = buildVerifierWithProbe('alive')

    await verifier.handle(createMessage(batchId, { payload: { batchId, retry: true } }))

    // Nenhuma execução de worker (nada enviado para sessão com run ativo — 1137).
    expect(seenContexts).toHaveLength(0)
    const [rows] = await pool.query<Array<{ status: string; retry_count: number; verdict_json: unknown }>>(
      'SELECT status, retry_count, verdict_json FROM motor_postdeploy_verifications WHERE batch_id = ?',
      [batchId],
    )
    expect(rows[0]?.status).toBe('pending')
    expect(rows[0]?.retry_count).toBe(2) // pausa não consome retry_count
    expect(rows[0]?.verdict_json).toBeNull()
    // Sessão viva ⇒ a guarda R3 do gate de sessões recusa o claim (dupla reserva
    // fechada) e registra a evidência; NUNCA abre segunda sessão nem injeta.
    const blocked = events.record.mock.calls.find(c => String(c[1]) === 'postdeploy_lane_full_live_session')
    expect(blocked).toBeTruthy()
    expect(blocked?.[3]).toMatchObject({ sessionKey: 'analysis-monitor-ativa-r2', probeReason: 'run_em_andamento_ou_lane_ocupada' })
  })

  it('(r3) sessão morta (dead/404) ⇒ fallback para sessão NOVA com auditoria do motivo', async () => {
    const batchId = 'batch-2489-r3'
    await seedBatchAndPendingVerification(batchId, 'analysis-monitor-morta-r3')
    const { verifier, events, seenContexts } = buildVerifierWithProbe('dead')

    await verifier.handle(createMessage(batchId, { payload: { batchId, retry: true } }))

    // Fallback: sessão nova ⇒ contexto do worker NÃO leva a key preservada.
    expect(seenContexts).toHaveLength(1)
    expect(seenContexts[0]?.resumeExistingSession).toBeUndefined()
    expect(seenContexts[0]?.sessionKey).toBeUndefined()
    const newSessionEvent = events.record.mock.calls.find(c => String(c[1]) === 'postdeploy_resume_new_session')
    expect(newSessionEvent).toBeTruthy()
    expect(newSessionEvent?.[3]).toMatchObject({ probeStatus: 'dead', newSessionCreated: true })
  })

  it('(r4) sessão indisponível (unknown) ⇒ fallback para sessão NOVA com auditoria do motivo', async () => {
    const batchId = 'batch-2489-r4'
    await seedBatchAndPendingVerification(batchId, 'analysis-monitor-indisp-r4')
    const { verifier, events, seenContexts } = buildVerifierWithProbe('unknown')

    await verifier.handle(createMessage(batchId, { payload: { batchId, retry: true } }))

    expect(seenContexts).toHaveLength(1)
    expect(seenContexts[0]?.resumeExistingSession).toBeUndefined()
    expect(seenContexts[0]?.sessionKey).toBeUndefined()
    const newSessionEvent = events.record.mock.calls.find(c => String(c[1]) === 'postdeploy_resume_new_session')
    expect(newSessionEvent).toBeTruthy()
    expect(newSessionEvent?.[3]).toMatchObject({ probeStatus: 'unknown', newSessionCreated: true })
  })
})
