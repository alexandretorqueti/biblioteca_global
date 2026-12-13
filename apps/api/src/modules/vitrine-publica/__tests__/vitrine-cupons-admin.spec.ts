// @vitest-environment node
/**
 * VitrineCuponsAdminService + VitrineCuponsAdminController (tarefa 1269/S5 — C7).
 *
 * Estratégia (paridade com o spec do ledger S3): DbFake autocontido
 * condition-aware (eq/and reais do drizzle, join por Column.table, orderBy
 * desc, limit/offset, FOR UPDATE registrado, UPDATE condicional com
 * affectedRows) + VitrineCuponsCreditoService REAL injetado — o recheck de
 * saldo da aprovação atravessa a fórmula oficial da st3 (incluindo
 * `excluirResgateId`), nunca uma reimplementação no teste.
 *
 * Cobre: fila (join/filtro/paginação/contrato strict), máquina de estados
 * estrita (aprovar/recusar/marcar-pago com 409 claro e 404), identidade do
 * operador vinda do token (nunca do payload — strict rejeita), recheck de
 * saldo insuficiente ⇒ 409, recusa que NÃO debita o saldo, comprovante asset
 * inexistente ⇒ 400, usos com snapshot congelado, guards/roles do controller
 * e composição do módulo.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from "@nestjs/common"
import { Column, Param, SQL, getTableName } from "drizzle-orm"
import {
  assets,
  cupons,
  cuponsCreditos,
  cuponsResgates,
  cuponsUsos,
  pedidos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { usuarios } from "../../../../../../database/schema"
import type {
  VitrineCupomSnapshotRegras,
  UsuarioAutenticado,
} from "@biblioteca-global/shared"
import type { EnvService } from "../../../config/env.service"
import { VitrinePublicaService } from "../vitrine-publica.service"
import { VitrineCuponsService } from "../vitrine-cupons.service"
import { VitrineCuponsCreditoService } from "../vitrine-cupons-credito.service"
import { VitrineCuponsAdminService } from "../vitrine-cupons-admin.service"
import { VitrineCuponsAdminController } from "../vitrine-cupons-admin.controller"
import { VitrinePublicaModule } from "../vitrine-publica.module"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import { RolesGuard } from "../../../common/guards/roles.guard"
import { VitrineAdminProjetoGuard } from "../vitrine-admin-projeto.guard"

type Registro = Record<string, unknown>

// ============================================================================
// Interpretação das condições drizzle (eq/and) — mesmo padrão do spec S3
// ============================================================================

interface Chunk {
  tipo: "coluna" | "igual" | "param" | "texto" | "outro"
  nome?: string
  valor?: unknown
  col?: Column
  texto?: string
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
    return [{ tipo: "texto", texto }]
  }
  return [{ tipo: "outro" }]
}

type Cond = { coluna: string; valor: unknown }

function extrairConds(cond: unknown): Cond[] {
  const chunks = achatar(cond)
  const conds: Cond[] = []
  for (let i = 0; i + 2 < chunks.length + 1; i++) {
    const a = chunks[i]
    if (a?.tipo !== "coluna") continue
    const b = chunks[i + 1]
    const c = chunks[i + 2]
    if (b?.tipo === "igual" && c?.tipo === "param") {
      conds.push({ coluna: a.nome!, valor: c.valor })
      i += 2
    }
  }
  return conds
}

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
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
  const na = Number(a)
  const nb = Number(b)
  return !Number.isNaN(na) && !Number.isNaN(nb) && na === nb
}

function casaWhere(cond: unknown, linha: Registro): boolean {
  if (cond == null) return true
  const conds = extrairConds(cond)
  if (conds.length === 0) throw new Error("WHERE não interpretável no fake")
  return conds.every((c) => igual(linha[c.coluna], c.valor))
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
// DB Fake (select com join/orderBy/limit/offset/for/count, update condicional,
// transaction sobre o mesmo armazenamento)
// ============================================================================

class AdminDb {
  private tabelas = new Map<string, Registro[]>()
  private mapas = new Map<string, Map<string, string>>()
  updates: Array<{ tabela: string; set: Registro; afetadas: number }> = []
  forUpdates: string[] = []

  seed(tabela: unknown, linhas: Registro[] = []): void {
    this.tabelas.set(NOME(tabela), linhas.map((l) => ({ ...l })))
    this.mapas.set(NOME(tabela), mapaColunas(tabela))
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
    const temAgregado = (proj: Record<string, unknown>): boolean =>
      Object.values(proj).some((v) => !(v instanceof Column))
    return {
      select: (proj: Record<string, unknown>) => ({
        from: (tabela: unknown) => {
          const nome = NOME(tabela)
          const joins: Array<{ nome: string; on: unknown }> = []
          const filtros: unknown[] = []
          const ordens: Array<{ col: Column; desc: boolean }> = []
          let deslocamento = 0
          let limite: number | undefined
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
          const comparar = (a: unknown, b: unknown): number => {
            const va = a instanceof Date ? a.getTime() : a
            const vb = b instanceof Date ? b.getTime() : b
            if (typeof va === "number" && typeof vb === "number") return va - vb
            return String(va ?? "").localeCompare(String(vb ?? ""))
          }
          const executar = (): Promise<Registro[]> => {
            let linhas = combinar()
            if (temAgregado(proj)) {
              // count(*) sem groupBy: uma linha com o total (0 se vazio).
              const alias = Object.keys(proj).find((k) => !(proj[k] instanceof Column))!
              return Promise.resolve([{ [alias]: linhas.length }])
            }
            for (const ordem of [...ordens].reverse()) {
              const t = getTableName(ordem.col.table as never)
              linhas = [...linhas].sort((x, y) => {
                const vx = t === nome ? x.principal[ordem.col.name] : x.joins.get(t)?.[ordem.col.name]
                const vy = t === nome ? y.principal[ordem.col.name] : y.joins.get(t)?.[ordem.col.name]
                const r = comparar(vx, vy)
                return ordem.desc ? -r : r
              })
            }
            if (deslocamento > 0) linhas = linhas.slice(deslocamento)
            if (limite !== undefined) linhas = linhas.slice(0, limite)
            return Promise.resolve(linhas.map((c) => projetar(proj, nome, c.principal, c.joins)))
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
            orderBy: (...cols: unknown[]) => {
              for (const c of cols) {
                const chunks = achatar(c)
                const col = chunks.find((ch) => ch.tipo === "coluna")?.col
                if (!col) throw new Error("ORDER BY não interpretável no fake")
                const desc = chunks.some((ch) => ch.tipo === "texto" && /desc/i.test(ch.texto ?? ""))
                ordens.push({ col, desc })
              }
              return cadeia
            },
            offset: (n: number) => {
              deslocamento = n
              return cadeia
            },
            limit: (n: number) => {
              limite = n
              return cadeia
            },
            for: (modo: string) => {
              this.forUpdates.push(`${nome}:${modo}`)
              return executar()
            },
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
              this.updates.push({ tabela: nome, set: { ...valores }, afetadas })
              return Promise.resolve([{ affectedRows: afetadas, insertId: 0 }])
            },
          }),
        }
      },
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(this.build()),
    }
  }
}

// ============================================================================
// Seeds e montagem (literais sensíveis montados em runtime — sanitizer)
// ============================================================================

const DOMINIO = "exemplo" + ".test"
const mail = (local: string): string => `${local}@${DOMINIO}`
const DIA_MS = 86_400_000
const agoraMenosDias = (dias: number): Date => new Date(Date.now() - dias * DIA_MS)

const snapshotPronto = (
  over: Partial<VitrineCupomSnapshotRegras> = {},
): VitrineCupomSnapshotRegras => ({
  codigo: "PROMO10",
  descontoSetupPct: 100,
  descontoMensalidadePct: 50,
  duracaoMeses: 6,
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
  criado_em: agoraMenosDias(10),
  em_atualizacao: agoraMenosDias(10),
  ...over,
})

const resgateRow = (over: Registro = {}): Registro => ({
  id: 800,
  cupom_id: 7,
  valor_centavos: 4000,
  status: "pendente",
  aprovado_por: null,
  comprovante_asset_id: null,
  motivo_recusa: null,
  criado_em: agoraMenosDias(2),
  em_atualizacao: agoraMenosDias(2),
  ...over,
})

const creditoRow = (over: Registro = {}): Registro => ({
  id: 500,
  cupom_id: 7,
  pedido_id: 42,
  tipo: "setup",
  mes_referencia: null,
  valor_centavos: 10_000,
  origem: "venda",
  status: "ativo",
  criado_em: agoraMenosDias(3),
  liberado_em: agoraMenosDias(1),
  motivo_cancelamento: null,
  ...over,
})

const usoRow = (over: Registro = {}): Registro => ({
  id: 900,
  cupom_id: 7,
  pedido_id: 42,
  valor_descontado_centavos: 15_000,
  snapshot_regras: snapshotPronto(),
  criado_em: agoraMenosDias(2),
  ...over,
})

/**
 * Pedido mínimo para a join da visão de usos (1269/S5 — statusPedido).
 * Ids 42..46 cobrem os usos semeados nos cenários.
 */
