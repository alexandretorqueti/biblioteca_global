// @vitest-environment node
// ============================================================================
// Tarefa "Melhorias no chat do atendente virtual" — subtarefa 2
// GET /vitrine/agente/:agenteId/identidade (público, sem login)
//
// Cobre: happy path (nome + foto configurados), ordem de precedência do nome
// (pedidos.nome_agente > agentes_provisionados.nome > null), agente
// desconhecido/param vazio respondendo nulo SEM enumerar existência, ausência
// de dados de cliente/LGPD na resposta e wiring da rota (@Public + GET).
// Técnica de db fake com interpretação de predicados (eq/IN) é a mesma dos
// specs vitrine vigentes.
// ============================================================================

import { describe, expect, it } from "vitest"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import {
  agenteIdentidadePublicaSchema,
  VITRINE_FOTO_IA_DATA_URL_REGEX,
} from "@biblioteca-global/shared"
import {
  agentesProvisionados,
  pedidos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { EnvService } from "../../../config/env.service"
import type { CoreDb } from "../../../database/database.module"
import type { ProjectDbFactory, ProjetoDb } from "../../crud/project-db.factory"
import { IS_PUBLIC_KEY } from "../../../common/decorators/public.decorator"
import { VitrinePublicaController } from "../vitrine-publica.controller"
import { VitrinePublicaService } from "../vitrine-publica.service"

const TABELA_PEDIDOS = getTableName(pedidos)
const TABELA_AGENTES = getTableName(agentesProvisionados)
const PROJETO_ID = 8509

type Registro = Record<string, unknown>

// ============================================================================
// Interpretação de predicados (eq) — técnica dos specs vitrine
// ============================================================================

type Chunk =
  | { tipo: "coluna"; tabela: string; nome: string }
  | { tipo: "param"; valor: unknown }
  | { tipo: "texto"; texto: string }
  | { tipo: "outro" }

function achatar(node: unknown): Chunk[] {
  if (node == null) return []
  if (typeof node === "string") {
    const texto = node.trim()
    return texto.length > 0 ? [{ tipo: "texto", texto }] : []
  }
  if (Array.isArray(node)) return node.flatMap(achatar)
  if (node instanceof Column) {
    return [{ tipo: "coluna", tabela: getTableName(node.table as never), nome: node.name }]
  }
  if (node instanceof Param) return [{ tipo: "param", valor: (node as { value: unknown }).value }]
  const bruto = node as { queryChunks?: unknown; value?: unknown } & SQL
  if (Array.isArray(bruto.queryChunks)) return bruto.queryChunks.flatMap(achatar)
  if (Array.isArray(bruto.value)) return bruto.value.flatMap(achatar)
  return [{ tipo: "outro" }]
}

type ColRef = { tabela: string; coluna: string }
type Predicado = {
  tipo: "eq"
  esquerda: ColRef
  direita: ColRef | { valor: unknown }
}

function extrairPredicados(cond: unknown): Predicado[] {
  const chunks = achatar(cond)
  const preds: Predicado[] = []
  for (let i = 0; i < chunks.length; i++) {
    const a = chunks[i]!
    if (a.tipo !== "coluna") continue
    const b = chunks[i + 1]
    if (b?.tipo === "texto" && b.texto.includes("=")) {
      const c = chunks[i + 2]
      if (c?.tipo === "coluna") {
        preds.push({
          tipo: "eq",
          esquerda: { tabela: a.tabela, coluna: a.nome },
          direita: { tabela: c.tabela, coluna: c.nome },
        })
        i += 2
      } else if (c?.tipo === "param") {
        preds.push({
          tipo: "eq",
          esquerda: { tabela: a.tabela, coluna: a.nome },
          direita: { valor: c.valor },
        })
        i += 2
      }
    }
  }
  return preds
}

function igual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  const na = Number(a)
  const nb = Number(b)
  return !Number.isNaN(na) && !Number.isNaN(nb) && na === nb
}

function avaliar(pred: Predicado, linha: Registro): boolean {
  const chave = (c: ColRef) => `${c.tabela}.${c.coluna}`
  const esq = linha[chave(pred.esquerda)]
  const dir = "valor" in pred.direita ? pred.direita.valor : linha[chave(pred.direita as ColRef)]
  return igual(esq, dir)
}

function chaveDe(tabela: string, linha: Registro): Registro {
  const saida: Registro = {}
  for (const [coluna, valor] of Object.entries(linha)) saida[`${tabela}.${coluna}`] = valor
  return saida
}

// ============================================================================
// DB fake do projeto (select + leftJoin + where + limit) com log de selects
// ============================================================================

interface Seed {
  pedidos?: Registro[]
  agentes?: Registro[]
}

