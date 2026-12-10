/**
 * VitrineClienteWhatsappController — endpoints autenticados de WhatsApp do
 * CLIENTE da vitrine (tarefa "Associação ao WhatsApp" — subtarefa 4).
 *
 * `GET /api/vitrine/cliente/whatsapp` (poll: pareamento + alcance + listas),
 * `POST /api/vitrine/cliente/whatsapp/qr` (gerar/regerar QR) e
 * `PUT /api/vitrine/cliente/whatsapp/alcance` (3 modos com validação
 * shared) — mesma composição de guards do controller `me` (`JwtAuthGuard` +
 * `ProjectScopeGuard`; SEM `RolesGuard`: qualquer perfil do projeto gerencia
 * o próprio WhatsApp). ThrottlerGuard global mantido (rota NÃO é `@Public()`);
 * módulo registrado ANTES do CrudModule (rotas estáticas `vitrine/...` vencem
 * o padrão `:slug/:resource`).
 *
 * Assinatura sem leitura de params/query de identidade: `usuarioId` vem de
 * `authClaims.sub` e o e-mail de `scope.usuario.email` (core, fresh por
 * request) — nenhum `agenteId`/`pedidoId`/token/e-mail do body ou da query
 * tem caminho até a resolução. O corpo de `alcance` é `unknown` e validado
 * pelo contrato strict shared no service (payload extra → 400).
 */
import { BadRequestException, Body, Controller, Get, Post, Put, Req, UseGuards } from "@nestjs/common"
import type {
  VitrineWhatsappAlcanceResposta,
  VitrineWhatsappPollResposta,
  VitrineWhatsappQrResposta,
} from "@biblioteca-global/shared"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import type { ApiRequest } from "../../common/types"
import { VitrineClienteWhatsappService } from "./vitrine-cliente-whatsapp.service"

@Controller("vitrine/cliente/whatsapp")
@UseGuards(JwtAuthGuard, ProjectScopeGuard)
export class VitrineClienteWhatsappController {
  constructor(private readonly service: VitrineClienteWhatsappService) {}

  /** Poll do pareamento + alcance do MEU agente (estados do núcleo público). */
  @Get()
  consultar(@Req() request: ApiRequest): Promise<VitrineWhatsappPollResposta> {
    const { usuarioId, emailUsuario } = this.identidade(request)
    return this.service.consultar(usuarioId, emailUsuario)
  }

  /** Gera (ou regera, após expiração) o QR do MEU agente; 'pareado' → 409. */
  @Post("qr")
  gerarQr(@Req() request: ApiRequest): Promise<VitrineWhatsappQrResposta> {
    const { usuarioId, emailUsuario } = this.identidade(request)
    return this.service.gerarQr(usuarioId, emailUsuario)
  }

  /** Define o alcance do MEU agente (todos|whitelist|lista_negra). */
  @Put("alcance")
  definirAlcance(
    @Req() request: ApiRequest,
    @Body() corpo: unknown,
  ): Promise<VitrineWhatsappAlcanceResposta> {
    const { usuarioId, emailUsuario } = this.identidade(request)
    return this.service.definirAlcance(usuarioId, emailUsuario, corpo)
  }

  /** Só lê token+scope (nunca body/query/params) — contrato do `me`. */
  private identidade(request: ApiRequest): { usuarioId: number; emailUsuario: string | null } {
    const usuarioId = request.authClaims?.sub
    if (typeof usuarioId !== "number") {
      throw new BadRequestException("Token sem identificação de usuário")
    }
    return { usuarioId, emailUsuario: request.scope?.usuario.email ?? null }
  }
}
