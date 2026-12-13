// @vitest-environment node
/**
 * task-p2-1278 subtarefa 4 — vaga única de urgência RETIDA até o deploy.
 * Wiring de criarTarefa (o predicado SQL é provado contra MySQL real em
 * gerenteagentes.service.urgent-slot-deploy.functional.spec.ts):
 *  - urgente ocupando a vaga (não-terminal OU completed-sem-deploy) → 409
 *    ANTES de qualquer INSERT, sem outbox, transação desfeita;
 *  - checagem é atômica: lock `FOR UPDATE` do projeto vem ANTES da leitura de
 *    ocupação, e ambas dentro do MESMO tx do INSERT (dois creates
 *    concorrentes não furam a vaga — serializados pela linha do projeto);
 *  - sem ocupação → criação segue com urgente=true gravada;
 *  - tarefa não-urgente não toca no lock nem na checagem;
 *  - tipo != 'desenvolvimento' → 400 ANTES de abrir transação;
 *  - retry de urgente com mesmo external_id → idempotência (task-p2-1267)
 *    devolve a existente com created:false sem abrir transação.
 * Padrão fake-db de gerenteagentes.service.create-external-id.spec.ts.
 */
import { describe, expect, it } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import { BadRequestException, ConflictException } from '@nestjs/common';

import { GerenteAgentesService } from '../gerenteagentes.service';
import {
  tarefas,
  tarefaDependencias,
  tarefaEventos,
  motorOutbox,
  realtimeEventOutbox,
  projetosCaptados,
} from '../../schema';

const managedProject = { id: 2, slug: 'projeto-x', ativo: true, agenteId: 'agente-x' };

const linhaTarefaCriada = () => ({
  id: 77,
  externalId: 'task-p2-77',
  projetoId: 2,
  titulo: 'Urgente nova',
  descricao: null,
  tipo: 'desenvolvimento',
  funcionalidadeId: null,
  urgente: true,
  pausedAt: new Date(),
});

/** Linha devolvida pelo SELECT de ocupação quando a vaga está tomada. */
const linhaUrgenteOcupando = {
  id: 10,
  externalId: 'task-p2-10',
  titulo: 'Urgente verified aguardando deploy',
};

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

const nomeTabela = (table: unknown) => {
  if (table === tarefas) return 'tarefas';
  if (table === tarefaEventos) return 'tarefa_eventos';
  if (table === motorOutbox) return 'motor_outbox';
  if (table === realtimeEventOutbox) return 'realtime_event_outbox';
  if (table === tarefaDependencias) return 'tarefa_dependencias';
  return 'outra';
};

/** Renderiza um fragmento `sql` do drizzle sem session (queryChunks recursivo). */
function textoSql(frag: unknown): string {
  const f = frag as { queryChunks?: unknown[]; value?: unknown; name?: unknown };
  if (Array.isArray(f?.queryChunks)) return f.queryChunks.map(textoSql).join('');
  if (Array.isArray(f?.value)) return f.value.join('');
  if (typeof f?.value === 'string') return f.value;
  if (f && typeof f === 'object' && typeof f.name === 'string') return f.name;
  return String(frag);
}

function serviceUrgente(opcoes: {
  /** Linhas do SELECT de ocupação dentro da transação ([] = vaga livre). */
  ocupacao?: unknown[];
  /** Linhas por chamada ao SELECT prévio por external_id em tarefas. */
  linhasTarefas?: unknown[][];
} = {}) {
  /** Ordem das operações dentro da transação (prova atomicidade/ordem). */
  const ops: string[] = [];
  const inserts: Array<{ table: unknown; values: unknown }> = [];
  const transacoes: number[] = [];
  let capturedOcupacaoWhere: unknown;
  let selectTarefasCount = 0;

  const rotearDb = (table: unknown) => {
    if (table === projetosCaptados) return [managedProject];
    if (table === tarefas) {
      const linhas = opcoes.linhasTarefas ?? [];
      const idx = Math.min(selectTarefasCount, linhas.length - 1);
      selectTarefasCount += 1;
      return idx >= 0 && linhas.length > 0 ? (linhas[idx] ?? []) : [];
    }
    return [];
  };

  const tx = {
    execute: async (query: unknown) => {
      // Lock da linha do projeto gerenciado (FOR UPDATE) — primeiro gesto do tx.
      const texto = textoSql(query);
      if (!/FOR\s+UPDATE/i.test(texto)) throw new Error(`tx.execute inesperado: ${texto}`);
      ops.push('lock');
      return [[{ id: managedProject.id }], []];
    },
    select: () => ({
      from: (table: unknown) => ({
        // SELECT de ocupação: tarefas LEFT JOIN task_runtime_facts.
        leftJoin: () => ({
          where: (cond: unknown) => ({
            limit: async (n: number) => {
              if (table !== tarefas) throw new Error('ocupação deveria ler de tarefas');
              ops.push('ocupacao');
              capturedOcupacaoWhere = cond;
              return (opcoes.ocupacao ?? []).slice(0, n);
            },
          }),
        }),
        // Re-SELECT da tarefa criada pós-UPDATE.
        where: () => ({
          limit: async () => {
            ops.push('select-criada');
            return [linhaTarefaCriada()];
          },
        }),
      }),
    }),
    insert: (table: unknown) => ({
      values: async (values: unknown) => {
        ops.push(`insert:${nomeTabela(table)}`);
        inserts.push({ table, values });
        if (table === tarefas) return [{ insertId: 77 }];
        return [{ insertId: 1 }];
      },
    }),
    update: (table: unknown) => {
      ops.push(`update:${nomeTabela(table)}`);
      return {
        set: () => ({ where: () => Promise.resolve() }),
      };
    },
  };

  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => fakeSelect(rotearDb(table)),
      }),
    }),
    transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
      transacoes.push(transacoes.length + 1);
      try {
        return await fn(tx);
      } catch (err) {
        // Drizzle desfaz o tx e repõe o erro original — o fake preserva a
        // semântica: nada após o throw roda.
        ops.push('rollback');
        throw err;
      }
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
  return { service, ops, inserts, transacoes, ocupacaoWhere: () => capturedOcupacaoWhere };
}

