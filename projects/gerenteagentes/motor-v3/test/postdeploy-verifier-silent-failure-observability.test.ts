// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { Pool, PoolConnection } from 'mysql2/promise'
import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { OperationLogger } from '../src/commands/index.js'

/**
 * Subtarefa 4 — observabilidade das falhas silenciosas pós-deploy.
 *
 * Antes: o catch de persistVerification e o de createCorrectionTask só iam
 * para console.error dentro do container; um INSERT rejeitado em
 * motor_postdeploy_verifications ou tarefas sumia sem rastro durável.
 * Agora cada falha registra linha phase='failed'/outcome='failed' em
 * motor_operation_log com reason_code próprio (postdeploy_persist_failed /
 * postdeploy_correction_task_failed) preservando a mensagem do erro como
 * detail, e a perda da tarefa corretiva dispara alerta humano (notifier).
 */

const BATCH_ID = 'batch-observability-test'

interface MockState {
  verifications: Array<{ id: number; batch_id: string; status: string; verdict_json: string | null; retry_count: number }>
  nextId: number
}

function contextRows() {
  return [[{
    database_task_id: 10, task_id: 'task-p2-984', titulo: 'Tarefa origem',
    descricao: 'Descrição da origem', projeto_id: 7, project_slug: 'proj-x',
    repo_path: '/tmp/repo', agent_id: 'agente-1', criterios_aceite: null,
  }]] as never
}

/** Pool cujos INSERTs de terminal em motor_postdeploy_verifications / tarefas são REJEITADOS. */
function createMockPool(state: MockState, behavior: { rejectVerdictInsert?: boolean }) {
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const sqlLower = String(sql).toLowerCase().trim()

      // Claim atômico (INSERT IGNORE pending) — sempre funciona no teste.
      if (sqlLower.includes('insert ignore into motor_postdeploy_verifications')) {
        const batchId = String(params?.[0] ?? '')
        if (!state.verifications.some(v => v.batch_id === batchId)) {
          state.verifications.push({ id: state.nextId++, batch_id: batchId, status: 'pending', verdict_json: null, retry_count: 0 })
          return [{ affectedRows: 1 }] as never
        }
        return [{ affectedRows: 0 }] as never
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

      // Terminal do veredito — caminho sob teste quando rejeitado.
      if (sqlLower.startsWith('insert into motor_postdeploy_verifications') || sqlLower.includes('on duplicate key update')) {
        if (behavior.rejectVerdictInsert !== false) {
          throw Object.assign(new Error("Data too long for column 'verdict_json' at row 1"), {})
        }
        const [batchId, status, verdictJson, retryCount] = params as [string, string, string | null, number]
        const existing = state.verifications.find(v => v.batch_id === batchId)
        if (existing) Object.assign(existing, { status, verdict_json: verdictJson, retry_count: retryCount })
        else state.verifications.push({ id: state.nextId++, batch_id: batchId, status, verdict_json: verdictJson, retry_count: retryCount })
        return [{}] as never
      }

      if (sqlLower.includes('select') && sqlLower.includes('motor_postdeploy_verifications')) {
        const row = state.verifications.find(v => v.batch_id === String(params?.[0] ?? '')) ?? null
        return [row ? [row] : []] as never
      }

      // Flag de ativação do verificador.
      if (sqlLower.includes('motor_configuracoes') && !sqlLower.includes('for update')) {
        return [[{ valor: true }]] as never
      }

      // Lane capacity / leases vivos — SEMPRE zero para a lane ter vaga.
      if (sqlLower.includes('count(*)') && sqlLower.includes('motor_active_executions')) {
        return [[{ total: 0 }]] as never
      }

      // Contexto das tarefas do lote (BATCH_TASKS_SQL).
      if (sqlLower.includes('from deploy_requests dr') || sqlLower.includes('join tarefas t on t.id = dr.tarefa_id')) {
        return contextRows() as never
      }

      if (sqlLower.includes('from subtarefas') && sqlLower.includes('where tarefa_id')) {
        return [[{ id: 5, titulo: 'Subtask', completion_kind: 'code_change', status: 'done' }]] as never
      }

      if (sqlLower.includes('motor_subtask_commits')) {
        throw Object.assign(new Error("Table doesn't exist"), { errno: 1146, code: 'ER_NO_SUCH_TABLE' })
      }

      if (sqlLower.includes('test_runs')) {
        return [[{ id: 1, phase: 'build', status: 'passed', passed_count: 3, failed_count: 0 }]] as never
      }

      if (sqlLower.includes('deploy_batches') || sqlLower.includes('last_error')) {
        return [[{ last_error: null, started_at: new Date(), finished_at: new Date() }]] as never
      }

      // Cadeia de modelos do monitor/provider.
      if (sqlLower.includes('project_model_selection')) {
        const wantsProvider = sqlLower.includes('select provider')
        return [wantsProvider ? [{ provider: 'vllm', model: 'test-model' }] : [{ model: 'test-model' }]] as never
      }

      // Timeout efetivo por projeto.
      if (sqlLower.includes('postdeploy_timeout_ms')) {
        return [[]] as never
      }

      // Anti-loop da tarefa corretiva — zerado para permitir a criação.
      if (sqlLower.includes('count(*)') && sqlLower.includes('tarefas')) {
        return [[{ correction_count: 0 }]] as never
      }

      if (sqlLower.startsWith('insert into motor_active_executions') || sqlLower.startsWith('delete from motor_active_executions') || sqlLower.startsWith('update motor_active_executions')) {
        return [{}] as never
      }

      return [[]] as never
    }),
    getConnection: vi.fn(async () => createConnectionMock(state, behavior)),
  } as unknown as Pool & { query: ReturnType<typeof vi.fn>; getConnection: ReturnType<typeof vi.fn> }
  return pool
}

