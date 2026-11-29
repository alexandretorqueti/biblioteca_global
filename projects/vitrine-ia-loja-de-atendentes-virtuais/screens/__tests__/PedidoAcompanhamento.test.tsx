// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import type { VitrinePedidoAcompanhamento } from "@biblioteca-global/shared"
import PedidoAcompanhamento, {
  formatarBytes,
  formatarDataHora,
} from "../PedidoAcompanhamento"

const TOKEN = "0123456789abcdef".repeat(4)

const estado = vi.hoisted(() => ({
  chamadas: [] as string[],
  checkoutsCriados: [] as string[],
  erro: null as { status: number; code: string; message: string } | null,
  resposta: null as unknown,
  respostaCheckout: {
    checkoutUrl: "https://sandbox.mercadopago.com.br/checkout/v2/payment?pref_id=teste",
    status: "aguardando_pagamento" as const,
  },
  erroCheckout: null as { status: number; code: string; message: string } | null,
}))

vi.mock("../../../../apps/web/src/hooks/useApi", () => {
  let bundle: { http: { request: (method: string, path: string) => Promise<unknown> } } | null =
    null
  const request = async (method: string, path: string): Promise<unknown> => {
    estado.chamadas.push(`${method} ${path}`)
    if (method === "POST" && path.startsWith("/vitrine/pedidos/") && path.endsWith("/checkout")) {
      const token = decodeURIComponent(path.replace("/vitrine/pedidos/", "").replace("/checkout", ""))
      estado.checkoutsCriados.push(token)
      if (estado.erroCheckout) {
        const { ApiClientError } = await import("@biblioteca-global/api-client")
        throw new ApiClientError(estado.erroCheckout.status, estado.erroCheckout.code, estado.erroCheckout.message)
      }
      return estado.respostaCheckout
    }
    if (estado.erro) {
      const { ApiClientError } = await import("@biblioteca-global/api-client")
      throw new ApiClientError(estado.erro.status, estado.erro.code, estado.erro.message)
    }
    return estado.resposta
  }
  return {
    // Bundle estável como no app real (useApi devolve contexto memoizado) —
    // evita re-render em cascata/requisições duplicadas nos testes.
    useApi: () => (bundle ??= { http: { request } }),
  }
})

const PEDIDO: VitrinePedidoAcompanhamento = {
  nomeNegocio: "Padaria do Bairro",
  nomeContato: "Ana Souza",
  email: "ana@padaria.test",
  telefone: "(11) 99999-8888",
  informacoesNegocio: null,
  planoNome: "Plano Gama",
  ciclo: "mensal",
  status: "criado",
  criadoEm: "2026-11-28T12:00:00.000Z",
  documentos: [
    { nomeOriginal: "faq.pdf", tipoConteudo: "pdf", tamanhoBytes: 1234 },
    { nomeOriginal: null, tipoConteudo: "texto_livre", tamanhoBytes: 42 },
  ],
}

function renderizar(token = TOKEN) {
  return render(
    <BibliotecaThemeProvider>
      <MemoryRouter initialEntries={[`/vitrine-ia/pedido/${token}`]}>
        <Routes>
          <Route path="/vitrine-ia/pedido/:token" element={<PedidoAcompanhamento />} />
        </Routes>
      </MemoryRouter>
    </BibliotecaThemeProvider>,
  )
}

beforeEach(() => {
  estado.chamadas.length = 0
  estado.checkoutsCriados.length = 0
  estado.erro = null
  estado.resposta = PEDIDO
  estado.respostaCheckout = {
    checkoutUrl: "https://sandbox.mercadopago.com.br/checkout/v2/payment?pref_id=teste",
    status: "aguardando_pagamento" as const,
  }
  estado.erroCheckout = null
})

