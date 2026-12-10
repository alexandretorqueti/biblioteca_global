// @vitest-environment node
/**
 * Testes da subtarefa 4 — backend "Treinamento do cliente"
 * (VitrineClienteTreinamentoService + Controller + extensão do
 * comporArquivosContexto). Sem rede: DB fake com a mesma técnica de
 * interpretação de WHERE dos specs da vitrine + bridge do provisionamento
 * mockada (criterial "teste de integração com bridge mockado provando
 * agentId e conteúdo"). O fs de upload escreve de verdade em tmpdir (gravação
 * confinada a VITRINE_DOCUMENTOS_DIR + ausência de órfãos é verificável).
 *
 * Cobre os critérios:
 * - POST texto e upload .txt persistem item, disparam recomposição e o
 *   conteúdo chega no MEMORY.md do AGENTE CORRETO (agentId da ponte);
 * - upload não-.txt (pdf/docx/sem extensão) rejeitado server-side (400)
 *   mesmo com MIME forjado; tamanho acima do limite (env) rejeitado;
 * - Cliente A não lista nem injeta treinamento no agente de cliente B
 *   (prova negativa com pedido de outro e-mail no mesmo seed);
 * - payload forjado (pedidoId no corpo) jamais direciona a gravação;
 * - falha do console marca statusSync='falha' e POST sincronizar repõe para
 *   'sincronizado' sem duplicar conteúdo (idempotência provada por contagem
 *   de ocorrências da seção no MEMORY empurrado);
 * - cada causa injetável de falha da recomposição gera linha de log com
 *   motivo distinguível (task-p16-1271/3 — config, transporte,
 *   agente-inexistente, contrato-local, persistencia), sem VALOR de
 *   token/console no log e sem campo novo na resposta (contrato intocado);
 * - recomposição pura: duas execuções produzem bytes idênticos; sem
 *   treinamentos o comportamento é o anterior (nenhuma seção).
 */
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BadRequestException, Logger, NotFoundException } from "@nestjs/common"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import {
  agentesProvisionados,
  documentos,
  pedidos,
  planos,
  treinamentosCliente,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { PersonalidadeResponseV1 } from "@biblioteca-global/shared"
import type { ProjetoDb } from "../../crud/project-db.factory"
import type { EnvService } from "../../../config/env.service"
import { VitrineClienteService } from "../vitrine-cliente.service"
import { VitrineClienteTreinamentoController } from "../vitrine-cliente-treinamento.controller"
import {
  CODIGOS_ERRO_RECOMPOSICAO,
  FalhaRecomposicaoError,
  VitrineClienteTreinamentoService,
  classificarMotivoRecomposicao,
  type MotivoFalhaRecomposicao,
} from "../vitrine-cliente-treinamento.service"
import { OpenClawConsoleError } from "../../vitrine-provisionamento/provisionamento.tipos"
import {
  comporArquivosContexto,
  type DocumentoParaContexto,
  type PedidoParaContexto,
} from "../../vitrine-provisionamento/provisionamento.contexto"

type Registro = Record<string, unknown>

const TABELA_PEDIDOS = getTableName(pedidos)
const TABELA_AGENTES = getTableName(agentesProvisionados)
const TABELA_DOCUMENTOS = getTableName(documentos)
const TABELA_PLANOS = getTableName(planos)
const TABELA_TREINAMENTOS = getTableName(treinamentosCliente)

// ============================================================================
// Interpretação de predicados (eq / is null / IN) — técnica dos specs vitrine
// ============================================================================

type Chunk =
  | { tipo: "coluna"; tabela: string; nome: string }
  | { tipo: "param"; valor: unknown }
  | { tipo: "texto"; texto: string }
  | { tipo: "outro" }

function achatar(node: unknown): Chunk[] {
  if (node == null) return []
  if (typeof node === "string") {
    const texto = node.trim()
    return texto.length > 0 ? [{ tipo: "texto", texto }] : []
  }
  if (Array.isArray(node)) return node.flatMap(achatar)
  if (node instanceof Column) {
    return [{ tipo: "coluna", tabela: getTableName(node.table as never), nome: node.name }]
  }
  if (node instanceof Param) return [{ tipo: "param", valor: (node as { value: unknown }).value }]
  const bruto = node as { queryChunks?: unknown; value?: unknown } & SQL
  if (Array.isArray(bruto.queryChunks)) return bruto.queryChunks.flatMap(achatar)
  if (Array.isArray(bruto.value)) return bruto.value.flatMap(achatar)
  return [{ tipo: "outro" }]
}

type ColRef = { tabela: string; coluna: string }
type Predicado =
  | { tipo: "eq"; esquerda: ColRef; direita: ColRef | { valor: unknown } }
  | { tipo: "isNull"; esquerda: ColRef }
  | { tipo: "in"; esquerda: ColRef; valores: unknown[] }

function extrairPredicados(cond: unknown): Predicado[] {
  const chunks = achatar(cond)
  const preds: Predicado[] = []
  for (let i = 0; i < chunks.length; i++) {
    const a = chunks[i]!
    if (a.tipo !== "coluna") continue
    const b = chunks[i + 1]
    if (b?.tipo === "texto" && b.texto.includes("is null")) {
      preds.push({ tipo: "isNull", esquerda: { tabela: a.tabela, coluna: a.nome } })
      i += 1
      continue
    }
    if (b?.tipo === "texto" && b.texto.trim() === "in") {
      const valores: unknown[] = []
      let j = i + 2
      for (; j < chunks.length; j++) {
        const c = chunks[j]!
        if (c.tipo === "coluna") break
        if (c.tipo === "param") valores.push(c.valor)
        else if (c.tipo === "outro") break
      }
      preds.push({ tipo: "in", esquerda: { tabela: a.tabela, coluna: a.nome }, valores })
      i = j - 1
      continue
    }
    if (b?.tipo === "texto" && b.texto.includes("=")) {
      const c = chunks[i + 2]
      if (c?.tipo === "coluna") {
        preds.push({
          tipo: "eq",
          esquerda: { tabela: a.tabela, coluna: a.nome },
          direita: { tabela: c.tabela, coluna: c.nome },
        })
        i += 2
      } else if (c?.tipo === "param") {
        preds.push({
          tipo: "eq",
          esquerda: { tabela: a.tabela, coluna: a.nome },
          direita: { valor: c.valor },
        })
        i += 2
      }
    }
  }
  return preds
}

function igual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  const na = Number(a)
  const nb = Number(b)
  return !Number.isNaN(na) && !Number.isNaN(nb) && na === nb
}

