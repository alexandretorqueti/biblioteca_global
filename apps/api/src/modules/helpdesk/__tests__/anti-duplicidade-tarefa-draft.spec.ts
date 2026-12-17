// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import { HelpDeskService } from "../helpdesk.service"
import {
  normalizarTituloTarefa,
  textoReutilizacaoTarefa,
} from "../helpdesk-tarefa-contrato"
import { correlacionarRespostaNoHistorico, HELPDESK_AGENT_INSTRUCTIONS } from "../helpdesk.bridge"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import type { RealtimeService } from "../../realtime/realtime.service"

interface MensagemConsole {
  id: string
  role: string
  text: string
}

interface TarefaExistente {
  id: number
  externalId: string
  titulo: string
}

interface Opcoes {
  historico?: MensagemConsole[]
  tarefasExistentes?: TarefaExistente[]
  criadorTarefa?: ReturnType<typeof vi.fn>
  /** Veredito do classificador de intenção (subtarefa 2 — tarefa 1258).
   * Default `nao` — specs desta file testam anti-duplicidade, não o
   * veredito de LLM (o caminho conservador `indisponivel` tem spec própria). */
  vereditoClassificador?: "sim" | "nao" | "indisponivel"
}

function makeFactoryMock(options: Opcoes) {
  const tarefasExistentes = options.tarefasExistentes ?? []

  const catalogoDb = {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => {
        const tableName = (table as Record<symbol, string>)[Symbol.for("drizzle:Name")] ?? String(table)

        return {
          where: vi.fn(() => ({
            limit: vi.fn(async () => {
              if (tableName === "projetos_captados") {
                return [{ id: 7, slug: "projeto-teste", agenteId: "agente" }]
              }
              if (tableName === "tarefas") {
                return tarefasExistentes
              }
              if (tableName === "tarefa_eventos") {
                return [{ ator: "helpdesk:2" }]
              }
              return []
            }),
          })),
        }
      }),
    })),
    execute: vi.fn(async () => [[]]),
  }

  return {
    obter: vi.fn(async () => catalogoDb),
  } as unknown as ProjectDbFactory
}

function makeService(options: Opcoes = {}) {
  const factory = makeFactoryMock(options)

  const insercoes: Array<{ sessaoId: number; role: string; text: string }> = []

  const sessao = {
    id: 1,
    usuarioId: 1,
    projetoId: 2,
    agenteId: "agente",
    status: "active",
    ultimoConsoleMessageId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  }

  const coreDb = {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => {
            const tableName = (table as Record<symbol, string>)[Symbol.for("drizzle:Name")] ?? String(table)
            if (tableName === "helpdesk_sessoes") return [sessao]
            return []
          }),
          // Âncora da correlação posicional (última pergunta user do core):
          // sem perguntas persistidas no mock → âncora cai na última user do console.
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
    publicarHelpDesk: vi.fn(),
    setHelpDeskSnapshotProvider: vi.fn(),
  } as unknown as RealtimeService

  const gerenteAgentes = {
    criarTarefa: options.criadorTarefa ?? vi.fn().mockResolvedValue({ id: 99, externalId: "task-p7-99", status: "draft" }),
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

  return { service, bridge, realtime, insercoes, coreDb, factory, gerenteAgentes }
}

describe("HelpDeskService — guarda anti-duplicidade de tarefa draft (subtarefa 2)", () => {
  const BLOCO = 'criar_tarefa {"titulo":"Exportar relatório em PDF","descricao":"O relatório de investimentos deve ser exportado em PDF"}'

  it("título igual (trim+lower+colapso de espaços) em draft/planned → NÃO cria nova, reutiliza", async () => {
    const criadorTarefa = vi.fn().mockResolvedValue({ id: 99, externalId: "task-p7-99", status: "draft" })
    const { service } = makeService({
      historico: [
        { id: "10", role: "user", text: "quero exportar em PDF" },
        { id: "11", role: "assistant", text: `Claro! Vou encaminhar.\n\n${BLOCO}` },
      ],
      tarefasExistentes: [{ id: 55, externalId: "task-p7-55", titulo: "  Exportar   RELATÓRIO  em  pdf " }],
      criadorTarefa,
    })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    expect(criadorTarefa).toHaveBeenCalledTimes(1)
    expect(resultado.tarefa).toEqual({ id: 99, externalId: "task-p7-99", status: "draft" })
  })

  it("título diferente → cria normalmente", async () => {
    const criadorTarefa = vi.fn().mockResolvedValue({ id: 99, externalId: "task-p7-99", status: "draft" })
    const { service } = makeService({
      historico: [
        { id: "10", role: "user", text: "quero exportar em PDF" },
        { id: "11", role: "assistant", text: `Claro! Vou encaminhar.\n\n${BLOCO}` },
      ],
      tarefasExistentes: [{ id: 55, externalId: "task-p7-55", titulo: "Título completamente diferente" }],
      criadorTarefa,
    })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    expect(criadorTarefa).toHaveBeenCalledTimes(1)
    expect(resultado.tarefa).toEqual({ id: 99, externalId: "task-p7-99", status: "draft" })
    expect(resultado.resposta).toContain("Solicitação registrada como tarefa draft task-p7-99")
  })

  it("sem tarefa existente no projeto → cria normalmente", async () => {
    const criadorTarefa = vi.fn().mockResolvedValue({ id: 99, externalId: "task-p7-99", status: "draft" })
    const { service } = makeService({
      historico: [
        { id: "10", role: "user", text: "quero exportar em PDF" },
        { id: "11", role: "assistant", text: `Claro! Vou encaminhar.\n\n${BLOCO}` },
      ],
      tarefasExistentes: [],
      criadorTarefa,
    })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    expect(criadorTarefa).toHaveBeenCalledTimes(1)
    expect(resultado.tarefa).toEqual({ id: 99, externalId: "task-p7-99", status: "draft" })
    expect(resultado.resposta).toContain("Solicitação registrada como tarefa draft task-p7-99")
  })

  it("sem gerenteAgentes disponível → comportamento atual preservado", async () => {
    const { service, insercoes } = makeService({
      historico: [
        { id: "10", role: "user", text: "quero exportar em PDF" },
        { id: "11", role: "assistant", text: `Claro! Vou encaminhar.\n\n${BLOCO}` },
      ],
    })

    Object.assign(service, { gerenteAgentes: undefined })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    expect(resultado.tarefa).toBeNull()
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.text).toContain("Claro! Vou encaminhar.")
    expect(insercoes[0]?.text).not.toContain("Solicitação registrada")
    expect(insercoes[0]?.text).not.toContain("Já existe uma tarefa")
  })
})

describe("normalizarTituloTarefa", () => {
  it("trim + lower + colapso de espaços", () => {
    expect(normalizarTituloTarefa("  Exportar   RELATÓRIO  em  pdf ")).toBe("exportar relatório em pdf")
    expect(normalizarTituloTarefa("Exportar relatório em PDF")).toBe("exportar relatório em pdf")
    expect(normalizarTituloTarefa("exportar  relatório\nem\tPDF")).toBe("exportar relatório em pdf")
  })

  it("strings vazias → string vazia", () => {
    expect(normalizarTituloTarefa("")).toBe("")
    expect(normalizarTituloTarefa("   ")).toBe("")
  })
})

describe("textoReutilizacaoTarefa", () => {
  it("formato correto", () => {
    const texto = textoReutilizacaoTarefa({ id: 55, externalId: "task-p7-55" })
    expect(texto).toBe("Já existe uma tarefa draft equivalente (task-p7-55, id 55) — nenhuma tarefa nova foi criada.")
  })
})
