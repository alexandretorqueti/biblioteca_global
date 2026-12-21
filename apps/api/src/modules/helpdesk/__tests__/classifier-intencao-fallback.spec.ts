// @vitest-environment node
// Subtarefa 3 (tarefa helpdesk-classifier-intencao-llm-1): MATRIZ R5 da
// intenção — o vereditor LLM pequeno/stateless fecha os falsos-negativos
// do trip-wire regex no fallback sem perda (incidente 2026-12-10, sessão
// helpdesk id 9: «bug na tela agente do pedido. ao clicar em editar o
// formulario de edicao aparece vazio.» — regex FALSE, solicitação perdida).
//
// Planta de mocks reutilizada de `fallback-sem-perda-tarefa-draft.spec.ts`
// (HelpDeskService completo: coreDb + factory do catálogo + bridge +
// gerenteAgentes + realtime) e de `conformidade-contrato-event.spec.ts`
// (eventos `helpdesk.conformidade_contrato`). O classificador entra como
// FUNÇÃO INJETADA no argumento opcional do construtor (e, num teste, via
// `fetch` global stubado — `vi.stubGlobal`), NUNCA um LLM/rede real em CI.
//
// Matriz coberta (escopo R5 da subtarefa):
//   (a) caso LITERAL do incidente sem contrato na resposta: veredito 'sim'
//       → tarefa draft criada + evento caso=classifier_sim; veredito
//       'indisponivel' → cria (conservador) + caso=classifier_indisponivel;
//       caminho default do serviço com fetch stubado (EnvService injetado).
//   (b) variantes de falsos-negativos ('nao abre', 'parou de salvar',
//       'ficou vazio') com veredito 'sim' → criam; 'deu erro ao clicar'
//       JÁ CASAVA o regex → paridade: cria SEM invocar o classificador.
//   (c) perguntas genuínas com veredito 'nao' → NÃO criam + caso=classifier_nao.
//   (d) paridade regex-true ('corrija...'): cria SEM chamar o classificador
//       (assert not-called) e sem evento classifier_*.
//   (e) regex-false com contrato válido → nenhum call ao classificador,
//       caso=contrato_valido.
//   (f) resposta reprocessada (turno anterior) → sem call e sem criação.
//   (g) anti-duplicidade: draft existente reusado no caminho classifier_sim.
import { describe, expect, it, vi, afterEach } from "vitest"
import { HelpDeskService, TEXTO_MENSAGEM_REPROCESSAMENTO } from "../helpdesk.service"
import {
  PROMPT_RETRY_CONTRATO_TAREFA,
  SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE,
} from "../helpdesk-tarefa-contrato"
import { PROMPT_CLASSIFICADOR_INTENCAO } from "../helpdesk-classificador-intencao"
import { correlacionarRespostaNoHistorico } from "../helpdesk.bridge"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import type { RealtimeService } from "../../realtime/realtime.service"

interface MensagemConsole {
  id: string
  role: "user" | "assistant"
  text: string
}

/** Caso LITERAL do incidente 2026-12-10 — regex devolve FALSE (provado no
 * incidente com o código real de helpdesk-intencao-alteracao.ts). */
const PERGUNTA_INCIDENTE =
  "bug na tela agente do pedido. ao clicar em editar o formulario de edicao aparece vazio."
/** Variante regex-FALSE que o classificador captura com veredito SIM. */
const VARIANTES_REGEX_FALSE = [
  "o sistema nao abre mais",
  "parou de salvar os pedidos",
  "o formulario ficou vazio",
]
/** Variante que JÁ CASAVA o regex (`deu erro` está na lista canônica). */
const PERGUNTA_REGEX_TRUE_DEU_ERRO = "deu erro ao clicar em confirmar"
/** Paridade regex-true com verbo imperativo. */
const PERGUNTA_REGEX_TRUE_CORRIJA = "corrija o total do relatório mensal"
/** Perguntas genuínas (consulta pura — quadro interrogativo na abertura). */
const PERGUNTA_GENUINA_1 = "como faco para visualizar os pedidos do mes?"
const PERGUNTA_GENUINA_2 = "qual e a tabela de precos?"
const RESPOSTA_SEM_CONTRATO = "Entendi. Vou verificar isso com o time técnico."
const BLOCO_CONTRATO_VALIDO =
  'criar_tarefa {"titulo":"Exportar relatório em PDF","descricao":"O relatório de investimentos deve ser exportado em PDF"}'

