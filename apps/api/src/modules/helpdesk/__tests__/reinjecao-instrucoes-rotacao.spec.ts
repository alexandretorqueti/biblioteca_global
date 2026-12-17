// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import { HelpDeskService } from "../helpdesk.service"
import { HELPDESK_AGENT_INSTRUCTIONS } from "../helpdesk.bridge"
import type { ProjectDbFactory } from "../../crud/project-db.factory"
import type { RealtimeService } from "../../realtime/realtime.service"

/**
 * Regressão do incidente 2026-12-10 (helpdesk 9, projeto 8509): a sessão
 * OpenClaw por trás de `agent:biblioteca-global:8509_1` FOI ROTACIONADA após
 * ~11 dias ociosa e recebeu a mensagem do usuário SEM o prefixo
 * [INSTRUÇÕES DE ATENDIMENTO], porque o cursor no core
 * (`helpdesk_sessoes.ultimo_console_message_id = '59d119b3'`, de sessão
 * antiga) tornava `!cursorAtual` falsa e o prefixo nunca era reinjetado.
 *
 * A decisão de prefixar agora é INDEPENDENTE do cursor do core:
 * - console CONFIRMADAMENTE sem mensagens de usuário => prefixa;
 * - resolveSession confirma recem-criação (novaConfirmada) => prefixa;
 * - continuidade normal (cursor + histórico com usuário) => não prefixa;
 * - histórico INDISPONÍVEL (falha de rede/status) + cursor preenchido =>
 *   NÃO prefixa (anti-duplicidade conservadora).
 */

const CURSOR_INCIDENTE = "59d119b3"

interface Opcoes {
  cursor: string | null
  estadoHistorico: "vazio" | "com_mensagens" | "indisponivel"
  novaConfirmada?: boolean
}

