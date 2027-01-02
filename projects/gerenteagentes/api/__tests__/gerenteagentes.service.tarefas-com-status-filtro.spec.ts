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

/** Campos extras (ex.: runningHonesty) injetados no corpo do mock por external_id. */
let CAMPOS_EXTRAS_POR_EXT: Record<string, unknown> = {};

function montarRequestMock(): ReturnType<typeof vi.fn> {
  return vi.fn((options: Record<string, unknown>, callback: (res: IncomingMessage) => void) => {
    const path = String(options.path ?? '');
    const match = path.match(/\/api\/motor\/task\/([^?]+)/);
    const extId = match ? decodeURIComponent(match[1]) : '';
    const derived = STATUS_DERIVADO_POR_EXT[extId] ?? 'planned';
    const camposExtras = CAMPOS_EXTRAS_POR_EXT[extId];
    const base: Record<string, unknown> = { status: derived, subtasks: [] };
    if (camposExtras != null && typeof camposExtras === 'object') {
      Object.assign(base, structuredClone(camposExtras));
    }
    const body = JSON.stringify(base);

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
  CAMPOS_EXTRAS_POR_EXT = {};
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

  // ---- tarefa "Detecção automática de Erro", subtarefa 1 ----
  // Contrato documentado em CONTRATOS_API.md §12 preservado explicitamente:
  // 'pending' é vocabulário legítimo de SUBTAREFA/deploy_requests/outbox,
  // mas NUNCA foi status de TAREFA — a listagem deve continuar respondendo
  // 400 citando os valores aceitos (a detecção automática de erro origem da
  // tarefa nasceu exatamente de uma chamada com ?status=pending).
  it('responde 400 para status=pending mantendo o contrato dos valores canônicos', async () => {
    const { service } = novoService();

    await expect(
      service.listarTarefasComStatusCalculado({ id: 640 } as never, { status: 'pending' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.listarTarefasComStatusCalculado({ id: 640 } as never, { status: 'pending' }),
    ).rejects.toThrow(/Status inválido: pending\. Valores aceitos: /);
    // A mensagem cita a lista completa e na ordem canônica de declaração.
    await expect(
      service.listarTarefasComStatusCalculado({ id: 640 } as never, { status: 'pending' }),
    ).rejects.toThrow(new RegExp(`Valores aceitos: ${API_DERIVED_TASK_STATUS_VALUES.join(', ')}`));
  });

  // ---- task-p2-1422 (subtarefa 2): runningHonesty aditivo ----

  it('repassa runningHonesty do motor quando presente no item', async () => {
    const honestidade = { state: 'ownerless', reason: 'running sem lease e sem sessão ativa / aguardando re-adoção', subtaskId: 99 };
    CAMPOS_EXTRAS_POR_EXT['task-3'] = { runningHonesty: honestidade };
    const { service } = novoService(TAREFAS_FIXTURE.filter((t) => t.externalId === 'task-3'));

    const resultado = await service.listarTarefasComStatusCalculado({ id: 640 } as never);

    expect(resultado[0].id).toBe(3);
    expect(resultado[0].runningHonesty).toEqual(honestidade);
  });

  it('devolve runningHonesty null quando o motor não envia o campo (legado)', async () => {
    // Fixture padrão: nenhum external_id tem entrada em RUNNING_HONESTY_POR_EXT.
    const { service } = novoService();

    const resultado = await service.listarTarefasComStatusCalculado(
      { id: 640 } as never,
      { status: 'ready' },
    );

    expect(resultado.map((t) => t.id)).toEqual([3]);
    expect(resultado[0].runningHonesty).toBeNull();
  });

  it('fallback neutro inclui runningHonesty null', async () => {
    // Resposta do motor fora do contrato (200 com body inválido) → fallback planned + nulls.
    // O service usa `http://` (motorHttpUrl), então o mock que vale é o de node:http;
    // re-mockar só https não exercitaria este caminho (bug detectado na subtarefa).
    vi.mocked(httpRequest).mockImplementation(((options: Record<string, unknown>, callback: (res: IncomingMessage) => void) => {
      const request = { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
      const res = {
        setEncoding: vi.fn(),
        statusCode: 200,
        on: vi.fn((evento: string, handler?: (chunk?: string) => void) => {
          if (evento === 'data') setImmediate(() => handler?.('{corrompido'));
          else if (evento === 'end') setImmediate(() => handler?.());
        }),
      } as unknown as IncomingMessage;
      void options;
      setImmediate(() => callback(res));
      return request;
    }) as never);
    const { service } = novoService(TAREFAS_FIXTURE.filter((t) => t.externalId === 'task-1'));

    const resultado = await service.listarTarefasComStatusCalculado({ id: 640 } as never);

    expect(resultado[0].status).toBe('planned');
    expect(resultado[0].runningHonesty).toBeNull();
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
