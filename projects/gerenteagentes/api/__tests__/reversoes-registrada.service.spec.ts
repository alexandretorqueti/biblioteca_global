// @vitest-environment node
/**
 * Specs do serviço de registro formal de reversões (task reversao-formalizada-tarefas-deployadas-1, subtarefa 2 — API).
 * Cobre os critérios de aceite da subtarefa:
 *  - POST válido persiste o registro completo e responde com o id criado;
 *  - payload sem motivo ou tarefa inexistente retorna erro claro SEM gravar nada;
 *  - nenhum efeito colateral além do registro (sem deploy/enqueue/git/motor); log estruturado emitido;
 *  - reenvio idêntico não duplica linha (`duplicado: true`); payload diferente cria novo registro.
 * Fake db encadeável no espírito do precedente `gerenteagentes.service.cancel-terminal.spec.ts`: cada SELECT devolve a próxima resposta da fila configurada pelo teste; o insert registra as linhas "gravadas" para asserção direta. Nenhuma rede/MySQL é tocado aqui.
 */

import { BadRequestException, NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProjetoDb } from '../../../../apps/api/src/modules/crud/project-db.factory';
import { ReversionsRegistradaService } from '../reversoes-registrada.service';

interface LinhaFake {
  id?: number | string | null;
  tarefaId?: number | string | null;
  subtarefaId?: number | string | null;
  motivo?: string | null;
  commitSha?: string | null;
  registrador?: string | null;
  createdAt?: unknown;
}

function criarServicio(respostasSelects: Array<Array<LinhaFake>> = []) {
  // Fila consumida na ORDEM dos SELECTs do serviço: [tarefas-existência?, dedup-reversões?, readback-pós-insert?]. Cada entrada é o array de linhas devolvido pelo `.limit()`. Array vazio ⇒ consulta não encontra nada (é assim que se simula "tarefa inexistente": primeira resposta da fila é []).
  const fila = [...respostasSelects];

  const contadores = { inserts: 0 };
  let proximoInsertId = 500; // simula AUTO_INCREMENT (bigint unsigned no MySQL real) — valor finito e crescente basta para este fluxo.

  /** Linhas efetivamente enviadas ao insert neste teste — evidência direta de persistência/ausência de gravação. */
  const gravadas: LinhaFake[] = [];

  function limitFn(): Promise<Array<unknown>> {
    return Promise.resolve(fila.shift() ?? []);
  }

  function whereChain(): { limit: () => Promise<Array<unknown>> } {
    return { limit: limitFn };
  }

  function fromChain(): { where: typeof whereChain } {
    return { where: whereChain };
  }

  async function valuesFn(valores: Record<string, unknown>): Promise<Array<{ insertId?: number | string }>> {
    contadores.inserts += 1;
    proximoInsertId += 1;
    gravadas.push({ ...valores, id: proximoInsertId }); // espelha exatamente o que foi enviado à tabela `reversoes_registradas`.
    // Formato aceito pelo código do serviço (`Number(inserido[0].insertId)`), igual aos precedentes reais do repo (usuarios.repository.ts devolve `resultado[0].insertId`).
    return [{ insertId: proximoInsertId }];
  }

  const selectMock = vi.fn(() => ({ from: fromChain }));
  const insertMock = vi.fn(() => ({ values: valuesFn }));
  const executeMock = vi.fn(); // NÃO deve ser chamado por este caminho — zero efeitos colaterais além do registro via drizzle tipado.

  const db = { select: selectMock, insert: insertMock, execute: executeMock };

  const service = new ReversionsRegistradaService({ obter: () => Promise.resolve(db as unknown as ProjetoDb) } as never);

  return { service, db, contadores, gravadas };
}

