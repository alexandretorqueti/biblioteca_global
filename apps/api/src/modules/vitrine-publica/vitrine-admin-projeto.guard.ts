/**
 * VitrineAdminProjetoGuard — superfície administrativa da VITRINE só para o
 * admin DO projeto da vitrine (C8, tarefa 1269/S7).
 *
 * Os controllers `vitrine/admin/*` (cupons: fila/usos/aprovar/recusar/
 * marcar-pago; estorno) resolvem o database fisicamente no projeto da
 * vitrine server-side (`VitrinePublicaService.obterDbProjeto`) — o
 * ProjectScopeGuard sozinho NÃO limita a rota ao projeto da vitrine: um
 * admin de outro projeto passaria nos três guards e leria/escreveria dados
 * da vitrine. Este guard fecha o buraco no MESMO espírito da guarda de
 * escopo do catálogo de preços (pricing-ssot R3 — `garantirProjetoVitrine`
 * em `vitrine-planos-admin`): o `projetoId` da claim do token (nunca do
 * payload) precisa ser o id do projeto da vitrine resolvido no core.
 *
 * Ordem de guards: roda DEPOIS de JwtAuthGuard (preenche `authClaims`) e
 * RolesGuard; falha com 403 claro — identidade/escopo nunca vêm do corpo.
 */
import { ForbiddenException, Injectable, type CanActivate, type ExecutionContext } from "@nestjs/common"
import type { ApiRequest } from "../../common/types"
import { VitrinePublicaService } from "./vitrine-publica.service"

@Injectable()
export class VitrineAdminProjetoGuard implements CanActivate {
  constructor(private readonly vitrine: VitrinePublicaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<ApiRequest>()
    const projetoIdToken = request.authClaims?.projetoId
    if (typeof projetoIdToken !== "number") {
      throw new ForbiddenException("Token sem escopo de projeto")
    }
    const projetoIdVitrine = await this.vitrine.obterProjetoId()
    if (projetoIdVitrine !== projetoIdToken) {
      throw new ForbiddenException(
        "A gestão de cupons da vitrine pertence apenas ao admin do projeto da vitrine",
      )
    }
    return true
  }
}
