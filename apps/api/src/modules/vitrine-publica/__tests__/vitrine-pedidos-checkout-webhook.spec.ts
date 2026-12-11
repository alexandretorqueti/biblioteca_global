// @vitest-environment node
/**
 * Testes de contrato do checkout MP e do webhook público da vitrine
 * (macro #10, posição 4/11 — subtarefa 1): REQ-F-003/REQ-F-011/REQ-I-001.
 *
 * Estratégia: db fake encadeável que INTERPRETA as condições reais de query
 * drizzle-orm (eq/in sobre colunas do schema — padrão
 * `vitrine-pedidos.service.spec.ts`), com `update` devolvendo o formato real
 * do driver mysql2 ([{ affectedRows }]) — o service lê `resultado[0]` — e
 * stub completo de `PspBillingGateway` (assinatura configurável, status do
 * payment confirmado reconfigurável por teste).
 *
 * Cobre:
 * - checkout: criado→aguardando_pagamento com id da preferência em
 *   pagamento_id; valor (setup ?? 0 + mensal × (anual?12:1)) em centavos;
 *   external_reference 'vitrine-pedido:<id>'; back_urls do front; re-checkout
 *   em aguardando_pagamento mantém status e atualiza o id da preferência;
 * - checkout recusa: status pago/provisionando/entregue/falha → 409 SEM
 *   chamada ao gateway; token fora do formato → 404 sem tocar no banco;
 *   token válido inexistente → 404 idêntico ao do acompanhamento; falha do
 *   gateway → 400 sem mudar status; plano zerado → 400;
 * - resposta do checkout passa pelo parse strict do contrato shared (só
 *   checkoutUrl + status; sem id interno/credencial) e o corpo da requisição
 *   não é entrada (status nunca vem do cliente);
 * - webhook: assinatura válida + getPayment approved → pago (payment id em
 *   pagamento_id); assinatura ausente/adulterada e corpo inválido → 400 sem
 *   efeito; redelivery → 200 duplicate sem nova transição; recusado/pendente
 *   mantém 'aguardando_pagamento'; 'pago'/estados posteriores nunca regredem;
 *   aprovação exige reconfirmação via getPayment (payload alegando approved
 *   sem confirmação não transiciona); external_reference fora do prefixo ou
 *   não numérico → 200 no-op; evento de outro domínio → 200 no-op sem
 *   getPayment;
 * - nenhuma credencial/autorização aparece nos logs (spy no Logger).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest"
import fs from "node:fs"
import path from "node:path"
import { BadRequestException, ConflictException, Logger, NotFoundException } from "@nestjs/common"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import { IS_PUBLIC_KEY } from "../../../common/decorators/public.decorator"
import { vitrineCheckoutRespostaSchema } from "@biblioteca-global/shared"
import {
  alertasFalhas,
  pagamentosPedido,
  pedidos,
  planos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { EnvService } from "../../../config/env.service"
import type { ConfigService } from "@nestjs/config"
import type {
  BillingPreapprovalInput,
  BillingSubscriptionInput,
  PspBillingGateway,
} from "../../billing/psp-billing.gateway"
import { MercadoPagoApiError } from "../../billing/mercado-pago.adapter"
import type { BillingAlertSender } from "../../billing/billing-reconciler"
import { VitrinePublicaController } from "../vitrine-publica.controller"
import type { VitrinePublicaService } from "../vitrine-publica.service"
import { VitrinePedidosService } from "../vitrine-pedidos.service"
import type { VitrinePedidosEmailService } from "../vitrine-pedidos-email.service"

type Registro = Record<string, unknown>

/** Tokens hex-64 montados por expressão (literais hex longos corrompem no sanitizer do ambiente). */
const tokenA = "0123456789abcdef".repeat(4)
const tokenB = "fedcba9876543210".repeat(4)
const tokenC = "abcd ef0123456789".replace(/ /g, "").repeat(4).slice(0, 64)
const tokenD = "0f1e2d3c4b5a6978".repeat(4)
const tokenE = "98765fed43210cab".repeat(4)
const tokenF = "c0ffeebabe133742".repeat(4)

/** Token de acompanhamento sintético de 64 hex (formato válido). */
const hex64 = (c: string) => c.repeat(64)

// ============================================================================
// Interpretação de WHERE (eq + in) — padrão do spec de pedidos
// ============================================================================

interface Chunk {
  tipo: "coluna" | "igual" | "in" | "param" | "outro"
  nome?: string
  valor?: unknown
}

function achatar(node: unknown): Chunk[] {
  if (node == null) return []
  if (Array.isArray(node)) return node.flatMap(achatar)
  if (node instanceof Column) return [{ tipo: "coluna", nome: node.name }]
  if (node instanceof Param) return [{ tipo: "param", valor: (node as { value: unknown }).value }]
  const bruto = node as { queryChunks?: unknown; value?: unknown } & SQL
  if (Array.isArray(bruto.queryChunks)) return bruto.queryChunks.flatMap(achatar)
  if (Array.isArray(bruto.value)) {
    const texto = bruto.value.filter((p): p is string => typeof p === "string").join("").trim()
    if (texto === "=") return [{ tipo: "igual" }]
    if (texto === "in") return [{ tipo: "in" }]
    return bruto.value.flatMap(achatar)
  }
  return [{ tipo: "outro" }]
}

type Cond =
  | { kind: "eq"; coluna: string; valor: unknown }
  | { kind: "in"; coluna: string; valores: unknown[] }

function extrairConds(cond: unknown): Cond[] {
  const chunks = achatar(cond)
  const conds: Cond[] = []
  for (let i = 0; i < chunks.length; i++) {
    const a = chunks[i]!
    if (a.tipo !== "coluna") continue
    const b = chunks[i + 1]
    if (b?.tipo === "igual" && chunks[i + 2]?.tipo === "param") {
      conds.push({ kind: "eq", coluna: a.nome!, valor: chunks[i + 2]!.valor })
      i += 2
      continue
    }
    if (b?.tipo === "in") {
      const valores: unknown[] = []
      let j = i + 2
      while (j < chunks.length && chunks[j]!.tipo === "param") {
        valores.push(chunks[j]!.valor)
        j += 1
      }
      if (valores.length > 0) {
        conds.push({ kind: "in", coluna: a.nome!, valores })
        i = j - 1
      }
    }
  }
  return conds
}

function igual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  const na = Number(a)
  const nb = Number(b)
  return !Number.isNaN(na) && !Number.isNaN(nb) && na === nb
}

function casaWhere(cond: unknown, linha: Registro): boolean {
  const conds = extrairConds(cond)
  if (conds.length === 0) throw new Error("WHERE não interpretável no fake")
  return conds.every((c) =>
    c.kind === "eq" ? igual(linha[c.coluna], c.valor) : c.valores.some((v) => igual(linha[c.coluna], v)),
  )
}

/** Mapeia nome de CAMPO do schema drizzle (camel) → coluna real (snake). */
function criarColunaPorCampo(tabela: unknown): Map<string, string> {
  const mapa = new Map<string, string>()
  for (const [campo, coluna] of Object.entries(tabela as Record<string, unknown>)) {
    const nome = (coluna as { name?: unknown } | null)?.name
    if (typeof nome === "string") mapa.set(campo, nome)
  }
  return mapa
}

const COLUNA_POR_CAMPO: Record<string, Map<string, string>> = {
  [getTableName(pedidos)]: criarColunaPorCampo(pedidos),
  [getTableName(planos)]: criarColunaPorCampo(planos),
  [getTableName(pagamentosPedido)]: criarColunaPorCampo(pagamentosPedido),
}

// ============================================================================
// DB Fake (select+innerJoin pedidos×planos, update com [{affectedRows}])
// ============================================================================

class DbFake {
  linhasPedidos: Registro[] = []
  linhasPlanos: Registro[] = []
  /** core.planos_produto fake — fonte única de preço (pricing-ssot). */
  linhasProdutos: Registro[] = []
  updates = 0
  /** Inserts em alertas_falha (evidência persistida do alerta-Global). */
  linhasAlertas: Registro[] = []
  /** Razão de cobranças (1268/S4) — UNIQUE payment_id_mp simulada de verdade. */
  linhasPagamentos: Registro[] = []

  seedPlano(id: number, planoProdutoSlug: string | null = `p${id}`) {
    this.linhasPlanos.push({ id, nome: `Plano ${id}`, plano_produto_slug: planoProdutoSlug })
  }

  seedProduto(slug: string, precoCentavos: number, setupCentavos: number | null = null, ativo = true) {
    this.linhasProdutos.push({ slug, preco_centavos: precoCentavos, setup_centavos: setupCentavos, ativo })
  }

  seedPedido(pedido: Registro) {
    this.linhasPedidos.push({ pagamento_id: null, ...pedido })
  }

  linhaDe(token: string): Registro | undefined {
    return this.linhasPedidos.find((l) => l.token_acompanhamento === token)
  }

  private projetar(proj: Record<string, unknown>, pedido: Registro): Registro {
    const saida: Registro = {}
    for (const [alias, coluna] of Object.entries(proj)) {
      const tabela = getTableName((coluna as { table: unknown }).table as never)
      if (tabela === getTableName(pedidos)) {
        saida[alias] = pedido[(coluna as Column).name] ?? null
      } else if (tabela === getTableName(planos)) {
        const plano = this.linhasPlanos.find((p) => Number(p.id) === Number(pedido.plano_id))
        if (!plano) throw new Error(`plano ${String(pedido.plano_id)} ausente no fake`)
        saida[alias] = plano[(coluna as Column).name] ?? null
      } else {
        throw new Error(`projection não interpretável no fake: ${alias}`)
      }
    }
    return saida
  }

