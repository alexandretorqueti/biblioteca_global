import { describe, expect, it, vi } from "vitest"
import type { VitrinePublicaConteudo } from "@biblioteca-global/shared"
import { ApiClientError } from "../errors"
import { VitrinePublicaClient, createVitrinePublicaClient } from "../vitrine-publica-client"

const conteudo: VitrinePublicaConteudo = {
  textos: [
    { chave: "hero_titulo", secao: "hero", conteudo: "Título da vitrine" },
    { chave: "whatsapp_link", secao: "contato", conteudo: "https://wa.me/5511900000000" },
  ],
  planos: [
    {
      nome: "Pro",
      tagline: "Site + WhatsApp",
      precoMensal: 597,
      precoSetup: 2500,
      beneficios: ["Conversas ilimitadas"],
      textoBotao: "Quero o Pro",
      maisPopular: true,
    },
  ],
  metricas: [{ valor: "24/7", rotulo: "Atendimento contínuo" }],
  faq: [{ pergunta: "Preciso trocar de número?", resposta: "Não." }],
  segmentos: [{ titulo: "Clínicas", descricao: "Agendamento", icone: "hospital" }],
  isaVendasAgenteId: "",
}

describe("VitrinePublicaClient", () => {
  it("consulta o endpoint público sem token e retorna o contrato tipado", async () => {
    const request = vi.fn().mockResolvedValue(conteudo)
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.obterConteudo()).resolves.toEqual(conteudo)
    expect(request).toHaveBeenCalledWith("GET", "/vitrine/conteudo", { auth: "none" })
  })

  it("rejeita resposta com chave fora do contrato (strict)", async () => {
    const request = vi.fn().mockResolvedValue({ ...conteudo, pedidos: [] })
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.obterConteudo()).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })

  it("rejeita resposta incompleta com erro de contrato", async () => {
    const request = vi.fn().mockResolvedValue({ textos: [] })
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.obterConteudo()).rejects.toBeInstanceOf(ApiClientError)
  })

  it("propaga falha HTTP do endpoint", async () => {
    const request = vi
      .fn()
      .mockRejectedValue(new ApiClientError(503, "HTTP_503", "Erro"))
    const client = createVitrinePublicaClient({ request } as never)

    await expect(client.obterConteudo()).rejects.toMatchObject({ status: 503 })
  })
})

// ── Pedidos públicos (macro #10, posição 3/11 — subtarefa 2) ───────────────
const TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90"

const dadosPedidoValidos = {
  nomeNegocio: "Padaria do Bairro",
  nomeContato: "Ana Souza",
  nomeAgente: "Isabel",
  email: "ana@padaria.test",
  telefone: "(11) 99999-8888",
  plano: "Pro",
  ciclo: "mensal",
  consentimentoLgpd: true,
} as const

const respostaCriacaoValida = {
  tokenAcompanhamento: TOKEN,
  status: "criado" as const,
  criadoEm: "2026-11-28T12:00:00.000Z",
  mensagem: "Pedido recebido.",
}

const respostaAcompanhamentoValida = {
  nomeNegocio: "Padaria do Bairro",
  nomeContato: "Ana Souza",
  email: "ana@padaria.test",
  telefone: "(11) 99999-8888",
  informacoesNegocio: null,
  planoNome: "Pro",
  ciclo: "mensal" as const,
  status: "criado" as const,
  criadoEm: "2026-11-28T12:00:00.000Z",
  documentos: [
    { nomeOriginal: "faq.pdf", tipoConteudo: "pdf" as const, tamanhoBytes: 1234 },
    { nomeOriginal: null, tipoConteudo: "texto_livre" as const, tamanhoBytes: 42 },
  ],
}