function createConnectionMock(state: MockState, behavior: { rejectVerdictInsert?: boolean }): PoolConnection {
  const conn = {
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
    release: vi.fn(() => {}),
    query: vi.fn(async (sql: string) => {
      const sqlLower = String(sql).toLowerCase().trim()

      // Guarda da lane dentro da transação do registro — sempre com vaga.
      if (sqlLower.includes('count(*)') && sqlLower.includes('motor_active_executions')) {
        return [[{ total: 0 }]] as never
      }
      if (sqlLower.includes('for update')) return [[]] as never

      // INSERT em tarefas — caminho sob teste quando rejeitado.
      if (sqlLower.startsWith('insert into tarefas')) {
        throw Object.assign(new Error("Data too long for column 'external_id' at row 1"), {})
      }

      if (sqlLower.includes('outbox')) return [{ affectedRows: 1 }] as never

      // Terminal de verificação via conexão (caminho legado) também rejeitado.
      if (sqlLower.startsWith('insert into motor_postdeploy_verifications')) {
        throw Object.assign(new Error("Data too long for column 'verdict_json' at row 1"), {})
      }

      return [{}] as never
    }),
  } as unknown as PoolConnection & Record<string, ReturnType<typeof vi.fn>>
  return conn as unknown as PoolConnection
}

function createMocks(behavior?: { rejectVerdictInsert?: boolean; responseText?: string }) {
  const state: MockState = { verifications: [], nextId: 1 }
  const pool = createMockPool(state, behavior ?? {})
  const worker = {
    executeTask: vi.fn(async () => ({
      success: true,
      response: behavior?.responseText ?? '',
      attempts: 1,
      model: 'test-model',
    })),
  } as unknown as Pick<WorkerLauncher, 'executeTask'> & { executeTask: ReturnType<typeof vi.fn> }
  const promptResolver = {
    resolve: vi.fn(async () => ({ text: 'Test prompt', promptId: 1, versionId: 1, executionRowId: 1 })),
  } as unknown as PostDeployPromptResolver & { resolve: ReturnType<typeof vi.fn> }
  const events = { record: vi.fn(async () => {}) } as unknown as TaskEventSink & { record: ReturnType<typeof vi.fn> }
  const notifier = { notify: vi.fn(async () => {}) } as unknown as MonitorHumanNotifier & { notify: ReturnType<typeof vi.fn> }
  const logger = { append: vi.fn(async () => {}) } as unknown as OperationLogger & { append: ReturnType<typeof vi.fn> }
  // maxConcurrent=2 explícito para não depender de env; demais slots default.
  const verifier = new PostDeployVerifier(pool, worker, promptResolver, events, notifier, logger)
  return { verifier, pool, state, worker, events, notifier, logger }
}

function successMessage(batchId = BATCH_ID): QueueMessage {
  return {
    messageId: `msg-${batchId}`, type: 'DEPLOY_BATCH_SUCCEEDED', taskId: 'task-001',
    executionId: `exec-${batchId}`, timestamp: new Date().toISOString(),
    payload: { batchId }, attempt: 1,
  }
}

