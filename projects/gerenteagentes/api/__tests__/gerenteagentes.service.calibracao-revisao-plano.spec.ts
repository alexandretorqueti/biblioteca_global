// @vitest-environment node
/**
 * Spec do service/controller — endpoint GET relatorios/calibracao-revisao-plano
 * e campo aditivo `task.planReview` no motor-detail (funcionalidade 9,
 * task-p2-1402/2499).
 *
 * Criterios cobertos:
 * - o service resolve o periodo (dias OU desde/ate, ou historico completo),
 *   executa a SQL canonica do modulo puro exatamente uma vez por chamada e
 *   devolve { periodo, totais, distribuicaoMudancas, porModelo, geradoEm };
 * - periodo invalido -> BadRequestException com mensagem PT-BR (nunca 500);
 * - tabela ausente (banco pre-migration 0153, ER_NO_SUCH_TABLE/1146) ->
 *   estrutura zerada sem erro;
 * - motorDetailTarefa expoe `task.planReview` quando ha linha em
 *   `task_plan_reviews`, e `null` quando nao ha revisao nem quando a consulta
 *   degrada (tabela ausente) — sem tocar nos campos existentes do detalhe;
 * - rota registrada com roles admin/gerente/operador e delegacao do controller
 *   repassando projeto + query { dias, desde, ate }.
 *
 * Mesmo padrao de mock de `gerenteagentes.service.calibracao-revisao.spec.ts`
 * (a agregacao real e provada no teste do modulo puro
 * `api/__tests__/calibracao-revisao-plano.spec.ts`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PATH_METADATA } from '@nestjs/common/constants';
import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { IncomingMessage } from 'node:http';

vi.mock('node:https', () => ({ request: vi.fn() }));
vi.mock('node:http', () => ({ request: vi.fn() }));
vi.mock('../../../apps/api/src/modules/crud/project-db.factory', () => ({
  PROJECT_DB_FACTORY: 'PROJECT_DB_FACTORY',
}));
vi.mock('../../../apps/api/src/modules/crud/schema-registry', () => ({
  SCHEMA_REGISTRY: 'SCHEMA_REGISTRY',
}));
vi.mock('../../../apps/api/src/modules/provision/provision.service', () => ({
  ProvisionService: class {},
}));
vi.mock('../../../apps/api/src/modules/realtime/realtime.service', () => ({
  RealtimeService: class {},
}));

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { GerenteAgentesService } from '../gerenteagentes.service';
import { GerenteAgentesController } from '../gerenteagentes.controller';
import { ROLES_KEY } from '../../../../apps/api/src/common/decorators/roles.decorator';
import {
  montarSqlCalibracaoRevisaoPlano,
  type TaskPlanReviewRow,
} from '../calibracao-revisao-plano';

const PROJETO = { id: 640, slug: 'gerenteagentes' } as never;

/** Reconstroi o texto SQL do objeto `SQL` passado ao driver (queryChunks). */
function textoExecutado(arg: unknown): string {
  const chunks = (arg as { queryChunks?: unknown[] })?.queryChunks;
  if (!Array.isArray(chunks)) {
    throw new Error(`db.execute recebeu algo que nao e uma query drizzle: ${String(arg)}`);
  }
  const flat = (list: unknown[]): string =>
    list
      .map((c) => {
        if (Array.isArray(c)) return flat(c);
        if (typeof c === 'string') return c;
        const value = (c as { value?: unknown })?.value;
        if (Array.isArray(value)) return flat(value);
        return '';
      })
      .join('');
  return flat(chunks);
}

const normalizar = (valor: string) => valor.replace(/\s+/g, ' ').trim();

function criarServiceComDb(execute: (...args: unknown[]) => Promise<[unknown[]]>) {
  const db = { execute };
  const factory = { obter: vi.fn().mockResolvedValue(db) };
  const configService = { get: () => undefined } as unknown as ConfigService;
  const service = new GerenteAgentesService(
    factory as never,
    {} as never,
    {} as never,
    configService,
  );
  return { service, factory };
}

