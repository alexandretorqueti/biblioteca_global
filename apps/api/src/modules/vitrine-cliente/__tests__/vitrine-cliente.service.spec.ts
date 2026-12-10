// @vitest-environment node
/**
 * Testes unitários do VitrineClienteService + VitrineClienteController
 * (tarefa "Ambiente Administrativo do Cliente" — subtarefa 1). Sem rede/
 * MySQL — DB fake com a mesma técnica de interpretação de WHERE dos specs
 * da vitrine (achatar chunks de Column/Param/SQL).
 *
 * Cobre os critérios da subtarefa:
 * - matching por e-mail: pedido `entregue` com agente `ativo` cujo e-mail
 *   casa é retornado e `usuario_id` é persistido LAZY (um único UPDATE
 *   com WHERE id IN(...));
 * - vínculo persistido vence o matching: com o e-mail do usuário alterado,
 *   a mesma lista resolve o MESMO pedido (via `usuario_id = sub`), sem
 *   UPDATE novo;
 * - nenhum valor de payload influencia a resolução: as consultas só usam
 *   o sub (do token) e o e-mail vindo do core — nenhum e-mail "enviado na
 *   requisição" aparece como parâmetro de query;
 * - pedido de OUTRO usuário (usuario_id distinto) nunca é devolvido;
 * - shape exata {pedidoId, nomeNegocio, agente{openclawAgenteId,nome,
 *   linkAgente}} com fallback link_agente→link_acesso;
 * - controller: só lê authClaims.sub + scope.usuario.email; body/query/
 *   params são ignorados (serviço recebe apenas (sub, email)); sem sub → 400.
 */
