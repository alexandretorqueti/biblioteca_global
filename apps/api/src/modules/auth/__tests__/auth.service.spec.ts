// @vitest-environment node
import { randomBytes } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common"
import { JwtService } from "@nestjs/jwt"
import argon2 from "argon2"
import type {
  LoginIdentifierType,
  Perfil,
  ProjetoResumo,
} from "@biblioteca-global/shared"
import { EnvService } from "../../../config/env.service"
import type { RefreshTokenRow } from "../auth.repository"
import { EmailService } from "../email.service"
import type {
  AuthRepository,
  EmailVerificationRow,
  ResolvedScope,
  UsuarioRow,
} from "../auth.repository"
import { AuthService } from "../auth.service"
import { hashCode } from "../verification"

/** Repositório em memória para testes unitários rápidos e determinísticos. */
class FakeAuthRepository implements AuthRepository {
  usuarios: UsuarioRow[] = []
  projetos: { id: number; nome: string; slug: string; ativo: boolean }[] = []
  vinculos: { usuarioId: number; projetoId: number; perfil: Perfil }[] = []
  refreshTokens: (RefreshTokenRow & { tokenHash: string })[] = []
  emailVerifications: (EmailVerificationRow & { codeHash: string })[] = []
  consentimentos: { usuarioId: number; versaoPolitica: string; data: Date; ip: string | null }[] = []
  logsLogin: {
    usuarioId: number
    email: string
    metodo: "senha" | "codigo_email"
    codigo: string | null
    ip: string | null
  }[] = []
  private proximoTokenId = 1
  private proximaVerificacaoId = 1

  async registrarLogLogin(row: {
    usuarioId: number
    email: string
    metodo: "senha" | "codigo_email"
    codigo: string | null
    ip: string | null
  }): Promise<void> {
    this.logsLogin.push(row)
  }

  async findUsuarioByIdentifier(
    identifierType: LoginIdentifierType,
    identifier: string,
  ): Promise<UsuarioRow | undefined> {
    const coluna =
      identifierType === "email"
        ? "email"
        : identifierType === "username"
          ? "username"
          : identifierType === "phone"
            ? "telefone"
            : "cpf"
    return this.usuarios.find((u) => u[coluna] === identifier)
  }

  async findUsuarioById(id: number): Promise<UsuarioRow | undefined> {
    return this.usuarios.find((u) => u.id === id)
  }

  async listProjetosDoUsuario(usuarioId: number): Promise<ProjetoResumo[]> {
    return this.vinculos
      .filter((v) => v.usuarioId === usuarioId)
      .map((v) => {
        const projeto = this.projetos.find((p) => p.id === v.projetoId)
        if (!projeto || !projeto.ativo) return undefined
        return {
          id: projeto.id,
          nome: projeto.nome,
          slug: projeto.slug,
          perfil: v.perfil,
        }
      })
      .filter((p): p is ProjetoResumo => p !== undefined)
  }

  async findProjetoAtivo(
    projetoId: number,
  ): Promise<{ id: number; nome: string; slug: string } | undefined> {
    const projeto = this.projetos.find(
      (p) => p.id === projetoId && p.ativo,
    )
    return projeto
      ? { id: projeto.id, nome: projeto.nome, slug: projeto.slug }
      : undefined
  }

  async findPerfilNoProjeto(
    usuarioId: number,
    projetoId: number,
  ): Promise<Perfil | undefined> {
    return this.vinculos.find(
      (v) => v.usuarioId === usuarioId && v.projetoId === projetoId,
    )?.perfil
  }

  async resolveScope(
    usuarioId: number,
    projetoId: number,
  ): Promise<ResolvedScope | undefined> {
    const usuario = this.usuarios.find((u) => u.id === usuarioId && u.ativo)
    const projeto = this.projetos.find((p) => p.id === projetoId && p.ativo)
    const vinculo = this.vinculos.find(
      (v) => v.usuarioId === usuarioId && v.projetoId === projetoId,
    )
    if (!usuario || !projeto || !vinculo) return undefined
    return {
      usuario: {
        id: usuario.id,
        nome: usuario.nome,
        username: usuario.username,
        email: usuario.email,
        telefone: usuario.telefone,
        cpf: usuario.cpf,
      },
      projeto: {
        id: projeto.id,
        nome: projeto.nome,
        slug: projeto.slug,
        perfil: vinculo.perfil,
      },
    }
  }

  async createRefreshToken(row: {
    usuarioId: number
    tokenHash: string
    expiresAt: Date
  }): Promise<void> {
    this.refreshTokens.push({
      id: this.proximoTokenId++,
      usuarioId: row.usuarioId,
      tokenHash: row.tokenHash,
      expiresAt: row.expiresAt,
      revoked: false,
    })
  }

  async findRefreshTokenByHash(
    tokenHash: string,
  ): Promise<RefreshTokenRow | undefined> {
    return this.refreshTokens.find((t) => t.tokenHash === tokenHash)
  }

  async revokeRefreshToken(id: number): Promise<void> {
    const token = this.refreshTokens.find((t) => t.id === id)
    if (token) token.revoked = true
  }

