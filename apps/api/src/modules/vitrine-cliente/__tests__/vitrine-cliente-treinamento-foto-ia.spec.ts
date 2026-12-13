// @vitest-environment node
// ============================================================================
// Tarefa "Melhorias no chat do atendente virtual" — subtarefa 2
// Área de treinamento: GET ia / POST foto / DELETE foto
//
// Cobre: happy path (upload PNG/JPEG/WEBP ≤ 2 MB persiste data URL válido em
// pedidos.foto_ia e o GET ia reflete o estado), MIME inválido, extensão
// inválida, bytes forjados (assinatura real manda), tamanho excedido (com a
// mensagem citando 2 MB), DELETE zerando a coluna, pareamento sub→pedido
// (destinatário nunca vem do payload), 404 sem pedido e `sem auth` (token sem
// sub → 400 no controller; guards da classe obrigam JWT + escopo).
// ============================================================================

import { describe, expect, it, vi } from "vitest"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import {
  VITRINE_FOTO_IA_DATA_URL_REGEX,
  VITRINE_FOTO_IA_MAX_BYTES,
  vitrineClienteIaSchema,
} from "@biblioteca-global/shared"
import { pedidos } from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { BadRequestException, NotFoundException } from "@nestjs/common"
import type { EnvService } from "../../../config/env.service"
import type { VitrinePublicaService } from "../../vitrine-publica/vitrine-publica.service"
import type { VitrineProvisionamentoService } from "../../vitrine-provisionamento/provisionamento.service"
import {
  VitrineClienteService,
  type VitrineClienteMePedido,
  type VitrineClienteMeResposta,
} from "../vitrine-cliente.service"
import { VitrineClienteTreinamentoService } from "../vitrine-cliente-treinamento.service"
import { VitrineClienteTreinamentoController } from "../vitrine-cliente-treinamento.controller"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"

const TABELA_PEDIDOS = getTableName(pedidos)

type Registro = Record<string, unknown>

// ============================================================================
// Assinaturas de bytes reais (o fake não conhece arquivos — só o service)
// ============================================================================

function pngValido(extraBytes = 8): Buffer {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(extraBytes, 0x42)])
}
function jpegValido(): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 0x01), Buffer.from([0xff, 0xd9])])
}
function webpValido(): Buffer {
  return Buffer.concat([
    Buffer.from("RIFF", "ascii"),
    Buffer.from([0x10, 0x00, 0x00, 0x00]),
    Buffer.from("WEBP", "ascii"),
    Buffer.alloc(12, 0x02),
  ])
}

// ============================================================================
// Interpretação de predicados (eq / IN) — técnica dos specs vitrine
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
  | { tipo: "in"; esquerda: ColRef; valores: unknown[] }