function avaliar(pred: Predicado, linha: Registro): boolean {
  const chave = (c: ColRef) => `${c.tabela}.${c.coluna}`
  if (pred.tipo === "eq") {
    const esq = linha[chave(pred.esquerda)]
    const dir =
      "valor" in pred.direita ? pred.direita.valor : linha[chave(pred.direita as ColRef)]
    return igual(esq, dir)
  }
  if (pred.tipo === "isNull") return linha[chave(pred.esquerda)] == null
  return pred.valores.some((v) => igual(linha[chave(pred.esquerda)], v))
}

// ============================================================================
// DB fake (seed por tabela) com log de operações — select/insert/update
// ============================================================================

interface Op {
  tipo: "select" | "update" | "insert"
  preds: string[]
  params: unknown[]
}

function chaveDe(tabela: string, linha: Registro): Registro {
  const saida: Registro = {}
  for (const [coluna, valor] of Object.entries(linha)) saida[`${tabela}.${coluna}`] = valor
  return saida
}

function mapaColunas(tabela: unknown): Map<string, string> {
  const mapa = new Map<string, string>()
  for (const [campo, coluna] of Object.entries(tabela as Record<string, { name?: unknown }>)) {
    if (typeof coluna?.name === "string") mapa.set(campo, coluna.name)
  }
  return mapa
}

interface Seed {
  pedidos?: Registro[]
  agentes?: Registro[]
  documentos?: Registro[]
  planos?: Registro[]
  treinamentos?: Registro[]
}