describe("VitrinePublicaClient — criarPedido (multipart, auth none)", () => {
  it("monta FormData com dados JSON, arquivos e textoLivre e chama POST sem token", async () => {
    const request = vi.fn().mockResolvedValue(respostaCriacaoValida)
    const client = new VitrinePublicaClient({ request } as never)

    const pdf = new File(["%PDF-1.4"], "faq.pdf", { type: "application/pdf" })
    const txt = new File(["olá"], "carta.txt", { type: "text/plain" })
    const resposta = await client.criarPedido({
      dados: dadosPedidoValidos,
      arquivos: [pdf, txt],
      textoLivre: "Trabalhamos com pães artesanais desde 1998.",
    })

    expect(resposta).toEqual(respostaCriacaoValida)
    expect(request).toHaveBeenCalledTimes(1)
    const [method, path, opts] = request.mock.calls[0] as [
      string,
      string,
      { body: FormData; auth: string },
    ]
    expect(method).toBe("POST")
    expect(path).toBe("/vitrine/pedidos")
    expect(opts.auth).toBe("none")
    expect(opts.body).toBeInstanceOf(FormData)

    const form = opts.body
    expect(JSON.parse(String(form.get("dados")))).toEqual(dadosPedidoValidos)
    const arquivos = form.getAll("arquivos")
    expect(arquivos).toHaveLength(2)
    expect((arquivos[0] as File).name).toBe("faq.pdf")
    expect(form.get("textoLivre")).toBe("Trabalhamos com pães artesanais desde 1998.")
    // Nenhum campo de fluxo viaja do cliente — o contrato não os conhece.
    expect(form.get("status")).toBeNull()
    expect(form.get("planoId")).toBeNull()
  })

  it("omite textoLivre em branco e segue sem arquivos quando não enviados", async () => {
    const request = vi.fn().mockResolvedValue(respostaCriacaoValida)
    const client = new VitrinePublicaClient({ request } as never)

    await client.criarPedido({ dados: dadosPedidoValidos, textoLivre: "   " })

    const [, , opts] = request.mock.calls[0] as [string, string, { body: FormData }]
    expect(opts.body.get("textoLivre")).toBeNull()
    expect(opts.body.getAll("arquivos")).toHaveLength(0)
  })

  it("resposta fora do contrato (chave extra) vira ApiClientError explícito", async () => {
    const request = vi
      .fn()
      .mockResolvedValue({ ...respostaCriacaoValida, id: 7, pagamentoId: null })
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.criarPedido({ dados: dadosPedidoValidos })).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })

  it("token malformado na resposta é rejeitado pelo parse strict", async () => {
    const request = vi.fn().mockResolvedValue({
      ...respostaCriacaoValida,
      tokenAcompanhamento: "curto-demais",
    })
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.criarPedido({ dados: dadosPedidoValidos })).rejects.toBeInstanceOf(
      ApiClientError,
    )
  })

  it("propaga o 400 do backend (mensagem clara do service) sem reescrever", async () => {
    const request = vi
      .fn()
      .mockRejectedValue(
        new ApiClientError(
          400,
          "VALIDATION_ERROR",
          'Dados do pedido inválidos — telefone: Telefone BR inválido: informe DDD e número',
        ),
      )
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.criarPedido({ dados: dadosPedidoValidos })).rejects.toMatchObject({
      status: 400,
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("telefone"),
    })
  })
})

describe("VitrinePublicaClient — obterPedidoPorToken", () => {
  it("consulta GET /vitrine/pedidos/:token sem token de sessão", async () => {
    const request = vi.fn().mockResolvedValue(respostaAcompanhamentoValida)
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.obterPedidoPorToken(TOKEN)).resolves.toEqual(
      respostaAcompanhamentoValida,
    )
    expect(request).toHaveBeenCalledWith("GET", `/vitrine/pedidos/${TOKEN}`, {
      auth: "none",
    })
  })

  it("codifica o token no path (sem injeção de rota)", async () => {
    const request = vi.fn().mockResolvedValue(respostaAcompanhamentoValida)
    const client = new VitrinePublicaClient({ request } as never)

    await client.obterPedidoPorToken("a/b?c")

    expect(request).toHaveBeenCalledWith(
      "GET",
      `/vitrine/pedidos/${encodeURIComponent("a/b?c")}`,
      { auth: "none" },
    )
  })

  it("resposta com campo interno (caminhoArmazenamento) é rejeitada pelo strict", async () => {
    const request = vi.fn().mockResolvedValue({
      ...respostaAcompanhamentoValida,
      documentos: [
        { ...respostaAcompanhamentoValida.documentos[0], caminhoArmazenamento: "pedido/x/y" },
      ],
    })
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.obterPedidoPorToken(TOKEN)).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })

  it("propaga 404 (link inválido) como ApiClientError", async () => {
    const request = vi
      .fn()
      .mockRejectedValue(new ApiClientError(404, "NOT_FOUND", "Pedido não encontrado."))
    const client = createVitrinePublicaClient({ request } as never)

    await expect(client.obterPedidoPorToken("0".repeat(64))).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
    })
  })
})

// ── Checkout MP (macro #10, posição 4/11 — subtarefa 2) ────────────────────
const respostaCheckoutValida = {
  checkoutUrl: "https://sandbox.mercadopago.com.br/checkout/v2/payment?pref_id=abc123",
  status: "aguardando_pagamento" as const,
}

