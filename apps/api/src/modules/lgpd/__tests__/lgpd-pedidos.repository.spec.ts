// @vitest-environment node
/**
 * DrizzleLgpdPedidosRepository — fake de `ProjetoDb` que interpreta as
 * condições eq() drizzle (mesma técnica dos specs de vitrine-ingest).
 * Prova as invariantes de isolamento/anonimização na ESTRUTURA da query:
 * SELECT/UPDATE de pedido só por `token_acompanhamento`; UPDATE de
 * documentos/agente sempre com WHERE `pedido_id` (nunca DELETE — linhas e
 * FKs preservadas); campos pessoais zerados; fluxo (status/token) intacto.
 */
import { describe, expect, it } from "vitest"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import { pedidoDadosExportSchema } from "@biblioteca-global/shared"
import {
  agentesProvisionados,
  documentos,
  pedidos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { ProjetoDb } from "../../crud/project-db.factory"
import {
  DrizzleLgpdPedidosRepository,
  type LgpdPedidosDb,
} from "../lgpd-pedidos.repository"

type Registro = Record<string, unknown>

const TOKEN = "c".repeat(64)
const TOKEN_OUTRO = "d".repeat(64)

interface Chunk {
  tipo: "coluna" | "igual" | "param" | "outro"
  nome?: string
  valor?: unknown
}

function achatar(node: unknown): Chunk[] {
  if (node == null) return []
  if (Array.isArray(node)) return node.flatMap(achatar)
  if (node instanceof Column) return [{ tipo: "coluna", nome: node.name }]
  if (node instanceof Param) return [{ tipo: "param", valor: (node as { value: unknown }).value }]
  const bruto = node as { queryChunks?: unknown; value?: unknown } & SQL
  if (Array.isArray(bruto.queryChunks)) return bruto.queryChunks.flatMap(achatar)
  if (Array.isArray(bruto.value)) {
    const texto = bruto.value.filter((p): p is string => typeof p === "string").join("").trim()
    if (texto === "=") return [{ tipo: "igual" }]
    return bruto.value.flatMap(achatar)
  }
  return [{ tipo: "outro" }]
}

interface Cond {
  coluna: string
  valor: unknown
}

function extrairEq(cond: unknown): Cond[] {
  const chunks = achatar(cond)
  const conds: Cond[] = []
  for (let i = 0; i < chunks.length; i++) {
    const a = chunks[i]!
    if (a.tipo !== "coluna") continue
    const b = chunks[i + 1]
    if (b?.tipo === "igual" && chunks[i + 2]?.tipo === "param") {
      conds.push({ coluna: a.nome!, valor: chunks[i + 2]!.valor })
      i += 2
    }
  }
  return conds
}

function igual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  const na = Number(a)
  const nb = Number(b)
  return !Number.isNaN(na) && !Number.isNaN(nb) && na === nb
}

interface Operacao {
  tipo: "select" | "update"
  tabela: string
  conds: Cond[]
  set?: Registro
}

