// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { GerenteAgentesService } from '../gerenteagentes.service';

/**
 * Tarefas da Funcionalidade (task-p2-1219, subtarefa 1):
 *  - GET /gerenteagentes/funcionalidades (listarFuncionalidades) anexa
 *    `tarefas_vinculadas: [{ id, titulo, pausada }]` em cada item;
 *  - GET /gerenteagentes/funcionalidades/:id (obterFuncionalidade) anexa o
 *    mesmo campo;
 *  - funcionalidade sem tarefas retorna array vazio;
 *  - UMA única consulta agregada para toda a lista (sem N+1).
 *
 * O mock de dbDoMotor segue o padrão dos specs deste diretório
 * (Object.create na protótipo + substituição do método privado). O seletor
 * da consulta é identificado pela tabela referenciada no condicional
 * (queryChunks do drizzle) — mesmo mecanismo de motor-detail.spec.
 */

interface Chamada {
  tabela: string;
  temInArray: boolean;
  temOrderBy: boolean;
}

const FUNCIONALIDADES: Array<Record<string, unknown>> = [
  { id: 1, projectSlug: 'gerenteagentes', slug: 'alpha', nome: 'Alpha', status: 'em_andamento' },
  { id: 2, projectSlug: 'gerenteagentes', slug: 'beta', nome: 'Beta', status: 'em_andamento' },
  { id: 3, projectSlug: 'gerenteagentes', slug: 'sem-tarefas', nome: 'Sem Tarefas', status: 'em_andamento' },
];

const BLOQUEIOS_ATIVOS: Array<Record<string, unknown>> = [];

const TAREFAS_POR_FUNCIONALIDADE: Record<number, Array<Record<string, unknown>>> = {
  1: [
    { id: 10, titulo: 'Tarefa ativa um', pausedAt: null, funcionalidadeId: 1 },
    { id: 11, titulo: 'Tarefa pausada', pausedAt: new Date('2026-12-01T10:00:00Z'), funcionalidadeId: 1 },
  ],
  2: [
    { id: 12, titulo: 'Tarefa pausada dois', pausedAt: new Date('2026-12-02T10:00:00Z'), funcionalidadeId: 2 },
  ],
};

function novoServico(opcoes: {
  funcionalidades?: Array<Record<string, unknown>>;
  tarefas?: Record<number, Array<Record<string, unknown>>>;
  obterFuncionalidadeId?: number;
} = {}) {
  const service = Object.create(GerenteAgentesService.prototype) as GerenteAgentesService & Record<string, unknown>;
  const chamadas: Chamada[] = [];
  const funcRows = opcoes.funcionalidades ?? FUNCIONALIDADES;
  const obterId = opcoes.obterFuncionalidadeId;
  const tarefasRows = opcoes.tarefas ?? TAREFAS_POR_FUNCIONALIDADE;

  // Builder então/encadeável no padrão dos specs deste diretório: todo
  // nível do drizzle builder é resolvível como Promise.
  const builder = (resolverFinal: () => Promise<unknown[]>) => {
    const no: any = {
      then: (onfulfilled: (v: unknown) => unknown) => Promise.resolve(resolverFinal()).then(onfulfilled),
      catch: (onrejected: (e: unknown) => unknown) => Promise.resolve(resolverFinal()).catch(onrejected),
      finally: (fn: () => unknown) => Promise.resolve(resolverFinal()).finally(fn),
      limit: () => Promise.resolve(resolverFinal()),
      orderBy: () => Promise.resolve(resolverFinal()),
      where: () => builder(resolverFinal),
      from: () => builder(resolverFinal),
      leftJoin: () => builder(resolverFinal),
    };
    return no;
  };

  const db = {
    select: vi.fn(() => ({
      from: (tabela: unknown) => {
        const nomeTabela = tabelaName(tabela);
        if (nomeTabela === 'funcionalidades') {
          return builder(() => Promise.resolve(
            obterId != null ? funcRows.filter((f) => Number(f.id) === obterId) : funcRows,
          ));
        }
        return builder(async () => {
          if (nomeTabela === 'bloqueios') return BLOQUEIOS_ATIVOS;
          if (nomeTabela === 'tarefas') {
            const agregado = Object.values(tarefasRows).flat();
            chamadas.push({ tabela: 'tarefas', temInArray: true, temOrderBy: true });
            return agregado;
          }
          chamadas.push({ tabela: nomeTabela, temInArray: false, temOrderBy: false });
          return [];
        });
      },
    })),
  };
  (service as any).dbDoMotor = vi.fn().mockResolvedValue(db);
  return { service, chamadas };
}

