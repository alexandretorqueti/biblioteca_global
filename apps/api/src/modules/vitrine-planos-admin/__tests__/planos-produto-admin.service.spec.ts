// @vitest-environment node
/**
 * Unit tests da superfície admin do pricing single-source (pricing-ssot R3,
 * subtarefa 3) — padrão de db fake interpretador do `vitrine-publica.service.spec.ts`:
 * o fake achatas os `queryChunks` das queries drizzle reais que o service
 * constrói (eq/inArray/and/innerJoin/orderBy/limit) e aplica sobre linhas em
 * memória indexadas por nome SQL de coluna. Sem MySQL, provam as guardas do
 * critério de aceite:
 * - NUNCA cria slug duplicado (pré-checagem + colisão 1062 do insert);
 * - NUNCA apaga plano referenciado por assinatura viva ou pedido vivo da
 *   vitrine (inclusive `entregue` — o plano do cliente continua referenciado);
 * - renomear slug com vínculo ativo na vitrine é bloqueado;
 * - vínculo exige slug existente no core; null desvincula;
 * - escopo: token de projeto que não é o da vitrine ⇒ 403;
 * - payload fora do contrato Zod ⇒ 400 (e defaults aplicados no criar).
 */
import { beforeEach, describe, expect, it } from "vitest"
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common"
import { Column, Param, SQL, getTableName } from "drizzle-orm"
import type { CoreDb } from "../../../database/database.module"
import type { ProjetoDb } from "../../crud/project-db.factory"
import type { VitrinePublicaService } from "../../vitrine-publica/vitrine-publica.service"
import { PlanosProdutoAdminService } from "../planos-produto-admin.service"

const PROJETO_VITRINE = 640

type Registro = Record<string, unknown>
interface Loja {
  planos_produto: Registro[]
  assinaturas: Registro[]
  pedidos: Registro[]
  planos: Registro[]
}

// ============================================================================
// Fake drizzle-like: interpreta os SQL reais construídos pelo service
// ============================================================================

type Token =
  | { kind: "col"; col: Column }
  | { kind: "param"; valor: unknown }
  | { kind: "texto"; valor: string }

function achatar(node: unknown): Token[] {
  if (node == null) return []
  if (node instanceof Column) return [{ kind: "col", col: node }]
  if (node instanceof Param) return [{ kind: "param", valor: (node as { value: unknown }).value }]
  // inArray embute os valores como ARRAY bruto de Params nos queryChunks.
  if (Array.isArray(node)) return node.flatMap(achatar)
  const bruto = node as { queryChunks?: unknown[]; value?: unknown }
  if (Array.isArray(bruto.queryChunks)) return bruto.queryChunks.flatMap(achatar)
  // StringChunk: `value` é string[] (ex.: [" = "], [" ASC"]).
  if (Array.isArray(bruto.value)) {
    const texto = bruto.value.filter((p): p is string => typeof p === "string").join("")
    return texto.trim() === "" ? [] : [{ kind: "texto", valor: texto.trim() }]
  }
  if (typeof bruto.value === "string") return [{ kind: "texto", valor: bruto.value.trim() }]
  if (node instanceof SQL) return [] // SQL sem chunks reconhecíveis: ignora
  return []
}

interface Predicado {
  tipo: "eq" | "in"
  tabela: string
  coluna: string
  valores: unknown[]
  /** eq colunas×colunas (join ON): [tabelaEsq, colunaEsq, tabelaDir, colunaDir] */
  parColuna?: [string, string]
}

