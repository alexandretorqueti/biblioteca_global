// @vitest-environment node
/**
 * Testes HTTP da rota POST /api/auth/ia-token (tarefa "Token de acesso para
 * IA", subtarefa 4) — pipeline real (configureApp + ValidationPipe +
 * ApiExceptionFilter) com AuthService fake, SEM MySQL: roda na suíte principal
 * (`npm test`). Complementa `auth.service.spec.ts` (unidade) e
 * `auth.ia-token.functional.spec.ts` (integração com API + banco reais).
 *
 * Cobre na camada HTTP: roteamento/@Public (sem JWT na rota), repasse do
 * header Authorization e do dto, contrato IaTokenResponse (c parcial),
 * propagação estática dos erros (a)/(b)/(d)/(e), validação do dto e
 * ausência de eco do token nas respostas (g parcial).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  ForbiddenException,
  UnauthorizedException,
  NotFoundException,
  type INestApplication,
} from "@nestjs/common"
import { Test } from "@nestjs/testing"
import { APP_FILTER } from "@nestjs/core"
import { JwtService } from "@nestjs/jwt"
import request from "supertest"
import { randomBytes } from "node:crypto"
import type { IaTokenResponse } from "@biblioteca-global/shared"
import { AuthController } from "../auth.controller"
import { AuthService } from "../auth.service"
import { AUTH_REPOSITORY } from "../auth.repository"
import { configureApp } from "../../../bootstrap"
import { ApiExceptionFilter } from "../../../common/filters/api-exception.filter"
import { EnvService } from "../../../config/env.service"

const ROTA = "/api/auth/ia-token"

describe("auth ia-token — HTTP (pipeline real, service fake)", () => {
  let app: INestApplication
  /** Comportamento do service por teste; chamadas ficam registradas. */
  const chamadas: { authorization: string | string[] | undefined; dto: unknown }[] = []
  let acao: (
    authorization: string | string[] | undefined,
    dto: { projetoSlug: string },
  ) => Promise<IaTokenResponse> = async () => {
    throw new Error("acao não configurada")
  }

  const fakeAuth = {
    trocarIaToken: (
      authorization: string | string[] | undefined,
      dto: { projetoSlug: string },
    ): Promise<IaTokenResponse> => {
      chamadas.push({ authorization, dto })
      return acao(authorization, dto)
    },
  }

  const fakeEnv = {
    exposeRealErrors: false,
    isProduction: true,
  } as unknown as EnvService

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [],
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: fakeAuth },
        { provide: EnvService, useValue: fakeEnv },
        // Guards usados por OUTRAS rotas do AuthController (Refresh/Jwt/Project
        // Scope) só precisam de DI resolvida — a rota ia-token não os exerce.
        { provide: AUTH_REPOSITORY, useValue: {} },
        {
          provide: JwtService,
          useValue: new JwtService({ secret: randomBytes(16).toString("hex") }),
        },
        { provide: APP_FILTER, useValue: new ApiExceptionFilter(fakeEnv) },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.init()
  })

  afterAll(async () => {
    await app.close()
  })

  function post(body: string | object, bearer?: string) {
    const req = request(app.getHttpServer()).post(ROTA).send(body)
    if (bearer !== undefined) req.set("Authorization", `Bearer ${bearer}`)
    return req
  }

  it("rota alcançável sem JWT (pública) e repassa header + slug ao service", async () => {
    const TOKEN = randomBytes(32).toString("hex")
    const resposta: IaTokenResponse = {
      accessToken: "jwt-emitido-pelo-service",
      tokenType: "Bearer",
      expiraEm: new Date(Date.now() + 3_600_000).toISOString(),
      projeto: { id: 2, slug: "documentacao", nome: "Documentação" },
    }
    acao = async () => resposta
    chamadas.length = 0

    const res = await post({ projetoSlug: "documentacao" }, TOKEN)
    // 201 = convenção de POST com sucesso do módulo auth (Nest default).
    expect(res.status).toBe(201)
    expect(res.body).toEqual(resposta)
    expect(chamadas).toHaveLength(1)
    expect(chamadas[0]?.authorization).toBe(`Bearer ${TOKEN}`)
    expect(chamadas[0]?.dto).toEqual({ projetoSlug: "documentacao" })
    // (g) a resposta nunca ecoa o token estático — só o JWT emitido.
    expect(res.text).not.toContain(TOKEN)
  })

  it("(a) feature desligada → 403 com mensagem estática", async () => {
    acao = async () => {
      throw new ForbiddenException(
        "Autenticação por token de IA indisponível neste ambiente",
      )
    }
    const res = await post({ projetoSlug: "documentacao" }, randomBytes(32).toString("hex"))
    expect(res.status).toBe(403)
    expect(res.body.message).toBe(
      "Autenticação por token de IA indisponível neste ambiente",
    )
  })

  it("(b) credencial inválida → 401 com mensagem estática única", async () => {
    acao = async () => {
      throw new UnauthorizedException("Credencial de IA inválida")
    }
    const TOKEN = randomBytes(32).toString("hex")
    const res = await post({ projetoSlug: "documentacao" }, TOKEN)
    expect(res.status).toBe(401)
    expect(res.body.message).toBe("Credencial de IA inválida")
    expect(res.text).not.toContain(TOKEN)
  })

  it("(d)/(e) projeto indisponível ou fora da allowlist → 404 estático indistinguível", async () => {
    acao = async () => {
      throw new NotFoundException(
        "Projeto indisponível para autenticação por token de IA",
      )
    }
    const inativo = await post({ projetoSlug: "projeto-inativo" }, "x".repeat(64))
    const fora = await post({ projetoSlug: "qualquer-outro" }, "x".repeat(64))
    expect(inativo.status).toBe(404)
    expect(fora.status).toBe(404)
    expect(fora.body.message).toBe(inativo.body.message)
    expect(inativo.body.message).toBe(
      "Projeto indisponível para autenticação por token de IA",
    )
  })

  it("dto: projetoSlug ausente ou payload extra → 400 sem chamar o service", async () => {
    let chamado = false
    acao = async () => {
      chamado = true
      throw new Error("inalcançável")
    }
    const vazio = await post({}, randomBytes(32).toString("hex"))
    const extra = await post(
      { projetoSlug: "documentacao", admin: true },
      randomBytes(32).toString("hex"),
    )
    expect(vazio.status).toBe(400)
    expect(extra.status).toBe(400)
    expect(chamado).toBe(false)
  })
})
