// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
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
  // «Minha assinatura» (tarefa 1268/S9 — R8): cancelamento tokenizado (S7)
  cancelamentos: [] as string[],
  respostaCancelar: null as unknown,
  erroCancelar: null as { status: number; code: string; message: string } | null,
  /** Simula rejeição de transporte (TypeError de fetch) no cancelamento. */
  erroCancelarTransporte: false,
  // WhatsApp (macro #10, posição 8/11 — subtarefa 2)
  whatsapp: null as unknown,
  filaWhatsapp: [] as unknown[],
  erroWhatsapp: null as { status: number; code: string; message: string } | null,
  qrResposta: null as unknown,
  erroQr: null as { status: number; code: string; message: string } | null,
  /** Simula erro fabricado por OUTRA cópia do módulo (instanceof cru falha). */
  erroQrForaDaClasse: null as { status: number; code: string; message: string } | null,
  /** Simula rejeição de transporte (TypeError de fetch). */
  erroQrTransporte: false,
  alcancesEnviados: [] as unknown[],
  erroAlcance: null as { status: number; code: string; message: string } | null,
}))

vi.mock("../../../../apps/web/src/hooks/useApi", () => {
  let bundle: {
    http: {
      request: (method: string, path: string, opts?: { body?: unknown }) => Promise<unknown>
    }
  } | null = null
  const request = async (
    method: string,
    path: string,
    opts?: { body?: unknown },
  ): Promise<unknown> => {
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
    // Cancelamento da assinatura (tarefa 1268/S9 — rota tokenizada do S7).
    const rotaCancelar = path.match(/^\/vitrine\/pedidos\/([^/]+)\/assinatura\/cancelar$/)
    if (method === "POST" && rotaCancelar) {
      estado.cancelamentos.push(decodeURIComponent(rotaCancelar[1]!))
      if (estado.erroCancelarTransporte) {
        throw new TypeError("Failed to fetch")
      }
      if (estado.erroCancelar) {
        const { ApiClientError } = await import("@biblioteca-global/api-client")
        throw new ApiClientError(estado.erroCancelar.status, estado.erroCancelar.code, estado.erroCancelar.message)
      }
      return estado.respostaCancelar
    }
    // Superfície WhatsApp do acompanhamento: GET .../whatsapp (poll),
    // POST .../whatsapp/qr (gerar/regerar) e PUT .../whatsapp/alcance.
    const rotaWhatsapp = path.match(/^\/vitrine\/pedidos\/([^/]+)\/whatsapp(\/qr|\/alcance)?$/)
    if (rotaWhatsapp) {
      const sufixo = rotaWhatsapp[2]
      if (sufixo === "/qr" && method === "POST") {
        if (estado.erroQrForaDaClasse) {
          // Instância de uma «segunda cópia» da classe: mesmo name/status/code,
          // protótipo diferente → `instanceof ApiClientError` cru devolveria
          // false (bug do texto «Verifique sua internet» para 5xx do servidor).
          const c = estado.erroQrForaDaClasse
          throw Object.assign(new Error(c.message), {
            name: "ApiClientError",
            status: c.status,
            code: c.code,
          })
        }
        if (estado.erroQrTransporte) {
          throw new TypeError("Failed to fetch")
        }
        if (estado.erroQr) {
          const { ApiClientError } = await import("@biblioteca-global/api-client")
          throw new ApiClientError(estado.erroQr.status, estado.erroQr.code, estado.erroQr.message)
        }
        return estado.qrResposta
      }
      if (sufixo === "/alcance" && method === "PUT") {
        estado.alcancesEnviados.push(opts?.body)
        if (estado.erroAlcance) {
          const { ApiClientError } = await import("@biblioteca-global/api-client")
          throw new ApiClientError(
            estado.erroAlcance.status,
            estado.erroAlcance.code,
            estado.erroAlcance.message,
          )
        }
        const corpo = opts?.body as {
          alcance: "todos" | "whitelist" | "lista_negra"
          numerosPermitidos?: string[]
          numerosBloqueados?: string[]
        }
        // Eco espelhando o backend: cada modo carrega só a própria lista.
        return {
          alcance: corpo.alcance,
          numerosPermitidos: corpo.numerosPermitidos ?? null,
          numerosBloqueados: corpo.numerosBloqueados ?? null,
        }
      }
      if (!sufixo && method === "GET") {
        if (estado.erroWhatsapp) {
          const { ApiClientError } = await import("@biblioteca-global/api-client")
          throw new ApiClientError(
            estado.erroWhatsapp.status,
            estado.erroWhatsapp.code,
            estado.erroWhatsapp.message,
          )
        }
        if (estado.filaWhatsapp.length > 0) return estado.filaWhatsapp.shift()
        return estado.whatsapp
      }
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

// ── Helpers da seção WhatsApp (macro #10, posição 8/11 — subtarefa 2) ──────
const QR_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="
const LINK_ENTREGUE = "https://vitrine.example.com/vitrine-ia/agente/ag-whatsapp-1"

/** Resposta de poll dentro do contrato strict; sobrescreva o que interessar. */
function pollWhatsapp(
  parcial: Partial<{
    statusPareamento: "pendente" | "qr_gerado" | "pareado" | "expirado"
    qr: string | null
    expiresAt: string | null
    alcance: "todos" | "whitelist" | "lista_negra"
    numerosPermitidos: string[] | null
    numerosBloqueados: string[] | null
  }> = {},
) {
  return {
    statusPareamento: "pendente" as const,
    qr: null as string | null,
    expiresAt: null as string | null,
    alcance: "todos" as const,
    numerosPermitidos: null as string[] | null,
    numerosBloqueados: null as string[] | null,
    ...parcial,
  }
}

/** Pedido 'entregue' com linkAgente — a condição de exibição da seção. */
function pedidoEntregue() {
  estado.resposta = {
    ...PEDIDO,
    status: "entregue",
    linkAgente: LINK_ENTREGUE,
  }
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
  estado.cancelamentos.length = 0
  estado.respostaCancelar = {
    statusAssinatura: "cancelada" as const,
    assinaturaCanceladaEm: "2026-12-11T10:00:00.000Z",
    mensagem:
      "Assinatura cancelada. As próximas cobranças estão encerradas. " +
      "Pagamentos já confirmados não são estornados e continuam válidos até o fim do ciclo pago.",
  }
  estado.erroCancelar = null
  estado.erroCancelarTransporte = false
  estado.whatsapp = pollWhatsapp()
  estado.filaWhatsapp.length = 0
  estado.erroWhatsapp = null
  estado.qrResposta = {
    qr: QR_DATA_URL,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }
  estado.erroQr = null
  estado.erroQrForaDaClasse = null
  estado.erroQrTransporte = false
  estado.alcancesEnviados.length = 0
  estado.erroAlcance = null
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

// ── Seção WhatsApp (macro #10, posição 8/11 — subtarefa 2) ─────────────────

describe("PedidoAcompanhamento — seção WhatsApp (pareamento QR e alcance)", () => {
  const chamadasWhatsappGet = () =>
    estado.chamadas.filter((c) => c === `GET /vitrine/pedidos/${TOKEN}/whatsapp`).length

  /** Avança o relógio fake drenando microtasks (poll/expiration). */
  async function avancar(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  }

  /** Drena o GET de carga inicial antes de interagir com o editor. */
  async function esperarCargaInicial() {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    })
  }

  it("não renderiza a seção sem agente entregue (scriptEmbed isolado)", async () => {
    estado.resposta = { ...PEDIDO, status: "entregue", scriptEmbed: "<script>x</script>" }
    renderizar()
    await screen.findByTestId("bloco-script-embed")
    expect(screen.queryByTestId("secao-whatsapp")).not.toBeInTheDocument()
    expect(estado.chamadas.filter((c) => c.includes("/whatsapp"))).toEqual([])
  })

  it("carga inicial reflete o estado do contrato (chip e radio do alcance)", async () => {
    pedidoEntregue()
    estado.whatsapp = pollWhatsapp({
      statusPareamento: "pareado",
      alcance: "whitelist",
      numerosPermitidos: ["+5511999998888"],
    })
    renderizar()
    expect(await screen.findByText("WhatsApp pareado")).toBeInTheDocument()
    expect(estado.chamadas).toContain(`GET /vitrine/pedidos/${TOKEN}/whatsapp`)
    expect(screen.getByLabelText("Somente minha lista")).toBeChecked()
    expect(screen.getByTestId("lista-numeros")).toHaveTextContent("+5511999998888")
  })

  it("gerar QR: POST, imagem data URL com aviso de validade e chip qr_gerado", async () => {
    pedidoEntregue()
    renderizar()
    await esperarCargaInicial()
    await userEvent.click(screen.getByTestId("botao-gerar-qr"))
    const img = await screen.findByTestId("imagem-qr")
    expect(img).toHaveAttribute("src", QR_DATA_URL)
    expect(screen.getByTestId("chip-whatsapp")).toHaveTextContent("QR gerado")
    expect(screen.getByTestId("aviso-validade-qr")).toHaveTextContent("expira em")
    expect(estado.chamadas).toContain(`POST /vitrine/pedidos/${TOKEN}/whatsapp/qr`)
  })

  it("poll transiciona para 'pareado' e para no estado terminal", async () => {
    vi.useFakeTimers()
    try {
      pedidoEntregue()
      estado.whatsapp = pollWhatsapp({
        statusPareamento: "qr_gerado",
        qr: QR_DATA_URL,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      })
      renderizar()
      await avancar(0)
      expect(screen.getByTestId("imagem-qr")).toBeInTheDocument()
      expect(chamadasWhatsappGet()).toBe(1)

      estado.whatsapp = pollWhatsapp({ statusPareamento: "pareado" })
      await avancar(3_000)
      expect(screen.getByTestId("chip-whatsapp")).toHaveTextContent("WhatsApp pareado")
      expect(screen.queryByTestId("imagem-qr")).not.toBeInTheDocument()

      const aposTerminal = estado.chamadas.length
      await avancar(60_000)
      expect(estado.chamadas.length).toBe(aposTerminal)
    } finally {
      vi.useRealTimers()
    }
  })

  it("expiração local do expiresAt vira 'expirado' sem requisição extra", async () => {
    vi.useFakeTimers()
    try {
      pedidoEntregue()
      estado.whatsapp = pollWhatsapp({
        statusPareamento: "qr_gerado",
        qr: QR_DATA_URL,
        expiresAt: new Date(Date.now() + 1_000).toISOString(),
      })
      renderizar()
      await avancar(0)
      expect(screen.getByTestId("imagem-qr")).toBeInTheDocument()
      const getsAntes = chamadasWhatsappGet()

      await avancar(3_000)
      expect(screen.getByTestId("chip-whatsapp")).toHaveTextContent("QR expirado")
      expect(screen.getByTestId("botao-regerar-qr")).toBeInTheDocument()
      expect(chamadasWhatsappGet()).toBe(getsAntes)
    } finally {
      vi.useRealTimers()
    }
  })

  it("QR expirado pelo servidor: 'Regerar QR' obtém QR novo e retoma o poll", async () => {
    pedidoEntregue()
    estado.whatsapp = pollWhatsapp({ statusPareamento: "expirado" })
    renderizar()
    expect(await screen.findByText("QR expirado")).toBeInTheDocument()
    expect(screen.queryByTestId("botao-gerar-qr")).not.toBeInTheDocument()

    await userEvent.click(screen.getByTestId("botao-regerar-qr"))
    const img = await screen.findByTestId("imagem-qr")
    expect(img).toHaveAttribute("src", QR_DATA_URL)
    expect(screen.getByTestId("chip-whatsapp")).toHaveTextContent("QR gerado")
    expect(estado.chamadas.filter((c) => c === `POST /vitrine/pedidos/${TOKEN}/whatsapp/qr`)).toHaveLength(1)
  })

  it("409 na geração (já pareado) mostra o motivo e sincroniza com 'pareado'", async () => {
    pedidoEntregue()
    estado.erroQr = {
      status: 409,
      code: "CONFLICT",
      message: "O WhatsApp deste atendente já está pareado — gerar um novo QR desligaria o número ativo.",
    }
    renderizar()
    await esperarCargaInicial()
    estado.filaWhatsapp = [pollWhatsapp({ statusPareamento: "pareado" })]
    await userEvent.click(screen.getByTestId("botao-gerar-qr"))
    expect(await screen.findByTestId("erro-qr")).toHaveTextContent("já está pareado")
    expect(await screen.findByTestId("chip-whatsapp")).toHaveTextContent("WhatsApp pareado")
  })

  it("502 (inclusive instância de 'outra cópia' da classe) nunca mostra 'Verifique sua internet'", async () => {
    pedidoEntregue()
    estado.erroQrForaDaClasse = {
      status: 502,
      code: "HTTP_502",
      message: "Bad gateway",
    }
    renderizar()
    await esperarCargaInicial()
    await userEvent.click(screen.getByTestId("botao-gerar-qr"))
    const erro = await screen.findByTestId("erro-qr")
    expect(erro).toHaveTextContent("Não foi possível gerar o QR agora (502)")
    expect(erro.textContent).not.toContain("Verifique sua internet")
    expect(screen.queryByText(/Verifique sua internet/)).not.toBeInTheDocument()
  })

  it("só rejeição de transporte (TypeError de fetch) produz 'Verifique sua internet'", async () => {
    pedidoEntregue()
    estado.erroQrTransporte = true
    renderizar()
    await esperarCargaInicial()
    await userEvent.click(screen.getByTestId("botao-gerar-qr"))
    expect(await screen.findByTestId("erro-qr")).toHaveTextContent(
      "Erro de conexão ao gerar o QR. Verifique sua internet e tente novamente.",
    )
  })

  it("poll fora do contrato vira aviso honesto com nova tentativa", async () => {
    pedidoEntregue()
    estado.whatsapp = { statusPareamento: "inalcancavel" }
    renderizar()
    expect(await screen.findByTestId("aviso-poll-whatsapp")).toBeInTheDocument()

    estado.whatsapp = pollWhatsapp({ statusPareamento: "pendente" })
    await userEvent.click(screen.getByTestId("botao-recarregar-whatsapp"))
    expect(await screen.findByTestId("chip-whatsapp")).toHaveTextContent("Aguardando pareamento")
    expect(screen.queryByTestId("aviso-poll-whatsapp")).not.toBeInTheDocument()
  })

  it("whitelist: máscara E.164, remoção e envio do body strict com sucesso", async () => {
    pedidoEntregue()
    renderizar()
    await esperarCargaInicial()

    await userEvent.click(screen.getByLabelText("Somente minha lista"))
    const campo = screen.getByTestId("campo-numero")
    await userEvent.type(campo, "11999998888")
    expect(campo).toHaveValue("+55 (11) 99999-8888")
    await userEvent.click(screen.getByTestId("botao-adicionar-numero"))
    await userEvent.type(campo, "21988887777")
    await userEvent.click(screen.getByTestId("botao-adicionar-numero"))
    expect(screen.getByTestId("lista-numeros")).toHaveTextContent("+5511999998888")
    expect(screen.getByTestId("lista-numeros")).toHaveTextContent("+5521988887777")

    // Remove o segundo número pelo ícone de exclusão do chip (svg clicável).
    const chip = screen.getByTestId("chip-numero-+5521988887777")
    const iconeRemover = chip.querySelector("svg")
    expect(iconeRemover).not.toBeNull()
    fireEvent.click(iconeRemover as Element)
    await waitFor(() =>
      expect(screen.queryByTestId("chip-numero-+5521988887777")).not.toBeInTheDocument(),
    )

    await userEvent.click(screen.getByTestId("botao-salvar-alcance"))
    await waitFor(() => expect(estado.alcancesEnviados).toHaveLength(1))
    expect(estado.alcancesEnviados[0]).toEqual({
      alcance: "whitelist",
      numerosPermitidos: ["+5511999998888"],
    })
    expect(await screen.findByTestId("sucesso-alcance")).toBeInTheDocument()
  })

  it("whitelist sem números é recusada: erro claro e nenhuma requisição", async () => {
    pedidoEntregue()
    renderizar()
    await esperarCargaInicial()

    await userEvent.click(screen.getByLabelText("Somente minha lista"))
    await userEvent.click(screen.getByTestId("botao-salvar-alcance"))
    expect(await screen.findByTestId("erro-alcance")).toHaveTextContent("ao menos um número")
    expect(estado.alcancesEnviados).toEqual([])
  })

  it("número inválido não entra na lista", async () => {
    pedidoEntregue()
    renderizar()
    await esperarCargaInicial()

    await userEvent.click(screen.getByLabelText("Somente minha lista"))
    await userEvent.type(screen.getByTestId("campo-numero"), "12")
    await userEvent.click(screen.getByTestId("botao-adicionar-numero"))
    expect(await screen.findByTestId("erro-adicionar-numero")).toHaveTextContent("Número incompleto")
    expect(screen.queryByTestId("lista-numeros")).not.toBeInTheDocument()
  })

  it("400 do backend é espelhado com a mensagem do servidor", async () => {
    pedidoEntregue()
    estado.erroAlcance = {
      status: 400,
      code: "BAD_REQUEST",
      message: "Configuração de alcance inválida",
    }
    renderizar()
    await esperarCargaInicial()

    await userEvent.click(screen.getByLabelText("Somente minha lista"))
    await userEvent.type(screen.getByTestId("campo-numero"), "11999998888")
    await userEvent.click(screen.getByTestId("botao-adicionar-numero"))
    await userEvent.click(screen.getByTestId("botao-salvar-alcance"))
    expect(await screen.findByTestId("erro-alcance")).toHaveTextContent(
      "Configuração de alcance inválida",
    )
    expect(estado.alcancesEnviados).toHaveLength(1)
  })

  it("whitelist duplicada é recusada localmente", async () => {
    pedidoEntregue()
    estado.whatsapp = pollWhatsapp({
      alcance: "whitelist",
      numerosPermitidos: ["+5511999998888"],
    })
    renderizar()
    await screen.findByTestId("lista-numeros")
    await userEvent.type(screen.getByTestId("campo-numero"), "11999998888")
    await userEvent.click(screen.getByTestId("botao-adicionar-numero"))
    expect(await screen.findByTestId("erro-adicionar-numero")).toHaveTextContent("já está na lista")
  })

  it("lista negra: três modos no grupo, editor próprio e body strict no PUT", async () => {
    pedidoEntregue()
    renderizar()
    await esperarCargaInicial()

    // Os três rádios convivem (contrato shared dos três modos).
    expect(screen.getByLabelText("Todos os números")).toBeInTheDocument()
    expect(screen.getByLabelText("Somente minha lista")).toBeInTheDocument()
    expect(
      screen.getByLabelText("Lista negra (não responder a estes números)"),
    ).toBeInTheDocument()

    await userEvent.click(
      screen.getByLabelText("Lista negra (não responder a estes números)"),
    )
    expect(screen.getByTestId("editor-lista-negra")).toBeInTheDocument()
    await userEvent.type(screen.getByTestId("campo-numero"), "11999998888")
    await userEvent.click(screen.getByTestId("botao-adicionar-numero"))
    expect(screen.getByTestId("lista-bloqueados")).toHaveTextContent("+5511999998888")

    await userEvent.click(screen.getByTestId("botao-salvar-alcance"))
    await waitFor(() => expect(estado.alcancesEnviados).toHaveLength(1))
    expect(estado.alcancesEnviados[0]).toEqual({
      alcance: "lista_negra",
      numerosBloqueados: ["+5511999998888"],
    })
    expect(await screen.findByTestId("sucesso-alcance")).toBeInTheDocument()
    // A lista exibida é a persistida no eco da resposta.
    expect(screen.getByTestId("lista-bloqueados")).toHaveTextContent("+5511999998888")
  })

  it("lista negra sem números é recusada: erro claro e nenhuma requisição", async () => {
    pedidoEntregue()
    renderizar()
    await esperarCargaInicial()

    await userEvent.click(
      screen.getByLabelText("Lista negra (não responder a estes números)"),
    )
    await userEvent.click(screen.getByTestId("botao-salvar-alcance"))
    expect(await screen.findByTestId("erro-alcance")).toHaveTextContent(
      "ao menos um número bloqueado",
    )
    expect(estado.alcancesEnviados).toEqual([])
  })

  it("carga inicial com lista_negra persistida exibe o modo e os chips", async () => {
    pedidoEntregue()
    estado.whatsapp = pollWhatsapp({
      alcance: "lista_negra",
      numerosBloqueados: ["+5521988887777"],
    })
    renderizar()
    expect(await screen.findByTestId("lista-bloqueados")).toHaveTextContent("+5521988887777")
    expect(
      screen.getByLabelText("Lista negra (não responder a estes números)"),
    ).toBeChecked()
    // A whitelist local fica vazia — cada modo tem a própria lista em edição.
    expect(screen.queryByTestId("lista-numeros")).not.toBeInTheDocument()
  })

  it("número duplicado na lista negra é recusado localmente", async () => {
    pedidoEntregue()
    estado.whatsapp = pollWhatsapp({
      alcance: "lista_negra",
      numerosBloqueados: ["+5511999998888"],
    })
    renderizar()
    await screen.findByTestId("lista-bloqueados")
    await userEvent.type(screen.getByTestId("campo-numero"), "11999998888")
    await userEvent.click(screen.getByTestId("botao-adicionar-numero"))
    expect(await screen.findByTestId("erro-adicionar-numero")).toHaveTextContent("já está na lista")
  })
})

// ── «Minha assinatura» (tarefa 1268/S9 — R8): seção, aviso e cancelar ──────

describe("PedidoAcompanhamento — seção «Minha assinatura» (S9)", () => {
  /** Pedido 'entregue' com assinatura recorrente no contrato (S6/S9). */
  function pedidoAssinatura(parcial: Partial<VitrinePedidoAcompanhamento> = {}) {
    estado.resposta = {
      ...PEDIDO,
      status: "entregue",
      linkAgente: LINK_ENTREGUE,
      statusAssinatura: "ativa" as const,
      proximaCobranca: "2027-01-10T09:00:00.000Z",
      valorCicloCentavos: 49900,
      historicoCobrancas: [
        {
          instalamento: 1,
          referenciaMes: "2026-10",
          valorCentavos: 54900,
          dataPagamento: "2026-10-10T12:00:00.000Z",
          status: "aprovado" as const,
        },
        {
          instalamento: 2,
          referenciaMes: "2026-11",
          valorCentavos: 49900,
          dataPagamento: "2026-11-10T12:00:00.000Z",
          status: "aprovado" as const,
        },
      ],
      ...parcial,
    }
  }

  /** Abre o modal e avança até a 2ª etapa (a confirmação definitiva). */
  async function abrirConfirmacaoDupla() {
    fireEvent.click(await screen.findByTestId("botao-cancelar-assinatura"))
    const dialog = await screen.findByTestId("dialog-cancelar-assinatura")
    expect(dialog).toBeInTheDocument()
    // Dupla confirmação (R6): o botão definitivo NÃO existe na 1ª etapa.
    expect(screen.queryByTestId("botao-confirmar-cancelar")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("botao-avancar-cancelar"))
    expect(await screen.findByTestId("botao-confirmar-cancelar")).toBeInTheDocument()
    return dialog
  }

  it("pedido sem assinatura (legado/avulso) não exibe a seção nem o botão", async () => {
    renderizar()
    await screen.findByTestId("chip-status")
    expect(screen.queryByTestId("bloco-minha-assinatura")).not.toBeInTheDocument()
    expect(screen.queryByTestId("botao-cancelar-assinatura")).not.toBeInTheDocument()
  })

  it("ativa exibe chip, valor do ciclo, próxima cobrança e histórico em ordem", async () => {
    pedidoAssinatura()
    renderizar()
    expect(await screen.findByTestId("chip-status-assinatura")).toHaveTextContent(
      "Assinatura ativa",
    )
    expect(screen.getByTestId("valor-ciclo-assinatura")).toHaveTextContent("R$ 499,00")
    expect(screen.getByTestId("valor-ciclo-assinatura")).toHaveTextContent("por mês")
    expect(screen.getByTestId("proxima-cobranca")).toBeInTheDocument()
    const lista = screen.getByTestId("lista-cobrancas")
    const ciclo1 = screen.getByTestId("cobranca-1")
    const ciclo2 = screen.getByTestId("cobranca-2")
    expect(lista).toContainElement(ciclo1)
    expect(lista).toContainElement(ciclo2)
    expect(ciclo1).toHaveTextContent("Ciclo 1")
    expect(ciclo1).toHaveTextContent("2026/10")
    expect(ciclo1).toHaveTextContent("R$ 549,00")
    expect(ciclo2).toHaveTextContent("Aprovada")
    // Sem inadimplência, nenhum aviso inventado aparece.
    expect(screen.queryByTestId("aviso-inadimplencia")).not.toBeInTheDocument()
  })

  it("ciclo anual mostra o valor com a periodicidade certa", async () => {
    pedidoAssinatura({ ciclo: "anual", valorCicloCentavos: 598800 })
    renderizar()
    expect(await screen.findByTestId("valor-ciclo-assinatura")).toHaveTextContent("por ano")
  })

  it("assinatura ativa sem lançamentos não exibe lista de histórico vazia", async () => {
    pedidoAssinatura({ historicoCobrancas: undefined })
    renderizar()
    await screen.findByTestId("chip-status-assinatura")
    expect(screen.queryByTestId("lista-cobrancas")).not.toBeInTheDocument()
  })

  it("inadimplente exibe aviso destacado do servidor e mantém o botão de cancelar", async () => {
    pedidoAssinatura({
      statusAssinatura: "inadimplente",
      avisoInadimplencia:
        "Sua assinatura está inadimplente. Regularize o pagamento para retomar o atendimento.",
    })
    renderizar()
    expect(await screen.findByTestId("chip-status-assinatura")).toHaveTextContent("Inadimplente")
    expect(screen.getByTestId("aviso-inadimplencia")).toHaveTextContent(
      "Regularize o pagamento para retomar o atendimento.",
    )
    expect(screen.getByTestId("botao-cancelar-assinatura")).toBeInTheDocument()
  })

  it("cancelada e expirada não exibem botão de cancelar nem aviso", async () => {
    for (const statusAssinatura of ["cancelada", "expirada"] as const) {
      pedidoAssinatura({ statusAssinatura, avisoInadimplencia: undefined })
      const { unmount } = renderizar()
      expect(await screen.findByTestId("chip-status-assinatura")).toHaveTextContent(
        statusAssinatura === "cancelada" ? "Cancelada" : "Expirada",
      )
      expect(screen.queryByTestId("botao-cancelar-assinatura")).not.toBeInTheDocument()
      expect(screen.queryByTestId("aviso-inadimplencia")).not.toBeInTheDocument()
      unmount()
    }
  })

  it("para entregue, a entrega permanece prioritária: bloco-entrega antes da assinatura", async () => {
    pedidoAssinatura({ scriptEmbed: `<script src="${LINK_ENTREGUE}/embed.js"></script>` })
    renderizar()
    const entrega = await screen.findByTestId("bloco-entrega")
    const assinatura = await screen.findByTestId("bloco-minha-assinatura")
    // O documento já montado; a nova seção vem depois do conteúdo de entrega.
    expect(
      entrega.compareDocumentPosition(assinatura) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it("cancelar exige dupla confirmação, chama a rota uma vez e reflete 'cancelada' com a mensagem do S7", async () => {
    pedidoAssinatura()
    renderizar()
    const dialog = await abrirConfirmacaoDupla()

    // Servidor confirma o cancelamento: o re-GET pós-POST devolve o pedido
    // cancelado (é dele que a UI lê o estado, mesma régua do checkout).
    estado.resposta = {
      ...(estado.resposta as VitrinePedidoAcompanhamento),
      statusAssinatura: "cancelada",
      proximaCobranca: undefined,
      avisoInadimplencia: undefined,
    }
    fireEvent.click(screen.getByTestId("botao-confirmar-cancelar"))

    await waitFor(() => expect(estado.cancelamentos).toEqual([TOKEN]))
    expect(estado.cancelamentos).toHaveLength(1)
    await waitFor(() =>
      expect(within(dialog).queryByText(/Confirmar cancelamento definitivo/)).toBeNull(),
    )
    expect(await screen.findByTestId("chip-status-assinatura")).toHaveTextContent("Cancelada")
    expect(screen.queryByTestId("botao-cancelar-assinatura")).not.toBeInTheDocument()
    expect(screen.getByTestId("resultado-cancelamento")).toHaveTextContent(
      "Pagamentos já confirmados não são estornados",
    )
  })

  it("recusa 409 do servidor aparece no modal com a mensagem clara, sem fingir cancelamento", async () => {
    pedidoAssinatura()
    renderizar()
    await abrirConfirmacaoDupla()
    estado.erroCancelar = {
      status: 409,
      code: "ASSINATURA_JA_CANCELADA",
      message: "A assinatura deste pedido já está cancelada.",
    }
    fireEvent.click(screen.getByTestId("botao-confirmar-cancelar"))
    expect(await screen.findByTestId("erro-cancelar-assinatura")).toHaveTextContent(
      "A assinatura deste pedido já está cancelada.",
    )
    expect(screen.getByTestId("botao-confirmar-cancelar")).toBeInTheDocument()
    expect(screen.getByTestId("chip-status-assinatura")).toHaveTextContent("Assinatura ativa")
    expect(screen.queryByTestId("resultado-cancelamento")).not.toBeInTheDocument()
  })

  it("falha de transporte no cancelar nunca se disfarça de recusa do backend", async () => {
    pedidoAssinatura()
    renderizar()
    await abrirConfirmacaoDupla()
    estado.erroCancelarTransporte = true
    fireEvent.click(screen.getByTestId("botao-confirmar-cancelar"))
    expect(await screen.findByTestId("erro-cancelar-assinatura")).toHaveTextContent(
      "Verifique sua internet",
    )
    expect(screen.getByTestId("chip-status-assinatura")).toHaveTextContent("Assinatura ativa")
  })

  it("'Manter assinatura' fecha o modal sem nenhuma requisição de cancelamento", async () => {
    pedidoAssinatura()
    renderizar()
    fireEvent.click(await screen.findByTestId("botao-cancelar-assinatura"))
    fireEvent.click(await screen.findByTestId("botao-manter-assinatura"))
    await waitFor(() =>
      expect(screen.queryByTestId("dialog-cancelar-assinatura")).not.toBeInTheDocument(),
    )
    expect(estado.cancelamentos).toEqual([])
    expect(screen.getByTestId("chip-status-assinatura")).toHaveTextContent("Assinatura ativa")
  })
})

// ── Cupom de desconto (tarefa 1269/S6 — ADITIVO ao acompanhar) ─────────────
describe("PedidoAcompanhamento — cupom no acompanhamento (S6 aditivo)", () => {
  const PLANO_PRECOS = [
    { mes: 1, valorOriginalCentavos: 29700, descontoPct: 50, valorCentavos: 14850 },
    { mes: 2, valorOriginalCentavos: 29700, descontoPct: 50, valorCentavos: 14850 },
    { mes: 3, valorOriginalCentavos: 29700, descontoPct: 0, valorCentavos: 29700 },
  ]

  it("pedido LEGADO sem cupom: nenhum bloco novo — corpo byte-idêntico ao anterior", async () => {
    renderizar()
    await screen.findByTestId("chip-status")
    expect(screen.queryByTestId("bloco-cupom")).toBeNull()
    // A única GET é a do contrato legacy (nenhum endpoint novo foi chamado).
    expect(estado.chamadas.filter((c) => c.startsWith("GET"))).toHaveLength(1)
  })

  it("cupom aplicado exibe código, aviso de desconto e plano mês a mês (C4)", async () => {
    estado.resposta = {
      ...PEDIDO,
      status: "pago",
      cupom: {
        codigo: "PARCEIRO50",
        aplicado: true,
        motivo: "valido",
        mensagem: "Cupom PARCEIRO50 aplicado a este pedido.",
        planoPrecos: PLANO_PRECOS,
      },
    }
    renderizar()
    const bloco = await screen.findByTestId("bloco-cupom")
    expect(within(bloco).getByTestId("cupom-codigo")).toHaveTextContent("PARCEIRO50")
    expect(within(bloco).getByTestId("cupom-aplicado")).toHaveTextContent(
      "Desconto aplicado a este pedido.",
    )
    expect(within(bloco).queryByTestId("cupom-nao-aplicado")).toBeNull()
    // Plano de preços efetivo registrado (mês a mês, com % e valor).
    const plano = within(bloco).getByTestId("cupom-plano-precos")
    expect(within(plano).getByTestId("cupom-plano-mes-1")).toHaveTextContent("R$ 148,50")
    expect(within(plano).getByTestId("cupom-plano-mes-1")).toHaveTextContent("50% de desconto")
    expect(within(plano).getByTestId("cupom-plano-mes-3")).toHaveTextContent("R$ 297,00")
    expect(within(plano).getByTestId("cupom-plano-mes-3")).not.toHaveTextContent("de desconto")
  })

  it("cupom não aplicado mostra a mensagem canônica do servidor (ou o fallback)", async () => {
    estado.resposta = {
      ...PEDIDO,
      cupom: { codigo: "SEMUSO", aplicado: false, motivo: "esgotado" },
    }
    renderizar()
    const bloco = await screen.findByTestId("bloco-cupom")
    expect(within(bloco).getByTestId("cupom-nao-aplicado")).toHaveTextContent(
      "Cupom não aplicado a este pedido.",
    )
    expect(within(bloco).queryByTestId("cupom-aplicado")).toBeNull()
    expect(within(bloco).queryByTestId("cupom-plano-precos")).toBeNull()
  })

  it("parcela zero paga por cupom: 'Retomar/Pagar' SEM redirect — recarrega a verdade do servidor", async () => {
    estado.resposta = { ...PEDIDO, status: "criado" }
    estado.respostaCheckout = {
      status: "pago",
      vendaPagaPorCupom: true,
      origemPagamento: "cupom",
      mensagem: "Pagamento confirmado pelo cupom.",
    }
    const assignSpy = vi.fn()
    vi.stubGlobal("location", { ...window.location, assign: assignSpy })
    try {
      renderizar()
      await userEvent.click(await screen.findByTestId("botao-pagar-agora"))
      // Nenhum redirect ao PSP — o checkout foi pulado (venda já paga).
      expect(assignSpy).not.toHaveBeenCalled()
      expect(estado.checkoutsCriados).toEqual([TOKEN])
      // A tela re-consulta o estado por token (verdade do servidor).
      await waitFor(() =>
        expect(
          estado.chamadas.filter((c) => c === `GET /vitrine/pedidos/${TOKEN}`).length,
        ).toBeGreaterThanOrEqual(2),
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("cupom fora do contrato (chave desconhecida) vira estado de erro, não dado inventado", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    estado.resposta = {
      ...PEDIDO,
      cupom: { codigo: "PARCEIRO50", aplicado: true, motivo: "valido", senha: "x" },
    }
    renderizar()
    expect(await screen.findByTestId("acompanhamento-erro")).toBeInTheDocument()
    expect(screen.queryByTestId("bloco-cupom")).toBeNull()
  })
})