type FuncRow = Record<string, any>;

const DRIZZLE_NAME: unique symbol = Symbol.for('drizzle:Name') as never;

function tabelaName(tabela: unknown): string {
  const t = tabela as Record<symbol, unknown> | null;
  return String(t?.[DRIZZLE_NAME] ?? '');
}

describe('GerenteAgentesService — tarefas_vinculadas das funcionalidades', () => {
  it('listarFuncionalidades: agrupa tarefas por funcionalidade com pausada true/false', async () => {
    const { service } = novoServico();

    const resultado = (await service.listarFuncionalidades({} as never)) as FuncRow[];

    expect(resultado.map((f) => f.id)).toEqual([1, 2, 3]);
    const [func1, func2] = resultado;
    expect(func1?.tarefas_vinculadas).toEqual([
      { id: 10, titulo: 'Tarefa ativa um', pausada: false },
      { id: 11, titulo: 'Tarefa pausada', pausada: true },
    ]);
    expect(func2?.tarefas_vinculadas).toEqual([
      { id: 12, titulo: 'Tarefa pausada dois', pausada: true },
    ]);
  });

  it('funcionalidade sem tarefas retorna tarefas_vinculadas vazio', async () => {
    const { service } = novoServico();

    const resultado = (await service.listarFuncionalidades({} as never)) as FuncRow[];

    const semTarefas = resultado.find((f) => f.id === 3);
    expect(semTarefas?.tarefas_vinculadas).toEqual([]);
  });

  it('listarFuncionalidades: UMA única consulta agregada para toda a lista (sem N+1)', async () => {
    const { service, chamadas } = novoServico();

    await service.listarFuncionalidades({} as never);

    const selectsTarefas = chamadas.filter((c) => c.tabela === 'tarefas');
    expect(selectsTarefas).toHaveLength(1);
  });

  it('listarFuncionalidades: lista vazia não dispara consulta de tarefas', async () => {
    const { service, chamadas } = novoServico({ funcionalidades: [] });

    const resultado = await service.listarFuncionalidades({} as never);

    expect(resultado).toEqual([]);
    expect(chamadas.some((c) => c.tabela === 'tarefas')).toBe(false);
  });

  it('obterFuncionalidade: anexa tarefas_vinculadas no mesmo shape da listagem', async () => {
    const { service } = novoServico();

    const resultado = (await service.obterFuncionalidade({} as never, 1)) as FuncRow;

    expect(resultado.id).toBe(1);
    expect(resultado.tarefas_vinculadas).toEqual([
      { id: 10, titulo: 'Tarefa ativa um', pausada: false },
      { id: 11, titulo: 'Tarefa pausada', pausada: true },
    ]);
  });

  it('obterFuncionalidade: funcionalidade sem tarefas retorna array vazio', async () => {
    const { service } = novoServico({ obterFuncionalidadeId: 3 });

    const resultado = (await service.obterFuncionalidade({} as never, 3)) as FuncRow;

    expect(resultado.id).toBe(3);
    expect(resultado.tarefas_vinculadas).toEqual([]);
  });

  it('bloqueios_ativos continua anexado junto com tarefas_vinculadas (campo existente preservado)', async () => {
    const { service } = novoServico();

    const resultado = (await service.listarFuncionalidades({} as never)) as FuncRow[];

    expect(resultado[0]).toMatchObject({ bloqueios_ativos: [] });
  });
});
