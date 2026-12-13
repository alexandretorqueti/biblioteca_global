// @vitest-environment node
/**
 * Testes do VitrineClienteCuponsService + Controller (tarefa 1269/S4 — C6):
 * área do dono de cupons na superfície autenticada `vitrine/cliente/cupons`.
 *
 * Estratégia (paridade com os specs da st2/st3): DbFake autocontido que
 * interpreta as condições drizzle REAIS (eq/in/and + innerJoin por igualdade
 * de colunas) e devolve [{affectedRows}]/[{insertId}] como mysql2. O fake
 * acrescenta a semântica que a st4 exige: `SELECT ... FOR UPDATE` adquire uma
 * trava assíncrona por linha, LIBERADA SOMENTE no fim da transação — assim a
 * corrida de duas solicitações simultâneas é medida de verdade (sem a trava
 * do serviço, os dois txs interleilam no mesmo microtask e os dois inserem).
 *
 * Cobre os critérios de aceite da subtarefa:
 * - identidade SEMPRE do `sub` do token: body forjado com `donoUsuarioId` é
 *   rejeitado (contrato strict) e nunca alcança o serviço;
 * - isolamento entre donos: cupom alheio responde 404 com a MESMA mensagem
 *   de inexistente (sem vazar existência) em saldo/extrato/PIX/resgate;
 * - saldo/extrato SEMPRE derivados dos registros (fórmulas da st3 — recusado
 *   nunca debita; pendente/aprovado/pago debitam; aVencer+proxima corretos);
 * - PUT chave-pix: formato básico validado, `null` remove, UPDATE carrega
 *   dono na condição, alheio 404 e nada é escrito;
 * - POST resgates: exige PIX (400 claro), valor ≤ disponível re-check DENTRO
 *   da transação, cria pendente, 2 concorrentes não excedem o disponível;
 * - GET resgates: comprovante apenas quando pago, motivo apenas quando
 *   recusado, aprovadoPor nunca exposto ao dono, ordenação recentes→antigos.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  BadRequestException,
  Logger,
  NotFoundException,
} from "@nestjs/common"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import {
  cupons,
  cuponsCreditos,
  cuponsResgates,
  cuponsUsos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { VitrineCupomResgateSolicitacao } from "@biblioteca-global/shared"
import type { EnvService } from "../../../config/env.service"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import { VitrinePublicaService } from "../../vitrine-publica/vitrine-publica.service"
import { VitrineCuponsService } from "../../vitrine-publica/vitrine-cupons.service"
import { VitrineCuponsCreditoService } from "../../vitrine-publica/vitrine-cupons-credito.service"
import { VitrineClienteCuponsController } from "../vitrine-cliente-cupons.controller"
import { VitrineClienteCuponsService } from "../vitrine-cliente-cupons.service"

type Registro = Record<string, unknown>

const DIA_MS = 86_400_000
const AGORA = new Date()

// ============================================================================
// Interpretação das condições drizzle (eq/and/in) — mesmo padrão dos st2/st3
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
  | { kind: "eq"; coluna: string; valor: unknown; col?: Column }
  | { kind: "in"; coluna: string; valores: unknown[]; col?: Column }

function extrairConds(cond: unknown): Cond[] {
  const chunks = achatar(cond)
  const conds: Cond[] = []
  for (let i = 0; i < chunks.length; i++) {
    const a = chunks[i]!
    if (a.tipo !== "coluna") continue
    const b = chunks[i + 1]
    if (b?.tipo === "igual" && chunks[i + 2]?.tipo === "param") {
      conds.push({ kind: "eq", coluna: a.nome!, valor: chunks[i + 2]!.valor, col: a.col })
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
        conds.push({ kind: "in", coluna: a.nome!, valores, col: a.col })
        i = j - 1
      }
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
// DB fake multi-tabela com FOR UPDATE transacional (trava por linha liberada
// apenas no commit/rollback — é isso que torna o teste de corrida real)
// ============================================================================

class FakeDb {
  private tabelas = new Map<string, Registro[]>()
  private mapas = new Map<string, Map<string, string>>()
  private proximoId = 1000
  private filasLock = new Map<string, Promise<void>>()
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

  /**
   * `liberdades` presente ⇒ cadeia dentro de transação: `.for("update")`
   * adquire a trava da linha e o registro de liberação só é devolvido quando
   * a transação termina (commit ou rollback).
   */
  build(liberdades?: Array<() => void>): unknown {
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
          /** WHERE pode mirar coluna da tabela JOINED (ex.: cupons.dono_usuario_id). */
          const casaCombinacao = (cond: unknown, c: Combinacao): boolean => {
            for (const k of extrairConds(cond)) {
              const alvo =
                k.col && getTableName(k.col.table as never) !== nome
                  ? c.joins.get(getTableName(k.col.table as never))?.[k.col.name]
                  : c.principal[k.coluna]
              const casa =
                k.kind === "eq"
                  ? igual(alvo, k.valor)
                  : k.valores.some((v) => igual(alvo, v))
              if (!casa) return false
            }
            return true
          }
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
            return combinacoes.filter((c) => filtros.every((cond) => casaCombinacao(cond, c)))
          }
          const executar = (limite?: number): Promise<Registro[]> => {
            const linhas = combinar()
            const recortadas = limite === undefined ? linhas : linhas.slice(0, limite)
            return Promise.resolve(
              recortadas.map((c) => projetar(proj, nome, c.principal, c.joins)),
            )
          }
          const adquirirTrava = (): Promise<Registro[]> => {
            if (!liberdades) return executar()
            const ids = filtros
              .flatMap((f) => extrairConds(f))
              .filter((c): c is { kind: "eq"; coluna: string; valor: unknown } => c.kind === "eq")
              .filter((c) => c.coluna === "id")
              .map((c) => Number(c.valor))
            const chave = `${nome}:${ids.join(",") || "*"}`
            const anterior = this.filasLock.get(chave) ?? Promise.resolve()
            let liberar!: () => void
            const atual = new Promise<void>((res) => {
              liberar = res
            })
            this.filasLock.set(
              chave,
              anterior.then(() => atual),
            )
            return anterior.then(() => {
              liberdades!.push(liberar)
              return executar()
            })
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
            for: () => adquirirTrava(),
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
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        const liberdades: Array<() => void> = []
        const tx = this.build(liberdades)
        try {
          return await fn(tx)
        } finally {
          for (const liberar of liberdades.reverse()) liberar()
        }
      },
    }
  }
}

