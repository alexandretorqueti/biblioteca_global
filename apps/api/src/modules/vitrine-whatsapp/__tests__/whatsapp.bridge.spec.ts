// @vitest-environment node
/**
 * Testes do HttpWhatsappVitrineTransporte (macro #10, posição 8/11 —
 * subtarefa 1). REQ-F-018, REQ-I-004, RF-22.
 *
 * `fetch` stubbado (padrão `provisionamento.bridge.spec.ts`/personaleza):
 * - upstream/token lidos POR CHAMADA (troca de env troca o destino sem
 *   instanciar de novo);
 * - caminhos exatos /api/whatsapp/login/start|status|provision|policy, métodos
 *   e bodies do contrato compartilhado já existente;
 * - Bearer somente com token configurado;
 * - falhas viram `WhatsappTransporteError` tipado (timeout/rede/http/config) —
 *   sem swallow; JSON malformado em 2xx é http-classificado; variável de
 *   ambiente ausente é `config` (permanente, distingue de indisponibilidade);
 * - resposta volta BRUTA (sem interpretação de forma — barreira do serviço).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { EnvService } from "../../../config/env.service"
import { HttpWhatsappVitrineTransporte } from "../whatsapp.bridge"
import { WhatsappTransporteError } from "../whatsapp.tipos"

type FetchInit = {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
}

const envStub = (overrides: Partial<Record<"upstream" | "token", string>> = {}) => {
  const state = { upstream: "http://gateway.local:3005", token: "segredo" }
  Object.assign(state, overrides)
  const env = {
    get vitrineWhatsappBffUpstream() {
      return state.upstream
    },
    get vitrineWhatsappBffToken() {
      return state.token
    },
  } as unknown as EnvService
  return { env, state }
}

function respostaOk(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as unknown as Response
}

/**
 * Captura a falha tipada: o resolve da transportadora é `unknown`, então um
 * `.catch(e => e as WhatsappTransporteError)` deixaria o tipo composto
 * `unknown`. Aqui a instanciação é checada de verdade — sucesso inesperado ou
 * erro de outra classe falham o teste alto.
 */
async function capturarErro(promise: Promise<unknown>): Promise<WhatsappTransporteError> {
  try {
    await promise
  } catch (e) {
    if (e instanceof WhatsappTransporteError) return e
    throw new Error(`esperava WhatsappTransporteError, recebeu ${String(e)}`, { cause: e })
  }
  throw new Error("esperava falha da transportadora, obtive sucesso")
}

let fetchMock: ReturnType<typeof vi.fn<() => Promise<Response>>>
let restore: () => void = () => undefined

beforeEach(() => {
  fetchMock = vi.fn<() => Promise<Response>>()
  const original = globalThis.fetch
  globalThis.fetch = fetchMock as unknown as typeof fetch
  restore = () => {
    globalThis.fetch = original
  }
})

afterEach(() => {
  restore()
})

describe("HttpWhatsappVitrineTransporte — chamadas ao gateway", () => {
  it("loginStart: POST /api/whatsapp/login/start com accountId e Bearer; devolve bruto", async () => {
    const { env } = envStub()
    const transporte = new HttpWhatsappVitrineTransporte(env)
    fetchMock.mockResolvedValue(respostaOk({ qr: "data:image/png;base64,AAA", expiresAt: "2026-11-29T03:00:00.000Z" }))

    const bruto = await transporte.loginStart("vitrine-ag-1")

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, FetchInit]
    expect(url).toBe("http://gateway.local:3005/api/whatsapp/login/start")
    expect(init.method).toBe("POST")
    expect(JSON.parse(init.body ?? "")).toEqual({ accountId: "vitrine-ag-1" })
    expect(init.headers?.authorization).toBe("Bearer segredo")
    expect(init.signal).toBeDefined()
    expect(bruto).toEqual({ qr: "data:image/png;base64,AAA", expiresAt: "2026-11-29T03:00:00.000Z" })
  })

  it("gatewayStatus: GET /api/whatsapp/status sem corpo", async () => {
    const { env } = envStub()
    const transporte = new HttpWhatsappVitrineTransporte(env)
    fetchMock.mockResolvedValue(respostaOk([]))

    await transporte.gatewayStatus()

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, FetchInit]
    expect(url).toBe("http://gateway.local:3005/api/whatsapp/status")
    expect(init.method).toBe("GET")
    expect(init.body).toBeUndefined()
  })

  it("provision: POST /api/whatsapp/provision com o trio completo", async () => {
    const { env } = envStub()
    const transporte = new HttpWhatsappVitrineTransporte(env)
    fetchMock.mockResolvedValue(respostaOk({ ok: true }))

    await transporte.provision({ accountId: "vitrine-ag-1", agentId: "ag-1", displayName: "Loja" })

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, FetchInit]
    expect(url).toBe("http://gateway.local:3005/api/whatsapp/provision")
    expect(JSON.parse(init.body ?? "")).toEqual({
      accountId: "vitrine-ag-1",
      agentId: "ag-1",
      displayName: "Loja",
    })
  })

  it("sincronizarPolitica: POST /api/whatsapp/policy com accountId/bloqueados/alcance; devolve bruto", async () => {
    const { env } = envStub()
    const transporte = new HttpWhatsappVitrineTransporte(env)
    fetchMock.mockResolvedValue(respostaOk({ ok: true }))

    const bruto = await transporte.sincronizarPolitica({
      accountId: "vitrine-ag-1",
      bloqueados: ["+5511999998888"],
      alcance: "lista_negra",
    })

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, FetchInit]
    expect(url).toBe("http://gateway.local:3005/api/whatsapp/policy")
    expect(init.method).toBe("POST")
    expect(JSON.parse(init.body ?? "")).toEqual({
      accountId: "vitrine-ag-1",
      bloqueados: ["+5511999998888"],
      alcance: "lista_negra",
    })
    expect(bruto).toEqual({ ok: true })
  })

  it("env lido POR CHAMADA: trocar upstream no env troca o destino na hora", async () => {
    const { env, state } = envStub()
    const transporte = new HttpWhatsappVitrineTransporte(env)
    fetchMock.mockResolvedValue(respostaOk([]))

    await transporte.gatewayStatus()
    state.upstream = "http://outro-gateway:9999/"
    await transporte.gatewayStatus()

    const segunda = fetchMock.mock.calls[1] as unknown as [string, FetchInit]
    expect(segunda[0]).toBe("http://outro-gateway:9999/api/whatsapp/status")
  })

  it("token vazio → sem cabeçalho authorization", async () => {
    const { env } = envStub({ token: "" })
    const transporte = new HttpWhatsappVitrineTransporte(env)
    fetchMock.mockResolvedValue(respostaOk([]))

    await transporte.gatewayStatus()

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, FetchInit]
    expect(init.headers?.authorization).toBeUndefined()
  })
})

