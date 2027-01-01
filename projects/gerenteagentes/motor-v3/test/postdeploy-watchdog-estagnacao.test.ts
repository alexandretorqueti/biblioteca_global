// @vitest-environment node

/**
 * task-p2-1385, subtarefa 2 — Watchdog de estagnação da sessão pós-deploy.
 * Teste unitário puro com fakes in-process (sem gateway/Docker/MySQL real).
 */

import { describe, it, expect, vi } from 'vitest'
import {
  PostDeploySessionWatchdog,
  postdeployWatchdogCorrelationAnchor,
  type StagnationRestartTarget,
} from '../src/monitor/PostDeploySessionWatchdog.js'
import { createPostDeploySessionProbe } from '../src/shared/postDeploySessionProbe.js'

describe('PostDeploySessionWatchdog', () => {
  it('(0) postdeployWatchdogCorrelationAnchor retorna string determinística por batchId', () => {
    const anchorA = postdeployWatchdogCorrelationAnchor('batch-alpha')
    const anchorB = postdeployWatchdogCorrelationAnchor('batch-beta')

    expect(anchorA).toMatch(/^postdeploy-watchdog-/)
    expect(postdeployWatchdogCorrelationAnchor('batch-alpha')).toBe(anchorA)
    expect(anchorB).not.toBe(anchorA)
    expect(anchorB).toBe('postdeploy-watchdog-batch-beta')
  })

  it('(a) tick() com decisão progress renova heartbeat e não dispara restart', async () => {
    const queries: string[] = []
    const fakePool = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql)
        if (sql.includes('SELECT')) {
          return [[{ batch_id: 'batch-1', execution_id: 'postdeploy-batch-1-abc' }]]
        }
        return [{ affectedRows: 1 }]
      }),
    }
    const fakeVerifier: StagnationRestartTarget = {
      evaluateWatchdogStagnation: vi.fn(async () => ({ action: 'progress' as const, reason: 'fp_changed' })),
      restartStagnatedPostDeployBatch: vi.fn(async () => 'restarted' as const),
    }

    const watchdog = new PostDeploySessionWatchdog(fakePool as never, fakeVerifier, { intervalMs: 900_000 })
    expect(watchdog.getIntervalMs()).toBe(900_000)

    await watchdog.tick(1_000)

    expect(fakeVerifier.evaluateWatchdogStagnation).toHaveBeenCalledWith('batch-1', 1_000)
    expect(fakeVerifier.restartStagnatedPostDeployBatch).not.toHaveBeenCalled()
    expect(queries.some(q => q.includes('UPDATE motor_postdeploy_verifications SET heartbeat_at'))).toBe(true)
  })

  it('(b) tick() com decisão stagnant_restart chama restartStagnatedPostDeployBatch', async () => {
    const fakePool = {
      query: vi.fn(async () => [[{ batch_id: 'batch-2', execution_id: 'postdeploy-batch-2-xyz' }]]),
    }
    const decision = { action: 'stagnant_restart' as const, reason: 'sessao_alive_sem_progresso_2_ciclos', consecutiveCyclesWithoutChange: 2 }
    const fakeVerifier: StagnationRestartTarget = {
      evaluateWatchdogStagnation: vi.fn(async () => decision),
      restartStagnatedPostDeployBatch: vi.fn(async () => 'restarted' as const),
    }

    const watchdog = new PostDeploySessionWatchdog(fakePool as never, fakeVerifier)
    await watchdog.tick(2_000)

    expect(fakeVerifier.evaluateWatchdogStagnation).toHaveBeenCalledWith('batch-2', 2_000)
    expect(fakeVerifier.restartStagnatedPostDeployBatch).toHaveBeenCalledWith('batch-2', decision)
  })

  it('(c) tick() com decisão noop não toca heartbeat nem reinicia', async () => {
    const queries: string[] = []
    const fakePool = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql)
        return [[{ batch_id: 'batch-3', execution_id: 'postdeploy-batch-3-111' }]]
      }),
    }
    const fakeVerifier: StagnationRestartTarget = {
      evaluateWatchdogStagnation: vi.fn(async () => ({ action: 'noop' as const, reason: 'status_unknown' })),
      restartStagnatedPostDeployBatch: vi.fn(async () => 'skipped' as const),
    }

    const watchdog = new PostDeploySessionWatchdog(fakePool as never, fakeVerifier)
    await watchdog.tick(3_000)

    expect(fakeVerifier.restartStagnatedPostDeployBatch).not.toHaveBeenCalled()
    expect(queries.some(q => q.includes('UPDATE'))).toBe(false)
  })
})

describe('postDeploySessionProbe - fingerprint exposure', () => {
  it('(d) sonda alive inclui activityFingerprint quando presente no describe', async () => {
    const fakeConsoleApi = {
      getSessionStatus: async () => ({
        laneBusy: true,
        activity: { fingerprint: 'fp-abc123-def456' },
      }),
    }
    const probe = createPostDeploySessionProbe({ consoleApi: fakeConsoleApi as never })
    const result = await probe.probe({ sessionId: '', sessionKey: 'sk-test-key', agentId: 'test-agent' })

    expect(result.status).toBe('alive')
    expect(result.activityFingerprint).toBe('fp-abc123-def456')
  })

  it('(e) sonda done sem sinal de run ativo retorna activityFingerprint null', async () => {
    const fakeConsoleApi = {
      getSessionStatus: async () => ({
        isComplete: true,
        isFailed: false,
        laneBusy: false,
        lastResponse: '',
      }),
    }
    const probe = createPostDeploySessionProbe({ consoleApi: fakeConsoleApi as never })
    const result = await probe.probe({ sessionId: '', sessionKey: 'sk-done-key', agentId: 'test-agent' })

    expect(['done', 'dead']).toContain(result.status)
    expect(result.activityFingerprint).toBeNull()
  })
})
