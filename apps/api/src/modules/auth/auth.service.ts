/**
 * AuthService — regras de negócio da autenticação (PoC §5).
 * - Login por identificador configurável (argon2id, checagem de ativo).
 * - Refresh token opaco persistido (revogável) + rotação no /refresh.
 * - Access token JWT curto com claims { sub, projetoId, perfil }.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common"
import { JwtService, type JwtSignOptions } from "@nestjs/jwt"
import { randomBytes, createHash } from "node:crypto"
import argon2 from "argon2"
import type {
  LoginResponse,
  MeResponse,
  Perfil,
  PerfilAtualizacaoRequest,
  PerfilProprioResponse,
  RefreshResponse,
  RequestCodeResponse,
  SelectProjectResponse,
  SetPasswordResponse,
  ConsentimentoStatus,
  VerifyCodeResponse,
} from "@biblioteca-global/shared"
import { ehErroDuplicado } from "../../common/erros"
import { EnvService } from "../../config/env.service"
import type { ProjectScope } from "../../common/types"
import {
  AUTH_REPOSITORY,
  toPerfilProprio,
  toUsuarioAutenticado,
  type AuthRepository,
} from "./auth.repository"
import { EmailService } from "./email.service"
import {
  generateCode,
  hashCode,
  isValidEmail,
  safeCompare,
} from "./verification"
import { extractBearer } from "../../common/bearer"
import type { IaTokenResponse } from "@biblioteca-global/shared"
import type { TrocarIaTokenDto } from "./dto/trocar-ia-token.dto"
import type { LoginDto } from "./dto/login.dto"
import type { SelectProjectDto } from "./dto/select-project.dto"
import type { ChangePasswordDto } from "./dto/change-password.dto"
import type { RequestCodeDto } from "./dto/request-code.dto"
import type { VerifyCodeDto } from "./dto/verify-code.dto"
import type { SetPasswordDto } from "./dto/set-password.dto"
import type { ResetPasswordDto } from "./dto/reset-password.dto"

/** Mensagens estáticas da troca de token da IA — sem oráculo sobre o motivo. */
const MENSAGEM_IA_FEATURE_DESLIGADA =
  "Autenticação por token de IA indisponível neste ambiente"
const MENSAGEM_IA_CREDENCIAL_INVALIDA = "Credencial de IA inválida"
const MENSAGEM_IA_PROJETO_INDISPONIVEL =
  "Projeto indisponível para autenticação por token de IA"

/** Username do usuário virtual criado pelo seed (tarefa task-p1-1368, S2). */
const USERNAME_IA_LOCAL_VIRTUAL = "ia-local"

/** `exp` do JWT → ISO 8601; ausente/ilegível → null não é permitido no tipo,
 * então cai no fallback conservador derivado do TTL configurado. */
function instanteExpiracaoDoJwt(token: string): string {
  const partes = token.split(".")
  if (partes.length === 3) {
    try {
      const payload = JSON.parse(
        Buffer.from(partes[1]!, "base64url").toString("utf8"),
      ) as { exp?: unknown }
      if (typeof payload.exp === "number") {
        return new Date(payload.exp * 1000).toISOString()
      }
    } catch {
      // Payload ilegível — segue para o fallback abaixo.
    }
  }
  // Fallback: nunca acontece com assinatura HS local, mas evita crash:
  // agora + TTL padrão do fluxo atual (2h).
  return new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
}

const CREDENCIAIS_INVALIDAS = "Credenciais inválidas"
const CODIGO_INVALIDO = "Código inválido ou expirado"
const VERSAO_POLITICA_ATUAL = "1.0"
const VIGENCIA_POLITICA = new Date("2026-09-01T00:00:00.000Z")

export interface AccessTokenClaims {
  sub: number
  projetoId: number
  perfil: Perfil
}

