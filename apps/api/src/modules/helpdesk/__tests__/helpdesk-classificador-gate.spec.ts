// @vitest-environment node
// Subtarefa 2 (tarefa helpdesk-classifier-intencao-llm-1): INTEGRAÇÃO do
// classificador de intenção por LLM pequeno no HelpDeskService — o gate
// «regex OU classifier» que fecha a rede sem furos do trip-wire regex
// (incidente 2026-12-10, sessão helpdesk id 9: «bug na tela agente do
// pedido. ao clicar em editar o formulario de edicao aparece vazio.» —
// regex FALSE, solicitação perdida).
//
// Critérios provados aqui (mock do classificador injetado via construtor —
// SEM LLM real em CI):
//   1. regex==true: comportamento IDÊNTICO ao atual (retry + fallback +
//      métrica contrato_ausente_intencao_alteracao; classificador NUNCA
//      invocado — mock not-called).
//   2. regex==false + veredito 'sim': cria tarefa draft pelo caminho
//      canônico (fallback sem perda, sufixo "(registrada automaticamente)")
//      E dispara retry corretivo nas guardas de antes; métrica caso=classifier_sim.
//   3. regex==false + veredito 'nao': NENHUMA tarefa criada; métrica caso=classifier_nao.
//   4. regex==false + veredito 'indisponivel': cria tarefa draft (conservador)
//      + métrica caso=classifier_indisponivel; retry corretivo NÃO disparado.
//   5. Classificador chamado no MÁXIMO 1 vez por resposta persistida
//      (sem dupla chamada entre retry/fallback/métrica).
//   6. contrato_valido e contrato_tenant_rejeitado mantêm prioridade e NÃO
//      chamam o classificador.
//   7. Resposta reprocessada nunca consulta nem cria.
//   8. O caso LITERAL do incidente (sem contrato na resposta) cria a tarefa
//      draft mesmo sem contrato — prova de que a rede não tem mais furos.
import { afterEach, describe, expect, it, vi } from "vitest"
import { HelpDeskService } from "../helpdesk.service"
import { PROMPT_RETRY_CONTRATO_TAREFA, SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE } from "../helpdesk-tarefa-contrato"
import { correlacionarRespostaNoHistorico } from "../helpdesk.bridge"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import type { RealtimeService } from "../../realtime/realtime.service"

interface MensagemConsole {
  id: string
  role: "user" | "assistant"
  text: string
}

/** Caso LITERAL do incidente 2026-12-10 (regex devolve FALSE — provado no
 * incidente com o código real de helpdesk-intencao-alteracao.ts). */
const PERGUNTA_INCIDENTE =
  "bug na tela agente do pedido. ao clicar em editar o formulario de edicao aparece vazio."
const PERGUNTA_ALTERACAO_REGEX = "Adicione a exportação em PDF ao relatório semanal."
const PERGUNTA_CONSULTA = "como faço para visualizar os pedidos do mês?"
const RESPOSTA_SEM_CONTRATO = "Entendi. Vou verificar isso com o time técnico."
const BLOCO_CONTRATO_VALIDO =
  'criar_tarefa {"titulo":"Exportar relatório em PDF","descricao":"O relatório de investimentos deve ser exportado em PDF"}'
const BLOCO_CONTRATO_QUEBRADO = 'criar_tarefa {"titulo":"Exportar relatório", "descricao": sem aspas e sem fechar'

interface Opcoes {
  /** Última pergunta do usuário no core (âncora do detector e do classificador). */
  pergunta?: string
  /** Resposta bruta do agente no console (sem contrato por padrão). */
  resposta?: string
  /** Resultado do classificador de intenção (mock injetado no construtor).
   * Desde a tarefa helpdesk-classificador-desligado-1 o contrato inclui o
   * valor interno `desligado` (URL não configurada ⇒ SEM HTTP; gate pré-1258:
   * sem draft nem retry — só o regex cria). */
  veredito: "sim" | "nao" | "indisponivel" | "desligado"
  /** Resultado da (única) chamada de retry corretivo via bridge. */
  sendResult?: { ok: boolean; runId?: string; responseText?: string; processing?: boolean; retryable?: boolean }
  /** Guarda de idempotência: já existe mensagem agente equivalente. */
  jaPersistida?: boolean
}

