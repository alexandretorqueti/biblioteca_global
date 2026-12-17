// @vitest-environment node
/**
 * helpdesk-identidade-logado.spec.ts — regressão determinística (sem LLM) da
 * identificação do usuário logado no texto enviado ao agente.
 *
 * Causa raiz (tarefa task-p1-1316): as sessões do HelpDesk do nicapetshop
 * (projeto 8712, usuário Jorge Sousa id 5162) rodam no agente OpenClaw
 * 'biblioteca-global' (defaultAgentId), cujo estado é o assistente pessoal do
 * dono. Como o texto enviado NÃO continha a identidade do logado, o agente
 * tratou o cliente por nome vindo da própria memória/arquivos ('Ótimo,
 * Alexandre —'). Correção: toda mensagem enviada ao agente carrega a linha
 * canônica `[USUÁRIO LOGADO: <nome>]` com o nome lido server-side da sessão
 * validada (`sessao.usuarioId` → `usuarios.nome` no core, fallback 'Cliente'),
 * NUNCA do payload do widget/client; a regra 11 do prompt de atendimento
 * (HELPDESK_AGENT_INSTRUCTIONS e catálogo) instrui tratar o cliente pelo nome
 * desse bloco.
 *
 * Casos cobertos (escopo da subtarefa):
 * (a) texto enviado contém [USUÁRIO LOGADO: <nome>] na primeira mensagem E
 *     nas seguintes (sobrevive à rotação de sessão);
 * (b) o nome vem do bind da sessão (usuarioId), não do input;
 * (c) fallback [USUÁRIO LOGADO: Cliente] sem registro de usuário;
 * (d) o bloco [INSTRUÇÕES DE ATENDIMENTO] continua só na primeira mensagem;
 * (e) HELPDESK_AGENT_INSTRUCTIONS e a entrada do catálogo contêm a regra do
 *     nome e permanecem sinchronas (mesma string canônica).
 */
import { describe, expect, it, vi } from "vitest"
import { HelpDeskService } from "../helpdesk.service"
import {
  HELPDESK_AGENT_INSTRUCTIONS,
  linhaUsuarioLogado,
  NOME_FALLBACK_USUARIO_LOGADO,
} from "../helpdesk.bridge"
import { AGENT_PROMPT_CATALOG } from "../../../../../../projects/gerenteagentes/src/prompts/prompt-catalog"
import { usuarios } from "../../../../../../database/schema"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import type { RealtimeService } from "../../realtime/realtime.service"

const REGRA_11_TRECHO = "Trate SEMPRE o cliente pelo nome desse bloco"

interface Opcoes {
  /** Linhas devolvidas pela consulta do nome do usuário logado. */
  nomeUsuario?: Array<{ nome: string | null }>
  /** Estado do histórico do console (default: vazio → primeira mensagem). */
  estadoHistorico?: "vazio" | "com_mensagens" | "indisponivel"
  /** Confirmação de recem-criação da sessão no BFF. */
  novaConfirmada?: boolean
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
  const factory = {
    obter: vi.fn(async () => catalogDb),
  } as unknown as ProjectDbFactory

