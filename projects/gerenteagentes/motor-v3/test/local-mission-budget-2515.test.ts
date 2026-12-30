// @vitest-environment node
// R2 (subtarefa 2515 — tarefa "Hardening verificacao pos-deploy: parede fisica
// nao e morte"): piso de orçamento de 3h para missões em modelos LOCAIS
// (llama-cpu-125b/qwen3.8-flash-next-q8, llama-gpu-qwen4, llama-cpu-qwen4 e
// afins — provider derivado da cadeia project_model_selection), em DEV e
// PÓS-DEPLOY. Cortes inferiores só valem com sonda de inatividade (mecânica de
// liveness da subtarefa 2); env/config menor que o piso ⇒ piso com warn auditado.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  LOCAL_MISSION_MIN_BUDGET_MS,
  isLocalModelRef,
  isLocalProvider,
  resolveLocalMissionBudgetFloorMs,
  resolveLocalMissionBudgetMs,
} from '../src/shared/localMissionBudget.js'
import { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import { SubtaskExecutionConsumer } from '../src/execution/SubtaskExecutionConsumer.js'
import type { PrimitiveContext } from '../src/primitives/types.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'

vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

const THREE_HOURS = LOCAL_MISSION_MIN_BUDGET_MS

describe('R2/2515 — helper de resolução de orçamento por modelo (local vs pago)', () => {
  it('isLocalProvider: llama-* e ollama são locais; pagos não', () => {
    expect(isLocalProvider('llama-cpu-qwen4')).toBe(true)
    expect(isLocalProvider('llama-gpu-qwen4')).toBe(true)
    expect(isLocalProvider('llama-cpu-125b')).toBe(true)
    expect(isLocalProvider('ollama')).toBe(true)
    expect(isLocalProvider('OLLAMA-LAB/x')).toBe(true)
    expect(isLocalProvider('vllm-gpu-oss')).toBe(false)
    expect(isLocalProvider('alibaba')).toBe(false)
    expect(isLocalProvider('openai')).toBe(false)
    expect(isLocalProvider('deepseek')).toBe(false)
    expect(isLocalProvider('antigravity')).toBe(false)
    expect(isLocalProvider('')).toBe(false)
    expect(isLocalProvider(null)).toBe(false)
    expect(isLocalProvider(undefined)).toBe(false)
  })

  it('isLocalModelRef: prefixo org/modelo local; modelo puro não classifica', () => {
    expect(isLocalModelRef('llama-cpu-qwen4/qwen4-35b-a3b')).toBe(true)
    expect(isLocalModelRef('ollama/qwen3.8-flash-next-q8')).toBe(true)
    expect(isLocalModelRef('qwen4-35b-a3b-cpu')).toBe(false)
    expect(isLocalModelRef('openai/gpt-5.6-sol')).toBe(false)
    expect(isLocalModelRef('qwen3.8-flash-next')).toBe(false)
    expect(isLocalModelRef('')).toBe(false)
    expect(isLocalModelRef(null)).toBe(false)
  })

  it('resolveLocalMissionBudgetFloorMs: env inválido/ausente cai no default 3h', () => {
    expect(resolveLocalMissionBudgetFloorMs(undefined)).toBe(THREE_HOURS)
    expect(resolveLocalMissionBudgetFloorMs('')).toBe(THREE_HOURS)
    expect(resolveLocalMissionBudgetFloorMs('  ')).toBe(THREE_HOURS)
    expect(resolveLocalMissionBudgetFloorMs('abc')).toBe(THREE_HOURS)
    expect(resolveLocalMissionBudgetFloorMs('0')).toBe(THREE_HOURS)
    expect(resolveLocalMissionBudgetFloorMs('-5')).toBe(THREE_HOURS)
    expect(resolveLocalMissionBudgetFloorMs('7200000')).toBe(7_200_000)
    expect(resolveLocalMissionBudgetFloorMs(14_400_000)).toBe(14_400_000)
  })

  it('resolveLocalMissionBudgetMs: local com valor menor que o piso ⇒ piso + warn auditado', () => {
    const onWarn = vi.fn()
    const r = resolveLocalMissionBudgetMs({ configuredMs: 900_000, provider: 'llama-cpu-qwen4', onWarn })
    expect(r).toMatchObject({ budgetMs: THREE_HOURS, floored: true, local: true })
    expect(onWarn).toHaveBeenCalledTimes(1)
    expect(onWarn.mock.calls[0]![0]).toContain('900000')
    expect(onWarn.mock.calls[0]![0]).toContain(String(THREE_HOURS))
  })

  it('resolveLocalMissionBudgetMs: local com valor MAIOR que o piso ⇒ preserva (sem warn)', () => {
    const onWarn = vi.fn()
    const r = resolveLocalMissionBudgetMs({ configuredMs: 14_400_000, provider: 'llama-gpu-qwen4', onWarn })
    expect(r).toMatchObject({ budgetMs: 14_400_000, floored: false, local: true })
    expect(onWarn).not.toHaveBeenCalled()
  })

  it('resolveLocalMissionBudgetMs: local sem configurado ⇒ piso', () => {
    const r = resolveLocalMissionBudgetMs({ configuredMs: null, provider: 'llama-cpu-125b' })
    expect(r).toMatchObject({ budgetMs: THREE_HOURS, floored: true, local: true })
  })

  it('resolveLocalMissionBudgetMs: PAGO preserva o configurado integralmente (sem piso, sem warn)', () => {
    const onWarn = vi.fn()
    const r = resolveLocalMissionBudgetMs({ configuredMs: 900_000, provider: 'vllm-gpu-oss', onWarn })
    expect(r).toMatchObject({ budgetMs: 900_000, floored: false, local: false })
    expect(onWarn).not.toHaveBeenCalled()
    const semConfig = resolveLocalMissionBudgetMs({ configuredMs: null, provider: 'alibaba', onWarn })
    expect(semConfig).toMatchObject({ budgetMs: null, floored: false, local: false })
    expect(onWarn).not.toHaveBeenCalled()
  })

  it('resolveLocalMissionBudgetMs: piso customizado via floorMs', () => {
    const r = resolveLocalMissionBudgetMs({ configuredMs: 900_000, provider: 'llama-cpu-qwen4', floorMs: 12_000_000 })
    expect(r.budgetMs).toBe(12_000_000)
  })
})

describe('R2/2515 — WorkerLauncher: piso de 3h na missão local (dev e pós-deploy)', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js')
    let seq = 0
    mocks.createSession.handler.mockImplementation(async (ctx: PrimitiveContext) => {
      seq++
      ctx.sessionId = `runtime-${seq}`
      ctx.sessionKey = `dev-key-${seq}`
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler.mockResolvedValue({ success: true, data: { response: 'Entrega concluída. ::DONE::' } })
    mocks.parseReply.handler.mockImplementation(async (_ctx, params: { response: string }) => ({
      success: true,
      data: { hasDoneMarker: /::DONE::/.test(params.response ?? ''), response: params.response },
    }))
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true, data: { passed: true } })
  })

  function buildContext(overrides: Partial<PrimitiveContext> = {}): PrimitiveContext {
    return {
      taskId: 'task-r2-2515',
      subtaskId: 2515,
      executionId: 'exec-r2-2515',
      generation: 1,
      projectSlug: 'test-project',
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/worktree',
      branchName: 'motor-v3/task/2515/a1',
      agentId: 'test-agent',
      db: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      ...overrides,
    } as unknown as PrimitiveContext
  }

  function buildLauncher(overrides: Record<string, unknown> = {}) {
    return new WorkerLauncher({
      maxAttempts: 3,
      // Cortes históricos bem abaixo de 3h — o piso local deve elevá-los.
      timeoutMs: 1_000,
      globalTimeoutMs: 5_100_000, // 85min (default histórico)
      sandboxRoot: '/tmp/sandbox',
      handoffSessionOnTimeout: true,
      ...overrides,
    })
  }

  function firstWaitTimeoutMs(): number {
    const call = mocks.waitForCompletion.handler.mock.calls[0]
    return (call?.[1] as { timeoutMs: number } | undefined)?.timeoutMs ?? Number.NaN
  }

  it('missão LOCAL (budgetProvider llama-cpu-qwen4): espera elevada ao piso de 3h + warn auditado', async () => {
    const context = buildContext({ budgetProvider: 'llama-cpu-qwen4' })
    const result = await buildLauncher().executeTask(context, 'Implementar X', ['qwen4-35b-a3b-cpu'], undefined)
    expect(result.success).toBe(true)
    const waitMs = firstWaitTimeoutMs()
    // min(attemptWaitCapMs=3h, orçamento global restante≈3h) — nunca os 1s/85min históricos.
    expect(waitMs).toBeGreaterThan(THREE_HOURS - 120_000)
    expect(waitMs).toBeLessThanOrEqual(THREE_HOURS)
    const warns = (context.logger.warn as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0]))
    expect(warns.some(w => w.includes('Piso de orçamento local aplicado'))).toBe(true)
  })

  it('missão LOCAL via referência org/modelo (sem budgetProvider): piso também vale', async () => {
    const context = buildContext()
    await buildLauncher().executeTask(context, 'Implementar X', ['llama-cpu-qwen4/qwen4-35b-a3b'], undefined)
    const waitMs = firstWaitTimeoutMs()
    expect(waitMs).toBeGreaterThan(THREE_HOURS - 120_000)
  })

  it('missão PAGA (vllm-gpu-oss): cortes históricos preservados (sem piso)', async () => {
    const context = buildContext({ budgetProvider: 'vllm-gpu-oss' })
    const result = await buildLauncher().executeTask(context, 'Implementar X', ['qwen4-35b-a3b'], undefined)
    expect(result.success).toBe(true)
    // timeoutMs por tentativa histórico (1s no launcher de teste) — sem elevação.
    expect(firstWaitTimeoutMs()).toBe(1_000)
    const warns = (context.logger.warn as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0]))
    expect(warns.some(w => w.includes('Piso de orçamento local aplicado'))).toBe(false)
  })

  it('missão SEM evidência de localidade (provider nulo, modelo puro): comportamento histórico', async () => {
    const context = buildContext()
    await buildLauncher().executeTask(context, 'Implementar X', ['qwen4-35b-a3b'], undefined)
    expect(firstWaitTimeoutMs()).toBe(1_000)
  })
})