interface Opcoes {
  /** Última pergunta do usuário no core (âncora do detector e do classificador). */
  pergunta?: string
  /** Resposta bruta do agente no console (sem contrato por padrão). */
  resposta?: string
  /** Veredito do classificador de intenção (função injetada no construtor).
   * Desde a tarefa helpdesk-classificador-desligado-1 o contrato inclui o
   * valor interno `desligado` (URL não configurada ⇒ SEM HTTP; comportamento
   * pré-1258: só o regex cria draft — sem fallback conservador nem retry). */
  vereditoClassificador?: "sim" | "nao" | "indisponivel" | "desligado"
  /** Resultado da (única) chamada de retry corretivo via bridge. */
  sendResult?: { ok: boolean; runId?: string; responseText?: string; processing?: boolean; retryable?: boolean }
  /** Tarefas devolvidas pela consulta anti-duplicidade (tabela `tarefas`). */
  tarefasExistentes?: Array<{ id: number; externalId: string }>
  /** Linhas devolvidas para `subtarefas` (não-vazia → candidata descartada). */
  subtarefasExistentes?: Array<{ id: number }>
  /** Guarda de idempotência: já existe mensagem agente equivalente. */
  jaPersistida?: boolean
  /** Cursor passado a `persistirRespostaAgente` (teste de reprocessamento). */
  cursor?: string | null
  /** Injeta um EnvService-esqueleto (getters com os nomes REAIS lidos pelo
   * serviço) e NÃO injeta o classificador — o serviço usa o caminho default
   * `classificarIntencaoAlteracaoLlm` com o `fetch` global stubado pelo
   * teste (nunca rede real em CI). */
  envClassificadorStub?: {
    helpdeskClassifierUrl: string
    helpdeskClassifierModel: string
    helpdeskClassifierTimeoutMs: number
  }
}

function nomeTabela(table: unknown): string {
  return (table as Record<symbol, string>)[Symbol.for("drizzle:Name")] ?? String(table)
}

