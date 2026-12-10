/**
 * VitrineClienteController — superfície autenticada do CLIENTE da vitrine
 * (tarefa "Ambiente Administrativo do Cliente" — subtarefa 1).
 *
 * `GET /api/vitrine/cliente/me` — mesma composição de guards dos controllers
 * vitrine autenticados (`JwtAuthGuard` + `ProjectScopeGuard`; SEM `RolesGuard`:
 * qualquer perfil do projeto da vitrine resolve a própria lista). A rota está
 * sob prefixo estático `vitrine/...` e o módulo é registrado ANTES do
 * CrudModule — mesma lição de ordem do VitrinePublicaModule.
 *
 * Assinatura sem parâmetros: body/query/params jamais são lidos. Identidade =
 * `authClaims.sub` (token); e-mail = `scope.usuario.email` revalidado no core
 * pelo guard a cada request (resolveScope por `sub`) — nada do payload
 * influencia a resolução de banco, pedido ou usuário.
 */
import { BadRequestException, Controller, Get, Req, UseGuards } from "@nestjs/common"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import type { ApiRequest } from "../../common/types"
import { VitrineClienteService, type VitrineClienteMeResposta } from "./vitrine-cliente.service"

@Controller("vitrine/cliente")
@UseGuards(JwtAuthGuard, ProjectScopeGuard)
export class VitrineClienteController {
  constructor(private readonly service: VitrineClienteService) {}

  @Get("me")
  me(@Req() request: ApiRequest): Promise<VitrineClienteMeResposta> {
    const usuarioId = request.authClaims?.sub
    if (typeof usuarioId !== "number") {
      throw new BadRequestException("Token sem identificação de usuário")
    }
    // ProjectScopeGuard garante scope quando o token tem projeto; e-mail vem
    // do core (fresh a cada request), nunca da requisição.
    const emailUsuario = request.scope?.usuario.email ?? null
    return this.service.listarMeusPedidos(usuarioId, emailUsuario)
  }
}