describe('R2/2515 — PostDeployVerifier: piso de 3h no timeout efetivo da auditoria', () => {
  const envFloor = 'MOTOR_LOCAL_MISSION_MIN_BUDGET_MS'
  let savedFloor: string | undefined

  beforeEach(() => {
    savedFloor = process.env[envFloor]
    delete process.env[envFloor]
  })
  afterEach(() => {
    if (savedFloor === undefined) delete process.env[envFloor]
    else process.env[envFloor] = savedFloor
  })

  function createVerifier(opts: { postdeployTimeoutMs?: number | null; timeoutMs?: number; timeoutCeilingMs?: number; localMissionFloorMs?: number }) {
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (String(sql).includes('postdeploy_timeout_ms')) {
          return [[{ postdeploy_timeout_ms: opts.postdeployTimeoutMs ?? null }]]
        }
        return [[]]
      }),
    }
    return new PostDeployVerifier(
      pool as never,
      { executeTask: vi.fn() } as never,
      { resolve: vi.fn() } as never,
      { record: vi.fn() } as never,
      { notify: vi.fn() } as never,
      undefined,
      opts.timeoutMs,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      opts.timeoutCeilingMs,
      undefined, // rescueConsoleApi
      undefined, // heartbeatStaleSeconds
      undefined, // leaseHeartbeatStaleSeconds
      undefined, // instanceIdOverride
      opts.localMissionFloorMs,
    )
  }

  function effectiveTimeout(verifier: PostDeployVerifier, provider: string | null): Promise<number> {
    return (verifier as unknown as {
      resolveEffectiveTimeoutMs(slug: string, provider?: string | null): Promise<number>
    }).resolveEffectiveTimeoutMs('projeto-x', provider)
  }

  it('provider LOCAL com timeout configurado de 15min ⇒ 3h (piso sobre teto incluso)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // Teto histórico de 2h NÃO pode cortar missão local abaixo de 3h.
      const verifier = createVerifier({ postdeployTimeoutMs: 900_000, timeoutCeilingMs: 7_200_000 })
      await expect(effectiveTimeout(verifier, 'llama-cpu-qwen4')).resolves.toBe(THREE_HOURS)
      expect(warn.mock.calls.some(c => c.map(String).join(' ').includes('piso'))).toBe(true)
    } finally { warn.mockRestore() }
  })

  it('provider LOCAL sem coluna configurada ⇒ default elevado ao piso de 3h', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const verifier = createVerifier({})
      await expect(effectiveTimeout(verifier, 'llama-cpu-125b')).resolves.toBe(THREE_HOURS)
    } finally { warn.mockRestore() }
  })

  it('provider PAGO: clamp histórico preservado (config ≤ teto), sem piso', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const verifier = createVerifier({ postdeployTimeoutMs: 900_000, timeoutCeilingMs: 7_200_000 })
      await expect(effectiveTimeout(verifier, 'vllm-gpu-oss')).resolves.toBe(900_000)
      expect(warn).not.toHaveBeenCalled()
      // Config acima do teto continua limitado pelo teto (comportamento histórico).
      const verifier2 = createVerifier({ postdeployTimeoutMs: 14_400_000, timeoutCeilingMs: 7_200_000 })
      await expect(effectiveTimeout(verifier2, 'vllm-gpu-oss')).resolves.toBe(7_200_000)
    } finally { warn.mockRestore() }
  })

  it('provider LOCAL com valor já acima do piso ⇒ preserva (sem warn)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const verifier = createVerifier({ postdeployTimeoutMs: 14_400_000, timeoutCeilingMs: 21_600_000 })
      await expect(effectiveTimeout(verifier, 'llama-gpu-qwen4')).resolves.toBe(14_400_000)
      expect(warn).not.toHaveBeenCalled()
    } finally { warn.mockRestore() }
  })

  it('piso customizado por parâmetro do construtor (precedência sobre env/default)', async () => {
    const verifier = createVerifier({ postdeployTimeoutMs: 900_000, localMissionFloorMs: 12_000_000 })
    await expect(effectiveTimeout(verifier, 'llama-cpu-qwen4')).resolves.toBe(12_000_000)
  })
})

