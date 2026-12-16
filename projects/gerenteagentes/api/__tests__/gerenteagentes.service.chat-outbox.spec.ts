// @vitest-environment node
/**
 * task-p2-1298/2214 (B8): publicação do chat via fronteira durável.
 * A mensagem e o evento nascem no MESMO transaction (via `agendarEvento`) e a
 * publicação em processo acontece só depois do commit (`despachar`, com
 * marca `published` — B12). Sem boundary o caminho legado fire-and-forget
 * permanece intacto (coberto pelo gerenteagentes.service.chat-realtime.spec).
 */
import { describe, expect, it, vi } from 'vitest';
import { GerenteAgentesService } from '../gerenteagentes.service';

/** Cadeia select().from().where()[.orderBy()].limit() devolvendo `rows`. */
function chain(rows: unknown[]) {
  const terminal = () =>
    Object.assign(Promise.resolve(rows), {
      limit: async () => rows,
      orderBy: () => ({ limit: async () => rows }),
    });
  return { from: () => ({ where: terminal }) };
}

/** db fake cujas selects consomem uma fila de resultados por chamada. */
function dbSequencial(fila: unknown[][]) {
  let i = 0;
  return {
    select: vi.fn(() => chain(fila[i++] ?? [])),
    update: vi.fn(() => ({ set: () => ({ where: async () => [] }) })),
    insert: vi.fn(() => ({ values: vi.fn(async () => []) })),
  } as any;
}

function txFFake(marcador: string[]) {
  return {
    select: vi.fn(() => chain([])),
    insert: vi.fn(() => ({
      values: (valores: Record<string, unknown>) => {
        marcador.push('insert');
        return {
          $returningId: async () => [{ id: 453 }],
          then: (resolve: (v: unknown) => void) => Promise.resolve([]).then(resolve),
        };
      },
    })),
    update: vi.fn(() => ({ set: () => ({ where: async () => [] }) })),
  } as any;
}

function montarServico(boundary: unknown, realtime = { publicar: vi.fn() }) {
  const service = new GerenteAgentesService(
    vi.fn() as never,
    {} as never,
    {} as never,
    { get: () => 'test' } as never,
    realtime as never,
    undefined,
    boundary as never,
  );
  return { service, realtime };
}

describe('GerenteAgentesService — chat durável via outbox (task-p2-1298/2214)', () => {
  it('mensagem do usuário: evento agendado no MESMO tx da mensagem e despachado após o commit', async () => {
    const agendamentos: Array<{ executor: unknown; input: Record<string, unknown> }> = [];
    const boundary = {
      agendarEvento: vi.fn(async (executor: unknown, input: Record<string, unknown>) => {
        agendamentos.push({ executor, input });
        return 'evt-chat-1';
      }),
      despachar: vi.fn(async () => {}),
    };
    const { service, realtime } = montarServico(boundary);

    const tx = txFFake([]);
    const db = {
      select: vi.fn(() => chain([{ id: 974, projetoId: 2, externalId: 'task-974' }])),
      transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    } as never;
    vi.spyOn(service as never, 'dbDoMotor').mockResolvedValue(db);
    vi.spyOn(service as never, 'entregarMensagemAoAnalista').mockResolvedValue(undefined);

    const resultado = await service.adicionarMensagemChatTarefa(
      { id: 2, slug: 'gerenteagentes' } as never,
      974,
      'Mensagem de teste',
    );

    expect(resultado.id).toBe(453);
    // 1) o evento nasceu dentro do MESMO tx que gravou a mensagem
    expect(agendamentos).toHaveLength(1);
    expect(agendamentos[0]!.executor).toBe(tx);
    expect(agendamentos[0]!.input).toMatchObject({ taskId: 974, type: 'task.chat.message.created' });
    expect(agendamentos[0]!.input.payload).toMatchObject({
      id: 453,
      tarefaId: 974,
      role: 'user',
      texto: 'Mensagem de teste',
      managedProjectId: 2,
    });
    // 2) publicação só após o commit, pela esteira da fronteira, com source do chat
    expect(boundary.despachar).toHaveBeenCalledTimes(1);
    expect(boundary.despachar).toHaveBeenCalledWith(db, 974, ['evt-chat-1'], 'gerenteagentes.chat');
    // 3) nenhum fire-and-forget direto quando a fronteira está ativa
    expect(realtime.publicar).not.toHaveBeenCalled();
  });

  it('resposta do analista: insert + outbox no mesmo tx e despacho após o commit', async () => {
    const agendamentos: Array<{ executor: unknown; input: Record<string, unknown> }> = [];
    const boundary = {
      agendarEvento: vi.fn(async (executor: unknown, input: Record<string, unknown>) => {
        agendamentos.push({ executor, input });
        return 'evt-chat-2';
      }),
      despachar: vi.fn(async () => {}),
    };
    const { service, realtime } = montarServico(boundary);

    const tx = {
      insert: vi.fn(() => ({
        values: () => ({
          $returningId: async () => [{ id: 901 }],
          then: (resolve: (v: unknown) => void) => Promise.resolve([]).then(resolve),
        }),
      })),
    } as any;
    // selects na ordem: checkpoint (vazio), sessão, projeto (agenteId), agente
    const db = dbSequencial([
      [],
      [{ id: 1, sessionKey: 'sessao-k', runtimeSessionId: null }],
      [{ agenteId: 5 }],
      [{ openclawAgentId: 'dev-1' }],
    ]);
    db.transaction = vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));
    vi.spyOn(service as never, 'dbDoMotor').mockResolvedValue(db);

    let chamadasHistory = 0;
    vi.spyOn(service as never, 'consoleRequest').mockImplementation(async (path: string) => {
      if (path === '/api/chat/history') {
        chamadasHistory += 1;
        return chamadasHistory === 1
          ? { messages: [] }
          : { messages: [{ id: 'm1', role: 'assistant', content: 'Resposta do analista' }] };
      }
      return undefined;
    }) as never;

    await (service as never as {
      entregarMensagemAoAnalista: (tarefa: unknown, mensagemId: number, texto: string) => Promise<void>;
    }).entregarMensagemAoAnalista(
      { id: 980, projetoId: 2, externalId: 'task-980' },
      453,
      'pergunta',
    );

    expect(agendamentos).toHaveLength(1);
    expect(agendamentos[0]!.input).toMatchObject({
      taskId: 980,
      type: 'task.chat.message.created',
      payload: { id: 901, tarefaId: 980, role: 'analyst', texto: 'Resposta do analista', managedProjectId: 2 },
    });
    expect(boundary.despachar).toHaveBeenCalledTimes(1);
    expect(boundary.despachar).toHaveBeenCalledWith(db, 980, ['evt-chat-2'], 'gerenteagentes.chat');
    expect(realtime.publicar).not.toHaveBeenCalled();
  });
});
