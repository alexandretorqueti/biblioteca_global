// @vitest-environment node
// Subtarefa 1 (task helpdesk-reingestao-resposta-tardia-1): reingestão de
// resposta tardia do agente após o cursor, no /status e no /history, com
// reprocessamento de turno anterior (nunca apresentada como resposta atual)
// e idempotência (sem dupla persistência/reavaliação de contrato).
import { describe, expect, it, vi } from "vitest"
import { HelpDeskService, TEXTO_MENSAGEM_REPROCESSAMENTO } from "../helpdesk.service"
import { TEXTO_FALHA_TAREFA_DRAFT } from "../helpdesk-tarefa-contrato"
import { correlacionarRespostaNoHistorico, HELPDESK_AGENT_INSTRUCTIONS } from "../helpdesk.bridge"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import type { RealtimeService } from "../../realtime/realtime.service"
import { helpdeskMensagens, helpdeskSessoes } from "../../../../../../database/schema"

interface MensagemConsole {
  id: string
  role: string
  text: string
}

interface MensagemCore {
  id: number
  sessaoId: number
  role: string
  text: string
  createdAt: Date
}

interface Opcoes {
  historico?: MensagemConsole[]
  cursor?: string | null
  mensagensCore?: MensagemCore[]
  /** Veredito do classificador de intenção (subtarefa 2 — tarefa 1258).
   * Default `nao` — specs desta file testam reingestão/cursor, não o
   * veredito de LLM (o caminho conservador `indisponivel` tem spec própria). */
  vereditoClassificador?: "sim" | "nao" | "indisponivel"
}

