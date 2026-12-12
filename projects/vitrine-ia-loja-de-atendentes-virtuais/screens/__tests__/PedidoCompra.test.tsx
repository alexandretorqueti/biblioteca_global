// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"
import type { VitrinePublicaConteudo } from "@biblioteca-global/shared"
import PedidoCompra, {
  revisarArquivos,
  telefoneParaEnvio,
} from "../PedidoCompra"

const TOKEN = "0123456789abcdef".repeat(4)

const CONTEUDO: VitrinePublicaConteudo = {
  textos: [],
  metricas: [],
  faq: [],
  segmentos: [],
  isaVendasAgenteId: "",
  planos: [
    {
      nome: "Plano Gama",
      tagline: "Site + WhatsApp",
      precoMensal: 597,
      precoSetup: null,
      beneficios: [],
      textoBotao: null,
      maisPopular: false,
    },
    {
      nome: "Plano Alfa",
      tagline: null,
      precoMensal: 297,
      precoSetup: null,
      beneficios: [],
      textoBotao: null,
      maisPopular: false,
    },
  ],
}

const estado = vi.hoisted(() => ({
  conteudo: null as unknown as VitrinePublicaConteudo,
  falharConteudo: false,
  formularios: [] as FormData[],
  respostaPedido: null as unknown,
  erroPedido: null as { status: number; code: string; message: string } | null,
  checkoutsCriados: [] as string[],
  respostaCheckout: null as unknown,
  erroCheckout: null as { status: number; code: string; message: string } | null,
  // Cupom (tarefa 1269/S6 — C3): corpo recebido em /vitrine/cupons/validar e
  // resposta devolvida ao cliente (contrato strict de validação).
  validacoes: [] as Array<Record<string, unknown>>,
  respostaValidacao: null as unknown,
  erroValidacao: null as { status: number; code: string; message: string } | null,
}))

vi.mock("../../../../apps/web/src/hooks/useApi", () => {
  let bundle: {
    http: { request: (method: string, path: string, opts?: { body?: unknown }) => Promise<unknown> }
  } | null = null
  const request = async (
    method: string,
    path: string,
    opts?: { body?: unknown },
  ): Promise<unknown> => {
    if (method === "GET" && path === "/vitrine/conteudo") {
      if (estado.falharConteudo) throw new Error("rede caiu")
      return estado.conteudo
    }
    if (method === "POST" && path === "/vitrine/pedidos") {
      estado.formularios.push(opts!.body as FormData)
      if (estado.erroPedido) {
        const { ApiClientError } = await import("@biblioteca-global/api-client")
        throw new ApiClientError(
          estado.erroPedido.status,
          estado.erroPedido.code,
          estado.erroPedido.message,
        )
      }
      return estado.respostaPedido
    }
    if (method === "POST" && path.startsWith("/vitrine/pedidos/") && path.endsWith("/checkout")) {
      const token = decodeURIComponent(path.replace("/vitrine/pedidos/", "").replace("/checkout", ""))
      estado.checkoutsCriados.push(token)
      if (estado.erroCheckout) {
        const { ApiClientError } = await import("@biblioteca-global/api-client")
        throw new ApiClientError(
          estado.erroCheckout.status,
          estado.erroCheckout.code,
          estado.erroCheckout.message,
        )
      }
      return estado.respostaCheckout
    }
    if (method === "POST" && path === "/vitrine/cupons/validar") {
      estado.validacoes.push((opts?.body ?? {}) as Record<string, unknown>)
      if (estado.erroValidacao) {
        const { ApiClientError } = await import("@biblioteca-global/api-client")
        throw new ApiClientError(
          estado.erroValidacao.status,
          estado.erroValidacao.code,
          estado.erroValidacao.message,
        )
      }
      return estado.respostaValidacao
    }
    throw new Error(`rota não esperada: ${method} ${path}`)
  }
  return {
    // Bundle estável como no app real (contexto memoizado do AuthContext).
    useApi: () => (bundle ??= { http: { request } }),
  }
})

