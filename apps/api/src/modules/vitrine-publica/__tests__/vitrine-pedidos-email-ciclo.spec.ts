// @vitest-environment node
/**
 * CONTAGEM DE E-MAILS POR CICLO — camada de TRANSPORTE com o serviço REAL
 * (tarefa 1158, subtarefa 3).
 *
 * Complementa os dois outros níveis já cobertos, fechando o critério de
 * aceite "spec do ciclo prova contagem exata de 1 e-mail por transição real
 * e 0 em leituras/repetições" sem mock no meio do caminho:
 * - `vitrine-pedidos.service.spec.ts` (uni­dade): criar → 1 enviarConfirmacao
 *   (spy no serviço de e-mail);
 * - `vitrine-ciclo-e2e.functional.spec.ts` (funcional): ciclo HTTP inteiro
 *   com spy cumulativo (criação/checkout/pago/provisionando/entregue, 0 em
 *   redelivery/leituras/falha);
 * - ESTE SPEC: `VitrinePedidosService` + `VitrinePedidosEmailService` REAIS,
 *   com o transporte (nodemailer) forjado — prova que o GATE de ambiente é o
 *   interruptor do ciclo inteiro: com `VITRINE_EMAIL_PEDIDOS_ENABLED` falso o
 *   serviço não chama `sendMail` nenhuma vez e o fluxo do pedido permanece
 *   íntegro (checkout, webhook, pagamento persistido, acompanhamento); com o
 *   gate aberto, exatamente 1 e-mail por transição REAL persistida e 0 em
 *   checkout repetido / webhook duplicado / N leituras.
 *
 * Divisão de responsabilidade (sem sobreposição):
 * - retry silencioso (3 tentativas, nunca lança): `vitrine-pedidos-email.spec.ts`;
 * - disparo 'provisionando'/'entregue' e o guard de 'falha' (nunca ao
 *   cliente): `provisionamento.worker.spec.ts` (uni­dade) e ciclo-e2e
 *   (funcional) — aqui o worker não roda, então o ciclo exercita os pontos
 *   de disparo do próprio serviço de pedidos (checkout + webhook).
 *
 * Rede: nenhuma. O transporte injetado é `{ sendMail: vi.fn }`; com gate
 * fechado nem isso é alcançado.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Logger } from "@nestjs/common"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import {
  documentos,
  pedidos,
  planos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { EnvService } from "../../../config/env.service"
import type {
  BillingPreapprovalInput,
  BillingSubscriptionInput,
  PspBillingGateway,
} from "../../billing/psp-billing.gateway"
import type { VitrinePublicaService } from "../vitrine-publica.service"
import { VitrinePedidosService } from "../vitrine-pedidos.service"
import {
  VitrinePedidosEmailService,
  type VitrinePedidosEmailTransporte,
} from "../vitrine-pedidos-email.service"

type Registro = Record<string, unknown>

const BASE_URL_WEB = "https://vitrine.example.test"
const TOKEN = "a".repeat(64)
const EMAIL = "joao@exemplo.com.br"

// ============================================================================
// Fakes de consulta (mesmo motor interpretado do spec checkout-webhook, com
// ramificação `documentos` para o acompanhar)
// ============================================================================

function achatar(node: unknown): Array<{ tipo: string; nome?: string; valor?: unknown }> {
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
    c.kind === "eq"
      ? igual(linha[c.coluna], c.valor)
      : c.valores.some((v) => igual(linha[c.coluna], v)),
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
}

class DbFake {
  linhasPedidos: Registro[] = []
  linhasPlanos: Registro[] = []

  seedPlano() {
    this.linhasPlanos.push({ id: 10, nome: "Pro", plano_produto_slug: "pro" })
  }

  seedPedido(overrides: Registro = {}) {
    this.linhasPedidos.push({
      id: 100,
      nome_negocio: "Barbearia",
      nome_contato: "João Silva",
      email: EMAIL,
      telefone: "(21) 98816-1553",
      informacoes_negocio: "Atendimento 24h",
      plano_id: 10,
      ciclo: "mensal",
      status: "criado",
      token_acompanhamento: TOKEN,
      pagamento_id: null,
      criado_em: new Date("2026-11-28T12:00:00Z"),
      ...overrides,
    })
  }

  linha(): Registro {
    return this.linhasPedidos[0]!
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
        const cadeiasPedidos = (cond: unknown) => ({
          limit: (n: number) => {
            const filtradas = this.linhasPedidos.filter((l) => casaWhere(cond, l))
            return Promise.resolve(filtradas.slice(0, n).map((l) => this.projetar(proj, l)))
          },
        })
        return {
          from: (tabela: unknown) => {
            if (getTableName(tabela as never) === getTableName(documentos)) {
              // Documentos do pedido: ciclo sem arquivos — lista vazia fixa.
              const vazio = () => Promise.resolve([])
              return { where: () => ({ orderBy: vazio, limit: vazio }), orderBy: vazio }
            }
            return {
              innerJoin: () => ({ where: cadeiasPedidos }),
              where: cadeiasPedidos,
            }
          },
          where: cadeiasPedidos,
        }
      },
      update: (tabela: unknown) => {
        const nome = getTableName(tabela as never)
        return {
          set: (valores: Registro) => ({
            where: (cond: unknown) => {
              let affectedRows = 0
              const linhas =
                nome === getTableName(pedidos) ? this.linhasPedidos : this.linhasPlanos
              for (const linha of linhas) {
                if (casaWhere(cond, linha)) {
                  for (const [campo, valor] of Object.entries(valores)) {
                    linha[COLUNA_POR_CAMPO[nome]?.get(campo) ?? campo] = valor
                  }
                  affectedRows += 1
                }
              }
              // Formato real do driver mysql2: [ResultSetHeader, FieldPacket[]].
              return Promise.resolve([{ affectedRows, insertId: 0 }])
            },
          }),
        }
      },
      insert: (tabela: unknown) => {
        throw new Error(`insert não é usado neste spec (${getTableName(tabela as never)})`)
      },
    }
  }
}

class GatewayStub implements PspBillingGateway {
  pagamentoExternalReference = `vitrine-pedido:100`

  async createCustomer(input: { externalReference: string; name: string; email: string }) {
    return { id: `customer-${input.externalReference}` }
  }

  async createSubscription(input: BillingSubscriptionInput): Promise<never> {
    void input
    throw new Error("createSubscription (preference) não deve ser chamado pelo checkout da vitrine")
  }

  async createPreapproval(input: BillingPreapprovalInput) {
    return {
      preapprovalId: `pref-${input.externalReference}`,
      checkoutUrl: `https://www.mercadopago.com.br/preapproval/v1/checkout?id=pref-1`,
    }
  }

  async getSubscription(subscriptionId: string) {
    return { id: subscriptionId, status: "active" }
  }

  async getPayment(paymentId: string) {
    return { id: paymentId, status: "approved", externalReference: this.pagamentoExternalReference }
  }

  validateWebhookSignature() {
    return true
  }
}

// ============================================================================
// Harness: serviço de pedidos + serviço de e-mail REAL, transporte forjado
// ============================================================================

interface OpcoesHarness {
  gate: boolean
}

function montarHarness(opcoes: OpcoesHarness) {
  const db = new DbFake()
  db.seedPlano()
  db.seedPedido()
  const gateway = new GatewayStub()

  // transporte forjado: única fronteira de rede do e-mail — contagem aqui é
  // a contagem de e-mails REAL entregues ao SMTP (1 sendMail = 1 e-mail).
  const transporte = {
    sendMail: vi
      .fn<
        (
          opcoes: { from: string; to: string; subject: string; html: string; text: string },
        ) => Promise<unknown>
      >()
      .mockResolvedValue({ messageId: "fake" }),
  } satisfies VitrinePedidosEmailTransporte

  const env = {
    vitrineWebBaseUrl: BASE_URL_WEB,
    vitrineEmailPedidosEnabled: opcoes.gate,
    smtpHost: "smtp.teste.local",
    smtpPort: 465,
    smtpUser: "vitrine@globaltecnologia.net",
    smtpPassword: "senha-fake",
    smtpFrom: "vitrine@globaltecnologia.net",
  } as unknown as EnvService

  const emails = new VitrinePedidosEmailService(env, transporte)

  const vitrine = {
    obterDbProjeto: async () => db.build() as never,
    obterPrecosPlanosProduto: async (slugs: readonly string[]) => {
      const mapa = new Map<
        string,
        { precoCentavos: number; setupCentavos: number | null; moeda: string; ciclo: "monthly" | "yearly"; ativo: boolean }
      >()
      for (const slug of slugs) {
        if (slug === "pro") {
          mapa.set(slug, {
            precoCentavos: 29700,
            setupCentavos: null,
            moeda: "BRL",
            ciclo: "monthly",
            ativo: true,
          })
        }
      }
      return mapa
    },
  } as unknown as VitrinePublicaService

  const service = new VitrinePedidosService(
    vitrine,
    env,
    gateway,
    undefined, // ingest — fora do escopo de contagem de e-mails
    undefined, // worker — disparos provisionando/entregue cobertos no worker.spec + ciclo-e2e
    emails,
  )

  const subjects = () => transporte.sendMail.mock.calls.map((c) => c[0].subject)
  const para = () => transporte.sendMail.mock.calls.map((c) => c[0].to)
  const htmlDe = (i: number) => transporte.sendMail.mock.calls[i]![0].html

  return { service, emails, transporte, db, subjects, para, htmlDe }
}

// Silencia/captura logs do Logger (serviço loga no-op do gate e falhas) para
// manter a saída do vitest limpa — mesmo padrão do checkout-webhook.
let spies: Array<() => void> = []
beforeEach(() => {
  spies = (["log", "warn", "error", "debug", "verbose"] as const).map((nivel) => {
    const original = Logger.prototype[nivel]
    Logger.prototype[nivel] = (() => undefined) as never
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

function webhookPayload() {
  const payload = { type: "payment", action: "payment.approved", data: { id: "pay-500" } }
  return { payload, rawBody: JSON.stringify(payload) }
}

describe("Ciclo de e-mails do pedido — transporte real com gate (tarefa 1158, subtarefa 3)", () => {
  it("gate ON: 1 e-mail por transição real e 0 em checkout repetido, webhook duplicado e leituras", async () => {
    const h = montarHarness({ gate: true })

    // ── checkout: criado→aguardando_pagamento (transição real) → 1 e-mail ──
    const checkout = await h.service.criarCheckout(TOKEN)
    expect(checkout.checkoutUrl).toContain("mercadopago")
    await vi.waitFor(() => expect(h.transporte.sendMail).toHaveBeenCalledTimes(1))
    // Payload real do template: destinatário, assunto com rótulo e LINK clicável
    // de acompanhamento (`/vitrine-ia/pedido/:token`).
    const primeiro = h.transporte.sendMail.mock.calls[0]![0]
    expect(primeiro.to).toBe(EMAIL)
    expect(primeiro.from).toBe("vitrine@globaltecnologia.net")
    expect(primeiro.subject).toContain("Aguardando pagamento")
    expect(primeiro.html).toContain(`/vitrine-ia/pedido/${TOKEN}`)
    expect(primeiro.text).toContain(`/vitrine-ia/pedido/${TOKEN}`)

    // ── checkout repetido (pedido já aguardando) → +0 ──
    const checkoutDeNovo = await h.service.criarCheckout(TOKEN)
    expect(checkoutDeNovo.checkoutUrl).toBeTruthy()
    expect(h.db.linha().status).toBe("aguardando_pagamento")

    // ── webhook aprovado (aguardando→pago, transição real) → +1 ──
    const { payload, rawBody } = webhookPayload()
    const webhook1 = await h.service.receberWebhook(payload, rawBody, "sig", "req-1")
    expect(webhook1).toEqual({ received: true })
    await vi.waitFor(() => expect(h.transporte.sendMail).toHaveBeenCalledTimes(2))
    expect(h.subjects()[1]).toContain("Pagamento confirmado")
    expect(h.para()[1]).toBe(EMAIL)
    expect(h.htmlDe(1)).toContain(`/vitrine-ia/pedido/${TOKEN}`)

    // ── webhook duplicado → duplicate:true e +0 ──
    const webhook2 = await h.service.receberWebhook(payload, rawBody, "sig", "req-2")
    expect(webhook2).toEqual({ received: true, duplicate: true })

    // ── N leituras de acompanhamento → +0 (disparo é no evento de escrita) ──
    for (let i = 0; i < 5; i += 1) {
      const acompanhamento = await h.service.acompanhar(TOKEN)
      expect(acompanhamento.status).toBe("pago")
    }
    await new Promise((resolve) => setTimeout(resolve, 100))

    // ── contagem final EXATA do ciclo exercitado ──
    expect(h.transporte.sendMail).toHaveBeenCalledTimes(2)
    expect(h.subjects()).toEqual([
      "Seu pedido mudou de status: Aguardando pagamento — Vitrine IA",
      "Seu pedido mudou de status: Pagamento confirmado — Vitrine IA",
    ])
    // Persistência íntegra ao longo do ciclo (e-mails são aditivos):
    expect(h.db.linha().status).toBe("pago")
    expect(String(h.db.linha().pagamento_id)).toBe("pay-500")
  })

  it("gate OFF: ciclo completo com ZERO chamadas de transporte e fluxo do pedido íntegro", async () => {
    const h = montarHarness({ gate: false })

    // Os quatro verbos do ciclo, na mesma ordem do teste com gate aberto:
    const checkout = await h.service.criarCheckout(TOKEN)
    expect(checkout.checkoutUrl).toBeTruthy()
    expect(h.db.linha().status).toBe("aguardando_pagamento")

    const { payload, rawBody } = webhookPayload()
    expect(await h.service.receberWebhook(payload, rawBody, "sig", "req-1")).toEqual({
      received: true,
    })
    expect(await h.service.receberWebhook(payload, rawBody, "sig", "req-2")).toEqual({
      received: true,
      duplicate: true,
    })

    const acompanhamento = await h.service.acompanhar(TOKEN)
    expect(acompanhamento.status).toBe("pago")
    expect(acompanhamento.email).toBe(EMAIL)

    // Gate fechado ⇒ o serviço NUNCA alcança o transporte (mesmo ele estando
    // injetado e pronto) — zero rede, zero efeito colateral (R3).
    expect(h.transporte.sendMail).toHaveBeenCalledTimes(0)

    // E os disparos diretos do serviço também são no-op honestos:
    await expect(
      h.emails.enviarConfirmacao({
        nomeContato: "João Silva",
        email: EMAIL,
        planoNome: "Pro",
        ciclo: "mensal",
        precoMensal: 297,
        precoSetup: null,
        token: TOKEN,
        baseWeb: BASE_URL_WEB,
      }),
    ).resolves.toEqual({ enviado: false })
    await expect(
      h.emails.enviarMudancaStatus({
        nomeContato: "João Silva",
        email: EMAIL,
        planoNome: "Pro",
        novoStatus: "entregue",
        token: TOKEN,
        baseWeb: BASE_URL_WEB,
      }),
    ).resolves.toEqual({ enviado: false })
    expect(h.transporte.sendMail).toHaveBeenCalledTimes(0)

    // Fluxo do pedido íntegro apesar do gate fechado (mesmo estado final do
    // ciclo com gate aberto — e-mails são aditivos, nunca estruturais).
    expect(h.db.linha().status).toBe("pago")
    expect(String(h.db.linha().pagamento_id)).toBe("pay-500")
  })
})
