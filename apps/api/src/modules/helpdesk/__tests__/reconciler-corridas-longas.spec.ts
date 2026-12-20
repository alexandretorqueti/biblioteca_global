// @vitest-environment node
// Subtarefa 2 (R4) — Reconciler tolerante a corridas longas do console.
// Incidente 2026-12-10: corrida de ~15min estourou o teto-base de 5min por
// contagem (60 tentativas × 5s) e a resposta só entrou via re-ingestão do
// /status. O reconciler agora estende o polling (intervalo maior) enquanto o
// console reportar execução em andamento (bridge.sessaoEmProcessamento), até
// a resposta ser persistida, o console reportar não-running, ou o teto
// ABSOLUTO de wall-clock (default 30min) — sem quebrar cursor/reingestao/dedup.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { HelpDeskService, REIDRATACAO_JANELA_MS } from "../helpdesk.service"
import { correlacionarRespostaNoHistorico, HELPDESK_AGENT_INSTRUCTIONS } from "../helpdesk.bridge"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import type { RealtimeService } from "../../realtime/realtime.service"
import { helpdeskMensagens, helpdeskSessoes } from "../../../../../../database/schema"

const SESSION_KEY = "agent:agente:2_1"

// Hermeticidade do gate: HELPDESK_OPENCLAW_AGENT_ID pode vir herdada do
// ambiente de deploy (.env/compose) no processo do runner; os fluxos testados
// aqui assumem a env ausente (agente da sessão preservado). Snapshot + delete
// antes dos testes e restore depois (vi.unstubAllEnvs não cobre env herdada).
const ENV_HELPDESK = "HELPDESK_OPENCLAW_AGENT_ID"
const ENV_HERDADA = process.env[ENV_HELPDESK]
beforeAll(() => {
  delete process.env[ENV_HELPDESK]
})
afterAll(() => {
  if (ENV_HERDADA === undefined) delete process.env[ENV_HELPDESK]
  else process.env[ENV_HELPDESK] = ENV_HERDADA
})

/** Drena microtasks para o loop async do reconciler progredir sob fake timers. */
async function drenar(): Promise<void> {
  for (let i = 0; i < 40; i += 1) await Promise.resolve()
}

/** Avança fake timers em passos de `passo` mantendo o loop do reconciler vivo. */
async function avançar(totalMs: number, passo: number): Promise<void> {
  for (let i = 0; i < Math.ceil(totalMs / passo); i += 1) {
    await vi.advanceTimersByTimeAsync(passo)
    await drenar()
  }
}

interface ReconcilerLongOptions {
  /** Estado MUTÁVEL do histórico do console (testes inserem respostas no meio da corrida). */
  historico?: Array<{ id: string; role: string; text: string }>
  reconcilerConfig?: { intervalMs: number; tetoMs: number; extendedIntervalMs?: number; tetoAbsolutoMs?: number }
  /** Estado dinâmico do console (rodando/não) — default: sempre rodando. */
  emProcessamento?: () => Promise<boolean>
  /** Cursor inicial devolvido pelo select de sessão. */
  cursor?: string | null
}

