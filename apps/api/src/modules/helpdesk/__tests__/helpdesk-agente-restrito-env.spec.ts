// @vitest-environment node
// Trava estrutural do atendimento (incidente 2026-12-10, tarefa
// helpdesk-agente-restrito-escrita-1 — subtarefa 1): a env
// HELPDESK_OPENCLAW_AGENT_ID, quando definida, força o agente OpenClaw
// dedicado de atendimento no chokepoint resolverIdentificadorOpenClaw — que é
// o único ponto por onde todo identificador de agente das sessões de
// atendimento passa (enviarMensagem, reidratação do reconciler, status/polling
// e reingestão do histórico). Sem a env (ausente, vazia ou só espaços), o
// comportamento deve ser idêntico ao anterior: passthrough de não-numérico,
// lookup do nome em core.agentes e fallback defaultAgentId.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { HelpDeskService } from "../helpdesk.service"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import type { RealtimeService } from "../../realtime/realtime.service"
import { helpdeskMensagens, helpdeskSessoes } from "../../../../../../database/schema"

const ENV = "HELPDESK_OPENCLAW_AGENT_ID"

// Hermeticidade do gate: o processo do runner pode herdar
// HELPDESK_OPENCLAW_AGENT_ID do ambiente de deploy (.env/compose). Os casos
// "sem env" abaixo assumem a variável AUSENTE, e vi.unstubAllEnvs() só desfaz
// stubs — não a env herdada. Limpamos o valor original antes dos testes e o
// restauramos depois, sem depender de como o gate invoca o vitest.
const ENV_HERDADA = process.env[ENV]
beforeAll(() => {
  delete process.env[ENV]
})
afterAll(() => {
  if (ENV_HERDADA === undefined) delete process.env[ENV]
  else process.env[ENV] = ENV_HERDADA
})

type ResolverPrivado = { resolverIdentificadorOpenClaw(agenteId: string): Promise<string> }

/** Serviço mínimo para testar a resolução de agente (sem HTTP/LLM real). */
function makeService(catalogoAgentes: Array<{ nome: string }>) {
  const obter = vi.fn(async () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => catalogoAgentes,
        }),
      }),
    }),
  }))
  const factory = { obter } as unknown as ProjectDbFactory
  const service = new HelpDeskService(
    factory,
    {} as never, // coreDb não é exercitado na resolução de agente
    { isConfigured: vi.fn(() => true) } as never,
    undefined as never,
    undefined as never, // realtime ausente → construtor não registra provider
    undefined as never,
    undefined as never,
    undefined as never,
  )
  return { service, obter }
}

describe("HelpDeskService — override HELPDESK_OPENCLAW_AGENT_ID no chokepoint", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("com env definido, retorna o agente configurado para id numérico, nome de catálogo e default, sem consultar o catálogo", async () => {
    vi.stubEnv(ENV, "helpdesk-atendente")
    const { service, obter } = makeService([{ nome: "nome-catalogo" }])
    const r = service as unknown as ResolverPrivado

    expect(await r.resolverIdentificadorOpenClaw("42")).toBe("helpdesk-atendente")
    expect(await r.resolverIdentificadorOpenClaw("programador-senior")).toBe("helpdesk-atendente")
    expect(await r.resolverIdentificadorOpenClaw("biblioteca-global")).toBe("helpdesk-atendente")
    expect(obter).not.toHaveBeenCalled()
  })

  it("env com espaços ao redor é aparada e usada", async () => {
    vi.stubEnv(ENV, "  helpdesk-atendente  ")
    const { service } = makeService([{ nome: "nome-catalogo" }])
    const r = service as unknown as ResolverPrivado
    expect(await r.resolverIdentificadorOpenClaw("7")).toBe("helpdesk-atendente")
  })

  it("sem env, preserva a cadeia atual: id numérico → nome do catálogo", async () => {
    const { service, obter } = makeService([{ nome: "nome-catalogo" }])
    const r = service as unknown as ResolverPrivado
    expect(await r.resolverIdentificadorOpenClaw("42")).toBe("nome-catalogo")
    expect(obter).toHaveBeenCalledTimes(1)
  })

  it("sem env, id numérico inexistente no catálogo cai no default 'biblioteca-global'", async () => {
    const { service } = makeService([])
    const r = service as unknown as ResolverPrivado
    expect(await r.resolverIdentificadorOpenClaw("999")).toBe("biblioteca-global")
  })

  it("sem env, entrada não-numérica é passthrough sem tocar no catálogo", async () => {
    const { service, obter } = makeService([{ nome: "nome-catalogo" }])
    const r = service as unknown as ResolverPrivado
    expect(await r.resolverIdentificadorOpenClaw("programador-senior")).toBe("programador-senior")
    expect(obter).not.toHaveBeenCalled()
  })

  it("env vazia ou só-espaços equivale a ausente (lookup do catálogo mantido)", async () => {
    vi.stubEnv(ENV, "")
    const vazio = makeService([{ nome: "nome-catalogo" }])
    const rv = vazio.service as unknown as ResolverPrivado
    expect(await rv.resolverIdentificadorOpenClaw("42")).toBe("nome-catalogo")
    expect(vazio.obter).toHaveBeenCalledTimes(1)

    vi.stubEnv(ENV, "   ")
    const espacos = makeService([])
    const re = espacos.service as unknown as ResolverPrivado
    expect(await re.resolverIdentificadorOpenClaw("42")).toBe("biblioteca-global")
    expect(espacos.obter).toHaveBeenCalledTimes(1)
  })
})

