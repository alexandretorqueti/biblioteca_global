import { Delete, HttpCode, Patch, Put } from '@nestjs/common';
import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  ParseIntPipe,
  UseGuards,
  Inject,
  Headers,
  Logger,
  BadRequestException,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../../apps/api/src/common/guards/jwt-auth.guard';
import { ProjectScopeGuard } from '../../../apps/api/src/common/guards/project-scope.guard';
import { RolesGuard } from '../../../apps/api/src/common/guards/roles.guard';
import { Roles } from '../../../apps/api/src/common/decorators/roles.decorator';
import { CurrentProject } from '../../../apps/api/src/common/decorators/current.decorator';
import { CurrentUser } from '../../../apps/api/src/common/decorators/current.decorator';
import type { ProjetoResumo, UsuarioAutenticado, ModelSelectionTipo } from '@biblioteca-global/shared';
import { ModelSelectionTipoSchema } from '@biblioteca-global/shared';
import { GerenteAgentesService } from './gerenteagentes.service';
import { TaskStatusPollerService } from './task-status-poller.service';
import { GitInspectorService } from './git-inspector.service';
import { OperationalFeedService } from './operational-feed';

@Controller('gerenteagentes')
@UseGuards(JwtAuthGuard, ProjectScopeGuard, RolesGuard)
export class GerenteAgentesController {
  constructor(
    @Inject(GerenteAgentesService) private readonly service: GerenteAgentesService,
    private readonly poller: TaskStatusPollerService,
    private readonly gitInspector: GitInspectorService,
    private readonly operationalFeed: OperationalFeedService,
  ) {}

  /** Recorte somente leitura do quadro inferior do mapa de agentes. */
  @Get('operational-feed')
  @Roles('admin', 'gerente', 'operador')
  operationalFeedSnapshot(
    @CurrentProject() projeto: ProjetoResumo,
    @Query('limit') limit?: string,
    @Query('lastSequence') lastSequence?: string,
  ) {
    return this.operationalFeed.snapshot(projeto.id, {
      limit: limit ? Number(limit) : undefined,
      lastSequence: lastSequence ? Number(lastSequence) : undefined,
    });
  }

// ============================================================================
  // FUNCIONALIDADES — CRUD (GF2, §9 do doc FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md)
  //
  // Rotas de funcionalidades: create/list/get/update + vínculo de tarefa +
  // toggle de deploy_autorizado. GF10 (subtarefa 4): ao autorizar com
  // MOTOR_FEATURES_ENABLED ligada, o serviço valida as pré-condições do bloco e
  // recusa com 400 listando os motivos canônicos; revogar nunca valida.
  // D10 (exclusividade do Alexandre) ainda não é aplicada aqui — GF3/UI.
  // ============================================================================

  /** Cria funcionalidade. Slug duplicado no mesmo projeto → 409. */
  @Post('funcionalidades')
  @Roles('admin', 'gerente')
  criarFuncionalidade(
    @CurrentProject() projeto: ProjetoResumo,
    @Body() body: {
      projectSlug?: string;
      slug?: string;
      nome?: string;
      descricao?: string | null;
      baseBranch?: string;
    },
  ) {
    return this.service.criarFuncionalidade(projeto, {
      projectSlug: body?.projectSlug ?? '',
      slug: body?.slug ?? '',
      nome: body?.nome ?? '',
      descricao: body?.descricao ?? null,
      baseBranch: body?.baseBranch,
    });
  }

  /** Lista funcionalidades (todas, ou de um projeto gerenciado). */
  @Get('funcionalidades')
  @Roles('admin', 'gerente')
  listarFuncionalidades(
    @CurrentProject() projeto: ProjetoResumo,
    @Query('managedProjectId') managedProjectId?: string,
  ) {
    return this.service.listarFuncionalidades(projeto, {
      managedProjectId: managedProjectId ? Number(managedProjectId) : undefined,
    });
  }

  /** Vincula tarefa existente a uma funcionalidade (set funcionalidade_id). */
  @Post('funcionalidades/:id/tarefas/:taskId/vincular')
  @Roles('admin', 'gerente')
  vincularTarefaAFuncionalidade(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Param('taskId', ParseIntPipe) taskId: number,
  ) {
    return this.service.vincularTarefa(projeto, taskId, { funcionalidadeId: id });
  }

  /**
   * Desvincula tarefa da funcionalidade (zera funcionalidade_id). Simétrico ao
   * POST .../vincular (task-p2-1229). Vínculo ausente → 409
   * `vinculo_inexistente`; tarefa/funcionalidade ausente → 404.
   */
  @Delete('funcionalidades/:id/tarefas/:taskId/vincular')
  @Roles('admin', 'gerente')
  desvincularTarefaDaFuncionalidade(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Param('taskId', ParseIntPipe) taskId: number,
  ) {
    return this.service.desvincularTarefa(projeto, id, taskId);
  }

  /**
   * Exclui funcionalidade (task-p2-1229). Com tarefas vinculadas → 409
   * `funcionalidade_tem_tarefas`; com ambiente de testes 'subindo'/'ativo' →
   * 409 `ambiente_teste_ativo`; inexistente → 404; sucesso → 200
   * { id, slug, nome, excluida: true }.
   */
  @Delete('funcionalidades/:id')
  @Roles('admin', 'gerente')
  excluirFuncionalidade(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.excluirFuncionalidade(projeto, id);
  }

  /**
   * Lista tarefas disponíveis para vínculo com a funcionalidade
   * (subtarefa task-p2-1311): tarefas DO projeto da funcionalidade que ainda
   * não estejam concluídas/deployadas/canceladas. Declarada ANTES de
   * `funcionalidades/:id` para que o Nest rotêie o caminho literal primeiro.
   */
  @Get('funcionalidades/:id/tarefas-disponiveis')
  @Roles('admin', 'gerente', 'operador')
  listarTarefasDisponiveisParaFuncionalidade(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.listarTarefasDisponiveisParaFuncionalidade(projeto, id);
  }

