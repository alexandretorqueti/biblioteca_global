import { beforeEach, describe, expect, it, vi } from "vitest"
import { ForjadorBridgeService } from "../forjador.bridge"

// O contrato real do console (provado ao vivo em 2026-12-09):
// - GET /api/chat/history exige `sessionKey` e RECUSA parâmetros extras
//   (strict validation → 400 VALIDATION_ERROR se vier `maxChars`).
// - GET /api/sessions/describe usa `key`.
// Estes travam o formato da query para não regredir de novo.
const chamadas: Array<{ path: string; method: string }> = []
let proximoStatus = 200
let proximoBody: unknown = {}

vi.mock("node:http", () => {
  const request = (options: { path: string; method?: string }, callback: (res: unknown) => void) => {
    chamadas.push({ path: options.path, method: options.method ?? "GET" })
    const listeners: Record<string, Array<(arg?: unknown) => void>> = {}
    const res = {
      statusCode: proximoStatus,
      setEncoding: () => undefined,
      on: (evento: string, cb: (arg?: unknown) => void) => { (listeners[evento] ??= []).push(cb) },
      emit: (evento: string, arg?: unknown) => { for (const cb of listeners[evento] ?? []) cb(arg) },
    }
    callback(res)
    queueMicrotask(() => {
      res.emit("data", JSON.stringify(proximoBody))
      res.emit("end")
    })
    return { on: () => undefined, write: () => undefined, end: () => undefined, destroy: () => undefined }
  }
  return { request, default: { request } }
})

const SESSION_KEY = "agent:…5585"

function novoBridge() {
  const config = { get: (chave: string) => (
    chave === "FORJADOR_BFF_UPSTREAM" ? "http://console.test:6280"
      : chave === "FORJADOR_BFF_TOKEN" ? "tok" : undefined
  ) } as never
  return new ForjadorBridgeService(config)
}

beforeEach(() => {
  chamadas.length = 0
  proximoStatus = 200
  proximoBody = {}
})

function ultimaPath(): string {
  const entrada = chamadas.at(-1)
  if (!entrada) throw new Error("nenhuma chamada HTTP registrada")
  return entrada.path
}

describe("ForjadorBridgeService — contrato de query do console", () => {
  it("history() envia apenas sessionKey na query (sem maxChars — causa do 400)", async () => {
    proximoBody = { messages: [{ role: "assistant", content: "olá" }] }
    const mensagens = await novoBridge().history({ sessionKey: SESSION_KEY, maxChars: 200_000 })
    expect(chamadas).toHaveLength(1)
    const url = new URL(`http://console.test${ultimaPath()}`)
    expect(url.pathname).toBe("/api/chat/history")
    expect(url.searchParams.get("sessionKey")).toBe(SESSION_KEY)
    expect([...url.searchParams.keys()]).toEqual(["sessionKey"])
    expect(mensagens).toEqual([{ role: "agent", text: "olá" }])
  })

  it("history() aplica maxChars localmente, truncando o texto retornado", async () => {
    proximoBody = { messages: [{ role: "agent", text: "x".repeat(500) }] }
    const mensagens = await novoBridge().history({ sessionKey: SESSION_KEY, maxChars: 100 })
    expect(mensagens[0]?.text).toHaveLength(100)
    expect(ultimaPath()).not.toContain("maxChars")
  })

  it("describe() mantém o contrato verificado: /api/sessions/describe?key=***&agentId=…", async () => {
    proximoBody = { status: "idle", hasActiveRun: false }
    const estado = await novoBridge().describe({ sessionKey: SESSION_KEY, agentId: "definicao-personalidade-agentes" })
    const url = new URL(`http://console.test${ultimaPath()}`)
    expect(url.pathname).toBe("/api/sessions/describe")
    expect(url.searchParams.get("key")).toBe(SESSION_KEY)
    expect(url.searchParams.get("agentId")).toBe("definicao-personalidade-agentes")
    expect(estado).toEqual({ status: "idle", hasActiveRun: false })
  })

  it("history() propaga 400 do console como erro identificável", async () => {
    proximoStatus = 400
    await expect(novoBridge().history({ sessionKey: SESSION_KEY }))
      .rejects.toThrow("Console HTTP 400: /api/chat/history")
  })
})
