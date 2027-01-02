// @vitest-environment node

/**
 * task-p2-1385, subtarefa 5 — Hardening pós-deploy (incidente batch deploy-9de38e59).
 * Regressão dos helpers PUROS do hardening:
 *  (4) piso de orçamento ≥ 3h para a família 125B em CPU;
 *  (2) espera ativa de "viva e evoluindo" antes de sentenciar parede física.
 * Sem MySQL real e sem Gateway — sondagem/clock injetados.
 */

import { describe, it, expect } from 'vitest';

import {
  isSlowCpuMonitorModel,
  resolveSlowModelFloorMs,
  waitForSessionEvolution,
  type SessionEvolutionWaitOutcome,
} from '../src/monitor/PostDeployVerifier.js';
import type { PostDeploySessionProbeResult } from '../src/shared/postDeploySessionProbe.js';

function aliveResult(fingerprint?: string): PostDeploySessionProbeResult {
  return {
    status: 'alive',
    target: { sessionKey: 'k', agentId: 'a' },
    observedAt: 0,
    reason: 'run_em_andamento_ou_lane_ocupada',
    ...(fingerprint !== undefined ? { activityFingerprint: fingerprint } : {}),
  } as PostDeploySessionProbeResult;
}

function terminalResult(status: 'done' | 'dead'): PostDeploySessionProbeResult {
  return {
    status,
    target: { sessionKey: 'k', agentId: 'a' },
    observedAt: 0,
    reason: status === 'done' ? 'terminal_com_veredito_disponivel' : 'terminal_sem_veredito',
  } as PostDeploySessionProbeResult;
}

/** Relógio/sleep determinísticos: sleep avança o tempo sem timers reais. */
function fakeClock() {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: async (ms: number) => { t += ms; },
  };
}

describe('isSlowCpuMonitorModel — família 125B em CPU (requisito 4)', () => {
  it('reconhece provider llama-cpu-125b e sufixo 125b-a6b', () => {
    expect(isSlowCpuMonitorModel('llama-cpu-125b/qwen3.8-flash-next')).toBe(true);
    expect(isSlowCpuMonitorModel('qwen3.8-flash-next:125b-a6b-q8_0')).toBe(true);
  });

  it('reconhece pela família canônica qwen3.8-flash-next (modelNameNormalizer)', () => {
    expect(isSlowCpuMonitorModel('qwen3.8-flash-next')).toBe(true);
  });

  it('não marca modelos rápidos', () => {
    expect(isSlowCpuMonitorModel('alibaba/qwen3.8-flash')).toBe(false);
    expect(isSlowCpuMonitorModel('llama-gpu-qwen4/qwen4-35b-a3b')).toBe(false);
    expect(isSlowCpuMonitorModel('antigravity/gemini-4-neon-high')).toBe(false);
    expect(isSlowCpuMonitorModel('')).toBe(false);
    expect(isSlowCpuMonitorModel(null)).toBe(false);
  });
});

describe('resolveSlowModelFloorMs — piso de orçamento da cadeia', () => {
  const env = (overrides: Record<string, string> = {}): NodeJS.ProcessEnv =>
    ({ ...(overrides as NodeJS.ProcessEnv) });

  it('cadeia com 125B ⇒ piso default de 3h (10.800.000ms)', () => {
    expect(resolveSlowModelFloorMs(['llama-cpu-125b/qwen3.8-flash-next', 'alibaba/qwen3.8-flash'], env({}))).toBe(10_800_000);
  });

  it('cadeia sem 125B ⇒ sem piso (0)', () => {
    expect(resolveSlowModelFloorMs(['alibaba/qwen3.8-flash'], env({}))).toBe(0);
    expect(resolveSlowModelFloorMs([], env({}))).toBe(0);
  });

  it('MOTOR_POSTDEPLOY_TIMEOUT_SLOW_FLOOR_MS sobrescreve o piso', () => {
    expect(resolveSlowModelFloorMs(['qwen3.8-flash-next'], env({ MOTOR_POSTDEPLOY_TIMEOUT_SLOW_FLOOR_MS: '14400000' }))).toBe(14_400_000);
  });

  it('piso 0 desliga o hardening', () => {
    expect(resolveSlowModelFloorMs(['qwen3.8-flash-next'], env({ MOTOR_POSTDEPLOY_TIMEOUT_SLOW_FLOOR_MS: '0' }))).toBe(0);
  });
});

describe('waitForSessionEvolution — espera ativa pré-parede (requisitos 2/3)', () => {
  const baseOpts = () => {
    const clock = fakeClock();
    return { ...clock, pollMs: 60_000, maxWaitMs: 300_000 };
  };

  it('sem sessionKey ⇒ no_session (nada a esperar)', async () => {
    const r = await waitForSessionEvolution('', 'a', { ...baseOpts(), probe: async () => aliveResult('x') });
    expect(r.outcome).toBe('no_session');
  });

  it('fingerprint muda entre sondas ⇒ evolving (parede retida)', async () => {
    const seq = [aliveResult('fp-1'), aliveResult('fp-2')];
    let i = 0;
    const r = await waitForSessionEvolution('k', 'a', {
      ...baseOpts(),
      probe: async () => seq[Math.min(i++, seq.length - 1)]!,
    });
    expect(r.outcome).toBe('evolving');
  });

  it('sessão dead ⇒ dead (parede pode ser sentenciada)', async () => {
    const r = await waitForSessionEvolution('k', 'a', { ...baseOpts(), probe: async () => terminalResult('dead') });
    expect(r.outcome).toBe('dead');
  });

  it('sessão done ⇒ done (veredito resgatável, parede retida)', async () => {
    const r = await waitForSessionEvolution('k', 'a', { ...baseOpts(), probe: async () => terminalResult('done') });
    expect(r.outcome).toBe('done');
  });

  it('viva SEM progresso na janela ⇒ alive_stagnant (R1: ambiguidade jamais mata)', async () => {
    const r = await waitForSessionEvolution('k', 'a', {
      ...baseOpts(),
      probe: async () => aliveResult('fp-same'),
    });
    expect(r.outcome).toBe('alive_stagnant');
  });

  it('sem nenhum sinal na janela ⇒ unknown (comportamento histórico da parede)', async () => {
    const r = await waitForSessionEvolution('k', 'a', {
      ...baseOpts(),
      probe: async () => ({ status: 'unknown', target: { sessionKey: 'k', agentId: 'a' }, observedAt: null, reason: 'x' } as PostDeploySessionProbeResult),
    });
    expect(r.outcome).toBe('unknown');
  });

  it('erro extremo de sonda não derruba a espera (segue a janela)', async () => {
    const r = await waitForSessionEvolution('k', 'a', {
      ...baseOpts(),
      probe: async () => { throw new Error('socket hang up'); },
    });
    expect(r.outcome).toBe('unknown');
  });

  it('outcome é sempre um dos valores canônicos', async () => {
    const outcomes: SessionEvolutionWaitOutcome[] = ['no_session', 'evolving', 'alive_stagnant', 'done', 'dead', 'unknown'];
    const r = await waitForSessionEvolution('', 'a', { ...baseOpts(), probe: async () => aliveResult('x') });
    expect(outcomes).toContain(r.outcome);
  });
});
