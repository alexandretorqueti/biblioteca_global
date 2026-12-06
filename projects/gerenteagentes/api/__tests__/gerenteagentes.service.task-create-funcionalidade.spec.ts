// @vitest-environment node
/**
 * Tarefa task-p2-1218 subtarefa 1 — POST /gerenteagentes/tarefas aceita
 * `funcionalidadeId` opcional. Cenários:
 *  - válido (mesmo projeto gerenciado) → gravado em tarefas.funcionalidade_id
 *    NA MESMA transação do insert (nenhuma chamada de vínculo separada);
 *  - inexistente → 404 e nenhuma transação/insert é aberto;
 *  - de outro projeto (projectSlug divergente) → 400 e nenhuma transação;
 *  - ausente/null → funcionalidade_id NULL, comportamento idêntico ao atual.
 */
import { describe, expect, it } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import { BadRequestException, NotFoundException } from '@nestjs/common';

import { GerenteAgentesService } from '../gerenteagentes.service';
import { tarefas, funcionalidades } from '../../schema';

interface InsertCall {
  table: unknown;
  values: Record<string, unknown>;
}

interface FuncionalidadeLinha {
  id: number;
  projectSlug: string;
  slug: string;
  nome: string;
}

function serviceComCaptura(opcoes: {
  funcionalidade?: FuncionalidadeLinha | null;
  managedProjectOverride?: Record<string, unknown>;
}) {
  const inserts: InsertCall[] = [];
  const transactionsAbertas: number[] = [];
  let selectFuncionalidadeChamadas = 0;
  const managedProject = {
    id: 2,
    slug: 'projeto-x',
    ativo: true,
    agenteId: 'agente-x',
    ...opcoes.managedProjectOverride,
  };

  const linhaTarefaCriada = () => ({
    id: 77,
    externalId: 'task-p2-77',
    projetoId: 2,
    titulo: 'Tarefa nova',
    descricao: null,
    tipo: 'desenvolvimento',
    funcionalidadeId: null,
    status: 'planned',
    pausedAt: new Date(),
  });

  const tx = {
    insert: (table: unknown) => ({
      values: async (values: Record<string, unknown>) => {
        inserts.push({ table, values });
        if (table === tarefas) return [{ insertId: 77 }];
        return [{ insertId: 1 }];
      },
    }),
    update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [linhaTarefaCriada()],
        }),
      }),
    }),
  };

  const db = {
    ...tx,
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          if (table === funcionalidades) {
            selectFuncionalidadeChamadas += 1;
            return {
              limit: async () =>
                opcoes.funcionalidade === undefined ? [] : [opcoes.funcionalidade],
            };
          }
          return { limit: async () => [managedProject] };
        },
      }),
    }),
    transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
      transactionsAbertas.push(transactionsAbertas.length + 1);
      return fn(tx);
    },
  };

  const config = { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined) } as unknown as ConfigService;
  const service = new GerenteAgentesService(
    { obter: () => Promise.resolve(db) } as never,
    {} as never,
    {} as never,
    config,
  );
  return { service, inserts, transactionsAbertas, contagemSelectFuncionalidade: () => selectFuncionalidadeChamadas };
}

const inputBase = {
  managedProjectId: 2,
  titulo: 'Tarefa nova',
};

describe('GerenteAgentesService.criarTarefa — funcionalidadeId opcional', () => {
  it('funcionalidadeId do mesmo projeto é gravado em tarefas.funcionalidade_id na MESMA transação da criação', async () => {
    const { service, inserts, transactionsAbertas } = serviceComCaptura({
      funcionalidade: { id: 9, projectSlug: 'projeto-x', slug: 'bloco-a', nome: 'Bloco A' },
    });

    const criada = await service.criarTarefa({ id: 640, slug: 'gerenteagentes' } as never, {
      ...inputBase,
      funcionalidadeId: 9,
    });

    const insertTarefa = inserts.find((item) => item.table === tarefas);
    expect(insertTarefa, 'deve haver um insert em tarefas').toBeDefined();
    expect(insertTarefa!.values.funcionalidadeId).toBe(9);
    // Mesma transação da criação: um único tx e nenhuma chamada separada de vínculo.
    expect(transactionsAbertas).toHaveLength(1);
    expect(criada).toMatchObject({ id: 77 });
  });

  it('funcionalidadeId inexistente → 404 e nenhuma tarefa é criada', async () => {
    const { service, inserts, transactionsAbertas } = serviceComCaptura({ funcionalidade: null });

    await expect(
      service.criarTarefa({ id: 640, slug: 'gerenteagentes' } as never, {
        ...inputBase,
        funcionalidadeId: 999,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(transactionsAbertas).toHaveLength(0);
    expect(inserts.some((item) => item.table === tarefas)).toBe(false);
  });

  it('funcionalidade de outro projeto (projectSlug divergente) → 400 e nenhuma tarefa é criada', async () => {
    const { service, inserts, transactionsAbertas } = serviceComCaptura({
      funcionalidade: { id: 9, projectSlug: 'outro-projeto', slug: 'bloco-a', nome: 'Bloco A' },
    });

    await expect(
      service.criarTarefa({ id: 640, slug: 'gerenteagentes' } as never, {
        ...inputBase,
        funcionalidadeId: 9,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(transactionsAbertas).toHaveLength(0);
    expect(inserts.some((item) => item.table === tarefas)).toBe(false);
  });

  it('payload sem funcionalidadeId mantém funcionalidade_id NULL e não consulta a tabela', async () => {
    const { service, inserts, contagemSelectFuncionalidade } = serviceComCaptura({});

    await service.criarTarefa({ id: 640, slug: 'gerenteagentes' } as never, {
      ...inputBase,
    });

    const insertTarefa = inserts.find((item) => item.table === tarefas);
    expect(insertTarefa!.values.funcionalidadeId).toBeNull();
    expect(contagemSelectFuncionalidade()).toBe(0);
  });

  it('funcionalidadeId null explícito também mantém o comportamento atual', async () => {
    const { service, inserts, contagemSelectFuncionalidade } = serviceComCaptura({});

    await service.criarTarefa({ id: 640, slug: 'gerenteagentes' } as never, {
      ...inputBase,
      funcionalidadeId: null,
    });

    const insertTarefa = inserts.find((item) => item.table === tarefas);
    expect(insertTarefa!.values.funcionalidadeId).toBeNull();
    expect(contagemSelectFuncionalidade()).toBe(0);
  });
});
