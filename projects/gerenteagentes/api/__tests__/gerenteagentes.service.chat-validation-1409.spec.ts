// @vitest-environment node
/**
 * task-p2-1409/2510 — regressão da detecção de erro no
 * POST /api/gerenteagentes/tarefas/:id/chat (TypeError "Cannot read
 * properties of undefined (reading 'replace')" → HTTP 400).
 *
 * Cobre: (1) adicionarMensagemChatTarefa rejeita texto ausente/não-string
 * com BadRequestException ANTES de qualquer dereferência (dbDoMotor não é
 * nem chamado); (2) fluxo nominal intacto (normalização \r\n, insert da
 * mensagem, entrega pendente, realtime); (3) caminho irmão
 * projetos-captados/:id/chat com body incompleto → 400 e fluxo nominal.
 */
import { BadRequestException } from '@nestjs/common';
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

function txFFake() {
  return {
    select: vi.fn(() => chain([])),
    insert: vi.fn(() => ({
      values: () => ({
        $returningId: async () => [{ id: 453 }],
        then: (resolve: (v: unknown) => void) => Promise.resolve([]).then(resolve),
      }),
    })),
    update: vi.fn(() => ({ set: () => ({ where: async () => [] }) })),
  } as any;
}

function montarServico(realtime = { publicar: vi.fn() }) {
  const service = new GerenteAgentesService(
    vi.fn() as never,
    {} as never,
    {} as never,
    { get: () => 'test' } as never,
    realtime as never,
    undefined,
    undefined,
  );
  return { service, realtime };
}

type ServicoEspiavel = {
  dbDoMotor: () => Promise<unknown>;
  dbDoProjeto: () => Promise<unknown>;
  entregarMensagemAoAnalista: (...args: unknown[]) => Promise<void>;
};

function mockMetodoAsync(
  service: GerenteAgentesService,
  nome: keyof ServicoEspiavel,
  valor: unknown,
) {
  return vi
    .spyOn(service as unknown as ServicoEspiavel, nome)
    .mockResolvedValue(valor as never);
}

/** db fake para o fluxo nominal do chat da tarefa (tarefa encontrada). */
function dbTarefaNominal(tx: ReturnType<typeof txFFake>) {
  return {
    select: vi.fn(() => chain([{ id: 974, projetoId: 2, externalId: 'task-974' }])),
    transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
  } as never;
}