@Injectable()
export class AuthService {
  // @Inject explícito em tudo: DI não depende de emitDecoratorMetadata
  // (tsx/esbuild não emite design:paramtypes).
  constructor(
    @Inject(AUTH_REPOSITORY) private readonly repo: AuthRepository,
    @Inject(JwtService) private readonly jwt: JwtService,
    @Inject(EnvService) private readonly env: EnvService,
    @Inject(EmailService) private readonly email: EmailService,
  ) {}

  // ── Auth por código (passwordless — auth única) ──────────────────────

  /**
   * Rate-limit do request-code em memória (3/15 min por e-mail+IP,
   * configurável por env). Suficiente para a plataforma atual (um processo);
   * multi-instância exigiria store compartilhado.
   */
  private readonly pedidosCodigo = new Map<
    string,
    { count: number; janelaInicio: number }
  >()

  private chaveRateLimit(email: string, ip: string): string {
    return email.toLowerCase() + "|" + ip
  }

  private permitidoPedirCodigo(chave: string): boolean {
    const agora = Date.now()
    const atual = this.pedidosCodigo.get(chave)
    if (!atual || agora - atual.janelaInicio >= this.env.authRateLimitWindowMs) {
      return true
    }
    return atual.count < this.env.authRateLimitMax
  }

  private registrarPedidoCodigo(chave: string): void {
    const agora = Date.now()
    const atual = this.pedidosCodigo.get(chave)
    if (!atual || agora - atual.janelaInicio >= this.env.authRateLimitWindowMs) {
      this.pedidosCodigo.set(chave, { count: 1, janelaInicio: agora })
    } else {
      atual.count += 1
    }
  }

  /**
   * Pede um código por e-mail. Resposta SEMPRE { ok: true } — e-mail
   * inválido, inexistente ou rate-limited não revelam nada (D4).
   */
  async requestCode(dto: RequestCodeDto, ip: string): Promise<RequestCodeResponse> {
    const email = dto.email.trim().toLowerCase()
    if (!isValidEmail(email)) {
      return { ok: true }
    }
    const chave = this.chaveRateLimit(email, ip)
    if (!this.permitidoPedirCodigo(chave)) {
      return { ok: true }
    }
    this.registrarPedidoCodigo(chave)

    const usuario = await this.repo.findUsuarioByIdentifier("email", email)
    if (!usuario || !usuario.ativo) {
      // Mesma resposta — nada revelado.
      return { ok: true }
    }

    const codigo = generateCode()
    const expiresAt = new Date(Date.now() + this.env.authCodeTtlMs)
    await this.repo.createEmailVerification({
      email,
      codeHash: hashCode(codigo, email, this.env.authCodeSecret),
      expiresAt,
    })
    await this.email.sendVerificationEmail({ to: email, code: codigo })
    return { ok: true }
  }

  /**
   * Valida o código (HMAC + TTL + tentativas).
   * - Sem senha (conta provisionada): token efêmero p/ set-password.
   * - Com senha: login completo (mesmo formato do login por senha).
   */
  async verifyCode(dto: VerifyCodeDto, ip: string | null = null): Promise<VerifyCodeResponse> {
    const email = dto.email.trim().toLowerCase()
    const linha = await this.repo.getActiveEmailVerification(email)
    if (!linha) {
      throw new UnauthorizedException(CODIGO_INVALIDO)
    }

    const hash = hashCode(dto.code, email, this.env.authCodeSecret)
    if (!safeCompare(hash, linha.codeHash)) {
      await this.repo.incrementVerificationAttempts(linha.id)
      // Estourou o máximo de tentativas → invalida o código.
      if (linha.attempts + 1 >= this.env.authMaxAttempts) {
        await this.repo.markVerificationUsed(linha.id)
      }
      throw new UnauthorizedException(CODIGO_INVALIDO)
    }

    const usuario = await this.repo.findUsuarioByIdentifier("email", email)
    if (!usuario || !usuario.ativo) {
      throw new UnauthorizedException(CODIGO_INVALIDO)
    }

    await this.validarConsentimento(usuario, dto.consentimentoAceito, ip)

    // Marcar como usado SÓ após o aceite: falha de consentimento não deve
    // queimar o código — o usuário reenvia validando o mesmo código.
    await this.repo.markVerificationUsed(linha.id)

    if (!usuario.passwordHash) {
      await this.repo.registrarLogLogin({
        usuarioId: usuario.id,
        email,
        metodo: "codigo_email",
        codigo: dto.code,
        ip,
      })
      const verificationToken = await this.jwt.signAsync(
        { sub: usuario.id },
        {
          expiresIn: this.env.authVerifyTokenTtl as JwtSignOptions["expiresIn"],
        },
      )
      return { primeiraVez: true, verificationToken }
    }

    const refreshToken = await this.issueRefreshToken(usuario.id)
    await this.repo.registrarLogLogin({
      usuarioId: usuario.id,
      email,
      metodo: "codigo_email",
      codigo: dto.code,
      ip,
    })
    const projetos = await this.repo.listProjetosDoUsuario(usuario.id)
    return {
      primeiraVez: false,
      refreshToken,
      usuario: toUsuarioAutenticado(usuario),
      projetos,
    }
  }

