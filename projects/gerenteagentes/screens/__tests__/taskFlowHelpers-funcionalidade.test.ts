import { describe, expect, it } from "vitest"
import {
  estacoesFuncionalidades,
  funcionalidadeAguardandoDeploy,
  type FlowTaskLike,
  type TipoFuncionalidadeResumo,
} from "../taskFlowHelpers"

// ============================================================================
// Fabrics locais
// ============================================================================

function tarefa(overrides: Partial<FlowTaskLike> & { id: number }): FlowTaskLike {
  return { status: "completed", funcionalidadeId: null, updatedAt: null, ...overrides }
}

function func(id: number, nome: string, status: string): TipoFuncionalidadeResumo {
  return { id, nome, status }
}

// ============================================================================
// R1 — tarefa concluída + funcionalidade 'em_andamento' → estação func-<id>
// ============================================================================

describe("estacoesFuncionalidades — R1 (concluída com funcionalidade em_andamento)", () => {
  it("gera estação func-<idFuncionalidade> com label, statuses e tone corretos", () => {
    const tarefas = [tarefa({ id: 10, funcionalidadeId: 7, updatedAt: "2026-12-01T10:00:00Z" })]
    const funcionalidades = [func(7, "Relatório mensal", "em_andamento")]

    const resultado = estacoesFuncionalidades(tarefas, funcionalidades)

    expect(resultado.estacoes).toEqual([
      {
        id: "func-7",
        label: "Relatório mensal",
        statuses: ["completed", "finalizada"],
        tone: "warning",
      },
    ])
    expect(resultado.tarefaParaEstacao.get(10)).toBe("func-7")
  })

  it("inclui tarefas com status efetivo 'finalizada' no mesmo grupo", () => {
    const tarefas = [
      tarefa({ id: 1, funcionalidadeId: 3, updatedAt: "2026-12-02T08:00:00Z" }),
      tarefa({ id: 2, status: "finalizada", funcionalidadeId: 3, updatedAt: "2026-12-03T08:00:00Z" }),
    ]
    const resultado = estacoesFuncionalidades(tarefas, [func(3, "Painel", "em_andamento")])

    expect(resultado.estacoes).toHaveLength(1)
    expect(resultado.estacoes[0]?.id).toBe("func-3")
    expect(resultado.tarefaParaEstacao.get(1)).toBe("func-3")
    expect(resultado.tarefaParaEstacao.get(2)).toBe("func-3")
  })
})

// ============================================================================
// R3 — fallback: vínculo ausente, funcionalidade não encontrada ou 'concluida'
// ============================================================================

describe("estacoesFuncionalidades — R3 (fallback mantém tarefa em Concluídas)", () => {
  it("tarefa concluída SEM funcionalidade (funcionalidadeId ausente) → nenhuma estação", () => {
    const tarefas = [
      tarefa({ id: 1, funcionalidadeId: undefined }),
      tarefa({ id: 2, funcionalidadeId: null }),
    ]
    const resultado = estacoesFuncionalidades(tarefas, [func(9, "Qualquer", "em_andamento")])

    expect(resultado.estacoes).toEqual([])
    expect(resultado.tarefaParaEstacao.size).toBe(0)
  })

  it("tarefa concluída + funcionalidade 'concluida' → nenhuma estação", () => {
    const tarefas = [tarefa({ id: 5, funcionalidadeId: 1, updatedAt: "2026-12-01T00:00:00Z" })]
    const resultado = estacoesFuncionalidades(tarefas, [func(1, "Deployada", "concluida")])

    expect(resultado.estacoes).toEqual([])
    expect(resultado.tarefaParaEstacao.size).toBe(0)
  })

  it("vínculo para funcionalidade inexistente na lista → nenhuma estação", () => {
    const tarefas = [tarefa({ id: 6, funcionalidadeId: 99, updatedAt: "2026-12-01T00:00:00Z" })]
    const resultado = estacoesFuncionalidades(tarefas, [func(1, "Outra", "em_andamento")])

    expect(resultado.estacoes).toEqual([])
    expect(resultado.tarefaParaEstacao.size).toBe(0)
  })

  it("status que não são de conclusão (running, deployed, closed) nunca geram estação", () => {
    const tarefas = [
      tarefa({ id: 7, status: "running", funcionalidadeId: 1 }),
      tarefa({ id: 8, status: "deployed", funcionalidadeId: 1 }),
      tarefa({ id: 9, status: "closed", funcionalidadeId: 1 }),
    ]
    const resultado = estacoesFuncionalidades(tarefas, [func(1, "Relatório", "em_andamento")])

    expect(resultado.estacoes).toEqual([])
    expect(resultado.tarefaParaEstacao.size).toBe(0)
  })
})

// ============================================================================
// R5 — funcionalidade em_andamento sem tarefas concluídas → nenhuma estação
// ============================================================================