const projeto = { id: 640, slug: 'gerenteagentes' } as never;
const inputBase = { managedProjectId: 2, titulo: 'Urgente nova', tipo: 'desenvolvimento' as const };

describe('GerenteAgentesService.criarTarefa — vaga única de urgência retida até o deploy', () => {
  it('vaga ocupada (completed sem deploy) → 409 antes de qualquer INSERT', async () => {
    const { service, ops, inserts, transacoes, ocupacaoWhere } = serviceUrgente({
      ocupacao: [linhaUrgenteOcupando],
    });

    const erro = await service
      .criarTarefa(projeto, { ...inputBase, urgente: true })
      .then(() => null, (e) => e);

    expect(erro).toBeInstanceOf(ConflictException);
    expect((erro as ConflictException).getStatus()).toBe(409);
    expect((erro as ConflictException).message).toContain('task-p2-10');
    // Nada foi escrito: o tx abriu, travou, checou e desfez.
    expect(ops).toEqual(['lock', 'ocupacao', 'rollback']);
    expect(inserts.filter((i) => i.table === tarefas)).toHaveLength(0);
    expect(transacoes).toHaveLength(1);
    // Guarda estrutural do predicado (item 6): o WHERE da ocupação precisa
    // continuar conhecendo os dois braços — não-terminal OU completed sem
    // deploy succeeded — senão o verified volta a liberar a vaga.
    const predicado = textoSql(ocupacaoWhere());
    expect(predicado).toContain('terminal_status IS NULL');
    expect(predicado).toContain("= 'completed'");
    expect(predicado).toContain('NOT EXISTS');
    expect(predicado).toContain('deploy_requests');
    expect(predicado).toContain("'succeeded'");
  });

  it('checagem atômica: lock do projeto → ocupação → INSERT, tudo no mesmo tx', async () => {
    const { service, ops, transacoes } = serviceUrgente({ ocupacao: [] });

    await service.criarTarefa(projeto, { ...inputBase, urgente: true });

    expect(transacoes).toHaveLength(1);
    expect(ops.slice(0, 3)).toEqual(['lock', 'ocupacao', 'insert:tarefas']);
    // A tarefa criada é registrada com urgente=true.
    expect(ops).toContain('insert:motor_outbox');
    expect(ops).toContain('insert:realtime_event_outbox');
  });

  it('sem urgente ocupando → criação prossegue e grava urgente=true', async () => {
    const { service, inserts } = serviceUrgente({ ocupacao: [] });

    const resultado = await service.criarTarefa(projeto, {
      ...inputBase,
      titulo: 'Urgente livre',
      urgente: true,
    });

    const insertTarefa = inserts.find((i) => i.table === tarefas);
    expect((insertTarefa?.values as { urgente?: boolean }).urgente).toBe(true);
    expect((resultado as { id?: number }).id).toBe(77);
  });

  it('tarefa não-urgente → sem lock e sem checagem de ocupação', async () => {
    const { service, ops } = serviceUrgente({ ocupacao: [linhaUrgenteOcupando] });

    await service.criarTarefa(projeto, { ...inputBase, urgente: false });

    expect(ops).not.toContain('lock');
    expect(ops).not.toContain('ocupacao');
    expect(ops).toContain('insert:tarefas');
  });

  it('urgente com tipo != desenvolvimento → 400 antes de abrir transação', async () => {
    const { service, transacoes, ops } = serviceUrgente({ ocupacao: [] });

    await expect(
      service.criarTarefa(projeto, {
        ...inputBase,
        tipo: 'automacao',
        urgente: true,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(transacoes).toHaveLength(0);
    expect(ops).toHaveLength(0);
  });

  it('retry do MESMO external_id (urgente já existente) → created:false sem transação (task-p2-1267)', async () => {
    const { service, transacoes, ops } = serviceUrgente({
      linhasTarefas: [[{ ...linhaUrgenteOcupando, dependsOnTaskIds: [] }]],
      ocupacao: [linhaUrgenteOcupando],
    });

    const resultado = await service.criarTarefa(projeto, {
      ...inputBase,
      urgente: true,
      externalId: 'task-p2-10',
    });

    expect((resultado as { created?: boolean }).created).toBe(false);
    expect(transacoes).toHaveLength(0);
    expect(ops).toHaveLength(0);
  });
});
