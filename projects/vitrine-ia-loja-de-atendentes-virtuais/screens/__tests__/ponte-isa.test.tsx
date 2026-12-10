// @vitest-environment jsdom
/**
 * Testes da ponte ISA no iframe (macro #10, fase 2, posição 11/11 —
 * subtarefa 1; REQ-F-013/014, RF-13/RF-15). Cobre o wrapper
 * `criarClienteComPonteIsa` (emissão/remoção/dedup a partir de um driver
 * fake) e a tela real `AgentePublica` montada com `window.parent` falso
 * (iframe simulado): quando a resposta do agente contém bloco
 * ```vitrine-isa``` válido, um postMessage ao pai com o payload validado
 * pelo schema sai com `window.location.origin` como destino; sem bloco,
 * nada é emitido.
 */
import "@testing-library/jest-dom/vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AgentChatDriver } from "@biblioteca-global/api-client"
import {
  VITRINE_ISA_VERSAO,
  vitrineIsaMensagemSchema,
  type ChatHistory,
  type ChatMessage,
} from "@biblioteca-global/shared"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import AgentePublica from "../AgentePublica"
import { criarClienteComPonteIsa } from "../ponte-isa"

const PAYLOAD = {
  versao: VITRINE_ISA_VERSAO,
  tipo: "preenchimento" as const,
  campos: { nomeNegocio: "Barbearia do João", telefone: "(21) 98816-1553" },
  origem: "conversa",
}

const TEXTO_COM_BLOCO = `Anotado!\n\n\`\`\`vitrine-isa\n${JSON.stringify(PAYLOAD)}\n\`\`\``

// ---------------------------------------------------------------------------
// Wrapper — unidade com driver fake
// ---------------------------------------------------------------------------

interface BaseFake {
  driver: AgentChatDriver
  cargas: { value: number }
}

function criarBaseFake(mensagens: ChatMessage[], envioOk = true): BaseFake {
  const cargas = { value: 0 }
  const historico: ChatHistory = { chatId: "chat-1", messages: mensagens }
  const driver: AgentChatDriver = {
    chatId: "chat-1",
    visitorKey: "visitor-1",
    startSession: async () => ({ chatId: "chat-1" }),
    recordVisit: async () => true,
    loadHistory: async () => {
      cargas.value += 1
      return historico
    },
    sendMessage: async () =>
      envioOk
        ? { ok: true as const, messageId: "m-agente" }
        : { ok: false as const, reason: "offline" as const, retryable: true },
    outbox: [],
    flushOutbox: async () => 0,
  }
  return { driver, cargas }
}

