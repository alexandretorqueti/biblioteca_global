// @vitest-environment node
/**
 * Resource "tarefas" é homônimo entre projetos: as tarefas do Motor
 * (gerenteagentes — com projeto_id/external_id/tarefa_dependencias) e tabelas
 * de negócio de outros projetos (ex.: gestao-de-tarefas-global). O CRUD
 * genérico não pode aplicar o fluxo exclusivo do Motor (exigir projeto_id,
 * preencher external_id, anexar dependências, reconciliar) a tabelas homônimas
 * de negócio — e precisa manter o comportamento do Motor intacto.
 */
import { describe, expect, it, vi } from "vitest"
import { getTableName } from "drizzle-orm"
import { bigint, mysqlTable, text, varchar } from "drizzle-orm/mysql-core"
import type { MySqlTable } from "drizzle-orm/mysql-core"
import type { ConfigService } from "@nestjs/config"
import type { ProjetoResumo } from "@biblioteca-global/shared"
import { tarefas as tarefasGerente } from "../../../../../../projects/gerenteagentes/schema"
import { CrudService } from "../crud.service"
import type { ProjectDbFactory } from "../project-db.factory"
import type { SchemaRegistry } from "../schema-registry"

/** Tabela de negócio homônima SEM projeto_id/external_id (padrão gestao-de-tarefas-global). */
const tarefasNegocio = mysqlTable("tarefas", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  organizacaoId: bigint("organizacao_id", { mode: "number", unsigned: true }).notNull(),
  titulo: varchar("titulo", { length: 200 }).notNull(),
  descricao: text("descricao"),
})

function projeto(slug: string, id: number): ProjetoResumo {
  return { id, nome: slug, slug, perfil: "admin" }
}

function dbFake(linhasPorTabela: Record<string, Array<Record<string, unknown>>> = {}) {
  const tabelasConsultadas: string[] = []
  const execute = vi.fn(async () => [])
  const db = {
    select: () => ({
      from: (tabela: MySqlTable) => {
        tabelasConsultadas.push(getTableName(tabela))
        const resultado = linhasPorTabela[getTableName(tabela)] ?? []
        return {
          where: () =>
            Object.assign(Promise.resolve(resultado), {
              limit: () =>
                Object.assign(Promise.resolve(resultado), {
                  offset: async () => resultado,
                }),
            }),
        }
      },
    }),
    insert: () => ({
      values: async () => [{ insertId: 7 }],
    }),
    update: () => ({
      set: () => ({
        where: async () => [{ affectedRows: 1 }],
      }),
    }),
    delete: () => ({
      where: async () => [{ affectedRows: 1 }],
    }),
    execute,
  }
  return { db, tabelasConsultadas, execute }
}

function montarService(slugDoProjeto: string, fake: ReturnType<typeof dbFake>) {
  const registry: SchemaRegistry = {
    tabelasDoProjeto(slug: string) {
      if (slug === "negocio-gtg") return { tarefas: tarefasNegocio }
      if (slug === "gerenteagentes") return { tarefas: tarefasGerente }
      return undefined
    },
    projetosCarregados() {
      return ["negocio-gtg", "gerenteagentes"]
    },
  }
  const factory = { obter: async () => fake.db } as unknown as ProjectDbFactory
  const configService = { get: () => undefined } as unknown as ConfigService
  return new CrudService(registry, factory, configService)
}

