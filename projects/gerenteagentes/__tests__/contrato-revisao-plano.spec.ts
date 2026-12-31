import { describe, expect, it } from "vitest"

type ValidadorAjv = ((data: unknown) => boolean) & { errors?: Array<{ instancePath?: string; message?: string }> | null }
// ajv v6 é dependência transitiva do monorepo (via ESLint); sem tipos próprios.
// Mesmo padrão de __tests__/prompts-agentes.spec.ts.
const AjvCtor: new (options: Record<string, unknown>) => ValidadorAjv = require("ajv").default ?? require("ajv")
import { OUTPUT_CONTRACT_CATALOG, outputContractDefault } from "../src/prompts/output-contract-catalog"

/**
 * Contrato `analista.revisao_plano` — funcionalidade 9 (revisao-de-plano-analista),
 * subtarefa 2470: entrada no OUTPUT_CONTRACT_CATALOG (fonte única do projeto para
 * prompts_contratos/prompts_contratos_versoes via PromptBootstrap e
 * sincronizarCatalogoPrompts) com schema, exemplo e instruções.
 *
 * As restrições de ORDEM/DEPENDÊNCIA/CICLO (não expressáveis em JSON Schema e
 * nem cobertas pelo subconjunto de validateJsonSchema do motor) são testadas em
 * motor-v3/test/plan-review-response.test.ts, contra a função pura
 * `validatePlanReviewResponse` (motor-v3/src/review/planReviewResponse.ts).
 */

const ajv = new AjvCtor({ allErrors: true }) as { compile: (schema: unknown) => ((data: unknown) => boolean) & { errors?: null | Array<{ instancePath?: string; message?: string }> } }

/** Visão tipada mínima do JSON Schema publicado (evita `any` no spec). */
interface SchemaNode {
  type?: string
  minItems?: number
  maxItems?: number
  required?: string[]
  enum?: string[]
  items?: SchemaNode
  properties?: Record<string, SchemaNode>
}

function subtarefaValida(seq: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seq,
    titulo: `Subtarefa ${seq}`,
    scope: `Escopo da subtarefa ${seq}.`,
    acceptance_criteria: [`Critério verificável ${seq}`],
    deliverables: [`Entrega ${seq}`],
    requirements_covered: ["REQ-F-001"],
    depends_on: seq > 1 ? [seq - 1] : [],
    completion_kind: "code_change",
    ...overrides,
  }
}

function planoValido(quantidade: number): Record<string, unknown> {
  const subtarefas = Array.from({ length: quantidade }, (_, i) => subtarefaValida(i + 1))
  return {
    subtarefas,
    requirements: [{ id: "REQ-F-001", description: "Requisito de exemplo" }],
    coverage: [{ requirement: "REQ-F-001", covered_by: subtarefas.map((s) => s.seq as number) }],
    estrategia: { invariantes: ["Nada quebrado"], artefatos_compartilhados: ["contrato"], ordem_de_execucao: subtarefas.map((s) => s.seq as number) },
    resumo_alteracoes: "nenhuma",
  }
}

