/**
 * MotorIngestController — criação de tarefas via token de serviço (task-p2-1267).
 *
 * Controller FINO montado fora do JwtAuthGuard/ProjectScopeGuard/RolesGuard
 * (esses guards são de classe no GerenteAgentesController e permanecem
 * intactos). A única proteção é o MotorTaskIngestGuard:
 * `Authorization: Bearer <MOTOR_TASK_INGEST_TOKEN>` — sem env configurada a
 * rota responde 503; token inválido/ausente responde 401. O token nunca é
 * logado nem ecoado em respostas.
 *
 * Resolução de tenant: o banco operacional do GerenteAgentes é o projeto
 * 640 (precedentes: `dbDoMotor` no service e HelpDesk com
 * `databaseProjectId: GERENTE_AGENTES_PROJECT_ID`). Passamos um
 * ProjetoResumo sintético com esse id — mesmo tenant que o token da UI usa —
 * para que a tarefa caia no MESMO banco/pipeline/fluxo das criadas pela UI
 * (mesmo service.criarTarefa, mesmos eventos de outbox e realtime).
 *
 * Idempotência: `external_id` repetido devolve a tarefa existente com
 * HTTP 200 + `created: false` (resolvida no service, antes do INSERT);
 * criação nova responde 201 (default do Nest para POST) + `created: true`.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { CODIGO_ERRO_VALIDACAO, type ProjetoResumo } from '@biblioteca-global/shared';
import { GerenteAgentesService } from './gerenteagentes.service';
import { MotorTaskIngestGuard } from './motor-ingest.guard';
import { REALTIME_TENANT_PROJECT_ID } from './realtime-mutation-boundary.service';

/** Enum aceito pelo service/schema para tarefas.tipo. */
const TIPOS_TAREFA = ['desenvolvimento', 'automacao', 'verificacao'] as const;

/** Tenant sintético do GerenteAgentes (projeto 640 — mesmo da UI). */
const PROJETO_TENANT: ProjetoResumo = {
  id: REALTIME_TENANT_PROJECT_ID,
  nome: 'Gerente de Agentes',
  slug: 'gerenteagentes',
  perfil: 'admin',
};

/** Resposta mínima estrutural para ajustar status sem acoplar ao express. */
type StatusSetter = { status(code: number): unknown };

/**
 * Contrato estático servido em GET /api/gerenteagentes/motor/como-criar-tarefa
 * (task-p2-1267 subtarefa 3). Documenta o fluxo aprovado para IAs criarem
 * tarefas por token de serviço — nunca há segredo no payload: o header usa
 * placeholder explícito. Os textos descrevem o comportamento implementado no
 * próprio controller/guard/service (rotas, validações e códigos reais).
 */
const CONTRATO_INGEST = {
  visao_geral:
    'Criação e consulta de tarefas do motor via token de serviço, sem JWT de usuário. ' +
    'Autenticação: header Authorization: Bearer <MOTOR_TASK_INGEST_TOKEN> (token fornecido ' +
    'pela administração da plataforma — nunca distribua JWT_SECRET). Todas as rotas abaixo ' +
    'usam o mesmo token e o prefixo global /api.',
  autenticacao: {
    header: 'Authorization: Bearer <MOTOR_TASK_INGEST_TOKEN>',
    erros: { '401': 'token ausente ou inválido', '503': 'token de serviço não configurado no servidor' },
  },
  rotas: [
    {
      rota: 'POST /api/gerenteagentes/motor/tarefas',
      descricao: 'Cria tarefa no projeto gerenciado (visível no pipeline como as criadas pela UI). Idempotente por external_id.',
      body_campos: {
        managedProjectId: 'number, obrigatório — id do projeto em projetos_captados (ativo e com agente vinculado)',
        titulo: 'string, obrigatório — título da tarefa',
        descricao: 'string, opcional — detalhamento da tarefa',
        tipo: `string, opcional — um de: ${TIPOS_TAREFA.join(', ')} (default: desenvolvimento)`,
        external_id: 'string, opcional (máx. 64) — chave de idempotência; repetição devolve a tarefa existente com created:false',
        autoStart: 'boolean, opcional — default false (tarefa nasce pausada; iniciar é ação humana pela UI)',
        urgente: 'boolean, opcional — default false. true = modo urgente: pula análise/subtarefas, executa direto na branch base segurando a trava única de deploy (bloqueia merges enquanto roda), com piso mínimo build+tsc antes de commit e deploy de urgência. Apenas uma urgente não terminal por projeto (segunda → 409); exige tipo="desenvolvimento" omitido ou explícito (outro tipo → 400, pois o deploy de urgência só aceita desenvolvimento).',
        funcionalidadeId: 'number, opcional — vincula a tarefa a uma funcionalidade (bloco de deploy) do mesmo projeto',
      },
      respostas: {
        '201': 'tarefa criada ({ created: true, ...tarefa })',
        '200': 'external_id já existia — tarefa devolvida sem duplicar ({ created: false, ...tarefa })',
        '400':
          'validação (título ausente, managedProjectId inválido/inativo, tipo fora do enum, external_id > 64); ' +
          'corpo { code: \'VALIDATION_ERROR\', message, details } (HTTP 400; sem propriedade statusCode no JSON) — não gera tarefa de detecção automática de erro ' +
          '(falhas inesperadas/infra permanecem sem marcador e reportáveis)',
        '409': 'já existe uma tarefa urgente não terminal no projeto (trava de urgência única)',
        '401': 'token ausente/inválido',
        '503': 'MOTOR_TASK_INGEST_TOKEN não configurado no servidor',
      },
      exemplo_requisicao: {
        method: 'POST',
        url: '/api/gerenteagentes/motor/tarefas',
        headers: { Authorization: '***' },
        body: {
          managedProjectId: 2,
          titulo: 'Corrigir parser de identidade',
          descricao: 'Detectar missao de identidade no payload e registrar bloqueio estruturado.',
          tipo: 'desenvolvimento',
          external_id: 'fix-parser-identity-1',
          autoStart: false,
        },
      },
      exemplo_resposta_201: {
        id: 1234,
        externalId: 'task-p2-1234',
        titulo: 'Corrigir parser de identidade',
        tipo: 'desenvolvimento',
        created: true,
      },
    },
    {
      rota: 'GET /api/gerenteagentes/motor/tarefas/:externalId',
      descricao:
        'Somente leitura: status calculado da tarefa (terminal_status de task_runtime_facts + ' +
        'contagem de subtarefas por status). O campo status é uma projeção simplificada ' +
        '(terminal > paused > failed/blocked/running > completed/ready > planned).',
      respostas: {
        '200': '{ externalId, id, titulo, status, terminal_status, subtarefas_por_status, total_subtarefas, ... }',
        '401': 'token ausente/inválido',
        '404': 'external_id inexistente',
        '503': 'token de serviço não configurado',
      },
      exemplo_requisicao: {
        method: 'GET',
        url: '/api/gerenteagentes/motor/tarefas/fix-parser-identity-1',
        headers: { Authorization: '***' },
      },
      exemplo_resposta_200: {
        id: 1234,
        externalId: 'fix-parser-identity-1',
        titulo: 'Corrigir parser de identidade',
        tipo: 'desenvolvimento',
        status: 'running',
        terminal_status: null,
        terminal_at: null,
        integracao_confirmada: false,
        subtarefas_por_status: { verified: 2, running: 1, pending: 2 },
        total_subtarefas: 5,
      },
    },
    {
      rota: 'GET /api/gerenteagentes/motor/como-criar-tarefa',
      descricao: 'Somente leitura: este contrato. Use-a como descoberta de capacidades do ingest.',
      respostas: { '200': 'este JSON', '401': 'token ausente/inválido', '503': 'token de serviço não configurado' },
    },
  ],
  limitacoes: [
    'O token cria e consulta tarefas; não cancela, não deleta e não faz deploy (essas ações continuam exclusivas da UI autenticada).',
    'Novas tarefas nascem pausadas (autoStart:false é o default) — o início da execução é decisão humana na interface.',
  ],
} as const;

