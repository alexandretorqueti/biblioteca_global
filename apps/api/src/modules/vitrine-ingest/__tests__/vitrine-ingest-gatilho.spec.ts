// @vitest-environment node
/**
 * Gatilho pós-pagamento do ingest e barreiras de exposição
 * (vitrine-ia — macro #10, posição 6/11 — subtarefa 1; REQ-F-021).
 *
 * Cobre:
 * - primeira transição 'criado'|'aguardando_pagamento' → 'pago' via webhook
 *   dispara `processarPedido(pedidoId)` EXATAMENTE UMA vez, em
 *   fire-and-forget (o webhook responde antes do ingest terminar);
 * - redelivery (affectedRows=0 → duplicate=true) NÃO re-dispara;
 * - rejeição do ingest NÃO vira 500 no webhook (log contextual);
 * - construtor antigo em 3 args (specs das subtarefas 3/11 e 4/11) continua
 *   valendo — `ingest` é @Optional;
 * - direção do grafo de módulos: VitrinePublicaModule → VitrineIngestModule,
 *   nunca o contrário (sem ciclo);
 * - não exposição de `textoExtraido`: o contrato strict do acompanhamento
 *   público recusa o campo (allow-list do GET por token) e o escopo CRUD da
 *   vitrine mantém `texto_extraido`/`caminho_armazenamento` como campos de
 *   fluxo do backend (painel não escreve; ingest escreve direto no banco).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Logger } from "@nestjs/common"
import { getTableName } from "drizzle-orm"
import {
  vitrinePedidoAcompanhamentoSchema,
  vitrinePedidoDocumentoSchema,
} from "@biblioteca-global/shared"
import {
  documentos,
  pedidos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { EnvService } from "../../../config/env.service"
import type { PspBillingGateway } from "../../billing/psp-billing.gateway"
import type { VitrinePublicaService } from "../../vitrine-publica/vitrine-publica.service"
import { VitrinePublicaModule } from "../../vitrine-publica/vitrine-publica.module"
import { VitrinePedidosService } from "../../vitrine-publica/vitrine-pedidos.service"
import { VitrineIngestModule } from "../vitrine-ingest.module"
import { VitrineIngestService } from "../vitrine-ingest.service"
import {
  CAMPOS_DE_FLUXO_POR_TABELA,
  SLUG_VITRINE_IA,
  VitrineIaEscopo,
} from "../../crud/escopo/vitrine-ia.escopo"

const PEDIDO_ID = 77
const EXTERNAL_REFERENCE = `vitrine-pedido:${PEDIDO_ID}`
const PAGAMENTO_ID = "pay-999"
/** Montado por expressão — literais hex-64 corrompem no sanitizer do ambiente. */
const TOKEN = "0123456789abcdef".repeat(4)

// ============================================================================
// Fakes mínimos do webhook (mesma família do spec checkout-webhook)
// ============================================================================

/** UPDATE do marcarPedidoPago com affectedRows configurável por chamada. */
class PedidosDbFake {
  affectedSeq: number[] = [1]
  updates = 0

  build(): unknown {
    const affected = this.affectedSeq[Math.min(this.updates, this.affectedSeq.length - 1)]
    this.updates += 1
    return {
      // Leitura da renovação (1268/S4): o caminho duplicate consulta o pedido;
      // sem assinatura no fake, nenhuma linha → comportamento duplicate intacto.
      select: () => ({
        from: () => ({
          innerJoin: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }),
          where: () => ({ limit: () => Promise.resolve([]) }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => Promise.resolve([{ affectedRows: affected }]),
        }),
      }),
    }
  }
}

class GatewayStub {
  validateWebhookSignature = vi.fn(() => true)
  getPayment = vi.fn(async () => ({
    id: PAGAMENTO_ID,
    status: "approved" as const,
    externalReference: EXTERNAL_REFERENCE,
  }))
}

