// @vitest-environment node
/**
 * Testes unitários do HttpPersonalidadeTransporte (macro #10, posição 5/11 —
 * subtarefa 2). `fetch` global stubada (padrão de
 * transbordo.notifier.spec): nenhuma rede real; determinísticos.
 *
 * Cobre: POST do request v1 ao upstream configurado com o agente no cabeçalho
 * e bearer token opcional; leitura do env a cada chamada (trocar config troca
 * o destino sem código); HTTP não-2xx/rede/timeout como
 * `PersonalidadeTransporteError` tipado; resposta devolvida crua (a barreira
 * de contrato decide a forma).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ConfigService } from "@nestjs/config"
import {
  personalidadeRequestV1Schema,
  VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
} from "@biblioteca-global/shared"
import { EnvService } from "../../../config/env.service"
import { HttpPersonalidadeTransporte } from "../personalidade.bridge"
import { PersonalidadeTransporteError } from "../personalidade.tipos"

function criarEnv(vars: Record<string, string | undefined>): EnvService {
  const config = { get: (key: string) => vars[key] } as unknown as ConfigService
  return new EnvService(config)
}

const REQUEST = personalidadeRequestV1Schema.parse({
  contratoVersao: VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
  nomeNegocio: "Doceria da Ana",
  descricaoNegocio: "Doceria artesanal com encomendas pelo WhatsApp em horário comercial.",
})

function chamarPor(params: { agentId?: string; timeoutMs?: number } = {}) {
  return {
    agentId: params.agentId ?? "agente-a",
    request: REQUEST,
    timeoutMs: params.timeoutMs ?? 60_000,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("HttpPersonalidadeTransporte — envio contract-first via config", () => {
  it("POSTa o request v1 ao upstream configurado com agente no cabeçalho e bearer token", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '{"contratoVersao":1}',
    })
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpPersonalidadeTransporte(
      criarEnv({
        VITRINE_PERSONALIDADE_BFF_UPSTREAM: "http://provedor.local/", // barra final deve sumir
        VITRINE_PERSONALIDADE_BFF_TOKEN: "token-de-teste",
        VITRINE_PERSONALIDADE_TIMEOUT_MS: "60000",
      }),
    )

    const bruto = await transporte.enviar(chamarPor({ agentId: "agente-z" }))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("http://provedor.local/personalidades")
    expect(init.method).toBe("POST")
    const headers = init.headers as Record<string, string>
    expect(headers["x-agente-provedor"]).toBe("agente-z")
    expect(headers.authorization).toBe("Bearer token-de-teste")
    expect(headers["content-type"]).toBe("application/json")
    expect(JSON.parse(String(init.body))).toEqual(REQUEST)
    expect(init.signal).toBeInstanceOf(AbortSignal)
    // Resposta devolvida crua (texto) — a barreira de contrato decide.
    expect(bruto).toBe('{"contratoVersao":1}')
  })

  it("sem token configurado não envia cabeçalho authorization", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => "{}" })
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpPersonalidadeTransporte(
      criarEnv({
        VITRINE_PERSONALIDADE_BFF_UPSTREAM: "http://provedor.local",
        VITRINE_PERSONALIDADE_BFF_TOKEN: "",
        VITRINE_PERSONALIDADE_TIMEOUT_MS: "60000",
      }),
    )
    await transporte.enviar(chamarPor())
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const headers = init.headers as Record<string, string>
    expect(headers.authorization).toBeUndefined()
  })

  it("lê config a cada chamada: mudar upstream/timeout no env muda o próximo request, sem código", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, text: async () => "{}" })
    vi.stubGlobal("fetch", fetchMock)
    const vars: Record<string, string | undefined> = {
      VITRINE_PERSONALIDADE_BFF_UPSTREAM: "http://provedor-antigo.local",
      VITRINE_PERSONALIDADE_TIMEOUT_MS: "60000",
    }
    const transporte = new HttpPersonalidadeTransporte(criarEnv(vars))

    await transporte.enviar(chamarPor())
    // Só configuração mudou entre as chamadas:
    vars.VITRINE_PERSONALIDADE_BFF_UPSTREAM = "http://provedor-novo.local"
    await transporte.enviar(chamarPor())

    const urls = fetchMock.mock.calls.map((chamada) => (chamada as [string, RequestInit])[0])
    expect(urls).toEqual([
      "http://provedor-antigo.local/personalidades",
      "http://provedor-novo.local/personalidades",
    ])
  })

  it("upstream não configurado falha nomeando a variável, sem tocar a rede", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpPersonalidadeTransporte(
      criarEnv({ VITRINE_PERSONALIDADE_TIMEOUT_MS: "60000" }),
    )
    await expect(transporte.enviar(chamarPor())).rejects.toThrow(/VITRINE_PERSONALIDADE_BFF_UPSTREAM/)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe("HttpPersonalidadeTransporte — falhas tipadas (sem swallow)", () => {
  it("HTTP não-2xx vira PersonalidadeTransporteError com motivo http e status", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 502, text: async () => "bad gateway" })
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpPersonalidadeTransporte(
      criarEnv({
        VITRINE_PERSONALIDADE_BFF_UPSTREAM: "http://provedor.local",
        VITRINE_PERSONALIDADE_TIMEOUT_MS: "60000",
      }),
    )
    const erro = await transporte.enviar(chamarPor()).catch((e: unknown) => e)
    expect(erro).toBeInstanceOf(PersonalidadeTransporteError)
    expect(erro).toMatchObject({ motivo: "http", status: 502 })
  })

  it("falha de rede vira PersonalidadeTransporteError com motivo rede (causa preservada)", async () => {
    const causa = new TypeError("fetch failed")
    const fetchMock = vi.fn().mockRejectedValue(causa)
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpPersonalidadeTransporte(
      criarEnv({
        VITRINE_PERSONALIDADE_BFF_UPSTREAM: "http://provedor.local",
        VITRINE_PERSONALIDADE_TIMEOUT_MS: "60000",
      }),
    )
    const erro = await transporte.enviar(chamarPor()).catch((e: unknown) => e)
    expect(erro).toBeInstanceOf(PersonalidadeTransporteError)
    expect(erro).toMatchObject({ motivo: "rede" })
    expect((erro as { cause?: unknown }).cause).toBe(causa)
  })

  it("timeout do AbortSignal vira PersonalidadeTransporteError com motivo timeout", async () => {
    const timeoutError = new Error("The operation was aborted due to timeout")
    timeoutError.name = "TimeoutError"
    const fetchMock = vi.fn().mockRejectedValue(timeoutError)
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpPersonalidadeTransporte(
      criarEnv({
        VITRINE_PERSONALIDADE_BFF_UPSTREAM: "http://provedor.local",
        VITRINE_PERSONALIDADE_TIMEOUT_MS: "1000",
      }),
    )
    const erro = await transporte.enviar(chamarPor({ timeoutMs: 1000 })).catch((e: unknown) => e)
    expect(erro).toBeInstanceOf(PersonalidadeTransporteError)
    expect(erro).toMatchObject({ motivo: "timeout" })
  })
})
