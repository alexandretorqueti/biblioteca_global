// @vitest-environment node
import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { RequestMethod } from '@nestjs/common';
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

// ============================================================================
// POST motor-v3/verificacoes-pos-deploy/:id/refazer (refazer-verificacao-
// posdeploy-1, subtarefa 2383) — rota mutável do botão "refazer". Roles:
// apenas admin/gerente (operador negado — decisão registrada em
// docs/VERIFICACOES-POS-DEPLOY-UI.md); guards JWT/ProjectScope/Roles da classe.
// ============================================================================

describe('GerenteAgentesController — POST refazer verificação pós-deploy (subtarefa 2383)', () => {
  it('repassa id e ator normalizado (email preferido) ao service', async () => {
    const resposta = {
      id: 431,
      batch_id: 'batch-20261215-a',
      status: 'pending',
      retry_count: 2,
      mensagem: {
        messageId: 'msg-1',
        executionId: 'postdeploy-refazer-batch-20261215-a-2',
        fila: 'motor.postdeploy',
        taskId: 'task-p2-1290',
      },
      refeita_em: '2026-12-25T20:00:00.000Z',
    };
    const refazerVerificacaoPosDeploy = vi.fn().mockResolvedValue(resposta);
    const instance = controller({ refazerVerificacaoPosDeploy });

    const resultado = await instance.refazerVerificacaoPosDeploy(
      { id: 42, email: 'alexandre@global.com', username: 'alex' } as never,
      431,
    );

    expect(refazerVerificacaoPosDeploy).toHaveBeenCalledWith(431, {
      id: '42',
      nome: 'alexandre@global.com',
    });
    expect(resultado).toEqual(resposta);
  });

  it('sem email usa username; sem ambos usa o id como nome', async () => {
    const refazerVerificacaoPosDeploy = vi.fn().mockResolvedValue({});
    const instance = controller({ refazerVerificacaoPosDeploy });

    await instance.refazerVerificacaoPosDeploy({ id: 7, username: 'gerente1' } as never, 8);
    expect(refazerVerificacaoPosDeploy).toHaveBeenLastCalledWith(8, { id: '7', nome: 'gerente1' });

    await instance.refazerVerificacaoPosDeploy({ id: 9 } as never, 9);
    expect(refazerVerificacaoPosDeploy).toHaveBeenLastCalledWith(9, { id: '9', nome: '9' });
  });

  it('@Roles admin+gerente na rota de refazer (operador NÃO pode)', () => {
    const handler = (GerenteAgentesController.prototype as unknown as {
      refazerVerificacaoPosDeploy: (...args: never[]) => unknown;
    }).refazerVerificacaoPosDeploy;
    expect(typeof handler).toBe('function');
    const roles = Reflect.getMetadata('roles', handler) as string[];
    expect(roles).toEqual(['admin', 'gerente']);
    expect(roles).not.toContain('operador');
    // Rota canônica da subtarefa: POST motor-v3/verificacoes-pos-deploy/:id/refazer
    expect(Reflect.getMetadata('path', handler)).toBe(
      'motor-v3/verificacoes-pos-deploy/:id/refazer',
    );
    expect(Reflect.getMetadata('method', handler)).toBe(RequestMethod.POST);
  });

  it('classe mantém os guards JWT/ProjectScope/Roles (autenticação da rota mutável)', () => {
    const guards = Reflect.getMetadata('__guards__', GerenteAgentesController) as unknown[];
    expect(guards).toHaveLength(3);
  });

  it('GETs continuam aceitando operador (somente leitura); só o POST refazer restringe', () => {
    // `any` mantém o cast permissivo sem acionar o narrowing de strictBindCallApply
    // que transforma os métodos em ((...args: never[]) => unknown) | undefined.
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const proto = GerenteAgentesController.prototype as any;
    expect(Reflect.getMetadata('roles', proto.detalharVerificacaoPosDeploy)).toEqual([
      'admin',
      'gerente',
      'operador',
    ]);
    expect(Reflect.getMetadata('roles', proto.refazerVerificacaoPosDeploy)).toEqual([
      'admin',
      'gerente',
    ]);
  });
});
