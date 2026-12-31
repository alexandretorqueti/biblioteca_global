// @vitest-environment node
// ---------------------------------------------------------------------------
// Subtarefa 4 da tarefa task-p2-1439 ("Fantasmas A — Desvios 2+3"): TESTE DE
// INTEGRAÇÃO com fixture ÚNICA alimentando os detectores compartilhados com os
// TEXTOS CRUS dos incidentes reais (sem paráfrase), mais a verificação do rastro
// de auditoria (log estruturado + assinatura persistida em motor_agent_sessions)
// para cada ramo novo do WorkerLauncher (continuação / handoff).
//
// Detectadores cobertos por texto: isSessionTakeoverError · isLaneBusySelfInflictedText
// (matcher ampliado, desvio 4) · isRecoverableRunInterruptionError (whitelist
// invertida, desvio 5) · classifyFailureSignature. Para CADA caso o teste assere:
// detector esperado + ramo esperado (continuação/handoff/nenhum) + AUSÊNCIA de
// promoção de modelo e AUSÊNCIA de cooldown (desvio 7). O rastro de auditoria é
// asserido duas vezes por ramo: no logger estruturado do launcher e na linha de
// `motor_agent_sessions.last_failure_signature` via `BaselinePreflightRecovery.onFailureSignaturePersist`
// (dub do pool — nenhum servidor MySQL é alcançado; a asserção recai sobre o
// SQL/params emitidos, que é o contrato da coluna varchar(40)).
// Fixture única re-exportada da suíte irmã unitária (`run-interruption-signature-unit.test.js`) —
// mesma origem, sem duplicar os textos crus.
// ---------------------------------------------------------------------------
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../src/primitives/index.js', () => ({
  createSession: { handler: vi.fn() },
  sendMessage: { handler: vi.fn() },
  waitForCompletion: { handler: vi.fn() },
  parseReply: { handler: vi.fn() },
  verifyGit: { handler: vi.fn() },
  runBuild: { handler: vi.fn() },
}))

