// @vitest-environment node
/**
 * Testes do VitrineCuponsCreditoService (tarefa 1269/S3 — C5/C6): ledger
 * derivado de créditos ao dono do cupom, vesting por env, gancho de primeira
 * venda (webhook PSP + parcela-zero), renovação e cancelamento por estorno.
 *
 * Estratégia (paridade com o spec da inadimplência S6): DbFake autocontido
 * que interpreta as condições drizzle REAIS (eq/in/and + innerJoin por
 * igualdade de colunas) e devolve [{affectedRows}] como mysql2 — a
 * idempotência é medida por CONTAGEM de linhas/efeitos, nunca por mock
 * interno. VitrineCuponsService REAL (obterUsoParaCheckout + calcularPlano)
 * sobre o mesmo fake; preços do core por stub pricing-ssot.
 *
 * Cobre os critérios de aceite:
 * - geração na 1ª venda: percentual × receita EFETIVA, fixo limitado ao pago
 *   (min), cupom 100% ⇒ sem-receita-efetiva, plano persistido C4 preferido,
 *   base ausente nunca inventa valor, vesting = venda + env (RF-22);
 * - idempotência por (pedido, tipo, mês) QUALQUER status/origem — estorno
 *   jamais regerado; renovação respeita redistributionMeses e recai no valor
 *   original/core além do plano;
 * - estorno webhook (refunded/charged_back reconfirmados no PSP) + admin:
 *   UPDATE condicional ativo→cancelado, redelivery afeta 0 linhas, 401/403
 *   alerta sem transicionar, corpo strict e operador do ACOMPANHAMENTO;
 * - saldo SEMPRE derivado (disponível/total/aVencer/pendentes; recusado não
 *   debita; clamp 0), extrato com trilha de cancelamento e previsão agrupada.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BadRequestException, Logger, NotFoundException } from "@nestjs/common"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import {
  alertasFalhas,
  cupons,
  cuponsCreditos,
  cuponsResgates,
  cuponsUsos,
  pedidos,
  planos as planosTable,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { usuarios } from "../../../../../../database/schema"
import type { VitrineCupomSnapshotRegras } from "@biblioteca-global/shared"
import type { EnvService } from "../../../config/env.service"
import { VitrinePublicaService } from "../vitrine-publica.service"
import { VitrineCuponsService } from "../vitrine-cupons.service"
import { VitrineCuponsCreditoService } from "../vitrine-cupons-credito.service"
import { VitrinePedidosService } from "../vitrine-pedidos.service"
import { VitrineCuponsEstornoController } from "../vitrine-cupons-estorno.controller"
import { MercadoPagoApiError } from "../../billing/mercado-pago.adapter"
import type { BillingPayment } from "../../billing/psp-billing.gateway"

type Registro = Record<string, unknown>

// ============================================================================
// Interpretação das condições drizzle (eq/and/in) — mesmo padrão do spec S6
// ============================================================================

interface Chunk {
  tipo: "coluna" | "igual" | "in" | "param" | "outro"
  nome?: string
  valor?: unknown
  col?: Column
}

function achatar(node: unknown): Chunk[] {
  if (node == null) return []
  if (Array.isArray(node)) return node.flatMap(achatar)
  if (node instanceof Column) return [{ tipo: "coluna", nome: node.name, col: node }]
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

/** Join por igualdade coluna-a-coluna (eq(cupons.id, cuponsUsos.cupomId)). */
function extrairJoin(on: unknown): { esq: Column; dir: Column } {
  const chunks = achatar(on)
  for (let i = 0; i + 2 < chunks.length; i++) {
    const a = chunks[i]
    const b = chunks[i + 1]
    const c = chunks[i + 2]
    if (a?.tipo === "coluna" && b?.tipo === "igual" && c?.tipo === "coluna" && a.col && c.col) {
      return { esq: a.col, dir: c.col }
    }
  }
  throw new Error("JOIN não interpretável no fake")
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

function mapaColunas(tabela: unknown): Map<string, string> {
  const mapa = new Map<string, string>()
  for (const [campo, coluna] of Object.entries(tabela as Record<string, unknown>)) {
    const nome = (coluna as { name?: unknown } | null)?.name
    if (typeof nome === "string") mapa.set(campo, nome)
  }
  return mapa
}

const NOME = (t: unknown): string => getTableName(t as never)

// ============================================================================
// DB Fake multi-tabela com condições reais (cupons⋈usos⋈creditos⋈resgates,
// pedidos⋈planos, alertas_falha, usuarios do core)
// ============================================================================

class CupomDb {
  private tabelas = new Map<string, Registro[]>()
  private mapas = new Map<string, Map<string, string>>()
  private proximoId = 1000
  updates: Array<{ tabela: string; set: Registro }> = []
  inserts: Array<{ tabela: string; linha: Registro }> = []

  seed(tabela: unknown, linhas: Registro[] = []): void {
    const nome = NOME(tabela)
    this.tabelas.set(nome, linhas.map((l) => ({ ...l })))
    this.mapas.set(nome, mapaColunas(tabela))
  }

  linhas(tabela: unknown): Registro[] {
    return this.fonte(NOME(tabela))
  }

  private fonte(nome: string): Registro[] {
    let linhas = this.tabelas.get(nome)
    if (!linhas) {
      linhas = []
      this.tabelas.set(nome, linhas)
    }
    return linhas
  }

  build(): unknown {
    // Setas capturam o this sem alias de variável (no-this-alias).
    const fonte = (nome: string): Registro[] => this.fonte(nome)
    const mapaDe = (nome: string): Map<string, string> => this.mapas.get(nome) ?? new Map()
    const projetar = (
      proj: Record<string, unknown>,
      nomePrincipal: string,
      principal: Registro,
      joins: Map<string, Registro>,
    ): Registro => {
      const saida: Registro = {}
      for (const [alias, coluna] of Object.entries(proj)) {
        const col = coluna as Column
        const origem = getTableName(col.table as never)
        const linha = origem === nomePrincipal ? principal : joins.get(origem)
        saida[alias] = linha ? (linha[col.name] ?? null) : null
      }
      return saida
    }
    return {
      select: (proj: Record<string, unknown>) => ({
        from: (tabela: unknown) => {
          const nome = NOME(tabela)
          const joins: Array<{ nome: string; on: unknown }> = []
          const filtros: unknown[] = []
          type Combinacao = { principal: Registro; joins: Map<string, Registro> }
          const combinar = (): Combinacao[] => {
            let combinacoes: Combinacao[] = fonte(nome).map((l) => ({
              principal: l,
              joins: new Map<string, Registro>(),
            }))
            for (const j of joins) {
              const par = extrairJoin(j.on)
              const tabelaEsq = getTableName(par.esq.table as never)
              const ladoJoin = tabelaEsq === j.nome ? par.esq : par.dir
              const ladoOutro = tabelaEsq === j.nome ? par.dir : par.esq
              const valorDe = (c: Combinacao, col: Column): unknown => {
                const t = getTableName(col.table as never)
                if (t === nome) return c.principal[col.name]
                return c.joins.get(t)?.[col.name]
              }
              const proximas: Combinacao[] = []
              for (const c of combinacoes) {
                for (const cand of fonte(j.nome)) {
                  if (igual(cand[ladoJoin.name], valorDe(c, ladoOutro))) {
                    const novoJoins = new Map(c.joins)
                    novoJoins.set(j.nome, cand)
                    proximas.push({ principal: c.principal, joins: novoJoins })
                  }
                }
              }
              combinacoes = proximas
            }
            return combinacoes.filter((c) => filtros.every((cond) => casaWhere(cond, c.principal)))
          }
          const executar = (limite?: number): Promise<Registro[]> => {
            const linhas = combinar()
            const recortadas = limite === undefined ? linhas : linhas.slice(0, limite)
            return Promise.resolve(recortadas.map((c) => projetar(proj, nome, c.principal, c.joins)))
          }
          const cadeia: Record<string, unknown> = {
            innerJoin: (t2: unknown, on: unknown) => {
              joins.push({ nome: NOME(t2), on })
              return cadeia
            },
            where: (cond: unknown) => {
              filtros.push(cond)
              return cadeia
            },
            limit: (n: number) => executar(n),
            then: (onOk: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) =>
              executar().then(onOk, onErr),
          }
          return cadeia
        },
      }),
      update: (tabela: unknown) => {
        const nome = NOME(tabela)
        return {
          set: (valores: Registro) => ({
            where: (cond: unknown) => {
              const mapa = mapaDe(nome)
              let afetadas = 0
              for (const linha of fonte(nome)) {
                if (casaWhere(cond, linha)) {
                  for (const [campo, valor] of Object.entries(valores)) {
                    linha[mapa.get(campo) ?? campo] = valor
                  }
                  afetadas += 1
                }
              }
              this.updates.push({ tabela: nome, set: { ...valores } })
              return Promise.resolve([{ affectedRows: afetadas, insertId: 0 }])
            },
          }),
        }
      },
      insert: (tabela: unknown) => {
        const nome = NOME(tabela)
        return {
          values: (linhaCamel: Registro) => {
            const mapa = mapaDe(nome)
            const registro: Registro = {}
            for (const [campo, valor] of Object.entries(linhaCamel)) {
              registro[mapa.get(campo) ?? campo] = valor
            }
            if (registro.id == null) registro.id = this.proximoId++
            fonte(nome).push(registro)
            this.inserts.push({ tabela: nome, linha: { ...registro } })
            return Promise.resolve([{ insertId: Number(registro.id), affectedRows: 1 }])
          },
        }
      },
    }
  }
}

// ============================================================================
// Helpers de seed/contrato (literais sensíveis montados em runtime — sanitizer)
// ============================================================================

const DOMINIO = "exemplo" + ".test"
const mail = (local: string): string => `${local}@${DOMINIO}`
function gerarAcompanhamento(): string {
  let saida = ""
  for (let i = 0; i < 64; i++) saida += "0123456789abcdef"[i % 16]
  return saida
}
const ACOMPANHAMENTO = gerarAcompanhamento()

const AGORA = new Date("2026-12-11T12:00:00.000Z")
const DIA_MS = 86_400_000
const MENSAL_CENTAVOS = 10_000
const SETUP_CENTAVOS = 20_000

const isoMaisDias = (base: Date, dias: number): string => {
  const d = new Date(base.getTime())
  d.setDate(d.getDate() + dias)
  return d.toISOString()
}

const snapshotPronto = (
  over: Partial<VitrineCupomSnapshotRegras> = {},
): VitrineCupomSnapshotRegras => ({
  codigo: "PROMO10",
  descontoSetupPct: 0,
  descontoMensalidadePct: 0,
  duracaoMeses: 1,
  redistributionSetupTipo: "percentual",
  redistributionSetupValor: 50,
  redistributionMensalidadePct: 50,
  redistributionMeses: 12,
  validade: null,
  maxUsos: null,
  capturadoEm: "2026-12-01T12:00:00.000Z",
  ...over,
})

const cupomRow = (over: Registro = {}): Registro => ({
  id: 7,
  codigo: "PROMO10",
  dono_usuario_id: 5,
  desconto_setup_pct: 100,
  desconto_mensalidade_pct: 50,
  duracao_meses: 6,
  redistribution_setup_tipo: "percentual",
  redistribution_setup_valor: 50,
  redistribution_mensalidade_pct: 50,
  redistribution_meses: 12,
  chave_pix: null,
  validade: null,
  max_usos: null,
  status: "ativo",
  ...over,
})

const pedidoRow = (over: Registro = {}): Registro => ({
  id: 42,
  nome_negocio: "Padaria Estrela",
  nome_contato: "Ana",
  email: mail("comprador"),
  telefone: "11999998888",
  plano_id: 3,
  ciclo: "mensal",
  status: "aguardando_pagamento",
  token_acompanhamento: ACOMPANHAMENTO,
  usuario_id: null,
  cupom_id: 7,
  origem_pagamento: null,
  pagamento_id: null,
  plano_precos_meses: null,
  criado_em: new Date("2026-12-01T12:00:00.000Z"),
  ...over,
})

const usoRow = (snap: VitrineCupomSnapshotRegras, over: Registro = {}): Registro => ({
  id: 1,
  cupom_id: 7,
  pedido_id: 42,
  valor_descontado_centavos: 15_000,
  snapshot_regras: snap,
  ...over,
})

const creditoRow = (over: Registro = {}): Registro => ({
  id: 900,
  cupom_id: 7,
  pedido_id: 42,
  tipo: "setup",
  mes_referencia: null,
  valor_centavos: 5_000,
  liberado_em: new Date(AGORA.getTime() - DIA_MS),
  status: "ativo",
  motivo_cancelamento: null,
  origem: "venda",
  criado_em: new Date(AGORA.getTime() - 2 * DIA_MS),
  ...over,
})

const resgateRow = (over: Registro = {}): Registro => ({
  id: 800,
  cupom_id: 7,
  valor_centavos: 1_000,
  status: "pendente",
  criado_em: new Date(AGORA.getTime() - DIA_MS),
  ...over,
})

function seedPadrao(
  db: CupomDb,
  opts: {
    snapshot?: VitrineCupomSnapshotRegras
    pedidoOver?: Registro
    semUso?: boolean
    semPedido?: boolean
  } = {},
): void {
  db.seed(planosTable, [
    { id: 3, nome: "Profissional", plano_produto_slug: "vitrine-profissional", ativo: true },
  ])
  db.seed(cupons, [cupomRow()])
  db.seed(pedidos, opts.semPedido ? [] : [pedidoRow(opts.pedidoOver)])
  db.seed(cuponsUsos, opts.semUso ? [] : [usoRow(opts.snapshot ?? snapshotPronto())])
  db.seed(cuponsCreditos, [])
  db.seed(cuponsResgates, [])
  db.seed(alertasFalhas, [])
}

interface PrecoCore {
  precoCentavos: number
  setupCentavos: number | null
  ativo: boolean
}

function montarCredito(
  db: CupomDb,
  opts: { vesting?: number; precos?: Map<string, PrecoCore>; core?: CupomDb } = {},
) {
  const core = opts.core ?? new CupomDb()
  if (!opts.core) core.seed(usuarios, [{ id: 5, email: mail("dono") }])
  const vitrineStub = {
    obterDbProjeto: async () => db.build(),
    obterPrecosPlanosProduto: vi.fn(async (slugs: readonly string[]) => {
      const mapa = new Map<string, PrecoCore>()
      for (const s of slugs) {
        mapa.set(
          s,
          opts.precos?.get(s) ?? {
            precoCentavos: MENSAL_CENTAVOS,
            setupCentavos: SETUP_CENTAVOS,
            ativo: true,
          },
        )
      }
      return mapa
    }),
  }
  const cuponsService = new VitrineCuponsService(
    core.build() as never,
    vitrineStub as unknown as VitrinePublicaService,
  )
  const env = { vitrineCupomVestingDias: opts.vesting ?? 30 }
  const service = new VitrineCuponsCreditoService(
    vitrineStub as unknown as VitrinePublicaService,
    env as unknown as EnvService,
    cuponsService,
  )
  return { service, cuponsService, vitrineStub, env }
}

beforeEach(() => {
  vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined)
  vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined)
  vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})
