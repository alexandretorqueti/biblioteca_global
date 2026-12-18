// @vitest-environment node
// Regressão do incidente 2026-12-07: o reconciler do helpdesk vive só em
// memória — um deploy/restart no meio do processamento matava o loop e a
// resposta nunca era ingerida. No boot (onModuleInit), sessões `active` com
// pergunta `user` pendente dentro da janela de reidratação re-agendam o
// reconciler; sessões respondidas ou antigas não são ressuscitadas.
//
// Os cenários assumem a cadeia real (agente persistido na sessão). Em hosts de
// gate com HELPDESK_OPENCLAW_AGENT_ID definida no ambiente do processo (deploy
// green), o chokepoint resolverIdentificadorOpenClaw sobreporia esse agente e
// as chaves esperadas mudariam — por isso cada teste fixa explicitamente a env
// como ausente via stub vazio antes de exercitar o serviço.
import { beforeEach, describe, expect, it, vi } from "vitest"
import { HelpDeskService, REIDRATACAO_JANELA_MS } from "../helpdesk.service"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import type { RealtimeService } from "../../realtime/realtime.service"
import { helpdeskMensagens, helpdeskSessoes } from "../../../../../../database/schema"

interface SessaoFixture {
  id: number
  usuarioId: number
  projetoId: number
  agenteId: string
  status: string
  ultimoConsoleMessageId: string | null
}

function makeService(
  sessoes: SessaoFixture[],
  ultimasMensagens: Array<Array<{ role: string; createdAt: Date }> | Error>,
) {
  const filaUltimas = [...ultimasMensagens]
  const coreDb = {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => {
          if (table === helpdeskSessoes) return Promise.resolve(sessoes)
          if (table === helpdeskMensagens) {
            return {
              orderBy: vi.fn(() => ({
                limit: vi.fn(async () => {
                  const prox = filaUltimas.shift()
                  if (prox instanceof Error) throw prox
                  return prox ?? []
                }),
              })),
            }
          }
          return Promise.resolve([])
        }),
      })),
    })),
  }

  const bridge = {
    isConfigured: vi.fn(() => true),
    obterRespostaPorCursor: vi.fn(async () => undefined),
    getHistory: vi.fn(async () => []),
    sessaoEmProcessamento: vi.fn(async () => false),
  }

  const factory = { obter: vi.fn() } as unknown as ProjectDbFactory
  const realtime = { publicarHelpDesk: vi.fn(), setHelpDeskSnapshotProvider: vi.fn() } as unknown as RealtimeService

  const service = new HelpDeskService(
    factory,
    coreDb as never,
    bridge as never,
    undefined as never,
    realtime as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    async () => "nao",
  )

  // Espiona o agendamento (evita timers reais do reconciler no teste).
  const agendar = vi.spyOn(
    service as unknown as { agendarReconciler: (...args: unknown[]) => void },
    "agendarReconciler",
  ).mockImplementation(() => undefined)

  return { service, bridge, agendar }
}

const agora = Date.now()
const sessaoPendente: SessaoFixture = {
  id: 12, usuarioId: 1, projetoId: 640, agenteId: "programador-senior",
  status: "active", ultimoConsoleMessageId: "cb140764",
}

describe("HelpDeskService — reidratação de reconcilers no boot (regressão 2026-12-07)", () => {
  beforeEach(() => {
    // Fixa a env como ausente ANTES de cada teste, garantindo que os cenários
    // não sofram interferência se HELPDESK_OPENCLAW_AGENT_ID estiver definida
    // no ambiente do worker ou vazar de outro spec executado anteriormente.
    vi.stubEnv("HELPDESK_OPENCLAW_AGENT_ID", "")
  })

  it("sessão active com pergunta user recente e sem resposta → reconciler re-agendado com o cursor persistido", async () => {
    const { service, agendar } = makeService(
      [sessaoPendente],
      [[{ role: "user", createdAt: new Date(agora - 60_000) }]],
    )

    await service.onModuleInit()

    expect(agendar).toHaveBeenCalledTimes(1)
    expect(agendar).toHaveBeenCalledWith(
      { id: 12, projetoId: 640, usuarioId: 1 },
      1,
      "agent:programador-senior:640_1",
      "cb140764",
    )
  })

  it("última mensagem é do agente (já respondida) → não reidrata", async () => {
    const { service, agendar } = makeService(
      [sessaoPendente],
      [[{ role: "agent", createdAt: new Date(agora - 60_000) }]],
    )
    await service.onModuleInit()
    expect(agendar).not.toHaveBeenCalled()
  })

  it("pergunta user fora da janela de reidratação (sessão antiga) → não ressuscita", async () => {
    const { service, agendar } = makeService(
      [sessaoPendente],
      [[{ role: "user", createdAt: new Date(agora - REIDRATACAO_JANELA_MS - 60_000) }]],
    )
    await service.onModuleInit()
    expect(agendar).not.toHaveBeenCalled()
  })

  it("sessão sem mensagens → não reidrata", async () => {
    const { service, agendar } = makeService([sessaoPendente], [[]])
    await service.onModuleInit()
    expect(agendar).not.toHaveBeenCalled()
  })

  it("bridge não configurado → boot não consulta o banco nem agenda", async () => {
    const { service, bridge, agendar } = makeService([sessaoPendente], [])
    bridge.isConfigured.mockReturnValue(false)
    await service.onModuleInit()
    expect(agendar).not.toHaveBeenCalled()
  })

  it("falha de uma sessão não impede a reidratação das demais", async () => {
    const sessaoRuim: SessaoFixture = { ...sessaoPendente, id: 13 }
    const { service, agendar } = makeService(
      [sessaoRuim, sessaoPendente],
      // 1ª consulta de última mensagem lança; 2ª devolve user recente.
      [new Error("db caiu"), [{ role: "user", createdAt: new Date(agora - 60_000) }]],
    )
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
