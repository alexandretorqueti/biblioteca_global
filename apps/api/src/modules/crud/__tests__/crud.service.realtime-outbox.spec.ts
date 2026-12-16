// @vitest-environment node
/**
 * task-p2-1298/2214 (B8): CRUD de tarefas/subtarefas do Motor publica via
 * fronteira durável — a linha de outbox nasce no MESMO transaction da mutação
 * (agendarEvento) e a publicação em processo acontece só após o commit
 * (despachar → marca published, B12). O envelope mantém a paridade com o
 * caminho legado (payload/source/roteamento). Caminhos sem fronteira (tabelas
 * homônimas de outros projetos, instâncias unitárias sem ModuleRef) seguem
 * byte-idênticos ao comportamento anterior.
 */
import { describe, expect, it, vi } from "vitest"
import { getTableName } from "drizzle-orm"
import { bigint, int, mysqlTable, text, varchar } from "drizzle-orm/mysql-core"
import type { MySqlTable } from "drizzle-orm/mysql-core"
import type { ConfigService } from "@nestjs/config"
import type { ProjetoResumo } from "@biblioteca-global/shared"
import {
  subtarefas as subtarefasGerente,
  tarefas as tarefasGerente,
} from "../../../../../../projects/gerenteagentes/schema"
import { CrudService } from "../crud.service"
import type { ProjectDbFactory } from "../project-db.factory"
import type { SchemaRegistry } from "../schema-registry"

const tarefasNegocio = mysqlTable("tarefas", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  organizacaoId: bigint("organizacao_id", { mode: "number", unsigned: true }).notNull(),
  titulo: varchar("titulo", { length: 200 }).notNull(),
  descricao: text("descricao"),
})

const LINHAS: Record<string, Array<Record<string, unknown>>> = {
  tarefas: [{ id: 7, titulo: "Tarefa X", descricao: "d", tipo: "desenvolvimento", projetoId: 640, updatedAt: new Date("2026-12-16T10:00:00.000Z") }],
  subtarefas: [{ id: 11, tarefaId: 7, seq: 1, titulo: "Subtarefa S", status: "pending", resultado: null }],
  projetos_captados: [{ id: 640, slug: "gerenteagentes" }],
  tarefa_dependencias: [],
}

function chain(rows: Record<string, Array<Record<string, unknown>>>, eventos: string[], papel: string) {
  return {
    select: () => ({
      from: (tabela: MySqlTable) => {
        const resultado = rows[getTableName(tabela)] ?? []
        const terminal = () =>
          Object.assign(Promise.resolve(resultado), {
            limit: async () => resultado,
            orderBy: () => ({ limit: async () => resultado }),
          })
        return { where: terminal }
      },
    }),
    insert: () => ({
      values: async () => {
        eventos.push(`${papel}:insert`)
        return [{ insertId: 11 }]
      },
    }),
    update: () => ({
      set: () => ({
        where: async () => {
          eventos.push(`${papel}:update`)
          return [{ affectedRows: 1 }]
        },
      }),
    }),
    delete: () => ({
      where: async () => {
        eventos.push(`${papel}:delete`)
        return [{ affectedRows: 1 }]
      },
    }),
    execute: async () => {
      eventos.push(`${papel}:execute`)
      return []
    },
  } as any
}

function projeto(slug: string, id: number): ProjetoResumo {
  return { id, nome: slug, slug, perfil: "admin" }
}

function montar(opts?: { boundary?: boolean; negocio?: boolean }) {
  const eventos: string[] = []
  const tx = chain(LINHAS, eventos, "tx")
  const db = chain(LINHAS, eventos, "db")
  let transacoesAbertas = 0
  let transacaoCommitada = false
  db.transaction = async (fn: (t: unknown) => Promise<unknown>) => {
    transacoesAbertas += 1
    const r = await fn(tx)
    transacaoCommitada = true
    return r
  }
  const boundary = {
    agendarEvento: vi.fn(async (_executor: unknown, input: Record<string, unknown>) => {
      eventos.push("tx:agendar")
      expect(_executor).toBe(tx)
      return "evt-duravel"
    }),
    despachar: vi.fn(async () => {
      eventos.push("pos-commit:despachar")
      expect(transacaoCommitada).toBe(true)
    }),
  }
  const registry: SchemaRegistry = {
    tabelasDoProjeto(slug: string) {
      if (slug === "negocio-gtg") return { tarefas: tarefasNegocio }
      if (slug === "gerenteagentes") {
        return opts?.negocio
          ? { tarefas: tarefasNegocio }
          : { tarefas: tarefasGerente, subtarefas: subtarefasGerente }
      }
      return undefined
    },
    projetosCarregados() {
      return ["negocio-gtg", "gerenteagentes"]
    },
  } as unknown as SchemaRegistry
  const factory = { obter: async () => db } as unknown as ProjectDbFactory
  const configService = { get: () => undefined } as unknown as ConfigService
  const publicar = vi.fn()
  const moduleRef = opts?.boundary === false ? undefined : ({ get: () => boundary } as never)
  const service = new CrudService(
    registry,
    factory,
    configService,
    { publicar } as never,
    undefined,
    moduleRef,
  )
  return { service, boundary, eventos, publicar, tx, db, transacoes: () => transacoesAbertas }
}

