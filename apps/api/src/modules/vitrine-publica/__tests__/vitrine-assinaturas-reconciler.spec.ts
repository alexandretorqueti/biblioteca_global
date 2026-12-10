// @vitest-environment node
/**
 * Testes do VitrineAssinaturasReconciler (tarefa 1268/S5 — R4): resgate
 * idempotente de webhooks de renovação perdidos, no padrão do
 * BillingReconciler do módulo billing (job periódico com batchSize, relógio
 * injetável `now` e alerta Telegram via BillingAlertSender).
 *
 * Estratégia: mesmo DbFake autocontido dos specs de checkout/webhook
 * (interpreta as condições drizzle reais eq/in, update devolve o formato do
 * mysql2 [{affectedRows}] e a UNIQUE payment_id_mp é simulada de verdade) e o
 * VitrinePedidosService REAL no caminho de lançamento — a idempotência
 * 'executar 2× ≡ 1×' é provada no comportamento ponta a ponta (razão +
 * meses_pagos + proxima_cobranca), nunca em mock de método interno.
 *
 * Cobre os critérios de aceite:
 * - lançamento ausente no PSP entra com origem 'reconciler', meses_pagos e
 *   proxima_cobranca recalculados, pedidos.status intocado (R9);
 * - redelivery do reconciliador não duplica (payment_id_mp) e não re-consulta
 *   o que já está no razão;
 * - lista alegando aprovado sem reconfirmação no getPayment NUNCA vira
 *   lançamento (dinheiro não se inventa);
 * - varredura só 'ativa'/'inadimplente' com assinatura real; 'cancelada'
 *   jamais é reativada nem coberta por 'expirada';
 * - preapproval 'cancelled'/'ended' no PSP → 'expirada' + alerta-Global
 *   (falha do alerta não desfaz a transição; consulta que falha não decide);
 * - PSP sem recorrência = ciclo no-op; batchSize limita a varredura;
 * - relógio injetável em payment sem data (determinismo);
 * - EnvService: default 300000 validado; ciclo de vida do timer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import path from "node:path"
import { Logger } from "@nestjs/common"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import type { ConfigService } from "@nestjs/config"
import {
  pagamentosPedido,
  pedidos,
  planos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { EnvService } from "../../../config/env.service"
import type { BillingPayment, PspBillingGateway } from "../../billing/psp-billing.gateway"
import type { BillingAlertSender } from "../../billing/billing-reconciler"
import type { VitrinePublicaService } from "../vitrine-publica.service"
import { VitrinePedidosService } from "../vitrine-pedidos.service"
import type { VitrinePedidosEmailService } from "../vitrine-pedidos-email.service"
import { VitrineAssinaturasReconciler } from "../vitrine-assinaturas-reconciler"

type Registro = Record<string, unknown>

const ASSINATURA = "assinatura-1"
const VALOR = 4990
/** Data de competência padrão dos pagamentos reconfirmados (UTC). */
const DATA_APROVACAO = "2026-12-05T10:00:00.000Z"
const PROXIMA_PSP = "2027-01-05T15:00:00.000Z"
/** now injetável do job (fake-clock; nenhuma data livre no ciclo). */
const AGORA = new Date("2026-12-10T12:34:56.789Z")

// ============================================================================
// Interpretação de WHERE (eq + in) — mesmo motor do spec de checkout/webhook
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
// DB Fake (varredura in/limit, razão por pedido, update condicional real)
// ============================================================================

class DbFake {
  linhasPedidos: Registro[] = []
  linhasPlanos: Registro[] = []
  linhasProdutos: Registro[] = []
  linhasPagamentos: Registro[] = []
  updates = 0

  seedPlano(id: number, planoProdutoSlug: string | null = `p${id}`) {
    this.linhasPlanos.push({ id, nome: `Plano ${id}`, plano_produto_slug: planoProdutoSlug })
  }