  /**
   * Define a senha na 1ª vez. Autenticado pelo token efêmero (JWT curto
   * assinado com JWT_SECRET, claim { sub }) emitido no verify-code.
   */
  async setPassword(dto: SetPasswordDto): Promise<SetPasswordResponse> {
    let claims: { sub: number }
    try {
      claims = await this.jwt.verifyAsync<{ sub: number }>(dto.verificationToken)
    } catch {
      throw new UnauthorizedException(
        "Token de verificação inválido ou expirado",
      )
    }
    const usuario = await this.repo.findUsuarioById(claims.sub)
    if (!usuario || !usuario.ativo) {
      throw new UnauthorizedException(CODIGO_INVALIDO)
    }
    const novoHash = await argon2.hash(dto.novaSenha, {
      type: argon2.argon2id,
    })
    await this.repo.updatePasswordHash(usuario.id, novoHash)
    return { ok: true }
  }

  async login(dto: LoginDto, ip: string | null = null): Promise<LoginResponse> {
    const usuario = await this.repo.findUsuarioByIdentifier(
      dto.identifierType,
      dto.identifier,
    )
    // Mensagem única para usuário inexistente/inativo/senha errada —
    // não revela qual conta existe.
    if (!usuario || !usuario.ativo) {
      throw new UnauthorizedException(CREDENCIAIS_INVALIDAS)
    }
    // Conta sem senha (provisionada para entrar por código) não loga por senha.
    if (!usuario.passwordHash) {
      throw new UnauthorizedException(CREDENCIAIS_INVALIDAS)
    }
    const senhaOk = await argon2.verify(usuario.passwordHash, dto.password)
    if (!senhaOk) {
      throw new UnauthorizedException(CREDENCIAIS_INVALIDAS)
    }

    await this.validarConsentimento(usuario, dto.consentimentoAceito, ip)

    const refreshToken = await this.issueRefreshToken(usuario.id)
    await this.repo.registrarLogLogin({
      usuarioId: usuario.id,
      email: usuario.email ?? dto.identifier,
      metodo: "senha",
      codigo: null,
      ip,
    })
    const projetos = await this.repo.listProjetosDoUsuario(usuario.id)
    return {
      refreshToken,
      usuario: toUsuarioAutenticado(usuario),
      projetos,
    }
  }

  async registrarConsentimento(usuarioId: number, ip: string | null): Promise<{ ok: true }> {
    const usuario = await this.repo.findUsuarioById(usuarioId)
    if (!usuario || !usuario.ativo) {
      throw new UnauthorizedException(CREDENCIAIS_INVALIDAS)
    }
    await this.repo.registrarConsentimento({
      usuarioId,
      versaoPolitica: VERSAO_POLITICA_ATUAL,
      ip,
    })
    return { ok: true }
  }

  async statusConsentimento(usuarioId: number): Promise<ConsentimentoStatus> {
    const consentimento = await this.repo.findConsentimentoAtual(usuarioId)
    return {
      aceito: consentimento !== undefined,
      versao_politica: consentimento?.versaoPolitica ?? null,
      data: consentimento?.data.toISOString() ?? null,
    }
  }