  /** Obtém funcionalidade por id. Id inexistente → 404. */
  @Get('funcionalidades/:id')
  @Roles('admin', 'gerente')
  obterFuncionalidade(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.obterFuncionalidade(projeto, id);
  }

  /** Atualiza campos editáveis da funcionalidade (slug imutável). */
  @Patch('funcionalidades/:id')
  @Roles('admin', 'gerente')
  atualizarFuncionalidade(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: {
      nome?: string;
      descricao?: string | null;
      baseBranch?: string;
      status?: 'em_andamento' | 'concluida';
    },
  ) {
    return this.service.atualizarFuncionalidade(projeto, id, body ?? {});
  }

  /**
   * Flip da flag deploy_autorizado (grava autorizado_por/autorizado_em ao
   * autorizar) e devolve o novo estado. GF10: autorizar com
   * MOTOR_FEATURES_ENABLED ligada valida as pré-condições do bloco no serviço e
   * recusa com 400 (motivos canônicos) sem gravar; revogação nunca valida.
   */
  @Post('funcionalidades/:id/toggle-deploy-autorizado')
  @Roles('admin', 'gerente')
  toggleDeployAutorizado(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { autorizadoPor?: string },
    @CurrentUser() usuario?: UsuarioAutenticado,
  ) {
    return this.service.toggleDeployAutorizado(projeto, id, {
      autorizadoPor:
        body?.autorizadoPor ?? (usuario?.email || usuario?.username) ?? undefined,
    });
  }

  /**
   * GF17 (subtarefa 4): ambiente de testes sob demanda da funcionalidade.
   * Orquestração no motor; a API proxia. POST → 'subindo' (200; url só no GET
   * após confirmação remota); recusas 400 com motivos canônicos
   * (flag_desligada, funcionalidade_nao_em_andamento, ambiente_ja_ativo,
   * limite_ambientes, sem_porta_livre); funcionalidade inexistente → 404.
   */
  @Post('funcionalidades/:id/ambiente')
  @HttpCode(200)
  @Roles('admin', 'gerente')
  subirAmbienteFuncionalidade(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.subirAmbienteFuncionalidade(projeto, id);
  }

  /** GET → status consolidado (null = sem ambiente; reconcilia 'subindo'/'derrubando'). */
  @Get('funcionalidades/:id/ambiente')
  @Roles('admin', 'gerente')
  statusAmbienteFuncionalidade(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.statusAmbienteFuncionalidade(projeto, id);
  }

  /** DELETE → derruba sob demanda; sem ambiente → 404 (sem_ambiente). */
  @Delete('funcionalidades/:id/ambiente')
  @Roles('admin', 'gerente')
  derrubarAmbienteFuncionalidade(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.derrubarAmbienteFuncionalidade(projeto, id);
  }

  /**
   * Tarefas da Funcionalidade (task-p2-1219, subtarefa 2): pausa em lote das
   * tarefas vinculadas não pausadas e não terminais. Funcionalidade
   * inexistente → 404. Resumo: { funcionalidadeId, acionado: 'pause',
   * processadas, puladas, erros }.
   */
  @Post('funcionalidades/:id/pause')
  @HttpCode(200)
  @Roles('admin', 'gerente')
  pausarTarefasFuncionalidade(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() usuario?: UsuarioAutenticado,
  ) {
    return this.service.pausarTarefasFuncionalidade(
      projeto,
      id,
      usuario?.email || usuario?.username || 'usuario',
    );
  }

  /**
   * Retoma em lote as tarefas vinculadas pausadas e não terminais. Mesmo
   * resumo da rota de pause (acionado: 'play').
   */
  @Post('funcionalidades/:id/play')
  @HttpCode(200)
  @Roles('admin', 'gerente')
  retomarTarefasFuncionalidade(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() usuario?: UsuarioAutenticado,
  ) {
    return this.service.retomarTarefasFuncionalidade(
      projeto,
      id,
      usuario?.email || usuario?.username || 'usuario',
    );
  }

  // ============================================================================
  // AÇÕES DE TAREFA
  // ============================================================================