function renderizarFormulario(entry = "/vitrine-ia/pedido") {
  return render(
    <BibliotecaThemeProvider>
      <MemoryRouter initialEntries={[entry]}>
        <PedidoCompra />
      </MemoryRouter>
    </BibliotecaThemeProvider>,
  )
}

async function preencherCamposObrigatorios(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(/Nome do negócio/), "Padaria do Bairro")
  await user.type(screen.getByLabelText(/Nome do contato/), "Ana Souza")
  await user.type(screen.getByLabelText(/Nome do agente/), "Isabel")
  await user.type(screen.getByLabelText(/^E-mail/), "ana@padaria.test")
  await user.type(screen.getByLabelText(/Telefone/), "11999998888")
  const combobox = await screen.findByRole("combobox", { name: /Plano/i })
  // O combo só abre quando os planos ativos terminam de carregar do conteúdo.
  await waitFor(() => expect(combobox).toBeEnabled())
  await user.click(combobox)
  await user.click(await screen.findByRole("option", { name: "Plano Gama" }))
}

beforeEach(() => {
  estado.conteudo = CONTEUDO
  estado.falharConteudo = false
  estado.formularios.length = 0
  estado.checkoutsCriados.length = 0
  estado.respostaPedido = {
    tokenAcompanhamento: TOKEN,
    status: "criado",
    criadoEm: "2026-11-28T12:00:00.000Z",
    mensagem: "Pedido recebido. Guarde o token de acompanhamento.",
  }
  estado.respostaCheckout = {
    checkoutUrl: "https://sandbox.mercadopago.com.br/checkout/v2/payment?pref_id=teste",
    status: "aguardando_pagamento" as const,
  }
  estado.erroPedido = null
  estado.erroCheckout = null
  estado.validacoes.length = 0
  estado.respostaValidacao = null
  estado.erroValidacao = null
})