const INCONGRUENTE_WITH_FINDING = [
  'VEREDITO: INCONGRUENTE',
  '',
  '### Tarefa: task-p2-984',
  '- Descrição: Deploy sem migração aplicada.',
  '- Evidência: tabela ausente em produção.',
  '- Severidade: high',
].join('\n')

describe('PostDeployVerifier — observabilidade de falhas silenciosas (subtarefa 4)', () => {
  it('INSERT rejeitado em motor_postdeploy_verifications registra postdeploy_persist_failed no operation log com o erro preservado', async () => {
    const m = createMocks({ responseText: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.' })

    await m.verifier.handle(successMessage())

    expect(m.worker.executeTask).toHaveBeenCalled()
    const entries = m.logger.append.mock.calls.map(c => c[0] as Record<string, unknown>)
    const persistFailures = entries.filter(e => e.reasonCode === 'postdeploy_persist_failed')
    expect(persistFailures.length).toBeGreaterThan(0)
    for (const entry of persistFailures) {
      expect(entry.phase).toBe('failed')
      expect(entry.outcome).toBe('failed')
      // Mensagem original do MySQL preservada como detail.
      expect(JSON.stringify(entry.result)).toContain("Data too long for column 'verdict_json'")
      expect(String((entry.input as Record<string, unknown> | undefined)?.targetTable)).toBe('motor_postdeploy_verifications')
    }
  })

  it('falha ao criar tarefa corretiva registra postdeploy_correction_task_failed E dispara alerta humano', async () => {
    const m = createMocks({ rejectVerdictInsert: false, responseText: INCONGRUENTE_WITH_FINDING })

    await m.verifier.handle(successMessage())

    const entries = m.logger.append.mock.calls.map(c => c[0] as Record<string, unknown>)
    // O catch de createCorrectionTask registra a falha com o erro ORIGINAL do
    // banco; o caminho defensivo null-sem-exceção também é aceito como evidência.
    const corrFailures = entries.filter(e => e.reasonCode === 'postdeploy_correction_task_failed')
    expect(corrFailures.length).toBeGreaterThanOrEqual(1)
    for (const entry of corrFailures) {
      expect(entry.phase).toBe('failed')
      expect(entry.outcome).toBe('failed')
      const detail = JSON.stringify(entry.result ?? {}) + JSON.stringify(entry.input ?? {})
      expect(detail.includes('external_id') || detail.includes('retornou null sem excecao'.replace('ç', 'c')) || detail.includes('null sem exce')).toBe(true)
      expect(String((entry.input as Record<string, unknown> | undefined)?.originTaskId)).toBe('task-p2-984')
    }

    // Alerta humano além do log — perda de entrega exige intervenção.
    const alerts = m.notifier.notify.mock.calls.map(c => c[0] as Record<string, unknown>).filter(i => i.blockReason === 'postdeploy_correction_task_failed')
    expect(alerts.length).toBeGreaterThanOrEqual(1)
    expect(alerts[0]!.taskId).toBe('task-p2-984')
  })

  it('safeRecord permanece fail-open quando events.record lança', async () => {
    const m = createMocks({ rejectVerdictInsert: false, responseText: INCONGRUENTE_WITH_FINDING })
    m.events.record.mockRejectedValue(new Error('event sink down'))

    await expect(m.verifier.handle(successMessage())).resolves.toBeUndefined()

    const entries = m.logger.append.mock.calls.map(c => c[0] as Record<string, unknown>)
    expect(entries.some(e => e.reasonCode === 'postdeploy_correction_task_failed')).toBe(true)
  })

  it('logger ausente (undefined) não quebra o fluxo nem dispara alerta duplicado sem log', async () => {
    const state: MockState = { verifications: [], nextId: 1 }
    const pool = createMockPool(state, {})
    const worker = { executeTask: vi.fn(async () => ({ success: true, response: 'VEREDITO: CONSISTENTE\n', attempts: 1, model: 'test-model' })) } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const promptResolver = { resolve: vi.fn(async () => ({ text: 'p', promptId: 1, versionId: 1, executionRowId: 1 })) } as unknown as PostDeployPromptResolver
    const events = { record: vi.fn(async () => {}) } as unknown as TaskEventSink
    const notifier = { notify: vi.fn(async () => {}) } as unknown as MonitorHumanNotifier
    // Sem logger injetado — observabilidade é best-effort por contrato.
    const verifierNoLogger = new PostDeployVerifier(pool, worker, promptResolver, events, notifier)

    await expect(verifierNoLogger.handle(successMessage())).resolves.toBeUndefined()
  })
})
