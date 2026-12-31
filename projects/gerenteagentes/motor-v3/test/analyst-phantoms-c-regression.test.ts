// @vitest-environment node
/**
 * Subtarefa 5 da tarefa task-p2-1441 (Fantasmas C): SUÍTE ÚNICA DE REGRESSÃO dos
 * Desvios 5 e 6 JUNTOS, num único arquivo, exercitando o ConsoleAnalystRunner com
 * fluxo completo de cadeia multi-candidato combinando os dois desvios.
 *
 * Os arquivos irmãos cobrem cada desvio isoladamente:
 *  - test/analyst-chain-failure-classification-abort-1441.test.ts (Desvio 5a/5b/5d);
 *  - test/console-analyst-runner-model-unavailable.test.ts (Desvio 5a);
 *  - test/analyst-local-mission-budget-1441.test.ts (Desvio 6).
 * Este arquivo NÃO é duplicata: prova que os dois fluxos COEXISTEM na MESMA cadeia —
 * candidatos single-pass com providers/pisos diferentes em que a promoção estruturada
 * (recorder + abortSession preventivo) acontece sob deadline resolvido por par, e as
 * paredes físicas/takeover interrompem sem promoção nem cooldown mesmo quando há piso
 * local de 3h em jogo na mesma execução.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { ConsoleAnalystRunner, SESSION_TAKEOVER_SIGNATURE } from '../src/analysis/ConsoleAnalystRunner.js'
import type { AnalystChainPair } from '../src/analysis/AnalystModelChain.js'
import type { TaskSnapshot } from '../src/coordinator/TaskCoordinator.js'

const CONFIGURED_TIMEOUT_MS = 1_500_000 // MOTOR_ANALYSIS_TIMEOUT_MS ≈ 25min (TETO para pagos)
const LOCAL_FLOOR_MS = 10_800_000 // MOTOR_LOCAL_MISSION_MIN_BUDGET_MS default: piso local de 3h

/** Deadline curto e determinístico para exercitar caminhos de timeout sem wall-clock real. */
const TEST_DEADLINE_MS = 40

const PLAN = JSON.stringify({
  subtarefas: [{ seq: 1, titulo: 'Corrigir', scope: 'Escopo', acceptance_criteria: ['OK'], deliverables: ['Código'], requirements_covered: ['REQ-1'], depends_on: [] }],
  requirements: [{ id: 'REQ-1', description: 'Requisito' }],
  coverage: [{ requirement_id: 'REQ-1', subtasks: [1] }],
})

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-p2-1441-sub5', title: 'Análise', description: 'x', taskType: 'desenvolvimento',
    agentId: 'agent-1', projectSlug: 'gerenteagentes', repoPath: '/repo', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0, ...overrides,
  }
}

/** Cadeia single-pass de PARES com providers/pisos diferentes (nuance do Motor). */
const PAIRS_LOCAL_PAID_PAID = [
  { model: 'qwen3.8-flash-next-q8', provider: 'llama-cpu-125b' }, // local → piso 3h (iv)
  { model: 'deepseek-v4-pro', provider: 'deepseek' },             // pago → teto configurado (iii/iv)
  { model: 'gpt-oss-20b-mxfp4', provider: 'vllm-gpu-oss' },       // pago → teto configurado (i/ii)
] as const satisfies readonly AnalystChainPair[]

type FakeApi = ReturnType<typeof makeApi>

/** Console fake script-driven por chamada; `ops` registra a ordem real quando informado. */
function makeApi(script?: Array<Record<string, unknown>>, ops?: string[]) {
  let callIndex = 0
  return {
    ops: ops ?? [],
    createSession: vi.fn(async (_input: { model?: string }) => ({ sessionId: '', sessionKey: '', agentId: 'agent-1' })),
    sendMessage: vi.fn(async () => undefined),
    getSessionStatus: vi.fn(async (): Promise<Record<string, unknown>> => script![Math.min(callIndex++, Math.max(0, script!.length - 1))]!),
    abortSession: vi.fn(async (session: { sessionId: string }) => ({ aborted: true })),
    resetQueue(): void { callIndex = 0 },
  }
}

