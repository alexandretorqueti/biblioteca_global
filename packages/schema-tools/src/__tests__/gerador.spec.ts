import { describe, expect, it } from "vitest"
import {
  bigint,
  boolean,
  int,
  json,
  mysqlEnum,
  mysqlTable,
  text,
  varchar,
} from "drizzle-orm/mysql-core"
import type { GeradorSistemaConfig } from "@biblioteca-global/shared"
import {
  ConfigInvalidaError,
  gerarFields,
  humanizarNome,
  montarConfigInicial,
  TipoNaoSuportadoError,
  validarConfigContraSchema,
} from "../index"
import type { FormAnnotationsPorTabela } from "../index"

const pedidos = mysqlTable("pedidos", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  cliente: varchar("cliente", { length: 120 }).notNull(),
  valorTotal: int("valor_total").notNull(),
  pago: boolean("pago").notNull().default(false),
  situacao: mysqlEnum("situacao", ["aberto", "pago", "cancelado"]).notNull(),
  observacao: text("observacao"),
  metadata: json("metadata"),
})

// Tabela com coluna de tipo NÃO suportado (2026-08-19): com o suporte a `json`
// no derivarTipo, `pedidos` não lança mais TipoNaoSuportadoError. A garantia de
// "erro claro" é exercitada com um tipo sintético desconhecido (columnType /
// dataType fora dos fallbacks do drizzle), simulando um tipo futuro.
const tabelaComTipoInvalido = mysqlTable("tabela_invalida", {
  campoEstranho: varchar("campo_estranho", { length: 10 }),
})
const colunasInvalidas = (
  tabelaComTipoInvalido as unknown as Record<
    symbol,
    Record<string, { columnType: string; dataType: string }>
  >
)[Symbol.for("drizzle:Columns")]!
colunasInvalidas.campoEstranho = {
  ...colunasInvalidas.campoEstranho,
  columnType: "MySqlTipoFuturo",
  dataType: "tipo_desconhecido",
}

const anotacoes: FormAnnotationsPorTabela = {
  pedidos: {
    cliente: { label: "Cliente", fullWidth: true, maxLength: 120 },
    metadata: { type: "textarea", label: "Metadados" },
  },
}

describe("gerarFields", () => {
  it("coluna com annotation → field com label/tipo/fullWidth da annotation", () => {
    const fields = gerarFields(pedidos, "pedidos", anotacoes.pedidos)
    const cliente = fields.find((f) => f.name === "cliente")
    expect(cliente).toEqual({
      name: "cliente",
      label: "Cliente",
      type: "text",
      required: true,
      fullWidth: true,
      maxLength: 120,
    })
  })

  it("coluna sem annotation → defaults sensatos (label humanizado, tipo derivado)", () => {
    const fields = gerarFields(pedidos, "pedidos", anotacoes.pedidos)
    const valor = fields.find((f) => f.name === "valor_total")
    expect(valor).toMatchObject({
      label: "Valor total",
      type: "number",
      required: true,
    })
    const pago = fields.find((f) => f.name === "pago")
    expect(pago).toMatchObject({
      label: "Pago",
      type: "switch",
      required: false, // notNull com default → opcional
    })
    const situacao = fields.find((f) => f.name === "situacao")
    expect(situacao).toMatchObject({ type: "select", required: true })
    expect(situacao?.options?.map((o) => o.value)).toEqual([
      "aberto",
      "pago",
      "cancelado",
    ])
    const observacao = fields.find((f) => f.name === "observacao")
    expect(observacao).toMatchObject({ type: "textarea", required: false })
  })

  it("PK autoincrement fica fora do formulário", () => {
    const fields = gerarFields(pedidos, "pedidos", anotacoes.pedidos)
    expect(fields.find((f) => f.name === "id")).toBeUndefined()
  })

  it("tipo não suportado → erro claro", () => {
    expect(() =>
      gerarFields(tabelaComTipoInvalido, "tabela_invalida", {}),
    ).toThrow(TipoNaoSuportadoError)
    expect(() =>
      gerarFields(tabelaComTipoInvalido, "tabela_invalida", {}),
    ).toThrow(/campo_estranho.*tabela_invalida/)
  })

  it("tipo não suportado com annotation de tipo → gera o field", () => {
    const fields = gerarFields(pedidos, "pedidos", anotacoes.pedidos)
    const metadata = fields.find((f) => f.name === "metadata")
    expect(metadata).toMatchObject({ label: "Metadados", type: "textarea" })
  })

  it("humanizarNome", () => {
    expect(humanizarNome("valor_total")).toBe("Valor total")
    expect(humanizarNome("nome")).toBe("Nome")
  })
})

