// @vitest-environment node
/**
 * task-p2-1267 subtarefa 2 — idempotência por external_id em criarTarefa.
 * Padrão gerenteagentes.service.task-create-funcionalidade.spec.ts (service com
 * db fake roteado por tabela). Cenários:
 *  - external_id já existente → devolve a tarefa com created:false, SEM abrir
 *    transação e sem INSERT (não re-dispara gatilhos);
 *  - external_id novo → INSERT + UPDATE gravam o external_id informado (e o
 *    outbox TASK_CREATED usa o mesmo id), resposta sem a flag created;
 *  - corrida no UNIQUE (ER_DUP_ENTRY no UPDATE) → transação desfeita, re-SELECT
 *    devolve a existente com created:false;
 *  - external_id ausente → comportamento atual preservado (auto `task-p<p>-<id>`);
 *  - external_id vazio/maior que 64 → 400 antes de qualquer consulta.
 */
import { describe, expect, it } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import { BadRequestException } from '@nestjs/common';

import { GerenteAgentesService } from '../gerenteagentes.service';
import { tarefas, tarefaDependencias, projetosCaptados } from '../../schema';

const linhaExistente = {
  id: 42,
  externalId: 'captura-9',
  projetoId: 2,
  titulo: 'Tarefa de antes',
  descricao: null,
  tipo: 'desenvolvimento',
  funcionalidadeId: null,
  status: 'planned',
};

const linhaTarefaCriada = () => ({
  id: 77,
  externalId: 'captura-9',
  projetoId: 2,
  titulo: 'Tarefa nova',
  descricao: null,
  tipo: 'desenvolvimento',
  funcionalidadeId: null,
  status: 'planned',
  pausedAt: new Date(),
});

const managedProject = { id: 2, slug: 'projeto-x', ativo: true, agenteId: 'agente-x' };

/** Cadeia de select fake: awaitable (deps) e com .limit (lookup). */
function fakeSelect(rows: unknown[]) {
  const promise = Promise.resolve(rows);
  return {
    limit: (n: number) => promise.then((r) => r.slice(0, n)),
    then: (
      onFulfilled?: (value: unknown[]) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => promise.then(onFulfilled, onRejected),
  };
}

function serviceComExterno(opcoes: {
  /** Linhas devolvidas pelo SELECT por external_id em tarefas (por chamada). */
  linhasTarefas?: unknown[][];
  /** Erro a ser lançado pelo UPDATE dentro da transação (colisão de UNIQUE). */
  erroNoUpdate?: unknown;
}) {
  const inserts: Array<{ table: unknown; values: unknown }> = [];
  const updates: Array<Record<string, unknown>> = [];
  const transacoes: number[] = [];
  let selectTarefasCount = 0;

  const rotearDb = (table: unknown) => {
    if (table === projetosCaptados) return [managedProject];
    if (table === tarefas) {
      const linhas = opcoes.linhasTarefas ?? [];
      const idx = Math.min(selectTarefasCount, linhas.length - 1);
      selectTarefasCount += 1;
      return idx >= 0 && linhas.length > 0 ? (linhas[idx] ?? []) : [];
    }
    if (table === tarefaDependencias) return [{ dependeDeTarefaId: 11 }];
    return [];
  };

  const tx = {
    insert: (table: unknown) => ({
      values: async (values: unknown) => {
        inserts.push({ table, values });
        if (table === tarefas) return [{ insertId: 77 }];
        return [{ insertId: 1 }];
      },
    }),
    update: () => ({
      set: (valores: Record<string, unknown>) => {
        updates.push(valores);
        if (opcoes.erroNoUpdate) throw opcoes.erroNoUpdate;
        return { where: () => Promise.resolve() };
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [linhaTarefaCriada()] }),
      }),
    }),
  };

  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => fakeSelect(rotearDb(table)),
      }),
    }),
    transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
      transacoes.push(transacoes.length + 1);
      return fn(tx);
    },
  };

  const config = {
    get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined),
  } as unknown as ConfigService;
  const service = new GerenteAgentesService(
    { obter: () => Promise.resolve(db) } as never,
    {} as never,
    {} as never,
    config,
  );
  return { service, inserts, updates, transacoes };
}

