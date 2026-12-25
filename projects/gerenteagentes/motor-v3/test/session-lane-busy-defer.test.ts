// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import * as primitives from '../src/primitives/session.js'
const sendMessagePrimitive = (context: PrimitiveContext, params?: Record<string, unknown>) =>
  primitives.sendMessage.handler(context, params)
const { sendFeedback } = primitives
import type { PrimitiveContext } from '../src/primitives/types.js'

/**
 * Tarefa baseline-fix-sessao-por-execucao-1 (subtarefa 2 / bloqueio 5373):
 * briefing injetado em sessão com run ativo (`hasActiveRun === true`, exposto
 * pelo describe como `laneBusy`) aborta o trabalho sadio e vira falha auto-
 * infligida que consome tentativa da cadeia. Correção (c): NUNCA injetar em
 * laneBusy — o envio fica DIFERIDO (`success=false` + data.deferredLaneBusy),
 * sem fechar a sessão e sem registrar falha; quem retomou reavalia level-
 * triggered no próximo ciclo/wake (precedente `analysis_recovery_deferred_
 * lane_busy` do AnalysisSessionRecoveryReconciler). Consulta de status não é um
 * gate novo: só o sinal POSITIVO adia (fail-open histórico preservado para os
 * caminhos dev/monitor/review).
 */

const baseLogger = () => ({ info: vi.fn(), warn: vi.fn() })

const buildContext = (overrides: Record<string, unknown>): PrimitiveContext => ({
  taskId: 'task-1268',
  databaseTaskId: 1268,
  subtaskId: 2366,
  executionId: 'exec-900',
  generation: 1,
  sessionKind: 'baseline_fix' as const,
  projectSlug: 'globalcockpit',
  repoPath: '/repo',
  worktreePath: '/wt',
  branchName: 'integration',
  agentId: 'dev-agent',
  db: {},
  sessionId: 'rt-baseline-fix-1',
  logger: baseLogger(),
  ...overrides,
} as unknown as PrimitiveContext)

describe('send_message/send_feedback — briefing adiado quando a lane está ocupada', () => {
  it('adiia o envio quando getSessionStatus reporta laneBusy=true (sem injetar)', async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined)
    const context = buildContext({ consoleApi: { sendMessage, getSessionStatus: vi.fn().mockResolvedValue({ isComplete: false, laneBusy: true }) } })

    const result = await sendMessagePrimitive(context, { message: 'briefing de correção' })

    expect(result.success).toBe(false)
    expect(result.data?.deferredLaneBusy).toBe(true)
    expect(sendMessage).not.toHaveBeenCalled() // nenhuma injeção em run ativo
    expect((context.logger as any)?.warn).toHaveBeenCalledWith(
      'Briefing/mensagem adiados por lane ocupada',
      expect.objectContaining({ reason: 'lane_busy', subtaskId: 2366 }),
    )
  })

  it('injeta normalmente quando a lane está livre (comportamento preservado)', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const context = buildContext({ consoleApi: { sendMessage: send, getSessionStatus: vi.fn().mockResolvedValue({ isComplete: false }) } })

    const result = await sendMessagePrimitive(context, { message: 'briefing inicial' })

    expect(result.success).toBe(true)
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'rt-baseline-fix-1', message: 'briefing inicial' }))
  })

  it('não fecha sessão nem registra falha no caminho do adiamento (reavalia level-triggered)', async () => {
    const closeSession = vi.fn()
    const recordFailure = vi.fn()
    const send = vi.fn()
    const context = buildContext({ consoleApi: { sendMessage: send, getSessionStatus: vi.fn().mockResolvedValue({ laneBusy: true }), closeSession, recordModelFailure: recordFailure } as never })

    const result = await sendMessagePrimitive(context, { message: 'x'.repeat(50) })

    expect(result.success).toBe(false) // diferido ≠ sucesso silencioso; sem efeito colateral
    expect(closeSession).not.toHaveBeenCalled()
    expect(recordFailure).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('consulta de status indisponível NÃO bloqueia o envio (fail-open histórico)', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const context = buildContext({ consoleApi: { sendMessage: send, getSessionStatus: vi.fn().mockRejectedValue(new Error('Console HTTP 503')) } })

    const result = await sendMessagePrimitive(context, { message: 'briefing' })

    expect(result.success).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('consoleApi sem getSessionStatus mantém o fluxo antigo (dev/monitor inalterados)', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const context = buildContext({ consoleApi: { sendMessage: send } as any })

    const result = await sendMessagePrimitive(context, { message: 'briefing' })

    expect(result.success).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('send_feedback aplica o mesmo guard de laneBusy', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const context = buildContext({ consoleApi: { sendMessage: send, getSessionStatus: vi.fn().mockResolvedValue({ laneBusy: true }) } })

    const result = await sendFeedback.handler(context, { feedback: 'corrija X' })

    expect(result.success).toBe(false)
    expect(result.data?.deferredLaneBusy).toBe(true)
    expect(send).not.toHaveBeenCalled() // feedback também não entra em run ativo
  })

  it('sem sessionId o contrato original falha antes de qualquer envio (inalterado)', async () => {
    const send = vi.fn()
    const statusFor = vi.fn().mockResolvedValue({ isComplete: false, laneBusy: true })
    const context = buildContext({ consoleApi: { sendMessage: send, getSessionStatus: statusFor } })
    delete (context as Partial<PrimitiveContext>).sessionId

    const result = await sendMessagePrimitive(context, { message: 'briefing' })

    // O guard não cria um caminho novo: sem sessão no contexto a primitiva já
    // falhava por contrato ('Console API ou sessionId não disponível') e nada é enviado.
    expect(result.success).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })
})