import type { Pool } from 'mysql2/promise'
import { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import { BaselinePreflightRecovery } from '../src/testing/BaselinePreflightRecovery.js'
import type { PrimitiveContext } from '../src/primitives/types.js'
import {
  classifyFailureSignature,
  isSessionTakeoverError,
  isLaneBusySelfInflictedText,
  isRecoverableRunInterruptionError,
  isBudgetFailureSignature,
  hasProvenProviderFailureEvidence,
  RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT,
} from '../src/shared/failureSignature.js'
// Fixture ÚNICA — mesma origem da suíte unitária irmã (textos crus dos incidentes,
// sem paráfrase). Importar o módulo mantém "fixture única" entre as subtarefas 1 e 4.
import { INCIDENTES_FANTASMA_A } from './run-interruption-signature-unit.test.js'

const I = INCIDENTES_FANTASMA_A
const PAREDE = RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT // 'run_interrupted_with_partial_output'

// ---------------------------------------------------------------------------
// Seção 1 — matriz fixture × detectores (fonte única compartilhada)
// ---------------------------------------------------------------------------
describe('Fantasmas A/4 — fixture única × três detectores (matriz por incidente)', () => {
  type Caso = {
    nome: string
    texto: string
    takeover: boolean
    laneBusy: boolean
    recuperavel: boolean
    assinatura: 'run_interrupted_with_partial_output' | 'unknown'
    ramo: 'handoff' | 'continuação'
  }

  const CASOS: Caso[] = [
    {
      // 914/915 (task-p2-1428): takeover reportado dentro de "Run falhou:" — a 915
      // abriu 1s depois com outro modelo. Ramo correto: HANDOFF, sem promoção.
      nome: 'sessão 914 — run falhou com takeover',
      texto: I.SESSAO_914_RUN_FALHOU,
      takeover: true, laneBusy: true, recuperavel: true,
      assinatura: PAREDE, ramo: 'handoff',
    },
    {
      // syncfix-9 (sub 2531 / bloqueio 5456): digital crua do log do Gateway.
      nome: 'syncfix-9 — log do gateway (lock released)',
      texto: I.GATEWAY_TAKEOVER_LOG,
      takeover: true, laneBusy: true, recuperavel: true,
      assinatura: PAREDE, ramo: 'handoff',
    },
    {
      // syncfix-9 — variante lane error com uuid do arquivo de sessão.
      nome: 'syncfix-9 — lane task error',
      texto: I.GATEWAY_LANE_ERROR_LOG,
      takeover: true, laneBusy: true, recuperavel: true,
      assinatura: PAREDE, ramo: 'handoff',
    },
    {
      // syncfix-9 — marca canônica do guard de adiamento (desvio 4, ampliação).
      nome: 'syncfix-9 — guard de lane busy (deferred)',
      texto: I.SYNC9_DEFERRED,
      takeover: false, laneBusy: true, recuperavel: true,
      assinatura: PAREDE, ramo: 'handoff',
    },
    {
      // Cooldown #142 (subs 2515/2524): SESSION_FAILED sintético com texto parcial.
      // A causa raiz é o fallback do ConsoleHttpApi (desvio 1, subtarefa 2): o
      // classifier NÃO reclassifica o texto pré-fallback (postura documentada na
      // suíte irmã), mas o detector de interrupção recuperável (desvio 5) o trata
      // como continuação e o gate de cooldown (desvio 7) recusa prová-lo.
      nome: 'cooldown #142 — SESSION_FAILED com saída parcial',
      texto: I.COOLDOWN_142,
      takeover: false, laneBusy: false, recuperavel: true,
      assinatura: 'unknown', ramo: 'continuação',
    },
    {
      // Família syncfix/1137: status terminal sem evidência de provedor.
      nome: 'console status failed sem evidência',
      texto: I.CONSOLE_STATUS_FAILED,
      takeover: false, laneBusy: false, recuperavel: true,
      assinatura: 'unknown', ramo: 'continuação',
    },
  ]

  for (const c of CASOS) {
    it(`${c.nome}: detectores + assinatura + ausência de prova de provider`, () => {
      expect(isSessionTakeoverError(new Error(c.texto))).toBe(c.takeover)
      expect(isLaneBusySelfInflictedText(c.texto)).toBe(c.laneBusy)
      expect(isRecoverableRunInterruptionError(c.texto)).toBe(c.recuperavel)
      const sig = classifyFailureSignature({ text: c.texto })
      expect(sig).toBe(c.assinatura)
      if (c.assinatura === PAREDE) expect(isBudgetFailureSignature(sig)).toBe(true)
      // Desvio 7: NENHUM texto de incidente pode autorizar cooldown.
      expect(hasProvenProviderFailureEvidence(c.texto)).toBe(false)
      // Coerência de ramo: handoff exige parede de takeover/lane; continuação exige
      // interrupção recuperável sem prova de provedor.
      if (c.ramo === 'handoff') expect(isLaneBusySelfInflictedText(c.texto)).toBe(true)
      if (c.ramo === 'continuação') expect(isRecoverableRunInterruptionError(c.texto)).toBe(true)
    })
  }

  it('nenhum texto cru da fixture carrega evidência comprovada de provedor (cooldown vedado a todos)', () => {
    for (const texto of Object.values(I)) {
      expect(hasProvenProviderFailureEvidence(texto)).toBe(false)
    }
  })

  it('round-trip rotula→conta: o token emitido pelo desvio 1 é a parede conhecida pelo classifier', () => {
    // Quem rotula (ConsoleHttpApi, `lastRunError: 'run_interrupted_with_partial_output'`)
    // e quem conta (classifier/cooldown) compartilham o MESMO literal (c6e66bd7).
    expect(classifyFailureSignature({ text: PAREDE })).toBe(PAREDE)
    expect(isBudgetFailureSignature(PAREDE)).toBe(true)
    // O formato com sufixo de evidência parcial (subtarefa 2) também classifica.
    expect(classifyFailureSignature({
      text: `${PAREDE}: Fix aplicado nas duas ocorrências. Agora validação`,
    })).toBe(PAREDE)
  })
})

// ---------------------------------------------------------------------------
// Seção 2 — WorkerLauncher: ramos reais DEV/Monitor (handoff/continuação) com
// os textos crus, sem consumo de tentativa, sem cooldown e SEM promover modelo,
// com rastro de auditoria (log estruturado + assinatura persistida).
// ---------------------------------------------------------------------------
describe('Fantasmas A/4 — WorkerLauncher: handoff/continuação com os textos crus (DEV/Monitor)', () => {
  let mocks: Record<string, { handler: ReturnType<typeof vi.fn> }>
  let mockContext: PrimitiveContext
  let onModelFailure: ReturnType<typeof vi.fn>
  let persist: ReturnType<typeof vi.fn>
  let loggerWarn: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks = await import('../src/primitives/index.js')
    onModelFailure = vi.fn().mockResolvedValue(undefined)
    persist = vi.fn()
    loggerWarn = vi.fn()

    let seq = 0
    mocks.createSession.handler.mockImplementation(async (ctx: PrimitiveContext) => {
      seq++
      ctx.sessionId = `runtime-${seq}`
      ctx.sessionKey = `dev-key-${seq}`
      return { success: true }
    })
    mocks.sendMessage.handler.mockResolvedValue({ success: true })
    mocks.parseReply.handler.mockImplementation(async (_ctx, params: { response: string }) => ({
      success: true,
      data: { hasDoneMarker: /::DONE::/.test(params.response ?? ''), response: params.response },
    }))
    mocks.verifyGit.handler.mockResolvedValue({ success: true, data: { hasChanges: true } })
    mocks.runBuild.handler.mockResolvedValue({ success: true, data: { passed: true } })

    mockContext = {
      taskId: 'task-p2-1428',
      databaseTaskId: 1428,
      subtaskId: 2558,
      executionId: 'exec-1439-4',
      generation: 1,
      sessionKind: 'dev' as const,
      projectSlug: 'gerenteagentes',
      repoPath: '/repo',
      worktreePath: '/wt',
      branchName: 'motor-v2/task-p2-1439/2558/a1',
      agentId: 'developer',
      db: {},
      logger: { info: vi.fn(), warn: loggerWarn, error: vi.fn() },
      onFailureSignaturePersist: persist,
    } as unknown as PrimitiveContext
  })

  function buildLauncher(overrides: Record<string, unknown> = {}) {
    return new WorkerLauncher({
      maxAttempts: 3,
      timeoutMs: 1000,
      sandboxRoot: '/tmp/sandbox',
      ...overrides,
    })
  }

  it('914 takeover no run em DEV: HANDOFF ao reconciliador — sem cooldown, sem promoção, com rastro', async () => {
    mocks.waitForCompletion.handler.mockResolvedValue({ success: false, error: I.SESSAO_914_RUN_FALHOU })

    const result = await buildLauncher({ handoffSessionOnTimeout: true })
      .executeTask(mockContext, 'Implementar continuação', ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(false)
    expect(result.sessionHandedOff).toBe(true) // ramo: handoff (desvio 6b)
    expect(result.laneBusySelfInflicted?.error).toContain('EmbeddedAttemptSessionTakeoverError')
    expect(onModelFailure).not.toHaveBeenCalled() // desvio 7: sem cooldown
    expect(mockContext.generation).toBe(1) // sem promoção pela cadeia
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1) // 914/915: nenhuma sessão concorrente
    expect((result.failures ?? []).length).toBe(0) // tentativa estornada
    // Rastro de auditoria — assinatura persistida no ramo handoff (desvio 6f):
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({
      branch: 'handoff',
      signature: PAREDE,
      sessionKey: 'dev-key-1',
    }))
    // Rastro estruturado no logger da execução (investigação não parte cega):
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('lane ocupada/takeover'),
      expect.objectContaining({ signature: PAREDE, handedOff: true, kind: 'dev' }),
    )
  })

  it('syncfix-9 lane-busy na INJEÇÃO de contexto em DEV (não só baseline_fix): handoff sem consumo de tentativa', async () => {
    // Auditoria obrigatória do desvio 6: o ramo lane-busy pós-injeção vale para
    // DEV/Monitor — nenhum ramo pós-adiamento pode assumir kind==='baseline_fix'.
    // Prompt com contexto longo para exercitar o passo 2 (injeção) do launcher.
    mocks.sendMessage.handler
      .mockResolvedValueOnce({ success: false, error: I.SYNC9_DEFERRED })
      .mockResolvedValue({ success: true })

    const result = await buildLauncher({ handoffSessionOnTimeout: true })
      .executeTask(
        mockContext,
        { header: 'Continuar syncfix', context: 'Contexto da subtarefa 2531: bloqueio 5456, reentrega em dobro.' },
        ['m-a', 'm-b'],
        onModelFailure,
      )

    expect(result.success).toBe(false)
    expect(result.laneBusySelfInflicted?.error).toContain('[LANE_BUSY_DEFERRED]')
    expect(onModelFailure).not.toHaveBeenCalled() // sem cooldown
    expect(mockContext.generation).toBe(1) // sem promoção
    expect(mocks.waitForCompletion.handler).not.toHaveBeenCalled() // não abriu run sobre lane ocupada
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({
      branch: 'handoff', signature: PAREDE,
    }))
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('Parede auto-infligida pós-injeção'),
      expect.objectContaining({ signature: PAREDE, kind: 'dev' }),
    )
  })

  it('syncfix-9 lane-busy no ENVIO do comando em DEV: mesmo handoff (branch pós-envio)', async () => {
    mocks.sendMessage.handler.mockResolvedValue({ success: false, error: I.SYNC9_DEFERRED })

    const result = await buildLauncher({ handoffSessionOnTimeout: true })
      .executeTask(mockContext, 'Continuar syncfix', ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(false)
    expect(result.laneBusySelfInflicted?.error).toContain('[LANE_BUSY_DEFERRED]')
    expect(onModelFailure).not.toHaveBeenCalled()
    expect(mockContext.generation).toBe(1)
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ branch: 'handoff', signature: PAREDE }))
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('Parede auto-infligida pós-envio'),
      expect.objectContaining({ signature: PAREDE, kind: 'dev' }),
    )
  })

  it('Cooldown #142 — interrupção com saída parcial no run em Monitor (sem handoff): CONTINUAÇÃO na MESMA sessão antes de escalar', async () => {
    // Sinal do incidente PÓS-desvio 1: o ConsoleHttpApi corrigido (subtarefa 2) já
    // NÃO sintetiza `SESSION_FAILED:` — devolve a parede nomeada carregando o MESMO
    // texto parcial cru do incidente (substring preservado da fixture).
    mockContext.sessionKind = 'monitor' as const
    const sinalPosDesvio1 = `Run falhou: ${PAREDE}: ${I.COOLDOWN_142.split('SESSION_FAILED: ')[1]}`
    mocks.waitForCompletion.handler
      .mockResolvedValueOnce({ success: false, error: sinalPosDesvio1 })
      .mockResolvedValueOnce({ success: true, data: { response: 'Validação concluída. ::DONE::' } })

    const result = await buildLauncher({ handoffSessionOnTimeout: false })
      .executeTask(mockContext, 'Monitorar deploy', ['m-a', 'm-b'], onModelFailure)

    expect(result.success).toBe(true)
    expect(result.model).toBe('m-a') // sem promoção de modelo (desvio 6c)
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1) // mesma sessão
    expect(onModelFailure).not.toHaveBeenCalled() // sem cooldown
    const continuation = mocks.sendMessage.handler.mock.calls[1][1] as { message: string }
    expect(continuation.message).toContain('git status/diff') // remediação da parede ensinada no nudge
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({
      branch: 'continuation', signature: PAREDE, sessionKey: 'dev-key-1',
    }))
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('Interrupção sem erro de provedor; continuação na MESMA sessão'),
      expect.objectContaining({ signature: PAREDE, kind: 'monitor' }),
    )
  })

  it('Cooldown #142 texto cru (fonte pré-correção) como falha de ENVIO: cadeia pode andar, mas cooldown jamais (desvio 7)', async () => {
    // recordModelFailure só chama o callback com evidência COMPROVADA de provider;
    // SESSION_FAILED genérico é o fallback sintético — nunca prova (a regex antiga
    // entrava em cooldown por ele: foi exatamente o cooldown #142).
    mocks.sendMessage.handler
      .mockResolvedValueOnce({ success: false, error: I.COOLDOWN_142 })
      .mockResolvedValue({ success: true })
    mocks.waitForCompletion.handler
      .mockResolvedValue({ success: true, data: { response: 'Ok. ::DONE::' } })

    const result = await buildLauncher({ handoffSessionOnTimeout: true, maxAttempts: 2 })
      .executeTask(mockContext, 'Execução qualquer', ['m-a', 'm-b'], onModelFailure)

    expect(onModelFailure).not.toHaveBeenCalled() // em NENHUM ramo o SESSION_FAILED gerou cooldown
    expect(result.success).toBe(true)
    expect(mockContext.generation).toBeGreaterThan(1) // unknown ≠ parede: cadeia avançou sem cooldown
  })

  it('takeover no run em Monitor (sem handoffSessionOnTimeout): handoff do sinal dedicado sem 2ª sessão e sem cooldown', async () => {
    // Não-regressão da classe 914/915: o takeover NUNCA abre sessão concorrente em
    // outro modelo — devolve o sinal dedicado para o consumidor level-triggered.
    mockContext.sessionKind = 'monitor' as const
    mocks.waitForCompletion.handler.mockResolvedValue({ success: false, error: I.GATEWAY_TAKEOVER_LOG })

    const result = await buildLauncher({ handoffSessionOnTimeout: false })
      .executeTask(mockContext, 'Monitorar', ['m-a', 'm-b'], onModelFailure)

    expect(result.laneBusySelfInflicted?.error).toContain('session file changed while embedded prompt lock was released')
    expect(onModelFailure).not.toHaveBeenCalled()
    expect(mockContext.generation).toBe(1)
    expect(mocks.createSession.handler).toHaveBeenCalledTimes(1) // sem 2ª sessão concorrente (914/915)
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ branch: 'handoff', signature: PAREDE }))
  })
})

