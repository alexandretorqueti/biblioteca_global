// @vitest-environment node
/**
 * task-p2-1298/2213 (B7) — ciclo de vida da exclusão de tarefa.
 *
 * Critérios de aceite:
 * 1. Rejeição do motor (400/erro) NÃO publica nenhum evento (nem fato
 *    'deleted', nem task.deleted) — a tarefa permanece no mapa e no banco.
 * 2. Exclusão confirmada emite exatamente UM task.deleted via outbox
 *    (boundary.executar com force), após a resposta ok do motor.
 * 3. Ordem invertida: DELETE no motor PRIMEIRO; evento/outbox só depois.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { IncomingMessage } from 'node:http';
import { BadRequestException } from '@nestjs/common';

vi.mock('node:https', () => ({ request: vi.fn() }));
vi.mock('node:http', () => ({ request: vi.fn() }));

import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { GerenteAgentesService } from '../gerenteagentes.service';
import { RealtimeMutationBoundaryService, REALTIME_TENANT_PROJECT_ID } from '../realtime-mutation-boundary.service';
import { realtimeEventOutbox, tarefas } from '../../schema';

function motorHttpMock(body: unknown, statusCode = 200): ReturnType<typeof vi.fn> {
  return vi.fn((_options: Record<string, unknown>, callback: (res: IncomingMessage) => void) => {
    const response = {
      setEncoding: vi.fn(),
      statusCode,
      on: vi.fn((event: string, handler: (chunk?: string) => void) => {
        if (event === 'data') setImmediate(() => handler(JSON.stringify(body)));
        if (event === 'end') setImmediate(() => handler());
      }),
    } as unknown as IncomingMessage;
    setImmediate(() => callback(response));
    return { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
  });
}

function novoService(): {
  service: GerenteAgentesService;
  registrarEvento: ReturnType<typeof vi.fn>;
  boundaryExecutar: ReturnType<typeof vi.fn>;
} {
  const tarefa = { id: 2213, externalId: 'task-p2-1298', titulo: 'Exclusão' };
  const db = {
    select: () => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve([tarefa]) }) }) }),
    insert: vi.fn(() => ({ values: vi.fn(() => Promise.resolve()) })),
    execute: vi.fn().mockResolvedValue([[], []]),
  };
  const config = { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined) } as unknown as ConfigService;
  const boundaryExecutar = vi.fn(async (_db: unknown, _taskId: number, mutate: (tx: unknown, tarefa: unknown) => Promise<void>) => {
    await mutate({}, tarefa);
    return { before: 'ready', after: 'ready', eventIds: ['evt-1'] };
  });
  const service = new GerenteAgentesService(
    { obter: () => Promise.resolve(db) } as never,
    {} as never,
    {} as never,
    config,
    undefined as never,
    undefined as never,
    { executar: boundaryExecutar } as never,
  );
  const registrarEvento = vi.fn().mockResolvedValue(undefined);
  (service as unknown as { registrarEvento: unknown }).registrarEvento = registrarEvento;
  return { service, registrarEvento, boundaryExecutar };
}

function instalarMock(body: unknown, statusCode = 200): void {
  vi.mocked(httpRequest).mockImplementation(motorHttpMock(body, statusCode) as never);
  vi.mocked(httpsRequest).mockImplementation(motorHttpMock(body, statusCode) as never);
}

beforeEach(() => {
  vi.mocked(httpRequest).mockReset();
  vi.mocked(httpsRequest).mockReset();
});

describe('GerenteAgentesService — excluirTarefa (B7: exclusão confirmada antes de emitir)', () => {
  it('rejeição do motor (400) NÃO registra fato nem emite task.deleted', async () => {
    instalarMock({ ok: false, error: 'Tarefa 2213 ainda está em execução; cancele antes de excluir' }, 400);
    const { service, registrarEvento, boundaryExecutar } = novoService();

    await expect(service.excluirTarefa({} as never, 2213, 'alexandre')).rejects.toThrow(BadRequestException);

    expect(registrarEvento).not.toHaveBeenCalled();
    expect(boundaryExecutar).not.toHaveBeenCalled();
  });

  it('sucesso emite exatamente UM task.deleted via outbox, após o DELETE do motor', async () => {
    instalarMock({ ok: true });
    const { service, registrarEvento, boundaryExecutar } = novoService();

    const resultado = await service.excluirTarefa({} as never, 2213, 'alexandre');

    expect(resultado).toEqual({ id: 2213, deleted: true });
    expect(boundaryExecutar).toHaveBeenCalledTimes(1);
    const [dbChamado, taskIdChamado, _mutate, options] = boundaryExecutar.mock.calls[0] as unknown as [
      unknown, number, unknown, { type?: string; force?: boolean; payload?: Record<string, unknown>; tarefaSnapshot?: unknown },
    ];
    expect(taskIdChamado).toBe(2213);
    expect(dbChamado).toBeTruthy();
    expect(options).toMatchObject({ type: 'task.deleted', force: true, payload: { actor: 'alexandre' } });
    // B7: após o DELETE do motor a linha de `tarefas` não existe mais — a
    // fronteira recebe o snapshot pré-carregado para emitir sem a linha.
    expect(options.tarefaSnapshot).toMatchObject({ id: 2213, externalId: 'task-p2-1298' });
    // Fato 'deleted' registrado uma única vez, dentro da mutação da fronteira.
    expect(registrarEvento).toHaveBeenCalledTimes(1);
    expect(registrarEvento.mock.calls[0]?.slice(2, 4)).toEqual(['deleted', 'alexandre']);
  });

  it('o DELETE no motor acontece ANTES de qualquer registro/emissão (ordem invertida)', async () => {
    const ordem: string[] = [];
    instalarMock({ ok: true });
    vi.mocked(httpRequest).mockImplementation(((options: Record<string, unknown>, callback: (res: IncomingMessage) => void) => {
      ordem.push(`motor:${String(options.method)}:${String(options.path)}`);
      return (motorHttpMock({ ok: true }, 200) as unknown as (o: unknown, c: unknown) => unknown)(options, callback);
    }) as never);
    const { service, registrarEvento, boundaryExecutar } = novoService();
    registrarEvento.mockImplementation(async () => { ordem.push('fato:deleted'); });
    boundaryExecutar.mockImplementation(async (_db: unknown, _taskId: number, mutate: (tx: unknown, t: unknown) => Promise<void>) => {
      ordem.push('outbox:executar');
      await mutate({}, { id: 2213 });
      return { before: 'ready', after: 'ready', eventIds: ['evt-1'] };
    });

    await service.excluirTarefa({} as never, 2213, 'alexandre');

    expect(ordem[0]).toBe('motor:DELETE:/api/motor/task/task-p2-1298');
    expect(ordem.indexOf('outbox:executar')).toBeGreaterThan(ordem.indexOf('motor:DELETE:/api/motor/task/task-p2-1298'));
    expect(ordem.filter((item) => item === 'fato:deleted')).toHaveLength(1);
  });
});

describe('RealtimeMutationBoundaryService — executar com tarefaSnapshot (B7: linha já removida pelo motor)', () => {
  const snapshot = { id: 2213, externalId: 'task-p2-1298', projetoId: 7, pausedAt: null };

  function montarDb(tarefaExiste: boolean) {
    const outboxInserido: Array<Record<string, unknown>> = [];
    const linhasPara = (table: unknown): unknown[] => {
      if (table === tarefas) return tarefaExiste ? [snapshot] : [];
      if (table === realtimeEventOutbox) {
        return outboxInserido.map((v) => ({ createdAt: new Date('2026-12-16T00:00:00Z'), ...v }));
      }
      return [];
    };
    const consulta = (table: unknown) => {
      const q: Record<string, unknown> = {
        where: () => q,
        orderBy: () => q,
        limit: () => Promise.resolve(linhasPara(table)),
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(linhasPara(table)).then(res, rej),
      };
      return q;
    };
    const db: Record<string, unknown> = {
      select: () => ({ from: (table: unknown) => consulta(table) }),
      insert: (table: unknown) => ({
        values: vi.fn(async (val: Record<string, unknown>) => {
          if (table === realtimeEventOutbox) outboxInserido.push(val);
          return [{ insertId: 1 }];
        }),
      }),
    };
    db.transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(db);
    return { db: db as never, outboxInserido };
  }

  it('sem a linha de tarefas (pós-DELETE do motor) emite exatamente UM task.deleted usando o snapshot', async () => {
    const realtime = { publicar: vi.fn() };
    const { db, outboxInserido } = montarDb(false);
    const boundary = new RealtimeMutationBoundaryService(
      { obter: () => Promise.resolve(db) } as never,
      realtime as never,
    );

    const resultado = await boundary.executar(
      db,
      2213,
      async () => { /* fato 'deleted' (mockado no nível do serviço) */ },
      { type: 'task.deleted', force: true, payload: { actor: 'alexandre' }, tarefaSnapshot: snapshot },
    );

    expect(resultado.eventIds).toHaveLength(1);
    expect(outboxInserido).toHaveLength(1);
    expect(outboxInserido[0]).toMatchObject({
      taskId: 2213,
      sourceTaskId: 'task-p2-1298',
      projectId: REALTIME_TENANT_PROJECT_ID,
      type: 'task.deleted',
      perTaskSeq: 1,
      deliveryStatus: 'pending',
    });
    expect((outboxInserido[0]?.payload as Record<string, unknown>)).toMatchObject({
      managedProjectId: 7,
      actor: 'alexandre',
    });
    // Publicação única pós-transaction, com o MESMO eventId do outbox.
    expect(realtime.publicar).toHaveBeenCalledTimes(1);
    expect(realtime.publicar.mock.calls[0]?.[0]).toMatchObject({
      eventId: outboxInserido[0]?.eventId,
      taskId: 2213,
      type: 'task.deleted',
      projectId: REALTIME_TENANT_PROJECT_ID,
    });
  });

  it('sem linha E sem snapshot mantém o comportamento antigo: lança sem publicar', async () => {
    const realtime = { publicar: vi.fn() };
    const { db, outboxInserido } = montarDb(false);
    const boundary = new RealtimeMutationBoundaryService(
      { obter: () => Promise.resolve(db) } as never,
      realtime as never,
    );

    await expect(boundary.executar(db, 2213, async () => {}, { type: 'task.deleted', force: true }))
      .rejects.toThrow('não encontrada para mutação realtime');
    expect(realtime.publicar).not.toHaveBeenCalled();
    expect(outboxInserido).toHaveLength(0);
  });
});
