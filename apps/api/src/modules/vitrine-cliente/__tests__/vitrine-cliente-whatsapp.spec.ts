// @vitest-environment node
/**
 * Testes unitários do VitrineClienteWhatsappService + Controller
 * (tarefa "Associação ao WhatsApp" — subtarefa 4). Sem rede/MySQL — DB fake
 * com a mesma técnica de interpretação de WHERE dos specs da vitrine
 * (achatar chunks de Column/Param/SQL), cobrindo AS DUAS consultas reais:
 * o matching canônico de `listarMeusPedidos` (esquerda real do serviço, com
 * vínculo lazy) e a consulta de agentes (agentes ⋈ pedidos).
 *
 * Cobre os critérios da subtarefa:
 * - zero agente ativo → 404 com estado explícito ('Nenhum atendente ativo')
 *   em GET/POST/PUT, SEM tocar o VitrineWhatsappService (nenhum dado de
 *   terceiros é resolvido nem revelado);
 * - um agente → delegação ao núcleo por agente resolvido (id,
 *   openclawAgenteId, nome) e repasse exato da resposta;
 * - resolução por e-mail: pedido sem vínculo casado pelo e-mail do core
 *   resolve o agente e persiste o vínculo lazy (mesmo matching do `me`);
 *   vínculo persistido vence e-mail alterado;
 * - mais de um agente (anomalia) → mais recente determinístico (maior id)
 *   + log;
 * - exceções do núcleo (409 pareado / 400 validação / 502) propagam sem
 *   catch;
 * - controller: guards JwtAuthGuard+ProjectScopeGuard por construção,
 *   rota/verbos, identidade só do token (sub + e-mail do scope), body/query
 *   forjados jamais viram identidade, sem sub → 400 antes do serviço.
 */