// ---------------------------------------------------------------------------
// Seção 3 — rastro em motor_agent_sessions: o callback real do repositório
// (BaselinePreflightRecovery.onFailureSignaturePersist) emite o UPDATE correto
// na coluna varchar(40) com a assinatura da parede — dub do pool, sem servidor.
// ---------------------------------------------------------------------------
describe('Fantasmas A/4 — assinatura gravada em motor_agent_sessions (repositório real, dub do pool)', () => {
  function makeRecovery(poolQuery: ReturnType<typeof vi.fn>) {
    const pool = { query: poolQuery } as unknown as Pool
    return new BaselinePreflightRecovery(
      pool,
      { executeTask: vi.fn() } as unknown as WorkerLauncher,
      {},
      {},
      {} as never,
    )
  }
  const flush = () => new Promise(resolve => setImmediate(resolve))

  it('ramo handoff: UPDATE motor_agent_sessions SET last_failure_signature = parede canônica pela session_key', async () => {
    const query = vi.fn().mockResolvedValue([{ affectedRows: 1 }])
    const rec = makeRecovery(query)

    rec.onFailureSignaturePersist({
      sessionId: 'runtime-1',
      sessionKey: 'dev-key-1',
      agentId: 'developer',
      branch: 'handoff',
      signature: PAREDE,
      reason: 'takeover/lane-busy no run (run interrompido sem erro explícito de provedor (saída parcial))',
    })
    await flush()

    expect(query).toHaveBeenCalledTimes(1)
    const [sql, params] = query.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('UPDATE motor_agent_sessions')
    expect(sql).toContain('last_failure_signature=?')
    expect(sql).toContain("session_key=? AND status='active'")
    expect(params[0]).toBe(PAREDE)
    expect(Buffer.byteLength(String(params[0]), 'utf8')).toBeLessThanOrEqual(40) // varchar(40) em bytes
    expect(params[1]).toBe('dev-key-1')
  })

  it('ramo continuation: mesma parede persistida; falha do pool NUNCA vira falha de execução (melhor esforço)', async () => {
    const query = vi.fn().mockRejectedValue(new Error('ER_LOCK_WAIT_TIMEOUT'))
    const rec = makeRecovery(query)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect(() => rec.onFailureSignaturePersist({
      sessionKey: 'dev-key-2',
      branch: 'continuation',
      signature: PAREDE,
      reason: 'continuação na mesma sessão',
    })).not.toThrow()
    await flush()

    expect(query).toHaveBeenCalledTimes(1)
    const [, params] = query.mock.calls[0] as [string, unknown[]]
    expect(params[0]).toBe(PAREDE)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Falha ao persistir assinatura'),
      expect.objectContaining({ branch: 'continuation' }),
    )
    warn.mockRestore()
  })

  it('sem pool ou sem sessionKey: nada é gravado (auditoria não polui com linhas órfãs)', async () => {
    const query = vi.fn()
    const rec = makeRecovery(query)
    rec.onFailureSignaturePersist({ branch: 'handoff', signature: PAREDE, reason: 'x' }) // sem sessionKey
    await flush()
    expect(query).not.toHaveBeenCalled()

    const recNoPool = makeRecovery(query)
    ;(recNoPool as unknown as { pool: unknown }).pool = null
    recNoPool.onFailureSignaturePersist({ sessionKey: 'k', branch: 'continuation', signature: PAREDE, reason: 'x' })
    await flush()
    expect(query).not.toHaveBeenCalled()
  })
})
