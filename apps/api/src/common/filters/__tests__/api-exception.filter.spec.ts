import { describe, expect, it, vi } from "vitest"
import { BadGatewayException, BadRequestException, NotFoundException } from "@nestjs/common"
import type { ConfigService } from "@nestjs/config"
import { ApiExceptionFilter } from "../api-exception.filter"
import { EnvService } from "../../../config/env.service"
import type { EnvService as EnvServiceType } from "../../../config/env.service"

interface MockResponse {
  status: ReturnType<typeof vi.fn>
  json: ReturnType<typeof vi.fn>
}

function criarHost(
  response: MockResponse,
  request: Record<string, unknown> = {},
): Parameters<ApiExceptionFilter["catch"]>[1] {
  return {
    switchToHttp: () => ({ getResponse: () => response, getRequest: () => request }),
  } as unknown as Parameters<ApiExceptionFilter["catch"]>[1]
}

function criarResponse(): MockResponse {
  const response = {
    status: vi.fn(),
    json: vi.fn(),
  }
  response.status.mockReturnValue(response)
  return response
}

function criarEnv(exposeRealErrors: boolean, isProduction = false): EnvServiceType {
  return { exposeRealErrors, isProduction } as EnvServiceType
}

/**
 * EnvService real com ConfigService falso alimentado por um mapa — usado para
 * validar o comportamento de produção (NODE_ENV=production +
 * API_EXPOSE_REAL_ERRORS=true) na cadeia completa env → filtro.
 */
function criarEnvReal(vars: Record<string, string>): EnvServiceType {
  const config = {
    get: (key: string) => vars[key],
  } as unknown as ConfigService
  return new EnvService(config)
}