describe("CrudService — publicação durável via outbox (task-p2-1298/2214)", () => {
  it("criar tarefa do MOTOR: insert + outbox no mesmo tx; despachar só após o commit", async () => {
    const { service, boundary, eventos, publicar } = montar({ boundary: true })

    const linha = await service.criar(projeto("gerenteagentes", 640), "tarefas", {
      titulo: "Tarefa X",
      descricao: "d",
      tipo: "desenvolvimento",
      projeto_id: 640,
    })

    expect(linha.id).toBe(7) // detalhar relê a linha do fake
    expect(boundary.agendarEvento).toHaveBeenCalledTimes(1)
    const input = boundary.agendarEvento.mock.calls[0]![1] as Record<string, unknown>
    expect(input).toMatchObject({ taskId: 11, type: "task.created", projectId: 640 })
    expect(input.payload).toMatchObject({
      id: 11,
      titulo: "Tarefa X",
      managedProjectId: 640,
      dependsOnTaskIds: [],
      tipo: "desenvolvimento",
    })
    expect(boundary.despachar).toHaveBeenCalledWith(expect.anything(), 11, ["evt-duravel"], "crud")
    // publicação direta fire-and-forget não acontece quando a fronteira está ativa
    expect(publicar).not.toHaveBeenCalled()
    // ordem: mutação no tx → agendamento no mesmo tx → publicação pós-commit
    expect(eventos).toEqual(["tx:insert", "tx:execute", "tx:agendar", "pos-commit:despachar"])
  })

  it("atualizar tarefa do MOTOR: UPDATE + evento no mesmo tx, envelope task.updated", async () => {
    const { service, boundary, publicar } = montar({ boundary: true })

    await service.atualizar(projeto("gerenteagentes", 640), "tarefas", 7, { titulo: "Tarefa Y" })

    expect(boundary.agendarEvento).toHaveBeenCalledTimes(1)
    const input = boundary.agendarEvento.mock.calls[0]![1] as Record<string, unknown>
    expect(input).toMatchObject({ taskId: 7, type: "task.updated", projectId: 640 })
    expect(boundary.despachar).toHaveBeenCalledWith(expect.anything(), 7, ["evt-duravel"], "crud")
    expect(publicar).not.toHaveBeenCalled()
  })

  it("criar subtarefa do MOTOR: evento subtask.created keyed na tarefa pai, com subtaskId", async () => {
    const { service, boundary, publicar } = montar({ boundary: true })

    await service.criar(projeto("gerenteagentes", 640), "subtarefas", {
      tarefa_id: 7,
      seq: 1,
      titulo: "Subtarefa S",
      status: "pending",
    })

    expect(boundary.agendarEvento).toHaveBeenCalledTimes(1)
    const input = boundary.agendarEvento.mock.calls[0]![1] as Record<string, unknown>
    expect(input).toMatchObject({ taskId: 7, subtaskId: 11, type: "subtask.created", projectId: 640 })
    expect(input.payload).toMatchObject({ id: 11, tarefaId: 7, seq: 1, managedProjectId: 640 })
    expect(boundary.despachar).toHaveBeenCalledWith(expect.anything(), 7, ["evt-duravel"], "crud")
    expect(publicar).not.toHaveBeenCalled()
  })

  it("remover subtarefa do MOTOR: DELETE + subtask.deleted no mesmo tx (payload da linha prévia)", async () => {
    const { service, boundary, publicar } = montar({ boundary: true })

    await service.remover(projeto("gerenteagentes", 640), "subtarefas", 11)

    expect(boundary.agendarEvento).toHaveBeenCalledTimes(1)
    const input = boundary.agendarEvento.mock.calls[0]![1] as Record<string, unknown>
    expect(input).toMatchObject({ taskId: 7, subtaskId: 11, type: "subtask.deleted" })
    expect(input.payload).toMatchObject({ id: 11, tarefaId: 7, status: "pending" })
    expect(boundary.despachar).toHaveBeenCalledWith(expect.anything(), 7, ["evt-duravel"], "crud")
    expect(publicar).not.toHaveBeenCalled()
  })

  it("remover tarefa do MOTOR: nenhum evento durável (B7) e nenhuma publicação direta", async () => {
    const { service, boundary, publicar, eventos } = montar({ boundary: true })

    await service.remover(projeto("gerenteagentes", 640), "tarefas", 7)

    expect(boundary.agendarEvento).not.toHaveBeenCalled()
    expect(boundary.despachar).not.toHaveBeenCalled()
    expect(publicar).not.toHaveBeenCalled()
    // a exclusão ocorreu dentro do tx durável
    expect(eventos).toContain("tx:delete")
  })

  it("tabela homônima de OUTRO projeto: caminho legado intacto, sem tx durável", async () => {
    const { service, boundary, publicar, transacoes } = montar({ negocio: true })

    const linha = await service.criar(projeto("negocio-gtg", 8496), "tarefas", {
      organizacao_id: 1,
      titulo: "Tarefa GTG",
    })

    expect(linha.id).toBe(7)
    expect(transacoes()).toBe(0)
    expect(boundary.agendarEvento).not.toHaveBeenCalled()
    // publicarEventoCrud ignora homônimos não-Motor → nenhuma publicação
    expect(publicar).not.toHaveBeenCalled()
  })

  it("sem ModuleRef (instância unitária legado): publicarEventoCrud direto continua valendo", async () => {
    const { service, publicar } = montar({ boundary: false })

    await service.criar(projeto("gerenteagentes", 640), "tarefas", {
      titulo: "Tarefa X",
      descricao: "d",
      tipo: "desenvolvimento",
      projeto_id: 640,
    })

    // fallback legado: publicação direta (fire-and-forget) preservada
    expect(publicar).toHaveBeenCalledTimes(1)
    const envelope = publicar.mock.calls[0]![0] as Record<string, unknown>
    // no caminho legado o taskId vem do `detalhar` pós-mutação (linha 7 no fake)
    expect(envelope).toMatchObject({ source: "crud", type: "task.created", taskId: 7, projectId: 640 })
  })
})
