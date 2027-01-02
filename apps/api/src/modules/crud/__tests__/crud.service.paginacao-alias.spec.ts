// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import { BadRequestException } from "@nestjs/common"
import { int, mysqlTable, varchar, type MySqlTable } from "drizzle-orm/mysql-core"
import type { ConfigService } from "@nestjs/config"
import type { ProjetoResumo } from "@biblioteca-global/shared"
import { subtarefas as subtarefasGerente } from "../../../../../../projects/gerenteagentes/schema"
import {
  CrudService,
  VIRTUAL_RESOURCE_OPENCLAW_AGENTES,
} from "../crud.service"
import type { ProjectDbFactory, ProjetoDb } from "../project-db.factory"
import type { SchemaRegistry } from "../schema-registry"

// Tabela com colunas 'limit'/'offset' GENUÍNAS: o parâmetro de query deve
// continuar virando filtro de coluna (WHERE eq), nunca paginação (R5).
const tabelaComColunaLimit = mysqlTable("tabela_com_limit", {
  id: int("id").primaryKey(),
  limite: int("limit"),
  deslocamento: int("offset"),
  titulo: varchar("titulo", { length: 200 }).notNull(),
})

class FakeRegistry implements SchemaRegistry {
  tabelasDoProjeto(slug: string): Record<string, MySqlTable> | undefined {
    if (slug === "gerenteagentes") {
      return {
        subtarefas: subtarefasGerente,
        "com-limit": tabelaComColunaLimit,
      }
    }
    return undefined
  }
  projetosCarregados(): string[] {
    return ["gerenteagentes"]
  }
}

/**
 * Db fake que registra os argumentos de .limit()/.offset() do caminho de
 * paginação, permitindo asserir LIMIT/OFFSET efetivos da query.
 */