class DbFake {
  ops: Operacao[] = []
  readonly linhas = {
    pedidos: [
      {
        id: 41,
        nome_negocio: "Pizzaria do João",
        nome_contato: "João",
        email: "joao@example.com",
        telefone: "11987654321",
        plano_id: 1,
        ciclo: "mensal",
        informacoes_negocio: "pizzas artesanais",
        status: "entregue",
        pagamento_id: "mp-123",
        link_agente: "https://chat.example.com/p",
        script_embed: "<script></script>",
        consentimento_lgpd: true,
        token_acompanhamento: TOKEN,
        criado_em: new Date("2026-11-01T10:00:00Z"),
        em_atualizacao: new Date("2026-11-02T10:00:00Z"),
      },
    ] as Registro[],
    documentos: [
      {
        id: 71,
        pedido_id: 41,
        nome_original: "manual.pdf",
        mime_type: "application/pdf",
        tamanho_bytes: 1234,
        caminho_armazenamento: "/var/vitrine/41/manual.pdf",
        tipo_conteudo: "pdf",
        texto_extraido: "cardápio completo",
      },
      {
        id: 72,
        pedido_id: 42,
        nome_original: "outro-cliente.txt",
        mime_type: "text/plain",
        tamanho_bytes: 9,
        caminho_armazenamento: "/var/vitrine/42/outro.txt",
        tipo_conteudo: "txt",
        texto_extraido: "não pertence a este pedido",
      },
    ] as Registro[],
    agentes_provisionados: [
      {
        id: 91,
        pedido_id: 41,
        openclaw_agente_id: "ag-41",
        nome: "Atendente Pizzaria",
        status: "ativo",
        personalidade: { versao: 1, tom: "amigável" },
        link_acesso: "https://chat.example.com/p",
        script_embed: "<script></script>",
        tentativas: 1,
        ultimo_erro: null,
      },
    ] as Registro[],
  }

  build(): ProjetoDb {
    const tabelas: Record<string, { linhas: Registro[]; fonte: unknown }> = {
      pedidos: { linhas: this.linhas.pedidos, fonte: pedidos },
      documentos: { linhas: this.linhas.documentos, fonte: documentos },
      agentes_provisionados: { linhas: this.linhas.agentes_provisionados, fonte: agentesProvisionados },
    }
    const resolver = (tabela: unknown) => {
      const nome = getTableName(tabela as never)
      const t = tabelas[nome]
      if (!t) throw new Error(`lgpd-pedidos consultou tabela inesperada: ${nome}`)
      return { nome, ...t }
    }
    const casa = (conds: Cond[], linha: Registro) =>
      conds.every((c) => igual(linha[c.coluna], c.valor))
    const nomePorCampo = (fonte: unknown) => {
      const mapa = new Map<string, string>()
      for (const [campo, coluna] of Object.entries(fonte as Record<string, unknown>)) {
        const nome = (coluna as { name?: unknown } | null)?.name
        if (typeof nome === "string") mapa.set(campo, nome)
      }
      return mapa
    }
    const projetar = (proj: Record<string, unknown>, linhas: Registro[]): Registro[] =>
      linhas.map((l) => {
        const registro: Registro = {}
        for (const [alias, coluna] of Object.entries(proj)) {
          registro[alias] = l[(coluna as Column).name] ?? null
        }
        return registro
      })

    return {
      select: (proj: Record<string, unknown> = {}) => ({
        from: (tabela: unknown) => {
          const alvo = resolver(tabela)
          return {
            where: (cond: unknown) => {
              const conds = extrairEq(cond)
              this.ops.push({ tipo: "select", tabela: alvo.nome, conds })
              const filtradas = () => alvo.linhas.filter((l) => casa(conds, l))
              const thenable = {
                // ordem de seed já é ascendente por id — orderBy é estável aqui
                orderBy: () => thenable,
                limit: (n: number) => Promise.resolve(projetar(proj, filtradas().slice(0, n))),
                then: <R, J>(ok?: (v: Registro[]) => R, fail?: (e: unknown) => J) =>
                  Promise.resolve(projetar(proj, filtradas())).then(ok, fail),
              }
              return thenable
            },
          }
        },
      }),
      update: (tabela: unknown) => {
        const alvo = resolver(tabela)
        const mapa = nomePorCampo(alvo.fonte)
        return {
          set: (valores: Registro) => ({
            where: (cond: unknown) => {
              const conds = extrairEq(cond)
              this.ops.push({ tipo: "update", tabela: alvo.nome, conds, set: valores })
              let affected = 0
              for (const linha of alvo.linhas) {
                if (!casa(conds, linha)) continue
                for (const [campo, valor] of Object.entries(valores)) {
                  linha[mapa.get(campo) ?? campo] = valor
                }
                affected += 1
              }
              return Promise.resolve([{ affectedRows: affected }])
            },
          }),
        }
      },
    } as unknown as ProjetoDb
  }