  private async validarConsentimento(
    usuario: { id: number; createdAt: Date },
    aceito: boolean | undefined,
    ip: string | null,
  ): Promise<void> {
    const atual = await this.repo.findConsentimentoAtual(usuario.id)
    if (aceito === true && !atual) {
      await this.repo.registrarConsentimento({
        usuarioId: usuario.id,
        versaoPolitica: VERSAO_POLITICA_ATUAL,
        ip,
      })
      return
    }
    if (!atual && usuario.createdAt >= VIGENCIA_POLITICA && aceito !== true) {
      throw new BadRequestException(
        "É necessário aceitar a Política de Privacidade para entrar",
      )
    }
  }

  async selectProject(
    usuarioId: number,
    dto: SelectProjectDto,
  ): Promise<SelectProjectResponse> {
    const projeto = await this.repo.findProjetoAtivo(dto.projetoId)
    if (!projeto) {
      throw new NotFoundException("Projeto não encontrado")
    }
    const perfil = await this.repo.findPerfilNoProjeto(usuarioId, projeto.id)
    if (!perfil) {
      throw new ForbiddenException("Usuário não pertence ao projeto")
    }
    const accessToken = await this.signAccessToken({
      sub: usuarioId,
      projetoId: projeto.id,
      perfil,
    })
    return {
      accessToken,
      projeto: { ...projeto, perfil },
    }
  }

  /** Rotaciona: revoga o refresh apresentado e emite um novo. */
  async refresh(token: string): Promise<RefreshResponse> {
    const sessao = await this.validateRefreshToken(token)
    await this.repo.revokeRefreshToken(sessao.tokenId)
    const usuario = await this.repo.findUsuarioById(sessao.usuarioId)
    // validateRefreshToken já valida a existência e atividade do usuário;
    // a guarda abaixo mantém o contrato seguro caso essa implementação mude.
    if (!usuario || !usuario.ativo) {
      throw new UnauthorizedException("Usuário não encontrado ou inativo")
    }
    const refreshToken = await this.issueRefreshToken(sessao.usuarioId)
    const projetos = await this.repo.listProjetosDoUsuario(sessao.usuarioId)
    return { refreshToken, usuario: toUsuarioAutenticado(usuario), projetos }
  }

  async logout(token: string): Promise<void> {
    const sessao = await this.validateRefreshToken(token)
    await this.repo.revokeRefreshToken(sessao.tokenId)
  }

  async changePassword(
    usuarioId: number,
    dto: ChangePasswordDto,
  ): Promise<void> {
    const usuario = await this.repo.findUsuarioById(usuarioId)
    if (!usuario || !usuario.ativo) {
      throw new UnauthorizedException(CREDENCIAIS_INVALIDAS)
    }
    // Sem senha definida não há senha atual para conferir — usa o fluxo de código.
    if (!usuario.passwordHash) {
      throw new BadRequestException("Senha atual incorreta")
    }
    const senhaAtualOk = await argon2.verify(
      usuario.passwordHash,
      dto.senhaAtual,
    )
    if (!senhaAtualOk) {
      throw new BadRequestException("Senha atual incorreta")
    }
    const novoHash = await argon2.hash(dto.novaSenha, {
      type: argon2.argon2id,
    })
    await this.repo.updatePasswordHash(usuarioId, novoHash)
  }