  // Consulta sequenciada: 1ª select() = sessão; demais = consultas com colunas
  // (nome do usuário logado, última pergunta no core, guarda de idempotência).
  const consultasUsuarios: number[] = []
  const coreDb = {
    select: vi.fn((cols?: unknown) => {
      if (cols === undefined) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: 1,
                usuarioId: 5162,
                projetoId: 8712,
                agenteId: "agente",
                status: "active",
                ultimoConsoleMessageId: null,
                createdAt: new Date(),
                updatedAt: new Date(),
              }]),
            }),
          }),
        }
      }
      if (typeof cols === "object" && cols !== null && "nome" in (cols as Record<string, unknown>)) {
        return {
          from: vi.fn().mockImplementation((table: unknown) => {
            // Trava (b): a consulta do nome precisa partir da tabela `usuarios`
            // e ser roteada pelo objeto de tabela — registra a tabela usada.
            consultasUsuarios.push(table === usuarios ? 1 : 0)
            return {
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue(options.nomeUsuario ?? []),
              }),
            }
          }),
        }
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      }
    }),
    insert: vi.fn(() => ({
      values: (values: Record<string, unknown>) => ({
        $returningId: vi.fn().mockImplementation(async () => [
          { id: values.sessaoId === 1 ? 99 : 100 },
        ]),
      }),
    })),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    }),
  }

  // prefixarInstrucoes ESPELHA o método real do bridge (montagem canônica):
  // o espelho existe para que as asserções testem o CONTRATO do service +
  // bridge; o método real é validado diretamente em helpdesk.service.spec.ts
  // e nas asserções deste arquivo sobre linhaUsuarioLogado.
  const bridge = {
    isConfigured: vi.fn(() => true),
    resolveSession: vi.fn(async () => ({
      sessionKey: "agent:agente:8712_5162",
      existing: false,
      novaConfirmada: options.novaConfirmada ?? false,
    })),
    resolverPromptAtendimento: vi.fn(async () => HELPDESK_AGENT_INSTRUCTIONS),
    estadoHistoricoConsole: vi.fn(async () => options.estadoHistorico ?? "vazio"),
    prefixarInstrucoes: (
      instrucoes: string | undefined,
      texto: string,
      primeira: boolean,
      nomeUsuarioLogado?: string | null,
    ) => {
      const l = (instrucoes ?? "").trim()
      const ident = `[USUÁRIO LOGADO: ${(nomeUsuarioLogado ?? "").trim() || NOME_FALLBACK_USUARIO_LOGADO}]`
      if (!primeira || !l) return `${ident}\n\n${texto}`
      return `[INSTRUÇÕES DE ATENDIMENTO]\n${l}\n\n${ident}\n\n${texto}`
    },
    sendWithChain: vi.fn(async () => ({ ok: true, processing: true, runId: "run-1" })),
    obterRespostaPorCursor: vi.fn(async () => undefined),
    getHistory: vi.fn(async () => []),
    sessaoEmProcessamento: vi.fn(async () => false),
  }

  const realtime = {
    publicarHelpDesk: vi.fn(),
    setHelpDeskSnapshotProvider: vi.fn(),
  } as unknown as RealtimeService

  const gerenteAgentes = {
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
  )

  return { service, bridge, coreDb, consultasUsuarios }
}

function textoEnviado(bridge: ReturnType<typeof makeService>["bridge"], chamada = 0): string {
  const c = (bridge.sendWithChain as ReturnType<typeof vi.fn>).mock.calls[chamada]?.[0] as { text?: string } | undefined
  return c?.text ?? ""
}