  build(): unknown {
    return {
      select: (proj: Record<string, unknown>) => {
        const cadeias = (cond: unknown) => ({
          limit: (n: number) => {
            const filtradas = this.linhasPedidos.filter((l) => casaWhere(cond, l))
            return Promise.resolve(filtradas.slice(0, n).map((l) => this.projetar(proj, l)))
          },
        })
        return {
          from: (tabela: unknown) => {
            // pagamentos_pedido (1268/S4): consulta do razão por pedido_id.
            if (getTableName(tabela as never) === getTableName(pagamentosPedido)) {
              const cadeiasPag = (cond: unknown) => ({
                limit: (n: number) => {
                  const filtradas = this.linhasPagamentos.filter((l) => casaWhere(cond, l))
                  return Promise.resolve(
                    filtradas.slice(0, n).map((l) => {
                      const saida: Registro = {}
                      for (const [alias, coluna] of Object.entries(proj)) {
                        saida[alias] = l[(coluna as Column).name] ?? null
                      }
                      return saida
                    }),
                  )
                },
              })
              return { where: cadeiasPag }
            }
            return {
              innerJoin: () => ({ where: cadeias }),
              where: cadeias,
            }
          },
          where: cadeias,
        }
      },
      update: (tabela: unknown) => {
        const nome = getTableName(tabela as never)
        return {
          set: (valores: Registro) => ({
            where: (cond: unknown) => {
              let affectedRows = 0
              for (const linha of this[nome === getTableName(pedidos) ? "linhasPedidos" : "linhasPlanos"]) {
                if (casaWhere(cond, linha)) {
                  for (const [campo, valor] of Object.entries(valores)) {
                    linha[COLUNA_POR_CAMPO[nome]?.get(campo) ?? campo] = valor
                  }
                  affectedRows += 1
                }
              }
              this.updates += 1
              // Formato real do driver mysql2: [ResultSetHeader, FieldPacket[]].
              return Promise.resolve([{ affectedRows, insertId: 0 }])
            },
          }),
        }
      },
      insert: (tabela: unknown) => {
        // alertas_falha: único insert esperado nos specs de webhook 401/403
        // (evidência persistida do alerta à Global — padrão REQ-NF-002).
        if (getTableName(tabela as never) === getTableName(alertasFalhas)) {
          return {
            values: (linha: Registro) => {
              this.linhasAlertas.push(linha)
              return Promise.resolve([{ affectedRows: 1, insertId: 0 }])
            },
          }
        }
        if (getTableName(tabela as never) === getTableName(pagamentosPedido)) {
          // pagamentos_pedido (1268/S4): UNIQUE payment_id_mp real — insert novo
          // affectedRows 1; colisão aplica o set (0 = nada mudou, 2 = mudou),
          // exatamente como o mysql2 devolve ao driver.
          const mapa = COLUNA_POR_CAMPO[getTableName(pagamentosPedido)]!
          const prometer = (affectedRows: number) =>
            Promise.resolve([{ affectedRows, insertId: 0 }])
          return {
            values: (linhaCamel: Registro) => {
              const registro: Registro = {}
              for (const [campo, valor] of Object.entries(linhaCamel)) {
                registro[mapa.get(campo) ?? campo] = valor
              }
              const existente =
                registro.payment_id_mp == null
                  ? undefined
                  : this.linhasPagamentos.find(
                      (l) => String(l.payment_id_mp) === String(registro.payment_id_mp),
                    )
              if (existente) {
                return {
                  onDuplicateKeyUpdate: (clausula: { set?: Registro }) => {
                    let mudou = false
                    for (const [campo, valor] of Object.entries(clausula?.set ?? {})) {
                      const chave = mapa.get(campo) ?? campo
                      if (existente[chave] !== valor) mudou = true
                      existente[chave] = valor
                    }
                    return prometer(mudou ? 2 : 0)
                  },
                }
              }
              this.linhasPagamentos.push(registro)
              return { onDuplicateKeyUpdate: () => prometer(1) }
            },
          }
        }
        throw new Error(`insert não é usado nestes specs (${getTableName(tabela as never)})`)
      },
    }
  }
}

// ============================================================================
// Gateway Stub (PspBillingGateway completo)
// ============================================================================

class GatewayStub implements PspBillingGateway {
  createCustomerCalls: Array<Record<string, unknown>> = []
  createPreapprovalCalls: Array<Record<string, unknown>> = []
  getPaymentCalls: string[] = []
  validateCalls = 0

  assinaturaValida = true
  exigeHeaderAssinatura = true
  pagamentoStatus = "approved"
  pagamentoExternalReference: string | undefined = undefined
  falharGetPayment = false
  falharGetPaymentComHttp: number | undefined = undefined
  falharCreatePreapproval = false
  /** Campos extras do payment reconfirmado (1268/S4: renovação usa valor/datas/assinatura). */
  pagamentoExtras: Record<string, unknown> = {}
  /** next_payment_date informado pelo PSP (ausente → fallback de ciclo). */
  proximaCobrancaPsp: string | undefined = undefined
  falharGetPreapprovalState = false
  private seq = 0

  async createCustomer(input: { externalReference: string; name: string; email: string }) {
    this.createCustomerCalls.push(input as unknown as Record<string, unknown>)
    return { id: `customer-${input.externalReference}` }
  }

  async createSubscription(input: BillingSubscriptionInput): Promise<never> {
    // Tripwire anti-regressão (1268/S3): o checkout da vitrine usa assinatura
    // recorrente real (preapproval). Se algo voltar a criar preference aqui,
    // os specs de checkout falham com clareza.
    void input
    throw new Error("createSubscription (preference) não deve ser chamado pelo checkout da vitrine")
  }

  async createPreapproval(input: BillingPreapprovalInput) {
    this.createPreapprovalCalls.push(input as unknown as Record<string, unknown>)
    if (this.falharCreatePreapproval) throw new Error("gateway indisponível")
    this.seq += 1
    return {
      preapprovalId: `assinatura-${this.seq}`,
      checkoutUrl: `https://www.mercadopago.com.br/preapproval/v1/checkout?id=assinatura-${this.seq}`,
    }
  }

  async getSubscription(subscriptionId: string) {
    return { id: subscriptionId, status: "active" }
  }

  async getPreapprovalState(preapprovalId: string) {
    if (this.falharGetPreapprovalState) throw new Error("consulta de assinatura indisponível")
    return {
      id: preapprovalId,
      status: "authorized",
      ...(this.proximaCobrancaPsp !== undefined ? { nextPaymentDate: this.proximaCobrancaPsp } : {}),
    }
  }

  async getPayment(paymentId: string) {
    this.getPaymentCalls.push(paymentId)
    if (this.falharGetPaymentComHttp !== undefined) {
      throw new MercadoPagoApiError(
        `Mercado Pago respondeu HTTP ${String(this.falharGetPaymentComHttp)}`,
        this.falharGetPaymentComHttp,
        {},
      )
    }
    if (this.falharGetPayment) throw new Error("consulta de pagamento indisponível")
    return {
      id: paymentId,
      status: this.pagamentoStatus,
      ...(this.pagamentoExternalReference !== undefined
        ? { externalReference: this.pagamentoExternalReference }
        : {}),
      ...this.pagamentoExtras,
    }
  }

  validateWebhookSignature(input: { signature?: string; rawBody: string; dataId?: string }) {
    this.validateCalls += 1
    if (!this.assinaturaValida) return false
    if (this.exigeHeaderAssinatura && !input.signature) return false
    return true
  }
}

// ============================================================================
// Harness
// ============================================================================

const BASE_URL_WEB = "https://vitrine.example.test"

function montar(
  db: DbFake,
  gateway: GatewayStub,
  alertas?: BillingAlertSender,
  // Stubs contáveis dos gatilhos pós-transição (ingest/provisionamento —
  // cenário 4 da tarefa payment.created). Omitidos = undefined como antes,
  // preservando todos os chamadores existentes.
  extras?: {
    ingest?: { processarPedido: (pedidoId: number) => Promise<void> };
    provisionamento?: { processarPedido: (pedidoId: number) => Promise<void> };
  },
) {
  let chamadasObterDb = 0
  const vitrine = {
    obterDbProjeto: async () => {
      chamadasObterDb += 1
      return db.build() as never
    },
    // Lookup de preço no core (pricing-ssot) — mesma semântica do service real.
    obterPrecosPlanosProduto: async (slugs: readonly string[]) => {
      const mapa = new Map<string, { precoCentavos: number; setupCentavos: number | null; moeda: string; ciclo: "monthly" | "yearly"; ativo: boolean }>()
      for (const slug of slugs) {
        const linha = db.linhasProdutos.find((p) => p.slug === slug)
        if (!linha) continue
        mapa.set(slug, {
          precoCentavos: Number(linha.preco_centavos),
          setupCentavos: linha.setup_centavos == null ? null : Number(linha.setup_centavos),
          moeda: "BRL",
          ciclo: "monthly",
          ativo: Boolean(linha.ativo),
        })
      }
      return mapa
    },
  } as unknown as VitrinePublicaService
  // pspProvider: a guarda de HTTPS do checkout só dispara com PSP=mercadopago
  // (mesma condição de runtime — BillingModule liga o adaptador MP apenas
  // quando o provider é mercadopago). "outro-psp" exercita o caminho
  // permissivo; os testes da guarda sobrescrevem via montarComEnv().
  const env = { vitrineWebBaseUrl: BASE_URL_WEB, pspProvider: "outro-psp" } as unknown as EnvService
  // E-mails (tarefa 1158): vi.fn nos métodos do serviço — spy de contagem
  // sem rede; o service recebe `emails` como 6º arg (posição @Optional).
  const emails = {
    enviarConfirmacao: vi.fn(async () => ({ enviado: true })),
    enviarMudancaStatus: vi.fn(async () => ({ enviado: true })),
  }
  const service = new VitrinePedidosService(
    vitrine,
    env,
    gateway,
    extras?.ingest as never,
    extras?.provisionamento as never,
    emails as unknown as VitrinePedidosEmailService,
    alertas,
  )
  return { service, emails, chamadasObterDb: () => chamadasObterDb }
}

function pedidoBase(overrides: Registro): Registro {
  return {
    id: 100,
    nome_negocio: "Barbearia",
    nome_contato: "João Silva",
    email: "joao@exemplo.com.br",
    telefone: "(21) 98816-1553",
    plano_id: 10,
    ciclo: "mensal",
    status: "criado",
    token_acompanhamento: tokenA,
    criado_em: new Date("2026-11-28T12:00:00Z"),
    ...overrides,
  }
}

// Spy global no Logger: captura mensagens para o teste "sem credencial em log".
let logsCapturados: string[] = []
let spies: Array<() => void> = []

beforeEach(() => {
  logsCapturados = []
  spies = (["log", "warn", "error", "debug", "verbose"] as const).map((nivel) => {
    const original = Logger.prototype[nivel]
    Logger.prototype[nivel] = ((...args: unknown[]) => {
      logsCapturados.push(args.map(String).join(" "))
    }) as never
    return () => {
      Logger.prototype[nivel] = original
    }
  })
})

afterEach(() => {
  for (const off of spies) off()
  spies = []
  vi.restoreAllMocks()
})

function webhookPayload(sobrescritos: Registro = {}): { payload: Registro; rawBody: string } {
  const payload: Registro = {
    type: "payment",
    action: "payment.updated",
    data: { id: "pay-500" },
    ...sobrescritos,
  }
  return { payload, rawBody: JSON.stringify(payload) }
}