function criarDbFake(seed: Seed) {
  const proximoId: Record<string, number> = {}
  const linhaDe = (tabela: unknown, valores: Registro): Registro => {
    const nome = getTableName(tabela as never)
    const mapa = mapaColunas(tabela)
    const linha: Registro = {}
    for (const [campo, valor] of Object.entries(valores)) linha[mapa.get(campo) ?? campo] = valor
    if (linha.id === undefined) {
      const ja = [...(linhas[nome] ?? [])].map((l) => Number(l.id ?? 0))
      linha.id = Math.max(0, ...ja) + 1
    }
    if (nome === TABELA_TREINAMENTOS && linha.created_at === undefined) {
      linha.created_at = new Date()
    }
    return linha
  }
  const linhas: Record<string, Registro[]> = {
    [TABELA_PEDIDOS]: (seed.pedidos ?? []).map((l) => ({ ...l })),
    [TABELA_AGENTES]: (seed.agentes ?? []).map((l) => ({ ...l })),
    [TABELA_DOCUMENTOS]: (seed.documentos ?? []).map((l) => ({ ...l })),
    [TABELA_PLANOS]: (seed.planos ?? []).map((l) => ({ ...l })),
    [TABELA_TREINAMENTOS]: (seed.treinamentos ?? []).map((l) => ({ ...l })),
  }
  void proximoId
  const ops: Op[] = []
  const registrar = (tipo: Op["tipo"], preds: Predicado[], extras?: unknown[]): void => {
    const params: unknown[] = [...(extras ?? [])]
    for (const p of preds) {
      if (p.tipo === "eq" && "valor" in p.direita) params.push(p.direita.valor)
      if (p.tipo === "in") params.push(...p.valores)
    }
    ops.push({
      tipo,
      preds: preds.map((p) =>
        p.tipo === "eq"
          ? `eq ${p.esquerda.tabela}.${p.esquerda.coluna}`
          : p.tipo === "isNull"
            ? `isNull ${p.esquerda.tabela}.${p.esquerda.coluna}`
            : `in ${p.esquerda.tabela}.${p.esquerda.coluna}`,
      ),
      params,
    })
  }

  const avaliarPreds = (preds: Predicado[], linha: Registro) =>
    preds.every((pred) => avaliar(pred, linha))

  const executarSelect = (
    primaria: string,
    joinSpec: { tabela: string; modo: "left" | "inner"; preds: Predicado[] } | null,
    wherePreds: Predicado[],
    proj: Record<string, unknown>,
  ): Promise<Registro[]> => {
    const base = linhas[primaria] ?? []
    const combinadas: Registro[] = []
    for (const p of base) {
      const linhaP = chaveDe(primaria, p)
      if (!joinSpec) {
        combinadas.push(linhaP)
        continue
      }
      let casou = false
      for (const j of linhas[joinSpec.tabela] ?? []) {
        const merged = { ...linhaP, ...chaveDe(joinSpec.tabela, j) }
        if (avaliarPreds(joinSpec.preds, merged)) {
          combinadas.push(merged)
          casou = true
        }
      }
      if (joinSpec.modo === "left" && !casou) combinadas.push(linhaP)
    }
    registrar("select", [...wherePreds, ...(joinSpec?.preds ?? [])])
    const filtradas = combinadas.filter((l) => avaliarPreds(wherePreds, l))
    return Promise.resolve(
      filtradas.map((l) => {
        const saida: Registro = {}
        for (const [alias, coluna] of Object.entries(proj)) {
          const col = coluna as Column
          saida[alias] = l[`${getTableName(col.table as never)}.${col.name}`] ?? null
        }
        return saida
      }),
    )
  }

  const encadeavel = (promise: Promise<Registro[]>) =>
    Object.assign(promise, {
      orderBy: () => promise,
      limit: (n: number) => promise.then((ls) => ls.slice(0, n)),
    })

  const db = {
    select: (proj: Record<string, unknown>) => ({
      from: (tabela: unknown) => {
        const primaria = getTableName(tabela as never)
        let joinSpec: { tabela: string; modo: "left" | "inner"; preds: Predicado[] } | null = null
        const onJoin = (modo: "left" | "inner") => (outra: unknown, on: unknown) => {
          joinSpec = { tabela: getTableName(outra as never), modo, preds: extrairPredicados(on) }
          return {
            where: (cond: unknown) =>
              encadeavel(executarSelect(primaria, joinSpec, extrairPredicados(cond), proj)),
          }
        }
        return {
          leftJoin: onJoin("left"),
          innerJoin: onJoin("inner"),
          where: (cond: unknown) =>
            encadeavel(executarSelect(primaria, null, extrairPredicados(cond), proj)),
        }
      },
    }),
    insert: (tabela: unknown) => ({
      values: (valores: Registro | Registro[]) => {
        const nome = getTableName(tabela as never)
        const lista = Array.isArray(valores) ? valores : [valores]
        for (const v of lista) {
          const linha = linhaDe(tabela, v)
          ;(linhas[nome] ??= []).push(linha)
          registrar("insert", [], [`${nome}.${String(linha.id)}`])
        }
        return Promise.resolve([{ affectedRows: lista.length }])
      },
    }),
    update: (tabela: unknown) => {
      const alvo = getTableName(tabela as never)
      const colunaPorCampo = mapaColunas(tabela)
      return {
        set: (valores: Registro) => ({
          where: (cond: unknown) => {
            const preds = extrairPredicados(cond)
            registrar("update", preds)
            let affectedRows = 0
            for (const linha of linhas[alvo] ?? []) {
              const merged = chaveDe(alvo, linha)
              if (!avaliarPreds(preds, merged)) continue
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

  return { db, ops, linhas }
}

// ============================================================================
// Seeds e harness
// ============================================================================

function personalidadeFake(): PersonalidadeResponseV1 {
  return {
    versao: "v1",
    identidade: {
      nome: "Ana da Vitrine",
      papel: "atendente virtual",
      missao: "atender clientes com clareza",
      tracos: ["simpatica", "objetiva"],
    },
    tom: { estilo: "amigavel", formalidade: "media", vocabulario: [], usarEmojis: false },
    regras: [{ situacao: "duvida de preco", acao: "consultar a base" }],
    transbordo: { ativo: false, condicoes: [], mensagem: "" },
  } as unknown as PersonalidadeResponseV1
}

function pedidoRow(over: Registro): Registro {
  return {
    id: 1,
    nome_negocio: "Negocio",
    nome_contato: "Contato",
    email: "cliente@exemplo.com",
    telefone: "51999999999",
    informacoes_negocio: null,
    ciclo: "mensal",
    plano_id: 9,
    status: "entregue",
    link_agente: "https://app/agente/1",
    usuario_id: null,
    ...over,
  }
}

function agenteRow(over: Registro): Registro {
  return {
    id: 10,
    pedido_id: 1,
    openclaw_agente_id: "oc-1",
    nome: "Atendente 1",
    status: "ativo",
    personalidade: personalidadeFake(),
    link_acesso: null,
    ...over,
  }
}

function documentoRow(over: Registro): Registro {
  return {
    id: 90,
    pedido_id: 1,
    nome_original: "manual.pdf",
    tipo_conteudo: "pdf",
    texto_extraido: "conteudo do manual",
    ...over,
  }
}

function treinamentoRow(over: Registro): Registro {
  return {
    id: 500,
    pedido_id: 1,
    tipo_conteudo: "texto_livre",
    conteudo: "treinamento",
    nome_original: null,
    caminho_armazenamento: null,
    status_sync: "pendente",
    created_at: new Date("2026-12-01T12:00:00Z"),
    ...over,
  }
}

const LIMITE_BYTES = 1024

interface EntradaPush {
  agentId: string
  arquivos: Array<{ nome: string; conteudo: string }>
  recriacao?: {
    nome: string
    subcaminho: string
    emoji?: string
    aoRecriar?: (novoAgentId: string) => Promise<void>
  }
}

async function criarHarness(seed: Seed) {
  const dir = await mkdtemp(join(tmpdir(), "vit-trein-"))
  const fake = criarDbFake({ planos: [{ id: 9, nome: "Pro" }], ...(seed as object) })
  const env = {
    vitrineUploadMaxBytes: LIMITE_BYTES,
    vitrineIngestMaxCaracteres: 200_000,
    vitrineDocumentosDir: dir,
    // Sentinelas (task-p16-1271/3): nenhum VALOR de config do console pode
    // aparecer em log — os specs de motivo asserem a ausência delas.
    openclawConsoleUrl: "http://SENTINELA-URL:9999",
    openclawConsoleToken: "SENTINELA-TOKEN-NAO-VAI-PRO-LOG",
  } as unknown as EnvService
  const escreverArquivosContexto = vi.fn<(entrada: EntradaPush) => Promise<void>>(async () => undefined)
  const provisionamento = {
    escreverArquivosContexto,
  } as unknown as import("../../vitrine-provisionamento/provisionamento.service").VitrineProvisionamentoService
  const vitrinePublica = {
    obterDbProjeto: async () => fake.db,
  } as unknown as import("../../vitrine-publica/vitrine-publica.service").VitrinePublicaService
  const clienteService = new VitrineClienteService(vitrinePublica as never)
  const service = new VitrineClienteTreinamentoService(
    vitrinePublica,
    clienteService,
    provisionamento,
    env,
  )
  return { dir, fake, service, escreverArquivosContexto }
}

async function limpar(dir: string) {
  await rm(dir, { recursive: true, force: true })
}

function contar(texto: string, agulha: string): number {
  return texto.split(agulha).length - 1
}

const USUARIO_A = 7
const EMAIL_A = "maria@exemplo.com"
const USUARIO_B = 8
const EMAIL_B = "bruna@exemplo.com"

/** Seed com dois clientes: pedido 101 (A, agente oc-A) e 202 (B, agente oc-B). */
function seedDoisClientes(): Seed {
  return {
    pedidos: [
      pedidoRow({ id: 101, email: EMAIL_A, nome_negocio: "Barbearia A" }),
      pedidoRow({ id: 202, email: EMAIL_B, nome_negocio: "Pizzaria B" }),
    ],
    agentes: [
      agenteRow({ id: 11, pedido_id: 101, openclaw_agente_id: "oc-A" }),
      agenteRow({ id: 12, pedido_id: 202, openclaw_agente_id: "oc-B" }),
    ],
    documentos: [
      documentoRow({ id: 91, pedido_id: 101 }),
      documentoRow({ id: 92, pedido_id: 202, texto_extraido: "SEGREDOS DE B" }),
    ],
    treinamentos: [
      treinamentoRow({ id: 501, pedido_id: 101, conteudo: "politica A" }),
      treinamentoRow({ id: 502, pedido_id: 202, conteudo: "SEGREDOS DE B", tipo_conteudo: "txt", nome_original: "segredos.txt" }),
    ],
  }
}

describe("VitrineClienteTreinamentoService — POST texto", () => {
  let dir: string | null = null
  afterEach(async () => {
    if (dir) await limpar(dir)
    dir = null
  })

  it("persiste item normalizado, empurra ao agente correto e marca sincronizado", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    // vínculo A já persistido (caminho 1 do resolver, sem UPDATE lazy)
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A

    const resposta = await h.service.criarTexto(USUARIO_A, EMAIL_A, {
      conteudo: "horário:\r\n  seg a sex   9h\n\n\nfim",
    })
    await h.service.filaRecomposicao

    const criado = h.fake.linhas[TABELA_TREINAMENTOS]!.find(
      (l) => l.id === resposta.itens[0]!.id,
    )!
    expect(criado.pedido_id).toBe(101)
    expect(criado.tipo_conteudo).toBe("texto_livre")
    expect(criado.conteudo).toBe("horário:\n seg a sex 9h\n\nfim")
    expect(criado.caminho_armazenamento).toBeNull()

    // bridge mockado: agentId do AGENTE DE A + MEMORY.md com a seção
    expect(h.escreverArquivosContexto).toHaveBeenCalledTimes(1)
    const entrada = h.escreverArquivosContexto.mock.calls[0]![0]
    expect(entrada.agentId).toBe("oc-A")
    const nomes = entrada.arquivos.map((a) => a.nome).sort()
    expect(nomes).toEqual(["AGENTS.md", "IDENTITY.md", "MEMORY.md", "SOUL.md", "USER.md"])
    const memoria = entrada.arquivos.find((a) => a.nome === "MEMORY.md")!.conteudo
    expect(contar(memoria, "## Treinamento do cliente")).toBe(1)
    expect(memoria).toContain("horário:\n seg a sex 9h\n\nfim")
    // depois dos documentos
    expect(memoria.indexOf("## Fonte: manual.pdf")).toBeLessThan(
      memoria.indexOf("## Treinamento do cliente"),
    )

    // statusSync por item: só os itens do pedido A (o de B permanece 'pendente')
    expect(criado.status_sync).toBe("sincronizado")
    expect(h.fake.linhas[TABELA_TREINAMENTOS]!.find((l) => l.id === 501)!.status_sync).toBe(
      "sincronizado",
    )
    expect(h.fake.linhas[TABELA_TREINAMENTOS]!.find((l) => l.id === 502)!.status_sync).toBe(
      "pendente",
    )
    const updates = h.fake.ops.filter((op) => op.tipo === "update" && op.preds.some((p) => p.startsWith("in treinamentos_cliente.id")))
    expect(updates.length).toBeGreaterThanOrEqual(1)
  })

  it("prova negativa: nada do cliente A vaza para o agente B e vice-versa", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A

    const resposta = await h.service.criarTexto(USUARIO_A, EMAIL_A, {
      conteudo: "TREINO EXCLUSIVO DE A",
    })
    await h.service.filaRecomposicao

    // A não lista item de B
    expect(resposta.itens.every((i) => i.pedidoId === 101)).toBe(true)
    expect(resposta.itens.some((i) => i.conteudo.includes("SEGREDOS"))).toBe(false)
    // push só no agente de A; conteúdo de B jamais no MEMORY empurrado
    expect(h.escreverArquivosContexto).toHaveBeenCalledTimes(1)
    const entrada = h.escreverArquivosContexto.mock.calls[0]![0]
    expect(entrada.agentId).toBe("oc-A")
    const memoria = entrada.arquivos.find((a) => a.nome === "MEMORY.md")!.conteudo
    expect(memoria).not.toContain("SEGREDOS DE B")
    // nenhum INSERT/UPDATE de treinamento toca o pedido 202 além da listagem
    const inserts = h.fake.ops.filter((op) => op.tipo === "insert")
    expect(inserts.every((op) => op.params.some((p) => String(p).startsWith("treinamentos_cliente.")))).toBe(true)
    expect(h.fake.linhas[TABELA_TREINAMENTOS]!.filter((l) => l.pedido_id === 202)).toHaveLength(1)
  })

  it("pedidoId no payload é IGNORADO — gravação só nos pedidos resolvidos", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A
    const antes = h.fake.linhas[TABELA_TREINAMENTOS]!.length

    await h.service.criarTexto(USUARIO_A, EMAIL_A, {
      conteudo: "texto legitimo",
      pedidoId: 202,
      email: "vitoria@exemplo.com",
    })

    const novos = h.fake.linhas[TABELA_TREINAMENTOS]!.slice(antes)
    expect(novos).toHaveLength(1)
    expect(novos[0]!.pedido_id).toBe(101)
  })

  it("validações server-side: sem conteudo, vazio e acima do teto → 4xx; sem pedido → 404", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A

    await expect(h.service.criarTexto(USUARIO_A, EMAIL_A, {})).rejects.toThrow(BadRequestException)
    await expect(h.service.criarTexto(USUARIO_A, EMAIL_A, { conteudo: "   \n  " })).rejects.toThrow(BadRequestException)
    await expect(
      h.service.criarTexto(USUARIO_A, EMAIL_A, { conteudo: "x".repeat(50_001) }),
    ).rejects.toThrow(/50000|50.000|máximo/i)

    await expect(h.service.criarTexto(999, "sem-pedido@exemplo.com", { conteudo: "oi" })).rejects.toThrow(NotFoundException)
  })

  it("GET lista apenas os itens dos MEUS pedidos (isolamento por e-mail)", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A
    h.fake.linhas[TABELA_PEDIDOS]![1]!.usuario_id = USUARIO_B

    const deA = await h.service.listar(USUARIO_A, EMAIL_A)
    expect(deA.itens.map((i) => i.id)).toEqual([501])
    const deB = await h.service.listar(USUARIO_B, EMAIL_B)
    expect(deB.itens.map((i) => i.id)).toEqual([502])

    const semPedido = await h.service.listar(1234, "ninguem@exemplo.com")
    expect(semPedido.itens).toEqual([])
  })
})

describe("VitrineClienteTreinamentoService — upload .txt", () => {
  let dir: string | null = null
  afterEach(async () => {
    if (dir) await limpar(dir)
    dir = null
  })

  function txt(nome: string, mime: string, corpo: string, size?: number) {
    const buffer = Buffer.from(corpo, "utf8")
    return { originalname: nome, mimetype: mime, size: size ?? buffer.length, buffer }
  }

  it("persiste .txt com chave lógica confinada e empurra a seção ao agente", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A

    const resposta = await h.service.criarUpload(
      USUARIO_A,
      EMAIL_A,
      txt("../../etc/notas pessoais.txt", "text/plain", "política de\ttrocas\r\n  tudo ok"),
    )
    await h.service.filaRecomposicao

    const item = resposta.itens[0]!
    const linha = h.fake.linhas[TABELA_TREINAMENTOS]!.find((l) => l.id === item.id)!
    expect(linha.tipo_conteudo).toBe("txt")
    expect(linha.nome_original).toBe("notas_pessoais.txt") // sanitizado, sem path
    expect(String(linha.caminho_armazenamento)).toMatch(
      /^treinamento\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.txt$/,
    )
    // gravação CONFINADA a VITRINE_DOCUMENTOS_DIR (resolvido a partir da chave)
    const fisica = (linha.caminho_armazenamento as string)
      .split("/")
      .reduce((acc, parte) => join(acc, parte), dir!)
    const conteudoDisco = await readFile(fisica, "utf8")
    expect(conteudoDisco).toBe("política de\ttrocas\r\n  tudo ok")
    expect(item.conteudo).toBe("política de trocas\n tudo ok") // normalização do ingest

    const entrada = h.escreverArquivosContexto.mock.calls[0]![0]
    expect(entrada.agentId).toBe("oc-A")
    const memoria = entrada.arquivos.find((a) => a.nome === "MEMORY.md")!.conteudo
    expect(memoria).toContain("## Treinamento do cliente")
    expect(memoria).toContain("notas_pessoais.txt (treinamento ")
    expect(linha.status_sync).toBe("sincronizado")
  })

  it("rejeita não-.txt MESMO com MIME forjado, sem extensão, vazio e acima do limite", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A
    const antes = h.fake.linhas[TABELA_TREINAMENTOS]!.length

    // pdf/docx disfarcados de txt-ok no MIME, e txt com MIME de binário
    await expect(h.service.criarUpload(USUARIO_A, EMAIL_A, txt("manual.pdf", "application/pdf", "%PDF-1.7 fake"))).rejects.toThrow(BadRequestException)
    await expect(h.service.criarUpload(USUARIO_A, EMAIL_A, txt("relatorio.docx", "text/plain", "PK zip fake"))).rejects.toThrow(/TXT|não permitido/i)
    await expect(h.service.criarUpload(USUARIO_A, EMAIL_A, txt("disfarce.txt", "application/pdf", "%PDF"))).rejects.toThrow(/TXT|não permitido/i)
    await expect(h.service.criarUpload(USUARIO_A, EMAIL_A, txt("README", "text/plain", "sem extensao"))).rejects.toThrow(BadRequestException)
    await expect(h.service.criarUpload(USUARIO_A, EMAIL_A, txt("vazio.txt", "text/plain", ""))).rejects.toThrow(/vazio/i)
    await expect(
      h.service.criarUpload(USUARIO_A, EMAIL_A, txt("grande.txt", "text/plain", "a".repeat(LIMITE_BYTES + 1))),
    ).rejects.toThrow(new RegExp(String(LIMITE_BYTES)))
    await expect(h.service.criarUpload(USUARIO_A, EMAIL_A, undefined)).rejects.toThrow(BadRequestException)

    expect(h.fake.linhas[TABELA_TREINAMENTOS]!.length).toBe(antes)
    expect(h.escreverArquivosContexto).not.toHaveBeenCalled()
  })
})

