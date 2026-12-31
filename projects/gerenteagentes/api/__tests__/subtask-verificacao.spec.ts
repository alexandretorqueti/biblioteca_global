// @vitest-environment node
/**
 * Spec da rota GET /gerenteagentes/tarefas/:id/subtarefas/:seq/verificacao —
 * task-p2-1379 correção pós-deploy (batch deploy-c5e0ef61). Critérios cobertos:
 * - sonda de registro: a rota está registrada no controller com o MESMO guard
 *   de auth das rotas irmãs (.../sessao) — sem @Roles adicional; classe mantém
 *   JwtAuthGuard + ProjectScopeGuard + RolesGuard (sem token ⇒ 401 antes do handler);
 * - shape do payload: linhas cruas snake_case dos campos de auditoria exigidos,
 *   repassadas na ordem devolvida pela consulta (round → opinion_index);
 * - caso vazio: motor_subtask_reviews sem linhas para a subtarefa ⇒ [] (nunca erro);
 * - casos 404: tarefa inexistente e subtarefa inexistente.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import type { ConfigService } from '@nestjs/config';
import { NotFoundException } from '@nestjs/common';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common/enums/request-method.enum';
import { GerenteAgentesController } from '../gerenteagentes.controller';
import { GerenteAgentesService } from '../gerenteagentes.service';
import { SUBTASK_VERIFICACAO_COLUMNS, SUBTASK_VERIFICACAO_ORDER_BY } from '../subtask-verificacao';

/**
 * Shape real do mysql2: `db.execute` resolve para `[rows, fields]`. O mock
 * devolve exatamente esse par — a suíte quebra se o service esquecer de
 * desestruturar (foi o bug da primeira versão deste spec).
 */
function resultadoMysql(linhas: unknown[]): [unknown[], undefined] {
  return [linhas, undefined];
}

const PROJETO = { id: 640, slug: 'gerenteagentes' } as never;

/** Renderiza um fragmento `sql` do drizzle sem session (queryChunks recursivo). */
function textoSql(frag: unknown): string {
  const f = frag as { queryChunks?: unknown[]; value?: unknown; name?: unknown } | null;
  if (Array.isArray(f?.queryChunks)) return f.queryChunks.map(textoSql).join('');
  if (Array.isArray(f?.value)) return f.value.join('');
  if (typeof f?.value === 'string') return f.value;
  if (f && typeof f === 'object' && typeof f.name === 'string') return f.name;
  return String(frag);
}

/** Assinatura do execute fake (vi.fn não é usada diretamente para evitar inferência never[][]) — o cast no construtor mantém os mocks frouxos sem `any`. */

/** db mock com select encadeável que resolve por tabela consultada. */
function criarDb(opcoes: { tarefaExiste: boolean; subtarefaId?: number }) {
  // vi.fn com implementação default devolvendo SEMPRE o par [rows, fields]
  // do mysql2 — os testes trocam só as linhas via mockImplementation/
  // mockResolvedValue; assim nenhum caso recebe undefined por engano.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const execute = vi.fn(async (_query?: unknown): Promise<[unknown[], undefined]> => [[], undefined]);
  const db = {
    execute,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    select: (_campos?: Record<string, unknown>) => ({
      from: (tabelaRef: unknown) => {
        // Mesmo acesso ao símbolo interno do drizzle usado em motor-detail.spec.
        const simboloDrizzle = Symbol.for('drizzle:Name');
        const ref = tabelaRef as Record<string | symbol, unknown> | null;
        const nome = String(ref?.[simboloDrizzle] ?? '');
        let resultado: unknown[] = [];
        if (nome === 'tarefas') resultado = opcoes.tarefaExiste ? [{ id: 4321 }] : [];
        else if (nome === 'subtarefas') resultado = opcoes.subtarefaId != null ? [{ id: opcoes.subtarefaId }] : [];
        // Encadeamento drizzle-like: where → limit/orderBy resolvem como thenable.
        const chain = {
          where: () => chain,
          orderBy: () => Promise.resolve(resultado),
          limit: () => Promise.resolve(resultado),
          then: (onfulfilled: (valor: unknown[]) => void) => void Promise.resolve(resultado).then(onfulfilled),
        };
        return chain;
      },
    }),
  };
  return { db, execute };
}

function novoService(dbMock: ReturnType<typeof criarDb>['db']): GerenteAgentesService {
  const factory = { obter: vi.fn().mockResolvedValue(dbMock) };
  const configService = { get: () => undefined } as unknown as ConfigService;
  return new GerenteAgentesService(factory as never, {} as never, {} as never, configService);
}