// ============================================================================
// Checkout
// ============================================================================

describe("VitrinePedidosService.criarCheckout", () => {
  let db: DbFake
  let gateway: GatewayStub
  let service: VitrinePedidosService
  let emails: { enviarConfirmacao: ReturnType<typeof vi.fn>; enviarMudancaStatus: ReturnType<typeof vi.fn> }
  let chamadasDb: () => number

  beforeEach(() => {
    db = new DbFake()
    db.seedPlano(10, "p10")
    db.seedProduto("p10", 9990)
    db.seedPlano(11, "p11")
    db.seedProduto("p11", 9990, 5000)
    db.seedPlano(12, "p12")
    db.seedProduto("p12", 0)
    gateway = new GatewayStub()
    const h = montar(db, gateway)
    service = h.service
    emails = h.emails
    chamadasDb = h.chamadasObterDb
  })

  it("move criado→aguardando_pagamento, grava os ids da assinatura e responde no contrato strict", async () => {
    db.seedPedido(pedidoBase({}))
    const resposta = await service.criarCheckout(tokenA)

    // resposta EXATA do contrato (allow-list): só checkoutUrl + status
    expect(Object.keys(resposta).sort()).toEqual(["checkoutUrl", "status"])
    expect(resposta.status).toBe("aguardando_pagamento")
    expect(vitrineCheckoutRespostaSchema.safeParse(resposta).success).toBe(true)

    const preCall = gateway.createPreapprovalCalls[0]!
    expect(gateway.createCustomerCalls[0]).toMatchObject({
      externalReference: "vitrine-pedido:100",
      name: "João Silva",
      email: "joao@exemplo.com.br",
    })
    expect(preCall.externalReference).toBe("vitrine-pedido:100")
    // Assinatura recorrente REAL (1268/S3): primeira = setup + 1ª mensal;
    // recorrência = mensalidade, frequência mensal (ciclo mensal sem setup).
    expect(preCall.firstChargeAmountInCents).toBe(9990)
    expect(preCall.recurringAmountInCents).toBe(9990)
    expect(preCall.currency).toBe("BRL")
    expect(preCall.cycle).toBe("monthly")
    expect(preCall.payerEmail).toBe("joao@exemplo.com.br")

    const linha = db.linhaDe(tokenA)!
    expect(linha.status).toBe("aguardando_pagamento")
    // assinatura_id = preapproval do gateway; pagamento_id continua gravado
    // (compatibilidade com consumidores atuais — NUNCA o external_reference)
    expect(linha.assinatura_id).toBe("assinatura-1")
    expect(linha.pagamento_id).toBe("assinatura-1")
  })

  it("valor anual CONFIRMADO (#1698): mensal × 12 sem desconto, em centavos", async () => {
    db.seedPedido(pedidoBase({ id: 101, token_acompanhamento: tokenB, ciclo: "anual" }))
    await service.criarCheckout(tokenB)
    const preCall = gateway.createPreapprovalCalls[0]!
    // anual = recorrência de 12 meses pelo total anual (regra de soma vigente);
    // primeira cobrança idêntica à regra #1698 (sem setup neste plano).
    expect(preCall.firstChargeAmountInCents).toBe(119880) // 99.90 × 12 × 100
    expect(preCall.recurringAmountInCents).toBe(119880)
    expect(preCall.cycle).toBe("yearly")
  })

  it("setup soma no valor: mensal com e sem setup, anual com setup", async () => {
    db.seedPedido(pedidoBase({ id: 102, plano_id: 11, token_acompanhamento: tokenC }))
    await service.criarCheckout(tokenC)
    expect(gateway.createPreapprovalCalls[0]!.firstChargeAmountInCents).toBe(14990) // (50 + 99.90) × 100
    expect(gateway.createPreapprovalCalls[0]!.recurringAmountInCents).toBe(9990) // recorrência exclui o setup

    // R1/R2: 1 e-mail de 'aguardando pagamento' por transição REAL de status
    await vi.waitFor(() => expect(emails.enviarMudancaStatus).toHaveBeenCalledTimes(1))
    expect(emails.enviarMudancaStatus.mock.calls[0]![0]).toMatchObject({
      email: "joao@exemplo.com.br",
      novoStatus: "aguardando_pagamento",
      token: tokenC,
    })

    db.seedPedido(
      pedidoBase({ id: 103, plano_id: 11, ciclo: "anual", token_acompanhamento: tokenD }),
    )
    await service.criarCheckout(tokenD)
    expect(gateway.createPreapprovalCalls[1]!.firstChargeAmountInCents).toBe(124880) // (50 + 99.90×12) × 100
    expect(gateway.createPreapprovalCalls[1]!.recurringAmountInCents).toBe(119880) // 12 × mensal
  })

  it("checkout repetido em pedido já aguardando_pagamento NÃO reenvia e-mail (idempotência a clique)", async () => {
    db.seedPedido(pedidoBase({ id: 104, status: "aguardando_pagamento", pagamento_id: "p0", token_acompanhamento: tokenE }))
    await service.criarCheckout(tokenE)
    await service.criarCheckout(tokenE)
    await vi.waitFor(() => expect(gateway.createPreapprovalCalls).toHaveLength(2))
    expect(emails.enviarMudancaStatus).toHaveBeenCalledTimes(0)
  })

  it("re-checkout em aguardando_pagamento mantém o status e atualiza os ids da assinatura", async () => {
    db.seedPedido(
      pedidoBase({ status: "aguardando_pagamento", pagamento_id: "preferencia-antiga" }),
    )
    const resposta = await service.criarCheckout(tokenA)
    expect(resposta.status).toBe("aguardando_pagamento")
    const linha = db.linhaDe(tokenA)!
    expect(linha.status).toBe("aguardando_pagamento")
    expect(linha.pagamento_id).toBe("assinatura-1")
    expect(linha.assinatura_id).toBe("assinatura-1")
  })

  it.each(["pago", "provisionando", "entregue", "falha"] as const)(
    "status '%s' não gera checkout (409 e nenhuma chamada ao gateway)",
    async (status) => {
      db.seedPedido(pedidoBase({ status, pagamento_id: "pay-anterior" }))
      await expect(service.criarCheckout(tokenA)).rejects.toThrow(ConflictException)
      expect(gateway.createCustomerCalls).toHaveLength(0)
      expect(gateway.createPreapprovalCalls).toHaveLength(0)
      expect(db.updates).toBe(0)
      expect(db.linhaDe(tokenA)!.status).toBe(status)
    },
  )

  it("token fora do formato → 404 sem tocar no banco", async () => {
    await expect(service.criarCheckout("ZZZ-token-invalido")).rejects.toThrow(NotFoundException)
    expect(chamadasDb()).toBe(0)
  })

  it("token válido inexistente → 404 com a MESMA mensagem do acompanhamento", async () => {
    const msgCheckout = await service.criarCheckout(tokenE).catch((e: unknown) => (e as Error).message)
    const msgAcompanhar = await service.acompanhar(tokenE).catch((e: unknown) => (e as Error).message)
    expect(msgCheckout).toBe("Pedido não encontrado.")
    expect(msgAcompanhar).toBe("Pedido não encontrado.")
  })

  it("falha do gateway → 400 e o pedido permanece 'criado' (sem transição)", async () => {
    db.seedPedido(pedidoBase({}))
    gateway.falharCreatePreapproval = true
    await expect(service.criarCheckout(tokenA)).rejects.toThrow(BadRequestException)
    expect(db.linhaDe(tokenA)!.status).toBe("criado")
    expect(db.updates).toBe(0)
  })

  it("plano com valor zerado → 400 e nenhuma chamada de subscription", async () => {
    db.seedPedido(pedidoBase({ plano_id: 12 }))
    await expect(service.criarCheckout(tokenA)).rejects.toThrow(BadRequestException)
    expect(gateway.createPreapprovalCalls).toHaveLength(0)
    expect(db.linhaDe(tokenA)!.status).toBe("criado")
  })

  it("plano sem vínculo válido com o core → 400 'plano sem preço interno' e nenhuma chamada de subscription (pricing-ssot)", async () => {
    db.seedPlano(13, null)
    db.seedPlano(14, "p14-orfao")
    db.seedPlano(15, "p15-inativo")
    db.seedProduto("p15-inativo", 9990, null, false)
    const casos: Array<[number, string]> = [
      [13, hex64("a")],
      [14, hex64("b")],
      [15, hex64("c")],
    ]
    for (const [planoId, token] of casos) {
      db.seedPedido(pedidoBase({ id: 300 + planoId, plano_id: planoId, token_acompanhamento: token }))
      const msg = await service.criarCheckout(token).catch((e: unknown) => (e as Error).message)
      expect(msg).toBe("Plano sem preço interno.")
    }
    expect(gateway.createPreapprovalCalls).toHaveLength(0)
  })

  it("plano com slug de teste (R5) → 400 'plano sem preço interno' SEM consultar o core (nunca cobrar plano de teste)", async () => {
    db.seedPlano(16, "sandbox-e2e")
    db.seedPlano(17, "Sandbox-PROD")
    for (const [planoId, c] of [[16, "d"], [17, "e"]] as const) {
      const token = hex64(c)
      db.seedPedido(pedidoBase({ id: 400 + planoId, plano_id: planoId, token_acompanhamento: token }))
      const msg = await service.criarCheckout(token).catch((e: unknown) => (e as Error).message)
      expect(msg).toContain("Plano sem preço interno")
    }
    expect(gateway.createCustomerCalls).toHaveLength(0)
    expect(gateway.createPreapprovalCalls).toHaveLength(0)
    expect(db.updates).toBe(0)
  })

  it("regressão e2e do valor derivado do core: Pro mensal = 59700 + 250000 = 309700 centavos (convenção D1 em limites_cotas)", async () => {
    // Mesmo seed do core usado pelo conteúdo público: pro → 59700 centavos
    // mensais + setupCentavos 250000 no JSON limites_cotas (convenção D1).
    const tokenPro = "3c".repeat(32)
    const tokenProAnual = "4d".repeat(32)
    db.seedPlano(20, "pro")
    db.seedProduto("pro", 59700, 250000)
    db.seedPedido(pedidoBase({ id: 500, plano_id: 20, token_acompanhamento: tokenPro }))
    await service.criarCheckout(tokenPro)
    expect(gateway.createPreapprovalCalls[0]!.firstChargeAmountInCents).toBe(309700)
    expect(gateway.createPreapprovalCalls[0]!.recurringAmountInCents).toBe(59700)
    expect(gateway.createPreapprovalCalls[0]!.cycle).toBe("monthly")
    // anual: (250000 + 59700 × 12) = 966400 centavos; recorrência = 12 × mensal
    db.seedPedido(
      pedidoBase({ id: 501, plano_id: 20, ciclo: "anual", token_acompanhamento: tokenProAnual }),
    )
    await service.criarCheckout(tokenProAnual)
    expect(gateway.createPreapprovalCalls[1]!.firstChargeAmountInCents).toBe(966400)
    expect(gateway.createPreapprovalCalls[1]!.recurringAmountInCents).toBe(716400)
    expect(gateway.createPreapprovalCalls[1]!.cycle).toBe("yearly")
  })

  it("back_urls apontam para a tela de acompanhamento com o token", async () => {
    db.seedPedido(pedidoBase({ token_acompanhamento: tokenF }))
    await service.criarCheckout(tokenF)
    const esperado = `${BASE_URL_WEB}/vitrine-ia/pedido/${tokenF}`
    const preCall = gateway.createPreapprovalCalls[0]!
    expect(preCall.checkoutSuccessUrl).toBe(esperado)
    expect(preCall.checkoutFailureUrl).toBe(esperado)
    expect(preCall.checkoutPendingUrl).toBe(esperado)
  })
})

