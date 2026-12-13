/**
 * VitrineCuponsEstornoController — estorno/cancelamento de venda pela
 * administração (tarefa 1269/S3 — C5): `POST /api/vitrine/admin/pedidos/:id/
 * estorno`, guardado a perfil **admin** (mesma stack de guards do controller
 * de alertas operacionais — JwtAuthGuard + ProjectScopeGuard + RolesGuard).
 *
 * O endpoint delega integralmente ao `VitrineCuponsCreditoService`
 * (`estornarPedidoPorAdmin`): validação de corpo strict, identidade do
 * operador vinda do TOKEN (nunca do payload), UPDATE condicional que cancela
 * todos os lançamentos ativos da venda (idempotente — redelivery afeta 0
 * linhas) e resposta `{ ok, pedidoId, cancelados, motivo }`.
 *
 * Registrado no `VitrinePublicaModule` (primeiro módulo de rotas do AppModule
 * — prefixo estático `vitrine/admin` vence o catch-all CRUD
 * `/api/:slug/:resource` por ordem de registro, mesmo padrão do controller de
 * alertas). A fila de resgates e o CRUD de cupons (C7) pertencem à st5 e NÃO
 * moram aqui.
 */
import { Controller, HttpCode, Post, Body, Param, UseGuards } from "@nestjs/common"
import type { UsuarioAutenticado } from "@biblioteca-global/shared"
import { CurrentUser } from "../../common/decorators/current.decorator"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { VitrineAdminProjetoGuard } from "./vitrine-admin-projeto.guard"
import { VitrineCuponsCreditoService } from "./vitrine-cupons-credito.service"

@Controller("vitrine/admin")
@UseGuards(JwtAuthGuard, ProjectScopeGuard, RolesGuard, VitrineAdminProjetoGuard)
export class VitrineCuponsEstornoController {
  constructor(private readonly creditos: VitrineCuponsCreditoService) {}

  /**
   * Cancela os créditos da venda (antes OU depois da liberação — decisão
   * registrada: a receita deixou de existir; resgates pagos não são
   * revertidos automaticamente). Idempotente: segunda chamada responde
   * `cancelados: 0`.
   */
  @Post("pedidos/:id/estorno")
  @Roles("admin")
  @HttpCode(200)
  async estornarPedido(
    @Param("id") idBruto: string,
    @Body() corpo: unknown,
    @CurrentUser() usuario: UsuarioAutenticado,
  ) {
    return this.creditos.estornarPedidoPorAdmin({
      pedidoIdBruto: idBruto,
      corpoBruto: corpo,
      operadorId: Number(usuario.id),
    })
  }
}