describe("catálogo — entrada analista.revisao_plano", () => {
  const contrato = outputContractDefault("analista.revisao_plano")

  it("existe no catálogo de contratos com schema, exemplo e instruções", () => {
    expect(contrato).toBeDefined()
    expect(OUTPUT_CONTRACT_CATALOG.filter((item) => item.key === "analista.revisao_plano")).toHaveLength(1)
    expect(contrato!.title).toBeTruthy()
    expect(contrato!.description).toBeTruthy()
    expect(contrato!.schema).toBeTruthy()
    expect(contrato!.example).toBeTruthy()
    expect(contrato!.instructions).toBeTruthy()
  })

  it("schema declara objeto raiz com subtarefas 1..20 e os campos do plano completo", () => {
    const schema = contrato!.schema as SchemaNode
    expect(schema.type).toBe("object")
    for (const field of ["subtarefas", "requirements", "coverage", "estrategia", "resumo_alteracoes"]) {
      expect(schema.required).toContain(field)
      expect(schema.properties?.[field]).toBeDefined()
    }
    const subtarefas = schema.properties?.subtarefas
    expect(subtarefas?.type).toBe("array")
    expect(subtarefas?.minItems).toBe(1)
    expect(subtarefas?.maxItems).toBe(20)
  })

  it("subtarefa exige completion_kind com os 4 valores e torna justificativa opcional", () => {
    const schema = contrato!.schema as SchemaNode
    const item = schema.properties?.subtarefas?.items
    expect(item?.required).toContain("completion_kind")
    expect(item?.required).not.toContain("justificativa")
    expect(item?.properties?.completion_kind?.enum).toEqual(["code_change", "analysis", "no_code_change", "external_operation"])
    expect(item?.properties?.justificativa).toBeDefined()
    for (const field of ["seq", "titulo", "scope", "acceptance_criteria", "deliverables", "requirements_covered", "depends_on"]) {
      expect(item?.required).toContain(field)
    }
  })

  it("instruções ensinam o schema e a regra 1..20", () => {
    const instrucoes = contrato!.instructions
    expect(instrucoes).toMatch(/no m[áa]ximo 20/)
    expect(instrucoes).toMatch(/no m[íi]nimo 1/)
    expect(instrucoes).toContain("completion_kind")
    expect(instrucoes).toContain("depends_on")
    expect(instrucoes).toContain("resumo_alteracoes")
    expect(instrucoes).toContain("seq")
    // Regras duras do revisor presentes nas instruções do contrato.
    expect(instrucoes).toMatch(/EXATAMENTE igual/)
    expect(instrucoes).toMatch(/NÃO crie subtarefa que não decorra do pedido original/)
  })
})

describe("contrato analista.revisao_plano — validação ajv (draft-07)", () => {
  const contrato = outputContractDefault("analista.revisao_plano")!
  const validar = ajv.compile(contrato.schema as Record<string, unknown>)

  it("o exemplo do contrato passa na validação", () => {
    expect(validar(contrato.example)).toBe(true)
  })

  it("plano com 1 subtarefa passa", () => {
    expect(validar(planoValido(1))).toBe(true)
  })

  it("plano com 20 subtarefas passa", () => {
    expect(validar(planoValido(20))).toBe(true)
  })

  it("plano com 0 subtarefas é rejeitado (minItems 1)", () => {
    expect(validar(planoValido(0))).toBe(false)
  })

  it("plano com 21 subtarefas é rejeitado (maxItems 20)", () => {
    expect(validar(planoValido(21))).toBe(false)
  })

  it("completion_kind desconhecido é rejeitado", () => {
    const plano = planoValido(1)
    ;(plano.subtarefas as Array<Record<string, unknown>>)[0].completion_kind = "refactor"
    expect(validar(plano)).toBe(false)
  })

  it("completion_kind ausente é rejeitado (obrigatório)", () => {
    const plano = planoValido(1)
    delete (plano.subtarefas as Array<Record<string, unknown>>)[0].completion_kind
    expect(validar(plano)).toBe(false)
  })

  it("justificativa opcional: ausente passa, presente como string passa", () => {
    expect(validar(planoValido(1))).toBe(true)
    const plano = planoValido(1)
    ;(plano.subtarefas as Array<Record<string, unknown>>)[0].justificativa = "Item alterado pelo revisor."
    expect(validar(plano)).toBe(true)
  })
})

describe("contrato analista.plano_ou_perguntas — permanece intocado (funcionalidade 9 não o altera)", () => {
  it("continua com as 3 formas oneOf originais e sem campos do revisor", () => {
    const analista = outputContractDefault("analista.plano_ou_perguntas")!
    const oneOf = (analista.schema as { oneOf: unknown[] }).oneOf
    expect(oneOf).toHaveLength(3)
    expect(analista.instructions).not.toContain("resumo_alteracoes")
    expect(analista.instructions).not.toContain("revisão do plano")
  })
})