// ============================================================================
// Guarda HTTPS do checkout MP (bug D2 do E2E 2026-12-07)
// ============================================================================

describe("VitrinePedidosService.criarCheckout — guarda HTTPS (PSP=mercadopago)", () => {
  let db: DbFake
  let gateway: GatewayStub

  function montarComEnv(baseUrl: string, pspProvider = "mercadopago") {
    db = new DbFake()
    db.seedPlano(10, "p10")
    db.seedProduto("p10", 9990)
    gateway = new GatewayStub()
    const vitrine = {
      obterDbProjeto: async () => db.build() as never,
      obterPrecosPlanosProduto: async () =>
        new Map([
          ["p10", { precoCentavos: 9990, setupCentavos: null, moeda: "BRL", ciclo: "monthly" as const, ativo: true }],
        ]),
    } as unknown as VitrinePublicaService
    const env = { vitrineWebBaseUrl: baseUrl, pspProvider } as unknown as EnvService
    const service = new VitrinePedidosService(vitrine, env, gateway, undefined, undefined, undefined)
    return service
  }

  it.each([
    ["http://", "http://vitrine.example.test"],
    ["localhost", "http://localhost:5174"],
    ["127.0.0.1", "http://127.0.0.1:5174"],
    ["IP nu", "http://192.168.1.24:5174"],
  ])("PSP=mercadopago + base %s → falha citando VITRINE_WEB_BASE_URL sem tocar o gateway", async (_rotulo, base) => {
    const service = montarComEnv(base)
    db.seedPedido(pedidoBase({}))
    const erro = await service.criarCheckout(tokenA).catch((e: unknown) => e)
    expect(erro).toBeInstanceOf(Error)
    expect((erro as Error).message).toContain("VITRINE_WEB_BASE_URL")
    // A guarda falha ANTES de qualquer chamada ao gateway (nenhum 400 opaco do MP).
    expect(gateway.createCustomerCalls).toHaveLength(0)
    expect(gateway.createPreapprovalCalls).toHaveLength(0)
    expect(db.updates).toBe(0)
  })

  it("PSP=mercadopago + base https válida → checkout segue o fluxo normal", async () => {
    const service = montarComEnv("https://vitrine.example.test")
    db.seedPedido(pedidoBase({}))
    const resposta = await service.criarCheckout(tokenA)
    expect(resposta.status).toBe("aguardando_pagamento")
    expect(gateway.createPreapprovalCalls).toHaveLength(1)
    expect(gateway.createPreapprovalCalls[0]!.checkoutSuccessUrl).toBe(
      `https://vitrine.example.test/vitrine-ia/pedido/${tokenA}`,
    )
  })

  it("PSP≠mercadopago + base localhost → guarda não dispara (outro PSP não usa back_urls MP)", async () => {
    const service = montarComEnv("http://localhost:5174", "outro-psp")
    db.seedPedido(pedidoBase({}))
    const resposta = await service.criarCheckout(tokenA)
    expect(resposta.status).toBe("aguardando_pagamento")
    expect(gateway.createPreapprovalCalls).toHaveLength(1)
  })
})

// ============================================================================
// notification_url do checkout MP (tarefa 1242 — webhook automático)
// ============================================================================

/** Valor funcional de exemplo documentado no `.env.example` (rota real do webhook). */
const URL_WEBHOOK_VITRINE = "https://biblioteca-api.webconnect.com.br/api/vitrine/pagamentos/webhook"

/** EnvService real a partir de stub de ConfigService (padrão dos specs de provisionamento). */
function criarEnvReal(vars: Record<string, string | undefined>): EnvService {
  const config = { get: (key: string) => vars[key] } as unknown as ConfigService
  return new EnvService(config)
}

describe("EnvService.vitrinePspNotificationUrl (VITRINE_PSP_NOTIFICATION_URL)", () => {
  it("ausente → vazio (não envia — comportamento antigo em ambientes sem hostname público)", () => {
    expect(criarEnvReal({}).vitrinePspNotificationUrl).toBe("")
  })

  it("apenas espaços → vazio (não envia)", () => {
    expect(criarEnvReal({ VITRINE_PSP_NOTIFICATION_URL: "   " }).vitrinePspNotificationUrl).toBe("")
  })

  it("https absoluta → retorna o valor (com trim)", () => {
    const env = criarEnvReal({ VITRINE_PSP_NOTIFICATION_URL: `  ${URL_WEBHOOK_VITRINE}  ` })
    expect(env.vitrinePspNotificationUrl).toBe(URL_WEBHOOK_VITRINE)
  })

  it.each([
    ["http://", "http://biblioteca-api.webconnect.com.br/api/vitrine/pagamentos/webhook"],
    ["não-absoluta", "/api/vitrine/pagamentos/webhook"],
    ["lixo", "not-a-url"],
  ])("valor %s → erro explícito citando VITRINE_PSP_NOTIFICATION_URL", (_rotulo, valor) => {
    const env = criarEnvReal({ VITRINE_PSP_NOTIFICATION_URL: valor })
    expect(() => env.vitrinePspNotificationUrl).toThrowError(/VITRINE_PSP_NOTIFICATION_URL/)
  })
})

describe("VitrinePedidosService.criarCheckout — notification_url (tarefa 1242)", () => {
  let db: DbFake
  let gateway: GatewayStub

  function montarComEnvReal(extraVars: Record<string, string | undefined> = {}) {
    db = new DbFake()
    db.seedPlano(10, "p10")
    db.seedProduto("p10", 9990)
    gateway = new GatewayStub()
    const vitrine = {
      obterDbProjeto: async () => db.build() as never,
      obterPrecosPlanosProduto: async () =>
        new Map([
          ["p10", { precoCentavos: 9990, setupCentavos: null, moeda: "BRL", ciclo: "monthly" as const, ativo: true }],
        ]),
    } as unknown as VitrinePublicaService
    const env = criarEnvReal({
      PSP_PROVIDER: "mercadopago",
      VITRINE_WEB_BASE_URL: "https://vitrine.example.test",
      ...extraVars,
    })
    return new VitrinePedidosService(vitrine, env, gateway, undefined, undefined, undefined)
  }

  it("VITRINE_PSP_NOTIFICATION_URL definida → createPreapproval recebe notificationUrl igual ao valor", async () => {
    const service = montarComEnvReal({ VITRINE_PSP_NOTIFICATION_URL: URL_WEBHOOK_VITRINE })
    db.seedPedido(pedidoBase({}))
    await service.criarCheckout(tokenA)
    expect(gateway.createPreapprovalCalls).toHaveLength(1)
    expect(gateway.createPreapprovalCalls[0]!.notificationUrl).toBe(URL_WEBHOOK_VITRINE)
  })

  it("a URL de exemplo aponta para a ROTA DO WEBHOOK do controller (metadados Nest), não para outra rota", () => {
    // prefixo global 'api' (bootstrap.ts) + @Controller('vitrine') + @Post('pagamentos/webhook')
    const prefixo = String(Reflect.getMetadata("path", VitrinePublicaController))
    const rota = String(Reflect.getMetadata("path", VitrinePublicaController.prototype.receberWebhook))
    expect(prefixo).toBe("vitrine")
    expect(rota).toBe("pagamentos/webhook")
    expect(new URL(URL_WEBHOOK_VITRINE).pathname).toBe(`/api/${prefixo}/${rota}`)
    // a rota de login NÃO é a webhook (sonda da tarefa: /api/auth/login responde 401 lá)
    expect(new URL(URL_WEBHOOK_VITRINE).pathname).not.toContain("auth")
  })

  it("variável ausente → payload SEM a chave notificationUrl (idêntico ao comportamento de hoje)", async () => {
    const service = montarComEnvReal()
    db.seedPedido(pedidoBase({}))
    await service.criarCheckout(tokenA)
    expect(gateway.createPreapprovalCalls).toHaveLength(1)
    expect(gateway.createPreapprovalCalls[0]!).not.toHaveProperty("notificationUrl")
  })

  it.each([
    ["http://", "http://biblioteca-api.webconnect.com.br/api/vitrine/pagamentos/webhook"],
    ["não-absoluta", "/api/vitrine/pagamentos/webhook"],
  ])("valor %s → criarCheckout falha citando VITRINE_PSP_NOTIFICATION_URL SEM tocar o gateway", async (_rotulo, valor) => {
    const service = montarComEnvReal({ VITRINE_PSP_NOTIFICATION_URL: valor })
    db.seedPedido(pedidoBase({}))
    const erro = await service.criarCheckout(tokenA).catch((e: unknown) => e)
    expect(erro).toBeInstanceOf(Error)
    expect((erro as Error).message).toContain("VITRINE_PSP_NOTIFICATION_URL")
    // A guarda falha ANTES de qualquer chamada ao MP (nenhum 400 opaco).
    expect(gateway.createCustomerCalls).toHaveLength(0)
    expect(gateway.createPreapprovalCalls).toHaveLength(0)
    expect(db.updates).toBe(0)
  })

  it(".env.example documenta VITRINE_PSP_NOTIFICATION_URL terminando em /api/vitrine/pagamentos/webhook", () => {
    // sobe do cwd até a raiz do monorepo (o vitest pode rodar de apps/api ou da raiz)
    let dir = process.cwd()
    let caminho = ""
    for (let i = 0; i < 8; i++) {
      const candidato = path.join(dir, ".env.example")
      if (fs.existsSync(candidato)) {
        caminho = candidato
        break
      }
      const pai = path.dirname(dir)
      if (pai === dir) break
      dir = pai
    }
    expect(caminho).not.toBe("")
    const linha = fs
      .readFileSync(caminho, "utf8")
      .split("\n")
      .find((l) => l.startsWith("VITRINE_PSP_NOTIFICATION_URL="))
    expect(linha).toBeDefined()
    const valor = (linha ?? "").slice("VITRINE_PSP_NOTIFICATION_URL=".length).trim()
    expect(valor.startsWith("https://")).toBe(true)
    expect(valor.endsWith("/api/vitrine/pagamentos/webhook")).toBe(true)
  })
})