/** Extrai predicados lineares da sequência de tokens (eq / in / AND). */
function predicados(tokens: Token[]): Predicado[] {
  const out: Predicado[] = []
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (tok.kind !== "col") continue
    const tabela = getTableName(tok.col.table as never)
    const proximo = tokens[i + 1]
    if (proximo?.kind !== "texto") continue
    if (proximo.valor.includes("=")) {
      const alvo = tokens[i + 2]
      if (alvo?.kind === "col") {
        out.push({
          tipo: "eq",
          tabela,
          coluna: tok.col.name,
          valores: [],
          parColuna: [getTableName(alvo.col.table as never), alvo.col.name],
        })
        i += 2
      } else if (alvo?.kind === "param") {
        out.push({ tipo: "eq", tabela, coluna: tok.col.name, valores: [alvo.valor] })
        i += 2
      }
    } else if (proximo.valor.toLowerCase().includes("in")) {
      const valores: unknown[] = []
      let j = i + 2
      // inArray emite [col, " in (", p1, ", ", p2, ..., ")"] — separadores
      // textuais NAO param a coleta; para só na próxima coluna.
      while (j < tokens.length && tokens[j]!.kind !== "col") {
        if (tokens[j]!.kind === "param") valores.push((tokens[j] as { valor: unknown }).valor)
        j++
      }
      out.push({ tipo: "in", tabela, coluna: tok.col.name, valores })
      i = j - 1
    }
  }
  return out
}

function igual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  const na = Number(a)
  const nb = Number(b)
  if (!Number.isNaN(na) && !Number.isNaN(nb) && a !== null && b !== null && a !== "" && b !== "") {
    return na === nb
  }
  if (typeof a === "boolean" || typeof b === "boolean") {
    return (a === true || a === 1 || a === "1") === (b === true || b === 1 || b === "1")
  }
  return false
}

interface LinhaComposta {
  /** registros por nome SQL de tabela participante da query */
  porTabela: Record<string, Registro>
}

function bate(preds: Predicado[], linha: LinhaComposta): boolean {
  for (const p of preds) {
    const reg = linha.porTabela[p.tabela]
    if (!reg) return false
    const valor = reg[p.coluna]
    if (p.parColuna) {
      const [t2, c2] = p.parColuna
      const outro = linha.porTabela[t2]
      if (!outro || !igual(valor, outro[c2])) return false
    } else if (p.tipo === "eq") {
      if (!igual(valor, p.valores[0])) return false
    } else if (!p.valores.some((v) => igual(valor, v))) {
      return false
    }
  }
  return true
}

/** chave SQL da coluna de `table` dado o nome de propriedade (do set/values). */
function nomeColuna(table: object, chave: string): string {
  const col = (table as Record<string, unknown>)[chave]
  return col instanceof Column ? col.name : chave
}

class Builder {
  private whereSql: SQL | null = null
  private limite: number | null = null
  private ordem: Column[] = []
  private join: { tabela: string; on: Predicado[] } | null = null

  constructor(
    private readonly loja: Loja,
    private readonly origem: object,
    private readonly proj: Record<string, Column> | undefined,
  ) {}

  from(table: object): this {
    void table
    return this
  }

  innerJoin(table: object, on: SQL): this {
    this.join = { tabela: getTableName(table as never), on: predicados(achatar(on)) }
    return this
  }

  where(cond: SQL | undefined): this {
    if (cond) this.whereSql = cond
    return this
  }

  orderBy(...cols: Column[]): this {
    this.ordem = cols.filter((c): c is Column => c instanceof Column)
    return this
  }

  limit(n: number): this {
    this.limite = n
    return this
  }

  then<R = unknown>(resolve: (v: R[]) => unknown, reject?: (e: unknown) => unknown): void {
    try {
      resolve(this.executa() as R[])
    } catch (e) {
      if (reject) reject(e)
      else throw e
    }
  }

  private base(): LinhaComposta[] {
    const tOrigem = getTableName(this.origem as never)
    const linhas = this.loja[tOrigem as keyof Loja].map((r) => ({ porTabela: { [tOrigem]: r } }))
    if (!this.join) return linhas
    const dir: LinhaComposta[] = this.loja[this.join.tabela as keyof Loja].map((r) => ({
      porTabela: { [this.join!.tabela]: r },
    }))
    const out: LinhaComposta[] = []
    for (const esq of linhas) {
      for (const d of dir) {
        const mesclada: LinhaComposta = { porTabela: { ...esq.porTabela, ...d.porTabela } }
        if (bate(this.join.on, mesclada)) out.push(mesclada)
      }
    }
    return out
  }

