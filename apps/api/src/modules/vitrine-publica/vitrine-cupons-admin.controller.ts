/**
 * VitrineCuponsAdminController — fila de resgates e visão de usos de cupons
 * pela administração (tarefa 1269/S5 — C7). Prefixo estático
 * `vitrine/admin/cupons` (registrado no VitrinePublicaModule, PRIMEIRO
 * módulo de rotas do AppModule — vence o catch-all CRUD `/:slug/:resource`
 * por ordem de registro, mesmo padrão do controller de estorno).
 *
 * Guards: JwtAuthGuard + ProjectScopeGuard + RolesGuard (mesma stack do
 * controller de estorno/alertas). Leituras (fila/usos): admin/gerente/
 * operador — mesma regra de leitura do CRUD genérico. Transições
 * (aprovar/recusar/marcar-pago): SOMENTE admin («Alexandre aprova»).
 *
 * Identidade do operador vem SEMPRE do token (`@CurrentUser` → sub), nunca
 * do payload — os corpos são strict e rejeitam qualquer chave de identidade.
 * O CRUD de cupons em si (criar/editar/listar com contadores/saldos
 * derivados readOnly) vive no resource genérico `cupons` via extensão
 * `VitrineIaEscopo` — NÃO mora aqui.
 */
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common"
import type {
  UsuarioAutenticado,
  VitrineCupomResgateFila,
  VitrineCupomResgateItem,
  VitrineCupomUsoLista,
} from "@biblioteca-global/shared"
import { CurrentUser } from "../../common/decorators/current.decorator"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { VitrineAdminProjetoGuard } from "./vitrine-admin-projeto.guard"
import { VitrineCuponsAdminService } from "./vitrine-cupons-admin.service"

@Controller("vitrine/admin/cupons")
@UseGuards(JwtAuthGuard, ProjectScopeGuard, RolesGuard, VitrineAdminProjetoGuard)
export class VitrineCuponsAdminController {
  constructor(private readonly admin: VitrineCuponsAdminService) {}

  /** Fila de resgates de todos os cupons — filtro opcional por status. */
  @Get("resgates")
  @Roles("admin", "gerente", "operador")
  listarFila(
    @Query("status") status: string | undefined,
    @Query("page") page: string | undefined,
    @Query("pageSize") pageSize: string | undefined,
  ): Promise<VitrineCupomResgateFila> {
    return this.admin.listarFilaResgates({ status, page, pageSize })
  }

  /**
   * Usos do cupom (snapshot de regras congelado + pedidoId). Rota de 3
   * segmentos — não colide com `resgates` (2 segmentos).
   */
  @Get(":id/usos")
  @Roles("admin", "gerente", "operador")
  listarUsos(
    @Param("id") idBruto: string,
    @Query("page") page: string | undefined,
    @Query("pageSize") pageSize: string | undefined,
  ): Promise<VitrineCupomUsoLista> {
    return this.admin.listarUsos({ cupomIdBruto: idBruto, page, pageSize })
  }

  /** pendente → aprovado (recheck de saldo derivado; insuficiente ⇒ 409). */
  @Post("resgates/aprovar")
  @Roles("admin")
  @HttpCode(200)
  aprovar(
    @Body() corpo: unknown,
    @CurrentUser() usuario: UsuarioAutenticado,
  ): Promise<VitrineCupomResgateItem> {
    return this.admin.aprovarResgate(corpo, Number(usuario.id))
  }

  /** pendente → recusado (motivo obrigatório, visível ao dono). */
  @Post("resgates/recusar")
  @Roles("admin")
  @HttpCode(200)
  recusar(
    @Body() corpo: unknown,
    @CurrentUser() usuario: UsuarioAutenticado,
  ): Promise<VitrineCupomResgateItem> {
    return this.admin.recusarResgate(corpo, Number(usuario.id))
  }

  /** aprovado → pago (comprovante asset obrigatório, validado no projeto). */
  @Post("resgates/marcar-pago")
  @Roles("admin")
  @HttpCode(200)
  marcarPago(
    @Body() corpo: unknown,
    @CurrentUser() usuario: UsuarioAutenticado,
  ): Promise<VitrineCupomResgateItem> {
    return this.admin.marcarResgatePago(corpo, Number(usuario.id))
  }
}