function nomeTabela(table: unknown): string {
  return (table as Record<symbol, string>)[Symbol.for("drizzle:Name")] ?? String(table)
}

function makeService(options: Opcoes) {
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
  // Factory do catálogo (projeto_640) — necessário para `criarTarefaDraft`
  // resolver o projeto gerenciado (mesmo padrão das specs irmãs).
  const catalogoDb = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => [{ id: 7, slug: "projeto-teste", agenteId: "agente" }]),
        })),
      })),
    })),
    execute: vi.fn(async () => [[{ modelo: "modelo-teste" }]]),
  }
  const factory = { obter: vi.fn(async () => catalogoDb) } as unknown as ProjectDbFactory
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
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    }),
  } as Record<string, unknown> & { select: unknown; insert: unknown; update: unknown }
  ;(coreDb as Record<string, number>)._fromSeq = 0

  const bridge = {
    isConfigured: vi.fn(() => true),
    obterRespostaPorCursor: vi.fn(async (_key: string, cursor: string | null, perguntaAncora?: string | null) =>
      correlacionarRespostaNoHistorico(historico, cursor, perguntaAncora ?? null),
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
    criarTarefa: vi.fn(async () => ({ id: 99, externalId: "task-clf-99", status: "draft" })),
    resolverPromptAtendimentoHelpDesk: vi.fn(async () => "PROMPT ATIVO"),
  }

  // Mock do vereditor de intenção — SEM LLM real em CI (contrato: nunca lança).
  const classificador = vi.fn(async () => options.veredito)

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
    classificador,
  )

  const persistir = () =>
    service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

  return { service, bridge, gerenteAgentes, classificador, insercoes, publicarHelpDesk, persistir }
}

