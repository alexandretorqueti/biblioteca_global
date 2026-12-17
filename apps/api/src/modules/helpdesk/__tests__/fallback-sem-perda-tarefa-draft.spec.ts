// @vitest-environment node
// Subtarefa 4 (task helpdesk-contrato-garantias): FALLBACK SEM PERDA.
// Persistindo sem contrato válido do agente (após retry corretivo falho, ou
// sem retry quando não aplicável — token presente com JSON irrecuperável) e
// com detector de intenção positivo, a tarefa draft é criada pelo MESMO
// caminho canônico (criarTarefaDraft → gerenteAgentes.criarTarefa):
//   titulo = primeira frase da solicitação (`tituloFallbackTarefa`, máx 100
//   chars, sem mojibake); descricao = texto visível + transcrição da pergunta
//   original; status "draft"; autoStart false; ator "helpdesk:<projetoId>".
// A guarda anti-duplicidade (`localizarTarefaDraftExistente`) roda dentro de
// `criarTarefaDraft` e cobre o fallback (reuso sem criar duplicata). A
// confirmação ao usuário termina com o sufixo "(registrada automaticamente)"
// (assinatura aditiva de `textoConfirmacaoTarefa`). Falha na criação mantém o
// comportamento 1177 (TEXTO_FALHA_TAREFA_DRAFT + evento tarefa_draft_falhou).
// Detector negativo (consulta pura) e turno reprocessado não criam tarefa.
import { describe, expect, it, vi } from "vitest"
import { HelpDeskService } from "../helpdesk.service"
import {
  PROMPT_RETRY_CONTRATO_TAREFA,
  TEXTO_FALHA_TAREFA_DRAFT,
  SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE,
  textoConfirmacaoTarefa,
  tituloFallbackTarefa,
} from "../helpdesk-tarefa-contrato"
import { correlacionarRespostaNoHistorico } from "../helpdesk.bridge"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import type { RealtimeService } from "../../realtime/realtime.service"

interface MensagemConsole {
  id: string
  role: string
  text: string
}

interface Opcoes {
  /** Última pergunta do usuário no core (âncora do detector e do título). */
  pergunta?: string
  /** Resposta bruta do agente no console. */
  resposta?: string
  /** Tarefas devolvidas pela consulta anti-duplicidade (tabela `tarefas`). */
  tarefasExistentes?: Array<{ id: number; externalId: string }>
  /** Linhas devolvidas para `subtarefas` (não-vazia → candidata descartada). */
  subtarefasExistentes?: Array<{ id: number }>
  /** Guarda de idempotência: já existe mensagem agente equivalente. */
  jaPersistida?: boolean
  /** Resultado da (única) chamada de retry corretivo via bridge. */
  sendResult?: { ok: boolean; runId?: string; responseText?: string; processing?: boolean; retryable?: boolean }
  /** Mock customizado de gerenteAgentes.criarTarefa. */
  criadorTarefa?: ReturnType<typeof vi.fn>
  /** Veredito do classificador de intenção (subtarefa 2 — tarefa 1258).
   * Default `nao` — specs desta file testam o fluxo SEM veredito de LLM
   * (o caminho conservador `indisponivel` tem spec própria: helpdesk-classificador-intencao.spec.ts). */
  vereditoClassificador?: "sim" | "nao" | "indisponivel"
}

const PERGUNTA_ALTERACAO = "Adicione a exportação em PDF ao relatório semanal. É urgente para a reunião de sexta!"
const RESPOSTA_SEM_CONTRATO = "Claro! Vou orientar sobre o processo."
const BLOCO_VALIDO = 'criar_tarefa {"titulo":"Exportar relatório em PDF","descricao":"O relatório de investimentos deve ser exportado em PDF"}'

function nomeTabela(table: unknown): string {
  return (table as Record<symbol, string>)[Symbol.for("drizzle:Name")] ?? String(table)
}

