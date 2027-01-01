// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import { BadRequestException } from "@nestjs/common"
import { int, mysqlTable, type MySqlTable } from "drizzle-orm/mysql-core"
import type { ConfigService } from "@nestjs/config"
import type { ProjetoResumo } from "@biblioteca-global/shared"
import { subtarefas as subtarefasGerente } from "../../../../../../projects/gerenteagentes/schema"
import { CrudService } from "../crud.service"
import type { ProjectDbFactory, ProjetoDb } from "../project-db.factory"
import type { SchemaRegistry } from "../schema-registry"

const tabelaAmbigua = mysqlTable("tabela_ambigua", {
  id: int("id").primaryKey(),
  primeiroCampo: int("nome_duplicado"),
  segundoCampo: int("nome_duplicado"),
})

class FakeRegistry implements SchemaRegistry {
  tabelasDoProjeto(slug: string): Record<string, MySqlTable> | undefined {
    if (slug === "gerenteagentes") {
      return {
        subtarefas: subtarefasGerente,
        ambigua: tabelaAmbigua,
      }
    }
    return undefined
  }
  projetosCarregados(): string[] {
    return ["gerenteagentes"]
  }
}

class FakeFactorySemDb {
  chamadas = 0
  async obter(): Promise<ProjetoDb> {
    this.chamadas++
    throw new Error("database não deveria ser acionado neste teste")
  }
}

function criarDbFake() {
  const rows = [{ id: 1, tarefaId: 42, titulo: "Subtarefa teste" }]
  const whereSpy = vi.fn()
  const orderBySpy = vi.fn()

  const db = {
    select: (projecao?: unknown) => ({
      from: () => ({
        where: (condicao: unknown) => {
          whereSpy(condicao)
          const ehCount = Boolean(projecao && typeof projecao === "object" && "quantidade" in projecao)
          if (ehCount) {
            return Promise.resolve([{ quantidade: rows.length }])
          }
          return {
            orderBy: (...ordens: unknown[]) => {
              orderBySpy(ordens)
              return {
                limit: () => ({
                  offset: async () => rows,
                }),
              }
            },
            limit: () => ({
              offset: async () => rows,
            }),
          }
        },
      }),
    }),
  }

  return {
    db: db as unknown as ProjetoDb,
    whereSpy,
    orderBySpy,
    factory: {
      obter: vi.fn(async () => db as unknown as ProjetoDb),
    } as unknown as ProjectDbFactory,
  }
}

const projetoGerente: ProjetoResumo = {
  id: 640,
  nome: "gerenteagentes",
  slug: "gerenteagentes",
  perfil: "admin",
}

const configFake = { get: () => undefined } as unknown as ConfigService

function criarService(factory: ProjectDbFactory): CrudService {
  return new CrudService(new FakeRegistry(), factory, configFake)
}

describe("CrudService — alias snake_case em filters e orderBy", () => {
  it("aceita alias snake_case (tarefa_id) em filter e consulta o banco", async () => {
    const { factory, whereSpy } = criarDbFake()
    const service = criarService(factory)

    const resultado = await service.listar(projetoGerente, "subtarefas", {
      page: 1,
      pageSize: 20,
      filters: { tarefa_id: "42" },
    })

    expect(resultado.items).toHaveLength(1)
    expect(resultado.total).toBe(1)
    expect(whereSpy).toHaveBeenCalled()
    expect(whereSpy.mock.calls[0]?.[0]).toBeDefined()
  })

  it("preserva field key camelCase (tarefaId) em filter", async () => {
    const { factory, whereSpy } = criarDbFake()
    const service = criarService(factory)

    const resultado = await service.listar(projetoGerente, "subtarefas", {
      page: 1,
      pageSize: 20,
      filters: { tarefaId: "42" },
    })

    expect(resultado.items).toHaveLength(1)
    expect(resultado.total).toBe(1)
    expect(whereSpy).toHaveBeenCalled()
    expect(whereSpy.mock.calls[0]?.[0]).toBeDefined()
  })

  it("rejeita nome de coluna inexistente com 400 sem abrir conexão", async () => {
    const factory = new FakeFactorySemDb()
    const service = criarService(factory as unknown as ProjectDbFactory)

    await expect(
      service.listar(projetoGerente, "subtarefas", {
        page: 1,
        pageSize: 20,
        filters: { coluna_xyz: "1" },
      }),
    ).rejects.toThrow(new BadRequestException("Coluna desconhecida: coluna_xyz"))

    expect(factory.chamadas).toBe(0)
  })

  it("aceita alias snake_case (tarefa_id) em orderBy", async () => {
    const { factory, orderBySpy } = criarDbFake()
    const service = criarService(factory)

    const resultado = await service.listar(projetoGerente, "subtarefas", {
      page: 1,
      pageSize: 20,
      filters: {},
      orderBy: [{ campo: "tarefa_id", direction: "asc" }],
    })

    expect(resultado.items).toHaveLength(1)
    expect(orderBySpy).toHaveBeenCalledTimes(1)
  })

  it("rejeita alias ambíguo com 400 sem abrir conexão", async () => {
    const factory = new FakeFactorySemDb()
    const service = criarService(factory as unknown as ProjectDbFactory)

    await expect(
      service.listar(projetoGerente, "ambigua", {
        page: 1,
        pageSize: 20,
        filters: { nome_duplicado: "1" },
      }),
    ).rejects.toThrow(new BadRequestException("Coluna ambígua: nome_duplicado"))

    expect(factory.chamadas).toBe(0)
  })
})
