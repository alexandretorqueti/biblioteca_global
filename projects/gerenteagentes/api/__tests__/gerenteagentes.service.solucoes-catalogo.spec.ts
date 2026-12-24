// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { GerenteAgentesService } from '../gerenteagentes.service';

/**
 * API do catálogo de soluções do Monitor (task-p2-1180, subtarefa 5):
 *  - GET motor-v3/solucoes → listagem paginada com filtros q/agent/model/de/ate,
 *    ordenação last_resolved_at DESC e colunas explícitas (sem SELECT *).
 *  - GET motor-v3/solucoes/:id → detalhe + histórico de aplicações.
 *  - GET motor-v3/tarefas/:taskId/solucoes → aplicações da tarefa/subtarefas com
 *    resumo da solução e o campo aditivo `resolucoes_anteriores` (contagem da classe
 *    EXCLUINDO a ocorrência atual — semântica do chip de reuso, subtarefa 4 da
 *    tarefa monitor-solucoes-contagem-reuso-1); tarefa sem registros retorna vazio.
 */

interface Chamada {
  sql: string;
  params: unknown[];
}

interface DbOpcoes {
  total?: number;
  solutions?: Array<Record<string, unknown>>;
  applications?: Array<Record<string, unknown>>;
  tarefas?: Array<{ id: number }>;
}

function queryParaInfo(query: unknown): Chamada {
  // Percorre a árvore de chunks do drizzle (StringChunk/Param/SQL/Placeholder)
  // sem depender de toQuery(config), que exige o contexto do dialect.
  const partes: string[] = [];
  const params: unknown[] = [];
  const visitar = (chunk: unknown) => {
    if (chunk === undefined) return;
    if (typeof chunk === 'string' || typeof chunk === 'number' || typeof chunk === 'boolean') {
      // Valores primitivos interpolados no template viram parâmetros vinculados
      // (no buildQueryFromSourceParams do drizzle), não texto SQL.
      params.push(chunk);
      partes.push('?');
      return;
    }
    const obj = chunk as { constructor?: { name?: string }; value?: unknown; queryChunks?: unknown[] };
    const nome = obj?.constructor?.name ?? '';
    if (nome === 'StringChunk' && Array.isArray(obj.value)) {
      partes.push((obj.value as string[]).join(''));
      return;
    }
    if (nome === 'Param') {
      params.push(obj.value);
      partes.push('?');
      return;
    }
    if (nome === 'Placeholder') {
      partes.push('?');
      return;
    }
    if (Array.isArray(obj.queryChunks)) {
      obj.queryChunks.forEach(visitar);
      return;
    }
    params.push(chunk);
    partes.push('?');
  };
  visitar(query);
  return { sql: partes.join(''), params };
}

function novoServicoComDb(opcoes: DbOpcoes = {}) {
  const chamadas: Chamada[] = [];
  const execute = vi.fn(async (query: unknown) => {
    const info = queryParaInfo(query);
    chamadas.push(info);
    const normalizado = info.sql.replace(/\s+/g, ' ').toLowerCase();
    if (normalizado.includes('count(*) as total from motor_error_solutions')) {
      return [[{ total: opcoes.total ?? 0 }]];
    }
    if (normalizado.includes('from motor_solution_applications')) {
      return [[...(opcoes.applications ?? [])]];
    }
    if (normalizado.includes('from motor_error_solutions')) {
      return [[...(opcoes.solutions ?? [])]];
    }
    if (normalizado.includes('from tarefas')) {
      return [[...(opcoes.tarefas ?? [])]];
    }
    return [[]];
  });
  const service = Object.create(GerenteAgentesService.prototype) as GerenteAgentesService;
  // `dbDoMotor` é privado; o mock segue o padrão dos specs deste diretório.
  (service as unknown as { dbDoMotor: () => Promise<unknown> }).dbDoMotor = async () => ({ execute });
  return { service, chamadas, execute };
}

function selectDasSolucoes(chamadas: Chamada[]): Chamada {
  const select = chamadas.find(
    (c) => /FROM motor_error_solutions/i.test(c.sql) && !/COUNT\(\*\)/i.test(c.sql),
  );
  if (!select) throw new Error('SELECT do catálogo de soluções não executado');
  return select;
}

