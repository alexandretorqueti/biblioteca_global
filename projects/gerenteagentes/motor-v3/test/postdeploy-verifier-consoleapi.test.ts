// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { OperationLogger } from '../src/commands/index.js'

/**
 * Regressão do incidente confirmado em 2026-12-13: o contexto de execução do
 * PostDeployVerifier carregava `consoleApi: null` (literal desde a 1ª
 * implementação, task-p2-971/7c37abef). A primitiva `session_create` exige
 * `context.consoleApi` e devolvia "Console API não disponível" — a cadeia
 * (maxAttempts:1) esgotava em ~0s com resposta vazia, gerando veredito
 * INCONCLUSIVO com raw:"" e retry silencioso (109 failed + 54 pending sem
 * veredito em ~2 meses).
 *
 * Cobertura:
 * (a) o contexto executado em runVerification recebe a Console API injetada
 *     (nunca null);
 * (b) INCONCLUSIVO com raw vazio (parede física, não veredito do modelo)
 *     dispara alerta durável imediato + evento de auditoria com
 *     error/attempts/model, sem depender do retry silencioso;
 * (c) falha da notificação é fail-open;
 * (d) CONSISTENTE e INCONCLUSIVO com raw preenchido mantêm o comportamento
 *     anterior (sem alerta de parede);
 * (e) construtores antigos (6 argumentos positionais) continuam compilando.
 */

interface MockVerificationRow {
  id: number
  batch_id: string
  status: string
  verdict_json: string | null
  retry_count: number
}

function createMockPool(
  state: { verifications: MockVerificationRow[]; nextId: number },
  taskRowOverride?: Record<string, unknown>,
) {
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const sqlLower = sql.toLowerCase().trim()

      if (sqlLower.includes('insert ignore into motor_postdeploy_verifications')) {
        const batchId = (params as string[])[0]
        if (!state.verifications.some(v => v.batch_id === batchId)) {
          state.verifications.push({
            id: state.nextId++,
            batch_id: batchId,
            status: 'pending',
            verdict_json: null,
            retry_count: 0,
          })
        }
        return [{ affectedRows: state.verifications.some(v => v.batch_id === batchId) ? 1 : 0 }]
      }

      // Promoção pending→running (promotePendingToRunning — 1ª rodada e retry):
      // CAS que só casa em status='pending'. Params: [executionId, batchId] ou
      // [batchId] — o batchId é sempre o último.
      if (
        sqlLower.includes('update motor_postdeploy_verifications')
        && sqlLower.includes("set status = 'running'")
      ) {
        const p = (params ?? []) as string[]
        const batchId = p[p.length - 1]
        const existing = state.verifications.find(v => v.batch_id === batchId)
        if (!existing || existing.status !== 'pending') return [{ affectedRows: 0 }]
        existing.status = 'running'
        return [{ affectedRows: 1 }]
      }

      if (
        sqlLower.includes('insert into motor_postdeploy_verifications') &&
        sqlLower.includes('on duplicate key update')
      ) {
        const [batchId, status, verdictJson, retryCount] = params as [string, string, string | null, number]
        const existing = state.verifications.find(v => v.batch_id === batchId)
        if (existing) {
          existing.status = status
          existing.verdict_json = verdictJson
          existing.retry_count = retryCount
        } else {
          state.verifications.push({ id: state.nextId++, batch_id: batchId, status, verdict_json: verdictJson, retry_count: retryCount })
        }
        return [{}]
      }

      if (sqlLower.includes('select') && sqlLower.includes('motor_postdeploy_verifications') && sqlLower.includes('where batch_id')) {
        const batchId = (params as string[])[0]
        const row = state.verifications.find(v => v.batch_id === batchId)
        return [row ? [row] : []]
      }

      if (sqlLower.includes('motor_configuracoes') && sqlLower.includes('motor.postdeploy_verification.active')) {
        return [[{ valor: true }]]
      }

      if (sqlLower.includes('deploy_requests') && sqlLower.includes('tarefas')) {
        return [[{
          database_task_id: 1,
          task_id: 'task-001',
          titulo: 'Test task',
          descricao: 'Test description',
          projeto_id: 1,
          project_slug: 'test-project',
          repo_path: '/tmp/repo',
          agent_id: 'programador-senior',
          criterios_aceite: null,
          ...taskRowOverride,
        }]]
      }

      if (sqlLower.includes('motor_subtask_commits')) {
        return [[{ commit_sha: 'abc1234', commit_message: 'fix', files_changed: 1, insertions: 5, deletions: 2 }]]
      }

      if (sqlLower.includes('subtarefas') && sqlLower.includes('where tarefa_id')) {
        return [[{ id: 1, titulo: 'Subtask 1', completion_kind: 'code_change', status: 'done' }]]
      }

      if (sqlLower.includes('test_runs')) {
        return [[{ id: 1, phase: 'build', status: 'passed', passed_count: 10, failed_count: 0, duration_ms: 5000 }]]
      }

      if (sqlLower.includes('deploy_batches') && sqlLower.includes('where batch_id')) {
        return [[{ last_error: null, started_at: new Date(), finished_at: new Date() }]]
      }

      if (sqlLower.includes('project_model_selection')) {
        return [[{ model: 'test-model' }]]
      }

      if (sqlLower.includes('insert into motor_active_executions')) return [{}]
      if (sqlLower.includes('delete from motor_active_executions')) return [{}]

      return [[]]
    }),
    getConnection: vi.fn(),
  } as any
  return pool
}

