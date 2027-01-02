// @vitest-environment node
/**
 * task-p2-1422 (subtarefa 2) — GET tasks/by-status repassa aditivamente o snapshot de
 * honestidade da fila do poller, mantendo os campos existentes intactos.
 */
import { describe, expect, it } from 'vitest';

interface FakePoller {
  getTasksByStatus(): Record<string, unknown[]>;
  getLastTimestamp(): string | null;
  getOrphanRunningSnapshot?(): unknown;
}

describe('GerenteAgentesController — tasks/by-status com snapshot orphanRunning', () => {
  async function construirControlador(poller: FakePoller) {
    // Constrói a instância sem passar pelo construtor NestJS completo: só o método
    // testado é exercitado, então basta injetar o campo `poller` no prototype chain.
    const mod = await import('../gerenteagentes.controller');
    const controller = Object.create(
      mod.GerenteAgentesController.prototype as object,
    ) as InstanceType<typeof mod.GerenteAgentesController>;
    (controller as unknown as { poller: FakePoller }).poller = poller;
    return controller;
  }

  it('retorna tasks/timestamp/projetoId + campos do snapshot quando presentes', async () => {
    const snapshot = {
      orphanRunningQueue: [{ taskId: 7, externalId: 'task-p2-7', subtaskId: 42, hasActiveSession: true, hasLiveLease: false, state: 'ownerless' as const, reason: 'r' }],
      orphanRunningCount: 1,
      runningStateQueue: [
        { taskId: 9, externalId: null, subtaskId: 55, hasActiveSession: true, hasLiveLease: true, state: 'running' as const, reason: null },
        { taskId: 7, externalId: 'task-p2-7', subtaskId: 42, hasActiveSession: true, hasLiveLease: false, state: 'ownerless' as const, reason: 'r' },
      ],
      runningStateCounts: { running: 1, ownerless: 1, queueWait: 0 },
    };
    const controller = await construirControlador({
      getTasksByStatus: () => ({ running: [] }),
      getLastTimestamp: () => '2026-12-30T15:00:00.000Z',
      getOrphanRunningSnapshot: () => snapshot,
    });

    const resultado = controller.getTasksByStatus({ id: 640 } as never);

    expect(resultado.tasks).toEqual({ running: [] });
    expect(resultado.timestamp).toBe('2026-12-30T15:00:00.000Z');
    expect(resultado.projetoId).toBe(640);
    expect(resultado.orphanRunningCount).toBe(1);
    expect(resultado.orphanRunningQueue).toHaveLength(1);
    expect(resultado.runningStateQueue).toHaveLength(2);
    expect(resultado.runningStateCounts).toEqual({ running: 1, ownerless: 1, queueWait: 0 });
  });

  it('tolera poller sem o getter (legado) devolvendo snapshot vazio sem quebrar contrato', async () => {
    const controller = await construirControlador({
      getTasksByStatus: () => ({}),
      getLastTimestamp: () => null,
      // getOrphanRunningSnapshot deliberadamente ausente → fallback neutro do controller.
    });

    const resultado = controller.getTasksByStatus({ id: 7 } as never);

    expect(resultado.tasks).toEqual({});
    expect(resultado.timestamp).toBeNull();
    expect(resultado.projetoId).toBe(7);
    expect(resultado.orphanRunningQueue).toEqual([]);
    expect(resultado.orphanRunningCount).toBe(0);
    expect(resultado.runningStateQueue).toEqual([]);
    expect(resultado.runningStateCounts).toBeNull();
  });
});
