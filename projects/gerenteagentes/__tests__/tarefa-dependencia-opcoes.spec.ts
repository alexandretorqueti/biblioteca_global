// @vitest-environment node
/**
 * Unitários de `montarOpcoesDependencia` (task-p2-1265 / subtarefa 1):
 * filtro canônico por TASK_STATUS_FINAIS (com preservação de salvos),
 * ordenação mais-nova→mais-antiga, código externalId ?? #id, exclusão selfId.
 */
import { describe, expect, it } from "vitest"
import {
  montarOpcoesDependencia,
  codigoDaTarefa,
  type TarefaDependenciaRow,
} from "../src/shared/tarefa-dependencia-opcoes"
import { TASK_STATUS_FINAIS } from "../src/shared/task-statuses"

function linha(overrides: Partial<TarefaDependenciaRow> & { id: number }): TarefaDependenciaRow {
  return {
    titulo: `Tarefa ${overrides.id}`,
    status: "running",
    createdAt: `2026-01-01T00:00:0${overrides.id % 10}Z`,
    ...overrides,
  }
}

describe("montarOpcoesDependencia", () => {
  it("exclui tarefas em TODOS os status finais de TASK_STATUS_FINAIS", () => {
    const finais = [...TASK_STATUS_FINAIS]
    expect(finais.length).toBeGreaterThan(0)
    const rows = finais.map((status, i) => linha({ id: 100 + i, status }))
    const opcoes = montarOpcoesDependencia(rows)
    expect(opcoes).toEqual([])
  })

  it("mantém tarefas em status não-final", () => {
    const rows = [
      linha({ id: 1, status: "planned" }),
      linha({ id: 2, status: "running" }),
      linha({ id: 3, status: "blocked" }),
      linha({ id: 4, status: "paused" }),
      linha({ id: 5, status: "motor_fix" }),
    ]
    const opcoes = montarOpcoesDependencia(rows)
    expect(opcoes.map((o) => o.id)).toEqual([5, 4, 3, 2, 1])
  })

  it("exclui a própria tarefa (selfId), mesmo com status não-final", () => {
    const rows = [linha({ id: 10 }), linha({ id: 11 })]
    const opcoes = montarOpcoesDependencia(rows, { selfId: 10 })
    expect(opcoes.map((o) => o.id)).toEqual([11])
  })

  it("preserva ids salvos mesmo em status final (regra Alexandre 2026-12-10)", () => {
    const rows = [
      linha({ id: 20, status: "completed" }),
      linha({ id: 21, status: "deployed" }),
      linha({ id: 22, status: "cancelled" }),
      linha({ id: 23, status: "running" }),
    ]
    const opcoes = montarOpcoesDependencia(rows, { salvosIds: [20, 22] })
    expect(opcoes.map((o) => o.id)).toEqual([23, 22, 20])
  })

  it("aceita salvosIds como strings", () => {
    const rows = [linha({ id: 30, status: "failed" }), linha({ id: 31, status: "running" })]
    const opcoes = montarOpcoesDependencia(rows, { salvosIds: ["30"] })
    expect(opcoes.map((o) => o.id)).toEqual([31, 30])
  })

  it("ordena da mais nova para a mais antiga por createdAt", () => {
    const rows = [
      linha({ id: 1, createdAt: "2026-03-01T00:00:00Z" }),
      linha({ id: 2, createdAt: "2026-01-01T00:00:00Z" }),
      linha({ id: 3, createdAt: "2026-02-15T00:00:00Z" }),
    ]
    expect(montarOpcoesDependencia(rows).map((o) => o.id)).toEqual([1, 3, 2])
  })

  it("usa updatedAt como fallback quando createdAt está ausente", () => {
    const rows = [
      linha({ id: 1, createdAt: null, updatedAt: "2026-05-01T00:00:00Z" }),
      linha({ id: 2, createdAt: "2026-04-01T00:00:00Z", updatedAt: null }),
      linha({ id: 3, createdAt: "2026-04-15T00:00:00Z" }),
    ]
    expect(montarOpcoesDependencia(rows).map((o) => o.id)).toEqual([1, 3, 2])
  })

  it("desempata empate/ausência de datas por id decrescente (determinístico)", () => {
    const rows = [
      linha({ id: 41, createdAt: "2026-06-01T00:00:00Z" }),
      linha({ id: 42, createdAt: "2026-06-01T00:00:00Z" }),
      linha({ id: 43, createdAt: null, updatedAt: null }),
      linha({ id: 44, createdAt: null, updatedAt: null }),
    ]
    // Empates com data caem por id desc (42 antes de 41); sem data contam
    // como o mais antigo (-Inf) e vão para o fim, também por id desc (44, 43).
    const ids = montarOpcoesDependencia(rows).map((o) => o.id)
    expect(ids).toEqual([42, 41, 44, 43])
  })

  it("anexa codigo (externalId com fallback #id) e display 'codigo — titulo'", () => {
    const rows = [
      linha({ id: 50, externalId: "task-p2-1229", titulo: "Vitrine", createdAt: "2026-07-03T00:00:00Z" }),
      linha({ id: 51, externalId: "   ", titulo: "Sem código", createdAt: "2026-07-02T00:00:00Z" }),
      linha({ id: 52, externalId: null, titulo: "Nulo", createdAt: "2026-07-01T00:00:00Z" }),
    ]
    const opcoes = montarOpcoesDependencia(rows)
    expect(opcoes.map((o) => o.codigo)).toEqual(["task-p2-1229", "#51", "#52"])
    expect(opcoes[0].display).toBe("task-p2-1229 — Vitrine")
    expect(opcoes[1].display).toBe("#51 — Sem código")
  })

  it("não muta o array de entrada", () => {
    const rows = [
      linha({ id: 60, createdAt: "2026-01-01T00:00:00Z" }),
      linha({ id: 61, createdAt: "2026-02-01T00:00:00Z" }),
    ]
    const snapshot = rows.map((r) => r.id)
    montarOpcoesDependencia(rows)
    expect(rows.map((r) => r.id)).toEqual(snapshot)
  })

  it("tolera payload vazio e status ausente", () => {
    expect(montarOpcoesDependencia([])).toEqual([])
    const rows = [linha({ id: 70, status: undefined })]
    expect(montarOpcoesDependencia(rows).map((o) => o.id)).toEqual([70])
  })
})

describe("codigoDaTarefa", () => {
  it("retorna externalId não vazio (trim)", () => {
    expect(codigoDaTarefa(5, " task-x ")).toBe("task-x")
  })

  it("cai em #id quando externalId vazio/nulo", () => {
    expect(codigoDaTarefa(5, "")).toBe("#5")
    expect(codigoDaTarefa(5, null)).toBe("#5")
    expect(codigoDaTarefa(5, undefined)).toBe("#5")
  })
})
