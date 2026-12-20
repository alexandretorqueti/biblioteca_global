// @vitest-environment node
/**
 * Spec de validação da config DEFINITIVA do NicaPetShop
 * (macro-nicapetshop-4/10, subtarefa 1 — substituição da config PROVISÓRIA
 * do bootstrap `nicapetshop_meta` pela config do plano geracoes_projeto #12).
 *
 * Cobre os critérios de aceite da subtarefa:
 * (a) geradorSistemaConfigSchema (packages/shared, .strict()) faz parse da
 *     config sem erro — nenhum campo fora do contrato;
 * (b) validarConfigContraSchema da config contra as tabelas de
 *     projects/nicapetshop/schema.ts não reporta problemas (resources
 *     'cliente'/'pet' existem; campos/hiddenColumns referenciados existem);
 * (c) asserções estruturais: grupo 'Cadastros' com paths 'clientes'/'pets';
 *     children da tela cliente == [{childResource:'pet', fkField:'clienteId'}];
 *     máscaras telefone/cep e validators nomeCompleto/telefone/cep presentes
 *     nos fields; idade min 0/max 40; tipo select cachorro/gato; clienteId
 *     multipleChoice; defaultOrderBy nome asc nas duas telas;
 *     columnLabels/hiddenColumns presentes.
 *
 * Padrão de referência: apps/web/src/project/registry/__tests__/projects.test.ts
 * (spec estrutural de config de projeto madura).
 */
import { describe, expect, it } from "vitest"
import { geradorSistemaConfigSchema } from "@biblioteca-global/shared"
import {
  coletarTabelas,
  validarConfigContraSchema,
} from "@biblioteca-global/schema-tools"
import * as schema from "../schema"
import { config } from "../config"

const tabelas = coletarTabelas(schema as Record<string, unknown>)

function telaDoItem(path: string) {
  const item = config.groups
    .flatMap((grupo) => grupo.items)
    .find((i) => i.path === path)
  expect(item).toBeDefined()
  expect(item!.screen.kind).toBe("cadastro")
  return item!.screen.kind === "cadastro" ? item!.screen : fail("screen não cadastro")
}

function fail(motivo: string): never {
  throw new Error(motivo)
}

