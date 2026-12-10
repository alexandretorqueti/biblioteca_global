// @vitest-environment node
/**
 * task-p2-1267 subtarefa 3 — GerenteAgentesService.obterStatusTarefaIngest.
 * Padrão gerenteagentes.service.calibracao-modelos.spec.ts (service com db
 * fake + reconstrução do SQL de queryChunks). Cobre:
 *  - payload com terminal_status de task_runtime_facts + contagem de
 *    subtarefas por status (GROUP BY) e total;
 *  - external_id inexistente → null (a controller traduz em 404) SEM tocar
 *    fatos/subtarefas;
 *  - projeção de status: terminal vence > paused > failed/blocked/running >
 *    completed (com integração confirmada) / ready > planned;
 *  - somente-leitura: todo SQL que chega a db.execute é SELECT e nenhum
 *    insert/update/delete/transaction do db fake é invocado.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';

import { GerenteAgentesService } from '../gerenteagentes.service';
import { tarefas, taskRuntimeFacts } from '../../schema';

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
        // StringChunk do drizzle: { value: string[] }.
        const value = (c as { value?: unknown })?.value;
        if (Array.isArray(value)) return flat(value);
        return '';
      })
      .join('');
  return flat(chunks);
}

interface OpcoesDb {
  tarefa?: Record<string, unknown> | null;
  fato?: Record<string, unknown> | null;
  contagens?: Array<{ status: string | null; total: number | string }>;
}

function serviceComDb(opcoes: OpcoesDb) {
  const selects: unknown[] = [];
  const executes: string[] = [];
  const chamadaMutacao = vi.fn(() => {
    throw new Error('rota de leitura não pode mutar o banco');
  });

  const db = {
    select: () => ({
      from: (table: unknown) => {
        selects.push(table);
        return {
          where: () => ({
            limit: (n: number) => {
              const rows =
                table === tarefas
                  ? opcoes.tarefa
                    ? [opcoes.tarefa]
                    : []
                  : table === taskRuntimeFacts
                    ? opcoes.fato
                      ? [opcoes.fato]
                      : []
                    : [];
              return Promise.resolve(rows.slice(0, n));
            },
          }),
        };
      },
    }),
    execute: async (arg: unknown) => {
      executes.push(textoExecutado(arg));
      return [opcoes.contagens ?? [], []];
    },
    insert: chamadaMutacao,
    update: chamadaMutacao,
    delete: chamadaMutacao,
    transaction: chamadaMutacao,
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
  return { service, selects, executes, chamadaMutacao };
}

const tarefaBase = {
  id: 77,
  externalId: 'fix-parser-identity-1',
  titulo: 'Corrigir parser de identidade',
  tipo: 'desenvolvimento',
  pausedAt: null,
  createdAt: new Date('2026-12-10T12:00:00Z'),
};

describe('GerenteAgentesService.obterStatusTarefaIngest — status calculado', () => {
  it('devolve terminal_status + contagem de subtarefas por status e total (somente SELECT)', async () => {
    const { service, selects, executes, chamadaMutacao } = serviceComDb({
      tarefa: tarefaBase,
      fato: { terminalStatus: null, terminalAt: null, integrationConfirmedAt: null },
      contagens: [
        { status: 'verified', total: '2' },
        { status: 'running', total: 1 },
        { status: 'pending', total: '2' },
      ],
    });

    const resumo = await service.obterStatusTarefaIngest('fix-parser-identity-1');

    expect(resumo).toMatchObject({
      id: 77,
      externalId: 'fix-parser-identity-1',
      titulo: 'Corrigir parser de identidade',
      status: 'running',
      terminal_status: null,
      integracao_confirmada: false,
      subtarefas_por_status: { verified: 2, running: 1, pending: 2 },
      total_subtarefas: 5,
    });
    // Somente leitura: SELECTs nas duas tabelas de fatos + GROUP BY no execute;
    // nenhuma mutação no db fake.
    expect(selects).toEqual([tarefas, taskRuntimeFacts]);
    expect(executes).toHaveLength(1);
    expect(executes[0]).toMatch(/^\s*SELECT\b/i);
    expect(executes[0]).toMatch(/GROUP BY\s+status/i);
    expect(executes[0]).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
    expect(chamadaMutacao).not.toHaveBeenCalled();
  });

  it('terminal_status de task_runtime_facts vence os baldes de subtarefas', async () => {
    const { service } = serviceComDb({
      tarefa: tarefaBase,
      fato: {
        terminalStatus: 'cancelled',
        terminalAt: new Date('2026-12-10T15:00:00Z'),
        integrationConfirmedAt: null,
      },
      contagens: [{ status: 'failed', total: 1 }],
    });

    const resumo = await service.obterStatusTarefaIngest('fix-parser-identity-1');
    expect(resumo).toMatchObject({
      status: 'cancelled',
      terminal_status: 'cancelled',
      subtarefas_por_status: { failed: 1 },
      total_subtarefas: 1,
    });
    expect(resumo?.terminal_at).toEqual(new Date('2026-12-10T15:00:00Z'));
  });

  it('sem fato em task_runtime_facts → terminal_status null (tarefa pausada pelo default do ingest)', async () => {
    const { service, selects } = serviceComDb({
      tarefa: { ...tarefaBase, pausedAt: new Date('2026-12-10T12:00:00Z') },
      fato: null,
      contagens: [],
    });

    const resumo = await service.obterStatusTarefaIngest('fix-parser-identity-1');
    expect(resumo).toMatchObject({
      terminal_status: null,
      terminal_at: null,
      status: 'paused',
      subtarefas_por_status: {},
      total_subtarefas: 0,
    });
    expect(selects).toEqual([tarefas, taskRuntimeFacts]);
  });

  it('external_id inexistente → null sem consultar fatos/subtarefas nem mutar nada', async () => {
    const { service, selects, executes, chamadaMutacao } = serviceComDb({ tarefa: null });

    const resumo = await service.obterStatusTarefaIngest('nao-existe');
    expect(resumo).toBeNull();
    expect(selects).toEqual([tarefas]);
    expect(executes).toHaveLength(0);
    expect(chamadaMutacao).not.toHaveBeenCalled();
  });

  it('todas as subtarefas aprovadas: completed com integração confirmada, ready sem ela', async () => {
    const comIntegracao = serviceComDb({
      tarefa: tarefaBase,
      fato: {
        terminalStatus: null,
        integrationConfirmedAt: new Date('2026-12-10T14:00:00Z'),
        terminalAt: null,
      },
      contagens: [
        { status: 'verified', total: 2 },
        { status: 'superseded', total: 1 },
      ],
    });
    await expect(comIntegracao.service.obterStatusTarefaIngest('x')).resolves.toMatchObject({
      status: 'completed',
      integracao_confirmada: true,
    });

    const semIntegracao = serviceComDb({
      tarefa: tarefaBase,
      fato: { terminalStatus: null, integrationConfirmedAt: null, terminalAt: null },
      contagens: [{ status: 'verified', total: 3 }],
    });
    await expect(semIntegracao.service.obterStatusTarefaIngest('x')).resolves.toMatchObject({
      status: 'ready',
      integracao_confirmada: false,
    });
  });

  it('baldes de conflito: failed antes de blocked/running; blocked antes de running; running domina pendentes', async () => {
    const casos: Array<[Array<{ status: string; total: number }>, string]> = [
      [[{ status: 'verified', total: 3 }], 'ready'],
      [[{ status: 'failed', total: 1 }], 'failed'],
      [[{ status: 'blocked', total: 1 }], 'blocked'],
      [[{ status: 'running', total: 1 }], 'running'],
      [[{ status: 'delivered', total: 1 }], 'running'],
      [[{ status: 'verifying', total: 1 }], 'running'],
      [[{ status: 'pending', total: 4 }], 'ready'],
    ];
    for (const [contagens, esperado] of casos) {
      const { service } = serviceComDb({
        tarefa: tarefaBase,
        fato: { terminalStatus: null, integrationConfirmedAt: null, terminalAt: null },
        contagens,
      });
      const resumo = await service.obterStatusTarefaIngest('x');
      expect(resumo?.status, `baldes ${JSON.stringify(contagens)}`).toBe(esperado);
    }

    // failed + blocked + running juntos: precedência canônica failed > blocked > running.
    const misto = serviceComDb({
      tarefa: tarefaBase,
      fato: null,
      contagens: [
        { status: 'running', total: 1 },
        { status: 'blocked', total: 1 },
        { status: 'failed', total: 1 },
      ],
    });
    await expect(misto.service.obterStatusTarefaIngest('x')).resolves.toMatchObject({
      status: 'failed',
    });
  });
});
