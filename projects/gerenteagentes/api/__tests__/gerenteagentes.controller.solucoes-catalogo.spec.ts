// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { GerenteAgentesController } from '../gerenteagentes.controller';

/**
 * Rotas do catálogo de soluções (task-p2-1180, subtarefa 5):
 *  - GET motor-v3/solucoes → filtros/paginação normalizados ao service
 *  - GET motor-v3/solucoes/:id → detalhe
 *  - GET motor-v3/tarefas/:taskId/solucoes → soluções da tarefa (cada linha traz o
 *    campo aditivo `resolucoes_anteriores` calculado no service — semântica do chip
 *    de reuso, subtarefa 4 da tarefa monitor-solucoes-contagem-reuso-1)
 */

function controller(service: Record<string, unknown>) {
  return new GerenteAgentesController(
    service as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

describe('GerenteAgentesController — catálogo de soluções (task-p2-1180)', () => {
  it('GET motor-v3/solucoes repassa filtros e normaliza paginação numérica', async () => {
    const resposta = { items: [], total: 0, page: 1, pageSize: 20 };
    const listarSolucoesMotor = vi.fn().mockResolvedValue(resposta);
    const instance = controller({ listarSolucoesMotor });

    const resultado = await instance.listarSolucoesMotor(
      'timeout',
      'programador-senior',
      undefined,
      '2026-12-01',
      '',
      '2',
      undefined,
    );

    expect(listarSolucoesMotor).toHaveBeenCalledWith({
      q: 'timeout',
      agent: 'programador-senior',
      model: undefined,
      de: '2026-12-01',
      ate: undefined,
      page: 2,
      pageSize: undefined,
    });
    expect(resultado).toEqual(resposta);
  });

  it('GET motor-v3/solucoes sem filtros chama o service com objetos vazios', async () => {
    const listarSolucoesMotor = vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
    const instance = controller({ listarSolucoesMotor });
    await instance.listarSolucoesMotor(undefined, undefined, undefined, undefined, undefined, undefined, undefined);
    expect(listarSolucoesMotor).toHaveBeenCalledWith({
      q: undefined,
      agent: undefined,
      model: undefined,
      de: undefined,
      ate: undefined,
      page: undefined,
      pageSize: undefined,
    });
  });

  it('GET motor-v3/solucoes/:id repassa o id ao detalhe', async () => {
    const item = { id: 7, error_summary: 'timeout', solution_summary: 'backoff' };
    const detalharSolucaoMotor = vi.fn().mockResolvedValue({ item, applications: [] });
    const instance = controller({ detalharSolucaoMotor });

    const resultado = await instance.detalharSolucaoMotor(7);

    expect(detalharSolucaoMotor).toHaveBeenCalledWith(7);
    expect(resultado.item).toEqual(item);
  });

  it('GET motor-v3/tarefas/:taskId/solucoes repassa o taskId e devolve shape do service', async () => {
    // Linha realista pós-subtarefa 4: inclui resolucoes_anteriores (contagem da classe
    // excluindo a ocorrência atual) ao lado das colunas originais.
    const linha = { id: 21, solution_summary: 'backoff', resolved_count: 3, used_existing: 1, resolucoes_anteriores: 2 };
    const listarSolucoesDaTarefa = vi.fn().mockResolvedValue({ taskId: 'task-p2-1180', items: [linha] });
    const instance = controller({ listarSolucoesDaTarefa });

    const resultado = await instance.listarSolucoesDaTarefa('task-p2-1180');

    expect(listarSolucoesDaTarefa).toHaveBeenCalledWith('task-p2-1180');
    expect(resultado).toEqual({ taskId: 'task-p2-1180', items: [linha] });
    // O controller não recalcula nem remove o campo aditivo — repassa como veio.
    expect((resultado.items[0] as Record<string, unknown>).resolucoes_anteriores).toBe(2);
  });

  it('GET motor-v3/tarefas/:taskId/solucoes propaga lista vazia para tarefa sem registros', async () => {
    const listarSolucoesDaTarefa = vi.fn().mockResolvedValue({ taskId: '999', items: [] });
    const instance = controller({ listarSolucoesDaTarefa });
    await expect(instance.listarSolucoesDaTarefa('999')).resolves.toEqual({ taskId: '999', items: [] });
  });
});