describe('GerenteAgentesService — catálogo de soluções (motor-v3/solucoes)', () => {
  const linhaSolucao: Record<string, unknown> = {
    id: 7,
    error_signature: 'a'.repeat(40),
    error_summary: 'Worker travou: timeout na fase DEV',
    solution_summary: 'Reenfileirar subtarefa com backoff',
    cause_detail: 'Lock de integração não liberado',
    correction_detail: null,
    category: 'worker_travado',
    resolved_by_agent: 'programador-senior',
    resolved_by_model: 'openai/gpt-5.6-sol',
    source_task_id: '1180',
    source_subtask_id: 1728,
    block_reason: 'worker_exhausted',
    resolved_count: 3,
    first_seen_at: '2026-12-01T18:00:00Z',
    last_resolved_at: '2026-12-02T10:00:00Z',
    created_at: '2026-12-01T18:05:00Z',
    updated_at: '2026-12-02T10:00:00Z',
  };

  it('lista com filtros q/agent/model/de/ate, paginação e ordenação por last_resolved_at', async () => {
    const { service, chamadas } = novoServicoComDb({ total: 42, solutions: [linhaSolucao] });

    const resultado = await service.listarSolucoesMotor({
      q: 'timeout',
      agent: 'programador-senior',
      model: 'openai/gpt-5.6-sol',
      de: '2026-12-01',
      ate: '2026-12-02',
      page: 2,
      pageSize: 15,
    });

    expect(resultado.items).toEqual([linhaSolucao]);
    expect(resultado.total).toBe(42);
    expect(resultado.page).toBe(2);
    expect(resultado.pageSize).toBe(15);

    const select = selectDasSolucoes(chamadas);
    // Ordenação e colunas explícitas (inclui resolved_count; nunca SELECT *).
    expect(select.sql).toContain('last_resolved_at DESC');
    expect(select.sql).toContain('resolved_count');
    expect(select.sql).not.toMatch(/SELECT \*/i);
    // Filtros vinculados como parâmetros (sem interpolação de texto do usuário).
    expect(select.params).toEqual(
      expect.arrayContaining([
        '%timeout%',
        'programador-senior',
        'openai/gpt-5.6-sol',
        '2026-12-01 00:00:00',
        '2026-12-02 23:59:59',
        15,
        15,
      ]),
    );
    // O COUNT usa os mesmos filtros (sem LIMIT/OFFSET).
    const contagem = chamadas.find((c) => /COUNT\(\*\)/i.test(c.sql));
    expect(contagem).toBeDefined();
    expect(contagem!.sql).toContain('error_summary LIKE');
    expect(contagem!.sql).toContain('solution_summary LIKE');
  });

  it('aplica defaults de paginação e limita pageSize ao teto (100)', async () => {
    const { service, chamadas } = novoServicoComDb({ solutions: [linhaSolucao] });
    const resultado = await service.listarSolucoesMotor({ pageSize: 5000, page: 0 });
    expect(resultado.page).toBe(1);
    expect(resultado.pageSize).toBe(100);
    const select = selectDasSolucoes(chamadas);
    expect(select.params).toContain(100);
    expect(select.params).toContain(0);
  });

  it('escapa curingas do filtro q antes do LIKE', async () => {
    const { service, chamadas } = novoServicoComDb({ solutions: [] });
    await service.listarSolucoesMotor({ q: '100% erro_timeout' });
    const select = selectDasSolucoes(chamadas);
    expect(select.params).toContain('%100\\% erro\\_timeout%');
  });

  it('valida parâmetros de data: formato, dia inexistente e inversão de intervalo', async () => {
    const { service } = novoServicoComDb();
    await expect(service.listarSolucoesMotor({ de: '02/12/2026' })).rejects.toThrow(BadRequestException);
    await expect(service.listarSolucoesMotor({ ate: '2026-02-30' })).rejects.toThrow(BadRequestException);
    await expect(
      service.listarSolucoesMotor({ de: '2026-12-05', ate: '2026-12-01' }),
    ).rejects.toThrow(/invertidos/i);
  });

  it('rejeita filtro q acima do limite de tamanho', async () => {
    const { service } = novoServicoComDb();
    await expect(service.listarSolucoesMotor({ q: 'x'.repeat(301) })).rejects.toThrow(BadRequestException);
  });

  it('detalha solução com histórico de aplicações (task_id/subtask_id)', async () => {
    const applications = [
      {
        id: 11,
        solution_id: 7,
        task_id: '1180',
        subtask_id: 1728,
        used_existing: 1,
        agent_name: 'programador-senior',
        model: 'openai/gpt-5.6-sol',
        applied_at: '2026-12-02T10:00:00Z',
        note: 'recorrência resolvida',
      },
    ];
    const { service, chamadas } = novoServicoComDb({ solutions: [linhaSolucao], applications });

    const resultado = await service.detalharSolucaoMotor(7);

    expect(resultado.item).toEqual(linhaSolucao);
    expect(resultado.applications).toEqual(applications);
    const detalhe = chamadas.find((c) => /FROM motor_error_solutions/i.test(c.sql));
    const historico = chamadas.find((c) => /FROM motor_solution_applications/i.test(c.sql));
    expect(detalhe!.sql).toContain('WHERE id =');
    expect(historico!.sql).toContain('WHERE solution_id =');
    expect(historico!.params).toContain(7);
  });

  it('detalhe de solução inexistente → NotFound; id inválido → BadRequest', async () => {
    const { service } = novoServicoComDb({ solutions: [] });
    await expect(service.detalharSolucaoMotor(999)).rejects.toThrow(NotFoundException);
    await expect(service.detalharSolucaoMotor(0)).rejects.toThrow(BadRequestException);
    await expect(service.detalharSolucaoMotor(1.5)).rejects.toThrow(BadRequestException);
  });

  it('soluções da tarefa por id numérico: casa task_id e subtarefas, sem consultar tarefas', async () => {
    const items = [
      {
        id: 21,
        solution_id: 7,
        task_id: '1180',
        subtask_id: 1728,
        used_existing: 0,
        agent_name: 'programador-senior',
        model: 'openai/gpt-5.6-sol',
        applied_at: '2026-12-02T10:00:00Z',
        error_summary: linhaSolucao.error_summary,
        solution_summary: linhaSolucao.solution_summary,
        category: linhaSolucao.category,
        resolved_by_agent: linhaSolucao.resolved_by_agent,
        resolved_by_model: linhaSolucao.resolved_by_model,
        resolved_count: 3,
        last_resolved_at: linhaSolucao.last_resolved_at,
      },
    ];
    const { service, chamadas } = novoServicoComDb({ applications: items });

    const resultado = await service.listarSolucoesDaTarefa('1180');

    expect(resultado.taskId).toBe('1180');
    expect(resultado.items).toEqual(items);
    // Id numérico não exige resolução por external_id.
    expect(chamadas.some((c) => /FROM tarefas/i.test(c.sql))).toBe(false);
    const principal = chamadas.find((c) => /FROM motor_solution_applications/i.test(c.sql));
    expect(principal).toBeDefined();
    expect(principal!.sql).toContain('app.task_id =');
    expect(principal!.sql).toContain('SELECT id FROM subtarefas WHERE tarefa_id =');
    expect(principal!.sql).toContain('sol.error_summary');
    // Semântica "resoluções anteriores desta classe" (subtarefa 4): o endpoint
    // materializa no SQL a contagem excluindo a própria ocorrência atual —
    // reuso (`used_existing=1`) já incrementou a linha na hora do reuso, então
    // desconta 1; descoberta exibe como veio. GREATEST evita negativo defensivo.
    expect(principal!.sql).toContain(
      'GREATEST(sol.resolved_count - IF(app.used_existing = 1, 1, 0), 0) AS resolucoes_anteriores',
    );
    expect(principal!.params).toEqual(expect.arrayContaining(['1180', 1180]));
  });

  it('soluções da tarefa por external_id resolve o id numérico via tarefas', async () => {
    const { service, chamadas } = novoServicoComDb({
      tarefas: [{ id: 1180 }],
      applications: [],
    });
    const resultado = await service.listarSolucoesDaTarefa('task-p2-1180');
    expect(resultado.items).toEqual([]);
    const lookup = chamadas.find((c) => /FROM tarefas/i.test(c.sql));
    expect(lookup).toBeDefined();
    expect(lookup!.params).toContain('task-p2-1180');
    const principal = chamadas.find((c) => /FROM motor_solution_applications/i.test(c.sql));
    expect(principal!.params).toEqual(expect.arrayContaining(['task-p2-1180', 1180]));
  });

  it('tarefa sem registros retorna lista vazia (não erro)', async () => {
    const { service } = novoServicoComDb({ applications: [] });
    await expect(service.listarSolucoesDaTarefa('999999')).resolves.toEqual({
      taskId: '999999',
      items: [],
    });
  });

  it('valida taskId: caracteres inválidos ou tamanho excessivo → BadRequest', async () => {
    const { service } = novoServicoComDb();
    await expect(service.listarSolucoesDaTarefa("1' OR '1'='1")).rejects.toThrow(BadRequestException);
    await expect(service.listarSolucoesDaTarefa('x'.repeat(81))).rejects.toThrow(BadRequestException);
    await expect(service.listarSolucoesDaTarefa('   ')).rejects.toThrow(BadRequestException);
  });
});