  updates(tabela: string): Operacao[] {
    return this.ops.filter((o) => o.tipo === "update" && o.tabela === tabela)
  }

  selects(tabela: string): Operacao[] {
    return this.ops.filter((o) => o.tipo === "select" && o.tabela === tabela)
  }
}

function repoCom(db: DbFake): DrizzleLgpdPedidosRepository {
  const fonte: LgpdPedidosDb = { obter: async () => db.build() }
  return new DrizzleLgpdPedidosRepository(fonte)
}

describe("DrizzleLgpdPedidosRepository.exportarDados", () => {
  it("endereça o pedido pelo token e monta o pacote (docs do pedido + agente)", async () => {
    const db = new DbFake()
    const dados = await repoCom(db).exportarDados(TOKEN)
    expect(dados).toBeDefined()
    // SELECT de pedidos só por token_acompanhamento (nunca por id)
    const selPedido = db.selects("pedidos")
    expect(selPedido.length).toBeGreaterThan(0)
    for (const op of selPedido) {
      expect(op.conds.some((c) => c.coluna === "token_acompanhamento" && c.valor === TOKEN)).toBe(true)
    }
    // documentos: WHERE pedido_id do próprio pedido (isolamento entre clientes)
    const selDocs = db.selects("documentos").at(-1)
    expect(selDocs?.conds).toEqual([{ coluna: "pedido_id", valor: 41 }])
    expect(dados?.documentos).toHaveLength(1)
    expect(dados?.documentos[0]?.textoExtraido).toBe("cardápio completo")
    expect(dados?.agente?.nome).toBe("Atendente Pizzaria")
    expect(dados?.status).toBe("entregue")
    expect(dados?.criadoEm).toBe(new Date("2026-11-01T10:00:00Z").toISOString())
  })

  it("token de outro cliente/ausente → undefined", async () => {
    const db = new DbFake()
    await expect(repoCom(db).exportarDados(TOKEN_OUTRO)).resolves.toBeUndefined()
  })

  it("pacote exportado cabe no contrato strict", async () => {
    const db = new DbFake()
    const dados = await repoCom(db).exportarDados(TOKEN)
    expect(() => pedidoDadosExportSchema.parse(dados)).not.toThrow()
  })
})

describe("DrizzleLgpdPedidosRepository.retificarDados", () => {
  it("UPDATE em pedidos só por token_acompanhamento e apenas campos da allow-list", async () => {
    const db = new DbFake()
    const ok = await repoCom(db).retificarDados(TOKEN, { nomeContato: "João Silva", informacoesNegocio: null })
    expect(ok).toBe(true)
    const upd = db.updates("pedidos").at(-1)
    expect(upd?.tabela).toBe("pedidos")
    expect(upd?.conds).toEqual([{ coluna: "token_acompanhamento", valor: TOKEN }])
    expect(upd?.set).toEqual({ nomeContato: "João Silva", informacoesNegocio: null })
    expect(db.linhas.pedidos[0]?.nome_contato).toBe("João Silva")
    expect(db.linhas.pedidos[0]?.status).toBe("entregue")
  })

  it("token desconhecido → false, nenhuma linha alterada", async () => {
    const db = new DbFake()
    const ok = await repoCom(db).retificarDados(TOKEN_OUTRO, { email: "x@x.com" })
    expect(ok).toBe(false)
    expect(db.linhas.pedidos[0]?.email).toBe("joao@example.com")
  })
})