// ============================================================================
// Seeds canônicos (linhas com nomes de COLUNA, como mysql2 devolve)
// ============================================================================

const CHAVE_PIX = "dono" + "@exemplo.test"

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
  criado_em: new Date(AGORA.getTime() - 30 * DIA_MS),
  ...over,
})

const creditoRow = (over: Registro = {}): Registro => ({
  id: 500,
  cupom_id: 7,
  pedido_id: 42,
  tipo: "setup",
  mes_referencia: null,
  valor_centavos: 10_000,
  status: "ativo",
  origem: "venda",
  criado_em: new Date(AGORA.getTime() - 2 * DIA_MS),
  liberado_em: new Date(AGORA.getTime() - DIA_MS),
  motivo_cancelamento: null,
  ...over,
})

const resgateRow = (over: Registro = {}): Registro => ({
  id: 800,
  cupom_id: 7,
  valor_centavos: 1_000,
  status: "pendente",
  criado_em: new Date(AGORA.getTime() - DIA_MS),
  em_atualizacao: new Date(AGORA.getTime() - DIA_MS),
  aprovado_por: null,
  comprovante_asset_id: null,
  motivo_recusa: null,
  ...over,
})

function montar(opts: { seedDb?: FakeDb } = {}) {
  const db = opts.seedDb ?? new FakeDb()
  const vitrineStub = { obterDbProjeto: async () => db.build() }
  const env = { vitrineCupomVestingDias: 30 }
  // A st3 é a autoridade das fórmulas — o serviço da área do dono consome o
  // service REAL de créditos sobre o mesmo fake (cuponsService não é tocado
  // nos caminhos de leitura/solicitação desta subtarefa).
  const creditos = new VitrineCuponsCreditoService(
    vitrineStub as unknown as VitrinePublicaService,
    env as unknown as EnvService,
    undefined as unknown as VitrineCuponsService,
  )
  const service = new VitrineClienteCuponsService(
    vitrineStub as unknown as VitrinePublicaService,
    creditos,
  )
  return { db, service, vitrineStub }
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
// GET /vitrine/cliente/cupons
// ============================================================================

describe("VitrineClienteCuponsService.listarMeusCupons", () => {
  it("retorna SOMENTE cupons do dono com usos e saldos derivados dos registros", async () => {
    const { db, service } = montar()
    db.seed(cupons, [
      cupomRow({ chave_pix: CHAVE_PIX }),
      cupomRow({ id: 8, codigo: "OUTRO", dono_usuario_id: 6 }),
    ])
    db.seed(cuponsUsos, [
      { id: 900, cupom_id: 7 },
      { id: 901, cupom_id: 7 },
      { id: 902, cupom_id: 8 },
    ])
    db.seed(cuponsCreditos, [
      creditoRow({ id: 500 }),
      creditoRow({ id: 501, valor_centavos: 5_000, liberado_em: new Date(AGORA.getTime() + DIA_MS) }),
    ])
    db.seed(cuponsResgates, [resgateRow({ id: 800, status: "pago", valor_centavos: 3_000 })])

    const res = await service.listarMeusCupons(5)
    expect(res.total).toBe(1)
    const item = res.itens[0]!
    expect(item.cupomId).toBe(7)
    expect(item.codigo).toBe("PROMO10")
    expect(item.chavePix).toBe(CHAVE_PIX)
    expect(item.usosCount).toBe(2) // derivado de cupons_usos, não materializado
    expect(item.saldoDisponivelCentavos).toBe(7_000) // 10k liberados − 3k pagos
    expect(item.saldoTotalCentavos).toBe(12_000) // (10k+5k ativos) − 3k
    expect(item.criadoEm).toBe(new Date(AGORA.getTime() - 30 * DIA_MS).toISOString())
  })

  it("dono sem cupons responde lista vazia (sem erro)", async () => {
    const { service } = montar()
    await expect(service.listarMeusCupons(5)).resolves.toEqual({ itens: [], total: 0 })
  })
})

// ============================================================================
// GET /vitrine/cliente/cupons/saldo
// ============================================================================

describe("VitrineClienteCuponsService.obterSaldo", () => {
  it("deriva disponível/total/aVencer/pendentes do ledger; recusado NÃO debita", async () => {
    const { db, service } = montar()
    db.seed(cupons, [cupomRow({ chave_pix: CHAVE_PIX })])
    db.seed(cuponsCreditos, [
      creditoRow({ id: 500, valor_centavos: 10_000 }),
      creditoRow({
        id: 501,
        tipo: "mensalidade",
        mes_referencia: 2,
        valor_centavos: 4_000,
        liberado_em: new Date(AGORA.getTime() + 10 * DIA_MS),
      }),
    ])
    db.seed(cuponsResgates, [
      resgateRow({ id: 800, status: "pendente", valor_centavos: 2_000 }),
      resgateRow({ id: 801, status: "recusado", valor_centavos: 1_000 }),
    ])
    const saldo = await service.obterSaldo(5, "7")
    expect(saldo).toEqual({
      cupomId: 7,
      codigoCupom: "PROMO10",
      saldoTotalCentavos: 12_000, // 14k ativos − 2k pendente (recusado fora)
      saldoDisponivelCentavos: 8_000, // 10k liberados − 2k
      saldoAVencerCentavos: 4_000,
      resgatesPendentesCentavos: 2_000,
      proximaLiberacaoEm: new Date(AGORA.getTime() + 10 * DIA_MS).toISOString(),
      chavePix: CHAVE_PIX,
    })
  })

  it("cupom ALHEIO responde 404 com a mesma mensagem de inexistente (sem vazar)", async () => {
    const { db, service } = montar()
    db.seed(cupons, [cupomRow({ dono_usuario_id: 6 })])
    await expect(service.obterSaldo(5, "7")).rejects.toThrow(NotFoundException)
    await expect(service.obterSaldo(5, "7")).rejects.toThrow("Cupom não encontrado")
    await expect(service.obterSaldo(5, "999")).rejects.toThrow("Cupom não encontrado")
    await expect(service.obterSaldo(5, "abc")).rejects.toThrow("Cupom não encontrado")
  })
})

// ============================================================================
// GET /vitrine/cliente/cupons/extrato
// ============================================================================

describe("VitrineClienteCuponsService.listarExtrato", () => {
  function seedExtrato(db: FakeDb): void {
    db.seed(cupons, [
      cupomRow(),
      cupomRow({ id: 9, codigo: "SEGUNDO" }),
      cupomRow({ id: 8, codigo: "ALHEIO", dono_usuario_id: 6 }),
    ])
    db.seed(cuponsCreditos, [
      creditoRow({ id: 500, criado_em: new Date(AGORA.getTime() - 3 * DIA_MS) }),
      creditoRow({
        id: 501,
        cupom_id: 7,
        tipo: "mensalidade",
        mes_referencia: 1,
        valor_centavos: 5_000,
        criado_em: new Date(AGORA.getTime() - 2 * DIA_MS),
      }),
      creditoRow({
        id: 502,
        cupom_id: 9,
        valor_centavos: 2_500,
        criado_em: new Date(AGORA.getTime() - DIA_MS),
      }),
      creditoRow({ id: 503, cupom_id: 8, criado_em: new Date(AGORA.getTime() - DIA_MS) }),
    ])
    db.seed(cuponsResgates, [])
  }

  it("une lançamentos dos cupons do dono (recentes→antigos) com paginação server-side", async () => {
    const { db, service } = montar()
    seedExtrato(db)
    const res = await service.listarExtrato(5, {})
    expect(res.total).toBe(3) // 503 é de cupom alheio — nunca aparece
    expect(res.page).toBe(1)
    expect(res.pageSize).toBe(20)
    expect(res.itens.map((i) => i.creditoId)).toEqual([502, 501, 500])
    const primeiro = res.itens[0]!
    expect(primeiro.pedidoId).toBe(42) // venda geradora
    expect(primeiro.tipo).toBe("setup")
    expect(primeiro.liberadoEm).toBe(new Date(AGORA.getTime() - DIA_MS).toISOString())
    const pagina2 = await service.listarExtrato(5, { page: "2", pageSize: "2" })
    expect(pagina2.total).toBe(3)
    expect(pagina2.itens.map((i) => i.creditoId)).toEqual([500])
  })

  it("cupomId restringe ao cupom; alheio é 404; status cancelado mostra o motivo", async () => {
    const { db, service } = montar()
    seedExtrato(db)
    db.seed(cuponsCreditos, [
      ...db.linhas(cuponsCreditos),
      creditoRow({
        id: 510,
        status: "cancelado",
        motivo_cancelamento: "Estorno da venda 42",
        criado_em: new Date(AGORA.getTime() - 4 * DIA_MS),
      }),
    ])
    const soSete = await service.listarExtrato(5, { cupomId: "7" })
    expect(soSete.itens.map((i) => i.creditoId)).toEqual([501, 500, 510])
    await expect(service.listarExtrato(5, { cupomId: "8" })).rejects.toThrow(NotFoundException)
    const cancelados = await service.listarExtrato(5, { status: "cancelado" })
    expect(cancelados.itens.map((i) => i.creditoId)).toEqual([510])
    expect(cancelados.itens[0]!.motivoCancelamento).toBe("Estorno da venda 42")
  })

  it("valores inválidos de paginação/status respondem 400 claro ANTES de tocar dados", async () => {
    const { service } = montar()
    await expect(service.listarExtrato(5, { page: "zero" })).rejects.toThrow(BadRequestException)
    await expect(service.listarExtrato(5, { pageSize: "0" })).rejects.toThrow(BadRequestException)
    await expect(service.listarExtrato(5, { pageSize: "101" })).rejects.toThrow(BadRequestException)
    await expect(service.listarExtrato(5, { status: "qualquer" })).rejects.toThrow(
      'status deve ser "ativo" ou "cancelado"',
    )
  })
})

// ============================================================================
// PUT /vitrine/cliente/cupons/:id/chave-pix
// ============================================================================

describe("VitrineClienteCuponsService.atualizarChavePix", () => {
  it("persiste chave válida, responde o item atualizado e mantém derivadas", async () => {
    const { db, service } = montar()
    db.seed(cupons, [cupomRow()])
    db.seed(cuponsUsos, [{ id: 900, cupom_id: 7 }])
    db.seed(cuponsCreditos, [creditoRow()])
    const item = await service.atualizarChavePix(5, "7", { chavePix: CHAVE_PIX })
    expect(item.chavePix).toBe(CHAVE_PIX)
    expect(item.usosCount).toBe(1)
    expect(item.saldoDisponivelCentavos).toBe(10_000)
    expect(db.linhas(cupons)[0]!.chave_pix).toBe(CHAVE_PIX)
  })

  it("`null` remove a chave cadastrada", async () => {
    const { db, service } = montar()
    db.seed(cupons, [cupomRow({ chave_pix: CHAVE_PIX })])
    const item = await service.atualizarChavePix(5, "7", { chavePix: null })
    expect(item.chavePix).toBeNull()
    expect(db.linhas(cupons)[0]!.chave_pix).toBeNull()
  })

  it("formato inválido e campos extras são 400 claro (strict) — nada é escrito", async () => {
    const { db, service } = montar()
    db.seed(cupons, [cupomRow()])
    await expect(service.atualizarChavePix(5, "7", { chavePix: "chave errada!!" })).rejects.toThrow(
      BadRequestException,
    )
    await expect(
      service.atualizarChavePix(5, "7", { chavePix: CHAVE_PIX, donoUsuarioId: 999 }),
    ).rejects.toThrow(BadRequestException)
    expect(db.linhas(cupons)[0]!.chave_pix).toBeNull()
    expect(db.updates).toHaveLength(0)
  })

  it("cupom alheio é 404 sem vazar existência e sem escrever", async () => {
    const { db, service } = montar()
    db.seed(cupons, [cupomRow({ dono_usuario_id: 6 })])
    await expect(service.atualizarChavePix(5, "7", { chavePix: CHAVE_PIX })).rejects.toThrow(
      "Cupom não encontrado",
    )
    expect(db.updates).toHaveLength(0)
  })
})

// ============================================================================
// POST /vitrine/cliente/cupons/resgates
// ============================================================================

describe("VitrineClienteCuponsService.solicitarResgate", () => {
  const seedSaldo = (db: FakeDb, over: Registro = {}): void => {
    db.seed(cupons, [cupomRow({ chave_pix: CHAVE_PIX, ...over })])
    db.seed(cuponsCreditos, [creditoRow({ valor_centavos: 10_000 })])
    db.seed(cuponsResgates, [])
  }

  it("sem chave PIX cadastrada responde 400 claro e NÃO insere", async () => {
    const { db, service } = montar()
    seedSaldo(db, { chave_pix: "   " })
    await expect(
      service.solicitarResgate(5, { cupomId: 7, valorCentavos: 1_000 }),
    ).rejects.toThrow("Cadastre a chave PIX do cupom antes de solicitar resgate")
    expect(db.linhas(cuponsResgates)).toHaveLength(0)
  })

  it("valor acima do disponível no momento é recusado com 400 e NÃO insere", async () => {
    const { db, service } = montar()
    seedSaldo(db)
    db.seed(cuponsResgates, [resgateRow({ id: 800, status: "pago", valor_centavos: 8_000 })])
    await expect(
      service.solicitarResgate(5, { cupomId: 7, valorCentavos: 3_000 }),
    ).rejects.toThrow("Valor do resgate excede o saldo disponível (2000 centavos)")
    expect(db.linhas(cuponsResgates)).toHaveLength(1)
  })

  it("válida cria pendente com carimbo do serviço e devolve o item do contrato", async () => {
    const { db, service } = montar()
    seedSaldo(db)
    const item = await service.solicitarResgate(5, { cupomId: 7, valorCentavos: 4_000 })
    expect(item).toMatchObject({
      cupomId: 7,
      codigoCupom: "PROMO10",
      valorCentavos: 4_000,
      status: "pendente",
      aprovadoPor: null,
      comprovanteAssetId: null,
      motivoRecusa: null,
    })
    expect(Number.isInteger(item.resgateId)).toBe(true)
    expect(new Date(item.solicitadoEm).getTime()).toBeGreaterThan(0)
    const linha = db.linhas(cuponsResgates).at(-1)!
    expect(linha).toMatchObject({
      cupom_id: 7,
      valor_centavos: 4_000,
      status: "pendente",
    })
  })

  it("CORRIDA: duas solicitações simultâneas do saldo cheio — só uma passa (FOR UPDATE)", async () => {
    const { db, service } = montar()
    seedSaldo(db)
    const resultados = await Promise.allSettled([
      service.solicitarResgate(5, { cupomId: 7, valorCentavos: 10_000 }),
      service.solicitarResgate(5, { cupomId: 7, valorCentavos: 10_000 }),
    ])
    const ok = resultados.filter((r) => r.status === "fulfilled")
    const fail = resultados.filter(
      (r) => r.status === "rejected" && r.reason instanceof BadRequestException,
    )
    expect(ok).toHaveLength(1)
    expect(fail).toHaveLength(1)
    expect(db.linhas(cuponsResgates)).toHaveLength(1) // soma == disponível, nunca acima
  })

  it("resgates recusados NÃO debitam: saldo cheio segue resgatável", async () => {
    const { db, service } = montar()
    seedSaldo(db)
    db.seed(cuponsResgates, [resgateRow({ id: 800, status: "recusado", valor_centavos: 9_000 })])
    const item = await service.solicitarResgate(5, { cupomId: 7, valorCentavos: 10_000 })
    expect(item.status).toBe("pendente")
    expect(db.linhas(cuponsResgates)).toHaveLength(2)
  })

  it("payload forjado (identidade/status/extras) e valor malformado: 400 antes do banco", async () => {
    const { db, service } = montar()
    seedSaldo(db)
    const forjados: unknown[] = [
      { cupomId: 7, valorCentavos: 1_000, donoUsuarioId: 999 },
      { cupomId: 7, valorCentavos: 1_000, status: "pago" },
      { cupomId: 7, valorCentavos: 0 },
      { cupomId: 7, valorCentavos: 1500.5 },
      { cupomId: 7, valorCentavos: "1000" },
      { cupomId: 0, valorCentavos: 1_000 },
    ]
    for (const corpo of forjados) {
      await expect(service.solicitarResgate(5, corpo)).rejects.toThrow(BadRequestException)
    }
    expect(db.linhas(cuponsResgates)).toHaveLength(0)
  })

  it("cupom alheio é 404 sem inserir e sem confirmar que existe", async () => {
    const { db, service } = montar()
    seedSaldo(db, { dono_usuario_id: 6 })
    await expect(
      service.solicitarResgate(5, { cupomId: 7, valorCentavos: 1_000 }),
    ).rejects.toThrow("Cupom não encontrado")
    expect(db.linhas(cuponsResgates)).toHaveLength(0)
  })
})

// ============================================================================
// GET /vitrine/cliente/cupons/resgates
// ============================================================================

describe("VitrineClienteCuponsService.listarMeusResgates", () => {
  it("histórico do dono: comprovante só quando pago, motivo só quando recusado, aprovadoPor nunca", async () => {
    const { db, service } = montar()
    db.seed(cupons, [
      cupomRow(),
      cupomRow({ id: 8, codigo: "ALHEIO", dono_usuario_id: 6 }),
    ])
    db.seed(cuponsResgates, [
      resgateRow({
        id: 800,
        status: "pago",
        valor_centavos: 3_000,
        aprovado_por: 1,
        comprovante_asset_id: 77,
        criado_em: new Date(AGORA.getTime() - DIA_MS),
      }),
      resgateRow({
        id: 801,
        status: "recusado",
        valor_centavos: 2_000,
        motivo_recusa: "Chave PIX divergente",
        criado_em: new Date(AGORA.getTime() - 2 * DIA_MS),
      }),
      resgateRow({
        id: 802,
        status: "aprovado",
        valor_centavos: 1_000,
        aprovado_por: 1,
        // dados fora de fase não vazam: aprovado ainda sem comprovante oficial
        comprovante_asset_id: 88,
        criado_em: new Date(AGORA.getTime() - 3 * DIA_MS),
      }),
      resgateRow({
        id: 803,
        cupom_id: 8,
        status: "pago",
        comprovante_asset_id: 99,
        criado_em: new Date(AGORA.getTime() - DIA_MS),
      }),
    ])
    const res = await service.listarMeusResgates(5)
    expect(res.total).toBe(3) // 803 é de cupom alheio
    expect(res.itens.map((i) => i.resgateId)).toEqual([800, 801, 802]) // recentes → antigos
    const pago = res.itens.find((i) => i.resgateId === 800)!
    expect(pago.comprovanteAssetId).toBe(77)
    expect(pago.aprovadoPor).toBeNull() // admin nunca exposto ao dono
    expect(pago.codigoCupom).toBe("PROMO10")
    const recusado = res.itens.find((i) => i.resgateId === 801)!
    expect(recusado.motivoRecusa).toBe("Chave PIX divergente")
    expect(recusado.comprovanteAssetId).toBeNull()
    const aprovado = res.itens.find((i) => i.resgateId === 802)!
    expect(aprovado.comprovanteAssetId).toBeNull()
    expect(aprovado.motivoRecusa).toBeNull()
  })

  it("dono sem resgates responde histórico vazio", async () => {
    const { db, service } = montar()
    db.seed(cupons, [cupomRow()])
    db.seed(cuponsResgates, [])
    await expect(service.listarMeusResgates(5)).resolves.toEqual({ itens: [], total: 0 })
  })
})

// ============================================================================
// Controller — identidade do token e composição de guards
// ============================================================================

describe("VitrineClienteCuponsController", () => {
  it("usa JwtAuthGuard + ProjectScopeGuard (sem RolesGuard) na rota do dono", () => {
    const guards = (Reflect.getMetadata("__guards__", VitrineClienteCuponsController) ??
      []) as unknown[]
    expect(guards).toEqual([JwtAuthGuard, ProjectScopeGuard])
  })

  it("usuarioId vem do authClaims.sub do token; body com dono forjado NÃO tem caminho", async () => {
    const chamadas: unknown[][] = []
    const serviceStub = {
      listarMeusCupons: async (usuarioId: number) => {
        chamadas.push(["listar", usuarioId])
        return { itens: [], total: 0 }
      },
      obterSaldo: async (usuarioId: number, bruto: unknown) => {
        chamadas.push(["saldo", usuarioId, bruto])
        return {} as never
      },
      listarExtrato: async (usuarioId: number, query: unknown) => {
        chamadas.push(["extrato", usuarioId, query])
        return { itens: [], total: 0, page: 1, pageSize: 20 }
      },
      listarMeusResgates: async (usuarioId: number) => {
        chamadas.push(["resgates-get", usuarioId])
        return { itens: [], total: 0 }
      },
      solicitarResgate: async (usuarioId: number, corpo: unknown) => {
        chamadas.push(["resgates-post", usuarioId, corpo])
        return {} as never
      },
      atualizarChavePix: async (usuarioId: number, id: unknown, corpo: unknown) => {
        chamadas.push(["pix", usuarioId, id, corpo])
        return {} as never
      },
    }
    const controller = new VitrineClienteCuponsController(
      serviceStub as unknown as VitrineClienteCuponsService,
    )
    const request = { authClaims: { sub: 5 } } as never
    await controller.listarMeusCupons(request)
    await controller.obterSaldo(request, "7")
    const corpoForjado: VitrineCupomResgateSolicitacao & { donoUsuarioId: number } = {
      cupomId: 7,
      valorCentavos: 1_000,
      donoUsuarioId: 999,
    }
    await controller.solicitarResgate(request, corpoForjado)
    await controller.atualizarChavePix(request, "7", { chavePix: CHAVE_PIX })
    expect(chamadas[0]).toEqual(["listar", 5])
    expect(chamadas[1]).toEqual(["saldo", 5, "7"])
    // o sub do token é o usuário entregue — o 999 do body jamais vira identidade
    expect(chamadas[2]).toEqual(["resgates-post", 5, corpoForjado])
    expect(chamadas[3]).toEqual(["pix", 5, "7", { chavePix: CHAVE_PIX }])
  })

  it("token sem sub responde 400 antes de tocar o serviço", () => {
    const serviceStub = { listarMeusCupons: vi.fn() }
    const controller = new VitrineClienteCuponsController(
      serviceStub as unknown as VitrineClienteCuponsService,
    )
    expect(() => controller.listarMeusCupons({} as never)).toThrow(BadRequestException)
    expect(serviceStub.listarMeusCupons).not.toHaveBeenCalled()
  })
})