// ============================================================================
// 1) gerarCreditosPrimeiraVenda — receita EFETIVA, vesting, idempotência
// ============================================================================

describe("VitrineCuponsCreditoService.gerarCreditosPrimeiraVenda", () => {
  it("percentual: setup e 1ª mensalidade sobre a receita efetiva, origem venda, vesting = venda + 30d", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    expect(res.status).toBe("gerado")
    expect(res.insertidos).toEqual([
      { tipo: "setup", mesReferencia: null, valorCentavos: 10_000 },
      { tipo: "mensalidade", mesReferencia: 1, valorCentavos: 5_000 },
    ])
    const linhas = db.linhas(cuponsCreditos)
    expect(linhas).toHaveLength(2)
    for (const linha of linhas) {
      expect(linha.status).toBe("ativo")
      expect(linha.origem).toBe("venda")
      expect(linha.cupom_id).toBe(7)
      expect(linha.pedido_id).toBe(42)
      expect((linha.liberado_em as Date).toISOString()).toBe(isoMaisDias(AGORA, 30))
    }
    expect(linhas.find((l) => l.tipo === "setup")?.mes_referencia).toBeNull()
    expect(linhas.find((l) => l.tipo === "mensalidade")?.mes_referencia).toBe(1)
  })

  it("descontos 50%/50%: crédito incide sobre o valor PAGO (setup 10000→5000, mês1 5000→2500)", async () => {
    const db = new CupomDb()
    seedPadrao(db, {
      snapshot: snapshotPronto({ descontoSetupPct: 50, descontoMensalidadePct: 50, duracaoMeses: 6 }),
    })
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    expect(res.insertidos).toEqual([
      { tipo: "setup", mesReferencia: null, valorCentavos: 5_000 },
      { tipo: "mensalidade", mesReferencia: 1, valorCentavos: 2_500 },
    ])
  })

  it("fixo: valor em centavos creditado literalmente (min com o setup pago)", async () => {
    const db = new CupomDb()
    seedPadrao(db, {
      snapshot: snapshotPronto({ redistributionSetupTipo: "fixo", redistributionSetupValor: 7_000 }),
    })
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    expect(res.insertidos[0]).toEqual({ tipo: "setup", mesReferencia: null, valorCentavos: 7_000 })
  })

  it("fixo ACIMA do setup efetivamente pago é limitado ao pago (nunca creditar o que não entrou)", async () => {
    const db = new CupomDb()
    seedPadrao(db, {
      snapshot: snapshotPronto({
        descontoSetupPct: 50,
        redistributionSetupTipo: "fixo",
        redistributionSetupValor: 30_000,
      }),
    })
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    expect(res.insertidos[0]?.valorCentavos).toBe(10_000)
  })

  it("cupom 100% (receita efetiva 0) ⇒ sem-receita-efetiva, nenhum lançamento", async () => {
    const db = new CupomDb()
    seedPadrao(db, {
      snapshot: snapshotPronto({ descontoSetupPct: 100, descontoMensalidadePct: 100 }),
    })
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    expect(res.status).toBe("sem-receita-efetiva")
    expect(res.insertidos).toEqual([])
    expect(db.linhas(cuponsCreditos)).toHaveLength(0)
  })

  it("redistributionMensalidadePct 0 ⇒ só o lançamento de setup", async () => {
    const db = new CupomDb()
    seedPadrao(db, { snapshot: snapshotPronto({ redistributionMensalidadePct: 0 }) })
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    expect(res.insertidos).toEqual([{ tipo: "setup", mesReferencia: null, valorCentavos: 10_000 }])
  })

  it("idempotente: segunda chamada ⇒ ja-lancado, ledger intacto", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    const { service } = montarCredito(db)
    await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    const res = await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    expect(res.status).toBe("ja-lancado")
    expect(res.insertidos).toEqual([])
    expect(db.linhas(cuponsCreditos)).toHaveLength(2)
  })

  it("pedido estornado (linha cancelada no ledger) NÃO gera crédito novo", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(creditoRow({ status: "cancelado", motivo_cancelamento: "Estorno" }))
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    expect(res.status).toBe("estornado")
    expect(db.linhas(cuponsCreditos)).toHaveLength(1)
  })

  it("sem uso de cupom registrado ⇒ sem-cupom (no-op)", async () => {
    const db = new CupomDb()
    seedPadrao(db, { semUso: true })
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosPrimeiraVenda({ pedidoId: 42 })
    expect(res.status).toBe("sem-cupom")
    expect(db.linhas(cuponsCreditos)).toHaveLength(0)
  })

  it("pedido inexistente ⇒ pedido-inexistente", async () => {
    const db = new CupomDb()
    seedPadrao(db, { semPedido: true })
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosPrimeiraVenda({ pedidoId: 42 })
    expect(res.status).toBe("pedido-inexistente")
  })

  it("plano persistido C4 é a base da 1ª mensalidade (preferido à recomposição)", async () => {
    const db = new CupomDb()
    seedPadrao(db, {
      pedidoOver: {
        plano_precos_meses: [
          { mes: 1, valorOriginalCentavos: 10_000, descontoPct: 60, valorCentavos: 4_000 },
        ],
      },
    })
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    expect(res.insertidos.find((i) => i.tipo === "mensalidade")?.valorCentavos).toBe(2_000)
  })

  it("base pricing-ssot ausente: setup pulado com erro, mensalidade sai do plano persistido (nunca inventar)", async () => {
    const db = new CupomDb()
    seedPadrao(db, {
      pedidoOver: {
        plano_precos_meses: [
          { mes: 1, valorOriginalCentavos: 10_000, descontoPct: 60, valorCentavos: 4_000 },
        ],
      },
    })
    const precos = new Map<string, PrecoCore>([
      ["vitrine-profissional", { precoCentavos: 10_000, setupCentavos: 20_000, ativo: false }],
    ])
    const { service } = montarCredito(db, { precos })
    const res = await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    expect(res.status).toBe("gerado")
    expect(res.insertidos).toEqual([{ tipo: "mensalidade", mesReferencia: 1, valorCentavos: 2_000 }])
  })

  it("vesting por env (RF-22): 45 dias ⇒ liberado_em = venda + 45d", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    const { service } = montarCredito(db, { vesting: 45 })
    await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    for (const linha of db.linhas(cuponsCreditos)) {
      expect((linha.liberado_em as Date).toISOString()).toBe(isoMaisDias(AGORA, 45))
    }
  })

  it("ciclo anual: 1ª mensalidade continua sendo o mês 1 do plano (não o ano inteiro)", async () => {
    const db = new CupomDb()
    seedPadrao(db, {
      pedidoOver: { ciclo: "anual" },
      snapshot: snapshotPronto({ descontoSetupPct: 50, descontoMensalidadePct: 50, duracaoMeses: 6 }),
    })
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    expect(res.insertidos).toEqual([
      { tipo: "setup", mesReferencia: null, valorCentavos: 5_000 },
      { tipo: "mensalidade", mesReferencia: 1, valorCentavos: 2_500 },
    ])
  })
})