import { describe, expect, it, vi } from "vitest"
import { BadRequestException } from "@nestjs/common"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import {
  agentesProvisionados,
  pedidos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { ProjetoDb } from "../../crud/project-db.factory"
import { VitrineClienteService } from "../vitrine-cliente.service"
import { VitrineClienteController } from "../vitrine-cliente.controller"

type Registro = Record<string, unknown>

const TABELA_PEDIDOS = getTableName(pedidos)
const TABELA_AGENTES = getTableName(agentesProvisionados)

// ============================================================================
// Interpretação de predicados (eq / is null / IN) — técnica dos specs ingest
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
  return (linha[chave(pred.esquerda)] ?? null) !== null
    ? pred.valores.some((v) => igual(linha[chave(pred.esquerda)], v))
    : pred.valores.some((v) => igual(linha[chave(pred.esquerda)], v))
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
    registrar("select", joinSpec?.modo ?? null, [
      ...wherePreds,
      ...(joinSpec?.preds ?? []),
    ])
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
    email: "cliente@exemplo.com",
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

function colunasDaResposta(node: unknown): string[] {
  const achados: string[] = []
  const caminhar = (valor: unknown, caminho: string) => {
    if (Array.isArray(valor)) {
      valor.forEach((item, i) => caminhar(item, `${caminho}[${i}]`))
    } else if (valor && typeof valor === "object") {
      for (const [chave, filho] of Object.entries(valor as Registro)) {
        caminhar(filho, caminho ? `${caminho}.${chave}` : chave)
      }
    } else {
      achados.push(caminho)
    }
  }
  caminhar(node, "")
  return achados
}

// ============================================================================
// Service
// ============================================================================

function criarServico(fake: ReturnType<typeof criarDbFake>) {
  const obterDbProjeto = vi.fn(async () => fake.db)
  const service = new VitrineClienteService({ obterDbProjeto } as unknown as never)
  return { service, obterDbProjeto }
}

describe("VitrineClienteService.listarMeusPedidos — matching + vínculo lazy", () => {
  it("casa e-mail do usuário com pedido entregue/ativo e persiste usuario_id (1 UPDATE)", async () => {
    const fake = criarDbFake({
      pedidos: [
        pedidoRow({ id: 101, email: "maria@exemplo.com" }),
        pedidoRow({ id: 102, email: "outra@exemplo.com" }), // e-mail diferente
        pedidoRow({ id: 103, email: "maria@exemplo.com", status: "pago" }), // não entregue
      ],
      agentes: [
        agenteRow({ id: 10, pedido_id: 101 }),
        agenteRow({ id: 11, pedido_id: 102 }),
        agenteRow({ id: 12, pedido_id: 103 }),
      ],
    })
    const { service, obterDbProjeto } = criarServico(fake)

    const resposta = await service.listarMeusPedidos(7, "maria@exemplo.com")

    expect(obterDbProjeto).toHaveBeenCalledTimes(1)
    expect(resposta).toEqual({
      pedidos: [
        {
          pedidoId: 101,
          nomeNegocio: "Negocio",
          agente: { openclawAgenteId: "oc-1", nome: "Atendente 1", linkAgente: "https://app/agente/1" },
        },
      ],
    })
    // persistência lazy: exatamente um UPDATE, WHERE só por id IN (...)
    const updates = fake.ops.filter((op) => op.tipo === "update")
    expect(updates).toHaveLength(1)
    expect(updates[0]!.preds).toEqual(["in pedidos.id"])
    expect(updates[0]!.params).toEqual([101])
    expect(fake.linhas[TABELA_PEDIDOS]?.[0]?.usuario_id).toBe(7)
    expect(fake.linhas[TABELA_PEDIDOS]?.[1]?.usuario_id).toBeNull()
  })

  it("agente inativo não entra no matching; link_agente null cai no link_acesso", async () => {
    const fake = criarDbFake({
      pedidos: [pedidoRow({ id: 201, email: "a@b.com", link_agente: null })],
      agentes: [agenteRow({ id: 21, pedido_id: 201, status: "falha" })],
    })
    const { service } = criarServico(fake)
    await expect(service.listarMeusPedidos(7, "a@b.com")).resolves.toEqual({ pedidos: [] })
    expect(fake.ops.some((op) => op.tipo === "update")).toBe(false)

    const fake2 = criarDbFake({
      pedidos: [pedidoRow({ id: 202, email: "a@b.com", link_agente: null })],
      agentes: [agenteRow({ id: 22, pedido_id: 202, link_acesso: "https://link/acesso" })],
    })
    const { service: service2 } = criarServico(fake2)
    const r2 = await service2.listarMeusPedidos(7, "a@b.com")
    expect(r2.pedidos[0]!.agente!.linkAgente).toBe("https://link/acesso")
  })

  it("vínculo persistido vence o matching: e-mail alterado resolve o MESMO pedido", async () => {
    const fake = criarDbFake({
      pedidos: [pedidoRow({ id: 301, email: "victima@exemplo.com", usuario_id: 7 })],
      agentes: [agenteRow({ id: 31, pedido_id: 301, openclaw_agente_id: "oc-301" })],
    })
    const { service } = criarServico(fake)

    // e-mail atual do usuário NÃO casa com pedido algum; o vínculo persistido resolve.
    const resposta = await service.listarMeusPedidos(7, "novoemail@exemplo.com")
    expect(resposta.pedidos.map((p) => p.pedidoId)).toEqual([301])
    expect(resposta.pedidos[0]!.agente?.openclawAgenteId).toBe("oc-301")

    // 2ª chamada (e-mail novamente alterado) — idem, sem novos UPDATEs.
    const segunda = await service.listarMeusPedidos(7, "outro@exemplo.com")
    expect(segunda.pedidos.map((p) => p.pedidoId)).toEqual([301])
    expect(fake.ops.filter((op) => op.tipo === "update")).toHaveLength(0)
  })

  it("pedido de OUTRO usuário nunca é devolvido; sem e-mail, só vínculo responde", async () => {
    const fake = criarDbFake({
      pedidos: [
        pedidoRow({ id: 401, email: "mim@exemplo.com" }),
        pedidoRow({ id: 402, email: "mim@exemplo.com", usuario_id: 8 }), // vinculado a outro
        pedidoRow({ id: 403, email: "mim@exemplo.com", usuario_id: 7 }), // vinculado a mim
      ],
      agentes: [
        agenteRow({ id: 41, pedido_id: 401 }),
        agenteRow({ id: 42, pedido_id: 402 }),
        agenteRow({ id: 43, pedido_id: 403 }),
      ],
    })
    const { service } = criarServico(fake)

    const semEmail = await service.listarMeusPedidos(7, null)
    expect(semEmail.pedidos.map((p) => p.pedidoId)).toEqual([403])

    // com e-mail: 401 casa e é vinculado; 402 (outro usuário) segue fora.
    const comEmail = await service.listarMeusPedidos(7, "mim@exemplo.com")
    expect(comEmail.pedidos.map((p) => p.pedidoId)).toEqual([401, 403])
    expect(fake.linhas[TABELA_PEDIDOS]?.[1]?.usuario_id).toBe(8)
  })

  it("múltiplos matches geram UM único UPDATE in(id,...); resposta ordenada sem duplicatas", async () => {
    const fake = criarDbFake({
      pedidos: [
        pedidoRow({ id: 502, email: "multi@exemplo.com" }),
        pedidoRow({ id: 501, email: "multi@exemplo.com" }),
      ],
      agentes: [
        agenteRow({ id: 51, pedido_id: 501 }),
        agenteRow({ id: 52, pedido_id: 502 }),
      ],
    })
    const { service } = criarServico(fake)
    const resposta = await service.listarMeusPedidos(9, "multi@exemplo.com")
    expect(resposta.pedidos.map((p) => p.pedidoId)).toEqual([501, 502])
    const updates = fake.ops.filter((op) => op.tipo === "update")
    expect(updates).toHaveLength(1)
    expect(new Set(updates[0]!.params)).toEqual(new Set([501, 502]))
  })

  it("nenhum parâmetro de query circula: preds só citam colunas fixas e params só vêm do core/token", async () => {
    const fake = criarDbFake({
      pedidos: [pedidoRow({ id: 601, email: "real@exemplo.com" })],
      agentes: [agenteRow({ id: 61, pedido_id: 601 })],
    })
    const { service } = criarServico(fake)
    await service.listarMeusPedidos(7, "real@exemplo.com")

    const todasPreds = fake.ops.flatMap((op) => op.preds)
    const colunasUsadas = new Set(todasPreds.map((p) => p.replace(/^(eq|isNull|in) /, "")))
    expect([...colunasUsadas].sort()).toEqual(
      ["agentes_provisionados.pedido_id", "agentes_provisionados.status", "pedidos.email", "pedidos.id", "pedidos.status", "pedidos.usuario_id"].sort(),
    )
    // nenhum param é e-mail "injetável": só o e-mail do core e o sub do token
    const params = fake.ops.flatMap((op) => op.params)
    expect(params.filter((p) => typeof p === "string" && p.includes("@"))).toEqual(["real@exemplo.com"])
    expect(params).toContain(7)
  })

  it("resposta expõe somente o contrato {pedidoId, nomeNegocio, agente{...}}", async () => {
    const fake = criarDbFake({
      pedidos: [pedidoRow({ id: 701, email: "shape@exemplo.com", usuario_id: 7 })],
      agentes: [agenteRow({ id: 71, pedido_id: 701 })],
    })
    const { service } = criarServico(fake)
    const resposta = await service.listarMeusPedidos(7, null)
    expect(colunasDaResposta(resposta).sort()).toEqual(
      [
        "pedidos[0].agente.nome",
        "pedidos[0].agente.openclawAgenteId",
        "pedidos[0].agente.linkAgente",
        "pedidos[0].nomeNegocio",
        "pedidos[0].pedidoId",
      ].sort(),
    )
  })
})

// ============================================================================
// Controller — fonte da identidade (token/guard), nunca do payload
// ============================================================================

function requestFake(over: Registro = {}) {
  return {
    headers: {},
    method: "GET",
    url: "/api/vitrine/cliente/me?usuarioId=999&email=injetada%40exemplo.com&projetoId=42",
    body: { usuarioId: 999, email: "injetada@exemplo.com", projetoId: 42 },
    params: { usuarioId: "999" },
    authClaims: { sub: 7, projetoId: 8509, perfil: "visualizador" },
    scope: {
      usuario: { id: 7, nome: "Maria", username: "maria", email: "real@exemplo.com", telefone: null, cpf: null },
      projeto: { id: 8509, nome: "Vitrine", slug: "vitrine-ia-loja-de-atendentes-virtuais", perfil: "visualizador" },
    },
    ...over,
  } as never
}

describe("VitrineClienteController.me — identidade só do token/guard", () => {
  it("usa sub + e-mail do escopo e ignora body/query/params", async () => {
    const service = { listarMeusPedidos: vi.fn(async () => ({ pedidos: [] })) }
    const controller = new VitrineClienteController(service as never)
    await controller.me(requestFake())
    expect(service.listarMeusPedidos).toHaveBeenCalledTimes(1)
    expect(service.listarMeusPedidos).toHaveBeenCalledWith(7, "real@exemplo.com")
  })

  it("e-mail null no escopo → service recebe null (sem matching por e-mail)", async () => {
    const service = { listarMeusPedidos: vi.fn(async () => ({ pedidos: [] })) }
    const controller = new VitrineClienteController(service as never)
    await controller.me(requestFake({ scope: undefined }))
    expect(service.listarMeusPedidos).toHaveBeenCalledWith(7, null)
  })

  it("token sem sub → 400 antes de qualquer consulta", async () => {
    const service = { listarMeusPedidos: vi.fn() }
    const controller = new VitrineClienteController(service as never)
    expect(() => controller.me(requestFake({ authClaims: undefined }))).toThrow(
      BadRequestException,
    )
    expect(service.listarMeusPedidos).not.toHaveBeenCalled()
  })
})
