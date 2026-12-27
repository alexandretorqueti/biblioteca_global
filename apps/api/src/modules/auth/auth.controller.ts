/**
 * AuthController — rotas de autenticação (PoC §6.2).
 * login é pública; select-project/refresh/logout usam o refresh token;
 * me/change-password usam o access token do projeto.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  InternalServerErrorException,
  Patch,
  Post,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common"
import { Throttle } from "@nestjs/throttler"
import type { IaTokenResponse } from "@biblioteca-global/shared"
import {
  perfilAtualizacaoRequestSchema,
  type LoginResponse,
  type MeResponse,
  type PerfilProprioResponse,
  type ProjetoResumo,
  type RefreshResponse,
  type RequestCodeResponse,
  type SelectProjectResponse,
  type SetPasswordResponse,
  type UsuarioAutenticado,
  type VerifyCodeResponse,
} from "@biblioteca-global/shared"
import { CurrentProject, CurrentUser } from "../../common/decorators/current.decorator"
import { Public } from "../../common/decorators/public.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RefreshAuthGuard } from "../../common/guards/refresh-auth.guard"
import type { ApiRequest, ProjectScope } from "../../common/types"
import { AuthService } from "./auth.service"
// DTOs precisam de import de VALOR (não apenas tipo): o ValidationPipe
// resolve a classe em runtime via metadata de parâmetro.
import { ChangePasswordDto } from "./dto/change-password.dto"
import { LoginDto } from "./dto/login.dto"
import { RequestCodeDto } from "./dto/request-code.dto"
import { SelectProjectDto } from "./dto/select-project.dto"
import { TrocarIaTokenDto } from "./dto/trocar-ia-token.dto"
import { SetPasswordDto } from "./dto/set-password.dto"
import { ResetPasswordDto } from "./dto/reset-password.dto"
import { VerifyCodeDto } from "./dto/verify-code.dto"

function sessaoRefreshDe(req: ApiRequest) {
  if (!req.refreshSession) {
    throw new InternalServerErrorException(
      "Sessão de refresh não resolvida — use RefreshAuthGuard antes",
    )
  }
  return req.refreshSession
}

@Controller("auth")
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
  ) {}

  /** Rate limit reforçado no login (anti força bruta — PoC §5.2/§11). */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post("login")
  login(@Body() dto: LoginDto, @Req() req: ApiRequest): Promise<LoginResponse> {
    return this.authService.login(dto, req.ip ?? null)
  }

  @UseGuards(RefreshAuthGuard)
  @Post("select-project")
  selectProject(
    @Req() req: ApiRequest,
    @Body() dto: SelectProjectDto,
    @Res({ passthrough: true }) response: { setHeader(name: string, value: string): void },
  ): Promise<SelectProjectResponse> {
    return this.authService.selectProject(
      sessaoRefreshDe(req).usuarioId,
      dto,
    ).then((result) => {
      response.setHeader(
        "Set-Cookie",
        // TODO(security): adicionar Secure/Domain conforme o domínio final e
        // limpar este cookie explicitamente no logout (demanda registrada).
        `bg_access_token=${encodeURIComponent(result.accessToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=7200`,
      )
      return result
    })
  }

  /** Pedido de código por e-mail — resposta sempre { ok: true } (D4). */
  @Public()
  @Post("request-code")
  requestCode(
    @Body() dto: RequestCodeDto,
    @Req() req: ApiRequest,
  ): Promise<RequestCodeResponse> {
    return this.authService.requestCode(dto, req.ip ?? "")
  }

  /** Valida o código — 1ª vez (token efêmero) ou login completo. */
  @Public()
  @Post("verify-code")
  verifyCode(@Body() dto: VerifyCodeDto, @Req() req: ApiRequest): Promise<VerifyCodeResponse> {
    return this.authService.verifyCode(dto, req.ip ?? null)
  }

  /** Define a senha na 1ª vez (autenticado pelo token efêmero). */
  @Public()
  @Post("set-password")
  setPassword(@Body() dto: SetPasswordDto): Promise<SetPasswordResponse> {
    return this.authService.setPassword(dto)
  }

  @UseGuards(RefreshAuthGuard)
  @Post("refresh")
  refresh(@Req() req: ApiRequest): Promise<RefreshResponse> {
    return this.authService.refresh(sessaoRefreshDe(req).token)
  }

  @UseGuards(RefreshAuthGuard)
  @Post("logout")
  async logout(@Req() req: ApiRequest): Promise<{ ok: boolean }> {
    await this.authService.logout(sessaoRefreshDe(req).token)
    return { ok: true }
  }

  @UseGuards(JwtAuthGuard, ProjectScopeGuard)
  @Get("me")
  me(
    @CurrentUser() usuario: UsuarioAutenticado,
    @CurrentProject() projeto: ProjetoResumo,
  ): MeResponse {
    const scope: ProjectScope = { usuario, projeto }
    return this.authService.me(scope)
  }

  /** Self-service «Meus Dados» — leitura do próprio perfil (id vem do token). */
  @UseGuards(JwtAuthGuard, ProjectScopeGuard)
  @Get("perfil")
  perfil(@CurrentUser() usuario: UsuarioAutenticado): Promise<PerfilProprioResponse> {
    return this.authService.obterPerfil(usuario.id)
  }

  /**
   * Self-service «Meus Dados» — edição limitada a nome/telefone/email
   * (DTO strict do shared; campos fora do DTO → 400). Destinatário sempre
   * o `sub` do token — afetar outro usuário é impossível por esta via.
   */
  @UseGuards(JwtAuthGuard, ProjectScopeGuard)
  @Patch("perfil")
  atualizarPerfil(
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: unknown,
  ): Promise<PerfilProprioResponse> {
    const parsed = perfilAtualizacaoRequestSchema.safeParse(body)
    if (!parsed.success) {
      throw new BadRequestException({
        message: "Dados de perfil inválidos",
        details: parsed.error.issues.map((issue) => ({
          caminho: issue.path.join("."),
          problema: issue.message,
        })),
      })
    }
    return this.authService.atualizarPerfil(usuario.id, parsed.data)
  }

  @UseGuards(JwtAuthGuard, ProjectScopeGuard)
  @Post("change-password")
  async changePassword(
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() dto: ChangePasswordDto,
  ): Promise<{ ok: boolean }> {
    await this.authService.changePassword(usuario.id, dto)
    return { ok: true }
  }

  /**
   * Redefinir/definir senha por código de e-mail (usuário autenticado).
   * Mesma assinatura de guards do change-password; o destinatário é o
   * `sub` do token — o ValidationPipe global barra campos extras
   * (email/usuarioId no body → 400) e o e-mail alvo vem SEMPRE do core.
   */
  @UseGuards(JwtAuthGuard, ProjectScopeGuard)
  @Post("reset-password")
  async resetPassword(
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() dto: ResetPasswordDto,
  ): Promise<{ ok: boolean }> {
    await this.authService.resetPassword(usuario.id, dto)
    return { ok: true }
  }

  @UseGuards(JwtAuthGuard, ProjectScopeGuard)
  @Post("consentimento")
  consentimento(
    @CurrentUser() usuario: UsuarioAutenticado,
    @Req() req: ApiRequest,
  ): Promise<{ ok: true }> {
    return this.authService.registrarConsentimento(usuario.id, req.ip ?? null)
  }

  @UseGuards(JwtAuthGuard, ProjectScopeGuard)
  @Get("consentimento")
  consentimentoStatus(@CurrentUser() usuario: UsuarioAutenticado) {
    return this.authService.statusConsentimento(usuario.id)
  }

  /**
   * POST /auth/ia-token — troca o token estático de env (IA_LOCAL_TOKEN) por
   * um access JWT com escopo de projeto. Pública (o JwtAuthGuard não a
   * intercepta); a validação do Bearer é feita no service com timingSafeEqual.
   */
  @Public()
  @Post("ia-token")
  trocarIaToken(
    @Req() req: ApiRequest,
    @Body() dto: TrocarIaTokenDto,
  ): Promise<IaTokenResponse> {
    return this.authService.trocarIaToken(req.headers.authorization, dto)
  }
}