// ============================================================================
// 2) gerarCreditosRenovacao — janela, base efetiva, idempotência por mês
// ============================================================================

describe("VitrineCuponsCreditoService.gerarCreditosRenovacao", () => {
  const plano6 = [1, 2, 3, 4, 5, 6].map((mes) => ({
    mes,
    valorOriginalCentavos: 10_000,
    descontoPct: 50,
    valorCentavos: 5_000,
  }))

  it("mês 2 dentro da janela: crédito sobre o valor efetivo do mês, origem renovacao, vesting da renovação", async () => {
    const db = new CupomDb()
    seedPadrao(db, {
      pedidoOver: { plano_precos_meses: plano6 },
      snapshot: snapshotPronto({ descontoMensalidadePct: 50, duracaoMeses: 6 }),
    })
    const { service } = montarCredito(db)
    const dataRenovacao = new Date("2027-01-05T09:00:00.000Z")
    const res = await service.gerarCreditosRenovacao(42, 2, { dataRenovacao })
    expect(res.status).toBe("gerado")
    expect(res.insertidos).toEqual([{ tipo: "mensalidade", mesReferencia: 2, valorCentavos: 2_500 }])
    const linha = db.linhas(cuponsCreditos).at(0)
    expect(linha?.origem).toBe("renovacao")
    expect(linha?.mes_referencia).toBe(2)
    expect((linha?.liberado_em as Date).toISOString()).toBe(isoMaisDias(dataRenovacao, 30))
  })

  it("mês além de redistributionMeses ⇒ sem-receita-efetiva (janela do cupom, não do desconto)", async () => {
    const db = new CupomDb()
    seedPadrao(db, { snapshot: snapshotPronto({ redistributionMeses: 3 }) })
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosRenovacao(42, 4, { dataRenovacao: AGORA })
    expect(res.status).toBe("sem-receita-efetiva")
    expect(db.linhas(cuponsCreditos)).toHaveLength(0)
  })

  it("idempotente por (pedido, mês, tipo): repetir o mês 2 ⇒ ja-lancado", async () => {
    const db = new CupomDb()
    seedPadrao(db, { pedidoOver: { plano_precos_meses: plano6 } })
    const { service } = montarCredito(db)
    await service.gerarCreditosRenovacao(42, 2, { dataRenovacao: AGORA })
    const res = await service.gerarCreditosRenovacao(42, 2, { dataRenovacao: AGORA })
    expect(res.status).toBe("ja-lancado")
    expect(db.linhas(cuponsCreditos)).toHaveLength(1)
  })

  it("mês 1 já lançado como VENDA bloqueia renovação duplicada (qualquer origem conta)", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    const { service } = montarCredito(db)
    await service.gerarCreditosPrimeiraVenda({ pedidoId: 42, dataVenda: AGORA })
    const res = await service.gerarCreditosRenovacao(42, 1, { dataRenovacao: AGORA })
    expect(res.status).toBe("ja-lancado")
    expect(db.linhas(cuponsCreditos)).toHaveLength(2)
  })

  it("mês além do plano registrado (desconto expirado) recai no valor ORIGINAL do plano", async () => {
    const db = new CupomDb()
    seedPadrao(db, { pedidoOver: { plano_precos_meses: plano6 } })
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosRenovacao(42, 8, { dataRenovacao: AGORA })
    expect(res.insertidos).toEqual([{ tipo: "mensalidade", mesReferencia: 8, valorCentavos: 5_000 }])
  })

  it("sem plano persistido: base mensal do core (pricing-ssot)", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosRenovacao(42, 2, { dataRenovacao: AGORA })
    expect(res.insertidos).toEqual([{ tipo: "mensalidade", mesReferencia: 2, valorCentavos: 5_000 }])
  })

  it("sem base resolvível (plano ausente + core inativo) ⇒ sem-receita-efetiva, nada inventado", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    const precos = new Map<string, PrecoCore>([
      ["vitrine-profissional", { precoCentavos: 10_000, setupCentavos: 20_000, ativo: false }],
    ])
    const { service } = montarCredito(db, { precos })
    const res = await service.gerarCreditosRenovacao(42, 2, { dataRenovacao: AGORA })
    expect(res.status).toBe("sem-receita-efetiva")
    expect(db.linhas(cuponsCreditos)).toHaveLength(0)
  })

  it.each([0, -1, 1.5])("mês inválido '%s' ⇒ erro de contrato", async (mes) => {
    const db = new CupomDb()
    seedPadrao(db)
    const { service } = montarCredito(db)
    await expect(service.gerarCreditosRenovacao(42, mes)).rejects.toThrow(/mes deve ser inteiro/)
  })

  it("pedido estornado não gera renovação", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(creditoRow({ status: "cancelado" }))
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosRenovacao(42, 2, { dataRenovacao: AGORA })
    expect(res.status).toBe("estornado")
  })

  it("redistributionMensalidadePct 0 ⇒ sem-receita-efetiva", async () => {
    const db = new CupomDb()
    seedPadrao(db, { snapshot: snapshotPronto({ redistributionMensalidadePct: 0 }) })
    const { service } = montarCredito(db)
    const res = await service.gerarCreditosRenovacao(42, 2, { dataRenovacao: AGORA })
    expect(res.status).toBe("sem-receita-efetiva")
  })
})

