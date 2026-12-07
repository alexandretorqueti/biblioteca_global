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

// Helper local: nome da tabela drizzle (symbol interno) — mesmo mecanismo do
// specs tarefas-vinculadas (não reutilizável daqui: cada spec é módulo isolado).
const DRIZZLE_NAME_LOTE: unique symbol = Symbol.for('drizzle:Name') as never;
function tabelaName(tabela: unknown): string {
  const t = tabela as Record<symbol, unknown> | null;
  return String(t?.[DRIZZLE_NAME_LOTE] ?? '');
}


// ============================================================================
// Tarefas da Funcionalidade (task-p2-1219, subtarefa 2) — play/pause em lote
// do bloco: POST funcionalidades/:id/pause e POST funcionalidades/:id/play.
// ============================================================================

describe('GerenteAgentesController/Service — pause/play em lote do bloco (subtarefa 2)', () => {
  const projeto = { id: 640, slug: 'gerenteagentes' } as never;

  function controller(service: Record<string, unknown>) {
    return new GerenteAgentesController(service as never, {} as never, {} as never, {} as never);
  }

  function novaFuncionalidadeRow(id: number) {
    return {
      id,
      projectSlug: 'gestao-de-tarefas-global',
      slug: 'bloco-demo',
      nome: 'Bloco Demo',
      status: 'em_andamento',
    };
  }

  /**
   * Serviço real com dbDoMotor mockado (builder encadeável no padrão do
   * specs do diretório) e pausarTarefa/retomarTarefa substituídos por spies —
   * o lote deve delegar na lógica unitária existente e filtrar ANTES.
   */
  function montarServico(opcoes: {
    funcionalidadeInexistente?: boolean;
    tarefas?: Array<{ id: number; pausedAt: Date | null; terminalStatus: string | null }>;
  } = {}) {
    const config = { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined) } as never;
    const service = Object.create(GerenteAgentesService.prototype) as GerenteAgentesService & Record<string, unknown>;

    const builder = (resolverFinal: () => Promise<unknown[]>) => {
      const no: any = {
        then: (onfulfilled: (v: unknown) => unknown) => Promise.resolve(resolverFinal()).then(onfulfilled),
        catch: (onrejected: (e: unknown) => unknown) => Promise.resolve(resolverFinal()).catch(onrejected),
        finally: (fn: () => unknown) => Promise.resolve(resolverFinal()).finally(fn),
        limit: () => Promise.resolve(resolverFinal()),
        orderBy: () => Promise.resolve(resolverFinal()),
        where: () => builder(resolverFinal),
        from: () => builder(resolverFinal),
        leftJoin: () => builder(resolverFinal),
      };
      return no;
    };

    const funcRows = opcoes.funcionalidadeInexistente
      ? []
      : [novaFuncionalidadeRow(7)];
    const tarefasRows = opcoes.tarefas ?? [];

    const db = {
      select: () => ({
        from: (tabela: unknown) => {
          const nomeTabela = tabelaName(tabela);
          if (nomeTabela === 'funcionalidades') {
            return builder(() => Promise.resolve(funcRows));
          }
          if (nomeTabela === 'tarefas') {
            return builder(() => Promise.resolve(tarefasRows));
          }
          return builder(() => Promise.resolve([]));
        },
      }),
    };
    (service as any).dbDoMotor = () => Promise.resolve(db);

    const pausarTarefa = vi.fn(async (_p: unknown, taskId: number, _ator?: string) => ({ id: taskId, paused: true }));
    const retomarTarefa = vi.fn(async (_p: unknown, taskId: number, _ator?: string) => ({ id: taskId, paused: false }));
    (service as any).pausarTarefa = pausarTarefa;
    (service as any).retomarTarefa = retomarTarefa;

    return { service, pausarTarefa, retomarTarefa };
  }

  const PAUSADA = new Date('2026-12-05T10:00:00Z');

  // ---- controller → serviço (delegação + ator) ----

  it('POST funcionalidades/:id/pause delega ao serviço com (projeto, id, ator do usuário)', async () => {
    const pausarTarefasFuncionalidade = vi.fn().mockResolvedValue({ funcionalidadeId: 7, acionado: 'pause', processadas: 0, puladas: 0, erros: [] });
    const instance = controller({ pausarTarefasFuncionalidade });

    const resultado = await instance.pausarTarefasFuncionalidade(
      projeto,
      7,
      { id: 1, email: 'alex@global.com', username: 'alex' } as never,
    );

    expect(pausarTarefasFuncionalidade).toHaveBeenCalledWith(projeto, 7, 'alex@global.com');
    expect(resultado).toMatchObject({ funcionalidadeId: 7, acionado: 'pause' });
  });

  it('POST funcionalidades/:id/play delega com ator username quando não há email', async () => {
    const retomarTarefasFuncionalidade = vi.fn().mockResolvedValue({ funcionalidadeId: 7, acionado: 'play', processadas: 1, puladas: 0, erros: [] });
    const instance = controller({ retomarTarefasFuncionalidade });

    await instance.retomarTarefasFuncionalidade(projeto, 7, { id: 2, username: 'operador' } as never);

    expect(retomarTarefasFuncionalidade).toHaveBeenCalledWith(projeto, 7, 'operador');
  });

  it('ator ausente → fallback usuario', async () => {
    const pausarTarefasFuncionalidade = vi.fn().mockResolvedValue({ funcionalidadeId: 7, acionado: 'pause', processadas: 0, puladas: 0, erros: [] });
    const instance = controller({ pausarTarefasFuncionalidade });

    await instance.pausarTarefasFuncionalidade(projeto, 7, undefined as never);

    expect(pausarTarefasFuncionalidade).toHaveBeenCalledWith(projeto, 7, 'usuario');
  });

  // ---- serviço: 404 ----

  it('funcionalidade inexistente → 404 em pause e play', async () => {
    const { service } = montarServico({ funcionalidadeInexistente: true });

    await expect(service.pausarTarefasFuncionalidade(projeto, 999, 'alex')).rejects.toThrow(NotFoundException);
    await expect(service.retomarTarefasFuncionalidade(projeto, 999, 'alex')).rejects.toThrow(NotFoundException);
  });

  // ---- serviço: pausa do lote ----

  it('pause: pausa 2 elegíveis; pula 1 já pausada e 1 terminal; resumo correto', async () => {
    const { service, pausarTarefa, retomarTarefa } = montarServico({
      tarefas: [
        { id: 10, pausedAt: null, terminalStatus: null },
        { id: 11, pausedAt: PAUSADA, terminalStatus: null },      // já pausada → pula
        { id: 12, pausedAt: null, terminalStatus: 'deployed' },  // terminal → pula
        { id: 13, pausedAt: null, terminalStatus: null },
      ],
    });

    const resultado = await service.pausarTarefasFuncionalidade(projeto, 7, 'alex@global.com');

    expect(resultado).toEqual({
      funcionalidadeId: 7,
      acionado: 'pause',
      processadas: 2,
      puladas: 2,
      erros: [],
    });
    expect(pausarTarefa).toHaveBeenCalledTimes(2);
    expect(pausarTarefa.mock.calls.map((c) => c[1])).toEqual([10, 13]);
    expect(pausarTarefa.mock.calls.every((c) => c[2] === 'alex@global.com')).toBe(true);
    expect(retomarTarefa).not.toHaveBeenCalled();
  });

  it('play: retoma só as pausadas; pula não pausadas e terminais', async () => {
    const { service, pausarTarefa, retomarTarefa } = montarServico({
      tarefas: [
        { id: 10, pausedAt: null, terminalStatus: null },       // não pausada → pula
        { id: 11, pausedAt: PAUSADA, terminalStatus: null },   // elegível
        { id: 12, pausedAt: PAUSADA, terminalStatus: 'cancelled' }, // terminal → pula
        { id: 13, pausedAt: PAUSADA, terminalStatus: null },   // elegível
      ],
    });

    const resultado = await service.retomarTarefasFuncionalidade(projeto, 7, 'alex@global.com');

    expect(resultado).toEqual({
      funcionalidadeId: 7,
      acionado: 'play',
      processadas: 2,
      puladas: 2,
      erros: [],
    });
    expect(retomarTarefa).toHaveBeenCalledTimes(2);
    expect(retomarTarefa.mock.calls.map((c) => c[1])).toEqual([11, 13]);
    expect(pausarTarefa).not.toHaveBeenCalled();
  });

  it('falha em uma tarefa não aborta o lote: erros listados por tarefa', async () => {
    const { service, pausarTarefa } = montarServico({
      tarefas: [
        { id: 10, pausedAt: null, terminalStatus: null },
        { id: 11, pausedAt: null, terminalStatus: null },
        { id: 12, pausedAt: null, terminalStatus: null },
      ],
    });
    pausarTarefa
      .mockResolvedValueOnce({ id: 10, paused: true })
      .mockRejectedValueOnce(new Error('Motor rejeitou a pausa (409): conflito'))
      .mockResolvedValueOnce({ id: 12, paused: true });

    const resultado = await service.pausarTarefasFuncionalidade(projeto, 7, 'alex');

    expect(resultado.processadas).toBe(2);
    expect(resultado.puladas).toBe(0);
    expect(resultado.erros).toEqual([{ taskId: 11, mensagem: 'Motor rejeitou a pausa (409): conflito' }]);
    expect(pausarTarefa).toHaveBeenCalledTimes(3);
  });

  it('sem tarefas elegíveis → lote vazio 200 (processadas 0, puladas = vínculos)', async () => {
    const { service, pausarTarefa } = montarServico({
      tarefas: [
        { id: 10, pausedAt: PAUSADA, terminalStatus: null },
        { id: 11, pausedAt: null, terminalStatus: 'completed' },
      ],
    });

    const resultado = await service.pausarTarefasFuncionalidade(projeto, 7, 'alex');

    expect(resultado).toEqual({ funcionalidadeId: 7, acionado: 'pause', processadas: 0, puladas: 2, erros: [] });
    expect(pausarTarefa).not.toHaveBeenCalled();
  });

  it('motor indisponível para TODAS as elegíveis → 400; falha mista segue 200', async () => {
    // Todas indisponíveis → 400
    const indisponivel = montarServico({
      tarefas: [
        { id: 10, pausedAt: null, terminalStatus: null },
        { id: 11, pausedAt: null, terminalStatus: null },
      ],
    });
    indisponivel.pausarTarefa.mockRejectedValue(new Error('Motor indisponível ao pausar a tarefa: ECONNREFUSED'));
    await expect(indisponivel.service.pausarTarefasFuncionalidade(projeto, 7, 'alex'))
      .rejects.toThrow(BadRequestException);

    // Mista: uma rejeição do motor (409) + uma indisponível → 200 com erros
    const mista = montarServico({
      tarefas: [
        { id: 10, pausedAt: null, terminalStatus: null },
        { id: 11, pausedAt: null, terminalStatus: null },
      ],
    });
    mista.pausarTarefa
      .mockRejectedValueOnce(new Error('Motor rejeitou a pausa (409): conflito'))
      .mockRejectedValueOnce(new Error('Motor indisponível ao pausar a tarefa: ECONNREFUSED'));
    const resultado = await mista.service.pausarTarefasFuncionalidade(projeto, 7, 'alex');
    expect(resultado.processadas).toBe(0);
    expect(resultado.erros).toHaveLength(2);
  });

  it('play: motor indisponível em todas as elegíveis → 400 também', async () => {
    const { service, retomarTarefa } = montarServico({
      tarefas: [{ id: 11, pausedAt: PAUSADA, terminalStatus: null }],
    });
    retomarTarefa.mockRejectedValue(new Error('Motor indisponível ao retomar a tarefa: ECONNREFUSED'));

    await expect(service.retomarTarefasFuncionalidade(projeto, 7, 'alex'))
      .rejects.toThrow(BadRequestException);
  });
});

