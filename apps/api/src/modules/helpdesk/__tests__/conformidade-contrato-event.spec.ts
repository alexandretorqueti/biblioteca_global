// @vitest-environment node
// Subtarefa 2 (task helpdesk-contrato-garantias): eventos de conformidade do
// contrato `criar_tarefa` na persistência da resposta. Casos medidos:
// `contrato_valido` (bloco recuperado pelo parser), `contrato_tenant_rejeitado`
// (token presente, JSON irrecuperável) e `contrato_ausente_intencao_alteracao`
// (sem token e última pergunta = solicitação de alteração pelo detector
// `ehSolicitacaoAlteracao`). União EXTENDIDA (subtarefa 3 — tarefa
// helpdesk-classifier-intencao-llm-1, R4): mais três casos do vereditor LLM
// pequeno — `classifier_sim` / `classifier_nao` / `classifier_indisponivel`
// e, desde a tarefa helpdesk-classificador-desligado-1, `classifier_desligado` —
// com os três casos antigos INTACTOS. Um ÚNICO evento por resposta persistida,
// na mesma base de `helpdesk.tarefa_draft_falhou` (publicarHelpDesk), com
// linha de log estruturado correspondente; falha no publish nunca altera o
// resultado da persistência.
import { afterEach, describe, expect, it, vi } from "vitest"
import { Logger } from "@nestjs/common"
import { CASOS_CONFORMIDADE_CONTRATO, helpDeskConformidadeContratoEventSchema } from "@biblioteca-global/shared"
import { HelpDeskService } from "../helpdesk.service"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import { RealtimeService } from "../../realtime/realtime.service"

const BLOCO_CONTRATO_VALIDO = 'criar_tarefa {"titulo":"Exportar relatório em PDF","descricao":"O relatório de investimentos deve ser exportado em PDF"}'
const BLOCO_CONTRATO_QUEBRADO = 'criar_tarefa {"titulo":"Exportar relatório", "descricao": sem aspas e sem fechar'
const PERGUNTA_ALTERACAO = "adicione um botão de exportação em CSV"
const PERGUNTA_CONSULTA = "como faço para consultar clientes?"
/** Caso LITERAL do incidente 2026-12-10 — regex FALSE (ver spec irmã
 * helpdesk-classificador-gate.spec.ts). */
const PERGUNTA_INCIDENTE =
  "bug na tela agente do pedido. ao clicar em editar o formulario de edicao aparece vazio."

interface Opcoes {
  /** Resposta bruta do agente no console. */
  resposta?: string
  /** Última pergunta do usuário persistida no core (âncora do detector). */
  pergunta?: string
  /** Guarda de idempotência: já existe mensagem agente equivalente. */
  jaPersistida?: boolean
  /** publicarHelpDesk lança quando chamado com o evento de conformidade. */
  falhaPublishConformidade?: boolean
  /** Veredito do classificador de intenção (subtarefa 2 — tarefa 1258;
   * ampliado pela tarefa helpdesk-classificador-desligado-1 com o valor
   * interno `desligado`). Default `nao` — specs desta file testam o evento
   * de conformidade do contrato, não o veredito de LLM. */
  vereditoClassificador?: "sim" | "nao" | "indisponivel" | "desligado"
}