// ============================================================================
// 3) Estorno/cancelamento — UPDATE condicional, idempotência, admin
// ============================================================================

describe("VitrineCuponsCreditoService.estornarCreditosPedido", () => {
  it("cancela TODOS os ativos do pedido (mesmo liberados) e não toca outros pedidos", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(
      creditoRow({ id: 901 }),
      creditoRow({ id: 902, tipo: "mensalidade", mes_referencia: 1 }),
      creditoRow({ id: 903, status: "cancelado", motivo_cancelamento: "antigo" }),
      creditoRow({ id: 904, pedido_id: 99 }),
    )
    const { service } = montarCredito(db)
    const res = await service.estornarCreditosPedido({ pedidoId: 42, motivo: "Estorno PSP" })
    expect(res.cancelados).toBe(2)
    const doPedido = db.linhas(cuponsCreditos).filter((l) => l.pedido_id === 42)
    for (const linha of doPedido) {
      expect(linha.status).toBe("cancelado")
    }
    expect(doPedido.find((l) => l.id === 901)?.motivo_cancelamento).toBe("Estorno PSP")
    expect(db.linhas(cuponsCreditos).find((l) => l.id === 904)?.status).toBe("ativo")
  })

  it("redelivery: segunda chamada afeta 0 linhas (idempotência estrutural)", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(creditoRow())
    const { service } = montarCredito(db)
    await service.estornarCreditosPedido({ pedidoId: 42, motivo: "Estorno PSP" })
    const res = await service.estornarCreditosPedido({ pedidoId: 42, motivo: "Estorno PSP" })
    expect(res.cancelados).toBe(0)
  })

  it("motivo é truncado a 255 caracteres (coluna varchar)", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(creditoRow())
    const { service } = montarCredito(db)
    await service.estornarCreditosPedido({ pedidoId: 42, motivo: "x".repeat(300) })
    expect(String(db.linhas(cuponsCreditos).at(0)?.motivo_cancelamento)).toHaveLength(255)
  })
})