// ============================================================================
// Webhook
// ============================================================================

describe("VitrinePedidosService.receberWebhook", () => {
  let db: DbFake
  let gateway: GatewayStub
  let service: VitrinePedidosService
  let emails: { enviarConfirmacao: ReturnType<typeof vi.fn>; enviarMudancaStatus: ReturnType<typeof vi.fn> }

  beforeEach(() => {
    db = new DbFake()
    db.seedPlano(10)
    db.seedProduto("p10", 9990)
    gateway = new GatewayStub()
    gateway.pagamentoExternalReference = "vitrine-pedido:200"
    const h = montar(db, gateway)
    service = h.service
    emails = h.emails
  })

  function seedAguardando(id = 200) {
    db.seedPedido(pedidoBase({ id, status: "aguardando_pagamento", pagamento_id: "preferencia-1" }))
  }

  it("assinatura válida + payment approved → pedido 'pago' com o id do pagamento", async () => {
    seedAguardando()
    const { payload, rawBody } = webhookPayload()
    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida", "req-1")

    expect(resposta).toEqual({ received: true })
    expect(gateway.getPaymentCalls).toEqual(["pay-500"])
    const linha = db.linhaDe(tokenA)!
    expect(linha.status).toBe("pago")
    expect(linha.pagamento_id).toBe("pay-500")
  })

  it("evento payment.approved também transiciona", async () => {
    seedAguardando()
    const { payload, rawBody } = webhookPayload({ action: "payment.approved" })
    await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(db.linhaDe(tokenA)!.status).toBe("pago")
  })

  it("pedido 'criado' também avança direto para 'pago' quando aprovado", async () => {
    db.seedPedido(pedidoBase({ id: 200, status: "criado" }))
    const { payload, rawBody } = webhookPayload()
    await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(db.linhaDe(tokenA)!.status).toBe("pago")
  })

  it("assinatura adulterada → 400 sem efeito no banco e sem getPayment", async () => {
    seedAguardando()
    gateway.assinaturaValida = false
    const { payload, rawBody } = webhookPayload()
    await expect(service.receberWebhook(payload, rawBody, "sig-errada")).rejects.toThrow(
      BadRequestException,
    )
    expect(gateway.getPaymentCalls).toHaveLength(0)
    expect(db.updates).toBe(0)
    expect(db.linhaDe(tokenA)!.status).toBe("aguardando_pagamento")
  })

  it("assinatura ausente → 400 (a autenticação é a assinatura)", async () => {
    seedAguardando()
    const { payload, rawBody } = webhookPayload()
    await expect(service.receberWebhook(payload, rawBody, undefined)).rejects.toThrow(
      BadRequestException,
    )
    expect(db.updates).toBe(0)
  })

  it("payload sem dataId → 400", async () => {
    const rawBody = JSON.stringify({ type: "payment", action: "payment.updated" })
    await expect(service.receberWebhook({ type: "payment", action: "payment.updated" }, rawBody, "sig")).rejects.toThrow(
      BadRequestException,
    )
    expect(db.updates).toBe(0)
  })

  it("redelivery é idempotente: 200 duplicate e nenhuma nova transição", async () => {
    seedAguardando()
    const { payload, rawBody } = webhookPayload()

    const primeira = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(primeira).toEqual({ received: true })

    const segunda = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(segunda).toEqual({ received: true, duplicate: true })

    // R2: o e-mail de 'pago' sai UMA vez — redelivery não re-dispara
    await vi.waitFor(() => expect(emails.enviarMudancaStatus).toHaveBeenCalledTimes(1))

    const linha = db.linhaDe(tokenA)!
    expect(linha.status).toBe("pago")
    expect(linha.pagamento_id).toBe("pay-500") // unchanged by redelivery
  })

  it("aprovado → 1 e-mail de 'pago' na transição real (dados do banco, R2/R3)", async () => {
    seedAguardando()
    const { payload, rawBody } = webhookPayload()
    await service.receberWebhook(payload, rawBody, "sig-valida", "req-1")
    await vi.waitFor(() => expect(emails.enviarMudancaStatus).toHaveBeenCalledTimes(1))
    expect(emails.enviarMudancaStatus.mock.calls[0]![0]).toMatchObject({
      nomeContato: "João Silva",
      email: "joao@exemplo.com.br",
      novoStatus: "pago",
      token: tokenA,
    })
    expect(emails.enviarMudancaStatus.mock.calls[0]![0].planoNome).toBe("Plano 10")
  })

  it("pedido 'pago' não regride (evento aprovado posterior mantém pago/pagamento_id)", async () => {
    db.seedPedido(pedidoBase({ id: 200, status: "pago", pagamento_id: "pay-original" }))
    const { payload, rawBody } = webhookPayload({ data: { id: "pay-novo" } })
    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(resposta).toEqual({ received: true, duplicate: true })
    const linha = db.linhaDe(tokenA)!
    expect(linha.status).toBe("pago")
    expect(linha.pagamento_id).toBe("pay-original")
  })

  it.each(["provisionando", "entregue"] as const)("status posterior '%s' nunca regride para pago", async (status) => {
    db.seedPedido(pedidoBase({ id: 200, status, pagamento_id: "pay-antigo" }))
    const { payload, rawBody } = webhookPayload()
    await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(db.linhaDe(tokenA)!.status).toBe(status)
  })

  it("pagamento recusado mantém o status explícito 'aguardando_pagamento' (#1698)", async () => {
    seedAguardando()
    gateway.pagamentoStatus = "rejected"
    const { payload, rawBody } = webhookPayload({ action: "payment.updated", status: "approved" })
    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(resposta).toEqual({ received: true })
    const linha = db.linhaDe(tokenA)!
    expect(linha.status).toBe("aguardando_pagamento") // nunca 'pago', nunca 'falha'
    expect(db.updates).toBe(0)
  })

  it("aprovação exige reconfirmação: payload alegando approved sem getPayment approved não transiciona", async () => {
    seedAguardando()
    gateway.pagamentoStatus = "in_process"
    const { payload, rawBody } = webhookPayload({
      action: "payment.approved",
      status: "approved",
    })
    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(resposta).toEqual({ received: true })
    expect(db.linhaDe(tokenA)!.status).toBe("aguardando_pagamento")
    expect(db.updates).toBe(0)
  })

  it("evento payment.refused não transiciona (200 no-op, sem getPayment)", async () => {
    seedAguardando()
    const { payload, rawBody } = webhookPayload({
      action: "payment.refused",
      external_reference: "vitrine-pedido:200",
    })
    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(resposta).toEqual({ received: true })
    expect(gateway.getPaymentCalls).toHaveLength(0)
    expect(db.updates).toBe(0)
    expect(db.linhaDe(tokenA)!.status).toBe("aguardando_pagamento")
  })

  it("external_reference de outro prefixo ('assinatura:') é no-op para a vitrine", async () => {
    seedAguardando()
    gateway.pagamentoExternalReference = "assinatura:77"
    const { payload, rawBody } = webhookPayload()
    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(resposta).toEqual({ received: true })
    expect(db.updates).toBe(0)
    expect(db.linhaDe(tokenA)!.status).toBe("aguardando_pagamento")
  })

  it("external_reference do prefixo sem id numérico é no-op", async () => {
    seedAguardando()
    gateway.pagamentoExternalReference = "vitrine-pedido:abc"
    const { payload, rawBody } = webhookPayload()
    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(resposta).toEqual({ received: true })
    expect(db.updates).toBe(0)
  })

  it("eventos fora de payment (subscription/refund) são 200 sem efeito", async () => {
    seedAguardando()
    for (const extra of [
      { type: "subscription", action: "subscription.updated" },
      { type: "refund", action: "refund.created" },
      { type: "merchant_order", action: "merchant_order.updated" },
    ]) {
      const { payload, rawBody } = webhookPayload(extra)
      const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")
      expect(resposta).toEqual({ received: true })
    }
    expect(gateway.getPaymentCalls).toHaveLength(0)
    expect(db.updates).toBe(0)
  })

  it("payment sem external_reference usa o fallback do corpo do evento", async () => {
    seedAguardando()
    gateway.pagamentoExternalReference = undefined
    const { payload, rawBody } = webhookPayload({ external_reference: "vitrine-pedido:200" })
    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(resposta).toEqual({ received: true })
    expect(db.linhaDe(tokenA)!.status).toBe("pago")
  })

  it("falha do gateway na reconfirmação NÃO é engolida (500 → redelivery do PSP)", async () => {
    seedAguardando()
    gateway.falharGetPayment = true
    const { payload, rawBody } = webhookPayload()
    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).rejects.toThrow(
      "consulta de pagamento indisponível",
    )
    expect(db.linhaDe(tokenA)!.status).toBe("aguardando_pagamento")
  })

  it("nenhuma credencial/authorization aparece nos logs do fluxo", async () => {
    seedAguardando()
    gateway.assinaturaValida = false
    const p1 = webhookPayload({ authorization: "***" })
    await expect(service.receberWebhook(p1.payload, p1.rawBody, "x")).rejects.toBeInstanceOf(
      BadRequestException,
    )
    gateway.assinaturaValida = true
    gateway.falharGetPayment = true
    const p2 = webhookPayload()
    await expect(service.receberWebhook(p2.payload, p2.rawBody, "ok")).rejects.toBeTruthy()
    const juntos = logsCapturados.join("\n").toLowerCase()
    for (const vedado of ["access_token", "authorization", "secret", "***", "preferencia-1"]) {
      expect(juntos).not.toContain(vedado)
    }
  })
})

// ============================================================================
// Controller (rotas públicas e parse defensivo do webhook)
// ============================================================================