function createWorker(result: Partial<WorkerResult>) {
  return {
    executeTask: vi.fn(async (): Promise<WorkerResult> => ({
      success: true,
      attempts: 1,
      ...result,
    })),
  } as unknown as Pick<WorkerLauncher, 'executeTask'> & { executeTask: ReturnType<typeof vi.fn> }
}

function createMocks(taskRowOverride?: Record<string, unknown>) {
  const state = { verifications: [] as MockVerificationRow[], nextId: 1 }
  const pool = createMockPool(state, taskRowOverride)
  const records: Array<{ key: string; evento: string; payload: Record<string, unknown> }> = []
  const events: TaskEventSink = {
    record: vi.fn(async (key: string, evento: string, _actor: string, payload: Record<string, unknown>) => {
      records.push({ key, evento, payload })
    }),
  } as unknown as TaskEventSink
  const notifications: Array<{ taskId: string; blockReason: string; summary: string }> = []
  const notifier: MonitorHumanNotifier = {
    notify: vi.fn(async (input: { taskId: string; blockReason: string; summary: string }) => {
      notifications.push(input)
    }),
  } as unknown as MonitorHumanNotifier
  const prompts: PostDeployPromptResolver = {
    resolve: vi.fn(async () => ({ text: 'prompt de teste', promptId: 1, versionId: 1, executionRowId: 1 })),
  } as any
  const logger: OperationLogger = { append: vi.fn(async () => {}) } as unknown as OperationLogger
  return { state, pool, events, notifier, prompts, logger, records, notifications }
}