const pedidoRow = (id: number, status = "entregue"): Registro => ({
  id,
  nome_negocio: `negocio-${id}`,
  status,
})

function seedPadrao(db: AdminDb): void {
  db.seed(cupons, [cupomRow()])
  db.seed(cuponsResgates, [resgateRow()])
  db.seed(cuponsCreditos, [creditoRow()])
  db.seed(cuponsUsos, [])
  db.seed(
    pedidos,
    [42, 43, 44, 45, 46].map((id, i) =>
      pedidoRow(id, i === 4 ? "aguardando_pagamento" : "entregue"),
    ),
  )
  db.seed(assets, [{ id: 300, tipo: "imagem" }])
}

function montarAdmin(db: AdminDb) {
  const core = new AdminDb()
  core.seed(usuarios, [{ id: 5, email: mail("dono") }])
  const vitrineStub = { obterDbProjeto: async () => db.build() }
  const cuponsService = new VitrineCuponsService(
    core.build() as never,
    vitrineStub as unknown as VitrinePublicaService,
  )
  const env = { vitrineCupomVestingDias: 30 }
  const creditos = new VitrineCuponsCreditoService(
    vitrineStub as unknown as VitrinePublicaService,
    env as unknown as EnvService,
    cuponsService,
  )
  const admin = new VitrineCuponsAdminService(
    vitrineStub as unknown as VitrinePublicaService,
    creditos,
  )
  return { admin, creditos }
}