describe('R2/2515 — SubtaskExecutionConsumer: ackDeadlineAt elevado ao piso em missão local', () => {
  const baseMessage: QueueMessage = {
    messageId: 'execute-r2', type: 'SUBTASK_EXECUTION_REQUESTED', taskId: 'task-r2',
    executionId: 'exec-r2', payload: { subtaskId: 2515, seq: 1 },
    timestamp: new Date().toISOString(), correlationId: 'corr-r2', causationId: 'ready-r2', attempt: 1,
  }

  function runWithProvider(provider: string | null) {
    const context = {
      taskId: 'task-r2', databaseTaskId: 99, projectId: 1, subtaskId: 2515, seq: 1,
      taskTitle: 'T', taskDescription: 'D', title: 'T', scope: 'S',
      acceptanceCriteria: [], deliverables: [],
      projectSlug: 'proj-x', repoPath: '/repo', baseBranch: 'base-desenvolvimento',
      buildCommand: 'npm run build', testCommand: 'npm test', agentId: 'proj-x',
      workspacePath: null, workspaceBranch: null, workspaceBaseCommit: null,
      provider,
    }
    const repository = {
      getExecutionContext: vi.fn().mockResolvedValue(context),
      getDevelopmentModelChain: vi.fn().mockResolvedValue(['qwen4-35b-a3b-cpu']),
      recordModelFailure: vi.fn().mockResolvedValue(undefined),
      recordWorkspace: vi.fn().mockResolvedValue(undefined),
      finishExecution: vi.fn().mockResolvedValue({ ...baseMessage, messageId: 'done-r2', type: 'SUBTASK_EXECUTION_COMPLETED' }),
    }
    const worktrees = { prepare: vi.fn().mockResolvedValue({ path: '/worktree', branch: 'b', baseCommit: 'abc' }) }
    const worker = { executeTask: vi.fn().mockResolvedValue({ success: true, response: 'Feito ::DONE::', attempts: 1 }) }
    const logger = { append: vi.fn().mockResolvedValue(undefined) }
    const consumer = new SubtaskExecutionConsumer(repository as never, worktrees as never, worker as never, {}, {}, logger)
    return { consumer, worker }
  }

  it('provider LOCAL: deadline da missão ≥ agora + 3h (piso R2)', async () => {
    const { consumer, worker } = runWithProvider('llama-cpu-qwen4')
    const before = Date.now()
    await consumer.handle(baseMessage)
    const deadlineAt = worker.executeTask.mock.calls[0]![6] as number
    const budgetMs = deadlineAt - before
    expect(budgetMs).toBeGreaterThanOrEqual(THREE_HOURS - 30_000)
    expect(budgetMs).toBeLessThanOrEqual(THREE_HOURS + 30_000)
  })

  it('provider PAGO: deadline histórico (~85min) preservado', async () => {
    const { consumer, worker } = runWithProvider('vllm-gpu-oss')
    const before = Date.now()
    await consumer.handle(baseMessage)
    const deadlineAt = worker.executeTask.mock.calls[0]![6] as number
    const budgetMs = deadlineAt - before
    expect(budgetMs).toBeLessThan(6_000_000) // 5_100_000 histórico + folga de relógio
    expect(budgetMs).toBeGreaterThan(4_000_000)
  })

  it('reservedProvider LOCAL na mensagem tem precedência sobre ausência de provider persistido', async () => {
    const { consumer, worker } = runWithProvider(null)
    const message: QueueMessage = { ...baseMessage, payload: { ...baseMessage.payload, reservedProvider: 'llama-gpu-qwen4' } }
    const before = Date.now()
    await consumer.handle(message)
    const deadlineAt = worker.executeTask.mock.calls[0]![6] as number
    expect(deadlineAt - before).toBeGreaterThanOrEqual(THREE_HOURS - 30_000)
  })
})
