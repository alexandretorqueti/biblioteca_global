// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { IncomingMessage } from 'node:http';

vi.mock('node:https', () => ({
  request: vi.fn(),
}));
vi.mock('node:http', () => ({
  request: vi.fn(),
}));

import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import {
  DERIVED_TASK_STATUS_VALUES as API_DERIVED_TASK_STATUS_VALUES,
  GerenteAgentesService,
} from '../gerenteagentes.service';
import { DERIVED_TASK_STATUS_VALUES as MOTOR_DERIVED_TASK_STATUS_VALUES } from '../../motor-v3/src/status/DerivedTaskStatus';

interface TarefaMock {
  id: number;
  projetoId: number;
  externalId: string;
  titulo: string;
  status: string;
}

const TAREFAS_FIXTURE: TarefaMock[] = [
  { id: 1, projetoId: 640, externalId: 'task-1', titulo: 'Em execução', status: 'planned' },
  { id: 2, projetoId: 640, externalId: 'task-2', titulo: 'Pausada', status: 'planned' },
  { id: 3, projetoId: 640, externalId: 'task-3', titulo: 'Pronta', status: 'planned' },
  { id: 4, projetoId: 999, externalId: 'task-4', titulo: 'Outro projeto em execução', status: 'planned' },
];

const STATUS_DERIVADO_POR_EXT: Record<string, string> = {
  'task-1': 'running',
  'task-2': 'paused',
  'task-3': 'ready',
  'task-4': 'running',
};

function montarRequestMock(): ReturnType<typeof vi.fn> {
  return vi.fn((options: Record<string, unknown>, callback: (res: IncomingMessage) => void) => {
    const path = String(options.path ?? '');
    const match = path.match(/\/api\/motor\/task\/([^?]+)/);
    const extId = match ? decodeURIComponent(match[1]) : '';
    const derived = STATUS_DERIVADO_POR_EXT[extId] ?? 'planned';
    const body = JSON.stringify({ status: derived, subtasks: [] });

    const request = {
      on: vi.fn(),
      write: vi.fn(),
      end: vi.fn(),
      destroy: vi.fn(),
    };

    const res = {
      setEncoding: vi.fn(),
      statusCode: 200,
      on: vi.fn((evento: string, handler: (chunk?: string) => void) => {
        if (evento === 'data') {
          setImmediate(() => handler(body));
        } else if (evento === 'end') {
          setImmediate(() => handler());
        }
      }),
    } as unknown as IncomingMessage;
    setImmediate(() => callback(res));
    return request;
  });
}

function novoService(tarefasRetornadas: TarefaMock[] = TAREFAS_FIXTURE) {
  const whereCaptures: unknown[] = [];
  const configService = {
    get: (chave: string) => ({ MOTOR_VERSION: 'v3', MOTOR_API_PORT: '3010' }[chave]),
  } as unknown as ConfigService;

  const fakeDb = {
    select: (campos?: Record<string, unknown>) =>
      campos
        ? {
            from: () => ({
              where: () => Promise.resolve([]),
            }),
          }
        : {
            from: () => ({
              where: (onde: unknown) => {
                whereCaptures.push(onde);
                return {
                  orderBy: () => Promise.resolve(tarefasRetornadas),
                };
              },
            }),
          },
  };

  const factory = {
    obter: () => Promise.resolve(fakeDb),
  };

  return {
    whereCaptures,
    service: new GerenteAgentesService(
      factory as never,
      {} as never,
      {} as never,
      configService,
    ),
  };
}

beforeEach(() => {
  vi.mocked(httpsRequest).mockReset();
  vi.mocked(httpRequest).mockReset();
  vi.mocked(httpsRequest).mockImplementation(montarRequestMock() as never);
  vi.mocked(httpRequest).mockImplementation(montarRequestMock() as never);
});

describe('GerenteAgentesService — filtro de status derivado em tarefas-com-status', () => {
  it('mantém paridade entre DERIVED_TASK_STATUS_VALUES da API e do motor-v3', () => {
    expect([...API_DERIVED_TASK_STATUS_VALUES]).toEqual([...MOTOR_DERIVED_TASK_STATUS_VALUES]);
  });

  it('filtra apenas tarefas cujo status derivado casa com o parâmetro status', async () => {
    const { service } = novoService();

    const resultado = await service.listarTarefasComStatusCalculado(
      { id: 640 } as never,
      { status: 'running' },
    );

    expect(resultado.map((t) => t.id)).toEqual([1, 4]);
    expect(resultado.every((t) => t.status === 'running')).toBe(true);
  });

  it('sem parâmetro status mantém comportamento idêntico ao atual (retorna todas)', async () => {
    const { service } = novoService();

    const resultado = await service.listarTarefasComStatusCalculado({ id: 640 } as never);

    expect(resultado.map((t) => t.id)).toEqual([1, 2, 3, 4]);
    expect(resultado.map((t) => t.status)).toEqual(['running', 'paused', 'ready', 'running']);
  });

  it('responde 400 BadRequestException com valores aceitos quando status é inválido', async () => {
    const { service } = novoService();

    await expect(
      service.listarTarefasComStatusCalculado({ id: 640 } as never, { status: 'invalido' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.listarTarefasComStatusCalculado({ id: 640 } as never, { status: 'invalido' }),
    ).rejects.toThrow(/Status inválido: invalido\. Valores aceitos: .*running/);
  });

  it('combina filtros projetoId e status corretamente', async () => {
    const tarefasProjeto640 = TAREFAS_FIXTURE.filter((t) => t.projetoId === 640);
    const { service, whereCaptures } = novoService(tarefasProjeto640);

    const resultado = await service.listarTarefasComStatusCalculado(
      { id: 640 } as never,
      { projetoId: 640, status: 'running' },
    );

    expect(whereCaptures[0]).toBeDefined();
    expect(resultado.map((t) => t.id)).toEqual([1]);
    expect(resultado[0].status).toBe('running');
  });
});