function successMessage(batchId: string): QueueMessage {
  return {
    messageId: `msg-${batchId}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: 'task-001',
    executionId: `exec-${batchId}`,
    timestamp: new Date().toISOString(),
    payload: { batchId },
    attempt: 1,
  }
}

describe('PostDeployVerifier — injeção da Console API e alerta de parede física', () => {
  it('o contexto executado em runVerification recebe a consoleApi injetada (nunca null)', async () => {
    const m = createMocks()
    const worker = createWorker({ response: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.' })
    const consoleApi = {
      createSession: vi.fn(async () => ({ sessionId: 'session-1' })),
      sendMessage: vi.fn(async () => {}),
      getSessionStatus: vi.fn(async () => ({ isComplete: true })),
    }

    const verifier = new PostDeployVerifier(
      m.pool, worker, m.prompts, m.events, m.notifier, m.logger,
      undefined, undefined, undefined,
      consoleApi,
    )
    await verifier.handle(successMessage('batch-console-injected'))

    expect(worker.executeTask).toHaveBeenCalledTimes(1)
    const execution = (worker.executeTask as ReturnType<typeof vi.fn>).mock.calls[0][0] as Record<string, unknown>
    expect(execution.consoleApi).toBe(consoleApi)
    expect(execution.consoleApi).not.toBeNull()
    expect(execution.agentId).toBe('programador-senior') // agente do projeto, não id inexistente
    expect(m.state.verifications[0]!.status).toBe('consistent')
  })

  it('sem agente no projeto cai no fallback biblioteca-global (nunca agente inexistente)', async () => {
    const m = createMocks({ agent_id: '' })
    const worker = createWorker({ response: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.' })
    const verifier = new PostDeployVerifier(
      m.pool, worker, m.prompts, m.events, m.notifier, m.logger,
      undefined, undefined, undefined,
      { createSession: vi.fn() },
    )
    await verifier.handle(successMessage('batch-fallback-agent'))
    const execution = (worker.executeTask as ReturnType<typeof vi.fn>).mock.calls[0][0] as Record<string, unknown>
    expect(execution.agentId).toBe('biblioteca-global')
  })

  it('INCONCLUSIVO com raw vazio dispara notificação durável + auditoria com error/attempts/model', async () => {
    const m = createMocks()
    // Reproduz a parede física do incidente: worker esgota a cadeia sem resposta.
    const worker = createWorker({
      success: false,
      response: '',
      error: 'Console API não disponível',
      attempts: 1,
      model: undefined,
    })

    const verifier = new PostDeployVerifier(
      m.pool, worker, m.prompts, m.events, m.notifier, m.logger,
      undefined, undefined, undefined,
      { createSession: vi.fn() },
    )
    await verifier.handle(successMessage('batch-empty-raw'))

    // Alerta durável imediato com blockReason próprio — não depende do retry.
    const wallAlert = m.notifications.find(n => n.blockReason === 'postdeploy_inconclusive_no_raw')
    expect(wallAlert).toBeDefined()
    expect(wallAlert!.taskId).toBe('task-001')
    expect(wallAlert!.summary).toContain('Console API não disponível')
    expect(wallAlert!.summary).toContain('attempts=1')

    // Evento de auditoria com a evidência técnica.
    const audit = m.records.find(r => r.evento === 'postdeploy_inconclusive_empty_raw')
    expect(audit).toBeDefined()
    expect(audit!.payload).toMatchObject({
      error: 'Console API não disponível',
      attempts: 1,
      model: null,
    })

    // Primeira ocorrência estéril: retry continua existindo (pending) e o
    // alerta já foi emitido. O bloqueio terminal verification_run_empty só entra
    // em cena na segunda ocorrência consecutiva do mesmo batch (frente 3 da
    // tarefa posdeploy-claim-lease-resiliencia-1 — spec dedicada:
    // postdeploy-verification-run-empty-mysql.test.ts).
    expect(m.state.verifications[0]!.status).toBe('pending')
    expect(m.state.verifications[0]!.retry_count).toBe(1)
  })

  it('falha da notificação do alerta é fail-open (não bloqueia o pipeline)', async () => {
    const m = createMocks()
    ;(m.notifier.notify as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('chat indisponível'))
    const worker = createWorker({ success: false, response: '', error: 'timeout de run', attempts: 1 })

    const verifier = new PostDeployVerifier(
      m.pool, worker, m.prompts, m.events, m.notifier, m.logger,
      undefined, undefined, undefined,
      { createSession: vi.fn() },
    )

    await expect(verifier.handle(successMessage('batch-notify-fails'))).resolves.toBeUndefined()
    // Auditoria registrada mesmo com notificação falha. Primeira ocorrência: o
    // retry segue agendado e a linha permanece 'pending' — nada de bloqueio
    // terminal neste caminho (fail-open preservado).
    expect(m.records.some(r => r.evento === 'postdeploy_inconclusive_empty_raw')).toBe(true)
    expect(m.state.verifications[0]!.status).toBe('pending')
  })

  it('INCONCLUSIVO com raw preenchido NÃO dispara o alerta de parede (comportamento antigo)', async () => {
    const m = createMocks()
    const worker = createWorker({ response: 'O monitor respondeu algo fora do contrato, sem VEREDITO.' })

    const verifier = new PostDeployVerifier(
      m.pool, worker, m.prompts, m.events, m.notifier, m.logger,
      undefined, undefined, undefined,
      { createSession: vi.fn() },
    )
    await verifier.handle(successMessage('batch-inconclusive-with-raw'))

    expect(m.notifications.some(n => n.blockReason === 'postdeploy_inconclusive_no_raw')).toBe(false)
    expect(m.records.some(r => r.evento === 'postdeploy_inconclusive_empty_raw')).toBe(false)
    // Fluxo original preservado: reagendamento com retry_count incrementado.
    expect(m.state.verifications[0]!.retry_count).toBe(1)
  })

  it('construtor legado (6 argumentos, sem consoleApi) continua compilando e verificando', async () => {
    const m = createMocks()
    const worker = createWorker({ response: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.' })

    const verifier = new PostDeployVerifier(
      m.pool, worker, m.prompts, m.events, m.notifier, m.logger,
    )
    await verifier.handle(successMessage('batch-legacy-ctor'))

    const execution = (worker.executeTask as ReturnType<typeof vi.fn>).mock.calls[0][0] as Record<string, unknown>
    expect(execution.consoleApi).toBeUndefined()
    expect(m.state.verifications[0]!.status).toBe('consistent')
  })
})
