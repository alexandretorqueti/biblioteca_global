// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import AgentePublica, { obterVisitorKey } from "../AgentePublica"

interface Chamada {
  method: string
  path: string
  body?: unknown
  auth?: string
}

const estado = vi.hoisted(() => ({
  chamadas: [] as Array<{ method: string; path: string; body?: unknown; auth?: string }>,
  // Resposta da identidade pública (subtarefa 5): null = não configurada;
  // "erro" = endpoint indisponível; promise = resposta atrasada.
  identidade: undefined as
    | { nome: string | null; fotoDataUrl: string | null }
    | "erro"
    | undefined,
  identidadePromise: null as Promise<unknown> | null,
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
    opts?: { body?: unknown; auth?: string },
  ): Promise<unknown> => {
    estado.chamadas.push({ method, path, body: opts?.body, auth: opts?.auth })
    if (path.startsWith("/vitrine/agente/") && path.endsWith("/identidade")) {
      if (estado.identidadePromise) return estado.identidadePromise
      if (estado.identidade === "erro") throw new Error("endpoint indisponivel no teste")
      return estado.identidade ?? { nome: null, fotoDataUrl: null }
    }
    if (path === "/session") return { chatId: "chat-visitante-1", existing: false }
    if (path === "/chat/send") return { ok: true, messageId: "msg-1" }
    if (path === "/site-visit") return { ok: true }
    if (path.startsWith("/chat/") && path.endsWith("/history")) {
      const chatId = decodeURIComponent(path.replace("/chat/", "").replace("/history", ""))
      return {
        chatId,
        messages: [{ id: "m1", role: "agent", text: "Olá! Como posso ajudar?" }],
      }
    }
    throw new Error(`rota inesperada no teste: ${method} ${path}`)
  }
  return {
    // Bundle estável como no app real — o transporte público nunca usa token.
    useApi: () => (bundle ??= { http: { request } }),
  }
})

function renderizarComAgente(agenteId = "ag-alpha-42") {
  return render(
    <BibliotecaThemeProvider>
      <MemoryRouter initialEntries={[`/vitrine-ia/agente/${agenteId}`]}>
        <Routes>
          <Route path="/vitrine-ia/agente/:agenteId" element={<AgentePublica />} />
        </Routes>
      </MemoryRouter>
    </BibliotecaThemeProvider>,
  )
}

async function enviarMensagem(texto: string) {
  const campo = await screen.findByPlaceholderText("Digite sua mensagem...")
  // O chat só aceita digitação após a inicialização da visita (loading → false);
  // com a identidade assíncrona o mount ocorre um tick antes da liberação.
  await waitFor(() => expect(campo).toBeEnabled())
  await userEvent.type(campo, texto)
  await userEvent.click(screen.getByRole("button", { name: "Enviar mensagem" }))
}

function chamadasDe(method: string, pathPrefix: string): Chamada[] {
  return estado.chamadas.filter((c) => c.method === method && c.path.startsWith(pathPrefix))
}

beforeEach(() => {
  estado.chamadas.length = 0
  estado.identidade = undefined
  estado.identidadePromise = null
  window.localStorage.clear()
})

describe("AgentePublica — montagem pública do chat", () => {
  it("renderiza o AgentChat sem autenticação e registra a visita", async () => {
    renderizarComAgente("ag-teste-1")
    expect(await screen.findByTestId("agent-chat-root")).toBeInTheDocument()
    expect(screen.getByText("Atendente Virtual")).toBeInTheDocument()

    await waitFor(() => {
      expect(chamadasDe("POST", "/site-visit").length).toBe(1)
    })
    // Página pública: TODAS as chamadas saem auth "none" (sem token).
    for (const chamada of estado.chamadas) {
      expect(chamada.auth).toBe("none")
    }
  })

  it("inicia sessão com o agentId da rota e envia pelo endpoint público", async () => {
    renderizarComAgente("ag-alfa-77")
    await enviarMensagem("Oi, preciso de ajuda")

    await waitFor(() => {
      expect(chamadasDe("POST", "/session").length).toBe(1)
      expect(chamadasDe("POST", "/chat/send").length).toBe(1)
    })

    const sessao = chamadasDe("POST", "/session")[0]!
    expect(sessao.body).toMatchObject({
      agentId: "ag-alfa-77",
      chatKey: expect.stringMatching(/^visitor-/),
    })

    const envio = chamadasDe("POST", "/chat/send")[0]!
    expect(envio.body).toMatchObject({
      chatId: "chat-visitante-1",
      text: "Oi, preciso de ajuda",
      agentId: "ag-alfa-77",
    })
    expect(sessao.auth).toBe("none")
    expect(envio.auth).toBe("none")

    // O histórico é lido pelo chatId devolvido pela sessão (endpoint público).
    await waitFor(() => {
      expect(
        chamadasDe("GET", "/chat/chat-visitante-1/history").length,
      ).toBeGreaterThanOrEqual(1)
    })
  })

  it("usa na URL seguinte o agentId seguinte — dois agentes segregados", async () => {
    const primeiro = renderizarComAgente("ag-cliente-a")
    await enviarMensagem("ola A")
    await waitFor(() => {
      expect(chamadasDe("POST", "/session")[0]!.body).toMatchObject({ agentId: "ag-cliente-a" })
    })
    primeiro.unmount()

    estado.chamadas.length = 0
    renderizarComAgente("ag-cliente-b")
    await enviarMensagem("ola B")
    await waitFor(() => {
      expect(chamadasDe("POST", "/session")[0]!.body).toMatchObject({ agentId: "ag-cliente-b" })
    })
    expect(chamadasDe("POST", "/chat/send")[0]!.body).toMatchObject({ agentId: "ag-cliente-b" })
  })

  it("reaproveita o visitorKey por agente e isola entre agentes", async () => {
    const chaveA1 = obterVisitorKey("ag-x")
    expect(obterVisitorKey("ag-x")).toBe(chaveA1)
    expect(obterVisitorKey("ag-y")).not.toBe(chaveA1)
    expect(window.localStorage.getItem("vitrine.agente.ag-x.visitorKey")).toBe(chaveA1)
  })

  it("sem agentId na rota mostra link inválido e não chama nada", () => {
    render(
      <BibliotecaThemeProvider>
        <MemoryRouter initialEntries={["/outra-rota"]}>
          <Routes>
            <Route path="/outra-rota" element={<AgentePublica />} />
          </Routes>
        </MemoryRouter>
      </BibliotecaThemeProvider>,
    )
    expect(screen.getByTestId("agente-invalido")).toBeInTheDocument()
    expect(screen.queryByTestId("agent-chat-root")).not.toBeInTheDocument()
    expect(estado.chamadas).toHaveLength(0)
  })
})

