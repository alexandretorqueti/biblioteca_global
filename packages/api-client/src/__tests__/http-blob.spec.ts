// @vitest-environment node
/**
 * F-UI-2 — `responseType: "blob"` no ApiHttpClient: entrega os bytes crus da
 * resposta (stream de artefato da peça via GET /geracao/pecas/:id/artefato)
 * sem passar por JSON/text, preservando injeção de token e recuperação de
 * sessão. Fakes sem `blob()` caem no fallback `text()`.
 */
import { describe, expect, it } from "vitest"
import { ApiHttpClient } from "../http"
import type { FetchFn, TokenStore } from "../types"

function tokensFake(): TokenStore {
  return {
    getAccessToken: () => "access-1",
    getRefreshToken: () => "refresh-1",
    setAccessToken: () => undefined,
    setRefreshToken: () => undefined,
  }
}

describe("ApiHttpClient — responseType blob (F-UI-2 artefato da peça)", () => {
  it("retorna o Blob cru com Authorization injetado", async () => {
    const bytes = new Blob(["bytes-do-artefato"], { type: "image/png" })
    let urlVista = ""
    let headersVistos: Record<string, string> = {}
    const handler: FetchFn = async (url, init) => {
      urlVista = url
      headersVistos = init.headers
      return { status: 200, json: async () => ({}), blob: async () => bytes }
    }
    const http = new ApiHttpClient({
      baseUrl: "http://api.test/api",
      tokens: tokensFake(),
      fetchImpl: handler,
    })

    const resultado = await http.request<Blob>("GET", "/geracao/pecas/10/artefato", {
      responseType: "blob",
      query: { tipo: "thumbnail" },
    })

    expect(resultado).toBe(bytes)
    expect(urlVista).toBe("http://api.test/api/geracao/pecas/10/artefato?tipo=thumbnail")
    expect(headersVistos.Authorization).toBe("Bearer access-1")
  })

  it("fake sem blob() cai no fallback text() (compatibilidade)", async () => {
    const handler: FetchFn = async () => ({
      status: 200,
      json: async () => ({}),
      text: async () => "fallback-texto",
    })
    const http = new ApiHttpClient({
      baseUrl: "http://api.test/api",
      tokens: tokensFake(),
      fetchImpl: handler,
    })

    const resultado = await http.request<string>("GET", "/geracao/pecas/1/artefato", {
      responseType: "blob",
    })
    expect(resultado).toBe("fallback-texto")
  })

  it("erro HTTP com blob propaga ApiClientError (404 de artefato inexistente)", async () => {
    const handler: FetchFn = async () => ({
      status: 404,
      json: async () => ({ message: "artefato não encontrado" }),
      blob: async () => new Blob([""]),
    })
    const http = new ApiHttpClient({
      baseUrl: "http://api.test/api",
      tokens: tokensFake(),
      fetchImpl: handler,
    })

    await expect(
      http.request("GET", "/geracao/pecas/99/artefato", { responseType: "blob" }),
    ).rejects.toMatchObject({ status: 404 })
  })
})
