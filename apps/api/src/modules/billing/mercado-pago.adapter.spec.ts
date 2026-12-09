// @vitest-environment node
import { createHmac } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MercadoPagoAdapter } from "./mercado-pago.adapter"
import type { EnvService } from "../../config/env.service"

const env = {
  pspApiUrl: "https://api.mercadopago.test",
  pspAccessToken: "access-token",
  pspWebhookSecret: "webhook-secret",
  pspTimeoutMs: 1000,
} as EnvService

afterEach(() => vi.restoreAllMocks())

describe("MercadoPagoAdapter", () => {
  it("cria customer e checkout sem enviar dados sensíveis de pagamento", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "cus-1" }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "pref-1", init_point: "https://mp.test/checkout" }), { status: 201 }))
    const adapter = new MercadoPagoAdapter(env)

    const customer = await adapter.createCustomer({ externalReference: "tenant:t1", name: "Ana", email: "ana@example.com" })
    const checkout = await adapter.createSubscription({
      externalReference: "assinatura:1",
      customerId: customer.id,
      planName: "Pro",
      amountInCents: 9900,
      currency: "BRL",
      cycle: "monthly",
      payerEmail: "ana@example.com",
      checkoutSuccessUrl: "https://app.test/sucesso",
      checkoutFailureUrl: "https://app.test/falha",
      checkoutPendingUrl: "https://app.test/pendente",
    })

    expect(checkout).toEqual({ subscriptionId: "pref-1", checkoutUrl: "https://mp.test/checkout" })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const sentBody = String(fetchMock.mock.calls[1]?.[1]?.body)
    expect(sentBody).not.toMatch(/number|cvv|security_code|expiration/i)
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://api.mercadopago.test/checkout/preferences")
  })

  it("inclui notification_url https no body da preference quando fornecida", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "pref-2", init_point: "https://mp.test/checkout" }), { status: 201 }))
    const adapter = new MercadoPagoAdapter(env)

    await adapter.createSubscription({
      externalReference: "pedido:208",
      customerId: "cus-1",
      planName: "Agente Vitrine",
      amountInCents: 179700,
      currency: "BRL",
      cycle: "monthly",
      payerEmail: "comprador@testuser.com",
      checkoutSuccessUrl: "https://app.test/sucesso",
      checkoutFailureUrl: "https://app.test/falha",
      checkoutPendingUrl: "https://app.test/pendente",
      notificationUrl: "https://biblioteca-api.webconnect.com.br/api/vitrine/pagamentos/webhook",
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(typeof body.notification_url).toBe("string")
    expect(String(body.notification_url).startsWith("https://")).toBe(true)
    expect(body.notification_url).toBe("https://biblioteca-api.webconnect.com.br/api/vitrine/pagamentos/webhook")
  })

  it("omite a chave notification_url quando não fornecida (painel billing inalterado)", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "pref-3", init_point: "https://mp.test/checkout" }), { status: 201 }))
    const adapter = new MercadoPagoAdapter(env)

    await adapter.createSubscription({
      externalReference: "assinatura:2",
      customerId: "cus-1",
      planName: "Pro",
      amountInCents: 9900,
      currency: "BRL",
      cycle: "monthly",
      payerEmail: "ana@example.com",
      checkoutSuccessUrl: "https://app.test/sucesso",
      checkoutFailureUrl: "https://app.test/falha",
      checkoutPendingUrl: "https://app.test/pendente",
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(body).not.toHaveProperty("notification_url")
  })

  it("divide nome composto em first_name e last_name e busca pagamento por id", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "cus-1" }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: "pay-1", status: "approved", external_reference: "assinatura:7",
        metadata: { subscription_id: "7" },
      }), { status: 200 }))
    const adapter = new MercadoPagoAdapter(env)

    await adapter.createCustomer({ externalReference: "tenant:t1", name: "Ana Maria Silva", email: "ana@example.com" })
    const payment = await adapter.getPayment("pay-1")

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      first_name: "Ana", last_name: "Maria Silva",
    })
    expect(payment).toEqual({
      id: "pay-1", status: "approved", externalReference: "assinatura:7",
      metadata: { subscription_id: "7" },
    })
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://api.mercadopago.test/v1/payments/pay-1")
  })

  it("não envia last_name para nome de uma palavra", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "cus-1" }), { status: 201 }))
    const adapter = new MercadoPagoAdapter(env)

    await adapter.createCustomer({ externalReference: "tenant:t1", name: "Ana", email: "ana@example.com" })

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      email: "ana@example.com", first_name: "Ana", external_reference: "tenant:t1",
    })
  })

  it.each([
    { nome: "Ana Li", first_name: "Ana Li", last_name: undefined },
    { nome: "Ana L", first_name: "Ana L", last_name: undefined },
    { nome: "Jo Li Yu", first_name: "Jo Li Yu", last_name: undefined },
    { nome: "Ana   Li", first_name: "Ana Li", last_name: undefined },
    { nome: "Ana Li Silva", first_name: "Ana Li", last_name: "Silva" },
    { nome: "Maria Fernanda Silva Jose", first_name: "Maria", last_name: "Fernanda Silva Jose" },
    { nome: "José Ângü Ana", first_name: "José", last_name: "Ângü Ana" },
    { nome: "Maria    Fernanda  Silva   Jose", first_name: "Maria", last_name: "Fernanda Silva Jose" },
  ])("sanitiza o nome $nome antes de enviar ao MP (sem fragmento <3 em last_name)", async ({ nome, first_name, last_name }) => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "cus-1" }), { status: 201 }))
    const adapter = new MercadoPagoAdapter(env)

    await adapter.createCustomer({ externalReference: "tenant:t1", name: nome, email: "ana@example.com" })

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(body.first_name).toBe(first_name)
    if (last_name === undefined) {
      expect(body).not.toHaveProperty("last_name")
    } else {
      expect(body.last_name).toBe(last_name)
      for (const fragmento of String(body.last_name).split(" ")) {
        expect(fragmento.length).toBeGreaterThanOrEqual(3)
      }
    }
  })

  it("mantém payload idêntico ao atual para nomes cujas partes já respeitam o mínimo do MP", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "cus-1" }), { status: 201 }))
    const adapter = new MercadoPagoAdapter(env)

    await adapter.createCustomer({ externalReference: "tenant:t1", name: "Ana Maria Silva", email: "ana@example.com" })

    // Mesmo shape do comportamento histórico: primeiro fragmento = first_name, demais = last_name.
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      email: "ana@example.com", first_name: "Ana", last_name: "Maria Silva", external_reference: "tenant:t1",
    })
  })

  it.each([
    ["válida", true],
    ["ausente", false],
    ["inválida", false],
  ])("valida assinatura HMAC %s", (_name, valid) => {
    const adapter = new MercadoPagoAdapter(env)
    const dataId = "evt-1"
    const requestId = "request-1"
    const timestamp = "1730000000"
    const manifest = `id:${dataId};request-id:${requestId};ts:${timestamp};`
    const signature = createHmac("sha256", env.pspWebhookSecret).update(manifest).digest("hex")
    const input = valid === true
      ? { rawBody: "{}", dataId, requestId, signature: `ts=${timestamp},v1=${signature}` }
      : _name === "ausente"
        ? { rawBody: "{}", dataId, requestId }
        : { rawBody: "{}", dataId, requestId, signature: `ts=${timestamp},v1=invalid` }
    expect(adapter.validateWebhookSignature(input)).toBe(valid)
  })

  it("aborta transporte quando o PSP excede o timeout", async () => {
    const adapter = new MercadoPagoAdapter({ ...env, pspTimeoutMs: 1 } as EnvService)
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
    }))
    await expect(adapter.createCustomer({ externalReference: "tenant:t1", name: "Ana", email: "ana@example.com" }))
      .rejects.toThrow()
  })

  const existingCustomerError = {
    cause: [{ code: 101, description: "the customer already exist", customer_id: "cus-forjado" }],
  }

  it("reusa customer por e-mail quando o MP responde code 101 (fonte é a busca, não customer_id da causa)", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(existingCustomerError), { status: 409 }))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ paging: { total: 1 }, results: [{ id: "cus-antigo", email: "ana@example.com" }] }),
        { status: 200 },
      ))
    const adapter = new MercadoPagoAdapter(env)

    const customer = await adapter.createCustomer({ externalReference: "tenant:t1", name: "Ana", email: "ana@example.com" })

    expect(customer).toEqual({ id: "cus-antigo" })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://api.mercadopago.test/v1/customers/search?email=ana%40example.com")
    const searchHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>
    expect(searchHeaders.Authorization).toBe("Bearer access-token")
  })

  it("não busca customer para erro sem code 101 e mantém a mensagem original", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ cause: [{ code: 999, description: "other" }] }), { status: 400 }))
    const adapter = new MercadoPagoAdapter(env)

    await expect(adapter.createCustomer({ externalReference: "tenant:t1", name: "Ana", email: "ana@example.com" }))
      .rejects.toThrow("Mercado Pago respondeu HTTP 400")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("relança o erro original quando a busca por e-mail não retorna id", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(existingCustomerError), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ paging: { total: 0 }, results: [] }), { status: 200 }))
    const adapter = new MercadoPagoAdapter(env)

    await expect(adapter.createCustomer({ externalReference: "tenant:t1", name: "Ana", email: "ana@example.com" }))
      .rejects.toThrow("Mercado Pago respondeu HTTP 409")
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("relança o erro original quando a busca por e-mail falha", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(existingCustomerError), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "search down" }), { status: 500 }))
    const adapter = new MercadoPagoAdapter(env)

    await expect(adapter.createCustomer({ externalReference: "tenant:t1", name: "Ana", email: "ana@example.com" }))
      .rejects.toThrow("Mercado Pago respondeu HTTP 409")
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("trata erro com corpo não-JSON como hoje, sem tentar busca", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("<html>Gateway Timeout</html>", { status: 504 }))
    const adapter = new MercadoPagoAdapter(env)

    await expect(adapter.createCustomer({ externalReference: "tenant:t1", name: "Ana", email: "ana@example.com" }))
      .rejects.toThrow("Mercado Pago respondeu HTTP 504")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("aciona a busca quando code 101 vem como string", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ cause: [{ code: "101", description: "the customer already exist" }] }),
        { status: 400 },
      ))
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [{ id: "cus-string-code" }] }), { status: 200 }))
    const adapter = new MercadoPagoAdapter(env)

    const customer = await adapter.createCustomer({ externalReference: "tenant:t1", name: "Ana", email: "ana@example.com" })

    expect(customer).toEqual({ id: "cus-string-code" })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("usa elements como fallback quando results está ausente na busca", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(existingCustomerError), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ elements: [{ id: "cus-element" }] }), { status: 200 }))
    const adapter = new MercadoPagoAdapter(env)

    const customer = await adapter.createCustomer({ externalReference: "tenant:t1", name: "Ana", email: "ana@example.com" })

    expect(customer).toEqual({ id: "cus-element" })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