@Controller('gerenteagentes/motor')
@UseGuards(MotorTaskIngestGuard)
export class MotorIngestController {
  constructor(
    @Inject(GerenteAgentesService) private readonly service: GerenteAgentesService,
  ) {}

  /**
   * POST /gerenteagentes/motor/tarefas
   * Body: { managedProjectId, titulo, descricao?, tipo?, external_id?,
   *         autoStart?, funcionalidadeId? }
   *
   * Validações de negócio (existência/atividade/agente do projeto capturado,
   * título obrigatório, funcionalidade, external_id) são do service — o
   * controller só checa forma (mensagem clara antes de abrir transação) e
   * marca o ator de auditoria como `motor-ingest`.
   */
  @Post('tarefas')
  async criarTarefa(
    @Res({ passthrough: true }) res: StatusSetter,
    @Body() body: {
      managedProjectId?: number;
      titulo?: string;
      descricao?: string | null;
      tipo?: string;
      external_id?: string;
      autoStart?: boolean;
      urgente?: boolean;
      funcionalidadeId?: number | null;
    },
  ) {
    const managedProjectId = Number(body?.managedProjectId);
    if (!Number.isSafeInteger(managedProjectId) || managedProjectId <= 0) {
      throw new BadRequestException({
        code: CODIGO_ERRO_VALIDACAO,
        message: 'managedProjectId inválido: informe o id de projetos_captados',
      });
    }
    if (body?.tipo != null && !(TIPOS_TAREFA as readonly string[]).includes(body.tipo)) {
      throw new BadRequestException({
        code: CODIGO_ERRO_VALIDACAO,
        message: `tipo inválido: use um de ${TIPOS_TAREFA.join(', ')}`,
      });
    }

    const resultado = await this.service.criarTarefa(PROJETO_TENANT, {
      managedProjectId,
      titulo: body?.titulo,
      descricao: body?.descricao,
      tipo: body?.tipo as (typeof TIPOS_TAREFA)[number] | undefined,
      externalId: body?.external_id,
      autoStart: body?.autoStart,
      urgente: body?.urgente,
      funcionalidadeId: body?.funcionalidadeId ?? null,
      ator: 'motor-ingest',
    });

    const resposta = resultado as { created?: boolean } & Record<string, unknown>;
    if (resposta.created === false) {
      // Reuso idempotente do external_id → 200 (não é criação).
      res.status(200);
      return resposta;
    }
    return { ...resposta, created: true };
  }

  /**
   * GET /gerenteagentes/motor/tarefas/:externalId — status calculado,
   * somente leitura (task-p2-1267 subtarefa 3). Nenhum efeito colateral:
   * resolve tarefa + fato terminal + contagem de subtarefas no banco
   * operacional (mesmo tenant do POST). Inexistente → 404.
   */
  @Get('tarefas/:externalId')
  async statusTarefa(@Param('externalId') externalId: string) {
    const resumo = await this.service.obterStatusTarefaIngest(externalId);
    if (!resumo) {
      throw new NotFoundException(`Tarefa com external_id "${externalId}" não encontrada`);
    }
    return resumo;
  }

  /**
   * GET /gerenteagentes/motor/como-criar-tarefa — contrato estático do ingest
   * (mesmo guard; sem segredo no payload — apenas placeholders).
   */
  @Get('como-criar-tarefa')
  comoCriarTarefa() {
    return CONTRATO_INGEST;
  }
}