function criarDbProjetoFake(seed: Seed) {
  const linhas: Record<string, Registro[]> = {
    [TABELA_PEDIDOS]: (seed.pedidos ?? []).map((l) => ({ ...l })),
    [TABELA_AGENTES]: (seed.agentes ?? []).map((l) => ({ ...l })),
  }
  const selects: { preds: string[]; params: unknown[] }[] = []

  const executarSelect = (
    primaria: string,
    joinSpec: { tabela: string; preds: Predicado[] } | null,
    wherePreds: Predicado[],
    proj: Record<string, unknown>,
  ): Promise<Registro[]> => {
    const base = linhas[primaria] ?? []
    const combinadas: Registro[] = []
    for (const p of base) {
      const linhaP = chaveDe(primaria, p)
      if (!joinSpec) {
        combinadas.push(linhaP)
        continue
      }
      let casou = false
      for (const j of linhas[joinSpec.tabela] ?? []) {
        const merged = { ...linhaP, ...chaveDe(joinSpec.tabela, j) }
        if (joinSpec.preds.every((pred) => avaliar(pred, merged))) {
          combinadas.push(merged)
          casou = true
        }
      }
      if (!casou) combinadas.push(linhaP) // LEFT JOIN: sem pedido, colunas do pedido = ausentes
    }
    selects.push({
      preds: [...wherePreds, ...(joinSpec?.preds ?? [])].map(
        (p) => `eq ${p.esquerda.tabela}.${p.esquerda.coluna}`,
      ),
      params: wherePreds.flatMap((p) => ("valor" in p.direita ? [p.direita.valor] : [])),
    })
    const filtradas = combinadas.filter((l) => wherePreds.every((pred) => avaliar(pred, l)))
    return Promise.resolve(
      filtradas.map((l) => {
        const saida: Registro = {}
        for (const [alias, coluna] of Object.entries(proj)) {
          const col = coluna as Column
          saida[alias] = l[`${getTableName(col.table as never)}.${col.name}`] ?? null
        }
        return saida
      }),
    )
  }

  const encadeavel = (promise: Promise<Registro[]>) =>
    Object.assign(promise, {
      limit: (n: number) => promise.then((ls) => ls.slice(0, n)),
    })

  const db = {
    select: (proj: Record<string, unknown>) => ({
      from: (tabela: unknown) => {
        const primaria = getTableName(tabela as never)
        let joinSpec: { tabela: string; preds: Predicado[] } | null = null
        return {
          leftJoin: (outra: unknown, on: unknown) => {
            joinSpec = { tabela: getTableName(outra as never), preds: extrairPredicados(on) }
            return {
              where: (cond: unknown) =>
                encadeavel(executarSelect(primaria, joinSpec, extrairPredicados(cond), proj)),
            }
          },
          where: (cond: unknown) =>
            encadeavel(executarSelect(primaria, null, extrairPredicados(cond), proj)),
        }
      },
    }),
  }
  return { db: db as unknown as ProjetoDb, selects }
}

function montarHarness(seed: Seed) {
  const { db, selects } = criarDbProjetoFake(seed)
  const chamadasFactory: unknown[] = []
  const coreDb = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve([{ id: PROJETO_ID }]),
        }),
      }),
    }),
  } as unknown as CoreDb
  const factory = {
    obter: (projeto: unknown) => {
      chamadasFactory.push(projeto)
      return Promise.resolve(db)
    },
  } as unknown as ProjectDbFactory
  const service = new VitrinePublicaService(coreDb, factory, {} as EnvService)
  return { service, selects, chamadasFactory }
}

// ============================================================================
// Seeds
// ============================================================================

const FOTO_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="

function seedBase() {
  return {
    agentes: [
      {
        id: 10,
        pedido_id: 101,
        openclaw_agente_id: "oc-isa",
        nome: "Atendente ISA",
        status: "ativo",
      },
      {
        id: 11,
        pedido_id: 202,
        openclaw_agente_id: "oc-bot",
        nome: "Bot B",
        status: "ativo",
      },
      {
        id: 12,
        pedido_id: 303,
        openclaw_agente_id: "oc-sem-pedido",
        nome: "Atendente Órfão",
        status: "ativo",
      },
      {
        id: 13,
        pedido_id: 404,
        openclaw_agente_id: "oc-anonimo",
        nome: null,
        status: "ativo",
      },
    ],
    pedidos: [
      {
        id: 101,
        nome_negocio: "Barbearia do Zé",
        email: "cliente@exemplo.com",
        telefone: "11999998888",
        token_provisionamento: "segredo-xxxx",
        nome_agente: "ISA",
        foto_ia: FOTO_PNG,
      },
      {
        id: 202,
        nome_negocio: "Pizzaria da Ana",
        email: "ana@exemplo.com",
        telefone: "11888887777",
        token_provisionamento: "segredo-yyyy",
        nome_agente: null,
        foto_ia: null,
      },
      {
        id: 404,
        nome_negocio: "Loja Sem Nome",
        email: "sem@exemplo.com",
        telefone: "11777776666",
        token_provisionamento: "segredo-zzzz",
        nome_agente: null,
        foto_ia: null,
      },
    ],
  }
}

// ============================================================================
// Service — obterIdentidadeAgente
// ============================================================================

