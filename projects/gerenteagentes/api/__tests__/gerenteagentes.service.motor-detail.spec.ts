// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { IncomingMessage } from 'node:http';

vi.mock('node:https', () => ({ request: vi.fn() }));
vi.mock('node:http', () => ({ request: vi.fn() }));

import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { GerenteAgentesService } from '../gerenteagentes.service';

function requestMock(): ReturnType<typeof vi.fn> {
  return vi.fn((_options: Record<string, unknown>, callback: (res: IncomingMessage) => void) => {
    const response = {
      setEncoding: vi.fn(),
      statusCode: 200,
      on: vi.fn((event: string, handler: (chunk?: string) => void) => {
        if (event === 'data') setImmediate(() => handler(JSON.stringify({ id: 'task-1', status: 'blocked' })));
        if (event === 'end') setImmediate(() => handler());
      }),
    } as unknown as IncomingMessage;
    setImmediate(() => callback(response));
    return { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
  });
}

/** Títulos/status das tarefas dependidas (mock estável para os novos casos). */
const DEPENDENCIAS_TAREFAS = [
  { id: 3, titulo: 'Tarefa depende três' },
  { id: 5, titulo: 'Tarefa depende cinco' },
];

/**
 * Shape do retorno de `motorDetailTarefa` para os testes: o serviço retorna
 * uma união (`exists: false` quando a tarefa ainda não foi enviada ao motor,
 * ou o payload completo). Os testes abaixo sempre mockam o motor com resposta
 * 200, então o ramo 404 nunca acontece — o cast é seguro e mantém os asserts
 * tipados sem `any`. Campos opcionais quando o servidor pode omiti-los.
 */
type IDetailMotorCompleto = {
  motorId: string;
  exists: true;
  task: Record<string, unknown>;
  subtasks?: Array<Record<string, unknown>>;
  currentSubTask?: Record<string, unknown> | null;
  bloqueios_funcionalidade_ativos?: unknown;
  events: unknown[];
  errors: unknown[];
  models: unknown[];
};

function novoDetail(service: GerenteAgentesService): Promise<IDetailMotorCompleto> {
  return service.motorDetailTarefa({} as never, 1) as unknown as Promise<IDetailMotorCompleto>;
}
const STATUS_DEPENDE = [
  { taskId: 3, status: 'running' },
  { taskId: 5, status: 'completed' },
];

/** Linhas agregadas de `motor_subtask_reviews` (contagem por subtarefa).
 * O driver mysql2 pode devolver bigint como string — o mapeamento normaliza
 * com Number(), então os testes exercitam os dois shapes. */
type ReviewCountRow = { subtarefaId?: number | string; total?: number | string };

/** Renderiza um fragmento `sql` do drizzle sem session (queryChunks recursivo). */
function textoSql(frag: unknown): string {
  const f = frag as { queryChunks?: unknown[]; value?: unknown; name?: unknown } | null;
  if (Array.isArray(f?.queryChunks)) return f.queryChunks.map(textoSql).join('');
  if (Array.isArray(f?.value)) return f.value.join('');
  if (typeof f?.value === 'string') return f.value;
  if (f && typeof f === 'object' && typeof f.name === 'string') return f.name;
  return String(frag);
}

function novoService(
  tarefaRow?: Record<string, unknown>,
  ligacoesDependencia: Array<{ dependeDeTarefaId: number }> = [],
  bloqueiosBloco: Array<Record<string, unknown>> = [],
  reviewCountsRows: ReviewCountRow[] = [],
  capturaReviewSql?: string[],
): GerenteAgentesService {
  let orderedSelects = 0;
  const task = { id: 1, externalId: 'task-1', titulo: 'Tarefa', ...(tarefaRow ?? {}) };
  const subtaskRows = [
    { id: 10, seq: 1, titulo: 'Bloqueada', status: 'blocked', deliverCount: 0, resultado: null, scope: null, acceptanceCriteria: null, workspaceStatus: null, workspaceBranch: null, workspaceCommitSha: null, correctionForSubtaskId: null, tentativas: 4 },
    { id: 11, seq: 2, titulo: 'Concluída', status: 'completed', deliverCount: 1, resultado: 'Entrega persistida', scope: null, acceptanceCriteria: null, workspaceStatus: null, workspaceBranch: null, workspaceCommitSha: null, correctionForSubtaskId: null },
  ];
  const blockRows = [
    { subtarefaId: 10, reason: null, command: null, exitCode: null, excerpt: 'Dependência indisponível' },
    { subtarefaId: null, reason: 'Bloqueio da tarefa não pertence à subtarefa', command: null, excerpt: null },
  ];
  const sessionRows = [
    { subtarefaId: 10, id: 101, model: 'openai/gpt-5.6-terra', purpose: 'development', status: 'active', openedAt: '2026-11-24T10:00:00Z', lastActivityAt: '2026-11-24T10:20:00Z', closedAt: null },
    { subtarefaId: 11, id: 102, model: 'deepseek/deepseek-v4-flash', purpose: 'development', status: 'failed', openedAt: '2026-11-24T08:00:00Z', lastActivityAt: '2026-11-24T08:30:00Z', closedAt: '2026-11-24T08:31:00Z' },
    { subtarefaId: 11, id: 103, model: 'ollama/qwen3.8:27b-mtp-q8_0', purpose: 'development', status: 'completed', openedAt: '2026-11-24T07:00:00Z', lastActivityAt: '2026-11-24T07:40:00Z', closedAt: '2026-11-24T07:41:00Z' },
  ];
  const db = {
    select: () => ({ from: () => ({ where: (where?: unknown) => {
      // Discerne a tabela consultada pelas colunas referenciadas no
      // condicional (queryChunks do drizzle) para direcionar o retorno do
      // mock sem quebrar o fluxo já coberto (tarefas, subtarefas, bloqueios,
      // sessões). Chunk em forma de mapa numérico = lista de ids do inArray.
      const w = where as { queryChunks?: Array<{ queryChunks?: unknown[] }> } | null;
      const flat = (w?.queryChunks ?? []).flatMap((c) => c?.queryChunks ?? [c]);
      const tabelas = flat
        .map((c) => (c as { table?: { name?: string; [k: symbol]: string } } | null)?.table)
        .map((t) => (t ? String(t[Symbol.for('drizzle:Name')] ?? t.name ?? '') : ''))
        .filter(Boolean);
      const ehInArray = flat.some((c) => Array.isArray(c) && c.length > 0);
      const isDependenciasLigacoes = tabelas.includes('tarefa_dependencias');
      const isDependenciasTarefas = tabelas.includes('tarefas') && ehInArray;
      const resultado = isDependenciasLigacoes ? ligacoesDependencia : isDependenciasTarefas ? DEPENDENCIAS_TAREFAS : [task];
      return {
        then: (onfulfilled: (valor: unknown) => void) => void Promise.resolve(resultado).then(onfulfilled),
        toQuery: () => ({ sql: '', params: [] }),
        limit: () => Promise.resolve([task]),
        orderBy: () => {
          // Ordem canônica dos selects com orderBy em `motorDetailTarefa`:
          // 1=subtarefas, 2=bloqueios por subtarefa, 3=sessões,
          // 4=bloqueios ATIVOS do BLOCO (GF12/ subtarefa 5 — só quando a
          // tarefa tem funcionalidade_id; casos antigos nunca chegam aqui).
          const n = ++orderedSelects;
          return Promise.resolve(n === 1 ? subtaskRows : n === 2 ? blockRows : n === 3 ? sessionRows : bloqueiosBloco);
        },
      };
    } }) }),
    // `execute` recebe três famílias de queries em motorDetailTarefa:
    // status das dependências (tupla), contagem de reviews e health.
    // A de reviews é a única que referencia `motor_subtask_reviews`; o mock
    // devolve `[linhas]` para ela e mantém o par legado para as demais.
    execute: vi.fn(async (query?: unknown) => {
      const sqlStr = textoSql(query);
      if (/motor_subtask_reviews/.test(sqlStr)) {
        capturaReviewSql?.push(sqlStr);
        return [reviewCountsRows];
      }
      return [STATUS_DEPENDE, []];
    }),
  };
  const config = { get: (key: string) => key === 'MOTOR_VERSION' ? 'v3' : undefined } as unknown as ConfigService;
  return new GerenteAgentesService({ obter: () => Promise.resolve(db) } as never, {} as never, {} as never, config);
}

beforeEach(() => {
  vi.mocked(httpRequest).mockReset();
  vi.mocked(httpsRequest).mockReset();
  vi.mocked(httpRequest).mockImplementation(requestMock() as never);
  vi.mocked(httpsRequest).mockImplementation(requestMock() as never);
});

describe('GerenteAgentesService — motor-detail', () => {
  it('expõe resultado e bloqueio ativo apenas para a subtarefa correspondente', async () => {
    const detail = await novoDetail(novoService());

    expect(detail.subtasks?.[0]).toMatchObject({
      id: 10,
      blockInfo: { reason: 'Dependência indisponível' },
      resultado: null,
    });
    expect(detail.subtasks?.[1]).toMatchObject({
      id: 11,
      blockInfo: null,
      resultado: 'Entrega persistida',
    });
  });

  it('expõe tentativas acumuladas da subtarefa (default 0 quando a coluna não vem na linha)', async () => {
    const detail = await novoDetail(novoService());

    // Contador cumulativo (migration 0147) — vem de subtarefas.tentativas.
    expect(detail.subtasks?.[0]).toMatchObject({ id: 10, tentativas: 4 });
    // Linha legada (sem a coluna) não pode expor undefined/NaN no Mapa de agentes.
    expect(detail.subtasks?.[1]).toMatchObject({ id: 11, tentativas: 0 });
  });

  it('expõe a descrição persistida em tarefas.descricao no objeto task da resposta', async () => {
    const detail = await novoDetail(novoService({ descricao: 'Descrição persistida da tarefa' }));

    expect(detail.task).toMatchObject({ descricao: 'Descrição persistida da tarefa' });
  });

  it('expõe descricao null quando a tarefa não tem descrição persistida', async () => {
    const detail = await novoDetail(novoService({ descricao: null }));

    expect(detail.task).toMatchObject({ descricao: null });
  });

  it('enriquece cada subtarefa com currentModel (sessão ativa) e modelHistory (mais recente primeiro)', async () => {
    const detail = await novoDetail(novoService());

    // Subtarefa 10 tem uma sessão ativa → currentModel preenchido.
    expect(detail.subtasks?.[0]).toMatchObject({
      currentModel: 'openai/gpt-5.6-terra',
      modelHistory: [{
        id: 101,
        model: 'openai/gpt-5.6-terra',
        purpose: 'development',
        status: 'active',
        openedAt: '2026-11-24T10:00:00Z',
        closedAt: null,
      }],
    });
    // Subtarefa 11 só tem sessões encerradas → currentModel null e histórico completo.
    expect(detail.subtasks?.[1]).toMatchObject({ currentModel: null });
    expect(detail.subtasks?.[1]?.modelHistory).toEqual([
      expect.objectContaining({ id: 102, model: 'deepseek/deepseek-v4-flash', status: 'failed' }),
      expect.objectContaining({ id: 103, model: 'ollama/qwen3.8:27b-mtp-q8_0', status: 'completed' }),
    ]);
  });

  it('expõe dependencias combinando tarefa_dependencias e a coluna legada, deduplicadas e sem auto-referência, com títulos e status do banco', async () => {
    // Tabela: ligações 5 e 3; legado: depends_on_task_id=5 (duplicata) e
    // valor próprio (1) que deve ser descartado.
    const detail = await novoDetail(novoService(
      { dependsOnTaskId: 5 },
      [{ dependeDeTarefaId: 5 }, { dependeDeTarefaId: 3 }],
    ));

    expect(detail.task).toMatchObject({
      dependsOnTaskIds: [3, 5],
      dependencias: [
        { id: 3, titulo: 'Tarefa depende três', status: 'running' },
        { id: 5, titulo: 'Tarefa depende cinco', status: 'completed' },
      ],
    });
  });

  it('retorna dependsOnTaskIds e dependencias vazios (presentes, não undefined) quando a tarefa não tem dependências', async () => {
    const detail = await novoDetail(novoService());

    expect(detail.task).toMatchObject({ dependsOnTaskIds: [], dependencias: [] });
    expect(detail.task).toHaveProperty('dependsOnTaskIds');
    expect(detail.task).toHaveProperty('dependencias');
  });

  // GF12 (subtarefa 5): bloqueios ATIVOS do BLOCO (tarefa_id NULL) em campo
  // SEPARADO no detalhe da tarefa — o payload legado de bloqueios por subtarefa
  // (subtasks[].blockInfo / task.blockInfo) não muda.
  it('expõe bloqueios_funcionalidade_ativos quando a tarefa tem funcionalidade_id (excerpt ≤ 500)', async () => {
    const detalhe = await novoService(
      { funcionalidadeId: 42 },
      [],
      [
        { blockReason: 'feature_deploy_failed_code', blockedAt: '2026-12-04T10:00:00Z', blockExcerpt: 'Gate pre_deploy do commit composto falhou (exit=1)' },
        { blockReason: 'feature_deploy_failed_infra', blockedAt: '2026-12-04T11:00:00Z', blockExcerpt: 'x'.repeat(600) },
      ],
    ).motorDetailTarefa({} as never, 1) as unknown as Promise<IDetailMotorCompleto>;
    const payload = detalhe as unknown as Record<string, unknown>;

    expect(payload.bloqueios_funcionalidade_ativos).toEqual([
      { block_reason: 'feature_deploy_failed_code', blocked_at: '2026-12-04T10:00:00Z', block_excerpt: 'Gate pre_deploy do commit composto falhou (exit=1)' },
      { block_reason: 'feature_deploy_failed_infra', blocked_at: '2026-12-04T11:00:00Z', block_excerpt: `${'x'.repeat(499)}…` },
    ]);
    // Render legado intacto: o map por subtarefa continua vindo só dos
    // bloqueios com subtarefa_id (2º select ordenado).
    const subtasksLegado = (detalhe as unknown as { subtasks?: Array<Record<string, unknown>> }).subtasks;
    expect(subtasksLegado?.[0]).toMatchObject({ id: 10, blockInfo: { reason: 'Dependência indisponível' } });
  });

  it('não inclui bloqueios_funcionalidade_ativos quando a tarefa não tem funcionalidade_id', async () => {
    const detalhe = await novoService(
      undefined,
      [],
      [{ blockReason: 'feature_deploy_failed_code', blockedAt: '2026-12-04T10:00:00Z', blockExcerpt: 'não deve ser lido' }],
    ).motorDetailTarefa({} as never, 1) as unknown as Promise<IDetailMotorCompleto>;

    expect(detalhe).not.toHaveProperty('bloqueios_funcionalidade_ativos');
    // Payload legado inalterado (mesmos selects de antes).
    const subtasksSemVinculo = (detalhe as unknown as { subtasks?: Array<Record<string, unknown>> }).subtasks;
    expect(subtasksSemVinculo?.[0]).toMatchObject({ id: 10, blockInfo: { reason: 'Dependência indisponível' } });
  });

  // Subtarefa task-p2-1371/2421: propriedades não exibidas da tarefa expostas
  // no detalhe com contrato camelCase normalizado; `pausada` derivada de
  // paused_at != null (fonte única — sem coluna nova).
  it('expõe pausada/pausedAt/autoStart/urgente/maxRework/hardTimeoutMs normalizados no objeto task', async () => {
    const detail = await novoDetail(novoService({
      pausedAt: new Date('2026-12-25T18:00:00Z'),
      autoStart: true,
      urgente: true,
      maxRework: 5,
      hardTimeoutMs: '900000',
      externalId: 'task-ext-9',
      funcionalidadeId: 42,
      tipo: 'desenvolvimento',
      bootRetryCount: 2,
      createdAt: new Date('2026-12-01T10:00:00Z'),
      updatedAt: new Date('2026-12-25T18:30:00Z'),
    }));

    expect(detail.task).toMatchObject({
      pausada: true,
      pausedAt: new Date('2026-12-25T18:00:00Z'),
      autoStart: true,
      urgente: true,
      maxRework: 5,
      hardTimeoutMs: 900_000,
      externalId: 'task-ext-9',
      funcionalidadeId: 42,
      tipo: 'desenvolvimento',
      bootRetryCount: 2,
    });
    expect(detail.task).toHaveProperty('createdAt');
    expect(detail.task).toHaveProperty('updatedAt');
  });

  it('expõe reviewCount=0 para cada subtarefa sem linhas em motor_subtask_reviews (nunca undefined)', async () => {
    const detail = await novoDetail(novoService());

    expect(detail.subtasks?.map((s) => s.reviewCount)).toEqual([0, 0]);
  });

  it('expõe reviewCount por subtarefa computado a partir de motor_subtask_reviews (COUNT(*) GROUP BY subtarefa_id)', async () => {
    // Subtarefa 10 com duas rodadas/opiniões; a 11 permanece sem reviews.
    const detail = await novoDetail(
      novoService(undefined, [], [], [
        { subtarefaId: 10, total: 2 },
        { subtarefaId: '11', total: '5' },
      ]),
    );

    expect(detail.subtasks?.[0]).toMatchObject({ id: 10, reviewCount: 2 });
    // String do driver mysql2 bigint → número normalizado no mapeamento.
    expect(detail.subtasks?.[1]).toMatchObject({ id: 11, reviewCount: 5 });
  });

  it('a consulta de contagem usa somente motor_subtask_reviews e filtra pelos ids das subtarefas da tarefa', async () => {
    const capturas: string[] = [];
    await novoDetail(novoService(undefined, [], [], [{ subtarefaId: 10, total: 3 }], capturas));

    expect(capturas).toHaveLength(1);
    const sqlCapturado = capturas.at(0) ?? '';
    const normalizada = sqlCapturado.replace(/\s+/g, ' ').trim();
    // Fonte canônica única (migration 0119): nenhuma outra tabela entra na contagem.
    expect(normalizada).toContain('FROM motor_subtask_reviews r');
    expect(normalizada).not.toMatch(/JOIN|subtarefas s\b/);
    // COUNT(*) por subtarefa — múltiplas rodadas/opiniões somam linhas.
    expect(normalizada).toContain('COUNT(*) AS total');
    expect(normalizada).toContain('GROUP BY r.subtarefa_id');
    // Filtro IN parametrizado — um placeholder por id de subtarefa da tarefa.
    expect(normalizada).toContain('WHERE r.subtarefa_id IN (');
  });

  it('expõe valores neutros (pausada=false, limites null) quando a linha não tem as colunas novas', async () => {
    const detail = await novoDetail(novoService());

    expect(detail.task).toMatchObject({
      pausada: false,
      pausedAt: null,
      autoStart: false,
      urgente: false,
      maxRework: null,
      hardTimeoutMs: null,
    });
  });
});