describe("criarClienteComPonteIsa — wrapper do AgentChatDriver", () => {
  it("emite payload validado uma única vez e remove o bloco do texto", async () => {
    const emitir = vi.fn()
    const base = criarBaseFake([
      { id: "m-agente", role: "agent", text: TEXTO_COM_BLOCO },
      { id: "m-usuario", role: "user", text: "Barbearia do João" },
    ])
    const cliente = criarClienteComPonteIsa(base.driver, { emitir })

    const historico = await cliente.loadHistory()
    expect(emitir).toHaveBeenCalledTimes(1)
    expect(emitir).toHaveBeenCalledWith(PAYLOAD)
    expect(historico.messages[0]!.text).toBe("Anotado!\n\n")
    expect(historico.messages[1]!.text).toBe("Barbearia do João")

    // Conferência periódica do MESMO histórico não re-emite o bloco.
    await cliente.loadHistory()
    await cliente.loadHistory()
    expect(emitir).toHaveBeenCalledTimes(1)
  })

  it("não emite nada quando as mensagens não contêm bloco", async () => {
    const emitir = vi.fn()
    const base = criarBaseFake([{ id: "m1", role: "agent", text: "Olá! Posso ajudar?" }])
    const cliente = criarClienteComPonteIsa(base.driver, { emitir })
    const historico = await cliente.loadHistory()
    expect(emitir).not.toHaveBeenCalled()
    expect(historico.messages[0]!.text).toBe("Olá! Posso ajudar?")
  })

  it("após sendMessage bem-sucedido re-lê o histórico e emite o bloco novo", async () => {
    const emitir = vi.fn()
    const base = criarBaseFake([{ id: "m-agente", role: "agent", text: TEXTO_COM_BLOCO }])
    const cliente = criarClienteComPonteIsa(base.driver, { emitir })
    const resultado = await cliente.sendMessage("meu negócio é uma barbearia")
    expect(resultado.ok).toBe(true)
    expect(base.cargas.value).toBe(1)
    expect(emitir).toHaveBeenCalledWith(PAYLOAD)
  })

  it("sendMessage com falha não dispara releitura nem emissão", async () => {
    const emitir = vi.fn()
    const base = criarBaseFake([{ id: "m-agente", role: "agent", text: TEXTO_COM_BLOCO }], false)
    const cliente = criarClienteComPonteIsa(base.driver, { emitir })
    const resultado = await cliente.sendMessage("oi")
    expect(resultado).toEqual({ ok: false, reason: "offline", retryable: true })
    expect(base.cargas.value).toBe(0)
    expect(emitir).not.toHaveBeenCalled()
  })

  it("bloco inválido é descartado com console.warn sem travar o loadHistory", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const emitir = vi.fn()
    const base = criarBaseFake([
      {
        id: "m1",
        role: "agent",
        text: `Ok.\n\`\`\`vitrine-isa\n${JSON.stringify({ versao: "errada", tipo: "preenchimento", campos: {} })}\n\`\`\``,
      },
    ])
    const cliente = criarClienteComPonteIsa(base.driver, { emitir })
    const historico = await cliente.loadHistory()
    expect(emitir).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
    expect(historico.messages[0]!.text).toBe("Ok.\n")
    warn.mockRestore()
  })

  it("é transparente: delega identidade, sessão, visita e outbox ao base", async () => {
    const base = criarBaseFake([])
    const cliente = criarClienteComPonteIsa(base.driver)
    expect(cliente.chatId).toBe("chat-1")
    expect(cliente.visitorKey).toBe("visitor-1")
    expect(cliente.outbox).toEqual([])
    await expect(cliente.startSession()).resolves.toEqual({ chatId: "chat-1" })
    await expect(cliente.recordVisit("http://site")).resolves.toBe(true)
    await expect(cliente.flushOutbox()).resolves.toBe(0)
  })
})

// ---------------------------------------------------------------------------
// Tela — AgentePublica montada em iframe simulado (emissão real via postMessage)
// ---------------------------------------------------------------------------

const estado = vi.hoisted(() => ({
  chamadas: [] as Array<{ method: string; path: string; body?: unknown }>,
  textoAgente: "Olá! Como posso ajudar?",
}))

vi.mock("../../../../apps/web/src/hooks/useApi", () => {
  let bundle: {
    http: {
      request: (method: string, path: string, opts?: { body?: unknown; auth?: string }) => Promise<unknown>
    }
  } | null = null
  const request = async (
    method: string,
    path: string,
    opts?: { body?: unknown },
  ): Promise<unknown> => {
    estado.chamadas.push({ method, path, body: opts?.body })
    // Identidade pública (subtarefa 5): sem nome/foto configurados — a ponte
    // é testada com o rótulo genérico, igual ao comportamento anterior.
    if (path.startsWith("/vitrine/agente/") && path.endsWith("/identidade")) {
      return { nome: null, fotoDataUrl: null }
    }
    if (path === "/session") return { chatId: "chat-visitante-1", existing: false }
    if (path === "/chat/send") return { ok: true, messageId: "msg-1" }
    if (path === "/site-visit") return { ok: true }
    if (path.startsWith("/chat/") && path.endsWith("/history")) {
      return {
        chatId: "chat-visitante-1",
        messages: [{ id: "m1", role: "agent", text: estado.textoAgente }],
      }
    }
    throw new Error(`rota inesperada no teste: ${method} ${path}`)
  }
  return {
    useApi: () => (bundle ??= { http: { request } }),
  }
})

