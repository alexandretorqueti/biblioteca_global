// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import { POSTDEPLOY_VERIFIER_TEST_DDL } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import { buildPostdeployRetryExecutionId } from '../src/monitor/PostDeployVerifier.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { OperationLogger } from '../src/commands/index.js'
import type { AnalystConsole } from '../src/analysis/ConsoleAnalystRunner.js'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  applyScratchSchema,
  type MotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * Frente 3 da tarefa posdeploy-claim-lease-resiliencia-1 (subtarefa 4): FIM DO
 * CICLO ESTÉRIL — regressão contra MySQL REAL. Evidência do incidente-mãe:
 * linhas de verificação pós-deploy presas em reemissão infinita quando cada run
 * terminava INCONCLUSIVO com raw vazio (parede física sem evidência). Regra: a
 * segunda ocorrência CONSECUTIVA encerra o ciclo com bloqueio explícito
 * `verification_run_empty` + aviso no chat da tarefa; nenhum retry é agendado.
 *
 * Cobertura:
 * (a) primeira ocorrência ⇒ alerta imediato `postdeploy_inconclusive_no_raw`,
 *     retry reagendado e status 'pending' (comportamento preservado);
 * (b) segunda ocorrência consecutiva ⇒ status terminal 'failed', evento
 *     `postdeploy_verification_run_empty_blocked` e NOTIFICAÇÃO com blockReason
 *     'verification_run_empty'; NENHUM retry agendado para esse batch;
 * (c) streak quebra: entre os dois runs vazios, um run com veredito parseável
 *     zera a contagem — o próximo vazio volta a ser "primeira" ocorrência;
 * (d) alertar/bloquear é fail-open: falha do notifier não derruba o fluxo nem
 *     impede a persistência terminal.
 */

interface VerificationRow {
  id: number
  batch_id: string
  status: string
  verdict_json: string | null
  retry_count: number
}