describe("VitrineClienteTreinamentoService — falha do console + sincronizar", () => {
  let dir: string | null = null
  afterEach(async () => {
    if (dir) await limpar(dir)
    dir = null
  })

  it("falha no push marca 'falha'; sincronizar repõe 'sincronizado' sem duplicar", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A

    h.escreverArquivosContexto.mockRejectedValueOnce(new Error("console fora do ar"))
    await h.service.criarTexto(USUARIO_A, EMAIL_A, { conteudo: "MARCA-UNICA-42" })
    await h.service.filaRecomposicao

    const linha = h.fake.linhas[TABELA_TREINAMENTOS]!.find(
      (l) => l.conteudo === "MARCA-UNICA-42",
    )!
    expect(linha.status_sync).toBe("falha")

    // retry agradado — duas sincronizações: nunca duplica a seção/conteúdo
    for (let tentativa = 0; tentativa < 2; tentativa++) {
      const resposta = await h.service.sincronizar(USUARIO_A, EMAIL_A)
      const item = resposta.itens.find((i) => i.id === Number(linha.id))!
      expect(item.statusSync).toBe("sincronizado")
      expect(linha.status_sync).toBe("sincronizado")

      const ultima =
        h.escreverArquivosContexto.mock.calls[
          h.escreverArquivosContexto.mock.calls.length - 1
        ]![0]
      expect(ultima.agentId).toBe("oc-A")
      const memoria = ultima.arquivos.find((a) => a.nome === "MEMORY.md")!.conteudo
      expect(contar(memoria, "## Treinamento do cliente")).toBe(1)
      expect(contar(memoria, "MARCA-UNICA-42")).toBe(1)
    }
  })

  it("agente sem personalidade não permite push → itens em 'falha' (sem throw)", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A
    h.fake.linhas[TABELA_AGENTES]![0]!.personalidade = null

    await h.service.criarTexto(USUARIO_A, EMAIL_A, { conteudo: "sem agente valido" })
    await h.service.filaRecomposicao

    const linha = h.fake.linhas[TABELA_TREINAMENTOS]!.find((l) => l.conteudo === "sem agente valido")!
    expect(linha.status_sync).toBe("falha")
    expect(h.escreverArquivosContexto).not.toHaveBeenCalled()
  })

  // task-p16-1271 (subtarefa 2): recomposição entrega contexto de auto-cura.
  it("recomposição passa recriacao canônica; aoRecriar grava só openclaw_agente_id (update guardado) e o item fica sincronizado", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A

    h.escreverArquivosContexto.mockImplementation(async (entrada) => {
      // Simula o serviço auto-curando o agente ausente no console.
      await entrada.recriacao?.aoRecriar?.("oc-RENOVADO")
    })

    await h.service.criarTexto(USUARIO_A, EMAIL_A, { conteudo: "CURA-AUTO-99" })
    await h.service.filaRecomposicao

    const entrada = h.escreverArquivosContexto.mock.calls[0]![0]
    expect(entrada.recriacao).toMatchObject({
      nome: "vitrine-pedido-101",
      subcaminho: "vitrine-ia/pedido-101",
    })
    const agente = h.fake.linhas[TABELA_AGENTES]!.find((l) => l.id === 11)!
    expect(agente.openclaw_agente_id).toBe("oc-RENOVADO")
    // Guardado: só a coluna mudou — nome/status/other id intactos.
    expect(agente.pedido_id).toBe(101)
    expect(h.fake.linhas[TABELA_AGENTES]!.find((l) => l.id === 12)!.openclaw_agente_id).toBe("oc-B")

    const linha = h.fake.linhas[TABELA_TREINAMENTOS]!.find((l) => l.conteudo === "CURA-AUTO-99")!
    expect(linha.status_sync).toBe("sincronizado")
  })

  it("recriação com MESMO agentId → serviço não chama aoRecriar; coluna fica intoca (sem escrita supérflua)", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A

    // Espelha o contrato do serviço: id igual ⇒ aoRecriar jamais invocado.
    h.escreverArquivosContexto.mockImplementation(async (entrada) => {
      expect(entrada.recriacao?.nome).toBe("vitrine-pedido-101")
    })

    await h.service.criarTexto(USUARIO_A, EMAIL_A, { conteudo: "IGUAL-NAO-GRAVA" })
    await h.service.filaRecomposicao

    const agente = h.fake.linhas[TABELA_AGENTES]!.find((l) => l.id === 11)!
    expect(agente.openclaw_agente_id).toBe("oc-A") // intocado — só o mock rodou
  })
})

