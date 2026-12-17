// @vitest-environment node
/**
 * Spec aditiva — macro NicaPetShop (geração #12, posição 3/10), subtarefa 1:
 * expor `cliente` e `pet` ao CRUD genérico da plataforma sem controller,
 * service ou whitelist estática próprios.
 *
 * O registro vigente do CRUD genérico é o `DynamicSchemaRegistry`
 * (autodescoberta: readdir de `projects/` + import dinâmico de
 * `<slug>/schema.ts` no boot via `onModuleInit`) — NÃO existe whitelist
 * manual por projeto em `schema-registry.ts`. Esta spec prova, usando o
 * registry REAL (não `StaticSchemaRegistry` mockado), que:
 *
 * - o projeto `nicapetshop` é descoberto no boot (autodescoberta);
 * - `tabelasDoProjeto("nicapetshop")` retorna as tabelas com as chaves
 *   `cliente` e `pet` — nomes reais das tabelas Drizzle (PoC §6.2:
 *   resource = nome de tabela no schema.ts do projeto);
 * - as tabelas resolvidas são as MESMAS exportadas por
 *   `projects/nicapetshop/schema.ts` (import estático de comparação).
 *
 * Critérios de aceite da subtarefa: nenhuma alteração em
 * `schema-registry.ts`, `crud.service.ts`, `crud.controller.ts`, `config.ts`
 * ou em schemas de outros projetos — diff restrito a este arquivo.
 */
import { describe, expect, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import * as schemaNicapetshop from "../../../../../../projects/nicapetshop/schema"
import { DynamicSchemaRegistry } from "../schema-registry"

describe("nicapetshop — CRUD genérico via DynamicSchemaRegistry (spec aditiva)", () => {
  it("autodescoberta do boot carrega o projeto nicapetshop", async () => {
    const registry = new DynamicSchemaRegistry()
    await registry.onModuleInit()

    expect(registry.projetosCarregados()).toContain("nicapetshop")
    const tabelas = registry.tabelasDoProjeto("nicapetshop")
    expect(tabelas).toBeDefined()
  })

  it("tabelasDoProjeto('nicapetshop') resolve os resources 'cliente' e 'pet'", async () => {
    const registry = new DynamicSchemaRegistry()
    await registry.onModuleInit()

    const tabelas = registry.tabelasDoProjeto("nicapetshop")
    expect(tabelas).toBeDefined()
    expect(Object.keys(tabelas ?? {})).toEqual(
      expect.arrayContaining(["cliente", "pet"]),
    )
  })

  it("as tabelas resolvidas são as exportadas por projects/nicapetshop/schema.ts", async () => {
    const registry = new DynamicSchemaRegistry()
    await registry.onModuleInit()

    const tabelas = registry.tabelasDoProjeto("nicapetshop")
    const cliente = tabelas?.["cliente"]
    const pet = tabelas?.["pet"]

    expect(cliente).toBeDefined()
    expect(pet).toBeDefined()
    // Mesmas instâncias exportadas pelo schema do projeto (import dinâmico
    // do boot × import estático da spec — o mesmo módulo do registry).
    expect(cliente).toBe(schemaNicapetshop.cliente)
    expect(pet).toBe(schemaNicapetshop.pet)
    // Colunas mínimas dos recursos expostos ao CRUD (ficha do dono e do pet).
    expect(cliente && Object.keys(getTableColumns(cliente))).toEqual(
      expect.arrayContaining(["id", "nome", "telefone"]),
    )
    expect(pet && Object.keys(getTableColumns(pet))).toEqual(
      expect.arrayContaining(["id", "nome"]),
    )
  })
})