  private executa(): Registro[] {
    let linhas = this.base()
    const preds = this.whereSql ? predicados(achatar(this.whereSql)) : []
    if (preds.length > 0) linhas = linhas.filter((l) => bate(preds, l))
    const tPrimaria = getTableName(this.origem as never)
    for (const col of this.ordem) {
      linhas = [...linhas].sort((a, b) => {
        const tabela = getTableName(col.table as never)
        const va = a.porTabela[tabela]?.[col.name]
        const vb = b.porTabela[tabela]?.[col.name]
        return String(va ?? "").localeCompare(String(vb ?? ""))
      })
    }
    if (this.limite !== null) linhas = linhas.slice(0, this.limite)
    const proj = this.proj
    if (!proj) return linhas.map((l) => ({ ...l.porTabela[tPrimaria] }))
    return linhas.map((l) => {
      const saida: Registro = {}
      for (const [alias, col] of Object.entries(proj)) {
        const tabela = getTableName(col.table as never)
        saida[alias] = l.porTabela[tabela]?.[col.name] ?? null
      }
      return saida
    })
  }
}

interface FakeDbOpcoes {
  /** força falha no insert (colisão de UNIQUE 1062) */
  erroInsert?: unknown
  /** sequência de insertId (default: max(id)+1) */
  autoId?: boolean
}

function montarDb(loja: Loja, opcoes: FakeDbOpcoes = {}) {
  let seq = 1000
  const db = {
    select(proj?: Record<string, Column>) {
      return {
        from(tabela: object) {
          return new Builder(loja, tabela, proj)
        },
      }
    },
    insert(tabela: object) {
      return {
        async values(linha: Registro) {
          if (opcoes.erroInsert !== undefined) throw opcoes.erroInsert
          const t = getTableName(tabela as never)
          const registro: Registro = {}
          for (const [chave, valor] of Object.entries(linha)) {
            registro[nomeColuna(tabela, chave)] = valor
          }
          const rows = loja[t as keyof Loja]
          let id = ++seq
          if (opcoes.autoId !== false) {
            id = rows.reduce((max, r) => Math.max(max, Number(r.id) || 0), 0) + 1
          }
          registro.id = id
          rows.push(registro)
          return [{ insertId: id, affectedRows: 1 }]
        },
      }
    },
    update(tabela: object) {
      return {
        set(patch: Registro) {
          const sqlBuilder = {
            async where(cond?: SQL) {
              const t = getTableName(tabela as never)
              const rows = loja[t as keyof Loja]
              const preds = cond ? predicados(achatar(cond)) : []
              for (const r of rows) {
                if (bate(preds, { porTabela: { [t]: r } })) {
                  for (const [chave, valor] of Object.entries(patch)) {
                    r[nomeColuna(tabela, chave)] = valor
                  }
                }
              }
              return []
            },
          }
          return sqlBuilder
        },
      }
    },
    delete(tabela: object) {
      return {
        async where(cond?: SQL) {
          const t = getTableName(tabela as never)
          const rows = loja[t as keyof Loja]
          const preds = cond ? predicados(achatar(cond)) : []
          const keep = rows.filter((r) => !bate(preds, { porTabela: { [t]: r } }))
          loja[t as keyof Loja] = keep
          return []
        },
      }
    },
  }
  return db as unknown as CoreDb & ProjetoDb
}

function montarService(
  loja: Loja,
  opts: { projetoVitrine?: number; erroInsert?: unknown } = {},
) {
  const core = montarDb(loja, { erroInsert: opts.erroInsert })
  const pdb = montarDb(loja)
  const vitrine = {
    obterProjetoId: async () => opts.projetoVitrine ?? PROJETO_VITRINE,
    obterDbProjeto: async () => pdb,
  } as unknown as VitrinePublicaService
  return new PlanosProdutoAdminService(core, vitrine)
}

// ============================================================================
// Seed
// ============================================================================

