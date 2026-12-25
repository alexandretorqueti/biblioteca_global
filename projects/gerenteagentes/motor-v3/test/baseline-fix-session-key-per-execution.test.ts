// @vitest-environment node
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BASELINE_FIX_SESSION_KEY_PREFIX,
  CONSOLE_SESSION_LABEL_MAX_CHARS,
  buildBaselineFixSessionKey,
  buildMonitorSessionKey,
  createSession,
} from '../src/primitives/session.js'
import { BaselinePreflightRecovery } from '../src/testing/BaselinePreflightRecovery.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

/**
 * Task baseline-fix-sessao-por-execucao-1 (subtarefa 2379) — evidência do
 * bloqueio 5373 (cockpit-v2-migracao-1/2366, 2026-12-24): a chave da sessão
 * baseline_fix era estável por modelo+tarefa+subtarefa o dia inteiro
 * (`analysis-baseline-fix-{modelo}-{taskId}-s{subtaskId}`), então cada
 * reexecução reativava a MESMA sessão do Console — contexto acumulado
 * (856KB/458KB → overflow/compaction) e briefing repetido gerando
 * `development_session_loop_detected` contra modelos inocentes.
 *
 * Correção (b): a chave carrega o executionId da execução corrente
 * (`-e{executionId}`), com teto determinístico de 200 chars (mesma classe do
 * incidente do label do Monitor). Retomadas DENTRO da mesma execução keeps a
 * mesma key (budget-resume de c6e66bd7); execução nova ⇒ sessão nova.
 */

const execFileAsync = promisify(execFile)
const temporaryRepositories: string[] = []

const buildContext = (overrides: Partial<PrimitiveContext> = {}): PrimitiveContext => ({
  taskId: 'task-1268',
  databaseTaskId: 1268,
  subtaskId: 2366,
  executionId: 'exec-501',
  generation: 1,
  projectSlug: 'globalcockpit',
  repoPath: '/repo',
  worktreePath: '/repo/.worktrees/x',
  branchName: 'motor-v3/task-1268/2366/a1',
  agentId: 'dev-agent',
  sessionKind: 'baseline_fix',
  db: {},
  consoleApi: { createSession: vi.fn(async () => ({ sessionId: 'rt-1' })) },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  ...overrides,
} as PrimitiveContext)