describe("VitrinePublicaController — checkout/webhook", () => {
  let serviceStub: { criarCheckout: ReturnType<typeof vi.fn>; receberWebhook: ReturnType<typeof vi.fn> }
  let controller: VitrinePublicaController

  beforeEach(() => {
    serviceStub = {
      criarCheckout: vi.fn().mockResolvedValue({
        checkoutUrl: "https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=p",
        status: "aguardando_pagamento",
      }),
      receberWebhook: vi.fn().mockResolvedValue({ received: true }),
    }
    controller = new VitrinePublicaController({} as never, serviceStub as unknown as VitrinePedidosService)
  })

  it("rotas registradas sob o prefixo 'vitrine' e marcadas @Public (sem JWT)", () => {
    expect(Reflect.getMetadata("path", VitrinePublicaController)).toBe("vitrine")
    expect(Reflect.getMetadata("path", VitrinePublicaController.prototype.criarCheckout)).toBe(
      "pedidos/:token/checkout",
    )
    expect(Reflect.getMetadata("path", VitrinePublicaController.prototype.receberWebhook)).toBe(
      "pagamentos/webhook",
    )
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, VitrinePublicaController.prototype.criarCheckout)).toBe(true)
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, VitrinePublicaController.prototype.receberWebhook)).toBe(true)
  })

  it("checkout aceita apenas o token — corpo da requisição não é parâmetro", async () => {
    expect(VitrinePublicaController.prototype.criarCheckout.length).toBe(1)
    await controller.criarCheckout(tokenA)
    expect(serviceStub.criarCheckout).toHaveBeenCalledWith(tokenA)
  })

  it("webhook: corpo bruto ausente → 400 antes de tocar o service", async () => {
    await expect(
      controller.receberWebhook({} as never, "sig", "req"),
    ).rejects.toThrow(BadRequestException)
    expect(serviceStub.receberWebhook).not.toHaveBeenCalled()
  })

  it("webhook: corpo não-JSON → 400 antes de tocar o service", async () => {
    const request = { rawBody: Buffer.from("{isso não é json") } as never
    await expect(controller.receberWebhook(request, "sig", "req")).rejects.toThrow(BadRequestException)
    expect(serviceStub.receberWebhook).not.toHaveBeenCalled()
  })

  it("webhook: repassa corpo bruto + headers ao service e devolve o resultado", async () => {
    const body = JSON.stringify({ type: "payment", data: { id: "p1" } })
    const request = { rawBody: Buffer.from(body) } as never
    const resposta = await controller.receberWebhook(request, "sig-x", "req-x")
    expect(resposta).toEqual({ received: true })
    expect(serviceStub.receberWebhook).toHaveBeenCalledWith(JSON.parse(body), body, "sig-x", "req-x")
  })
})

// ============================================================================
// Regressão de contrato shared
// ============================================================================

describe("vitrineCheckoutRespostaSchema", () => {
  it("rejeita campos extras, url não-https e status divergente", () => {
    expect(
      vitrineCheckoutRespostaSchema.safeParse({
        checkoutUrl: "https://mp.example/checkout",
        status: "aguardando_pagamento",
        pagamentoId: "interna",
      }).success,
    ).toBe(false)
    expect(
      vitrineCheckoutRespostaSchema.safeParse({
        checkoutUrl: "http://mp.example/checkout",
        status: "aguardando_pagamento",
      }).success,
    ).toBe(false)
    expect(
      vitrineCheckoutRespostaSchema.safeParse({
        checkoutUrl: "https://mp.example/checkout",
        status: "pago",
      }).success,
    ).toBe(false)
  })
})

// ============================================================================
// Webhook — getPayment 401/403 (subtarefa 2: alerta à Global, sem 500)
// ============================================================================

describe("VitrinePedidosService.receberWebhook — getPayment 401/403 (alerta à Global)", () => {
  let db: DbFake
  let gateway: GatewayStub
  let service: VitrinePedidosService
  let sendAlertas: ReturnType<typeof vi.fn>

  beforeEach(() => {
    db = new DbFake()
    db.seedPlano(10)
    db.seedProduto("p10", 9990)
    db.seedPedido(
      pedidoBase({ id: 200, status: "aguardando_pagamento", pagamento_id: "preferencia-1" }),
    )
    gateway = new GatewayStub()
    gateway.pagamentoExternalReference = "vitrine-pedido:200"
    sendAlertas = vi.fn(async () => undefined)
    service = montar(db, gateway, { send: sendAlertas }).service
  })

  function payloadComReferencia() {
    return webhookPayload({ external_reference: "vitrine-pedido:200" })
  }

  it.each([401, 403] as const)(
    "HTTP %d no getPayment → 200 sem transição, alerta com payment_id + external_reference",
    async (statusHttp) => {
      gateway.falharGetPaymentComHttp = statusHttp
      const { payload, rawBody } = payloadComReferencia()
      const resposta = await service.receberWebhook(payload, rawBody, "sig-valida", "req-1")

      // sem 500: o retry inútil do MP é encerrado com 200
      expect(resposta).toEqual({ received: true })

      // nenhuma transição de pedido (regra: só getPayment confirma verdade)
      expect(db.updates).toBe(0)
      const linha = db.linhaDe(tokenA)!
      expect(linha.status).toBe("aguardando_pagamento")
      expect(linha.pagamento_id).toBe("preferencia-1")

      // evidência persistida em alertas_falha (origem 'pagamento') com os
      // identificadores exigidos pelo critério de aceite
      expect(db.linhasAlertas).toHaveLength(1)
      const alerta = db.linhasAlertas[0]!
      expect(alerta.origem).toBe("pagamento")
      expect(String(alerta.mensagem)).toContain("pay-500")
      expect(String(alerta.mensagem)).toContain("vitrine-pedido:200")
      expect(String(alerta.mensagem)).toContain(`HTTP ${String(statusHttp)}`)

      // notificação à Global com os mesmos identificadores
      await vi.waitFor(() => expect(sendAlertas).toHaveBeenCalledTimes(1))
      expect(sendAlertas.mock.calls[0]![0]).toContain("pay-500")
      expect(sendAlertas.mock.calls[0]![0]).toContain("vitrine-pedido:200")
    },
  )

  it("erro não-401/403 do gateway (rede) propaga para redelivery do PSP, sem alerta", async () => {
    gateway.falharGetPayment = true
    const { payload, rawBody } = payloadComReferencia()
    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).rejects.toThrow(
      "consulta de pagamento indisponível",
    )
    expect(db.updates).toBe(0)
    expect(db.linhaDe(tokenA)!.status).toBe("aguardando_pagamento")
    expect(db.linhasAlertas).toHaveLength(0)
    expect(sendAlertas).not.toHaveBeenCalled()
  })

  it("MercadoPagoApiError com HTTP != 401/403 (ex.: 500) propaga inalterado", async () => {
    gateway.falharGetPaymentComHttp = 500
    const { payload, rawBody } = payloadComReferencia()
    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).rejects.toThrow(
      MercadoPagoApiError,
    )
    expect(db.updates).toBe(0)
    expect(db.linhasAlertas).toHaveLength(0)
    expect(sendAlertas).not.toHaveBeenCalled()
  })

  it("pagamento aprovado continua transicionando para 'pago' sem disparar alerta", async () => {
    const { payload, rawBody } = payloadComReferencia()
    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(resposta).toEqual({ received: true })
    expect(db.linhaDe(tokenA)!.status).toBe("pago")
    expect(db.linhaDe(tokenA)!.pagamento_id).toBe("pay-500")
    expect(db.linhasAlertas).toHaveLength(0)
    expect(sendAlertas).not.toHaveBeenCalled()
  })

  it("401 com alerta seguido de entrega confirmada transiciona na segunda entrega", async () => {
    gateway.falharGetPaymentComHttp = 401
    const { payload, rawBody } = payloadComReferencia()
    await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(db.linhaDe(tokenA)!.status).toBe("aguardando_pagamento")

    gateway.falharGetPaymentComHttp = undefined
    const segunda = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(segunda).toEqual({ received: true })
    expect(db.linhaDe(tokenA)!.status).toBe("pago")
  })

  it("payload sem external_reference ainda alerta com payment_id e 'ausente' (pedido null)", async () => {
    gateway.falharGetPaymentComHttp = 401
    const { payload, rawBody } = webhookPayload()
    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(resposta).toEqual({ received: true })
    expect(db.updates).toBe(0)
    expect(db.linhasAlertas).toHaveLength(1)
    expect(String(db.linhasAlertas[0]!.mensagem)).toContain("pay-500")
    expect(db.linhasAlertas[0]!.pedidoId).toBeNull()
  })
})

// ============================================================================
// payment.created na allowlist (tarefa fix-vitrine-webhook-payment-created-1)
// Prova: painel Developers MP app 1215931185322475 — aprovações por meio
// instantâneo (saldo em conta) chegam SOMENTE como payment.created e o MP
// considera a notificação consumida no 200 (sem reenvio). A transição continua
// condicionada à reconfirmação getPayment status==='approved'.
// ============================================================================