function extrairPredicados(cond: unknown): Predicado[] {
  const chunks = achatar(cond)
  const preds: Predicado[] = []
  for (let i = 0; i < chunks.length; i++) {
    const a = chunks[i]!
    if (a.tipo !== "coluna") continue
    const b = chunks[i + 1]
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
  if (pred.tipo === "in") return pred.valores.some((v) => igual(linha[chave(pred.esquerda)], v))
  const esq = linha[chave(pred.esquerda)]
  const dir = "valor" in pred.direita ? pred.direita.valor : linha[chave(pred.direita as ColRef)]
  return igual(esq, dir)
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

interface Op {
  tipo: "select" | "update"
  preds: string[]
  params: unknown[]
  set?: Registro
}

// ============================================================================
// Harness
// ============================================================================

const PEDIDO_MEU = 101
const PEDIDO_MEU_2 = 103
const PEDIDO_OUTRO_CLIENTE = 202
const FOTO_OUTRO = "data:image/png;base64/T1VUUk8="

interface SeedOptions {
  meus?: VitrineClienteMePedido[]
  nomeAgente?: string | null
  fotoIa?: string | null
}

function montarHarness(opts: SeedOptions = {}) {
  const linhas: Record<string, Registro[]> = {
    [TABELA_PEDIDOS]: [
      {
        id: PEDIDO_MEU,
        nome_negocio: "Barbearia A",
        nome_agente: opts.nomeAgente === undefined ? "ISA" : opts.nomeAgente,
        foto_ia: opts.fotoIa === undefined ? null : opts.fotoIa,
      },
      {
        id: PEDIDO_MEU_2,
        nome_negocio: "Barbearia A (2ª loja)",
        nome_agente: "ISA 2",
        foto_ia: null,
      },
      {
        id: PEDIDO_OUTRO_CLIENTE,
        nome_negocio: "Pizzaria B",
        nome_agente: "OUTRO",
        foto_ia: FOTO_OUTRO,
      },
    ],
  }
  const ops: Op[] = []

  const db = {
    select: (proj: Record<string, unknown>) => ({
      from: (tabela: unknown) => {
        const nome = getTableName(tabela as never)
        const encadeavel = (rows: Registro[]) =>
          Object.assign(Promise.resolve(rows), {
            limit: (n: number) => Promise.resolve(rows.slice(0, n)),
          })
        return {
          where: (cond: unknown) => {
            const preds = extrairPredicados(cond)
            ops.push({ tipo: "select", preds: preds.map(p => p.tipo), params: preds.flatMap(p => (p.tipo === "in" ? p.valores : [])) })
            const filtradas = (linhas[nome] ?? [])
              .map((l) => chaveDe(nome, l))
              .filter((l) => preds.every((pred) => avaliar(pred, l)))
            const projetadas = filtradas.map((l) => {
              const saida: Registro = {}
              for (const [alias, coluna] of Object.entries(proj)) {
                const col = coluna as Column
                saida[alias] = l[`${getTableName(col.table as never)}.${col.name}`] ?? null
              }
              return saida
            })
            return encadeavel(projetadas)
          },
        }
      },
    }),
    update: (tabela: unknown) => {
      const nome = getTableName(tabela as never)
      const colunaPorCampo = mapaColunas(tabela)
      return {
        set: (valores: Registro) => ({
          where: (cond: unknown) => {
            const preds = extrairPredicados(cond)
            const aplicados: Registro = {}
            for (const [campo, valor] of Object.entries(valores)) {
              aplicados[colunaPorCampo.get(campo) ?? campo] = valor
            }
            ops.push({
              tipo: "update",
              preds: preds.map((p) => p.tipo),
              params: preds.flatMap((p) => (p.tipo === "in" ? p.valores : [])),
              set: aplicados,
            })
            let affectedRows = 0
            for (const linha of linhas[nome] ?? []) {
              if (!preds.every((pred) => avaliar(pred, chaveDe(nome, linha)))) continue
              Object.assign(linha, aplicados)
              affectedRows += 1
            }
            return Promise.resolve([{ affectedRows }])
          },
        }),
      }
    },
  }

  const meus: VitrineClienteMePedido[] =
    opts.meus ??
    [
      {
        pedidoId: PEDIDO_MEU,
        nomeNegocio: "Barbearia A",
        agente: { openclawAgenteId: "oc-isa", nome: "Atendente", linkAgente: null },
      },
    ]
  const listarMeusPedidos = vi.fn(
    async (): Promise<VitrineClienteMeResposta> => ({ pedidos: meus }),
  )
  const vitrinePublica = { obterDbProjeto: async () => db } as unknown as VitrinePublicaService
  const clienteService = { listarMeusPedidos } as unknown as VitrineClienteService
  const provisionamento = {
    escreverArquivosContexto: vi.fn(async () => ({ gravos: 0, falhas: [] })),
  } as unknown as VitrineProvisionamentoService
  const env = {
    vitrineUploadMaxBytes: () => 10 * 1024 * 1024,
  } as unknown as EnvService
  const service = new VitrineClienteTreinamentoService(
    vitrinePublica,
    clienteService,
    provisionamento,
    env,
  )
  const row = (id: number) => (linhas[TABELA_PEDIDOS] ?? []).find((l) => Number(l.id) === id)!
  return { service, ops, row, listarMeusPedidos }
}

// ============================================================================
// GET ia
// ============================================================================

describe("VitrineClienteTreinamentoService.obterIa", () => {
  it("projeta nome_agente e foto_ia do pedido pareado com o token", async () => {
    const { service, ops } = montarHarness({ fotoIa: FOTO_OUTRO })
    const resposta = await service.obterIa(7, "maria@exemplo.com")
    expect(resposta).toEqual({ nomeAgente: "ISA", fotoDataUrl: FOTO_OUTRO })
    expect(() => vitrineClienteIaSchema.parse(resposta)).not.toThrow()
    // pareamento servido pelo mesmo listarMeusPedidos dos treinamentos
    expect(ops.at(-1)?.params).toEqual([PEDIDO_MEU])
  })

  it("nada configurado → null/null (UI mantém padrão), sem erro", async () => {
    const { service } = montarHarness({ nomeAgente: null, fotoIa: null })
    expect(await service.obterIa(7, null)).toEqual({ nomeAgente: null, fotoDataUrl: null })
  })

  it("cliente sem pedido entregue → 404 (mesma regra dos treinamentos)", async () => {
    const { service } = montarHarness({ meus: [] })
    await expect(service.obterIa(7, "x@y.com")).rejects.toBeInstanceOf(NotFoundException)
  })

  it("múltiplos pedidos: projeta o pareado mais antigo (menor id)", async () => {
    const { service } = montarHarness({
      meus: [
        { pedidoId: PEDIDO_MEU_2, nomeNegocio: "2ª loja", agente: null },
        { pedidoId: PEDIDO_MEU, nomeNegocio: "Loja 1", agente: null },
      ],
      fotoIa: "data:image/jpeg;base64,QUJDRA==",
    })
    const resposta = await service.obterIa(7, null)
    expect(resposta).toEqual({ nomeAgente: "ISA", fotoDataUrl: "data:image/jpeg;base64,QUJDRA==" })
  })
})

// ============================================================================
// POST foto
// ============================================================================

describe("VitrineClienteTreinamentoService.criarFoto", () => {
  it("happy path PNG: persiste data URL válido em foto_ia e o GET ia reflete", async () => {
    const { service, row } = montarHarness()
    const resposta = await service.criarFoto(7, "maria@exemplo.com", {
      originalname: "minha-ia.png",
      mimetype: "image/png",
      size: pngValido().length,
      buffer: pngValido(),
    })
    expect(resposta.nomeAgente).toBe("ISA")
    expect(resposta.fotoDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(VITRINE_FOTO_IA_DATA_URL_REGEX.test(resposta.fotoDataUrl ?? "")).toBe(true)
    expect(row(PEDIDO_MEU).foto_ia).toBe(resposta.fotoDataUrl)
    // round-trip: bytes sobreviveram idênticos ao data URL
    const base64 = (resposta.fotoDataUrl ?? "").split(";base64,")[1]!
    expect(Buffer.from(base64, "base64").equals(pngValido())).toBe(true)
    // GET ia depois do POST reflete estado atual
    expect(await service.obterIa(7, "maria@exemplo.com")).toEqual(resposta)
  })

  it("JPEG e WEBP válidos: prefixo do data URL vem da assinatura real dos bytes", async () => {
    const jpeg = montarHarness()
    const r1 = await jpeg.service.criarFoto(7, null, {
      originalname: "foto.jpg",
      mimetype: "image/jpeg",
      size: jpegValido().length,
      buffer: jpegValido(),
    })
    expect(r1.fotoDataUrl).toMatch(/^data:image\/jpeg;base64,/)

    const webp = montarHarness()
    const r2 = await webp.service.criarFoto(7, null, {
      originalname: "robo.webp",
      // MIME declarado "errado" (png) — os bytes mandam: webp real
      mimetype: "image/png",
      size: webpValido().length,
      buffer: webpValido(),
    })
    expect(r2.fotoDataUrl).toMatch(/^data:image\/webp;base64,/)
  })

  it("tamanho excedido (> 2 MB): 400 citando o teto, nada persistido", async () => {
    const { service, ops, row } = montarHarness()
    const gigante = Buffer.concat([pngValido(0), Buffer.alloc(VITRINE_FOTO_IA_MAX_BYTES, 0x42)])
    expect(gigante.length).toBeGreaterThan(VITRINE_FOTO_IA_MAX_BYTES)
    await expect(
      service.criarFoto(7, null, {
        originalname: "pesada.png",
        mimetype: "image/png",
        size: gigante.length,
        buffer: gigante,
      }),
    ).rejects.toBeInstanceOf(BadRequestException)
    await expect(
      service.criarFoto(7, null, {
        originalname: "pesada.png",
        mimetype: "image/png",
        size: VITRINE_FOTO_IA_MAX_BYTES + 1, // header mente tamanho pequeno
        buffer: gigante,
      }),
    ).rejects.toThrow(/2097152/)
    expect(ops.filter((o) => o.tipo === "update")).toHaveLength(0)
    expect(row(PEDIDO_MEU).foto_ia).toBeNull()
  })

  it("exatamente 2 MB é aceito (limite inclusivo por baixo)", async () => {
    const { service } = montarHarness()
    const noLimite = Buffer.concat([
      pngValido(0),
      Buffer.alloc(VITRINE_FOTO_IA_MAX_BYTES - 8, 0x42),
    ])
    expect(noLimite.length).toBe(VITRINE_FOTO_IA_MAX_BYTES)
    const resposta = await service.criarFoto(7, null, {
      originalname: "limite.png",
      mimetype: "image/png",
      size: noLimite.length,
      buffer: noLimite,
    })
    expect(resposta.fotoDataUrl).toMatch(/^data:image\/png;base64,/)
  })

  it("MIME inválido: não-imagem declarada ou extensão fora da whitelist → 400", async () => {
    const { service, ops } = montarHarness()
    // PDF forjado com extensão .png
    await expect(
      service.criarFoto(7, null, {
        originalname: "contrato.png",
        mimetype: "application/pdf",
        size: 10,
        buffer: Buffer.from("%PDF-1.4 ..."),
      }),
    ).rejects.toBeInstanceOf(BadRequestException)
    // GIF: MIME válido? não — imagem.gif fora da whitelist
    await expect(
      service.criarFoto(7, null, {
        originalname: "animacao.gif",
        mimetype: "image/gif",
        size: 10,
        buffer: Buffer.from("GIF89a...."),
      }),
    ).rejects.toThrow(/PNG, JPEG ou WEBP/)
    // .txt com MIME text/plain
    await expect(
      service.criarFoto(7, null, {
        originalname: "notas.txt",
        mimetype: "text/plain",
        size: 5,
        buffer: Buffer.from("olá"),
      }),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(ops.filter((o) => o.tipo === "update")).toHaveLength(0)
  })

  it("bytes forjados (assinatura real manda): .png válido mas conteúdo texto → 400", async () => {
    const { service, ops } = montarHarness()
    await expect(
      service.criarFoto(7, null, {
        originalname: "nao-e-imagem.png",
        mimetype: "image/png",
        size: 12,
        buffer: Buffer.from("isto não é um PNG"),
      }),
    ).rejects.toBeInstanceOf(BadRequestException)
    await expect(
      service.criarFoto(7, null, {
        originalname: "vazio.png",
        mimetype: "image/png",
        size: 0,
        buffer: Buffer.alloc(0),
      }),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(ops.filter((o) => o.tipo === "update")).toHaveLength(0)
  })

  it("sem arquivo no multipart → 400 claro", async () => {
    const { service } = montarHarness()
    await expect(service.criarFoto(7, null, undefined)).rejects.toThrow(/arquivo/)
    await expect(service.criarFoto(7, null, { originalname: "x.png" })).rejects.toThrow(/arquivo/)
  })

  it("escopo: update atinge TODOS os pedidos do token e nenhum do outro cliente", async () => {
    const { service, ops, row } = montarHarness({
      meus: [
        { pedidoId: PEDIDO_MEU, nomeNegocio: "Loja 1", agente: null },
        { pedidoId: PEDIDO_MEU_2, nomeNegocio: "Loja 2", agente: null },
      ],
    })
    await service.criarFoto(7, null, {
      originalname: "ia.png",
      mimetype: "image/png",
      size: pngValido().length,
      buffer: pngValido(),
    })
    const updates = ops.filter((o) => o.tipo === "update")
    expect(updates).toHaveLength(1)
    expect(updates[0]!.params).toEqual([PEDIDO_MEU, PEDIDO_MEU_2])
    expect(row(PEDIDO_MEU).foto_ia).toBe(row(PEDIDO_MEU_2).foto_ia)
    expect(row(PEDIDO_OUTRO_CLIENTE).foto_ia).toBe(FOTO_OUTRO) // intocada
  })

  it("cliente sem pedido → 404 antes de qualquer escrita", async () => {
    const { service, ops } = montarHarness({ meus: [] })
    await expect(
      service.criarFoto(7, null, {
        originalname: "ia.png",
        mimetype: "image/png",
        buffer: pngValido(),
      }),
    ).rejects.toBeInstanceOf(NotFoundException)
    expect(ops.filter((o) => o.tipo === "update")).toHaveLength(0)
  })
})

// ============================================================================
// DELETE foto
// ============================================================================

describe("VitrineClienteTreinamentoService.excluirFoto", () => {
  it("zera foto_ia de todos os pedidos do token e devolve estado limpo", async () => {
    const { service, row } = montarHarness({ fotoIa: FOTO_OUTRO })
    const resposta = await service.excluirFoto(7, null)
    expect(resposta).toEqual({ nomeAgente: "ISA", fotoDataUrl: null })
    expect(row(PEDIDO_MEU).foto_ia).toBeNull()
    expect(row(PEDIDO_OUTRO_CLIENTE).foto_ia).toBe(FOTO_OUTRO) // escopo do token
    // GET ia reflete o estado após o DELETE
    expect(await service.obterIa(7, null)).toEqual(resposta)
  })

  it("sem pedido entregue → 404", async () => {
    const { service } = montarHarness({ meus: [] })
    await expect(service.excluirFoto(7, null)).rejects.toBeInstanceOf(NotFoundException)
  })
})

// ============================================================================
// Controller — rotas, guards e ausência de auth
// ============================================================================

describe("VitrineClienteTreinamentoController — rotas de identidade/foto", () => {
  const requestCom = { authClaims: { sub: 7 }, scope: { usuario: { email: "maria@exemplo.com" } } }

  function montarControllerFake() {
    const chamadas: unknown[][] = []
    const service = {
      obterIa: vi.fn((...a: unknown[]) => {
        chamadas.push(a)
        return Promise.resolve({ nomeAgente: null, fotoDataUrl: null })
      }),
      criarFoto: vi.fn((...a: unknown[]) => {
        chamadas.push(a)
        return Promise.resolve({ nomeAgente: null, fotoDataUrl: null })
      }),
      excluirFoto: vi.fn((...a: unknown[]) => {
        chamadas.push(a)
        return Promise.resolve({ nomeAgente: null, fotoDataUrl: null })
      }),
    } as unknown as VitrineClienteTreinamentoService
    const controller = new VitrineClienteTreinamentoController(service)
    return { controller, service }
  }

  it("rotas registradas: GET ia, POST foto, DELETE foto (sem pedidoId no caminho)", () => {
    expect(Reflect.getMetadata("path", VitrineClienteTreinamentoController)).toBe(
      "vitrine/cliente/treinamentos",
    )
    const proto = VitrineClienteTreinamentoController.prototype as unknown as Record<string, unknown>
    const md = (chave: string, alvo: unknown) => Reflect.getMetadata(chave, alvo as object)
    expect(md("path", proto.obterIa)).toBe("ia")
    expect(md("method", proto.obterIa)).toBe(0) // GET
    expect(md("path", proto.criarFoto)).toBe("foto")
    expect(md("method", proto.criarFoto)).toBe(1) // POST
    expect(md("path", proto.excluirFoto)).toBe("foto")
    expect(md("method", proto.excluirFoto)).toBe(3) // DELETE
    // multipart: interceptor de arquivo e filter de limite instalados na rota de foto
    expect((md("__interceptors__", proto.criarFoto) ?? []).length).toBeGreaterThan(0)
    expect((md("__exceptionFilters__", proto.criarFoto) ?? []).length).toBeGreaterThan(0)
  })

  it("classe mantém JwtAuthGuard + ProjectScopeGuard (rotas novas exigem login por construção)", () => {
    const guards = (Reflect.getMetadata("__guards__", VitrineClienteTreinamentoController) ??
      []) as unknown[]
    expect(guards).toContain(JwtAuthGuard)
    expect(guards).toContain(ProjectScopeGuard)
  })

  it("sem auth (token sem sub): os 3 handlers respondem 400 antes do serviço", async () => {
    const { controller, service } = montarControllerFake()
    const semSub = {} as never
    expect(() => controller.obterIa(semSub)).toThrow(BadRequestException)
    expect(() => controller.criarFoto(semSub, undefined)).toThrow(BadRequestException)
    expect(() => controller.excluirFoto(semSub)).toThrow(BadRequestException)
    expect(service.obterIa).not.toHaveBeenCalled()
    expect(service.criarFoto).not.toHaveBeenCalled()
    expect(service.excluirFoto).not.toHaveBeenCalled()
  })

  it("identidade sempre do token: service recebe (sub, email) — nada do payload", async () => {
    const { controller, chamadas } = montarControllerFakeComChamadas()
    await controller.obterIa(requestCom as never)
    await controller.excluirFoto(requestCom as never)
    await controller.criarFoto(requestCom as never, { originalname: "a.png" })
    expect(chamadas[0]).toEqual([7, "maria@exemplo.com"])
    expect(chamadas[1]).toEqual([7, "maria@exemplo.com"])
    expect(chamadas[2]!.slice(0, 2)).toEqual([7, "maria@exemplo.com"])
  })

  function montarControllerFakeComChamadas() {
    const chamadas: unknown[][] = []
    const ok = (...a: unknown[]) => {
      chamadas.push(a)
      return Promise.resolve({ nomeAgente: null, fotoDataUrl: null })
    }
    const service = { obterIa: ok, criarFoto: ok, excluirFoto: ok } as unknown as VitrineClienteTreinamentoService
    return { controller: new VitrineClienteTreinamentoController(service), chamadas }
  }
})
