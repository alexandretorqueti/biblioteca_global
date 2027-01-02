// @vitest-environment node
/**
 * task-p2-1267 subtarefa 3 — rotas somente-leitura do MotorIngestController:
 * GET /gerenteagentes/motor/tarefas/:externalId e GET /gerenteagentes/motor/como-criar-tarefa.
 * Padrão motor-ingest.controller.spec.ts (instanciação direta com service
 * mockado). Cobre:
 *  - status devolve o resumo do service e 404 quando o external_id não existe;
 *  - como-criar-tarefa documenta rotas/campos/exemplo/códigos e NÃO vaza
 *    segredo (placeholder apenas);
 *  - as duas rotas são GET (nenhuma mutação exposta) e usam somente o método
 *    de leitura do service (criarTarefa jamais chamado);
 *  - wiring do MotorTaskIngestGuard na classe (vale para todas as rotas).
 */
import { describe, expect, it, vi } from 'vitest';
import { NotFoundException, RequestMethod, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { MotorIngestController } from '../motor-ingest.controller';
import { MotorTaskIngestGuard } from '../motor-ingest.guard';
import { EnvService } from '../../../../apps/api/src/config/env.service';

/** Segredo FICTÍCIO de fixture — nenhum teste fixa valor real de segredo. */
const SEGRED = "token-…a-0123";

function controllerComLecturas(retornoStatus: Record<string, unknown> | null) {
  const obterStatusTarefaIngest = vi.fn().mockResolvedValue(retornoStatus);
  const criarTarefa = vi.fn();
  const service = { obterStatusTarefaIngest, criarTarefa };
  const instance = new MotorIngestController(service as never);
  return { instance, obterStatusTarefaIngest, criarTarefa };
}

describe('MotorIngestController — GET /gerenteagentes/motor/tarefas/:externalId', () => {
  it('devolve o status calculado do service passando o externalId da rota', async () => {
    const resumo = {
      id: 77,
      externalId: 'fix-1',
      titulo: 'Corrigir parser',
      status: 'running',
      terminal_status: null,
      subtarefas_por_status: { running: 1, pending: 2 },
      total_subtarefas: 3,
    };
    const { instance, obterStatusTarefaIngest } = controllerComLecturas(resumo);

    const resposta = await instance.statusTarefa('fix-1');
    expect(obterStatusTarefaIngest).toHaveBeenCalledWith('fix-1');
    expect(resposta).toBe(resumo);
  });

  it('external_id inexistente (service devolve null) → 404 sem mutação', async () => {
    const { instance, criarTarefa } = controllerComLecturas(null);
    await expect(instance.statusTarefa('nao-existe')).rejects.toBeInstanceOf(NotFoundException);
    await expect(instance.statusTarefa('nao-existe')).rejects.toThrow('nao-existe');
    expect(criarTarefa).not.toHaveBeenCalled();
  });
});

describe('MotorIngestController — GET /gerenteagentes/motor/como-criar-tarefa', () => {
  it('contrato documenta rotas completas (prefixo /api), header, campos, exemplo e códigos de erro', () => {
    const { instance } = controllerComLecturas(null);
    const contrato = instance.comoCriarTarefa() as Record<string, unknown>;
    const json = JSON.stringify(contrato);

    const rotas = (contrato.rotas as Array<Record<string, unknown>>).map((r) => String(r.rota));
    expect(rotas).toEqual([
      'POST /api/gerenteagentes/motor/tarefas',
      'GET /api/gerenteagentes/motor/tarefas/:externalId',
      'GET /api/gerenteagentes/motor/como-criar-tarefa',
    ]);
    // Header com placeholder — nunca valor real de segredo nem JWT de usuário.
    expect(json).toContain('Authorization: Bearer <MOTOR_TASK_INGEST_TOKEN>');
    expect(json).toContain('***');
    // Tabela de campos do body (obrigatórios/opcionais/valores aceitos).
    const rotasObj = contrato.rotas as Array<Record<string, any>>;
    const post = rotasObj[0]!;
    const getStatus = rotasObj[1]!;
    const getContrato = rotasObj[2]!;
    const campos: Record<string, string> = post.body_campos;
    expect(Object.keys(campos).sort()).toEqual(
      ['autoStart', 'descricao', 'external_id', 'funcionalidadeId', 'managedProjectId', 'titulo', 'tipo', 'urgente'].sort(),
    );
    expect(campos.titulo).toMatch(/obrigatório/i);
    expect(campos.tipo).toMatch(/desenvolvimento, automacao, verificacao/);
    // Códigos de retorno por erro exigidos pelo briefing.
    const respostas: Record<string, string> = post.respostas;
    for (const codigo of ['201', '200', '400', '401', '503']) {
      expect(respostas[codigo], `contrato deve documentar ${codigo}`).toBeTruthy();
    }
    const respostasStatus: Record<string, string> = getStatus.respostas;
    expect(respostasStatus['404']).toBeTruthy();
    expect(respostasStatus['200']).toBeTruthy();
    expect((getContrato.respostas as Record<string, string>)['200']).toBeTruthy();
    // Exemplo de requisição e de resposta no POST.
    expect(post.exemplo_requisicao).toBeTruthy();
    expect(post.exemplo_resposta_201).toBeTruthy();
    // Sem segredo no payload.
    expect(json).not.toContain(SEGRED);
  });

  // task-p2-1438 (postdeploy): regressão — respostas['400'] do contrato autodescrito
  // deve descrever o corpo ApiError real ({ code, message, details }, HTTP 400)
  // e NUNCA voltar a declarar 'statusCode' no corpo JSON.
  it('respostas["400"] declara o corpo ApiError real sem propriedade statusCode', () => {
    const { instance } = controllerComLecturas(null);
    const contrato = instance.comoCriarTarefa() as Record<string, unknown>;
    const post = (contrato.rotas as Array<Record<string, any>>)[0]!;
    const resposta400: string = post.respostas['400'];
    // Regressão estrita: nenhuma declaração 'statusCode' como campo do corpo
    // (formato antigo '{ statusCode: 400, ... }'). A menção descritiva
    // "sem propriedade statusCode no JSON" é intencional e não conta.
    expect(resposta400).not.toMatch(/\{[^}]*statusCode/);
    expect(resposta400).not.toMatch(/statusCode\s*:/);
    expect(resposta400).toContain("{ code: 'VALIDATION_ERROR', message, details }");
    expect(resposta400).toMatch(/HTTP 400/);
    // Falhas inesperadas/infra permanecem sem marcador e reportáveis.
    expect(resposta400).toMatch(/sem marcador/i);
    expect(resposta400).toMatch(/reportáveis/i);
  });

  it('declara que o token não expõe cancel/delete/deploy (fora de escopo do ingest)', () => {
    const { instance } = controllerComLecturas(null);
    const json = JSON.stringify(instance.comoCriarTarefa());
    expect(json).toMatch(/não cancela, não deleta e não faz deploy/i);
  });
});

describe('MotorIngestController — rotas de leitura não expõem mutação', () => {
  it('as duas novas rotas são GET no caminho correto (metadado do Nest)', () => {
    const proto = MotorIngestController.prototype as unknown as Record<string, unknown>;
    expect(proto).toHaveProperty('statusTarefa');
    expect(proto).toHaveProperty('comoCriarTarefa');
    // Nest grava METHOD_METADATA('method')/PATH_METADATA('path') na função handler.
    const methodDe = (nome: string) =>
      Reflect.getMetadata('method', proto[nome] as object) as RequestMethod;
    expect(methodDe('statusTarefa')).toBe(RequestMethod.GET);
    expect(methodDe('comoCriarTarefa')).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata('path', proto.statusTarefa as object)).toBe('tarefas/:externalId');
    expect(Reflect.getMetadata('path', proto.comoCriarTarefa as object)).toBe('como-criar-tarefa');
    // Controller montado sob o prefixo gerenteagentes/motor com prefixo global /api.
    expect(Reflect.getMetadata('path', MotorIngestController)).toBe('gerenteagentes/motor');
  });

  it('handlers de leitura tocam exclusivamente o método de consulta do service', async () => {
    const { instance, obterStatusTarefaIngest, criarTarefa } = controllerComLecturas({ id: 1 });
    await instance.statusTarefa('x-1');
    instance.comoCriarTarefa();
    expect(obterStatusTarefaIngest).toHaveBeenCalledTimes(1);
    expect(criarTarefa).not.toHaveBeenCalled();
  });

  it('classe usa somente o MotorTaskIngestGuard (vale para as rotas novas) — sem JWT/ProjectScope/Roles', () => {
    const guards = Reflect.getMetadata('__guards__', MotorIngestController) as unknown[];
    expect(guards).toEqual([MotorTaskIngestGuard]);
  });

  it('guard sem header Authorization rejeita 401 também para as rotas de leitura', () => {
    const guard = new MotorTaskIngestGuard({
      motorTaskIngestToken: SEGRED,
    } as unknown as EnvService);
    const ctx = {
      switchToHttp: () => ({ getRequest: () => ({ headers: {} }) }),
    } as unknown as ExecutionContext;
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });
});