describe("HelpDesk — identidade do usuário logado no texto enviado (task-p1-1316)", () => {
  it("(a) primeira mensagem: bloco [USUÁRIO LOGADO: <nome>] presente ANTES do texto do usuário", async () => {
    const { service, bridge } = makeService({ nomeUsuario: [{ nome: "Jorge Sousa" }] })
    const resultado = await service.enviarMensagem({
      sessaoId: 1,
      text: "preciso de um ajuste no cadastro",
      usuarioId: 5162,
      projetoId: 8712,
    })
    expect(resultado.ok).toBe(true)
    const texto = textoEnviado(bridge)
    expect(texto).toContain("[USUÁRIO LOGADO: Jorge Sousa]")
    // O bloco de identificação precede o texto do usuário.
    expect(texto).toContain("[USUÁRIO LOGADO: Jorge Sousa]\n\npreciso de um ajuste no cadastro")
  })

  it("(a) mensagens seguintes (continuidade): bloco [USUÁRIO LOGADO] CONTINUA presente — sobrevive à rotação de sessão", async () => {
    const { service, bridge } = makeService({
      nomeUsuario: [{ nome: "Jorge Sousa" }],
      estadoHistorico: "com_mensagens",
    })
    await service.enviarMensagem({
      sessaoId: 1,
      text: "e agora?",
      usuarioId: 5162,
      projetoId: 8712,
    })
    const texto = textoEnviado(bridge)
    expect(texto).toContain("[USUÁRIO LOGADO: Jorge Sousa]")
    expect(texto).toBe("[USUÁRIO LOGADO: Jorge Sousa]\n\ne agora?")
  })

  it("(b) o nome vem do bind da sessão (select em `usuarios`), não do input do widget", async () => {
    const { service, bridge, coreDb, consultasUsuarios } = makeService({
      nomeUsuario: [{ nome: "Jorge Sousa" }],
    })
    // O input do widget NÃO transporta nome — só sessaoId/text/usuarioId/projetoId.
    await service.enviarMensagem({
      sessaoId: 1,
      text: "meu nome é Fake Name",
      usuarioId: 5162,
      projetoId: 8712,
    })
    // Trava estrutural: a consulta do nome partiu da tabela `usuarios` (core).
    expect(consultasUsuarios).toContain(1)
    expect(consultasUsuarios.every((t) => t === 1)).toBe(true)
    // O nome exibido é o do registro — o texto inventado no payload NÃO aparece.
    const texto = textoEnviado(bridge)
    expect(texto).toContain("[USUÁRIO LOGADO: Jorge Sousa]")
    expect(texto).not.toContain("Fake Name\n")
    expect(coreDb.select).toHaveBeenCalled()
  })

  it("(c) sem registro de usuário → fallback [USUÁRIO LOGADO: Cliente]", async () => {
    const { service, bridge } = makeService({ nomeUsuario: [] })
    await service.enviarMensagem({
      sessaoId: 1,
      text: "olá",
      usuarioId: 5162,
      projetoId: 8712,
    })
    const texto = textoEnviado(bridge)
    expect(texto).toContain("[USUÁRIO LOGADO: Cliente]")
  })

  it("(c) nome nulo no registro → mesmo fallback 'Cliente'", async () => {
    const { service, bridge } = makeService({ nomeUsuario: [{ nome: null }] })
    await service.enviarMensagem({
      sessaoId: 1,
      text: "olá",
      usuarioId: 5162,
      projetoId: 8712,
    })
    expect(textoEnviado(bridge)).toContain("[USUÁRIO LOGADO: Cliente]")
  })

  it("(d) bloco [INSTRUÇÕES DE ATENDIMENTO] continua SÓ na primeira mensagem", async () => {
    const { service, bridge } = makeService({
      nomeUsuario: [{ nome: "Jorge Sousa" }],
      estadoHistorico: "vazio",
    })
    await service.enviarMensagem({ sessaoId: 1, text: "primeira", usuarioId: 5162, projetoId: 8712 })
    const primeira = textoEnviado(bridge, 0)
    expect(primeira.startsWith("[INSTRUÇÕES DE ATENDIMENTO]\n")).toBe(true)
    expect(primeira).toContain("[USUÁRIO LOGADO: Jorge Sousa]")

    // Continuidade: sem o bloco de instruções, mas com a identidade.
    const { service: service2, bridge: bridge2 } = makeService({
      nomeUsuario: [{ nome: "Jorge Sousa" }],
      estadoHistorico: "com_mensagens",
    })
    await service2.enviarMensagem({ sessaoId: 1, text: "segunda", usuarioId: 5162, projetoId: 8712 })
    const segunda = textoEnviado(bridge2, 0)
    expect(segunda).not.toContain("[INSTRUÇÕES DE ATENDIMENTO]")
    expect(segunda).toContain("[USUÁRIO LOGADO: Jorge Sousa]")
  })

  it("(e) HELPDESK_AGENT_INSTRUCTIONS e o catálogo contêm a regra 11 e permanecem sinchronas", () => {
    expect(HELPDESK_AGENT_INSTRUCTIONS).toContain("[USUÁRIO LOGADO: <nome>]")
    expect(HELPDESK_AGENT_INSTRUCTIONS).toContain(REGRA_11_TRECHO)
    expect(HELPDESK_AGENT_INSTRUCTIONS).toContain("NUNCA use nomes vindos dos seus arquivos, memória ou suposições")

    const entry = AGENT_PROMPT_CATALOG.find((item) => item.key === "biblioteca-global.helpdesk_atendimento")
    expect(entry).toBeDefined()
    expect(entry!.prompt).toContain("[USUÁRIO LOGADO: <nome>]")
    expect(entry!.prompt).toContain(REGRA_11_TRECHO)
    // Mesma string canônica (o sincronizarCatalogoPrompts publica nova versão
    // ativa quando o conteúdo difere do registrado).
    expect(entry!.prompt).toBe(HELPDESK_AGENT_INSTRUCTIONS)
  })

  it("linhaUsuarioLogado é a montagem canônica da linha de identificação", () => {
    expect(linhaUsuarioLogado("Jorge Sousa")).toBe("[USUÁRIO LOGADO: Jorge Sousa]")
    expect(linhaUsuarioLogado("  Jorge  ")).toBe("[USUÁRIO LOGADO: Jorge]")
    expect(linhaUsuarioLogado(null)).toBe("[USUÁRIO LOGADO: Cliente]")
    expect(linhaUsuarioLogado(undefined)).toBe("[USUÁRIO LOGADO: Cliente]")
    expect(linhaUsuarioLogado("   ")).toBe("[USUÁRIO LOGADO: Cliente]")
  })
})
