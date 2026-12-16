// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { RealtimeMutationBoundaryService, REALTIME_TENANT_PROJECT_ID } from '../realtime-mutation-boundary.service';
import { realtimeEventOutbox, tarefas } from '../../schema';

function dbStub(handler?: (table: unknown) => unknown) {
  return {
    select: vi.fn(() => ({
      from: (table: unknown) => ({
        where: () => ({
          orderBy: () => ({
            limit: async () => handler?.(table) ?? [],
          }),
          limit: async () => handler?.(table) ?? [],
        }),
      }),
    })),
    insert: vi.fn(() => ({
      values: vi.fn(async () => [{ insertId: 1 }]),
    })),
  } as any;
}

/** Tarefa fake compatível com o shape que a fronteira espera (TaskRow). */
const tarefaFake = { id: 42, externalId: 'task-p2-42', projetoId: 7, pausedAt: null } as const;

describe('RealtimeMutationBoundaryService — history.entry.created (task-p2-1298/2212)', () => {

  it('projeta fato persistido como history.entry.created com eventId determinístico hist:<id>', async () => {
    const realtime = { publicar: vi.fn() };
    const db = dbStub((table) => (table === tarefas ? [tarefaFake] : []));
    const boundary = new RealtimeMutationBoundaryService(
      { obter: () => Promise.resolve(db) } as never,
      realtime as never,
    );

    await boundary.despacharHistorico({
      id: 77,
      tarefaId: 42,
      tarefaExternalId: 'task-p2-42',
      evento: 'started',
      ator: 'alexandre',
      origem: 'usuario',
      payload: { motivo: null },
      createdAt: '2026-12-15T20:00:00.000Z',
    });

    expect(realtime.publicar).toHaveBeenCalledTimes(1);
    const evento = realtime.publicar.mock.calls[0]?.[0];
    expect(evento).toMatchObject({
      eventId: 'hist:77',
      projectId: REALTIME_TENANT_PROJECT_ID,
      taskId: 42,
      sourceTaskId: 'task-p2-42',
      type: 'history.entry.created',
      occurredAt: '2026-12-15T20:00:00.000Z',
      payload: { id: 77, type: 'started', evento: 'started', ator: 'alexandre', origem: 'usuario', motivo: null, managedProjectId: 7 },
    });
  });

  it('reentrega do mesmo fato não duplica: outbox já tem hist:<id> → só republica', async () => {
    const realtime = { publicar: vi.fn() };
    const insertValues = vi.fn(async () => [{ insertId: 1 }]);
    const db = {
      select: vi.fn(() => ({
        from: (table: unknown) => ({
          where: () => ({
            orderBy: () => ({
              // Primeira consulta (existência no outbox) devolve linha → já existe.
              limit: async () => (table === realtimeEventOutbox ? [{ eventId: 'hist:77' }] : table === tarefas ? [tarefaFake] : []),
            }),
            limit: async () => (table === realtimeEventOutbox ? [{ eventId: 'hist:77' }] : table === tarefas ? [tarefaFake] : []),
          }),
        }),
      })),
      insert: vi.fn(() => ({ values: insertValues })),
    } as any;
    const boundary = new RealtimeMutationBoundaryService(
      { obter: () => Promise.resolve(db) } as never,
      realtime as never,
    );

    await boundary.despacharHistorico({
      id: 77,
      tarefaId: 42,
      tarefaExternalId: 'task-p2-42',
      evento: 'started',
      ator: 'alexandre',
      origem: 'usuario',
      payload: null,
      createdAt: '2026-12-15T20:00:00.000Z',
    });

    // Sem novo INSERT no outbox (dedup por eventId determinístico).
    expect(insertValues).not.toHaveBeenCalled();
    // Mas a publicação para o cliente acontece (reentrega idempotente).
    expect(realtime.publicar).toHaveBeenCalledTimes(1);
    expect(realtime.publicar.mock.calls[0]?.[0]?.eventId).toBe('hist:77');
  });

  it('falha na projeção não propaga (best-effort)', async () => {
    const realtime = { publicar: vi.fn(() => { throw new Error('gateway fora') }) };
    const db = dbStub((table) => (table === tarefas ? [tarefaFake] : []));
    const boundary = new RealtimeMutationBoundaryService(
      { obter: () => Promise.resolve(db) } as never,
      realtime as never,
    );

    await expect(boundary.despacharHistorico({
      id: 77,
      tarefaId: 42,
      tarefaExternalId: 'task-p2-42',
      evento: 'started',
      ator: 'alexandre',
      origem: 'usuario',
      payload: null,
      createdAt: '2026-12-15T20:00:00.000Z',
    })).resolves.toBeUndefined();
  });
});