describe("estacoesFuncionalidades — R5 (sem tarefas elegíveis não gera estação)", () => {
  it("funcionalidade em_andamento sem nenhuma tarefa concluída → lista vazia", () => {
    const tarefas = [tarefa({ id: 1, status: "running", funcionalidadeId: 2 })]
    const funcionalidades = [func(2, "Funcionalidade nova", "em_andamento")]

    const resultado = estacoesFuncionalidades(tarefas, funcionalidades)

    expect(resultado.estacoes).toEqual([])
    expect(resultado.tarefaParaEstacao.size).toBe(0)
  })

  it("lista de tarefas vazia → nenhuma estação", () => {
    const resultado = estacoesFuncionalidades([], [func(2, "Funcionalidade nova", "em_andamento")])
    expect(resultado.estacoes).toEqual([])
    expect(resultado.tarefaParaEstacao.size).toBe(0)
  })
})

// ============================================================================
// R2 — ordenação de estações pelo maior updatedAt do grupo (mais recente 1º)
// ============================================================================

describe("estacoesFuncionalidades — R2 (ordenação por maior updatedAt)", () => {
  it("duas funcionalidades: estação com tarefa mais recente vem primeiro", () => {
    const tarefas = [
      tarefa({ id: 10, funcionalidadeId: 1, updatedAt: "2026-11-01T00:00:00Z" }),
      tarefa({ id: 20, funcionalidadeId: 2, updatedAt: "2026-12-05T00:00:00Z" }),
    ]
    const funcionalidades = [
      func(1, "Mais antiga", "em_andamento"),
      func(2, "Mais recente", "em_andamento"),
    ]

    const resultado = estacoesFuncionalidades(tarefas, funcionalidades)

    expect(resultado.estacoes.map((e) => e.id)).toEqual(["func-2", "func-1"])
  })

  it("usa o MAIOR updatedAt do grupo, não a ordem das tarefas", () => {
    const tarefas = [
      // Grupo func-1: tarefa mais recente do grupo é a segunda.
      tarefa({ id: 11, funcionalidadeId: 1, updatedAt: "2026-10-01T00:00:00Z" }),
      tarefa({ id: 12, funcionalidadeId: 1, updatedAt: "2026-12-10T00:00:00Z" }),
      // Grupo func-2: todas mais antigas que o pico de func-1.
      tarefa({ id: 21, funcionalidadeId: 2, updatedAt: "2026-12-09T00:00:00Z" }),
    ]
    const resultado = estacoesFuncionalidades(tarefas, [
      func(1, "Pico recente", "em_andamento"),
      func(2, "Pico antigo", "em_andamento"),
    ])

    expect(resultado.estacoes.map((e) => e.id)).toEqual(["func-1", "func-2"])
  })

  it("updatedAt ausente/inválido não quebra a ordenação (vai para o fim)", () => {
    const tarefas = [
      tarefa({ id: 31, funcionalidadeId: 1, updatedAt: null }),
      tarefa({ id: 32, funcionalidadeId: 2, updatedAt: "2026-12-01T00:00:00Z" }),
      tarefa({ id: 33, funcionalidadeId: 3, updatedAt: "data-invalida" }),
    ]
    const resultado = estacoesFuncionalidades(tarefas, [
      func(1, "Sem data", "em_andamento"),
      func(2, "Com data", "em_andamento"),
      func(3, "Data inválida", "em_andamento"),
    ])

    expect(resultado.estacoes[0]?.id).toBe("func-2")
    // Empate (-Infinity) entre func-1 e func-3: desempate determinístico por id crescente.
    expect(resultado.estacoes.map((e) => e.id)).toEqual(["func-2", "func-1", "func-3"])
  })

  it("não muta as listas de entrada (pureza)", () => {
    const tarefas = [tarefa({ id: 1, funcionalidadeId: 1, updatedAt: "2026-12-01T00:00:00Z" })]
    const funcionalidades = [func(1, "Única", "em_andamento")]
    const tarefasCopia = structuredClone(tarefas)
    const funcsCopia = structuredClone(funcionalidades)

    estacoesFuncionalidades(tarefas, funcionalidades)

    expect(tarefas).toEqual(tarefasCopia)
    expect(funcionalidades).toEqual(funcsCopia)
  })
})

// ============================================================================
// funcionalidadeAguardandoDeploy (unidade)
// ============================================================================

describe("funcionalidadeAguardandoDeploy", () => {
  const funcs = new Map<number, TipoFuncionalidadeResumo>([
    [1, func(1, "Em andamento", "em_andamento")],
    [2, func(2, "Concluída", "concluida")],
  ])

  it("true apenas com vínculo existente e funcionalidade em_andamento", () => {
    expect(funcionalidadeAguardandoDeploy(tarefa({ id: 1, funcionalidadeId: 1 }), funcs)).toBe(true)
  })

  it("false para vínculo ausente, funcionalidade concluída ou inexistente", () => {
    expect(funcionalidadeAguardandoDeploy(tarefa({ id: 1, funcionalidadeId: null }), funcs)).toBe(false)
    expect(funcionalidadeAguardandoDeploy(tarefa({ id: 1, funcionalidadeId: undefined }), funcs)).toBe(false)
    expect(funcionalidadeAguardandoDeploy(tarefa({ id: 1, funcionalidadeId: 2 }), funcs)).toBe(false)
    expect(funcionalidadeAguardandoDeploy(tarefa({ id: 1, funcionalidadeId: 99 }), funcs)).toBe(false)
  })
})
