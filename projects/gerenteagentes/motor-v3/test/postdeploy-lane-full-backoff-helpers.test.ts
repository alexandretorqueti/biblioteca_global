// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  POSTDEPLOY_LANE_RETRY_MAX_DELAY_ENV,
  resolvePostDeployLaneRetryMaxDelayMs,
  laneFullDelayMs,
  laneFullExhausted,
} from '../src/monitor/PostDeployVerifier.js'

/**
 * Subtarefa 1 (tarefa posdeploy-lane-full-backoff-1) — helpers PUROS de
 * backoff exponencial com teto no adiamento lane-full. Sem banco: only math
 * and env resolution.
 *
 *  • laneFullDelayMs(step, baseMs, capMs) = min(base·2^laneFullBackoffLevel(step), cap)
 *  • resolvePostDeployLaneRetryMaxDelayMs lê MOTOR_POSTDEPLOY_LANE_RETRY_MAX_MS
 *    com default 900000 (15min), paridade com resolvePostDeployLaneRetryDelayMs.
 *  • laneFullExhausted(step, base, cap) ⇔ laneFullDelayMs(...) === teto efetivo.
 */

const BASE = 30_000
const CAP = 900_000

describe('laneFullDelayMs — backoff exponencial com teto (base 30s, cap 15min)', () => {
  it('cresce por nível: step 1 → 30s', () => {
    expect(laneFullDelayMs(1, BASE, CAP)).toBe(30_000)
  })

  it('steps 2-3 → 60s', () => {
    expect(laneFullDelayMs(2, BASE, CAP)).toBe(60_000)
    expect(laneFullDelayMs(3, BASE, CAP)).toBe(60_000)
  })

  it('steps 4-7 → 120s', () => {
    for (const step of [4, 5, 6, 7]) expect(laneFullDelayMs(step, BASE, CAP)).toBe(120_000)
  })

  it('steps 8-15 → 240s', () => {
    for (const step of [8, 9, 10, 11, 12, 13, 14, 15]) expect(laneFullDelayMs(step, BASE, CAP)).toBe(240_000)
  })

  it('steps 16-31 → 480s', () => {
    for (const step of [16, 20, 24, 31]) expect(laneFullDelayMs(step, BASE, CAP)).toBe(480_000)
  })

  it('step >= 32 → 900s (teto)', () => {
    for (const step of [32, 33, 63, 64, 100, 1000]) expect(laneFullDelayMs(step, BASE, CAP)).toBe(900_000)
  })

  it('nunca ultrapassa capMs nem fica abaixo de baseMs (varredura de passos)', () => {
    for (let step = 1; step <= 200; step++) {
      const d = laneFullDelayMs(step, BASE, CAP)
      expect(d).toBeLessThanOrEqual(CAP)
      expect(d).toBeGreaterThanOrEqual(BASE)
    }
  })

  it('capMs < baseMs é normalizado para baseMs (delay == base, nunca abaixo)', () => {
    expect(laneFullDelayMs(1, BASE, 10_000)).toBe(BASE)
    expect(laneFullDelayMs(8, BASE, 10_000)).toBe(BASE)
    expect(laneFullDelayMs(64, BASE, 1_000)).toBe(BASE)
  })

  it('capMs === baseMs fixa o delay na base em qualquer passo', () => {
    expect(laneFullDelayMs(1, BASE, BASE)).toBe(BASE)
    expect(laneFullDelayMs(50, BASE, BASE)).toBe(BASE)
  })

  it('step inválido (0, negativo, NaN) cai no nível 0 (base) sem estourar', () => {
    expect(laneFullDelayMs(0, BASE, CAP)).toBe(BASE)
    expect(laneFullDelayMs(-5, BASE, CAP)).toBe(BASE)
    expect(laneFullDelayMs(Number.NaN, BASE, CAP)).toBe(BASE)
  })
})

describe('resolvePostDeployLaneRetryMaxDelayMs — teto do backoff via env', () => {
  it('default 900000 quando env ausente', () => {
    expect(resolvePostDeployLaneRetryMaxDelayMs({})).toBe(900_000)
  })

  it('env > 0 tem prioridade', () => {
    expect(resolvePostDeployLaneRetryMaxDelayMs({ [POSTDEPLOY_LANE_RETRY_MAX_DELAY_ENV]: '60000' })).toBe(60_000)
    expect(resolvePostDeployLaneRetryMaxDelayMs({ [POSTDEPLOY_LANE_RETRY_MAX_DELAY_ENV]: '1500' })).toBe(1_500)
  })

  it('env inválido/ausente cai no default (paridade com resolvePostDeployLaneRetryDelayMs)', () => {
    for (const bad of ['', ' ', 'abc', '0', '-1', 'NaN', 'Infinity']) {
      expect(resolvePostDeployLaneRetryMaxDelayMs({ [POSTDEPLOY_LANE_RETRY_MAX_DELAY_ENV]: bad })).toBe(900_000)
    }
    expect(resolvePostDeployLaneRetryMaxDelayMs({ [POSTDEPLOY_LANE_RETRY_MAX_DELAY_ENV]: undefined })).toBe(900_000)
  })
})

describe('laneFullExhausted — predicado de exaustão do teto', () => {
  it('true exatamente quando o delay do passo atinge o teto efetivo', () => {
    for (let step = 1; step <= 64; step++) {
      const atCap = laneFullDelayMs(step, BASE, CAP) === CAP
      expect(laneFullExhausted(step, BASE, CAP)).toBe(atCap)
    }
  })

  it('fronteira: step 31 não exausto, step 32 exausto (base 30s / cap 15min)', () => {
    expect(laneFullExhausted(31, BASE, CAP)).toBe(false)
    expect(laneFullExhausted(32, BASE, CAP)).toBe(true)
    expect(laneFullExhausted(33, BASE, CAP)).toBe(true)
  })

  it('cap menor que a base: teto efetivo = base ⇒ exausto desde o passo 1', () => {
    expect(laneFullExhausted(1, BASE, 10_000)).toBe(true)
  })

  it('cap === base: exausto sempre (delay fixo na base)', () => {
    expect(laneFullExhausted(1, BASE, BASE)).toBe(true)
  })
})
