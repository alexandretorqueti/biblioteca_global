// @vitest-environment node
/**
 * Visibilidade do projeto de origem (roteador-macro-executor-projeto-20261215,
 * subtarefa 3; incidente NicaPetShop 2026-12-16):
 *
 * - `GET /gerenteagentes/tarefas-com-status` expõe origemProjetoId/slug/nome
 *   e origemDivergente por tarefa;
 * - `GET /gerenteagentes/tarefas/:id/motor-detail` expõe os mesmos campos no
 *   objeto `task` (inclusive no ramo exists:false — tarefa ainda não enviada
 *   ao motor, caso do setup histórico no projeto 1);
 * - fallback: coluna `origem_projeto_id` NULL (linhas históricas) deriva o
 *   slug do external_id (`macro-<slug>-<n>` / `setup-<slug>`) e resolve o
 *   projeto por slug;
 * - regressão do caso 1299/1300: setup-nicapetshop no projeto biblioteca-global
 *   (id=1) com origem projeto 18 → origemDivergente=true.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { IncomingMessage } from 'node:http';

vi.mock('node:https', () => ({ request: vi.fn() }));
vi.mock('node:http', () => ({ request: vi.fn() }));

import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { GerenteAgentesService } from '../gerenteagentes.service';

const PROJETO_EXECUTOR = { id: 1, slug: 'biblioteca-global', nome: 'Biblioteca Global' };
const PROJETO_ORIGEM = { id: 18, slug: 'nicapetshop', nome: 'NicaPetShop' };

let motorBody = '{"status":"planned"}';

function requestMock(): ReturnType<typeof vi.fn> {
  return vi.fn((_options: Record<string, unknown>, callback: (res: IncomingMessage) => void) => {
    const response = {
      setEncoding: vi.fn(),
      statusCode: 200,
      on: vi.fn((event: string, handler: (chunk?: string) => void) => {
        if (event === 'data') setImmediate(() => handler(motorBody));
        if (event === 'end') setImmediate(() => handler());
      }),
    } as unknown as IncomingMessage;
    setImmediate(() => callback(response));
    return { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
  });
}

/**
 * DB fake: discrimina as tabelas pelos nomes referenciados nos condicional
 * (mesma técnica do spec motor-detail). `tarefas` devolve `linhasTarefas`;
 * `projetos_captados` devolve os dois projetos conhecidos (lookup por id ou
 * slug via filtro inArray nos queryChunks).
 */
function novoService(
  linhasTarefas: Array<Record<string, unknown>>,
): { service: GerenteAgentesService; chamadasDb: string[] } {
  const chamadasDb: string[] = [];
  const projetos = [PROJETO_EXECUTOR, PROJETO_ORIGEM];
  const db = {
    select: () => ({
      from: (tabela: { name?: string }) => {
        const nomeTabela = String(
          (tabela as Record<symbol, unknown>)[Symbol.for('drizzle:Name')] ?? tabela.name ?? '',
        );
        chamadasDb.push(nomeTabela);
        return {
          where: (where?: unknown) => {
            if (nomeTabela === 'projetos_captados') {
              // Extrai os valores dos binds (in/eq) do SQL simulado: inArray
              // aninha os valores num chunk-array; eq/BindParam carregam o
              // valor em `.value`.
              const w = where as { queryChunks?: Array<{ queryChunks?: unknown[] }> } | null;
              const flat = (w?.queryChunks ?? []).flatMap((c) => c?.queryChunks ?? [c]);
              const valores = flat
                .flatMap((c) => (Array.isArray(c)
                  ? c.map((p: unknown) => (p && typeof p === 'object' && 'value' in (p as Record<string, unknown>) ? (p as { value: unknown }).value : p))
                  : []))
                .concat(
                  flat
                    .filter((c) => c && typeof c === 'object' && !Array.isArray(c) && 'value' in (c as Record<string, unknown>))
                    .map((c) => (c as { value: unknown }).value),
                );
              const filtrados = valores.length === 0
                ? projetos
                : projetos.filter((p) => valores.some((v) => v === p.id || v === p.slug));
              return {
                then: (onfulfilled: (valor: unknown) => void) => void Promise.resolve(filtrados).then(onfulfilled),
                toQuery: () => ({ sql: '', params: [] }),
                limit: () => Promise.resolve(filtrados),
              };
            }
            // `tarefas` devolve as linhas do caso; demais tabelas (dependências,
            // subtarefas, sessões, motor_*) devolvem vazio — o spec só exercita
            // o enriquecimento de origem.
            const resultado = nomeTabela === 'tarefas' ? linhasTarefas : [];
            return {
              then: (onfulfilled: (valor: unknown) => void) => void Promise.resolve(resultado).then(onfulfilled),
              toQuery: () => ({ sql: '', params: [] }),
              limit: () => Promise.resolve(resultado),
              orderBy: () => Promise.resolve(resultado),
            };
          },
        };
      },
    }),
    execute: vi.fn(async () => [[], []]),
  };
  const config = { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined) } as unknown as ConfigService;
  return {
    service: new GerenteAgentesService(
      { obter: () => Promise.resolve(db) } as never,
      {} as never,
      {} as never,
      config,
    ),
    chamadasDb,
  };
}