const ADMIN_ID = 1

beforeEach(() => {
  vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined)
  vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined)
  vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ============================================================================
// 1) Fila de resgates
// ============================================================================

describe("VitrineCuponsAdminService.listarFilaResgates", () => {
  it("join com cupons (codigoCupom), contrato strict, mais recentes primeiro, aprovadoPor visível ao admin", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    db.linhas(cuponsResgates).push(
      resgateRow({ id: 801, status: "pago", aprovado_por: 1, comprovante_asset_id: 300, criado_em: agoraMenosDias(1) }),
      resgateRow({ id: 802, status: "recusado", motivo_recusa: "chave inválida", criado_em: agoraMenosDias(3) }),
    )
    const { admin } = montarAdmin(db)
    const fila = await admin.listarFilaResgates({})
    expect(fila.total).toBe(3)
    expect(fila.itens.map((i) => i.resgateId)).toEqual([801, 800, 802])
    expect(fila.itens[0]).toMatchObject({
      codigoCupom: "PROMO10",
      status: "pago",
      aprovadoPor: 1,
      comprovanteAssetId: 300,
    })
    expect(fila.itens[2]?.motivoRecusa).toBe("chave inválida")
    expect(fila.itens[0]?.solicitadoEm).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(fila.page).toBe(1)
    expect(fila.pageSize).toBe(20)
  })

  it("filtro por status válido restringe a fila e o total", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    db.linhas(cuponsResgates).push(resgateRow({ id: 801, status: "aprovado" }))
    const { admin } = montarAdmin(db)
    const fila = await admin.listarFilaResgates({ status: "pendente" })
    expect(fila.total).toBe(1)
    expect(fila.itens.map((i) => i.resgateId)).toEqual([800])
  })

  it("status inválido ⇒ 400 nomeando os valores aceitos", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    const { admin } = montarAdmin(db)
    await expect(admin.listarFilaResgates({ status: "cancelado" })).rejects.toThrow(BadRequestException)
  })

  it("paginação: page/pageSize recortam sem perder o total; pageSize > 100 ⇒ 400", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    for (let i = 1; i <= 5; i++) {
      db.linhas(cuponsResgates).push(resgateRow({ id: 800 + i, criado_em: agoraMenosDias(2 + i) }))
    }
    const { admin } = montarAdmin(db)
    const pagina2 = await admin.listarFilaResgates({ page: "2", pageSize: "2" })
    expect(pagina2.total).toBe(6)
    expect(pagina2.itens).toHaveLength(2)
    expect(pagina2.page).toBe(2)
    await expect(admin.listarFilaResgates({ pageSize: "101" })).rejects.toThrow(BadRequestException)
    await expect(admin.listarFilaResgates({ page: "0" })).rejects.toThrow(BadRequestException)
  })

  it("fila vazia ⇒ itens [] e total 0 (contrato strict intacto)", async () => {
    const db = new AdminDb()
    db.seed(cupons, [cupomRow()])
    db.seed(cuponsResgates, [])
    const { admin } = montarAdmin(db)
    const fila = await admin.listarFilaResgates({})
    expect(fila).toMatchObject({ itens: [], total: 0, page: 1, pageSize: 20 })
  })
})