describe('adicionarMensagemChatTarefa — guarda de tipo do texto (task-p2-1409/2510)', () => {
  for (const [rotulo, valor] of [
    ['undefined (body sem texto)', undefined],
    ['null', null],
    ['number', 12345],
    ['string vazia', ''],
    ['string só espaços', '   '],
  ] as Array<[string, unknown]>) {
    it(`texto ${rotulo} → BadRequestException, nunca TypeError/500`, async () => {
      const { service } = montarServico();
      const dbDoMotor = vi.spyOn(service as never, 'dbDoMotor');
      await expect(
        service.adicionarMensagemChatTarefa(
          { id: 2, slug: 'gerenteagentes' } as never,
          974,
          valor as never,
        ),
      ).rejects.toThrow('A mensagem não pode ser vazia');
      // A guarda precede o normalizado: nenhuma consulta é aberta.
      expect(dbDoMotor).not.toHaveBeenCalled();
    });
  }

  it('8000 code points exatos são aceitos e persistidos normalizados', async () => {
    const { service } = montarServico();
    const tx = txFFake();
    const db = dbTarefaNominal(tx);
    mockMetodoAsync(service, 'dbDoMotor', db);
    mockMetodoAsync(service, 'entregarMensagemAoAnalista', undefined);

    const texto = `  ${'a'.repeat(8000)}  `;
    const resultado = await service.adicionarMensagemChatTarefa(
      { id: 2, slug: 'gerenteagentes' } as never,
      974,
      texto,
    );

    expect(resultado.id).toBe(453);
    expect(resultado.texto).toBe('a'.repeat(8000));
    expect(tx.insert).toHaveBeenCalledTimes(2);
  });

  it('8001 code points → BadRequestException "no máximo 8.000 caracteres"', async () => {
    const { service } = montarServico();
    const tx = txFFake();
    const db = dbTarefaNominal(tx);
    mockMetodoAsync(service, 'dbDoMotor', db);

    await expect(
      service.adicionarMensagemChatTarefa(
        { id: 2, slug: 'gerenteagentes' } as never,
        974,
        'a'.repeat(8001),
      ),
    ).rejects.toThrow('A mensagem deve conter no máximo 8.000 caracteres');
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('4001 emoji (UTF-16 length 8002, code points 4001) são aceitos', async () => {
    const { service } = montarServico();
    const tx = txFFake();
    const db = dbTarefaNominal(tx);
    mockMetodoAsync(service, 'dbDoMotor', db);
    mockMetodoAsync(service, 'entregarMensagemAoAnalista', undefined);

    const emojis = '😀'.repeat(4001);
    expect(emojis.length).toBe(8002);
    expect(Array.from(emojis).length).toBe(4001);

    const resultado = await service.adicionarMensagemChatTarefa(
      { id: 2, slug: 'gerenteagentes' } as never,
      974,
      emojis,
    );

    expect(resultado.id).toBe(453);
    expect(resultado.texto).toBe(emojis);
    expect(tx.insert).toHaveBeenCalledTimes(2);
  });

  it('texto válido continua normalizando \r\n e gravando mensagem + entrega + realtime', async () => {
    const { service, realtime } = montarServico();
    const tx = txFFake();
    const db = dbTarefaNominal(tx);
    mockMetodoAsync(service, 'dbDoMotor', db);
    const entrega = mockMetodoAsync(service, 'entregarMensagemAoAnalista', undefined);

    const resultado = await service.adicionarMensagemChatTarefa(
      { id: 2, slug: 'gerenteagentes' } as never,
      974,
      'Linha 1\r\nLinha 2  ',
    );

    expect(resultado.id).toBe(453);
    expect(resultado.texto).toBe('Linha 1\nLinha 2');
    // insert da mensagem (tarefaChats) + entrega (tarefaChatEntregas) no mesmo tx
    expect(tx.insert).toHaveBeenCalledTimes(2);
    expect(tx.update).toHaveBeenCalledTimes(1); // clarificationPendingAt limpo
    // publicação realtime nominal mantida (fallback sem boundary, como hoje)
    expect(realtime.publicar).toHaveBeenCalledTimes(1);
    const evento = (realtime.publicar as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(evento).toMatchObject({
      type: 'task.chat.message.created',
      taskId: 974,
      payload: { id: 453, tarefaId: 974, role: 'user', texto: 'Linha 1\nLinha 2', managedProjectId: 2 },
    });
    expect(entrega).toHaveBeenCalledWith(
      { id: 974, projetoId: 2, externalId: 'task-974' },
      453,
      'Linha 1\nLinha 2',
    );
  });
});

describe('adicionarMensagemChatProjeto — guarda de tipo no caminho irmão (task-p2-1409/2510)', () => {
  function dbProjeto() {
    let selects = 0;
    return {
      select: vi.fn(() => chain(selects++ === 0 ? [{ id: 7 }] : [])),
      insert: vi.fn(() => ({
        values: () => ({ $returningId: async () => [{ id: 11 }] }),
      })),
      update: vi.fn(() => ({ set: () => ({ where: async () => [] }) })),
    } as any;
  }

  for (const [rotulo, role, texto] of [
    ['role undefined', undefined, 'oi'],
    ['texto undefined', 'user', undefined],
    ['texto numérico', 'user', 42],
    ['texto vazio', 'user', ''],
    ['role não-string', 7, 'oi'],
  ] as Array<[string, unknown, unknown]>) {
    it(`body incompleto (${rotulo}) → BadRequestException antes do insert`, async () => {
      const { service } = montarServico();
      const db = dbProjeto();
      mockMetodoAsync(service, 'dbDoProjeto', db);
      await expect(
        service.adicionarMensagemChatProjeto(
          { id: 2, slug: 'gerenteagentes' } as never,
          7,
          role as never,
          texto as never,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(db.insert).not.toHaveBeenCalled();
    });
  }

  it('role/texto válidos continuam inserindo projetoChats normalmente', async () => {
    const { service } = montarServico();
    const db = dbProjeto();
    mockMetodoAsync(service, 'dbDoProjeto', db);

    const resultado = await service.adicionarMensagemChatProjeto(
      { id: 2, slug: 'gerenteagentes' } as never,
      7,
      'user',
      'Mensagem válida',
    );

    expect(resultado.id).toBe(11);
    expect(resultado.texto).toBe('Mensagem válida');
    expect(db.insert).toHaveBeenCalledTimes(1);
  });
});