function makeService(options: Opcoes = {}) {
  const historico: MensagemConsole[] = [
    { id: "10", role: "user", text: options.pergunta ?? PERGUNTA_ALTERACAO },
    { id: "11", role: "assistant", text: options.resposta ?? RESPOSTA_SEM_CONTRATO },
  ]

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

  const insercoes: Array<{ sessaoId: number; role: string; text: string }> = []
  const coreDb = {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => {
            const t = nomeTabela(table)
            if (t === "helpdesk_sessoes") return [sessao]
            if (t === "helpdesk_mensagens" && options.jaPersistida) return [{ id: 70, text: "resposta já persistida antes" }]
            return []
          }),
          // Âncora da correlação posicional / detector: última user no core.
          orderBy: vi.fn(() => ({
            limit: vi.fn(async () => [{ text: options.pergunta ?? PERGUNTA_ALTERACAO }]),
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

  // Database do Gerente de Agentes (projeto_640): o encadeamento completo
  // (where→limit e where→orderBy→limit) permite que a guarda
  // `localizarTarefaDraftExistente` efetivamente execute no fallback.
  const catalogoDb = {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => {
            const t = nomeTabela(table)
            if (t === "projetos_captados") return [{ id: 7, slug: "projeto-teste", agenteId: "agente" }]
            if (t === "tarefas") return options.tarefasExistentes ?? []
            if (t === "tarefa_eventos") return [{ ator: "helpdesk:2" }]
            if (t === "task_runtime_facts") return []
            if (t === "subtarefas") return options.subtarefasExistentes ?? []
            return []
          }),
          orderBy: vi.fn(() => ({
            limit: vi.fn(async () => {
              const t = nomeTabela(table)
              if (t === "tarefa_eventos") return [{ ator: "helpdesk:2" }]
              return []
            }),
          })),
        })),
      })),
    })),
    execute: vi.fn(async () => [[{ modelo: "modelo-teste" }]]),
  }
  const factory = { obter: vi.fn(async () => catalogoDb) } as unknown as ProjectDbFactory

  const bridge = {
    isConfigured: vi.fn(() => true),
    obterRespostaPorCursor: vi.fn(async (_key: string, cursor: string | null, pergunta?: string | null) =>
      correlacionarRespostaNoHistorico(historico, cursor, pergunta),
    ),
    getHistory: vi.fn(async () => historico),
    sessaoEmProcessamento: vi.fn(async () => true),
    sendWithChain: vi.fn(async () =>
      options.sendResult ?? { ok: false, retryable: false },
    ),
  }

  const publicarHelpDesk: Array<Record<string, unknown>> = []
  const realtime = {
    publicarHelpDesk: vi.fn((input: Record<string, unknown>) => publicarHelpDesk.push(input)),
    setHelpDeskSnapshotProvider: vi.fn(),
  } as unknown as RealtimeService

  const gerenteAgentes = {
    criarTarefa: options.criadorTarefa ?? vi.fn(async () => ({ id: 99, externalId: "task-p4-99", status: "draft" })),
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

  const persistir = () =>
    service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

  return { service, bridge, gerenteAgentes, insercoes, publicarHelpDesk, persistir }
}

