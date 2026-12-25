/**
 * Endpoint de registro formal de reversões de tarefas/subtarefas já entregues.
 * Task "Reversao formalizada de tarefas deployadas", subtarefa 2 (API).
 * Controller fino: valida forma mínima, resolve o ator autenticado e delega a
 * ReversionsRegistradaService (validação completa + dedup por conteúdo + log).
 * NÃO executa deploy, rollback ou qualquer mutação git/enqueue — apenas registra o fato.
 */

import { Body, Controller, Param, ParseIntPipe, Post, UseGuards } from '@nestjs/common';

import type { UsuarioAutenticado } from '@biblioteca-global/shared';

import { JwtAuthGuard } from '../../../apps/api/src/common/guards/jwt-auth.guard';
import { ProjectScopeGuard } from '../../../apps/api/src/common/guards/project-scope.guard';
import { RolesGuard } from '../../../apps/api/src/common/guards/roles.guard';
import { Roles } from '../../../apps/api/src/common/decorators/roles.decorator';
import { CurrentUser } from '../../../apps/api/src/common/decorators/current.decorator';

import { ReversionsRegistradaService, type RegistrarReversaoResultado } from './reversoes-registrada.service';

@Controller('gerenteagentes')
@UseGuards(JwtAuthGuard, ProjectScopeGuard, RolesGuard)
export class ReversoesRegistradasController {
  constructor(private readonly reversoes: ReversionsRegistradaService) {}

  /**
   * POST /api/gerenteagentes/tarefas/:id/reversoes
   * Registra a reversão formal de uma tarefa (ou de uma subtarefa específica).
   * Corpo: `{ motivo obrigatório não-vazio; subtarefa_id opcional; commit_sha opcional hex ≤64 }`.
   * `tarefa_id` vem da URL (`:id`). Idempotente por conteúdo: payload idêntico repetido retorna o registro existente com `duplicado: true`, sem gravar linha nova. Sem efeitos colaterais além do registro.
   */
  @Post('tarefas/:id/reversoes')
  @Roles('admin', 'gerente', 'operador')
  async registrarReversao(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: Record<string, unknown>,
    @CurrentUser() usuario?: UsuarioAutenticado,
  ): Promise<RegistrarReversaoResultado> {
    const ator = usuario?.email || usuario?.username || String(usuario?.id ?? 'usuario');
    return this.reversoes.registrar({ ...(body ?? {}), tarefa_id: id }, ator);
  }
}
