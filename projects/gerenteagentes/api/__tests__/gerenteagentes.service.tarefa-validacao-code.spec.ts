// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import {
  CODIGO_ERRO_VALIDACAO,
  erroReportavel,
  type ProjetoResumo,
} from '@biblioteca-global/shared';
import { GerenteAgentesService } from '../gerenteagentes.service';
import { MotorIngestController } from '../motor-ingest.controller';

const PROJETO: ProjetoResumo = {
  id: 640,
  slug: 'gerenteagentes',
  nome: 'Gerente de Agentes',
  dbName: 'projeto_640',
  status: 'ativo',
} as ProjetoResumo;

function makeDb(selectResults: unknown[][]) {
  let callIndex = 0;
  const select = vi.fn(() => {
    const rows = selectResults[callIndex++] ?? [];
    const chain = {
      from: vi.fn(() => chain),
      where: vi.fn(() => chain),
      limit: vi.fn(async () => rows),
      then: (resolve: (value: unknown) => void, reject?: (reason?: unknown) => void) =>
        Promise.resolve(rows).then(resolve, reject),
    };
    return chain;
  });
  return { select };
}

function makeService(db: ReturnType<typeof makeDb>) {
  const factory = { obter: vi.fn().mockResolvedValue(db) };
  const configService = { get: vi.fn((_k: string, d?: unknown) => d) };
  const service = new GerenteAgentesService(
    factory as never,
    {} as never,
    {} as never,
    configService as never,
  );
  return { service, factory };
}

async function expectValidationError(promise: Promise<unknown>, expectedMessage: string) {
  await expect(promise).rejects.toBeInstanceOf(BadRequestException);
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(BadRequestException);
    const response = (err as BadRequestException).getResponse() as {
      code?: string;
      message?: string;
    };
    expect(response.code).toBe(CODIGO_ERRO_VALIDACAO);
    expect(response.message).toBe(expectedMessage);
  }
}

