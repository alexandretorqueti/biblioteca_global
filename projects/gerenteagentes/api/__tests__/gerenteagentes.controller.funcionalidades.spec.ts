// @vitest-environment node
import { ConflictException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { GerenteAgentesController } from '../gerenteagentes.controller';

// Testes de rota do controller GF2 (CRUD de funcionalidades):
//  - POST /funcionalidades → 201 com o id criado
//  - GET /funcionalidades/:id inexistente → 404
//  - POST com slug duplicado por projeto → 409
//  - vínculo de tarefa existente → seta funcionalidade_id e devolve estado atualizado
//  - toggle → devolve o novo estado de deploy_autorizado
//  - tarefas sem vínculo → fluxo atual não tocado (testes existentes verdes)

describe('GerenteAgentesController — funcionalidades (GF2)', () => {
  const projeto = { id: 640, slug: 'gerenteagentes' } as never;

  function controller(service: Record<string, unknown>) {
    return new GerenteAgentesController(
      service as never,
      {} as never,
      {} as never,
      {} as never,
    );
  }

  it('cria funcionalidade e devolve o id criado (201)', async () => {
    const idCriado = 7;
    const criarFuncionalidade = vi.fn().mockResolvedValue({
      id: idCriado,
      projectSlug: 'gestao-de-tarefas-global',
      slug: 'revisao-analista',
      nome: 'Revisão do Analista',
      baseBranch: 'base-desenvolvimento',
      deployAutorizado: false,
    });
    const instance = controller({ criarFuncionalidade });

    const resultado = await instance.criarFuncionalidade(projeto, {
      projectSlug: 'gestao-de-tarefas-global',
      slug: 'revisao-analista',
      nome: 'Revisão do Analista',
      descricao: 'Piloto D11',
      baseBranch: 'base-desenvolvimento',
    });

    expect(criarFuncionalidade).toHaveBeenCalledWith(projeto, {
      projectSlug: 'gestao-de-tarefas-global',
      slug: 'revisao-analista',
      nome: 'Revisão do Analista',
      descricao: 'Piloto D11',
      baseBranch: 'base-desenvolvimento',
    });
    // O id da entidade criada é devolvido pelo controller (corpo 201).
    expect(resultado).toEqual(
      expect.objectContaining({ id: idCriado, slug: 'revisao-analista' }),
    );
  });

  it('devolve 404 ao obter funcionalidade inexistente', async () => {
    const obterFuncionalidade = vi
      .fn()
      .mockRejectedValue(new NotFoundException('Funcionalidade não encontrada'));
    const instance = controller({ obterFuncionalidade });

    await expect(instance.obterFuncionalidade(projeto, 999)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(obterFuncionalidade).toHaveBeenCalledWith(projeto, 999);
  });

  it('devolve 409 quando o slug já existe no mesmo projeto', async () => {
    const criarFuncionalidade = vi
      .fn()
      .mockRejectedValue(
        new ConflictException('Funcionalidade "gestao-de-tarefas-global/revisao-analista" já existe (id 3)'),
      );
    const instance = controller({ criarFuncionalidade });

    await expect(
      instance.criarFuncionalidade(projeto, {
        projectSlug: 'gestao-de-tarefas-global',
        slug: 'revisao-analista',
        nome: 'Outro nome',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('vincula tarefa existente e devolve o estado atualizado com a funcionalidade', async () => {
    const vincularTarefa = vi.fn().mockResolvedValue({
      id: 42,
      funcionalidadeId: 7,
      funcionalidade: {
        id: 7,
        slug: 'revisao-analista',
        nome: 'Revisão do Analista',
        deployAutorizado: true,
      },
    });
    const instance = controller({ vincularTarefa });

    const resultado = await instance.vincularTarefaAFuncionalidade(projeto, 7, 42);

    expect(vincularTarefa).toHaveBeenCalledWith(projeto, 42, { funcionalidadeId: 7 });
    // A tarefa devolvida carrega o funcionalidade_id gravado.
    expect(resultado).toEqual(
      expect.objectContaining({
        id: 42,
        funcionalidadeId: 7,
        funcionalidade: expect.objectContaining({ id: 7, slug: 'revisao-analista' }),
      }),
    );
  });

  it('devolve 404 ao vincular tarefa a funcionalidade inexistente', async () => {
    const vincularTarefa = vi
      .fn()
      .mockRejectedValue(new NotFoundException('Funcionalidade não encontrada'));
    const instance = controller({ vincularTarefa });

    await expect(instance.vincularTarefaAFuncionalidade(projeto, 999, 42)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('toggle devolve o novo estado de deploy_autorizado', async () => {
    const toggleDeployAutorizado = vi.fn().mockResolvedValue({
      id: 7,
      slug: 'revisao-analista',
      deployAutorizado: true,
      autorizadoPor: 'alexandre@globaltecnologia.net',
      autorizadoEm: '2026-12-01T23:00:00.000Z',
    });
    const instance = controller({ toggleDeployAutorizado });

    const resultado = await instance.toggleDeployAutorizado(
      projeto,
      7,
      { autorizadoPor: 'alexandre@globaltecnologia.net' },
      { email: 'alexandre@globaltecnologia.net', username: 'alexandre' } as never,
    );

    expect(toggleDeployAutorizado).toHaveBeenCalledWith(
      projeto,
      7,
      expect.objectContaining({ autorizadoPor: 'alexandre@globaltecnologia.net' }),
    );
    // O estado devolvido reflete o novo valor da flag.
    expect(resultado).toEqual(expect.objectContaining({ deployAutorizado: true }));
  });

  it('usa o usuário autenticado quando autorizadoPor não é informado no body', async () => {
    const toggleDeployAutorizado = vi.fn().mockResolvedValue({ id: 7, deployAutorizado: false });
    const instance = controller({ toggleDeployAutorizado });

    await instance.toggleDeployAutorizado(
      projeto,
      7,
      undefined as never,
      { email: 'alexandre@globaltecnologia.net', username: 'alexandre' } as never,
    );

    expect(toggleDeployAutorizado).toHaveBeenCalledWith(
      projeto,
      7,
      expect.objectContaining({ autorizadoPor: 'alexandre@globaltecnologia.net' }),
    );
  });

  it('devolve 404 ao toggle funcionalidade inexistente', async () => {
    const toggleDeployAutorizado = vi
      .fn()
      .mockRejectedValue(new NotFoundException('Funcionalidade não encontrada'));
    const instance = controller({ toggleDeployAutorizado });

    await expect(
      instance.toggleDeployAutorizado(
        projeto,
        999,
        {} as never,
        { email: 'alexandre@globaltecnologia.net', username: 'alexandre' } as never,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('lista funcionalidades passando o filtro managedProjectId', async () => {
    const listarFuncionalidades = vi.fn().mockResolvedValue([
      { id: 7, projectSlug: 'gestao-de-tarefas-global', slug: 'revisao-analista' },
    ]);
    const instance = controller({ listarFuncionalidades });

    const resultado = await instance.listarFuncionalidades(projeto, '2');

    expect(listarFuncionalidades).toHaveBeenCalledWith(projeto, { managedProjectId: 2 });
    expect(resultado).toHaveLength(1);
  });
});