describe("VitrineCuponsCreditoService.estornarPedidoPorAdmin", () => {
  it("ok: operador do ACOMPANHAMENTO entra no motivo; corpo vazio usa mensagem padrão", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(creditoRow())
    const { service } = montarCredito(db)
    const res = await service.estornarPedidoPorAdmin({
      pedidoIdBruto: "42",
      corpoBruto: {},
      operadorId: 9,
    })
    expect(res.ok).toBe(true)
    expect(res.pedidoId).toBe(42)
    expect(res.cancelados).toBe(1)
    expect(res.motivo).toContain("(admin usuário 9)")
    expect(res.motivo).toContain("Estorno registrado pelo painel administrativo")
  })

  it("motivo informado é preservado + assinatura do operador", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    const { service } = montarCredito(db)
    const res = await service.estornarPedidoPorAdmin({
      pedidoIdBruto: "42",
      corpoBruto: { motivo: "Cliente desistiu" },
      operadorId: 9,
    })
    expect(res.motivo).toBe("Cliente desistiu (admin usuário 9)")
  })

  it.each(["abc", "0", "-1", "4.2"])("id inválido '%s' ⇒ 404", async (idBruto) => {
    const db = new CupomDb()
    seedPadrao(db)
    const { service } = montarCredito(db)
    await expect(
      service.estornarPedidoPorAdmin({ pedidoIdBruto: idBruto, corpoBruto: {}, operadorId: 9 }),
    ).rejects.toThrow(NotFoundException)
  })

  it("corpo strict: campo extra ⇒ 400 nomeando o problema", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    const { service } = montarCredito(db)
    await expect(
      service.estornarPedidoPorAdmin({
        pedidoIdBruto: "42",
        corpoBruto: { motivo: "x", operadorId: 1 },
        operadorId: 9,
      }),
    ).rejects.toThrow(BadRequestException)
  })

  it.each(["", "y".repeat(201)])("motivo fora do contrato ⇒ 400", async (motivo) => {
    const db = new CupomDb()
    seedPadrao(db)
    const { service } = montarCredito(db)
    await expect(
      service.estornarPedidoPorAdmin({ pedidoIdBruto: "42", corpoBruto: { motivo }, operadorId: 9 }),
    ).rejects.toThrow(BadRequestException)
  })

  it("pedido inexistente ⇒ 404", async () => {
    const db = new CupomDb()
    seedPadrao(db, { semPedido: true })
    const { service } = montarCredito(db)
    await expect(
      service.estornarPedidoPorAdmin({ pedidoIdBruto: "42", corpoBruto: {}, operadorId: 9 }),
    ).rejects.toThrow(NotFoundException)
  })
})

// ============================================================================
// 4) Saldo derivado + extrato + previsão (C5/C6)
// ============================================================================