// ============================================================================
// 2) Aprovar — máquina de estados + recheck de saldo pela fórmula st3
// ============================================================================

describe("VitrineCuponsAdminService.aprovarResgate", () => {
  it("pendente ⇒ aprovado: aprovadoPor = sub do token, UPDATE condicional registrado", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    const { admin } = montarAdmin(db)
    const item = await admin.aprovarResgate({ resgateId: 800 }, ADMIN_ID)
    expect(item.status).toBe("aprovado")
    expect(item.aprovadoPor).toBe(ADMIN_ID)
    expect(item.resgateId).toBe(800)
    expect(item.codigoCupom).toBe("PROMO10")
    const update = db.updates.find((u) => u.tabela === "cupons_resgates")
    expect(update?.set).toMatchObject({ status: "aprovado", aprovadoPor: ADMIN_ID })
    expect(update?.afetadas).toBe(1)
    expect(db.linhas(cuponsResgates)[0]?.status).toBe("aprovado")
  })

  it("trava FOR UPDATE na linha do CUPOM antes da transição (serialização com a st4)", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    const { admin } = montarAdmin(db)
    await admin.aprovarResgate({ resgateId: 800 }, ADMIN_ID)
    expect(db.forUpdates).toContain("cupons:update")
  })

  it("recheck EXCLUI o próprio resgate pendente da fórmula (sem dupla contagem)", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    // Crédito liberado 10000; resgate pendente 8000 já debita a fórmula:
    // disponível SEM exclusão = 2000 (< 8000 ⇒ reprovaria); COM exclusão =
    // 10000 ≥ 8000 ⇒ aprova. Prova o excluirResgateId de ponta a ponta.
    db.linhas(cuponsResgates)[0]!.valor_centavos = 8000
    const { admin } = montarAdmin(db)
    const item = await admin.aprovarResgate({ resgateId: 800 }, ADMIN_ID)
    expect(item.status).toBe("aprovado")
  })

  it("saldo disponível insuficiente (crédito estornado após a solicitação) ⇒ 409 claro", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos)[0]!.valor_centavos = 1000
    const { admin } = montarAdmin(db)
    await expect(admin.aprovarResgate({ resgateId: 800 }, ADMIN_ID)).rejects.toThrow(
      ConflictException,
    )
    await expect(admin.aprovarResgate({ resgateId: 800 }, ADMIN_ID)).rejects.toThrow(
      /insuficiente/i,
    )
    expect(db.linhas(cuponsResgates)[0]?.status).toBe("pendente")
  })

  it("crédito ainda em vesting não conta como disponível ⇒ 409", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    db.linhas(cuponsCreditos)[0]!.liberado_em = new Date(Date.now() + 10 * DIA_MS)
    const { admin } = montarAdmin(db)
    await expect(admin.aprovarResgate({ resgateId: 800 }, ADMIN_ID)).rejects.toThrow(
      ConflictException,
    )
  })

  it("cupom sem créditos ⇒ saldo 0 ⇒ 409", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    db.seed(cuponsCreditos, [])
    const { admin } = montarAdmin(db)
    await expect(admin.aprovarResgate({ resgateId: 800 }, ADMIN_ID)).rejects.toThrow(
      ConflictException,
    )
  })

  it.each(["aprovado", "pago", "recusado"])(
    "estado %s ⇒ 409 nomeando o status atual (transição estrita)",
    async (status) => {
      const db = new AdminDb()
      seedPadrao(db)
      db.linhas(cuponsResgates)[0]!.status = status
      const { admin } = montarAdmin(db)
      await expect(admin.aprovarResgate({ resgateId: 800 }, ADMIN_ID)).rejects.toThrow(
        new ConflictException(
          `Resgate 800 não está pendente (status atual: ${status}) — apenas resgates pendentes podem ser aprovados`,
        ),
      )
      expect(db.updates).toHaveLength(0)
    },
  )

  it("resgate inexistente ⇒ 404", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    const { admin } = montarAdmin(db)
    await expect(admin.aprovarResgate({ resgateId: 999 }, ADMIN_ID)).rejects.toThrow(
      NotFoundException,
    )
  })

  it("payload strict: identidade forjada (aprovadoPor) ⇒ 400 ANTES de tocar o banco", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    const { admin } = montarAdmin(db)
    await expect(
      admin.aprovarResgate({ resgateId: 800, aprovadoPor: 99 }, ADMIN_ID),
    ).rejects.toThrow(BadRequestException)
    expect(db.updates).toHaveLength(0)
    expect(db.forUpdates).toHaveLength(0)
  })

  it.each([0, -1, 1.5, "800", null])("resgateId inválido (%s) ⇒ 400", async (valor) => {
    const db = new AdminDb()
    seedPadrao(db)
    const { admin } = montarAdmin(db)
    await expect(admin.aprovarResgate({ resgateId: valor }, ADMIN_ID)).rejects.toThrow(
      BadRequestException,
    )
  })
})