describe("PedidoCompra", () => {
  it("carrega planos do conteúdo público e comunica formatos/limites de upload", async () => {
    renderizarFormulario()
    const input = await screen.findByTestId("arquivos-input")
    expect(input).toHaveAttribute("accept", ".pdf,.docx,.txt")
    expect(input).toHaveAttribute("multiple")
    expect(screen.getByTestId("limite-upload")).toHaveTextContent("PDF, DOCX ou TXT")
    expect(screen.getByTestId("limite-upload")).toHaveTextContent("10 MB")
    expect(screen.getByTestId("limite-upload")).toHaveTextContent("10 arquivos")

    await userEvent.click(screen.getByRole("combobox", { name: /Plano/i }))
    expect(await screen.findByRole("option", { name: "Plano Gama" })).toBeInTheDocument()
    expect(screen.getByRole("option", { name: "Plano Alfa" })).toBeInTheDocument()
  })

  it("aplica a máscara brasileira de telefone durante a digitação", async () => {
    renderizarFormulario()
    await screen.findByTestId("arquivos-input")
    const campo = screen.getByTestId("campo-telefone")
    await userEvent.type(campo, "11999998888")
    expect(campo).toHaveValue("+55 (11) 99999-8888")
  })

  it("bloqueia o envio sem o consentimento LGPD marcado", async () => {
    const user = userEvent.setup()
    renderizarFormulario()
    await screen.findByTestId("arquivos-input")
    await preencherCamposObrigatorios(user)

    const botao = screen.getByTestId("botao-enviar")
    expect(botao).toBeDisabled()
    expect(screen.getByTestId("aviso-consentimento")).toBeInTheDocument()
    await user.click(botao).catch(() => undefined)
    expect(estado.formularios).toHaveLength(0)

    await user.click(screen.getByTestId("checkbox-lgpd"))
    await waitFor(() => expect(botao).toBeEnabled())
  })

  it("bloqueia o envio com nome do agente ausente ou troçado, sem chamar a API", async () => {
    const user = userEvent.setup()
    // Último passo envia de verdade — o redirecionamento ao MP é no-op.
    vi.stubGlobal("location", { ...window.location, assign: () => undefined })
    try {
      renderizarFormulario()
      await screen.findByTestId("arquivos-input")

      const campo = screen.getByLabelText(/Nome do agente/)
      // Critério: nenhum valor default — o campo nasce vazio (nunca "ISA"),
      // marcado como obrigatório e com o teto do contrato no input.
      expect(campo).toHaveValue("")
      expect(campo).toBeRequired()
      expect(campo).toHaveAttribute("maxlength", "60")

      await preencherCamposObrigatorios(user)
      await user.click(screen.getByTestId("checkbox-lgpd"))
      const botao = screen.getByTestId("botao-enviar")

      // 1) Ausente: apaga o que a helper digitou.
      await user.clear(campo)
      await user.click(botao)
      expect(await screen.findByText("Informe o nome do seu agente")).toBeInTheDocument()
      expect(campo).toHaveAttribute("aria-invalid", "true")
      expect(estado.formularios).toHaveLength(0)

      // 2) Troçado curto (<2): mesma mensagem, ainda no próprio campo.
      await user.type(campo, "A")
      await user.click(botao)
      await waitFor(() => expect(campo).toHaveAttribute("aria-invalid", "true"))
      expect(screen.getByText("Informe o nome do seu agente")).toBeInTheDocument()
      expect(estado.formularios).toHaveLength(0)

      // 3) Troçado longo (>60): fireEvent contorna o maxLength nativo — a
      // validação Zod do contrato é quem barra.
      fireEvent.change(campo, { target: { value: "N".repeat(61) } })
      await user.click(botao)
      expect(await screen.findByText(/Nome do agente deve ter no máximo 60 caracteres/)).toBeInTheDocument()
      expect(estado.formularios).toHaveLength(0)

      // Nome válido destrava o envio (payload coberto no teste de multipart).
      await user.clear(campo)
      await user.type(campo, "Isabel")
      await user.click(botao)
      await waitFor(() => expect(estado.formularios).toHaveLength(1))
      expect(screen.queryByText("Informe o nome do seu agente")).not.toBeInTheDocument()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("envia multipart, cria checkout e redireciona para o URL do MP", async () => {
    const user = userEvent.setup()

    // Mock window.location.assign antes de renderizar.
    let urlRedirecionada: string | null = null
    vi.stubGlobal("location", { ...window.location, assign: (url: string) => { urlRedirecionada = url } })

    try {
      renderizarFormulario()
      await screen.findByTestId("arquivos-input")
      await preencherCamposObrigatorios(user)
      fireEvent.change(screen.getByTestId("arquivos-input"), {
        target: { files: [new File(["%PDF-1.4"], "faq.pdf", { type: "application/pdf" })] },
      })
      await user.click(screen.getByTestId("checkbox-lgpd"))

      await user.click(screen.getByTestId("botao-enviar"))

      expect(estado.formularios).toHaveLength(1)
      // Critério: o nome escolhido integra o JSON `dados` do multipart do POST
      // /api/vitrine/pedidos (mesmo dado que a IA usará para se apresentar).
      const dadosPedido = JSON.parse(String(estado.formularios[0].get("dados"))) as Record<string, unknown>
      expect(dadosPedido.nomeAgente).toBe("Isabel")
      expect(estado.checkoutsCriados).toEqual([TOKEN])
      expect(urlRedirecionada).toBe(
        "https://sandbox.mercadopago.com.br/checkout/v2/payment?pref_id=teste",
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("quando checkout falha (409), mostra confirmação com token e link de acompanhamento", async () => {
    estado.erroCheckout = {
      status: 409,
      code: "CONFLICT",
      message: "Checkout já existe para este pedido.",
    }
    const user = userEvent.setup()
    renderizarFormulario()
    await screen.findByTestId("arquivos-input")
    await preencherCamposObrigatorios(user)
    await user.click(screen.getByTestId("checkbox-lgpd"))
    await user.click(screen.getByTestId("botao-enviar"))

    // Pedido foi criado, checkout falhou — confirmação é mostrada sem aviso.
    expect(await screen.findByTestId("confirmacao-sucesso")).toBeInTheDocument()
    expect(estado.formularios).toHaveLength(1)
    expect(estado.checkoutsCriados).toEqual([TOKEN])
    expect(screen.getByTestId("token-acompanhamento")).toHaveTextContent(TOKEN)
    expect(screen.getByTestId("link-acompanhar")).toHaveAttribute(
      "href",
      `/vitrine-ia/pedido/${TOKEN}`,
    )
    // 409 não gera aviso na tela (checkout já existe é esperado).
    expect(screen.queryByTestId("erro-global")).not.toBeInTheDocument()
  })

  it("quando checkout falha (erro de rede), mostra confirmação com aviso", async () => {
    estado.erroCheckout = {
      status: 503,
      code: "HTTP_503",
      message: "Serviço indisponível.",
    }
    const user = userEvent.setup()
    renderizarFormulario()
    await screen.findByTestId("arquivos-input")
    await preencherCamposObrigatorios(user)
    await user.click(screen.getByTestId("checkbox-lgpd"))
    await user.click(screen.getByTestId("botao-enviar"))

    expect(await screen.findByTestId("confirmacao-sucesso")).toBeInTheDocument()
    expect(estado.checkoutsCriados).toEqual([TOKEN])
    expect(screen.getByTestId("erro-global")).toHaveTextContent(
      "não foi possível iniciar o pagamento agora",
    )
  })

  it("rejeita arquivo fora da whitelist antes do envio, com mensagem clara", async () => {
    renderizarFormulario()
    await screen.findByTestId("arquivos-input")
    fireEvent.change(screen.getByTestId("arquivos-input"), {
      target: { files: [new File([""], "virus.exe", { type: "application/x-msdownload" })] },
    })
    expect(await screen.findByTestId("arquivo-rejeicoes")).toHaveTextContent(
      "tipo não aceito",
    )
    expect(screen.queryByTestId("lista-arquivos")).not.toBeInTheDocument()
  })

  it("rejeita arquivo acima do limite informado na UI", async () => {
    renderizarFormulario()
    await screen.findByTestId("arquivos-input")
    const grande = new File([new Uint8Array(11 * 1024 * 1024)], "pesado.pdf", {
      type: "application/pdf",
    })
    fireEvent.change(screen.getByTestId("arquivos-input"), {
      target: { files: [grande] },
    })
    expect(await screen.findByTestId("arquivo-rejeicoes")).toHaveTextContent("11 MB")
    expect(screen.queryByTestId("lista-arquivos")).not.toBeInTheDocument()
  })

  it("exibe a mensagem clara do 400 do backend como erro global", async () => {
    estado.erroPedido = {
      status: 400,
      code: "VALIDATION_ERROR",
      message: 'Dados do pedido inválidos — email: E-mail inválido',
    }
    const user = userEvent.setup()
    renderizarFormulario()
    await screen.findByTestId("arquivos-input")
    await preencherCamposObrigatorios(user)
    await user.click(screen.getByTestId("checkbox-lgpd"))
    await user.click(screen.getByTestId("botao-enviar"))

    expect(await screen.findByTestId("erro-global")).toHaveTextContent(
      "Dados do pedido inválidos — email: E-mail inválido",
    )
    expect(screen.queryByTestId("confirmacao-sucesso")).not.toBeInTheDocument()
  })

  it("pré-seleciona o plano vindo da query da vitrine (?plano=)", async () => {
    renderizarFormulario(`/vitrine-ia/pedido?plano=${encodeURIComponent("Plano Alfa")}`)
    await screen.findByTestId("arquivos-input")
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: /Plano/i })).toHaveTextContent(
        "Plano Alfa",
      ),
    )
  })

  it("mostra erro honesto quando o conteúdo de planos falha", async () => {
    estado.falharConteudo = true
    renderizarFormulario()
    expect(await screen.findByText(/Não foi possível carregar os planos/)).toBeInTheDocument()
    expect(screen.getByTestId("botao-enviar")).toBeDisabled()
  })
})

describe("cupom de desconto na compra (tarefa 1269/S6 — C3)", () => {
  const VALIDO: Record<string, unknown> = {
    valido: true,
    motivo: "valido",
    mensagem: "Cupom PARCEIRO50 aplicado a este pedido.",
    descontoSetupPct: 50,
    descontoMensalidadePct: 50,
    duracaoMeses: 3,
    totalOriginalCentavos: 59700,
    totalComDescontoCentavos: 29850,
    descontoTotalCentavos: 29850,
  }
  const ESGOTADO: Record<string, unknown> = {
    valido: false,
    motivo: "esgotado",
    mensagem: "Este cupom atingiu o limite de usos.",
    descontoSetupPct: null,
    descontoMensalidadePct: null,
    duracaoMeses: null,
  }
  const ZERO: Record<string, unknown> = {
    valido: true,
    motivo: "valido",
    mensagem: "Cupom 100% — nada a pagar neste pedido.",
    descontoSetupPct: 100,
    descontoMensalidadePct: 100,
    duracaoMeses: 1,
    totalOriginalCentavos: 59700,
    totalComDescontoCentavos: 0,
    descontoTotalCentavos: 59700,
  }

  async function marcarConsentimentoEEnviar(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(screen.getByTestId("checkbox-lgpd"))
    await user.click(screen.getByTestId("botao-enviar"))
  }

  it("campo é opcional: comprar sem tocar no cupom não valida nada e não envia a chave", async () => {
    const user = userEvent.setup()
    let url: string | null = null
    vi.stubGlobal("location", { ...window.location, assign: (u: string) => { url = u } })
    try {
      renderizarFormulario()
      await screen.findByTestId("arquivos-input")
      expect(screen.getByTestId("campo-cupom")).toHaveValue("")
      await preencherCamposObrigatorios(user)
      await user.click(screen.getByTestId("checkbox-lgpd"))
      await user.click(screen.getByTestId("botao-enviar"))
      await waitFor(() => expect(estado.formularios).toHaveLength(1))
      const dados = JSON.parse(String(estado.formularios[0].get("dados"))) as Record<string, unknown>
      expect("cupom" in dados).toBe(false)
      expect(estado.validacoes).toHaveLength(0)
      expect(url).toBe(
        "https://sandbox.mercadopago.com.br/checkout/v2/payment?pref_id=teste",
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("cupom válido aplica preview com total e o código segue no payload do pedido", async () => {
    const user = userEvent.setup()
    estado.respostaValidacao = VALIDO
    let url: string | null = null
    vi.stubGlobal("location", { ...window.location, assign: (u: string) => { url = u } })
    try {
      renderizarFormulario()
      await screen.findByTestId("arquivos-input")
      await preencherCamposObrigatorios(user)
      await user.type(screen.getByTestId("campo-cupom"), "parceiro50")
      await user.click(screen.getByTestId("botao-aplicar-cupom"))

      const resultado = await screen.findByTestId("resultado-cupom")
      expect(within(resultado).getByTestId("resultado-cupom-titulo")).toHaveTextContent(
        "Cupom aplicado",
      )
      expect(within(resultado).getByTestId("resultado-cupom-preview")).toHaveTextContent(
        "R$ 298,50",
      )
      expect(screen.getByTestId("cupom-confirmado")).toHaveTextContent("PARCEIRO50")
      // O corpo da validação leva APENAS código + contexto público (nunca identidade).
      await waitFor(() => expect(estado.validacoes.length).toBeGreaterThan(0))
      expect(estado.validacoes[0]).toEqual({
        codigo: "PARCEIRO50",
        email: "ana@padaria.test",
        plano: "Plano Gama",
        ciclo: "mensal",
      })
      await marcarConsentimentoEEnviar(user)
      await waitFor(() => expect(estado.formularios).toHaveLength(1))
      const dados = JSON.parse(String(estado.formularios[0].get("dados"))) as Record<string, unknown>
      expect(dados.cupom).toBe("PARCEIRO50")
      expect(url).toContain("mercadopago")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("cupom esgotado mostra o motivo canônico e NUNCA bloqueia a compra sem cupom", async () => {
    const user = userEvent.setup()
    estado.respostaValidacao = ESGOTADO
    let url: string | null = null
    vi.stubGlobal("location", { ...window.location, assign: (u: string) => { url = u } })
    try {
      renderizarFormulario()
      await screen.findByTestId("arquivos-input")
      await preencherCamposObrigatorios(user)
      await user.type(screen.getByTestId("campo-cupom"), "SEMUSO")
      await user.click(screen.getByTestId("botao-aplicar-cupom"))
      const resultado = await screen.findByTestId("resultado-cupom")
      expect(within(resultado).getByTestId("resultado-cupom-titulo")).toHaveTextContent(
        "Cupom esgotado",
      )
      expect(within(resultado).getByTestId("resultado-cupom-mensagem")).toHaveTextContent(
        "Este cupom atingiu o limite de usos.",
      )
      expect(screen.queryByTestId("cupom-confirmado")).toBeNull()
      // Enviar é plenamente possível — sem cupom no payload.
      await marcarConsentimentoEEnviar(user)
      await waitFor(() => expect(estado.formularios).toHaveLength(1))
      const dados = JSON.parse(String(estado.formularios[0].get("dados"))) as Record<string, unknown>
      expect("cupom" in dados).toBe(false)
      expect(url).toContain("mercadopago")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("parcela zero: sem redirecionamento ao MP — confirmação exibe venda paga por cupom", async () => {
    const user = userEvent.setup()
    estado.respostaValidacao = ZERO
    estado.respostaCheckout = {
      status: "pago",
      vendaPagaPorCupom: true,
      origemPagamento: "cupom",
      mensagem: "Pagamento confirmado pelo cupom.",
    }
    const assignSpy = vi.fn()
    vi.stubGlobal("location", { ...window.location, assign: assignSpy })
    try {
      renderizarFormulario()
      await screen.findByTestId("arquivos-input")
      await preencherCamposObrigatorios(user)
      await user.type(screen.getByTestId("campo-cupom"), "TUDODESOFF")
      await user.click(screen.getByTestId("botao-aplicar-cupom"))
      const preview = await screen.findByTestId("resultado-cupom-preview")
      expect(preview).toHaveTextContent("R$ 0,00")
      expect(preview).toHaveTextContent(/parcela zero/)
      await user.click(screen.getByTestId("checkbox-lgpd"))
      await user.click(screen.getByTestId("botao-enviar"))
      expect(await screen.findByTestId("venda-paga-por-cupom")).toHaveTextContent(
        "Pagamento confirmado pelo cupom.",
      )
      expect(screen.getByTestId("confirmacao-sucesso")).toBeInTheDocument()
      expect(assignSpy).not.toHaveBeenCalled()
      const dados = JSON.parse(String(estado.formularios[0].get("dados"))) as Record<string, unknown>
      expect(dados.cupom).toBe("TUDODESOFF")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("editar o código após validar remove o preview — nada de cupom fantasma no payload", async () => {
    const user = userEvent.setup()
    estado.respostaValidacao = VALIDO
    const assignSpy = vi.fn()
    vi.stubGlobal("location", { ...window.location, assign: assignSpy })
    try {
      renderizarFormulario()
      await screen.findByTestId("arquivos-input")
      await preencherCamposObrigatorios(user)
      const campo = screen.getByTestId("campo-cupom")
      await user.type(campo, "parceiro50")
      await user.click(screen.getByTestId("botao-aplicar-cupom"))
      await screen.findByTestId("cupom-confirmado")
      // Limpar o campo invalida a aplicação anterior imediatamente.
      await user.clear(campo)
      expect(screen.queryByTestId("resultado-cupom")).toBeNull()
      expect(screen.queryByTestId("cupom-confirmado")).toBeNull()
      await user.click(screen.getByTestId("checkbox-lgpd"))
      await user.click(screen.getByTestId("botao-enviar"))
      await waitFor(() => expect(estado.formularios).toHaveLength(1))
      const dados = JSON.parse(String(estado.formularios[0].get("dados"))) as Record<string, unknown>
      expect("cupom" in dados).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("falha de infraestrutura na validação (500) avisa sem bloquear e compra segue sem cupom", async () => {
    const user = userEvent.setup()
    estado.erroValidacao = { status: 500, code: "INTERNAL", message: "Erro interno" }
    const assignSpy = vi.fn()
    vi.stubGlobal("location", { ...window.location, assign: assignSpy })
    try {
      renderizarFormulario()
      await screen.findByTestId("arquivos-input")
      await preencherCamposObrigatorios(user)
      await user.type(screen.getByTestId("campo-cupom"), "PARCEIRO50")
      await user.click(screen.getByTestId("botao-aplicar-cupom"))
      expect(await screen.findByTestId("campo-cupom")).toHaveAttribute("aria-invalid", "true")
      expect(
        await screen.findByText(/Não foi possível validar o cupom agora/),
      ).toBeInTheDocument()
      expect(screen.queryByTestId("cupom-confirmado")).toBeNull()
      await user.click(screen.getByTestId("checkbox-lgpd"))
      await user.click(screen.getByTestId("botao-enviar"))
      await waitFor(() => expect(estado.formularios).toHaveLength(1))
      const dados = JSON.parse(String(estado.formularios[0].get("dados"))) as Record<string, unknown>
      expect("cupom" in dados).toBe(false)
      expect(assignSpy).toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("helpers de PedidoCompra", () => {
  it("telefoneParaEnvio remove o prefixo +55 mantendo DDD e número", () => {
    expect(telefoneParaEnvio("+55 (11) 99999-8888")).toBe("(11) 99999-8888")
    expect(telefoneParaEnvio("(21) 3333-4444")).toBe("(21) 3333-4444")
    expect(telefoneParaEnvio("+55")).toBe("")
  })

  it("revisarArquivos aceita whitelist, rejeita extensão proibida, vazio, oversized e excesso", () => {
    const ok = new File(["x"], "a.pdf", { type: "application/pdf" })
    const txtOk = new File(["oi"], "notas.txt", { type: "text/plain" })
    const exe = new File(["x"], "b.exe", { type: "application/x-msdownload" })
    const vazio = new File([""], "vazio.txt", { type: "text/plain" })
    const grande = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "g.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    })

    const primeiro = revisarArquivos([], [ok, txtOk, exe, vazio, grande])
    expect(primeiro.aceitos.map((f) => f.name)).toEqual(["a.pdf", "notas.txt"])
    expect(primeiro.rejeicoes).toHaveLength(3)
    expect(primeiro.rejeicoes[0]).toContain("tipo não aceito")
    expect(primeiro.rejeicoes[1]).toContain("vazio")
    expect(primeiro.rejeicoes[2]).toContain("limite")

    const muitos = Array.from({ length: 12 }, (_, i) =>
      new File(["x"], `f${i}.txt`, { type: "text/plain" }),
    )
    const resultado = revisarArquivos([], muitos)
    expect(resultado.aceitos).toHaveLength(10)
    expect(resultado.estourouLimite).toBe(true)
    expect(resultado.rejeicoes.some((m) => m.includes("Máximo de 10 arquivos"))).toBe(true)
  })
})