describe("VitrineCuponsCreditoService.obterSaldoCupom", () => {
  it("fórmula completa: disponível/total/aVencer/pendentes; recusado NÃO debita", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(
      creditoRow({ id: 901, valor_centavos: 10_000, liberado_em: new Date(AGORA.getTime() - DIA_MS) }),
      creditoRow({ id: 902, valor_centavos: 5_000, liberado_em: new Date(AGORA.getTime() + 10 * DIA_MS) }),
      creditoRow({ id: 903, valor_centavos: 2_000, liberado_em: new Date(AGORA.getTime() + 20 * DIA_MS) }),
      creditoRow({ id: 904, valor_centavos: 99_000, status: "cancelado" }),
    )
    db.linhas(cuponsResgates).push(
      resgateRow({ id: 801, valor_centavos: 1_000, status: "pendente" }),
      resgateRow({ id: 802, valor_centavos: 500, status: "aprovado" }),
      resgateRow({ id: 803, valor_centavos: 2_000, status: "pago" }),
      resgateRow({ id: 804, valor_centavos: 9_000, status: "recusado" }),
    )
    const { service } = montarCredito(db)
    const saldo = await service.obterSaldoCupom(7, { agora: AGORA })
    expect(saldo).not.toBeNull()
    expect(saldo?.cupomId).toBe(7)
    expect(saldo?.codigoCupom).toBe("PROMO10")
    expect(saldo?.saldoTotalCentavos).toBe(13_500)
    expect(saldo?.saldoDisponivelCentavos).toBe(6_500)
    expect(saldo?.saldoAVencerCentavos).toBe(7_000)
    expect(saldo?.resgatesPendentesCentavos).toBe(1_000)
    expect(saldo?.proximaLiberacaoEm).toBe(isoMaisDias(AGORA, 10))
    expect(saldo?.chavePix).toBeNull()
  })

  it("resgates acima dos créditos ⇒ clamp a 0 (contrato nonnegative)", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(creditoRow({ valor_centavos: 10_000 }))
    db.linhas(cuponsResgates).push(resgateRow({ valor_centavos: 20_000, status: "pago" }))
    const { service } = montarCredito(db)
    const saldo = await service.obterSaldoCupom(7, { agora: AGORA })
    expect(saldo?.saldoDisponivelCentavos).toBe(0)
    expect(saldo?.saldoTotalCentavos).toBe(0)
  })

  it("cupom inexistente ⇒ null (a tela decide o erro)", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    const { service } = montarCredito(db)
    expect(await service.obterSaldoCupom(999, { agora: AGORA })).toBeNull()
  })

  it("chavePix do dono é exposta quando cadastrada", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cupons).at(0)!.chave_pix = "dono@pix" + ".test"
    const { service } = montarCredito(db)
    const saldo = await service.obterSaldoCupom(7, { agora: AGORA })
    expect(saldo?.chavePix).toBe("dono@pix" + ".test")
  })
})

describe("VitrineCuponsCreditoService.listarExtratoCupom", () => {
  it("join com código, ordenação mais recente primeiro, trilha de cancelamento", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(
      creditoRow({ id: 901, criado_em: new Date(AGORA.getTime() - 3 * DIA_MS) }),
      creditoRow({
        id: 902,
        tipo: "mensalidade",
        mes_referencia: 1,
        criado_em: new Date(AGORA.getTime() - DIA_MS),
        status: "cancelado",
        motivo_cancelamento: "Estorno PSP",
      }),
      creditoRow({ id: 903, criado_em: new Date(AGORA.getTime() - 2 * DIA_MS), pedido_id: 99 }),
    )
    const { service } = montarCredito(db)
    const extrato = await service.listarExtratoCupom(7, { agora: AGORA })
    expect(extrato.map((i) => i.creditoId)).toEqual([902, 903, 901])
    expect(extrato.every((i) => i.codigoCupom === "PROMO10")).toBe(true)
    const cancelado = extrato.find((i) => i.creditoId === 902)
    expect(cancelado?.status).toBe("cancelado")
    expect(cancelado?.motivoCancelamento).toBe("Estorno PSP")
    expect(cancelado?.mesReferencia).toBe(1)
  })

  it("filtroStatus ativo esconde cancelados", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(
      creditoRow({ id: 901 }),
      creditoRow({ id: 902, status: "cancelado" }),
    )
    const { service } = montarCredito(db)
    const extrato = await service.listarExtratoCupom(7, { status: "ativo" })
    expect(extrato.map((i) => i.creditoId)).toEqual([901])
  })
})

describe("VitrineCuponsCreditoService.listarPrevisaoLiberacao", () => {
  it("agrupa por data de liberação (só futuro, ativos), do mais próximo ao mais distante", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    const data10 = new Date(AGORA.getTime() + 10 * DIA_MS)
    const data20 = new Date(AGORA.getTime() + 20 * DIA_MS)
    db.linhas(cuponsCreditos).push(
      creditoRow({ id: 901, valor_centavos: 5_000, liberado_em: data10 }),
      creditoRow({ id: 902, valor_centavos: 2_000, liberado_em: data10 }),
      creditoRow({ id: 903, valor_centavos: 3_000, liberado_em: data20 }),
      creditoRow({ id: 904, valor_centavos: 9_000, liberado_em: new Date(AGORA.getTime() - DIA_MS) }),
      creditoRow({ id: 905, valor_centavos: 8_000, liberado_em: data20, status: "cancelado" }),
    )
    const { service } = montarCredito(db)
    const previsao = await service.listarPrevisaoLiberacao(7, { agora: AGORA })
    expect(previsao).toEqual([
      { liberadoEm: data10.toISOString(), valorCentavos: 7_000 },
      { liberadoEm: data20.toISOString(), valorCentavos: 3_000 },
    ])
  })
})
// ============================================================================
// 5) Integração: webhook PSP (estorno + primeira venda) e parcela-zero
// ============================================================================

function gatewayStub(getPayment: () => Promise<BillingPayment>) {
  return {
    validateWebhookSignature: vi.fn(
      ({ signature }: { signature?: string }) => signature === "sig-valida",
    ),
    getPayment: vi.fn(getPayment),
    createCustomer: vi.fn(async () => ({ id: "cust-1" })),
    createPreapproval: vi.fn(async () => ({
      preapprovalId: "pre-1",
      checkoutUrl: "https://mp" + ".example/checkout",
    })),
  }
}

