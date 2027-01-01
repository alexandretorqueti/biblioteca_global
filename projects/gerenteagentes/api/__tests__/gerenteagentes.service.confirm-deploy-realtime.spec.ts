// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { IncomingMessage } from 'node:http';

vi.mock('node:https', () => ({ request: vi.fn() }));
vi.mock('node:http', () => ({ request: vi.fn() }));

import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { GerenteAgentesService } from '../gerenteagentes.service';

/** Mock de HTTP do motor que responde `body` com o statusCode informado. */
function motorHttpMock(body: unknown, statusCode = 200): ReturnType<typeof vi.fn> {
  return vi.fn((_options: Record<string, unknown>, callback: (res: IncomingMessage) => void) => {
    const response = {
      setEncoding: vi.fn(),
      statusCode,
      on: vi.fn((event: string, handler: (chunk?: string) => void) => {
        if (event === 'data') setImmediate(() => handler(JSON.stringify(body)));
        if (event === 'end') setImmediate(() => handler());
      }),
    } as unknown as IncomingMessage;
    setImmediate(() => callback(response));
    return { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
  });
}

interface Capturado {
  inserts: Array<{ table: string; values: Record<string, unknown> }>;
  updates: Array<Record<string, unknown>>;
}

/**
 * db fake com fila de resultados para `.limit()` (ordem de consumo):
 * [0] tarefa, [1] config repoPath, [2] existente deploy, [3] ultimoSeq outbox.
 * tx.insert().values() é capturado com o rótulo da tabela passado ao mock.
 *
 * task-p2-1428 subtarefa 2: confirmarDeploy agora consulta
 * GET /api/motor/task/:id/deploy-verification antes de promover; as
 * respostas do motor são roteadas por path e o transaction só roda quando
 * a verificação autoriza a promoção (recusa não grava nada).
 */
function novoDb(fila: unknown[][]): { db: unknown; capturado: Capturado } {
  const capturado: Capturado = { inserts: [], updates: [] };
  let consumo = 0;
  const proximaQuery = (tabela: string) => {
    const limite = () => Promise.resolve(fila[consumo++] ?? []);
    const where = () => ({ limit: limite, orderBy: () => ({ limit: limite }) });
    return { from: () => ({ where }) };
  };
  const select = () => proximaQuery('select');
  const insert = (ref: unknown) => ({
    values: (v: Record<string, unknown>) => {
      capturado.inserts.push({ table: String((ref as { __nome?: string })?.__nome ?? 'desconhecido'), values: v });
      return Promise.resolve();
    },
  });
  const update = (ref: unknown) => ({
    set: (patch: Record<string, unknown>) => {
      capturado.updates.push({ table: String((ref as { __nome?: string })?.__nome ?? 'desconhecido'), ...patch });
      return { where: () => Promise.resolve() };
    },
  });
  const outer = { select, insert, update };
  const transaction = async (fn: (tx: unknown) => Promise<void>) => {
    await fn({ select, insert, update });
  };
  return { db: { ...outer, transaction }, capturado };
}



interface RespostaMotorHttp {
  statusCode?: number;
  body?: unknown;
}

/** Respostas roteadas por fragmento de path do motor. */
type RotasMotor = Record<string, RespostaMotorHttp>;

// Ordem importa: /deploy-verification antes de /task (o path base também casa /task).
const ROTAS_PADRAO_MOTOR: RotasMotor = {
  '/deploy-verification': { body: { emProducao: true, evidencias: [{ tipo: 'batch_succeeded', detalhe: 'lote manual-confirm' }] } },
  '/task': { body: { status: 'completed' } },
};

function mockMotorPorPath(rotasOverride: Partial<RotasMotor> = {}) {
  const rotas: RotasMotor = { ...ROTAS_PADRAO_MOTOR, ...rotasOverride };
  return vi.fn((options: Record<string, unknown>, callback: (res: IncomingMessage) => void) => {
    const caminho = String(options.path ?? '');
    let resposta = rotas['/status'];
    for (const chave of Object.keys(rotas)) {
      if (caminho.includes(chave)) { resposta = rotas[chave]; break; }
    }
    return motorHttpMock(resposta.body ?? {}, resposta.statusCode)(options as never, callback);
  });
}

function montar(opts: { deployExistente?: { id: number; status: string } | null; seqAtual?: number; rotas?: Partial<RotasMotor> }) {
  const tarefa = {
    id: 1151,
    externalId: 'task-p2-1151',
    projetoId: 42,
    tipo: 'desenvolvimento',
    titulo: 'Guardrail anti-releitura',
  };
  const fila: unknown[][] = [
    [tarefa],                                        // select tarefa
    [{ repoPath: '/repo/biblioteca-global' }],       // select projetoMotorConfig
    opts.deployExistente ? [opts.deployExistente] : [], // select deployRequests (tx)
    opts.seqAtual !== undefined ? [{ seq: opts.seqAtual }] : [], // select ultimoSeq outbox (tx)
  ];
  const { db, capturado } = novoDb(fila);
  const config = { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined) } as unknown as ConfigService;
  const service = new GerenteAgentesService({ obter: () => Promise.resolve(db) } as never, {} as never, {} as never, config);
  const registrarEvento = vi.fn().mockResolvedValue(undefined);
  (service as unknown as { registrarEvento: unknown }).registrarEvento = registrarEvento;
  const despachar = vi.fn().mockResolvedValue(undefined);
  (service as unknown as { realtimeBoundary: unknown }).realtimeBoundary = { despachar };
  const motorPorPath = mockMotorPorPath(opts.rotas ?? {});
  vi.mocked(httpRequest).mockImplementation(motorPorPath as never);
  vi.mocked(httpsRequest).mockImplementation(motorPorPath as never);
  return { service, db, capturado, registrarEvento, despachar };
}