  /**
   * Criação específica do domínio. `projeto_id` é o ID do projeto gerenciado
   * em projetos_captados, não o ID do projeto da plataforma presente no token.
   * Esta rota precede o CRUD genérico e evita misturar os dois namespaces.
   */
  @Post('tarefas')
  @Roles('admin', 'gerente', 'operador')
  criarTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Body() body: {
      projeto_id?: number;
      managedProjectId?: number;
      titulo?: string;
      descricao?: string | null;
      tipo?: 'desenvolvimento' | 'automacao' | 'verificacao';
      status?: string;
      dependsOnTaskId?: number | null;
      dependsOnTaskIds?: number[];
      autoStart?: boolean;
      /** Modo urgente (task-p16): execução direta na base com trava única. */
      urgente?: boolean;
      funcionalidadeId?: number | null;
    },
    @CurrentUser() usuario?: UsuarioAutenticado,
  ) {
    return this.service.criarTarefa(projeto, {
      managedProjectId: body.managedProjectId ?? body.projeto_id,
      titulo: body.titulo,
      descricao: body.descricao,
      tipo: body.tipo,
      status: body.status,
      dependsOnTaskId: body.dependsOnTaskId,
      dependsOnTaskIds: body.dependsOnTaskIds,
      autoStart: body.autoStart,
      urgente: body.urgente,
      funcionalidadeId: body.funcionalidadeId ?? null,
      ator: usuario?.email || usuario?.username || String(usuario?.id ?? 'usuario'),
    });
  }

  /** Atualização usada pelo mapa para mover uma tarefa entre estações. */
  @Patch('tarefas/:id/status')
  @Roles('admin', 'gerente', 'operador')
  atualizarStatusTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { status?: string },
  ) {
    return this.service.atualizarStatusTarefa(projeto, id, body?.status);
  }

  /** Lista tarefas com status calculado pelo motor (fatos operacionais). */
  @Get('tarefas-com-status')
  @Roles('admin', 'gerente', 'operador')
  listarTarefasComStatusCalculado(
    @CurrentProject() projeto: ProjetoResumo,
    @Query('projetoId') projetoId?: string,
    @Query('status') status?: string,
  ) {
    return this.service.listarTarefasComStatusCalculado(projeto, {
      projetoId: projetoId ? Number(projetoId) : undefined,
      status,
    });
  }

  @Post('tarefas/:id/start')
  @Roles('admin', 'gerente', 'operador')
  iniciarTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.iniciarTarefa(projeto, id, usuario.email || usuario.username || String(usuario.id));
  }

  @Post('tarefas/:id/pause')
  @Roles('admin', 'gerente', 'operador')
  pausarTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.pausarTarefa(projeto, id, usuario.email || usuario.username || String(usuario.id));
  }

  @Post('tarefas/:id/resume')
  @Roles('admin', 'gerente', 'operador')
  retomarTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.retomarTarefa(projeto, id, usuario.email || usuario.username || String(usuario.id));
  }

  @Post('tarefas/:id/cancel')
  @Roles('admin', 'gerente', 'operador')
  cancelarTarefa(@CurrentProject() projeto: ProjetoResumo, @CurrentUser() usuario: UsuarioAutenticado, @Param('id', ParseIntPipe) id: number, @Body() body: { motivo?: string }) {
    return this.service.cancelarTarefa(projeto, id, usuario.email || usuario.username || String(usuario.id), body?.motivo);
  }

  @Post('tarefas/:id/confirm-deploy')
  @Roles('admin', 'gerente')
  confirmarDeploy(@CurrentProject() projeto: ProjetoResumo, @CurrentUser() usuario: UsuarioAutenticado, @Param('id', ParseIntPipe) id: number) {
    return this.service.confirmarDeploy(projeto, id, usuario.email || usuario.username || String(usuario.id));
  }

  @Delete('tarefas/:id')
  @Roles('admin', 'gerente')
  excluirTarefa(@CurrentProject() projeto: ProjetoResumo, @CurrentUser() usuario: UsuarioAutenticado, @Param('id', ParseIntPipe) id: number) {
    return this.service.excluirTarefa(projeto, id, usuario.email || usuario.username || String(usuario.id));
  }

  @Get('tarefas/:id/eventos')
  @Roles('admin', 'gerente', 'operador')
  listarEventosTarefa(@CurrentProject() projeto: ProjetoResumo, @Param('id', ParseIntPipe) id: number) {
    return this.service.listarEventosTarefa(projeto, id);
  }

  /** Estado persistente usado pelos despachadores de novas atividades. */
  @Get('motor-state')
  @Roles('admin', 'gerente', 'operador')
  obterEstadoMotor() {
    return this.service.obterEstadoMotor();
  }

  /** Pausa novos despachos sem interromper atividades em andamento. */
  @Post('tarefas/pause-all')
  @Roles('admin', 'gerente', 'operador')
  pausarTodasTarefas() {
    return this.service.pausarTodasTarefas();
  }

  /** Reativa o despacho global do Motor. */
  @Post('tarefas/resume-all')
  @Roles('admin', 'gerente', 'operador')
  retomarTodasTarefas() {
    return this.service.retomarTodasTarefas();
  }

  /**
   * Pausa novas missões do monitor-resolvedor de bloqueios sem interromper as
   * atividades em andamento. A lógica já existia no service (pausarMonitor),
   * mas não havia rota exposta — o operador não tinha como desligar o monitor
   * (incidente 2026-10-29: "desliguei os dois" sem efeito no monitor).
   */
  @Post('motor-monitor/pause')
  @Roles('admin', 'gerente', 'operador')
  pausarMonitor() {
    return this.service.pausarMonitor();
  }

  /** Reativa o despacho de missões do monitor-resolvedor. */
  @Post('motor-monitor/resume')
  @Roles('admin', 'gerente', 'operador')
  retomarMonitor() {
    return this.service.retomarMonitor();
  }

  /**
   * task-p2-1429 (subtarefa 3): re-verificação OFICIAL de setup por projeto —
   * sanar estados 'failed' heredados SEM SQL manual, re-executando o fluxo
   * canônico de conclusão (validateSetupCompletion ciente de standalone/
   * deploy_kind). Idempotente: nunca rebaixa projeto já 'verified'.
   */
  @Post('projetos/:id/setup/reverify')
  @Roles('admin', 'gerente', 'operador')
  reverifySetup(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.reverifyProjectSetup(projeto, id, usuario.email || usuario.username || String(usuario.id));
  }

  @Post('tarefas/:id/unlock')
  @Roles('admin', 'gerente', 'operador')
  desbloquearTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.desbloquearTarefa(projeto, id);
  }

  @Post('tarefas/:id/sanitize-session')
  @Roles('admin', 'gerente', 'operador')
  sanearSessaoTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.sanearSessaoTarefa(projeto, id, usuario.email || usuario.username || String(usuario.id));
  }

  @Post('tarefas/:id/deploy')
  @Roles('admin', 'gerente', 'operador')
  fazerDeployTarefa(@CurrentProject() projeto: ProjetoResumo, @CurrentUser() usuario: UsuarioAutenticado, @Param('id', ParseIntPipe) id: number) {
    return this.service.fazerDeployTarefa(projeto, id, usuario.email || usuario.username || String(usuario.id));
  }

  @Post('tarefas/:id/adjustment')
  @Roles('admin', 'gerente', 'operador')
  solicitarAjusteTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { message: string },
  ) {
    return this.service.solicitarAjusteTarefa(projeto, id, body?.message);
  }

  @Get('motor-activity')
  atividadeMotor(@CurrentProject() projeto: ProjetoResumo) {
    return this.service.atividadeMotor(projeto);
  }

  @Get('motor-v3/tabelas/:tabela')
  @Roles('admin', 'gerente', 'operador')
  listarTabelaMotorV3(@Param('tabela') tabela: string) {
    return this.service.listarTabelaMotorV3(tabela);
  }

  /** Catálogo de soluções do Monitor: listagem paginada com filtros (task-p2-1180). */
  @Get('motor-v3/solucoes')
  @Roles('admin', 'gerente', 'operador')
  listarSolucoesMotor(
    @Query('q') q?: string,
    @Query('agent') agent?: string,
    @Query('model') model?: string,
    @Query('de') de?: string,
    @Query('ate') ate?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.service.listarSolucoesMotor({
      q: q === '' ? undefined : q,
      agent: agent === '' ? undefined : agent,
      model: model === '' ? undefined : model,
      de: de === '' ? undefined : de,
      ate: ate === '' ? undefined : ate,
      page: page !== undefined && page !== '' ? Number(page) : undefined,
      pageSize: pageSize !== undefined && pageSize !== '' ? Number(pageSize) : undefined,
    });
  }

  /** Detalhe de uma solução + histórico de aplicações por tarefa/subtarefa. */
  @Get('motor-v3/solucoes/:id')
  @Roles('admin', 'gerente', 'operador')
  detalharSolucaoMotor(@Param('id', ParseIntPipe) id: number) {
    return this.service.detalharSolucaoMotor(id);
  }

  /** Soluções aplicadas em uma tarefa/subtarefas — detalhe do Mapa de agentes. */
  @Get('motor-v3/tarefas/:taskId/solucoes')
  @Roles('admin', 'gerente', 'operador')
  listarSolucoesDaTarefa(@Param('taskId') taskId: string) {
    return this.service.listarSolucoesDaTarefa(taskId);
  }

  // ============================================================================
  // VERIFICAÇÕES PÓS-DEPLOY (tela-verificacoes-posdeploy-20261215, subtarefa 2198;
  // refazer humano: refazer-verificacao-posdeploy-1, subtarefa 2383)
  // Namespace real do app é 'motor-v3/' (irmãs solucoes/tabelas) — a descrição
  // da tarefa citava '/api/gerenteagentes/motor/...' mas a convenção vigente é
  // motor-v3/; decisão documentada em docs/VERIFICACOES-POS-DEPLOY-UI.md.
  // GETs são somente leitura (SELECT); o POST .../refazer escreve (transição
  // failed/inconclusive→pending + outbox + operation log na mesma transação). Guards
  // JWT/ProjectScope/Roles do @Controller.
  // ============================================================================

  /** Listagem paginada de verificações pós-deploy (filtros status/tarefa/de/ate). */
  @Get('motor-v3/verificacoes-pos-deploy')
  @Roles('admin', 'gerente', 'operador')
  listarVerificacoesPosDeploy(
    @Query('status') status?: string,
    @Query('tarefa') tarefa?: string,
    @Query('de') de?: string,
    @Query('ate') ate?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.service.listarVerificacoesPosDeploy({
      status: status === '' ? undefined : status,
      tarefa: tarefa === '' ? undefined : tarefa,
      de: de === '' ? undefined : de,
      ate: ate === '' ? undefined : ate,
      page: page !== undefined && page !== '' ? Number(page) : undefined,
      pageSize: pageSize !== undefined && pageSize !== '' ? Number(pageSize) : undefined,
    });
  }

  /** Detalhe de uma verificação pós-deploy (verdict_json completo + auditoria). */
  @Get('motor-v3/verificacoes-pos-deploy/:id')
  @Roles('admin', 'gerente', 'operador')
  detalharVerificacaoPosDeploy(@Param('id', ParseIntPipe) id: number) {
    return this.service.detalharVerificacaoPosDeploy(id);
  }

  /**
   * Refazer (botão "refazer" da tela) — única rota MUTÁVEL das verificações
   * pós-deploy (refazer-verificacao-posdeploy-1, subtarefa 2383; ampliada a
   * 'inconclusive' na task-p2-1362): transiciona 'failed'/'inconclusive'→
   * 'pending' e re-enfileira na fila dedicada motor.postdeploy na mesma
   * transação (payload canônico DEPLOY_BATCH_SUCCEEDED retry:true).
   * Roles: apenas admin/gerente (operador permanece somente-leitura — decisão
   * registrada em docs/VERIFICACOES-POS-DEPLOY-UI.md). Respostas: 201 sucesso,
   * 404 inexistente, 409 status nem 'failed' nem 'inconclusive'.
   */
  @Post('motor-v3/verificacoes-pos-deploy/:id/refazer')
  @Roles('admin', 'gerente')
  refazerVerificacaoPosDeploy(
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.refazerVerificacaoPosDeploy(id, {
      id: String(usuario.id),
      nome: usuario.email || usuario.username || String(usuario.id),
    });
  }

  @Get('motor-deploy-diagnostics')
  diagnosticoDeploy(@CurrentProject() projeto: ProjetoResumo) {
    return this.service.diagnosticoDeploy(projeto);
  }

  @Get('test-runs')
  @Roles('admin', 'gerente', 'operador')
  listarHistoricoTestes(
    @CurrentProject() projeto: ProjetoResumo,
    @Query('projetoId') projetoId?: string,
    @Query('tarefaId') tarefaId?: string,
    @Query('limit') limit?: string,
    @Query('data') data?: string,
  ) {
    return this.service.listarHistoricoTestes(projeto, {
      projetoId: projetoId ? Number(projetoId) : undefined,
      tarefaId: tarefaId ? Number(tarefaId) : undefined,
      limit: limit ? Number(limit) : undefined,
      data,
    });
  }

  // ============================================================================
  // CHAT DA TAREFA
  // ============================================================================

  @Get('tarefas/:id/chat')
  listarChatTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.listarChatTarefa(projeto, id);
  }

  @Post('tarefas/:id/chat')
  @Roles('admin', 'gerente', 'operador')
  adicionarMensagemChatTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { texto: string; modo?: 'normal' | 'solicitar_pausa' },
  ) {
    return this.service.adicionarMensagemChatTarefa(projeto, id, body?.texto, body?.modo, {
      id: String(usuario.id),
      nome: usuario.email || usuario.username || String(usuario.id),
    });
  }

  @Post('tarefas/:id/interacao/retomar')
  @Roles('admin', 'gerente', 'operador')
  retomarInteracaoTarefa(@CurrentProject() projeto: ProjetoResumo, @Param('id', ParseIntPipe) id: number) {
    return this.service.retomarInteracaoTarefa(projeto, id);
  }

  // ============================================================================
  // CHAT DO PROJETO
  // ============================================================================

  @Get('projetos-captados/:id/chat')
  listarChatProjeto(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.listarChatProjeto(projeto, id);
  }

  @Post('projetos-captados/:id/chat')
  @Roles('admin', 'gerente', 'operador')
  adicionarMensagemChatProjeto(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { role: string; texto: string },
  ) {
    return this.service.adicionarMensagemChatProjeto(projeto, id, body?.role, body?.texto);
  }

  /**
   * Clarificação interativa por projeto: o analista registra perguntas no
   * chat do projeto e a geração corrente fica `awaiting_clarification` até a
   * resposta chegar pelo próprio chat (POST .../chat com role user).
   */
  @Post('projetos-captados/:id/clarificacao')
  @Roles('admin', 'gerente', 'operador')
  registrarClarificacaoProjeto(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { resumo: string; perguntas: string[] },
  ) {
    return this.service.registrarClarificacaoProjeto(projeto, id, body.resumo, body.perguntas);
  }

  // ============================================================================
  // GERAÇÃO MACRO (START DO PROJETO)
  // ============================================================================

  @Post('projetos-captados/:id/start')
  @Roles('admin', 'gerente', 'operador')
  iniciarGeracaoProjeto(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.iniciarGeracaoProjeto(projeto, id);
  }

  @Get('projetos-captados/:id/geracoes')
  listarGeracoesProjeto(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.listarGeracoesProjeto(projeto, id);
  }

  /**
   * Aprovação humana do plano da Geração Macro
   * (docs/PROPOSTA-GERACAO-MACRO-TAREFAS.md §3.2/§4).
   * decisao=approve materializa as tarefas (idempotente por external_id
   * macro-<slug>-<n>); reject encerra sem criar nada; revise devolve a
   * geração para nova rodada do worker com o feedback gravado.
   */
  @Post('projetos-captados/:id/geracoes/:geracaoId/aprovar')
  @Roles('admin', 'gerente', 'operador')
  aprovarGeracaoProjeto(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param('id', ParseIntPipe) id: number,
    @Param('geracaoId', ParseIntPipe) geracaoId: number,
    @Body() body: {
      decisao: 'approve' | 'reject' | 'revise';
      comentario?: string;
      planoEditado?: unknown;
    },
  ) {
    return this.service.aprovarGeracaoProjeto(projeto, id, geracaoId, {
      decisao: body?.decisao,
      comentario: body?.comentario,
      planoEditado: body?.planoEditado,
      ator: usuario?.email || usuario?.username || String(usuario?.id ?? 'usuario'),
    });
  }

  // ============================================================================
  // SUBTAREFAS
  // ============================================================================

  @Get('tarefas/:id/subtarefas')
  listarSubtarefas(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.listarSubtarefas(projeto, id);
  }

  @Get('tarefas/:id/subtarefas/:seq/sessao')
  visualizarSessaoSubtarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Param('seq', ParseIntPipe) seq: number,
    @Query('sessionKey') sessionKey?: string,
    @Query('cursor') cursor?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.service.sessaoSubtarefa(projeto, id, seq, {
      sessionKey,
      cursor,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }

  /**
   * GET tarefas/:id/subtarefas/:seq/verificacao — rodadas/opiniões da revisão
   * pós-subtarefa (`motor_subtask_reviews`) para o botão "resultado da
   * verificação" (task-p2-1379, subtarefa 1). Rota de leitura da mesma família
   * da irmã `sessao`: mesmos guards do @Controller (JwtAuthGuard,
   * ProjectScopeGuard, RolesGuard), sem @Roles extra. Subtarefa nunca
   * verificada/inexistente ⇒ 200 com array vazio (o service nunca lança 404
   * aqui).
   */
  @Get('tarefas/:id/subtarefas/:seq/verificacao')
  verificarSubtarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Param('seq', ParseIntPipe) seq: number,
  ) {
    return this.service.verificacaoSubtarefa(projeto, id, seq);
  }

  @Get('tarefas/:id/sessoes-analista')
  visualizarSessoesAnalistaTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Query('sessionKey') sessionKey?: string,
    @Query('cursor') cursor?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.service.sessoesAnalistaTarefa(projeto, id, {
      sessionKey,
      cursor,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }

  @Get('tarefas/:id/motor-detail')
  motorDetailTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.motorDetailTarefa(projeto, id);
  }

  @Get('tarefas/:id/operacoes-motor')
  @Roles('admin', 'gerente', 'operador')
  listarOperacoesMotorTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.listarOperacoesMotorTarefa(projeto, id);
  }

  @Get('tarefas/:id/duracoes')
  listarDuracoesTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.listarDuracoesTarefa(projeto, id);
  }

  /**
   * Relatório Médias Modelos: duração média por modelo com detecção de desvios.
   * Filtro opcional de período (task-p2-1528): `de`/`ate` no formato YYYY-MM-DD
   * refinam a janela sobre o momento de conclusão das subtarefas verified, com
   * bordas inclusivas ao dia inteiro; sem parâmetros mantém os últimos 2 meses.
   */
  @Get('relatorios/medias-modelos')
  @Roles('admin', 'gerente', 'operador')
  listarMediasModelos(
    @CurrentProject() projeto: ProjetoResumo,
    @Query('de') de?: string,
    @Query('ate') ate?: string,
  ) {
    return this.service.listarMediasModelos(projeto, { de, ate });
  }

  /**
   * Relatório Calibração V8 (Tarefa 11): sobrevivência pós-merge e citações
   * válidas por modelo e faixa de confiança declarada. Leitura pura de
   * `motor_subtask_reviews`; tabela vazia (pré-wiring) → `itens: []`.
   */
  @Get('relatorios/calibracao-modelos')
  @Roles('admin', 'gerente', 'operador')
  listarCalibracaoModelos(@CurrentProject() projeto: ProjetoResumo) {
    return this.service.listarCalibracaoModelos(projeto);
  }

  /**
   * Relatório Calibração da Revisão (task-p2-1237): agregados por
   * funcionalidade de `motor_subtask_reviews` (rodadas, taxas de veredito,
   * penalidades, score vs desfecho real, fail-opens) + histograma de rodadas
   * por tarefa. Leitura pura; tabela vazia (pré-wiring) → `itens: []`.
   */
  @Get('relatorios/calibracao-revisao')
  @Roles('admin', 'gerente', 'operador')
  listarCalibracaoRevisao(@CurrentProject() projeto: ProjetoResumo) {
    return this.service.listarCalibracaoRevisao(projeto);
  }

  /**
   * Contadores de calibração da Revisão de Plano (funcionalidade 9,
   * task-p2-1402/2499): totais/percentuais por veredito, distribuição de
   * tipos de mudança, duração média e quebra por modelo sobre
   * `task_plan_reviews`, com filtro de período `dias` OU `desde`/`ate`
   * (sem parâmetros = todo o histórico). Leitura pura; tabela ausente ou
   * vazia → estrutura zerada; período inválido → 400.
   */
  @Get('relatorios/calibracao-revisao-plano')
  @Roles('admin', 'gerente', 'operador')
  listarCalibracaoRevisaoPlano(
    @CurrentProject() projeto: ProjetoResumo,
    @Query('dias') dias?: string,
    @Query('desde') desde?: string,
    @Query('ate') ate?: string,
  ) {
    return this.service.listarCalibracaoRevisaoPlano(projeto, { dias, desde, ate });
  }

  // ============================================================================
  // AGENTES (sincronização com OpenClaw)
  // ============================================================================

  /**
   * Lista agentes do console OpenClaw (proxy server-side).
   * Retorna agentes registrados no OpenClaw para sincronização com a tabela local.
   */
  @Get('agentes/openclaw')
  @Roles('admin', 'gerente')
  listarAgentesOpenClaw() {
    return this.service.listarAgentesConsole();
  }

  /**
   * Sincroniza agentes do OpenClaw com a tabela local.
   * Cria/atualiza registros na tabela agentes baseado nos agentes do OpenClaw.
   */
  @Post('agentes/sincronizar')
  @Roles('admin', 'gerente')
  async sincronizarAgentes() {
    return this.service.sincronizarAgentesOpenClaw();
  }

  @Get('agentes/:id/vinculo')
  @Roles('admin', 'gerente')
  diagnosticarVinculoAgente(@Param('id', ParseIntPipe) id: number) {
    return this.service.diagnosticarVinculoAgente(id);
  }

  // ============================================================================
  // SELEÇÃO DE MODELOS (Biblioteca; consumida pelo Motor)
  // ============================================================================

  /** Valida o param `tipo` (DEV/ANALYST/MONITOR) — 400 se inválido. */
  private tipoOuErro(tipo: string): ModelSelectionTipo {
    const parsed = ModelSelectionTipoSchema.safeParse(tipo.toUpperCase());
    if (!parsed.success) {
      throw new BadRequestException(`Tipo inválido: '${tipo}' — esperado DEV, ANALYST ou MONITOR`);
    }
    return parsed.data;
  }

  /** Valida o param `projectKey` (slug do projeto captado) — 400 se vazio/malformado. */
  private projectKeyOuErro(projectKey: string): string {
    const chave = (projectKey ?? '').trim();
    if (chave.length === 0 || /[\s/]/.test(chave)) {
      throw new BadRequestException(`projectKey inválido: '${projectKey}'`);
    }
    return chave;
  }

  @Get('model-selection/:projectKey/:tipo')
  getModelSelection(
    @Param('projectKey') projectKey: string,
    @Param('tipo') tipo: string,
  ) {
    return this.service.getModelSelection(this.projectKeyOuErro(projectKey), this.tipoOuErro(tipo));
  }

  /** Configuração global, administrada pela tela CONFIGURAÇÕES. */
  @Get('model-selection/global')
  @Roles('admin', 'gerente')
  getGlobalModelSelection() {
    return this.service.getGlobalModelSelection();
  }

  // ============================================================================
  // CONFIGURAÇÕES OPERACIONAIS DO MOTOR
  // ============================================================================

  @Get('configuracoes')
  @Roles('admin', 'gerente')
  listarConfiguracoes() {
    return this.service.listarConfiguracoesMotor();
  }

  @Put('configuracoes')
  @Roles('admin', 'gerente')
  atualizarConfiguracoes(@Body() body: { valores?: unknown }) {
    return this.service.atualizarConfiguracoesMotor(body?.valores);
  }

  // ============================================================================
  // LIMITES DE PARALELISMO POR PROVIDER (aba PROVIDERS da tela CONFIGURAÇÕES)
  // ============================================================================

  /** Providers da tela de modelos, cada um com os três limites atuais (null = sem restrição). */
  @Get('providers-limites')
  @Roles('admin', 'gerente')
  listarProvidersLimites() {
    return this.service.listarLimitesProviders();
  }

  /** Salva os três limites de um provider (inteiro 1–100 ou null). */
  @Put('providers-limites/:provider')
  @Roles('admin', 'gerente')
  salvarProviderLimite(
    @Param('provider') provider: string,
    @Body() body: unknown,
  ) {
    return this.service.salvarLimiteProvider(provider, body);
  }

  /**
   * Leitura do fuso horário efetivo — acessível a qualquer usuário autenticado
   * com escopo no projeto (admin, gerente, operador ou visualizador).
   * Telas operacionais usam este endpoint para formatar datas sem precisar
   * de acesso às configurações completas do Motor.
   */
  @Get('timezone')
  @Roles('admin', 'gerente', 'operador', 'visualizador')
  obterTimezone() {
    return this.service.obterTimezoneEfetivo();
  }

  @Put('model-selection/:projectKey/:tipo')
  @Roles('admin', 'gerente', 'operador')
  saveModelSelection(
    @Param('projectKey') projectKey: string,
    @Param('tipo') tipo: string,
    @Body() body: { entries: unknown },
  ) {
    if (!body || !Array.isArray(body.entries)) {
      throw new BadRequestException('Body inválido — esperado { entries: [...] }');
    }
    return this.service.saveModelSelection(this.projectKeyOuErro(projectKey), this.tipoOuErro(tipo), body.entries);
  }

  /** Aplica a configuração global e a propaga para todos os projetos. */
  @Put('model-selection/global')
  @Roles('admin', 'gerente')
  saveGlobalModelSelection(@Body() body: unknown) {
    return this.service.saveGlobalModelSelection(body);
  }

  // ============================================================================
  // CONFIGURAÇÃO PÓS-DEPLOY (subtarefa 5 — timeout da auditoria pós-deploy)
  //
  // `projeto_motor_config.postdeploy_timeout_ms` (migration 0139): NULL = o
  // Motor usa o default de ambiente (MOTOR_POSTDEPLOY_TIMEOUT_MS, hoje 900s).
  // Mesma permissão do model-selection por projeto (admin/gerente/operador).
  // ============================================================================

  /** Lê o timeout configurado da auditoria pós-deploy do projeto (null = default). */
  @Get('postdeploy-config/:projectKey')
  @Roles('admin', 'gerente', 'operador')
  getPostDeployConfig(@Param('projectKey') projectKey: string) {
    return this.service.getPostDeployConfig(this.projectKeyOuErro(projectKey));
  }

  /** Salva o timeout da auditoria pós-deploy ({ timeoutMs: number | null }). */
  @Put('postdeploy-config/:projectKey')
  @Roles('admin', 'gerente', 'operador')
  setPostDeployConfig(
    @Param('projectKey') projectKey: string,
    @Body() body: { timeoutMs?: unknown },
  ) {
    if (!body || typeof body !== 'object') {
      throw new BadRequestException('Body inválido — esperado { timeoutMs: number | null }');
    }
    return this.service.setPostDeployConfig(this.projectKeyOuErro(projectKey), body.timeoutMs);
  }

  // ============================================================================
  // REVISÃO DE PLANO DO ANALISTA — FLAG POR PROJETO (funcionalidade 9,
  // task-p2-1403/2518)
  //
  // `projeto_motor_config.plan_review_enabled` (migration 0161): desligada
  // (default) o fluxo segue idêntico ao pré-funcionalidade; ligada, o plano do
  // analista é revisado por um segundo modelo antes de criar as subtarefas.
  // O revisor usa a cadeia MONITOR configurada no projeto — nenhum modelo é
  // hardcoded aqui. Mesmo caminho/permissão do postdeploy-config
  // (admin/gerente/operador); vale para a próxima análise, sem redeploy.
  // ============================================================================

  /** Lê a flag de revisão de plano do projeto. */
  @Get('plan-review-config/:projectKey')
  @Roles('admin', 'gerente', 'operador')
  getPlanReviewConfig(@Param('projectKey') projectKey: string) {
    return this.service.getPlanReviewConfig(this.projectKeyOuErro(projectKey));
  }

  /** Grava a flag de revisão de plano do projeto ({ planReviewEnabled: boolean }). */
  @Put('plan-review-config/:projectKey')
  @Roles('admin', 'gerente', 'operador')
  setPlanReviewConfig(
    @Param('projectKey') projectKey: string,
    @Body() body: { planReviewEnabled?: unknown },
    @Headers('content-type') contentType?: string,
  ) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || !('planReviewEnabled' in body)) {
      const recebido =
        body === undefined || body === null
          ? 'vazio'
          : Array.isArray(body)
            ? 'array'
            : typeof body !== 'object'
              ? `tipo=${typeof body}`
              : (() => {
                  const keys = Object.keys(body);
                  return keys.length === 0 ? 'vazio' : `keys=[${keys.join(',')}]`;
                })();
      const hasJsonContentType =
        typeof contentType === 'string' && contentType.toLowerCase().includes('application/json');
      const warnMsg = `PUT plan-review-config rejeitado projectKey=${projectKey} recebido=${recebido} jsonContentType=${hasJsonContentType}`.slice(
        0,
        200,
      );
      Logger.warn(warnMsg, GerenteAgentesController.name);
      throw new BadRequestException(
        `Body inválido — esperado { planReviewEnabled: boolean }; recebido: ${recebido}`,
      );
    }
    return this.service.setPlanReviewConfig(this.projectKeyOuErro(projectKey), body.planReviewEnabled);
  }

  /**
   * Modelos disponíveis no Console OpenClaw (proxy — task-66): alimenta o
   * combo de escolha de modelos por projeto. Admin/gerente escolhem;
   * o console nunca é exposto ao browser.
   */
  @Get('modelos-console')
  // A tela de seleção permite edição para operador (assim como o PUT abaixo),
  // portanto a leitura dos providers/modelos precisa usar a mesma permissão.
  @Roles('admin', 'gerente', 'operador')
  listarModelosConsole() {
    return this.service.listarModelosConsole();
  }

  // ============================================================================
  // INICIAR DESENVOLVIMENTO (integração 1:1 com core)
  // ============================================================================

  @Post('projetos-captados/:id/desenvolvimento')
  @Roles('admin', 'gerente')
  iniciarDesenvolvimento(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param('id', ParseIntPipe) id: number,
  ) {
    if (!usuario.email) {
      throw new BadRequestException('Usuário não tem email cadastrado');
    }
    return this.service.iniciarDesenvolvimento(projeto, id, usuario.email);
  }

  // ============================================================================
  // POLLING DE STATUS (Fase 2 — tempo real)
  // ============================================================================

  @Get('tasks/by-status')
  @Roles('admin', 'gerente', 'operador')
  getTasksByStatus(@CurrentProject() projeto: ProjetoResumo) {
    // Retorna o cache do poller (tarefas agrupadas por status)
    const tasks = this.poller.getTasksByStatus();
    const timestamp = this.poller.getLastTimestamp();
    // task-p2-1422 (subtarefa 2): honestidade da fila aditivamente ao contrato —
    // campos existentes intactos; snapshot vazio quando o motor não os envia.
    const orphanRunningSnapshot = this.poller.getOrphanRunningSnapshot?.()
      ?? { orphanRunningQueue: [], orphanRunningCount: 0, runningStateQueue: [], runningStateCounts: null };
    return {
      tasks,
      timestamp,
      projetoId: projeto.id,
      ...orphanRunningSnapshot,
    };
  }

  @Get('prompts')
  @Roles('admin', 'gerente')
  listarPrompts() {
    return this.service.listarPrompts();
  }

  @Post('prompts/:id/versions')
  @Roles('admin', 'gerente')
  salvarRascunhoPrompt(
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { texto?: string; motivo?: string; contratoVersaoId?: number },
  ) {
    if (!body?.texto?.trim()) throw new BadRequestException('Texto do prompt é obrigatório');
    return this.service.salvarRascunhoPrompt(id, body.texto, body.motivo, usuario.email ?? undefined, body.contratoVersaoId);
  }

  @Post('prompts/:id/publish/:versionId')
  @Roles('admin', 'gerente')
  publicarPrompt(@Param('id', ParseIntPipe) id: number, @Param('versionId', ParseIntPipe) versionId: number) {
    return this.service.publicarVersaoPrompt(id, versionId);
  }

  @Post('prompts/:id/preview')
  @Roles('admin', 'gerente')
  preverPrompt(@Param('id', ParseIntPipe) id: number, @Body() body: { texto?: string; values?: Record<string, unknown>; contratoVersaoId?: number }) {
    if (!body?.texto) throw new BadRequestException('Texto do prompt é obrigatório');
    return this.service.preverPrompt(id, body.texto, body.values ?? {}, body.contratoVersaoId);
  }

  @Post('prompt-contracts/:id/versions')
  @Roles('admin', 'gerente')
  salvarRascunhoContrato(@CurrentUser() usuario: UsuarioAutenticado, @Param('id', ParseIntPipe) id: number, @Body() body: { schemaJson?: unknown; exemploJson?: unknown; instrucoes?: string; motivo?: string }) {
    if (!body?.instrucoes?.trim()) throw new BadRequestException('Instruções do contrato são obrigatórias');
    return this.service.salvarRascunhoContrato(id, body.schemaJson, body.exemploJson, body.instrucoes, body.motivo, usuario.email ?? undefined);
  }

  @Post('prompt-contracts/:id/publish/:versionId')
  @Roles('admin', 'gerente')
  publicarContrato(@Param('id', ParseIntPipe) id: number, @Param('versionId', ParseIntPipe) versionId: number) {
    return this.service.publicarVersaoContrato(id, versionId);
  }

  // ============================================================================
  // GIT INSPECTION (ferramenta de resolução de conflitos)
  // ============================================================================

  /**
   * Lista commits entre base-desenvolvimento e a branch de integração da tarefa.
   * Retorna hash, autor, data e mensagem de cada commit.
   */
  @Get('tarefas/:id/git/commits')
  @Roles('admin', 'gerente', 'operador')
  async listarCommitsTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.listarCommitsTarefa(projeto, id);
  }

  /**
   * Árvore de arquivos em um ref (branch/commit) da tarefa.
   * Query params: ref (opcional, default = branch de integração)
   */
  @Get('tarefas/:id/git/tree')
  @Roles('admin', 'gerente', 'operador')
  async listarArvoreTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Query('ref') ref?: string,
  ) {
    return this.service.listarArvoreTarefa(projeto, id, ref);
  }

  /**
   * Conteúdo de um arquivo em um ref específico da tarefa.
   * Query params: ref (obrigatório), path (obrigatório)
   */
  @Get('tarefas/:id/git/file')
  @Roles('admin', 'gerente', 'operador')
  async conteudoArquivoTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Query('ref') ref: string,
    @Query('path') path: string,
  ) {
    return this.service.conteudoArquivoTarefa(projeto, id, ref, path);
  }

  /**
   * Diff estruturado entre dois refs da tarefa.
   * Query params: from (obrigatório), to (obrigatório)
   */
  @Get('tarefas/:id/git/diff')
  @Roles('admin', 'gerente', 'operador')
  async diffTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.service.diffTarefa(projeto, id, from, to);
  }

  /**
   * Simulação de merge (dry-run) entre a branch de integração e base-desenvolvimento.
   * Retorna success, lista de conflitos com conteúdo conflitante (ours/theirs/base).
   */
  @Post('tarefas/:id/git/merge-simulation')
  @Roles('admin', 'gerente', 'operador')
  async simularMergeTarefa(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.simularMergeTarefa(projeto, id);
  }

  /**
   * Retorna a análise de conflito de promoção persistida para a tarefa,
   * incluindo evidência completa (branches, commits, arquivos com excerpts).
   */
  @Get('tarefas/:id/promotion-conflict-analysis')
  @Roles('admin', 'gerente', 'operador')
  async getPromotionConflictAnalysis(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.getPromotionConflictAnalysis(projeto, id);
  }

  /**
   * Persiste a decisão de resolução de conflito por arquivo (ours/theirs/both).
   */
  @Post('tarefas/:id/promotion-conflict-analysis/resolve')
  @Roles('admin', 'gerente', 'operador')
  async resolvePromotionConflict(
    @CurrentProject() projeto: ProjetoResumo,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { resolutions: Array<{ path: string; decision: 'ours' | 'theirs' | 'both' }> },
  ) {
    return this.service.resolvePromotionConflict(projeto, id, body.resolutions);
  }
}
