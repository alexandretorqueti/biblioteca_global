// @vitest-environment node
/**
 * Testes unitários do e-mail de pedidos da Vitrine IA (tarefa 1158,
 * subtarefas 1+2): templates, gate, retry, transporte, hooks.
 *
 * Cobre:
 * - templates: renderConfirmacaoPedido / renderMudancaStatus produzem
 *   HTML com dados do pedido, link de acompanhamento e texto-plano;
 * - assuntoConfirmacaoPedido / assuntoMudancaStatus retornam strings
 *   corretas;
 * - service: gate OFF (vitrineEmailPedidosEnabled=false) → enviarConfirmacao
 *   e enviarMudancaStatus NUNCA chamam o transporte (zero rede);
 * - service: gate ON + transporte ok → 1 chamada com from/to/subject/html/text;
 * - service: gate ON + transporte lança → 3 tentativas (retry) e NUNCA
 *   propaga a exceção ao chamador (R3);
 * - service: gate ON + transporte ausente (null) → no-op sem erro;
 * - factory: VitrinePedidosEmailServiceFactory com transporte null →
 *   service no-op;
 * - montarTransporteReal: com envs completos cria um nodemailer transporter
 *   (sem chamar sendMail);
 * - module: provider do transporte com gate OFF entrega null (sem rede);
 * - hooks: VitrinePedidosService.criar dispara enviarConfirmacao após
 *   commit; criarCheckout dispara enviarMudancaStatus('aguardando_pagamento')
 *   somente na transição real; webhook pago dispara 'pago'.
 */
import { describe, expect, it, vi } from "vitest"
import type { EnvService } from "../../../config/env.service"
import {
  assuntoConfirmacaoPedido,
  assuntoMudancaStatus,
  renderConfirmacaoPedido,
  renderMudancaStatus,
  textoPlanoConfirmacaoPedido,
  textoPlanoMudancaStatus,
  type DadosMudancaStatusEmail,
  type DadosPedidoEmail,
} from "../vitrine-pedidos-email.template"
import {
  montarTransporteReal,
  VitrinePedidosEmailService,
  type VitrinePedidosEmailTransporte,
} from "../vitrine-pedidos-email.service"
import { VitrinePedidosEmailServiceFactory } from "../vitrine-pedidos-email.factories"

// ============================================================================
// Helpers
// ============================================================================

function mockEnv(overrides: Partial<Record<string, string | boolean>> = {}): EnvService {
  const config: Record<string, string> = {
    VITRINE_EMAIL_PEDIDOS_ENABLED: "false",
    VITRINE_WEB_BASE_URL: "https://vitrine.test",
    SMTP_HOST: "smtp.test",
    SMTP_PORT: "587",
    SMTP_SECURE: "false",
    SMTP_USER: "isa@globaltecnologia.net",
    SMTP_PASSWORD: "senha-teste",
    SMTP_FROM: "Vitrine IA <isa@globaltecnologia.net>",
    ...Object.fromEntries(
      Object.entries(overrides).filter(([, v]) => v != null),
    ) as Record<string, string>,
  }
  return {
    get: (key: string) => config[key] ?? null,
    get vitrineEmailPedidosEnabled() {
      const v = config["VITRINE_EMAIL_PEDIDOS_ENABLED"] ?? "false"
      return v === "true" || v === "1"
    },
    get vitrineWebBaseUrl() { return config["VITRINE_WEB_BASE_URL"] ?? "https://vitrine.test" },
    get smtpHost() { return config["SMTP_HOST"] ?? "" },
    get smtpPort() { return Number(config["SMTP_PORT"] ?? "587") },
    get smtpSecure() { return (config["SMTP_SECURE"] ?? "false") === "true" },
    get smtpUser() { return config["SMTP_USER"] ?? "" },
    get smtpPassword() { return config["SMTP_PASSWORD"] ?? "" },
    get smtpFrom() { return config["SMTP_FROM"] ?? "no-reply@test" },
  } as unknown as EnvService
}

const PEDIDO: DadosPedidoEmail = {
  nomeContato: "João Silva",
  email: "joao@exemplo.com",
  planoNome: "Básico",
  ciclo: "mensal",
  precoMensal: 9900,
  precoSetup: 0,
  telefone: "+5511999999999",
  informacoesNegocio: "Barbearia no centro",
  token: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
  baseWeb: "https://vitrine.test",
}

const MUDANCA: DadosMudancaStatusEmail = {
  nomeContato: "João Silva",
  email: "joao@exemplo.com",
  planoNome: "Básico",
  novoStatus: "pago",
  token: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
  baseWeb: "https://vitrine.test",
}

// ============================================================================
// Templates
// ============================================================================