// ============================================================================
// Motivo diagnóstico no log de falha da recomposição (task-p16-1271/3)
// ============================================================================

describe("VitrineClienteTreinamentoService — motivos distinguíveis no log (task-p16-1271/3)", () => {
  let dir: string | null = null
  let spyErro: { mockRestore: () => void } | null = null

  afterEach(async () => {
    if (dir) await limpar(dir)
    dir = null
    spyErro?.mockRestore()
    spyErro = null
  })

  /** Captura (e silencia) os Logger.error globais durante a recomposição. */
  function espiarErro() {
    const linhas: string[] = []
    spyErro = vi
      .spyOn(Logger.prototype, "error")
      .mockImplementation((...args: unknown[]) => {
        linhas.push(args.map((a) => String(a)).join(" "))
      }) as unknown as { mockRestore: () => void }
    return linhas
  }

  /** Harness com pedido de A pareado e texto criado com falha injetada no push. */
  async function comFalhaNoPush(
    erro: unknown,
    conteudo = "MOTIVO-LOG-1",
  ): Promise<{ linhas: string[]; fake: Awaited<ReturnType<typeof criarHarness>>["fake"] }> {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A
    h.escreverArquivosContexto.mockRejectedValueOnce(erro)
    const linhas = espiarErro()
    await h.service.criarTexto(USUARIO_A, EMAIL_A, { conteudo })
    await h.service.filaRecomposicao
    return { linhas, fake: h.fake }
  }

  it("config: variável de ambiente ausente no push → [motivo=config], sem valor de env no log", async () => {
    const { linhas, fake } = await comFalhaNoPush(
      new Error(
        "Variável de ambiente ausente: OPENCLAW_CONSOLE_URL — copie .env.example para .env e ajuste.",
      ),
    )
    const linha = linhas.find((l) => l.includes("[motivo=config]"))
    expect(linha).toBeDefined()
    // mensagem atual permanece legível (prefixo histórico + texto do erro)
    expect(linha).toContain("Recomposição de treinamento falhou para o pedido 101")
    expect(linha).toContain("Variável de ambiente ausente: OPENCLAW_CONSOLE_URL")
    // nenhum VALOR de config vazou no log (só o NOME da variável)
    expect(linhas.join("\n")).not.toContain("SENTINELA-TOKEN-NAO-VAI-PRO-LOG")
    expect(linhas.join("\n")).not.toContain("SENTINELA-URL")
    // status persistido como antes
    expect(fake.linhas[TABELA_TREINAMENTOS]!.find((l) => l.conteudo === "MOTIVO-LOG-1")!.status_sync).toBe("falha")
  })

  it("transporte: OpenClawConsoleError de rede → [motivo=transporte]", async () => {
    const { linhas } = await comFalhaNoPush(
      new OpenClawConsoleError({
        classe: "transitoria",
        motivo: "rede",
        mensagem: "Falha de rede ao contatar o OpenClaw Console (/api/agents/oc-A/files)",
      }),
      "MOTIVO-REDE-2",
    )
    expect(linhas.some((l) => l.includes("[motivo=transporte]"))).toBe(true)
    expect(linhas.some((l) => l.includes("Falha de rede ao contatar o OpenClaw Console"))).toBe(true)
  })

  it("transporte: erro puro na fase do console ('console fora do ar') → [motivo=transporte]", async () => {
    const { linhas } = await comFalhaNoPush(new Error("console fora do ar"), "MOTIVO-PURO-3")
    expect(linhas.some((l) => l.includes("[motivo=transporte]") && l.includes("console fora do ar"))).toBe(
      true,
    )
  })

  it("agente-inexistente: console sem o agente mesmo após a auto-cura → [motivo=agente-inexistente]", async () => {
    const { linhas } = await comFalhaNoPush(
      new OpenClawConsoleError({
        classe: "permanente",
        motivo: "http",
        mensagem: "Reescrita dos arquivos de contexto falhou mesmo após recriar o agente",
        status: 500,
        codigo: "INVALID_REQUEST",
        mensagemConsole: "unknown agent id",
      }),
      "MOTIVO-AUSENTE-4",
    )
    expect(linhas.some((l) => l.includes("[motivo=agente-inexistente]"))).toBe(true)
  })

  it("agente-inexistente: pedido sem agente local utilizável → [motivo=agente-inexistente]", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A
    h.fake.linhas[TABELA_AGENTES]![0]!.personalidade = null
    const linhas = espiarErro()

    await h.service.criarTexto(USUARIO_A, EMAIL_A, { conteudo: "MOTIVO-LOCAL-5" })
    await h.service.filaRecomposicao

    expect(
      linhas.some(
        (l) =>
          l.includes("[motivo=agente-inexistente]") &&
          l.includes("indisponível para escrita de contexto"),
      ),
    ).toBe(true)
    expect(h.escreverArquivosContexto).not.toHaveBeenCalled()
  })

  it("contrato-local: rejeição da barreira strict de arquivos → [motivo=contrato-local]", async () => {
    const { linhas } = await comFalhaNoPush(
      new OpenClawConsoleError({
        classe: "permanente",
        motivo: "contrato",
        mensagem: "Arquivos de contexto fora do contrato do OpenClaw Console",
      }),
      "MOTIVO-CONTRATO-6",
    )
    expect(linhas.some((l) => l.includes("[motivo=contrato-local]"))).toBe(true)
  })

  it("persistencia: gravação de 'sincronizado' falha → [motivo=persistencia] e itens em 'falha'", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A
    // só a marcação de 'sincronizado' cai; a de 'falha' segue funcionando
    const dbAlvo = h.fake.db as unknown as { update: (t: unknown) => unknown }
    const updateOriginal = dbAlvo.update.bind(h.fake.db)
    dbAlvo.update = (tabela: unknown) => {
      const cadeia = updateOriginal(tabela) as unknown as {
        set: (v: Registro) => unknown
      }
      const setOriginal = cadeia.set.bind(cadeia)
      return {
        ...cadeia,
        set: (valores: Registro) => {
          if (valores.statusSync === "sincronizado") {
            throw new Error("ER_LOCK_DEADLOCK: transação abortada pelo MySQL")
          }
          return setOriginal(valores)
        },
      }
    }
    const linhas = espiarErro()

    await h.service.criarTexto(USUARIO_A, EMAIL_A, { conteudo: "MOTIVO-PERSIST-7" })
    await h.service.filaRecomposicao

    const alvo = linhas.filter((l) => l.includes("[motivo=persistencia]"))
    expect(alvo.length).toBe(1)
    expect(alvo[0]).toContain("ER_LOCK_DEADLOCK")
    expect(alvo[0]).toContain("Recomposição de treinamento falhou para o pedido 101")
    expect(
      h.fake.linhas[TABELA_TREINAMENTOS]!.find((l) => l.conteudo === "MOTIVO-PERSIST-7")!.status_sync,
    ).toBe("falha")
  })

  it("persistencia: marcar 'falha' também cai → segunda linha [motivo=persistencia] (sem swallow)", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A
    const dbAlvo = h.fake.db as unknown as { update: (t: unknown) => unknown }
    dbAlvo.update = () => {
      throw new Error("ER_DB_SINK: banco de escrita indisponível")
    }
    const linhas = espiarErro()

    await h.service.criarTexto(USUARIO_A, EMAIL_A, { conteudo: "MOTIVO-PERSIST-8" })
    await h.service.filaRecomposicao

    const alvo = linhas.filter((l) => l.includes("[motivo=persistencia]"))
    expect(alvo.length).toBe(2)
    expect(alvo[0]).toContain("ER_DB_SINK")
    expect(alvo[1]).toContain('não foi possível marcar os itens como "falha"')
  })

  it("contrato de resposta intocado: item em falha não ganha campo novo", async () => {
    const h = await criarHarness(seedDoisClientes())
    dir = h.dir
    h.fake.linhas[TABELA_PEDIDOS]![0]!.usuario_id = USUARIO_A
    h.escreverArquivosContexto.mockRejectedValueOnce(new Error("falha qualquer"))
    espiarErro()

    const resposta = await h.service.criarTexto(USUARIO_A, EMAIL_A, { conteudo: "SEM-CAMPO-NOVO-9" })
    await h.service.filaRecomposicao

    const item = resposta.itens.find((i) => i.conteudo === "SEM-CAMPO-NOVO-9")!
    expect(Object.keys(item).sort()).toEqual(
      ["id", "pedidoId", "tipoConteudo", "conteudo", "nomeOriginal", "statusSync", "createdAt"].sort(),
    )
  })
})