function makeService(options: Opcoes = {}) {
  const insercoes: Array<{ sessaoId: number; role: string; text: string }> = []
  const publicarHelpDesk: Array<Record<string, unknown>> = []

  const catalogo = [{ id: 7, slug: "projeto-teste", agenteId: null }]
  const factory = { obter: vi.fn(async () => ({
    select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => catalogo) })) })) })),
  })) } as unknown as ProjectDbFactory

  const coreDb = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => {
            // 1ª query = sessão; 2ª = guarda de idempotência (mensagens).
            const idx = (coreDb._fromSeq as number) + 1
            ;(coreDb as Record<string, number>)._fromSeq = idx
            if (idx === 1) return [{ id: 1, usuarioId: 1, projetoId: 2, agenteId: "agente", status: "active", ultimoConsoleMessageId: null, createdAt: new Date(), updatedAt: new Date() }]
            if (idx === 2 && options.jaPersistida) return [{ id: 55, text: "resposta já persistida antes" }]
            return []
          }),
          // Âncora da pergunta (última `user` no core) — entra no detector.
          orderBy: vi.fn(() => ({
            limit: vi.fn(async () => (options.pergunta ? [{ text: options.pergunta }] : [])),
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

  const realtime = {
    publicarHelpDesk: vi.fn((input: Record<string, unknown>) => {
      if (options.falhaPublishConformidade && input.type === "helpdesk.conformidade_contrato") {
        throw new Error("falha simulada no publish realtime")
      }
      publicarHelpDesk.push(input)
    }),
    setHelpDeskSnapshotProvider: vi.fn(),
  } as unknown as RealtimeService

  const gerenteAgentes = {
    criarTarefa: vi.fn(async () => ({ id: 99, externalId: "task-conf-99", status: "draft" })),
    resolverPromptAtendimentoHelpDesk: vi.fn(async () => "PROMPT ATIVO"),
  }

  const bridge = {
    isConfigured: vi.fn(() => true),
    obterRespostaPorCursor: vi.fn(async () => options.resposta ?? `Claro! Vou encaminhar.\n\n${BLOCO_CONTRATO_VALIDO}`),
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
    undefined as never,
    async () => options.vereditoClassificador ?? "nao",
  )

  return { service, insercoes, publicarHelpDesk, gerenteAgentes }
}

function eventosConformidade(publicarHelpDesk: Array<Record<string, unknown>>) {
  return publicarHelpDesk.filter((e) => e.type === "helpdesk.conformidade_contrato")
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("HelpDeskService — evento helpdesk.conformidade_contrato (subtarefa 2)", () => {
  it("contrato válido → UM evento caso=contrato_valido, sem evento de falha", async () => {
    const { service, publicarHelpDesk, gerenteAgentes } = makeService({ pergunta: PERGUNTA_ALTERACAO })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    const payload = eventos[0]?.payload as Record<string, unknown>
    expect(payload.caso).toBe("contrato_valido")
    expect(payload.sessaoId).toBe(1)
    expect(payload.projetoId).toBe(2)
    expect(payload.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    // A métrica do contrato não confunde com a medição da criação de tarefa:
    // `tarefa_draft_falhou` segue intocado no caminho de sucesso.
    expect(publicarHelpDesk.filter((e) => e.type === "helpdesk.tarefa_draft_falhou")).toHaveLength(0)
  })

  it("token presente com JSON irrecuperável → UM evento caso=contrato_tenant_rejeitado", async () => {
    const { service, publicarHelpDesk, insercoes, gerenteAgentes } = makeService({
      resposta: `Claro!\n\n${BLOCO_CONTRATO_QUEBRADO}`,
      pergunta: PERGUNTA_ALTERACAO,
    })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    // Subtarefa 4 (fallback sem perda): sem contrato recuperável em
    // solicitação de alteração, a draft é criada pelo fallback pelo caminho
    // canônico — o evento de conformidade continua medindo o contrato
    // EMITIDO pelo agente (independente da recuperação pelo sistema).
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("contrato_tenant_rejeitado")
    // Persistência segue (resposta não se perde).
    expect(insercoes).toHaveLength(1)
  })

  it("sem token + última pergunta é solicitação de alteração → UM evento caso=contrato_ausente_intencao_alteracao", async () => {
    const { service, publicarHelpDesk, gerenteAgentes } = makeService({
      resposta: "Posso ajudar com mais alguma coisa?",
      pergunta: PERGUNTA_ALTERACAO,
    })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    // Subtarefa 4 (fallback sem perda): retry esgotado + detector positivo →
    // a draft é criada pelo fallback; a métrica do contrato do agente não muda.
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("contrato_ausente_intencao_alteracao")
  })

  it("sem token + consulta pura (contrapositivo do detector) + veredito NAO → UM evento caso=classifier_nao", async () => {
    const { service, publicarHelpDesk } = makeService({
      resposta: "Basta abrir a tela Clientes e usar a busca.",
      pergunta: PERGUNTA_CONSULTA,
      vereditoClassificador: "nao",
    })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    // R4 (tarefa 1258): o veredito NAO do classificador gera evento próprio
    // `classifier_nao` — a métrica passa a medir TODOS os desfechos do
    // vereditor, não só os que disparam ação.
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("classifier_nao")
  })

  it("sem token + pergunta do incidente (regex FALSE) + veredito SIM → UM evento caso=classifier_sim", async () => {
    const { service, publicarHelpDesk, gerenteAgentes } = makeService({
      resposta: "Entendi. Vou verificar isso com o time técnico.",
      pergunta: PERGUNTA_INCIDENTE,
      vereditoClassificador: "sim",
    })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    // R4 (tarefa 1258): foi o vereditor LLM que capturou o caso que o regex
    // trip-wire deixou escapar (incidente 2026-12-10) — a métrica mede o
    // veredito SIM; a draft é criada pelo fallback sem perda.
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("classifier_sim")
  })

  it("sem token + pergunta do incidente + veredito INDISPONIVEL → UM evento caso=classifier_indisponivel", async () => {
    const { service, publicarHelpDesk, gerenteAgentes } = makeService({
      resposta: "Entendi. Vou verificar isso com o time técnico.",
      pergunta: PERGUNTA_INCIDENTE,
      vereditoClassificador: "indisponivel",
    })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    // R3/R4 (tarefa 1258): classifier fora do ar/configurado ⇒ caminho
    // conservador (draft criada como suspeito) + caso próprio na métrica.
    expect(gerenteAgentes.criarTarefa).toHaveBeenCalledTimes(1)
    const eventos = eventosConformidade(publicarHelpDesk)
    expect(eventos).toHaveLength(1)
    expect((eventos[0]?.payload as Record<string, unknown>).caso).toBe("classifier_indisponivel")
  })

  it("união extendida aceita pelo schema shared: 3 casos antigos INTACTOS + 4 classifier_*", () => {
    // Ordem e conteúdo exatos do contrato compartilhado — os três casos
    // antigos de helpdesk-contrato-garantias permanecem intatos, os três
    // casos do vereditor LLM (tarefa 1258) seguem presentes e o caso
    // ADITIVO `classifier_desligado` (tarefa helpdesk-classificador-
    // desligado-1) foi aceito pelo schema.
    expect(CASOS_CONFORMIDADE_CONTRATO).toEqual([
      "contrato_valido",
      "contrato_tenant_rejeitado",
      "contrato_ausente_intencao_alteracao",
      "classifier_sim",
      "classifier_nao",
      "classifier_indisponivel",
      "classifier_desligado",
    ])
    // Cada caso (antigo ou novo) valida no schema Zod do evento de
    // conformidade — prova de que todos são aceitos pelo contrato.
    for (const caso of CASOS_CONFORMIDADE_CONTRATO) {
      const parsed = helpDeskConformidadeContratoEventSchema.safeParse({
        type: "helpdesk.conformidade_contrato",
        payload: { sessaoId: 1, projetoId: 2, caso, timestamp: new Date().toISOString() },
      })
      expect(parsed.success, `caso=${caso}`).toBe(true)
    }
    // Caso fora da união continua rejeitado (a extensão não afrouxou o schema).
    const invalido = helpDeskConformidadeContratoEventSchema.safeParse({
      type: "helpdesk.conformidade_contrato",
      payload: { sessaoId: 1, projetoId: 2, caso: "classifier_talvez", timestamp: new Date().toISOString() },
    })
    expect(invalido.success).toBe(false)
  })

  it("resposta já persistida (guarda de idempotência) → nenhum evento duplicado", async () => {
    const { service, publicarHelpDesk, insercoes } = makeService({
      resposta: "Posso ajudar com mais alguma coisa?",
      pergunta: PERGUNTA_ALTERACAO,
      jaPersistida: true,
    })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    expect(insercoes).toHaveLength(0)
    expect(eventosConformidade(publicarHelpDesk)).toHaveLength(0)
  })

  it("falha no publish do evento de conformidade NÃO altera o resultado da persistência", async () => {
    const { service, insercoes } = makeService({
      resposta: "Posso ajudar com mais alguma coisa?",
      pergunta: PERGUNTA_ALTERACAO,
      falhaPublishConformidade: true,
    })

    const resultado = await service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })

    expect(resultado.ok).toBe(true)
    expect(insercoes).toHaveLength(1)
  })

  it("caso saudável loga em nível log; casos anômalos logam em nível warn (log estruturado)", async () => {
    const spyLog = vi.spyOn(Logger.prototype, "log").mockImplementation(() => {})
    const spyWarn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {})

    const valido = makeService({ pergunta: PERGUNTA_ALTERACAO })
    await valido.service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })
    expect(spyLog.mock.calls.map((c) => String(c[0])).some((l) => l.includes("helpdesk.conformidade_contrato caso=contrato_valido"))).toBe(true)
    expect(spyWarn.mock.calls.map((c) => String(c[0])).some((l) => l.includes("helpdesk.conformidade_contrato caso=contrato_valido"))).toBe(false)

    spyLog.mockClear()
    spyWarn.mockClear()
    const ausente = makeService({ resposta: "Posso ajudar com mais alguma coisa?", pergunta: PERGUNTA_ALTERACAO })
    await ausente.service.persistirRespostaAgente({ sessaoId: 1, sessionKey: "agent:agente:2_1", cursor: null, usuarioId: 1 })
    expect(spyWarn.mock.calls.map((c) => String(c[0])).some((l) => l.includes("helpdesk.conformidade_contrato caso=contrato_ausente_intencao_alteracao"))).toBe(true)
  })

  it("evento é consultável via replay do canal helpdesk (RealtimeService real)", () => {
    // Mesma base de `tarefa_draft_falhou` (subtarefa 3/1177): o evento entra
    // no buffer de replay do canal — consultável sem novo endpoint HTTP.
    const realtime = new RealtimeService()
    const cliente = { send: vi.fn(), readyState: 1 } as unknown as import("ws").WebSocket
    const snapshot = { sessaoId: 1, usuarioId: 1, projetoId: 2, mensagens: [] }
    realtime.inscreverHelpDesk(2, 1, 1, cliente, snapshot as never, 0)

    realtime.publicarHelpDesk({
      projectId: 2,
      userId: 1,
      sessionId: 1,
      type: "helpdesk.conformidade_contrato",
      payload: { sessaoId: 1, projetoId: 2, caso: "contrato_tenant_rejeitado", timestamp: new Date().toISOString() },
    })

    const cliente2 = { send: vi.fn(), readyState: 1 } as unknown as import("ws").WebSocket
    realtime.inscreverHelpDesk(2, 1, 1, cliente2, snapshot as never, 0)
    const envios = (cliente2.send as ReturnType<typeof vi.fn>).mock.calls.map((c) => JSON.parse(String(c[0])))
    const replay = envios.find((m) => m.type === "event" && m.event?.type === "helpdesk.conformidade_contrato")
    expect(replay).toBeDefined()
    expect(replay?.event.payload.caso).toBe("contrato_tenant_rejeitado")
    expect(replay?.event.payload.sessaoId).toBe(1)
  })
})