function criarDbEspiao(rows: Record<string, unknown>[] = [{ id: 1, tarefaId: 42 }]) {
  const whereSpy = vi.fn()
  const limitSpy = vi.fn(() => ({ offset: offsetSpy }))
  const offsetSpy = vi.fn(async () => rows)
  const db = {
    select: (projecao?: unknown) => ({
      from: () => ({
        where: (condicao: unknown) => {
          whereSpy(condicao)
          const ehCount = Boolean(
            projecao && typeof projecao === "object" && "quantidade" in projecao,
          )
          if (ehCount) {
            return Promise.resolve([{ quantidade: rows.length }])
          }
          return {
            orderBy: () => ({ limit: limitSpy }),
            limit: limitSpy,
          }
        },
      }),
    }),
  }
  return {
    db: db as unknown as ProjetoDb,
    whereSpy,
    limitSpy,
    offsetSpy,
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

type ServiceComCacheDeAgentes = {
  consoleAgentesCache: { at: number; agents: Record<string, unknown>[] } | null
}

/** Injeta o cache interno de agentes: listarVirtual sem rede. */
function semRede(service: CrudService, qtde: number) {
  const agents = Array.from({ length: qtde }, (_, i) => ({
    id: `ag-${i}`,
    name: `agente-${i}`,
  }))
  ;(service as unknown as ServiceComCacheDeAgentes).consoleAgentesCache = {
    at: Date.now(),
    agents,
  }
}

// ============================================================================
// Aliases educativos limit/offset na paginação do CRUD genérico
// (task-p1-via-1547/2877): ?limit/?offset em tabela SEM coluna homônima são
// tratados como paginação (pageSize / derivação de page), não como filtro.
// ============================================================================
describe("CrudService — alias educativo limit/offset na paginação", () => {
  it("?limit=5 em tabela sem coluna limit → .limit(5).offset(0), page 1, eco pageSize 5", async () => {
    const { factory, limitSpy, offsetSpy, whereSpy } = criarDbEspiao()
    const service = criarService(factory)

    const resultado = await service.listar(projetoGerente, "subtarefas", {
      filters: { limit: "5" },
    })

    expect(limitSpy).toHaveBeenCalledWith(5)
    expect(offsetSpy).toHaveBeenCalledWith(0)
    // limit não virou filtro de coluna (nenhuma condição WHERE)
    expect(whereSpy).toHaveBeenCalledWith(undefined)
    expect(resultado.page).toBe(1)
    expect(resultado.pageSize).toBe(5)
    expect(resultado.items).toHaveLength(1)
  })

  it("?offset=50 sem pageSize → default 20, deriva page 3 → .limit(20).offset(40)", async () => {
    const { factory, limitSpy, offsetSpy } = criarDbEspiao()
    const service = criarService(factory)

    const resultado = await service.listar(projetoGerente, "subtarefas", {
      filters: { offset: "50" },
    })

    expect(limitSpy).toHaveBeenCalledWith(20)
    expect(offsetSpy).toHaveBeenCalledWith(40)
    expect(resultado.page).toBe(3)
    expect(resultado.pageSize).toBe(20)
  })

  it("?offset=50&pageSize=20 → .limit(20).offset(40) (page 3)", async () => {
    const { factory, limitSpy, offsetSpy } = criarDbEspiao()
    const service = criarService(factory)

    const resultado = await service.listar(projetoGerente, "subtarefas", {
      pageSize: 20,
      filters: { offset: "50" },
    })

    expect(limitSpy).toHaveBeenCalledWith(20)
    expect(offsetSpy).toHaveBeenCalledWith(40)
    expect(resultado.page).toBe(3)
  })

  it("?page=2&offset=50 → page explícito vence offset → .offset(20)", async () => {
    const { factory, limitSpy, offsetSpy } = criarDbEspiao()
    const service = criarService(factory)

    const resultado = await service.listar(projetoGerente, "subtarefas", {
      page: 2,
      filters: { offset: "50" },
    })

    expect(limitSpy).toHaveBeenCalledWith(20)
    expect(offsetSpy).toHaveBeenCalledWith(20)
    expect(resultado.page).toBe(2)
  })

  it("?pageSize=10&limit=5 → pageSize explícito vence limit, sem erro → .limit(10)", async () => {
    const { factory, limitSpy, offsetSpy } = criarDbEspiao()
    const service = criarService(factory)

    const resultado = await service.listar(projetoGerente, "subtarefas", {
      pageSize: 10,
      filters: { limit: "5" },
    })

    expect(limitSpy).toHaveBeenCalledWith(10)
    expect(offsetSpy).toHaveBeenCalledWith(0)
    expect(resultado.pageSize).toBe(10)
  })

  it("eco da resposta contém apenas items/total/page/pageSize (sem limit/offset)", async () => {
    const { factory } = criarDbEspiao()
    const service = criarService(factory)

    const resultado = await service.listar(projetoGerente, "subtarefas", {
      filters: { limit: "5", offset: "0" },
    })

    expect(Object.keys(resultado).sort()).toEqual(
      ["items", "page", "pageSize", "total"].sort(),
    )
  })

  it.each([
    ["limit não-inteiro", { limit: "abc" }],
    ["limit NaN literal", { limit: "NaN" }],
    ["limit zero", { limit: "0" }],
    ["limit acima de 100", { limit: "101" }],
    ["limit decimal", { limit: "2.5" }],
    ["offset negativo", { offset: "-1" }],
    ["offset decimal", { offset: "1.5" }],
  ])("%s → 400 'Paginação inválida'", async (_nome, filters) => {
    const { factory } = criarDbEspiao()
    const service = criarService(factory)

    await expect(
      service.listar(projetoGerente, "subtarefas", { filters }),
    ).rejects.toThrow(new BadRequestException("Paginação inválida"))
  })

  it("params.limit/params.offset explícitos inválidos também → 400 'Paginação inválida'", async () => {
    const { factory } = criarDbEspiao()
    const service = criarService(factory)

    await expect(
      service.listar(projetoGerente, "subtarefas", {
        limit: Number.NaN,
        filters: {},
      }),
    ).rejects.toThrow(new BadRequestException("Paginação inválida"))

    await expect(
      service.listar(projetoGerente, "subtarefas", {
        offset: -3,
        filters: {},
      }),
    ).rejects.toThrow(new BadRequestException("Paginação inválida"))
  })

  it("tabela COM coluna real 'limit': ?limit=7 vira filtro WHERE, paginação intacta (R5)", async () => {
    const { factory, limitSpy, offsetSpy, whereSpy } = criarDbEspiao()
    const service = criarService(factory)

    const resultado = await service.listar(projetoGerente, "com-limit", {
      filters: { limit: "7" },
    })

    expect(limitSpy).toHaveBeenCalledWith(20)
    expect(offsetSpy).toHaveBeenCalledWith(0)
    expect(whereSpy.mock.calls[0]?.[0]).toBeDefined()
    expect(resultado.pageSize).toBe(20)
  })

  it("tabela COM coluna real 'offset': ?offset=7 vira filtro WHERE, sem derivação de page (R5)", async () => {
    const { factory, limitSpy, offsetSpy, whereSpy } = criarDbEspiao()
    const service = criarService(factory)

    const resultado = await service.listar(projetoGerente, "com-limit", {
      page: 1,
      pageSize: 10,
      filters: { offset: "7" },
    })

    expect(limitSpy).toHaveBeenCalledWith(10)
    expect(offsetSpy).toHaveBeenCalledWith(0)
    expect(whereSpy.mock.calls[0]?.[0]).toBeDefined()
    expect(resultado.page).toBe(1)
  })

  it("chave desconhecida continua 400 'Coluna desconhecida' mesmo ao lado de limit válido (R7)", async () => {
    const { factory } = criarDbEspiao()
    const service = criarService(factory)

    await expect(
      service.listar(projetoGerente, "subtarefas", {
        filters: { limit: "5", coluna_xyz: "1" },
      }),
    ).rejects.toThrow(new BadRequestException("Coluna desconhecida: coluna_xyz"))
  })

  it("extração não muta o objeto de filters do chamador", async () => {
    const { factory } = criarDbEspiao()
    const service = criarService(factory)
    const filters = { limit: "5", offset: "10" }

    await service.listar(projetoGerente, "subtarefas", { filters })

    expect(filters).toEqual({ limit: "5", offset: "10" })
  })
})

// ============================================================================
// Resource virtual __openclaw_agentes__: mesma normalização, defaults próprios
// (pageSize default/clamp 100) — R6.
// ============================================================================
describe("CrudService — listarVirtual honra limit/offset (R6)", () => {
  it("?limit=5 → eco pageSize 5 e no máximo 5 items na página 1", async () => {
    const service = criarService(criarDbEspiao().factory)
    semRede(service, 130)

    const resultado = await service.listarVirtual(
      projetoGerente,
      VIRTUAL_RESOURCE_OPENCLAW_AGENTES,
      { filters: { limit: "5" } },
    )

    expect(resultado.pageSize).toBe(5)
    expect(resultado.page).toBe(1)
    expect(resultado.items).toHaveLength(5)
    expect(resultado.total).toBe(130)
  })

  it("?offset=50 com default 100 → page 1 (floor(50/100)+1); ?offset=150 → page 2", async () => {
    const service = criarService(criarDbEspiao().factory)
    semRede(service, 250)

    const um = await service.listarVirtual(
      projetoGerente,
      VIRTUAL_RESOURCE_OPENCLAW_AGENTES,
      { filters: { offset: "50" } },
    )
    expect(um.page).toBe(1)
    expect(um.items[0]).toMatchObject({ id: "ag-0" })

    const dois = await service.listarVirtual(
      projetoGerente,
      VIRTUAL_RESOURCE_OPENCLAW_AGENTES,
      { filters: { offset: "150" } },
    )
    expect(dois.page).toBe(2)
    expect(dois.pageSize).toBe(100)
    expect(dois.items[0]).toMatchObject({ id: "ag-100" })
  })

  it("limit/offset inválidos no virtual → 400 'Paginação inválida'", async () => {
    const service = criarService(criarDbEspiao().factory)
    semRede(service, 3)

    await expect(
      service.listarVirtual(projetoGerente, VIRTUAL_RESOURCE_OPENCLAW_AGENTES, {
        filters: { limit: "0" },
      }),
    ).rejects.toThrow(new BadRequestException("Paginação inválida"))

    await expect(
      service.listarVirtual(projetoGerente, VIRTUAL_RESOURCE_OPENCLAW_AGENTES, {
        filters: { offset: "-1" },
      }),
    ).rejects.toThrow(new BadRequestException("Paginação inválida"))
  })
})