// ── sessionKey do atendimento ──────────────────────────────────────────────
// A chave é construída no caminho de reidratação do reconciler (mesmo formato
// de HelpDeskBridgeService.resolveSession: `agent:{agenteId}:{projetoId}_{usuarioId}`).
// Com a env, o segmento do agente passa a ser o agente restrito, sem mudar o
// formato da chave.

interface SessaoFixture {
  id: number
  usuarioId: number
  projetoId: number
  agenteId: string
  status: string
  ultimoConsoleMessageId: string | null
}

function makeReidratarService(sessao: SessaoFixture) {
  const coreDb = {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => {
          if (table === helpdeskSessoes) return Promise.resolve([sessao])
          if (table === helpdeskMensagens) {
            return {
              orderBy: vi.fn(() => ({
                limit: vi.fn(async () => [{ role: "user", createdAt: new Date() }]),
              })),
            }
          }
          return Promise.resolve([])
        }),
      })),
    })),
  }
  const bridge = { isConfigured: vi.fn(() => true) }
  const factory = { obter: vi.fn() } as unknown as ProjectDbFactory
  const realtime = {
    publicarHelpDesk: vi.fn(),
    setHelpDeskSnapshotProvider: vi.fn(),
  } as unknown as RealtimeService

  const service = new HelpDeskService(
    factory,
    coreDb as never,
    bridge as never,
    undefined as never,
    realtime as never,
    undefined as never,
    undefined as never,
    undefined as never,
  )
  // Espiona o agendamento (evita timers reais do reconciler no teste).
  const agendar = vi
    .spyOn(service as unknown as { agendarReconciler: (...args: unknown[]) => void }, "agendarReconciler")
    .mockImplementation(() => undefined)
  return { service, agendar }
}

const sessaoPendente: SessaoFixture = {
  id: 12,
  usuarioId: 1,
  projetoId: 640,
  agenteId: "programador-senior",
  status: "active",
  ultimoConsoleMessageId: "cb140764",
}

describe("HelpDeskService — sessionKey do atendimento com agente restrito", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("com env, a chave vira `agent:<env>:<projetoId>_<usuarioId>` sem alterar o formato", async () => {
    vi.stubEnv(ENV, "helpdesk-atendente")
    const { service, agendar } = makeReidratarService(sessaoPendente)

    await service.onModuleInit()

    expect(agendar).toHaveBeenCalledTimes(1)
    expect(agendar).toHaveBeenCalledWith(
      { id: 12, projetoId: 640, usuarioId: 1 },
      1,
      "agent:helpdesk-atendente:640_1",
      "cb140764",
    )
  })

  it("sem env, a chave preserva o agente persistido na sessão (comportamento atual)", async () => {
    const { service, agendar } = makeReidratarService(sessaoPendente)

    await service.onModuleInit()

    expect(agendar).toHaveBeenCalledTimes(1)
    expect(agendar).toHaveBeenCalledWith(
      { id: 12, projetoId: 640, usuarioId: 1 },
      1,
      "agent:programador-senior:640_1",
      "cb140764",
    )
  })
})