describe("VitrinePublicaClient — criarCheckout", () => {
  it("cria checkout via POST /vitrine/pedidos/:token/checkout sem token de sessão", async () => {
    const request = vi.fn().mockResolvedValue(respostaCheckoutValida)
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.criarCheckout(TOKEN)).resolves.toEqual(respostaCheckoutValida)
    expect(request).toHaveBeenCalledWith(
      "POST",
      `/vitrine/pedidos/${TOKEN}/checkout`,
      { auth: "none" },
    )
  })

  it("codifica o token no path", async () => {
    const request = vi.fn().mockResolvedValue(respostaCheckoutValida)
    const client = new VitrinePublicaClient({ request } as never)

    await client.criarCheckout("a/b?c")

    expect(request).toHaveBeenCalledWith(
      "POST",
      `/vitrine/pedidos/${encodeURIComponent("a/b?c")}/checkout`,
      { auth: "none" },
    )
  })

  it("resposta fora do contrato (chave extra) vira ApiClientError INVALID_RESPONSE", async () => {
    const request = vi.fn().mockResolvedValue({
      ...respostaCheckoutValida,
      pagamentoId: "pg-123",
    })
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.criarCheckout(TOKEN)).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })

  it("checkoutUrl não-https é rejeitado pelo parse strict", async () => {
    const request = vi.fn().mockResolvedValue({
      checkoutUrl: "http://insecure.example.com/checkout",
      status: "aguardando_pagamento" as const,
    })
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.criarCheckout(TOKEN)).rejects.toBeInstanceOf(ApiClientError)
  })

  it("propaga 409 (checkout já existe) como ApiClientError", async () => {
    const request = vi
      .fn()
      .mockRejectedValue(
        new ApiClientError(409, "CONFLICT", "Checkout já existe para este pedido."),
      )
    const client = createVitrinePublicaClient({ request } as never)

    await expect(client.criarCheckout(TOKEN)).rejects.toMatchObject({
      status: 409,
      code: "CONFLICT",
    })
  })
})

// ── Assinatura: cancelar pela página de acompanhamento (tarefa 1268/S9) ───

const respostaCancelarValida = {
  statusAssinatura: "cancelada" as const,
  assinaturaCanceladaEm: "2026-12-11T10:00:00.000Z",
  mensagem: "Assinatura cancelada. Pagamentos já confirmados não são estornados.",
}

describe("VitrinePublicaClient — cancelarAssinatura (S9)", () => {
  it("chama POST /vitrine/pedidos/:token/assinatura/cancelar sem token de sessão", async () => {
    const request = vi.fn().mockResolvedValue(respostaCancelarValida)
    const client = createVitrinePublicaClient({ request } as never)

    await expect(client.cancelarAssinatura(TOKEN)).resolves.toEqual(respostaCancelarValida)
    expect(request).toHaveBeenCalledWith(
      "POST",
      `/vitrine/pedidos/${TOKEN}/assinatura/cancelar`,
      { auth: "none" },
    )
  })

  it("codifica o token no path (sem injeção de rota)", async () => {
    const request = vi.fn().mockResolvedValue(respostaCancelarValida)
    const client = createVitrinePublicaClient({ request } as never)

    await client.cancelarAssinatura("a/b?c")
    expect(request).toHaveBeenCalledWith(
      "POST",
      "/vitrine/pedidos/a%2Fb%3Fc/assinatura/cancelar",
      { auth: "none" },
    )
  })

  it("resposta fora do contrato (chave extra) vira ApiClientError INVALID_RESPONSE", async () => {
    const request = vi
      .fn()
      .mockResolvedValue({ ...respostaCancelarValida, paymentIdMp: "mp-999" })
    const client = createVitrinePublicaClient({ request } as never)

    await expect(client.cancelarAssinatura(TOKEN)).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })

  it("propaga 409 (sem assinatura / já cancelada) como ApiClientError do backend", async () => {
    const request = vi
      .fn()
      .mockRejectedValue(
        new ApiClientError(409, "CONFLICT", "Este pedido não tem assinatura recorrente."),
      )
    const client = createVitrinePublicaClient({ request } as never)

    await expect(client.cancelarAssinatura(TOKEN)).rejects.toMatchObject({
      status: 409,
      message: "Este pedido não tem assinatura recorrente.",
    })
  })

  it("acompanhar aceita historicoCobrancas (S9 aditivo) e rejeita linha com id do PSP", async () => {
    const historico = [
      {
        instalamento: 1,
        referenciaMes: "2026-11",
        valorCentavos: 49900,
        dataPagamento: "2026-11-10T12:00:00.000Z",
        status: "aprovado" as const,
      },
    ]
    const aceito = vi.fn().mockResolvedValue({
      ...respostaAcompanhamentoValida,
      statusAssinatura: "ativa",
      historicoCobrancas: historico,
    })
    const clienteOk = createVitrinePublicaClient({ request: aceito } as never)
    await expect(clienteOk.obterPedidoPorToken(TOKEN)).resolves.toMatchObject({
      historicoCobrancas: historico,
    })

    // payment_id_mp jamais atravessa para o cliente: strict rejeita a linha.
    const recusado = vi.fn().mockResolvedValue({
      ...respostaAcompanhamentoValida,
      statusAssinatura: "ativa",
      historicoCobrancas: [{ ...historico[0], paymentIdMp: "mp-123" }],
    })
    const clienteRuim = createVitrinePublicaClient({ request: recusado } as never)
    await expect(clienteRuim.obterPedidoPorToken(TOKEN)).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })
})