describe("montarConfigInicial", () => {
  const base: GeradorSistemaConfig = {
    app: { name: "Teste" },
    groups: [
      {
        id: "g",
        label: "G",
        items: [
          {
            id: "doc",
            label: "Doc",
            path: "doc",
            screen: { kind: "custom", componentId: "documentation" },
          },
        ],
      },
    ],
  }

  it("acrescenta telas cadastro geradas das tabelas não referenciadas", () => {
    const config = montarConfigInicial(base, { pedidos }, anotacoes)
    expect(config.groups).toHaveLength(2)
    const cadastros = config.groups.at(1)
    expect(cadastros?.id).toBe("cadastros")
    expect(cadastros?.items.at(0)?.id).toBe("usuarios")
    const tela = cadastros?.items.find((item) => item.id === "pedidos")
    expect(tela?.screen.kind).toBe("cadastro")
    if (tela?.screen.kind === "cadastro") {
      expect(tela.screen.resource).toBe("pedidos")
      expect(tela.screen.fields?.length).toBeGreaterThan(0)
    }
  })

  it("tabela já referenciada não é duplicada e usuários é injetada", () => {
    const baseComPedidos: GeradorSistemaConfig = {
      app: { name: "Teste" },
      groups: [
        {
          id: "g",
          label: "G",
          items: [
            {
              id: "pedidos",
              label: "Pedidos",
              path: "pedidos",
              screen: { kind: "cadastro", resource: "pedidos" },
            },
          ],
        },
      ],
    }
    const config = montarConfigInicial(baseComPedidos, { pedidos }, anotacoes)
    const resources = config.groups
      .flatMap((grupo) => grupo.items)
      .filter((item) => item.screen.kind === "cadastro")
      .map((item) => item.screen.kind === "cadastro" ? item.screen.resource : "")
    expect(resources.filter((resource) => resource === "pedidos")).toHaveLength(1)
    expect(resources).toContain("usuarios")
  })

  it("a tela sistêmica de usuários usa os campos do contrato da API", () => {
    const config = montarConfigInicial(base, {}, {})
    const tela = config.groups
      .flatMap((grupo) => grupo.items)
      .find((item) => item.screen.kind === "cadastro" && item.screen.resource === "usuarios")
    expect(tela?.screen.kind).toBe("cadastro")
    if (tela?.screen.kind === "cadastro") {
      expect(tela.screen.fields?.map((field) => field.name)).toContain("senhaInicial")
      expect(tela.screen.fields?.map((field) => field.name)).toContain("perfil")
      expect(tela.screen.fields?.map((field) => field.name)).not.toContain("password")
    }
  })

  it("não duplica usuários quando a base já declara a tela sistêmica", () => {
    const baseComUsuarios: GeradorSistemaConfig = {
      app: { name: "Teste" },
      groups: [{
        id: "g",
        label: "G",
        items: [{
          id: "usuarios",
          label: "Usuários",
          path: "usuarios",
          screen: { kind: "cadastro", resource: "usuarios" },
        }],
      }],
    }
    const config = montarConfigInicial(baseComUsuarios, {}, {})
    expect(config).toBe(baseComUsuarios)
  })
})

