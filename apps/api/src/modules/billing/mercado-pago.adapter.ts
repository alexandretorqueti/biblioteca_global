import { Injectable } from "@nestjs/common"
import { createHmac, timingSafeEqual } from "node:crypto"
import { EnvService } from "../../config/env.service"
import type {
  BillingCheckout,
  BillingCustomer,
  BillingCustomerInput,
  BillingPayment,
  BillingPreapprovalCheckout,
  BillingPreapprovalInput,
  BillingPreapprovalState,
  BillingSubscriptionInput,
  BillingSubscriptionState,
  PspBillingGateway,
  WebhookSignatureInput,
} from "./psp-billing.gateway"

interface MercadoPagoResponse {
  id?: string | number
  init_point?: string
  sandbox_init_point?: string
  status?: string
  external_reference?: string
  metadata?: unknown
  next_payment_date?: string
  prepayment_id?: string | number
  preapproval_id?: string | number
  transaction_amount?: number
  date_approved?: string
  date_created?: string
}

/** Erro de resposta HTTP !=ok do Mercado Pago, com corpo parseado quando possível. */
export class MercadoPagoApiError extends Error {
  readonly status: number
  readonly body: unknown

  constructor(message: string, status: number, body: unknown) {
    super(message)
    this.name = "MercadoPagoApiError"
    this.status = status
    this.body = body
  }
}

/** Adaptador Mercado Pago usando somente fetch nativo e checkout hospedado. */
@Injectable()
export class MercadoPagoAdapter implements PspBillingGateway {
  /** Mínimo de caracteres por fragmento de sobrenome aceito pelo MP (code 108 abaixo disso). */
  private static readonly MIN_FRAGMENTO_NOME = 3

  private readonly baseUrl: string
  private readonly timeoutMs: number

  constructor(private readonly env: EnvService) {
    this.baseUrl = env.pspApiUrl.replace(/\/$/, "")
    this.timeoutMs = env.pspTimeoutMs
  }

  async createCustomer(input: BillingCustomerInput): Promise<BillingCustomer> {
    let response: Response
    try {
      response = await this.request("/v1/customers", {
        method: "POST",
        body: JSON.stringify({
          email: input.email,
          ...this.customerName(input.name),
          external_reference: input.externalReference,
        }),
      })
    } catch (error) {
      // MP code 101: customer já existe para o e-mail — reusa o id via busca.
      if (this.isCustomerAlreadyExistsError(error)) {
        const existingId = await this.searchCustomerIdByEmail(input.email)
        if (existingId) return { id: existingId }
      }
      throw error
    }
    const data = await this.readJson(response)
    const id = this.stringId(data.id)
    if (!id) throw new Error("Mercado Pago não retornou o customer_id")
    return { id }
  }

  async createSubscription(input: BillingSubscriptionInput): Promise<BillingCheckout> {
    // A preferência hospedada aceita cartão, PIX e boleto. A recorrência é
    // representada pela referência/ciclo e confirmada pelo fluxo de billing.
    const response = await this.request("/checkout/preferences", {
      method: "POST",
      body: JSON.stringify({
        external_reference: input.externalReference,
        payer: { email: input.payerEmail },
        items: [{
          id: input.externalReference,
          title: input.planName,
          quantity: 1,
          unit_price: input.amountInCents / 100,
          currency_id: input.currency,
        }],
        payment_methods: {
          excluded_payment_types: [],
          installments: 12,
        },
        back_urls: {
          success: input.checkoutSuccessUrl,
          failure: input.checkoutFailureUrl,
          pending: input.checkoutPendingUrl,
        },
        auto_return: "approved",
        ...(input.notificationUrl ? { notification_url: input.notificationUrl } : {}),
        metadata: {
          customer_id: input.customerId,
          cycle: input.cycle,
        },
      }),
    })
    const data = await this.readJson(response)
    const id = this.stringId(data.id)
    const checkoutUrl = data.init_point ?? data.sandbox_init_point
    if (!id || typeof checkoutUrl !== "string" || checkoutUrl.length === 0) {
      throw new Error("Mercado Pago não retornou checkout hospedado")
    }
    return { subscriptionId: id, checkoutUrl }
  }

  async getSubscription(subscriptionId: string): Promise<BillingSubscriptionState> {
    const response = await this.request(`/checkout/preferences/${encodeURIComponent(subscriptionId)}`, {
      method: "GET",
    })
    const data = await this.readJson(response)
    const id = this.stringId(data.id)
    if (!id || typeof data.status !== "string") {
      throw new Error("Mercado Pago retornou assinatura inválida")
    }
    return { id, status: data.status }
  }