describe("HelpDeskService — fallback sem perda da tarefa draft (subtarefa 4)", () => {
  it("solicitação de alteração sem contrato + retry falho → cria draft pelo caminho canônico com sufixo '(registrada automaticamente)'", async () => {
    const { gerenteAgentes, insercoes, publicarHelpDesk, persistir, bridge } = makeService({
      sendResult: { ok: false, retryable: false },
    })
    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    // O retry foi tentado antes do fallback (uma única vez, prompt canônico).
    expect(bridge.sendWithChain).toHaveBeenCalledTimes(1)
    const envio = (bridge.sendWithChain as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { text?: string }
    expect(envio.text).toBe(`[USUÁRIO LOGADO: Cliente]\n\n${PROMPT_RETRY_CONTRATO_TAREFA}`)

    // Draft criada pelo caminho canônico com os campos do fallback.
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const args = (gerenteAgentes.criarTarefa as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, Record<string, unknown>]
    expect(args[1].titulo).toBe("Adicione a exportação em PDF ao relatório semanal")
    const descricao = String(args[1].descricao)
    // Ajuste Helpdesk (tarefa-p16-1293): descricao = só a solicitação original;
    // o texto visível da resposta ao usuário não compõe a tarefa.
    expect(descricao).toBe(PERGUNTA_ALTERACAO)
    expect(descricao).not.toContain(RESPOSTA_SEM_CONTRATO)
    expect(args[1].status).toBe("draft")
    expect(args[1].autoStart).toBe(false)
    expect(args[1].ator).toBe("helpdesk:2")
    expect(args[1].managedProjectId).toBe(7)
    expect(args[1].databaseProjectId).toBe(640)

    // Tarefa retornada no resultado da persistência.
    expect(resultado.tarefa).toEqual({ id: 99, externalId: "task-p4-99", status: "draft" })

    // Confirmação EXPLÍCITA de registro automático ao final do texto visível.
    expect(resultado.resposta).toContain(RESPOSTA_SEM_CONTRATO)
    expect(resultado.resposta).not.toContain("criar_tarefa")
    expect(resultado.resposta).toBe(
      `${RESPOSTA_SEM_CONTRATO}\n\nSolicitação registrada como tarefa draft task-p4-99 (id 99). Estado atual: draft. ${SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE}`,
    )
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.text).toBe(resultado.resposta)

    // A métrica de conformidade continua medindo o contrato DO AGENTE
    // (independente do fallback ter recuperado a criação).
    const eventos = publicarHelpDesk.filter((e) => e.type === "helpdesk.conformidade_contrato")
    expect(eventos).toHaveLength(1)
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("contrato_ausente_intencao_alteracao")
    expect(publicarHelpDesk.filter((e) => e.type === "helpdesk.tarefa_draft_falhou")).toHaveLength(0)
  })

  it("retry devolve eco sem contrato → fallback usa o título da solicitação (eco NUNCA é persistido)", async () => {
    const { gerenteAgentes, bridge, insercoes, persistir } = makeService({
      sendResult: { ok: true, runId: "retry-1", responseText: "Desculpe, não entendi o formato pedido." },
    })
    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    expect(bridge.sendWithChain).toHaveBeenCalledTimes(1)
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const args = (gerenteAgentes.criarTarefa as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, Record<string, unknown>]
    expect(args[1].titulo).toBe("Adicione a exportação em PDF ao relatório semanal")
    expect(resultado.resposta).toContain(RESPOSTA_SEM_CONTRATO)
    expect(resultado.resposta).not.toContain("Desculpe, não entendi")
    expect(resultado.resposta).toContain(SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)
    expect(insercoes).toHaveLength(1)
  })

  it("token presente com JSON irrecuperável → fallback cria a tarefa (retry não se aplica; solicitação não se perde)", async () => {
    const { gerenteAgentes, bridge, publicarHelpDesk, persistir } = makeService({
      resposta: `Claro! Vou encaminhar.\ncriar_tarefa {"titulo":"Exportar", "descricao": sem aspas e sem fechar`,
    })
    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    // Retry não dispara com token presente (mesmo inválido) — caso do fallback.
    expect(bridge.sendWithChain).not.toHaveBeenCalled()
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const args = (gerenteAgentes.criarTarefa as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, Record<string, unknown>]
    // Título vem da solicitação do usuário, não do JSON quebrado do token.
    expect(args[1].titulo).toBe("Adicione a exportação em PDF ao relatório semanal")
    expect(resultado.resposta).toContain(SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)
    expect(resultado.tarefa).toEqual({ id: 99, externalId: "task-p4-99", status: "draft" })

    // Conformidade: o caso medido continua `contrato_tenant_rejeitado`.
    const eventos = publicarHelpDesk.filter((e) => e.type === "helpdesk.conformidade_contrato")
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("contrato_tenant_rejeitado")
  })

  it("guarda anti-duplicidade: draft equivalente existente → reutiliza sem criar, com textoReutilizacaoTarefa", async () => {
    const { gerenteAgentes, persistir } = makeService({
      tarefasExistentes: [{ id: 55, externalId: "task-p4-55" }],
      sendResult: { ok: false, retryable: false },
    })
    const res = await persistir()

    expect(res.ok).toBe(true)
    // Nenhuma tarefa nova criada (reuso da existente).
    expect(gerenteAgentes.criarTarefa).not.toHaveBeenCalled()
    expect(res.tarefa).toEqual({ id: 55, externalId: "task-p4-55", status: "draft" })
    expect(res.resposta).toContain("Já existe uma tarefa draft equivalente (task-p4-55, id 55) — nenhuma tarefa nova foi criada.")
    expect(res.resposta).toContain(RESPOSTA_SEM_CONTRATO)
  })

  it("candidata com subtarefas (não é mais rascunho) → guarda não reutiliza; fallback cria normalmente", async () => {
    const { gerenteAgentes, persistir } = makeService({
      tarefasExistentes: [{ id: 55, externalId: "task-p4-55" }],
      subtarefasExistentes: [{ id: 500 }],
      sendResult: { ok: false, retryable: false },
    })
    const res = await persistir()

    expect(res.ok).toBe(true)
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    expect(res.tarefa).toEqual({ id: 99, externalId: "task-p4-99", status: "draft" })
  })

  it("falha na criação do fallback → comportamento 1177 preservado (TEXTO_FALHA + evento tarefa_draft_falhou, sem confirmação)", async () => {
    const { gerenteAgentes, insercoes, publicarHelpDesk, persistir } = makeService({
      criadorTarefa: vi.fn().mockRejectedValue(new Error("motor offline")),
      sendResult: { ok: false, retryable: false },
    })
    const res = await persistir()

    expect(res.ok).toBe(true)
    expect(res.tarefa).toBeNull()
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    // Resposta persistida com o texto original + aviso de falha (nunca em
    // silêncio, nunca confirmando tarefa inexistente).
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.text).toBe(`${RESPOSTA_SEM_CONTRATO}\n\n${TEXTO_FALHA_TAREFA_DRAFT}`)
    expect(insercoes[0]?.text).not.toContain(SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)
    const falhas = publicarHelpDesk.filter((e) => e.type === "helpdesk.tarefa_draft_falhou")
    expect(falhas).toHaveLength(1)
    expect((falhas[0]?.payload as Record<string, unknown>).motivo).toBe("motor offline")
  })

  it("consulta pura sem contrato → nenhum retry, nenhum fallback, texto inalterado", async () => {
    const { gerenteAgentes, bridge, insercoes, persistir } = makeService({
      pergunta: "como faço para consultar clientes?",
      resposta: "Basta abrir a tela Clientes e usar a busca.",
    })
    const res = await persistir()

    expect(res.ok).toBe(true)
    expect(bridge.sendWithChain).not.toHaveBeenCalled()
    expect(gerenteAgentes.criarTarefa).not.toHaveBeenCalled()
    expect(res.tarefa).toBeNull()
    expect(insercoes[0]?.text).toBe("Basta abrir a tela Clientes e usar a busca.")
  })

  it("contrato válido do agente → confirmação canônica SEM o sufixo (caminho do contrato inalterado)", async () => {
    const { gerenteAgentes, persistir } = makeService({
      resposta: `Claro! Vou encaminhar.\n\n${BLOCO_VALIDO}`,
    })
    const res = await persistir()

    expect(res.ok).toBe(true)
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const args = (gerenteAgentes.criarTarefa as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, Record<string, unknown>]
    expect(args[1].titulo).toBe("Exportar relatório em PDF")
    expect(res.resposta).toContain("Solicitação registrada como tarefa draft task-p4-99 (id 99). Estado atual: draft.")
    expect(res.resposta).not.toContain(SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)
  })

  it("resposta já persistida (guarda de prefixo) → fallback não recria tarefa na re-ingestão", async () => {
    const { gerenteAgentes, bridge, insercoes, persistir } = makeService({
      jaPersistida: true,
      sendResult: { ok: false, retryable: false },
    })
    const res = await persistir()

    expect(res.ok).toBe(true)
    expect(bridge.sendWithChain).not.toHaveBeenCalled()
    expect(gerenteAgentes.criarTarefa).not.toHaveBeenCalled()
    expect(insercoes).toHaveLength(0)
  })
})

