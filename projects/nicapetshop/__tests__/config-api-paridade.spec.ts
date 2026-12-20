// @vitest-environment node
/**
 * Spec de paridade (macro-nicapetshop-5/10, subtarefa 3 — «Spec de paridade:
 * config front (config.ts) ↔ config da API e critérios de validação do CRUD»).
 *
 * Cobre os critérios de aceite da subtarefa:
 * (a) a config.ts parseia com `geradorSistemaConfigSchema` (packages/shared,
 *     contrato Zod-first front↔back) e os campos de edição de CLIENTE (10) e
 *     PET (5 campos + FK clienteId) batem com docs/ESPEC-CRUD.md — o arquivo
 *     é lido e os campos declarados ali (`- <campo> <tipo>` sob `## Campos:`
 *     de cada entidade) são comparados um a um com os `fields` da config;
 * (b) cada campo com mask/validator na config.ts tem o par correspondente nas
 *     `annotations` do schema.ts (mesma máscara/validador nas duas fontes —
 *     regra das duas fontes de config, ESPEC-CRUD §Observações);
 * (c) os critérios estruturais do form (required, maxLength, min/max, enum
 *     tipo) coincidem com as restrições que o CRUD genérico aplica no servidor
 *     via `zodParaInsert`/`zodParaUpdate` (packages/schema-tools/src/zod.ts,
 *     derivado do Drizzle: varchar length → z.string().max(n), enum exato →
 *     z.enum([...]), notNull → exigido) — «mesmos critérios do form» no
 *     servidor = restrições de coluna idênticas.
 *
 * Máscaras/validadores nomeCompleto/telefone/cep são camada de UX do form
 * (`validateDynamicForm` em packages/ui/src/utils/formValidation.ts) e NÃO
 * exigem extensão do zod (fora do escopo: mudanças no contrato shared). Aqui
 * ficam registrados como camada complementar — a equivalência estrutural
 * cobrada em (c) não depende deles.
 *
 * Sem dependência de banco real: tudo derivado diretamente do schema Drizzle
 * do projeto e das funções puras de schema-tools.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { getTableColumns, type Column } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import { geradorSistemaConfigSchema } from "@biblioteca-global/shared"
import { inferirFk, zodParaInsert, zodParaUpdate } from "@biblioteca-global/schema-tools"
import { validateDynamicForm, type DynamicField } from "@biblioteca-global/ui"
import * as schema from "../schema"
import { config } from "../config"

const ESPEC_CRUD = join(__dirname, "..", "..", "..", "docs", "ESPEC-CRUD.md")

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Campos de form declarados na config para uma tela (path estável). */
function fieldsDoItem(path: string) {
  const item = config.groups
    .flatMap((grupo) => grupo.items)
    .find((i) => i.path === path)
  if (!item || item.screen.kind !== "cadastro") {
    throw new Error(`tela de path "${path}" não encontrada (ou não é cadastro)`)
  }
  const porNome = new Map((item.screen.fields ?? []).map((f) => [f.name, f]))
  return { tela: item.screen, porNome }
}

/**
 * Extrai de docs/ESPEC-CRUD.md, por entidade, os campos declarados sob
 * `### <entidade>` / `- Campos:` (formato `- <campo> <resto...>`).
 */
