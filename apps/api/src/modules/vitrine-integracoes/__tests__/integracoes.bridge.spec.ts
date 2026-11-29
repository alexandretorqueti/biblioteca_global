// @vitest-environment node
/**
 * Testes unitários do HttpIntegracoesTransporte (macro #10, posição 9/11 —
 * subtarefa 3; REQ-F-026, REQ-NF-002). `fetch` global stubada (mesmo padrão
 * de `provisionamento.bridge.spec`): nenhuma rede real.
 *
 * Cobre: GET com headers/signal exatos e JSON parseado; HEAD sem corpo;
 * corpo não-JSON como `{ texto }`; truncamento em 1 MB; bloqueio estrutural
 * de método de escrita ANTES da rede; classificação tipada (rede/timeout/5xx
 * = transitoria, 4xx = permanente, `error.code` do corpo preservado); e a
 * prova de que mensagem nenhuma jamais cita cabeçalhos (credencial) nem o
 * corpo da resposta.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { HttpIntegracoesTransporte, LIMITE_BYTES_RESPOSTA } from "../integracoes.bridge"
import { IntegracaoExternaError, type MetodoPermitido } from "../execucao-tipos"

const SEGREGO = "***"

afterEach(() => {
  vi.unstubAllGlobals()
})

function respostaStub(init: { ok: boolean; status: number; body?: string }) {
  return {
    ok: init.ok,
    status: init.status,
    text: async () => init.body ?? "",
  }
}

describe("HttpIntegracoesTransporte — chamadas", () => {
  it("GET exato: url/método/headers pass-through + AbortSignal; 2xx JSON parseado", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(respostaStub({ ok: true, status: 200, body: '{"estoque":5}' }))
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpIntegracoesTransporte()

    const resposta = await transporte.executar({
      url: "https://api.cliente.local/v1/ping",
      metodo: "GET",
      headers: { accept: "application/json", authorization: SEGREGO },
    })

    expect(resposta).toEqual({ status: 200, dados: { estoque: 5 } })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://api.cliente.local/v1/ping")
    expect(init.method).toBe("GET")
    expect(init.headers).toEqual({ accept: "application/json", authorization: SEGREGO })
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it("HEAD não lê corpo em dados; 2xx com corpo vazio devolve dados null", async () => {
    const fetchMock = vi.fn().mockResolvedValue(respostaStub({ ok: true, status: 204 }))
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpIntegracoesTransporte()

    await expect(
      transporte.executar({ url: "https://a.b/x", metodo: "HEAD", headers: {} }),
    ).resolves.toEqual({ status: 204, dados: null })

    const GETMOCK = vi.fn().mockResolvedValue(respostaStub({ ok: true, status: 200, body: "   " }))
    vi.stubGlobal("fetch", GETMOCK)
    await expect(
      transporte.executar({ url: "https://a.b/x", metodo: "GET", headers: {} }),
    ).resolves.toEqual({ status: 200, dados: null })
  })

  it("corpo não-JSON vira { texto } e corpo gigante é truncado em LIMITE_BYTES_RESPOSTA", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        respostaStub({ ok: true, status: 200, body: "x".repeat(LIMITE_BYTES_RESPOSTA + 1000) }),
      )
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpIntegracoesTransporte()

    const resposta = await transporte.executar({ url: "https://a.b/x", metodo: "GET", headers: {} })
    expect(resposta.dados).toMatchObject({ texto: "x".repeat(LIMITE_BYTES_RESPOSTA) })
  })

  it("método de escrita é bloqueado ANTES de tocar a rede", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const transporte = new HttpIntegracoesTransporte()

    await expect(
      transporte.executar({
        url: "https://a.b/x",
        metodo: "POST" as MetodoPermitido,
        headers: { authorization: SEGREGO },
      }),
    ).rejects.toMatchObject({
      name: "IntegracaoExternaError",
      classe: "permanente",
      motivo: "metodo_bloqueado",
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe("HttpIntegracoesTransporte — classificação e sanitize", () => {
  it("erro de rede → transitoria/rede; TimeoutError → transitoria/timeout", async () => {
    const rede = vi.fn().mockRejectedValue(new TypeError("fetch failed: ECONNREFUSED"))
    vi.stubGlobal("fetch", rede)
    await expect(
      new HttpIntegracoesTransporte().executar({ url: "https://a.b", metodo: "GET", headers: {} }),
    ).rejects.toMatchObject({ classe: "transitoria", motivo: "rede" })

    const timeout = vi.fn().mockRejectedValue(
      Object.assign(new Error("The operation was aborted due to timeout"), {
        name: "TimeoutError",
      }),
    )
    vi.stubGlobal("fetch", timeout)
    await expect(
      new HttpIntegracoesTransporte().executar({
        url: "https://a.b",
        metodo: "GET",
        headers: {},
        timeoutMs: 1234,
      }),
    ).rejects.toMatchObject({ classe: "transitoria", motivo: "timeout" })
  })

  it("5xx = transitoria com status; error.code do corpo preservado", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      respostaStub({
        ok: false,
        status: 503,
        body: JSON.stringify({ error: { code: "RATE_LIMITED", message: "lento" } }),
      }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const erro = await new HttpIntegracoesTransporte()
      .executar({ url: "https://a.b", metodo: "GET", headers: {} })
      .catch((e) => e)
    expect(erro).toBeInstanceOf(IntegracaoExternaError)
    expect((erro as IntegracaoExternaError).classe).toBe("transitoria")
    expect((erro as IntegracaoExternaError).status).toBe(503)
    expect((erro as IntegracaoExternaError).codigo).toBe("RATE_LIMITED")
  })

  it("4xx = permanente", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(respostaStub({ ok: false, status: 401, body: '{"error":"no"}' }))
    vi.stubGlobal("fetch", fetchMock)

    const erro = (await new HttpIntegracoesTransporte()
      .executar({ url: "https://a.b", metodo: "GET", headers: {} })
      .catch((e) => e)) as IntegracaoExternaError
    expect(erro).toBeInstanceOf(IntegracaoExternaError)
    expect(erro.classe).toBe("permanente")
    expect(erro.status).toBe(401)
  })

  it("nenhuma mensagem de erro cita o cabeçalho de credencial nem o corpo devolvido", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(respostaStub({ ok: false, status: 500, body: "detalhe interno confidencial" }))
    vi.stubGlobal("fetch", fetchMock)

    const erro = (await new HttpIntegracoesTransporte()
      .executar({
        url: "https://a.b",
        metodo: "GET",
        headers: { authorization: SEGREGO },
      })
      .catch((e) => e)) as IntegracaoExternaError
    expect(erro.message).toBe("API externa respondeu HTTP 500")
    expect(String(erro)).not.toContain(SEGREGO)
    expect(String(erro)).not.toContain("detalhe interno confidencial")
    expect(String(erro.cause ?? "")).not.toContain(SEGREGO)
  })
})