  seedProduto(slug: string, precoCentavos: number, setupCentavos: number | null = null, ativo = true) {
    this.linhasProdutos.push({ slug, preco_centavos: precoCentavos, setup_centavos: setupCentavos, ativo })
  }

  /** Pedido com assinatura viva no padrão da tarefa 1268 (cols snake). */
  seedPedidoAssinado(overrides: Registro = {}): Registro {
    const linha: Registro = {
      id: 200,
      nome_negocio: "Barbearia",
      email: "joao@exemplo.com.br",
      plano_id: 10,
      ciclo: "mensal",
      status: "entregue",
      pagamento_id: "pay-100",
      assinatura_id: ASSINATURA,
      status_assinatura: "ativa",
      meses_pagos: 1,
      proxima_cobranca: null,
      inadimplente_desde: null,
      assinatura_cancelada_em: null,
      criado_em: new Date("2026-11-28T12:00:00Z"),
      ...overrides,
    }
    this.linhasPedidos.push(linha)
    return linha
  }

  linhaDe(id: number): Registro | undefined {
    return this.linhasPedidos.find((l) => Number(l.id) === id)
  }

  /** Linha do razão por payment_id_mp (null = ausente). */
  lancamentoDe(paymentIdMp: string): Registro | undefined {
    return this.linhasPagamentos.find((l) => String(l.payment_id_mp) === paymentIdMp)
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
              return Promise.resolve([{ affectedRows, insertId: 0 }])
            },
          }),
        }
      },
      insert: (tabela: unknown) => {
        if (getTableName(tabela as never) === getTableName(pagamentosPedido)) {
          // UNIQUE payment_id_mp real: insert novo affectedRows 1; colisão
          // aplica o set (0 = nada mudou, 2 = mudou), como o mysql2 devolve.
          const mapa = COLUNA_POR_CAMPO[getTableName(pagamentosPedido)]!
          const prometer = (affectedRows: number) => Promise.resolve([{ affectedRows, insertId: 0 }])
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
        throw new Error(`insert não é esperado neste spec (${getTableName(tabela as never)})`)
      },
    }
  }
}

// ============================================================================
// Gateway Stub — recorrência completa e configurável (R10: zero rede)
// ============================================================================

class GatewayStub {
  listCalls: string[] = []
  getPaymentCalls: string[] = []
  stateCalls: string[] = []

  /** Pagamentos devolvidos por listPaymentsByPreapproval. */
  lista: Array<Record<string, unknown>> = []
  falharLista = false
  /** Overrides por payment id na reconfirmação (status/valores/datas). */
  pagamentosPorId: Record<string, Registro> = {}
  falharGetPayment = false
  /** Status devolvido por getPreapprovalState (caducidade). */
  estadoStatus = "authorized"
  proximaCobrancaPsp: string | undefined = PROXIMA_PSP
  falharGetPreapprovalState = false

  async createCustomer(): Promise<{ id: string }> {
    return { id: "customer-x" }
  }
  async createSubscription(): Promise<never> {
    throw new Error("createSubscription (preference) não pertence ao reconciliador")
  }
  async getSubscription(subscriptionId: string) {
    return { id: subscriptionId, status: "active" }
  }
  validateWebhookSignature(): boolean {
    return true
  }
  async listPaymentsByPreapproval(preapprovalId: string): Promise<BillingPayment[]> {
    this.listCalls.push(preapprovalId)
    if (this.falharLista) throw new Error("PSP indisponível (lista)")
    return this.lista as unknown as BillingPayment[]
  }
  async getPayment(paymentId: string): Promise<BillingPayment> {
    this.getPaymentCalls.push(paymentId)
    if (this.falharGetPayment) throw new Error("PSP indisponível (getPayment)")
    return {
      id: paymentId,
      status: "approved",
      preapprovalId: ASSINATURA,
      transactionAmountInCents: VALOR,
      dateApproved: DATA_APROVACAO,
      ...this.pagamentosPorId[paymentId],
    }
  }
  async getPreapprovalState(preapprovalId: string) {
    this.stateCalls.push(preapprovalId)
    if (this.falharGetPreapprovalState) throw new Error("PSP indisponível (estado)")
    return {
      id: preapprovalId,
      status: this.estadoStatus,
      ...(this.proximaCobrancaPsp !== undefined ? { nextPaymentDate: this.proximaCobrancaPsp } : {}),
    }
  }
}