function lojaInicial(): Loja {
  return {
    planos_produto: [
      {
        id: 1,
        slug: "starter",
        nome: "Starter",
        preco_centavos: 29700,
        moeda: "BRL",
        ciclo: "monthly",
        limites_cotas: { conversasPorMes: 500, setupCentavos: 150000 },
        ativo: true,
      },
      {
        id: 2,
        slug: "pro",
        nome: "Pro",
        preco_centavos: 59700,
        moeda: "BRL",
        ciclo: "monthly",
        limites_cotas: { conversasPorMes: 2000 },
        ativo: true,
      },
      {
        id: 3,
        slug: "legado",
        nome: "Legado",
        preco_centavos: 100,
        moeda: "BRL",
        ciclo: "yearly",
        limites_cotas: {},
        ativo: false,
      },
    ],
    assinaturas: [],
    pedidos: [],
    planos: [
      {
        id: 10,
        nome: "Starter",
        tagline: "para começar",
        plano_produto_slug: "starter",
        ativo: true,
        ordem: 1,
        beneficios: [],
      },
      {
        id: 11,
        nome: "Pro",
        tagline: null,
        plano_produto_slug: "pro",
        ativo: true,
        ordem: 2,
        beneficios: [],
      },
      {
        id: 12,
        nome: "Sob consulta",
        tagline: null,
        plano_produto_slug: null,
        ativo: true,
        ordem: 3,
        beneficios: [],
      },
    ],
  }
}

// ============================================================================
// Suite
// ============================================================================

