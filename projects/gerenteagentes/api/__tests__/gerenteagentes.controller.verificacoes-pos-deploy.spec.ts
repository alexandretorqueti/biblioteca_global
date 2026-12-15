// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { GerenteAgentesController } from '../gerenteagentes.controller';

/**
 * Rotas das verificações pós-deploy (tela-verificacoes-posdeploy-20261215,
 * subtarefa 2198):
 *  - GET motor-v3/verificacoes-pos-deploy → filtros/paginação normalizados ao
 *    service (string vazia → undefined; page/pageSize → Number).
 *  - GET motor-v3/verificacoes-pos-deploy/:id → repassa o id ao detalhe.
 */

function controller(service: Record<string, unknown>) {
  return new GerenteAgentesController(
    service as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

describe('GerenteAgentesController — verificações pós-deploy (subtarefa 2198)', () => {
  it('GET motor-v3/verificacoes-pos-deploy repassa filtros e normaliza paginação numérica', async () => {
    const resposta = { items: [], total: 0, page: 1, pageSize: 20 };
    const listarVerificacoesPosDeploy = vi.fn().mockResolvedValue(resposta);
    const instance = controller({ listarVerificacoesPosDeploy });

    const resultado = await instance.listarVerificacoesPosDeploy(
      'incongruent',
      'task-p2-1290',
      '2026-12-14',
      '',
      '2',
      undefined,
    );

    expect(listarVerificacoesPosDeploy).toHaveBeenCalledWith({
      status: 'incongruent',
      tarefa: 'task-p2-1290',
      de: '2026-12-14',
      ate: undefined,
      page: 2,
      pageSize: undefined,
    });
    expect(resultado).toEqual(resposta);
  });

  it('GET motor-v3/verificacoes-pos-deploy sem filtros chama o service com objetos vazios', async () => {
    const listarVerificacoesPosDeploy = vi
      .fn()
      .mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
    const instance = controller({ listarVerificacoesPosDeploy });
    await instance.listarVerificacoesPosDeploy(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    expect(listarVerificacoesPosDeploy).toHaveBeenCalledWith({
      status: undefined,
      tarefa: undefined,
      de: undefined,
      ate: undefined,
      page: undefined,
      pageSize: undefined,
    });
  });

  it('GET motor-v3/verificacoes-pos-deploy converte page/pageSize para Number', async () => {
    const listarVerificacoesPosDeploy = vi
      .fn()
      .mockResolvedValue({ items: [], total: 0, page: 3, pageSize: 50 });
    const instance = controller({ listarVerificacoesPosDeploy });
    await instance.listarVerificacoesPosDeploy(undefined, undefined, undefined, undefined, '3', '50');
    expect(listarVerificacoesPosDeploy).toHaveBeenCalledWith({
      status: undefined,
      tarefa: undefined,
      de: undefined,
      ate: undefined,
      page: 3,
      pageSize: 50,
    });
  });

  it('GET motor-v3/verificacoes-pos-deploy/:id repassa o id ao detalhe', async () => {
    const detalhe = {
      id: 431,
      verdict: { status: 'INCONGRUENTE', parseable: true },
      verdictParseError: false,
      manual: false,
    };
    const detalharVerificacaoPosDeploy = vi.fn().mockResolvedValue(detalhe);
    const instance = controller({ detalharVerificacaoPosDeploy });

    const resultado = await instance.detalharVerificacaoPosDeploy(431);

    expect(detalharVerificacaoPosDeploy).toHaveBeenCalledWith(431);
    expect(resultado.verdict).toEqual({ status: 'INCONGRUENTE', parseable: true });
  });
});