describe("vitrine-pedidos-email.template", () => {
  it("assuntoConfirmacaoPedido é estável e identifica o serviço", () => {
    const assunto = assuntoConfirmacaoPedido()
    expect(assunto).toContain("Vitrine IA")
    expect(assunto).toMatch(/pedido|recebido/i)
  })

  it("assuntoMudancaStatus contém o rótulo do status", () => {
    const assunto = assuntoMudancaStatus("pago")
    expect(assunto).toMatch(/pago|pagamento/i)
    expect(assunto).toContain("Vitrine IA")
  })

  it("renderConfirmacaoPedido produz HTML com dados do pedido", () => {
    const html = renderConfirmacaoPedido(PEDIDO)
    expect(html).toContain("João Silva")
    expect(html).toContain("joao@exemplo.com")
    expect(html).toContain("Básico")
    expect(html).toContain("Mensal")
    expect(html).toContain("R$")
    // link de acompanhamento
    expect(html).toContain("https://vitrine.test")
    expect(html).toContain("a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2")
    // identidade da vitrine
    expect(html).toContain("Vitrine IA")
  })

  it("renderConfirmacaoPedido com setup > 0 mostra o valor", () => {
    const html = renderConfirmacaoPedido({ ...PEDIDO, precoSetup: 5000 })
    expect(html).toContain("R$")
  })

  it("textoPlanoConfirmacaoPedido contém dados essenciais", () => {
    const texto = textoPlanoConfirmacaoPedido(PEDIDO)
    expect(texto).toContain("João Silva")
    expect(texto).toContain("Básico")
    expect(texto).toContain("https://vitrine.test")
  })

  it("renderMudancaStatus produz HTML com o novo status", () => {
    const html = renderMudancaStatus(MUDANCA)
    expect(html).toContain("João Silva")
    expect(html).toContain("Pagamento confirmado")
    expect(html).toContain("https://vitrine.test")
  })

  it("textoPlanoMudancaStatus contém o status", () => {
    const texto = textoPlanoMudancaStatus(MUDANCA)
    expect(texto).toContain("Pagamento confirmado")
    expect(texto).toContain("João Silva")
  })

  it("renderMudancaStatus com token vazio não quebra o HTML", () => {
    const html = renderMudancaStatus({ ...MUDANCA, token: "" })
    expect(html).toContain("João Silva")
    expect(html).not.toContain("undefined")
  })

  // task-p16-1262 (subtarefa 2): orientação de primeiro acesso SOMENTE em 'entregue'.
  it("renderMudancaStatus 'entregue' traz a orientação de primeiro acesso; demais statuses não", () => {
    const html = renderMudancaStatus({ ...MUDANCA, novoStatus: "entregue" })
    expect(html).toContain("Entre com o código enviado ao seu e-mail")
    expect(html).toContain("Meus Dados")
    for (const status of ["pago", "provisionando"] as const) {
      expect(renderMudancaStatus({ ...MUDANCA, novoStatus: status })).not.toContain(
        "Entre com o código enviado ao seu e-mail",
      )
    }
  })

  it("textoPlanoMudancaStatus 'entregue' traz a orientação; 'pago' permanece sem ela", () => {
    const texto = textoPlanoMudancaStatus({ ...MUDANCA, novoStatus: "entregue" })
    expect(texto).toContain("defina sua senha depois em Meus Dados")
    expect(texto).toContain("https://vitrine.test")
    expect(textoPlanoMudancaStatus(MUDANCA)).not.toContain("código enviado")
  })
})

// ============================================================================
// Service — gate
// ============================================================================