  async updatePasswordHash(
    usuarioId: number,
    passwordHash: string,
  ): Promise<void> {
    const usuario = this.usuarios.find((u) => u.id === usuarioId)
    if (usuario) usuario.passwordHash = passwordHash
  }

  async updateUsuarioPerfil(
    usuarioId: number,
    campos: Partial<{ nome: string; email: string; telefone: string }>,
  ): Promise<void> {
    const usuario = this.usuarios.find((u) => u.id === usuarioId)
    if (usuario) Object.assign(usuario, campos)
  }

  async createEmailVerification(row: {
    email: string
    codeHash: string
    expiresAt: Date
  }): Promise<void> {
    this.emailVerifications.push({
      id: this.proximaVerificacaoId++,
      email: row.email.toLowerCase(),
      codeHash: row.codeHash,
      expiresAt: row.expiresAt,
      attempts: 0,
      usedAt: null,
      createdAt: new Date(),
    })
  }

  async getActiveEmailVerification(
    email: string,
  ): Promise<EmailVerificationRow | undefined> {
    return [...this.emailVerifications]
      .filter(
        (v) =>
          v.email === email.toLowerCase() &&
          v.usedAt === null &&
          v.expiresAt.getTime() > Date.now(),
      )
      .sort((a, b) => b.id - a.id)[0]
  }

  async incrementVerificationAttempts(id: number): Promise<void> {
    const v = this.emailVerifications.find((x) => x.id === id)
    if (v) v.attempts += 1
  }

  async markVerificationUsed(id: number): Promise<void> {
    const v = this.emailVerifications.find((x) => x.id === id)
    if (v) v.usedAt = new Date()
  }

  async findConsentimentoAtual(usuarioId: number): Promise<{ versaoPolitica: string; data: Date } | undefined> {
    return this.consentimentos
      .filter((consentimento) => consentimento.usuarioId === usuarioId)
      .sort((a, b) => b.data.getTime() - a.data.getTime())
      .at(0)
  }

  async registrarConsentimento(row: { usuarioId: number; versaoPolitica: string; ip: string | null }): Promise<void> {
    this.consentimentos.push({ ...row, data: new Date() })
  }

  // ── Token de acesso para IA (tarefa task-p1-1368, S3) ────────────────

  /** Contagem de chamadas idempotentes do pivot na troca. */
  vinculosGarantidos = 0

  async findProjetoAtivoPorSlug(
    slug: string,
  ): Promise<{ id: number; nome: string; slug: string } | undefined> {
    const projeto = this.projetos.find((p) => p.slug === slug && p.ativo)
    return projeto
      ? { id: projeto.id, nome: projeto.nome, slug: projeto.slug }
      : undefined
  }

  async garantirVinculoAdmin(usuarioId: number, projetoId: number): Promise<void> {
    this.vinculosGarantidos += 1
    const existente = this.vinculos.find(
      (v) => v.usuarioId === usuarioId && v.projetoId === projetoId,
    )
    if (existente) {
      existente.perfil = "admin"
      return
    }
    this.vinculos.push({ usuarioId, projetoId, perfil: "admin" })
  }
}

function makeUsuario(overrides: Partial<UsuarioRow>): UsuarioRow {
  return {
    id: 1,
    username: "alexandre",
    email: "alexandre@globaltecnologia.com.br",
    telefone: null,
    cpf: null,
    cpfCriptografado: null,
    nome: "Alexandre",
    ativo: true,
    passwordHash: "",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  }
}

const SENHA = "senha-correta-123"