describe('GerenteAgentesService.criarTarefa — code VALIDATION_ERROR em todas as guardas', () => {
  it('managedProjectId inválido', async () => {
    const { service } = makeService(makeDb([]));
    await expectValidationError(
      service.criarTarefa(PROJETO, { managedProjectId: 0, titulo: 'T' }),
      'managedProjectId inválido: informe o id de projetos_captados',
    );
  });

  it('título obrigatório', async () => {
    const { service } = makeService(makeDb([]));
    await expectValidationError(
      service.criarTarefa(PROJETO, { managedProjectId: 1, titulo: '   ' }),
      'Título da tarefa é obrigatório',
    );
  });

  it('tarefa urgente exige tipo desenvolvimento', async () => {
    const { service } = makeService(makeDb([]));
    await expectValidationError(
      service.criarTarefa(PROJETO, {
        managedProjectId: 1,
        titulo: 'Urgente',
        urgente: true,
        tipo: 'verificacao',
      }),
      'Tarefa urgente exige tipo "desenvolvimento" — o deploy de urgência só é elegível para tarefas de desenvolvimento.',
    );
  });

  it('external_id informado está vazio', async () => {
    const { service } = makeService(makeDb([]));
    await expectValidationError(
      service.criarTarefa(PROJETO, { managedProjectId: 1, titulo: 'T', externalId: '   ' }),
      'external_id informado está vazio',
    );
  });

  it('external_id acima de 64 caracteres', async () => {
    const { service } = makeService(makeDb([]));
    await expectValidationError(
      service.criarTarefa(PROJETO, {
        managedProjectId: 1,
        titulo: 'T',
        externalId: 'a'.repeat(65),
      }),
      'external_id deve ter no máximo 64 caracteres',
    );
  });

  it('managedProjectId não encontrado em projetos_captados', async () => {
    const { service } = makeService(makeDb([[]]));
    await expectValidationError(
      service.criarTarefa(PROJETO, { managedProjectId: 99, titulo: 'T' }),
      'managedProjectId=99 não encontrado em projetos_captados',
    );
  });

  it('projeto gerenciado inativo', async () => {
    const { service } = makeService(
      makeDb([[{ id: 1, slug: 'meu-proj', ativo: false, agenteId: 'dev' }]]),
    );
    await expectValidationError(
      service.criarTarefa(PROJETO, { managedProjectId: 1, titulo: 'T' }),
      'Projeto gerenciado "meu-proj" está inativo',
    );
  });

  it('projeto gerenciado sem agente vinculado', async () => {
    const { service } = makeService(
      makeDb([[{ id: 1, slug: 'meu-proj', ativo: true, agenteId: null }]]),
    );
    await expectValidationError(
      service.criarTarefa(PROJETO, { managedProjectId: 1, titulo: 'T' }),
      'Projeto gerenciado "meu-proj" não tem agente vinculado',
    );
  });

  it('status inicial inválido', async () => {
    const { service } = makeService(
      makeDb([[{ id: 1, slug: 'meu-proj', ativo: true, agenteId: 'dev' }]]),
    );
    await expectValidationError(
      service.criarTarefa(PROJETO, { managedProjectId: 1, titulo: 'T', status: 'running' }),
      'Status inicial deve ser planned ou draft',
    );
  });

  it('funcionalidadeId inválido', async () => {
    const { service } = makeService(
      makeDb([[{ id: 1, slug: 'meu-proj', ativo: true, agenteId: 'dev' }]]),
    );
    await expectValidationError(
      service.criarTarefa(PROJETO, { managedProjectId: 1, titulo: 'T', funcionalidadeId: -1 }),
      'funcionalidadeId inválido',
    );
  });

  it('funcionalidade pertence a outro projeto', async () => {
    const { service } = makeService(
      makeDb([
        [{ id: 1, slug: 'meu-proj', ativo: true, agenteId: 'dev' }],
        [{ id: 10, projectSlug: 'outro-proj' }],
      ]),
    );
    await expectValidationError(
      service.criarTarefa(PROJETO, { managedProjectId: 1, titulo: 'T', funcionalidadeId: 10 }),
      'Funcionalidade pertence ao projeto "outro-proj", não a "meu-proj"',
    );
  });

  it('dependência inexistente ou de outro projeto', async () => {
    const { service } = makeService(
      makeDb([
        [{ id: 1, slug: 'meu-proj', ativo: true, agenteId: 'dev' }],
        [{ id: 50, projetoId: 999 }],
      ]),
    );
    await expectValidationError(
      service.criarTarefa(PROJETO, { managedProjectId: 1, titulo: 'T', dependsOnTaskId: 50 }),
      'Todas as tarefas de dependência devem existir no mesmo projeto gerenciado',
    );
  });

  it('dependsOnTaskIds com valor inválido (zero, negativo ou não-inteiro)', async () => {
    const invalidos = [[0], [-1], [1.5]];
    for (const dependsOnTaskIds of invalidos) {
      // Projeto gerenciado válido para garantir que a falha vem da validação
      // de formato das dependências e não do contexto do projeto.
      const { service } = makeService(
        makeDb([[{ id: 1, slug: 'meu-proj', ativo: true, agenteId: 'dev' }]]),
      );
      await expectValidationError(
        service.criarTarefa(PROJETO, { managedProjectId: 1, titulo: 'T', dependsOnTaskIds }),
        'dependsOnTaskIds deve conter IDs positivos, inteiros e sem repetição',
      );
    }
  });

  it('dependsOnTaskIds com repetição', async () => {
    const { service } = makeService(
      makeDb([
        [{ id: 1, slug: 'meu-proj', ativo: true, agenteId: 'dev' }],
        // Dependência existente no mock — prova que a falha é o formato duplicado,
        // não a ausência da tarefa dependente.
        [{ id: 7, projetoId: 1 }, { id: 7, projetoId: 1 }],
      ]),
    );
    await expectValidationError(
      service.criarTarefa(PROJETO, { managedProjectId: 1, titulo: 'T', dependsOnTaskIds: [7, 7] }),
      'dependsOnTaskIds deve conter IDs positivos, inteiros e sem repetição',
    );
  });
});

describe('MotorIngestController.criarTarefa — code VALIDATION_ERROR', () => {
  it('managedProjectId inválido', async () => {
    const controller = new MotorIngestController({ criarTarefa: vi.fn() } as never);
    await expectValidationError(
      controller.criarTarefa({} as never, { managedProjectId: 'abc' as unknown as number, titulo: 'T' }),
      'managedProjectId inválido: informe o id de projetos_captados',
    );
  });

  it('tipo inválido', async () => {
    const controller = new MotorIngestController({ criarTarefa: vi.fn() } as never);
    await expectValidationError(
      controller.criarTarefa({} as never, { managedProjectId: 1, titulo: 'T', tipo: 'deploy' }),
      'tipo inválido: use um de desenvolvimento, automacao, verificacao',
    );
  });
});

describe('erroReportavel — integração com marcador VALIDATION_ERROR', () => {
  it('400 com code VALIDATION_ERROR → reportavel=false', () => {
    const result = erroReportavel({ status: 400, code: CODIGO_ERRO_VALIDACAO });
    expect(result.reportavel).toBe(false);
  });

  it('400 sem code → reportavel=true', () => {
    const result = erroReportavel({ status: 400 });
    expect(result.reportavel).toBe(true);
  });
});