describe("HttpWhatsappVitrineTransporte — classificação de falha", () => {
  it("upstream ausente no env → motivo config com a variável nomeada (sem fetch)", async () => {
    const env = {
      get vitrineWhatsappBffUpstream(): string {
        throw new Error(
          "Variável de ambiente ausente: VITRINE_WHATSAPP_BFF_UPSTREAM — copie .env.example para .env e ajuste.",
        )
      },
      vitrineWhatsappBffToken: "",
    } as unknown as EnvService
    const transporte = new HttpWhatsappVitrineTransporte(env)

    const erro = await capturarErro(
      transporte.sincronizarPolitica({ accountId: "c", bloqueados: [], alcance: "todos" }),
    )
    expect(erro).toBeInstanceOf(WhatsappTransporteError)
    expect(erro.motivo).toBe("config")
    expect(erro.message).toContain("VITRINE_WHATSAPP_BFF_UPSTREAM")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("policy com HTTP não-2xx → motivo http com status preservado", async () => {
    const { env } = envStub()
    const transporte = new HttpWhatsappVitrineTransporte(env)
    fetchMock.mockResolvedValue(respostaOk({ error: "not found" }, 404))

    const erro = await capturarErro(
      transporte.sincronizarPolitica({ accountId: "c", bloqueados: [], alcance: "lista_negra" }),
    )
    expect(erro.motivo).toBe("http")
    expect(erro.status).toBe(404)
  })

  it("HTTP não-2xx → motivo http com status preservado", async () => {
    const { env } = envStub()
    const transporte = new HttpWhatsappVitrineTransporte(env)
    fetchMock.mockResolvedValue(respostaOk({ error: "boom" }, 500))

    const erro = await capturarErro(transporte.loginStart("c"))
    expect(erro).toBeInstanceOf(WhatsappTransporteError)
    expect(erro.motivo).toBe("http")
    expect(erro.status).toBe(500)
  })

  it("falha de rede → motivo rede", async () => {
    const { env } = envStub()
    const transporte = new HttpWhatsappVitrineTransporte(env)
    fetchMock.mockRejectedValue(new TypeError("fetch failed"))

    const erro = await capturarErro(transporte.gatewayStatus())
    expect(erro).toBeInstanceOf(WhatsappTransporteError)
    expect(erro.motivo).toBe("rede")
  })

  it("abort/timeout → motivo timeout", async () => {
    const { env } = envStub()
    const transporte = new HttpWhatsappVitrineTransporte(env)
    const timeout = Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" })
    fetchMock.mockRejectedValue(timeout)

    const erro = await capturarErro(
      transporte.provision({ accountId: "c", agentId: "a", displayName: "n" }),
    )
    expect(erro).toBeInstanceOf(WhatsappTransporteError)
    expect(erro.motivo).toBe("timeout")
  })

  it("2xx com JSON malformado → http-classificado (forma é do serviço)", async () => {
    const { env } = envStub()
    const transporte = new HttpWhatsappVitrineTransporte(env)
    fetchMock.mockResolvedValue(respostaOk("isso não é json"))

    const erro = await capturarErro(transporte.gatewayStatus())
    expect(erro).toBeInstanceOf(WhatsappTransporteError)
    expect(erro.motivo).toBe("http")
  })

  it("corpo 2xx vazio → undefined (o parse strict do serviço decide)", async () => {
    const { env } = envStub()
    const transporte = new HttpWhatsappVitrineTransporte(env)
    fetchMock.mockResolvedValue(respostaOk(""))
    await expect(transporte.gatewayStatus()).resolves.toBeUndefined()
  })
})