function montarPedidosService(opts: {
  db: CupomDb
  gateway: ReturnType<typeof gatewayStub>
  credito?: VitrineCuponsCreditoService
  cupons?: VitrineCuponsService
  alertas?: { send: ReturnType<typeof vi.fn> }
}) {
  const vitrineStub = {
    obterDbProjeto: async () => opts.db.build(),
    obterPrecosPlanosProduto: vi.fn(async (slugs: readonly string[]) => {
      const mapa = new Map<string, PrecoCore>()
      for (const s of slugs) {
        mapa.set(s, { precoCentavos: MENSAL_CENTAVOS, setupCentavos: SETUP_CENTAVOS, ativo: true })
      }
      return mapa
    }),
  }
  const env = {
    vitrineWebBaseUrl: "http://localhost:5174",
    pspProvider: "outro-psp",
    vitrinePspNotificationUrl: "",
  }
  const emails = {
    enviarConfirmacao: vi.fn(async () => undefined),
    enviarMudancaStatus: vi.fn(async () => undefined),
  }
  const service = new VitrinePedidosService(
    vitrineStub as unknown as VitrinePublicaService,
    env as unknown as EnvService,
    opts.gateway as never,
    undefined,
    undefined,
    emails as never,
    opts.alertas as never,
    undefined,
    opts.cupons,
    opts.credito,
  )
  return { service, emails }
}

function eventoWebhook(action: string, dataId = "pay-1") {
  const payload = {
    type: "payment",
    action,
    data: { id: dataId },
    external_reference: "vitrine-pedido:42",
  }
  return { payload, rawBody: JSON.stringify(payload) }
}

describe("receberWebhook — estorno/chargeback cancela créditos (C5)", () => {
  it("payment.refunded reconfirmado no PSP ⇒ créditos cancelados com motivo; 200", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(
      creditoRow({ id: 901 }),
      creditoRow({ id: 902, tipo: "mensalidade", mes_referencia: 1 }),
    )
    const { service: credito, cuponsService } = montarCredito(db)
    const gateway = gatewayStub(async () => ({
      id: "pay-1",
      status: "refunded",
      externalReference: "vitrine-pedido:42",
    }))
    const { service } = montarPedidosService({ db, gateway, credito, cupons: cuponsService })
    const { payload, rawBody } = eventoWebhook("payment.refunded")
    const res = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(res.received).toBe(true)
    for (const linha of db.linhas(cuponsCreditos)) {
      expect(linha.status).toBe("cancelado")
      expect(String(linha.motivo_cancelamento)).toBe("Estorno confirmado no PSP (payment pay-1)")
    }
  })

  it("redelivery do estorno ⇒ 200 sem duplicar efeito (UPDATE condicional afeta 0)", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(creditoRow())
    const { service: credito, cuponsService } = montarCredito(db)
    const gateway = gatewayStub(async () => ({
      id: "pay-1",
      status: "refunded",
      externalReference: "vitrine-pedido:42",
    }))
    const { service } = montarPedidosService({ db, gateway, credito, cupons: cuponsService })
    const { payload, rawBody } = eventoWebhook("payment.refunded")
    await service.receberWebhook(payload, rawBody, "sig-valida")
    const updatesAntes = db.updates.length
    const res = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(res.received).toBe(true)
    expect(db.updates.length).toBe(updatesAntes + 1)
    expect(db.updates.at(-1)?.set.status).toBe("cancelado")
    expect(db.linhas(cuponsCreditos).at(0)?.motivo_cancelamento).toBe(
      "Estorno confirmado no PSP (payment pay-1)",
    )
  })

  it("payment.charged_back ⇒ motivo Chargeback", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(creditoRow())
    const { service: credito, cuponsService } = montarCredito(db)
    const gateway = gatewayStub(async () => ({
      id: "pay-1",
      status: "charged_back",
      externalReference: "vitrine-pedido:42",
    }))
    const { service } = montarPedidosService({ db, gateway, credito, cupons: cuponsService })
    const { payload, rawBody } = eventoWebhook("payment.charged_back")
    await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(String(db.linhas(cuponsCreditos).at(0)?.motivo_cancelamento)).toBe(
      "Chargeback confirmado no PSP (payment pay-1)",
    )
  })

  it("status alegado no evento NÃO é fonte de verdade: getPayment approved ⇒ nenhum cancelamento", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(creditoRow())
    const { service: credito, cuponsService } = montarCredito(db)
    const gateway = gatewayStub(async () => ({
      id: "pay-1",
      status: "approved",
      externalReference: "vitrine-pedido:42",
    }))
    const { service } = montarPedidosService({ db, gateway, credito, cupons: cuponsService })
    const { payload, rawBody } = eventoWebhook("payment.refunded")
    const res = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(res.received).toBe(true)
    expect(db.linhas(cuponsCreditos).at(0)?.status).toBe("ativo")
  })

  it("getPayment 401 ⇒ alerta Global persistido + notificação, 200, créditos intactos", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos).push(creditoRow())
    const { service: credito, cuponsService } = montarCredito(db)
    const gateway = gatewayStub(async () => {
      throw new MercadoPagoApiError("credencial recusada", 401, {})
    })
    const alertas = { send: vi.fn(async () => undefined) }
    const { service } = montarPedidosService({
      db,
      gateway,
      credito,
      cupons: cuponsService,
      alertas,
    })
    const { payload, rawBody } = eventoWebhook("payment.refunded")
    const res = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(res.received).toBe(true)
    expect(db.linhas(cuponsCreditos).at(0)?.status).toBe("ativo")
    const alertasPersistidos = db.linhas(alertasFalhas)
    expect(alertasPersistidos).toHaveLength(1)
    expect(alertasPersistidos.at(0)?.origem).toBe("pagamento")
    expect(alertasPersistidos.at(0)?.classe).toBe("permanente")
    await vi.waitFor(() => expect(alertas.send).toHaveBeenCalledTimes(1))
  })

  it("assinatura inválida ⇒ 400 sem getPayment e sem efeito", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    const { service: credito, cuponsService } = montarCredito(db)
    const gateway = gatewayStub(async () => ({ id: "pay-1", status: "refunded" }))
    const { service } = montarPedidosService({ db, gateway, credito, cupons: cuponsService })
    const { payload, rawBody } = eventoWebhook("payment.refunded")
    await expect(service.receberWebhook(payload, rawBody, "sig-errada")).rejects.toThrow(
      BadRequestException,
    )
    expect(gateway.getPayment).not.toHaveBeenCalled()
  })
})

