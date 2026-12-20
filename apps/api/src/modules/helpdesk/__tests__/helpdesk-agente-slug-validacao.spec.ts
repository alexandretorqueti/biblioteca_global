// @vitest-environment node
// Subtarefa R1 da tarefa «HelpDesk: validação/fallback do agente na sessão, feedback de indisponibilidade na UI e robustez realtime (C1-C3)» — classe «Administrador Global» (incidente 2026-12-18, projeto 6241): nomes de exibição com espaço/maiúscula persistidos no catálogo geravam sessionKey inválida e o console BFF rejeitava TODA a cadeia com HTTP 500 ("sessions.create key agent (...) does not match agentId"), deixando o usuário sem resposta. Specs ADITIVOS desta subtarefa — SEM rede nem LLM: o probe do bridge é exercitado via vi.mock("node:http") (mesmo padrão funcional autocontido de forjador.bridge.spec.ts), nunca contra o console real.

import { Logger } from "@nestjs/common"
import { SLUG_AGENTE_REGEX } from "../helpdesk.service"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { HelpDeskBridgeService } from "../helpdesk.bridge"
import { HelpDeskService } from "../helpdesk.service"

const ENV = "HELPDESK_OPENCLAW_AGENT_ID"

// ── Mock HTTP autocontido (fábrica síncrona; mesmo padrão funcional de forjador.bridge.spec.ts; SEM rede) ────

/** Controles do mock — cada chamada bffFetch consome um destino próprio. */
let proximoStatusHttp = 200
let proximoBodyHttp: unknown = {}
let erroProximaChamada: Error | undefined

const chamadasHttp: Array<{ path: string }> = []

vi.mock("node:http", () => {
  /** Resposta simulada com API mínima do IncomingMessage (listeners manuais). */
  interface ResSimulada {
    statusCode: number
    setEncoding(enc?: string): undefined
    on(evento: string, cb?: (...args: unknown[]) => void): this
    emitAll(): void
  }

  function makeRes(statusCode: number, corpo: unknown): ResSimulada {
    const listeners: Record<string, Array<(arg?: unknown) => void>> = {}
    const res: ResSimulada = {
      statusCode,
      setEncoding: () => undefined as never,
      on(evento: string, cb?: (...args: unknown[]) => void): ResSimulada { (listeners[evento] ??= []).push(cb as (...a: unknown[]) => void); return this },
      emitAll(): void { for (const [ev, cbs] of Object.entries(listeners)) { const arg = ev === "data" ? JSON.stringify(corpo) : undefined; for (const cb of cbs) cb(arg) } },
    }
    return res as never as ResSimulada
  }

  const request = ((options: { path: string }, callback?: (res: unknown) => void) => {
    chamadasHttp.push({ path: options.path })

    // Estado da requisição simulada — finalize assíncrono após end() (bffFetch chama end logo após registrar handlers).
    let ended = false
    const reqListeners: Record<string, Array<(arg?: unknown) => void>> = {}

    const finalizeReq = (): void => {
      if (erroProximaChamada) {
        const err = erroProximaChamada
        erroProximaChamada = undefined // consome — cada chamada tem um destino próprio
        queueMicrotask(() => { for (const cb of reqListeners["error"] ?? []) cb(err) })
        return
      }
      const resEmitter = makeRes(proximoStatusHttp, proximoBodyHttp ?? {})
      callback?.(resEmitter as unknown as never)
      queueMicrotask(() => resEmitter.emitAll())
    }

    type ReqMockShape = { on(evento: string, cb?: (...args: unknown[]) => void): ReqMockShape; write(..._args: unknown[]): boolean; end(): void; destroy(): void }

    const reqObjeto: ReqMockShape = {
      on(evento: string, cb?: (...args: unknown[]) => void): ReqMockShape { (reqListeners[evento] ??= []).push(cb as (...a: unknown[]) => void); return this },
      write(): boolean { return true },
      end(): void { if (!ended) { ended = true; queueMicrotask(finalizeReq) } },
      destroy(): void {},
    }

    return reqObjeto as never as ReturnType<typeof import("node:http").request>
  }) as typeof import("node:http").request

  return { request, default: { request } }
})