beforeEach(() => {
  motorBody = '{"status":"planned"}';
  vi.mocked(httpRequest).mockReset();
  vi.mocked(httpsRequest).mockReset();
  vi.mocked(httpRequest).mockImplementation(requestMock() as never);
  vi.mocked(httpsRequest).mockImplementation(requestMock() as never);
});

describe('GerenteAgentesService — projeto de origem em tarefas-com-status', () => {
  it('expõe origemProjetoId/slug/nome e origemDivergente=true quando a coluna aponta para outro projeto (caso 1300)', async () => {
    const { service } = novoService([
      { id: 1300, projetoId: 1, externalId: 'macro-nicapetshop-1', origemProjetoId: 18, titulo: 'Macro 1', dependsOnTaskId: null },
    ]);

    const resultado = await service.listarTarefasComStatusCalculado({ id: 640 } as never);

    expect(resultado[0]).toMatchObject({
      id: 1300,
      projetoId: 1,
      origemProjetoId: 18,
      origemProjetoSlug: 'nicapetshop',
      origemProjetoNome: 'NicaPetShop',
      origemDivergente: true,
    });
  });

  it('fallback: origem_projeto_id NULL deriva o slug do external_id macro-<slug>-<n> e resolve o projeto por slug (linha histórica)', async () => {
    const { service } = novoService([
      { id: 1299, projetoId: 1, externalId: 'macro-nicapetshop-1', origemProjetoId: null, titulo: 'Setup histórico', dependsOnTaskId: null },
    ]);

    const resultado = await service.listarTarefasComStatusCalculado({ id: 640 } as never);

    expect(resultado[0]).toMatchObject({
      origemProjetoId: 18,
      origemProjetoSlug: 'nicapetshop',
      origemProjetoNome: 'NicaPetShop',
      origemDivergente: true,
    });
  });

  it('tarefa sem origem declarada e external_id comum não dispara lookup nem marca divergência', async () => {
    const { service, chamadasDb } = novoService([
      { id: 10, projetoId: 1, externalId: 'task-biblioteca-10', origemProjetoId: null, titulo: 'Comum', dependsOnTaskId: null },
    ]);

    const resultado = await service.listarTarefasComStatusCalculado({ id: 640 } as never);

    expect(resultado[0]).toMatchObject({
      origemProjetoId: null,
      origemProjetoSlug: null,
      origemDivergente: false,
    });
    expect(chamadasDb).not.toContain('projetos_captados');
  });

  it('origem igual ao projeto da tarefa → origemDivergente=false (tarefa materializada no próprio projeto)', async () => {
    const { service } = novoService([
      { id: 20, projetoId: 18, externalId: 'macro-nicapetshop-1', origemProjetoId: 18, titulo: 'No próprio projeto', dependsOnTaskId: null },
    ]);

    const resultado = await service.listarTarefasComStatusCalculado({ id: 640 } as never);

    expect(resultado[0]).toMatchObject({
      origemProjetoId: 18,
      origemProjetoSlug: 'nicapetshop',
      origemDivergente: false,
    });
  });

  // Subtarefa task-p2-1371/2421: a listagem do mapa expõe as propriedades antes
  // invisíveis, normalizadas em camelCase — `pausada` derivada de
  // pausedAt != null (fonte única, sem coluna nova) e coerção numérica
  // (hardTimeoutMs chega como string crua e sai number).
  it('expõe pausada/pausedAt/autoStart/urgente/limites/metadados normalizados por tarefa na listagem', async () => {
    const { service } = novoService([
      {
        id: 30,
        projetoId: 1,
        externalId: 'task-pausada-30',
        origemProjetoId: null,
        titulo: 'Pausada',
        dependsOnTaskId: null,
        pausedAt: new Date('2026-12-26T12:00:00Z'),
        autoStart: false,
        urgente: true,
        maxRework: 4,
        hardTimeoutMs: '600000',
        funcionalidadeId: 7,
        tipo: 'automacao',
        bootRetryCount: 1,
        createdAt: new Date('2026-12-20T10:00:00Z'),
        updatedAt: new Date('2026-12-26T12:00:00Z'),
      },
      { id: 31, projetoId: 1, externalId: 'task-viva-31', origemProjetoId: null, titulo: 'Ativa', dependsOnTaskId: null },
    ]);

    const resultado = await service.listarTarefasComStatusCalculado({ id: 640 } as never);
    const pausada = resultado.find((t) => Number(t.id) === 30);
    const viva = resultado.find((t) => Number(t.id) === 31);

    expect(pausada).toMatchObject({
      pausada: true,
      pausedAt: new Date('2026-12-26T12:00:00Z'),
      autoStart: false,
      urgente: true,
      maxRework: 4,
      hardTimeoutMs: 600_000,
      externalId: 'task-pausada-30',
      funcionalidadeId: 7,
      tipo: 'automacao',
      bootRetryCount: 1,
    });
    expect(pausada).toHaveProperty('createdAt');
    expect(pausada).toHaveProperty('updatedAt');
    // Linha sem as colunas novas → valores neutros (pausada=false), nunca undefined.
    expect(viva).toMatchObject({
      pausada: false,
      pausedAt: null,
      autoStart: false,
      urgente: false,
      maxRework: null,
      hardTimeoutMs: null,
      bootRetryCount: 0,
    });
  });
});

