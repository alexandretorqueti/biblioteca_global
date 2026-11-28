// @vitest-environment node
/**
 * Testes unitários do VitrineIngestService (vitrine-ia — macro #10, posição
 * 6/11 — subtarefa 1; REQ-F-021).
 *
 * Estratégia: db fake encadeável que INTERPRETA as condições reais de query
 * drizzle (padrão `vitrine-pedidos.service.spec.ts`/`-checkout-webhook`) +
 * disco REAL em tmpdir com fixtures binários genuínos
 * (`fixtures/conhecimento.{pdf,docx,txt}`, gerados por `gerar-fixtures.mjs`).
 * O fake REPROVA qualquer tabela/where fora de `documentos.pedido_id = ?` —
 * isolamento entre clientes verificado na estrutura da query, não só no dado.
 *
 * Cobre:
 * - fixtures PDF/DOCX/TXT reais extraídos corretamente para textoExtraido;
 * - normalização (CRLF/CR→LF, colapso de espaços/tabs, 3+ linhas em branco
 *   → 2, trim) no texto livre já gravado e no extraído;
 * - arquivo corrompido (lixo com extensão válida) → logger.error
 *   contextualizado (pedidoId/documentoId/nomeOriginal/classe) SEM bloquear
 *   os demais documentos nem alterar pedidos;
 * - arquivo vazio (ExtractResult ok:false) e arquivo ausente (ENOENT);
 * - chave lógica com `../` rejeitada (confinamento VITRINE_DOCUMENTOS_DIR);
 * - isolamento entre pedidos A/B (lê/escreve só documentos de A);
 * - limites configuráveis: truncamento com log e timeout por arquivo;
 * - idempotência (reexecução sobrescreve, não acumula);
 * - nunca lança (falha de resolução do banco) e UPDATE que falha não
 *   derruba os demais documentos;
 * - módulo compila com override do resolvedor (Nest 11: useValue sem genérico).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Logger } from "@nestjs/common"
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Test } from "@nestjs/testing"
import { ConfigModule } from "@nestjs/config"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import { documentos } from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { EnvService } from "../../../config/env.service"
import type { ProjetoDb } from "../../crud/project-db.factory"
import {
  VITRINE_INGEST_DB,
  VitrineIngestService,
  normalizarTexto,
  type VitrineIngestDb,
} from "../vitrine-ingest.service"
import { VitrineIngestModule } from "../vitrine-ingest.module"

type Registro = Record<string, unknown>

const ARQUIVOS_FIXTURE = join(__dirname, "fixtures")
const NOME_DOC_FK = "documento"

// ============================================================================
// Interpretação de WHERE (eq) — mesma técnica dos specs da vitrine
// ============================================================================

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

type Cond = { coluna: string; valor: unknown }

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

// ============================================================================
// DB Fake — somente `documentos`; SELECT exige WHERE pedido_id; UPDATE exige
// WHERE id + pedido_id (isolamento provado na estrutura da query)
// ============================================================================

interface Operacao {
  tipo: "select" | "update"
  tabela: string
  conds: Cond[]
}

class DbFake {
  linhas: Registro[] = []
  ops: Operacao[] = []
  falharUpdateParaId: number | null = null

  seedDoc(doc: {
    id: number
    pedidoId: number
    tipoConteudo: "pdf" | "docx" | "txt" | "texto_livre"
    chave?: string | null
    nome?: string | null
    mime?: string | null
    texto?: string | null
  }): void {
    this.linhas.push({
      id: doc.id,
      pedido_id: doc.pedidoId,
      tipo_conteudo: doc.tipoConteudo,
      caminho_armazenamento: doc.chave ?? null,
      nome_original: doc.nome ?? null,
      mime_type: doc.mime ?? null,
      texto_extraido: doc.texto ?? null,
    })
  }

  linha(id: number): Registro {
    const l = this.linhas.find((item) => item.id === id)
    if (!l) throw new Error(`documento ${id} ausente no fake`)
    return l
  }

  textoDe(id: number): string | null {
    return (this.linha(id).texto_extraido as string | null) ?? null
  }

  build(): ProjetoDb {
    const NOME = getTableName(documentos)
    const colunaPorCampo = new Map<string, string>()
    for (const [campo, coluna] of Object.entries(documentos as unknown as Record<string, unknown>)) {
      const nome = (coluna as { name?: unknown } | null)?.name
      if (typeof nome === "string") colunaPorCampo.set(campo, nome)
    }
    const registrar = (tipo: "select" | "update", cond: unknown): Cond[] => {
      const conds = extrairEq(cond)
      if (conds.length === 0) throw new Error(`${tipo} sem WHERE interpretável no fake`)
      this.ops.push({ tipo, tabela: NOME, conds })
      return conds
    }
    const casa = (conds: Cond[], linha: Registro): boolean =>
      conds.every((c) => igual(linha[c.coluna], c.valor))
    return {
      select: (proj: Record<string, unknown>) => ({
        from: (tabela: unknown) => {
          if (getTableName(tabela as never) !== NOME) {
            throw new Error(`ingest consultou tabela inesperada: ${getTableName(tabela as never)}`)
          }
          return {
            where: (cond: unknown) => {
              const conds = registrar("select", cond)
              if (!conds.some((c) => c.coluna === "pedido_id")) {
                throw new Error("SELECT de ingest sem WHERE pedido_id")
              }
              const linhas = this.linhas.filter((l) => casa(conds, l))
              return Promise.resolve(
                linhas.map((l) => {
                  const saida: Registro = {}
                  for (const [alias, coluna] of Object.entries(proj)) {
                    saida[alias] = l[(coluna as Column).name] ?? null
                  }
                  return saida
                }),
              )
            },
          }
        },
      }),
      update: (tabela: unknown) => {
        if (getTableName(tabela as never) !== NOME) {
          throw new Error(`ingest alterou tabela inesperada: ${getTableName(tabela as never)}`)
        }
        return {
          set: (valores: Registro) => ({
            where: (cond: unknown) => {
              const conds = registrar("update", cond)
              const temId = conds.some((c) => c.coluna === "id")
              const temPedido = conds.some((c) => c.coluna === "pedido_id")
              if (!temId || !temPedido) {
                throw new Error("UPDATE de ingest exige WHERE id + pedido_id")
              }
              let affectedRows = 0
              for (const linha of this.linhas) {
                if (!casa(conds, linha)) continue
                if (this.falharUpdateParaId === linha.id) {
                  throw new Error("falha simulada do driver no UPDATE")
                }
                for (const [campo, valor] of Object.entries(valores)) {
                  linha[colunaPorCampo.get(campo) ?? campo] = valor
                }
                affectedRows += 1
              }
              return Promise.resolve([{ affectedRows }])
            },
          }),
        }
      },
    } as unknown as ProjetoDb
  }
}

// ============================================================================
// Harness: disco real em tmpdir + env stub + spy de Logger
// ============================================================================

let baseDir = ""
let documentosDir = ""
let logsCapturados: string[] = []
let restoreLogger: () => void = () => undefined

async function copiarFixture(
  db: DbFake,
  opts: {
    id: number
    pedidoId: number
    arquivo: string
    chave: string
    tipoConteudo?: "pdf" | "docx" | "txt"
  },
): Promise<void> {
  const destino = join(documentosDir, opts.chave)
  await mkdir(dirname(destino), { recursive: true })
  await copyFile(join(ARQUIVOS_FIXTURE, opts.arquivo), destino)
  const ext = opts.tipoConteudo ?? (opts.arquivo.split(".").pop() as "pdf" | "docx" | "txt")
  db.seedDoc({
    id: opts.id,
    pedidoId: opts.pedidoId,
    tipoConteudo: ext,
    chave: opts.chave,
    nome: `${NOME_DOC_FK}-${opts.id}.${ext}`,
    mime:
      ext === "pdf"
        ? "application/pdf"
        : ext === "docx"
          ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          : "text/plain",
  })
}

function criarServico(db: DbFake, env: Partial<EnvService>): VitrineIngestService {
  const resolutor = { obterDbProjeto: async () => db.build() } satisfies VitrineIngestDb
  return new VitrineIngestService(
    {
      vitrineDocumentosDir: documentosDir,
      vitrineIngestMaxCaracteres: 200_000,
      vitrineIngestTimeoutMs: 30_000,
      ...env,
    } as unknown as EnvService,
    resolutor,
  )
}

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "vitrine-ingest-"))
  documentosDir = join(baseDir, "documentos")
  await mkdir(documentosDir, { recursive: true })
  logsCapturados = []
  const originais = (["log", "warn", "error", "debug"] as const).map((nivel) => {
    const original = Logger.prototype[nivel]
    Logger.prototype[nivel] = ((...args: unknown[]) => {
      logsCapturados.push(`${nivel.toUpperCase()} ${args.map(String).join(" ")}`)
    }) as never
    return () => {
      Logger.prototype[nivel] = original
    }
  })
  restoreLogger = () => originais.forEach((f) => f())
})

afterEach(async () => {
  restoreLogger()
  await rm(baseDir, { recursive: true, force: true })
})

// ============================================================================
// 1) Fixtures reais
// ============================================================================

describe("VitrineIngestService — fixtures binários reais", () => {
  it("extrai PDF, DOCX e TXT para documentos.textoExtraido", async () => {
    const db = new DbFake()
    await copiarFixture(db, { id: 1, pedidoId: 7, arquivo: "conhecimento.pdf", chave: "pedido/a/1.pdf" })
    await copiarFixture(db, { id: 2, pedidoId: 7, arquivo: "conhecimento.docx", chave: "pedido/a/2.docx" })
    await copiarFixture(db, { id: 3, pedidoId: 7, arquivo: "conhecimento.txt", chave: "pedido/a/3.txt" })

    await criarServico(db, {}).processarPedido(7)

    expect(db.textoDe(1)).toBe(
      "Treinamento Vitrine IA\nProduto: atendimento virtual\nFrete: digital imediato",
    )
    expect(db.textoDe(2)).toBe(
      "Manual da loja Vitrine IA\n\nAtendentes virtuais 24 horas por dia",
    )
    const txt = db.textoDe(3)
    expect(txt).toBeTruthy()
    // Normalização aplicada à extração do txt (fixture com CRLF/CR e tabs)
    expect(txt).not.toContain("\r")
    expect(txt).not.toMatch(/ {2,}/)
    expect(txt).not.toMatch(/\t/)
    expect(txt).not.toMatch(/\n{3,}/)
    expect(txt).toBe(txt!.trim())
    expect(txt).toContain("Lista de preços da vitrine")
    expect(txt).toContain("Plano Básico R$ 297,00")
    expect(txt).toContain("Plano Profissional R$ 697,00")
    expect(txt).toContain("Observação: entrega imediata")
    expect(txt).toContain("Fim.")
  })

  it("normalizarTexto: CRLF/CR→LF, colapso de espaços/tabs e 3+ linhas, trim", () => {
    const { texto, truncado } = normalizarTexto(
      "  a \t b\r\nc\r\n\r\n\r\n\r\nd  ",
      1000,
    )
    expect(texto).toBe("a b\nc\n\nd")
    expect(truncado).toBe(false)
  })
})

// ============================================================================
// 2) Texto livre
// ============================================================================

describe("VitrineIngestService — texto livre", () => {
  it("normaliza o texto_livre já gravado, sem tocar em disco nem no extrator", async () => {
    const db = new DbFake()
    db.seedDoc({
      id: 11,
      pedidoId: 8,
      tipoConteudo: "texto_livre",
      texto: "Regras   da\tloja\r\n\r\n\r\n\r\nHorário: 9h às 18h.  \r\n  ",
    })
    const service = criarServico(db, {})
    const extrator = vi
      .spyOn(
        service as unknown as { extrairTextoDeArquivo: (i: unknown) => Promise<unknown> },
        "extrairTextoDeArquivo",
      )
      .mockRejectedValue(new Error("extrator não deve rodar para texto_livre"))

    await service.processarPedido(8)

    expect(db.textoDe(11)).toBe("Regras da loja\n\nHorário: 9h às 18h.")
    expect(extrator).not.toHaveBeenCalled()
  })

  it("texto_livre vazio (linha inconsistente) registra erro e não apaga nada", async () => {
    const db = new DbFake()
    db.seedDoc({ id: 12, pedidoId: 8, tipoConteudo: "texto_livre", texto: null })
    await criarServico(db, {}).processarPedido(8)
    expect(db.textoDe(12)).toBeNull()
    expect(
      logsCapturados.some(
        (m) => m.startsWith("ERROR") && m.includes("documento 12") && m.includes("pedido 8"),
      ),
    ).toBe(true)
  })
})

// ============================================================================
// 3) Falha limpa por arquivo
// ============================================================================

describe("VitrineIngestService — falha limpa por arquivo", () => {
  it("PDF/DOCX corrompidos registram erro contextualizado sem bloquear os demais", async () => {
    const db = new DbFake()
    await copiarFixture(db, { id: 21, pedidoId: 9, arquivo: "conhecimento.pdf", chave: "pedido/c/21.pdf" })
    await copiarFixture(db, { id: 22, pedidoId: 9, arquivo: "conhecimento.txt", chave: "pedido/c/22.txt" })
    // Lixo com extensões válidas — nunca lidos pelo extrator com sucesso.
    await mkdir(join(documentosDir, "pedido", "c"), { recursive: true })
    await writeFile(join(documentosDir, "pedido/c/23.pdf"), Buffer.from("%PDF-\u0000\u0001\u0002lixo-corrompido"))
    db.seedDoc({ id: 23, pedidoId: 9, tipoConteudo: "pdf", chave: "pedido/c/23.pdf", nome: "quebrado.pdf", mime: "application/pdf" })
    await writeFile(join(documentosDir, "pedido/c/24.docx"), Buffer.from("isto-nao-e-zip"))
    db.seedDoc({ id: 24, pedidoId: 9, tipoConteudo: "docx", chave: "pedido/c/24.docx", nome: "quebrado.docx" })

    await expect(criarServico(db, {}).processarPedido(9)).resolves.toBeUndefined()

    // Os bons continuam extraídos
    expect(db.textoDe(21)).toContain("Treinamento Vitrine IA")
    expect(db.textoDe(22)).toContain("Lista de preços da vitrine")
    // Os corrompidos ficam sem texto e registram erro com contexto completo
    expect(db.textoDe(23)).toBeNull()
    expect(db.textoDe(24)).toBeNull()
    for (const [id, nome] of [
      [23, "quebrado.pdf"],
      [24, "quebrado.docx"],
    ] as const) {
      expect(
        logsCapturados.some(
          (m) =>
            m.startsWith("ERROR") &&
            m.includes("pedido 9") &&
            m.includes(`documento ${id}`) &&
            m.includes(`"${nome}"`),
        ),
      ).toBe(true)
    }
    // Pedido nunca é tocado: só houve operações em `documentos` (fake já
    // reprovaria tabela alheia) e nenhuma linha de pedidos existe no fake.
    expect(db.ops.every((o) => o.tabela === getTableName(documentos))).toBe(true)
    expect(db.ops.every((o) => o.conds.some((c) => c.coluna === "pedido_id" && igual(c.valor, 9)))).toBe(true)
  })

  it("arquivo vazio (ok:false do ExtractResult) registra erro e segue", async () => {
    const db = new DbFake()
    await mkdir(join(documentosDir, "pedido", "vazio"), { recursive: true })
    await writeFile(join(documentosDir, "pedido/vazio/31.txt"), Buffer.from(""))
    db.seedDoc({ id: 31, pedidoId: 10, tipoConteudo: "txt", chave: "pedido/vazio/31.txt", nome: "vazio.txt", mime: "text/plain" })
    await copiarFixture(db, { id: 32, pedidoId: 10, arquivo: "conhecimento.txt", chave: "pedido/vazio/32.txt" })

    await criarServico(db, {}).processarPedido(10)

    expect(db.textoDe(31)).toBeNull()
    expect(db.textoDe(32)).toContain("Lista de preços")
    expect(
      logsCapturados.some(
        (m) => m.startsWith("ERROR") && m.includes("documento 31") && m.includes("Extração recusada"),
      ),
    ).toBe(true)
  })

  it("arquivo ausente em disco registra erro e não bloqueia os demais", async () => {
    const db = new DbFake()
    db.seedDoc({ id: 41, pedidoId: 11, tipoConteudo: "txt", chave: "pedido/fantasma/41.txt", nome: "sumiu.txt" })
    await copiarFixture(db, { id: 42, pedidoId: 11, arquivo: "conhecimento.pdf", chave: "pedido/fantasma/42.pdf" })

    await criarServico(db, {}).processarPedido(11)

    expect(db.textoDe(41)).toBeNull()
    expect(db.textoDe(42)).toContain("Treinamento Vitrine IA")
    expect(
      logsCapturados.some(
        (m) => m.startsWith("ERROR") && m.includes("documento 41") && m.includes("ENOENT"),
      ),
    ).toBe(true)
  })

  it("UPDATE que falha em um documento não derruba os demais", async () => {
    const db = new DbFake()
    await copiarFixture(db, { id: 51, pedidoId: 12, arquivo: "conhecimento.txt", chave: "pedido/u/51.txt" })
    await copiarFixture(db, { id: 52, pedidoId: 12, arquivo: "conhecimento.pdf", chave: "pedido/u/52.pdf" })
    db.falharUpdateParaId = 51

    await criarServico(db, {}).processarPedido(12)

    expect(db.textoDe(51)).toBeNull()
    expect(db.textoDe(52)).toContain("Treinamento Vitrine IA")
    expect(
      logsCapturados.some((m) => m.startsWith("ERROR") && m.includes("documento 51")),
    ).toBe(true)
  })

  it("processarPedido nunca lança: falha na resolução do banco é registrada", async () => {
    const service = new VitrineIngestService(
      { vitrineDocumentosDir: documentosDir, vitrineIngestMaxCaracteres: 100, vitrineIngestTimeoutMs: 1000 } as unknown as EnvService,
      {
        obterDbProjeto: async () => {
          throw new Error("core indisponível")
        },
      },
    )
    await expect(service.processarPedido(99)).resolves.toBeUndefined()
    expect(
      logsCapturados.some(
        (m) => m.startsWith("ERROR") && m.includes("pedido 99") && m.includes("banco do projeto"),
      ),
    ).toBe(true)
  })
})

// ============================================================================
// 4) Segregação / isolamento entre clientes
// ============================================================================

describe("VitrineIngestService — isolamento entre clientes", () => {
  it("processarPedido(A) lê e escreve SOMENTE documentos de A", async () => {
    const db = new DbFake()
    await copiarFixture(db, { id: 61, pedidoId: 100, arquivo: "conhecimento.txt", chave: "pedido/A/61.txt" })
    await copiarFixture(db, { id: 62, pedidoId: 200, arquivo: "conhecimento.txt", chave: "pedido/B/62.txt" })
    await copiarFixture(db, { id: 63, pedidoId: 200, arquivo: "conhecimento.pdf", chave: "pedido/B/63.pdf" })

    await criarServico(db, {}).processarPedido(100)

    expect(db.textoDe(61)).toContain("Lista de preços")
    expect(db.textoDe(62)).toBeNull()
    expect(db.textoDe(63)).toBeNull()
    // Estrutura da query: todo SELECT/UPDATE carregou pedido_id = 100
    expect(db.ops.length).toBeGreaterThan(0)
    expect(
      db.ops.every((o) => o.conds.some((c) => c.coluna === "pedido_id" && igual(c.valor, 100))),
    ).toBe(true)
    // UPDATE mirou exatamente o documento de A (id + pedido_id)
    const updates = db.ops.filter((o) => o.tipo === "update")
    expect(updates).toHaveLength(1)
    expect(updates[0]!.conds).toEqual(
      expect.arrayContaining([
        { coluna: "id", valor: 61 },
        { coluna: "pedido_id", valor: 100 },
      ]),
    )
  })

  it("chave lógica com path traversal é rejeitada sem ler fora do diretório", async () => {
    const db = new DbFake()
    // Sentinela FORA do VITRINE_DOCUMENTOS_DIR, acessível por ../
    await writeFile(join(baseDir, "segredo.txt"), "SEGRED-FORA-DO-DIR")
    db.seedDoc({
      id: 71,
      pedidoId: 13,
      tipoConteudo: "txt",
      chave: "../segredo.txt",
      nome: "../segredo.txt",
      mime: "text/plain",
    })
    await copiarFixture(db, { id: 72, pedidoId: 13, arquivo: "conhecimento.txt", chave: "pedido/t/72.txt" })

    await criarServico(db, {}).processarPedido(13)

    expect(db.textoDe(71)).toBeNull()
    expect(db.textoDe(72)).toContain("Lista de preços")
    expect(
      logsCapturados.some(
        (m) => m.startsWith("ERROR") && m.includes("documento 71") && m.includes("fora do diretório"),
      ),
    ).toBe(true)
  })

  it("reexecução é idempotente (UPDATE sobrescreve, texto não acumula)", async () => {
    const db = new DbFake()
    await copiarFixture(db, { id: 81, pedidoId: 14, arquivo: "conhecimento.pdf", chave: "pedido/i/81.pdf" })
    const service = criarServico(db, {})
    await service.processarPedido(14)
    const primeira = db.textoDe(81)
    await service.processarPedido(14)
    expect(db.textoDe(81)).toBe(primeira)
    expect((primeira ?? "").split("Treinamento").length - 1).toBe(1)
  })
})

// ============================================================================
// 5) Limites configuráveis (env)
// ============================================================================

describe("VitrineIngestService — limites configuráveis", () => {
  it("trunca no limite de caracteres e loga o truncamento", async () => {
    const db = new DbFake()
    await mkdir(join(documentosDir, "pedido", "trunc"), { recursive: true })
    await writeFile(join(documentosDir, "pedido/trunc/91.txt"), "x".repeat(5000))
    db.seedDoc({ id: 91, pedidoId: 15, tipoConteudo: "txt", chave: "pedido/trunc/91.txt", nome: "grande.txt", mime: "text/plain" })

    await criarServico(db, { vitrineIngestMaxCaracteres: 100 } as unknown as Partial<EnvService>).processarPedido(15)

    expect(db.textoDe(91)).toBe("x".repeat(100))
    expect(
      logsCapturados.some(
        (m) => m.startsWith("WARN") && m.includes("truncado para 100") && m.includes("pedido 15"),
      ),
    ).toBe(true)
  })

  it("timeout por arquivo vira erro registrado sem bloquear os demais", async () => {
    const db = new DbFake()
    await copiarFixture(db, { id: 95, pedidoId: 16, arquivo: "conhecimento.pdf", chave: "pedido/to/95.pdf" })
    await copiarFixture(db, { id: 96, pedidoId: 16, arquivo: "conhecimento.txt", chave: "pedido/to/96.txt" })
    const service = criarServico(db, { vitrineIngestTimeoutMs: 20 } as unknown as Partial<EnvService>)
    vi.spyOn(
      service as unknown as {
        extrairTextoDeArquivo: (i: { name: string }) => Promise<unknown>
      },
      "extrairTextoDeArquivo",
    ).mockImplementation(async (input) => {
      if (input.name.endsWith(".pdf")) {
        await new Promise((r) => setTimeout(r, 300))
        return { ok: true, text: "NUNCA DEVE CHEGAR", kind: "pdf" as const }
      }
      return { ok: true, text: "ok rápido", kind: "txt" as const }
    })

    await service.processarPedido(16)

    expect(db.textoDe(95)).toBeNull()
    expect(db.textoDe(96)).toBe("ok rápido")
    expect(
      logsCapturados.some(
        (m) => m.startsWith("ERROR") && m.includes("IngestTimeoutError") && m.includes("documento 95"),
      ),
    ).toBe(true)
  })

  it("pedidoId inválido é recusado sem tocar no banco", async () => {
    const db = new DbFake()
    const service = criarServico(db, {})
    await service.processarPedido(0)
    await service.processarPedido(-3)
    await service.processarPedido(Number.NaN)
    expect(db.ops).toHaveLength(0)
  })
})

// ============================================================================
// 6) Módulo Nest
// ============================================================================

describe("VitrineIngestModule", () => {
  it("compila com override do resolvedor (sem exigir VitrinePublicaModule)", async () => {
    const ref = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
          load: [
            () => ({
              VITRINE_DOCUMENTOS_DIR: documentosDir,
              VITRINE_INGEST_MAX_CARACTERES: "200000",
              VITRINE_INGEST_TIMEOUT_MS: "30000",
            }),
          ],
        }),
        VitrineIngestModule,
      ],
    })
      .overrideProvider(VITRINE_INGEST_DB)
      .useValue({
        obterDbProjeto: async () => undefined as unknown as ProjetoDb,
      } satisfies VitrineIngestDb)
      .compile()
    expect(ref.get(VitrineIngestService)).toBeInstanceOf(VitrineIngestService)
    await ref.close()
  })
})
