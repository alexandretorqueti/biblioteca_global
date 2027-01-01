// @vitest-environment node
/**
 * task-p2-1422 (subtarefa 2) — snapshot de honestidade da fila no TaskStatusPoller:
 * - payload ENRIQUECIDO do motor → getOrphanRunningSnapshot() expõe exatamente os campos;
 * - payload LEGADO (sem orphanRunningQueue/runningStateQueue) → snapshot inicial vazio,
 *   sem exceção e sem limpar o cache existente (retrocompatibilidade garantida).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskStatusPollerService } from '../task-status-poller.service';

interface MotorTaskFake { id: string; status: string; title?: string }

function respostaLegada(tasks: MotorTaskFake[], timestamp = '2026-12-30T12:00:00.000Z') {
  const porStatus: Record<string, MotorTaskFake[]> = {};
  for (const t of tasks) (porStatus[t.status] ??= []).push(t);
  return JSON.stringify({ tasks: porStatus, timestamp, count: tasks.length });
}

function responderCom(corpos: string[]): (p?: unknown) => Promise<{ ok: boolean; status: number; body: string }> {
  // Índice mutável compartilhado por todas as chamadas do mock.
  // O contador precisa ser comum às invocações, nunca capturado por closure.
  const estado = { i: 0 };
  return async () => ({ ok: true, status: 200, body: corpos[Math.min(estado.i++, corpos.length - 1)] ?? '' });
}

function construir() {
  const config = { get: () => undefined } as never;
  const factory = { obter: vi.fn(async () => ({}) ) } as never;
  const boundary = { executar: vi.fn(async () => {}) } as never;
  return new TaskStatusPollerService(config, undefined, factory, boundary);
}

describe('TaskStatusPollerService — snapshot orphanRunning/runningState (task-p2-1422/2773)', () => {
  let service: TaskStatusPollerService;

  beforeEach(() => {
    service = construir();
    (service as unknown as { motorGet: (p: string) => Promise<{ ok: boolean; status: number; body: string }> }).motorGet =
      responderCom(['{}']); // placeholder sobrescrito por teste via comRespostas abaixo quando preciso
  });

  it('snapshot inicial é vazio e consistente', () => {
    expect(service.getOrphanRunningSnapshot()).toEqual({
      orphanRunningQueue: [],
      orphanRunningCount: 0,
      runningStateQueue: [],
      runningStateCounts: { running: 0, ownerless: 0, queueWait: 0 },
    });
  });

  it('payload enriquecido do motor alimenta o snapshot integralmente', async () => {
    // Payload REAL do motor v3 (contrato de by-status): `executions` + campos
    // aditivos. O poller normaliza executions→tasks e só então valida o shape.
    const corpoEnriquecido = JSON.stringify({
      executions: [{ id: '1', taskId: '1', status: 'running' }],
      timestamp: '2026-12-30T13:00:00.000Z',
      capacityWaitQueue: [],
      capacityWaitVisible: false,
      orphanRunningQueue: [
        { taskId: 7, externalId: 'task-p2-7', subtaskId: 42, hasActiveSession: true, hasLiveLease: false, state: 'ownerless', reason: 'sessão sem lease / aguardando re-adoção' },
      ],
      orphanRunningCount: 1,
      runningStateQueue: [
        { taskId: 9, externalId: null, subtaskId: 55, hasActiveSession: true, hasLiveLease: true, state: 'running', reason: null },
        { taskId: 7, externalId: 'task-p2-7', subtaskId: 42, hasActiveSession: true, hasLiveLease: false, state: 'ownerless', reason: 'x' },
      ],
      runningStateCounts: { running: 1, ownerless: 1, queueWait: 0 },
    });

    (service as unknown as { motorGet: () => Promise<{ ok: boolean; status: number; body: string }> }).motorGet = responderCom([corpoEnriquecido]);

    await service.poll();

    const snap = service.getOrphanRunningSnapshot();
    expect(snap.orphanRunningCount).toBe(1);
    expect(snap.orphanRunningQueue).toHaveLength(1);
    expect(snap.orphanRunningQueue[0]).toMatchObject({ taskId: 7, subtaskId: 42, state: 'ownerless' });
    expect(snap.runningStateQueue).toHaveLength(2);
    expect(snap.runningStateCounts).toEqual({ running: 1, ownerless: 1, queueWait: 0 });
  });

  it('payload LEGADO não limpa o snapshot já capturado nem lança exceção', async () => {
    // Primeiro poll enriquecido para popular o snapshot.
    // Mesmo contrato real do payload enriquecido acima.
    const corpoEnriquecido = JSON.stringify({
      executions: [],
      timestamp: '2026-12-30T14:00:00.000Z',
      orphanRunningQueue: [{ taskId: 5, externalId: null, subtaskId: 9, hasActiveSession: false, hasLiveLease: false, state: 'ownerless', reason: 'r' }],
      orphanRunningCount: 1,
      runningStateQueue: [{ taskId: 5, externalId: null, subtaskId: 9, hasActiveSession: false, hasLiveLease: false, state: 'ownerless', reason: 'r' }],
      runningStateCounts: { running: 0, ownerless: 1, queueWait: 0 },
    });
    (service as unknown as { motorGet: () => Promise<{ ok: boolean; status: number; body: string }> }).motorGet = responderCom([corpoEnriquecido]);
    await service.poll();

    expect(service.getOrphanRunningSnapshot().orphanRunningCount).toBe(1);

    // Segundo poll no formato LEGADO (sem os campos novos): snapshot anterior intacto.
    const corpoLegado = respostaLegada([{ id: '3', status: 'planned' }], '2026-12-30T14:05:00.000Z');
    (service as unknown as { motorGet: () => Promise<{ ok: boolean; status: number; body: string }> }).motorGet = responderCom([corpoLegado]);
    await expect(service.poll()).resolves.toBeUndefined();

    expect(service.getOrphanRunningSnapshot().orphanRunningCount).toBe(1);
    expect(service.getOrphanRunningSnapshot().runningStateQueue).toHaveLength(1);
    // Cache legado continua funcionando normalmente.
    expect(Object.keys(service.getTasksByStatus())).toContain('planned');
  });

  it('poll legado puro mantém o snapshot vazio sem erro', async () => {
    (service as unknown as { motorGet: () => Promise<{ ok: boolean; status: number; body: string }> })
      .motorGet = responderCom([respostaLegada([{ id: '8', status: 'ready' }])]);

    await service.poll();

    const snap = service.getOrphanRunningSnapshot();
    expect(snap.orphanRunningQueue).toEqual([]);
    expect(snap.orphanRunningCount).toBe(0);
    expect(snap.runningStateQueue).toEqual([]);
  });
});
