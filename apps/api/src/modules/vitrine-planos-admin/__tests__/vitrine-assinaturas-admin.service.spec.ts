// @vitest-environment node
/**
 * VitrineAssinaturasAdminService — spec da tela admin de assinaturas
 * (tarefa 1268/S8 — R7). Harness fake-db scriptado (mesma família do spec de
 * cancelamento S7): a cadeia drizzle é resolvida por TABELA
 * (`getTableName`), com captura de `values`/`set` para provar exatamente o
 * que atravessa o banco — sem drizzle runtime, sem MySQL, sem rede.
 *
 * Critérios de aceite provados aqui:
 * - mesma competência lançada 2× → 409 ANTES de escrever (mensagem cita a
 *   origem do lançamento que ocupa o mês) e corrida na UNIQUE
 *   `payment_id_mp` → 409 idempotente (ER_DUP_ENTRY); linha única sempre
 *   (nenhum UPDATE em lançamento existente — o INSERT é a única escrita no
 *   razão, capturada e conferida);
 * - mês já pago por webhook → rejeição clara (origem "webhook do provedor");
 * - lançamento em inadimplente → status_assinatura 'ativa',
 *   `inadimplente_desde` limpo, reativacaoAcionada + S6 ACIONADO uma vez, e
 *   nenhuma chamada a gateway/PSP (o service não recebe gateway — prova
 *   estrutural) — `proxima_cobranca` sai da regra determinística `somarMeses`;
 * - auditoria: `lancado_por` = identidade resolvida no core (nome→username→
 *   e-mail→id), `motivo` obrigatório, chave sintética `manual:<pedido>:<ciclo>`;
 * - lista: só pedidos com assinatura (varredura `assinatura_id IS NOT NULL` —
 *   o fake recebe a projeção já filtrada como o SQL real), atrasada =
 *   'inadimplente' OU vencida, preço EXIBIDO do core (anual ×12), atrasadas
 *   primeiro, paginação em memória, `token_acompanhamento` fora da projeção;
 * - comprovante: MIME/tamanho validados antes de gravar, linha `assets` com
 *   hash SHA-256 e url preenchida só após o storage, e na falha do storage a
 *   linha órfã é removida (400 claro).
 */
import { describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import { Readable } from "node:stream"
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common"
import { getTableName } from "drizzle-orm"
import {
  assets,
  pagamentosPedido,
  pedidos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { usuarios } from "../../../../../../database/schema"
import { limiteUploadVitrineBytes } from "../../vitrine-publica/vitrine-pedidos.constantes"
import type { VitrinePublicaService } from "../../vitrine-publica/vitrine-publica.service"
import type { VitrineAssinaturasInadimplenciaService } from "../../vitrine-publica/vitrine-assinaturas-inadimplencia.service"
import type { CoreDb } from "../../../database/database.module"
import type { StorageService } from "../../storage/storage.service"
import { VitrineAssinaturasAdminService } from "../vitrine-assinaturas-admin.service"

type Registro = Record<string, unknown>

interface Chamada {
  op: "select" | "insert" | "update" | "delete"
  tabela: string
  valores?: Registro
  patch?: Registro
}

interface Cenario {
  /** Linhas da varredura da lista (join pedidos⨝planos já resolvido). */
  pedidosLista?: Registro[]
  /** Linha do pedido no lançamento (select por id). */
  pedido?: Registro | null
  pagamentos?: Registro[]
  asset?: Registro | null
  usuario?: Registro | null
  /** insert pagamentos: simula ER_DUP_ENTRY (corrida na UNIQUE). */
  duplicado?: boolean
  insertPagamentoId?: number | null
  updatePedidoAffected?: number
  insertAssetId?: number
  gravarAssetFalha?: boolean
  baixarConteudo?: Buffer
}

/** Cadeia fluente: resolve por (op, tabela) no await — `then` genérico. */
class Cadeia {
  private tabela = ""
  private joined = false
  private valores?: Registro
  private patch?: Registro

  constructor(
    private readonly db: DbFake,
    private readonly op: Chamada["op"],
  ) {}

  from(tabela: object): this {
    this.tabela = getTableName(tabela as never)
    return this
  }
  innerJoin(): this {
    this.joined = true
    return this
  }
  where(): this {
    return this
  }
  orderBy(): this {
    return this
  }
  limit(): this {
    return this
  }
  values(v: Registro): this {
    this.valores = v
    return this
  }
  set(p: Registro): this {
    this.patch = p
    return this
  }

  then<R>(onfulfilled?: ((value: Registro[]) => R | PromiseLike<R>) | null): PromiseLike<R> {
    const linhas = this.resolver()
    return Promise.resolve(onfulfilled ? onfulfilled(linhas) : (linhas as unknown as R))
  }

  private resolver(): Registro[] {
    const c = this.db.cenario
    this.db.chamadas.push({
      op: this.op,
      tabela: this.tabela,
      valores: this.valores,
      patch: this.patch,
    })
    if (this.op === "select") {
      if (this.tabela === getTableName(pedidos)) {
        if (this.joined) return c.pedidosLista ?? []
        return c.pedido ? [c.pedido] : []
      }
      if (this.tabela === getTableName(pagamentosPedido)) return c.pagamentos ?? []
      if (this.tabela === getTableName(assets)) return c.asset ? [c.asset] : []
      if (this.tabela === getTableName(usuarios)) return c.usuario ? [c.usuario] : []
      return []
    }
    if (this.op === "insert") {
      if (this.tabela === getTableName(assets)) {
        return [{ insertId: c.insertAssetId ?? 90 }]
      }
      if (c.duplicado) {
        throw Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY" })
      }
      const id = c.insertPagamentoId === undefined ? 555 : c.insertPagamentoId
      return id === null ? [{}] : [{ insertId: id }]
    }
    if (this.op === "update") {
      if (this.tabela === getTableName(pedidos)) {
        return [{ affectedRows: c.updatePedidoAffected ?? 1 }]
      }
      return [{ affectedRows: 1 }]
    }
    return []
  }
}

class DbFake {
  chamadas: Chamada[] = []
  constructor(public readonly cenario: Cenario) {}
  select(): Cadeia {
    return new Cadeia(this, "select")
  }
  insert(tabela: object): Cadeia {
    return new Cadeia(this, "insert").from(tabela)
  }
  update(tabela: object): Cadeia {
    return new Cadeia(this, "update").from(tabela)
  }
  delete(tabela: object): Cadeia {
    return new Cadeia(this, "delete").from(tabela)
  }
}

interface Sens {
  service: VitrineAssinaturasAdminService
  db: DbFake
  reativar: ReturnType<typeof vi.fn>
  gravarAsset: ReturnType<typeof vi.fn>
  baixar: ReturnType<typeof vi.fn>
}

function montar(cenario: Cenario, precos?: Map<string, unknown>): Sens {
  const db = new DbFake(cenario)
  const vitrine = {
    obterDbProjeto: async () => db,
    obterPrecosPlanosProduto: async () => precos ?? new Map(),
  } as unknown as VitrinePublicaService
  const coreDb = db as unknown as CoreDb
  const reativar = vi.fn(async () => {})
  const inadimplencia = {
    reativarAposRegularizacao: reativar,
  } as unknown as VitrineAssinaturasInadimplenciaService
  const gravarAsset = vi.fn(async (assetId: number) => {
    if (cenario.gravarAssetFalha) {
      throw new Error("bucket indisponível")
    }
    return {
      chave: `asset/${String(assetId)}/arquivo`,
      rev: null,
      byteSize: 3,
      etag: "x",
      contentType: "image/png",
    }
  })
  const baixar = vi.fn(async () => ({
    meta: {},
    stream: Readable.from([cenario.baixarConteudo ?? Buffer.from("png")]),
  }))
  const storage = {
    nomeSeguro: (s: string) => s.replace(/[^a-zA-Z0-9._-]/g, "_"),
    gravarAsset,
    baixar,
  } as unknown as StorageService
  const service = new VitrineAssinaturasAdminService(
    vitrine,
    coreDb,
    inadimplencia,
    storage,
  )
  return { service, db, reativar, gravarAsset, baixar }
}

/** Pedido recorrente padrão dos cenários de lançamento. */
function pedidoAtivo(sobrescrever: Registro = {}): Registro {
  return {
    id: 400,
    status: "entregue",
    ciclo: "mensal",
    assinaturaId: "as-400",
    statusAssinatura: "ativa",
    mesesPagos: 2,
    ...sobrescrever,
  }
}

const PRECOS = new Map<string, { precoCentavos: number }>([
  ["mensal-plus", { precoCentavos: 29700 }],
  ["anual-max", { precoCentavos: 99700 }],
])

describe("VitrineAssinaturasAdminService.listarAssinaturas — R7", () => {
  it("marca atrasadas, junta preço do core p/ exibição e ordena atrasadas primeiro", async () => {
    const { service } = montar(
      {
        pedidosLista: [
          {
            id: 12,
            nomeNegocio: "Bar do Ze",
            nomeContato: "Ze",
            email: "ze@x.com",
            ciclo: "mensal",
            status: "entregue",
            statusAssinatura: "ativa",
            proximaCobranca: new Date("2026-12-01T03:00:00.000Z"),
            mesesPagos: 5,
            planoNome: "Plus",
            planoProdutoSlug: "mensal-plus",
          },
          {
            id: 11,
            nomeNegocio: "Pizzaria Bem",
            nomeContato: "Kim",
            email: "kim@x.com",
            ciclo: "mensal",
            status: "entregue",
            statusAssinatura: "inadimplente",
            proximaCobranca: null,
            mesesPagos: 3,
            planoNome: "Plus",
            planoProdutoSlug: "mensal-plus",
          },
          {
            id: 10,
            nomeNegocio: "Pet Shop Aurora",
            nomeContato: "Lia",
            email: "lia@x.com",
            ciclo: "anual",
            status: "provisionando",
            statusAssinatura: "ativa",
            proximaCobranca: new Date("2027-01-10T03:00:00.000Z"),
            mesesPagos: 12,
            planoNome: "Anual",
            planoProdutoSlug: "anual-max",
          },
          {
            id: 9,
            nomeNegocio: "Clinica Vida",
            nomeContato: "Rui",
            email: "rui@x.com",
            ciclo: "mensal",
            status: "pago",
            statusAssinatura: "cancelada",
            proximaCobranca: new Date("2026-08-01T03:00:00.000Z"),
            mesesPagos: 4,
            planoNome: "Plus",
            planoProdutoSlug: "mensal-plus",
          },
        ],
      },
      PRECOS,
    )
    const lista = await service.listarAssinaturas({ pageSize: "3" })
    expect(lista.total).toBe(4)
    expect(lista.pageSize).toBe(3)
    // Atrasadas primeiro (12 vencida antes de 11 sem data); depois o resto em
    // ordem de vencimento — a cancelada (9) NÃO é atrasada e surge antes da
    // anual em dia porque a `proxima_cobranca` dela já passou.
    expect(lista.itens.map((i) => i.pedidoId)).toEqual([12, 11, 9])
    const atrasada = lista.itens[0]
    expect(atrasada?.atrasada).toBe(true)
    expect(atrasada?.valorDevidoCentavos).toBe(29700)
    expect(lista.itens[1]?.atrasada).toBe(true)
    expect(lista.itens[1]?.valorDevidoCentavos).toBe(29700)
    expect(lista.itens[2]?.statusAssinatura).toBe("cancelada")
    expect(lista.itens[2]?.atrasada).toBe(false)
    const pagina2 = await service.listarAssinaturas({ page: "2", pageSize: "3" })
    expect(pagina2.itens.map((i) => i.pedidoId)).toEqual([10])
    const anual = pagina2.itens[0]
    expect(anual?.atrasada).toBe(false)
    expect(anual?.valorCicloCentavos).toBe(99700 * 12)
    expect(anual?.valorDevidoCentavos).toBe(0)
    // A projeção NUNCA carrega o token de acompanhamento (não vem nem do fake).
    expect(Object.keys(atrasada ?? {}).sort()).toEqual(
      [
        "atrasada",
        "ciclo",
        "email",
        "mesesPagos",
        "nomeContato",
        "nomeNegocio",
        "planoNome",
        "planoProdutoSlug",
        "pedidoId",
        "proximaCobranca",
        "statusAssinatura",
        "statusPedido",
        "valorCicloCentavos",
        "valorDevidoCentavos",
      ].sort(),
    )
  })

  it("cancelada em dia não é atrasada; sem preço no core → valor ciclo null", async () => {
    const { service } = montar({
      pedidosLista: [
        {
          id: 9,
          nomeNegocio: "Clinica",
          nomeContato: "Rui",
          email: "rui@x.com",
          ciclo: "mensal",
          status: "pago",
          statusAssinatura: "cancelada",
          proximaCobranca: new Date("2099-01-01T00:00:00.000Z"),
          mesesPagos: 4,
          planoNome: "Plus",
          planoProdutoSlug: "sem-preco",
        },
      ],
    })
    const lista = await service.listarAssinaturas({})
    expect(lista.itens[0]).toMatchObject({
      atrasada: false,
      statusAssinatura: "cancelada",
      valorCicloCentavos: null,
    })
  })

  it("somenteAtrasadas filtra o total; paginação continua coerente", async () => {
    const { service } = montar(
      {
        pedidosLista: [
          {
            id: 2,
            nomeNegocio: "B",
            nomeContato: "b",
            email: "b@x",
            ciclo: "mensal",
            status: "entregue",
            statusAssinatura: "ativa",
            proximaCobranca: new Date("2026-11-30T00:00:00.000Z"),
            mesesPagos: 1,
            planoNome: "P",
            planoProdutoSlug: "mensal-plus",
          },
          {
            id: 1,
            nomeNegocio: "A",
            nomeContato: "a",
            email: "a@x",
            ciclo: "mensal",
            status: "entregue",
            statusAssinatura: "ativa",
            proximaCobranca: new Date("2099-01-01T00:00:00.000Z"),
            mesesPagos: 2,
            planoNome: "P",
            planoProdutoSlug: "mensal-plus",
          },
        ],
      },
      PRECOS,
    )
    const lista = await service.listarAssinaturas({ somenteAtrasadas: "true" })
    expect(lista.total).toBe(1)
    expect(lista.itens.map((i) => i.pedidoId)).toEqual([2])
  })

  it("page/pageSize inválidos → 400 explícito (admin não adivinha paginação)", async () => {
    const { service } = montar({})
    await expect(service.listarAssinaturas({ page: "zero" })).rejects.toThrow(BadRequestException)
    await expect(service.listarAssinaturas({ pageSize: "-2" })).rejects.toThrow(
      "`pageSize` deve ser um inteiro positivo",
    )
  })
})

describe("VitrineAssinaturasAdminService.lancarPagamentoManual — R7", () => {
  const corpoBase = {
    pedidoId: 400,
    valorCentavos: 29700,
    motivo: "PIX avulso recebido 10/12 — falha do provedor no dia",
    dataPagamento: "2026-12-10T15:00:00.000Z",
  }

  it("caminho feliz: INSERT razão manual + UPDATE assinatura determinístico, sem PSP", async () => {
    const { service, db, reativar } = montar({
      pedido: pedidoAtivo(),
      pagamentos: [
        { instalamento: 1, referenciaMes: "2026-10-01", status: "aprovado", origem: "webhook" },
        { instalamento: 2, referenciaMes: "2026-11-01", status: "aprovado", origem: "webhook" },
      ],
      asset: { id: 77 },
      usuario: { nome: "Ana Souza", username: "ana", email: "ana@x.com" },
    })
    const resposta = await service.lancarPagamentoManual(
      { ...corpoBase, assetComprovanteId: 77 },
      12,
    )
    expect(resposta).toMatchObject({
      pagamentoId: 555,
      pedidoId: 400,
      instalamento: 3,
      referenciaMes: "2026-12",
      statusAssinatura: "ativa",
      reativacaoAcionada: false,
      assetComprovanteId: 77,
    })
    const insert = db.chamadas.find(
      (c) => c.op === "insert" && c.tabela === getTableName(pagamentosPedido),
    )
    expect(insert?.valores).toMatchObject({
      pedidoId: 400,
      instalamento: 3,
      moeda: "BRL",
      paymentIdMp: "manual:400:3",
      origem: "manual",
      status: "aprovado",
      valorCentavos: 29700,
      motivo: corpoBase.motivo,
      assetComprovanteId: 77,
      // Auditoria R7: identidade resolvida no core (nome preferido).
      lancadoPor: "Ana Souza",
    })
    expect((insert?.valores as { dataPagamento: Date }).dataPagamento.toISOString()).toBe(
      "2026-12-10T15:00:00.000Z",
    )
    expect((insert?.valores as { referenciaMes: Date }).referenciaMes.toISOString()).toBe(
      "2026-12-01T00:00:00.000Z",
    )
    const update = db.chamadas.find(
      (c) => c.op === "update" && c.tabela === getTableName(pedidos),
    )
    const patch = update?.patch as Record<string, unknown>
    expect(patch.mesesPagos).toBe(3)
    // Regra determinística do ciclo (mensal): mesma hora/minuto, +1 mês —
    // NENHUMA chamada a gateway no caminho (o service nem recebe gateway).
    expect((patch.proximaCobranca as Date).toISOString()).toBe("2027-01-10T15:00:00.000Z")
    expect(patch.statusAssinatura).toBe("ativa")
    // Provisionamento jamais regredisso: a coluna `status` não é tocada.
    expect(Object.keys(patch).sort()).toEqual(
      ["inadimplenteDesde", "mesesPagos", "proximaCobranca", "statusAssinatura"].sort(),
    )
    expect(reativar).not.toHaveBeenCalled()
    // Nenhum UPDATE em pagamentos_pedido (linhas do razão são imutáveis).
    expect(
      db.chamadas.some((c) => c.op === "update" && c.tabela === getTableName(pagamentosPedido)),
    ).toBe(false)
  })

  it("inadimplente regularizado: ativa, limpa inadimplente_desde e ACIONA a S6 uma vez", async () => {
    const { service, reativar } = montar({
      pedido: pedidoAtivo({ statusAssinatura: "inadimplente", mesesPagos: 3 }),
      pagamentos: [{ instalamento: 3, referenciaMes: "2026-09-01", status: "aprovado", origem: "webhook" }],
      usuario: { nome: "Ana", username: "ana", email: "a@x" },
    })
    const resposta = await service.lancarPagamentoManual(corpoBase, 12)
    expect(resposta.statusAssinatura).toBe("ativa")
    expect(resposta.reativacaoAcionada).toBe(true)
    expect(reativar).toHaveBeenCalledTimes(1)
    expect(reativar).toHaveBeenCalledWith(400)
  })

  it("ciclo anual soma 12 meses (regra vigente preservada)", async () => {
    const { service, db } = montar({
      pedido: pedidoAtivo({ ciclo: "anual", mesesPagos: 12 }),
      pagamentos: [],
      usuario: { nome: "A", username: "a", email: "a" },
    })
    await service.lancarPagamentoManual(corpoBase, 12)
    const patch = db.chamadas.find((c) => c.op === "update")?.patch as Record<string, unknown>
    expect((patch.proximaCobranca as Date).toISOString()).toBe("2027-12-10T15:00:00.000Z")
  })

  it("mesma competência lançada 2× → 409 citando a origem, sem segundo INSERT", async () => {
    const { service, db } = montar({
      pedido: pedidoAtivo(),
      pagamentos: [
        { instalamento: 3, referenciaMes: new Date("2026-12-01T00:00:00.000Z"), status: "aprovado", origem: "webhook" },
      ],
      usuario: { nome: "A", username: "a", email: "a" },
    })
    await expect(service.lancarPagamentoManual(corpoBase, 12)).rejects.toThrow(
      "O mês 2026-12 já tem cobrança aprovada (webhook do provedor, ciclo 3) — lançamento duplicado recusado.",
    )
    expect(
      db.chamadas.some((c) => c.op === "insert" && c.tabela === getTableName(pagamentosPedido)),
    ).toBe(false)
  })

  it("corrida na UNIQUE payment_id_mp → 409 idempotente (ER_DUP_ENTRY)", async () => {
    const { service } = montar({
      pedido: pedidoAtivo(),
      pagamentos: [],
      duplicado: true,
      usuario: { nome: "A", username: "a", email: "a" },
    })
    await expect(service.lancarPagamentoManual(corpoBase, 12)).rejects.toThrow(
      ConflictException,
    )
  })

  it("insert sem id (driver anômalo) também cai no 409 idempotente", async () => {
    const { service } = montar({
      pedido: pedidoAtivo(),
      pagamentos: [],
      insertPagamentoId: null,
      usuario: { nome: "A", username: "a", email: "a" },
    })
    await expect(service.lancarPagamentoManual(corpoBase, 12)).rejects.toThrow(
      "já está lançado (chave manual:400:1)",
    )
  })

  it("instalamento explícito diferente do ciclo em aberto → 400 e nada é escrito", async () => {
    const { service, db } = montar({
      pedido: pedidoAtivo(),
      pagamentos: [{ instalamento: 2, referenciaMes: "2026-11-01", status: "aprovado", origem: "webhook" }],
      usuario: { nome: "A", username: "a", email: "a" },
    })
    await expect(
      service.lancarPagamentoManual({ ...corpoBase, instalamento: 9 }, 12),
    ).rejects.toThrow("O ciclo em aberto deste pedido é o 3")
    expect(db.chamadas.filter((c) => c.op === "insert")).toHaveLength(0)
  })

  for (const [rotulo, pedido, mensagem] of [
    [
      "cancelada",
      pedidoAtivo({ statusAssinatura: "cancelada" }),
      "assinatura deste pedido foi cancelada",
    ],
    [
      "expirada",
      pedidoAtivo({ statusAssinatura: "expirada" }),
      "expirou (ciclo encerrado pelo reconciliador)",
    ],
    [
      "sem assinatura",
      pedidoAtivo({ assinaturaId: null }),
      "não possui assinatura de pagamento recorrente",
    ],
    [
      "pedido pendente",
      pedidoAtivo({ status: "pendente" }),
      'O pedido está com status "pendente"',
    ],
  ] as const) {
    it(`${rotulo} → 409 com razão clara`, async () => {
      const { service } = montar({ pedido, pagamentos: [], usuario: { nome: "A", username: "a", email: "a" } })
      await expect(service.lancarPagamentoManual(corpoBase, 12)).rejects.toThrow(mensagem)
    })
  }

  it("pedido inexistente → 404; motivo curto → 400 com issues", async () => {
    const { service } = montar({ pedido: null })
    await expect(service.lancarPagamentoManual(corpoBase, 12)).rejects.toThrow(NotFoundException)
    const outro = montar({ pedido: pedidoAtivo() })
    await expect(
      outro.service.lancarPagamentoManual({ ...corpoBase, motivo: "ok" }, 12),
    ).rejects.toThrow(BadRequestException)
  })

  it("comprovante inexistente no acervo → 400 ANTES de escrever no razão", async () => {
    const { service, db } = montar({
      pedido: pedidoAtivo(),
      pagamentos: [],
      asset: null,
      usuario: { nome: "A", username: "a", email: "a" },
    })
    await expect(
      service.lancarPagamentoManual({ ...corpoBase, assetComprovanteId: 999 }, 12),
    ).rejects.toThrow("Comprovante inexistente (asset 999)")
    expect(db.chamadas.filter((c) => c.op === "insert")).toHaveLength(0)
  })

  it("dataPagamento inválida → 400 (contrato Zod recusa antes do service)", async () => {
    const { service } = montar({
      pedido: pedidoAtivo(),
      pagamentos: [],
      usuario: { nome: "A", username: "a", email: "a" },
    })
    await expect(
      service.lancarPagamentoManual({ ...corpoBase, dataPagamento: "ontem" }, 12),
    ).rejects.toThrow("Lançamento manual inválido")
  })

  it("sem claims de usuário: auditoria degrada para `usuario:desconhecido`", async () => {
    const { service, db } = montar({ pedido: pedidoAtivo(), pagamentos: [] })
    await service.lancarPagamentoManual(corpoBase, null)
    const insert = db.chamadas.find((c) => c.op === "insert")
    expect(insert?.valores?.lancadoPor).toBe("usuario:desconhecido")
    // Inadimplência ausente no cenário: reativação não é acionada, mas a
    // resposta declara o estado efetivo ('ativa' — UPDATE aplicado).
  })

  it("UPDATE condicional não pegou (cancelamento concorrente) → mensagem honesta, razão preserva o lançamento", async () => {
    const { service } = montar({
      pedido: pedidoAtivo({ statusAssinatura: "inadimplente" }),
      pagamentos: [],
      updatePedidoAffected: 0,
      usuario: { nome: "A", username: "a", email: "a" },
    })
    const resposta = await service.lancarPagamentoManual(corpoBase, 12)
    expect(resposta.statusAssinatura).toBe("inadimplente")
    expect(resposta.reativacaoAcionada).toBe(false)
    expect(resposta.mensagem).toContain("saiu da família de cobrança")
  })
})

describe("VitrineAssinaturasAdminService — comprovantes via módulo de assets (R7)", () => {
  const png = Buffer.from("png")

  it("upload feliz: linha assets nasce sem url, storage devolve a chave e o registro fecha", async () => {
    const { service, db, gravarAsset } = montar({ insertAssetId: 90 })
    const asset = await service.criarComprovante(
      { buffer: png, originalname: "pix 10-12.png", mimetype: "image/png", size: png.length },
      "usuario:12",
    )
    expect(asset).toEqual({
      assetId: 90,
      tipo: "imagem",
      mime: "image/png",
      nomeOriginal: "pix 10-12.png",
      byteSize: png.length,
      chave: "asset/90/arquivo",
    })
    const insert = db.chamadas.find((c) => c.op === "insert" && c.tabela === getTableName(assets))
    expect(insert?.valores).toMatchObject({
      tipo: "imagem",
      url: "",
      origem: "upload",
      mimeType: "image/png",
      byteSize: png.length,
      hash: createHash("sha256").update(png).digest("hex"),
    })
    const update = db.chamadas.find((c) => c.op === "update" && c.tabela === getTableName(assets))
    expect(update?.patch).toEqual({ url: "asset/90/arquivo" })
    expect(gravarAsset).toHaveBeenCalledWith(90, "pix_10-12.png", expect.anything(), "image/png")
  })

  it("MIME fora da allowlist → 400; vazio → 400", async () => {
    const { service } = montar({})
    await expect(
      service.criarComprovante(
        { buffer: png, originalname: "x.exe", mimetype: "application/x-msdownload", size: 3 },
        "usuario:1",
      ),
    ).rejects.toThrow("Tipo de comprovante não suportado")
    await expect(service.criarComprovante(undefined, "usuario:1")).rejects.toThrow(
      "Envie o arquivo do comprovante",
    )
  })

  it("acima do limite (VITRINE_UPLOAD_MAX_BYTES) → 400 antes de gravar", async () => {
    const { service, db } = montar({})
    await expect(
      service.criarComprovante(
        {
          buffer: Buffer.alloc(10),
          originalname: "grande.png",
          mimetype: "image/png",
          size: limiteUploadVitrineBytes() + 1,
        },
        "usuario:1",
      ),
    ).rejects.toThrow("excede o limite de upload")
    expect(db.chamadas.filter((c) => c.op === "insert")).toHaveLength(0)
  })

  it("falha do storage: linha órfã é REMOVIDA e a resposta é 400 claro", async () => {
    const { service, db } = montar({ insertAssetId: 91, gravarAssetFalha: true })
    await expect(
      service.criarComprovante(
        { buffer: png, originalname: "pix.png", mimetype: "image/png", size: png.length },
        "usuario:1",
      ),
    ).rejects.toThrow("Falha ao armazenar o comprovante")
    expect(db.chamadas.some((c) => c.op === "delete" && c.tabela === getTableName(assets))).toBe(
      true,
    )
  })

  it("preview: metadados + base64 do conteúdo lido do storage; sem chave → 404", async () => {
    const { service, baixar } = montar({
      asset: {
        id: 90,
        tipo: "imagem",
        url: "asset/90/arquivo",
        mimeType: "image/png",
        nomeOriginal: "pix.png",
        byteSize: 3,
      },
    })
    const conteudo = await service.obterComprovante("90")
    expect(conteudo.asset.chave).toBe("asset/90/arquivo")
    expect(conteudo.conteudoBase64).toBe(Buffer.from("png").toString("base64"))
    expect(baixar).toHaveBeenCalledWith("asset/90/arquivo")

    const opt = montar({ asset: { id: 91, tipo: "imagem", url: "", mimeType: "image/png", nomeOriginal: "", byteSize: 0 } })
    await expect(opt.service.obterComprovante("91")).rejects.toThrow(NotFoundException)
    await expect(service.obterComprovante("abc")).rejects.toThrow("id de asset inválido")
  })
})