describe("SLUG_AGENTE_REGEX — critério mínimo de slug válido (R1)", () => {
  const slugsValidos: string[] = ["biblioteca-global", "programador-senior", "sistema-adm-global", "marketing-global", "agente2", "a.b_c-d9"]

  it.each(slugsValidos)(
    "regex aceita %j como válido",
    async (slug) => {
      expect(SLUG_AGENTE_REGEX.test(slug)).toBe(true)
    },
  )

  it.each(["Administrador Global", "Marketing Global", "BIBLIOTECA-Global", "", "   ", "-leading-hyphen", ".dot-first", "_underscore-first"])(
    "regex rejeita %j (classe do incidente: espaço/maiúscula)",
    async (valor) => {
      expect(SLUG_AGENTE_REGEX.test(valor)).toBe(false)
    },
  )
})
// ── Helpers compartilhados (aditivos; nenhum spec existente é tocado) ─────────

type ServiceInterno = { resolverIdentificadorOpenClaw(agenteId: string, projetoId?: number | null): Promise<string> }

/** Chama o chokepoint privado sem conhecer a assinatura completa do serviço. */
const resolverDoServidor = (service: object): ((agenteId: string, projetoId?: number | null) => Promise<string>) =>
  (service as unknown as ServiceInterno).resolverIdentificadorOpenClaw.bind(service)

let warnsCapturados: Array<Array<unknown>> = []
let loggerWarnOriginalDescritor: PropertyDescriptor | undefined

/** Substitui Logger.prototype.warn por espião gravando em warnsCapturados (Logger usa prototype chain). */
function espionarWarnsDoLogger(): void {
  if (!loggerWarnOriginalDescritor) {
    const d = Object.getOwnPropertyDescriptor(Logger.prototype, "warn") ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Logger.prototype), "warn")
    if (d?.value !== undefined) loggerWarnOriginalDescritor = d
  }
  ;(Logger.prototype as unknown as { warn: (...args: unknown[]) => void }).warn = ((...args: unknown[]) => { warnsCapturados.push(args); }) as never
}

afterEach(() => {
  warnsCapturados = []
  if (loggerWarnOriginalDescritor?.value !== undefined) {
    Object.defineProperty(Logger.prototype, "warn", loggerWarnOriginalDescritor)
    loggerWarnOriginalDescritor = undefined
  }
})

beforeEach(() => vi.stubEnv(ENV, "")) // ambiente global pode ter a env do deploy green

/** Serviço mínimo para o chokepoint isoladamente (sem coreDb/realtime; catálogo parametrizável). */
function makeResolverComCatalogo(catalogoAgentes: Array<{ nome: string }>): HelpDeskService {
  const catalogDb = { select: () => ({ from: () => ({ where: () => ({ limit: async () => catalogoAgentes }) }) }), execute: vi.fn() } as never
  const factoryObter = vi.fn(async () => catalogDb) as unknown as ConstructorParameters<typeof HelpDeskService>[0] & { obter?: ReturnType<typeof vi.fn> }
  return new HelpDeskService(factoryObter, {} as never, makeBridgeStub() as never)
}

/** Bridge stub com os métodos que o fluxo exercita — zero rede. */
function makeBridgeStub(): Record<string, unknown> {
  return {
    isConfigured: vi.fn(() => true),
    resolveSession: vi.fn(async (input: { agenteId: string; usuarioId: number; projetoId: number }) => ({ sessionKey: `agent:${input.agenteId}:${input.projetoId}_${input.usuarioId}`, existing: false, novaConfirmada: false })),
    resolverPromptAtendimento: vi.fn(async () => "PROMPT ATIVO"),
    estadoHistoricoConsole: vi.fn(async (): Promise<"vazio"> => "vazio"),
    prefixarInstrucoes: vi.fn((instrucoes: string | undefined, texto: string) => `${(instrucoes ?? "").trim() ? `[INSTRUÇÕES DE ATENDIMENTO]\n${instrucoes}\n\n` : ""}${texto}`),
    sendWithChain: vi.fn(async () => ({ ok: true, processing: true, runId: "run-1" })),
    obterRespostaPorCursor: vi.fn(async () => undefined),
    getHistory: vi.fn(async () => [] as Array<Record<string, unknown>>),
    sessaoEmProcessamento: vi.fn(async () => true),
  }
}