const projeto = { id: 640, slug: 'gerenteagentes' } as never;
const inputBase = { managedProjectId: 2, titulo: 'Tarefa nova' };

describe('GerenteAgentesService.criarTarefa — idempotência por external_id', () => {
  it('external_id existente → created:false, sem transação e sem INSERT', async () => {
    const { service, inserts, transacoes } = serviceComExterno({
      linhasTarefas: [[linhaExistente]],
    });

    const resultado = await service.criarTarefa(projeto, {
      ...inputBase,
      externalId: 'captura-9',
    });

    expect(resultado).toMatchObject({ id: 42, externalId: 'captura-9', created: false });
    expect((resultado as { dependsOnTaskIds?: number[] }).dependsOnTaskIds).toEqual([11]);
    expect(transacoes).toHaveLength(0);
    expect(inserts).toHaveLength(0);
  });

  it('external_id novo → INSERT e UPDATE gravam o id informado; outbox usa o mesmo id', async () => {
    const { service, inserts, updates } = serviceComExterno({
      linhasTarefas: [[]], // pré-SELECT: não existe
    });

    const resultado = await service.criarTarefa(projeto, {
      ...inputBase,
      externalId: 'captura-9',
    });

    const insertTarefa = inserts.find((i) => i.table === tarefas);
    expect(insertTarefa).toBeDefined();
    expect(updates.some((u) => (u as { externalId?: string }).externalId === 'captura-9')).toBe(true);
    expect(updates.some((u) => String((u as { externalId?: string }).externalId ?? '').startsWith('task-p'))).toBe(false);
    const outbox = inserts.find((i) => (i.values as { type?: string })?.type === 'TASK_CREATED');
    expect((outbox?.values as { taskId: string }).taskId).toBe('captura-9');
    // Caminho de criação NÃO ganha flag criada:false — controller marca created:true.
    expect((resultado as { created?: boolean }).created).toBeUndefined();
  });

  it('corrida no UNIQUE (ER_DUP_ENTRY no UPDATE) → re-SELECT devolve existente com created:false', async () => {
    const { service } = serviceComExterno({
      linhasTarefas: [[], [linhaExistente]], // pré-SELECT vazio; re-SELECT acha a concorrente
      erroNoUpdate: Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' }),
    });

    const resultado = await service.criarTarefa(projeto, {
      ...inputBase,
      externalId: 'captura-9',
    });

    expect(resultado).toMatchObject({ id: 42, created: false });
  });

  it('external_id ausente → comportamento atual preservado (auto task-p<projeto>-<id>)', async () => {
    const { service, updates } = serviceComExterno({});

    await service.criarTarefa(projeto, inputBase);

    expect(
      updates.some((u) => (u as { externalId?: string }).externalId === 'task-p2-77'),
    ).toBe(true);
  });

  it('external_id vazio ou acima de 64 caracteres → 400 antes de qualquer SELECT', async () => {
    const { service, transacoes } = serviceComExterno({});

    await expect(
      service.criarTarefa(projeto, { ...inputBase, externalId: '   ' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.criarTarefa(projeto, { ...inputBase, externalId: 'x'.repeat(65) }),
    ).rejects.toThrow('64 caracteres');
    expect(transacoes).toHaveLength(0);
  });

  it('sem titulo → 400 do próprio service (ordem: titulo antes do external_id)', async () => {
    const { service } = serviceComExterno({});
    await expect(
      service.criarTarefa(projeto, { managedProjectId: 2, externalId: 'captura-9' }),
    ).rejects.toThrow('Título da tarefa é obrigatório');
  });

  it('regression: erro não-duplicate no caminho de criação não é engolido pelo catch', async () => {
    const { service } = serviceComExterno({
      linhasTarefas: [[]],
      erroNoUpdate: Object.assign(new Error('MySQL indisponível'), { code: 'ECONNRESET' }),
    });

    await expect(
      service.criarTarefa(projeto, { ...inputBase, externalId: 'captura-9' }),
    ).rejects.toThrow('MySQL indisponível');
  });
});