beforeEach(() => {
  vi.mocked(httpRequest).mockReset();
  vi.mocked(httpsRequest).mockReset();
});

describe('GerenteAgentesService — confirmarDeploy publica realtime no commit (incidente bolinha 30s)', () => {
  it('grava task.status.changed completed→deployed no outbox do mesmo tx e despacha após o commit', async () => {
    const { service, capturado, despachar } = montar({ seqAtual: 7 });

    const result = await service.confirmarDeploy({ id: 42 } as never, 1151, 'alexandre');

    expect(result).toMatchObject({ id: 1151, status: 'deployed' });
    const evento = capturado.inserts.find(i => i.values.type === 'task.status.changed');
    expect(evento, 'outbox recebeu evento task.status.changed').toBeTruthy();
    expect(evento!.values).toMatchObject({
      taskId: 1151,
      sourceTaskId: 'task-p2-1151',
      previousStatus: 'completed',
      status: 'deployed',
      perTaskSeq: 8,
      deliveryStatus: 'pending',
    });
    const payload = evento!.values.payload as Record<string, unknown>;
    expect(payload).toMatchObject({ previousStatus: 'completed', status: 'deployed', managedProjectId: 42 });
    expect(despachar).toHaveBeenCalledTimes(1);
    const [dbArg, tarefaId, eventIds] = despachar.mock.calls[0] as unknown as [unknown, number, string[]];
    expect(dbArg).toBeTruthy();
    expect(tarefaId).toBe(1151);
    expect(eventIds).toHaveLength(1);
    expect(eventIds[0]).toBe(evento!.values.eventId);

    // task-p2-1428 subtarefa 2: verificação consultada e evidências anexadas.
    const caminhoVerificacao = (vi.mocked(httpRequest) as unknown as { mock: { calls: Array<[Record<string, unknown>]> } })
      .mock.calls.map(([opt]) => String(opt.path)).find(p => p.includes('/deploy-verification'));
    expect(caminhoVerificacao, 'GET deploy-verification foi chamado').toBeTruthy();
    expect(result.verificacao).toMatchObject({ emProducao: true });
  });

  it('deploy_request inexistente é criado como succeeded junto do evento', async () => {
    const { service, capturado } = montar({});

    await service.confirmarDeploy({ id: 42 } as never, 1151, 'alexandre');

    const dr = capturado.inserts.find(i => i.values.tarefaId === 1151 && i.values.status === 'succeeded' && 'repoPath' in i.values);
    expect(dr, 'deploy_requests inserido com status succeeded').toBeTruthy();
    expect(capturado.inserts.some(i => i.values.type === 'task.status.changed')).toBe(true);
  });

  it('reconfirmação idempotente: não duplica deploy_request nem evento anterior — sempre repõe a bolinha', async () => {
    const { service, capturado, registrarEvento, despachar } = montar({ deployExistente: { id: 99, status: 'succeeded' } });

    await service.confirmarDeploy({ id: 42 } as never, 1151, 'alexandre');

    // deploy_requests não é re-inserido nem atualizado
    expect(capturado.inserts.every(i => !('repoPath' in i.values && i.values.status === 'succeeded' && i.values.type === undefined))).toBe(true);
    expect(capturado.updates).toHaveLength(0);
    expect(registrarEvento).not.toHaveBeenCalled();
    // mas o evento de status é publicado de novo (UI pode estar desincronizada)
    expect(capturado.inserts.some(i => i.values.type === 'task.status.changed' && i.values.status === 'deployed')).toBe(true);
    expect(despachar).toHaveBeenCalledTimes(1);
  });

  it('recusa confirmação quando o motor reporta status não completed', async () => {
    const { service, despachar } = montar({});
    vi.mocked(httpRequest).mockImplementation(mockMotorPorPath({ '/task': { body: { status: 'running' } } }) as never);

    await expect(service.confirmarDeploy({ id: 42 } as never, 1151, 'alexandre')).rejects.toThrow('Só é possível confirmar o deploy de tarefa concluída');
    expect(despachar).not.toHaveBeenCalled();
  });

  // ---- task-p2-1428 subtarefa 2: gate de verificação em confirmarDeploy ----

  it('emProducao=false recusa com "Tarefa ainda não deployada" e nada é gravado (deploy_requests/outbox)', async () => {
    const { service, capturado, registrarEvento, despachar } = montar({ rotas: {
      '/deploy-verification': { body: {
        emProducao: false,
        evidencias: [],
        faltantes: [
          { arquivo: 'src/a.ts', motivo: 'conteúdo divergente do ref de produção' },
          { commit: 'abc1234', motivo: 'commit não é ancestral da produção' },
        ],
      } },
    }});

    let erroCapturado: unknown;
    try {
      await service.confirmarDeploy({ id: 42 } as never, 1151, 'alexandre');
    } catch (e) {
      erroCapturado = e;
    }
    expect(erroCapturado, 'confirmarDeploy recusa com BadRequestException').toBeTruthy();
    const mensagem = String((erroCapturado as { message?: string })?.message ?? '');
    // critério da subtarefa: mensagem exata + resumo dos faltantes
    expect(mensagem.startsWith('Tarefa ainda não deployada')).toBe(true);
    expect(mensagem).toContain('faltantes');
    expect(mensagem).toContain('src/a.ts');
    // critério de aceite: nada gravado em deploy_requests/outbox nem evento
    expect(capturado.inserts).toHaveLength(0);
    expect(capturado.updates).toHaveLength(0);
    expect(registrarEvento).not.toHaveBeenCalled();
    expect(despachar).not.toHaveBeenCalled();
  });

  it('motor indisponível ao verificar gera erro honesto e nunca promove', async () => {
    const { service, capturado, registrarEvento, despachar } = montar({ rotas: {
      '/deploy-verification': { statusCode: 503, body: { error: 'ref_producao_inacessivel', code: 'ref_producao_inacessivel' } },
    }});

    let erroCapturado: unknown;
    try {
      await service.confirmarDeploy({ id: 42 } as never, 1151, 'alexandre');
    } catch (e) {
      erroCapturado = e;
    }
    expect(erroCapturado, 'confirmarDeploy recusa com BadRequestException').toBeTruthy();
    const mensagem = String((erroCapturado as { message?: string })?.message ?? '');
    // critério da subtarefa: erro honesto quando a verificação falha
    expect(mensagem.startsWith('Não foi possível verificar o deploy')).toBe(true);
    expect(capturado.inserts).toHaveLength(0);
    expect(capturado.updates).toHaveLength(0);
    expect(registrarEvento).not.toHaveBeenCalled();
    expect(despachar).not.toHaveBeenCalled();
  });

  it('erro 503 JSON do motor extrai campo error legivel sem expor JSON cru e nunca promove', async () => {
    const { service, capturado, registrarEvento, despachar } = montar({ rotas: {
      '/deploy-verification': { statusCode: 503, body: { error: 'ref inacessivel', code: 'ref_producao_inacessivel' } },
    }});

    await expect(service.confirmarDeploy({ id: 42 } as never, 1151, 'alexandre'))
      .rejects.toThrow('Não foi possível verificar o deploy (503): ref inacessivel');
    expect(capturado.inserts).toHaveLength(0);
    expect(capturado.updates).toHaveLength(0);
    expect(registrarEvento).not.toHaveBeenCalled();
    expect(despachar).not.toHaveBeenCalled();
  });

  // ---- task-1447 subtarefa 1: deduplicação de faltantes no resumo de recusa ----

  it('faltantes idênticos repetidos 4× produzem uma única ocorrência na mensagem de recusa', async () => {
    const { service, capturado, despachar } = montar({ rotas: {
      '/deploy-verification': { body: {
        emProducao: false,
        evidencias: [],
        faltantes: [
          { arquivo: 'projects/gerenteagentes/package.json', commit: 'abc1234', motivo: 'conteúdo diverge do ref de produção' },
          { arquivo: 'projects/gerenteagentes/package.json', commit: 'abc1234', motivo: 'conteúdo diverge do ref de produção' },
          { arquivo: 'projects/gerenteagentes/package.json', commit: 'abc1234', motivo: 'conteúdo diverge do ref de produção' },
          { arquivo: 'projects/gerenteagentes/package.json', commit: 'abc1234', motivo: 'conteúdo diverge do ref de produção' },
        ],
      } },
    }});

    let erroCapturado: unknown;
    try {
      await service.confirmarDeploy({ id: 42 } as never, 1151, 'alexandre');
    } catch (e) {
      erroCapturado = e;
    }
    const mensagem = String((erroCapturado as { message?: string })?.message ?? '');
    expect(mensagem.startsWith('Tarefa ainda não deployada')).toBe(true);
    const ocorrencias = mensagem.split('package.json: conteúdo diverge do ref de produção').length - 1;
    expect(ocorrencias, `esperada 1 ocorrência, obtida ${ocorrencias}: ${mensagem}`).toBe(1);
    expect(capturado.inserts).toHaveLength(0);
    expect(despachar).not.toHaveBeenCalled();
  });

  it('faltantes distintos são todos preservados na ordem original', async () => {
    const { service, capturado, despachar } = montar({ rotas: {
      '/deploy-verification': { body: {
        emProducao: false,
        evidencias: [],
        faltantes: [
          { arquivo: 'src/a.ts', commit: 'aaa1111', motivo: 'conteúdo diverge do ref de produção' },
          { arquivo: 'src/b.ts', commit: 'bbb2222', motivo: 'commit não é ancestral da produção' },
          { arquivo: 'src/a.ts', commit: 'aaa1111', motivo: 'conteúdo diverge do ref de produção' },
          { arquivo: 'src/c.ts', commit: 'ccc3333', motivo: 'arquivo ausente na produção' },
        ],
      } },
    }});

    let erroCapturado: unknown;
    try {
      await service.confirmarDeploy({ id: 42 } as never, 1151, 'alexandre');
    } catch (e) {
      erroCapturado = e;
    }
    const mensagem = String((erroCapturado as { message?: string })?.message ?? '');
    expect(mensagem).toContain('faltantes');
    // os três distintos permanecem, a duplicata de src/a.ts não aparece duas vezes
    for (const arquivo of ['src/a.ts', 'src/b.ts', 'src/c.ts']) {
      expect(mensagem).toContain(arquivo);
    }
    expect(mensagem.split('src/a.ts: conteúdo diverge do ref de produção').length - 1).toBe(1);
    // ordem original preservada: a antes de b antes de c
    expect(mensagem.indexOf('src/a.ts')).toBeLessThan(mensagem.indexOf('src/b.ts'));
    expect(mensagem.indexOf('src/b.ts')).toBeLessThan(mensagem.indexOf('src/c.ts'));
    expect(capturado.inserts).toHaveLength(0);
    expect(despachar).not.toHaveBeenCalled();
  });
});
