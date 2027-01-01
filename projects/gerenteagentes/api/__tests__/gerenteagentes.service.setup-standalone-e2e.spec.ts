// @vitest-environment node
/**
 * Testes de regressão — botão 'Iniciar Desenvolvimento' em projeto STANDALONE
 * e preservação do caminho MONOREPO, com fixtures realistas de produção
 * (projeto real `painel`, id=19: plataformaProjetoId=null, agenteId=18,
 * zero linhas com external_id='setup-painel').
 *
 * Cenários cobertos:
 * 1. verified + plataformaProjetoId=null + sem tarefa setup- (estado real):
 *    setup_status NÃO rebaixa para 'queued', nenhum INSERT em tarefas,
 *    nenhum enqueue, provisionProject NÃO invocado, plataformaProjetoId=null;
 * 2. verified + tarefa setup- existente: idempotente (retorna missao nova:false);
 * 3. standalone pending sem plataformaProjetoId: sem provisionamento,
 *    tarefa criada no próprio projeto, enqueue único;
 * 4. monorepo pending sem plataformaProjetoId: provisionProject é chamado
 *    (preservação do fluxo monorepo).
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

const PROJETO_CAPTADO_BASE = {
  id: 19,
  slug: 'painel',
  nome: 'Painel',
  descricao: 'Painel standalone fora da biblioteca.',
  especificacao: 'Especificação.',
  setupStatus: 'verified',
  plataformaProjetoId: null as number | null,
  agenteId: 18,
  contatoId: null,
};

const CONFIG_STANDALONE = {
  projetoId: 19,
  projectLayout: 'standalone',
  repoPath: '/data/workspace/projects/codigofonte/painel/',
  branchTrabalho: 'main',
  gitRemote: 'git@github.com:global/painel.git',
  buildCommand: 'npm run build',
  unitTestCommand: 'npm test',
  deployKind: 'manual',
};

const CONFIG_MONOREPO = {
  projetoId: 19,
  projectLayout: 'monorepo',
  repoPath: '/data/workspace/projects/codigofonte/biblioteca-global/',
  branchTrabalho: 'base-desenvolvimento',
  gitRemote: 'git@github.com:global/biblioteca-global.git',
  buildCommand: 'npm run build',
  unitTestCommand: 'npm test',
  deployKind: 'blue-green',
};

interface Estado {
  projetoCaptado: typeof PROJETO_CAPTADO_BASE;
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
    if (table === projetosCaptados) return [estado.projetoCaptado];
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

function criarService(
  estado: Estado,
  opts?: { provisionImpl?: () => Promise<Record<string, unknown>> },
) {
  const db = criarDbFake(estado);
  const provisionProject = vi.fn(
    opts?.provisionImpl ?? (async () => {
      throw new Error('provisionProject NÃO deve ser chamado em projeto standalone');
    }),
  );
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

describe('Regressão — Iniciar Desenvolvimento em standalone (fixtures reais de produção)', () => {
  let estado: Estado;

  beforeEach(() => {
    vi.clearAllMocks();
    estado = {
      projetoCaptado: { ...PROJETO_CAPTADO_BASE },
      motorConfigRows: [{ ...CONFIG_STANDALONE }],
      tarefasRows: [],
      geracoesAtivas: [{ id: 77, status: 'awaiting_approval' }],
      updates: [],
      inserts: [],
    };
  });

  it('(1) verified + plataformaProjetoId NULL + sem tarefa setup- (produção): não rebaixa setup_status, não insere tarefa, não enfileira, não provisiona', async () => {
    const { service, enqueues, provisionProject } = criarService(estado);

    const resultado = await service.iniciarDesenvolvimento(
      PROJETO_RESUMO as never,
      estado.projetoCaptado.id,
      'alexandre@global.com',
    );

    expect(resultado.plataformaProjetoId).toBeNull();
    expect((resultado as { missao?: unknown }).missao).toBeUndefined();
    expect(resultado.geracao).toMatchObject({ geracaoId: 77, nova: false });
    // Setup não deve ser rebaixado para 'queued' nem alterado.
    expect(estado.updates.filter(u => u.table === projetosCaptados)).toHaveLength(0);
    expect(estado.updates.some(u => u.set.setupStatus === 'queued')).toBe(false);
    expect(estado.updates.filter(u => u.table === tarefas)).toHaveLength(0);
    // Nenhum INSERT de tarefa de setup nem de deploy/ambiente.
    expect(estado.inserts).toHaveLength(0);
    expect(enqueues).toHaveLength(0);
    expect(provisionProject).not.toHaveBeenCalled();
  });

  it('(1b) verified-standalone SEM geração ativa e sem tarefa setup-: único INSERT é em geracoes_projeto', async () => {
    estado.geracoesAtivas = [];
    const { service, enqueues, provisionProject } = criarService(estado);

    const resultado = await service.iniciarDesenvolvimento(
      PROJETO_RESUMO as never,
      estado.projetoCaptado.id,
      'alexandre@global.com',
    );

    expect(resultado.plataformaProjetoId).toBeNull();
    expect(resultado.geracao).toMatchObject({ geracaoId: 888, status: 'pending', nova: true });
    expect(estado.inserts).toHaveLength(1);
    expect(estado.inserts[0].table).toBe(geracoesProjeto);
    expect(estado.inserts[0].values).toMatchObject({ projetoId: 19, status: 'pending' });
    expect(estado.inserts.filter(i => i.table === tarefas)).toHaveLength(0);
    expect(estado.updates.some(u => u.set.setupStatus === 'queued')).toBe(false);
    expect(enqueues).toHaveLength(0);
    expect(provisionProject).not.toHaveBeenCalled();
  });

  it('(2) verified + tarefa setup- existente: idempotente', async () => {
    estado.tarefasRows = [{ id: 501, externalId: 'setup-painel', projetoId: 19 }];
    const { service, enqueues, provisionProject } = criarService(estado);

    const primeira = await service.iniciarDesenvolvimento(PROJETO_RESUMO as never, 19, 'a@b.c');
    const segunda = await service.iniciarDesenvolvimento(PROJETO_RESUMO as never, 19, 'a@b.c');

    expect(primeira).toMatchObject({
      plataformaProjetoId: null,
      missao: { tarefaId: 501, motorId: 'setup-painel', nova: false },
      geracao: { geracaoId: 77, nova: false },
    });
    expect(segunda).toEqual(primeira);
    expect(estado.inserts).toHaveLength(0);
    expect(estado.updates.filter(u => u.table === projetosCaptados)).toHaveLength(0);
    expect(enqueues).toHaveLength(0);
    expect(provisionProject).not.toHaveBeenCalled();
  });

  it('(3) standalone pending sem plataformaProjetoId: sem provisionamento, tarefa no próprio projeto, enqueue único', async () => {
    estado.projetoCaptado.setupStatus = 'pending';
    estado.tarefasRows = [];
    estado.geracoesAtivas = [{ id: 77, status: 'pending' }];
    const { service, enqueues, provisionProject } = criarService(estado);

    const resultado = await service.iniciarDesenvolvimento(PROJETO_RESUMO as never, 19, 'a@b.c');

    expect(resultado.plataformaProjetoId).toBeNull();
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
    expect(enqueues).toEqual(['/api/motor/task/setup-painel/enqueue']);
    expect(provisionProject).not.toHaveBeenCalled();
  });

  it('(4) monorepo pending sem plataformaProjetoId: provisionProject é chamado (preservação)', async () => {
    estado.projetoCaptado.setupStatus = 'pending';
    estado.motorConfigRows = [{ ...CONFIG_MONOREPO }];
    estado.tarefasRows = [];
    estado.geracoesAtivas = [{ id: 77, status: 'pending' }];
    const { service, enqueues, provisionProject } = criarService(estado, {
      provisionImpl: async () => ({
        projetoId: 901,
        usuarioId: 10,
        perfil: 'client',
        criado: true,
      }),
    });

    const resultado = await service.iniciarDesenvolvimento(PROJETO_RESUMO as never, 19, 'a@b.c');

    expect(provisionProject).toHaveBeenCalledTimes(1);
    expect(resultado.plataformaProjetoId).toBe(901);
    expect(resultado.missao).toMatchObject({ motorId: 'setup-painel', nova: true });
    expect(enqueues).toEqual(['/api/motor/task/setup-painel/enqueue']);
  });
});