function makeService(options: Opcoes) {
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

  const coreDb = {
    select: vi.fn()
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 9,
              usuarioId: 1,
              projetoId: 8509,
              agenteId: "agente",
              status: "active",
              ultimoConsoleMessageId: options.cursor,
              createdAt: new Date(),
              updatedAt: new Date(),
            }]),
          }),
        }),
      })
      .mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      }),
    insert: vi.fn(() => ({
      values: (values: Record<string, unknown>) => ({
        $returningId: vi.fn().mockImplementation(async () => [
          { id: values.sessaoId === 9 ? 99 : 100 },
        ]),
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
    resolveSession: vi.fn(async () => ({
      sessionKey: "agent:agente:8509_1",
      existing: false,
      novaConfirmada: options.novaConfirmada ?? false,
    })),
    resolverPromptAtendimento: vi.fn(async () => HELPDESK_AGENT_INSTRUCTIONS),
    estadoHistoricoConsole: vi.fn(async () => options.estadoHistorico),
    temMensagensDeUsuario: vi.fn(async () => false),
    prefixarInstrucoes: (instrucoes: string | undefined, texto: string, primeira: boolean, nomeUsuarioLogado?: string | null) => {
      const l = (instrucoes ?? "").trim()
      const ident = `[USUÁRIO LOGADO: ${nomeUsuarioLogado ?? "Cliente"}]`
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

  return { service, bridge }
}

function textoEnviado(bridge: ReturnType<typeof makeService>["bridge"]): string {
  const chamada = (bridge.sendWithChain as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { text?: string } | undefined
  return chamada?.text ?? ""
}

describe("HelpDeskService — reinjeção do prefixo após rotação da sessão do console (incidente 2026-12-10)", () => {
  it("(a) CENÁRIO LITERAL DO INCIDENTE: cursor velho '59d119b3' + console rotacionado sem mensagens de usuário => mensagem SAÍ prefixada", async () => {
    const { service, bridge } = makeService({
      cursor: CURSOR_INCIDENTE,
      estadoHistorico: "vazio",
    })
    const resultado = await service.enviarMensagem({
      sessaoId: 9,
      text: "bug na tela agente do pedido. ao clicar em editar o formulario de edicao aparece vazio.",
      usuarioId: 1,
      projetoId: 8509,
    })
    expect(resultado.ok).toBe(true)
    expect(bridge.sendWithChain).toHaveBeenCalled()
    const texto = textoEnviado(bridge)
    expect(texto).toContain("[INSTRUÇÕES DE ATENDIMENTO]")
    expect(texto).toContain("bug na tela agente do pedido")
    // Formato byte-idêntico ao de prefixarInstrucoes:
    expect(texto.startsWith("[INSTRUÇÕES DE ATENDIMENTO]\n")).toBe(true)
  })

  it("(b) CONTINUIDADE: cursor preenchido + histórico confirmado COM mensagens de usuário => SEM prefixo", async () => {
    const { service, bridge } = makeService({
      cursor: "abc12345",
      estadoHistorico: "com_mensagens",
    })
    await service.enviarMensagem({
      sessaoId: 9,
      text: "e agora, o que falta?",
      usuarioId: 1,
      projetoId: 8509,
    })
    // Sem registro de usuário no mock → fallback 'Cliente' no bloco de
    // identificação (a linha SEMPRE presente; só o prefixo de instruções some).
    expect(bridge.sendWithChain).toHaveBeenCalledWith(
      expect.objectContaining({ text: "[USUÁRIO LOGADO: Cliente]\n\ne agora, o que falta?" }),
    )
    expect(textoEnviado(bridge)).not.toContain("[INSTRUÇÕES DE ATENDIMENTO]")
  })

  it("(c) SESSÃO NOVA SEM CURSOR => COM prefixo (comportamento existente preservado)", async () => {
    const { service, bridge } = makeService({
      cursor: null,
      estadoHistorico: "vazio",
    })
    await service.enviarMensagem({
      sessaoId: 9,
      text: "olá",
      usuarioId: 1,
      projetoId: 8509,
    })
    expect(textoEnviado(bridge)).toContain("[INSTRUÇÕES DE ATENDIMENTO]")
  })

  it("(d) HISTÓRICO INDISPONÍVEL + cursor preenchido => SEM prefixo (anti-duplicidade conservadora)", async () => {
    const { service, bridge } = makeService({
      cursor: CURSOR_INCIDENTE,
      estadoHistorico: "indisponivel",
    })
    await service.enviarMensagem({
      sessaoId: 9,
      text: "mensagem de continuidade",
      usuarioId: 1,
      projetoId: 8509,
    })
    expect(bridge.sendWithChain).toHaveBeenCalledWith(
      expect.objectContaining({ text: "[USUÁRIO LOGADO: Cliente]\n\nmensagem de continuidade" }),
    )
    expect(textoEnviado(bridge)).not.toContain("[INSTRUÇÕES DE ATENDIMENTO]")
  })

  it("(e) histórico vazio confirmado + resolveSession SEM confirmação de criação => prefixa (fonte: console, não o cursor)", async () => {
    const { service, bridge } = makeService({
      cursor: CURSOR_INCIDENTE,
      estadoHistorico: "vazio",
      novaConfirmada: false,
    })
    await service.enviarMensagem({
      sessaoId: 9,
      text: "teste",
      usuarioId: 1,
      projetoId: 8509,
    })
    expect(textoEnviado(bridge)).toContain("[INSTRUÇÕES DE ATENDIMENTO]")
  })

  it("(f) sessão recém-criada CONFIRMADA + histórico indisponível => prefixa (novaConfirmada é confirmação real)", async () => {
    const { service, bridge } = makeService({
      cursor: null,
      estadoHistorico: "indisponivel",
      novaConfirmada: true,
    })
    await service.enviarMensagem({
      sessaoId: 9,
      text: "olá",
      usuarioId: 1,
      projetoId: 8509,
    })
    expect(textoEnviado(bridge)).toContain("[INSTRUÇÕES DE ATENDIMENTO]")
  })
})