describe("PedidoAcompanhamento — botão de pagamento", () => {
  it("exibe 'Pagar agora' para status 'criado'", async () => {
    estado.resposta = { ...PEDIDO, status: "criado" }
    renderizar()
    expect(await screen.findByTestId("chip-status")).toHaveTextContent("Pedido recebido")
    const botao = await screen.findByTestId("botao-pagar-agora")
    expect(botao).toBeInTheDocument()
    expect(botao).toHaveTextContent("Pagar agora")
  })

  it("exibe 'Retomar pagamento' para status 'aguardando_pagamento'", async () => {
    estado.resposta = { ...PEDIDO, status: "aguardando_pagamento" }
    renderizar()
    expect(await screen.findByTestId("chip-status")).toHaveTextContent("Aguardando pagamento")
    const botao = await screen.findByTestId("botao-pagar-agora")
    expect(botao).toBeInTheDocument()
    expect(botao).toHaveTextContent("Retomar pagamento")
  })

  it("não exibe botão de pagamento para status 'pago'", async () => {
    estado.resposta = { ...PEDIDO, status: "pago" }
    renderizar()
    expect(await screen.findByTestId("chip-status")).toHaveTextContent("Pagamento confirmado")
    expect(screen.queryByTestId("botao-pagar-agora")).not.toBeInTheDocument()
  })

  it("não exibe botão de pagamento para status 'provisionando'", async () => {
    estado.resposta = { ...PEDIDO, status: "provisionando" }
    renderizar()
    expect(await screen.findByTestId("chip-status")).toHaveTextContent("Provisionando seu atendente")
    expect(screen.queryByTestId("botao-pagar-agora")).not.toBeInTheDocument()
  })

  it("não exibe botão de pagamento para status 'entregue'", async () => {
    estado.resposta = { ...PEDIDO, status: "entregue" }
    renderizar()
    expect(await screen.findByTestId("chip-status")).toHaveTextContent("Atendente entregue")
    expect(screen.queryByTestId("botao-pagar-agora")).not.toBeInTheDocument()
  })

  it("não exibe botão de pagamento para status 'falha'", async () => {
    estado.resposta = { ...PEDIDO, status: "falha" }
    renderizar()
    expect(await screen.findByTestId("chip-status")).toHaveTextContent("Falha no processamento")
    expect(screen.queryByTestId("botao-pagar-agora")).not.toBeInTheDocument()
  })

  it("clica em 'Pagar agora', cria checkout e redireciona para o URL do MP", async () => {
    estado.resposta = { ...PEDIDO, status: "criado" }

    // Mock window.location.assign antes de renderizar.
    let urlRedirecionada: string | null = null
    vi.stubGlobal("location", { ...window.location, assign: (url: string) => { urlRedirecionada = url } })

    try {
      renderizar()
      expect(await screen.findByTestId("chip-status")).toHaveTextContent("Pedido recebido")

      await userEvent.click(screen.getByTestId("botao-pagar-agora"))
      expect(estado.checkoutsCriados).toEqual([TOKEN])
      expect(urlRedirecionada).toBe(
        "https://sandbox.mercadopago.com.br/checkout/v2/payment?pref_id=teste",
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("erro no checkout (409) exibe mensagem clara sem quebrar a tela", async () => {
    estado.resposta = { ...PEDIDO, status: "criado" }
    estado.erroCheckout = {
      status: 409,
      code: "CONFLICT",
      message: "Checkout já existe para este pedido.",
    }
    renderizar()
    expect(await screen.findByTestId("chip-status")).toHaveTextContent("Pedido recebido")

    await userEvent.click(screen.getByTestId("botao-pagar-agora"))
    expect(estado.checkoutsCriados).toEqual([TOKEN])
    const erro = await screen.findByTestId("erro-checkout")
    expect(erro).toBeInTheDocument()
    expect(erro).toHaveTextContent("Já existe um checkout em andamento")
  })

  it("erro no checkout (rede) exibe mensagem clara sem quebrar a tela", async () => {
    estado.resposta = { ...PEDIDO, status: "criado" }
    estado.erroCheckout = {
      status: 503,
      code: "HTTP_503",
      message: "Serviço indisponível.",
    }
    renderizar()
    expect(await screen.findByTestId("chip-status")).toHaveTextContent("Pedido recebido")

    await userEvent.click(screen.getByTestId("botao-pagar-agora"))
    const erro = await screen.findByTestId("erro-checkout")
    expect(erro).toBeInTheDocument()
    expect(erro).toHaveTextContent("Não foi possível iniciar o pagamento agora")
  })
})

describe("PedidoAcompanhamento", () => {
  it("carrega pelo token e exibe status, plano e documentos do próprio pedido", async () => {
    renderizar()
    expect(screen.getByTestId("acompanhamento-loading")).toBeInTheDocument()

    expect(await screen.findByTestId("chip-status")).toHaveTextContent("Pedido recebido")
    expect(estado.chamadas).toEqual(["GET /vitrine/pedidos/" + TOKEN])
    expect(screen.getByText("Padaria do Bairro")).toBeInTheDocument()
    expect(screen.getByText(/Plano Gama/)).toBeInTheDocument()
    expect(screen.getByText(/28 de novembro de 2026/)).toBeInTheDocument()

    const lista = screen.getByTestId("lista-documentos")
    expect(lista).toHaveTextContent("faq.pdf")
    expect(lista).toHaveTextContent("1,2 KB")
    expect(lista).toHaveTextContent("Texto livre enviado no formulário")
    expect(lista).toHaveTextContent("42 B")
  })

  it("404 vira mensagem clara de link inválido, sem dado inventado", async () => {
    estado.erro = { status: 404, code: "NOT_FOUND", message: "Pedido não encontrado." }
    renderizar(TOKEN)
    expect(await screen.findByTestId("acompanhamento-invalido")).toBeInTheDocument()
    expect(screen.queryByTestId("chip-status")).not.toBeInTheDocument()
  })

  it("falha de rede tem estado de erro honesto com nova tentativa", async () => {
    estado.erro = { status: 500, code: "INTERNAL_ERROR", message: "Erro" }
    renderizar()
    expect(await screen.findByTestId("acompanhamento-erro")).toBeInTheDocument()

    estado.erro = null
    await userEvent.click(screen.getByTestId("botao-tentar-de-novo"))
    expect(await screen.findByTestId("chip-status")).toHaveTextContent("Pedido recebido")
    expect(estado.chamadas).toHaveLength(2)
  })

  it("pedido sem documentos exibe aviso próprio e informações completas", async () => {
    estado.resposta = {
      ...PEDIDO,
      status: "aguardando_pagamento",
      informacoesNegocio: "Entregamos na região central.",
      documentos: [],
    }
    renderizar()
    expect(await screen.findByTestId("chip-status")).toHaveTextContent("Aguardando pagamento")
    expect(screen.queryByTestId("acompanhamento-erro")).toBeNull()
    expect(screen.getByTestId("documentos-vazio")).toBeInTheDocument()
    expect(screen.getByTestId("bloco-informacoes")).toHaveTextContent(
      "Entregamos na região central.",
    )
  })

  it("resposta fora do contrato vira estado de erro (nunca dado inventado)", async () => {
    estado.resposta = { ...PEDIDO, linkAgente: "https://agente.example" }
    renderizar()
    expect(await screen.findByTestId("acompanhamento-erro")).toBeInTheDocument()
  })
})

describe("helpers de PedidoAcompanhamento", () => {
  it("formatarDataHora traduz ISO pt-BR e preserva string inválida", () => {
    expect(formatarDataHora("2026-11-28T12:00:00.000Z")).toContain("28 de novembro de 2026")
    expect(formatarDataHora("não-é-data")).toBe("não-é-data")
  })

  it("formatarBytes cobre B/KB/MB e null sem inventar valor", () => {
    expect(formatarBytes(512)).toBe("512 B")
    expect(formatarBytes(1234)).toBe("1,2 KB")
    expect(formatarBytes(3 * 1024 * 1024)).toBe("3 MB")
    expect(formatarBytes(null)).toBe("—")
  })
})

describe("PedidoAcompanhamento — entregas do status 'entregue' (subtarefa 3)", () => {
  const LINK = "https://vitrine.example.com/vitrine-ia/agente/ag-entregue-9"
  const SCRIPT = [
    "<script>",
    "  (function () {",
    `    var src = ${JSON.stringify(LINK)};`,
    "    var iframe = document.createElement('iframe');",
    "    iframe.src = src;",
    "  })();",
    "</script>",
  ].join("\n")

  function stubClipboard(writeText: (texto: string) => Promise<void>) {
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
  }

  it("status 'entregue' exibe link definitivo apontando para o linkAgente", async () => {
    estado.resposta = { ...PEDIDO, status: "entregue", linkAgente: LINK, scriptEmbed: SCRIPT }
    renderizar()
    expect(await screen.findByTestId("chip-status")).toHaveTextContent("Atendente entregue")
    const bloco = await screen.findByTestId("bloco-entrega")
    expect(bloco).toBeInTheDocument()
    const botao = screen.getByTestId("botao-acessar-agente")
    expect(botao).toHaveTextContent("Acessar meu atendente")
    expect(botao.closest("a")).toHaveAttribute("href", LINK)
  })

  it("exibe o scriptEmbed em bloco de código — iframe do próprio linkAcesso", async () => {
    estado.resposta = { ...PEDIDO, status: "entregue", linkAgente: LINK, scriptEmbed: SCRIPT }
    renderizar()
    const scriptBloco = await screen.findByTestId("bloco-script-embed")
    expect(scriptBloco).toHaveTextContent("iframe.src = src")
    // A entrega é coerente: o script referencia exatamente o link entregue.
    expect(scriptBloco.textContent).toContain(LINK)
  })

  it("botão copiar envia o script exato ao clipboard e confirma", async () => {
    const writeText = vi.fn(async () => {})
    stubClipboard(writeText)
    estado.resposta = { ...PEDIDO, status: "entregue", linkAgente: LINK, scriptEmbed: SCRIPT }
    renderizar()
    await screen.findByTestId("bloco-script-embed")
    await userEvent.click(screen.getByTestId("botao-copiar-script"))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(SCRIPT))
    expect(await screen.findByTestId("botao-copiar-script")).toHaveTextContent("Copiado!")
  })

  it("clipboard indisponível orienta cópia manual sem esconder o código", async () => {
    stubClipboard(async () => {
      throw new Error("clipboard negado")
    })
    estado.resposta = { ...PEDIDO, status: "entregue", linkAgente: LINK, scriptEmbed: SCRIPT }
    renderizar()
    await screen.findByTestId("bloco-script-embed")
    await userEvent.click(screen.getByTestId("botao-copiar-script"))
    expect(await screen.findByTestId("aviso-copia-manual")).toBeInTheDocument()
    expect(screen.getByTestId("bloco-script-embed")).toHaveTextContent("iframe.src = src")
  })

  it("'entregue' sem scriptEmbed mostra só o link (campo opcional do contrato)", async () => {
    estado.resposta = { ...PEDIDO, status: "entregue", linkAgente: LINK }
    renderizar()
    expect(await screen.findByTestId("botao-acessar-agente")).toBeInTheDocument()
    expect(screen.queryByTestId("bloco-script-embed")).not.toBeInTheDocument()
  })

  it.each(["criado", "aguardando_pagamento", "pago", "provisionando", "falha"] as const)(
    "status '%s' não expõe bloco de entrega",
    async (status) => {
      estado.resposta = { ...PEDIDO, status }
      renderizar()
      expect(await screen.findByTestId("chip-status")).toBeInTheDocument()
      expect(screen.queryByTestId("bloco-entrega")).not.toBeInTheDocument()
      expect(screen.queryByTestId("botao-acessar-agente")).not.toBeInTheDocument()
    },
  )

  it("linkAgente em status não-entregue é rejeitado pelo contrato (estado de erro)", async () => {
    estado.resposta = { ...PEDIDO, status: "pago", linkAgente: LINK }
    renderizar()
    expect(await screen.findByTestId("acompanhamento-erro")).toBeInTheDocument()
  })
})