describe("PlanosProdutoAdminService — CRUD core.planos_produto (pricing-ssot R3)", () => {
  let loja: Loja
  let service: PlanosProdutoAdminService

  beforeEach(() => {
    loja = lojaInicial()
    service = montarService(loja)
  })

  describe("escopo do catálogo global", () => {
    it("token de projeto que não é o da vitrine ⇒ 403 (todas as operações)", async () => {
      const restrito = montarService(loja, { projetoVitrine: PROJETO_VITRINE })
      await expect(restrito.listarPlanosProduto(16)).rejects.toThrow(ForbiddenException)
      await expect(restrito.criarPlanoProduto(16, { slug: "x", nome: "X", precoCentavos: 1, ciclo: "monthly" })).rejects.toThrow(
        ForbiddenException,
      )
      await expect(restrito.atualizarVinculoPlano(16, 10, { planoProdutoSlug: null })).rejects.toThrow(
        ForbiddenException,
      )
      // nenhuma linha foi tocada
      expect(loja.planos_produto).toHaveLength(3)
    })
  })

  describe("criarPlanoProduto", () => {
    it("insere linha no contrato e aplica defaults do Zod (moeda/limites/ativo)", async () => {
      const resposta = await service.criarPlanoProduto(PROJETO_VITRINE, {
        slug: "lite",
        nome: "Lite",
        precoCentavos: 9900,
        ciclo: "monthly",
      })
      expect(resposta.ok).toBe(true)
      expect(resposta.plano).toMatchObject({ slug: "lite", precoCentavos: 9900, moeda: "BRL", ativo: true })
      const linha = loja.planos_produto.find((r) => r.slug === "lite")
      expect(linha).toBeTruthy()
      expect(linha?.preco_centavos).toBe(9900)
    })

    it("NUNCA cria slug duplicado: pré-checagem 409 sem tocar no banco", async () => {
      await expect(
        service.criarPlanoProduto(PROJETO_VITRINE, {
          slug: "starter",
          nome: "Outro",
          precoCentavos: 1,
          ciclo: "monthly",
        }),
      ).rejects.toThrow(ConflictException)
      expect(loja.planos_produto).toHaveLength(3)
    })

    it("colisão de UNIQUE no insert (1062) também vira 409", async () => {
      const comErro = montarService(loja, { erroInsert: { code: "ER_DUP_ENTRY" } })
      await expect(
        comErro.criarPlanoProduto(PROJETO_VITRINE, {
          slug: "novo",
          nome: "Novo",
          precoCentavos: 1,
          ciclo: "monthly",
        }),
      ).rejects.toThrow(ConflictException)
    })

    it("payload fora do contrato ⇒ 400 (preço negativo, slug inválido, campo extra)", async () => {
      await expect(
        service.criarPlanoProduto(PROJETO_VITRINE, { slug: "ok", nome: "Ok", precoCentavos: -5, ciclo: "monthly" }),
      ).rejects.toThrow(BadRequestException)
      await expect(
        service.criarPlanoProduto(PROJETO_VITRINE, { slug: "COM ESPAÇO", nome: "Ok", precoCentavos: 1, ciclo: "monthly" }),
      ).rejects.toThrow(BadRequestException)
      await expect(
        service.criarPlanoProduto(PROJETO_VITRINE, {
          slug: "ok",
          nome: "Ok",
          precoCentavos: 1,
          ciclo: "monthly",
          id: 99,
        }),
      ).rejects.toThrow(BadRequestException)
      expect(loja.planos_produto).toHaveLength(3)
    })

    it("setupCentavos inválido na convenção D1 ⇒ 400", async () => {
      await expect(
        service.criarPlanoProduto(PROJETO_VITRINE, {
          slug: "ok",
          nome: "Ok",
          precoCentavos: 1,
          ciclo: "monthly",
          limitesCotas: { setupCentavos: 1.5 },
        }),
      ).rejects.toThrow(BadRequestException)
    })
  })

  describe("atualizarPlanoProduto", () => {
    it("atualiza só os campos enviados e devolve a linha no contrato", async () => {
      const resposta = await service.atualizarPlanoProduto(PROJETO_VITRINE, 1, {
        precoCentavos: 31700,
      })
      expect(resposta.plano).toMatchObject({ slug: "starter", precoCentavos: 31700, ativo: true })
      const linha = loja.planos_produto.find((r) => r.id === 1)
      expect(linha?.preco_centavos).toBe(31700)
      expect(linha?.nome).toBe("Starter")
    })

    it("renomear slug com vínculo ativo na vitrine ⇒ 409 (vínculo é por slug)", async () => {
      await expect(
        service.atualizarPlanoProduto(PROJETO_VITRINE, 1, { slug: "starter-v2" }),
      ).rejects.toThrow(ConflictException)
      expect(loja.planos_produto.find((r) => r.id === 1)?.slug).toBe("starter")
    })

    it("renomear slug SEM vínculo na vitrine é permitido", async () => {
      loja.planos[1]!.plano_produto_slug = null // desfaz vínculo 'pro' do seed
      const resposta = await service.atualizarPlanoProduto(PROJETO_VITRINE, 2, { slug: "pro-v2" })
      expect(resposta.plano.slug).toBe("pro-v2")
    })

    it("renomear para slug já existente ⇒ 409", async () => {
      // pro SEM vínculo? plano 11 aponta para 'pro' — desvincula para testar rename cruzado
      loja.planos[1]!.plano_produto_slug = null
      await expect(
        service.atualizarPlanoProduto(PROJETO_VITRINE, 2, { slug: "starter" }),
      ).rejects.toThrow(ConflictException)
    })

    it("atualizar id inexistente ⇒ 404; corpo vazio ⇒ 400", async () => {
      await expect(service.atualizarPlanoProduto(PROJETO_VITRINE, 999, { nome: "X" })).rejects.toThrow(
        NotFoundException,
      )
      await expect(service.atualizarPlanoProduto(PROJETO_VITRINE, 1, {})).rejects.toThrow(
        BadRequestException,
      )
    })
  })

  describe("removerPlanoProduto — guardas de referência", () => {
    it("NUNCA apaga plano com assinatura viva no core (active/pending/past_due/reembolsavel)", async () => {
      for (const status of ["active", "pending", "past_due", "reembolsavel"] as const) {
        loja.assinaturas.push({ id: 1, plano_produto_id: 1, status })
        await expect(service.removerPlanoProduto(PROJETO_VITRINE, 1)).rejects.toThrow(ConflictException)
        loja.assinaturas = []
      }
      expect(loja.planos_produto.find((r) => r.id === 1)).toBeTruthy()
    })

    it("assinatura paga/cancelada NÃO bloqueia (só as vivas amarram)", async () => {
      loja.assinaturas.push({ id: 1, plano_produto_id: 3, status: "paga" })
      const resposta = await service.removerPlanoProduto(PROJETO_VITRINE, 3)
      expect(resposta).toEqual({ ok: true, slug: "legado" })
    })

    it("NUNCA apaga plano referenciado por pedido vivo — inclusive 'entregue'", async () => {
      // plano interno 1 ← vínculo plano 10; pedido 77 status 'entregue' no plano 10
      loja.pedidos.push({ id: 77, plano_id: 10, status: "entregue" })
      await expect(service.removerPlanoProduto(PROJETO_VITRINE, 1)).rejects.toThrow(ConflictException)
      expect(loja.planos_produto).toHaveLength(3)
    })

    it("pedido 'falha' não referencia mais o plano — exclusão segue", async () => {
      loja.pedidos.push({ id: 78, plano_id: 10, status: "falha" })
      const resposta = await service.removerPlanoProduto(PROJETO_VITRINE, 1)
      expect(resposta.slug).toBe("starter")
      expect(loja.planos_produto.find((r) => r.id === 1)).toBeUndefined()
    })

    it("excluir id inexistente ⇒ 404", async () => {
      await expect(service.removerPlanoProduto(PROJETO_VITRINE, 999)).rejects.toThrow(NotFoundException)
    })
  })

  describe("listarPlanosProduto", () => {
    it("retorna TODOS (ativos e inativos — visão admin) ordenados por slug", async () => {
      const lista = await service.listarPlanosProduto(PROJETO_VITRINE)
      expect(lista.map((p) => p.slug)).toEqual(["legado", "pro", "starter"])
      expect(lista.find((p) => p.slug === "legado")?.ativo).toBe(false)
      expect(lista.find((p) => p.slug === "starter")?.limitesCotas.setupCentavos).toBe(150000)
    })
  })

  describe("vínculo plano_produto_slug", () => {
    it("SET de slug existente grava e devolve a linha da vitrine no contrato", async () => {
      const resposta = await service.atualizarVinculoPlano(PROJETO_VITRINE, 12, {
        planoProdutoSlug: "pro",
      })
      expect(resposta.plano).toMatchObject({ id: 12, nome: "Sob consulta", planoProdutoSlug: "pro" })
      expect(loja.planos.find((r) => r.id === 12)?.plano_produto_slug).toBe("pro")
    })

    it("null desvincula (card passa a não expor preço — R2)", async () => {
      const resposta = await service.atualizarVinculoPlano(PROJETO_VITRINE, 10, {
        planoProdutoSlug: null,
      })
      expect(resposta.plano.planoProdutoSlug).toBeNull()
      expect(loja.planos.find((r) => r.id === 10)?.plano_produto_slug).toBeNull()
    })

    it("slug inexistente no core ⇒ 404; plano da vitrine inexistente ⇒ 404; nada é gravado", async () => {
      await expect(
        service.atualizarVinculoPlano(PROJETO_VITRINE, 10, { planoProdutoSlug: "fantasma" }),
      ).rejects.toThrow(NotFoundException)
      await expect(
        service.atualizarVinculoPlano(PROJETO_VITRINE, 999, { planoProdutoSlug: "pro" }),
      ).rejects.toThrow(NotFoundException)
      expect(loja.planos.find((r) => r.id === 10)?.plano_produto_slug).toBe("starter")
    })

    it("payload fora do contrato ⇒ 400 (string vazia não é slug)", async () => {
      await expect(service.atualizarVinculoPlano(PROJETO_VITRINE, 10, { planoProdutoSlug: "" })).rejects.toThrow(
        BadRequestException,
      )
    })

    it("listarPlanosVitrine expõe vínculo atual e nulos normalizados, ordenado por ordem", async () => {
      const lista = await service.listarPlanosVitrine(PROJETO_VITRINE)
      expect(lista.map((p) => p.id)).toEqual([10, 11, 12])
      expect(lista[0]).toMatchObject({ planoProdutoSlug: "starter", tagline: "para começar" })
      expect(lista[1]?.tagline).toBeNull()
      expect(lista[2]?.planoProdutoSlug).toBeNull()
    })
  })
})