function makeService(options: Opcoes = {}) {
  const pergunta = options.pergunta ?? PERGUNTA_INCIDENTE
  const historico: MensagemConsole[] = [
    { id: "10", role: "user", text: pergunta },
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
          // Âncora da pergunta: última `user` no core — alimenta detector E classificador.
          orderBy: vi.fn(() => ({
            limit: vi.fn(async () => [{ text: pergunta }]),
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

  // Database do Gerente de Agentes (projeto_640): encadeamento completo
  // (where→limit e where→orderBy→limit) para a guarda anti-duplicidade
  // `localizarTarefaDraftExistente` executar de fato no fallback.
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
    obterRespostaPorCursor: vi.fn(async (_key: string, cursor: string | null, perguntaAncora?: string | null) =>
      correlacionarRespostaNoHistorico(historico, cursor, perguntaAncora ?? null),
    ),
    getHistory: vi.fn(async () => historico),
    sessaoEmProcessamento: vi.fn(async () => true),
    sendWithChain: vi.fn(async () => options.sendResult ?? { ok: false, retryable: false }),
  }

  const publicarHelpDesk: Array<Record<string, unknown>> = []
  const realtime = {
    publicarHelpDesk: vi.fn((input: Record<string, unknown>) => publicarHelpDesk.push(input)),
    setHelpDeskSnapshotProvider: vi.fn(),
  } as unknown as RealtimeService

  const gerenteAgentes = {
    criarTarefa: vi.fn(async () => ({ id: 99, externalId: "task-clf-99", status: "draft" })),
    resolverPromptAtendimentoHelpDesk: vi.fn(async () => "PROMPT ATIVO"),
  }

  // Mock do vereditor de intenção — SEM LLM real em CI. Quando o teste
  // injeta um EnvService-esqueleto (`envClassificadorStub`), o classificador
  // NÃO é injetado: o serviço usa o caminho default com o `fetch` global
  // stubado pelo teste.
  const classificador = options.envClassificadorStub
    ? undefined
    : vi.fn(async () => options.vereditoClassificador ?? "nao")

  const service = new HelpDeskService(
    factory,
    coreDb as never,
    bridge as never,
    gerenteAgentes as never,
    realtime as never,
    undefined as never,
    undefined as never,
    undefined as never,
    (options.envClassificadorStub ?? undefined) as never,
    classificador as never,
  )

  const persistir = (cursor: string | null = options.cursor ?? null) =>
    service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor, usuarioId: 1 })

  return { service, bridge, gerenteAgentes, classificador, insercoes, publicarHelpDesk, persistir }
}

function eventosConformidade(publicarHelpDesk: Array<Record<string, unknown>>) {
  return publicarHelpDesk.filter((e) => e.type === "helpdesk.conformidade_contrato")
}

function casoDoEvento(publicarHelpDesk: Array<Record<string, unknown>>): unknown {
  return (eventosConformidade(publicarHelpDesk)[0]?.payload as Record<string, unknown>).caso
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("HelpDeskService — matriz R5: vereditor LLM fecha os falsos-negativos do regex (subtarefa 3, tarefa 1258)", () => {
  // ── (a) CASO LITERAL DO INCIDENTE ────────────────────────────────────────
  it("(a) caso LITERAL do incidente sem contrato na resposta + veredito SIM → tarefa draft criada (mesmo sem contrato) + evento caso=classifier_sim", async () => {
    const { gerenteAgentes, insercoes, publicarHelpDesk, persistir, classificador, bridge } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      resposta: RESPOSTA_SEM_CONTRATO,
      vereditoClassificador: "sim",
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    // A resposta do agente NÃO continha contrato — a draft nasce do fallback
    // sem perda pelo caminho canônico (prova de que a rede não tem furos).
    expect(RESPOSTA_SEM_CONTRATO).not.toContain("criar_tarefa")
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const args = (gerenteAgentes.criarTarefa as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, Record<string, unknown>]
    expect(args[1].titulo).toBe("bug na tela agente do pedido")
    expect(String(args[1].descricao)).toBe(PERGUNTA_INCIDENTE)
    expect(args[1].status).toBe("draft")
    expect(args[1].autoStart).toBe(false)
    expect(args[1].ator).toBe("helpdesk:2")
    expect(args[1].managedProjectId).toBe(7)
    // Confirmação sufixada com o marcador do registro automático.
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.text).toContain(RESPOSTA_SEM_CONTRATO)
    expect(insercoes[0]?.text).toContain(SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)
    // Métrica: foi o LLM que capturou (regex devolve FALSE).
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect(casoDoEvento(publicarHelpDesk)).toBe("classifier_sim")
    // Classificador consultado exatamente 1 vez, com a âncora da pergunta.
    expect(classificador).toHaveBeenCalledTimes(1)
    expect(classificador).toHaveBeenCalledWith(PERGUNTA_INCIDENTE)
    // Retry corretivo disparado (gate «regex OU sim») — sem dupla chamada.
    expect(bridge.sendWithChain).toHaveBeenCalledTimes(1)
    const envio = (bridge.sendWithChain as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { text?: string }
    expect(envio.text).toBe(`[USUÁRIO LOGADO: Cliente]\n\n${PROMPT_RETRY_CONTRATO_TAREFA}`)
  })

  it("(a) caso LITERAL do incidente + veredito INDISPONIVEL → cria tarefa (conservador) + evento caso=classifier_indisponivel; retry NÃO disparado", async () => {
    const { gerenteAgentes, bridge, insercoes, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      vereditoClassificador: "indisponivel",
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    // Caminho conservador: draft criada como suspeito (falso-positivo é
    // apagável; falso-negativo — perder a solicitação — não é aceitável).
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const args = (gerenteAgentes.criarTarefa as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, Record<string, unknown>]
    expect(args[1].ator).toBe("helpdesk:2")
    expect(args[1].status).toBe("draft")
    expect(insercoes[0]?.text).toContain(SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)
    // Retry corretivo NÃO dispara com o classificador fora do ar (decisão
    // documentada no gate: a ação conservadora é criar + medir).
    expect(bridge.sendWithChain).not.toHaveBeenCalled()
    expect(eventosConformidade(publicarHelpDesk)).toHaveLength(1)
    expect(casoDoEvento(publicarHelpDesk)).toBe("classifier_indisponivel")
    expect(classificador).toHaveBeenCalledTimes(1)
  })

  it("(a) caminho DEFAULT do serviço (EnvService injetado) com fetch global stubado: veredito SIM do endpoint classificador → cria tarefa + evento caso=classifier_sim (nenhuma rede real)", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      text: async () =>
        JSON.stringify({ choices: [{ message: { content: "SIM" } }] }),
    }))
    vi.stubGlobal("fetch", fetchMock)

    const { gerenteAgentes, insercoes, publicarHelpDesk, persistir } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      vereditoClassificador: "nao", // ignorado: classificador NÃO é injetado
      envClassificadorStub: {
        helpdeskClassifierUrl: "http://classificador.teste/v1",
        helpdeskClassifierModel: "modelo-classificador-teste",
        helpdeskClassifierTimeoutMs: 500,
      },
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    // UMA única chamada HTTP — ao endpoint stubado, jamais à rede real.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { method?: string; body?: string }]
    expect(url).toBe("http://classificador.teste/v1/chat/completions")
    expect(init.method).toBe("POST")
    const corpo = JSON.parse(String(init.body)) as Record<string, unknown>
    expect(corpo.model).toBe("modelo-classificador-teste")
    const mensagens = corpo.messages as Array<{ content?: string }> | undefined
    expect(String(mensagens?.[0]?.content ?? "")).toContain(PROMPT_CLASSIFICADOR_INTENCAO)
    expect(String(mensagens?.[0]?.content ?? "")).toContain(PERGUNTA_INCIDENTE)
    // Tarefa criada + métrica classifier_sim pelo caminho default do serviço.
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    expect(insercoes[0]?.text).toContain(SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)
    expect(casoDoEvento(publicarHelpDesk)).toBe("classifier_sim")
  })

  // ── (b) VARIANTES DE FALSOS-NEGATIVOS ────────────────────────────────────
  it("(b) variantes regex-FALSE ('nao abre', 'parou de salvar', 'ficou vazio') com veredito SIM → cada uma cria tarefa + evento caso=classifier_sim", async () => {
    for (const pergunta of VARIANTES_REGEX_FALSE) {
      const { gerenteAgentes, publicarHelpDesk, persistir, classificador } = makeService({
        pergunta,
        vereditoClassificador: "sim",
      })

      const resultado = await persistir()

      expect(resultado.ok, pergunta).toBe(true)
      expect(gerenteAgentes.criarTarefa, pergunta).toHaveBeenCalledTimes(1)
      const args = (gerenteAgentes.criarTarefa as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, Record<string, unknown>]
      expect(String(args[1].descricao), pergunta).toBe(pergunta)
      expect(casoDoEvento(publicarHelpDesk), pergunta).toBe("classifier_sim")
      expect(classificador, pergunta).toHaveBeenCalledWith(pergunta)
      expect(classificador, pergunta).toHaveBeenCalledTimes(1)
    }
  })

  it("(b) «deu erro ao clicar» JÁ CASAVA o regex → paridade nos dois modos: cria SEM invocar o classificador (assert not-called) + evento contrato_ausente_intencao_alteracao", async () => {
    // Modo 1: veredito 'sim' no mock — irrelevante, o regex tem prioridade e
    // o classificador nem é consultado.
    const { gerenteAgentes, bridge, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_REGEX_TRUE_DEU_ERRO,
      vereditoClassificador: "sim",
    })
    const resultado = await persistir()
    expect(resultado.ok).toBe(true)
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    expect(classificador).not.toHaveBeenCalled()
    expect(casoDoEvento(publicarHelpDesk)).toBe("contrato_ausente_intencao_alteracao")
    // Retry corretivo disparado (comportamento antigo preservado).
    expect(bridge.sendWithChain).toHaveBeenCalledTimes(1)

    // Modo 2: veredito 'nao' — mesmo resultado (paridade total nos dois modos).
    const { gerenteAgentes: ga2, publicarHelpDesk: ph2, persistir: persistir2, classificador: clf2 } = makeService({
      pergunta: PERGUNTA_REGEX_TRUE_DEU_ERRO,
      vereditoClassificador: "nao",
    })
    const resultado2 = await persistir2()
    expect(resultado2.ok).toBe(true)
    expect(ga2.criarTarefa).toHaveBeenCalledTimes(1)
    expect(clf2).not.toHaveBeenCalled()
    expect(casoDoEvento(ph2)).toBe("contrato_ausente_intencao_alteracao")
  })

  // ── (c) PERGUNTAS GENUÍNAS ───────────────────────────────────────────────
  it("(c) pergunta genuína 'como faco para visualizar os pedidos do mes?' com veredito NAO → NÃO cria tarefa e emite caso=classifier_nao", async () => {
    const { gerenteAgentes, bridge, insercoes, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_GENUINA_1,
      resposta: "Você pode visualizar os pedidos do mês em Vendas > Pedidos, filtrando por data.",
      vereditoClassificador: "nao",
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    expect(gerenteAgentes.criarTarefa).not.toHaveBeenCalled()
    expect(bridge.sendWithChain).not.toHaveBeenCalled()
    expect(resultado.tarefa).toBeNull()
    // Texto persistido INALTERADO (sem sufixo de confirmação).
    expect(insercoes[0]?.text).toBe("Você pode visualizar os pedidos do mês em Vendas > Pedidos, filtrando por data.")
    expect(eventosConformidade(publicarHelpDesk)).toHaveLength(1)
    expect(casoDoEvento(publicarHelpDesk)).toBe("classifier_nao")
    expect(classificador).toHaveBeenCalledTimes(1)
    expect(classificador).toHaveBeenCalledWith(PERGUNTA_GENUINA_1)
  })

  it("(c) pergunta genuína 'qual e a tabela de precos?' com veredito NAO → NÃO cria tarefa e emite caso=classifier_nao", async () => {
    const { gerenteAgentes, bridge, insercoes, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_GENUINA_2,
      resposta: "A tabela de preços está em Configurações > Preços.",
      vereditoClassificador: "nao",
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    expect(gerenteAgentes.criarTarefa).not.toHaveBeenCalled()
    expect(bridge.sendWithChain).not.toHaveBeenCalled()
    expect(insercoes[0]?.text).toBe("A tabela de preços está em Configurações > Preços.")
    expect(casoDoEvento(publicarHelpDesk)).toBe("classifier_nao")
    expect(classificador).toHaveBeenCalledTimes(1)
  })

  // ── (d) PARIDADE REGEX-TRUE ──────────────────────────────────────────────
  it("(d) paridade regex-true ('corrija...'): cria a tarefa SEM invocar o mock do classificador (assert not-called) e sem evento classifier_*", async () => {
    const { gerenteAgentes, bridge, insercoes, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_REGEX_TRUE_CORRIJA,
      // Mock devolve 'sim', mas NUNCA deve ser consultado (regex prioridade).
      vereditoClassificador: "sim",
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    expect(bridge.sendWithChain).toHaveBeenCalledTimes(1)
    expect(insercoes[0]?.text).toContain(SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)
    // O classificador NÃO é consultado quando o regex trip-wire capturou.
    expect(classificador).not.toHaveBeenCalled()
    // Nenhum evento classifier_* — o caso medido é o antigo (paridade).
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect(casoDoEvento(publicarHelpDesk)).toBe("contrato_ausente_intencao_alteracao")
    expect(publicarHelpDesk.filter((e) => e.type === "helpdesk.conformidade_contrato" && String((e.payload as Record<string, unknown>).caso).startsWith("classifier_"))).toHaveLength(0)
  })

  // ── (e) REGEX-FALSE COM CONTRATO VÁLIDO ──────────────────────────────────
  it("(e) regex-false (pergunta do incidente) com contrato válido na resposta → nenhum call ao classificador, caso=contrato_valido", async () => {
    const { gerenteAgentes, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      resposta: `Claro! Vou encaminhar.\n\n${BLOCO_CONTRATO_VALIDO}`,
      vereditoClassificador: "sim", // nunca deve ser consultado
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const args = (gerenteAgentes.criarTarefa as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, Record<string, unknown>]
    expect(args[1].titulo).toBe("Exportar relatório em PDF")
    expect(classificador).not.toHaveBeenCalled()
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect(casoDoEvento(publicarHelpDesk)).toBe("contrato_valido")
  })

  // ── (f) RESPOSTA REPROCESSADA ────────────────────────────────────────────
  it("(f) resposta reprocessada (cursor já cobria o turno) → sem call ao classificador e sem criação de tarefa", async () => {
    const { gerenteAgentes, insercoes, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      vereditoClassificador: "sim", // nunca deve ser consultado
    })

    // Cursor "10" = a mensagem user do console: o turno da resposta já foi
    // encerrado → `ehTurnoAnterior` devolve true (sinal a: cursorPos >=
    // posição da user correlacionada).
    const resultado = await persistir("10")

    expect(resultado.ok).toBe(true)
    expect(resultado.reprocessada).toBe(true)
    expect(classificador).not.toHaveBeenCalled()
    expect(gerenteAgentes.criarTarefa).not.toHaveBeenCalled()
    // Persistida com o indicador explícito de reprocessamento (nunca como
    // resposta da pergunta atual) e SEM nenhum evento classifier_*.
    expect(insercoes).toHaveLength(1)
    expect(insercoes[0]?.text.startsWith(TEXTO_MENSAGEM_REPROCESSAMENTO)).toBe(true)
    expect(insercoes[0]?.text).not.toContain(SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)
    expect(eventosConformidade(publicarHelpDesk)).toHaveLength(0)
  })

  // ── (g) ANTI-DUPLICIDADE NO CAMINHO classifier_sim ───────────────────────
  it("(g) anti-duplicidade no caminho classifier_sim: draft equivalente existente → reusa sem criar (padrão do spec legado)", async () => {
    const { gerenteAgentes, insercoes, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      vereditoClassificador: "sim",
      tarefasExistentes: [{ id: 55, externalId: "task-clf-55" }],
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    // Nenhuma tarefa nova criada — reuso da candidata existente.
    expect(gerenteAgentes.criarTarefa).not.toHaveBeenCalled()
    expect(resultado.tarefa).toEqual({ id: 55, externalId: "task-clf-55", status: "draft" })
    expect(insercoes[0]?.text).toContain("Já existe uma tarefa draft equivalente (task-clf-55, id 55) — nenhuma tarefa nova foi criada.")
    expect(insercoes[0]?.text).toContain(RESPOSTA_SEM_CONTRATO)
    // A métrica continua medindo o VEREDITO do classificador (classifier_sim),
    // independentemente da criação ter sido suprimida pela guarda.
    expect(classificador).toHaveBeenCalledTimes(1)
    expect(casoDoEvento(publicarHelpDesk)).toBe("classifier_sim")
  })

  // ── DESLIGADO × INDISPONIVEL (tarefa helpdesk-classificador-desligado-1) ────
  it("(h) caminho DEFAULT com EnvService stub URL VAZIA → 'desligado' SEM nenhuma chamada fetch, SEM draft e SEM retry; evento caso=classifier_desligado", async () => {
    const fetchMock = vi.fn() as unknown as typeof fetch
    vi.stubGlobal("fetch", fetchMock)

    const { bridge, gerenteAgentes, insercoes, publicarHelpDesk, persistir } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      envClassificadorStub: {
        helpdeskClassifierUrl: "",
        helpdeskClassifierModel: "qwen3.5-4b",
        helpdeskClassifierTimeoutMs: 500,
      },
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    // R3/R4-a: URL vazia ⇒ veredito `desligado` sem HTTP — a task farm do
    // incidente 2026-12-18 («oi» virava draft em projeto_640) não acontece.
    expect(fetchMock).not.toHaveBeenCalled()
    // Comportamento pré-1258 restaurado: só o regex cria draft — aqui regex FALSE.
    expect(gerenteAgentes.criarTarefa).not.toHaveBeenCalled()
    // Retry corretivo NÃO é disparado (gate: só `sim` dispara — decisão documentada).
    expect(bridge.sendWithChain).not.toHaveBeenCalled()
    // Texto persistido INALTERADO (sem sufixo de confirmação de tarefa).
    expect(insercoes[0]?.text).toBe(RESPOSTA_SEM_CONTRATO)
    // Métrica própria, distinguindo de classifier_indisponivel (falha transiente).
    expect(eventosConformidade(publicarHelpDesk)).toHaveLength(1)
    expect(casoDoEvento(publicarHelpDesk)).toBe("classifier_desligado")
  })

  // ── OBSERVABILIDADE: onResultado → logger.debug (pós-deploy c906da0f) ────
  // Critério: no caminho DEFAULT de produção (sem classificador injetado),
  // UMA linha curta de debug por chamada com veredito + latência, formato
  // estável para grep: `classificador_intencao veredito=<v> latenciaMs=<n>`.
  it("(i) caminho DEFAULT com URL válida: logger.debug recebe UMA linha `classificador_intencao veredito=sim latenciaMs=<n>` por chamada", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      text: async () => JSON.stringify({ choices: [{ message: { content: "SIM" } }] }),
    }))
    vi.stubGlobal("fetch", fetchMock)

    const { service, publicarHelpDesk, persistir } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      envClassificadorStub: {
        helpdeskClassifierUrl: "http://classificador.teste/v1",
        helpdeskClassifierModel: "modelo-classificador-teste",
        helpdeskClassifierTimeoutMs: 500,
      },
    })
    const debugSpy = vi.spyOn(
      (service as unknown as { logger: { debug: (msg: string) => void } }).logger,
      "debug",
    )

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(casoDoEvento(publicarHelpDesk)).toBe("classifier_sim")
    // UMA linha, formato canônico (latência inteira ≥ 0).
    expect(debugSpy).toHaveBeenCalledTimes(1)
    expect(debugSpy.mock.calls[0]?.[0]).toMatch(
      /^classificador_intencao veredito=sim latenciaMs=\d+$/,
    )
  })

  it("(i) exceção no observador NÃO quebra a classificação (anti-throw herdado): draft criada + evento classifier_sim mesmo com logger.debug lançando", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      text: async () => JSON.stringify({ choices: [{ message: { content: "SIM" } }] }),
    }))
    vi.stubGlobal("fetch", fetchMock)

    const { service, gerenteAgentes, publicarHelpDesk, persistir } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      envClassificadorStub: {
        helpdeskClassifierUrl: "http://classificador.teste/v1",
        helpdeskClassifierModel: "modelo-classificador-teste",
        helpdeskClassifierTimeoutMs: 500,
      },
    })
    vi.spyOn(
      (service as unknown as { logger: { debug: (msg: string) => void } }).logger,
      "debug",
    ).mockImplementation(() => {
      throw new Error("observador quebrado")
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    // O veredito `sim` chegou ao gate normalmente apesar do observer explodir.
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    expect(casoDoEvento(publicarHelpDesk)).toBe("classifier_sim")
  })

  it("(i) veredito `desligado` (URL vazia, zero HTTP) também produz a linha de debug — observabilidade do estado atual do deploy", async () => {
    const fetchMock = vi.fn() as unknown as typeof fetch
    vi.stubGlobal("fetch", fetchMock)

    const { service, publicarHelpDesk, persistir } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      envClassificadorStub: {
        helpdeskClassifierUrl: "",
        helpdeskClassifierModel: "qwen3.5-4b",
        helpdeskClassifierTimeoutMs: 500,
      },
    })
    const debugSpy = vi.spyOn(
      (service as unknown as { logger: { debug: (msg: string) => void } }).logger,
      "debug",
    )

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(casoDoEvento(publicarHelpDesk)).toBe("classifier_desligado")
    expect(debugSpy).toHaveBeenCalledTimes(1)
    expect(debugSpy.mock.calls[0]?.[0]).toMatch(
      /^classificador_intencao veredito=desligado latenciaMs=\d+$/,
    )
  })
})