// ============================================================================
// task-p2-1229 (subtarefa 1): DELETE /funcionalidades/:id e
// DELETE /funcionalidades/:id/tarefas/:taskId/vincular — delegação do
// controller + propagação dos motivos canônicos do serviço (404/409).
// ============================================================================

describe('GerenteAgentesController — exclusão de funcionalidade e desvínculo (task-p2-1229)', () => {
  const projeto = { id: 640, slug: 'gerenteagentes' } as never;

  function controller(service: Record<string, unknown>) {
    return new GerenteAgentesController(
      service as never,
      {} as never,
      {} as never,
      {} as never,
    );
  }

  it('DELETE funcionalidades/:id delega ao serviço com (projeto, id) e devolve o payload de exclusão', async () => {
    const excluirFuncionalidade = vi.fn().mockResolvedValue({
      id: 7,
      slug: 'alpha',
      nome: 'Alpha',
      excluida: true,
    });
    const instance = controller({ excluirFuncionalidade });

    const resultado = await instance.excluirFuncionalidade(projeto, 7);

    expect(excluirFuncionalidade).toHaveBeenCalledWith(projeto, 7);
    expect(resultado).toEqual({ id: 7, slug: 'alpha', nome: 'Alpha', excluida: true });
  });

  it('DELETE funcionalidade propaga 409 funcionalidade_tem_tarefas sem apagar', async () => {
    const excluirFuncionalidade = vi.fn().mockRejectedValue(
      new ConflictException('funcionalidade_tem_tarefas — funcionalidade possui tarefas vinculadas'),
    );
    const instance = controller({ excluirFuncionalidade });

    await expect(instance.excluirFuncionalidade(projeto, 7)).rejects.toThrow(ConflictException);
    await expect(instance.excluirFuncionalidade(projeto, 7)).rejects.toThrow('funcionalidade_tem_tarefas');
  });

  it('DELETE funcionalidade propaga 409 ambiente_teste_ativo', async () => {
    const excluirFuncionalidade = vi.fn().mockRejectedValue(
      new ConflictException('ambiente_teste_ativo — derrube o ambiente antes de excluir'),
    );
    const instance = controller({ excluirFuncionalidade });

    await expect(instance.excluirFuncionalidade(projeto, 7)).rejects.toThrow('ambiente_teste_ativo');
  });

  it('DELETE funcionalidade inexistente propaga 404 do serviço', async () => {
    const excluirFuncionalidade = vi.fn().mockRejectedValue(new NotFoundException('Funcionalidade não encontrada'));
    const instance = controller({ excluirFuncionalidade });

    await expect(instance.excluirFuncionalidade(projeto, 999)).rejects.toThrow(NotFoundException);
  });

  it('DELETE funcionalidades/:id/tarefas/:taskId/vincular delega desvínculo com (projeto, id, taskId)', async () => {
    const desvincularTarefa = vi.fn().mockResolvedValue({ id: 10, titulo: 'X', funcionalidadeId: null });
    const instance = controller({ desvincularTarefa });

    const resultado = await instance.desvincularTarefaDaFuncionalidade(projeto, 7, 10);

    expect(desvincularTarefa).toHaveBeenCalledWith(projeto, 7, 10);
    expect(resultado).toMatchObject({ id: 10, funcionalidadeId: null });
  });

  it('desvínculo propaga 409 vinculo_inexistente e 404 do serviço', async () => {
    const instanceConf = controller({
      desvincularTarefa: vi.fn().mockRejectedValue(new ConflictException('vinculo_inexistente — sem vínculo')),
    });
    await expect(instanceConf.desvincularTarefaDaFuncionalidade(projeto, 7, 10))
      .rejects.toThrow('vinculo_inexistente');

    const instanceNf = controller({
      desvincularTarefa: vi.fn().mockRejectedValue(new NotFoundException('Tarefa não encontrada')),
    });
    await expect(instanceNf.desvincularTarefaDaFuncionalidade(projeto, 7, 10))
      .rejects.toThrow(NotFoundException);
  });
});