describe('CrudService — resource "tarefas" homônimo (negócio vs Motor)', () => {
  it("task-p2-1298/2213 (B7): remover tarefa do MOTOR não emite task.deleted sem confirmação do motor", async () => {
    const fake = dbFake({ tarefas: [{ id: 5, projetoId: 640, titulo: 'Task do motor' }] })
    const publicar = vi.fn()
    const service = montarService('gerenteagentes', fake)
    ;(service as unknown as { realtime?: unknown }).realtime = { publicar }

    await service.remover(projeto('gerenteagentes', 640), 'tarefas', 5)

    // Nenhum evento realtime publicado (a fonte única do task.deleted é o
    // outbox da API após a confirmação do DELETE /api/motor/task/:id).
    expect(publicar).not.toHaveBeenCalled()
  })

  it("task-p2-1298/2213 (B7): remover tarefa de negócio homônima também não emite task.deleted", async () => {
    const fake = dbFake({ tarefas: [{ id: 9, organizacao_id: 1, titulo: 'Tarefa GTG' }] })
    const publicar = vi.fn()
    const service = montarService('negocio-gtg', fake)
    ;(service as unknown as { realtime?: unknown }).realtime = { publicar }

    await service.remover(projeto('negocio-gtg', 8496), 'tarefas', 9)

    expect(publicar).not.toHaveBeenCalled()
  })

  it("criar tarefa de NEGÓCIO não exige projeto_id nem preenche external_id", async () => {
    const fake = dbFake({ tarefas: [{ id: 7, organizacao_id: 1, titulo: "Tarefa GTG" }] })
    const service = montarService("negocio-gtg", fake)

    const linha = await service.criar(projeto("negocio-gtg", 8496), "tarefas", {
      organizacao_id: 1,
      titulo: "Tarefa GTG",
    })

    expect(linha.id).toBe(7)
    // Sem UPDATE de external_id (fluxo exclusivo do Motor).
    expect(fake.execute).not.toHaveBeenCalled()
    // Sem consulta a tarefa_dependencias.
    expect(fake.tabelasConsultadas).not.toContain("tarefa_dependencias")
  })

  it("listar tarefas de NEGÓCIO não consulta tarefa_dependencias", async () => {
    const fake = dbFake({ tarefas: [{ id: 1, titulo: "A" }] })
    const service = montarService("negocio-gtg", fake)

    const resultado = await service.listar(projeto("negocio-gtg", 8496), "tarefas", { filters: {} })

    expect(resultado.items).toHaveLength(1)
    expect(fake.tabelasConsultadas).toContain("tarefas")
    expect(fake.tabelasConsultadas).not.toContain("tarefa_dependencias")
  })

  it("criar tarefa do MOTOR continua exigindo projeto_id (regressão)", async () => {
    const fake = dbFake({ tarefas: [] })
    const service = montarService("gerenteagentes", fake)

    let erro: unknown
    try {
      await service.criar(projeto("gerenteagentes", 640), "tarefas", { titulo: "sem projeto" })
    } catch (capturado) {
      erro = capturado
    }
    const corpo = (erro as { getResponse?: () => unknown })?.getResponse?.() ?? String(erro)
    expect(JSON.stringify(corpo)).toMatch(/projeto_id/)
  })

  it("listar tarefas do MOTOR continua anexando dependências (regressão)", async () => {
    const fake = dbFake({ tarefas: [{ id: 1, titulo: "task" }], tarefa_dependencias: [] })
    const service = montarService("gerenteagentes", fake)

    const resultado = await service.listar(projeto("gerenteagentes", 640), "tarefas", { filters: {} })

    expect(fake.tabelasConsultadas).toContain("tarefa_dependencias")
    expect(resultado.items[0]).toHaveProperty("dependsOnTaskIds")
  })

  it("filtrar 'status' em tarefas do MOTOR retorna 400 acionável citando tarefas-com-status", async () => {
    const fake = dbFake({ tarefas: [] })
    const service = montarService("gerenteagentes", fake)

    await expect(
      service.listar(projeto("gerenteagentes", 640), "tarefas", { filters: { status: "running" } }),
    ).rejects.toThrow(
      "tarefas não possuem coluna status (status é derivado pelo motor); use GET /api/gerenteagentes/tarefas-com-status[?status=...]",
    )
  })

  it("orderBy 'status' em tarefas do MOTOR retorna a mesma mensagem específica", async () => {
    const fake = dbFake({ tarefas: [] })
    const service = montarService("gerenteagentes", fake)

    await expect(
      service.listar(projeto("gerenteagentes", 640), "tarefas", {
        filters: {},
        orderBy: [{ campo: "status", direction: "asc" }],
      }),
    ).rejects.toThrow(
      "tarefas não possuem coluna status (status é derivado pelo motor); use GET /api/gerenteagentes/tarefas-com-status[?status=...]",
    )
  })

  it("outras colunas inexistentes em tarefas do MOTOR ou 'status' em tarefas de negócio mantêm 'Coluna desconhecida'", async () => {
    const fake = dbFake({ tarefas: [] })
    const service = montarService("gerenteagentes", fake)

    await expect(
      service.listar(projeto("gerenteagentes", 640), "tarefas", { filters: { foo: "bar" } }),
    ).rejects.toThrow("Coluna desconhecida: foo")

    await expect(
      service.listar(projeto("negocio-gtg", 8496), "tarefas", { filters: { status: "open" } }),
    ).rejects.toThrow("Coluna desconhecida: status")
  })
})
