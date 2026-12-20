// @vitest-environment node
// Trava estrutural do atendimento (incidente 2026-12-10, tarefa
// helpdesk-agente-restrito-escrita-1 — subtarefa 2): valida FLUXO a FLUXO que a
// env HELPDESK_OPENCLAW_AGENT_ID (agente dedicado sem ferramentas de escrita)
// troca o agente OpenClaw usado pelas sessões de atendimento, sem LLM/console
// real (bridge 100% mockado) e sem mudança de comportamento quando ausente.
//
// Cenários (espelho do critério de aceite da subtarefa):
//  1. envio de mensagem: resolveSession recebe agenteId = env e a sessionKey
//     efetiva é `agent:<env>:<projetoId>_<usuarioId>`;
//  2. reingestão (obterHistorico) e polling/status (consultarProcessamento)
//     usam o mesmo agente da env;
//  3. reidratação do reconciler monta a sessionKey com a env;
//  4. sem env: identidade preservada (passthrough do agente persistido, nome do
//     catálogo no caminho numérico, default 'biblioteca-global' sem projeto/agente);
//  5. env vazia/só-espaços equivale a ausente;
//  6. process.env restaurado em afterEach (vi.unstubAllEnvs) — sem vazamento.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { HelpDeskService } from "../helpdesk.service"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import type { RealtimeService } from "../../realtime/realtime.service"
import { helpdeskMensagens, helpdeskSessoes } from "../../../../../../database/schema"
import { agentes, projetosCaptados } from "../../../../../../projects/gerenteagentes/schema"

const ENV = "HELPDESK_OPENCLAW_AGENT_ID"
const RESTRITO = "helpdesk-atendente"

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

type Row = Record<string, unknown>

/**
 * Cadeia de consulta fluente (select().from().where()[.orderBy()].limit()) que
 * também é awaitável diretamente — mesmo polimorfismo do Drizzle usado pelo
 * serviço (ex.: reidratação espera o `.where()` sem `.limit()`).
 */
type ThenableQuery = Promise<Row[]> & {
  limit(): Promise<Row[]>
  orderBy(): ThenableQuery
}
function fakeQuery(rows: Row[]): ThenableQuery {
  return Object.assign(Promise.resolve(rows), {
    orderBy: (): ThenableQuery => fakeQuery(rows),
    limit: async (): Promise<Row[]> => rows,
  })
}

/** core (helpdeskSessoes/helpdeskMensagens/transbordos...) roteado por tabela. */
function makeCoreDb(opts: { sessao?: Row | null; mensagens?: Row[] }) {
  const insercoes: Array<Row> = []
  const coreDb = {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => {
          if (table === helpdeskSessoes) return fakeQuery(opts.sessao ? [opts.sessao] : [])
          if (table === helpdeskMensagens) return fakeQuery(opts.mensagens ?? [])
          return fakeQuery([]) // transbordos e demais consultas → vazio
        }),
      })),
    })),
    insert: vi.fn((table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        insercoes.push({ tabela: table === helpdeskSessoes ? "sessoes" : table === helpdeskMensagens ? "mensagens" : "outra", ...values })
        return { $returningId: async () => [{ id: table === helpdeskSessoes ? 55 : 100 }] }
      },
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({ where: vi.fn(async () => undefined) })),
    })),
  }
  return { coreDb, insercoes }
}

/** Catálogo GerenteAgentes (projeto_640): projetosCaptados, agentes, modelos. */
function makeFactory(opts: { agenteNome?: string; projeto?: Row | null }) {
  const consultas: unknown[] = []
  const factory = {
    obter: vi.fn(async () => ({
      select: vi.fn(() => ({
        from: vi.fn((table: unknown) => {
          consultas.push(table)
          return {
            where: vi.fn(() => ({
              limit: async () => {
                if (table === projetosCaptados) return opts.projeto ? [opts.projeto] : []
                if (table === agentes) return opts.agenteNome ? [{ nome: opts.agenteNome }] : []
                return []
              },
            })),
          }
        }),
      })),
      execute: vi.fn(async () => [[{ modelo: "modelo-teste" }]]),
    })),
  } as unknown as ProjectDbFactory
  return { factory, consultas }
}