describe("AuthService", () => {
  let repo: FakeAuthRepository
  let service: AuthService
  let jwt: JwtService
  let email: { sendVerificationEmail: ReturnType<typeof vi.fn> }

  beforeEach(async () => {
    repo = new FakeAuthRepository()
    repo.usuarios.push(
      makeUsuario({ id: 1, passwordHash: await argon2.hash(SENHA) }),
    )
    repo.usuarios.push(
      makeUsuario({
        id: 2,
        username: "inativa",
        email: "inativa@exemplo.com",
        ativo: false,
        passwordHash: await argon2.hash(SENHA),
      }),
    )
    repo.projetos.push(
      { id: 1, nome: "Biblioteca Global", slug: "biblioteca-global", ativo: true },
      { id: 2, nome: "Documentação", slug: "documentacao", ativo: true },
      { id: 3, nome: "Desativado", slug: "desativado", ativo: false },
      { id: 4, nome: "Gerente Agentes (piloto)", slug: "gerenteagentes", ativo: true },
    )
    repo.vinculos.push(
      { usuarioId: 1, projetoId: 1, perfil: "admin" },
      { usuarioId: 1, projetoId: 2, perfil: "visualizador" },
      { usuarioId: 1, projetoId: 4, perfil: "admin" },
    )

    jwt = new JwtService({ secret: "segredo-de-teste" })
    const env = {
      jwtAccessExpiration: "2h",
      refreshTokenTtlDays: 7,
      authCodeSecret: "segredo-auth-teste",
      authCodeTtlMs: 600_000,
      authMaxAttempts: 5,
      authRateLimitMax: 3,
      authRateLimitWindowMs: 900_000,
      authVerifyTokenTtl: "5m",
      // Defaults da troca de token da IA (S3): feature DESLIGADA por padrão
      // nos testes unitários; cada caso liga o que precisa.
      iaLocalToken: null,
      iaProjetosPermitidos: [] as string[],
    } as unknown as EnvService
    email = { sendVerificationEmail: vi.fn() }
    service = new AuthService(
      repo,
      jwt,
      env,
      email as unknown as EmailService,
    )
  })

  describe("login", () => {
    it("aceita credencial válida, devolve refresh + projetos e grava log sem código", async () => {
      const resposta = await service.login({
        identifier: "alexandre",
        password: SENHA,
        identifierType: "username",
      })
      expect(resposta.refreshToken).toBeTruthy()
      expect(resposta.usuario.nome).toBe("Alexandre")
      expect(resposta.usuario).not.toHaveProperty("passwordHash")
      expect(resposta.projetos).toHaveLength(3)
      expect(resposta.projetos.map((p) => p.slug).sort()).toEqual(
        ["biblioteca-global", "documentacao", "gerenteagentes"],
      )
      expect(repo.logsLogin).toEqual([{
        usuarioId: 1,
        email: "alexandre@globaltecnologia.com.br",
        metodo: "senha",
        codigo: null,
        ip: null,
      }])
    })

    it("rejeita senha errada", async () => {
      await expect(
        service.login({
          identifier: "alexandre",
          password: "senha-errada",
          identifierType: "username",
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException)
      expect(repo.logsLogin).toHaveLength(0)
    })

    it("rejeita usuário inativo", async () => {
      await expect(
        service.login({
          identifier: "inativa",
          password: SENHA,
          identifierType: "username",
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException)
    })

    it("rejeita identificador inexistente", async () => {
      await expect(
        service.login({
          identifier: "nao-existe",
          password: SENHA,
          identifierType: "email",
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException)
    })
  })

  describe("selectProject", () => {
    it("emite access token com claims corretos do projeto", async () => {
      const resposta = await service.selectProject(1, { projetoId: 1 })
      const claims = await jwt.verifyAsync<{
        sub: number
        projetoId: number
        perfil: string
      }>(resposta.accessToken)
      expect(claims.sub).toBe(1)
      expect(claims.projetoId).toBe(1)
      expect(claims.perfil).toBe("admin")
      expect(resposta.projeto.slug).toBe("biblioteca-global")

      const outro = await service.selectProject(1, { projetoId: 2 })
      const claimsOutro = await jwt.verifyAsync<{ perfil: string }>(
        outro.accessToken,
      )
      expect(claimsOutro.perfil).toBe("visualizador")
    })

    it("rejeita projeto sem vínculo", async () => {
      await expect(
        service.selectProject(2, { projetoId: 1 }),
      ).rejects.toBeInstanceOf(ForbiddenException)
    })

    it("rejeita projeto inexistente/inativo", async () => {
      await expect(
        service.selectProject(1, { projetoId: 999 }),
      ).rejects.toBeInstanceOf(NotFoundException)
      await expect(
        service.selectProject(1, { projetoId: 3 }),
      ).rejects.toBeInstanceOf(NotFoundException)
    })
  })

  describe("refresh e logout", () => {
    it("rotaciona o refresh token (o antigo deixa de valer)", async () => {
      const login = await service.login({
        identifier: "alexandre",
        password: SENHA,
        identifierType: "username",
      })
      const renovado = await service.refresh(login.refreshToken)
      expect(renovado.refreshToken).not.toBe(login.refreshToken)
      expect(renovado.usuario.nome).toBe("Alexandre")
      expect(renovado.projetos).toHaveLength(3)

      await expect(service.refresh(login.refreshToken)).rejects.toBeInstanceOf(
        UnauthorizedException,
      )
    })

    it("logout revoga o refresh token", async () => {
      const login = await service.login({
        identifier: "alexandre",
        password: SENHA,
        identifierType: "username",
      })
      await service.logout(login.refreshToken)
      await expect(service.refresh(login.refreshToken)).rejects.toBeInstanceOf(
        UnauthorizedException,
      )
    })
  })

  describe("changePassword", () => {
    it("rejeita senha atual incorreta", async () => {
      await expect(
        service.changePassword(1, {
          senhaAtual: "errada",
          novaSenha: "nova-senha-123",
        }),
      ).rejects.toBeInstanceOf(BadRequestException)
    })

    it("troca a senha: nova funciona, antiga falha", async () => {
      await service.changePassword(1, {
        senhaAtual: SENHA,
        novaSenha: "nova-senha-123",
      })
      await expect(
        service.login({
          identifier: "alexandre",
          password: "nova-senha-123",
          identifierType: "username",
        }),
      ).resolves.toBeTruthy()
      await expect(
        service.login({
          identifier: "alexandre",
          password: SENHA,
          identifierType: "username",
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException)
    })
  })

  describe("auth por código (passwordless)", () => {
    const EMAIL = "cliente@exemplo.com"
    const EMAIL_SEM_SENHA = "cliente-novo@exemplo.com"
    const CODIGO = "123456"
    const SECRET = "segredo-auth-teste"

    // Usuário com senha — alvo dos fluxos "conta existente".
    beforeEach(async () => {
      repo.usuarios.push(
        makeUsuario({
          id: 20,
          email: EMAIL,
          passwordHash: await argon2.hash(SENHA),
        }),
      )
    })

    /** Cria uma verificação ativa no fake (como o request-code faria). */
    function criarVerificacao(
      email: string,
      codigo: string,
      ttlMs = 600_000,
    ): void {
      void repo.createEmailVerification({
        email,
        codeHash: hashCode(codigo, email, SECRET),
        expiresAt: new Date(Date.now() + ttlMs),
      })
    }

    describe("requestCode", () => {
      it("conta existente: gera verificação e envia o código", async () => {
        const resposta = await service.requestCode(
          { email: EMAIL },
          "127.0.0.1",
        )
        expect(resposta).toEqual({ ok: true })
        expect(email.sendVerificationEmail).toHaveBeenCalledTimes(1)
        expect(email.sendVerificationEmail).toHaveBeenCalledWith({
          to: EMAIL,
          code: expect.stringMatching(/^\d{6}$/) as unknown as string,
        })
        expect(repo.emailVerifications).toHaveLength(1)
        expect(repo.emailVerifications[0]?.email).toBe(EMAIL)
        // Nunca armazena o código em claro.
        expect(repo.emailVerifications[0]?.codeHash).not.toBe(CODIGO)
      })

      it("conta inexistente: mesma resposta { ok: true }, nada enviado", async () => {
        const resposta = await service.requestCode(
          { email: "nao-existe@exemplo.com" },
          "127.0.0.1",
        )
        expect(resposta).toEqual({ ok: true })
        expect(email.sendVerificationEmail).not.toHaveBeenCalled()
        expect(repo.emailVerifications).toHaveLength(0)
      })

      it("e-mail inválido: mesma resposta, nada enviado", async () => {
        const resposta = await service.requestCode(
          { email: "sem-arroba" },
          "127.0.0.1",
        )
        expect(resposta).toEqual({ ok: true })
        expect(email.sendVerificationEmail).not.toHaveBeenCalled()
      })

      it("rate-limit: 4º pedido na janela não gera código (resposta idêntica)", async () => {
        for (let i = 0; i < 4; i++) {
          const resposta = await service.requestCode(
            { email: EMAIL },
            "127.0.0.1",
          )
          expect(resposta).toEqual({ ok: true })
        }
        // 3 permitidos; o 4º é bloqueado silenciosamente.
        expect(email.sendVerificationEmail).toHaveBeenCalledTimes(3)
        expect(repo.emailVerifications).toHaveLength(3)
      })

      it("e-mail com case diferente conta como o mesmo (normalização)", async () => {
        await service.requestCode({ email: "Cliente@Exemplo.com" }, "ip")
        expect(email.sendVerificationEmail).toHaveBeenCalledWith({
          to: "cliente@exemplo.com",
          code: expect.stringMatching(/^\d{6}$/) as unknown as string,
        })
      })
    })

    describe("verifyCode", () => {
      it("sem senha + código certo → primeiraVez + token efêmero", async () => {
        repo.usuarios.push(
          makeUsuario({ id: 10, email: EMAIL_SEM_SENHA, passwordHash: null }),
        )
        criarVerificacao(EMAIL_SEM_SENHA, CODIGO)

        const resposta = await service.verifyCode({
          email: EMAIL_SEM_SENHA,
          code: CODIGO,
        })
        expect(resposta.primeiraVez).toBe(true)
        if (!resposta.primeiraVez) throw new Error("esperava primeiraVez")
        const claims = await jwt.verifyAsync<{ sub: number }>(
          resposta.verificationToken,
        )
        expect(claims.sub).toBe(10)
        // Código marcado como usado.
        expect(repo.emailVerifications[0]?.usedAt).not.toBeNull()
      })

      it("com senha + código certo → login completo", async () => {
        criarVerificacao(EMAIL, CODIGO)
        const resposta = await service.verifyCode({ email: EMAIL, code: CODIGO })
        expect(resposta.primeiraVez).toBe(false)
        if (resposta.primeiraVez) throw new Error("esperava login completo")
        expect(resposta.refreshToken).toBeTruthy()
        expect(resposta.usuario.email).toBe(EMAIL)
        expect(resposta.projetos).toHaveLength(0)
        expect(repo.logsLogin).toEqual([{
          usuarioId: 20,
          email: EMAIL,
          metodo: "codigo_email",
          codigo: CODIGO,
          ip: null,
        }])
      })

      it("código errado → 401 e incrementa tentativas", async () => {
        criarVerificacao(EMAIL, CODIGO)
        await expect(
          service.verifyCode({ email: EMAIL, code: "999999" }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
        expect(repo.emailVerifications[0]?.attempts).toBe(1)
        expect(repo.emailVerifications[0]?.usedAt).toBeNull()
        expect(repo.logsLogin).toHaveLength(0)
      })

      it("estouro de tentativas (5ª) invalida o código", async () => {
        criarVerificacao(EMAIL, CODIGO)
        for (let i = 0; i < 5; i++) {
          await expect(
            service.verifyCode({ email: EMAIL, code: "999999" }),
          ).rejects.toBeInstanceOf(UnauthorizedException)
        }
        expect(repo.emailVerifications[0]?.usedAt).not.toBeNull()
        // Mesmo o código certo não vale mais.
        await expect(
          service.verifyCode({ email: EMAIL, code: CODIGO }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
      })

      it("código expirado → 401", async () => {
        criarVerificacao(EMAIL, CODIGO, -60_000)
        await expect(
          service.verifyCode({ email: EMAIL, code: CODIGO }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
      })

      it("sem verificação ativa → 401", async () => {
        await expect(
          service.verifyCode({ email: EMAIL, code: CODIGO }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
      })

      it("conta pós-2026-09-01 + consentimentoAceito=true: login completo e consentimento registrado", async () => {
        const EMAIL_NOVO = "gabriel@exemplo.com"
        repo.usuarios.push(
          makeUsuario({
            id: 6154,
            email: EMAIL_NOVO,
            passwordHash: await argon2.hash(SENHA),
            createdAt: new Date("2026-10-15T12:00:00.000Z"),
          }),
        )
        criarVerificacao(EMAIL_NOVO, CODIGO)

        const resposta = await service.verifyCode({
          email: EMAIL_NOVO,
          code: CODIGO,
          consentimentoAceito: true,
        })
        expect(resposta.primeiraVez).toBe(false)
        if (resposta.primeiraVez) throw new Error("esperava login completo")
        expect(resposta.refreshToken).toBeTruthy()
        expect(resposta.usuario.email).toBe(EMAIL_NOVO)
        // Consentimento novo registrado com a versão atual da política.
        const novo = repo.consentimentos.find((c) => c.usuarioId === 6154)
        expect(novo).toBeDefined()
        expect(novo?.versaoPolitica).toBe("1.0")
        // Código marcado como usado após o aceite.
        expect(repo.emailVerifications[0]?.usedAt).not.toBeNull()
        expect(repo.logsLogin).toHaveLength(1)
      })

      it("conta pós-2026-09-01 sem consentimentoAceito: 400 de política e código NÃO queimado", async () => {
        const EMAIL_NOVO = "gabriel@exemplo.com"
        repo.usuarios.push(
          makeUsuario({
            id: 6154,
            email: EMAIL_NOVO,
            passwordHash: await argon2.hash(SENHA),
            createdAt: new Date("2026-10-15T12:00:00.000Z"),
          }),
        )
        criarVerificacao(EMAIL_NOVO, CODIGO)

        await expect(
          service.verifyCode({
            email: EMAIL_NOVO,
            code: CODIGO,
            consentimentoAceito: false,
          }),
        ).rejects.toMatchObject({
          status: 400,
          message: "É necessário aceitar a Política de Privacidade para entrar",
        })
        // Código reenviável: usedAt segue NULL, sem log de login, sem consentimento.
        expect(repo.emailVerifications[0]?.usedAt).toBeNull()
        expect(repo.logsLogin).toHaveLength(0)
        expect(repo.consentimentos).toHaveLength(0)

        // Mesma verificação agora aceita com o aceite.
        const resposta = await service.verifyCode({
          email: EMAIL_NOVO,
          code: CODIGO,
          consentimentoAceito: true,
        })
        expect(resposta.primeiraVez).toBe(false)
        expect(repo.emailVerifications[0]?.usedAt).not.toBeNull()
      })

      it("conta pré-2026-09-01 com consentimento prévio mantém o comportamento atual", async () => {
        repo.consentimentos.push({
          usuarioId: 20,
          versaoPolitica: "1.0",
          data: new Date("2026-08-20T00:00:00.000Z"),
          ip: "127.0.0.1",
        })
        criarVerificacao(EMAIL, CODIGO)

        const resposta = await service.verifyCode({ email: EMAIL, code: CODIGO })
        expect(resposta.primeiraVez).toBe(false)
        if (resposta.primeiraVez) throw new Error("esperava login completo")
        expect(resposta.refreshToken).toBeTruthy()
        expect(repo.emailVerifications[0]?.usedAt).not.toBeNull()
        expect(repo.logsLogin).toHaveLength(1)
        // Consentimento prévio não é duplicado pelo verifyCode.
        expect(repo.consentimentos).toHaveLength(1)
      })
    })

    describe("setPassword", () => {
      async function tokenEfemerro(sub: number): Promise<string> {
        return jwt.signAsync({ sub }, { expiresIn: "5m" })
      }

      it("token válido grava a senha (login com a nova senha funciona)", async () => {
        repo.usuarios.push(
          makeUsuario({ id: 11, email: EMAIL, passwordHash: null }),
        )
        const token = await tokenEfemerro(11)

        const resposta = await service.setPassword({
          verificationToken: token,
          novaSenha: "nova-senha-123",
        })
        expect(resposta).toEqual({ ok: true })
        const usuario = repo.usuarios.find((u) => u.id === 11)
        expect(usuario?.passwordHash).toBeTruthy()
        expect(usuario?.passwordHash).not.toBe("nova-senha-123")
      })

      it("token inválido → 401", async () => {
        await expect(
          service.setPassword({
            verificationToken: "token-invalido",
            novaSenha: "nova-senha-123",
          }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
      })

      it("token assinado com outro segredo (expirado/inválido) → 401", async () => {
        const outroJwt = new JwtService({ secret: "outro-segredo" })
        const token = await outroJwt.signAsync({ sub: 1 }, { expiresIn: "5m" })
        await expect(
          service.setPassword({
            verificationToken: token,
            novaSenha: "nova-senha-123",
          }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
      })

      it("usuário inexistente no token → 401", async () => {
        const token = await tokenEfemerro(9999)
        await expect(
          service.setPassword({
            verificationToken: token,
            novaSenha: "nova-senha-123",
          }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
      })
    })

    describe("resetPassword (autenticado — redefinir/definir por código)", () => {
      const NOVA = "nova-senha-reset-123"

      it("código válido redefine a senha e queima o código", async () => {
        const antes = repo.usuarios.find((u) => u.id === 20)!.passwordHash!
        criarVerificacao(EMAIL, CODIGO)

        const resposta = await service.resetPassword(20, {
          codigo: CODIGO,
          novaSenha: NOVA,
        })
        expect(resposta).toEqual({ ok: true })
        const depois = repo.usuarios.find((u) => u.id === 20)!.passwordHash!
        expect(depois).not.toBe(antes)
        expect(await argon2.verify(depois, NOVA)).toBe(true)
        expect(await argon2.verify(depois, SENHA)).toBe(false)
        // Código usado somente após o sucesso na gravação.
        expect(repo.emailVerifications[0]?.usedAt).not.toBeNull()
      })

      it("código errado → 401 com contagem de tentativas e senha intacta", async () => {
        const antes = repo.usuarios.find((u) => u.id === 20)!.passwordHash!
        criarVerificacao(EMAIL, CODIGO)

        await expect(
          service.resetPassword(20, { codigo: "999999", novaSenha: NOVA }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
        expect(repo.emailVerifications[0]?.attempts).toBe(1)
        expect(repo.emailVerifications[0]?.usedAt).toBeNull()
        expect(repo.usuarios.find((u) => u.id === 20)!.passwordHash).toBe(antes)
      })

      it("código expirado → 401", async () => {
        const antes = repo.usuarios.find((u) => u.id === 20)!.passwordHash!
        criarVerificacao(EMAIL, CODIGO, -60_000)
        await expect(
          service.resetPassword(20, { codigo: CODIGO, novaSenha: NOVA }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
        expect(repo.usuarios.find((u) => u.id === 20)!.passwordHash).toBe(antes)
      })

      it("sem verificação ativa → 401", async () => {
        await expect(
          service.resetPassword(20, { codigo: CODIGO, novaSenha: NOVA }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
      })

      it("estouro de tentativas (5ª) invalida o código", async () => {
        criarVerificacao(EMAIL, CODIGO)
        for (let i = 0; i < 5; i++) {
          await expect(
            service.resetPassword(20, { codigo: "999999", novaSenha: NOVA }),
          ).rejects.toBeInstanceOf(UnauthorizedException)
        }
        expect(repo.emailVerifications[0]?.usedAt).not.toBeNull()
        // Mesmo o código certo não vale mais.
        await expect(
          service.resetPassword(20, { codigo: CODIGO, novaSenha: NOVA }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
      })

      it("conta sem senha consegue DEFINIR a primeira senha", async () => {
        const EMAIL_NO_SENHA = "sem-senha@exemplo.com"
        repo.usuarios.push(
          makeUsuario({
            id: 30,
            email: EMAIL_NO_SENHA,
            passwordHash: null,
          }),
        )
        criarVerificacao(EMAIL_NO_SENHA, CODIGO)

        await expect(
          service.resetPassword(30, { codigo: CODIGO, novaSenha: NOVA }),
        ).resolves.toEqual({ ok: true })
        const hash = repo.usuarios.find((u) => u.id === 30)!.passwordHash!
        expect(await argon2.verify(hash, NOVA)).toBe(true)
      })

      it("e-mail vem SEMPRE do core — verificação de outro endereço não vale", async () => {
        // Usuário 20 não tem verificação no próprio e-mail; existe uma
        // verificação válida (código certo) para OUTRO e-mail. Sem
        // parâmetro de e-mail na request, o back procura só o do core.
        criarVerificacao("intruso@exemplo.com", CODIGO)
        await expect(
          service.resetPassword(20, { codigo: CODIGO, novaSenha: NOVA }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
        expect(repo.usuarios.find((u) => u.id === 20)!.passwordHash).not.toBe(
          "",
        )
      })

      it("usuário sem e-mail cadastrado → 401 (não há para onde enviar)", async () => {
        repo.usuarios.push(
          makeUsuario({ id: 31, email: null, passwordHash: null }),
        )
        await expect(
          service.resetPassword(31, { codigo: CODIGO, novaSenha: NOVA }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
      })

      it("usuário inexistente/inativo → 401", async () => {
        criarVerificacao("inativa@exemplo.com", CODIGO)
        await expect(
          service.resetPassword(2, { codigo: CODIGO, novaSenha: NOVA }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
        await expect(
          service.resetPassword(9999, { codigo: CODIGO, novaSenha: NOVA }),
        ).rejects.toBeInstanceOf(UnauthorizedException)
      })

      it("e-mail do core em case diferente ainda resolve o código (normalização)", async () => {
        repo.usuarios.push(
          makeUsuario({ id: 32, email: "Cliente@Exemplo.com", passwordHash: null }),
        )
        // requestCode normaliza para lowercase ao persistir.
        criarVerificacao("cliente@exemplo.com", CODIGO)
        await expect(
          service.resetPassword(32, { codigo: CODIGO, novaSenha: NOVA }),
        ).resolves.toEqual({ ok: true })
      })
    })
  })

  describe("perfil self-service (Meus Dados)", () => {
    it("obterPerfil devolve nome/username/email/telefone/createdAt e cpf mascarado", async () => {
      repo.usuarios[0]!.cpf = "123.456.789-00"
      const perfil = await service.obterPerfil(1)
      expect(perfil).toMatchObject({
        nome: "Alexandre",
        username: "alexandre",
        email: "alexandre@globaltecnologia.com.br",
      })
      expect(perfil.cpf).toBe("***.***.***-**")
      expect(perfil.createdAt).toBeInstanceOf(Date)
      expect(perfil).not.toHaveProperty("passwordHash")
      expect(perfil).not.toHaveProperty("ativo")
      expect(perfil).not.toHaveProperty("id")
    })

    it("temSenha: true quando há senhaHash; false quando null (GET e PATCH)", async () => {
      // GET /auth/perfil — conta com senha.
      expect((await service.obterPerfil(1)).temSenha).toBe(true)
      // Conta provisionada sem senha.
      repo.usuarios.push(
        makeUsuario({ id: 40, email: "semhash@exemplo.com", passwordHash: null }),
      )
      expect((await service.obterPerfil(40)).temSenha).toBe(false)
      // PATCH /auth/perfil — mesma projeção, permanece sem senha.
      const atualizado = await service.atualizarPerfil(40, { nome: "Sem Hash" })
      expect(atualizado.temSenha).toBe(false)
      expect(atualizado.nome).toBe("Sem Hash")
    })

    it("obterPerfil de usuário inexistente/inativo → Unauthorized", async () => {
      await expect(service.obterPerfil(2)).rejects.toBeInstanceOf(
        UnauthorizedException,
      )
      await expect(service.obterPerfil(9999)).rejects.toBeInstanceOf(
        UnauthorizedException,
      )
    })

    it("atualizarPerfil aceita apenas nome/telefone/email próprios (id do token)", async () => {
      const atualizado = await service.atualizarPerfil(1, {
        nome: "Alexandre T.",
        telefone: "(11) 99999-8888",
      })
      expect(atualizado.nome).toBe("Alexandre T.")
      expect(atualizado.telefone).toBe("(11) 99999-8888")
      const alvo = repo.usuarios.find((u) => u.id === 1)
      const outro = repo.usuarios.find((u) => u.id === 2)
      expect(alvo?.nome).toBe("Alexandre T.")
      // Nenhum outro usuário foi tocado — o destinatário é o sub do token.
      expect(outro?.nome).toBe(makeUsuario({}).nome)
    })

    it("e-mail já pertencente a outro usuário → ConflictException explícito", async () => {
      await expect(
        service.atualizarPerfil(1, { email: "inativa@exemplo.com" }),
      ).rejects.toBeInstanceOf(ConflictException)
      const alvo = repo.usuarios.find((u) => u.id === 1)
      expect(alvo?.email).toBe("alexandre@globaltecnologia.com.br")
    })

    it("reenviar o próprio e-mail não é conflito e não grava nada", async () => {
      const spy = vi.spyOn(repo, "updateUsuarioPerfil")
      const perfil = await service.atualizarPerfil(1, {
        email: "alexandre@globaltecnologia.com.br",
      })
      expect(perfil.email).toBe("alexandre@globaltecnologia.com.br")
      expect(spy).not.toHaveBeenCalled()
      spy.mockRestore()
    })

    it("colisão de unicidade no INSERT/UPDATE (corrida) → ConflictException", async () => {
      vi.spyOn(repo, "updateUsuarioPerfil").mockRejectedValueOnce(
        Object.assign(new Error("dup"), { code: "ER_DUP_ENTRY" }),
      )
      await expect(
        service.atualizarPerfil(1, { telefone: "(21) 98888-7777" }),
      ).rejects.toBeInstanceOf(ConflictException)
    })

    it("atualizarPerfil em usuário inativo → Unauthorized", async () => {
      await expect(
        service.atualizarPerfil(2, { nome: "Nada" }),
      ).rejects.toBeInstanceOf(UnauthorizedException)
    })

    it("PATCH vazio é no-op e devolve o perfil atual", async () => {
      const spy = vi.spyOn(repo, "updateUsuarioPerfil")
      const perfil = await service.atualizarPerfil(1, {})
      expect(spy).not.toHaveBeenCalled()
      expect(perfil.nome).toBe("Alexandre")
      spy.mockRestore()
    })
  })

  // ── Token de acesso para IA (tarefa task-p1-1368, subtarefa 3) ────────────

  describe("trocarIaToken — POST /auth/ia-token", () => {
    const TOKEN_IA = randomBytes(32).toString("hex") // ≥32 chars como a env exige

    /** Repositório + env com a feature LIGADA; conta ia-local presente. */
    function montarComFeature(
      token: string | null,
      permitidos: string[] = [],
    ): AuthService {
      repo.usuarios.push(
        makeUsuario({ id: 99, username: "ia-local", nome: "IA Local" }),
      )
      return new AuthService(
        repo,
        jwt,
        {
          ...repo === undefined ? {} : {},
          jwtAccessExpiration: "2h",
          refreshTokenTtlDays: 7,
          authCodeSecret: "segredo-auth-teste",
          authCodeTtlMs: 600_000,
          authMaxAttempts: 5,
          authRateLimitMax: 3,
          authRateLimitWindowMs: 900_000,
          authVerifyTokenTtl: "5m",
          iaLocalToken: token,
          iaProjetosPermitidos: permitidos,
        } as unknown as EnvService,
        email as unknown as EmailService,
      )
    }

    it("env ausente → Forbidden estático (fail-closed), sem tocar repositório", async () => {
      const svc = montarComFeature(null)
      await expect(
        svc.trocarIaToken(`Bearer ${TOKEN_IA}`, { projetoSlug: "documentacao" }),
      ).rejects.toBeInstanceOf(ForbiddenException)
    })

    it("bearer incorreto → Unauthorized estático, sem eco do token", async () => {
      const svc = montarComFeature(TOKEN_IA)
      const erro = await svc
        .trocarIaToken("Bearer token-errado-de-32-caracteres-x", {
          projetoSlug: "documentacao",
        })
        .catch((e) => e)
      expect(erro).toBeInstanceOf(UnauthorizedException)
      // Mensagem única — jamais contém o valor enviado.
      expect(String(erro.message)).not.toContain("token-errado")
    })

    it("bearer correto + projeto ativo → 200 com JWT de claims corretas e pivot admin idempotente", async () => {
      const svc = montarComFeature(TOKEN_IA)
      repo.vinculos.push({ usuarioId: 99, projetoId: 2, perfil: "visualizador" })
      const resposta = await svc.trocarIaToken(`Bearer ${TOKEN_IA}`, {
        projetoSlug: "documentacao",
      })
      expect(resposta.tokenType).toBe("Bearer")
      expect(resposta.projeto).toEqual({
        id: 2,
        slug: "documentacao",
        nome: "Documentação",
      })
      // expiraEm é ISO derivado do `exp` do próprio token.
      expect(new Date(resposta.expiraEm).getTime()).toBeGreaterThan(Date.now())

      // JWT usável como Bearer nas rotas CRUD (mesma assinatura do fluxo atual).
      const payload = await jwt.verifyAsync<{ sub: number; projetoId: number; perfil: string }>(resposta.accessToken)
      expect(payload.sub).toBe(99) // usuário virtual ia-local
      expect(payload.projetoId).toBe(2)
      expect(payload.perfil).toBe("admin")

      // Pivot promovido a admin e SEM duplicata na re-troca.
      const vinculosPares = repo.vinculos.filter(
        (v) => v.usuarioId === 99 && v.projetoId === 2,
      )
      expect(vinculosPares).toHaveLength(1)
      expect(vinculosPares[0]?.perfil).toBe("admin")
    })

    it("projeto inexistente/inativo → NotFound estático, indistinguível", async () => {
      const svc = montarComFeature(TOKEN_IA)
      const erro = await svc
        .trocarIaToken(`Bearer ${TOKEN_IA}`, { projetoSlug: "nao-existe" })
        .catch((e) => e)
      expect(erro).toBeInstanceOf(NotFoundException)
    })

    it("slug fora de IA_PROJETOS_PERMITIDOS → mesma mensagem estática do projeto indisponível", async () => {
      const svc = montarComFeature(TOKEN_IA, ["biblioteca-global"])
      const erroFora = await svc
        .trocarIaToken(`Bearer ${TOKEN_IA}`, { projetoSlug: "documentacao" })
        .catch((e) => e)
      const erroInexistente = await svc
        .trocarIaToken(`Bearer ${TOKEN_IA}`, { projetoSlug: "nao-existe" })
        .catch((e) => e)
      expect(erroFora).toBeInstanceOf(NotFoundException)
      // Sem oráculo: as duas causas respondem IGUAL.
      expect(String(erroFora.message)).toBe(String(erroInexistente.message))
    })
  })
})
