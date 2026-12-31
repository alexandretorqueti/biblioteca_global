// @vitest-environment node
/**
 * Regressão — `reviewCount` por subtarefa (correção pós-deploy task-p2-1379,
 * subtarefa 2588): o botão "resultado da verificação" do Mapa de agentes é
 * condicionado a `VERIFICACAO_VISIVEL_STATUS && reviewCount > 0`, e o campo
 * NÃO existia no payload (a rota de verificação existia, mas a UI nunca
 * sabia se havia reviews). Critérios cobertos aqui:
 *
 *  - `motorDetailTarefa` (subtasks[]) e `listarSubtarefas` expõem
 *    `reviewCount` numérico por subtarefa;
 *  - subtarefa com N linhas em `motor_subtask_reviews` ⇒ reviewCount = N;
 *    sem linhas ⇒ 0 (nunca null/undefined);
 *  - agregação em consulta ÚNICA com GROUP BY (sem N+1): exatamente 1 select
 *    na tabela `motor_subtask_reviews` por requisição, com `groupBy` chamado;
 *  - consistência do nome da chave nos dois payloads (`reviewCount`).
 *
 * Mock de db no padrão `gerenteagentes.service.origem-projeto.spec.ts`
 * (discriminação da tabela pelo argumento de `from()` via
 * Symbol.for('drizzle:Name')), com fake HTTP no padrão do spec de motor-detail.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { IncomingMessage } from 'node:http';

vi.mock('node:https', () => ({ request: vi.fn() }));
vi.mock('node:http', () => ({ request: vi.fn() }));

import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { GerenteAgentesService } from '../gerenteagentes.service';

/** Motor sempre responde 200 com task mínima (o foco do spec é o bloco de subtarefas). */
function requestMock(): ReturnType<typeof vi.fn> {
  return vi.fn((_options: Record<string, unknown>, callback: (res: IncomingMessage) => void) => {
    const response = {
      setEncoding: vi.fn(),
      statusCode: 200,
      on: vi.fn((event: string, handler: (chunk?: string) => void) => {
        if (event === 'data') setImmediate(() => handler(JSON.stringify({ id: 'task-1', status: 'running' })));
        if (event === 'end') setImmediate(() => handler());
      }),
    } as unknown as IncomingMessage;
    setImmediate(() => callback(response));
    return { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
  });
}

const TASK = { id: 1, externalId: 'task-1', titulo: 'Tarefa', projetoId: 640 };
const SUBTAREFAS = [
  { id: 10, seq: 1, titulo: 'Com reviews', status: 'verifying', deliverCount: 1 },
  { id: 11, seq: 2, titulo: 'Sem reviews', status: 'running', deliverCount: 1 },
];

/**
 * Db fake roteado pela tabela do `from()`. Registra chamadas para provar a
 * agregação única (1 select em motor_subtask_reviews + groupBy chamado) e
 * devolve as linhas de review configuradas para o inArray dos ids da tarefa.
 */
function novoDb(reviewRows: Array<{ subtarefaId: number; reviewCount: number | string }>) {
  const chamadas: string[] = [];
  let groupByCalls = 0;

  type ChainFake = {
    then: (onfulfilled: (v: unknown) => void) => void;
    where: (arg?: unknown) => ChainFake;
    from: (arg?: unknown) => ChainFake;
    orderBy: (arg?: unknown) => Promise<unknown[]>;
    limit: () => Promise<unknown[]>;
    groupBy: (arg?: unknown) => Promise<unknown[]>;
  };

  const chainPara = (nomeTabela: string): ChainFake => {
    const linhas =
      nomeTabela === 'tarefas' ? [TASK]
      : nomeTabela === 'subtarefas' ? SUBTAREFAS
      : nomeTabela === 'motor_subtask_reviews' ? reviewRows
      : [];
    const alvo = {
      then: (onfulfilled: (v: unknown) => void) => void Promise.resolve(linhas).then(onfulfilled),
      where: vi.fn(() => alvo),
      from: vi.fn(),
      orderBy: vi.fn(() => Promise.resolve(linhas)),
      limit: vi.fn(() => Promise.resolve(linhas)),
      groupBy: vi.fn(() => {
        groupByCalls += 1;
        return Promise.resolve(linhas);
      }),
    };
    return alvo as unknown as ChainFake;
  };

  const db = {
    select: vi.fn(() => ({
      from: vi.fn((tabela: { name?: string } | null) => {
        const nome = String(
          (tabela as Record<symbol, unknown> | null)?.[Symbol.for('drizzle:Name')]
          ?? (tabela as { name?: string } | null)?.name
          ?? '',
        );
        chamadas.push(nome);
        return chainPara(nome);
      }),
    })),
    execute: vi.fn(async () => [[], []] as [unknown[], unknown[]]),
  };
  return { db, chamadas, groupByCount: () => groupByCalls };
}

function serviceCom(db: unknown): GerenteAgentesService {
  const config = { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined) } as unknown as ConfigService;
  return new GerenteAgentesService(
    { obter: () => Promise.resolve(db) } as never,
    {} as never,
    {} as never,
    config,
  );
}