// ============================================================================
// Harness — job real + service real no caminho de lançamento
// ============================================================================

const BASE_URL_WEB = "https://vitrine.example.test"

function montar(
  db: DbFake,
  gateway: PspBillingGateway,
  extras: {
    batchSize?: number
    alertas?: BillingAlertSender | null
    now?: () => Date
    intervalMs?: number
  } = {},
) {
  db.seedPlano(10)
  db.seedProduto("p10", 59700)
  // Controle de indisponibilidade do banco para o teste de retomada do ciclo.
  const controle = { dbFora: false }
  const vitrine = {
    obterDbProjeto: async () => {
      if (controle.dbFora) throw new Error("db fora do ar")
      return db.build() as never
    },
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
  const env = {
    vitrineWebBaseUrl: BASE_URL_WEB,
    pspProvider: "outro-psp",
    // Default de produção do job (o mesmo lido do EnvService real).
    vitrineAssinaturasReconcileIntervaloMs: 300000,
  } as unknown as EnvService
  const emails = {
    enviarConfirmacao: vi.fn(async () => ({ enviado: true })),
    enviarMudancaStatus: vi.fn(async () => ({ enviado: true })),
  }
  const alertas =
    extras.alertas === undefined
      ? ({ send: vi.fn(async () => undefined) } as unknown as BillingAlertSender)
      : extras.alertas
  const service = new VitrinePedidosService(
    vitrine,
    env,
    gateway,
    undefined,
    undefined,
    emails as unknown as VitrinePedidosEmailService,
    alertas ?? undefined,
  )
  const job = new VitrineAssinaturasReconciler(
    vitrine,
    service,
    gateway,
    env,
    alertas ?? undefined,
    {
      batchSize: extras.batchSize,
      now: extras.now ?? (() => AGORA),
      // Por default um intervalMs gigante: nenhum timer real dispara dentro do
      // spec; os testes de ciclo de vida pedem o valor explícito (fake timers).
      intervalMs: extras.intervalMs ?? 3_600_000,
    },
  )
  const enviaAlertas = alertas ? (alertas.send as unknown as ReturnType<typeof vi.fn>) : null
  return { service, job, emails, enviaAlertas, controle }
}

beforeEach(() => {
  // Silencia e captura logs (Logger.prototype — padrão dos specs vizinhos).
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
  logsCapturados = []
  vi.restoreAllMocks()
})

let spies: Array<() => void> = []
let logsCapturados: string[] = []

describe("VitrineAssinaturasReconciler — resgate de webhooks perdidos (R4)", () => {
  it("lança ciclo aprovado ausente no razão com origem 'reconciler' e recalcula meses/proxima", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado({ meses_pagos: 1 })
    const gateway = new GatewayStub()
    gateway.lista = [{ id: "pay-200", status: "approved" }]
    const { job, emails } = montar(db, gateway)

    await job.reconciliar()

    // Reconfirmado individualmente no PSP (nunca confiado só na lista).
    expect(gateway.listCalls).toEqual([ASSINATURA])
    expect(gateway.getPaymentCalls).toEqual(["pay-200"])
    const lanc = db.lancamentoDe("pay-200")!
    expect(lanc).toMatchObject({
      pedido_id: 200,
      // Sem ciclos no razão ainda, o resgate abre o instalamento 1 (a
      // primeira cobrança vive em pagamentos, não no razão de renovações).
      instalamento: 1,
      valor_centavos: VALOR,
      origem: "reconciler",
      status: "aprovado",
    })
    expect(lanc.data_pagamento).toEqual(new Date(DATA_APROVACAO))
    expect(lanc.referencia_mes).toEqual(new Date(Date.UTC(2026, 11, 5)))

    // Recalculados: meses +1 e próxima cobrança do estado do PSP.
    const linha = db.linhaDe(200)!
    expect(linha.meses_pagos).toBe(2)
    expect(linha.proxima_cobranca).toEqual(new Date(PROXIMA_PSP))
    // R9: provisionamento intocado; sem e-mail no caminho do reconciliador.
    expect(linha.status).toBe("entregue")
    expect(emails.enviarConfirmacao).not.toHaveBeenCalled()
    expect(emails.enviarMudancaStatus).not.toHaveBeenCalled()
  })

  it("executar 2× ≡ 1×: payment_id_mp não duplica e meses_pagos não sobe de novo", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado({ meses_pagos: 1 })
    const gateway = new GatewayStub()
    gateway.lista = [{ id: "pay-200", status: "approved" }]
    const { job } = montar(db, gateway)

    await job.reconciliar()
    const updatesAposPrimeiro = db.updates
    await job.reconciliar()

    expect(db.linhasPagamentos).toHaveLength(1)
    expect(db.linhaDe(200)!.meses_pagos).toBe(2)
    expect(db.updates).toBe(updatesAposPrimeiro)
    // No segundo ciclo o id já é conhecido: nem re-consulta o PSP.
    expect(gateway.getPaymentCalls).toEqual(["pay-200"])
  })

  it("ciclo já no razão (webhook não se perdeu) não re-consulta nem re-lança", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado({ meses_pagos: 2 })
    db.linhasPagamentos.push({
      pedido_id: 200,
      instalamento: 2,
      payment_id_mp: "pay-200",
      origem: "webhook",
      status: "aprovado",
      valor_centavos: VALOR,
      data_pagamento: new Date(DATA_APROVACAO),
      referencia_mes: new Date(Date.UTC(2026, 11, 5)),
    })
    const gateway = new GatewayStub()
    gateway.lista = [{ id: "pay-200", status: "approved" }]
    const { job } = montar(db, gateway)

    await job.reconciliar()

    expect(gateway.getPaymentCalls).toEqual([])
    expect(db.linhasPagamentos).toHaveLength(1)
    expect(db.linhaDe(200)!.meses_pagos).toBe(2)
  })

  it("primeira cobrança do pedido (payment_id) não vira ciclo novo no razão", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado({ meses_pagos: 1 })
    const gateway = new GatewayStub()
    // A lista do PSP inclui a cobrança original da assinatura.
    gateway.lista = [{ id: "pay-100", status: "approved" }]
    const { job } = montar(db, gateway)

    await job.reconciliar()

    // Reconfirma, mas o caminho de lançamento recusa o payment_id original.
    expect(gateway.getPaymentCalls).toEqual(["pay-100"])
    expect(db.linhasPagamentos).toHaveLength(0)
    expect(db.linhaDe(200)!.meses_pagos).toBe(1)
  })

  it("status não aprovado na lista (pendente/cancelado) nunca é reconfirmado nem lançado", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado()
    const gateway = new GatewayStub()
    gateway.lista = [
      { id: "pay-301", status: "pending" },
      { id: "pay-302", status: "cancelled" },
    ]
    const { job } = montar(db, gateway)

    await job.reconciliar()

    expect(gateway.getPaymentCalls).toEqual([])
    expect(db.linhasPagamentos).toHaveLength(0)
  })

  it("lista alegando aprovado sem reconfirmação no getPayment NÃO cria lançamento inexistente", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado({ meses_pagos: 1 })
    const gateway = new GatewayStub()
    gateway.lista = [{ id: "pay-200", status: "approved" }]
    // O getPayment desmente a lista: o pagamento real está pendente.
    gateway.pagamentosPorId["pay-200"] = { status: "pending" }
    const { job } = montar(db, gateway)

    await job.reconciliar()

    expect(gateway.getPaymentCalls).toEqual(["pay-200"])
    expect(db.linhasPagamentos).toHaveLength(0)
    expect(db.linhaDe(200)!.meses_pagos).toBe(1)
  })

  it("getPayment que falha adia o lançamento sem metade do efeito (recupera no próximo ciclo)", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado({ meses_pagos: 1 })
    const gateway = new GatewayStub()
    gateway.lista = [{ id: "pay-200", status: "approved" }]
    gateway.falharGetPayment = true
    const { job } = montar(db, gateway)

    await job.reconciliar()

    expect(db.linhasPagamentos).toHaveLength(0)
    expect(db.updates).toBe(0)
  })

  it("varredura: só 'ativa'/'inadimplente' com assinatura chegam ao PSP; cancelada/expirada/sem assinatura ficam fora", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado({ id: 201, assinatura_id: "sig-ativa", status_assinatura: "ativa" })
    db.seedPedidoAssinado({ id: 202, assinatura_id: "sig-inad", status_assinatura: "inadimplente" })
    db.seedPedidoAssinado({ id: 203, assinatura_id: "sig-canc", status_assinatura: "cancelada" })
    db.seedPedidoAssinado({ id: 204, assinatura_id: "sig-exp", status_assinatura: "expirada" })
    db.seedPedidoAssinado({ id: 205, assinatura_id: null, status_assinatura: "ativa" })
    const gateway = new GatewayStub()
    const { job } = montar(db, gateway)

    await job.reconciliar()

    expect(gateway.listCalls).toEqual(["sig-ativa", "sig-inad"])
    // 'cancelada' jamais reativada pelo reconciliador (nem tocada).
    expect(db.linhaDe(203)!.status_assinatura).toBe("cancelada")
    expect(db.linhaDe(204)!.status_assinatura).toBe("expirada")
  })

  it("batchSize limita a varredura do ciclo", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado({ id: 201, assinatura_id: "sig-1" })
    db.seedPedidoAssinado({ id: 202, assinatura_id: "sig-2" })
    db.seedPedidoAssinado({ id: 203, assinatura_id: "sig-3" })
    const gateway = new GatewayStub()
    const { job } = montar(db, gateway, { batchSize: 2 })

    await job.reconciliar()

    expect(gateway.listCalls).toEqual(["sig-1", "sig-2"])
  })

  it("inadimplente regularizada volta a 'ativa' limpando a inadimplência (mesma regra do webhook)", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado({
      status_assinatura: "inadimplente",
      inadimplente_desde: new Date("2026-12-02T00:00:00Z"),
      meses_pagos: 1,
    })
    const gateway = new GatewayStub()
    gateway.lista = [{ id: "pay-200", status: "approved" }]
    const { job } = montar(db, gateway)

    await job.reconciliar()

    const linha = db.linhaDe(200)!
    expect(linha.status_assinatura).toBe("ativa")
    expect(linha.inadimplente_desde).toBeNull()
    expect(linha.meses_pagos).toBe(2)
  })

  it("payment reconfirmado sem datas usa o relógio injetável do job (determinismo)", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado({ meses_pagos: 1 })
    const gateway = new GatewayStub()
    gateway.lista = [{ id: "pay-200", status: "approved" }]
    gateway.pagamentosPorId["pay-200"] = { dateApproved: undefined, dateCreated: undefined }
    const { job } = montar(db, gateway)

    await job.reconciliar()

    const lanc = db.lancamentoDe("pay-200")!
    expect(lanc.data_pagamento).toEqual(AGORA)
    expect(lanc.referencia_mes).toEqual(new Date(Date.UTC(2026, 11, 10)))
  })

  it("preapproval 'cancelled' no PSP sem cancelamento local → 'expirada' + alerta-Global", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado({ status_assinatura: "ativa" })
    const gateway = new GatewayStub()
    gateway.estadoStatus = "cancelled"
    const { job, enviaAlertas } = montar(db, gateway)

    await job.reconciliar()

    const linha = db.linhaDe(200)!
    expect(linha.status_assinatura).toBe("expirada")
    // R9: pedidos.status intocado (provisionamento não regride).
    expect(linha.status).toBe("entregue")
    expect(enviaAlertas).toHaveBeenCalledTimes(1)
    const mensagem = String(enviaAlertas!.mock.calls[0]![0])
    expect(mensagem).toContain(ASSINATURA)
    expect(mensagem).toContain("expirada")

    // 2× ≡ 1×: 'expirada' já aplicado não re-edita nem re-alerta.
    const updates = db.updates
    await job.reconciliar()
    expect(db.updates).toBe(updates)
    expect(enviaAlertas).toHaveBeenCalledTimes(1)
  })

  it("preapproval 'ended' também caduca; 'authorized' mantém o estado local", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado({ id: 201, assinatura_id: "sig-1", status_assinatura: "ativa" })
    const gateway = new GatewayStub()
    gateway.estadoStatus = "ended"
    const { job, enviaAlertas } = montar(db, gateway)
    await job.reconciliar()
    expect(db.linhaDe(201)!.status_assinatura).toBe("expirada")
    expect(enviaAlertas).toHaveBeenCalledTimes(1)

    const db2 = new DbFake()
    db2.seedPedidoAssinado({ id: 202, assinatura_id: "sig-2", status_assinatura: "ativa" })
    const gateway2 = new GatewayStub() // 'authorized' default
    const h2 = montar(db2, gateway2)
    await h2.job.reconciliar()
    expect(db2.linhaDe(202)!.status_assinatura).toBe("ativa")
    expect(h2.enviaAlertas).not.toHaveBeenCalled()
    expect(db2.updates).toBe(0)
  })

  it("'expirada' respeita 'cancelada': UPDATE condicional do reconciliador jamais cobre cancelamento local", async () => {
    const db = new DbFake()
    // cancelada NÃO é varrida (ciclo 1); exercitando a guarda do UPDATE direto:
    db.seedPedidoAssinado({ id: 206, assinatura_id: "sig-6", status_assinatura: "cancelada" })
    const gateway = new GatewayStub()
    gateway.estadoStatus = "cancelled"
    const { job, service } = montar(db, gateway)

    await job.reconciliar()
    expect(db.linhaDe(206)!.status_assinatura).toBe("cancelada")

    // Reatornada via caminho de lançamento também é bloqueada (guarda do service):
    gateway.lista = [{ id: "pay-999", status: "approved" }]
    gateway.pagamentosPorId["pay-999"] = { preapprovalId: "sig-6" }
    await service.lancarCicloAssinaturaReconciliado(206, await gateway.getPayment("pay-999"))
    expect(db.linhaDe(206)!.status_assinatura).toBe("cancelada")
  })

  it("consulta de estado que falha não transiciona nem alerta (decisão exige confirmação)", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado()
    const gateway = new GatewayStub()
    gateway.estadoStatus = "cancelled"
    gateway.falharGetPreapprovalState = true
    const { job, enviaAlertas } = montar(db, gateway)

    await job.reconciliar()

    expect(db.linhaDe(200)!.status_assinatura).toBe("ativa")
    expect(enviaAlertas).not.toHaveBeenCalled()
    expect(db.updates).toBe(0)
  })

  it("falha no alerta-Global não desfaz a transição nem derruba o ciclo", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado()
    const gateway = new GatewayStub()
    gateway.estadoStatus = "cancelled"
    const alertas = {
      send: vi.fn(async () => {
        throw new Error("telegram fora do ar")
      }),
    } as unknown as BillingAlertSender
    const { job } = montar(db, gateway, { alertas })

    await expect(job.reconciliar()).resolves.toBeUndefined()
    expect(db.linhaDe(200)!.status_assinatura).toBe("expirada")
  })

  it("falha na lista do PSP não impede a caducidade do mesmo pedido (etapas independentes)", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado()
    const gateway = new GatewayStub()
    gateway.falharLista = true
    gateway.estadoStatus = "cancelled"
    const { job } = montar(db, gateway)

    await job.reconciliar()

    expect(db.linhasPagamentos).toHaveLength(0)
    expect(db.linhaDe(200)!.status_assinatura).toBe("expirada")
  })

  it("PSP sem recorrência (stub sem os métodos opcionais) = ciclo no-op", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado()
    const legado = {
      createCustomer: async () => ({ id: "c" }),
      createSubscription: async () => {
        throw new Error("não usado")
      },
      getSubscription: async (id: string) => ({ id, status: "active" }),
      getPayment: async (id: string) => ({ id, status: "approved" }),
      validateWebhookSignature: () => true,
    } as unknown as PspBillingGateway
    const { job, enviaAlertas } = montar(db, legado)

    await job.reconciliar()

    expect(db.updates).toBe(0)
    expect(db.linhasPagamentos).toHaveLength(0)
    expect(enviaAlertas).not.toHaveBeenCalled()
  })

  it("falha do banco não derruba o ciclo nem deixa o job travado (roda de novo depois)", async () => {
    const db = new DbFake()
    db.seedPedidoAssinado({ meses_pagos: 1 })
    const gateway = new GatewayStub()
    const { job, controle } = montar(db, gateway)

    // Ciclo com o banco fora: o erro fica contido no job (a trava 'rodando'
    // é liberada no finally — sem ela o reconciliador morreria para sempre).
    controle.dbFora = true
    await expect(job.reconciliar()).resolves.toBeUndefined()
    expect(db.linhasPagamentos).toHaveLength(0)

    // Ciclo seguinte, banco de volta: o resgate acontece normalmente.
    controle.dbFora = false
    gateway.lista = [{ id: "pay-200", status: "approved" }]
    await job.reconciliar()
    expect(db.lancamentoDe("pay-200")).toBeDefined()
    expect(db.linhaDe(200)!.meses_pagos).toBe(2)
  })
})

