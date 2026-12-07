// @vitest-environment node
// Subtarefa 3 (task-p1-1177): sinal consultável quando um contrato válido
// (`criar_tarefa`) não gera tarefa draft. A falha deve gerar UM evento
// realtime `helpdesk.tarefa_draft_falhou` (payload: sessaoId, projetoId,
// motivo, timestamp) publicado via RealtimeService.publicarHelpDesk —
// consultável pelo mesmo canal (replay buffer) que as mensagens da sessão.
// Sem contrato → nenhum evento; com sucesso → nenhum evento de falha;
// falha no publish não quebra a persistência da resposta.
import { describe, expect, it, vi } from "vitest"
import { HelpDeskService } from "../helpdesk.service"
import { TEXTO_FALHA_TAREFA_DRAFT, MOTIVO_TAREFA_DRAFT_PROJETO_NAO_CADASTRADO } from "../helpdesk-tarefa-contrato"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import { RealtimeService } from "../../realtime/realtime.service"

const BLOCO_CONTRATO = 'criar_tarefa {"titulo":"Exportar relatório em PDF","descricao":"O relatório de investimentos deve ser exportado em PDF"}'

interface Opcoes {
  resposta?: string
  semAgente?: boolean
  realtimeFalha?: boolean
  catalogoLinha?: Array<{ id: number; slug: string; agenteId: string | null }>
}

function makeService(options: Opcoes = {}) {
  const insercoes: Array<{ sessaoId: number; role: string; text: string }> = []
  const publicarHelpDesk: Array<Record<string, unknown>> = []

  const catalogo = options.catalogoLinha ?? [{ id: 7, slug: "projeto-teste", agenteId: null }]
  const factory = { obter: vi.fn(async () => ({
    select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => catalogo) })) })), execute: vi.fn(async () => [[]]) })),
  })) } as unknown as ProjectDbFactory

  const coreDb = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => {
            // Identificação por ordem de chamada: a 1ª query é a sessão
            // (helpdesk_sessoes), a 2ª a guarda de idempotência (mensagens).
            const idx = (coreDb._fromSeq as number) + 1
            ;(coreDb as Record<string, number>)._fromSeq = idx
            if (idx === 1) return [{ id: 1, usuarioId: 1, projetoId: 2, agenteId: "agente", status: "active", ultimoConsoleMessageId: null, createdAt: new Date(), updatedAt: new Date() }]
            return []
          }),
          // Âncora da correlação posicional (orderBy→limit): sem perguntas
          // persistidas no mock → âncora cai na última user do console.
          orderBy: vi.fn(() => ({
            limit: vi.fn(async () => []),
          })),
        })),
      })),
    })),
    insert: vi.fn(() => ({
      values: (values: Record<string, unknown>) => ({
        $returningId: vi.fn().mockImplementation(async () => {
          insercoes.push({
            sessaoId: values.sessaoId as number,
            role: values.role as string,
            text: values.text as string,
          })
          return [{ id: 100 + insercoes.length }]
        }),
      }),
    })),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    }),
  } as Record<string, unknown> & { select: unknown; insert: unknown; update: unknown }
  ;(coreDb as Record<string, number>)._fromSeq = 0

  const realtimeFalha = options.realtimeFalha ?? false
  const realtime = {
    publicarHelpDesk: vi.fn((input: Record<string, unknown>) => {
      // Apenas o evento de falha lança (o alvo da robustez da subtarefa 3);
      // os demais eventos seguem o caminho normal.
      if (realtimeFalha && input.type === "helpdesk.tarefa_draft_falhou") throw new Error("falha simulada no publish realtime")
      publicarHelpDesk.push(input)
    }),
    setHelpDeskSnapshotProvider: vi.fn(),
  } as unknown as RealtimeService

  const gerenteAgentes = {
    criarTarefa: vi.fn(async () => {
      if (options.semAgente) throw new Error("Projeto gerenciado \"projeto-teste\" não tem agente vinculado")
      return { id: 99, externalId: "task-p1177-99", status: "draft" }
    }),
    resolverPromptAtendimentoHelpDesk: vi.fn(async () => "PROMPT ATIVO"),
  }

  const bridge = {
    isConfigured: vi.fn(() => true),
    obterRespostaPorCursor: vi.fn(async () => options.resposta ?? `Claro! Vou encaminhar.\n\n${BLOCO_CONTRATO}`),
    getHistory: vi.fn(async () => []),
    sessaoEmProcessamento: vi.fn(async () => true),
  }

  const service = new HelpDeskService(
    factory,
    coreDb as never,
    bridge as never,
    gerenteAgentes as never,
    realtime as never,
    undefined as never,
    undefined as never,
    undefined as never,
  )

  return { service, insercoes, publicarHelpDesk }
}