describe('GerenteAgentesService — projeto de origem no motor-detail', () => {
  it('expõe origemProjetoId/slug/nome no objeto task quando a coluna está preenchida', async () => {
    const { service } = novoService([
      { id: 1300, projetoId: 1, externalId: 'macro-nicapetshop-1', origemProjetoId: 18, titulo: 'Macro 1', descricao: null, dependsOnTaskId: null },
    ]);

    const detail = (await service.motorDetailTarefa({ id: 640 } as never, 1300)) as Record<string, any>;

    expect(detail.task).toMatchObject({
      origemProjetoId: 18,
      origemProjetoSlug: 'nicapetshop',
      origemProjetoNome: 'NicaPetShop',
      origemDivergente: true,
    });
  });

  it('fallback setup-<slug>: setup-nicapetshop no projeto 1 sem coluna → origem 18 divergente (regressão 1299/1300)', async () => {
    const { service } = novoService([
      { id: 1299, projetoId: 1, externalId: 'setup-nicapetshop', origemProjetoId: null, titulo: 'Setup do projeto: NicaPetShop', descricao: null, dependsOnTaskId: null },
    ]);

    const detail = (await service.motorDetailTarefa({ id: 640 } as never, 1299)) as Record<string, any>;

    expect(detail.task).toMatchObject({
      origemProjetoId: 18,
      origemProjetoSlug: 'nicapetshop',
      origemProjetoNome: 'NicaPetShop',
      origemDivergente: true,
    });
  });

  it('tarefa comum (sem origem) → campos nulos e origemDivergente=false', async () => {
    const { service } = novoService([
      { id: 11, projetoId: 1, externalId: 'task-biblioteca-11', origemProjetoId: null, titulo: 'Comum', descricao: null, dependsOnTaskId: null },
    ]);

    const detail = (await service.motorDetailTarefa({ id: 640 } as never, 11)) as Record<string, any>;

    expect(detail.task).toMatchObject({
      origemProjetoId: null,
      origemProjetoSlug: null,
      origemDivergente: false,
    });
  });
});
