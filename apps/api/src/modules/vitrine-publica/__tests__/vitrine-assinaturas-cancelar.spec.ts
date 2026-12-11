// @vitest-environment node
/**
 * Cancelamento da assinatura (tarefa 1268/S7 — R6): `cancelarAssinaturaPorToken`
 * (cliente, rota pública por token) e `cancelarAssinaturaPorPedidoId` (painel).
 *
 * Aceites provados aqui:
 * - ORDEM PSP → persistência: `gateway.cancelSubscription(assinatura_id)` é
 *   chamado ANTES de qualquer UPDATE; a assinatura cancelada no PSP é a do
 *   pedido (nunca a de outro);
 * - PSP falho/timeout NÃO grava 'cancelada' (400 claro, linha intacta, e o
 *   admin pode relançar — cancelamento subsequente bem-sucedido funciona);
 * - gateway sem suporte a cancelamento → 400 sem efeito;
 * - recusas ANTES do PSP: pedido sem `assinatura_id` → 409 claro; já
 *   'cancelada' → 409 sem re-chamar o gateway (idempotência por recusa);
 *   'expirada' → 409;
 * - token: formato inválido → 404 uniforme SEM tocar no banco; token válido
 *   inexistente → 404 idêntico ao acompanhar; token de outro pedido cancela
 *   SOMENTE o próprio pedido (o outro fica intacto);
 * - webhook de renovação APÓS o cancelamento: lançamento registrado no razão
 *   (`pagamentos_pedido`), `meses_pagos` avança, mas `status_assinatura`
 *   PERMANECE 'cancelada' (jamais reativa) e `pedidos.status` não é tocado
 *   (provisionamento/atendente do pedido cancelado nem suspenso nem excluído;
 *   selo R9: nenhum e-mail/ingest/kick re-disparado);
 * - resposta passa pelo contrato strict shared (statusAssinatura +
 *   assinaturaCanceladaEm + mensagem sobre não-estorno; nada interno vaza);
 * - rota pública: `POST pedidos/:token/assinatura/cancelar` sob @Public()
 *   (token é a credencial; throttler global; sem JWT).
 *
 * Harness próprio: db fake que INTERPRETA as condições drizzle reais
 * (eq/in — padrão `vitrine-pedidos-checkout-webhook.spec.ts`, do qual se
 * replicam também o insert com UNIQUE `payment_id_mp` simulada e o formato
 * mysql2 `[{ affectedRows }]`), com `eventos` compartilhado provando a ordem
 * cronológica gateway↔banco. Zero rede.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  RequestMethod,
} from "@nestjs/common"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import { IS_PUBLIC_KEY } from "../../../common/decorators/public.decorator"
import {
  METHOD_METADATA,
  PATH_METADATA,
} from "@nestjs/common/constants"
import { vitrineAssinaturaCancelarRespostaSchema } from "@biblioteca-global/shared"
import {
  pagamentosPedido,
  pedidos,
  planos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { PspBillingGateway } from "../../billing/psp-billing.gateway"
import type { EnvService } from "../../../config/env.service"
import type { VitrinePublicaService } from "../vitrine-publica.service"
import { VitrinePedidosService } from "../vitrine-pedidos.service"
import { VitrinePublicaController } from "../vitrine-publica.controller"

type Registro = Record<string, unknown>

/** Tokens hex-64 montados por expressão (literais hex longos corrompem no sanitizer). */
const tokenA = "0123456789abcdef".repeat(4)
const tokenB = "fedcba9876543210".repeat(4)

// ============================================================================
// Interpretação de WHERE (eq + in) — padrão do spec de checkout/webhook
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
      conds.push({ kind: "in", coluna: a.nome!, valores })
      i = j - 1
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
// DB Fake — eventos compartilhados provam a ORDEM gateway ↔ banco
// ============================================================================

class DbFake {
  linhasPedidos: Registro[] = []
  linhasPlanos: Registro[] = []
  linhasPagamentos: Registro[] = []
  /** Cronologia global (gateway e db escrevem aqui): ["psp", "update", ...]. */
  eventos: string[] = []
  updates = 0

  seedPlano(id = 10) {
    this.linhasPlanos.push({ id, nome: "Plano Starter", plano_produto_slug: "starter" })
  }