import { describe, expect, it, vi } from "vitest"
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import type {
  VitrineWhatsappAlcanceResposta,
  VitrineWhatsappPollResposta,
  VitrineWhatsappQrResposta,
} from "@biblioteca-global/shared"
import {
  agentesProvisionados,
  pedidos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { ProjetoDb } from "../../crud/project-db.factory"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import type { ApiRequest } from "../../../common/types"
import { VitrineClienteService } from "../vitrine-cliente.service"
import { VitrineWhatsappService, type AgenteContexto } from "../../vitrine-whatsapp/vitrine-whatsapp.service"
import { VitrineClienteWhatsappService } from "../vitrine-cliente-whatsapp.service"
import { VitrineClienteWhatsappController } from "../vitrine-cliente-whatsapp.controller"

type Registro = Record<string, unknown>

const TABELA_PEDIDOS = getTableName(pedidos)
const TABELA_AGENTES = getTableName(agentesProvisionados)

// ============================================================================
// Interpretação de predicados (eq / is null / IN) — técnica dos specs da vitrine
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
// DB fake (pedidos ⋈ agentes_provisionados) com log de operações
// ============================================================================

interface Op {
  tipo: "select" | "update"
  join: "left" | "inner" | null
  preds: string[]
  params: unknown[]
}

function chaveDe(tabela: string, linha: Registro): Registro {
  const saida: Registro = {}
  for (const [coluna, valor] of Object.entries(linha)) saida[`${tabela}.${coluna}`] = valor
  return saida
}

function criarDbFake(seed: { pedidos: Registro[]; agentes: Registro[] }) {
  const linhas: Record<string, Registro[]> = {
    [TABELA_PEDIDOS]: seed.pedidos.map((l) => ({ ...l })),
    [TABELA_AGENTES]: seed.agentes.map((l) => ({ ...l })),
  }
  const ops: Op[] = []
  const registrar = (tipo: Op["tipo"], join: Op["join"], preds: Predicado[]): void => {
    const params: unknown[] = []
    for (const p of preds) {
      if (p.tipo === "eq" && "valor" in p.direita) params.push(p.direita.valor)
      if (p.tipo === "in") params.push(...p.valores)
    }
    ops.push({
      tipo,
      join,
      preds: preds.map((p) =>
        p.tipo === "eq"
          ? `eq ${p.esquerda.tabela}.${p.esquerda.coluna}`
          : p.tipo === "isNull"
            ? `isNull ${p.esquerda.tabela}.${p.esquerda.coluna}`
            : `${p.esquerda.tabela}.${p.esquerda.coluna} in`,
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
    registrar("select", joinSpec?.modo ?? null, [...wherePreds, ...(joinSpec?.preds ?? [])])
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
    Object.assign(promise, { orderBy: () => promise })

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
    update: (tabela: unknown) => {
      const alvo = getTableName(tabela as never)
      const colunaPorCampo = new Map<string, string>()
      for (const [campo, coluna] of Object.entries(
        (tabela as unknown as Record<string, { name?: unknown }>),
      )) {
        if (typeof coluna?.name === "string") colunaPorCampo.set(campo, coluna.name)
      }
      return {
        set: (valores: Registro) => ({
          where: (cond: unknown) => {
            const preds = extrairPredicados(cond)
            registrar("update", null, preds)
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

function pedidoRow(over: Registro): Registro {
  return {
    id: 1,
    nome_negocio: "Negocio",
    email: "maria@exemplo.com",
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
    link_acesso: null,
    ...over,
  }
}

// ============================================================================
// Harness: serviço real de `me` (matching canônico) + núcleo whatsapp stub
// ============================================================================

const POLL: VitrineWhatsappPollResposta = {
  statusPareamento: "qr_gerado",
  qr: "data:image/png;base6,QUJDRA==",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  alcance: "todos",
  numerosPermitidos: null,
  numerosBloqueados: null,
}
const QR: VitrineWhatsappQrResposta = {
  qr: "data:image/png;base64,QUJDRA==",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
}
const ALCANCE: VitrineWhatsappAlcanceResposta = {
  alcance: "lista_negra",
  numerosPermitidos: null,
  numerosBloqueados: ["+5511980000001"],
}

interface WhatsappStub {
  consultarPorAgente: ReturnType<typeof vi.fn>
  gerarQrPorAgente: ReturnType<typeof vi.fn>
  definirAlcancePorAgente: ReturnType<typeof vi.fn>
}

function whatsappStub(): WhatsappStub {
  return {
    consultarPorAgente: vi.fn(async () => POLL),
    gerarQrPorAgente: vi.fn(async () => QR),
    definirAlcancePorAgente: vi.fn(async () => ALCANCE),
  }
}

interface Harness {
  service: VitrineClienteWhatsappService
  whatsapp: WhatsappStub
  ops: Op[]
  linhas: Record<string, Registro[]>
  spyWarn: ReturnType<typeof vi.spyOn>
}

function montar(seed: { pedidos: Registro[]; agentes: Registro[] }): Harness {
  const fake = criarDbFake(seed)
  const vitrine = { obterDbProjeto: async () => fake.db }
  const clienteService = new VitrineClienteService(vitrine as never)
  const whatsapp = whatsappStub()
  const service = new VitrineClienteWhatsappService(
    vitrine as never,
    clienteService,
    whatsapp as unknown as VitrineWhatsappService,
  )
  const spyWarn = vi.spyOn(
    (service as unknown as { logger: { warn: (msg: string) => void } }).logger,
    "warn",
  )
  return { service, whatsapp, ops: fake.ops, linhas: fake.linhas, spyWarn }
}

// ============================================================================
// Zero agente ativo → 404 explícito, sem tocar o núcleo
// ============================================================================

describe("vitrine-cliente whatsapp — zero agente ativo: 404 explícito (GET/POST/PUT)", () => {
  it("usuário sem pedido nenhum (nem vínculo, nem e-mail): 404 e núcleo intocado", async () => {
    const h = montar({
      // pedido de OUTRO usuário: nem por vínculo nem por e-mail casa
      pedidos: [pedidoRow({ id: 900, email: "outra@exemplo.com", usuario_id: 555 })],
      agentes: [agenteRow({ id: 901, pedido_id: 900 })],
    })
    for (const chamada of [
      () => h.service.consultar(7, "maria@exemplo.com"),
      () => h.service.gerarQr(7, "maria@exemplo.com"),
      () => h.service.definirAlcance(7, "maria@exemplo.com", { alcance: "todos" }),
    ]) {
      await expect(chamada()).rejects.toBeInstanceOf(NotFoundException)
      await expect(chamada()).rejects.toThrow(/Nenhum atendente ativo/)
    }
    expect(h.whatsapp.consultarPorAgente).not.toHaveBeenCalled()
    expect(h.whatsapp.gerarQrPorAgente).not.toHaveBeenCalled()
    expect(h.whatsapp.definirAlcancePorAgente).not.toHaveBeenCalled()
    // nenhum dado de terceiros consultado/adquirido além do matching do próprio usuário
    expect(h.ops.every((op) => op.params.includes(7) || op.params.includes("maria@exemplo.com"))).toBe(true)
  })

  it("pedido entregue mas agente com status ≠ ativo → 404", async () => {
    const h = montar({
      pedidos: [pedidoRow({ id: 20, usuario_id: 7 })],
      agentes: [agenteRow({ id: 30, pedido_id: 20, status: "falha" })],
    })
    await expect(h.service.consultar(7, "maria@exemplo.com")).rejects.toThrow(/Nenhum atendente ativo/)
    expect(h.whatsapp.consultarPorAgente).not.toHaveBeenCalled()
  })

  it("agente ativo em pedido ainda não entregue (provisionando) → 404", async () => {
    const h = montar({
      pedidos: [pedidoRow({ id: 21, usuario_id: 7, status: "provisionando" })],
      agentes: [agenteRow({ id: 31, pedido_id: 21 })],
    })
    await expect(h.service.gerarQr(7, "maria@exemplo.com")).rejects.toThrow(/Nenhum atendente ativo/)
    expect(h.whatsapp.gerarQrPorAgente).not.toHaveBeenCalled()
  })

  it("sem e-mail (null) e sem vínculo → 404 (matching não inventa pedido alheio)", async () => {
    const h = montar({
      pedidos: [pedidoRow({ id: 22, usuario_id: null })],
      agentes: [agenteRow({ id: 32, pedido_id: 22 })],
    })
    await expect(h.service.definirAlcance(7, null, { alcance: "todos" })).rejects.toBeInstanceOf(
      NotFoundException,
    )
    expect(h.whatsapp.definirAlcancePorAgente).not.toHaveBeenCalled()
  })
})

// ============================================================================
// Um agente → delegação ao núcleo por agente resolvido; repasse da resposta
// ============================================================================

describe("vitrine-cliente whatsapp — um agente: resolve e delega sem token", () => {
  it("e-mail casa pedido entregue com agente ativo → delega {id, openclawAgenteId, nome} e vira vínculo lazy", async () => {
    const h = montar({
      pedidos: [pedidoRow({ id: 20, email: "maria@exemplo.com", usuario_id: null })],
      agentes: [
        agenteRow({ id: 50, pedido_id: 20, openclaw_agente_id: " oc-loja-50 ", nome: "Isa da Loja" }),
      ],
    })

    const resposta = await h.service.consultar(7, "maria@exemplo.com")
    expect(resposta).toBe(POLL)
    expect(h.whatsapp.consultarPorAgente).toHaveBeenCalledTimes(1)
    expect(h.whatsapp.consultarPorAgente).toHaveBeenCalledWith({
      id: 50,
      openclawAgenteId: "oc-loja-50",
      nome: "Isa da Loja",
    } satisfies AgenteContexto)

    // mesmo matching do `me`: vínculo lazy persistido (UPDATE pedidos SET
    // usuario_id WHERE id IN (...)) sobre o pedido casaado pelo e-mail
    const update = h.ops.find((op) => op.tipo === "update")
    expect(update?.preds).toContain(`${TABELA_PEDIDOS}.id in`)
    expect(update?.params).toContain(20)
    expect(h.linhas[TABELA_PEDIDOS]?.[0]?.usuario_id).toBe(7)
  })

  it("vínculo persistido vence e-mail alterado: resolve com e-mail diverso no core", async () => {
    const h = montar({
      pedidos: [pedidoRow({ id: 23, email: "antigo@exemplo.com", usuario_id: 7 })],
      agentes: [agenteRow({ id: 53, pedido_id: 23 })],
    })
    const resposta = await h.service.gerarQr(7, "novo@exemplo.com")
    expect(resposta).toBe(QR)
    expect(h.whatsapp.gerarQrPorAgente).toHaveBeenCalledWith({
      id: 53,
      openclawAgenteId: "oc-1",
      nome: "Atendente 1",
    })
  })

  it("POST e PUT delegam com o MESMO agente resolvido; corpo do alcance passa íntegro ao núcleo", async () => {
    const h = montar({
      pedidos: [pedidoRow({ id: 20, usuario_id: 7 })],
      agentes: [agenteRow({ id: 50, pedido_id: 20 })],
    })
    const corpo = { alcance: "lista_negra", numerosBloqueados: ["+5511980000001"] }
    const resposta = await h.service.definirAlcance(7, "maria@exemplo.com", corpo)
    expect(resposta).toBe(ALCANCE)
    expect(h.whatsapp.definirAlcancePorAgente).toHaveBeenCalledWith(
      { id: 50, openclawAgenteId: "oc-1", nome: "Atendente 1" },
      corpo,
    )
  })

  it("agente sem openclaw_agente_id vira null no contexto (o núcleo decide o 409 próprio)", async () => {
    const h = montar({
      pedidos: [pedidoRow({ id: 24, usuario_id: 7 })],
      agentes: [agenteRow({ id: 54, pedido_id: 24, openclaw_agente_id: "  " })],
    })
    await h.service.consultar(7, "maria@exemplo.com")
    expect(h.whatsapp.consultarPorAgente).toHaveBeenCalledWith({
      id: 54,
      openclawAgenteId: null,
      nome: "Atendente 1",
    })
  })
})

// ============================================================================
// Exceções do núcleo propagam (estados preservados na superfície do cliente)
// ============================================================================

describe("vitrine-cliente whatsapp — exceções do núcleo propagam sem catch", () => {
  const comAgente = () =>
    montar({
      pedidos: [pedidoRow({ id: 20, usuario_id: 7 })],
      agentes: [agenteRow({ id: 50, pedido_id: 20 })],
    })

  it("409 'pareado' do gerarQrPorAgente chega ao chamador", async () => {
    const h = comAgente()
    h.whatsapp.gerarQrPorAgente.mockRejectedValueOnce(
      new ConflictException("já está pareado"),
    )
    await expect(h.service.gerarQr(7, "maria@exemplo.com")).rejects.toBeInstanceOf(ConflictException)
  })

  it("400 de validação shared do alcance propaga", async () => {
    const h = comAgente()
    h.whatsapp.definirAlcancePorAgente.mockRejectedValueOnce(new BadRequestException("inválido"))
    await expect(
      h.service.definirAlcance(7, "maria@exemplo.com", { alcance: "lista_negra" }),
    ).rejects.toBeInstanceOf(BadRequestException)
  })
})

// ============================================================================
// Anomalia multi-agente: mais recente determinístico + log
// ============================================================================

describe("vitrine-cliente whatsapp — anomalia com mais de um agente ativo", () => {
  it("escolhe o de maior id (mais recente) de forma determinística e loga", async () => {
    const h = montar({
      pedidos: [
        pedidoRow({ id: 11, usuario_id: 7 }),
        pedidoRow({ id: 12, usuario_id: 7 }),
        pedidoRow({ id: 13, usuario_id: 7 }),
      ],
      agentes: [
        agenteRow({ id: 31, pedido_id: 11 }),
        agenteRow({ id: 45, pedido_id: 12 }),
        agenteRow({ id: 38, pedido_id: 13 }),
      ],
    })
    await h.service.consultar(7, "maria@exemplo.com")
    expect(h.whatsapp.consultarPorAgente).toHaveBeenCalledWith({
      id: 45,
      openclawAgenteId: "oc-1",
      nome: "Atendente 1",
    })
    expect(h.spyWarn).toHaveBeenCalledTimes(1)
    expect(String(h.spyWarn.mock.calls[0]?.[0])).toContain("45")

    // determinístico: outra ordem de seed não muda a escolha
    const h2 = montar({
      pedidos: [
        pedidoRow({ id: 13, usuario_id: 7 }),
        pedidoRow({ id: 12, usuario_id: 7 }),
        pedidoRow({ id: 11, usuario_id: 7 }),
      ],
      agentes: [
        agenteRow({ id: 38, pedido_id: 13 }),
        agenteRow({ id: 45, pedido_id: 12 }),
        agenteRow({ id: 31, pedido_id: 11 }),
      ],
    })
    await h2.service.consultar(7, "maria@exemplo.com")
    expect(h2.whatsapp.consultarPorAgente).toHaveBeenCalledWith(
      expect.objectContaining({ id: 45 }),
    )
  })
})

// ============================================================================
// Controller: guards, rota, identidade só do token
// ============================================================================

function requestCom(over: Partial<ApiRequest> = {}): ApiRequest {
  return {
    headers: {},
    authClaims: { sub: 7, projetoId: 3, perfil: "cliente" },
    scope: {
      usuario: { id: 7, email: "maria@exemplo.com", nome: "Maria", perfil: "cliente" },
      projeto: { id: 3, slug: "vitrine-ia", nome: "Vitrine IA", modelo: "m", campos: [] },
    },
    ...over,
  } as unknown as ApiRequest
}

function montarController(): {
  controller: VitrineClienteWhatsappController
  chamadas: unknown[][]
} {
  const service = {
    consultar: vi.fn(async (...args: unknown[]) => {
      chamadas.push(["consultar", ...args])
      return POLL
    }),
    gerarQr: vi.fn(async (...args: unknown[]) => {
      chamadas.push(["gerarQr", ...args])
      return QR
    }),
    definirAlcance: vi.fn(async (...args: unknown[]) => {
      chamadas.push(["definirAlcance", ...args])
      return ALCANCE
    }),
  }
  const chamadas: unknown[][] = []
  return { controller: new VitrineClienteWhatsappController(service as never), chamadas }
}

describe("vitrine-cliente whatsapp controller — guards e superfície", () => {
  const md = (chave: string, alvo: object | undefined) =>
    alvo ? (Reflect.getMetadata(chave, alvo) as unknown) : undefined

  it("rotas: GET '' (poll), POST 'qr', PUT 'alcance' sob vitrine/cliente/whatsapp", () => {
    expect(md("path", VitrineClienteWhatsappController)).toBe("vitrine/cliente/whatsapp")
    const proto = VitrineClienteWhatsappController.prototype as unknown as Record<string, object>
    expect(md("path", proto.consultar)).toBe("/")
    expect(md("method", proto.consultar)).toBe(0) // GET
    expect(md("path", proto.gerarQr)).toBe("qr")
    expect(md("method", proto.gerarQr)).toBe(1) // POST
    expect(md("path", proto.definirAlcance)).toBe("alcance")
    expect(md("method", proto.definirAlcance)).toBe(2) // PUT
  })

  it("classe mantém JwtAuthGuard + ProjectScopeGuard (e NÃO RolesGuard) — rotas exigem login por construção", () => {
    const guards = (Reflect.getMetadata("__guards__", VitrineClienteWhatsappController) ??
      []) as unknown[]
    expect(guards).toContain(JwtAuthGuard)
    expect(guards).toContain(ProjectScopeGuard)
    expect(guards).toHaveLength(2)
  })

  it("sem sub: os 3 handlers respondem 400 antes do serviço", () => {
    const { controller, chamadas } = montarController()
    const semSub = {} as never
    expect(() => controller.consultar(semSub)).toThrow(BadRequestException)
    expect(() => controller.gerarQr(semSub)).toThrow(BadRequestException)
    expect(() => controller.definirAlcance(semSub, { alcance: "todos" })).toThrow(BadRequestException)
    expect(chamadas).toHaveLength(0)
  })

  it("identidade sempre do token/scope: service recebe (sub, e-mail) — body/query forjados jamais viram identidade", async () => {
    const { controller, chamadas } = montarController()
    const request = requestCom({
      query: { usuarioId: "999", email: "vilao@exemplo.com", token: "b".repeat(64) },
      params: { agenteId: "42" },
    } as never)
    await controller.consultar(request)
    await controller.gerarQr(request)
    // corpo forjado chega AO serviço (validação strict é do contrato shared),
    // mas NUNCA como identidade: posição 0/1 são sempre sub + e-mail do token
    const corpoForjado = { alcance: "todos", email: "vilao@exemplo.com", agenteId: 42 }
    await controller.definirAlcance(request, corpoForjado)

    expect(chamadas).toEqual([
      ["consultar", 7, "maria@exemplo.com"],
      ["gerarQr", 7, "maria@exemplo.com"],
      ["definirAlcance", 7, "maria@exemplo.com", corpoForjado],
    ])
  })

  it("scope sem e-mail → null (sem fallback de payload)", async () => {
    const { controller, chamadas } = montarController()
    const request = requestCom({ scope: undefined } as never)
    await controller.consultar(request)
    expect(chamadas[0]).toEqual(["consultar", 7, null])
  })
})