function makeService(options: Opcoes = {}) {
  const catalogDb = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ id: 7, slug: "projeto-teste", agenteId: "agente" }],
        }),
      }),
    }),
    execute: vi.fn(async () => [[{ modelo: "modelo-teste" }]]),
  }
  const factory = { obter: vi.fn(async () => catalogDb) } as unknown as ProjectDbFactory

  const insercoes: Array<{ sessaoId: number; role: string; text: string }> = []
  const publicarHelpDesk: Array<Record<string, unknown>> = []

  const sessao = {
    id: 1,
    usuarioId: 1,
    projetoId: 2,
    agenteId: "agente",
    status: "active",
    ultimoConsoleMessageId: options.cursor ?? null,
    createdAt: new Date(),
    updatedAt: new Date(),
  }

  // Última mensagem `user` do core (usada por consultarProcessamento e pela
  // detecção de turno anterior).
  const ultimoUserCore = () => {
    const users = (options.mensagensCore ?? []).filter((m) => m.role === "user")
    return users.length > 0 ? [users[users.length - 1]] : []
  }

  // Lista completa do histórico do core (obterHistorico): mensagens semeadas
  // pelo teste + tudo que foi inserido durante a execução.
  const linhasMensagens = () => [
    ...(options.mensagensCore ?? []),
    ...insercoes.map((m, i) => ({
      id: 100 + i,
      sessaoId: m.sessaoId,
      role: m.role,
      text: m.text,
      createdAt: new Date(),
    })),
  ]

  // Mock do coreDb ciente das tabelas reais do schema:
  // - sessão: where→limit → [sessao];
  // - mensagens: orderBy→limit(1) → último user do core (ultimaMensagem e
  //   ehTurnoAnterior); orderBy aguardado sem limit → lista completa
  //   (obterHistorico); where→limit sem orderBy → guarda jaPersistida, que
  //   espelha o banco real devolvendo a última mensagem já persistida no
  //   teste (após o primeiro insert) ou [] quando ainda não há nada.
  const coreDb = {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => {
            if (table === helpdeskSessoes) return [sessao]
            if (table !== helpdeskMensagens) return []
            const ultima = insercoes[insercoes.length - 1]
            return ultima ? [{ id: 100 + insercoes.length, text: ultima.text }] : []
          }),
          orderBy: vi.fn(() => ({
            limit: vi.fn(async () => ultimoUserCore()),
            then: (resolve: (v: Array<MensagemCore | { id: number; sessaoId: number; role: string; text: string; createdAt: Date }>) => void) =>
              resolve(linhasMensagens()),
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
  }

  const bridge = {
    isConfigured: vi.fn(() => true),
    resolveSession: vi.fn(async () => ({ sessionKey: "agent:agente:2_1", existing: false })),
    resolverPromptAtendimento: vi.fn(async () => HELPDESK_AGENT_INSTRUCTIONS),
    prefixarInstrucoes: (instrucoes: string | undefined, texto: string, primeira: boolean, nomeUsuarioLogado?: string | null) => {
      const l = (instrucoes ?? "").trim()
      const ident = `[USUÁRIO LOGADO: ${nomeUsuarioLogado ?? "Cliente"}]`
      if (!primeira || !l) return `${ident}\n\n${texto}`
      return `[INSTRUÇÕES DE ATENDIMENTO]\n${l}\n\n${ident}\n\n${texto}`
    },
    sendWithChain: vi.fn(async () => ({ ok: true, processing: true, runId: "run-1" })),
    obterRespostaPorCursor: vi.fn(async (_key: string, cursor: string | null, pergunta?: string | null) =>
      correlacionarRespostaNoHistorico(options.historico ?? [], cursor, pergunta),
    ),
    getHistory: vi.fn(async () => options.historico ?? []),
    sessaoEmProcessamento: vi.fn(async () => true),
  }

  const realtime = {
    publicarHelpDesk: vi.fn((input: Record<string, unknown>) => publicarHelpDesk.push(input)),
    setHelpDeskSnapshotProvider: vi.fn(),
  } as unknown as RealtimeService

  const gerenteAgentes = {
    criarTarefa: vi.fn(async () => ({ id: 77, externalId: "task-77", status: "draft" })),
    resolverPromptAtendimentoHelpDesk: vi.fn(async () => "PROMPT ATIVO"),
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
    undefined as never,
    async () => options.vereditoClassificador ?? "nao",
  )

  return { service, bridge, realtime, insercoes, publicarHelpDesk, coreDb, factory, gerenteAgentes }
}

describe("HelpDeskService — reingestão de resposta tardia (subtarefa 1)", () => {
  it("consultarProcessamento (/status) reingere a resposta tardia e responde responded:true", async () => {
    const { service, insercoes, publicarHelpDesk, gerenteAgentes } = makeService({
      historico: [
        { id: "1", role: "user", text: "pergunta antiga" },
        { id: "2", role: "assistant", text: "resposta tardia do turno anterior" },
        { id: "3", role: "user", text: "pergunta nova" },
      ],
      cursor: "0",
      mensagensCore: [{ id: 5, sessaoId: 1, role: "user", text: "pergunta nova", createdAt: new Date() }],
    })

    const resultado = await service.consultarProcessamento({ sessaoId: 1, usuarioId: 1, projetoId: 2 })

    expect(resultado).toEqual({ ok: true, processing: false, responded: true })
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.role).toBe("agent")
    expect(insercoes[0]?.text).toContain("resposta tardia do turno anterior")
    expect(gerenteAgentes.criarTarefa).not.toHaveBeenCalled()
    expect(
      publicarHelpDesk.some((p) => p.type === "helpdesk.processing.changed" && (p.payload as { responded: boolean }).responded === true),
    ).toBe(true)
  })

  it("/status com cursor vazio: resposta da primeira mensagem é tratada como turno atual", async () => {
    const { service, insercoes } = makeService({
      historico: [
        { id: "1", role: "user", text: "pergunta 1" },
        { id: "2", role: "assistant", text: "resposta normal" },
      ],
      cursor: null,
      mensagensCore: [{ id: 5, sessaoId: 1, role: "user", text: "pergunta 1", createdAt: new Date() }],
    })

    const resultado = await service.consultarProcessamento({ sessaoId: 1, usuarioId: 1, projetoId: 2 })

    expect(resultado).toEqual({ ok: true, processing: false, responded: true })
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.text).toContain("resposta normal")
    expect(insercoes[0]?.text).not.toContain(TEXTO_MENSAGEM_REPROCESSAMENTO)
  })

  it("turno anterior (cursor já cobria a pergunta): resposta é persistida com indicador explícito de reprocessamento", async () => {
    const { service, insercoes } = makeService({
      historico: [
        { id: "1", role: "user", text: "pergunta antiga" },
        { id: "2", role: "assistant", text: "placeholder do turno anterior" },
        { id: "3", role: "assistant", text: "resposta tardia real do turno anterior" },
      ],
      cursor: "2",
      mensagensCore: [
        { id: 5, sessaoId: 1, role: "user", text: "pergunta antiga", createdAt: new Date() },
        { id: 6, sessaoId: 1, role: "user", text: "pergunta nova", createdAt: new Date() },
      ],
    })

    const resultado = await service.consultarProcessamento({ sessaoId: 1, usuarioId: 1, projetoId: 2 })

    expect(resultado).toEqual({ ok: true, processing: false, responded: true })
    expect(insercoes).toHaveLength(1)
    // Nunca apresentada como resposta da pergunta atual: vem prefixada com a
    // indicação explícita de reprocessamento.
    expect(insercoes[0]?.text.startsWith(TEXTO_MENSAGEM_REPROCESSAMENTO)).toBe(true)
    expect(insercoes[0]?.text).toContain("resposta tardia real do turno anterior")
  })

  it("obterHistorico (/history) reingere a resposta tardia ANTES de montar a lista", async () => {
    const { service, insercoes, bridge } = makeService({
      historico: [
        { id: "1", role: "user", text: "pergunta antiga" },
        { id: "2", role: "assistant", text: "resposta tardia do turno anterior" },
        { id: "3", role: "user", text: "pergunta nova" },
      ],
      cursor: "1",
      mensagensCore: [{ id: 5, sessaoId: 1, role: "user", text: "pergunta nova", createdAt: new Date() }],
    })

    const resultado = await service.obterHistorico(1, 1, 2)

    expect(bridge.getHistory).toHaveBeenCalled()
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.role).toBe("agent")
    expect(resultado.mensagens).toBeDefined()
    // A resposta reingestaida aparece na lista montada em seguida.
    expect(resultado.mensagens.some((m) => m.text.includes("resposta tardia do turno anterior"))).toBe(true)
  })

  it("sem resposta nova no console: /status e /history comportam-se como hoje", async () => {
    const { service, insercoes, gerenteAgentes } = makeService({
      historico: [
        { id: "1", role: "user", text: "pergunta 1" },
        { id: "2", role: "assistant", text: "resposta antiga" },
      ],
      cursor: "2",
      mensagensCore: [{ id: 5, sessaoId: 1, role: "user", text: "pergunta 1", createdAt: new Date() }],
    })

    const status = await service.consultarProcessamento({ sessaoId: 1, usuarioId: 1, projetoId: 2 })
    expect(status).toEqual({ ok: true, processing: true, responded: false })
    expect(insercoes).toHaveLength(0)
    expect(gerenteAgentes.criarTarefa).not.toHaveBeenCalled()

    const history = await service.obterHistorico(1, 1, 2)
    expect(history.mensagens).toHaveLength(1)
    expect(insercoes).toHaveLength(0)
  })

  it("turno anterior por (b) com cursor vazio: user do core posterior à pergunta correlacionada", async () => {
    // Sessão sem cursor persistido (a primeira resposta nunca foi ingerida):
    // o usuário já fez nova pergunta no core e a resposta ingerida é da
    // pergunta anterior → deve entrar marcada como reprocessamento.
    const { service, insercoes } = makeService({
      historico: [
        { id: "1", role: "user", text: "[INSTRUÇÕES DE ATENDIMENTO]\nPROMPT\nREGRAS\n\npergunta 1" },
        { id: "2", role: "assistant", text: "resposta antiga que chegou atrasada" },
        { id: "3", role: "user", text: "pergunta 2" },
      ],
      cursor: null,
      mensagensCore: [
        { id: 5, sessaoId: 1, role: "user", text: "pergunta 1", createdAt: new Date() },
        { id: 6, sessaoId: 1, role: "user", text: "pergunta 2", createdAt: new Date() },
      ],
    })

    const resultado = await service.consultarProcessamento({ sessaoId: 1, usuarioId: 1, projetoId: 2 })

    expect(resultado).toEqual({ ok: true, processing: false, responded: true })
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.text.startsWith(TEXTO_MENSAGEM_REPROCESSAMENTO)).toBe(true)
    expect(insercoes[0]?.text).toContain("resposta antiga que chegou atrasada")
  })

  it("resposta do turno atual não é marcada mesmo havendo resposta antiga pendente no histórico", async () => {
    // obterRespostaPorCursor ingere a MAIS RECENTE (turno atual); a análise de
    // turno deve recair sobre essa mensagem — sem indicador de reprocessamento.
    const { service, insercoes } = makeService({
      historico: [
        { id: "1", role: "user", text: "pergunta 1" },
        { id: "2", role: "assistant", text: "resposta antiga atrasada" },
        { id: "3", role: "user", text: "pergunta 2" },
        { id: "4", role: "assistant", text: "resposta da pergunta 2" },
      ],
      cursor: "0",
      mensagensCore: [
        { id: 5, sessaoId: 1, role: "user", text: "pergunta 1", createdAt: new Date() },
        { id: 6, sessaoId: 1, role: "user", text: "pergunta 2", createdAt: new Date() },
      ],
    })

    const resultado = await service.persistirRespostaAgente({
      sessaoId: 1,
      sessionKey: "agent:agente:2_1",
      cursor: "0",
      usuarioId: 1,
    })

    expect(resultado.ok).toBe(true)
    expect(resultado.reprocessada).toBe(false)
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.text).toBe("resposta da pergunta 2")
    expect(insercoes[0]?.text).not.toContain(TEXTO_MENSAGEM_REPROCESSAMENTO)
  })

  it("idempotência: reingestão de resposta já persistida com contrato não reavalia o contrato nem recria tarefa", async () => {
    const BLOCO = 'criar_tarefa {"titulo":"Exportar relatório em PDF","descricao":"O relatório de investimentos deve ser exportado em PDF"}'
    const { service, insercoes, gerenteAgentes } = makeService({
      historico: [
        { id: "10", role: "user", text: "eu queria que o relatório exportasse em PDF" },
        { id: "11", role: "assistant", text: `Claro! Vou encaminhar essa solicitação aos técnicos.\n\n${BLOCO}` },
      ],
      cursor: null,
      mensagensCore: [{ id: 5, sessaoId: 1, role: "user", text: "eu queria que o relatório exportasse em PDF", createdAt: new Date() }],
    })

    const primeira = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })
    expect(primeira.ok).toBe(true)
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    expect(insercoes).toHaveLength(1)

    // Crash antes de avançar o cursor → mesma resposta é reingestada: a guarda
    // precisa impedir dupla persistência E reavaliação do contrato.
    const segunda = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })
    expect(segunda.ok).toBe(true)
    expect(segunda.tarefa).toBeNull()
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    expect(insercoes).toHaveLength(1)
  })

  it("idempotência: reingestão de resposta persistida COM sufixo de falha de draft não reavalia o contrato nem duplica mensagem", async () => {
    const BLOCO = 'criar_tarefa {"titulo":"Exportar relatório em PDF","descricao":"O relatório de investimentos deve ser exportado em PDF"}'
    const { service, insercoes, gerenteAgentes } = makeService({
      historico: [
        { id: "10", role: "user", text: "eu queria que o relatório exportasse em PDF" },
        { id: "11", role: "assistant", text: `Claro! Vou encaminhar essa solicitação aos técnicos.\n\n${BLOCO}` },
      ],
      cursor: null,
      mensagensCore: [{ id: 5, sessaoId: 1, role: "user", text: "eu queria que o relatório exportasse em PDF", createdAt: new Date() }],
    })
    // Fala o draft na primeira ingestão → resposta persistida COM o sufixo de falha.
    ;(gerenteAgentes.criarTarefa as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("projeto sem agente vinculado"))

    const primeira = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })
    expect(primeira.ok).toBe(true)
    expect(primeira.tarefa).toBeNull()
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.text).toBe(`Claro! Vou encaminhar essa solicitação aos técnicos.\n\n${TEXTO_FALHA_TAREFA_DRAFT}`)

    // Crash antes de avançar o cursor → mesma resposta é reingestada: a guarda
    // por prefixo (texto visível puro, que antecede o sufixo) precisa reconhecer
    // a mensagem já persistida — sem reavaliar o contrato nem duplicar.
    const segunda = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })
    expect(segunda.ok).toBe(true)
    expect(segunda.tarefa).toBeNull()
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    expect(insercoes).toHaveLength(1)
  })
})