describe("tituloFallbackTarefa — primeira frase da solicitação (subtarefa 4)", () => {
  it("corta em '.' seguido de espaço", () => {
    expect(tituloFallbackTarefa("Adicione exportação CSV.   É urgente", "")).toBe("Adicione exportação CSV")
  })

  it("corta em '!' e '?'", () => {
    expect(tituloFallbackTarefa("Mude o rótulo! Agora!", "")).toBe("Mude o rótulo")
    expect(tituloFallbackTarefa("Corrija o total? por favor", "")).toBe("Corrija o total")
  })

  it("corta em nova linha", () => {
    expect(tituloFallbackTarefa("Corrija o botão de salvar\nDepois revise a UI", "")).toBe("Corrija o botão de salvar")
  })

  it("colapsa espaços internos e aparar extremos", () => {
    expect(tituloFallbackTarefa("   Adicione   um\tbotão de\texportação  ", "")).toBe("Adicione um botão de exportação")
  })

  it("pontos internos a palavras (domínio sem fronteira de frase) não cortam", () => {
    expect(tituloFallbackTarefa("Cadastre o site www.exemplo.br como favorito", "")).toBe(
      "Cadastre o site www.exemplo.br como favorito",
    )
  })

  it("teto de 100 characters", () => {
    const longo = "x".repeat(300)
    const titulo = tituloFallbackTarefa(longo, "")
    expect(titulo.length).toBeLessThanOrEqual(100)
    expect(titulo).toBe("x".repeat(100))
  })

  it("não parte par substituto (sem mojibake) no corte de 100", () => {
    const comEmoji = "a".repeat(99) + "\u{1F600}" + " fim"
    const titulo = tituloFallbackTarefa(comEmoji, "")
    expect(titulo.length).toBeLessThanOrEqual(100)
    // Nenhum surrogate órfão (high sem low / low sem high).
    expect(titulo).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    expect(titulo).toBe("a".repeat(99))
  })

  it("pergunta vazia → primeiros 100 chars do texto visível (colapsados)", () => {
    const visivel = `Primeira frase do texto visível. ${"y".repeat(200)}`
    const titulo = tituloFallbackTarefa("", visivel)
    expect(titulo.length).toBeLessThanOrEqual(100)
    expect(titulo).toBe(visivel.slice(0, 100))
    // Sem truncamento quando cabe.
    expect(tituloFallbackTarefa("   \n  ", "Olá! Tudo bem?")).toBe("Olá! Tudo bem?")
  })

  it("origens vazias → string vazia", () => {
    expect(tituloFallbackTarefa("", "")).toBe("")
    expect(tituloFallbackTarefa("   ", "   \t ")).toBe("")
  })
})

describe("textoConfirmacaoTarefa — assinatura aditiva com sufixo (subtarefa 4)", () => {
  const tarefa = { id: 42, externalId: "task-p4-42", status: "draft" }
  const base = "Solicitação registrada como tarefa draft task-p4-42 (id 42). Estado atual: draft."

  it("sem sufixo → texto canônico inalterado (chamadas existentes preservadas)", () => {
    expect(textoConfirmacaoTarefa(tarefa)).toBe(base)
    expect(textoConfirmacaoTarefa(tarefa, undefined)).toBe(base)
    expect(textoConfirmacaoTarefa(tarefa, "   ")).toBe(base)
  })

  it("com sufixo → texto canônico + sufixo (confirmação termina com '(registrada automaticamente)')", () => {
    expect(textoConfirmacaoTarefa(tarefa, SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)).toBe(
      `${base} (registrada automaticamente)`,
    )
  })
})