describe("VitrinePedidosService.receberWebhook — payment.created (allowlist + reconfirmação server-side)", () => {
  let db: DbFake
  let gateway: GatewayStub
  let service: VitrinePedidosService
  let emails: { enviarConfirmacao: ReturnType<typeof vi.fn>; enviarMudancaStatus: ReturnType<typeof vi.fn> }
  let ingest: { processarPedido: Mock<(pedidoId: number) => Promise<void>> }
  let provisionamento: { processarPedido: Mock<(pedidoId: number) => Promise<void>> }
  // Mock<...> genérico único: `ReturnType<typeof vi.fn>` =
  // Mock<Procedure|Constructable> não satisfaz a assinatura de
  // BillingAlertSender.send no vitest 4 (lição da subtarefa 5/1249).
  let sendAlertas: Mock<(texto: string) => Promise<void>>
  let chamadasDb: () => number

  beforeEach(() => {
    db = new DbFake()
    db.seedPlano(10)
    db.seedProduto("p10", 9990)
    gateway = new GatewayStub()
    gateway.pagamentoExternalReference = "vitrine-pedido:200"
    ingest = { processarPedido: vi.fn<(pedidoId: number) => Promise<void>>(async () => undefined) }
    provisionamento = { processarPedido: vi.fn<(pedidoId: number) => Promise<void>>(async () => undefined) }
    sendAlertas = vi.fn<(texto: string) => Promise<void>>(async () => undefined)
    const h = montar(db, gateway, { send: sendAlertas }, { ingest, provisionamento })
    service = h.service
    emails = h.emails
    chamadasDb = h.chamadasObterDb
  })

  function seedAguardando(id = 200) {
    db.seedPedido(pedidoBase({ id, status: "aguardando_pagamento", pagamento_id: "preferencia-1" }))
  }

  /**
   * Payload LITERAL do histórico do painel MP (entrega 19:21:02Z, recurso
   * 193177214187 = pagamento do pedido 212, aprovado via saldo em conta):
   * type=payment + action=payment.created, corpo traz APENAS data.id — sem
   * external_reference e sem status. anything no corpo é dado não confiável;
   * a referência vem do getPayment confirmado (passo 4).
   */
  function payloadCreatedPainel(sobrescritos: Registro = {}) {
    const payload: Registro = {
      action: "payment.created",
      api_version: "v1",
      data: { id: "193177214187" },
      date_created: "2026-12-09T19:21:02Z",
      id: 49691536291570630,
      live_mode: true,
      type: "payment",
      user_id: "3854451111",
      ...sobrescritos,
    }
    return { payload, rawBody: JSON.stringify(payload) }
  }

  // Cenário 1 — created atinge o passo 3 e vira 'pago' quando o gateway confirma
  it("criado + getPayment approved → pedido 'pago' com pagamento_id do evento (reference vem do payment, não do corpo)", async () => {
    seedAguardando(212)
    gateway.pagamentoExternalReference = "vitrine-pedido:212"
    const { payload, rawBody } = payloadCreatedPainel()

    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida", "req-1")

    // allowlist nova: payment.created CHEGA ao getPayment com o dataId do evento
    expect(gateway.getPaymentCalls).toEqual(["193177214187"])
    expect(resposta).toEqual({ received: true })
    const linha = db.linhaDe(tokenA)!
    expect(linha.status).toBe("pago")
    // pagamento_id = data.id reconfirmado (não o `id` raiz do evento, nem a preferência)
    expect(linha.pagamento_id).toBe("193177214187")
  })

  // Cenário 2 — corpo alegando approved NÃO basta; in_process não transiciona
  it("criado + getPayment in_process → 200 sem transição, mesmo com o corpo alegando approved", async () => {
    seedAguardando()
    gateway.pagamentoStatus = "in_process"
    const { payload, rawBody } = payloadCreatedPainel({ status: "approved" })

    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")

    expect(resposta).toEqual({ received: true })
    expect(gateway.getPaymentCalls).toEqual(["193177214187"])
    expect(db.updates).toBe(0)
    const linha = db.linhaDe(tokenA)!
    expect(linha.status).toBe("aguardando_pagamento")
    expect(linha.pagamento_id).toBe("preferencia-1")
    expect(ingest.processarPedido).not.toHaveBeenCalled()
    expect(provisionamento.processarPedido).not.toHaveBeenCalled()
  })

  // Cenário 3 — recusado na reconfirmação: sem transição, sem 'falha' (#1698)
  it("criado + getPayment rejected → 200 sem transição (pedido segue aguardando_pagamento)", async () => {
    seedAguardando()
    gateway.pagamentoStatus = "rejected"
    const { payload, rawBody } = payloadCreatedPainel()

    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")

    expect(resposta).toEqual({ received: true })
    expect(db.updates).toBe(0)
    const linha = db.linhaDe(tokenA)!
    expect(linha.status).toBe("aguardando_pagamento")
    expect(db.linhasAlertas).toHaveLength(0)
  })

  // Cenário 4 — redelivery: UPDATE condicional → duplicate, zero re-disparo
  it("redelivery de criado após pago → 200 duplicate, sem novo e-mail/ingest/provisionamento, sem regressão", async () => {
    seedAguardando()
    const { payload, rawBody } = payloadCreatedPainel()

    const primeira = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(primeira).toEqual({ received: true })
    await vi.waitFor(() => expect(emails.enviarMudancaStatus).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(ingest.processarPedido).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(provisionamento.processarPedido).toHaveBeenCalledTimes(1))

    const segunda = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(segunda).toEqual({ received: true, duplicate: true })

    // nenhum re-disparo na redelivery (e-mail/ingest/gatilho de provisionamento)
    expect(emails.enviarMudancaStatus).toHaveBeenCalledTimes(1)
    expect(ingest.processarPedido).toHaveBeenCalledTimes(1)
    expect(provisionamento.processarPedido).toHaveBeenCalledTimes(1)

    const linha = db.linhaDe(tokenA)!
    expect(linha.status).toBe("pago") // sem regressão
    expect(linha.pagamento_id).toBe("193177214187") // intocado pelo reenvio
  })

  // Cenário 5 — autenticação vem antes de tudo: 400 sem efeito colateral
  it("criado com assinatura inválida → 400 sem getPayment e sem nenhum acesso ao banco", async () => {
    seedAguardando()
    gateway.assinaturaValida = false
    const { payload, rawBody } = payloadCreatedPainel()

    await expect(service.receberWebhook(payload, rawBody, "sig-errada")).rejects.toThrow(
      BadRequestException,
    )
    expect(gateway.getPaymentCalls).toHaveLength(0)
    expect(chamadasDb()).toBe(0)
    expect(db.updates).toBe(0)
    expect(db.linhaDe(tokenA)!.status).toBe("aguardando_pagamento")
  })

  // Cenário 6 — padrão tarefa 1249 (try/catch do sub2) também para created
  it.each([401, 403] as const)(
    "criado + getPayment HTTP %d → alerta-Global (origem pagamento, payment_id + external_reference + HTTP) e 200 sem transição",
    async (statusHttp) => {
      seedAguardando()
      gateway.falharGetPaymentComHttp = statusHttp
      const { payload, rawBody } = payloadCreatedPainel({
        external_reference: "vitrine-pedido:200",
      })

      const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")

      expect(resposta).toEqual({ received: true })
      expect(db.updates).toBe(0)
      const linha = db.linhaDe(tokenA)!
      expect(linha.status).toBe("aguardando_pagamento")
      expect(linha.pagamento_id).toBe("preferencia-1")

      expect(db.linhasAlertas).toHaveLength(1)
      const alerta = db.linhasAlertas[0]!
      expect(alerta.origem).toBe("pagamento")
      expect(String(alerta.mensagem)).toContain("193177214187")
      expect(String(alerta.mensagem)).toContain("vitrine-pedido:200")
      expect(String(alerta.mensagem)).toContain(`HTTP ${String(statusHttp)}`)

      await vi.waitFor(() => expect(sendAlertas).toHaveBeenCalledTimes(1))
      expect(sendAlertas.mock.calls[0]![0]).toContain("193177214187")
    },
  )

  it("criado + erro de gateway != 401/403 → propaga 5xx para reenvio do PSP, sem alerta e sem transição", async () => {
    seedAguardando()
    gateway.falharGetPayment = true
    const { payload, rawBody } = payloadCreatedPainel()

    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).rejects.toThrow(
      "consulta de pagamento indisponível",
    )
    expect(db.updates).toBe(0)
    expect(db.linhasAlertas).toHaveLength(0)
    expect(sendAlertas).not.toHaveBeenCalled()
    expect(db.linhaDe(tokenA)!.status).toBe("aguardando_pagamento")
  })

  // Bordas preservadas pela allowlist mínima
  it("regressão: eventos nao-pagamento e payment sem action permanecem 200 no-op SEM getPayment", async () => {
    seedAguardando()
    for (const extra of [
      { action: "payment.refused" },
      { type: "subscription", action: "subscription.updated" },
      { type: "refund", action: "refund.created" },
      { type: "merchant_order", action: "merchant_order.created" },
      { type: "payment", action: undefined }, // só type, sem ação canônica
    ]) {
      const { payload, rawBody } = payloadCreatedPainel(extra)
      if (extra.action === undefined) delete payload.action
      const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")
      expect(resposta).toEqual({ received: true })
    }
    expect(gateway.getPaymentCalls).toHaveLength(0)
    expect(db.updates).toBe(0)
    expect(db.linhaDe(tokenA)!.status).toBe("aguardando_pagamento")
  })

  it("criado com external_reference de outro prefixo (payment aprovado) permanece no-op", async () => {
    seedAguardando()
    gateway.pagamentoExternalReference = "assinatura:77"
    const { payload, rawBody } = payloadCreatedPainel()

    const resposta = await service.receberWebhook(payload, rawBody, "sig-valida")

    expect(resposta).toEqual({ received: true })
    expect(gateway.getPaymentCalls).toEqual(["193177214187"])
    expect(db.updates).toBe(0)
    expect(db.linhaDe(tokenA)!.status).toBe("aguardando_pagamento")
  })
})

// ============================================================================
// Renovação de assinatura via webhook (tarefa 1268/S4) — lançamento mensal
// idempotente por payment_id_mp + estado da assinatura, SEM tocar pedidos.status
// ============================================================================