  /**
   * Assinatura recorrente real (API de Preapproval /preapproval): o MP
   * cobra a mensalidade automaticamente a cada ciclo no cartão. A primeira
   * cobrança isolada vai em `first_charge_amount`; a recorrência em
   * `auto_recurring.transaction_amount` com frequência 1 mês (mensal) ou
   * 12 meses (anual — mantém a regra de soma mensal vigente). `back_url` é o
   * campo nativo do preapproval; `back_urls` (success/failure/pending) é
   * enviado por paridade com o checkout hospedado de preferência. O
   * `init_point` retornado é a página hospedada de adesão.
   */
  async createPreapproval(input: BillingPreapprovalInput): Promise<BillingPreapprovalCheckout> {
    const response = await this.request("/preapproval", {
      method: "POST",
      body: JSON.stringify({
        payer_email: input.payerEmail,
        reason: input.planName,
        external_reference: input.externalReference,
        back_url: input.checkoutSuccessUrl,
        back_urls: {
          success: input.checkoutSuccessUrl,
          failure: input.checkoutFailureUrl,
          pending: input.checkoutPendingUrl,
        },
        auto_recurring: {
          frequency: input.cycle === "yearly" ? 12 : 1,
          frequency_type: "months",
          transaction_amount: input.recurringAmountInCents / 100,
          currency_id: input.currency ?? "BRL",
        },
        first_charge_amount: input.firstChargeAmountInCents / 100,
        ...(input.notificationUrl ? { notification_url: input.notificationUrl } : {}),
      }),
    })
    const data = await this.readJson(response)
    const id = this.stringId(data.id)
    const checkoutUrl = data.init_point ?? data.sandbox_init_point
    if (!id || typeof checkoutUrl !== "string" || checkoutUrl.length === 0) {
      throw new Error("Mercado Pago não retornou checkout de assinatura recorrente")
    }
    return { preapprovalId: id, checkoutUrl }
  }

  async getPreapprovalState(preapprovalId: string): Promise<BillingPreapprovalState> {
    const response = await this.request(`/preapproval/${encodeURIComponent(preapprovalId)}`, {
      method: "GET",
    })
    return this.parsePreapprovalState(await this.readJson(response))
  }

  /**
   * Cancela o preapproval (encerra renovações no PSP): PUT /preapproval
   * {status:'cancelled']. Não estorna lançamentos existentes — devolução é
   * manual no admin. O id aceito é o da assinatura recorrente (preapproval),
   * não a preference do painel billing (createSubscription legado segue intacto).
   */
  async cancelSubscription(subscriptionId: string): Promise<BillingPreapprovalState> {
    const response = await this.request(`/preapproval/${encodeURIComponent(subscriptionId)}`, {
      method: "PUT",
      body: JSON.stringify({ status: "cancelled" }),
    })
    return this.parsePreapprovalState(await this.readJson(response))
  }

  /**
   * Pagamentos gerados por uma assinatura (renovações) via consulta direta —
   * base do reconciler que resgata webhooks perdidos, idempotente por
   * payment id. Resultados malformados são descartados; HTTP !=ok lança
   * MercadoPagoApiError (o reconciler distingue indisponibilidade de lista vazia).
   */
  async listPaymentsByPreapproval(preapprovalId: string): Promise<BillingPayment[]> {
    const response = await this.request(`/v1/payments?preapproval_id=${encodeURIComponent(preapprovalId)}`, {
      method: "GET",
    })
    const value: unknown = await response.json()
    if (!this.isRecord(value) || !Array.isArray(value.results)) return []
    const payments: BillingPayment[] = []
    for (const item of value.results) {
      if (!this.isRecord(item)) continue
      const rawId: unknown = item.id
      const id = typeof rawId === "string" || typeof rawId === "number"
        ? this.stringId(rawId)
        : undefined
      if (!id || typeof item.status !== "string") continue
      payments.push({
        id,
        status: item.status,
        ...(typeof item.external_reference === "string" ? { externalReference: item.external_reference } : {}),
        ...(this.isRecord(item.metadata) ? { metadata: item.metadata } : {}),
      })
    }
    return payments
  }

  async getPayment(paymentId: string): Promise<BillingPayment> {
    const response = await this.request(`/v1/payments/${encodeURIComponent(paymentId)}`, {
      method: "GET",
    })
    const data = await this.readJson(response)
    const id = this.stringId(data.id)
    if (!id || typeof data.status !== "string") {
      throw new Error("Mercado Pago retornou pagamento inválido")
    }
    const preapprovalId = this.stringId(data.prepayment_id) ?? this.stringId(data.preapproval_id)
    return {
      id,
      status: data.status,
      ...(typeof data.external_reference === "string" ? { externalReference: data.external_reference } : {}),
      ...(this.isRecord(data.metadata) ? { metadata: data.metadata } : {}),
      // Vínculo de renovação + campos reconfirmados para o lançamento do
      // ciclo (tarefa 1268/S4): valor, aprovação e criação vêm do payment
      // consultado — nunca do corpo do evento.
      ...(preapprovalId ? { preapprovalId } : {}),
      ...(typeof data.transaction_amount === "number" && Number.isFinite(data.transaction_amount)
        ? { transactionAmountInCents: Math.round(data.transaction_amount * 100) }
        : {}),
      ...(typeof data.date_approved === "string" ? { dateApproved: data.date_approved } : {}),
      ...(typeof data.date_created === "string" ? { dateCreated: data.date_created } : {}),
    }
  }

