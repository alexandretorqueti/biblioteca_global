// @vitest-environment node
/**
 * task-p2-1298/2214 (B8/B12): durabilidade da fronteira da API.
 * - `agendarEvento` grava a linha do outbox no tx do chamador (pending,
 *   per_task_seq max+1) e é idempotente por eventId.
 * - `despachar` publica com o `source` do chamador e marca a linha como
 *   `published` apenas quando a publicação em processo succeede — sem a
 *   marca, o despachante do Motor re-entregaria após restart da API.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  RealtimeMutationBoundaryService,
  REALTIME_TENANT_PROJECT_ID,
} from '../realtime-mutation-boundary.service';
import { realtimeEventOutbox, tarefas } from '../../schema';

/** Executor fake com selects em fila (agendarEvento: existente → último seq). */
function executorFake(selectFila: unknown[][]) {
  const inserted: unknown[] = [];
  let chamada = 0;
  const terminal = () => Promise.resolve(selectFila[chamada++] ?? []);
  return {
    inserted,
    select: vi.fn(() => ({
      from: () => ({
        where: () => ({
          limit: terminal,
          orderBy: () => ({ limit: terminal }),
        }),
      }),
    })),
    insert: vi.fn(() => ({
      values: vi.fn(async (valores: unknown) => {
        inserted.push(valores);
        return [{ insertId: 1 }];
      }),
    })),
  } as any;
}

/** db fake para `despachar`: select devolve linhas do outbox; update captura a marcação. */
function dbFake(outboxRows: unknown[][]) {
  const marcacoes: Array<Record<string, unknown>> = [];
  return {
    marcacoes,
    select: vi.fn(() => ({
      from: () => ({ where: () => Promise.resolve(outboxRows) }),
    })),
    update: vi.fn(() => ({
      set: vi.fn((valores: Record<string, unknown>) => ({
        where: vi.fn(async () => {
          marcacoes.push(valores);
          return [];
        }),
      })),
    })),
  } as any;
}

function montarBoundary(realtime?: { publicar: ReturnType<typeof vi.fn> }) {
  return new RealtimeMutationBoundaryService(
    { obter: async () => dbFake([]) } as never,
    (realtime ?? { publicar: vi.fn() }) as never,
  );
}

describe('RealtimeMutationBoundaryService — agendarEvento (B8)', () => {
  it('grava linha pending no executor do chamador com per_task_seq max+1', async () => {
    const executor = executorFake([[], [{ seq: 7 }]]);
    const boundary = montarBoundary();

    const eventId = await boundary.agendarEvento(executor, {
      taskId: 42,
      type: 'task.updated',
      payload: { id: 42, titulo: 'X' },
      projectId: 640,
    });

    expect(eventId).toBeTruthy();
    expect(executor.inserted).toHaveLength(1);
    const linha = executor.inserted[0] as Record<string, unknown>;
    expect(linha).toMatchObject({
      eventId,
      taskId: 42,
      projectId: 640,
      type: 'task.updated',
      perTaskSeq: 8,
      deliveryStatus: 'pending',
      attempts: 0,
    });
    expect(linha.payload).toEqual({ id: 42, titulo: 'X' });
  });

  it('usa o tenant padrão quando projectId é omitido', async () => {
    const executor = executorFake([[], []]);
    const boundary = montarBoundary();

    await boundary.agendarEvento(executor, { taskId: 9, type: 'task.created', payload: {} });

    const linha = executor.inserted[0] as Record<string, unknown>;
    expect(linha.projectId).toBe(REALTIME_TENANT_PROJECT_ID);
    expect(linha.perTaskSeq).toBe(1);
  });

  it('é idempotente por eventId: linha existente não gera segunda inserção', async () => {
    const executor = executorFake([[{ eventId: 'fixo-1' }]]);
    const boundary = montarBoundary();

    const retornado = await boundary.agendarEvento(executor, {
      taskId: 42,
      type: 'task.updated',
      payload: {},
      eventId: 'fixo-1',
    });

    expect(retornado).toBeNull();
    expect(executor.insert).not.toHaveBeenCalled();
  });
});