describe("VitrineAssinaturasReconciler — ciclo de vida do timer", () => {
  it("onModuleInit roda um ciclo imediato e agenda o restante; onModuleDestroy para tudo", () => {
    vi.useFakeTimers()
    try {
      const db = new DbFake()
      const gateway = new GatewayStub()
      const { job } = montar(db, gateway as unknown as PspBillingGateway, { intervalMs: 300000 })
      const run = vi.spyOn(job, "reconciliar").mockResolvedValue(undefined)

      job.onModuleInit()
      job.onModuleInit() // reentrante: não agenda segundo timer
      expect(run).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(300000)
      expect(run).toHaveBeenCalledTimes(2)

      job.onModuleDestroy()
      job.onModuleDestroy() // idempotente
      vi.advanceTimersByTime(600000)
      expect(run).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("options.intervalMs ausente usa o EnvService (300000) — paridade com o worker de provisionamento", () => {
    const db = new DbFake()
    const gateway = new GatewayStub()
    const vitrine = {
      obterDbProjeto: async () => db.build() as never,
      obterPrecosPlanosProduto: async () => new Map(),
    } as unknown as VitrinePublicaService
    const env = { vitrineAssinaturasReconcileIntervaloMs: 300000 } as unknown as EnvService
    const job = new VitrineAssinaturasReconciler(vitrine, null as never, gateway as never, env)

    vi.useFakeTimers()
    try {
      const run = vi.spyOn(job, "reconciliar").mockResolvedValue(undefined)
      job.onModuleInit()
      vi.advanceTimersByTime(299999)
      expect(run).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(1)
      expect(run).toHaveBeenCalledTimes(2)
      job.onModuleDestroy()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("EnvService.vitrineAssinaturasReconcileIntervaloMs", () => {
  function criarEnv(vars: Record<string, string | undefined>): EnvService {
    const config = { get: (key: string) => vars[key] } as unknown as ConfigService
    return new EnvService(config)
  }

  it("ausente → default 300000 (5 min, paridade billing-reconciler)", () => {
    expect(criarEnv({}).vitrineAssinaturasReconcileIntervaloMs).toBe(300000)
  })

  it("valor válido passa (trim não é exigido do operador? só o número)", () => {
    expect(criarEnv({ VITRINE_ASSINATURAS_RECONCILE_INTERVALO_MS: "60000" }).vitrineAssinaturasReconcileIntervaloMs).toBe(60000)
  })

  it("não-inteiro / < 1000 → erro claro (recusa subsegundo e lixo)", () => {
    expect(() => criarEnv({ VITRINE_ASSINATURAS_RECONCILE_INTERVALO_MS: "999" }).vitrineAssinaturasReconcileIntervaloMs).toThrow(
      /inteiro ≥ 1000/,
    )
    expect(() => criarEnv({ VITRINE_ASSINATURAS_RECONCILE_INTERVALO_MS: "abc" }).vitrineAssinaturasReconcileIntervaloMs).toThrow(
      /inteiro ≥ 1000/,
    )
    expect(() => criarEnv({ VITRINE_ASSINATURAS_RECONCILE_INTERVALO_MS: "2500.5" }).vitrineAssinaturasReconcileIntervaloMs).toThrow(
      /inteiro ≥ 1000/,
    )
  })

  it("vazio → erro de configuração (paridade com o irmão vitrineProvisionamentoIntervaloMs)", () => {
    // `VARIAVEL=` no .env chega como string vazia (não undefined); os getters
    // de intervalo da casa tratam isso como valor inválido, nunca como default.
    expect(() =>
      criarEnv({ VITRINE_ASSINATURAS_RECONCILE_INTERVALO_MS: "" }).vitrineAssinaturasReconcileIntervaloMs,
    ).toThrow(/inteiro ≥ 1000/)
  })
})

describe("Paridade de documentação — VITRINE_ASSINATURAS_RECONCILE_INTERVALO_MS", () => {
  function raiz(): string {
    let dir = process.cwd()
    for (let i = 0; i < 8; i++) {
      if (fs.existsSync(path.join(dir, ".env.example"))) return dir
      const pai = path.dirname(dir)
      if (pai === dir) break
      dir = pai
    }
    throw new Error("raiz do monorepo não encontrada a partir do cwd")
  }

  it(".env.example documenta a variável com o default 300000", () => {
    const texto = fs.readFileSync(path.join(raiz(), ".env.example"), "utf8")
    const linha = texto.split("\n").find((l) => l.startsWith("VITRINE_ASSINATURAS_RECONCILE_INTERVALO_MS="))
    expect(linha).toBeDefined()
    expect(linha!.slice("VITRINE_ASSINATURAS_RECONCILE_INTERVALO_MS=".length).trim()).toBe("300000")
  })

  it("ambos os composes repassam a chave com default 300000 (deploy blue-green lê o da raiz)", () => {
    const raizDir = raiz()
    for (const rel of ["docker-compose.yml", path.join("infra", "docker", "compose.biblioteca.yaml")]) {
      const texto = fs.readFileSync(path.join(raizDir, rel), "utf8")
      expect(texto, rel).toContain("VITRINE_ASSINATURAS_RECONCILE_INTERVALO_MS: ${VITRINE_ASSINATURAS_RECONCILE_INTERVALO_MS:-300000}")
    }
  })
})