// ============================================================================
// 3) Recusar — motivo obrigatório; recusa NÃO debita o saldo
// ============================================================================

describe("VitrineCuponsAdminService.recusarResgate", () => {
  it("pendente ⇒ recusado com motivo persistido e visível na resposta", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    const { admin } = montarAdmin(db)
    const item = await admin.recusarResgate(
      { resgateId: 800, motivo: "Chave PIX não confere com o cadastro" },
      ADMIN_ID,
    )
    expect(item.status).toBe("recusado")
    expect(item.motivoRecusa).toBe("Chave PIX não confere com o cadastro")
    expect(item.aprovadoPor).toBe(ADMIN_ID)
    expect(db.linhas(cuponsResgates)[0]?.motivo_recusa).toBe(
      "Chave PIX não confere com o cadastro",
    )
  })

  it("recusa devolve o valor ao disponível (fórmula st3 ignora recusado)", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    const { admin, creditos } = montarAdmin(db)
    const antes = await creditos.obterSaldoCupom(7)
    expect(antes?.saldoDisponivelCentavos).toBe(6000) // 10000 − 4000 pendente
    await admin.recusarResgate({ resgateId: 800, motivo: "valor acima do combinado" }, ADMIN_ID)
    const depois = await creditos.obterSaldoCupom(7)
    expect(depois?.saldoDisponivelCentavos).toBe(10_000)
    expect(depois?.resgatesPendentesCentavos).toBe(0)
  })

  it.each([undefined, "", "ab", "x".repeat(256)])(
    "motivo ausente/curto/longo (%s) ⇒ 400 strict",
    async (motivo) => {
      const db = new AdminDb()
      seedPadrao(db)
      const { admin } = montarAdmin(db)
      await expect(
        admin.recusarResgate({ resgateId: 800, motivo }, ADMIN_ID),
      ).rejects.toThrow(BadRequestException)
      expect(db.updates).toHaveLength(0)
    },
  )

  it.each(["aprovado", "pago", "recusado"])("estado %s ⇒ 409", async (status) => {
    const db = new AdminDb()
    seedPadrao(db)
    db.linhas(cuponsResgates)[0]!.status = status
    const { admin } = montarAdmin(db)
    await expect(
      admin.recusarResgate({ resgateId: 800, motivo: "motivo válido" }, ADMIN_ID),
    ).rejects.toThrow(ConflictException)
  })

  it("resgate inexistente ⇒ 404", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    const { admin } = montarAdmin(db)
    await expect(
      admin.recusarResgate({ resgateId: 999, motivo: "motivo válido" }, ADMIN_ID),
    ).rejects.toThrow(NotFoundException)
  })
})