// ============================================================================
// Classificador de motivo (unidade pura — task-p16-1271/3)
// ============================================================================

describe("classificarMotivoRecomposicao — mapeamento de causas", () => {
  const casos: Array<[rotulo: string, erro: unknown, esperado: MotivoFalhaRecomposicao]> = [
    [
      "config/env ausente",
      new Error("Variável de ambiente ausente: OPENCLAW_CONSOLE_URL — ajuste."),
      CODIGOS_ERRO_RECOMPOSICAO.CONFIG,
    ],
    [
      "config/token recusado (401)",
      new OpenClawConsoleError({
        classe: "permanente",
        motivo: "http",
        mensagem: "OpenClaw Console respondeu HTTP 401",
        status: 401,
      }),
      CODIGOS_ERRO_RECOMPOSICAO.CONFIG,
    ],
    [
      "transporte/rede",
      new OpenClawConsoleError({ classe: "transitoria", motivo: "rede", mensagem: "x" }),
      CODIGOS_ERRO_RECOMPOSICAO.TRANSPORTE,
    ],
    [
      "transporte/timeout",
      new OpenClawConsoleError({ classe: "transitoria", motivo: "timeout", mensagem: "x" }),
      CODIGOS_ERRO_RECOMPOSICAO.TRANSPORTE,
    ],
    [
      "transporte/http genérico (502)",
      new OpenClawConsoleError({
        classe: "transitoria",
        motivo: "http",
        mensagem: "x",
        status: 502,
      }),
      CODIGOS_ERRO_RECOMPOSICAO.TRANSPORTE,
    ],
    [
      "agente ausente no console (404)",
      new OpenClawConsoleError({
        classe: "permanente",
        motivo: "http",
        mensagem: "x",
        status: 404,
      }),
      CODIGOS_ERRO_RECOMPOSICAO.AGENTE_INEXISTENTE,
    ],
    [
      "agente ausente por mensagem (auto-cura não resolveu)",
      new OpenClawConsoleError({
        classe: "permanente",
        motivo: "http",
        mensagem: "x",
        status: 500,
        codigo: "INVALID_REQUEST",
        mensagemConsole: 'agent "vitrine-pedido-101" not found',
      }),
      CODIGOS_ERRO_RECOMPOSICAO.AGENTE_INEXISTENTE,
    ],
    [
      "contrato local (barreira strict)",
      new OpenClawConsoleError({
        classe: "permanente",
        motivo: "contrato",
        mensagem: "Arquivos de contexto fora do contrato",
      }),
      CODIGOS_ERRO_RECOMPOSICAO.CONTRATO_LOCAL,
    ],
    [
      "persistência marcada por fonte conhecida",
      new FalhaRecomposicaoError(CODIGOS_ERRO_RECOMPOSICAO.PERSISTENCIA, "boom", new Error("ER_x")),
      CODIGOS_ERRO_RECOMPOSICAO.PERSISTENCIA,
    ],
  ]

  it.each(casos)("%s → motivo expected", (_rotulo, erro, esperado) => {
    expect(classificarMotivoRecomposicao(erro)).toBe(esperado)
  })

  it("fase da chamada decide erros sem fonte tipada", () => {
    expect(
      classificarMotivoRecomposicao(new Error("console fora do ar"), CODIGOS_ERRO_RECOMPOSICAO.TRANSPORTE),
    ).toBe(CODIGOS_ERRO_RECOMPOSICAO.TRANSPORTE)
    expect(
      classificarMotivoRecomposicao(new Error("select faliu"), CODIGOS_ERRO_RECOMPOSICAO.PERSISTENCIA),
    ).toBe(CODIGOS_ERRO_RECOMPOSICAO.PERSISTENCIA)
    // config vence a fase quando a mensagem denuncia env ausente
    expect(
      classificarMotivoRecomposicao(
        new Error("Variável de ambiente ausente: MYSQL_HOST — ajuste."),
        CODIGOS_ERRO_RECOMPOSICAO.PERSISTENCIA,
      ),
    ).toBe(CODIGOS_ERRO_RECOMPOSICAO.CONFIG)
  })

  it("as cinco causas canônicas produzem motivos TODOS distintos", () => {
    const motivos = casos.map(([, erro]) => classificarMotivoRecomposicao(erro))
    expect(new Set(motivos).size).toBe(5)
    expect(new Set(motivos)).toEqual(
      new Set([
        CODIGOS_ERRO_RECOMPOSICAO.CONFIG,
        CODIGOS_ERRO_RECOMPOSICAO.TRANSPORTE,
        CODIGOS_ERRO_RECOMPOSICAO.AGENTE_INEXISTENTE,
        CODIGOS_ERRO_RECOMPOSICAO.CONTRATO_LOCAL,
        CODIGOS_ERRO_RECOMPOSICAO.PERSISTENCIA,
      ]),
    )
  })
})