// ── WhatsApp: pareamento QR e alcance (macro #10, posição 8/11 — subtarefa 2)

const qrRespostaValida = {
  qr: "data:image/png;base64,iVBORw0KGgo=",
  expiresAt: "2026-11-29T02:00:00.000Z",
}

const pollRespostaValida = {
  statusPareamento: "qr_gerado",
  qr: qrRespostaValida.qr,
  expiresAt: qrRespostaValida.expiresAt,
  alcance: "todos",
  numerosPermitidos: null,
}

describe("VitrinePublicaClient — WhatsApp (pareamento e alcance)", () => {
  it("iniciarPareamentoWhatsapp chama POST .../whatsapp/qr sem token e devolve o contrato", async () => {
    const request = vi.fn().mockResolvedValue(qrRespostaValida)
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.iniciarPareamentoWhatsapp(TOKEN)).resolves.toEqual(qrRespostaValida)
    expect(request).toHaveBeenCalledWith(
      "POST",
      `/vitrine/pedidos/${TOKEN}/whatsapp/qr`,
      { auth: "none" },
    )
  })

  it("iniciarPareamentoWhatsapp rejeita QR fora do contrato (não-data URL)", async () => {
    const request = vi.fn().mockResolvedValue({ ...qrRespostaValida, qr: "https://x/qr.png" })
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.iniciarPareamentoWhatsapp(TOKEN)).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })

  it("obterWhatsapp chama GET .../whatsapp sem token e valida strict", async () => {
    const request = vi.fn().mockResolvedValue(pollRespostaValida)
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.obterWhatsapp(TOKEN)).resolves.toEqual(pollRespostaValida)
    expect(request).toHaveBeenCalledWith(
      "GET",
      `/vitrine/pedidos/${TOKEN}/whatsapp`,
      { auth: "none" },
    )
  })

  it("obterWhatsapp rejeita resposta com chave fora do contrato (accountId vazada)", async () => {
    const request = vi
      .fn()
      .mockResolvedValue({ ...pollRespostaValida, accountId: "wa-123" })
    const client = new VitrinePublicaClient({ request } as never)

    await expect(client.obterWhatsapp(TOKEN)).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })

  it("definirAlcanceWhatsapp valida o request localmente antes de sair (whitelist vazia)", async () => {
    const request = vi.fn()
    const client = new VitrinePublicaClient({ request } as never)

    await expect(
      client.definirAlcanceWhatsapp(TOKEN, { alcance: "whitelist", numerosPermitidos: [] }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_REQUEST" })
    expect(request).not.toHaveBeenCalled()
  })

  it("definirAlcanceWhatsapp rejeita número fora do E.164 localmente", async () => {
    const request = vi.fn()
    const client = new VitrinePublicaClient({ request } as never)

    await expect(
      client.definirAlcanceWhatsapp(TOKEN, {
        alcance: "whitelist",
        numerosPermitidos: ["11999998888"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" })
    expect(request).not.toHaveBeenCalled()
  })

  it("definirAlcanceWhatsapp envia PUT com body do contrato e devolve o estado salvo", async () => {
    const request = vi.fn().mockResolvedValue({
      alcance: "whitelist",
      numerosPermitidos: ["+5511999998888"],
    })
    const client = new VitrinePublicaClient({ request } as never)

    const resposta = await client.definirAlcanceWhatsapp(TOKEN, {
      alcance: "whitelist",
      numerosPermitidos: ["+5511999998888"],
    })
    expect(resposta).toEqual({ alcance: "whitelist", numerosPermitidos: ["+5511999998888"] })
    expect(request).toHaveBeenCalledWith(
      "PUT",
      `/vitrine/pedidos/${TOKEN}/whatsapp/alcance`,
      {
        body: { alcance: "whitelist", numerosPermitidos: ["+5511999998888"] },
        auth: "none",
      },
    )
  })

  it("definirAlcanceWhatsapp propaga 400 do backend e rejeita resposta fora do contrato", async () => {
    const request = vi
      .fn()
      .mockRejectedValue(new ApiClientError(400, "BAD_REQUEST", "Configuração de alcance inválida"))
    const client = new VitrinePublicaClient({ request } as never)

    await expect(
      client.definirAlcanceWhatsapp(TOKEN, { alcance: "todos" }),
    ).rejects.toMatchObject({ status: 400 })

    const request2 = vi.fn().mockResolvedValue({ alcance: "todos" })
    const client2 = new VitrinePublicaClient({ request: request2 } as never)
    await expect(client2.definirAlcanceWhatsapp(TOKEN, { alcance: "todos" })).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })
})
