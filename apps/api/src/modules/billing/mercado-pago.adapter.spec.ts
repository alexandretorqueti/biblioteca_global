// @vitest-environment node
import { createHmac } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MercadoPagoAdapter, MercadoPagoApiError } from "./mercado-pago.adapter"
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

  // ── Assinatura recorrente real (preapproval — tarefa 1268) ──────────────

  const basePreapprovalInput = {
    externalReference: "vitrine-pedido:42",
    payerEmail: "comprador@example.com",
    planName: "Atendente Virtual — Pro",
    recurringAmountInCents: 4990,
    cycle: "monthly" as const,
    firstChargeAmountInCents: 14980,
    checkoutSuccessUrl: "https://app.test/vitrine-ia/pedido/tok-1",
    checkoutFailureUrl: "https://app.test/vitrine-ia/pedido/tok-1?erro=falha",
    checkoutPendingUrl: "https://app.test/vitrine-ia/pedido/tok-1?estado=pendente",
  }

  it("cria preapproval mensal com payload exato: mensalidade recorrente, primeira cobrança isolada e back_urls", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "pre-1", init_point: "https://mp.test/preapproval" }), { status: 201 }))
    const adapter = new MercadoPagoAdapter(env)

    const checkout = await adapter.createPreapproval!(basePreapprovalInput)

    expect(checkout).toEqual({ preapprovalId: "pre-1", checkoutUrl: "https://mp.test/preapproval" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.mercadopago.test/preapproval")
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(init.method).toBe("POST")
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer access-token")
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    expect(body).toEqual({
      payer_email: "comprador@example.com",
      reason: "Atendente Virtual — Pro",
      external_reference: "vitrine-pedido:42",
      back_url: "https://app.test/vitrine-ia/pedido/tok-1",
      back_urls: {
        success: "https://app.test/vitrine-ia/pedido/tok-1",
        failure: "https://app.test/vitrine-ia/pedido/tok-1?erro=falha",
        pending: "https://app.test/vitrine-ia/pedido/tok-1?estado=pendente",
      },
      auto_recurring: {
        frequency: 1,
        frequency_type: "months",
        transaction_amount: 49.9,
        currency_id: "BRL",
      },
      first_charge_amount: 149.8,
    })
    // Sem notificationUrl → chave ausente (payload do painel/fluxo legado intacto).
    expect(body).not.toHaveProperty("notification_url")
  })

  it("pré-aprovação anual recorrre em frequência de 12 meses mantendo a soma mensal", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "pre-2", init_point: "https://mp.test/preapproval" }), { status: 201 }))
    const adapter = new MercadoPagoAdapter(env)

    // Regra vigente: anual = 12 × mensalidade no recorrência; 1ª cobrança = setup + 1ª.
    await adapter.createPreapproval!({
      ...basePreapprovalInput,
      cycle: "yearly",
      recurringAmountInCents: 4990 * 12,
      firstChargeAmountInCents: 10000 + 4990,
      currency: "BRL",
    })

    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)) as Record<string, unknown>
    const autoRecurring = body.auto_recurring as Record<string, unknown>
    expect(autoRecurring.frequency).toBe(12)
    expect(autoRecurring.frequency_type).toBe("months")
    expect(autoRecurring.transaction_amount).toBeCloseTo(4990 * 12 / 100, 2)
    expect(body.first_charge_amount).toBeCloseTo(149.9, 2)
  })

  it("inclui notification_url no preapproval quando definida", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "pre-3", init_point: "https://mp.test/pa" }), { status: 201 }))
    const adapter = new MercadoPagoAdapter(env)

    await adapter.createPreapproval!({
      ...basePreapprovalInput,
      notificationUrl: "https://biblioteca-api.webconnect.com.br/api/vitrine/pagamentos/webhook",
    })

    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)) as Record<string, unknown>
    expect(body.notification_url).toBe("https://biblioteca-api.webconnect.com.br/api/vitrine/pagamentos/webhook")
  })

  it("aceita sandbox_init_point como checkout hospedado da pré-aprovação", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "pre-4", sandbox_init_point: "https://sandbox.mp.test/pa" }), { status: 201 }))
    const adapter = new MercadoPagoAdapter(env)

    const checkout = await adapter.createPreapproval!(basePreapprovalInput)
    expect(checkout).toEqual({ preapprovalId: "pre-4", checkoutUrl: "https://sandbox.mp.test/pa" })
  })

  it("falha quando o preapproval não retorna id ou checkout hospedado", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "pre-5" }), { status: 201 }))
    const adapter = new MercadoPagoAdapter(env)

    await expect(adapter.createPreapproval!(basePreapprovalInput))
      .rejects.toThrow("Mercado Pago não retornou checkout de assinatura recorrente")
  })

  it("consulta estado do preapproval com próxima cobrança e codifica o id na rota", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: "pre-9", status: "authorized", next_payment_date: "2026-12-20T12:00:00.000-03:00",
      }), { status: 200 }))
    const adapter = new MercadoPagoAdapter(env)

    const state = await adapter.getPreapprovalState!("pre/9")

    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.mercadopago.test/preapproval/pre%2F9")
    expect(state).toEqual({ id: "pre-9", status: "authorized", nextPaymentDate: "2026-12-20T12:00:00.000-03:00" })
  })

  it("omite nextPaymentDate quando o PSP não informa a data e mantém status textual", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "pre-10", status: "pending" }), { status: 200 }))
    const adapter = new MercadoPagoAdapter(env)

    const state = await adapter.getPreapprovalState!("pre-10")
    expect(state).toEqual({ id: "pre-10", status: "pending" })
    expect(state).not.toHaveProperty("nextPaymentDate")
  })

  it("lança em estado de preapproval com shape inválido", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "authorized" }), { status: 200 }))
    const adapter = new MercadoPagoAdapter(env)

    await expect(adapter.getPreapprovalState!("pre-x")).rejects.toThrow("Mercado Pago retornou assinatura recorrente inválida")
  })

  it("cancela preapproval enviando status cancelled no PUT", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "pre-11", status: "cancelled" }), { status: 200 }))
    const adapter = new MercadoPagoAdapter(env)

    const state = await adapter.cancelSubscription!("pre-11")

    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.mercadopago.test/preapproval/pre-11")
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(init.method).toBe("PUT")
    expect(JSON.parse(String(init.body))).toEqual({ status: "cancelled" })
    expect(state).toEqual({ id: "pre-11", status: "cancelled" })
  })

  it.each([
    { status: 404, label: "inexistente" },
    { status: 401, label: "não autorizada" },
  ])("mapeia cancelamento com HTTP $status ($label) como MercadoPagoApiError tipado", async ({ status }) => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "not found" }), { status }))
    const adapter = new MercadoPagoAdapter(env)

    const promise = adapter.cancelSubscription!("pre-404")
    await expect(promise).rejects.toBeInstanceOf(MercadoPagoApiError)
    await expect(promise).rejects.toMatchObject({ status, name: "MercadoPagoApiError" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("lista pagamentos do preapproval para o reconciler (query preapproval_id, shape defensivo)", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        paging: { total: 3, limit: 30, offset: 0 },
        results: [
          { id: 111, status: "approved", external_reference: "vitrine-pedido:42", metadata: { preapproval_id: "pre-1" } },
          { id: "112", status: "pending" },
          { status: "approved" },
          "lixo",
          null,
        ],
      }), { status: 200 }))
    const adapter = new MercadoPagoAdapter(env)

    const payments = await adapter.listPaymentsByPreapproval!("pre-1")

    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.mercadopago.test/v1/payments?preapproval_id=pre-1")
    // Entradas sem id/sem status são descartadas; numérico vira string; extras preservados.
    expect(payments).toEqual([
      { id: "111", status: "approved", externalReference: "vitrine-pedido:42", metadata: { preapproval_id: "pre-1" } },
      { id: "112", status: "pending" },
    ])
  })

  it("retorna lista vazia quando a busca de pagamentos vem sem results (sem lançar)", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ paging: { total: 0 } }), { status: 200 }))
    const adapter = new MercadoPagoAdapter(env)

    await expect(adapter.listPaymentsByPreapproval!("pre-empty")).resolves.toEqual([])
  })

  it("lança MercadoPagoApiError quando a busca de pagamentos falha no transporte (reconciler distingue indisponibilidade)", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "down" }), { status: 503 }))
    const adapter = new MercadoPagoAdapter(env)

    await expect(adapter.listPaymentsByPreapproval!("pre-1")).rejects.toBeInstanceOf(MercadoPagoApiError)
  })

  it("não envia dados sensíveis nem chama outro endpoint na criação do preapproval", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "pre-12", init_point: "https://mp.test/pa" }), { status: 201 }))
    const adapter = new MercadoPagoAdapter(env)

    await adapter.createPreapproval!(basePreapprovalInput)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const sentBody = String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)
    expect(sentBody).not.toMatch(/number|cvv|security_code|expiration/i)
  })
})