describe("nicapetshop config definitiva (plano #12)", () => {
  it("(a) passa no zod estrito geradorSistemaConfigSchema sem erro", () => {
    expect(() => geradorSistemaConfigSchema.parse(config)).not.toThrow()
    const parsada = geradorSistemaConfigSchema.parse(config)
    expect(parsada.app.name).toBe("NicaPetShop")
  })

  it("(b) validarConfigContraSchema não reporta problemas (resources e campos existem)", () => {
    // Resources 'cliente' e 'pet' existem no schema do projeto.
    expect(Object.keys(tabelas)).toEqual(
      expect.arrayContaining(["cliente", "pet"]),
    )
    expect(() => validarConfigContraSchema(config, tabelas)).not.toThrow()
  })

  it("não referencia mais a tabela placeholder nicapetshop_meta nem é PROVISÓRIA", () => {
    const serializada = JSON.stringify(config)
    expect(serializada).not.toContain("nicapetshop_meta")
    expect(serializada).not.toContain("PROVISÓRIO")
  })

  it("(c1) grupo único 'Cadastros' com os dois itens de path estável", () => {
    expect(config.groups).toHaveLength(1)
    const grupo = config.groups[0]!
    expect(grupo.id).toBe("cadastros")
    expect(grupo.label).toBe("Cadastros")
    expect(grupo.items.map((item) => item.path)).toEqual(["clientes", "pets"])
    expect(grupo.items.map((item) => item.label)).toEqual(["Clientes", "Pets"])
  })

  it("(c2) tela Clientes: resource cliente, campos completos com máscaras/validators e master-detail", () => {
    const tela = telaDoItem("clientes")
    expect(tela.resource).toBe("cliente")

    const campos = tela.fields ?? []
    const porNome = new Map(campos.map((f) => [f.name, f]))
    expect([...porNome.keys()].sort()).toEqual(
      [
        "bairro",
        "cep",
        "cidade",
        "email",
        "endereco",
        "estado",
        "nome",
        "numero",
        "observacoes",
        "telefone",
      ].sort(),
    )

    // nome: required + validator nomeCompleto + fullWidth (espelha annotation).
    expect(porNome.get("nome")).toMatchObject({
      label: "Nome",
      type: "text",
      required: true,
      validator: "nomeCompleto",
      fullWidth: true,
    })
    // telefone: required + mask telefone + validator telefone.
    expect(porNome.get("telefone")).toMatchObject({
      required: true,
      mask: "telefone",
      validator: "telefone",
    })
    // email: type email (validação de formato nativa).
    expect(porNome.get("email")?.type).toBe("email")
    // cep: mask cep + validator cep.
    expect(porNome.get("cep")).toMatchObject({
      mask: "cep",
      validator: "cep",
    })
    // observacoes: textarea.
    expect(porNome.get("observacoes")?.type).toBe("textarea")
    // Campos de endereço opcionais (sem required).
    for (const campo of ["endereco", "numero", "bairro", "cidade", "estado"]) {
      expect(porNome.get(campo)?.required ?? false).toBe(false)
    }

    // Master-detail: pets do cliente via FK clienteId.
    expect(tela.children).toEqual([
      { childResource: "pet", fkField: "clienteId", label: "Pets do cliente" },
    ])

    // Ordenação estável por nome asc + overrides pt-BR.
    expect(tela.defaultOrderBy).toEqual([{ campo: "nome", direction: "asc" }])
    // task-p18-1317: grid de Clientes exibe apenas id/nome/email — demais
    // colunas de dados ocultadas via hiddenColumns (formulário mantém fields).
    expect(tela.overrides?.hiddenColumns).toEqual([
      "createdAt",
      "updatedAt",
      "telefone",
      "endereco",
      "numero",
      "bairro",
      "cidade",
      "estado",
      "cep",
      "observacoes",
    ])
    expect(tela.overrides?.columnLabels).toBeDefined()
    expect(Object.keys(tela.overrides?.columnLabels ?? {})).toEqual(
      expect.arrayContaining(["id", "nome", "telefone", "cep"]),
    )
  })

  it("(c3) tela Pets: resource pet, tipo select do enum, idade 0–40 e clienteId múltipla escolha", () => {
    const tela = telaDoItem("pets")
    expect(tela.resource).toBe("pet")

    const porNome = new Map((tela.fields ?? []).map((f) => [f.name, f]))
    expect([...porNome.keys()].sort()).toEqual(
      ["clienteId", "idade", "nome", "raca", "tipo"].sort(),
    )

    // nome: required; SEM validator (pets aceitam um único nome — o
    // nomeCompleto é exclusivo dos clientes).
    expect(porNome.get("nome")).toMatchObject({ required: true })
    expect(porNome.get("nome")?.validator).toBeUndefined()
    // tipo: select com opções do enum ('cachorro' | 'gato').
    expect(porNome.get("tipo")).toMatchObject({
      type: "select",
      required: true,
      options: [
        { label: "Cachorro", value: "cachorro" },
        { label: "Gato", value: "gato" },
      ],
    })
    // raca: opcional.
    expect(porNome.get("raca")?.required ?? false).toBe(false)
    // idade: number required, min 0 / max 40.
    expect(porNome.get("idade")).toMatchObject({
      type: "number",
      required: true,
      min: 0,
      max: 40,
    })
    // clienteId: multipleChoice inferida da FK para cliente, displayField nome.
    expect(porNome.get("clienteId")).toMatchObject({
      type: "multipleChoice",
      required: true,
      multipleChoice: {
        resource: "cliente",
        idField: "id",
        displayField: "nome",
      },
    })

    // Ordenação estável por nome asc + overrides pt-BR.
    expect(tela.defaultOrderBy).toEqual([{ campo: "nome", direction: "asc" }])
    expect(tela.overrides?.hiddenColumns).toEqual(["createdAt", "updatedAt"])
    expect(tela.overrides?.columnLabels).toBeDefined()
  })

  it("ícones resolvidos pelo mapa defaultIconMap (sem 'pets' — não existe no mapa)", () => {
    const mapaIcons = new Set([
      "dashboard",
      "home",
      "people",
      "groups",
      "accounts",
      "documentacao",
      "description",
      "folder",
      "grid",
      "table",
      "list",
      "viewlist",
      "settings",
    ])
    for (const item of config.groups.flatMap((g) => g.items)) {
      expect(item.icon).toBeDefined()
      expect(mapaIcons.has(item.icon!)).toBe(true)
    }
    const clientes = config.groups[0]!.items.find((i) => i.path === "clientes")
    expect(clientes?.icon).toBe("people")
  })
})
