// @vitest-environment node
/**
 * Testes unitários do HttpOpenClawConsoleTransporte (Vitrine IA — macro
 * #10, posição 7/11 — subtarefa 1). `fetch` global stubada (mesmo padrão
 * de personalidade.bridge.spec): nenhuma rede real; determinístico.
 *
 * Cobre:
 * - GET /api/agents, POST /api/agents (body exato) e PUT
 *   /api/agents/:id/files (agentId na URL com escape, body { files });
 * - bearer token quando configurado, ausência do cabeçalho sem token;
 * - leitura do env a cada chamada (trocar config troca o destino sem
 *   código); URL sem configurar falha nomeando a variável, sem tocar rede;
 * - classificação tipada das falhas: 5xx/rede/timeout = transitoria;
 *   4xx = permanente; INVALID_WORKSPACE_PATH (HTTP 500 do console) =
 *   permanente com o código preservado.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ConfigService } from "@nestjs/config"
import { EnvService } from "../../../config/env.service"
import { HttpOpenClawConsoleTransporte } from "../provisionamento.bridge"
import { OpenClawConsoleError, erroAgenteAusenteNoConsole } from "../provisionamento.tipos"

function criarEnv(vars: Record<string, string | undefined> = VARS_BASE): EnvService {
  const config = { get: (key: string) => vars[key] } as unknown as ConfigService
  return new EnvService(config)
}

const VARS_BASE: Record<string, string> = {
  OPENCLAW_CONSOLE_URL: "http://console.local",
  OPENCLAW_CONSOLE_TOKEN: "",
  VITRINE_AGENTE_WORKSPACE_ROOT: "/data/agentes",
}

const BODY_AGENTE = { name: "Atendente Pizzaria", workspace: "/data/agentes/pizzaria" }

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("HttpOpenClawConsoleTransporte — chamadas ao console", () => {
  it("GET /api/agents sem body, com accept json; resposta 2xx devolve o JSON bruto", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, text: async () => '{"agents":[{"id":"a1","name":"X"}]}' })
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpOpenClawConsoleTransporte(criarEnv())

    const bruto = await transporte.listarAgentes()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("http://console.local/api/agents")
    expect(init.method).toBe("GET")
    expect(init.body).toBeUndefined()
    const headers = init.headers as Record<string, string>
    expect(headers["accept"]).toBe("application/json")
    expect(headers.authorization).toBeUndefined()
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(bruto).toEqual({ agents: [{ id: "a1", name: "X" }] })
  })

  it("POST /api/agents com o body exato (CreateAgentRequestSchema) e content-type", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, text: async () => '{"ok":true,"agentId":"a2"}' })
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpOpenClawConsoleTransporte(criarEnv())

    const bruto = await transporte.criarAgente({ ...BODY_AGENTE, model: "qwen3.8" })

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("http://console.local/api/agents")
    expect(init.method).toBe("POST")
    const headers = init.headers as Record<string, string>
    expect(headers["content-type"]).toBe("application/json")
    expect(JSON.parse(String(init.body))).toEqual({
      name: "Atendente Pizzaria",
      workspace: "/data/agentes/pizzaria",
      model: "qwen3.8",
    })
    expect(bruto).toEqual({ ok: true, agentId: "a2" })
  })

  it("PUT /api/agents/:id/files com agentId escapeado na URL e body { files } (a rota injeta o id)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => '{"ok":true,"agentId":"a 3","workspace":"/w","files":[{"name":"SOUL.md","missing":false,"content":"oi"}]}',
      })
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpOpenClawConsoleTransporte(criarEnv())

    const bruto = await transporte.escreverArquivosContexto("a 3", [
      { name: "SOUL.md", content: "oi" },
      { name: "MEMORY.md", content: "" },
    ])

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("http://console.local/api/agents/a%203/files")
    expect(init.method).toBe("PUT")
    expect(JSON.parse(String(init.body))).toEqual({
      files: [
        { name: "SOUL.md", content: "oi" },
        { name: "MEMORY.md", content: "" },
      ],
    })
    expect(bruto).toMatchObject({ ok: true, agentId: "a 3" })
  })

  it("token configurado vai no header authorization; sem token o cabeçalho não existe", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, text: async () => '{"ok":true,"agentId":"a"}' })
    vi.stubGlobal("fetch", fetchMock)
    const comToken = new HttpOpenClawConsoleTransporte(
      criarEnv({ ...VARS_BASE, OPENCLAW_CONSOLE_TOKEN: "token-console" }),
    )
    await comToken.criarAgente(BODY_AGENTE)
    const [, initCom] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect((initCom.headers as Record<string, string>).authorization).toBe("Bearer token-console")

    const semToken = new HttpOpenClawConsoleTransporte(criarEnv())
    await semToken.criarAgente(BODY_AGENTE)
    const [, initSem] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect((initSem.headers as Record<string, string>).authorization).toBeUndefined()
  })

  it("lê config a cada chamada: mudar OPENCLAW_CONSOLE_URL no env muda o destino, sem código", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, text: async () => '{"agents":[]}' })
    vi.stubGlobal("fetch", fetchMock)
    const vars: Record<string, string | undefined> = { ...VARS_BASE, OPENCLAW_CONSOLE_URL: "http://console-velho.local/" }
    const transporte = new HttpOpenClawConsoleTransporte(criarEnv(vars))

    await transporte.listarAgentes()
    vars.OPENCLAW_CONSOLE_URL = "http://console-novo.local"
    await transporte.listarAgentes()

    const urls = fetchMock.mock.calls.map((chamada) => (chamada as [string, RequestInit])[0])
    expect(urls).toEqual(["http://console-velho.local/api/agents", "http://console-novo.local/api/agents"])
  })

  it("console sem URL configurada falha nomeando a variável, sem tocar a rede", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const vars: Record<string, string | undefined> = { ...VARS_BASE }
    delete vars.OPENCLAW_CONSOLE_URL
    const transporte = new HttpOpenClawConsoleTransporte(criarEnv(vars))

    await expect(transporte.listarAgentes()).rejects.toThrow(/OPENCLAW_CONSOLE_URL/)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe("HttpOpenClawConsoleTransporte — classificação das falhas (sem swallow)", () => {
  async function erroDe(promise: Promise<unknown>): Promise<OpenClawConsoleError> {
    return await promise.catch((e: unknown) => e) as OpenClawConsoleError
  }

  it("HTTP 5xx vira OpenClawConsoleError transitória (motivo http, status preservado)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 502, text: async () => "bad gateway" })
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpOpenClawConsoleTransporte(criarEnv())

    const erro = await erroDe(transporte.listarAgentes())

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "transitoria", motivo: "http", status: 502 })
  })

  it("HTTP 4xx vira OpenClawConsoleError permanente (motivo http, status preservado)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({
        ok: false,
        status: 400,
        text: async () => '{"error":{"code":"VALIDATION_ERROR","message":"Invalid request"}}',
      })
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpOpenClawConsoleTransporte(criarEnv())

    const erro = await erroDe(transporte.criarAgente(BODY_AGENTE))

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "http", status: 400, codigo: "VALIDATION_ERROR" })
  })

  it("INVALID_WORKSPACE_PATH (o console responde 500) é classificado PERMANENTE com o código preservado", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({
        ok: false,
        status: 500,
        text: async () =>
          '{"error":{"code":"INVALID_WORKSPACE_PATH","message":"workspacePath must be a descendant of /data/workspace/projects/agentes"}}',
      })
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpOpenClawConsoleTransporte(criarEnv())

    const erro = await erroDe(transporte.criarAgente({ name: "X", workspace: "/fora-da-raiz" }))

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "http", status: 500, codigo: "INVALID_WORKSPACE_PATH" })
  })

  it("HTTP 500 sem código de erro permanece transitória (retry vale)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 500, text: async () => '{"error":{"code":"INTERNAL_ERROR","message":"boom"}}' })
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpOpenClawConsoleTransporte(criarEnv())

    const erro = await erroDe(transporte.escreverArquivosContexto("a1", [{ name: "SOUL.md", content: "x" }]))

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "transitoria", motivo: "http", status: 500, codigo: "INTERNAL_ERROR" })
  })

  // task-p16-1271 (subtarefa 2): a mensagem do corpo do erro é preservada —
  // é ela que permite ao serviço classificar «unknown agent id» e auto-curar.
  it("unknown agent id: mensagem do corpo do erro viaja em mensagemConsole (código+status intactos)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({
        ok: false,
        status: 500,
        text: async () => '{"error":{"code":"INVALID_REQUEST","message":"unknown agent id"}}',
      })
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpOpenClawConsoleTransporte(criarEnv())

    const erro = await erroDe(transporte.escreverArquivosContexto("ag-sumido", [{ name: "SOUL.md", content: "x" }]))

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({
      motivo: "http",
      status: 500,
      codigo: "INVALID_REQUEST",
      mensagemConsole: "unknown agent id",
    })
    expect(erroAgenteAusenteNoConsole(erro)).toBe(true)
  })

  it("corpo sem error.message não inventa mensagemConsole", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 400, text: async () => '{"error":{"code":"VALIDATION_ERROR"}}' })
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpOpenClawConsoleTransporte(criarEnv())

    const erro = await erroDe(transporte.escreverArquivosContexto("a1", [{ name: "SOUL.md", content: "x" }]))

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect((erro as OpenClawConsoleError).mensagemConsole).toBeUndefined()
    expect(erroAgenteAusenteNoConsole(erro)).toBe(false)
  })

  it("falha de rede vira OpenClawConsoleError transitória (motivo rede, causa preservada)", async () => {
    const causa = new TypeError("fetch failed")
    const fetchMock = vi.fn().mockRejectedValue(causa)
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpOpenClawConsoleTransporte(criarEnv())

    const erro = await erroDe(transporte.listarAgentes())

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "transitoria", motivo: "rede" })
    expect((erro as { cause?: unknown }).cause).toBe(causa)
  })

  it("timeout do AbortSignal vira OpenClawConsoleError transitória (motivo timeout)", async () => {
    const timeoutError = new Error("The operation was aborted due to timeout")
    timeoutError.name = "TimeoutError"
    const fetchMock = vi.fn().mockRejectedValue(timeoutError)
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpOpenClawConsoleTransporte(criarEnv())

    const erro = await erroDe(transporte.listarAgentes())

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "transitoria", motivo: "timeout" })
    expect((erro as { cause?: unknown }).cause).toBe(timeoutError)
  })
})