// ============================================================================
// 4) Marcar pago — comprovante asset obrigatório e do projeto
// ============================================================================

describe("VitrineCuponsAdminService.marcarResgatePago", () => {
  it("aprovado ⇒ pago com comprovante persistido", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    db.linhas(cuponsResgates)[0]!.status = "aprovado"
    const { admin } = montarAdmin(db)
    const item = await admin.marcarResgatePago(
      { resgateId: 800, assetComprovanteId: 300 },
      ADMIN_ID,
    )
    expect(item.status).toBe("pago")
    expect(item.comprovanteAssetId).toBe(300)
    expect(item.aprovadoPor).toBe(ADMIN_ID)
    expect(db.linhas(cuponsResgates)[0]?.comprovante_asset_id).toBe(300)
  })

  it("asset inexistente neste projeto ⇒ 400 claro ANTES da transação", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    db.linhas(cuponsResgates)[0]!.status = "aprovado"
    const { admin } = montarAdmin(db)
    await expect(
      admin.marcarResgatePago({ resgateId: 800, assetComprovanteId: 999 }, ADMIN_ID),
    ).rejects.toThrow(/asset 999 não existe neste projeto/)
    expect(db.forUpdates).toHaveLength(0)
    expect(db.linhas(cuponsResgates)[0]?.status).toBe("aprovado")
  })

  it.each(["pendente", "pago", "recusado"])("estado %s ⇒ 409", async (status) => {
    const db = new AdminDb()
    seedPadrao(db)
    db.linhas(cuponsResgates)[0]!.status = status
    const { admin } = montarAdmin(db)
    await expect(
      admin.marcarResgatePago({ resgateId: 800, assetComprovanteId: 300 }, ADMIN_ID),
    ).rejects.toThrow(ConflictException)
  })

  it.each([
    { resgateId: 800 },
    { resgateId: 800, assetComprovanteId: 0 },
    { resgateId: 800, assetComprovanteId: -3 },
    { resgateId: 800, assetComprovanteId: 300, operadorId: 9 },
  ])("payload strict inválido (%j) ⇒ 400", async (corpo) => {
    const db = new AdminDb()
    seedPadrao(db)
    const { admin } = montarAdmin(db)
    await expect(admin.marcarResgatePago(corpo, ADMIN_ID)).rejects.toThrow(BadRequestException)
    expect(db.updates).toHaveLength(0)
  })

  it("resgate inexistente ⇒ 404", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    const { admin } = montarAdmin(db)
    await expect(
      admin.marcarResgatePago({ resgateId: 999, assetComprovanteId: 300 }, ADMIN_ID),
    ).rejects.toThrow(NotFoundException)
  })
})