describe("HelpDeskService — R1 slug inválido cai no default com WARN (classe «Administrador Global»)", () => {
  it("slug inválido no passthrough não-numérico resolve para o default e loga WARN com projetoId/original/final", async () => {
    espionarWarnsDoLogger() // antes de criar a instância? Logger é por-instância mas o proto é compartilhado → ok em qualquer ordem

    const resultado = await resolverDoServidor(makeResolverComCatalogo([]))("Administrador Global", 6241)

    expect(resultado).toBe("biblioteca-global")
    expect(warnsCapturados.length).toBeGreaterThan(0)
    const texto = JSON.stringify(warnsCapturados.at(-1))
    expect(texto).toContain("[helpdesk]")
    expect(texto).toContain("'Administrador Global'") // agente original
    expect(texto).toContain("projetoId=6241") // projetoId do chamador
    expect(texto).toContain("'biblioteca-global'") // identificador final
  })

  it("nome de catálogo inválido ('Marketing Global') cai no default após lookup numérico — o gate pega a classe mesmo vindo do banco", async () => {
    espionarWarnsDoLogger()

    // Instância direta com catálogo próprio (mesmo shape dos specs existentes).
    const catalogDbLocal = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ nome: "Marketing Global" }] }) }) }), execute: vi.fn(async () => [[{ modelo: "modelo-teste" }]]) } as never
    const factoryLocal = { obter: vi.fn(async () => catalogDbLocal) } as unknown as ConstructorParameters<typeof HelpDeskService>[0] & { obter?: ReturnType<typeof vi.fn> }
    const serviceLocal = new HelpDeskService(factoryLocal, {} as never, makeBridgeStub() as never)

    const resultado = await resolverDoServidor(serviceLocal)("26")

    expect(resultado).toBe("biblioteca-global")
    expect(JSON.stringify(warnsCapturados.at(-1))).toContain("'Marketing Global'")
  })

  it("slug válido preserva o passthrough sem tocar no catálogo (comportamento pré-fix idêntico)", async () => {
    espionarWarnsDoLogger()

    // Factory cujo `obter` LANÇA se for consultado — prova de que slug não-numérico válido nunca toca o catálogo.
    const factoryTrava = { get obter(): never { throw new Error("catálogo consultado indevidamente para slug não-numérico"); } } as unknown as ConstructorParameters<typeof HelpDeskService>[0]
    const servicePassthrough = new HelpDeskService(factoryTrava, {} as never, makeBridgeStub() as never)

    expect(await resolverDoServidor(servicePassthrough)("programador-senior", 9)).toBe("programador-senior")
  })

  it("entrada vazia também é rejeitada pela regex mínima e cai no default", async () => {
    espionarWarnsDoLogger()

    expect(await resolverDoServidor(makeResolverComCatalogo([]))("", null)).toBe("biblioteca-global")
  })

  it("env HELPDESK_OPENCLAW_AGENT_ID mantém prioridade absoluta — mesmo com entrada inválida, sem WARN de fallback", async () => {
    vi.stubEnv(ENV, "helpdesk-atendente-restrito")
    espionarWarnsDoLogger()

    expect(await resolverDoServidor(makeResolverComCatalogo([]))("Administrador Global", 6241)).toBe("helpdesk-atendente-restrito")
    expect(warnsCapturados.length).toBe(0) // env definida ⇒ nenhum warn do gate R1 (prioridade preservada exatamente como hoje)
  })
})