// ============================================================================
// Pureza da recomposição (unidade do composer estendido)
// ============================================================================

describe("comporArquivosContexto — seção de treinamento", () => {
  const pedido: PedidoParaContexto = {
    id: 101,
    nomeNegocio: "Barbearia A",
    nomeContato: "Maria",
    email: EMAIL_A,
    telefone: "51999999999",
    informacoesNegocio: null,
    ciclo: "mensal",
    planoNome: "Pro",
    nomeAgente: null,
  }
  const docs: DocumentoParaContexto[] = [
    { id: 91, nomeOriginal: "manual.pdf", tipoConteudo: "pdf", textoExtraido: "texto do manual" },
  ]

  it("sem treinamentos (default) não emite a seção — comportamento anterior", () => {
    const sem = comporArquivosContexto({ personalidade: personalidadeFake(), pedido, documentos: docs })
    const memoria = sem.arquivos.find((a) => a.nome === "MEMORY.md")!.conteudo
    expect(memoria).not.toContain("## Treinamento do cliente")
  })

  it("pura: reexecução produz bytes idênticos; ordem do contrato é docs→treinamento", () => {
    const treinamentos = [
      { id: 2, tipoConteudo: "txt" as const, nomeOriginal: "cardapio.txt", conteudo: "  pizzaria   cardapio " },
      { id: 1, tipoConteudo: "texto_livre" as const, nomeOriginal: null, conteudo: "regulamento interno" },
      { id: 3, tipoConteudo: "texto_livre" as const, nomeOriginal: null, conteudo: "   " },
    ]
    const params = { personalidade: personalidadeFake(), pedido, documentos: docs, treinamentos }
    const uma = comporArquivosContexto(params)
    const duas = comporArquivosContexto(params)
    const memoria = uma.arquivos.find((a) => a.nome === "MEMORY.md")!.conteudo
    expect(duas.arquivos.find((a) => a.nome === "MEMORY.md")!.conteudo).toBe(memoria)
    expect(contar(memoria, "## Treinamento do cliente")).toBe(1)
    // ordenada por id; item vazio omitido; rótulo estável (nome ou tipo-id)
    expect(memoria.indexOf("### texto_livre-1 (treinamento 1)")).toBeLessThan(
      memoria.indexOf("### cardapio.txt (treinamento 2)"),
    )
    expect(memoria).not.toContain("treinamento 3)")
    expect(memoria.indexOf("## Fonte: manual.pdf")).toBeLessThan(
      memoria.indexOf("## Treinamento do cliente"),
    )
  })
})