  seedPedido(overrides: Registro = {}) {
    this.linhasPedidos.push({
      id: 100,
      status: "entregue",
      ciclo: "mensal",
      plano_id: 10,
      token_acompanhamento: tokenA,
      assinatura_id: "preappro-1",
      pagamento_id: "pay-first",
      status_assinatura: "ativa",
      assinatura_cancelada_em: null,
      meses_pagos: 1,
      inadimplente_desde: null,
      proxima_cobranca: null,
      ...overrides,
    })
  }

  linhaDe(id: number): Registro | undefined {
    return this.linhasPedidos.find((l) => Number(l.id) === id)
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
                  this.eventos.push("update")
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
        if (getTableName(tabela as never) === getTableName(pagamentosPedido)) {
          // UNIQUE payment_id_mp real (clone da semântica do spec S4): insert
          // novo affectedRows 1; colisão aplica o set (0/2) como o mysql2.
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
              this.eventos.push("insert-pagamento")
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
// Gateway Stub (só as operações tocadas pelos fluxos de cancelamento/webhook)
// ============================================================================

class GatewayStub {
  cancelCalls: string[] = []
  falharCancel = false
  pagamentoStatus = "approved"
  preapprovalRetorno: string | undefined = "preappro-1"
  /** Cronologia compartilhada com o DbFake (injetada em montar()). */
  eventos: string[] | undefined = undefined

  async cancelSubscription(subscriptionId: string) {
    this.cancelCalls.push(subscriptionId)
    this.eventos?.push("psp")
    if (this.falharCancel) throw new Error("timeout de rede com o PSP")
    return { id: subscriptionId, status: "cancelled" }
  }

  async getPayment(paymentId: string) {
    return {
      id: paymentId,
      status: this.pagamentoStatus,
      preapprovalId: this.preapprovalRetorno,
      transactionAmountInCents: 9990,
      dateApproved: "2026-12-11T10:00:00.000Z",
    }
  }

  async getPreapprovalState(preapprovalId: string) {
    return { id: preapprovalId, status: "cancelled" }
  }

  validateWebhookSignature() {
    return true
  }
}

// ============================================================================
// Harness
// ============================================================================

let db: DbFake
let gateway: GatewayStub
let service: VitrinePedidosService
let chamadasDb: number
let inadimplencia: { reativarAposRegularizacao: (id: number) => Promise<unknown> }
let provisionamento: { processarPedido: (id: number) => Promise<unknown> }
let ingest: { processarPedido: (id: number) => Promise<unknown> }
let logsCapturados: string[]
let desarmarLogger: Array<() => void>

function montar(opts: { cancelarAusente?: boolean } = {}) {
  db = new DbFake()
  db.seedPlano()
  gateway = new GatewayStub()
  gateway.eventos = db.eventos
  if (opts.cancelarAusente) {
    // Gateway sem a operação opcional do contrato (implementação legada).
    // Propriedade própria = undefined tem o mesmo efeito de ausente no guard.
    ;(gateway as { cancelSubscription?: unknown }).cancelSubscription = undefined
  }
  chamadasDb = 0
  const vitrine = {
    obterDbProjeto: async () => {
      chamadasDb += 1
      return db.build() as never
    },
  } as unknown as VitrinePublicaService
  const env = {
    vitrineWebBaseUrl: "https://vitrine.example.test",
    pspProvider: "mercadopago",
  } as unknown as EnvService
  provisionamento = { processarPedido: vi.fn(async () => {}) }
  ingest = { processarPedido: vi.fn(async () => {}) }
  inadimplencia = { reativarAposRegularizacao: vi.fn(async () => {}) }
  service = new VitrinePedidosService(
    vitrine,
    env,
    gateway as unknown as PspBillingGateway,
    ingest as never,
    provisionamento as never,
    undefined,
    undefined,
    inadimplencia as never,
  )
}

beforeEach(() => {
  montar()
  logsCapturados = []
  desarmarLogger = (["log", "warn", "error", "debug", "verbose"] as const).map((nivel) => {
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
  for (const off of desarmarLogger) off()
  desarmarLogger = []
})

// ============================================================================
// Cliente pelo token
// ============================================================================

describe("cancelarAssinaturaPorToken (cliente — rota pública por token)", () => {
  it("cancela no PSP ANTES de persistir e grava 'cancelada' + data (ordem provada)", async () => {
    db.seedPedido({ id: 100, status_assinatura: "ativa", assinatura_id: "preappro-1" })
    const resposta = await service.cancelarAssinaturaPorToken(tokenA)
    // Cronologia real: primeiro a chamada ao gateway, depois o UPDATE.
    expect(db.eventos.filter((e) => e === "psp")).toHaveLength(1)
    expect(db.eventos.indexOf("psp")).toBeLessThan(db.eventos.indexOf("update"))
    expect(gateway.cancelCalls).toEqual(["preappro-1"])
    const linha = db.linhaDe(100)!
    expect(linha.status_assinatura).toBe("cancelada")
    expect(linha.assinatura_cancelada_em).toBeInstanceOf(Date)
    // Provisionamento intacto: status do pedido e pagamento_id não são tocados.
    expect(linha.status).toBe("entregue")
    expect(linha.pagamento_id).toBe("pay-first")
    // Resposta no contrato strict, com a mensagem de não-estorno (R6).
    expect(vitrineAssinaturaCancelarRespostaSchema.parse(resposta)).toEqual(resposta)
    expect(resposta.statusAssinatura).toBe("cancelada")
    expect(resposta.mensagem).toContain("não são estornados")
  })

  it("assinatura 'inadimplente' é cancelável sem reativar o atendente", async () => {
    db.seedPedido({ id: 101, status_assinatura: "inadimplente", inadimplente_desde: new Date() })
    await service.cancelarAssinaturaPorToken(tokenA)
    expect(db.linhaDe(101)!.status_assinatura).toBe("cancelada")
    // S7 não mexe na máquina de suspensão/reativação: nenhum efeito de console.
    expect(inadimplencia.reativarAposRegularizacao).not.toHaveBeenCalled()
  })

  it("checkout criado sem ciclo aprovado (status_assinatura NULL) também cancela no PSP", async () => {
    db.seedPedido({ id: 102, status: "aguardando_pagamento", status_assinatura: null })
    await service.cancelarAssinaturaPorToken(tokenA)
    expect(gateway.cancelCalls).toEqual(["preappro-1"])
    expect(db.linhaDe(102)!.status_assinatura).toBe("cancelada")
    expect(db.linhaDe(102)!.status).toBe("aguardando_pagamento")
  })

  it("PSP falho → 400 claro SEM gravar 'cancelada' (linha intacta, sem divergência)", async () => {
    db.seedPedido({ id: 103, status_assinatura: "ativa" })
    gateway.falharCancel = true
    await expect(service.cancelarAssinaturaPorToken(tokenA)).rejects.toThrow(
      BadRequestException,
    )
    await expect(service.cancelarAssinaturaPorToken(tokenA)).rejects.toThrow(
      /Não foi possível cancelar a assinatura/,
    )
    const linha = db.linhaDe(103)!
    expect(linha.status_assinatura).toBe("ativa")
    expect(linha.assinatura_cancelada_em).toBeNull()
    expect(db.updates).toBe(0)
    expect(
      logsCapturados.some((l) => l.includes("cancelamento da assinatura preappro-1 falhou")),
    ).toBe(true)
  })

  it("após falha do PSP, o admin pode relançar: cancelamento bem-sucedido grava 'cancelada'", async () => {
    db.seedPedido({ id: 104, status_assinatura: "ativa" })
    gateway.falharCancel = true
    await expect(service.cancelarAssinaturaPorToken(tokenA)).rejects.toThrow(BadRequestException)
    gateway.falharCancel = false
    await service.cancelarAssinaturaPorPedidoId(104)
    expect(db.linhaDe(104)!.status_assinatura).toBe("cancelada")
    expect(gateway.cancelCalls).toEqual(["preappro-1", "preappro-1"])
  })

  it("gateway sem suporte a cancelamento → 400 sem nenhum efeito no banco", async () => {
    montar({ cancelarAusente: true })
    db.seedPedido({ id: 105, status_assinatura: "ativa" })
    await expect(service.cancelarAssinaturaPorToken(tokenA)).rejects.toThrow(
      /sem suporte a cancelamento/,
    )
    expect(db.linhaDe(105)!.status_assinatura).toBe("ativa")
    expect(db.updates).toBe(0)
  })

  it("pedido sem assinatura_id → 409 claro, sem tocar no gateway", async () => {
    db.seedPedido({ id: 106, assinatura_id: null })
    await expect(service.cancelarAssinaturaPorToken(tokenA)).rejects.toThrow(ConflictException)
    await expect(service.cancelarAssinaturaPorToken(tokenA)).rejects.toThrow(
      /não possui assinatura/,
    )
    expect(gateway.cancelCalls).toHaveLength(0)
    expect(db.updates).toBe(0)
  })

  it("já 'cancelada' → 409 sem re-chamar o PSP (idempotência por recusa)", async () => {
    db.seedPedido({
      id: 107,
      status_assinatura: "cancelada",
      assinatura_cancelada_em: new Date(),
    })
    await expect(service.cancelarAssinaturaPorToken(tokenA)).rejects.toThrow(/já está cancelada/)
    expect(gateway.cancelCalls).toHaveLength(0)
    expect(db.updates).toBe(0)
  })

  it("'expirada' → 409 (ciclo já encerrado) sem chamada ao PSP", async () => {
    db.seedPedido({ id: 108, status_assinatura: "expirada" })
    await expect(service.cancelarAssinaturaPorToken(tokenA)).rejects.toThrow(/já está encerrada/)
    expect(gateway.cancelCalls).toHaveLength(0)
  })

  it("token fora do formato → 404 uniforme SEM tocar no banco", async () => {
    db.seedPedido()
    await expect(service.cancelarAssinaturaPorToken("lixo")).rejects.toThrow(NotFoundException)
    expect(chamadasDb).toBe(0)
    expect(gateway.cancelCalls).toHaveLength(0)
  })

  it("token válido inexistente → 404 com a MESMA mensagem do acompanhar (não enumera)", async () => {
    db.seedPedido()
    const orfao = "abcdef0123456789".repeat(4)
    let mensagemAcompanhar = ""
    await service.acompanhar(orfao).catch((e: unknown) => {
      mensagemAcompanhar = (e as Error).message
    })
    let mensagemCancelar = ""
    await service.cancelarAssinaturaPorToken(orfao).catch((e: unknown) => {
      mensagemCancelar = (e as Error).message
    })
    expect(mensagemCancelar).toBe("Pedido não encontrado.")
    expect(mensagemCancelar).toBe(mensagemAcompanhar)
    expect(gateway.cancelCalls).toHaveLength(0)
  })

  it("token de outro pedido cancela SOMENTE o próprio (token não é intercambiável)", async () => {
    db.seedPedido({ id: 200, token_acompanhamento: tokenA, assinatura_id: "sig-A" })
    db.seedPedido({ id: 201, token_acompanhamento: tokenB, assinatura_id: "sig-B" })
    await service.cancelarAssinaturaPorToken(tokenA)
    expect(gateway.cancelCalls).toEqual(["sig-A"])
    expect(db.linhaDe(200)!.status_assinatura).toBe("cancelada")
    // O outro pedido do MESMO banco não é tocado.
    expect(db.linhaDe(201)!.status_assinatura).toBe("ativa")
    expect(db.linhaDe(201)!.assinatura_cancelada_em).toBeNull()
  })
})

// ============================================================================
// Webhook pós-cancelamento (R6: última renovação entra, sem reativar)
// ============================================================================

describe("webhook de renovação após cancelamento", () => {
  function payloadWebhook(acao = "payment.updated", id = "pay-900") {
    const payload = { type: "payment", action: acao, data: { id } }
    return { payload, rawBody: JSON.stringify(payload) }
  }

  it("renovação aprovada pós-cancela registra o lançamento mas mantém 'cancelada' e não toca pedidos.status", async () => {
    db.seedPedido({
      id: 300,
      status: "entregue",
      status_assinatura: "cancelada",
      assinatura_cancelada_em: new Date("2026-12-10T12:00:00Z"),
      assinatura_id: "preappro-1",
      meses_pagos: 2,
    })
    // O MP pode emitir a última cobrança antes de propagar o cancelamento.
    gateway.preapprovalRetorno = "preappro-1"
    const { payload, rawBody } = payloadWebhook()
    const resultado = await service.receberWebhook(payload, rawBody, "x", "y")
    expect(resultado.received).toBe(true)
    // Linha no razão registrada com o payment_id do MP (idempotente por UNIQUE).
    expect(db.linhasPagamentos).toHaveLength(1)
    expect(db.linhasPagamentos[0]).toMatchObject({
      payment_id_mp: "pay-900",
      status: "aprovado",
      origem: "webhook",
      valor_centavos: 9990,
    })
    const linha = db.linhaDe(300)!
    // Jamais reativa: 'cancelada' permanece; cancelada_em intocado; status do
    // negócio (provisionamento) permanece 'entregue' (selo R9).
    expect(linha.status_assinatura).toBe("cancelada")
    expect(linha.assinatura_cancelada_em).toEqual(new Date("2026-12-10T12:00:00Z"))
    expect(linha.status).toBe("entregue")
    expect(linha.meses_pagos).toBe(3)
    // Nenhum re-disparo de e-mail/ingest/kick de provisionamento em renovação.
    expect(ingest.processarPedido).not.toHaveBeenCalled()
    expect(provisionamento.processarPedido).not.toHaveBeenCalled()
  })

  it("payment.created também é aceito pós-cancelamento e redelivery não duplica lançamento", async () => {
    db.seedPedido({
      id: 301,
      status: "pago",
      assinatura_id: "preappro-1",
      status_assinatura: "cancelada",
    })
    const primeiro = payloadWebhook("payment.created", "pay-901")
    await service.receberWebhook(primeiro.payload, primeiro.rawBody, "x", "y")
    const segundo = payloadWebhook("payment.created", "pay-901")
    const res = await service.receberWebhook(segundo.payload, segundo.rawBody, "x", "y")
    expect(res).toEqual({ received: true, duplicate: true })
    expect(db.linhasPagamentos).toHaveLength(1)
    expect(db.linhaDe(301)!.status_assinatura).toBe("cancelada")
  })
})

// ============================================================================
// Admin por pedidoId
// ============================================================================

describe("cancelarAssinaturaPorPedidoId (painel admin)", () => {
  it("cancela o pedido do id (mesma máquina do token) e responde no contrato", async () => {
    db.seedPedido({ id: 400, token_acompanhamento: tokenA, assinatura_id: "sig-400" })
    db.seedPedido({ id: 401, token_acompanhamento: tokenB, assinatura_id: "sig-401" })
    const resposta = await service.cancelarAssinaturaPorPedidoId("400")
    expect(gateway.cancelCalls).toEqual(["sig-400"])
    expect(db.linhaDe(400)!.status_assinatura).toBe("cancelada")
    expect(db.linhaDe(401)!.status_assinatura).toBe("ativa")
    expect(vitrineAssinaturaCancelarRespostaSchema.safeParse(resposta).success).toBe(true)
  })

  it("id não numérico/≤0 → 400 claro ANTES de qualquer consulta", async () => {
    for (const id of ["abc", "0", "-2", "1.5", ""]) {
      await expect(service.cancelarAssinaturaPorPedidoId(id)).rejects.toThrow(BadRequestException)
    }
    expect(gateway.cancelCalls).toHaveLength(0)
    expect(db.updates).toBe(0)
  })

  it("pedido inexistente → 404 'Pedido não encontrado.' sem tocar no PSP", async () => {
    db.seedPedido({ id: 100 })
    await expect(service.cancelarAssinaturaPorPedidoId(9999)).rejects.toThrow(
      "Pedido não encontrado.",
    )
    expect(gateway.cancelCalls).toHaveLength(0)
  })
})

// ============================================================================
// Rota pública no controller (token é a credencial — sem JWT)
// ============================================================================

describe("VitrinePublicaController — rota de cancelamento por token", () => {
  const proto = VitrinePublicaController.prototype as unknown as Record<string, () => void>
  const handler = proto.cancelarAssinatura!

  it("POST pedidos/:token/assinatura/cancelar registrado e @Public() (padrão das rotas de token)", () => {
    expect(Reflect.getMetadata(PATH_METADATA, VitrinePublicaController)).toBe("vitrine")
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST)
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe("pedidos/:token/assinatura/cancelar")
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true)
  })

  it("handler delega ao service com o token da rota", async () => {
    const chamado = vi.fn(async () => ({
      statusAssinatura: "cancelada" as const,
      assinaturaCanceladaEm: "2026-12-11T12:00:00.000Z",
      mensagem: "ok",
    }))
    const pedidosService = { cancelarAssinaturaPorToken: chamado } as never
    const controller = new VitrinePublicaController(
      {} as VitrinePublicaService,
      pedidosService,
    )
    await controller.cancelarAssinatura(tokenA)
    expect(chamado).toHaveBeenCalledWith(tokenA)
  })
})