describe("ApiExceptionFilter", () => {
  it("mantém erro inesperado sanitizado por padrão", () => {
    const response = criarResponse()
    const filtro = new ApiExceptionFilter(criarEnv(false))

    filtro.catch(new Error("SQL secreto"), criarHost(response))

    expect(response.status).toHaveBeenCalledWith(500)
    expect(response.json).toHaveBeenCalledWith({
      code: "INTERNAL_ERROR",
      message: "Erro interno do servidor",
      details: undefined,
    })
  })

  it("envia mensagem e stack quando o diagnóstico está ativado", () => {
    const response = criarResponse()
    const erro = new Error("SQL secreto")
    const filtro = new ApiExceptionFilter(criarEnv(true))

    filtro.catch(erro, criarHost(response))

    expect(response.status).toHaveBeenCalledWith(500)
    expect(response.json).toHaveBeenCalledWith({
      code: "INTERNAL_ERROR",
      message: "SQL secreto",
      details: {
        name: "Error",
        message: "SQL secreto",
        stack: erro.stack,
      },
    })
  })

  it("com NODE_ENV=production e API_EXPOSE_REAL_ERRORS=true não expõe stack em erro 500", () => {
    const response = criarResponse()
    const erro = new Error("SQL secreto")
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const env = criarEnvReal({
      NODE_ENV: "production",
      API_EXPOSE_REAL_ERRORS: "true",
    })
    const filtro = new ApiExceptionFilter(env)

    expect(env.exposeRealErrors).toBe(false)

    filtro.catch(erro, criarHost(response))

    expect(response.status).toHaveBeenCalledWith(500)
    const corpo = response.json.mock.calls[0]?.[0] as Record<string, unknown>
    expect(corpo.code).toBe("INTERNAL_ERROR")
    expect(corpo.message).toBe("Erro interno do servidor")
    expect(corpo.details).toBeUndefined()
    expect(JSON.stringify(corpo)).not.toContain("SQL secreto")
    expect(JSON.stringify(corpo)).not.toContain("stack")
    log.mockRestore()
  })

  it("com NODE_ENV=production e API_EXPOSE_REAL_ERRORS=true HttpException não expõe stack", () => {
    const response = criarResponse()
    const env = criarEnvReal({
      NODE_ENV: "production",
      API_EXPOSE_REAL_ERRORS: "true",
    })
    const filtro = new ApiExceptionFilter(env)
    const exception = new BadRequestException("Campo inválido")

    filtro.catch(exception, criarHost(response))

    expect(response.status).toHaveBeenCalledWith(400)
    const corpo = response.json.mock.calls[0]?.[0] as Record<string, unknown>
    expect(corpo.code).toBe("BAD_REQUEST")
    expect(corpo.message).toBe("Campo inválido")
    expect(JSON.stringify(corpo)).not.toContain("stack")
    expect(corpo.details).not.toHaveProperty("stack")
    expect(corpo.details).not.toHaveProperty("response")
  })

  it("com NODE_ENV=production, filtro não expõe detalhes mesmo se o env liberar (defesa em profundidade)", () => {
    const response = criarResponse()
    const erro = new Error("SQL secreto")
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    // Simula env comprometido/legado que ainda reporta exposeRealErrors=true.
    const filtro = new ApiExceptionFilter(criarEnv(true, true))

    filtro.catch(erro, criarHost(response))

    expect(response.status).toHaveBeenCalledWith(500)
    expect(response.json).toHaveBeenCalledWith({
      code: "INTERNAL_ERROR",
      message: "Erro interno do servidor",
      details: undefined,
    })

    const resposta = criarResponse()
    filtro.catch(new BadRequestException("Campo inválido"), criarHost(resposta))
    const corpo = resposta.json.mock.calls[0]?.[0] as Record<string, unknown>
    expect(corpo.details).toBe("Campo inválido")
    expect(JSON.stringify(corpo)).not.toContain("stack")
    log.mockRestore()
  })

  it("fora de produção, API_EXPOSE_REAL_ERRORS=true mantém o detalhamento de debug", () => {
    const response = criarResponse()
    const erro = new Error("SQL secreto")
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const env = criarEnvReal({
      NODE_ENV: "development",
      API_EXPOSE_REAL_ERRORS: "true",
    })
    const filtro = new ApiExceptionFilter(env)

    expect(env.exposeRealErrors).toBe(true)

    filtro.catch(erro, criarHost(response))

    expect(response.status).toHaveBeenCalledWith(500)
    expect(response.json).toHaveBeenCalledWith({
      code: "INTERNAL_ERROR",
      message: "SQL secreto",
      details: {
        name: "Error",
        message: "SQL secreto",
        stack: erro.stack,
      },
    })
    log.mockRestore()
  })

  it("preserva a resposta HTTP amigável quando o diagnóstico está desligado", () => {
    const response = criarResponse()
    const filtro = new ApiExceptionFilter(criarEnv(false))

    filtro.catch(new BadRequestException("Campo inválido"), criarHost(response))

    expect(response.status).toHaveBeenCalledWith(400)
    expect(response.json).toHaveBeenCalledWith({
      code: "BAD_REQUEST",
      message: "Campo inválido",
      details: "Campo inválido",
    })
  })

  it("preserva a mensagem do corpo em erros de validação estruturados", () => {
    const response = criarResponse()
    const filtro = new ApiExceptionFilter(criarEnv(false))

    filtro.catch(
      new BadRequestException({
        message: "Registro inválido",
        details: [{ caminho: "slug", problema: "Too big" }],
      }),
      criarHost(response),
    )

    expect(response.json).toHaveBeenCalledWith({
      code: "VALIDATION_ERROR",
      message: "Registro inválido",
      details: [{ caminho: "slug", problema: "Too big" }],
    })
  })

  it("usa o `code` específico trazido pela HttpException no corpo (contrato de módulo)", () => {
    const response = criarResponse()
    const filtro = new ApiExceptionFilter(criarEnv(false))

    filtro.catch(
      new BadGatewayException({ code: "WHATSAPP_GATEWAY_CONFIG", message: "Configuração do gateway ausente" }),
      criarHost(response),
    )

    expect(response.status).toHaveBeenCalledWith(502)
    expect(response.json).toHaveBeenCalledWith({
      code: "WHATSAPP_GATEWAY_CONFIG",
      message: "Configuração do gateway ausente",
      details: "Configuração do gateway ausente",
    })
  })

  it("ignora `code` vazio ou não-string da HttpException e cai na tabela por status", () => {
    const response = criarResponse()
    const filtro = new ApiExceptionFilter(criarEnv(false))

    filtro.catch(new BadGatewayException({ code: "   ", message: "Sem code útil" }), criarHost(response))
    expect(response.json.mock.calls[0]?.[0]).toMatchObject({ code: "HTTP_502" })

    const outra = criarResponse()
    filtro.catch(new BadGatewayException({ code: 42, message: "Code numérico" } as never), criarHost(outra))
    expect(outra.json.mock.calls[0]?.[0]).toMatchObject({ code: "HTTP_502" })
  })

  it("registra o erro no projeto do escopo sem alterar a resposta", async () => {
    const response = criarResponse()
    const criarTarefaErro = vi.fn().mockResolvedValue(undefined)
    // Reflete o CRUD genérico real: route.path é curinga e a URL concreta
    // (com query) é que distingue os recursos — a chave vence pela URL.
    const request = {
      method: "get",
      route: { path: ":slug/:resource/:id" },
      originalUrl: "/api/taqui/clientes/12?busca=maria",
      scope: { projeto: { id: 23, slug: "taqui" } },
    }
    const filtro = new ApiExceptionFilter(criarEnv(false), { criarTarefaErro })
    const exception = new BadRequestException("Campo inválido")

    filtro.catch(exception, criarHost(response, request))
    await vi.waitFor(() => expect(criarTarefaErro).toHaveBeenCalledOnce())

    expect(response.status).toHaveBeenCalledWith(400)
    expect(response.json).toHaveBeenCalledWith({
      code: "BAD_REQUEST",
      message: "Campo inválido",
      details: "Campo inválido",
    })
    // A chave canônica (task-p1-815) prefixa método + /api, descarta a query
    // e normaliza o id numérico para `:id`.
    expect(criarTarefaErro).toHaveBeenCalledWith(expect.objectContaining({
      projetoId: 23,
      endpoint: "GET /api/taqui/clientes/:id",
      method: "get",
      status: 400,
    }))
  })

  it("não registra tarefa para 404 (decisão task-p1-815: erro de cliente)", async () => {
    const response = criarResponse()
    const criarTarefaErro = vi.fn().mockResolvedValue(undefined)
    const filtro = new ApiExceptionFilter(criarEnv(false), { criarTarefaErro })

    filtro.catch(new NotFoundException("Resource não encontrado"), criarHost(response, {
      method: "get",
      route: { path: "/:slug/:resource/:id" },
      scope: { projeto: { id: 23 } },
    }))

    expect(response.status).toHaveBeenCalledWith(404)
    // O registro é adiado via Promise.resolve(); um tick já o executaria.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(criarTarefaErro).not.toHaveBeenCalled()
  })

  it("não registra tarefa para 400 de validação de entrada (com marcador)", async () => {
    const criarTarefaErro = vi.fn().mockResolvedValue(undefined)
    const filtro = new ApiExceptionFilter(criarEnv(false), { criarTarefaErro })

    filtro.catch(
      new BadRequestException({
        message: "Registro inválido",
        details: [{ caminho: "slug", problema: "Too big" }],
      }),
      criarHost(criarResponse(), {
        method: "post",
        originalUrl: "/api/taqui/clientes",
        scope: { projeto: { id: 23, slug: "taqui" } },
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(criarTarefaErro).not.toHaveBeenCalled()
  })

  it("usa o projeto do token quando o erro ocorre antes do scope", async () => {
    const criarTarefaErro = vi.fn().mockResolvedValue(undefined)
    const filtro = new ApiExceptionFilter(criarEnv(false), { criarTarefaErro })

    filtro.catch(new BadRequestException(" inválido "), criarHost(criarResponse(), {
      method: "post",
      originalUrl: "/api/clientes",
      authClaims: { sub: 7, projetoId: 41, perfil: "admin" },
    }))
    await vi.waitFor(() => expect(criarTarefaErro).toHaveBeenCalledOnce())

    expect(criarTarefaErro).toHaveBeenCalledWith(expect.objectContaining({
      projetoId: 41,
      endpoint: "POST /api/clientes",
    }))
  })

  it("não mascara a resposta quando o registro falha", async () => {
    const response = criarResponse()
    const erroDoRegistro = new Error("banco indisponível")
    const criarTarefaErro = vi.fn().mockRejectedValue(erroDoRegistro)
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const filtro = new ApiExceptionFilter(criarEnv(false), { criarTarefaErro })

    filtro.catch(new Error("falha do endpoint"), criarHost(response, {
      method: "get",
      url: "/api/falha",
      scope: { projeto: { id: 23 } },
    }))
    await vi.waitFor(() => expect(log).toHaveBeenCalled())

    expect(response.status).toHaveBeenCalledWith(500)
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      code: "INTERNAL_ERROR",
    }))
    log.mockRestore()
  })
})