/** Linha de `task_plan_reviews` no shape da SQL canonica (aliases camelCase). */
const REVIEW: TaskPlanReviewRow = {
  id: 9,
  taskId: 1200,
  veredito: 'alterado',
  modelo: 'llama-cpu-qwen4/qwen4-35b-a3b-cpu',
  provider: 'llama-cpu-qwen4',
  sessaoId: 'plan-review-1200',
  diffJson: JSON.stringify({ beforeCount: 6, afterCount: 5, changeTypes: { fusao: 1, divisao: 0, adicao: 0, remocao: 1, ajuste_escopo_criterio: 2 } }),
  subtarefasAntes: 6,
  subtarefasDepois: 5,
  skipAssinatura: null,
  justificativas: 'Fusao das subtarefas 3+4.',
  duracaoMs: '91200',
  criadoEm: new Date('2026-12-29T01:00:00Z'),
};

describe('GerenteAgentesService.listarCalibracaoRevisaoPlano — SQL canonica e contrato', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sem filtros: executa a SQL base uma vez no banco do motor e devolve o shape completo', async () => {
    const execute = vi.fn(async (..._args: unknown[]): Promise<[unknown[]]> => [[REVIEW]]);
    const { service, factory } = criarServiceComDb(execute);

    const resposta = await service.listarCalibracaoRevisaoPlano(PROJETO, {});

    expect(factory.obter).toHaveBeenCalledTimes(1);
    expect(factory.obter).toHaveBeenCalledWith({ id: 640 });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(normalizar(textoExecutado(execute.mock.calls[0]![0]))).toBe(
      normalizar(montarSqlCalibracaoRevisaoPlano({ desde: null, ate: null })),
    );
    expect(Object.keys(resposta).sort()).toEqual([
      'distribuicaoMudancas',
      'geradoEm',
      'periodo',
      'porModelo',
      'totais',
    ]);
    expect(resposta.periodo).toEqual({ desde: null, ate: null });
    expect(resposta.totais).toMatchObject({
      totalRevisoes: 1, identico: 0, alterado: 1, skip: 0, rejeitado: 0,
      pctAlterado: 100, duracaoMediaMs: 91200,
    });
    expect(resposta.distribuicaoMudancas).toEqual({ fusao: 1, divisao: 0, adicao: 0, remocao: 1, ajuste_escopo_criterio: 2 });
    expect(resposta.porModelo).toEqual([
      expect.objectContaining({
        modelo: 'llama-cpu-qwen4/qwen4-35b-a3b-cpu',
        provider: 'llama-cpu-qwen4',
        totalRevisoes: 1,
        pctAlterado: 100,
      }),
    ]);
    expect(Number.isNaN(Date.parse(resposta.geradoEm))).toBe(false);
  });

  it('dias=7 monta filtro desde; desde/ate montam os dois filtros na SQL executada', async () => {
    const execute = vi.fn(async (..._args: unknown[]): Promise<[unknown[]]> => [[]]);
    const { service } = criarServiceComDb(execute);

    const porDias = await service.listarCalibracaoRevisaoPlano(PROJETO, { dias: '7' });
    expect(porDias.periodo.desde).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(normalizar(textoExecutado(execute.mock.calls[0]![0]))).toContain(
      `AND criado_em >= '${porDias.periodo.desde}'`,
    );
    expect(porDias.periodo.ate).toBeNull();

    const porIntervalo = await service.listarCalibracaoRevisaoPlano(PROJETO, { desde: '2026-12-01', ate: '2026-12-29' });
    expect(normalizar(textoExecutado(execute.mock.calls[1]![0]))).toContain("AND criado_em >= '2026-12-01'");
    expect(normalizar(textoExecutado(execute.mock.calls[1]![0]))).toContain("AND criado_em <= '2026-12-29'");
    expect(porIntervalo.periodo).toEqual({ desde: '2026-12-01', ate: '2026-12-29' });
  });

  it('periodo invalido (dias nao inteiro, desde>ate, combinacao) -> 400 PT-BR sem tocar no banco', async () => {
    const execute = vi.fn(async (..._args: unknown[]): Promise<[unknown[]]> => [[]]);
    const { service, factory } = criarServiceComDb(execute);

    await expect(service.listarCalibracaoRevisaoPlano(PROJETO, { dias: 'abc' })).rejects.toThrow(BadRequestException);
    await expect(service.listarCalibracaoRevisaoPlano(PROJETO, { dias: 'abc' })).rejects.toThrow(/inteiro positivo/);
    await expect(
      service.listarCalibracaoRevisaoPlano(PROJETO, { desde: '2026-12-29', ate: '2026-12-01' }),
    ).rejects.toThrow(/posterior/);
    await expect(
      service.listarCalibracaoRevisaoPlano(PROJETO, { dias: '7', desde: '2026-12-01' }),
    ).rejects.toThrow(/apenas/i);
    expect(factory.obter).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('tabela ausente (ER_NO_SUCH_TABLE) -> estrutura zerada com periodo ecoado, nunca 500', async () => {
    const err = Object.assign(new Error("Table 'projeto_640.task_plan_reviews' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', errno: 1146 });
    const execute = vi.fn(async (..._args: unknown[]): Promise<[unknown[]]> => { throw err; });
    const { service } = criarServiceComDb(execute);

    const resposta = await service.listarCalibracaoRevisaoPlano(PROJETO, { desde: '2026-12-01' });

    expect(resposta.periodo).toEqual({ desde: '2026-12-01', ate: null });
    expect(resposta.totais).toEqual({
      totalRevisoes: 0, identico: 0, alterado: 0, skip: 0, rejeitado: 0,
      pctIdentico: 0, pctAlterado: 0, pctSkip: 0, pctRejeitado: 0, duracaoMediaMs: null,
    });
    expect(resposta.distribuicaoMudancas).toEqual({ fusao: 0, divisao: 0, adicao: 0, remocao: 0, ajuste_escopo_criterio: 0 });
    expect(resposta.porModelo).toEqual([]);
  });

  it('erro que nao e tabela ausente continua propagando (sem fail-open silencioso)', async () => {
    const execute = vi.fn(async (..._args: unknown[]): Promise<[unknown[]]> => { throw new Error('connection lost'); });
    const { service } = criarServiceComDb(execute);

    await expect(service.listarCalibracaoRevisaoPlano(PROJETO, {})).rejects.toThrow('connection lost');
  });
});

// ---------------------------------------------------------------------------
// motorDetailTarefa — campo aditivo task.planReview
// ---------------------------------------------------------------------------

function requestMock(): ReturnType<typeof vi.fn> {
  return vi.fn((_options: Record<string, unknown>, callback: (res: IncomingMessage) => void) => {
    const response = {
      setEncoding: vi.fn(),
      statusCode: 200,
      on: vi.fn((event: string, handler: (chunk?: string) => void) => {
        if (event === 'data') setImmediate(() => handler(JSON.stringify({ id: 'task-1', status: 'running' })));
        if (event === 'end') setImmediate(() => handler());
      }),
    } as unknown as IncomingMessage;
    setImmediate(() => callback(response));
    return { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
  });
}

/**
 * Mock mínimo do fluxo de `motorDetailTarefa` (mesma abordagem de
 * `gerenteagentes.service.motor-detail.spec.ts`): selects direcionados por
 * ordem/colunas e `execute` roteado pelo texto SQL — a consulta de
 * `task_plan_reviews` é identificada pela tabela na SQL canônica.
 */
function novoServiceComReview(planReviewRows: unknown[], opts: { failPlanReview?: boolean } = {}) {
  const task = { id: 1, externalId: 'task-1', titulo: 'Tarefa', projetoId: 640 };
  let orderedSelects = 0;
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          then: (onfulfilled: (valor: unknown) => void) => void Promise.resolve([task]).then(onfulfilled),
          limit: () => Promise.resolve([task]),
          orderBy: () => {
            const n = ++orderedSelects;
            // 1=subtarefas, 2=bloqueios por subtarefa, 3=sessoes (listas vazias:
            // o caso exercita apenas o ramo novo do planReview).
            return Promise.resolve(n === 1 ? [] : n === 2 ? [] : []);
          },
        }),
      }),
    }),
    execute: vi.fn(async (arg: unknown): Promise<[unknown[]]> => {
      const texto = textoExecutado(arg);
      if (texto.includes('task_plan_reviews')) {
        if (opts.failPlanReview) {
          throw Object.assign(new Error("Table 'projeto_640.task_plan_reviews' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', errno: 1146 });
        }
        return [planReviewRows];
      }
      return [[]]; // healthRows e demais execuções: sem linhas.
    }),
  };
  const config = { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined) } as unknown as ConfigService;
  const service = new GerenteAgentesService({ obter: () => Promise.resolve(db) } as never, {} as never, {} as never, config);
  return { service, execute: db.execute };
}