describe("VitrinePedidosService.receberWebhook — renovação de assinatura (1268/S4)", () => {
  let db: DbFake
  let gateway: GatewayStub
  let service: VitrinePedidosService
  let emails: { enviarConfirmacao: ReturnType<typeof vi.fn>; enviarMudancaStatus: ReturnType<typeof vi.fn> }
  let ingest: { processarPedido: ReturnType<typeof vi.fn<(pedidoId: number) => Promise<void>>> }
  let provisionamento: { processarPedido: ReturnType<typeof vi.fn<(pedidoId: number) => Promise<void>>> }

  const ASSINATURA = "preapproval-42"
  const VALOR = 8900
  const DATA_APROVACAO = "2026-12-05T15:00:00.000Z"

  beforeEach(() => {
    db = new DbFake()
    db.seedPlano(10)
    db.seedProduto("p10", 9990)
    gateway = new GatewayStub()
    gateway.pagamentoExternalReference = "vitrine-pedido:200"
    gateway.pagamentoExtras = {
      preapprovalId: ASSINATURA,
      transactionAmountInCents: VALOR,
      dateApproved: DATA_APROVACAO,
    }
    gateway.proximaCobrancaPsp = "2027-01-05T15:00:00.000Z"
    ingest = { processarPedido: vi.fn<(pedidoId: number) => Promise<void>>(async () => undefined) }
    provisionamento = { processarPedido: vi.fn<(pedidoId: number) => Promise<void>>(async () => undefined) }
    const h = montar(db, gateway, undefined, { ingest, provisionamento })
    service = h.service
    emails = h.emails
  })

  function pedidoPagoAssinado(overrides: Registro = {}) {
    db.seedPedido(
      pedidoBase({
        id: 200,
        status: "pago",
        pagamento_id: "pay-100",
        assinatura_id: ASSINATURA,
        meses_pagos: 0,
        ...overrides,
      }),
    )
  }

  function evento(paymentId = "pay-200") {
    return webhookPayload({ data: { id: paymentId } })
  }

  it("renovação aprovada lança o ciclo com dados reconfirmados e avança o estado da assinatura", async () => {
    pedidoPagoAssinado()
    const { payload, rawBody } = evento()

    await expect(service.receberWebhook(payload, rawBody, "sig-valida", "req-1")).resolves.toEqual({
      received: true,
    })

    // Lançamento SEMPRE com o status reconfirmado do getPayment (nunca o alegado).
    expect(gateway.getPaymentCalls).toEqual(["pay-200"])
    expect(db.linhasPagamentos).toHaveLength(1)
    const lancamento = db.linhasPagamentos[0]!
    expect(lancamento).toMatchObject({
      pedido_id: 200,
      instalamento: 1,
      valor_centavos: VALOR,
      payment_id_mp: "pay-200",
      origem: "webhook",
      status: "aprovado",
    })
    expect(lancamento.referencia_mes).toEqual(new Date(Date.UTC(2026, 11, 5)))
    expect(lancamento.data_pagamento).toEqual(new Date(DATA_APROVACAO))

    const linha = db.linhaDe(tokenA)!
    expect(linha.meses_pagos).toBe(1)
    expect(linha.proxima_cobranca).toEqual(new Date("2027-01-05T15:00:00.000Z"))
    expect(linha.status_assinatura).toBe("ativa")
    // Selos R9: pedidos.status e pagamento_id intocados; zero e-mail/ingest/kick.
    expect(linha.status).toBe("pago")
    expect(linha.pagamento_id).toBe("pay-100")
    expect(emails.enviarMudancaStatus).not.toHaveBeenCalled()
    expect(emails.enviarConfirmacao).not.toHaveBeenCalled()
    expect(ingest.processarPedido).not.toHaveBeenCalled()
    expect(provisionamento.processarPedido).not.toHaveBeenCalled()
  })

  it("inserção dupla pelo payment_id_mp não duplica o lançamento nem incrementa meses_pagos", async () => {
    pedidoPagoAssinado()
    const { payload, rawBody } = evento()

    const primeira = await service.receberWebhook(payload, rawBody, "sig-valida", "req-1")
    const segunda = await service.receberWebhook(payload, rawBody, "sig-valida", "req-2")

    expect(primeira).toEqual({ received: true })
    expect(segunda).toEqual({ received: true, duplicate: true })
    expect(db.linhasPagamentos).toHaveLength(1)
    expect(db.linhaDe(tokenA)!.meses_pagos).toBe(1)
  })

  it("payment sem external_reference casa pedidos.assinatura_id via preapproval_id reconfirmado", async () => {
    pedidoPagoAssinado()
    gateway.pagamentoExternalReference = undefined
    const { payload, rawBody } = evento("pay-300")

    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).resolves.toEqual({
      received: true,
    })

    expect(db.linhasPagamentos).toHaveLength(1)
    expect(db.linhasPagamentos[0]!.payment_id_mp).toBe("pay-300")
    expect(db.linhaDe(tokenA)!.meses_pagos).toBe(1)
  })

  it("preapproval_id de outra assinatura não lança nada (200 duplicate)", async () => {
    pedidoPagoAssinado()
    gateway.pagamentoExtras = { ...gateway.pagamentoExtras, preapprovalId: "preapproval-999" }
    const { payload, rawBody } = evento()

    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).resolves.toEqual({
      received: true,
      duplicate: true,
    })
    expect(db.linhasPagamentos).toHaveLength(0)
    expect(db.linhaDe(tokenA)!.meses_pagos).toBe(0)
  })

  it("pedido legado (sem assinatura_id) mantém o duplicate de sempre e nenhuma linha no razão", async () => {
    db.seedPedido(pedidoBase({ id: 200, status: "pago", pagamento_id: "pay-100" }))
    const { payload, rawBody } = evento()

    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).resolves.toEqual({
      received: true,
      duplicate: true,
    })
    expect(db.linhasPagamentos).toHaveLength(0)
  })

  it("redelivery do payment que fechou o pedido não vira lançamento mesmo com assinatura real", async () => {
    pedidoPagoAssinado()
    const { payload, rawBody } = evento("pay-100")

    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).resolves.toEqual({
      received: true,
      duplicate: true,
    })
    expect(db.linhasPagamentos).toHaveLength(0)
    expect(db.linhaDe(tokenA)!.meses_pagos).toBe(0)
  })

  it("assinatura cancelada recebe o lançamento do dinheiro mas jamais reativa", async () => {
    pedidoPagoAssinado({ status_assinatura: "cancelada" })
    const { payload, rawBody } = evento()

    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).resolves.toEqual({
      received: true,
    })

    expect(db.linhasPagamentos).toHaveLength(1)
    const linha = db.linhaDe(tokenA)!
    expect(linha.status_assinatura).toBe("cancelada")
    expect(linha.meses_pagos).toBe(1)
  })

  it("regularização reativa: inadimplente → ativa, inadimplente_desde limpa, provisionando intacto", async () => {
    pedidoPagoAssinado({
      status: "provisionando",
      status_assinatura: "inadimplente",
      inadimplente_desde: new Date("2026-11-20T00:00:00.000Z"),
    })
    const { payload, rawBody } = evento()

    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).resolves.toEqual({
      received: true,
    })

    const linha = db.linhaDe(tokenA)!
    expect(linha.status_assinatura).toBe("ativa")
    expect(linha.inadimplente_desde).toBeNull()
    expect(linha.status).toBe("provisionando")
  })

  it("instalamento segue o maior existente no razão (lançamento manual não colide)", async () => {
    pedidoPagoAssinado({ meses_pagos: 1 })
    db.linhasPagamentos.push({
      pedido_id: 200,
      instalamento: 1,
      referencia_mes: "2026-11-05",
      valor_centavos: VALOR,
      payment_id_mp: null,
      origem: "manual",
      status: "aprovado",
      data_pagamento: new Date("2026-11-05T10:00:00.000Z"),
    })
    const { payload, rawBody } = evento()

    await service.receberWebhook(payload, rawBody, "sig-valida")

    expect(db.linhasPagamentos).toHaveLength(2)
    expect(db.linhasPagamentos[1]!.instalamento).toBe(2)
    expect(db.linhasPagamentos[1]!.payment_id_mp).toBe("pay-200")
    expect(db.linhaDe(tokenA)!.meses_pagos).toBe(2)
  })

  it("anual sem next_payment_date: proxima_cobranca = data do payment + 12 meses; competência cai para date_created", async () => {
    pedidoPagoAssinado({ ciclo: "anual" })
    gateway.proximaCobrancaPsp = undefined
    gateway.pagamentoExtras = {
      preapprovalId: ASSINATURA,
      transactionAmountInCents: 106800,
      dateCreated: "2026-10-31T12:00:00.000Z",
    }
    const { payload, rawBody } = evento("pay-777")

    await service.receberWebhook(payload, rawBody, "sig-valida")

    const lancamento = db.linhasPagamentos[0]!
    expect(lancamento.referencia_mes).toEqual(new Date(Date.UTC(2026, 9, 31)))
    expect(lancamento.valor_centavos).toBe(106800)
    expect(lancamento.data_pagamento).toEqual(new Date("2026-10-31T12:00:00.000Z"))
    expect(db.linhaDe(tokenA)!.proxima_cobranca).toEqual(new Date("2027-10-31T12:00:00.000Z"))
  })

  it("valor do lançamento é o do payment reconfirmado, não o do plano", async () => {
    pedidoPagoAssinado()
    // plano p10 custa 9990; o payment reconfirmado traz 8900 (ex.: desconto).
    const { payload, rawBody } = evento()

    await service.receberWebhook(payload, rawBody, "sig-valida")

    expect(db.linhasPagamentos[0]!.valor_centavos).toBe(VALOR)
  })

  it("payment sem valor cai para a recorrência do plano no ciclo do pedido", async () => {
    pedidoPagoAssinado({ ciclo: "anual" })
    gateway.pagamentoExtras = { preapprovalId: ASSINATURA, dateApproved: DATA_APROVACAO }
    const { payload, rawBody } = evento()

    await service.receberWebhook(payload, rawBody, "sig-valida")

    expect(db.linhasPagamentos[0]!.valor_centavos).toBe(9990 * 12)
  })

  it("sem valor no payment e sem preço de plano: erro em log, 200 duplicate e NENHUM lançamento", async () => {
    db.seedPlano(12, "p12-orfao") // sem linha em core.planos_produto
    db.seedPedido(
      pedidoBase({
        id: 200,
        plano_id: 12,
        status: "pago",
        pagamento_id: "pay-100",
        assinatura_id: ASSINATURA,
        meses_pagos: 0,
      }),
    )
    gateway.pagamentoExtras = { preapprovalId: ASSINATURA, dateApproved: DATA_APROVACAO }
    const { payload, rawBody } = evento()

    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).resolves.toEqual({
      received: true,
      duplicate: true,
    })
    expect(db.linhasPagamentos).toHaveLength(0)
    expect(db.linhaDe(tokenA)!.meses_pagos).toBe(0)
    expect(logsCapturados.some((m) => m.includes("lançamento adiado"))).toBe(true)
  })

  it("falha na consulta do preapproval não impede o lançamento: fallback mensal com log de erro", async () => {
    pedidoPagoAssinado()
    gateway.falharGetPreapprovalState = true
    const { payload, rawBody } = evento()

    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).resolves.toEqual({
      received: true,
    })

    expect(db.linhasPagamentos).toHaveLength(1)
    expect(db.linhaDe(tokenA)!.proxima_cobranca).toEqual(new Date("2027-01-05T15:00:00.000Z"))
    expect(logsCapturados.some((m) => m.includes("Próxima cobrança indisponível"))).toBe(true)
  })

  it("pedido em 'falha' não recebe lançamento de renovação", async () => {
    pedidoPagoAssinado({ status: "falha" })
    const { payload, rawBody } = evento()

    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).resolves.toEqual({
      received: true,
      duplicate: true,
    })
    expect(db.linhasPagamentos).toHaveLength(0)
  })

  it("evento sem vínculo (sem referência e sem preapproval) segue 200 sem efeito e sem tocar o banco", async () => {
    pedidoPagoAssinado()
    gateway.pagamentoExternalReference = undefined
    gateway.pagamentoExtras = { transactionAmountInCents: VALOR }
    const { payload, rawBody } = evento()

    await expect(service.receberWebhook(payload, rawBody, "sig-valida")).resolves.toEqual({
      received: true,
    })
    expect(db.linhasPagamentos).toHaveLength(0)
    expect(db.updates).toBe(0)
  })
})