describe("HelpDeskBridgeService.agenteExisteNoConsole — probe NUNCA bloqueante (R1)", () => {
  beforeEach(() => { chamadasHttp.length = 0; erroProximaChamada = undefined; proximoStatusHttp = 200; proximoBodyHttp = {} })

  function novoBridge(): HelpDeskBridgeService {
    return new HelpDeskBridgeService({ get: (k: string) => k === "OPENCLAW_CONSOLE_URL" ? "http://console.test:9" : "tok-probe" } as never)
  }

  it("sessão existente/qualquer resposta sem sinal negativo ⇒ true e UMA chamada ao describe com a chave de probe", async () => {
    proximoStatusHttp = 200; proximoBodyHttp = { exists: false }
    const bridge = novoBridge()

    await expect(bridge.agenteExisteNoConsole("programador-senior")).resolves.toBe(true)

    expect(chamadasHttp).toHaveLength(1)
    // O bffFetch monta a query com URLSearchParams → os dois-pontos da sessionKey chegam codificados como %3A.
    const caminhoProbeSintetico = chamadasHttp[0]!.path
expect(new URL(`http://x${caminhoProbeSintetico}`).searchParams.get("key")).toBe("agent:programador-senior:__helpdesk_probe__")
  })

  it("HTTP != 2xx (ex.: o 401 do /api/agents no incidente) ⇒ segue como válido + WARN, sem lançar", async () => {
    espionarWarnsDoLogger()
    proximoStatusHttp = 401; proximoBodyHttp = {}
    const bridge = novoBridge()

    await expect(bridge.agenteExisteNoConsole("agente-invalido-com-espaco")).resolves.toBe(true) // nunca bloqueante
    expect(warnsCapturados.some((w) => JSON.stringify(w).includes("[helpdesk]"))).toBe(true)
  })

  it("timeout/rede também seguem como válidos e logam sem propagar exceção", async () => {
    espionarWarnsDoLogger()
    erroProximaChamada = new Error("ETIMEDOUT")
    const bridge = novoBridge()

    let threw = false
    try { await bridge.agenteExisteNoConsole("qualquer-coisa") } catch { threw = true }

    expect(threw).toBe(false) // nenhuma consulta pode transformar envio em erro
    expect(warnsCapturados.some((w) => JSON.stringify(w).includes("[helpdesk]"))).toBe(true)
  })

  it("aceita sessionKey REAL da sessão no probe (formato canônico agent:<agente>:<p>_<u>)", async () => {
    proximoStatusHttp = 404; proximoBodyHttp = { error: { code: "NOT_FOUND", message: "Session not found" } }
    const bridge = novoBridge()

    // Chamador pode passar a chave real; NOT_FOUND de sessão segue como válido (nunca bloqueante).
    await expect(bridge.agenteExisteNoConsole("biblioteca-global", "agent:biblioteca-global:6241_5162")).resolves.toBe(true)

    // O probe usa a chave REAL informada pelo chamador (não a sintética de namespace): decodifica e compara literal.
    const caminhoProbe = chamadasHttp[0]!.path
    const queryProbe = new URL(`http://x${caminhoProbe}`).searchParams.get("key") ?? ""
    expect(queryProbe).toBe("agent:biblioteca-global:6241_5162")
  })

  it("código de erro explícito de agente inexistente é o único sinal negativo aceito (hoje não observado)", async () => {
    proximoStatusHttp = 200; proximoBodyHttp = { error: { code: "AGENT_NOT_FOUND" } }
    const bridge = novoBridge()

    await expect(bridge.agenteExisteNoConsole("fantasma")).resolves.toBe(false)
  })

  it("NOT_FOUND de SESSÃO não prova ausência de agente ⇒ segue como válido (evidência empírica do incidente)", async () => {
    proximoStatusHttp = 404; proximoBodyHttp = { error: { code: "NOT_FOUND", message: "Session not found" } }
    const bridge = novoBridge()

    await expect(bridge.agenteExisteNoConsole("biblioteca-global")).resolves.toBe(true)
  })
})