describe('GerenteAgentesService.motorDetailTarefa — campo aditivo task.planReview', () => {
  beforeEach(() => {
    vi.mocked(httpRequest).mockReset();
    vi.mocked(httpsRequest).mockReset();
    vi.mocked(httpRequest).mockImplementation(requestMock() as never);
    vi.mocked(httpsRequest).mockImplementation(requestMock() as never);
  });

  it('consulta a ultima revisao da tarefa com a SQL canonica ORDER BY id DESC LIMIT 1', async () => {
    const { service, execute } = novoServiceComReview([]);
    await service.motorDetailTarefa({} as never, 1);

    const chamadaReview = execute.mock.calls
      .map((c) => textoExecutado(c[0]))
      .find((t) => t.includes('task_plan_reviews'));
    expect(chamadaReview).toBeDefined();
    expect(chamadaReview).toContain('AND tarefa_id = 1');
    expect(chamadaReview).toContain('ORDER BY id DESC LIMIT 1');
    expect(chamadaReview).toContain('WHERE veredito IS NOT NULL');
  });

  it('expoe task.planReview normalizado quando ha revisao persistida', async () => {
    const { service } = novoServiceComReview([REVIEW]);
    const detail = (await service.motorDetailTarefa({} as never, 1)) as {
      task: Record<string, unknown>;
    };

    expect(detail.task.planReview).toMatchObject({
      id: 9,
      taskId: 1200,
      veredito: 'alterado',
      modelo: 'llama-cpu-qwen4/qwen4-35b-a3b-cpu',
      provider: 'llama-cpu-qwen4',
      subtarefasAntes: 6,
      subtarefasDepois: 5,
      duracaoMs: 91200,
    });
    // Campos existentes do detalhe permanecem intactos (aditivo puro).
    expect(detail.task).toMatchObject({ id: 'task-1', title: 'Tarefa', status: 'running' });
  });

  it('expoe task.planReview = null quando nao ha revisao (zero linhas)', async () => {
    const { service } = novoServiceComReview([]);
    const detail = (await service.motorDetailTarefa({} as never, 1)) as { task: Record<string, unknown> };

    expect(detail.task).toHaveProperty('planReview', null);
  });

  it('degrada para null (nunca 500) quando a tabela ainda nao existe no banco', async () => {
    const { service } = novoServiceComReview([], { failPlanReview: true });
    const detail = (await service.motorDetailTarefa({} as never, 1)) as { task: Record<string, unknown> };

    expect(detail.task).toHaveProperty('planReview', null);
    expect(detail.task).toMatchObject({ id: 'task-1' });
  });
});