describe("DrizzleLgpdPedidosRepository.anonimizarDados", () => {
  it("cascata pedido → documentos → agente por pedido_id, sem DELETE", async () => {
    const db = new DbFake()
    const resultado = await repoCom(db).anonimizarDados(TOKEN)
    expect(resultado).toEqual({ pedidoId: 41 })

    const updPedidos = db.updates("pedidos").at(-1)
    expect(updPedidos?.conds).toEqual([{ coluna: "id", valor: 41 }])
    const setPedido = updPedidos?.set as Registro
    expect(setPedido.nomeNegocio).toBe("Negócio Removido")
    expect(setPedido.nomeContato).toBe("Titular Removido")
    expect(String(setPedido.email).endsWith("@anon.invalid")).toBe(true)
    expect(String(setPedido.email).length).toBeLessThanOrEqual(160)
    expect(String(setPedido.telefone).length).toBeLessThanOrEqual(20)
    expect(setPedido.informacoesNegocio).toBeNull()
    // fluxo preservado: nada de status/token/pagamento no SET
    expect(Object.keys(setPedido)).not.toContain("status")
    expect(Object.keys(setPedido)).not.toContain("tokenAcompanhamento")
    expect(Object.keys(setPedido)).not.toContain("pagamentoId")

    const updDocs = db.updates("documentos")
    expect(updDocs.every((o) => o.conds.some((c) => c.coluna === "pedido_id" && c.valor === 41))).toBe(true)
    const setDocs = updDocs.at(-1)?.set as Registro
    expect(setDocs).toEqual({ nomeOriginal: null, textoExtraido: null, caminhoArmazenamento: null })

    const updAgentes = db.updates("agentes_provisionados")
    expect(updAgentes.every((o) => o.conds.some((c) => c.coluna === "pedido_id" && c.valor === 41))).toBe(true)
    const setAgente = updAgentes.at(-1)?.set as Registro
    expect(setAgente).toEqual({ nome: null, personalidade: null, linkAcesso: null, scriptEmbed: null })

    // integridade referencial: nenhuma linha foi deletada; documento de outro
    // cliente permanece intocado.
    expect(db.linhas.pedidos).toHaveLength(1)
    expect(db.linhas.documentos).toHaveLength(2)
    expect(db.linhas.documentos[1]?.texto_extraido).toBe("não pertence a este pedido")
    expect(db.linhas.agentes_provisionados).toHaveLength(1)
    // histórico de status do pedido segue vivo
    expect(db.linhas.pedidos[0]?.status).toBe("entregue")
    expect(db.linhas.pedidos[0]?.token_acompanhamento).toBe(TOKEN)
  })

  it("operação repetida é no-op estável (idempotente)", async () => {
    const db = new DbFake()
    const repo = repoCom(db)
    const primeira = await repo.anonimizarDados(TOKEN)
    const snapshot = structuredClone(JSON.parse(JSON.stringify(db.linhas)))
    const segunda = await repo.anonimizarDados(TOKEN)
    expect(segunda).toEqual(primeira)
    expect(JSON.parse(JSON.stringify(db.linhas))).toEqual(snapshot)
  })

  it("após anonimizar, o pacote exportado não contém dado pessoal e cabe no contrato", async () => {
    const db = new DbFake()
    const repo = repoCom(db)
    await repo.anonimizarDados(TOKEN)
    const dados = await repo.exportarDados(TOKEN)
    expect(dados).toBeDefined()
    expect(() => pedidoDadosExportSchema.parse(dados)).not.toThrow()
    expect(dados?.nomeContato).toBe("Titular Removido")
    expect(dados?.email).not.toBe("joao@example.com")
    expect(dados?.documentos[0]?.textoExtraido).toBeNull()
    expect(dados?.agente?.nome).toBeNull()
    expect(dados?.agente?.status).toBe("ativo")
  })

  it("token inexistente → undefined sem escrita", async () => {
    const db = new DbFake()
    await expect(repoCom(db).anonimizarDados(TOKEN_OUTRO)).resolves.toBeUndefined()
    expect(db.ops.filter((o) => o.tipo === "update")).toHaveLength(0)
  })
})