const okCtx = { isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' } as const
const okPlan = { isComplete: true, lastResponse: PLAN } as const
const failed429 = { isComplete: false, isFailed: true, error: 'Console HTTP 429: Too Many Requests' } as const
const laneFree = { isComplete: false, laneBusy: false } as const
const laneBusyProbe = { isComplete: false, laneBusy: true } as const

function makeRunner(api: FakeApi, pairs: readonly AnalystChainPair[], overrides: Record<string, unknown> = {}) {
  return new ConsoleAnalystRunner(api as never, {
    workspacePreflight: false,
    pollIntervalMs: 1, // polling rápido para os caminhos de deadline não serem lentos nos testes
    timeoutMs: TEST_DEADLINE_MS, // teto curto e determinístico — piso/teto auditados via spy/audit real (iv)
    modelChainPairResolver: async () => pairs.map(pair => ({ ...pair }))!,
    promptResolver: { resolve: async () => ({ text: 'prompt', contractText: 'JSON', contractSchema: undefined }) },
    ...overrides,
  })
}

/** Espiona a resolução do deadline POR PAR sem alterar o comportamento (delegação). */
function spyBudget(runner: ConsoleAnalystRunner): Mock<[string | null | undefined, string | null | undefined], unknown> {
  const internals = runner as unknown as { resolveCandidateBudgetMs: (...args: [string | null | undefined, string | null | undefined]) => unknown }
  const original = internals.resolveCandidateBudgetMs.bind(runner)
  const budgetSpy = vi.fn((...args: [string | null | undefined, string | null | undefined]) => original(args[0], args[1]))
  internals.resolveCandidateBudgetMs = budgetSpy as never
  return budgetSpy as never
}

describe('Fantasmas C (subtarefa 5) — Desvios 5+6 juntos numa única cadeia multi-candidato', () => {

  it('(iii)+(iv): candidato LOCAL falha com 429 estruturado ⇒ recorder + abortSession preventivo antes do próximo createSession PAGO; sonda pré-promoção registrada na ordem das operações', async () => {
    const ops: string[] = []
    // Corrida 1 e corrida 2 usam o MESMO script de status (protocolo contexto→resposta idêntico);
    // `statusIdx` custom zera junto com api.resetQueue() entre as duas corridas.
    const statuses = [okCtx, failed429, laneFree, okCtx, okPlan]
    let statusIdx = 0
    const api = makeApi(statuses, ops)
    api.createSession.mockImplementation(async (input: { model?: string }) => {
      ops.push(`create:${input.model}`)
      return { sessionId: `s-${input.model}`, sessionKey: `k-${input.model}`, agentId: 'agent-1' }
    })
    api.getSessionStatus.mockImplementation(async (session: { sessionId: string }): Promise<Record<string, unknown>> => {
      ops.push(`status:${session.sessionId}`)
      return statuses[Math.min(statusIdx++, Math.max(0, statuses.length - 1))]! as Record<string, unknown>
    })
    api.abortSession.mockImplementation(async (session: { sessionId: string }) => {
      ops.push(`abort:${session.sessionId}`)
      return { aborted: true }
    })
    const modelFailureRecorder = vi.fn(async () => undefined)
    // Config curto de propósito: sob teto pequeno o par LOCAL ainda recebe piso de 3h e o PAGO mantém
    // exatamente o configurado — evidência direta de resolução POR PAR na MESMA cadeia mista.
    const runner = makeRunner(api, PAIRS_LOCAL_PAID_PAID.slice(0, 2), { modelFailureRecorder })

    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })

    // (iii) recorder exatamente uma vez com o modelo culpado; cadeia avança para o próximo candidato.
    expect(modelFailureRecorder).toHaveBeenCalledTimes(1)
    expect(modelFailureRecorder.mock.calls[0]?.[0]).toBe('qwen3.8-flash-next-q8')
    expect(api.createSession.mock.calls.map(([i]) => (i as { model?: string }).model)).toEqual(['qwen3.8-flash-next-q8', 'deepseek-v4-pro'])

    // (iii)+(5d) sonda getSessionStatus ANTES da promoção e abortSession preventivo da sessão anterior
    // EXATAMENTE uma vez — ordem real verificada por posição relativa no log de operações.
    const probeAt = ops.indexOf('status:s-qwen3.8-flash-next-q8')
    const abortAt = ops.indexOf('abort:s-qwen3.8-flash-next-q8')
    const secondCreateAt = ops.indexOf('create:deepseek-v4-pro')
    expect(probeAt).toBeGreaterThan(-1)
    expect(abortAt).toBeGreaterThan(probeAt) // sonda vem antes do abort preventivo
    expect(secondCreateAt).toBeGreaterThan(abortAt) // abort vem antes do novo createSession

    // (iv) deadline resolvido POR PAR evidenciado pelo AUDIT REAL de uma segunda corrida com a fila zerada:
    // local sob piso de 3h e pago sob o teto configurado — nunca um valor único capturado do config no loop.
    const audits: Array<Record<string, unknown>> = []
    ;(runner as unknown as { config: Record<string, unknown> }).config.onSessionCreated = async (_session: unknown, ctx: Record<string, unknown>) => { audits.push(ctx) }
    api.resetQueue() // reinicia a fila interna do fake; abaixo zera também a variável da implementação custom acima.
    statusIdx = 0
    await runner.start(task(), 'exec-2')
    const localAudit = audits.find(a => a.provider === 'llama-cpu-125b')!
    const paidAudit = audits.filter(a => a.provider === 'deepseek').pop()!
    expect(localAudit.timeoutMs).toBe(LOCAL_FLOOR_MS) // piso local de 3h aplicado ao par llama-* MESMO com config curto
    expect(paidAudit.timeoutMs).toBe(TEST_DEADLINE_MS) // pago mantém EXATAMENTE o configurado (não pisoteado pelo valor do candidato anterior)
  })

  it('(iv): resolução recalculada POR PAR em cadeia mista — local recebe piso ≥3h mesmo com config curto; pagos mantêm exatamente o configurado', async () => {
    const api = makeApi([okCtx, failed429, laneFree, okCtx, okPlan])
    const runner = makeRunner(api, PAIRS_LOCAL_PAID_PAID.slice(0, 2), { modelFailureRecorder: vi.fn(async () => undefined) })
    const budgetSpy = spyBudget(runner)

    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })

    // Uma resolução por candidato — nunca um valor único capturado do config.
    expect(budgetSpy).toHaveBeenCalledTimes(2)
    const resolutions = [PAIRS_LOCAL_PAID_PAID[0], PAIRS_LOCAL_PAID_PAID[1]].map((pair, index) => {
      void pair
      return budgetSpy.mock.results[index]!.value as { budgetMs: number; local: boolean; floored: boolean }
    })
    expect(resolutions[0]).toMatchObject({ local: true, floored: true, budgetMs: LOCAL_FLOOR_MS }) // llama-cpu-125b → piso 3h (independe do teto configurado curto no teste)
    expect(resolutions[1]).toMatchObject({ local: false, floored: false, budgetMs: TEST_DEADLINE_MS }) // deepseek → configurado preservado integralmente (não pisoteado pelo anterior)
  })

  it('(i): parede de tempo (run_timeout) ⇒ break SEM cooldown e SEM 2ª sessão — mesmo após promoção estruturada anterior na MESMA cadeia', async () => {
    // Cadeia paga→paga: o primeiro cai em quota estruturada (promove); o segundo entrega um status
    // falho classificado como RUN_TIMEOUT — parede física instantânea para o catch do runner.
    const api = makeApi([okCtx, failed429, laneFree, okCtx, { isComplete: false, isFailed: true, error: 'Gateway request timed out during sessions.send' }, laneFree])
    const modelFailureRecorder = vi.fn(async () => undefined)
    const runner = makeRunner(api, [PAIRS_LOCAL_PAID_PAID[1], PAIRS_LOCAL_PAID_PAID[2]], { modelFailureRecorder, budgetResumeLimit: 1 })

    await expect(runner.start(task(), 'exec-1')).rejects.toThrow(/parede física|budget/i)

    // Parede de tempo pertence à MESMA sessão (failureSignature.classifyFailureSignature): nunca promoção/cooldown.
    // Recorder só com o 429 estruturado do candidato ANTERIOR; a própria parede não gera novo registro
    // nem abre um TERCEIRO candidato após já ter chegado em gpt-oss via promoção legítima anterior.
    expect(modelFailureRecorder.mock.calls.map(c => c[0])).toEqual(['deepseek-v4-pro'])
    const createdModels = api.createSession.mock.calls.map(([i]) => (i as { model?: string }).model)
    expect(createdModels).toEqual(['deepseek-v4-pro', 'gpt-oss-20b-mxfp4']) // exatamente duas sessões; nada além da cadeia pré-wall
  })

  it('(ii): takeover auto-infligido ⇒ mesmo tratamento da parede — break SEM promoção nem cooldown, assinatura canônica', async () => {
    // Takeover auto-infligido liberado no poll do candidato #2 — mesma regra de parede física.
    const api = makeApi([okCtx, failed429, laneFree, okCtx, { isComplete: false, isFailed: true, error: 'Run falhou: EmbeddedAttemptSessionTakeoverError' }, laneFree])
    const modelFailureRecorder = vi.fn(async () => undefined)
    const runner = makeRunner(api, PAIRS_LOCAL_PAID_PAID.slice(1), { modelFailureRecorder, budgetResumeLimit: 1 })

    await expect(runner.start(task(), 'exec-1')).rejects.toMatchObject({ name: 'AnalystBudgetWallExhaustedError', signature: SESSION_TAKEOVER_SIGNATURE })

    // Takeover não é culpa do provedor seguinte: recorder só com o 429 anterior; sem 3ª sessão.
    expect(modelFailureRecorder.mock.calls.map(c => c[0])).toEqual(['deepseek-v4-pro'])
    expect(api.createSession).toHaveBeenCalledTimes(2)
  })

  it('sonda getSessionStatus ANTES da promoção: laneBusy ⇒ AnalystSessionStillActiveError e NENHUMA 2ª sessão concorrente — mesmo quando a falha era promotora sob candidato local com piso de 3h', async () => {
    const api = makeApi([okCtx, failed429, laneBusyProbe])
    const modelFailureRecorder = vi.fn(async () => undefined)
    const runner = makeRunner(api, PAIRS_LOCAL_PAID_PAID.slice(0, 1), { modelFailureRecorder })

    await expect(runner.start(task(), 'exec-1')).rejects.toThrow(/segue ativa|handoff/i)

    // Lane ocupada na sonda pré-promoção ⇒ jamais abrir/promover/abortar caminho novo: handoff ao reconciliador.
    expect(api.createSession).toHaveBeenCalledTimes(1)
    expect(modelFailureRecorder).not.toHaveBeenCalled()
    expect(api.abortSession).not.toHaveBeenCalled()
  })

  it('cadeia completa de 3 candidatos single-pass (local→pago→pago): Desvio 6 resolvido por par em CADA candidato enquanto o Desvio 5 decide promoção/parede no correto', async () => {
    const api = makeApi([okCtx, failed429, laneFree, okCtx, okPlan])
    const modelFailureRecorder = vi.fn(async () => undefined)
    const runner = makeRunner(api, PAIRS_LOCAL_PAID_PAID as unknown as readonly AnalystChainPair[], { modelFailureRecorder })
    const budgetSpy = spyBudget(runner)

    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })

    // Desvio 5: só a falha estruturada promove; cadeia para no primeiro plano válido (terceiro candidato intocado).
    expect(modelFailureRecorder.mock.calls.map(c => c[0])).toEqual(['qwen3.8-flash-next-q8'])
    expect(api.createSession.mock.calls.map(([i]) => (i as { model?: string }).model)).toEqual(['qwen3.8-flash-next-q8', 'deepseek-v4-pro'])
    // Desvio 6: resolução POR PAR — local recebe piso de 3h mesmo com teto curto; deepseek mantém o configurado.
    expect(budgetSpy).toHaveBeenCalledTimes(2)
    const [localRes, paidRes] = budgetSpy.mock.results.map(r => r.value as { budgetMs: number; local: boolean })
    expect(localRes).toMatchObject({ local: true, budgetMs: LOCAL_FLOOR_MS })
    expect(paidRes).toMatchObject({ local: false, budgetMs: TEST_DEADLINE_MS })
  })
})