function makeReconcilerLong(options: ReconcilerLongOptions = {}) {
  const historico = options.historico ?? []
  const insercoes: Array<{ sessaoId: number; role: string; text: string }> = []
  const publicarHelpDesk: Array<Record<string, unknown>> = []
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

  // Mock de SESSÃO reusável: o teste (d) chama enviarMensagem duas vezes e o
  // select de sessão precisa responder às DUAS chamadas (um mock que só
  // responde uma vez esgotaria na 2ª e derrubaria a mensagem em session_not_found).
  // Demais selects do coreDb devolvem vazio.
  const sessaoChamada = () => ({
    id: 1,
    usuarioId: 1,
    projetoId: 2,
    agenteId: "agente",
    status: "active",
    ultimoConsoleMessageId: options.cursor ?? null,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  const mockVazio = (resultado: unknown[] = []) => ({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(resultado),
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(resultado),
        }),
      }),
    }),
  })
  // O persistirRespostaAgente chama .select({id,text}).from().where().limit()
  // sem orderBy — o mockVazio já suporta isso (limit direto no where).
  const coreDb = {
    // select() sem colunas → sessão (reusável). select({cols}) → mensagens.
    select: vi.fn((cols?: unknown) => {
      if (cols === undefined) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([sessaoChamada()]),
            }),
          }),
        }
      }
      // select({ text }) ou select({ id, text }) de helpdesk_mensagens:
      // - { text } só → última pergunta do usuário no core (âncora da
      //   correlação posicional em persistirRespostaAgente);
      // - { id, text } → consulta da última mensagem `user`
      //   (consultarProcessamento). A guarda de idempotência (jaPersistida)
      //   também usa { id, text } mas com ORDER BY DESC — controlada pela
      //   opção `jaPersistidaNoCore` (default vazio = nunca bloqueia).
      if (typeof cols === "object" && cols !== null && "text" in (cols as Record<string, unknown>)) {
        const temId = "id" in (cols as Record<string, unknown>)
        if (!temId) {
          const ultimaUser = [...insercoes].reverse().find((i) => i.role === "user")
          return {
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue(ultimaUser ? [{ text: ultimaUser.text }] : []),
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockResolvedValue(ultimaUser ? [{ text: ultimaUser.text }] : []),
                }),
              }),
            }),
          } as never
        }
        // { id, text }: guarda de idempotência (jaPersistida) — sempre vazio
        // para não bloquear a persistência (o mock não implementa LIKE).
        return mockVazio() as never
      }
      return mockVazio() as never
    }),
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
  }
  const bridge = {
    isConfigured: vi.fn(() => true),
    resolveSession: vi.fn(async () => ({ sessionKey: SESSION_KEY, existing: true, novaConfirmada: false })),
    resolverPromptAtendimento: vi.fn(async () => HELPDESK_AGENT_INSTRUCTIONS),
    estadoHistoricoConsole: vi.fn(async () => "com_mensagens" as const),
    prefixarInstrucoes: (instrucoes: string | undefined, texto: string, primeira: boolean, nomeUsuarioLogado?: string | null) => {
      const l = (instrucoes ?? "").trim()
      const ident = `[USUÁRIO LOGADO: ${nomeUsuarioLogado ?? "Cliente"}]`
      if (!primeira || !l) return `${ident}\n\n${texto}`
      return `[INSTRUÇÕES DE ATENDIMENTO]\n${l}\n\n${ident}\n\n${texto}`
    },
    sendWithChain: vi.fn(async () => ({ ok: true, processing: true, runId: "run-1" })),
    // Correlação posicional REAL (mesma função do bridge em produção):
    // a resposta é a assistant que sucede a última pergunta do usuário.
    obterRespostaPorCursor: vi.fn(async (_key: string, cursor: string | null, pergunta?: string | null) =>
      correlacionarRespostaNoHistorico(historico, cursor, pergunta),
    ),
    getHistory: vi.fn(async () => historico),
    sessaoEmProcessamento: vi.fn(options.emProcessamento ?? (async () => true)),
  }
  const realtime = {
    publicarHelpDesk: vi.fn((input: Record<string, unknown>) => publicarHelpDesk.push(input)),
    setHelpDeskSnapshotProvider: vi.fn(),
  } as unknown as RealtimeService
  const loggerWarn = vi.fn()
  const service = new HelpDeskService(
    factory,
    coreDb as never,
    bridge as never,
    undefined as never,
    realtime as never,
    undefined as never,
    undefined as never,
    options.reconcilerConfig,
    // Vereditor de intenção (subtarefa 2 — tarefa 1258): estas specs testam o
    // reconciler com `pergunta` neutra (detector negativo). Sem injeção, o
    // veredito `indisponivel` ativaria o caminho conservador (draft + sufixo
    // de falha) e mudaria o texto persistido — mesmo padrão das demais specs
    // adaptadas (reidratacao-reconciler-boot, fallback-sem-perda-tarefa-draft).
    undefined as never,
    async () => "nao",
  )
  ;(service as unknown as { logger: { warn: (...a: unknown[]) => void } }).logger.warn = loggerWarn
  return { service, bridge, insercoes, publicarHelpDesk, loggerWarn, historico, coreDb }
}