describe("validarConfigContraSchema", () => {
  const telaCom = (
    resource: string,
    overrides?: { fields?: Array<{ name: string; label?: string; type?: string }>; hiddenColumns?: string[] },
  ): GeradorSistemaConfig => ({
    app: { name: "X" },
    groups: [
      {
        id: "g",
        label: "G",
        items: [
          {
            id: "i",
            label: "I",
            path: "p",
            screen: {
              kind: "cadastro",
              resource,
              overrides: overrides as never,
            },
          },
        ],
      },
    ],
  })

  it("config válida passa", () => {
    expect(() =>
      validarConfigContraSchema(telaCom("pedidos"), { pedidos }),
    ).not.toThrow()
  })

  it("resource inexistente no schema → rejeita", () => {
    expect(() =>
      validarConfigContraSchema(telaCom("nao_existe"), { pedidos }),
    ).toThrow(ConfigInvalidaError)
  })

  it("resource do core é aceito (módulos específicos)", () => {
    expect(() =>
      validarConfigContraSchema(telaCom("usuarios"), { pedidos }),
    ).not.toThrow()
  })

  it("override de campo inexistente → rejeita com o problema", () => {
    const config = telaCom("pedidos", {
      fields: [{ name: "campo_fantasma", label: "X", type: "text" }],
    })
    expect(() => validarConfigContraSchema(config, { pedidos })).toThrow(
      /campo_fantasma/,
    )
  })

  it("hiddenColumn inexistente → rejeita", () => {
    const config = telaCom("pedidos", { hiddenColumns: ["nao_existe"] })
    expect(() => validarConfigContraSchema(config, { pedidos })).toThrow(
      /nao_existe/,
    )
  })

  it("field com nome real da coluna (snake_case, contrato do gerador) → aceita", () => {
    const config = telaCom("pedidos", {
      fields: [{ name: "valor_total", label: "Valor", type: "number" }],
      hiddenColumns: ["valor_total"],
    })
    expect(() => validarConfigContraSchema(config, { pedidos })).not.toThrow()
  })

  it("field com nome da propriedade TS (camelCase) → aceita", () => {
    const config = telaCom("pedidos", {
      fields: [{ name: "valorTotal", label: "Valor", type: "number" }],
    })
    expect(() => validarConfigContraSchema(config, { pedidos })).not.toThrow()
  })

  it("config derivada do schema (montarConfigInicial) passa na validação", () => {
    const gerada = montarConfigInicial(
      { app: { name: "X" }, groups: [] },
      { pedidos },
      {},
    )
    expect(() => validarConfigContraSchema(gerada, { pedidos })).not.toThrow()
  })
})

// Subtask 1774 — gridColumns aceito pelo validarConfigContraSchema (defesa em
// profundidade: chave, tooltipFrom e raiz de link.idFrom apontam para colunas
// reais da tabela, como hiddenColumns).
describe("validarConfigContraSchema — overrides.gridColumns", () => {
  const telaComGridColumns = (
    gridColumns: unknown,
  ): GeradorSistemaConfig => ({
    app: { name: "X" },
    groups: [
      {
        id: "g",
        label: "G",
        items: [
          {
            id: "i",
            label: "I",
            path: "p",
            screen: {
              kind: "cadastro",
              resource: "pedidos",
              overrides: { gridColumns: gridColumns as never },
            },
          },
        ],
      },
    ],
  })

  it("aceita nova chave gridColumns com referência a colunas existentes", () => {
    expect(() =>
      validarConfigContraSchema(
        telaComGridColumns({
          situacao: {
            type: "badge",
            colors: { aberto: "warning", cancelado: "error" },
            tooltipFrom: "observacao",
            link: { path: "mapa-agentes", idFrom: "metadata.bloqueio.tarefaId" },
          },
        }),
        { pedidos },
      ),
    ).not.toThrow()
  })

  it("rejeita gridColumn que não existe na tabela", () => {
    expect(() =>
      validarConfigContraSchema(
        telaComGridColumns({ setupStatus: { type: "badge" } }),
        { pedidos },
      ),
    ).toThrow(/setupStatus/)
  })

  it("rejeita tooltipFrom apontando para coluna inexistente", () => {
    expect(() =>
      validarConfigContraSchema(
        telaComGridColumns({
          situacao: { type: "badge", tooltipFrom: "motivoFantasma" },
        }),
        { pedidos },
      ),
    ).toThrow(/motivoFantasma/)
  })

  it("rejeita raiz de link.idFrom inexistente na tabela", () => {
    expect(() =>
      validarConfigContraSchema(
        telaComGridColumns({
          situacao: {
            type: "badge",
            link: { path: "mapa-agentes", idFrom: "evidenciaFantasma.tarefaId" },
          },
        }),
        { pedidos },
      ),
    ).toThrow(/evidenciaFantasma/)
  })
})
