// @vitest-environment node
/**
 * task-p2-1429 (subtarefa 4/2539) — E2E simulado do botão 'Iniciar
 * Desenvolvimento' em projeto STANDALONE já verified (case painel, id=19):
 *
 * - caminho idempotente confirmado: plataformaProjetoId presente +
 *   setup_status='verified' → dispararMissaoSetup NÃO reabre missão, NÃO cria
 *   tarefa setup- duplicada, NÃO enfileira no motor e NÃO exige
 *   provisionamento/ambiente da biblioteca; a geração ativa é reutilizada;
 * - nenhum INSERT fora de geracoes_projeto (sem linha de deploy/ambiente);
 * - primeiro clique em standalone pending: setup vai para o próprio projeto
 *   (executor = projeto, nunca biblioteca-global) e o provisionamento do core
 *   não é invocado no caminho já provisionado;
 * - comportamento confirmado (sem lacuna a corrigir): verified sem geração
 *   ativa cria a geração com INSERT real (nova:true honesto) e verified com
 *   geração ativa reutiliza sem duplicar — iniciarDesenvolvimento/
 *   iniciarGeracaoProjeto não assumem monorepo nesse caminho.
 *
 * A outra metade do E2E (banco mysql2 fake + repo git temporário real +
 * preflight do ConsoleAnalystRunner + gate de despacho) vive em
 * projects/gerenteagentes/motor-v3/test/setup/setup-standalone-e2e-flow.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GerenteAgentesService } from '../gerenteagentes.service';
import {
  geracoesProjeto,
  projetoMotorConfig,
  projetosCaptados,
  tarefas,
} from '../../schema';

const PROJETO_RESUMO = { id: 19, slug: 'painel', nome: 'Painel', descricao: 'Painel standalone', especificacao: '' };

const PROJETO_CAPTADO = {
  id: 19,
  slug: 'painel',
  nome: 'Painel',
  descricao: 'Painel standalone fora da biblioteca.',
  especificacao: 'Especificação.',
  setupStatus: 'verified',
  plataformaProjetoId: 900,
  agenteId: 7,
  contatoId: null,
};

const CONFIG_STANDALONE = {
  projetoId: 19,
  projectLayout: 'standalone',
  repoPath: '/data/workspace/projects/painel',
  branchTrabalho: 'main',
  gitRemote: 'git@github.com:global/painel.git',
  buildCommand: 'npm run build',
  unitTestCommand: 'npm test',
  deployKind: 'manual',
};

interface Estado {
  setupStatus: string;
  motorConfigRows: Array<Record<string, unknown>>;
  tarefasRows: Array<Record<string, unknown>>;
  geracoesAtivas: Array<Record<string, unknown>>;
  updates: Array<{ table: unknown; set: Record<string, unknown> }>;
  inserts: Array<{ table: unknown; values: Record<string, unknown> }>;
}

/**
 * Fake drizzle com roteamento por tabela. A query ativa de geração
 * (`select({id, status})`) e a de plano aprovado (`select({id, tasks})`)
 * compartilham a tabela — são distinguidas pela projeção de colunas.
 */
function criarDbFake(estado: Estado) {
  const resolveRows = (table: unknown, projection?: Record<string, unknown> | null): unknown[] => {
    if (table === projetosCaptados) return [PROJETO_CAPTADO];
    if (table === projetoMotorConfig) return estado.motorConfigRows;
    if (table === tarefas) return estado.tarefasRows;
    if (table === geracoesProjeto) {
      const keys = projection ? Object.keys(projection).sort().join(',') : '';
      return keys === 'id,status' ? estado.geracoesAtivas : [];
    }
    return [];
  };

  const makeChain = (initialProjection?: Record<string, unknown>) => {
    const chain: Record<string, unknown> = {};
    let currentTable: unknown = null;
    let projection: Record<string, unknown> | null = initialProjection ?? null;
    chain.select = vi.fn((cols?: Record<string, unknown>) => {
      if (cols) projection = cols;
      return chain;
    });
    chain.from = vi.fn((table: unknown) => {
      currentTable = table;
      return chain;
    });
    chain.where = vi.fn(() => chain);
    chain.orderBy = vi.fn(() => chain);
    chain.limit = vi.fn(async () => resolveRows(currentTable, projection));
    return chain;
  };

  const db = {
    select: vi.fn((cols?: Record<string, unknown>) => makeChain(cols)),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((values: Record<string, unknown>) => {
        estado.updates.push({ table, set: values });
        return { where: vi.fn(async () => undefined) };
      }),
    })),
    insert: vi.fn((table: unknown) => ({
      values: vi.fn((row: Record<string, unknown>) => {
        estado.inserts.push({ table, values: row });
        return {
          $returningId: vi.fn(async () => [{ id: 888 }]),
          onDuplicateKeyUpdate: vi.fn(async () => [{ affectedRows: 1 }, []]),
        };
      }),
    })),
    execute: vi.fn(async () => [[], []]),
  };

  return db as never;
}