describe("HelpDeskService — reconciler tolerante a corridas longas (R4)", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("(a) corrida de ~15min com console rodando: estende no teto-base e persiste a resposta no modo estendido", async () => {
    vi.useFakeTimers()
    const { service, bridge, insercoes, publicarHelpDesk, loggerWarn, historico } = makeReconcilerLong({
      historico: [{ id: "10", role: "user", text: "pergunta" }],
      reconcilerConfig: { intervalMs: 1_000, tetoMs: 10_000, extendedIntervalMs: 5_000, tetoAbsolutoMs: 60_000 },
      emProcessamento: async () => true,
    })

    await service.enviarMensagem({ sessaoId: 1, text: "pergunta", usuarioId: 1, projetoId: 2 })
    // No teto-base (10s) o console ainda roda → extensão; resposta só surge
    // aos 15s (simulando a corrida de ~15min do incidente).
    await avançar(14_000, 500)
    historico.push({ id: "11", role: "assistant", text: "resposta da corrida longa" })
    await avançar(20_000, 500)

    const svcInterno = service as unknown as { reconcilersAtivos: Set<number> }
    expect(svcInterno.reconcilersAtivos.has(1)).toBe(false)
    const agentes = insercoes.filter((i) => i.role === "agent")
    expect(agentes.length).toBe(1)
    expect(agentes[0]?.text).toBe("resposta da corrida longa")
    expect(publicarHelpDesk.map((p) => (p as { type: string }).type)).toContain("helpdesk.message.created")
    // Warn de início da extensão logado com contexto (sessão, tentativas, tempo decorrido).
    const warnEstensao = loggerWarn.mock.calls.find((c) => String(c[0]).includes("estendendo para corridas longas"))
    expect(warnEstensao).toBeTruthy()
    expect(String(warnEstensao?.[0])).toContain("sessao=1")
    expect(String(warnEstensao?.[0])).toContain("tempo decorrido")
    // Decisão de extensão consultou o estado real do console.
    expect((bridge as unknown as { sessaoEmProcessamento: ReturnType<typeof vi.fn> }).sessaoEmProcessamento)
      .toHaveBeenCalledWith(SESSION_KEY)
  }, 15_000)

  it("(b) console NÃO-rodando no teto-base: para no teto-base como antes (sem extensão)", async () => {
    vi.useFakeTimers()
    const { service, bridge, insercoes, loggerWarn } = makeReconcilerLong({
      historico: [{ id: "10", role: "user", text: "pergunta" }],
      reconcilerConfig: { intervalMs: 1_000, tetoMs: 10_000, extendedIntervalMs: 5_000, tetoAbsolutoMs: 60_000 },
      emProcessamento: async () => false,
    })

    await service.enviarMensagem({ sessaoId: 1, text: "pergunta", usuarioId: 1, projetoId: 2 })
    // Avança EXATAMENTE o teto-base (10s = tetoMs/intervalMs tentativas).
    await avançar(10_000, 500)
    await drenar()

    const svcInterno = service as unknown as { reconcilersAtivos: Set<number> }
    expect(svcInterno.reconcilersAtivos.has(1)).toBe(false)
    // Sem warn de extensão; warn de teto-base sem resposta.
    expect(loggerWarn.mock.calls.find((c) => String(c[0]).includes("estendendo"))).toBeUndefined()
    expect(loggerWarn.mock.calls.find((c) => String(c[0]).includes("atingiu o teto sem resposta"))).toBeTruthy()
    // Nada persistido.
    expect(insercoes.filter((i) => i.role === "agent").length).toBe(0)
    // A consulta de estado aconteceu exatamente uma vez (no teto-base).
    const calls = (bridge as unknown as { sessaoEmProcessamento: ReturnType<typeof vi.fn> }).sessaoEmProcessamento.mock.calls
    expect(calls.length).toBe(1)
    // Mesmo avançando MUITO depois do encerramento, nenhum novo poll: o
    // reconciler não voltou a rodar (parou no teto-base, não no absoluto).
    const antes = calls.length
    await avançar(120_000, 15_000)
    expect((bridge as unknown as { sessaoEmProcessamento: ReturnType<typeof vi.fn> }).sessaoEmProcessamento.mock.calls.length).toBe(antes)
  }, 15_000)

  it("(c) execução perpétua: para no teto ABSOLUTO (>=30min default) com warn — não roda indefinidamente", async () => {
    vi.useFakeTimers()
    const { service, bridge, loggerWarn } = makeReconcilerLong({
      // Config mínima: teto-base 10s; intervalo estendido e teto absoluto ficam
      // nos DEFAULTS de produção (extendedIntervalMs 12,5s / tetoAbsolutoMs 30min).
      historico: [{ id: "10", role: "user", text: "pergunta" }],
      reconcilerConfig: { intervalMs: 1_000, tetoMs: 10_000 },
      emProcessamento: async () => true,
    })

    await service.enviarMensagem({ sessaoId: 1, text: "pergunta", usuarioId: 1, projetoId: 2 })
    // 31min de wall-clock — o teto-base (10s) é estendido até o teto absoluto (30min default).
    await avançar(31 * 60_000, 15_000)

    const svcInterno = service as unknown as { reconcilersAtivos: Set<number> }
    expect(svcInterno.reconcilersAtivos.has(1)).toBe(false)
    const warnAbsoluto = loggerWarn.mock.calls.find((c) => String(c[0]).includes("teto ABSOLUTO"))
    expect(warnAbsoluto).toBeTruthy()
    expect(String(warnAbsoluto?.[0])).toContain("sessao=1")
    // Loop terminou: mais um avanço não gera novas consultas (sem zumbi).
    const antes = (bridge as unknown as { sessaoEmProcessamento: ReturnType<typeof vi.fn> }).sessaoEmProcessamento.mock.calls.length
    await avançar(5 * 60_000, 30_000)
    expect((bridge as unknown as { sessaoEmProcessamento: ReturnType<typeof vi.fn> }).sessaoEmProcessamento.mock.calls.length).toBe(antes)
    expect(Date.now()).toBeGreaterThanOrEqual(30 * 60_000)
  }, 60_000)

  it("(d) nova mensagem do usuário durante reconciler longo: nenhum segundo reconciler + resposta do turno novo persistida", async () => {
    vi.useFakeTimers()
    const { service, bridge, insercoes, publicarHelpDesk, historico } = makeReconcilerLong({
      historico: [{ id: "10", role: "user", text: "pergunta 1" }],
      reconcilerConfig: { intervalMs: 1_000, tetoMs: 10_000, extendedIntervalMs: 5_000, tetoAbsolutoMs: 60_000 },
      emProcessamento: async () => true,
    })

    await service.enviarMensagem({ sessaoId: 1, text: "pergunta 1", usuarioId: 1, projetoId: 2 })
    await avançar(12_000, 500) // reconciler 1 estende (teto-base 10s + console rodando)
    const svcInterno = service as unknown as { reconcilersAtivos: Set<number> }
    expect(svcInterno.reconcilersAtivos.has(1)).toBe(true)

    // Resposta do turno 1 chega no console; em seguida o usuário faz nova pergunta
    // ENQUANTO o reconciler 1 segue ativo no modo estendido.
    historico.push({ id: "11", role: "assistant", text: "resposta do turno 1" })
    await service.enviarMensagem({ sessaoId: 1, text: "pergunta 2", usuarioId: 1, projetoId: 2 })
    // Guarda em memória: um único reconciler por sessão (sem duplicata).
    expect(svcInterno.reconcilersAtivos.has(1)).toBe(true)
    const chamadasSend = (bridge as unknown as { sendWithChain: ReturnType<typeof vi.fn> }).sendWithChain.mock.calls
    expect(chamadasSend.length).toBe(2)
    expect(String(chamadasSend[1]?.[0]?.text)).toContain("pergunta 2")

    // O reconciler ativo persiste a resposta do turno 1 (âncora posicional =
    // última pergunta persistida no core no momento do turno) e ENCERRA.
    // A resposta do turno 2 (que só existe após a 2ª mensagem) entra pelo
    // caminho EXISTENTE de re-ingestão (/status) — comportamento pré-R4,
    // intocado pelo escopo desta subtarefa.
    await avançar(20_000, 500)
    const textos = insercoes.filter((i) => i.role === "agent").map((a) => a.text)
    expect(textos).toContain("resposta do turno 1")
    // Reconciler encerrado (resposta entregue) — sem loop zumbi.
    expect(svcInterno.reconcilersAtivos.has(1)).toBe(false)
    expect(publicarHelpDesk.map((p) => (p as { type: string }).type)).toContain("helpdesk.message.created")
    // Sem reconciler duplicado: após o encerramento, nenhum poll adicional.
    const depois = (bridge as unknown as { obterRespostaPorCursor: ReturnType<typeof vi.fn> }).obterRespostaPorCursor.mock.calls.length
    await avançar(60_000, 10_000)
    expect((bridge as unknown as { obterRespostaPorCursor: ReturnType<typeof vi.fn> }).obterRespostaPorCursor.mock.calls.length).toBe(depois)
  }, 20_000)

  it("(e) reidratação no boot cobre sessão com pergunta de ~20min atrás (janela ampliada)", async () => {
    // Sem fake timers: a janela é comparada com Date.now() real.
    const agora = Date.now()
    const sessoes = [{ id: 12, usuarioId: 1, projetoId: 640, agenteId: "programador-senior", status: "active", ultimoConsoleMessageId: "cb140764" }]
    const coreDb = {
      select: vi.fn(() => ({
        from: vi.fn((table: unknown) => ({
          where: vi.fn(() => {
            if (table === helpdeskSessoes) return Promise.resolve(sessoes)
            if (table === helpdeskMensagens) {
              return {
                orderBy: vi.fn(() => ({
                  limit: vi.fn(async () => [{ role: "user", createdAt: new Date(agora - 20 * 60_000) }]),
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
    )
    const agendar = vi.spyOn(
      service as unknown as { agendarReconciler: (...args: unknown[]) => void },
      "agendarReconciler",
    ).mockImplementation(() => undefined)

    // A janela de reidratação precisa cobrir o teto absoluto (~30min) + margem.
    expect(REIDRATACAO_JANELA_MS).toBeGreaterThanOrEqual(35 * 60_000)

    await service.onModuleInit()

    // Pergunta de ~20min atrás (dentro da janela ampliada, fora da antiga de 10min) → reidratada.
    expect(agendar).toHaveBeenCalledTimes(1)
    expect(agendar).toHaveBeenCalledWith(
      { id: 12, projetoId: 640, usuarioId: 1 },
      1,
      "agent:programador-senior:640_1",
      "cb140764",
    )
  }, 15_000)
})