describe('GerenteAgentesController — GET relatorios/calibracao-revisao-plano', () => {
  it('registra a rota com auth de projeto e roles admin/gerente/operador', () => {
    const proto = GerenteAgentesController.prototype as unknown as Record<string, unknown>;
    const handler = proto.listarCalibracaoRevisaoPlano as Object;
    expect(typeof handler).toBe('function');
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('relatorios/calibracao-revisao-plano');
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual(['admin', 'gerente', 'operador']);
  });

  it('delega ao service repassando o projeto corrente e os filtros de periodo', async () => {
    const listarCalibracaoRevisaoPlano = vi.fn().mockResolvedValue({
      periodo: { desde: null, ate: null },
      totais: { totalRevisoes: 0 },
      distribuicaoMudancas: { fusao: 0, divisao: 0, adicao: 0, remocao: 0, ajuste_escopo_criterio: 0 },
      porModelo: [],
      geradoEm: new Date().toISOString(),
    });
    const controller = new GerenteAgentesController(
      { listarCalibracaoRevisaoPlano } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const projeto = { id: 640, slug: 'gerenteagentes' } as never;

    const resposta = await controller.listarCalibracaoRevisaoPlano(projeto, '30', undefined, '2026-12-29');

    expect(listarCalibracaoRevisaoPlano).toHaveBeenCalledWith(projeto, { dias: '30', desde: undefined, ate: '2026-12-29' });
    expect(resposta.porModelo).toEqual([]);
    expect(typeof resposta.geradoEm).toBe('string');
  });
});