describe('RealtimeMutationBoundaryService — despachar (B12)', () => {
  const linhaPublicavel = {
    eventId: 'evt-1',
    taskId: 42,
    sourceTaskId: 'task-p2-42',
    projectId: 640,
    subtaskId: null,
    type: 'task.updated',
    payload: { id: 42 },
    createdAt: new Date('2026-12-16T10:00:00.000Z'),
  };

  it('publica com o source do chamador e marca a linha como published', async () => {
    const publicar = vi.fn();
    const db = dbFake([linhaPublicavel]);
    const boundary = montarBoundary({ publicar });

    await boundary.despachar(db, 42, ['evt-1'], 'crud');

    expect(publicar).toHaveBeenCalledTimes(1);
    const envelope = publicar.mock.calls[0][0] as Record<string, unknown>;
    expect(envelope).toMatchObject({
      eventId: 'evt-1',
      source: 'crud',
      projectId: 640,
      taskId: 42,
      sourceTaskId: 'task-p2-42',
      type: 'task.updated',
    });
    expect(db.marcacoes).toHaveLength(1);
    expect(db.marcacoes[0]).toMatchObject({ deliveryStatus: 'published' });
    expect(db.marcacoes[0]!.publishedAt).toBeInstanceOf(Date);
  });

  it('mantém o default histórico `gerenteagentes-api` quando o source é omitido', async () => {
    const publicar = vi.fn();
    const db = dbFake([linhaPublicavel]);
    const boundary = montarBoundary({ publicar });

    await boundary.despachar(db, 42, ['evt-1']);

    expect(publicar.mock.calls[0][0]).toMatchObject({ source: 'gerenteagentes-api' });
    expect(db.marcacoes).toHaveLength(1);
  });

  it('quando publicar falha a linha NÃO é marcada (despachante do Motor recupera pending)', async () => {
    const publicar = vi.fn(() => {
      throw new Error('gateway fora');
    });
    const db = dbFake([linhaPublicavel]);
    const boundary = montarBoundary({ publicar });

    await expect(boundary.despachar(db, 42, ['evt-1'], 'crud')).resolves.toBeUndefined();
    expect(db.marcacoes).toHaveLength(0);
  });

  it('marca published no caminho de histórico (hist:<id>) após publicação bem-sucedida', async () => {
    const publicar = vi.fn();
    const db = dbFake([]);
    db.select.mockImplementation(() => ({
      from: (table: unknown) => ({
        where: () => {
          const rows = table === tarefas
            ? [{ id: 42, externalId: 'task-p2-42', projetoId: 7, pausedAt: null }]
            : [];
          return Object.assign(Promise.resolve(rows), {
            limit: async () => rows,
            orderBy: () => ({ limit: async () => rows }),
          });
        },
      }),
    }));
    db.insert = vi.fn(() => ({ values: vi.fn(async () => [{ insertId: 1 }]) }));
    const boundary = new RealtimeMutationBoundaryService(
      { obter: async () => db } as never,
      { publicar } as never,
    );

    await boundary.despacharHistorico({
      id: 77,
      tarefaId: 42,
      tarefaExternalId: 'task-p2-42',
      evento: 'started',
      ator: 'alexandre',
      origem: 'usuario',
      payload: {},
      createdAt: '2026-12-16T10:00:00.000Z',
    });

    expect(publicar).toHaveBeenCalledTimes(1);
    expect(publicar.mock.calls[0][0]).toMatchObject({ eventId: 'hist:77' });
    expect(db.marcacoes).toHaveLength(1);
    expect(db.marcacoes[0]).toMatchObject({ deliveryStatus: 'published' });
  });
});