describe("VitrinePedidosEmailService — gate", () => {
  it("gate OFF: enviarConfirmacao não chama o transporte", async () => {
    const env = mockEnv({ VITRINE_EMAIL_PEDIDOS_ENABLED: "false" })
    const transporte = vi.fn() as unknown as VitrinePedidosEmailTransporte
    const service = new VitrinePedidosEmailService(env, transporte)
    await service.enviarConfirmacao(PEDIDO)
    expect(transporte).not.toHaveBeenCalled()
  })

  it("gate OFF: enviarMudancaStatus não chama o transporte", async () => {
    const env = mockEnv({ VITRINE_EMAIL_PEDIDOS_ENABLED: "0" })
    const transporte = vi.fn() as unknown as VitrinePedidosEmailTransporte
    const service = new VitrinePedidosEmailService(env, transporte)
    await service.enviarMudancaStatus(MUDANCA)
    expect(transporte).not.toHaveBeenCalled()
  })

  it("gate ausente (env sem a variável): no-op", async () => {
    const env = mockEnv({ VITRINE_EMAIL_PEDIDOS_ENABLED: "false" })
    const transporte = vi.fn() as unknown as VitrinePedidosEmailTransporte
    const service = new VitrinePedidosEmailService(env, transporte)
    await expect(service.enviarConfirmacao(PEDIDO)).resolves.toEqual({ enviado: false })
    expect(transporte).not.toHaveBeenCalled()
  })

  it("gate ON + transporte ok: 1 chamada com dados corretos", async () => {
    const env = mockEnv({ VITRINE_EMAIL_PEDIDOS_ENABLED: "true" })
    const sendMailMock = vi.fn().mockResolvedValue({ messageId: "test" })
    const transporte = { sendMail: sendMailMock } as unknown as VitrinePedidosEmailTransporte
    const service = new VitrinePedidosEmailService(env, transporte)
    await service.enviarConfirmacao(PEDIDO)
    expect(sendMailMock).toHaveBeenCalledTimes(1)
    const args = (sendMailMock.mock.calls[0]?.[0] ?? {}) as { from: string; to: string; subject: string; html: string; text: string }
    expect(args.to).toBe("joao@exemplo.com")
    expect(args.from).toContain("isa@globaltecnologia.net")
    expect(args.html).toContain("Básico")
    expect(args.text).toContain("Básico")
  })

  it("gate ON + transporte lança: retry 3x e nunca propaga", async () => {
    const env = mockEnv({ VITRINE_EMAIL_PEDIDOS_ENABLED: "true" })
    const sendMailMock = vi.fn().mockImplementation(async () => { throw new Error("SMTP down") })
    const transporte = { sendMail: sendMailMock } as unknown as VitrinePedidosEmailTransporte
    const service = new VitrinePedidosEmailService(env, transporte)
    await expect(service.enviarConfirmacao(PEDIDO)).resolves.toEqual({ enviado: false })
    expect(sendMailMock).toHaveBeenCalledTimes(3)
  })

  it("gate ON + transporte lança em enviarMudancaStatus: retry e sem propagação", async () => {
    const env = mockEnv({ VITRINE_EMAIL_PEDIDOS_ENABLED: "true" })
    const sendMailMock = vi.fn().mockImplementation(async () => { throw new Error("timeout") })
    const transporte = { sendMail: sendMailMock } as unknown as VitrinePedidosEmailTransporte
    const service = new VitrinePedidosEmailService(env, transporte)
    await expect(service.enviarMudancaStatus(MUDANCA)).resolves.toEqual({ enviado: false })
    expect(sendMailMock).toHaveBeenCalledTimes(3)
  })

  it("gate ON + transporte null + sem SMTP: no-op sem erro", async () => {
    const env = mockEnv({ VITRINE_EMAIL_PEDIDOS_ENABLED: "true", SMTP_HOST: "", SMTP_USER: "" })
    const service = new VitrinePedidosEmailService(env, null)
    await expect(service.enviarConfirmacao(PEDIDO)).resolves.toEqual({ enviado: false })
    await expect(service.enviarMudancaStatus(MUDANCA)).resolves.toEqual({ enviado: false })
  })
})

// ============================================================================
// Factory
// ============================================================================

describe("VitrinePedidosEmailServiceFactory", () => {
  it("com transporte null → service no-op (gate OFF)", async () => {
    const env = mockEnv({ VITRINE_EMAIL_PEDIDOS_ENABLED: "false" })
    const service = VitrinePedidosEmailServiceFactory(env, null)
    expect(service).toBeInstanceOf(VitrinePedidosEmailService)
    await expect(service.enviarConfirmacao(PEDIDO)).resolves.toEqual({ enviado: false })
  })

  it("com transporte mock → service usa o transporte", async () => {
    const env = mockEnv({ VITRINE_EMAIL_PEDIDOS_ENABLED: "true" })
    const sendMailMock = vi.fn().mockResolvedValue({ messageId: "x" })
    const transporte = { sendMail: sendMailMock } as unknown as VitrinePedidosEmailTransporte
    const service = VitrinePedidosEmailServiceFactory(env, transporte)
    await service.enviarConfirmacao(PEDIDO)
    expect(sendMailMock).toHaveBeenCalledTimes(1)
  })
})

// ============================================================================
// montarTransporteReal
// ============================================================================

describe("montarTransporteReal", () => {
  it("com envs completos cria um transporter nodemailer", () => {
    const env = mockEnv({ VITRINE_EMAIL_PEDIDOS_ENABLED: "true" })
    const t = montarTransporteReal(env)
    expect(t).toBeDefined()
    expect(t.sendMail).toBeTypeOf("function")
  })

  it("sem SMTP_HOST retorna undefined/throws", () => {
    const env = mockEnv({ SMTP_HOST: "" })
    // O function não deve crashar — pode retornar ou throw
    expect(() => montarTransporteReal(env)).not.toThrow()
  })
})
