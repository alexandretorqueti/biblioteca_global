// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { OperationLogger } from '../src/commands/index.js'

/**
 * Regressão b3585 (batch deploy-b1752b10, 2026-11-29): `test_runs` nunca teve
 * coluna `duration_ms` no schema do motor (o registro de duração vive em
 * started_at/finished_at). A query literal do buildContext derrubava TODA
 * verificação pós-deploy com ER_BAD_FIELD_ERROR (1054) — o batch terminava
 * 'failed' sem veredito, repetido em todo deploy.
 *
 * O mock aqui emula o MySQL real: SELECT com `duration_ms` cru → 1054;
 * SELECT derivando via TIMESTAMPDIFF → linha com duração calculada.
 */

interface MockVerificationRow {
  id: number
  batch_id: string
  status: string
  verdict_json: string | null
  retry_count: number
}

function createMockPool(state: { verifications: MockVerificationRow[]; nextId: number; testRunSqls: string[] }) {
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const sqlLower = sql.toLowerCase().trim()

      if (sqlLower.includes('insert ignore into motor_postdeploy_verifications')) {
        const batchId = (params as string[])[0]
        if (state.verifications.some(v => v.batch_id === batchId)) return [{ affectedRows: 0 }]
        state.verifications.push({ id: state.nextId++, batch_id: batchId, status: 'pending', verdict_json: null, retry_count: 0 })
        return [{ affectedRows: 1 }]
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
      if (sqlLower.includes('insert into motor_postdeploy_verifications') && sqlLower.includes('on duplicate key update')) {
        const [batchId, status, verdictJson, retryCount] = params as [string, string, string | null, number]
        const existing = state.verifications.find(v => v.batch_id === batchId)
        if (existing) Object.assign(existing, { status, verdict_json: verdictJson, retry_count: retryCount })
        else state.verifications.push({ id: state.nextId++, batch_id: batchId, status, verdict_json: verdictJson, retry_count: retryCount })
        return [{}]
      }
      if (sqlLower.includes('select') && sqlLower.includes('motor_postdeploy_verifications') && sqlLower.includes('where batch_id')) {
        const row = state.verifications.find(v => v.batch_id === (params as string[])[0])
        return [row ? [row] : []]
      }
      if (sqlLower.includes('motor_configuracoes') && sqlLower.includes('motor.postdeploy_verification.active')) {
        return [[{ valor: true }]]
      }
      if (sqlLower.includes('deploy_requests') && sqlLower.includes('tarefas')) {
        return [[{
          database_task_id: 1, task_id: 'task-001', titulo: 'Test task',
          descricao: 'Test description', projeto_id: 1, project_slug: 'test-project',
          repo_path: '/tmp/repo', criterios_aceite: null,
        }]]
      }
      if (sqlLower.includes('subtarefas') && sqlLower.includes('where tarefa_id')) {
        return [[{ id: 1, titulo: 'Subtask 1', completion_kind: 'code_change', status: 'done' }]]
      }
      if (sqlLower.includes('motor_subtask_commits')) {
        throw Object.assign(new Error("Table 'projeto_640.motor_subtask_commits' doesn't exist"), { errno: 1146, code: 'ER_NO_SUCH_TABLE' })
      }
      if (sqlLower.includes('test_runs')) {
        state.testRunSqls.push(sql)
        const derived = sqlLower.includes('timestampdiff')
        const selectsRawDuration = /select[\s\S]*?,\s*duration_ms\s/i.test(sqlLower) && !derived
        if (selectsRawDuration) {
          throw Object.assign(
            new Error("Unknown column 'duration_ms' in 'field list'"),
            { errno: 1054, code: 'ER_BAD_FIELD_ERROR' },
          )
        }
        return [[{ id: 1, phase: 'build', status: 'passed', passed_count: 10, failed_count: 0, duration_ms: 4200 }]]
      }
      if (sqlLower.includes('deploy_batches') && sqlLower.includes('where batch_id')) {
        return [[{ last_error: null, started_at: new Date(), finished_at: new Date() }]]
      }
      if (sqlLower.includes('project_model_selection')) return [[{ model: 'test-model' }]]
      if (sqlLower.includes('insert into motor_active_executions') || sqlLower.includes('delete from motor_active_executions')) return [{}]
      return [[]]
    }),
    getConnection: vi.fn(),
  } as unknown as Pool
  return pool
}

function createVerifier(state: { verifications: MockVerificationRow[]; nextId: number; testRunSqls: string[] }) {
  const pool = createMockPool(state)
  const worker = {
    executeTask: vi.fn(async () => ({
      success: true,
      response: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.',
      attempts: 1,
      model: 'test-model',
    })),
  } as unknown as Pick<WorkerLauncher, 'executeTask'>
  const promptResolver = {
    resolve: vi.fn(async () => ({ text: 'Test prompt', promptId: 1, versionId: 1, executionRowId: 1 })),
  } as unknown as PostDeployPromptResolver
  const events = { record: vi.fn(async () => {}) } as unknown as TaskEventSink
  const notifier = { notify: vi.fn(async () => {}) } as unknown as MonitorHumanNotifier
  const logger = { append: vi.fn(async () => {}) } as unknown as OperationLogger
  const verifier = new PostDeployVerifier(pool, worker, promptResolver, events, notifier, logger)
  return { verifier, worker }
}

function createSuccessMessage(batchId: string): QueueMessage {
  return {
    messageId: `msg-${batchId}`, type: 'DEPLOY_BATCH_SUCCEEDED', taskId: 'task-001',
    executionId: `exec-${batchId}`, timestamp: new Date().toISOString(),
    payload: { batchId }, attempt: 1,
  }
}

describe('PostDeployVerifier — duração do test_run derivada de started_at/finished_at (b3585)', () => {
  it('não referencia a coluna inexistente duration_ms e chega ao veredito', async () => {
    const state = { verifications: [] as MockVerificationRow[], nextId: 1, testRunSqls: [] as string[] }
    const { verifier, worker } = createVerifier(state)

    await verifier.handle(createSuccessMessage('batch-duration-derived'))

    // Sem regressão: o worker é chamado e a verificação termina 'consistent'
    // (antes do fix, a query de test_runs lançava 1054 e o batch morria 'failed').
    expect(worker.executeTask).toHaveBeenCalled()
    expect(state.verifications).toHaveLength(1)
    expect(state.verifications[0]!.status).toBe('consistent')
    // A query executada deriva a duração em vez de ler coluna crua.
    expect(state.testRunSqls.length).toBeGreaterThan(0)
    for (const sql of state.testRunSqls) {
      expect(sql.toLowerCase()).toContain('timestampdiff')
      expect(/select[\s\S]*?,\s*duration_ms\s/i.test(sql.toLowerCase())).toBe(false)
    }
  })
})