  /**
   * Redefine (ou define, em conta sem senha) a senha do usuário
   * AUTENTICADO com código de e-mail — POST /auth/reset-password.
   * - O e-mail é resolvido SEMPRE no core pelo `sub` do token
   *   (nunca da requisição); sem e-mail cadastrado não há código válido.
   * - Validação do código reusa a infra de email_verification
   *   (HMAC + TTL + tentativas; estouro invalida — mesmo padrão do
   *   verify-code). Rate-limit de envio é o do POST /auth/request-code.
   * - Funciona tanto para redefinir senha existente quanto para definir a
   *   primeira (contas provisionadas sem senha).
   * - markVerificationUsed somente após o sucesso na gravação do hash.
   */
  async resetPassword(
    usuarioId: number,
    dto: ResetPasswordDto,
  ): Promise<{ ok: true }> {
    const usuario = await this.repo.findUsuarioById(usuarioId)
    if (!usuario || !usuario.ativo) {
      throw new UnauthorizedException(CODIGO_INVALIDO)
    }
    const email = (usuario.email ?? "").trim().toLowerCase()
    if (!email) {
      // Sem e-mail não há como emitir/validar código — mesma resposta
      // genérica; nada é revelado sobre o cadastro (D4).
      throw new UnauthorizedException(CODIGO_INVALIDO)
    }

    const linha = await this.repo.getActiveEmailVerification(email)
    if (!linha) {
      throw new UnauthorizedException(CODIGO_INVALIDO)
    }

    const hash = hashCode(dto.codigo, email, this.env.authCodeSecret)
    if (!safeCompare(hash, linha.codeHash)) {
      await this.repo.incrementVerificationAttempts(linha.id)
      // Estourou o máximo de tentativas → invalida o código.
      if (linha.attempts + 1 >= this.env.authMaxAttempts) {
        await this.repo.markVerificationUsed(linha.id)
      }
      throw new UnauthorizedException(CODIGO_INVALIDO)
    }

    const novoHash = await argon2.hash(dto.novaSenha, {
      type: argon2.argon2id,
    })
    await this.repo.updatePasswordHash(usuario.id, novoHash)
    await this.repo.markVerificationUsed(linha.id)
    return { ok: true }
  }

  me(scope: ProjectScope): MeResponse {
    return {
      usuario: scope.usuario,
      projeto: scope.projeto,
      perfil: scope.projeto.perfil,
    }
  }

  // ── Self-service «Meus Dados» (GET/PATCH /auth/perfil) ────────────────

  /** Perfil próprio do usuário autenticado — id vem SEMPRE do token (sub). */
  async obterPerfil(usuarioId: number): Promise<PerfilProprioResponse> {
    const usuario = await this.repo.findUsuarioById(usuarioId)
    if (!usuario || !usuario.ativo) {
      throw new UnauthorizedException("Usuário não encontrado ou inativo")
    }
    return toPerfilProprio(usuario)
  }

  /**
   * Edição do próprio perfil — somente nome/telefone/email (DTO strict em
   * shared). Senha, cpf, ativo, perfil e id não existem na superfície de
   * escrita. Unicidade de e-mail validada contra core.usuarios; o índice
   * único protege contra corrida (ER_DUP_ENTRY → 409).
   */
  async atualizarPerfil(
    usuarioId: number,
    dados: PerfilAtualizacaoRequest,
  ): Promise<PerfilProprioResponse> {
    const usuario = await this.repo.findUsuarioById(usuarioId)
    if (!usuario || !usuario.ativo) {
      throw new UnauthorizedException("Usuário não encontrado ou inativo")
    }

    const campos: Partial<{ nome: string; email: string; telefone: string }> =
      {}
    if (dados.nome !== undefined) campos.nome = dados.nome
    if (dados.telefone !== undefined) campos.telefone = dados.telefone
    if (dados.email !== undefined && dados.email !== usuario.email) {
      const dono = await this.repo.findUsuarioByIdentifier("email", dados.email)
      if (dono && dono.id !== usuarioId) {
        throw new ConflictException("E-mail já cadastrado")
      }
      campos.email = dados.email
    }

    if (Object.keys(campos).length > 0) {
      try {
        await this.repo.updateUsuarioPerfil(usuarioId, campos)
      } catch (erro: unknown) {
        if (ehErroDuplicado(erro)) {
          throw new ConflictException("Identificador já cadastrado")
        }
        throw erro
      }
    }

    return this.obterPerfil(usuarioId)
  }