describe("HelpDeskService — evento helpdesk.tarefa_draft_falhou (subtarefa 3)", () => {
  it("contrato válido + falha no draft → UM evento com payload { sessaoId, projetoId, motivo, timestamp }", async () => {
    const { service, publicarHelpDesk, insercoes } = makeService({ semAgente: true })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    const falhaEvents = publicarHelpDesk.filter((e) => e.type === "helpdesk.tarefa_draft_falhou")
    expect(falhaEvents).toHaveLength(1)
    const payload = falhaEvents[0]?.payload as Record<string, unknown>
    expect(payload.sessaoId).toBe(1)
    expect(payload.projetoId).toBe(2)
    expect(typeof payload.motivo).toBe("string")
    expect((payload.motivo as string).length).toBeGreaterThan(0)
    expect(payload.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    // A resposta continua persistida com o sufixo explícito de falha (UX da
    // subtarefa 1) — o evento é o SINAL CONSULTÁVEL complementar.
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.text).toContain(TEXTO_FALHA_TAREFA_DRAFT)
  })

  it("sem contrato → nenhum evento de falha é gerado", async () => {
    const { service, publicarHelpDesk } = makeService({ resposta: "O prazo é de 5 dias úteis." })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    expect(publicarHelpDesk.filter((e) => e.type === "helpdesk.tarefa_draft_falhou")).toHaveLength(0)
  })

  it("contrato válido + tarefa criada com sucesso → nenhum evento de falha", async () => {
    const { service, publicarHelpDesk } = makeService()

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    expect(resultado.tarefa).not.toBeNull()
    expect(publicarHelpDesk.filter((e) => e.type === "helpdesk.tarefa_draft_falhou")).toHaveLength(0)
  })

  it("projeto não cadastrado em projetos_captados → motivo usa o canônico", async () => {
    const { service, publicarHelpDesk } = makeService({ catalogoLinha: [] })

    await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    const falhaEvents = publicarHelpDesk.filter((e) => e.type === "helpdesk.tarefa_draft_falhou")
    expect(falhaEvents).toHaveLength(1)
    expect((falhaEvents[0]?.payload as Record<string, unknown>).motivo).toContain(MOTIVO_TAREFA_DRAFT_PROJETO_NAO_CADASTRADO)
  })

  it("falha no publish do evento NÃO impede a persistência da resposta", async () => {
    const { service, insercoes } = makeService({ semAgente: true, realtimeFalha: true })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.text).toContain(TEXTO_FALHA_TAREFA_DRAFT)
  })

  it("evento é consultável via replay do canal helpdesk (RealtimeService real)", async () => {
    // Valida o caminho de consulta com o RealtimeService REAL: o mesmo
    // publicarHelpDesk alimenta o buffer de replay do canal helpdesk
    // (inscreverHelpDesk devolve eventos com sequence > lastSequence) —
    // o evento fica disponível sem novo endpoint HTTP.
    const realtime = new RealtimeService()
    const cliente = { send: vi.fn(), readyState: 1 } as unknown as import("ws").WebSocket
    const snapshot = { sessaoId: 1, usuarioId: 1, projetoId: 2, mensagens: [] }
    realtime.inscreverHelpDesk(2, 1, 1, cliente, snapshot as never, 0)

    realtime.publicarHelpDesk({
      projectId: 2,
      userId: 1,
      sessionId: 1,
      type: "helpdesk.tarefa_draft_falhou",
      payload: { sessaoId: 1, projetoId: 2, motivo: "teste", timestamp: new Date().toISOString() },
    })

    // Reinscrição com lastSequence=0 replaya o evento no canal helpdesk.
    const cliente2 = { send: vi.fn(), readyState: 1 } as unknown as import("ws").WebSocket
    realtime.inscreverHelpDesk(2, 1, 1, cliente2, snapshot as never, 0)
    const envios = (cliente2.send as ReturnType<typeof vi.fn>).mock.calls.map((c) => JSON.parse(String(c[0])))
    const replay = envios.find((m) => m.type === "event" && m.event?.type === "helpdesk.tarefa_draft_falhou")
    expect(replay).toBeDefined()
    expect(replay?.event.payload.sessaoId).toBe(1)
    expect(replay?.event.payload.projetoId).toBe(2)
    expect(replay?.event.payload.motivo).toBe("teste")
  })
})