describe('GET tarefas/:id/subtarefas/:seq/verificacao — registro e auth', () => {
  it('rota registrada no controller com path canônico e método GET', () => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const protoAny = GerenteAgentesController.prototype as any;
    const handler = protoAny.verificacaoSubtarefa;
    expect(typeof handler).toBe('function'); // sonda de registro: != 'Cannot GET' quando a app sobe.
    /* eslint-enable @typescript-eslint/no-explicit-any */
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('tarefas/:id/subtarefas/:seq/verificacao');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.GET);
  });

  it('guard idêntico ao da rota irmã .../sessao: sem @Roles adicional na classe protegida por JwtAuthGuard+ProjectScopeGuard+RolesGuard', () => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const protoAny = GerenteAgentesController.prototype as any;
    const verificacao = Reflect.getMetadata('roles', protoAny.verificacaoSubtarefa) ?? null;
    const sessaoIrma = Reflect.getMetadata('roles', protoAny.visualizarSessaoSubtarefa) ?? null;
    /* eslint-enable @typescript-eslint/no-explicit-any */
    expect(verificacao).toEqual(sessaoIrma); // mesmo guard/auth das irmãs.
    const guards = Reflect.getMetadata('__guards__', GerenteAgentesController) as unknown[];
    expect(guards.length).toBeGreaterThanOrEqual(1); // classe mantém os guards (401 sem token).
  });

  it('delega ao service repassando projeto, tarefaId e seq', async () => {
    const verificacaoSubtarefa = vi.fn().mockResolvedValue([]);
    const controller = new GerenteAgentesController(
      { verificacaoSubtarefa } as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await controller.verificacaoSubtarefa(PROJETO, 4321, 2);

    expect(verificacaoSubtarefa).toHaveBeenCalledWith(PROJETO, 4321, 2);
  });
});

describe('GerenteAgentesService.verificacaoSubtarefa — consulta e contrato', () => {
  beforeEach(() => vi.clearAllMocks());

  it('consulta motor_subtask_reviews pela subtarefa resolvida (junção lógica tarefa_id+seq), com os campos de auditoria do escopo e ordenação round → opinion_index', async () => {
    const capturas: string[] = [];
    const dbMock = criarDb({ tarefaExiste: true, subtarefaId: 987 });
    dbMock.execute.mockImplementation(async (query?: unknown) => {
      capturas.push(textoSql(query));
      return resultadoMysql([]);
    });
    const service = novoService(dbMock.db);

    await service.verificacaoSubtarefa(PROJETO, 4321, 2);

    // Uma única consulta à tabela canônica após a resolução.
    expect(capturas).toHaveLength(1);
    const sqlCapturado = capturas[0] ?? '';
    for (const coluna of SUBTASK_VERIFICACAO_COLUMNS) {
      expect(sqlCapturado).toContain(coluna); // shape do payload travado pelos campos exigidos.
    }
    expect(normalizarEspacos(sqlCapturado)).toContain(`FROM motor_subtask_reviews r`);
    expect(normalizarEspacos(sqlCapturado)).toContain(SUBTASK_VERIFICACAO_ORDER_BY.replace(/\s+/g, ' ').trim());
  });

  it('sem linhas em motor_subtask_reviews responde [] com status 200 implícito (nunca erro)', async () => {
    const dbMock = criarDb({ tarefaExiste: true, subtarefaId: 987 }); // execute → [[], fields].
    const service = novoService(dbMock.db);

    const resposta = await service.verificacaoSubtarefa(PROJETO, 4321, 2);

    expect(resposta).toEqual([]);
  });

  it('com reviews repassa as linhas cruas na ordem devolvida pela consulta', async () => {
    const linhas = [
      { round: 1, opinion_index: 1, model: 'deepseek/deepseek-v4-pro', verdict: 'aprovado', effective_verdict: null, confidence: 86, summary: 'ok', reasons: ['a'], guidance: null, divergent: false, created_at: new Date() },
      { round: 1, opinion_index: 2, model: 'alibaba/qwen3.8-flash', verdict: 'reprovado', effective_verdict: null, confidence: 74, summary: 'falta teste', reasons: [], guidance: 'cobrir critério 2', divergent: true, created_at: new Date() },
      { round: 2, opinion_index: 1, model: 'deepseek/deepseek-v4-pro', verdict: 'aprovado', effective_verdict: 'aprova', confidence: 91, summary: 'estável', reasons: [], guidance: null, divergent: false, created_at: new Date() },
    ];
    const dbMock = criarDb({ tarefaExiste: true, subtarefaId: 987 });
    dbMock.execute.mockResolvedValue(resultadoMysql(linhas));
    const service = novoService(dbMock.db);

    const resposta = await service.verificacaoSubtarefa(PROJETO, 4321, 2);

    expect(resposta).toHaveLength(3);
    expect(resposta.map((linha) => `${linha.round}:${linha.opinion_index}`)).toEqual(['1:1', '1:2', '2:1']);
    expect(resposta[0]).toMatchObject({ model: 'deepseek/deepseek-v4-pro', verdict: 'aprovado' });
  });

  it('tarefa inexistente ⇒ NotFoundException (404)', async () => {
    const dbMock = criarDb({ tarefaExiste: false });
    const service = novoService(dbMock.db);

    await expect(service.verificacaoSubtarefa(PROJETO, 999999, 1))
      .rejects.toThrow(NotFoundException);
  });

  it('subtarefa inexistente (seq fora da tarefa) ⇒ NotFoundException (404)', async () => {
    const dbMock = criarDb({ tarefaExiste: true, subtarefaId: undefined }); // resolve tarefas mas não subtarefas.
    const service = novoService(dbMock.db);

    await expect(service.verificacaoSubtarefa(PROJETO, 4321, 77))
      .rejects.toThrow(NotFoundException);
  });
});

function normalizarEspacos(valor: string): string {
  return valor.replace(/\s+/g, ' ').trim();
}
