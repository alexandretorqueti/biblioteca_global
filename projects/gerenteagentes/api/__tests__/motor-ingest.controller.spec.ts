// @vitest-environment node
/**
 * task-p2-1267 subtarefa 2 — MotorIngestController (POST /gerenteagentes/motor/tarefas).
 * Padrão gerenteagentes.controller.task-create.spec.ts: instanciação direta do
 * controller com o service mockado. Cobre mapeamento do body, tenant sintético
 * 640, ator `motor-ingest`, idempotência (200 + created:false propagada do
 * service), propagação de 400 e o wiring do MotorTaskIngestGuard (401 sem
 * header / 503 sem env, sem vazar segredo).
 */
import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { MotorIngestController } from '../motor-ingest.controller';
import { MotorTaskIngestGuard } from '../motor-ingest.guard';
import { EnvService } from '../../../../apps/api/src/config/env.service';

/** Segredo FICTÍCIO de fixture — nenhum teste fixa valor real de segredo. */
const SEGRED = "token-…a-0123";

function controllerComService(criarTarefa: ReturnType<typeof vi.fn>) {
  const instance = new MotorIngestController({ criarTarefa } as never);
  const res = { status: vi.fn() };
  return { instance, res };
}

describe('MotorIngestController — POST /gerenteagentes/motor/tarefas', () => {
  it('cria tarefa com tenant sintético 640, ator motor-ingest e created:true (201 default)', async () => {
    const criarTarefa = vi.fn().mockResolvedValue({ id: 10, externalId: 'captura-9' });
    const { instance, res } = controllerComService(criarTarefa);

    const resposta = await instance.criarTarefa(res as never, {
      managedProjectId: 2,
      titulo: 'Corrigir parser',
      descricao: 'detalhe',
      tipo: 'automacao',
      external_id: 'captura-9',
      autoStart: false,
      funcionalidadeId: 9,
    });

    expect(criarTarefa).toHaveBeenCalledWith(
      expect.objectContaining({ id: 640, slug: 'gerenteagentes' }),
      expect.objectContaining({
        managedProjectId: 2,
        titulo: 'Corrigir parser',
        tipo: 'automacao',
        externalId: 'captura-9',
        autoStart: false,
        funcionalidadeId: 9,
        ator: 'motor-ingest',
      }),
    );
    expect(resposta).toMatchObject({ id: 10, created: true });
    expect(res.status).not.toHaveBeenCalled();
  });

  it('repetição de external_id: created:false vindo do service devolve 200 sem re-mapear', async () => {
    const existente = { id: 10, externalId: 'captura-9', created: false };
    const criarTarefa = vi.fn().mockResolvedValue(existente);
    const { instance, res } = controllerComService(criarTarefa);

    const resposta = await instance.criarTarefa(res as never, {
      managedProjectId: 2,
      titulo: 'Corrigir parser',
      external_id: 'captura-9',
    });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(resposta).toBe(existente);
  });

  it('sem titulo: BadRequestException do service propaga (400)', async () => {
    const criarTarefa = vi
      .fn()
      .mockRejectedValue(new BadRequestException('Título da tarefa é obrigatório'));
    const { instance, res } = controllerComService(criarTarefa);

    await expect(
      instance.criarTarefa(res as never, { managedProjectId: 2, external_id: 'x-1' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('managedProjectId inexistente no service: 400 do service propaga sem reescrita', async () => {
    const criarTarefa = vi
      .fn()
      .mockRejectedValue(
        new BadRequestException('managedProjectId=99 não encontrado em projetos_captados'),
      );
    const { instance, res } = controllerComService(criarTarefa);

    await expect(
      instance.criarTarefa(res as never, { managedProjectId: 99, titulo: 'T' }),
    ).rejects.toThrow('não encontrado em projetos_captados');
  });

  it('managedProjectId ausente/não numérico → 400 de forma antes de tocar o service', async () => {
    const criarTarefa = vi.fn();
    const { instance, res } = controllerComService(criarTarefa);

    await expect(instance.criarTarefa(res as never, { titulo: 'T' })).rejects.toMatchObject({
      constructor: BadRequestException,
      response: {
        code: 'VALIDATION_ERROR',
        message: 'managedProjectId inválido: informe o id de projetos_captados',
      },
    });
    await expect(
      instance.criarTarefa(res as never, { managedProjectId: 'abc' as unknown as number, titulo: 'T' }),
    ).rejects.toMatchObject({
      constructor: BadRequestException,
      response: {
        code: 'VALIDATION_ERROR',
        message: 'managedProjectId inválido: informe o id de projetos_captados',
      },
    });
    expect(criarTarefa).not.toHaveBeenCalled();
  });

  it('tipo fora do enum → 400 com a lista de valores aceitos; enum válido passa', async () => {
    const criarTarefa = vi.fn().mockResolvedValue({ id: 1 });
    const { instance, res } = controllerComService(criarTarefa);

    await expect(
      instance.criarTarefa(res as never, {
        managedProjectId: 2,
        titulo: 'T',
        tipo: 'deploy',
      }),
    ).rejects.toMatchObject({
      constructor: BadRequestException,
      response: {
        code: 'VALIDATION_ERROR',
        message: 'tipo inválido: use um de desenvolvimento, automacao, verificacao',
      },
    });
    expect(criarTarefa).not.toHaveBeenCalled();

    await instance.criarTarefa(res as never, {
      managedProjectId: 2,
      titulo: 'T',
      tipo: 'verificacao',
    });
    expect(criarTarefa).toHaveBeenCalledTimes(1);
  });

  it('funcionalidadeId ausente vira null e descricao/null seguem para o service', async () => {
    const criarTarefa = vi.fn().mockResolvedValue({ id: 5 });
    const { instance, res } = controllerComService(criarTarefa);

    await instance.criarTarefa(res as never, { managedProjectId: 2, titulo: 'T' });
    expect(criarTarefa).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ funcionalidadeId: null, externalId: undefined }),
    );
  });
});

describe('MotorIngestController — guard de ingestão (wiring e códigos)', () => {
  function ctxComHeader(authorization?: string): ExecutionContext {
    return {
      switchToHttp: () => ({
        getRequest: () => ({
          headers: authorization === undefined ? {} : { authorization },
        }),
      }),
    } as unknown as ExecutionContext;
  }

  it('o controller usa exclusivamente o MotorTaskIngestGuard (sem JWT/ProjectScope/Roles)', () => {
    const guards = Reflect.getMetadata('__guards__', MotorIngestController) as unknown[];
    expect(guards).toEqual([MotorTaskIngestGuard]);
  });

  it('sem header Authorization → 401 (guard aplicado à rota)', () => {
    const guard = new MotorTaskIngestGuard({
      motorTaskIngestToken: SEGRED,
    } as unknown as EnvService);
    expect(() => guard.canActivate(ctxComHeader())).toThrow(UnauthorizedException);
  });

  it('env ausente → 503 mesmo com header válido; mensagem não contém segredo', () => {
    const guard = new MotorTaskIngestGuard({
      motorTaskIngestToken: null,
    } as unknown as EnvService);
    let erro: unknown;
    try {
      guard.canActivate(ctxComHeader(`Bearer ${SEGRED}`));
    } catch (e) {
      erro = e;
    }
    expect(erro).toBeInstanceOf(ServiceUnavailableException);
    expect(String((erro as Error).message)).not.toContain(SEGRED);
    expect(JSON.stringify((erro as ServiceUnavailableException).getResponse())).not.toContain(SEGRED);
  });
});
