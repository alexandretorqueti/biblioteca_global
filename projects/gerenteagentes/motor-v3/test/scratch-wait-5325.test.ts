// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SCRATCH_WAIT_DEFAULT_MS,
  SCRATCH_WAIT_INTERVAL_MS,
  SCRATCH_WAIT_MAX_MS,
  ScratchWaitExhaustedError,
  acquireScratchWithWait,
  resolveScratchWaitPlan,
} from './mysql-regression-support.js'

/**
 * Incidente 2026-12-16 (task-p2-1298, bloqueio 5325): dois gates de tarefa
 * paralelos (post_dev 2877 + pre_deploy 2878, 48 cores) somaram demanda > 36 no
 * pool `motor_v3_scratch<1 char>` e o helper do bloqueio 5320 FALHAVA ALTO no
 * ato — 5 suítes morreram em beforeAll ("Hook timed out"/"36 nomes ocupados")
 * e o gate pre_deploy derrubou o deploy. A correção transforma contenção
 * transitória em ESPERA nivelada (slots de arquivo-teste vivem segundos).
 * Estas regressões cobrem o mecanismo de forma determinística (sem MySQL).
 */

describe('resolveScratchWaitPlan — orçamento de espera', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('default sem env nem override: 20s com intervalo de 500ms', () => {
    vi.unstubAllEnvs()
    expect(resolveScratchWaitPlan()).toEqual({
      budgetMs: SCRATCH_WAIT_DEFAULT_MS,
      intervalMs: SCRATCH_WAIT_INTERVAL_MS,
    })
    expect(SCRATCH_WAIT_DEFAULT_MS).toBe(20_000)
  })

  it('env MOTOR_SCRATCH_WAIT_MS sobrescreve o default', () => {
    vi.stubEnv('MOTOR_SCRATCH_WAIT_MS', '5000')
    expect(resolveScratchWaitPlan().budgetMs).toBe(5000)
  })

  it('override explícito vence o env (e 0 desliga a espera)', () => {
    vi.stubEnv('MOTOR_SCRATCH_WAIT_MS', '5000')
    expect(resolveScratchWaitPlan(0).budgetMs).toBe(0)
    expect(resolveScratchWaitPlan(1500).budgetMs).toBe(1500)
  })

  it('clampa ao teto (120s) e a negativos viram 0; valor inválido cai no default', () => {
    expect(resolveScratchWaitPlan(SCRATCH_WAIT_MAX_MS + 999_999).budgetMs).toBe(SCRATCH_WAIT_MAX_MS)
    expect(resolveScratchWaitPlan(-5).budgetMs).toBe(0)
    vi.stubEnv('MOTOR_SCRATCH_WAIT_MS', 'abc')
    expect(resolveScratchWaitPlan().budgetMs).toBe(SCRATCH_WAIT_DEFAULT_MS)
  })
})

describe('acquireScratchWithWait — espera nivelada por slot', () => {
  it('slot livre na primeira tentativa: zero esperas', async () => {
    const sleeps: number[] = []
    const value = await acquireScratchWithWait(
      async () => 'motor_v3_scratchq',
      { budgetMs: 20_000, intervalMs: 500 },
      { sleep: async (ms) => { sleeps.push(ms) }, now: () => 0 },
    )
    expect(value).toBe('motor_v3_scratchq')
    expect(sleeps).toEqual([])
  })

  it('contenção transitória: espera e adquire quando o slot libera', async () => {
    let agora = 1000
    let tentativas = 0
    const sleeps: number[] = []
    const value = await acquireScratchWithWait<string>(
      async () => {
        tentativas += 1
        return tentativas >= 4 ? 'motor_v3_scratchz' : null
      },
      { budgetMs: 20_000, intervalMs: 500 },
      {
        sleep: async (ms) => { sleeps.push(ms); agora += ms },
        now: () => agora,
      },
    )
    expect(value).toBe('motor_v3_scratchz')
    expect(tentativas).toBe(4)
    expect(sleeps).toEqual([500, 500, 500])
  })

  it('pool vivo inesgotável dentro do orçamento: ScratchWaitExhaustedError com métricas', async () => {
    let agora = 0
    const tentativas = await (async () => {
      let n = 0
      const promise = acquireScratchWithWait<string>(
        async () => { n += 1; return null },
        { budgetMs: 1000, intervalMs: 100 },
        { sleep: async (ms) => { agora += ms }, now: () => agora },
      )
      await expect(promise).rejects.toBeInstanceOf(ScratchWaitExhaustedError)
      try { await promise } catch (e) {
        const err = e as ScratchWaitExhaustedError
        expect(err.waitedMs).toBe(1000)
        expect(err.budgetMs).toBe(1000)
        expect(err.rounds).toBe(10)
        expect(err.message).toContain('aguardou 1000ms (orçamento 1000ms)')
      }
      return n
    })()
    expect(tentativas).toBe(11) // 1 imediata + 10 rodadas
  })

  it('budgetMs=0 preserva falha rápida (uma tentativa só)', async () => {
    let tentativas = 0
    await expect(acquireScratchWithWait<string>(
      async () => { tentativas += 1; return null },
      { budgetMs: 0, intervalMs: 500 },
      { sleep: async () => { throw new Error('não deveria dormir') }, now: () => 0 },
    )).rejects.toBeInstanceOf(ScratchWaitExhaustedError)
    expect(tentativas).toBe(1)
  })

  it('intervalo final é truncado ao resto do orçamento (nunca espera além do budget)', async () => {
    let agora = 0
    const sleeps: number[] = []
    await expect(acquireScratchWithWait<string>(
      async () => null,
      { budgetMs: 700, intervalMs: 500 },
      { sleep: async (ms) => { agora += ms; sleeps.push(ms) }, now: () => agora },
    )).rejects.toBeInstanceOf(ScratchWaitExhaustedError)
    expect(sleeps).toEqual([500, 200])
  })
})