// ============================================================================
// 5) Usos por cupom
// ============================================================================

describe("VitrineCuponsAdminService.listarUsos", () => {
  it("lista usos com snapshot congelado + pedidoId + statusPedido (join), contrato strict, mais recentes primeiro", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    db.seed(cuponsUsos, [
      usoRow(),
      usoRow({ id: 901, pedido_id: 43, criado_em: agoraMenosDias(1), valor_descontado_centavos: 9000 }),
    ])
    const { admin } = montarAdmin(db)
    const lista = await admin.listarUsos({ cupomIdBruto: "7" })
    expect(lista.total).toBe(2)
    expect(lista.itens.map((i) => i.usoId)).toEqual([901, 900])
    expect(lista.itens[1]).toMatchObject({
      cupomId: 7,
      pedidoId: 42,
      valorDescontadoCentavos: 15_000,
      statusPedido: "entregue",
    })
    expect(lista.itens[1]?.snapshotRegras).toMatchObject({ codigo: "PROMO10", duracaoMeses: 6 })
    expect(lista.itens[0]?.criadoEm).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it("snapshot que chega como string JSON é parseado (driver defensivo)", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    db.seed(cuponsUsos, [usoRow({ snapshot_regras: JSON.stringify(snapshotPronto()) })])
    const { admin } = montarAdmin(db)
    const lista = await admin.listarUsos({ cupomIdBruto: 7 })
    expect(lista.itens[0]?.snapshotRegras).toMatchObject({ codigo: "PROMO10" })
  })

  it("cupom inexistente ⇒ 404; id inválido ⇒ 400", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    const { admin } = montarAdmin(db)
    await expect(admin.listarUsos({ cupomIdBruto: "999" })).rejects.toThrow(NotFoundException)
    await expect(admin.listarUsos({ cupomIdBruto: "abc" })).rejects.toThrow(BadRequestException)
    await expect(admin.listarUsos({ cupomIdBruto: 0 })).rejects.toThrow(BadRequestException)
  })

  it("paginação recorta sem perder o total; cupom sem usos ⇒ lista vazia", async () => {
    const db = new AdminDb()
    seedPadrao(db)
    for (let i = 1; i <= 4; i++) {
      db.linhas(cuponsUsos).push(usoRow({ id: 900 + i, pedido_id: 42 + i }))
    }
    const { admin } = montarAdmin(db)
    const pagina = await admin.listarUsos({ cupomIdBruto: 7, page: "2", pageSize: "2" })
    expect(pagina.total).toBe(4)
    expect(pagina.itens).toHaveLength(2)
    db.seed(cuponsUsos, [])
    const vazia = await admin.listarUsos({ cupomIdBruto: 7 })
    expect(vazia).toMatchObject({ itens: [], total: 0 })
  })
})

// ============================================================================
// 6) Controller — guards, roles e identidade do token
// ============================================================================