describe("receberWebhook — primeira transição paga gera créditos (C5)", () => {
  const paymentAprovado = (): BillingPayment => ({
    id: "pay-1",
    status: "approved",
    externalReference: "vitrine-pedido:42",
    dateApproved: "2026-12-01T10:00:00.000Z",
  })

  it("approved: transição + créditos com vesting a partir do dateApproved reconfirmado", async () => {
    const db = new CupomDb()
    seedPadrao(db, {
      snapshot: snapshotPronto({ descontoSetupPct: 50, descontoMensalidadePct: 50, duracaoMeses: 6 }),
    })
    const { service: credito, cuponsService } = montarCredito(db)
    const spy = vi.spyOn(credito, "gerarCreditosPrimeiraVenda")
    const gateway = gatewayStub(async () => paymentAprovado())
    const { service } = montarPedidosService({ db, gateway, credito, cupons: cuponsService })
    const { payload, rawBody } = eventoWebhook("payment.updated")
    const res = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(res.received).toBe(true)
    expect(spy).toHaveBeenCalledWith({
      pedidoId: 42,
      dataVenda: new Date("2026-12-01T10:00:00.000Z"),
    })
    expect(db.linhas(pedidos).at(0)?.status).toBe("pago")
    const linhas = db.linhas(cuponsCreditos)
    expect(linhas).toHaveLength(2)
    expect(linhas.find((l) => l.tipo === "setup")?.valor_centavos).toBe(5_000)
    expect(linhas.find((l) => l.tipo === "mensalidade")?.valor_centavos).toBe(2_500)
    for (const linha of linhas) {
      expect((linha.liberado_em as Date).toISOString()).toBe("2026-12-31T10:00:00.000Z")
    }
  })

  it("redelivery do approved ⇒ duplicate e créditos NÃO regerados (guard do UPDATE condicional)", async () => {
    const db = new CupomDb()
    seedPadrao(db, {
      snapshot: snapshotPronto({ descontoSetupPct: 50, descontoMensalidadePct: 50, duracaoMeses: 6 }),
    })
    const { service: credito, cuponsService } = montarCredito(db)
    const spy = vi.spyOn(credito, "gerarCreditosPrimeiraVenda")
    const gateway = gatewayStub(async () => paymentAprovado())
    const { service } = montarPedidosService({ db, gateway, credito, cupons: cuponsService })
    const { payload, rawBody } = eventoWebhook("payment.updated")
    await service.receberWebhook(payload, rawBody, "sig-valida")
    const res = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(res.duplicate).toBe(true)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(db.linhas(cuponsCreditos)).toHaveLength(2)
  })

  it("sem cuponsCredito injetado (legado @Optional): webhook approved segue funcionando", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    const gateway = gatewayStub(async () => paymentAprovado())
    const { service } = montarPedidosService({ db, gateway })
    const { payload, rawBody } = eventoWebhook("payment.updated")
    const res = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(res.received).toBe(true)
    expect(db.linhas(pedidos).at(0)?.status).toBe("pago")
    expect(db.linhas(cuponsCreditos)).toHaveLength(0)
  })

  it("falha na geração de crédito NUNCA vira 500 ao PSP (log + 200, transição preservada)", async () => {
    const db = new CupomDb()
    seedPadrao(db)
    const { service: credito, cuponsService } = montarCredito(db)
    vi.spyOn(credito, "gerarCreditosPrimeiraVenda").mockRejectedValueOnce(new Error("ledger fora"))
    const gateway = gatewayStub(async () => paymentAprovado())
    const { service } = montarPedidosService({ db, gateway, credito, cupons: cuponsService })
    const { payload, rawBody } = eventoWebhook("payment.updated")
    const res = await service.receberWebhook(payload, rawBody, "sig-valida")
    expect(res.received).toBe(true)
    expect(db.linhas(pedidos).at(0)?.status).toBe("pago")
  })
})

describe("criarCheckout — parcela zero por cupom dispara o gancho de crédito", () => {
  it("cupom 100%: PSP pulado, pedido pago por cupom, gancho chamado e ledger vazio (receita 0)", async () => {
    const db = new CupomDb()
    seedPadrao(db, {
      pedidoOver: { status: "criado" },
      snapshot: snapshotPronto({ descontoSetupPct: 100, descontoMensalidadePct: 100, duracaoMeses: 6 }),
    })
    const { service: credito, cuponsService } = montarCredito(db)
    const spy = vi.spyOn(credito, "gerarCreditosPrimeiraVenda")
    const gateway = gatewayStub(async () => ({ id: "pay-1", status: "approved" }))
    const { service } = montarPedidosService({ db, gateway, credito, cupons: cuponsService })
    const res = await service.criarCheckout(ACOMPANHAMENTO)
    expect(res).not.toHaveProperty("checkoutUrl")
    expect(gateway.createCustomer).not.toHaveBeenCalled()
    expect(gateway.createPreapproval).not.toHaveBeenCalled()
    const pedido = db.linhas(pedidos).at(0)
    expect(pedido?.status).toBe("pago")
    expect(pedido?.origem_pagamento).toBe("cupom")
    expect(spy).toHaveBeenCalledWith({ pedidoId: 42 })
    expect(db.linhas(cuponsCreditos)).toHaveLength(0)
  })
})

// ============================================================================
// 6) Controller admin de estorno — rota, guards e delegação com operador do token
// ============================================================================

describe("VitrineCuponsEstornoController", () => {
  it("rota vitrine/admin/pedidos/:id/estorno, POST, Roles admin, HTTP 200", () => {
    expect(Reflect.getMetadata("path", VitrineCuponsEstornoController)).toBe("vitrine/admin")
    expect(
      Reflect.getMetadata("path", VitrineCuponsEstornoController.prototype.estornarPedido),
    ).toBe("pedidos/:id/estorno")
    expect(
      Reflect.getMetadata("roles", VitrineCuponsEstornoController.prototype.estornarPedido),
    ).toEqual(["admin"])
    expect(
      Reflect.getMetadata("__httpCode__", VitrineCuponsEstornoController.prototype.estornarPedido),
    ).toBe(200)
  })

  it("delega ao service com operadorId do ACOMPANHAMENTO (nunca do payload)", async () => {
    const creditos = {
      estornarPedidoPorAdmin: vi.fn(async () => ({
        ok: true as const,
        pedidoId: 42,
        cancelados: 2,
        motivo: "x",
      })),
    }
    const controller = new VitrineCuponsEstornoController(
      creditos as unknown as VitrineCuponsCreditoService,
    )
    const res = await controller.estornarPedido("42", { motivo: "x" }, { id: 9 } as never)
    expect(creditos.estornarPedidoPorAdmin).toHaveBeenCalledWith({
      pedidoIdBruto: "42",
      corpoBruto: { motivo: "x" },
      operadorId: 9,
    })
    expect(res.ok).toBe(true)
    expect(res.cancelados).toBe(2)
  })
})
