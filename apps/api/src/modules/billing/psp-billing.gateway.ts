/** Contrato mínimo do provedor de cobrança. Dados de pagamento nunca passam por aqui. */
export const PSP_BILLING_GATEWAY = Symbol("PSP_BILLING_GATEWAY")

export type BillingCycle = "monthly" | "yearly"

export interface BillingCustomerInput {
  externalReference: string
  name: string
  email: string
}

export interface BillingCustomer {
  id: string
}

export interface BillingSubscriptionInput {
  externalReference: string
  customerId: string
  planName: string
  amountInCents: number
  currency: string
  cycle: BillingCycle
  payerEmail: string
  checkoutSuccessUrl: string
  checkoutFailureUrl: string
  checkoutPendingUrl: string
  /** notification_url do PSP para webhooks automáticos (ex.: /api/vitrine/pagamentos/webhook). Opcional: o painel billing não envia. */
  notificationUrl?: string
}

export interface BillingCheckout {
  subscriptionId: string
  checkoutUrl: string
}

export interface BillingSubscriptionState {
  id: string
  status: string
}

export interface BillingPayment {
  id: string
  status: string
  externalReference?: string
  metadata?: Record<string, unknown>
  /**
   * Assinatura (preapproval) que originou a cobrança (tarefa 1268/S4). É o
   * vínculo do evento de renovação com `pedidos.assinatura_id` — presente
   * somente em pagamentos de assinatura recorrente.
   */
  preapprovalId?: string
  /** Valor reconfirmado da cobrança em centavos (fonte do lançamento). */
  transactionAmountInCents?: number
  /** Data ISO de aprovação do pagamento (competência do mês). */
  dateApproved?: string
  /** Data ISO de criação do pagamento (fallback de competência). */
  dateCreated?: string
}

/**
 * Entrada da assinatura recorrente REAL no PSP (preapproval Mercado Pago).
 * Valores em centavos: a recorrência é a mensalidade do plano (ciclo anual =
 * frequência de 12 meses com o total anual, pela regra de soma vigente) e a
 * primeira cobrança isolada é setup + 1ª mensalidade (descontos incluídos
 * pelo chamador). `externalReference` carrega a referência do pedido com o
 * prefixo do chamador (ex.: 'vitrine-pedido:<id>') — o adapter não inventa
 * prefixo.
 */
export interface BillingPreapprovalInput {
  externalReference: string
  payerEmail: string
  planName: string
  /** Valor de cada cobrança recorrente (mensalidade; anual = 12 × mensalidade). */
  recurringAmountInCents: number
  cycle: BillingCycle
  /** Primeira cobrança isolada (setup + 1ª mensalidade, com eventuais descontos). */
  firstChargeAmountInCents: number
  /** Moeda do recurring/first charge; default do adapter: BRL. */
  currency?: string
  checkoutSuccessUrl: string
  checkoutFailureUrl: string
  checkoutPendingUrl: string
  /** notification_url do PSP para webhooks de renovação. Opcional: sem a chave no payload. */
  notificationUrl?: string
}

export interface BillingPreapprovalCheckout {
  preapprovalId: string
  checkoutUrl: string
}

export interface BillingPreapprovalState {
  id: string
  status: string
  /** Data ISO da próxima cobrança quando o PSP informa. */
  nextPaymentDate?: string
}

export interface WebhookSignatureInput {
  signature?: string
  requestId?: string
  dataId?: string
  rawBody: string
}

export interface PspBillingGateway {
  createCustomer(input: BillingCustomerInput): Promise<BillingCustomer>
  createSubscription(input: BillingSubscriptionInput): Promise<BillingCheckout>
  getSubscription(subscriptionId: string): Promise<BillingSubscriptionState>
  getPayment(paymentId: string): Promise<BillingPayment>
  validateWebhookSignature(input: WebhookSignatureInput): boolean

  // ── Assinatura recorrente real (tarefa 1268) ───────────────────────────
  // Opcionais para compatibilidade com implementações legadas do contrato
  // (stubs de teste do fluxo do motor — R9): quem consome deve tratar a
  // ausência como "PSP sem recorrência". O MercadoPagoAdapter implementa
  // todas; nenhum controller/service chama o PSP direto além daqui.

  /** Cria a assinatura recorrente (preapproval) e retorna o checkout hospedado de adesão. */
  createPreapproval?(input: BillingPreapprovalInput): Promise<BillingPreapprovalCheckout>
  /** Estado atual da assinatura recorrente (status + próxima cobrança quando disponível). */
  getPreapprovalState?(preapprovalId: string): Promise<BillingPreapprovalState>
  /** Cancela a assinatura no PSP (encerra renovações). Não é estorno — lançamentos ficam. */
  cancelSubscription?(subscriptionId: string): Promise<BillingPreapprovalState>
  /** Pagamentos gerados por uma assinatura (renovações) — base do reconciler idempotente por payment id. */
  listPaymentsByPreapproval?(preapprovalId: string): Promise<BillingPayment[]>
}