/** Bridge do console BFF totalmente mockado — zero rede/LLM real. */
function makeBridge() {
  return {
    isConfigured: vi.fn(() => true),
    // Mesmo formato de chave do HelpDeskBridgeService.resolveSession real:
    // `agent:{agenteId}:{projetoId}_{usuarioId}`.
    resolveSession: vi.fn(async (input: { agenteId: string; usuarioId: number; projetoId: number }) => ({
      sessionKey: `agent:${input.agenteId}:${input.projetoId}_${input.usuarioId}`,
      existing: false,
    })),
    resolverPromptAtendimento: vi.fn(async () => "PROMPT ATIVO"),
    temMensagensDeUsuario: vi.fn(async () => false),
    // Contrato do bridge real após helpdesk-reinjecao-prompt-rotacao-sessao-1:
    // `enviarMensagem` consulta o estado ternário do histórico do console
    // (substitui `temMensagensDeUsuario` no cálculo de primeiraMensagem).
    // "vazio" espelha o mock abaixo (histórico sem mensagens de usuário),
    // preservando a asserção de prefixo em ambos os serviços (base e composto).
    estadoHistoricoConsole: vi.fn(async (): Promise<"vazio"> => "vazio"),
    prefixarInstrucoes: vi.fn((instrucoes: string | undefined, texto: string, primeira: boolean, nomeUsuarioLogado?: string | null) => {
      const l = (instrucoes ?? "").trim()
      const ident = `[USUÁRIO LOGADO: ${nomeUsuarioLogado ?? "Cliente"}]`
      if (!primeira || !l) return `${ident}\n\n${texto}`
      return `[INSTRUÇÕES DE ATENDIMENTO]\n${l}\n\n${ident}\n\n${texto}`
    }),
    sendWithChain: vi.fn(async () => ({ ok: true, processing: true, runId: "run-1" })),
    obterRespostaPorCursor: vi.fn(async () => undefined),
    getHistory: vi.fn(async () => [] as Row[]),
    sessaoEmProcessamento: vi.fn(async () => true),
  }
}

function makeService(opts: {
  sessao?: Row | null
  mensagens?: Row[]
  agenteNome?: string
  projeto?: Row | null
} = {}) {
  const { coreDb, insercoes } = makeCoreDb(opts)
  const bridge = makeBridge()
  const { factory, consultas } = makeFactory(opts)
  const realtime = {
    publicarHelpDesk: vi.fn(),
    setHelpDeskSnapshotProvider: vi.fn(),
  } as unknown as RealtimeService

  const service = new HelpDeskService(
    factory,
    coreDb as never,
    bridge as never,
    undefined as never, // gerenteAgentes (tarefa draft não é exercitada aqui)
    realtime,
    undefined as never, // transbordo
    undefined as never, // transbordoNotifier
  )
  // O reconciler agendado não pode disparar timers reais no teste.
  const agendar = vi
    .spyOn(
      service as unknown as { agendarReconciler: (...args: unknown[]) => void },
      "agendarReconciler",
    )
    .mockImplementation(() => undefined)

  return { service, bridge, agendar, consultas, insercoes }
}

/** Sessão canônica: agente persistido não-numérico ('agente') — passthrough sem env. */
const SESSAO: Row = {
  id: 12,
  usuarioId: 1,
  projetoId: 2,
  agenteId: "agente",
  status: "active",
  ultimoConsoleMessageId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
}

const chaveSessao = (agente: string) => `agent:${agente}:2_1`

// O ambiente global está limpo no início (sem env real no processo de teste).
afterEach(() => {
  vi.unstubAllEnvs()
})

describe("HelpDesk — fluxo de atendimento COM HELPDESK_OPENCLAW_AGENT_ID (agente restrito)", () => {
  it("enviarMensagem resolve o agente da env e envia na sessionKey efetiva `agent:<env>:<p>_<u>`", async () => {
    vi.stubEnv(ENV, RESTRITO)
    const { service, bridge, insercoes } = makeService({ sessao: SESSAO, mensagens: [{ id: 5, text: "oi" }] })

    const resultado = await service.enviarMensagem({ sessaoId: 12, text: "oi", usuarioId: 1, projetoId: 2 })

    expect(resultado.ok).toBe(true)
    // Persistência do turno do usuário continua intacta com o agente restrito.
    expect(insercoes).toContainEqual(expect.objectContaining({ tabela: "mensagens", role: "user", text: "oi" }))
    expect(bridge.resolveSession).toHaveBeenCalledWith(
      expect.objectContaining({ agenteId: RESTRITO, usuarioId: 1, projetoId: 2 }),
    )
    expect(bridge.sendWithChain).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: chaveSessao(RESTRITO) }))
    // R3: o override muda SOMENTE o agente; o prefixo de instruções continua
    // vindo do catálogo de prompts (resolverPromptAtendimento do bridge).
    expect(bridge.prefixarInstrucoes).toHaveBeenCalledWith("PROMPT ATIVO", "oi", true, "Cliente")
  })

  it("polling/status (consultarProcessamento) usa a env no resolveSession e na checagem de processamento", async () => {
    vi.stubEnv(ENV, RESTRITO)
    const { service, bridge } = makeService({ sessao: SESSAO, mensagens: [{ id: 9, text: "oi" }] })

    const resultado = await service.consultarProcessamento({ sessaoId: 12, usuarioId: 1, projetoId: 2 })

    expect(bridge.resolveSession).toHaveBeenCalledWith(
      expect.objectContaining({ agenteId: RESTRITO, usuarioId: 1, projetoId: 2 }),
    )
    expect(bridge.obterRespostaPorCursor).toHaveBeenCalledWith(chaveSessao(RESTRITO), null, "oi")
    expect(bridge.sessaoEmProcessamento).toHaveBeenCalledWith(chaveSessao(RESTRITO))
    expect(resultado).toEqual({ ok: true, processing: true, responded: false })
  })

  it("reingestão do obterHistorico usa a env; a sessão persistida mantém o agente original", async () => {
    vi.stubEnv(ENV, RESTRITO)
    const { service, bridge } = makeService({ sessao: SESSAO })

    const historico = await service.obterHistorico(12, 1, 2)

    expect(bridge.resolveSession).toHaveBeenCalledWith(
      expect.objectContaining({ agenteId: RESTRITO, usuarioId: 1, projetoId: 2 }),
    )
    expect(bridge.obterRespostaPorCursor).toHaveBeenCalledWith(chaveSessao(RESTRITO), null, null)
    // Identidade persistida no core não é reescrita pelo override — só o
    // destino OpenClaw muda.
    expect(historico.sessao.agenteId).toBe("agente")
    expect(historico.mensagens).toHaveLength(0)
  })

  it("reidratação do reconciler no boot monta a sessionKey com a env", async () => {
    vi.stubEnv(ENV, RESTRITO)
    const { service, agendar } = makeService({
      sessao: SESSAO,
      mensagens: [{ role: "user", createdAt: new Date() }],
    })

    await service.onModuleInit()

    expect(agendar).toHaveBeenCalledTimes(1)
    expect(agendar).toHaveBeenCalledWith(
      { id: 12, projetoId: 2, usuarioId: 1 },
      1,
      chaveSessao(RESTRITO),
      null,
    )
  })

  it("sessão nova (criarOuRetomarSessao) nasce com o agente da env, sem consultar o catálogo de agentes", async () => {
    vi.stubEnv(ENV, RESTRITO)
    const { service, consultas } = makeService({
      sessao: null,
      projeto: { id: 7, slug: "projeto-teste", agenteId: "42" },
      agenteNome: "nome-catalogo",
    })

    const resultado = await service.criarOuRetomarSessao({ usuarioId: 1, projetoId: 2 })

    expect(resultado.agenteId).toBe(RESTRITO)
    expect(consultas).not.toContain(agentes)
  })
})