  async signAccessToken(claims: AccessTokenClaims): Promise<string> {
    const expiresIn =
      this.env.jwtAccessExpiration as JwtSignOptions["expiresIn"]
    return this.jwt.signAsync(
      { sub: claims.sub, projetoId: claims.projetoId, perfil: claims.perfil },
      { expiresIn },
    )
  }

  async issueRefreshToken(usuarioId: number): Promise<string> {
    const token = randomBytes(48).toString("base64url")
    const tokenHash = createHash("sha256").update(token).digest("hex")
    const ttlMs = this.env.refreshTokenTtlDays * 24 * 60 * 60 * 1000
    await this.repo.createRefreshToken({
      usuarioId,
      tokenHash,
      expiresAt: new Date(Date.now() + ttlMs),
    })
    return token
  }

  async validateRefreshToken(
    token: string,
  ): Promise<{ tokenId: number; usuarioId: number }> {
    const tokenHash = createHash("sha256").update(token).digest("hex")
    const linha = await this.repo.findRefreshTokenByHash(tokenHash)
    if (!linha || linha.revoked || linha.expiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException("Refresh token inválido ou expirado")
    }
    const usuario = await this.repo.findUsuarioById(linha.usuarioId)
    if (!usuario || !usuario.ativo) {
      throw new UnauthorizedException("Usuário não encontrado ou inativo")
    }
    return { tokenId: linha.id, usuarioId: linha.usuarioId }
  }

  // ── Token de acesso para IA (tarefa task-p1-1368, subtarefa 3) ───────────

  /**
   * POST /auth/ia-token — troca o token estático `IA_LOCAL_TOKEN` por um
   * access JWT com escopo de projeto. Mensagens ESTÁTICAS em todos os ramos:
   * nenhuma resposta distingue token errado de projeto inexistente/inativo/
   * fora da allowlist (sem oráculo), e o valor do token jamais ecoa.
   */
  async trocarIaToken(
    authorizationHeader: string | string[] | undefined,
    dto: TrocarIaTokenDto,
  ): Promise<IaTokenResponse> {
    // Fail-closed: sem a env configurada a feature está desligada.
    const esperado = this.env.iaLocalToken
    if (esperado == null) {
      throw new ForbiddenException(MENSAGEM_IA_FEATURE_DESLIGADA)
    }

    const enviado = extractBearer(authorizationHeader)
    if (!enviado || !safeCompare(enviado, esperado)) {
      throw new UnauthorizedException(MENSAGEM_IA_CREDENCIAL_INVALIDA)
    }

    // Usuário virtual 'ia-local' criado pelo seed (subtarefa 2). Sem ele não
    // há como emitir claims { sub } — mesma mensagem estática do ramo acima
    // para não revelar qual condição falhou.
    const iaLocal = await this.repo.findUsuarioByIdentifier("username", USERNAME_IA_LOCAL_VIRTUAL)
    if (!iaLocal || !iaLocal.ativo) {
      throw new UnauthorizedException(MENSAGEM_IA_CREDENCIAL_INVALIDA)
    }

    const projeto = await this.repo.findProjetoAtivoPorSlug(dto.projetoSlug.trim())
    const permitidos = this.env.iaProjetosPermitidos
    if (
      !projeto ||
      (permitidos.length > 0 && !permitidos.includes(projeto.slug))
    ) {
      // Inexistente, inativo ou fora de IA_PROJETOS_PERMITIDOS: indistinguíveis.
      throw new NotFoundException(MENSAGEM_IA_PROJETO_INDISPONIVEL)
    }

    // Vínculo pivot idempotente — re-trocas não duplicam e o ProjectScopeGuard
    // passa a resolver o escopo imediatamente após a troca.
    await this.repo.garantirVinculoAdmin(iaLocal.id, projeto.id)

    const accessToken = await this.signAccessToken({
      sub: iaLocal.id,
      projetoId: projeto.id,
      perfil: "admin",
    })

    return {
      accessToken,
      tokenType: "Bearer",
      expiraEm: instanteExpiracaoDoJwt(accessToken),
      projeto: { id: projeto.id, slug: projeto.slug, nome: projeto.nome },
    }
  }
}