function successMessage(batchId: string, retryCount = 0): QueueMessage {
  const isRetry = retryCount > 0
  return {
    messageId: `msg-${batchId}${isRetry ? `-retry-${retryCount}` : ''}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: 'task-001',
    executionId: isRetry ? buildPostdeployRetryExecutionId(`exec-${batchId}`, retryCount) : `exec-${batchId}`,
    timestamp: new Date().toISOString(),
    payload: { batchId, ...(isRetry ? { retry: true } : {}) },
    attempt: 1,
  } as unknown as QueueMessage
}

describe('PostDeployVerifier — fim do ciclo estéril verification_run_empty (subtarefa 4, MySQL real)', () => {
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
    // Seed mínimo (mesmo harness postdeploy-claim-cremation-mysql).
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

  beforeEach(async () => {
    // Isolamento: cada teste começa com a tabela de verificações limpa.
    await pool.query('DELETE FROM motor_postdeploy_verifications')
  })

  async function seedBatch(batchId: string): Promise<void> {
    seedGeneration += 1
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status, batch_id, generation)
       VALUES (1, '/tmp/repo', 'abc1234', 'main', 'succeeded', ?, ?)`,
      [batchId, seedGeneration],
    )
    await pool.query(
      `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, finished_at)
       VALUES (?, '/tmp/repo', 'main', 'abc1234', 'succeeded', DATE_SUB(NOW(), INTERVAL 2 HOUR))`,
      [batchId],
    )
  }

  interface BuildOpts {
    /** Resposta do worker nesta execução. */
    response?: string
    success?: boolean
    error?: string | null
    maxRetries?: number
    notifierImpl?: MonitorHumanNotifier['notify']
  }

  function buildVerifier(opts: BuildOpts = {}) {
    const executeTask = vi.fn(async (): Promise<WorkerResult> => ({
      success: opts.success ?? false,
      attempts: 1,
      model: 'test-model',
      error: opts.error ?? 'Console API não disponível',
      response: opts.response ?? '',
    }))
    const worker = { executeTask } as unknown as Pick<WorkerLauncher, 'executeTask'> & { executeTask: ReturnType<typeof vi.fn> }
    const prompts = {
      resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }),
    } as unknown as PostDeployPromptResolver
    const records: Array<{ key: string; evento: string; payload: Record<string, unknown> }> = []
    const events = { record: vi.fn(async (key: string, evento: string, _ator: string, payload: Record<string, unknown>) => { records.push({ key, evento, payload }) }) } as unknown as TaskEventSink
    const notifications: Array<{ taskId: string; blockReason: string; summary?: string }> = []
    const notifier = { notify: vi.fn(opts.notifierImpl ?? (async (input) => { notifications.push(input) })) } as unknown as MonitorHumanNotifier
    // Sem consoleApi injetada de propósito? NÃO — o caminho estéril clássico é
    // sessão que morre antes do run; para exercitar o parse INCONCLUSIVO/raw vazio
    // basta o worker devolver resposta vazia. Injeta-se um objeto mínimo para o
    // construtor não cair no fallback "Console API não disponível" imediato.
    const consoleApi = { getSessionStatus: vi.fn() } as unknown as AnalystConsole
    const logger = { append: vi.fn(async () => {}) } as unknown as OperationLogger
    const verifier = new PostDeployVerifier(
      pool, worker, prompts, events, notifier, logger,
      undefined, opts.maxRetries ?? 1, undefined, consoleApi,
    )
    return { verifier, executeTask, records, notifications }
  }

  async function getVerification(batchId: string): Promise<VerificationRow | null> {
    const [rows] = await pool.query<VerificationRow[]>(
      'SELECT id, batch_id, status, verdict_json, retry_count FROM motor_postdeploy_verifications WHERE batch_id = ?',
      [batchId],
    )
    return rows[0] ?? null
  }

  it('(a) primeira ocorrência estéril mantém alerta imediato + retry (comportamento preservado)', async () => {
    await seedBatch('batch-run-empty-1a')
    const m = buildVerifier({ maxRetries: 2 })

    await m.verifier.handle(successMessage('batch-run-empty-1a'))

    // Alerta durável de parede física na primeira ocorrência.
    expect(m.notifications.some(n => n.blockReason === 'postdeploy_inconclusive_no_raw')).toBe(true)
    // Nenhum bloqueio terminal ainda.
    expect(m.records.some(r => r.evento === 'postdeploy_verification_run_empty_blocked')).toBe(false)
    expect(m.notifications.some(n => n.blockReason === 'verification_run_empty')).toBe(false)
    // Retry reagendado e linha segue em 'pending'.
    const row = await getVerification('batch-run-empty-1a')
    expect(row).not.toBeNull()
    expect(row!.status).toBe('pending')
    expect(row!.retry_count).toBe(1)
  })

  it('(b) segunda ocorrência consecutiva encerra o ciclo com verification_run_empty', async () => {
    await seedBatch('batch-run-empty-2x')
    const first = buildVerifier({ maxRetries: 3 })
    await first.verifier.handle(successMessage('batch-run-empty-2x'))

    const between = await getVerification('batch-run-empty-2x')
    expect(between!.status).toBe('pending')

    // Mensagens de retry do batch ANTES da segunda execução (baseline para a
    // asserção de "nenhum NOVO retry após o bloqueio" abaixo).
    async function countRetryMessages(): Promise<number> {
      const [rows] = await pool.query<Array<{ n: number }>>(
        `SELECT COUNT(*) AS n FROM motor_outbox WHERE CAST(payload_json AS CHAR) LIKE ? AND CAST(payload_json AS CHAR) LIKE '%"retry": true%'`,
        [`%${'batch-run-empty-2x'}%`],
      )
      return Number(rows[0]?.n ?? 0)
    }
    expect(await countRetryMessages()).toBe(1) // retry legítimo agendado pelo primeiro run

    // Segunda execução estéril do MESMO batch (streak consecutiva) — chega via
    // mensagem de RETRY agendada pelo primeiro run (claim casa só em pending).
    const second = buildVerifier({ maxRetries: 3 })
    await second.verifier.handle(successMessage('batch-run-empty-2x', 1))

    // Status terminal 'failed' — não volta para pending nem re-pende.
    const row = await getVerification('batch-run-empty-2x')
    expect(row!.status).toBe('failed')

    // Evento de bloqueio explícito + notificação no chat da tarefa.
    const blockedEvent = second.records.find(r => r.evento === 'postdeploy_verification_run_empty_blocked')
    expect(blockedEvent).toBeDefined()
    expect(blockedEvent!.payload.blockReason).toBe('verification_run_empty')
    const blockNotify = second.notifications.find(n => n.blockReason === 'verification_run_empty')
    expect(blockNotify).toBeDefined()
    expect(blockNotify!.taskId).toBe('task-001')

    // Nenhum NOVO retry agendado para este batch após o bloqueio.
    expect(await countRetryMessages()).toBe(1)

    // Terceira execução NÃO reabre o ciclo: a linha já está terminal e o claim
    // de retry não existe mais — handle devolve sem novo alerta de parede.
    const third = buildVerifier({ maxRetries: 3 })
    await third.verifier.handle(successMessage('batch-run-empty-2x'))
    const rowAfterThird = await getVerification('batch-run-empty-2x')
    expect(rowAfterThird!.status).toBe('failed')
  })

  it('(c) streak quebra com veredito parseável entre os dois runs vazios', async () => {
    await seedBatch('batch-run-empty-break')

    // Run 1: vazio (primeira ocorrência; retry agendado, pending).
    const first = buildVerifier({ maxRetries: 3 })
    await first.verifier.handle(successMessage('batch-run-empty-break'))

    // Run intermediário (retry): resposta fora do contrato mas COM raw
    // preenchido ⇒ INCONCLUSIVO parseável — zera a streak ao persistir.
    const middle = buildVerifier({ success: true, response: 'Inspecionei, mas não encontrei VEREDITO no texto.', error: null, maxRetries: 3 })
    await middle.verifier.handle(successMessage('batch-run-empty-break', 1))

    // Run 3 (retry): vazio de novo — conta como PRIMEIRA ocorrência (streak
    // quebrada): alerta imediato preservado e NENHUM bloqueio terminal.
    const third = buildVerifier({ maxRetries: 3 })
    await third.verifier.handle(successMessage('batch-run-empty-break', 2))

    expect(third.notifications.some(n => n.blockReason === 'postdeploy_inconclusive_no_raw')).toBe(true)
    expect(third.records.some(r => r.evento === 'postdeploy_verification_run_empty_blocked')).toBe(false)
    expect(third.notifications.some(n => n.blockReason === 'verification_run_empty')).toBe(false)
    const row = await getVerification('batch-run-empty-break')
    expect(row!.status).not.toBe('failed')
  })

  it('(d) falha do notifier é fail-open (bloqueio persiste mesmo sem chat)', async () => {
    await seedBatch('batch-run-empty-failopen')

    // Primeira ocorrência com notifier funcionando (para chegar ao estado base).
    const first = buildVerifier({ maxRetries: 3 })
    await first.verifier.handle(successMessage('batch-run-empty-failopen'))

    // Segunda ocorrência com notifier QUEBRADO.
    const second = buildVerifier({
      maxRetries: 3,
      notifierImpl: vi.fn(async () => { throw new Error('chat indisponível') }),
    })

    await expect(second.verifier.handle(successMessage('batch-run-empty-failopen', 1))).resolves.toBeUndefined()

    // O bloqueio terminal foi persistido apesar da falha de notificação.
    const row = await getVerification('batch-run-empty-failopen')
    expect(row!.status).toBe('failed')
  })
})