describe("Regressão 2026-12-07 — ids aleatórios do console (cursor lexicográfico)", () => {
  it("incidente real: cursor cb140764 não esconde a resposta 2eefe1d2 (/status ingere como turno atual)", async () => {
    const { service, insercoes } = makeService({
      historico: [
        { id: "1853da13", role: "user", text: "como configuro o frete?" },
        { id: "2eefe1d2", role: "assistant", text: "Para configurar o frete, acesse Configurações → Frete." },
      ],
      // Cursor lexicograficamente MAIOR que o id da resposta e ausente do
      // histórico (transcript resetado) — a lógica antiga devolvia undefined.
      cursor: "cb140764",
      mensagensCore: [{ id: 75, sessaoId: 1, role: "user", text: "como configuro o frete?", createdAt: new Date() }],
    })

    const resultado = await service.consultarProcessamento({ sessaoId: 1, usuarioId: 1, projetoId: 2 })

    expect(resultado).toEqual({ ok: true, processing: false, responded: true })
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.role).toBe("agent")
    expect(insercoes[0]?.text).toBe("Para configurar o frete, acesse Configurações → Frete.")
    expect(insercoes[0]?.text).not.toContain(TEXTO_MENSAGEM_REPROCESSAMENTO)
  })

  it("cursor presente no histórico em posição anterior: resposta com id hex menor é ingerida sem reprocessamento", async () => {
    const { service, insercoes } = makeService({
      historico: [
        { id: "aa000001", role: "user", text: "pergunta 1" },
        { id: "ff000001", role: "assistant", text: "resposta 1 (já ingerida)" },
        { id: "1853da13", role: "user", text: "pergunta 2" },
        { id: "0a1b2c3d", role: "assistant", text: "resposta 2 (nova)" },
      ],
      cursor: "ff000001",
      mensagensCore: [
        { id: 74, sessaoId: 1, role: "user", text: "pergunta 1", createdAt: new Date() },
        { id: 75, sessaoId: 1, role: "user", text: "pergunta 2", createdAt: new Date() },
      ],
    })

    const resultado = await service.consultarProcessamento({ sessaoId: 1, usuarioId: 1, projetoId: 2 })

    expect(resultado).toEqual({ ok: true, processing: false, responded: true })
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.text).toBe("resposta 2 (nova)")
    expect(insercoes[0]?.text).not.toContain(TEXTO_MENSAGEM_REPROCESSAMENTO)
  })

  it("dedup: cursor é a própria resposta (id igual) → nada é reingerido", async () => {
    const { service, insercoes } = makeService({
      historico: [
        { id: "1853da13", role: "user", text: "pergunta" },
        { id: "2eefe1d2", role: "assistant", text: "resposta já ingerida" },
      ],
      cursor: "2eefe1d2",
      mensagensCore: [{ id: 75, sessaoId: 1, role: "user", text: "pergunta", createdAt: new Date() }],
    })

    const resultado = await service.consultarProcessamento({ sessaoId: 1, usuarioId: 1, projetoId: 2 })

    expect(resultado.ok).toBe(true)
    expect(insercoes).toHaveLength(0)
  })
})
