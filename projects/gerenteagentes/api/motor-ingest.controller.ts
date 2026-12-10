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
  Inject,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { ProjetoResumo } from '@biblioteca-global/shared';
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
      funcionalidadeId?: number | null;
    },
  ) {
    const managedProjectId = Number(body?.managedProjectId);
    if (!Number.isSafeInteger(managedProjectId) || managedProjectId <= 0) {
      throw new BadRequestException(
        'managedProjectId inválido: informe o id de projetos_captados',
      );
    }
    if (body?.tipo != null && !(TIPOS_TAREFA as readonly string[]).includes(body.tipo)) {
      throw new BadRequestException(
        `tipo inválido: use um de ${TIPOS_TAREFA.join(', ')}`,
      );
    }

    const resultado = await this.service.criarTarefa(PROJETO_TENANT, {
      managedProjectId,
      titulo: body?.titulo,
      descricao: body?.descricao,
      tipo: body?.tipo as (typeof TIPOS_TAREFA)[number] | undefined,
      externalId: body?.external_id,
      autoStart: body?.autoStart,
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
}