describe("AgentePublica — identidade da IA no chat (subtarefa 5)", () => {
  it("busca a identidade pública sem autenticação ao montar", async () => {
    renderizarComAgente("ag-ident-1")
    await screen.findByTestId("agent-chat-root")

    const chamada = chamadasDe("GET", "/vitrine/agente/")[0]!
    expect(chamada.path).toBe("/vitrine/agente/ag-ident-1/identidade")
    expect(chamada.auth).toBe("none")
  })

  it("mostra loading e só monta o chat após carregar a identidade", async () => {
    let resolver!: (valor: unknown) => void
    estado.identidadePromise = new Promise((resolve) => {
      resolver = resolve
    })
    renderizarComAgente("ag-lento")

    expect(screen.getByTestId("agente-carregando")).toBeInTheDocument()
    expect(screen.queryByTestId("agent-chat-root")).not.toBeInTheDocument()

    resolver({ nome: "Rapidinha", fotoDataUrl: null })
    expect(await screen.findByTestId("agent-chat-root")).toBeInTheDocument()
    expect(screen.getByText("Rapidinha")).toBeInTheDocument()
    expect(screen.queryByTestId("agente-carregando")).not.toBeInTheDocument()
  })

  it("header exibe o nome escolhido pelo cliente em vez do rótulo genérico", async () => {
    estado.identidade = { nome: "Isabela", fotoDataUrl: null }
    renderizarComAgente("ag-nome")

    expect(await screen.findByText("Isabela")).toBeInTheDocument()
    expect(screen.queryByText("Atendente Virtual")).not.toBeInTheDocument()
    // Sem foto configurada, nenhum <img> de avatar é renderizado.
    expect(
      document.querySelector('[data-testid="pagina-agente"] img'),
    ).toBeNull()
  })

  it("avatar renderiza a foto configurada (data URL) junto do nome", async () => {
    estado.identidade = {
      nome: "Isabela",
      fotoDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
    }
    renderizarComAgente("ag-foto")

    const img = (await screen.findByAltText("Isabela")) as HTMLImageElement
    expect(img.tagName).toBe("IMG")
    expect(img.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==")
  })

  it("nome null mantém o rótulo genérico sem quebrar o chat", async () => {
    estado.identidade = { nome: null, fotoDataUrl: null }
    renderizarComAgente("ag-sem-nome")

    expect(await screen.findByTestId("agent-chat-root")).toBeInTheDocument()
    expect(screen.getByText("Atendente Virtual")).toBeInTheDocument()
  })

  it("endpoint de identidade indisponível cai no fallback e o chat segue", async () => {
    estado.identidade = "erro"
    renderizarComAgente("ag-erro")

    expect(await screen.findByTestId("agent-chat-root")).toBeInTheDocument()
    expect(screen.getByText("Atendente Virtual")).toBeInTheDocument()
    expect(
      document.querySelector('[data-testid="pagina-agente"] img'),
    ).toBeNull()

    // A conversa continua funcionando mesmo sem identidade.
    await enviarMensagem("mesmo sem nome?")
    await waitFor(() => {
      expect(chamadasDe("POST", "/chat/send").length).toBe(1)
    })
  })
})