/** Substitui o logger da instância por um coletor simples para inspeção dos logs estruturados emitidos. */
function instalarColetorDeLogs(serviceComLogger: { logger: { log: (...args: unknown[]) => void } }): string[] {
  const capturados: string[] = [];
  serviceComLogger.logger.log = ((...args: unknown[]): void => {
    capturados.push(args.map(String).join(' '));
  }) as typeof serviceComLogger.logger.log;
  return capturados;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('ReversionsRegistradaService — critérios de aceite da subtarefa 2', () => {
  it('POST válido persiste o registro completo e responde com o id criado (duplicado:false)', async () => {
    const linhaPersistida: LinhaFake = { id: 501, tarefaId: 1298, subtarefaId: null, motivo: 'Entrega revertida via infra.sh', commitSha: 'abc123def456', registrador: 'alexandre@globaltecnologia.net', createdAt: new Date('2026-12-25T03:00:00Z') };
    // Ordem dos SELECTs no serviço: tarefas-existência → dedup(vazio=novo) → readback(linha persistida).
    const { service, contadores, gravadas } = criarServicio([[{ id: 1298 }], [], [linhaPersistida]]);
    const logs = instalarColetorDeLogs(service as unknown as { logger: { log: (...args: unknown[]) => void } });

    const resultado = await service.registrar(
      { tarefa_id: 1298, motivo: 'Entrega revertida via infra.sh', commit_sha: 'abc123def456' },
      'alexandre@globaltecnologia.net',
    );

    // Critério 1 — resposta traz o id criado + campos completos do registro (quem/quando/motivo/sha).
    expect(resultado.id).toBe(501);
    expect(resultado.tarefaId).toBe(1298);
    expect(resultado.subtarefaId).toBeNull();
    expect(resultado.motivo).toBe('Entrega revertida via infra.sh');
    expect(resultado.commitSha).toBe('abc123def456');
    expect(resultado.registrador).toBe('alexandre@globaltecnologia.net');
    expect(typeof resultado.createdAt === 'string' && resultado.createdAt.length > 0).toBe(true); // created_at do banco em ISO-8601.
    expect(resultado.duplicado).toBe(false);

    // Evidência de persistência: exatamente um INSERT com os valores enviados foi executado.
    expect(contadores.inserts).toBe(1);
    expect(gravadas[0]).toMatchObject({ tarefaId: 1298, motivo: 'Entrega revertida via infra.sh', commitSha: 'abc123def456', registrador: 'alexandre@globaltecnologia.net' });

    // Log estruturado do evento "reversão registrada" — sem o texto livre do motivo (possível dado sensível).
    const primeiroLogJson = JSON.parse(String(logs[0])) as Record<string, unknown>;
    expect(primeiroLogJson.evento).toBe('reversao_registrada');
    expect(primeiroLogJson.tarefa_id).toBe(1298);
    expect(primeiroLogJson.reversao_id).toBe(501);
    expect(JSON.stringify(primeiroLogJson)).not.toContain('infra.sh'); // motivo NÃO entra no log.
  });

  it('payload sem motivo retorna erro claro e NÃO grava nada', async () => {
    const { service, contadores, gravadas } = criarServicio();

    let erro: unknown;
    try {
      await service.registrar({ tarefa_id: 5 }, 'ator@test'); // falta motivo obrigatório.
    } catch (e) {
      erro = e;
    }

    expect(erro).toBeInstanceOf(BadRequestException); // HTTP 400 com mensagem explícita da validação compartilhada.
    expect((erro as Error).message.toLowerCase()).toContain('motivo');
    expect(contadores.inserts).toBe(0); // critério "sem gravar nada": nenhum INSERT foi disparado.
    expect(gravadas.length).toBe(0);
  });

  it('tarefa inexistente retorna NotFound e NÃO grava nada', async () => {
    // Primeira resposta da fila é [] ⇒ SELECT em tarefas não encontra linha ⇒ NotFoundException antes de qualquer escrita.
    const { service, contadores, gravadas } = criarServicio([[]]);

    let erro: unknown;
    try {
      await service.registrar({ tarefa_id: 9999, motivo: 'x' }, 'ator@test');
    } catch (e) {
      erro = e;
    }

    expect(erro).toBeInstanceOf(NotFoundException); // HTTP 404 — a existência da tarefa é checada ANTES de qualquer escrita.
    expect((erro as Error).message).toContain('9999'); // mensagem clara identifica o id solicitado.
    expect(contadores.inserts).toBe(0); // sem efeito colateral além do registro que não aconteceu.
    expect(gravadas.length).toBe(0);
  });

  it('reenvio idêntico não duplica linha — responde duplicado:true sem novo INSERT', async () => {
    const existente: LinhaFake = { id: 77, tarefaId: 1298, subtarefaId: null, motivo: 'mesmo motivo exato', commitSha: null, registrador: 'outro@global.com', createdAt: new Date('2026-12-24T10:00:00Z') };
    // Fila: tarefas-existência → dedup ENCONTRA a linha idêntica ⇒ serviço retorna sem insert nem readback.
    const { service, contadores, gravadas } = criarServicio([[{ id: 1298 }], [existente]]);
    const logs = instalarColetorDeLogs(service as unknown as { logger: { log: (...args: unknown[]) => void } });

    const resultado = await service.registrar({ tarefa_id: 1298, motivo: 'mesmo motivo exato' }, 'novo@global.com');

    expect(resultado.duplicado).toBe(true);
    expect(resultado.id).toBe(77); // retorna o registro EXISTENTE, não um novo.
    expect(contadores.inserts).toBe(0); // critério "reenvio idêntico não duplica linha".
    expect(gravadas.length).toBe(0);

    const eventoDedup = JSON.parse(String(logs[0])) as Record<string, unknown>;
    expect(eventoDedup.evento).toBe('reversao_registrada_duplicada'); // log estruturado também no caminho de dedup.
  });

  it('payload diferente cria NOVO registro (dedup só por conteúdo idêntico)', async () => {
    const novaLinha: LinhaFake = { id: 501, tarefaId: 1298, subtarefaId: null, motivo: 'motivo NOVO diferente', commitSha: null, registrador: 'ator@test', createdAt: new Date('2026-12-25T04:00:00Z') };
    // Fila: tarefas-existência → dedup SEM correspondência(vazio) ⇒ insert prossegue até o readback da nova linha.
    const { service, contadores } = criarServicio([[{ id: 1298 }], [], [novaLinha]]);

    const resultado = await service.registrar({ tarefa_id: 1298, motivo: 'motivo NOVO diferente' }, 'ator@test');

    expect(resultado.duplicado).toBe(false);
    expect(contadores.inserts).toBe(1); // payload diferente ⇒ novo registro criado.
    expect(resultado.motivo).toBe('motivo NOVO diferente');
  });

  it('zero efeitos colaterais além do registro: nenhuma chamada execute() no caminho feliz', async () => {
    const linhaPersistida: LinhaFake = { id: 501, tarefaId: 1, subtarefaId: null, motivo: 'm', commitSha: null, registrador: '', createdAt: new Date() };
    const { service, db } = criarServicio([[{ id: 1 }], [], [linhaPersistida]]);

    await service.registrar({ tarefa_id: 1, motivo: 'm' });

    // O serviço só toca em factory.obter + select/insert tipados do drizzle; nada de SQL cru (execute), rede ou motor.
    expect((db as unknown as { execute: ReturnType<typeof vi.fn> }).execute).not.toHaveBeenCalled();
  });

  it('commit_sha não-hexadecimal é rejeitado com erro claro antes de gravar (critério específico da API)', async () => {
    const { service, contadores } = criarServicio();

    let erro: unknown;
    try {
      await service.registrar({ tarefa_id: 3, motivo: 'x', commit_sha: 'zzz-nao-hex' }, undefined);
    } catch (e) {
      erro = e;
    }

    expect(erro).toBeInstanceOf(BadRequestException);
    expect((erro as Error).message.toLowerCase()).toContain('hex');
    expect(contadores.inserts).toBe(0);
  });

  it('sem usuário autenticado o registrador fica null na linha gravada (coluna NULL permitida)', async () => {
    const linhaPersistida: LinhaFake = { id: 501, tarefaId: 2, subtarefaId: null, motivo: 'm', commitSha: null, registrador: null, createdAt: new Date() };
    const { service, gravadas } = criarServicio([[{ id: 2 }], [], [linhaPersistida]]);

    await service.registrar({ tarefa_id: 2, motivo: 'm' }); // ator ausente.

    expect(gravadas[0]?.registrador ?? null).toBeNull(); // coluna `registrador` é NULL-able na migration 0144.
  });
});