  validateWebhookSignature(input: WebhookSignatureInput): boolean {
    const signature = input.signature
    if (!signature || !input.requestId || !input.dataId) return false
    const parts = new Map(
      signature.split(",").map((part) => {
        const [key, ...value] = part.trim().split("=")
        return [key, value.join("=")] as const
      }),
    )
    const timestamp = parts.get("ts")
    const received = parts.get("v1")
    if (!timestamp || !received || !/^\d+$/.test(timestamp)) return false
    const manifest = `id:${input.dataId};request-id:${input.requestId};ts:${timestamp};`
    const expected = createHmac("sha256", this.env.pspWebhookSecret)
      .update(manifest)
      .digest("hex")
    const expectedBuffer = Buffer.from(expected, "utf8")
    const receivedBuffer = Buffer.from(received, "utf8")
    return expectedBuffer.length === receivedBuffer.length &&
      timingSafeEqual(expectedBuffer, receivedBuffer)
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.env.pspAccessToken}`,
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
      })
      if (!response.ok) {
        let body: unknown = undefined
        try {
          body = JSON.parse(await response.text())
        } catch {
          body = undefined
        }
        throw new MercadoPagoApiError(`Mercado Pago respondeu HTTP ${response.status}`, response.status, body)
      }
      return response
    } finally {
      clearTimeout(timeout)
    }
  }

  /** Busca customer por e-mail (GET /v1/customers/search); falha/ausência ⇒ undefined. */
  private async searchCustomerIdByEmail(email: string): Promise<string | undefined> {
    try {
      const response = await this.request(`/v1/customers/search?email=${encodeURIComponent(email)}`, {
        method: "GET",
      })
      const value: unknown = await response.json()
      if (!this.isRecord(value)) return undefined
      const buckets = [value.results, value.elements]
      for (const bucket of buckets) {
        if (!Array.isArray(bucket)) continue
        for (const item of bucket) {
          if (!this.isRecord(item)) continue
          const rawId: unknown = item.id
          const id = typeof rawId === "string" || typeof rawId === "number"
            ? this.stringId(rawId)
            : undefined
          if (id) return id
        }
      }
      return undefined
    } catch {
      return undefined
    }
  }

  /** true quando o erro é do MP e o corpo traz cause[].code == 101 (customer já existe). */
  private isCustomerAlreadyExistsError(error: unknown): boolean {
    if (!(error instanceof MercadoPagoApiError)) return false
    if (!this.isRecord(error.body)) return false
    const cause: unknown = error.body.cause
    if (!Array.isArray(cause)) return false
    return cause.some((item) => {
      if (!this.isRecord(item)) return false
      const code: unknown = item.code
      return code !== null && code !== undefined && code !== "" && Number(code) === 101
    })
  }

  private async readJson(response: Response): Promise<MercadoPagoResponse> {
    const value: unknown = await response.json()
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("Resposta inválida do Mercado Pago")
    }
    return value as MercadoPagoResponse
  }

  /** Parse do estado do preapproval (GET/PUT /preapproval/:id); shape inválido lança. */
  private parsePreapprovalState(data: MercadoPagoResponse): BillingPreapprovalState {
    const id = this.stringId(data.id)
    if (!id || typeof data.status !== "string") {
      throw new Error("Mercado Pago retornou assinatura recorrente inválida")
    }
    return typeof data.next_payment_date === "string" && data.next_payment_date.length > 0
      ? { id, status: data.status, nextPaymentDate: data.next_payment_date }
      : { id, status: data.status }
  }

  /**
   * Sanitiza o nome para o MP: o gateway rejeita fragmentos com menos de
   * 3 caracteres como last_name (code 108, ex. "Ana Li" → 400 genérico).
   * Fragmentos curtos são juntados ao first_name; last_name recebe apenas
   * os fragmentos válidos restantes, e é omitido quando nenhum resta.
   * Nomes cujas partes já respeitam o mínimo produzem payload idêntico ao
   * comportamento anterior (primeiro fragmento = first_name, demais = last_name).
   */
  private customerName(name: string): { first_name: string; last_name?: string } {
    const parts = name.trim().split(/\s+/).filter(Boolean)
    const firstName = parts.shift() ?? name.trim()
    const curtos = parts.filter((part) => part.length < MercadoPagoAdapter.MIN_FRAGMENTO_NOME)
    const validos = parts.filter((part) => part.length >= MercadoPagoAdapter.MIN_FRAGMENTO_NOME)
    const primeiroNome = [firstName, ...curtos].join(" ")
    return validos.length > 0
      ? { first_name: primeiroNome, last_name: validos.join(" ") }
      : { first_name: primeiroNome }
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
  }

  private stringId(value: string | number | undefined): string | undefined {
    return typeof value === "string" && value.length > 0
      ? value
      : typeof value === "number" && Number.isFinite(value)
        ? String(value)
        : undefined
  }
}