describe("HelpDesk — fluxo SEM env preserva a identidade atual (fallback biblioteca-global)", () => {
  it("enviarMensagem usa o agente persistido na sessão (passthrough não-numérico)", async () => {
    const { service, bridge } = makeService({ sessao: SESSAO, mensagens: [{ id: 5, text: "oi" }] })

    const resultado = await service.enviarMensagem({ sessaoId: 12, text: "oi", usuarioId: 1, projetoId: 2 })

    expect(resultado.ok).toBe(true)
    expect(bridge.resolveSession).toHaveBeenCalledWith(
      expect.objectContaining({ agenteId: "agente", usuarioId: 1, projetoId: 2 }),
    )
    expect(bridge.sendWithChain).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: chaveSessao("agente") }))
  })

  it("caminho numérico do catálogo resolve para o nome do agente (criarOuRetomarSessao)", async () => {
    const { service } = makeService({
      sessao: null,
      projeto: { id: 7, slug: "projeto-teste", agenteId: "42" },
      agenteNome: "nome-catalogo",
    })

    const resultado = await service.criarOuRetomarSessao({ usuarioId: 1, projetoId: 2 })

    expect(resultado.agenteId).toBe("nome-catalogo")
  })

  it("projeto sem agente configurado cai no default 'biblioteca-global'", async () => {
    const { service } = makeService({ sessao: null, projeto: null })

    const resultado = await service.criarOuRetomarSessao({ usuarioId: 1, projetoId: 2 })

    expect(resultado.agenteId).toBe("biblioteca-global")
  })

  it("reidratação do reconciler sem env mantém o agente persistido na sessionKey", async () => {
    const { service, agendar } = makeService({
      sessao: SESSAO,
      mensagens: [{ role: "user", createdAt: new Date() }],
    })

    await service.onModuleInit()

    expect(agendar).toHaveBeenCalledWith(
      { id: 12, projetoId: 2, usuarioId: 1 },
      1,
      chaveSessao("agente"),
      null,
    )
  })
})

describe("HelpDesk — env vazia ou só-espaços equivale a ausente", () => {
  it("env='' não sobrepõe: envio usa o agente da sessão", async () => {
    vi.stubEnv(ENV, "")
    const { service, bridge } = makeService({ sessao: SESSAO, mensagens: [{ id: 5, text: "oi" }] })

    await service.enviarMensagem({ sessaoId: 12, text: "oi", usuarioId: 1, projetoId: 2 })

    expect(bridge.resolveSession).toHaveBeenCalledWith(expect.objectContaining({ agenteId: "agente" }))
  })

  it("env='   ' (espaços) não sobrepõe: caminho numérico usa o nome do catálogo", async () => {
    vi.stubEnv(ENV, "   ")
    const { service } = makeService({
      sessao: null,
      projeto: { id: 7, slug: "projeto-teste", agenteId: "42" },
      agenteNome: "nome-catalogo",
    })

    const resultado = await service.criarOuRetomarSessao({ usuarioId: 1, projetoId: 2 })

    expect(resultado.agenteId).toBe("nome-catalogo")
  })
})