afterEach(async () => {
  await Promise.all(temporaryRepositories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('(b) chave baseline_fix por execução — create_session', () => {
  it('executionIds distintos na mesma subtarefa geram sessionKeys distintas', async () => {
    const ctxA = buildContext({ executionId: 'exec-501' })
    const ctxB = buildContext({ executionId: 'exec-502' })

    const resultA = await createSession.handler(ctxA, { transientRetryDelaysMs: [] })
    const resultB = await createSession.handler(ctxB, { transientRetryDelaysMs: [] })

    expect(resultA.success).toBe(true)
    expect(resultB.success).toBe(true)
    expect(resultA.data?.sessionKey).toBe('analysis-baseline-fix-console-default-task-1268-s2366-eexec-501')
    expect(resultB.data?.sessionKey).toBe('analysis-baseline-fix-console-default-task-1268-s2366-eexec-502')
    expect(resultA.data?.sessionKey).not.toBe(resultB.data?.sessionKey)
  })

  it('mesma execução é determinística (budget-resume reabre a MESMA sessão)', async () => {
    const ctxA = buildContext({ executionId: 'exec-501' })
    const ctxB = buildContext({ executionId: 'exec-501' })

    const resultA = await createSession.handler(ctxA, { transientRetryDelaysMs: [] })
    const resultB = await createSession.handler(ctxB, { transientRetryDelaysMs: [] })

    expect(resultA.data?.sessionKey).toBe(resultB.data?.sessionKey)
  })

  it('cada tentativa do WorkerLauncher usa a chave da execução corrente', async () => {
    // Regra da classe: duas execuções (reexecução pós-bloqueio/requeue) da
    // mesma subtarefa nunca compartilham a sessão — mesmo modelo, mesmo dia.
    const ctx = buildContext({ model: 'alibaba/qwen4-max', executionId: 'exec-777' })
    const result = await createSession.handler(ctx, { transientRetryDelaysMs: [] })
    expect(result.data?.sessionKey).toBe('analysis-baseline-fix-qwen4-max-task-1268-s2366-eexec-777')
    expect(ctx.sessionKey).toBe(result.data?.sessionKey)
    expect((ctx.consoleApi!.createSession as ReturnType<typeof vi.fn>).mock.calls[0][0].key)
      .toBe('analysis-baseline-fix-qwen4-max-task-1268-s2366-eexec-777')
  })
})

describe('teto de 200 chars e imutabilidade dos outros sessionKinds', () => {
  it('key perman ≤200 chars mesmo com entradas patológicas, preservando prefixo e hash', () => {
    const hugeModel = 'x'.repeat(120)
    const hugeTask = `task-${'y'.repeat(80)}`
    const hugeExecution = `e`.repeat(90)
    const key = buildBaselineFixSessionKey(hugeModel, hugeTask, 2366, hugeExecution)

    expect(key.length).toBeLessThanOrEqual(CONSOLE_SESSION_LABEL_MAX_CHARS)
    expect(Buffer.byteLength(key, 'utf8')).toBeLessThanOrEqual(CONSOLE_SESSION_LABEL_MAX_CHARS)
    expect(key.startsWith(BASELINE_FIX_SESSION_KEY_PREFIX)).toBe(true)
    // determinístico e discriminator: cauda diferente ⇒ key diferente
    expect(buildBaselineFixSessionKey(hugeModel, hugeTask, 2366, hugeExecution)).toBe(key)
    expect(buildBaselineFixSessionKey(hugeModel, hugeTask, 2366, `${hugeExecution}2`)).not.toBe(key)
  })

  it('formato canônico curto não é truncado', () => {
    expect(buildBaselineFixSessionKey('qwen4-max', 1268, 2366, '90125')).toBe(
      'analysis-baseline-fix-qwen4-max-1268-s2366-e90125',
    )
  })

  it('dev e monitor mantêm formato histórico (somente baseline_fix mudou)', async () => {
    const devCtx = buildContext({ sessionKind: 'dev' })
    const devResult = await createSession.handler(devCtx, { transientRetryDelaysMs: [] })
    expect(devResult.data?.sessionKey).toBe('dev-console-default-task-1268-s2366')

    const monitorCtx = buildContext({ sessionKind: 'monitor', monitorBlockerId: 456 })
    const monitorResult = await createSession.handler(monitorCtx, { transientRetryDelaysMs: [] })
    expect(monitorResult.data?.sessionKey).toBe('analysis-monitor-console-default-task-1268-b456')
    expect(buildMonitorSessionKey('console-default', 'task-1268', 456)).toBe('analysis-monitor-console-default-task-1268-b456')
  })
})

describe('BaselinePreflightRecovery — registro e closeSession com a chave por execução', () => {
  async function repository(): Promise<{ path: string; baseCommit: string }> {
    const path = await mkdtemp(join(tmpdir(), 'baseline-key-per-exec-'))
    temporaryRepositories.push(path)
    await execFileAsync('git', ['init'], { cwd: path })
    await execFileAsync('git', ['config', 'user.name', 'Motor Test'], { cwd: path })
    await execFileAsync('git', ['config', 'user.email', 'motor@example.test'], { cwd: path })
    await writeFile(join(path, 'baseline.txt'), 'red\n')
    await execFileAsync('git', ['add', '.'], { cwd: path })
    await execFileAsync('git', ['commit', '-m', 'baseline'], { cwd: path })
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path })
    return { path, baseCommit: stdout.trim() }
  }

  function harness(options: { workerResult: { success: boolean; error?: string }; gateStatus: 'passed' | 'failed' }) {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params })
        if (sql.includes('project_model_selection')) return [[{ model: 'qwen4-max' }]]
        return [{ affectedRows: 1 }]
      },
    } as any
    const worker = {
      executeTask: async (context: PrimitiveContext) => {
        // Espelha a primitiva create_session: grava no contexto a chave da execução corrente.
        context.sessionKey = buildBaselineFixSessionKey(
          'qwen4-max', context.taskId, context.subtaskId, context.executionId,
        )
        context.sessionId = 'rt-1'
        return options.workerResult
      },
    } as any
    const testGate = {
      request: async () => options.gateStatus === 'passed'
        ? { status: 'passed', id: 10, failures: [] }
        : { status: 'failed', id: 11, failures: [{ suite: 'vitest', normalizedMessage: 'red' }] },
    } as any
    return { pool, worker, testGate, queries }
  }

  const execution = {
    taskId: 'task-1268', databaseTaskId: 1268, projectId: 640, subtaskId: 2366,
    projectSlug: 'globalcockpit', repoPath: '/repo', agentId: 'dev-agent',
    buildCommand: 'npm run build', testCommand: 'npm test', taskTitle: 'baseline', baseBranch: 'origin/base',
  } as any
  const source = { executionId: 'exec-900' } as any

  it('sucesso: closeSession marca completed na chave da execução corrente', async () => {
    const repo = await repository()
    await writeFile(join(repo.path, 'baseline.txt'), 'green\n')
    const { pool, worker, testGate, queries } = harness({ workerResult: { success: true }, gateStatus: 'passed' })
    const recovery = new BaselinePreflightRecovery(pool, worker, {}, {}, testGate)

    const result = await recovery.recover(
      execution,
      { integrationPath: repo.path, integrationBranch: 'integration', baseCommit: repo.baseCommit } as any,
      { status: 'failed', failures: [] } as any,
      source,
    )

    expect(result.success).toBe(true)
    const close = queries.find(q => q.sql.includes('UPDATE motor_agent_sessions'))!
    expect(close.params[0]).toBe('completed')
    expect(close.params[1]).toBe('baseline_fix_completed')
    expect(close.params[2]).toBe('analysis-baseline-fix-qwen4-max-task-1268-s2366-eexec-900')
    expect(close.sql).toContain("purpose='baseline_fix'")
  })

  it('baseline continuou vermelho: closeSession marca failed na chave da execução corrente', async () => {
    const repo = await repository()
    await writeFile(join(repo.path, 'baseline.txt'), 'green\n')
    const { pool, worker, testGate, queries } = harness({ workerResult: { success: true }, gateStatus: 'failed' })
    const recovery = new BaselinePreflightRecovery(pool, worker, {}, {}, testGate)

    const result = await recovery.recover(
      execution,
      { integrationPath: repo.path, integrationBranch: 'integration', baseCommit: repo.baseCommit } as any,
      { status: 'failed', failures: [] } as any,
      source,
    )

    expect(result.success).toBe(false)
    const close = queries.find(q => q.sql.includes('UPDATE motor_agent_sessions'))!
    expect(close.params[0]).toBe('failed')
    expect(close.params[1]).toBe('baseline_fix_failed')
    expect(close.params[2]).toBe('analysis-baseline-fix-qwen4-max-task-1268-s2366-eexec-900')
  })
})
