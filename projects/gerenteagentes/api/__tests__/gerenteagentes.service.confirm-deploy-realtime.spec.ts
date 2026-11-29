// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { IncomingMessage } from 'node:http';

vi.mock('node:https', () => ({ request: vi.fn() }));
vi.mock('node:http', () => ({ request: vi.fn() }));

import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { GerenteAgentesService } from '../gerenteagentes.service';

/** Mock de HTTP do motor que responde `body` com o statusCode informado. */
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

interface Capturado {
  inserts: Array<{ table: string; values: Record<string, unknown> }>;
  updates: Array<Record<string, unknown>>;
}

/**
 * db fake com fila de resultados para `.limit()` (ordem de consumo):
 * [0] tarefa, [1] config repoPath, [2] existente deploy, [3] ultimoSeq outbox.
 * tx.insert().values() é capturado com o rótulo da tabela passado ao mock.
 */
function novoDb(fila: unknown[][]): { db: unknown; capturado: Capturado } {
  const capturado: Capturado = { inserts: [], updates: [] };
  let consumo = 0;
  const proximaQuery = (tabela: string) => {
    const limite = () => Promise.resolve(fila[consumo++] ?? []);
    const where = () => ({ limit: limite, orderBy: () => ({ limit: limite }) });
    return { from: () => ({ where }) };
  };
  const select = () => proximaQuery('select');
  const insert = (ref: unknown) => ({
    values: (v: Record<string, unknown>) => {
      capturado.inserts.push({ table: String((ref as { __nome?: string })?.__nome ?? 'desconhecido'), values: v });
      return Promise.resolve();
    },
  });
  const update = (ref: unknown) => ({
    set: (patch: Record<string, unknown>) => {
      capturado.updates.push({ table: String((ref as { __nome?: string })?.__nome ?? 'desconhecido'), ...patch });
      return { where: () => Promise.resolve() };
    },
  });
  const outer = { select, insert, update };
  const transaction = async (fn: (tx: unknown) => Promise<void>) => {
    await fn({ select, insert, update });
  };
  return { db: { ...outer, transaction }, capturado };
}

function montar(opts: { deployExistente?: { id: number; status: string } | null; seqAtual?: number }) {
  const tarefa = {
    id: 1151,
    externalId: 'task-p2-1151',
    projetoId: 42,
    tipo: 'desenvolvimento',
    titulo: 'Guardrail anti-releitura',
  };
  const fila: unknown[][] = [
    [tarefa],                                        // select tarefa
    [{ repoPath: '/repo/biblioteca-global' }],       // select projetoMotorConfig
    opts.deployExistente ? [opts.deployExistente] : [], // select deployRequests (tx)
    opts.seqAtual !== undefined ? [{ seq: opts.seqAtual }] : [], // select ultimoSeq outbox (tx)
  ];
  const { db, capturado } = novoDb(fila);
  const config = { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined) } as unknown as ConfigService;
  const service = new GerenteAgentesService({ obter: () => Promise.resolve(db) } as never, {} as never, {} as never, config);
  const registrarEvento = vi.fn().mockResolvedValue(undefined);
  (service as unknown as { registrarEvento: unknown }).registrarEvento = registrarEvento;
  const despachar = vi.fn().mockResolvedValue(undefined);
  (service as unknown as { realtimeBoundary: unknown }).realtimeBoundary = { despachar };
  vi.mocked(httpRequest).mockImplementation(motorHttpMock({ status: 'completed' }) as never);
  vi.mocked(httpsRequest).mockImplementation(motorHttpMock({ status: 'completed' }) as never);
  return { service, db, capturado, registrarEvento, despachar };
}

beforeEach(() => {
  vi.mocked(httpRequest).mockReset();
  vi.mocked(httpsRequest).mockReset();
});

describe('GerenteAgentesService — confirmarDeploy publica realtime no commit (incidente bolinha 30s)', () => {
  it('grava task.status.changed completed→deployed no outbox do mesmo tx e despacha após o commit', async () => {
    const { service, capturado, despachar } = montar({ seqAtual: 7 });

    const result = await service.confirmarDeploy({ id: 42 } as never, 1151, 'alexandre');

    expect(result).toMatchObject({ id: 1151, status: 'deployed' });
    const evento = capturado.inserts.find(i => i.values.type === 'task.status.changed');
    expect(evento, 'outbox recebeu evento task.status.changed').toBeTruthy();
    expect(evento!.values).toMatchObject({
      taskId: 1151,
      sourceTaskId: 'task-p2-1151',
      previousStatus: 'completed',
      status: 'deployed',
      perTaskSeq: 8,
      deliveryStatus: 'pending',
    });
    const payload = evento!.values.payload as Record<string, unknown>;
    expect(payload).toMatchObject({ previousStatus: 'completed', status: 'deployed', managedProjectId: 42 });
    expect(despachar).toHaveBeenCalledTimes(1);
    const [dbArg, tarefaId, eventIds] = despachar.mock.calls[0] as unknown as [unknown, number, string[]];
    expect(dbArg).toBeTruthy();
    expect(tarefaId).toBe(1151);
    expect(eventIds).toHaveLength(1);
    expect(eventIds[0]).toBe(evento!.values.eventId);
  });

  it('deploy_request inexistente é criado como succeeded junto do evento', async () => {
    const { service, capturado } = montar({});

    await service.confirmarDeploy({ id: 42 } as never, 1151, 'alexandre');

    const dr = capturado.inserts.find(i => i.values.tarefaId === 1151 && i.values.status === 'succeeded' && 'repoPath' in i.values);
    expect(dr, 'deploy_requests inserido com status succeeded').toBeTruthy();
    expect(capturado.inserts.some(i => i.values.type === 'task.status.changed')).toBe(true);
  });

  it('reconfirmação idempotente: não duplica deploy_request nem evento anterior — sempre repõe a bolinha', async () => {
    const { service, capturado, registrarEvento, despachar } = montar({ deployExistente: { id: 99, status: 'succeeded' } });

    await service.confirmarDeploy({ id: 42 } as never, 1151, 'alexandre');

    // deploy_requests não é re-inserido nem atualizado
    expect(capturado.inserts.every(i => !('repoPath' in i.values && i.values.status === 'succeeded' && i.values.type === undefined))).toBe(true);
    expect(capturado.updates).toHaveLength(0);
    expect(registrarEvento).not.toHaveBeenCalled();
    // mas o evento de status é publicado de novo (UI pode estar desincronizada)
    expect(capturado.inserts.some(i => i.values.type === 'task.status.changed' && i.values.status === 'deployed')).toBe(true);
    expect(despachar).toHaveBeenCalledTimes(1);
  });

  it('recusa confirmação quando o motor reporta status não completed', async () => {
    const { service, despachar } = montar({});
    vi.mocked(httpRequest).mockImplementation(motorHttpMock({ status: 'running' }) as never);

    await expect(service.confirmarDeploy({ id: 42 } as never, 1151, 'alexandre')).rejects.toThrow('Só é possível confirmar o deploy de tarefa concluída');
    expect(despachar).not.toHaveBeenCalled();
  });
});