function eventoAprovado(): { payload: Record<string, unknown>; rawBody: string } {
  const payload = { type: "payment", action: "payment.approved", data: { id: PAGAMENTO_ID } }
  return { payload, rawBody: JSON.stringify(payload) }
}

let logsCapturados: string[] = []
let restoreLogger: () => void = () => undefined

beforeEach(() => {
  logsCapturados = []
  const originais = (["log", "warn", "error", "debug"] as const).map((nivel) => {
    const original = Logger.prototype[nivel]
    Logger.prototype[nivel] = ((...args: unknown[]) => {
      logsCapturados.push(`${nivel.toUpperCase()} ${args.map(String).join(" ")}`)
    }) as never
    return () => {
      Logger.prototype[nivel] = original
    }
  })
  restoreLogger = () => originais.forEach((f) => f())
})

afterEach(() => {
  restoreLogger()
})

// ============================================================================
// 1) Gatilho pós-pagamento
// ============================================================================

describe("Webhook → VitrineIngestService (gatilho pós-pagamento)", () => {
  it("primeira transição dispara o ingest exatamente uma vez com o pedidoId", async () => {
    const db = new PedidosDbFake()
    const ingest = { processarPedido: vi.fn(async () => undefined) }
    const service = montar(db, ingest)
    const { payload, rawBody } = eventoAprovado()

    const resposta = await service.receberWebhook(payload, rawBody, "sig", "req-1")

    expect(resposta).toEqual({ received: true })
    expect(ingest.processarPedido).toHaveBeenCalledTimes(1)
    expect(ingest.processarPedido).toHaveBeenCalledWith(PEDIDO_ID)
  })

  it("webhook responde 200 imediato: ingest pendente não segura a resposta", async () => {
    const db = new PedidosDbFake()
    let concluido = false
    let liberarIngest: () => void = () => undefined
    const ingest = {
      processarPedido: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            liberarIngest = () => {
              concluido = true
              resolve()
            }
          }),
      ),
    }
    const service = montar(db, ingest)
    const { payload, rawBody } = eventoAprovado()

    const resposta = await service.receberWebhook(payload, rawBody, "sig", "req-1")

    // Resposta saiu com o ingest AINDA pendente (fire-and-forget real).
    expect(resposta).toEqual({ received: true })
    expect(ingest.processarPedido).toHaveBeenCalledTimes(1)
    expect(concluido).toBe(false)
    liberarIngest()
    await new Promise((r) => setTimeout(r, 0))
    expect(concluido).toBe(true)
  })

  it("redelivery (duplicate) não re-dispara o ingest", async () => {
    const db = new PedidosDbFake()
    db.affectedSeq = [1, 0]
    const ingest = { processarPedido: vi.fn(async () => undefined) }
    const service = montar(db, ingest)
    const { payload, rawBody } = eventoAprovado()

    const primeira = await service.receberWebhook(payload, rawBody, "sig", "req-1")
    const segunda = await service.receberWebhook(payload, rawBody, "sig", "req-2")

    expect(primeira).toEqual({ received: true })
    expect(segunda).toEqual({ received: true, duplicate: true })
    expect(ingest.processarPedido).toHaveBeenCalledTimes(1)
  })

  it("rejeição do ingest não vira 500: webhook resolve e loga", async () => {
    const db = new PedidosDbFake()
    const ingest = {
      processarPedido: vi.fn(async () => {
        throw new Error("incêndio no pipeline")
      }),
    }
    const service = montar(db, ingest)
    const { payload, rawBody } = eventoAprovado()

    await expect(
      service.receberWebhook(payload, rawBody, "sig", "req-1"),
    ).resolves.toEqual({ received: true })
    // microtasks do .catch
    await new Promise((r) => setTimeout(r, 0))
    expect(
      logsCapturados.some(
        (m) => m.startsWith("ERROR") && m.includes(`pedido ${PEDIDO_ID}`) && m.includes("Ingest"),
      ),
    ).toBe(true)
  })

  it("sem ingest injetado (construção legada em 3 args) webhook segue normal", async () => {
    const db = new PedidosDbFake()
    const vitrine = { obterDbProjeto: async () => db.build() } as unknown as VitrinePublicaService
    const env = { vitrineWebBaseUrl: "http://localhost:5174" } as unknown as EnvService
    const service = new VitrinePedidosService(
      vitrine,
      env,
      new GatewayStub() as unknown as PspBillingGateway,
    )
    const { payload, rawBody } = eventoAprovado()
    await expect(
      service.receberWebhook(payload, rawBody, "sig", "req-1"),
    ).resolves.toEqual({ received: true })
  })

  it("direção do grafo: vitrine-publica → vitrine-ingest, sem ciclo", () => {
    const importsPublica = Reflect.getMetadata("imports", VitrinePublicaModule) as unknown[]
    const importsIngest = Reflect.getMetadata("imports", VitrineIngestModule) as unknown[]
    expect(importsPublica).toContain(VitrineIngestModule)
    expect(importsIngest).not.toContain(VitrinePublicaModule)
  })
})