function criarService(estado: Estado) {
  const db = criarDbFake(estado);
  const provisionProject = vi.fn(async () => {
    throw new Error('provisionProject NÃO deve ser chamado em projeto já provisionado (standalone verified)');
  });
  const service = new GerenteAgentesService(
    { obter: async () => db } as never,
    {} as never,
    { provisionProject } as never,
    { get: () => undefined } as never,
  );
  const enqueues: string[] = [];
  (service as unknown as {
    motorRequest: (...args: unknown[]) => Promise<unknown>;
  }).motorRequest = async (...args: unknown[]) => {
    enqueues.push(String(args[1]));
    return { ok: true, status: 201, body: '' };
  };
  return { service, enqueues, provisionProject };
}

describe('E2E simulado — Iniciar Desenvolvimento em standalone verified (task-p2-1429/2539)', () => {
  let estado: Estado;

  beforeEach(() => {
    vi.clearAllMocks();
    estado = {
      setupStatus: 'verified',
      motorConfigRows: [{ ...CONFIG_STANDALONE }],
      tarefasRows: [{ id: 501, externalId: 'setup-painel', projetoId: 19 }],
      geracoesAtivas: [{ id: 77, status: 'awaiting_approval' }],
      updates: [],
      inserts: [],
    };
    (PROJETO_CAPTADO as { setupStatus: string }).setupStatus = 'verified';
  });

  it('clique em verified-standalone com geração ativa: sem tarefa nova, sem enqueue, sem provisionamento, sem linha de ambiente', async () => {
    const { service, enqueues, provisionProject } = criarService(estado);

    const resultado = await service.iniciarDesenvolvimento(
      PROJETO_RESUMO as never,
      PROJETO_CAPTADO.id,
      'alexandre@global.com',
    );

    expect(resultado).toMatchObject({
      plataformaProjetoId: 900,
      missao: { tarefaId: 501, motorId: 'setup-painel', nova: false },
      geracao: { geracaoId: 77, nova: false },
    });
    // Nenhum INSERT de tarefa de setup nem de geração; nada de deploy/ambiente.
    expect(estado.inserts).toHaveLength(0);
    // Missão não reaberta: nenhum enqueue no motor e nenhum UPDATE de setup.
    expect(enqueues).toHaveLength(0);
    expect(estado.updates.filter(u => u.table === projetosCaptados)).toHaveLength(0);
    expect(estado.updates.filter(u => u.table === tarefas)).toHaveLength(0);
    // Standalone já provisionado não passa pelo provisionamento do core.
    expect(provisionProject).not.toHaveBeenCalled();
  });

  it('verified-standalone SEM geração ativa: criação normalizada (nova:true) com projetoId do standalone', async () => {
    estado.geracoesAtivas = [];
    const { service, enqueues } = criarService(estado);

    const resultado = await service.iniciarDesenvolvimento(
      PROJETO_RESUMO as never,
      PROJETO_CAPTADO.id,
      'alexandre@global.com',
    );

    expect(resultado.geracao).toMatchObject({ geracaoId: 888, status: 'pending', nova: true });
    const insertGeracao = estado.inserts.find(i => i.table === geracoesProjeto);
    expect(insertGeracao?.values).toMatchObject({ projetoId: 19, status: 'pending' });
    // Único insert do clique: a geração. Nenhuma tarefa setup- duplicada,
    // nenhuma linha de deploy/ambiente.
    expect(estado.inserts).toHaveLength(1);
    expect(estado.inserts.filter(i => i.table === tarefas)).toHaveLength(0);
    expect(enqueues).toHaveLength(0);
  });

  it('clique repetido duas vezes: segunda chamada é no-op idêntica (sem missão nova, sem INSERT)', async () => {
    const { service, enqueues } = criarService(estado);

    const primeira = await service.iniciarDesenvolvimento(PROJETO_RESUMO as never, 19, 'a@b.c');
    const segunda = await service.iniciarDesenvolvimento(PROJETO_RESUMO as never, 19, 'a@b.c');

    expect(segunda).toEqual(primeira);
    expect(estado.inserts).toHaveLength(0);
    expect(enqueues).toHaveLength(0);
  });

  it('standalone pending sem tarefa setup (primeiro disparo): missão no próprio projeto, executor nunca biblioteca-global', async () => {
    (PROJETO_CAPTADO as { setupStatus: string }).setupStatus = 'pending';
    estado.tarefasRows = [];
    estado.geracoesAtivas = [{ id: 77, status: 'pending' }];
    const { service, enqueues, provisionProject } = criarService(estado);

    const resultado = await service.iniciarDesenvolvimento(PROJETO_RESUMO as never, 19, 'a@b.c');

    expect(resultado.missao).toMatchObject({ motorId: 'setup-painel', nova: true });
    const insertTarefa = estado.inserts.find(i => i.table === tarefas);
    expect(insertTarefa?.values).toMatchObject({
      externalId: 'setup-painel',
      projetoId: 19,           // executor = o próprio projeto standalone
      origemProjetoId: 19,
    });
    expect(insertTarefa?.values.projetoId).not.toBe(1); // nunca biblioteca-global (id 1)
    const descricao = String(insertTarefa?.values.descricao ?? '');
    expect(descricao).toContain('MISSÃO — Setup standalone do projeto');
    expect(descricao).toContain('setup_standalone_sem_ambiente');
    // Enfileirou exatamente a missão de setup; provisionamento intocado.
    expect(enqueues).toEqual(['/api/motor/task/setup-painel/enqueue']);
    expect(provisionProject).not.toHaveBeenCalled();
  });
});