function eventosConformidade(publicarHelpDesk: Array<Record<string, unknown>>) {
  return publicarHelpDesk.filter((e) => e.type === "helpdesk.conformidade_contrato")
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("HelpDeskService — gate regex OU classificador (subtarefa 2, tarefa 1258)", () => {
  it("caso LITERAL do incidente: regex FALSE + veredito SIM → cria tarefa draft mesmo sem contrato na resposta", async () => {
    const { gerenteAgentes, insercoes, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      veredito: "sim",
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    // Tarefa draft criada pelo caminho canônico do fallback sem perda.
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const args = (gerenteAgentes.criarTarefa as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, Record<string, unknown>]
    expect(args[1].ator).toBe("helpdesk:2")
    expect(args[1].status).toBe("draft")
    // Confirmação sufixada com o marcador do fallback automático.
    expect(insercoes[0]?.text).toContain(SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)
    // Métrica: caso classifier_sim (o regex não capturou; foi o LLM que capturou).
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("classifier_sim")
    // Classificador consultado exatamente 1 vez (sem dupla chamada).
    expect(classificador).toHaveBeenCalledTimes(1)
    expect(classificador).toHaveBeenCalledWith(PERGUNTA_INCIDENTE)
  })

  it("regex==true: retry + fallback + métrica contrato_ausente_intencao_alteracao; classificador NUNCA invocado", async () => {
    const { gerenteAgentes, bridge, insercoes, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_ALTERACAO_REGEX,
      veredito: "nao", // nunca deve ser consultado — mock não chamado
      sendResult: { ok: false, retryable: false },
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    // Comportamento idêntico ao atual: retry tentado 1 vez (guardas de antes).
    expect(bridge.sendWithChain).toHaveBeenCalledTimes(1)
    const envio = (bridge.sendWithChain as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { text?: string }
    expect(envio.text).toBe(`[USUÁRIO LOGADO: Cliente]\n\n${PROMPT_RETRY_CONTRATO_TAREFA}`)
    // Fallback sem perda cria a draft pelo caminho canônico (regex positivo).
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    expect(insercoes[0]?.text).toContain(SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)
    // Métrica preservada: caso antigo (regex mantém prioridade).
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("contrato_ausente_intencao_alteracao")
    // O classificador NÃO é consultado quando o regex já capturou.
    expect(classificador).not.toHaveBeenCalled()
  })

  it("regex==false + veredito NAO: nenhuma tarefa criada; métrica caso=classifier_nao; retry NÃO disparado", async () => {
    const { gerenteAgentes, bridge, insercoes, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_CONSULTA,
      resposta: "Você pode visualizar os pedidos do mês em Vendas > Pedidos, filtrando por data.",
      veredito: "nao",
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    expect(gerenteAgentes.criarTarefa).not.toHaveBeenCalled()
    expect(bridge.sendWithChain).not.toHaveBeenCalled()
    // Texto persistido INALTERADO (sem sufixo de confirmação).
    expect(insercoes[0]?.text).toBe("Você pode visualizar os pedidos do mês em Vendas > Pedidos, filtrando por data.")
    // Métrica: caso classifier_nao (pergunta genuína julgada pelo LLM).
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("classifier_nao")
    expect(classificador).toHaveBeenCalledTimes(1)
  })

  it("regex==false + veredito INDISPONIVEL: cria tarefa draft (conservador) + métrica classifier_indisponivel; retry NÃO disparado", async () => {
    const { gerenteAgentes, bridge, insercoes, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      veredito: "indisponivel",
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    // Caminho conservador: draft criada como suspeito (falso-positivo é apagável).
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const args = (gerenteAgentes.criarTarefa as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, Record<string, unknown>]
    expect(args[1].ator).toBe("helpdesk:2")
    expect(insercoes[0]?.text).toContain(SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)
    // Retry corretivo NÃO é disparado com classificador fora do ar (decisão documentada).
    expect(bridge.sendWithChain).not.toHaveBeenCalled()
    // Métrica: caso classifier_indisponivel.
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("classifier_indisponivel")
    expect(classificador).toHaveBeenCalledTimes(1)
  })

  it("regex==false + veredito SIM: dispara retry corretivo (guardas de antes) E fallback cria draft quando retry não recupera", async () => {
    const { gerenteAgentes, bridge, insercoes, persistir, classificador } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      veredito: "sim",
      sendResult: { ok: false, retryable: false },
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    // Retry disparado 1 única vez (mesmas guardas do comportamento antigo).
    expect(bridge.sendWithChain).toHaveBeenCalledTimes(1)
    const envio = (bridge.sendWithChain as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { text?: string }
    expect(envio.text).toBe(`[USUÁRIO LOGADO: Cliente]\n\n${PROMPT_RETRY_CONTRATO_TAREFA}`)
    // Sem contrato recuperado → fallback sem perda cria a draft.
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    expect(insercoes[0]?.text).toContain(SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)
    expect(classificador).toHaveBeenCalledTimes(1)
  })

  it("contrato válido mantém prioridade: caso=contrato_valido e classificador NÃO consultado", async () => {
    const { gerenteAgentes, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      resposta: `Claro! Vou encaminhar.\n\n${BLOCO_CONTRATO_VALIDO}`,
      veredito: "nao",
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("contrato_valido")
    expect(classificador).not.toHaveBeenCalled()
  })

  it("token presente com JSON irrecuperável mantém prioridade: caso=contrato_tenant_rejeitado e classificador NÃO consultado", async () => {
    const { publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      resposta: `Vou encaminhar.\n\n${BLOCO_CONTRATO_QUEBRADO}`,
      veredito: "nao",
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("contrato_tenant_rejeitado")
    expect(classificador).not.toHaveBeenCalled()
  })

  it("resposta reprocessada nunca consulta o classificador nem cria tarefa", async () => {
    const { gerenteAgentes, insercoes, publicarHelpDesk, classificador } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      veredito: "sim",
    })
    // Simula reprocessamento: já existe mensagem agente equivalente (guarda de
    // idempotência por prefixo) → fluxo retorna cedo, sem tocar o veredito.
    const { persistir: persistirJaPersistida } = makeService({ pergunta: PERGUNTA_INCIDENTE, veredito: "sim", jaPersistida: true })

    const resultado = await persistirJaPersistida()

    expect(resultado.ok).toBe(true)
    expect(gerenteAgentes.criarTarefa).not.toHaveBeenCalled()
    expect(insercoes).toHaveLength(0)
    expect(eventosConformidade(publicarHelpDesk)).toHaveLength(0)
    expect(classificador).not.toHaveBeenCalled()
  })

  it("reingestão idempotente: resposta já persistida não reavalia contrato nem reconsulta classificador", async () => {
    const { insercoes, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_INCIDENTE,
      veredito: "sim",
      jaPersistida: true,
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    expect(insercoes).toHaveLength(0)
    expect(eventosConformidade(publicarHelpDesk)).toHaveLength(0)
    // A guarda de idempotência roda ANTES do veredito — sem dupla chamada.
    expect(classificador).not.toHaveBeenCalled()
  })

  it("variantes do incidente (regex FALSE): «nao abre», «parou de salvar», «ficou vazio», «deu problema ao clicar» criam tarefa com veredito SIM", async () => {
    // ATENÇÃO: «deu erro ao clicar» DISPARA o regex (`deu erro` está na lista
    // canônica de REGEX_ACAO) — nesse caso o classificador nem é consultado e o
    // caso é `contrato_ausente_intencao_alteracao` (parity, já coberto acima).
    // As variantes abaixo foram verificadas com o código real do detector
    // (`ehSolicitacaoAlteracao` via tsx): todas retornam FALSE.
    const variantes = [
      "o sistema nao abre mais",
      "parou de salvar os pedidos",
      "o formulário ficou vazio",
      "deu problema ao clicar em confirmar",
    ]
    for (const pergunta of variantes) {
      const { gerenteAgentes, publicarHelpDesk, persistir, classificador } = makeService({ pergunta, veredito: "sim" })
      const resultado = await persistir()
      expect(resultado.ok).toBe(true)
      expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
      expect(eventosConformidade(publicarHelpDesk)).toHaveLength(1)
      expect((eventosConformidade(publicarHelpDesk)[0]?.payload as Record<string, unknown>).caso).toBe("classifier_sim")
      expect(classificador).toHaveBeenCalledWith(pergunta)
      expect(classificador).toHaveBeenCalledTimes(1)
    }
  })

  // ── DESLIGADO × INDISPONIVEL (tarefa helpdesk-classificador-desligado-1) ────
  it("regex==false + veredito DESLIGADO (URL não configurada): SEM draft, SEM retry; evento caso=classifier_desligado — fim da task farm do incidente 2026-12-18", async () => {
    const { gerenteAgentes, insercoes, bridge, publicarHelpDesk, persistir, classificador } = makeService({
      pergunta: PERGUNTA_CONSULTA,
      resposta: "Basta abrir a tela Pedidos e usar a busca.",
      veredito: "desligado",
    })

    const resultado = await persistir()

    expect(resultado.ok).toBe(true)
    // Comportamento pré-1258 restaurado para configuração não intencional:
    // sem HELPDESK_CLASSIFIER_URL o regex `ehSolicitacaoAlteracao` decide sozinho.
    expect(gerenteAgentes.criarTarefa).not.toHaveBeenCalled()
    // Retry corretivo NÃO é disparado com o classificador desligado.
    expect(bridge.sendWithChain).not.toHaveBeenCalled()
    expect(resultado.tarefa).toBeNull()
    // Texto persistido INALTERADO (sem sufixo de confirmação de tarefa).
    expect(insercoes[0]?.text).toBe("Basta abrir a tela Pedidos e usar a busca.")
    // Métrica própria distinguindo de classifier_indisponivel (falha transiente).
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("classifier_desligado")
    expect(classificador).toHaveBeenCalledTimes(1)
  })
})