describe("VitrinePublicaService.obterIdentidadeAgente — identidade pública do agente", () => {
  it("happy path: nome escolhido + foto data URL do pedido, exatamente 2 chaves", async () => {
    const { service } = montarHarness(seedBase())
    const resposta = await service.obterIdentidadeAgente("oc-isa")
    expect(resposta).toEqual({ nome: "ISA", fotoDataUrl: FOTO_PNG })
    expect(Object.keys(resposta).sort()).toEqual(["fotoDataUrl", "nome"])
    expect(() => agenteIdentidadePublicaSchema.parse(resposta)).not.toThrow()
    expect(VITRINE_FOTO_IA_DATA_URL_REGEX.test(resposta.fotoDataUrl ?? "")).toBe(true)
  })

  it("precedência do nome: pedidos.nome_agente nulo cai para agentes_provisionados.nome", async () => {
    const { service } = montarHarness(seedBase())
    const resposta = await service.obterIdentidadeAgente("oc-bot")
    expect(resposta).toEqual({ nome: "Bot B", fotoDataUrl: null })
  })

  it("nada configurado: nome e foto null (widget mantém o padrão) — sem erro", async () => {
    const { service } = montarHarness(seedBase())
    const resposta = await service.obterIdentidadeAgente("oc-anonimo")
    expect(resposta).toEqual({ nome: null, fotoDataUrl: null })
  })

  it("agente sem linha em pedidos (LEFT JOIN): nome do provisionamento, foto null", async () => {
    const { service } = montarHarness(seedBase())
    const resposta = await service.obterIdentidadeAgente("oc-sem-pedido")
    expect(resposta).toEqual({ nome: "Atendente Órfão", fotoDataUrl: null })
  })

  it("agente inexistente: 200 com campos null — sem 404, sem enumerar existência", async () => {
    const { service, selects } = montarHarness(seedBase())
    const resposta = await service.obterIdentidadeAgente("oc-que-nao-existe")
    expect(resposta).toEqual({ nome: null, fotoDataUrl: null })
    // consultou pelo param correto (não vazou lista nem lançou)
    expect(selects.at(-1)?.preds).toContain(`eq ${TABELA_AGENTES}.openclaw_agente_id`)
  })

  it("param vazio/espacho: null imediato, sem tocar no banco (sem sondagem)", async () => {
    const { service, selects, chamadasFactory } = montarHarness(seedBase())
    expect(await service.obterIdentidadeAgente("")).toEqual({ nome: null, fotoDataUrl: null })
    expect(await service.obterIdentidadeAgente("   ")).toEqual({ nome: null, fotoDataUrl: null })
    expect(await service.obterIdentidadeAgente(undefined)).toEqual({ nome: null, fotoDataUrl: null })
    expect(selects).toHaveLength(0)
    expect(chamadasFactory).toHaveLength(0)
  })

  it("param com espaços é aparado antes de consultar", async () => {
    const { service } = montarHarness(seedBase())
    const resposta = await service.obterIdentidadeAgente("  oc-isa  ")
    expect(resposta.nome).toBe("ISA")
  })

  it("LGPD: nenhum valor de dado pessoal ou segredo aparece na resposta", async () => {
    const { service } = montarHarness(seedBase())
    const resposta = await service.obterIdentidadeAgente("oc-isa")
    const serializado = JSON.stringify(resposta)
    for (const vedado of [
      "cliente@exemplo.com",
      "Barbearia do Zé",
      "11999998888",
      "segredo-xxxx",
      "token_provisionamento",
      "email",
    ]) {
      expect(serializado).not.toContain(vedado)
    }
  })

  it("database vem do core (servidor), nunca do payload: factory recebe id resolvido", async () => {
    const { service, chamadasFactory } = montarHarness(seedBase())
    await service.obterIdentidadeAgente("oc-isa")
    expect(chamadasFactory).toEqual([{ id: PROJETO_ID }])
  })
})

// ============================================================================
// Controller — roteamento e @Public
// ============================================================================

describe("VitrinePublicaController — rota pública de identidade", () => {
  it("GET /vitrine/agente/:agenteId/identidade existe, é @Public e a classe não tem guard", () => {
    expect(Reflect.getMetadata("path", VitrinePublicaController)).toBe("vitrine")
    const proto = VitrinePublicaController.prototype as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >
    const md = (chave: string, alvo: unknown) => Reflect.getMetadata(chave, alvo as object)
    expect(md("path", proto.identidadeAgente)).toBe("agente/:agenteId/identidade")
    expect(md("method", proto.identidadeAgente)).toBe(0) // RequestMethod.GET
    expect(md(IS_PUBLIC_KEY as string, proto.identidadeAgente)).toBe(true)
    expect(Reflect.getMetadata("__guards__", VitrinePublicaController) ?? []).toHaveLength(0)
  })

  it("handler delega o path param ao service sem exigir auth", async () => {
    const { service } = montarHarness(seedBase())
    const controller = new VitrinePublicaController(service, {} as never)
    const resposta = await controller.identidadeAgente("oc-isa")
    expect(resposta).toEqual({ nome: "ISA", fotoDataUrl: FOTO_PNG })
  })
})