function simularIframe(): { postMessage: ReturnType<typeof vi.fn> } {
  const postMessage = vi.fn()
  const espelho = { postMessage }
  const original = Object.getOwnPropertyDescriptor(window, "parent")
  Object.defineProperty(window, "parent", {
    configurable: true,
    get: () => espelho,
  })
  restauracoes.push(() => {
    if (original) Object.defineProperty(window, "parent", original)
    else Reflect.deleteProperty(window, "parent")
  })
  return { postMessage }
}

const restauracoes: Array<() => void> = []

async function enviarMensagem(texto: string) {
  const campo = await screen.findByPlaceholderText("Digite sua mensagem...")
  // A tela monta o chat após resolver a identidade; o campo fica habilitado
  // quando a visita inicial termina — esperar antes de digitar (subtarefa 5).
  await waitFor(() => expect(campo).toBeEnabled())
  await userEvent.type(campo, texto)
  await userEvent.click(screen.getByRole("button", { name: "Enviar mensagem" }))
}

beforeEach(() => {
  estado.chamadas.length = 0
  estado.textoAgente = "Olá! Como posso ajudar?"
  window.localStorage.clear()
})

afterEach(() => {
  while (restauracoes.length > 0) restauracoes.pop()!()
})

function renderizarAgente() {
  return render(
    <BibliotecaThemeProvider>
      <MemoryRouter initialEntries={["/vitrine-ia/agente/ag-isa-1"]}>
        <Routes>
          <Route path="/vitrine-ia/agente/:agenteId" element={<AgentePublica />} />
        </Routes>
      </MemoryRouter>
    </BibliotecaThemeProvider>,
  )
}

describe("AgentePublica em iframe — emissor da ponte vitrine-isa", () => {
  it("emite postMessage ao pai com payload validado quando a resposta contém bloco", async () => {
    estado.textoAgente = TEXTO_COM_BLOCO
    const { postMessage } = simularIframe()
    renderizarAgente()
    await enviarMensagem("Quero um atendente para minha barbearia")

    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith(PAYLOAD, window.location.origin)
    })
    // O payload emitido é aceito pelo contrato (fonte única do protocolo).
    for (const [mensagem] of postMessage.mock.calls) {
      expect(vitrineIsaMensagemSchema.safeParse(mensagem).success).toBe(true)
    }
    // O bloco de protocolo não aparece no chat.
    expect(screen.getByText(/Anotado!/)).toBeInTheDocument()
    expect(screen.queryByText(/vitrine-isa/)).not.toBeInTheDocument()
  })

  it("não emite nada quando a resposta do agente não contém bloco", async () => {
    estado.textoAgente = "Olá! Me conte sobre o seu negócio."
    const { postMessage } = simularIframe()
    renderizarAgente()
    await enviarMensagem("Oi")

    await waitFor(() => {
      expect(
        estado.chamadas.filter((c) => c.method === "GET" && c.path.endsWith("/history")).length,
      ).toBeGreaterThanOrEqual(1)
    })
    expect(postMessage).not.toHaveBeenCalled()
  })

  it("rodando no topo (sem iframe) nada é emitido via window", async () => {
    estado.textoAgente = TEXTO_COM_BLOCO
    const pai = vi.spyOn(window, "postMessage")
    renderizarAgente()
    await enviarMensagem("Quero comprar")

    await waitFor(() => {
      expect(
        estado.chamadas.filter((c) => c.method === "GET" && c.path.endsWith("/history")).length,
      ).toBeGreaterThanOrEqual(1)
    })
    // window.parent === window (topo): o emissor padrão fica mudo.
    expect(pai).not.toHaveBeenCalled()
    pai.mockRestore()
  })
})
