// @vitest-environment node
/**
 * Bloqueio 5427 (task-p2-1401, analysis_failed): o Antigravity Bridge responde
 * "Individual quota reached ... Resets in Nm" na fase `context` (a mensagem de
 * erro chega no lugar do ack CONTEXTO_RECEBIDO) e o `isModelUnavailable` do
 * ConsoleAnalystRunner não reconhecia essa assinatura de quota → o modelo
 * gemini-pro-orchestrator-neon NUNCA entrava em motor_model_cooldown e a
 * cadeia ANALYST (1º alibaba saturado → 2º antigravity) caía sempre nele,
 * queimando 3 tentativas e virando bloqueio analysis_failed.
 */
import { describe, expect, it, vi } from 'vitest'
import { ConsoleAnalystRunner } from '../src/analysis/ConsoleAnalystRunner.js'
import type { TaskSnapshot } from '../src/coordinator/TaskCoordinator.js'

const QUOTA_REPLY = '\n\n[Erro Antigravity Bridge]: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 57m39s.'
const PLAN = JSON.stringify({
  subtarefas: [{ seq: 1, titulo: 'Corrigir', scope: 'Escopo', acceptance_criteria: ['OK'], deliverables: ['Código'], requirements_covered: ['REQ-1'], depends_on: [] }],
  requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement_id: 'REQ-1', subtasks: [1] }],
})

function task(): TaskSnapshot {
  return {
    taskId: 'task-p2-1401', title: 'Configuração para análise pós deploy', description: 'x', taskType: 'desenvolvimento',
    agentId: 'agent-1', projectSlug: 'gerenteagentes', repoPath: '/repo', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0,
  }
}

describe('bloqueio 5427 — quota do Antigravity Bridge reconhecida como modelo indisponível', () => {
  it('isModelUnavailable reconhece a mensagem do bridge na fase context', () => {
    const runner = new ConsoleAnalystRunner(
      { createSession: async () => ({ sessionId: 's', sessionKey: 'k', agentId: 'a' }), sendMessage: async () => {}, getSessionStatus: async () => ({ isComplete: true, lastResponse: 'ok' }) },
      { timeoutMs: 1000, pollIntervalMs: 50 },
    )
    const isModelUnavailable = (runner as unknown as { isModelUnavailable: (e: Error) => boolean }).isModelUnavailable.bind(runner)
    expect(isModelUnavailable(new Error(`Analista não confirmou o bloco 1/1: resposta recebida: ${QUOTA_REPLY}`))).toBe(true)
    expect(isModelUnavailable(new Error('Analista não confirmou o bloco 1/1'))).toBe(false)
  })

  it('quota na fase context registra cooldown e o fallback conclui a análise no modelo seguinte', async () => {
    const consoleApi = {
      createSession: vi.fn(async (opts: { model?: string }) => ({ sessionId: opts.model === 'flaky' ? 's-flaky' : 's-saudavel', sessionKey: 'k', agentId: 'a' })),
      sendMessage: vi.fn(async () => {}),
      getSessionStatus: vi.fn()
        .mockResolvedValueOnce({ isComplete: true, lastResponse: QUOTA_REPLY }) // flaky #1
        .mockResolvedValueOnce({ isComplete: true, lastResponse: QUOTA_REPLY }) // flaky #2 (após correção)
        // Subtarefa 3 (5d): sonda laneBusy ANTES da promoção — sessão do candidato
        // flaky já morta (não-ativa), então o próximo candidato pode abrir.
        .mockResolvedValueOnce({ isComplete: false, laneBusy: false })
        .mockResolvedValueOnce({ isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' }) // saudavel
        .mockResolvedValueOnce({ isComplete: true, lastResponse: PLAN }),
    }
    const modelFailureRecorder = vi.fn(async () => undefined)
    const runner = new ConsoleAnalystRunner(consoleApi, {
      workspacePreflight: false,
      pollIntervalMs: 0,
      modelChainResolver: async () => ['flaky', 'saudavel'],
      modelFailureRecorder,
      promptResolver: { resolve: async () => ({ text: 'prompt', contractText: 'JSON', contractSchema: undefined }) },
    })

    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(modelFailureRecorder).toHaveBeenCalledTimes(1)
    expect(modelFailureRecorder.mock.calls[0][0]).toBe('flaky')
    expect(consoleApi.createSession).toHaveBeenCalledTimes(2)
    expect(consoleApi.createSession.mock.calls[1][0]).toEqual(expect.objectContaining({ model: 'saudavel' }))
  })
})
