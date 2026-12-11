/**
 * VitrineAssinaturasAdminController — cancelamento de assinatura pelo painel
 * (tarefa 1268/S7 — R6): `POST /api/vitrine/assinaturas/:pedidoId/cancelar`.
 *
 * Rota DEDICADA do admin — o CRUD dinâmico jamais transiciona
 * `status_assinatura` (regra do schema). Wiring idêntico ao
 * `PlanosProdutoAdminController` (pricing-ssot R3): `JwtAuthGuard` →
 * `ProjectScopeGuard` → `RolesGuard` com `@Roles("admin")`; nenhuma rota é
 * pública. O db físico é resolvido server-side pelo
 * `VitrinePedidosService` (slug fixo → core → factory), nunca do payload.
 *
 * Semântica do cancelamento (R6, centralizada no service): preapproval
 * cancelado no PSP ANTES de gravar 'cancelada'; falha do gateway → 400 sem
 * estado divergente; sem estorno e sem apagar lançamentos — o lançamento
 * manual do admin segue possível. Provisionamento intacto (o atendente do
 * pedido cancelado não é suspenso nem excluído; apenas renovações cessam).
 */
import { Controller, Param, Post, UseGuards } from "@nestjs/common"
import type { VitrineAssinaturaCancelarResposta } from "@biblioteca-global/shared"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { Roles } from "../../common/decorators/roles.decorator"
import { VitrinePedidosService } from "../vitrine-publica/vitrine-pedidos.service"

const GUARDS = [JwtAuthGuard, ProjectScopeGuard, RolesGuard] as const

@Controller("vitrine/assinaturas")
@UseGuards(...GUARDS)
@Roles("admin")
export class VitrineAssinaturasAdminController {
  constructor(private readonly pedidosService: VitrinePedidosService) {}

  /** Cancela a assinatura do pedido pelo painel (admin). */
  @Post(":pedidoId/cancelar")
  cancelar(
    @Param("pedidoId") pedidoId: string,
  ): Promise<VitrineAssinaturaCancelarResposta> {
    return this.pedidosService.cancelarAssinaturaPorPedidoId(pedidoId)
  }
}