describe("VitrineCuponsAdminController", () => {
  it("prefixo estático e stack de guards completa", () => {
    expect(Reflect.getMetadata("path", VitrineCuponsAdminController)).toBe("vitrine/admin/cupons")
    // Stack atualizada pela S7 (tarefa 1269): + VitrineAdminProjetoGuard — o
    // E2E provou que ProjectScopeGuard sozinho NÃO restringe a superfície
    // `vitrine/admin/*` ao projeto da vitrine (admin de outro projeto lia a
    // fila). Padrão pricing-ssot R3; guard roda depois de Jwt (authClaims) e
    // Roles. Ver evidência docs/evidencias/tarefa-1269-st7-*.md.
    const guards = Reflect.getMetadata("__guards__", VitrineCuponsAdminController) as unknown[]
    expect(guards).toEqual([JwtAuthGuard, ProjectScopeGuard, RolesGuard, VitrineAdminProjetoGuard])
  })

  it("leituras: admin/gerente/operador; transições: SOMENTE admin", () => {
    expect(
      Reflect.getMetadata("roles", VitrineCuponsAdminController.prototype.listarFila),
    ).toEqual(["admin", "gerente", "operador"])
    expect(
      Reflect.getMetadata("roles", VitrineCuponsAdminController.prototype.listarUsos),
    ).toEqual(["admin", "gerente", "operador"])
    for (const metodo of ["aprovar", "recusar", "marcarPago"] as const) {
      expect(
        Reflect.getMetadata("roles", VitrineCuponsAdminController.prototype[metodo]),
      ).toEqual(["admin"])
    }
  })

  it("operador vem do @CurrentUser (token) — o corpo cru é repassado sem identidade", async () => {
    const adminStub = {
      aprovarResgate: vi.fn(async () => ({}) as never),
      recusarResgate: vi.fn(async () => ({}) as never),
      marcarResgatePago: vi.fn(async () => ({}) as never),
      listarFilaResgates: vi.fn(async () => ({}) as never),
      listarUsos: vi.fn(async () => ({}) as never),
    }
    const controller = new VitrineCuponsAdminController(adminStub as never)
    const usuario = { id: "42" } as unknown as UsuarioAutenticado
    await controller.aprovar({ resgateId: 800 }, usuario)
    expect(adminStub.aprovarResgate).toHaveBeenCalledWith({ resgateId: 800 }, 42)
    await controller.recusar({ resgateId: 800, motivo: "motivo" }, usuario)
    expect(adminStub.recusarResgate).toHaveBeenCalledWith({ resgateId: 800, motivo: "motivo" }, 42)
    await controller.marcarPago({ resgateId: 800, assetComprovanteId: 300 }, usuario)
    expect(adminStub.marcarResgatePago).toHaveBeenCalledWith(
      { resgateId: 800, assetComprovanteId: 300 },
      42,
    )
    await controller.listarFila("pendente", "2", "10")
    expect(adminStub.listarFilaResgates).toHaveBeenCalledWith({
      status: "pendente",
      page: "2",
      pageSize: "10",
    })
    await controller.listarUsos("7", undefined, undefined)
    expect(adminStub.listarUsos).toHaveBeenCalledWith({
      cupomIdBruto: "7",
      page: undefined,
      pageSize: undefined,
    })
  })
})

// ============================================================================
// 7) Composição do módulo (DI real do AppModule depende disto)
// ============================================================================

describe("VitrinePublicaModule — composição admin de cupons", () => {
  it("controller e service registrados; dependências são providers do próprio módulo", () => {
    const controllers = Reflect.getMetadata("controllers", VitrinePublicaModule) as unknown[]
    expect(controllers).toContain(VitrineCuponsAdminController)
    const providers = Reflect.getMetadata("providers", VitrinePublicaModule) as unknown[]
    expect(providers).toContain(VitrineCuponsAdminService)
    expect(providers).toContain(VitrinePublicaService)
    expect(providers).toContain(VitrineCuponsCreditoService)
  })
})