// ============================================================================
// Controller — só token+scope são entrada
// ============================================================================

describe("VitrineClienteTreinamentoController — entrada apenas do token/scope", () => {
  function harness() {
    const service = {
      listar: vi.fn(async () => ({ itens: [] })),
      criarTexto: vi.fn(async () => ({ itens: [] })),
      criarUpload: vi.fn(async () => ({ itens: [] })),
      sincronizar: vi.fn(async () => ({ itens: [] })),
    }
    const controller = new VitrineClienteTreinamentoController(
      service as unknown as VitrineClienteTreinamentoService,
    )
    return { service, controller }
  }

  const request = {
    authClaims: { sub: USUARIO_A },
    scope: { usuario: { email: EMAIL_A } },
  } as never

  it("encaminha (sub, email) — nunca pedidoId/query/params", async () => {
    const { service, controller } = harness()
    await controller.listar(request)
    await controller.sincronizar(request)
    await controller.criarTexto(request, { conteudo: "x", pedidoId: 999 })
    await controller.criarUpload(request, { originalname: "a.txt" })
    expect(service.listar).toHaveBeenCalledWith(USUARIO_A, EMAIL_A)
    expect(service.sincronizar).toHaveBeenCalledWith(USUARIO_A, EMAIL_A)
    // o corpo passa cru — a ignorância do pedidoId é garantida no service
    expect(service.criarTexto).toHaveBeenCalledWith(USUARIO_A, EMAIL_A, { conteudo: "x", pedidoId: 999 })
    expect(service.criarUpload).toHaveBeenCalledWith(USUARIO_A, EMAIL_A, { originalname: "a.txt" })
  })

  it("token sem sub → 400 em todas as rotas", () => {
    const { controller } = harness()
    const semSub = { scope: {} } as never
    expect(() => controller.listar(semSub)).toThrow(BadRequestException)
    expect(() => controller.criarTexto(semSub, { conteudo: "x" })).toThrow(BadRequestException)
    expect(() => controller.sincronizar(semSub)).toThrow(BadRequestException)
  })
})