beforeEach(() => {
  vi.mocked(httpRequest).mockReset();
  vi.mocked(httpsRequest).mockReset();
  vi.mocked(httpRequest).mockImplementation(requestMock() as never);
  vi.mocked(httpsRequest).mockImplementation(requestMock() as never);
});

describe('motorDetailTarefa — reviewCount por subtarefa (motor_subtask_reviews)', () => {
  it('expõe reviewCount = N para subtarefa com N reviews e 0 para subtarefa sem reviews', async () => {
    // 2 linhas para a subtarefa 10; nenhuma para a 11. COUNT devolvido como
    // string (driver MySQL pode devolver bigint em string) — deve vir number.
    const { db, chamadas, groupByCount } = novoDb([{ subtarefaId: 10, reviewCount: '2' }]);
    const detail = (await serviceCom(db).motorDetailTarefa({ id: 640 } as never, 1)) as {
      subtasks: Array<Record<string, unknown>>;
    };

    const sub0 = detail.subtasks[0]!;
    const sub1 = detail.subtasks[1]!;
    expect(sub0).toMatchObject({ id: 10, reviewCount: 2 });
    expect(sub1).toMatchObject({ id: 11, reviewCount: 0 });
    expect(typeof sub0.reviewCount).toBe('number');
    expect(sub1.reviewCount).not.toBeNull();
    // Agregação única com GROUP BY (sem N+1): exatamente 1 select na tabela.
    expect(chamadas.filter((t) => t === 'motor_subtask_reviews')).toHaveLength(1);
    expect(groupByCount()).toBe(1);
  });

  it('mantém reviewCount = 0 para todas as subtarefas quando a agregação não devolve linhas', async () => {
    const { db } = novoDb([]);
    const detail = (await serviceCom(db).motorDetailTarefa({ id: 640 } as never, 1)) as {
      subtasks: Array<Record<string, unknown>>;
    };

    expect(detail.subtasks.map((s) => s.reviewCount)).toEqual([0, 0]);
  });

  it('não altera as demais chaves do item de subtarefa (deliverCount intacto)', async () => {
    const { db } = novoDb([{ subtarefaId: 10, reviewCount: 3 }]);
    const detail = (await serviceCom(db).motorDetailTarefa({ id: 640 } as never, 1)) as {
      subtasks: Array<Record<string, unknown>>;
    };

    expect(detail.subtasks[0]).toMatchObject({ deliverCount: 1, reviewCount: 3 });
  });
});

describe('listarSubtarefas — reviewCount no listing', () => {
  it('anexa reviewCount numérico por subtarefa (N com reviews, 0 sem)', async () => {
    const { db, chamadas, groupByCount } = novoDb([{ subtarefaId: 11, reviewCount: 1 }]);
    const itens = (await serviceCom(db).listarSubtarefas({ id: 640 } as never, 1)) as Array<
      Record<string, unknown>
    >;

    expect(itens[0]).toMatchObject({ id: 10, reviewCount: 0 });
    expect(itens[1]).toMatchObject({ id: 11, reviewCount: 1 });
    expect(chamadas.filter((t) => t === 'motor_subtask_reviews')).toHaveLength(1);
    expect(groupByCount()).toBe(1);
  });

  it('preserva as colunas da subtarefa além do novo campo', async () => {
    const { db } = novoDb([]);
    const itens = (await serviceCom(db).listarSubtarefas({ id: 640 } as never, 1)) as Array<
      Record<string, unknown>
    >;

    expect(itens[0]).toMatchObject({ seq: 1, titulo: 'Com reviews', status: 'verifying', reviewCount: 0 });
  });
});

describe('consistência do nome da chave entre os dois payloads', () => {
  it('motor-detail e listarSubtarefas expõem exatamente a mesma chave `reviewCount`', async () => {
    const reviews = [{ subtarefaId: 10, reviewCount: 2 }];
    const detail = (await serviceCom(novoDb(reviews).db).motorDetailTarefa({ id: 640 } as never, 1)) as {
      subtasks: Array<Record<string, unknown>>;
    };
    const itens = (await serviceCom(novoDb(reviews).db).listarSubtarefas({ id: 640 } as never, 1)) as Array<
      Record<string, unknown>
    >;

    const subDetalhe = detail.subtasks[0]!;
    const subLista = itens[0]!;
    expect(Object.keys(subDetalhe)).toContain('reviewCount');
    expect(Object.keys(subLista)).toContain('reviewCount');
    // Mesma contagem para a mesma subtarefa nos dois caminhos.
    expect(subLista.reviewCount).toBe(subDetalhe.reviewCount);
    expect(itens[1]!.reviewCount).toBe(detail.subtasks[1]!.reviewCount);
  });
});