// ============================================================================
// 2) Não exposição de textoExtraido
// ============================================================================

describe("textoExtraido não é exposto publicamente", () => {
  it("contrato strict do acompanhamento público recusa textoExtraido (allow-list)", () => {
    const documentoBase = {
      nomeOriginal: "manual.pdf",
      tipoConteudo: "pdf" as const,
      tamanhoBytes: 1024,
    }
    expect(vitrinePedidoDocumentoSchema.safeParse(documentoBase).success).toBe(true)
    expect(
      vitrinePedidoDocumentoSchema.safeParse({
        ...documentoBase,
        textoExtraido: "segredo do cliente",
      }).success,
    ).toBe(false)

    const acompanhamentoBase = {
      nomeNegocio: "Barbearia",
      nomeContato: "João",
      email: "joao@exemplo.com.br",
      telefone: "(21) 98816-1553",
      informacoesNegocio: null,
      planoNome: "Essencial",
      ciclo: "mensal" as const,
      status: "pago" as const,
      criadoEm: "2026-11-28T12:00:00Z",
      documentos: [documentoBase],
    }
    expect(vitrinePedidoAcompanhamentoSchema.safeParse(acompanhamentoBase).success).toBe(true)
    expect(
      vitrinePedidoAcompanhamentoSchema.safeParse({
        ...acompanhamentoBase,
        textoExtraido: "segredo",
      }).success,
    ).toBe(false)
    expect(TOKEN).toHaveLength(64)
  })

  it("escopo CRUD vitrine-ia mantém texto_extraido e caminho_armazenamento como fluxo do backend", () => {
    const fluxo = CAMPOS_DE_FLUXO_POR_TABELA[getTableName(documentos)]
    expect(fluxo).toContain("texto_extraido")
    expect(fluxo).toContain("caminho_armazenamento")
    // O painel também nunca escreve status/pagamento do pedido
    expect(CAMPOS_DE_FLUXO_POR_TABELA[getTableName(pedidos)]).toContain("status")
    // e o escopo continua registrado pela extensão do slug canônico
    expect(new VitrineIaEscopo().slug).toBe(SLUG_VITRINE_IA)
  })
})

// ============================================================================
// Montagem
// ============================================================================

function montar(
  db: PedidosDbFake,
  ingest: Pick<VitrineIngestService, "processarPedido">,
): VitrinePedidosService {
  const vitrine = {
    obterDbProjeto: async () => db.build() as never,
  } as unknown as VitrinePublicaService
  const env = { vitrineWebBaseUrl: "http://localhost:5174" } as unknown as EnvService
  return new VitrinePedidosService(
    vitrine,
    env,
    new GatewayStub() as unknown as PspBillingGateway,
    ingest as VitrineIngestService,
  )
}
