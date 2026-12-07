// @vitest-environment node
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { GerenteAgentesService } from '../gerenteagentes.service';

/**
 * Tarefas da Funcionalidade (task-p2-1219, subtarefa 1):
 *  - GET /gerenteagentes/funcionalidades (listarFuncionalidades) anexa
 *    `tarefas_vinculadas: [{ id, titulo, pausada, codigo }]` em cada item;
 *  - GET /gerenteagentes/funcionalidades/:id (obterFuncionalidade) anexa o
 *    mesmo campo;
 *  - funcionalidade sem tarefas retorna array vazio;
 *  - UMA única consulta agregada para toda a lista (sem N+1).
 *
 * task-p2-1229 (subtarefa 1): campo aditivo `codigo` (= tarefas.external_id)
 * no resumo vinculado; `excluirFuncionalidade` (404/409 funcionalidade_tem_tarefas /
 * 409 ambiente_teste_ativo / DELETE físico) e `desvincularTarefa` (400/404/409
 * vinculo_inexistente / UPDATE funcionalidadeId null) cobertos abaixo.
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
    { id: 10, titulo: 'Tarefa ativa um', pausedAt: null, externalId: 'TASK-10', funcionalidadeId: 1 },
    { id: 11, titulo: 'Tarefa pausada', pausedAt: new Date('2026-12-01T10:00:00Z'), externalId: null, funcionalidadeId: 1 },
  ],
  2: [
    { id: 12, titulo: 'Tarefa pausada dois', pausedAt: new Date('2026-12-02T10:00:00Z'), externalId: 'TASK-12', funcionalidadeId: 2 },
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
      { id: 10, titulo: 'Tarefa ativa um', pausada: false, codigo: 'TASK-10' },
      { id: 11, titulo: 'Tarefa pausada', pausada: true, codigo: null },
    ]);
    expect(func2?.tarefas_vinculadas).toEqual([
      { id: 12, titulo: 'Tarefa pausada dois', pausada: true, codigo: 'TASK-12' },
    ]);
  });

  it('regressão do shape aditivo: tarefas_vinculadas expõe exatamente { id, titulo, pausada, codigo } e os campos da funcionalidade permanecem', async () => {
    const { service } = novoServico();

    const resultado = (await service.listarFuncionalidades({} as never)) as FuncRow[];

    const itens = resultado[0]?.tarefas_vinculadas as Array<Record<string, unknown>>;
    expect(itens).toHaveLength(2);
    for (const item of itens) {
      expect(Object.keys(item).sort()).toEqual(['codigo', 'id', 'pausada', 'titulo']);
    }
    // Campos anteriores do contrato da funcionalidade intactos.
    expect(resultado[0]).toMatchObject({ id: 1, slug: 'alpha', nome: 'Alpha' });
    expect(resultado[0]).toHaveProperty('bloqueios_ativos');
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
      { id: 10, titulo: 'Tarefa ativa um', pausada: false, codigo: 'TASK-10' },
      { id: 11, titulo: 'Tarefa pausada', pausada: true, codigo: null },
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

// ============================================================================
// task-p2-1229 (subtarefa 1): excluirFuncionalidade + desvincularTarefa
//
// Mock de db com select/update/delete: `select.from(tabela)` resolve lazially
// as linhas do momento da chamada (o UPDATE muta as tarefas em memória, e o
// SELECT posterior devolve o estado novo); update/delete são capturados em
// `acoes` para provar que nada é apagado/gravado nos caminhos de recusa.
// ============================================================================

function novoServicoCrud(opcoes: {
  funcionalidade?: Record<string, unknown> | null;
  tarefas?: Array<Record<string, unknown>>;
} = {}) {
  const service = Object.create(GerenteAgentesService.prototype) as GerenteAgentesService & Record<string, unknown>;
  const funcRow = opcoes.funcionalidade ?? null;
  const tarefaRows = (opcoes.tarefas ?? []).map((t) => ({ ...t }));
  const acoes: string[] = [];
  const updates: Array<Record<string, unknown>> = [];

  const encadeavel = (resolver: () => unknown) => {
    const no: any = {
      then: (onfulfilled: (v: unknown) => unknown) => Promise.resolve(resolver()).then(onfulfilled),
      catch: (onrejected: (e: unknown) => unknown) => Promise.resolve(resolver()).catch(onrejected),
      finally: (fn: () => unknown) => Promise.resolve(resolver()).finally(fn),
      limit: () => Promise.resolve(resolver()),
      orderBy: () => Promise.resolve(resolver()),
      where: () => encadeavel(resolver),
      from: () => encadeavel(resolver),
    };
    return no;
  };

  const db = {
    select: vi.fn(() => ({
      from: (tabela: unknown) => {
        const nome = tabelaName(tabela);
        return encadeavel(() => {
          if (nome === 'funcionalidades') return funcRow ? [{ ...funcRow }] : [];
          if (nome === 'tarefas') return tarefaRows.map((t) => ({ ...t }));
          return [];
        });
      },
    })),
    update: vi.fn((tabela: unknown) => ({
      set: (vals: Record<string, unknown>) => ({
        where: () => Promise.resolve().then(() => {
          acoes.push(`update:${tabelaName(tabela)}`);
          updates.push(vals);
          for (const row of tarefaRows) row.funcionalidadeId = null;
        }),
      }),
    })),
    delete: vi.fn((tabela: unknown) => ({
      where: () => Promise.resolve().then(() => {
        acoes.push(`delete:${tabelaName(tabela)}`);
      }),
    })),
  };
  (service as any).dbDoMotor = vi.fn().mockResolvedValue(db);
  return { service, acoes, updates, tarefaRows };
}

describe('GerenteAgentesService — excluirFuncionalidade (task-p2-1229)', () => {
  const FUNC_BASE: Record<string, unknown> = {
    id: 7,
    projectSlug: 'gerenteagentes',
    slug: 'alpha',
    nome: 'Alpha',
    ambienteTesteStatus: null,
  };

  it('id inválido → 400 e nenhuma consulta de exclusão', async () => {
    const { service, acoes } = novoServicoCrud({ funcionalidade: FUNC_BASE });

    await expect(service.excluirFuncionalidade({} as never, 0)).rejects.toThrow(BadRequestException);
    expect(acoes.filter((a) => a.startsWith('delete'))).toHaveLength(0);
  });

  it('funcionalidade inexistente → 404 e nada é apagado', async () => {
    const { service, acoes } = novoServicoCrud({ funcionalidade: null });

    await expect(service.excluirFuncionalidade({} as never, 999)).rejects.toThrow(NotFoundException);
    expect(acoes.filter((a) => a.startsWith('delete'))).toHaveLength(0);
  });

  it('com ≥1 tarefa vinculada → 409 funcionalidade_tem_tarefas e nada é apagado', async () => {
    const { service, acoes } = novoServicoCrud({
      funcionalidade: FUNC_BASE,
      tarefas: [{ id: 10, titulo: 'Vinculada', funcionalidadeId: 7, pausedAt: null, externalId: 'TASK-10' }],
    });

    await expect(service.excluirFuncionalidade({} as never, 7)).rejects.toThrow(ConflictException);
    await expect(service.excluirFuncionalidade({} as never, 7)).rejects.toThrow('funcionalidade_tem_tarefas');
    expect(acoes.filter((a) => a.startsWith('delete'))).toHaveLength(0);
  });

  it.each(['subindo', 'ativo'] as const)(
    'ambienteTesteStatus=%s → 409 ambiente_teste_ativo e nada é apagado',
    async (status) => {
      const { service, acoes } = novoServicoCrud({
        funcionalidade: { ...FUNC_BASE, ambienteTesteStatus: status },
      });

      await expect(service.excluirFuncionalidade({} as never, 7)).rejects.toThrow(ConflictException);
      await expect(service.excluirFuncionalidade({} as never, 7)).rejects.toThrow('ambiente_teste_ativo');
      expect(acoes.filter((a) => a.startsWith('delete'))).toHaveLength(0);
    },
  );

  it('sem tarefas e sem ambiente ativo → DELETE físico e payload { id, slug, nome, excluida }', async () => {
    const { service, acoes } = novoServicoCrud({ funcionalidade: FUNC_BASE });

    const resultado = await service.excluirFuncionalidade({} as never, 7);

    expect(acoes).toContain('delete:funcionalidades');
    expect(resultado).toEqual({ id: 7, slug: 'alpha', nome: 'Alpha', excluida: true });
  });

  it.each(['erro', 'derrubando'] as const)(
    'ambienteTesteStatus=%s não bloqueia a exclusão (só subindo/ativo seguram)',
    async (status) => {
      const { service, acoes } = novoServicoCrud({
        funcionalidade: { ...FUNC_BASE, ambienteTesteStatus: status },
      });

      const resultado = await service.excluirFuncionalidade({} as never, 7);

      expect(acoes).toContain('delete:funcionalidades');
      expect(resultado).toMatchObject({ excluida: true });
    },
  );
});

describe('GerenteAgentesService — desvincularTarefa (task-p2-1229)', () => {
  const TAREFA_VINCULADA = { id: 10, titulo: 'Vinculada', funcionalidadeId: 7, pausedAt: null, externalId: 'TASK-10' };

  it.each([
    { rotulo: 'funcionalidadeId inválido', args: [0, 10] as const },
    { rotulo: 'taskId inválido', args: [7, -3] as const },
  ])('$rotulo → 400 sem tocar no banco', async ({ args }) => {
    const { service, acoes } = novoServicoCrud({ funcionalidade: { id: 7 }, tarefas: [TAREFA_VINCULADA] });

    await expect(service.desvincularTarefa({} as never, args[0], args[1])).rejects.toThrow(BadRequestException);
    expect(acoes).toHaveLength(0);
  });

  it('tarefa inexistente → 404', async () => {
    const { service, acoes } = novoServicoCrud({ funcionalidade: { id: 7 }, tarefas: [] });

    await expect(service.desvincularTarefa({} as never, 7, 10)).rejects.toThrow(NotFoundException);
    await expect(service.desvincularTarefa({} as never, 7, 10)).rejects.toThrow('Tarefa não encontrada');
    expect(acoes).toHaveLength(0);
  });

  it('funcionalidade inexistente → 404', async () => {
    const { service, acoes } = novoServicoCrud({ funcionalidade: null, tarefas: [TAREFA_VINCULADA] });

    await expect(service.desvincularTarefa({} as never, 7, 10)).rejects.toThrow(NotFoundException);
    await expect(service.desvincularTarefa({} as never, 7, 10)).rejects.toThrow('Funcionalidade não encontrada');
    expect(acoes).toHaveLength(0);
  });

  it('tarefa vinculada a outra funcionalidade → 409 vinculo_inexistente e nenhum UPDATE', async () => {
    const { service, acoes, tarefaRows } = novoServicoCrud({
      funcionalidade: { id: 7 },
      tarefas: [{ ...TAREFA_VINCULADA, funcionalidadeId: 8 }],
    });

    await expect(service.desvincularTarefa({} as never, 7, 10)).rejects.toThrow(ConflictException);
    await expect(service.desvincularTarefa({} as never, 7, 10)).rejects.toThrow('vinculo_inexistente');
    expect(acoes.filter((a) => a.startsWith('update'))).toHaveLength(0);
    expect(tarefaRows[0]?.funcionalidadeId).toBe(8);
  });

  it('sucesso → UPDATE com funcionalidadeId null + updatedAt e retorna a tarefa atualizada', async () => {
    const { service, acoes, updates, tarefaRows } = novoServicoCrud({
      funcionalidade: { id: 7 },
      tarefas: [TAREFA_VINCULADA],
    });

    const resultado = (await service.desvincularTarefa({} as never, 7, 10)) as Record<string, unknown>;

    expect(acoes).toContain('update:tarefas');
    expect(updates).toHaveLength(1);
    expect(updates[0]?.funcionalidadeId).toBeNull();
    expect(updates[0]?.updatedAt).toBeInstanceOf(Date);
    expect(resultado.id).toBe(10);
    expect(resultado.funcionalidadeId).toBeNull();
    expect(tarefaRows[0]?.funcionalidadeId).toBeNull();
  });
});