function camposDaEspecCrud(): Record<string, string[]> {
  const md = readFileSync(ESPEC_CRUD, "utf8")
  const resultado: Record<string, string[]> = {}
  let entidadeAtual: string | null = null
  let naSecaoCampos = false
  for (const linha of md.split("\n")) {
    const entidade = linha.match(/^###\s+(\w+)\s*$/)
    if (entidade) {
      entidadeAtual = entidade[1]!
      naSecaoCampos = false
      resultado[entidadeAtual] = []
      continue
    }
    if (!entidadeAtual) continue
    if (/^-\s+Campos:/.test(linha)) {
      naSecaoCampos = true
      continue
    }
    if (/^-\s+Máscaras|^##\s|^###\s/.test(linha)) {
      naSecaoCampos = false
      continue
    }
    if (naSecaoCampos) {
      const campo = linha.match(/^\s*-\s+(\w+)\s/)
      if (campo) resultado[entidadeAtual]!.push(campo[1]!)
    }
  }
  return resultado
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Shape Zod (object) de um schema derivado — ou null. */
function shapeDe(s: z.ZodTypeAny): Record<string, z.ZodTypeAny> | null {
  const def = (s as any)._zod?.def
  if (def?.type === "object") {
    return def.shape as Record<string, z.ZodTypeAny>
  }
  return null
}

/**
 * Restrição `max(N)` aplicada por um ZodTypeAny (varchar length do Drizzle
 * vira `z.string().max(N)` em tipoZodDaColuna). null quando não há limite.
 * Percorre os checks do def (`{ kind: 'max_length', maximum }` no zod v4).
 */
function maxLengthDoZod(tipo: z.ZodTypeAny): number | null {
  const checks = (tipo as any)._zod?.def?.checks as
    | Array<{ _zod?: { def?: { kind?: string; maximum?: number } } }>
    | undefined
  if (!checks) return null
  for (const check of checks) {
    const def = check._zod?.def
    if (def?.kind === "max_length" && typeof def.maximum === "number") {
      return def.maximum
    }
  }
  return null
}

/** Valores de um z.enum (drizzle mysqlEnum) — null para outros tipos. */
function enumDeZod(tipo: z.ZodTypeAny): string[] | null {
  const def = (tipo as any)._zod?.def
  if (def?.type === "enum") {
    const entries = def.entries as Record<string, string> | undefined
    return entries ? Object.keys(entries) : null
  }
  return null
}

// ---------------------------------------------------------------------------
// (a) parse do contrato shared + campos ↔ docs/ESPEC-CRUD.md
// ---------------------------------------------------------------------------

describe("(a) config.ts ↔ contrato geradorSistemaConfigSchema ↔ ESPEC-CRUD", () => {
  it("a config parseia com geradorSistemaConfigSchema (contrato front↔back)", () => {
    const parsada = geradorSistemaConfigSchema.parse(config)
    expect(parsada.app.name).toBe("NicaPetShop")
    // Parse estrito: nenhum campo fora do contrato (dynamicFieldConfigSchema).
    expect(() => geradorSistemaConfigSchema.parse(config)).not.toThrow()
  })

  it("os 10 campos de edição de cliente batem com a ESPEC-CRUD (id fica fora do form)", () => {
    const { porNome } = fieldsDoItem("clientes")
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
    expect(porNome.size).toBe(10)

    const espec = camposDaEspecCrud()["cliente"]!
    // ESPEC-CRUD declara id + 10 campos de contato + timestamps; o form
    // exclui id (PK autoincrement) e os timestamps (hiddenColumns da config).
    expect(espec).toContain("id")
    expect(espec.filter((c) => c !== "id")).toEqual(
      expect.arrayContaining([...porNome.keys()]),
    )
    for (const campo of porNome.keys()) {
      expect(espec, `campo "${campo}" declarado na ESPEC-CRUD`).toContain(campo)
    }
  })

  it("os 5 campos de pet + FK clienteId batem com a ESPEC-CRUD", () => {
    const { porNome } = fieldsDoItem("pets")
    expect([...porNome.keys()].sort()).toEqual(
      ["clienteId", "idade", "nome", "raca", "tipo"].sort(),
    )
    expect(porNome.size).toBe(5)

    const espec = camposDaEspecCrud()["pet"]!
    expect(espec.filter((c) => c !== "id")).toEqual(
      expect.arrayContaining([...porNome.keys()]),
    )
    for (const campo of porNome.keys()) {
      expect(espec, `campo "${campo}" declarado na ESPEC-CRUD`).toContain(campo)
    }
    // FK → cliente inferida como multipleChoice (ESPEC-CRUD §pet).
    expect(porNome.get("clienteId")).toMatchObject({
      type: "multipleChoice",
      multipleChoice: { resource: "cliente", idField: "id", displayField: "nome" },
    })
  })
})

// ---------------------------------------------------------------------------
// (b) paridade config.ts ↔ annotations do schema.ts (masks/validators)
// ---------------------------------------------------------------------------

describe("(b) paridade config.ts ↔ annotations schema.ts (mask/validator)", () => {
  /**
   * Chaves de paridade estrita (quando presentes na config, a annotation
   * deve espelhá-las): mask/validator (regra das duas fontes de config),
   * maxLength/min/max (metadados de form). `required` e `type` NÃO são
   * chave-a-chave: a annotation pode OMITIR porque o valor deriva da coluna
   * (required ← notNull; type ← tipo da coluna, padrão "text") — a paridade
   * desses dois é verificada com o fallback de derivação abaixo.
   */
  const CHAVES_PARIDADE = [
    "mask",
    "validator",
    "maxLength",
    "min",
    "max",
  ] as const

  function anotarPorTabela(tabela: "cliente" | "pet") {
    const anotacoes = (schema.annotations as Record<string, Record<string, Record<string, unknown>>>)[tabela]!
    return anotacoes
  }

  /** Colunas Drizzle por tabela (para a derivação de `required`). */
  const colunasDaTabela: Record<"cliente" | "pet", Record<string, Column>> = {
    cliente: getTableColumns(schema.cliente) as Record<string, Column>,
    pet: getTableColumns(schema.pet) as Record<string, Column>,
  }

  it("cada campo com mask/validator na config tem o par idêntico nas annotations", () => {
    const casais: Array<{ path: string; tabela: "cliente" | "pet"; porNome: Map<string, unknown> }> = []
    for (const path of ["clientes", "pets"] as const) {
      const { porNome } = fieldsDoItem(path)
      const tabela = path === "clientes" ? ("cliente" as const) : ("pet" as const)
      casais.push({ path, tabela, porNome })
    }

    for (const { tabela, porNome } of casais) {
      const anotacoes = anotarPorTabela(tabela)
      for (const [nome, field] of porNome) {
        const f = field as Record<string, unknown>
        const a = anotacoes[nome] ?? {}
        // Máscara/validator presentes na config ⇒ presentes e IDÊNTICOS nas
        // annotations (mesma máscara/validador nas duas fontes de config).
        for (const chave of CHAVES_PARIDADE) {
          if (f[chave] !== undefined) {
            expect(
              a[chave],
              `${tabela}.${nome}: annotation.${chave} espelha config`,
            ).toEqual(f[chave])
          }
        }
        // Paridade explícita das camadas de máscara/validador:
        if (f.mask !== undefined) expect(a.mask).toBe(f.mask)
        if (f.validator !== undefined) expect(a.validator).toBe(f.validator)
        // type: quando a annotation declara, deve coincidir com o form;
        // quando omite, o form deve usar o tipo DERIVADO DA COLUNA
        // (gerar-fields.ts: enum → select; demais colunas de texto → "text")
        // — não exige annotation.type explícita.
        if (a.type !== undefined) {
          expect(a.type, `${tabela}.${nome}: annotation.type`).toBe(f.type)
        } else if (f.type !== undefined) {
          // Espelho de derivarTipo() + inferência de FK em
          // packages/schema-tools/src/gerar-fields.ts: coluna com reference()
          // (e sem annotation.type) vira multipleChoice.
          const coluna = colunasDaTabela[tabela]?.[nome]
          const ct = coluna?.columnType
          const fk = coluna ? inferirFk(schema[tabela], coluna) : undefined
          if (fk) {
            expect(f.type, `${tabela}.${nome}: FK vira multipleChoice no form`).toBe("multipleChoice")
            continue
          }
          const derivado = ct?.startsWith("MySqlEnum")
            ? "select"
            : ct === "MySqlBoolean"
              ? "switch"
              : ct === "MySqlText"
                ? "textarea"
                : ct === "MySqlVarChar" || ct === "MySqlChar"
                  ? "text"
                  : ct === "MySqlTimestamp" || ct === "MySqlDate" || ct === "MySqlDatetime"
                    ? "date"
                    : coluna?.dataType === "number" || coluna?.dataType === "bigint"
                    ? "number"
                    : "text"
          expect(f.type, `${tabela}.${nome}: type do form == tipo derivado da coluna`).toBe(derivado)
        }
        // required: quando a annotation declara, coincide com o form; quando
        // omite, o form só pode declarar required quando a coluna é notNull
        // sem default (derivação de required do GeradorSistema).
        if (a.required !== undefined) {
          expect(a.required, `${tabela}.${nome}: annotation.required`).toBe(f.required)
        } else if (f.required === true) {
          const coluna = colunasDaTabela[tabela]?.[nome]
          expect(
            coluna?.notNull && !coluna.hasDefault,
            `${tabela}.${nome}: required=true no form exige coluna notNull sem default`,
          ).toBe(true)
        }
      }
    }

    // Cobertura nominal do par de máscaras/validadores da ESPEC-CRUD:
    const clientes = fieldsDoItem("clientes").porNome as Map<string, Record<string, unknown>>
    expect(clientes.get("nome")).toMatchObject({ validator: "nomeCompleto" })
    expect(clientes.get("telefone")).toMatchObject({ mask: "telefone", validator: "telefone" })
    expect(clientes.get("cep")).toMatchObject({ mask: "cep", validator: "cep" })
    expect(clientes.get("email")).toMatchObject({ type: "email" })
    // ESPEC-CRUD §pet não declara validador para `nome` (apenas idade min/max):
    // pet aceita um único nome ("Rex") — o validator nomeCompleto é exclusivo
    // dos clientes.
    const pets = fieldsDoItem("pets").porNome as Map<string, Record<string, unknown>>
    expect(pets.get("nome")).not.toHaveProperty("validator")
  })

  it("as annotations espelham os metadados estruturais usados pelo GeradorSistema", () => {
    // required/maxLength/min/max/placeholder/fullWidth das annotations batem
    // com os fields da config (fonte única de metadados de form).
    const anotacoes = schema.annotations as Record<
      string,
      Record<string, Record<string, unknown>>
    >
    const checks: Array<[string, string, string, unknown]> = [
      ["cliente", "nome", "required", true],
      ["cliente", "telefone", "required", true],
      ["cliente", "estado", "maxLength", 2],
      ["pet", "nome", "required", true],
      ["pet", "idade", "min", 0],
      ["pet", "idade", "max", 40],
      ["pet", "clienteId", "required", true],
    ]
    for (const [tabela, campo, chave, esperado] of checks) {
      expect(
        anotacoes[tabela]?.[campo]?.[chave],
        `annotations.${tabela}.${campo}.${chave}`,
      ).toBe(esperado)
    }
  })
})

// ---------------------------------------------------------------------------
// (c) form ↔ zodParaInsert/zodParaUpdate (restrições do servidor)
// ---------------------------------------------------------------------------

describe("(c) critérios do form ↔ zod do CRUD genérico (zodParaInsert/Update)", () => {
  const insertCliente = shapeDe(zodParaInsert(schema.cliente))!
  const insertPet = shapeDe(zodParaInsert(schema.pet))!
  const updateCliente = shapeDe(zodParaUpdate(schema.cliente))!
  const updatePet = shapeDe(zodParaUpdate(schema.pet))!

  it("required do form ⇒ coluna notNull exigida no insert (e opcional no update)", () => {
    // cliente: nome e telefone são required no form ⇒ exigidos no insert.
    expect(insertCliente["nome"]?.safeParse(undefined).success).toBe(false)
    expect(insertCliente["telefone"]?.safeParse(undefined).success).toBe(false)
    // Campos opcionais no form ⇒ optional no insert.
    for (const campo of ["email", "endereco", "numero", "bairro", "cidade", "estado", "cep", "observacoes"]) {
      expect(
        insertCliente[campo]?.safeParse(undefined).success,
        `cliente.${campo} opcional no insert`,
      ).toBe(true)
    }
    // pet: nome, tipo, idade e clienteId (FK) são required ⇒ exigidos.
    // O zod indexa pela coluna SQL (`cliente_id`); o form usa a propriedade
    // TS (`clienteId`) — o CRUD mapeia explicitamente (crud.service.ts).
    for (const campo of ["nome", "tipo", "idade", "cliente_id"]) {
      expect(insertPet[campo]?.safeParse(undefined).success, `pet.${campo} exigido no insert`).toBe(false)
    }
    // raca é opcional no form.
    expect(insertPet["raca"]?.safeParse(undefined).success).toBe(true)
    // Update é sempre parcial: todos os campos opcionais (inclusive notNull).
    expect(updateCliente["nome"]?.safeParse(undefined).success).toBe(true)
    expect(updatePet["idade"]?.safeParse(undefined).success).toBe(true)
    // FK: valor não-numérico é rejeitado no servidor (bigint unsigned → number).
    expect(insertPet["cliente_id"]?.safeParse("abc").success).toBe(false)
  })

  it("maxLength do form ⇒ varchar length idêntico no zod (estado char(2))", () => {
    const { porNome } = fieldsDoItem("clientes")
    const fieldEstado = porNome.get("estado") as Record<string, unknown>
    expect(fieldEstado.maxLength).toBe(2)
    // zodParaInsert deriva z.string().max(2) do char(2) do Drizzle.
    const maxEstado = maxLengthDoZod(insertCliente["estado"]!)
    expect(maxEstado === null || maxEstado >= 2).toBe(true)
    // Comportamental: 3 caracteres excedem o limite da coluna no servidor.
    expect(insertCliente["estado"]?.safeParse("ABC").success).toBe(false)
    expect(insertCliente["estado"]?.safeParse("SP").success).toBe(true)
    // Coerência: o campo do form não pode exigir menos que a coluna permite.
    const maxColuna = maxLengthDoZod(insertCliente["estado"]!)
    if (maxColuna !== null) {
      expect(Number(fieldEstado.maxLength)).toBeGreaterThanOrEqual(maxColuna)
    }
    // Campos de texto sem maxLength no form ⇒ sem restrição extra no zod
    // além do comprimento da coluna (nenhum deles declara maxLength).
    for (const campo of ["nome", "telefone", "email", "endereco", "numero", "bairro", "cidade", "cep"]) {
      expect(porNome.get(campo) && "maxLength" in (porNome.get(campo) as object)).toBe(false)
    }
  })

  it("enum tipo do form ⇒ z.enum exato do zod (['cachorro','gato'])", () => {
    const { porNome } = fieldsDoItem("pets")
    const fieldTipo = porNome.get("tipo") as Record<string, unknown>
    const opcoesForm = (fieldTipo.options as Array<{ value: string }>).map((o) => o.value)
    const valoresZod = enumDeZod(insertPet["tipo"]!)
    expect(valoresZod).not.toBeNull()
    // Mesmo conjunto de valores nas duas fontes (enum exato, sem divergência).
    expect([...opcoesForm].sort()).toEqual([...valoresZod!].sort())
    // O zod rejeita valor fora do enum — mesma critério do select do form.
    expect(insertPet["tipo"]?.safeParse("papagaio").success).toBe(false)
    expect(insertPet["tipo"]?.safeParse("cachorro").success).toBe(true)
    expect(insertPet["tipo"]?.safeParse("gato").success).toBe(true)
  })

  it("min/max do form (idade 0–40) são camada de UX; o zod garante o tipo number", () => {
    // idade int → z.number() (sem limites no zod); min 0/max 40 do form são a
    // validação de UX registrada nas annotations (coberta em (b)). O zod
    // garante o tipo (rejeita não-number); o intervalo é camada do form.
    expect(insertPet["idade"]?.safeParse("trinta").success).toBe(false)
    expect(insertPet["idade"]?.safeParse(30).success).toBe(true)
    const { porNome } = fieldsDoItem("pets")
    expect(porNome.get("idade")).toMatchObject({ type: "number", min: 0, max: 40 })
  })

  it("chaves do insert zod == colunas de negócio da tabela (PK/timestamps fora)", () => {
    // O zod indexa por nome de COLUNA SQL; timestamps têm defaultNow (ficam
    // opcionais no insert, mas presentes no shape); PK autoincrement fica fora.
    const colunasCliente = Object.values(getTableColumns(schema.cliente))
      .map((c) => c.name)
      .filter((n) => n !== "id")
    const colunasPet = Object.values(getTableColumns(schema.pet))
      .map((c) => c.name)
      .filter((n) => n !== "id")
    expect(Object.keys(insertCliente).sort()).toEqual(colunasCliente.sort())
    expect(Object.keys(insertPet).sort()).toEqual(colunasPet.sort())
    // Timestamps opcionais no insert (defaultNow) — o CRUD não os exige.
    expect(insertCliente["created_at"]?.safeParse(undefined).success).toBe(true)
    expect(insertPet["updated_at"]?.safeParse(undefined).success).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Camada complementar — máscaras/validadores como UX do form (não exigem zod)
// ---------------------------------------------------------------------------

describe("camada de UX: validateDynamicForm aplica as máscaras/validators do form", () => {
  it("validator nomeCompleto/telefone/cep e min/max são aplicados pelo form (packages/ui)", () => {
    const camposCliente = fieldsDoItem("clientes").porNome
    const camposPet = fieldsDoItem("pets").porNome
    const fieldsCliente = [...camposCliente.values()] as unknown as DynamicField[]
    const fieldsPet = [...camposPet.values()] as unknown as DynamicField[]

    // Cliente: telefone inválido e nome de uma palavra são rejeitados pelo
    // validateDynamicForm (mesma regra dos validators da config/annotations).
    const erros = validateDynamicForm(fieldsCliente, {
      nome: "Ana",
      telefone: "123",
    })
    expect(erros["nome"]).toContain("nome completo")
    expect(erros["telefone"]).toContain("telefone válido")

    // Pet: nome com uma palavra ("Rex") passa — sem validator nomeCompleto
    // no campo pet.nome (ESPEC-CRUD §pet; correção do bug «Informe o nome
    // completo» ao cadastrar pet com um só nome). E a idade fora de [0, 40]
    // continua rejeitada (min/max do form).
    const okPetNomeSimples = validateDynamicForm(fieldsPet, {
      nome: "Rex",
      tipo: "cachorro",
      idade: 3,
      clienteId: 1,
    })
    expect(okPetNomeSimples["nome"]).toBeUndefined()
    const errosPet = validateDynamicForm(fieldsPet, {
      nome: "Rex Silva",
      tipo: "cachorro",
      idade: 41,
      clienteId: 1,
    })
    expect(errosPet["idade"]).toContain("menor ou igual a 40")
    // Dentro do intervalo passa.
    const okPet = validateDynamicForm(fieldsPet, {
      nome: "Rex Silva",
      tipo: "cachorro",
      idade: 3,
      clienteId: 1,
    })
    expect(okPet["idade"]).toBeUndefined()
  })
})
