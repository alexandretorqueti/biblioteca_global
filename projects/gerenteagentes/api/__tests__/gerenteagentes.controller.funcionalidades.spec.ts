// @vitest-environment node
import { BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GerenteAgentesController } from '../gerenteagentes.controller';
import { GerenteAgentesService } from '../gerenteagentes.service';
import { MOTIVO_BLOCO_ROTULOS } from '../deploy-bloco-motivos';

// git controlado pelo estado hoisted abaixo — o serviço usa execFile via
// promisify (que honra o symbol custom) em resolverRepoRootESubdir/headAtual.
const { gitState } = vi.hoisted(() => ({
  gitState: {
    calls: [] as string[][],
    responder: undefined as undefined | ((args: string[]) => string),
  },
}));
vi.mock('node:child_process', () => {
  const custom = Symbol.for('nodejs.util.promisify.custom');
  const executar = (args: unknown[]): void => {
    const cmdArgs = args[1] as string[];
    const cb = args[args.length - 1] as (err: Error | null, stdout?: string, stderr?: string) => void;
    gitState.calls.push(cmdArgs);
    try {
      cb(null, gitState.responder ? gitState.responder(cmdArgs) : '', '');
    } catch (err) {
      cb(err as Error);
    }
  };
  const execFile = (...args: unknown[]) => { executar(args); return { unref: () => undefined, kill: () => undefined }; };
  (execFile as unknown as Record<symbol, unknown>)[custom] = (_cmd: string, cmdArgs: string[]) =>
    new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      gitState.calls.push(cmdArgs);
      try {
        resolve({ stdout: gitState.responder ? gitState.responder(cmdArgs) : '', stderr: '' });
      } catch (err) {
        reject(err);
      }
    });
  return { execFile };
});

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

  it('GF10: controller propaga o 400 com motivos legíveis para o painel GF3', async () => {
    const toggleDeployAutorizado = vi.fn().mockRejectedValue(
      new BadRequestException(
        `Autorização de deploy recusada: ${MOTIVO_BLOCO_ROTULOS.bloco_incompleto}`,
      ),
    );
    const instance = controller({ toggleDeployAutorizado });

    await expect(
      instance.toggleDeployAutorizado(
        projeto,
        7,
        { autorizadoPor: 'alexandre@globaltecnologia.net' },
        { email: 'alexandre@globaltecnologia.net' } as never,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

/**
 * GF10 (subtarefa 4) — pré-condições da autorização no SERVIÇO.
 *
 * A fila do db fake segue a ordem de consulta do toggle autorizando com flag
 * ligada: [funcionalidade, flag, tarefas-do-bloco, projeto, repoPath, estado
 * final]. Com flag desligada ou revogação as consultas de validação nem são
 * executadas (o contador `consumidas` prova isso).
 */
describe('GerenteAgentesService — toggleDeployAutorizado valida pré-condições (GF10)', () => {
  const SHA_A = 'a'.repeat(40);
  const SHA_B = 'b'.repeat(40);

  function novaFuncionalidade(overrides: Record<string, unknown> = {}) {
    return {
      id: 7,
      projectSlug: 'gestao-de-tarefas-global',
      slug: 'revisao-analista',
      nome: 'Revisão do Analista',
      baseBranch: 'base-desenvolvimento',
      status: 'em_andamento',
      syncState: 'ok',
      lastSyncedBaseSha: SHA_A,
      deployAutorizado: false,
      autorizadoPor: null,
      autorizadoEm: null,
      ...overrides,
    };
  }

  function montar(fila: unknown[][]) {
    const capturado: { updates: Array<Record<string, unknown>>; consumidas: number } = {
      updates: [],
      consumidas: 0,
    };
    const proxima = (): Promise<unknown[]> & { limit: () => Promise<unknown[]>; orderBy: () => Promise<unknown[]> } => {
      const valores = fila[capturado.consumidas] ?? [];
      capturado.consumidas += 1;
      const promessa = Promise.resolve(valores) as Promise<unknown[]> & {
        limit: () => Promise<unknown[]>;
        orderBy: () => Promise<unknown[]>;
      };
      promessa.limit = () => promessa;
      promessa.orderBy = () => promessa;
      return promessa;
    };
    const select = () => ({
      from: () => ({
        where: proxima,
        leftJoin: () => ({ where: proxima }),
      }),
    });
    const update = () => ({
      set: (patch: Record<string, unknown>) => ({
        where: async () => {
          capturado.updates.push(patch);
        },
      }),
    });
    const db = { select, update, insert: () => ({ values: async () => undefined }) };
    const config = { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined) } as never;
    const service = new GerenteAgentesService(
      { obter: () => Promise.resolve(db) } as never,
      {} as never,
      {} as never,
      config,
    );
    return { service, capturado };
  }

  /** git saudável: repo acessível e HEAD da base = headSha em origin e local. */
  function gitComBase(headSha: string) {
    gitState.calls.length = 0;
    gitState.responder = (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return '/repo/biblioteca\n';
      if (args[0] === 'fetch') return '';
      if (args[0] === 'rev-parse' && args[1] === '--verify') return `${headSha}\n`;
      return '';
    };
  }

  /** git indisponível: qualquer rev-parse falha (repo ilegível). */
  function gitQuebrado() {
    gitState.calls.length = 0;
    gitState.responder = (args) => {
      if (args[0] === 'fetch') return '';
      throw new Error('git: não é um repositório');
    };
  }

  beforeEach(() => {
    gitState.calls.length = 0;
    gitState.responder = undefined;
  });
  afterEach(() => {
    gitState.responder = undefined;
  });

  it('recusa com 400 bloco_incompleto e não grava nada', async () => {
    gitComBase(SHA_A);
    const { service, capturado } = montar([
      [novaFuncionalidade()],
      [{ valor: 'true' }],
      [{ terminalStatus: 'completed' }, { terminalStatus: 'running' }],
      [{ id: 42 }],
      [{ repoPath: '/repo/biblioteca' }],
    ]);

    await expect(service.toggleDeployAutorizado({} as never, 7, {})).rejects.toThrow(
      `bloco_incompleto — ${MOTIVO_BLOCO_ROTULOS.bloco_incompleto}`,
    );
    expect(capturado.updates).toHaveLength(0);
  });

  it('recusa com 400 sync_conflict quando a funcionalidade está em conflito', async () => {
    gitComBase(SHA_A);
    const { service, capturado } = montar([
      [novaFuncionalidade({ syncState: 'conflict' })],
      [{ valor: 'true' }],
      [{ terminalStatus: 'completed' }],
      [{ id: 42 }],
      [{ repoPath: '/repo/biblioteca' }],
    ]);

    await expect(service.toggleDeployAutorizado({} as never, 7, {})).rejects.toThrow(
      /sync_conflict — Funcionalidade em conflito/,
    );
    expect(capturado.updates).toHaveLength(0);
  });

  it('recusa com 400 base_dessincronizada quando o sha diverge do HEAD da base', async () => {
    gitComBase(SHA_A);
    const { service, capturado } = montar([
      [novaFuncionalidade({ lastSyncedBaseSha: SHA_B })],
      [{ valor: 'true' }],
      [{ terminalStatus: 'verified' }],
      [{ id: 42 }],
      [{ repoPath: '/repo/biblioteca' }],
    ]);

    await expect(service.toggleDeployAutorizado({} as never, 7, {})).rejects.toThrow(
      /base_dessincronizada — Última varredura divergente/,
    );
    expect(capturado.updates).toHaveLength(0);
  });

  it('recusa com 400 base_head_indisponivel quando o git está inacessível (fail-closed)', async () => {
    gitQuebrado();
    const { service, capturado } = montar([
      [novaFuncionalidade()],
      [{ valor: 'true' }],
      [{ terminalStatus: 'completed' }],
      [{ id: 42 }],
      [{ repoPath: '/repo/biblioteca' }],
    ]);

    await expect(service.toggleDeployAutorizado({} as never, 7, {})).rejects.toThrow(
      /base_head_indisponivel/,
    );
    expect(capturado.updates).toHaveLength(0);
  });

  it('autoriza quando tudo verde: 400 não disparado, flag e auditoria gravadas', async () => {
    gitComBase(SHA_A);
    const atualizada = novaFuncionalidade({
      deployAutorizado: true,
      autorizadoPor: 'alexandre@globaltecnologia.net',
      autorizadoEm: new Date('2026-12-03T12:00:00Z'),
    });
    const { service, capturado } = montar([
      [novaFuncionalidade()],
      [{ valor: 'true' }],
      [{ terminalStatus: 'completed' }, { terminalStatus: 'cancelled' }],
      [{ id: 42 }],
      [{ repoPath: '/repo/biblioteca' }],
      [atualizada],
    ]);

    const resultado = await service.toggleDeployAutorizado({} as never, 7, {
      autorizadoPor: 'alexandre@globaltecnologia.net',
    });

    expect(resultado).toMatchObject({ deployAutorizado: true });
    expect(capturado.updates).toHaveLength(1);
    expect(capturado.updates[0]).toMatchObject({
      deployAutorizado: true,
      autorizadoPor: 'alexandre@globaltecnologia.net',
    });
    expect((capturado.updates[0] as Record<string, unknown>).autorizadoEm).toBeInstanceOf(Date);
  });

  it('revogação nunca valida: nenhuma consulta de flag/tarefas/git', async () => {
    const atualizada = novaFuncionalidade({ deployAutorizado: false });
    const { service, capturado } = montar([
      [novaFuncionalidade({ deployAutorizado: true })],
      [atualizada],
    ]);

    const resultado = await service.toggleDeployAutorizado({} as never, 7, {});

    expect(resultado).toMatchObject({ deployAutorizado: false });
    expect(capturado.updates).toHaveLength(1);
    // Preserva o último autor na revogação (auditoria GF2).
    expect(capturado.updates[0]).not.toHaveProperty('autorizadoPor');
    expect(gitState.calls).toHaveLength(0);
    expect(capturado.consumidas).toBe(2); // só funcionalidade + re-read final
  });

  it('flag desligada = comportamento GF2 intocado (sem validação, sem git)', async () => {
    const atualizada = novaFuncionalidade({ deployAutorizado: true });
    const { service, capturado } = montar([
      [novaFuncionalidade()],
      [{ valor: 'false' }],
      [atualizada],
    ]);

    const resultado = await service.toggleDeployAutorizado({} as never, 7, {
      autorizadoPor: 'alexandre',
    });

    expect(resultado).toMatchObject({ deployAutorizado: true });
    expect(capturado.updates).toHaveLength(1);
    expect(gitState.calls).toHaveLength(0);
    expect(capturado.consumidas).toBe(3); // funcionalidade + flag + re-read (tarefas/git nunca lidos)
  });

  it('flag ausente da tabela = desligada (default seguro GF2)', async () => {
    const atualizada = novaFuncionalidade({ deployAutorizado: true });
    const { service, capturado } = montar([
      [novaFuncionalidade()],
      [],
      [atualizada],
    ]);

    const resultado = await service.toggleDeployAutorizado({} as never, 7, {});

    expect(resultado).toMatchObject({ deployAutorizado: true });
    expect(capturado.updates).toHaveLength(1);
    expect(gitState.calls).toHaveLength(0);
  });

  it('lista todos os motivos canônicos quando várias pré-condições falham junto', async () => {
    gitComBase(SHA_A);
    const { service } = montar([
      [novaFuncionalidade({ syncState: 'conflict', lastSyncedBaseSha: SHA_B })],
      [{ valor: 'on' }],
      [{ terminalStatus: 'pending' }],
      [{ id: 42 }],
      [{ repoPath: '/repo/biblioteca' }],
    ]);

    await expect(service.toggleDeployAutorizado({} as never, 7, {})).rejects.toThrow(
      /bloco_incompleto .*sync_conflict .*base_dessincronizada/,
    );
  });

  it('bloque concluído não é segurado para sempre: autoriza mesmo com tarefas pendentes', async () => {
    gitComBase(SHA_A);
    const atualizada = novaFuncionalidade({ status: 'concluida', deployAutorizado: true });
    const { service, capturado } = montar([
      [novaFuncionalidade({ status: 'concluida', syncState: 'conflict', lastSyncedBaseSha: null })],
      [{ valor: 'true' }],
      [{ terminalStatus: 'pending' }],
      [{ id: 42 }],
      [{ repoPath: '/repo/biblioteca' }],
      [atualizada],
    ]);

    const resultado = await service.toggleDeployAutorizado({} as never, 7, {});

    expect(resultado).toMatchObject({ deployAutorizado: true });
    expect(capturado.updates).toHaveLength(1);
  });
});

// GF17 (subtarefa 4) — ADITIVO: três rotas novas do ambiente de testes.
// Controller delega ao serviço com (projeto, id); serviço proxia o motor e
// mapeia motivos canônicos: 404 (funcionalidade_nao_encontrada/sem_ambiente),
// 400 (flag_desligada, funcionalidade_nao_em_andamento, ambiente_ja_ativo,
// limite_ambientes, sem_porta_livre, branch_nao_resolvivel) e 503
// (motor_indisponivel). Rotas GF2/GF10 acima permanecem intactas.
describe('GerenteAgentesController/Service — ambiente de testes sob demanda (GF17)', () => {
  const projeto = { id: 640, slug: 'gerenteagentes' } as never;

  function controller(service: Record<string, unknown>) {
    return new GerenteAgentesController(service as never, {} as never, {} as never, {} as never);
  }

  function montarServicoComMotor(resposta: { ok: boolean; status: number; body?: string } | (() => never)) {
    const config = { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined) } as never;
    const service = new GerenteAgentesService(
      { obter: async () => ({}) } as never,
      {} as never,
      {} as never,
      config,
    );
    const chamadas: Array<{ method: string; path: string }> = [];
    const motorRequest = vi.fn(async (method: string, path: string) => {
      if (typeof resposta === 'function') resposta();
      chamadas.push({ method, path });
      return resposta as { ok: boolean; status: number; body?: string };
    });
    (service as unknown as { motorRequest: unknown }).motorRequest = motorRequest;
    return { service, chamadas, motorRequest };
  }

  // ---- controller → serviço (delegação das três rotas) ----

  it('POST funcionalidades/:id/ambiente delega subida com (projeto, id) e devolve o payload', async () => {
    const subirAmbienteFuncionalidade = vi.fn().mockResolvedValue({ ok: true, status: 'subindo', composeProject: 'biblioteca-test-gf17' });
    const instance = controller({ subirAmbienteFuncionalidade });

    const resultado = await instance.subirAmbienteFuncionalidade(projeto, 7);

    expect(subirAmbienteFuncionalidade).toHaveBeenCalledWith(projeto, 7);
    expect(resultado).toMatchObject({ ok: true, status: 'subindo' });
  });

  it('GET funcionalidades/:id/ambiente delega status consolidado (inclusive status null)', async () => {
    const statusAmbienteFuncionalidade = vi.fn().mockResolvedValue({ ok: true, status: null, url: null });
    const instance = controller({ statusAmbienteFuncionalidade });

    const resultado = await instance.statusAmbienteFuncionalidade(projeto, 7);

    expect(statusAmbienteFuncionalidade).toHaveBeenCalledWith(projeto, 7);
    expect(resultado).toEqual({ ok: true, status: null, url: null });
  });

  it('DELETE funcionalidades/:id/ambiente delega derrubada', async () => {
    const derrubarAmbienteFuncionalidade = vi.fn().mockResolvedValue({ ok: true, status: 'derrubando' });
    const instance = controller({ derrubarAmbienteFuncionalidade });

    const resultado = await instance.derrubarAmbienteFuncionalidade(projeto, 7);

    expect(derrubarAmbienteFuncionalidade).toHaveBeenCalledWith(projeto, 7);
    expect(resultado).toMatchObject({ ok: true, status: 'derrubando' });
  });

  // ---- serviço → motor (proxy + mapeamento de motivos canônicos) ----

  it('subida 200: chama POST /api/motor/funcionalidade/7/ambiente e passa o corpo', async () => {
    const { service, chamadas } = montarServicoComMotor({
      ok: true,
      status: 200,
      body: JSON.stringify({ ok: true, status: 'subindo', portaFront: 3201 }),
    });

    const resultado = await service.subirAmbienteFuncionalidade(projeto, 7);

    expect(chamadas).toEqual([{ method: 'POST', path: '/api/motor/funcionalidade/7/ambiente' }]);
    expect(resultado).toMatchObject({ ok: true, status: 'subindo', portaFront: 3201 });
  });

  it('GET consolidado: progresso de "subindo" do motor passa sem reescrita', async () => {
    const { service } = montarServicoComMotor({
      ok: true,
      status: 200,
      body: JSON.stringify({ ok: true, status: 'subindo', url: null, progresso: { state: 'active' }, reconciliado: false }),
    });

    const resultado = await service.statusAmbienteFuncionalidade(projeto, 7);

    expect(resultado).toMatchObject({ status: 'subindo', url: null, progresso: { state: 'active' } });
  });

  it.each(['flag_desligada', 'funcionalidade_nao_em_andamento', 'ambiente_ja_ativo', 'limite_ambientes', 'sem_porta_livre'] as const)(
    'recusa canônica 400 %s preservada na mensagem',
    async (motivo) => {
      const { service } = montarServicoComMotor({
        ok: false,
        status: 400,
        body: JSON.stringify({ ok: false, motivo }),
      });

      await expect(service.subirAmbienteFuncionalidade(projeto, 7)).rejects.toThrow(BadRequestException);
      await expect(
        montarServicoComMotor({ ok: false, status: 400, body: JSON.stringify({ ok: false, motivo }) })
          .service.subirAmbienteFuncionalidade(projeto, 7),
      ).rejects.toThrow(motivo);
    },
  );

  it('funcionalidade inexistente → 404 com motivo funcionalidade_nao_encontrada', async () => {
    const { service } = montarServicoComMotor({
      ok: false,
      status: 404,
      body: JSON.stringify({ ok: false, motivo: 'funcionalidade_nao_encontrada' }),
    });

    await expect(service.subirAmbienteFuncionalidade(projeto, 999)).rejects.toThrow(NotFoundException);
    await expect(service.subirAmbienteFuncionalidade(projeto, 999)).rejects.toThrow('funcionalidade_nao_encontrada');
  });

  it('DELETE sem ambiente → 404 sem_ambiente (motivo do motor, mesmo com HTTP 400)', async () => {
    const { service } = montarServicoComMotor({
      ok: false,
      status: 400,
      body: JSON.stringify({ ok: false, motivo: 'sem_ambiente' }),
    });

    await expect(service.derrubarAmbienteFuncionalidade(projeto, 7)).rejects.toThrow(NotFoundException);
    await expect(service.derrubarAmbienteFuncionalidade(projeto, 7)).rejects.toThrow('sem_ambiente');
  });

  it('detalhe do motor acompanha o motivo canônico', async () => {
    const { service } = montarServicoComMotor({
      ok: false,
      status: 400,
      body: JSON.stringify({ ok: false, motivo: 'ambiente_ja_ativo', detalhe: 'status atual: ativo' }),
    });

    await expect(service.subirAmbienteFuncionalidade(projeto, 7)).rejects.toThrow(/ambiente_ja_ativo — status atual: ativo/);
  });

  it('motor inacessível → 503 motor_indisponivel (nunca 400/500 cru)', async () => {
    const { service } = montarServicoComMotor(() => {
      throw new Error('ECONNREFUSED 127.0.0.1:3010');
    });

    await expect(service.subirAmbienteFuncionalidade(projeto, 7)).rejects.toThrow(ServiceUnavailableException);
    await expect(service.subirAmbienteFuncionalidade(projeto, 7)).rejects.toThrow(/motor_indisponivel/);
  });

  it('corpo inválido do motor não quebra o proxy (vazio → motivo por status)', async () => {
    const { service } = montarServicoComMotor({ ok: false, status: 500, body: '<html>boom</html>' });

    await expect(service.subirAmbienteFuncionalidade(projeto, 7)).rejects.toThrow('motor_500');
  });
});
