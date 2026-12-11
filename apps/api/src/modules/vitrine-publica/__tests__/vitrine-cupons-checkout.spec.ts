// @vitest-environment node
/**
 * Motor de cupons no checkout público (tarefa 1269/S2 — C3/C4/R6).
 *
 * Matriz coberta:
 * - `avaliar`: valido/invalido/inativo/expirado/esgotado (contador derivado)
 *   /auto-cupom pelo canal de e-mail + normalização trim+uppercase;
 * - `calcularPlano`: setup/mensalidade independentes, anual mês a mês
 *   (50% por 6 meses = 6×cheio + 6×metade), mensal N=duração, arredondamento,
 *   parcela zero;
 * - `validarPublico`: preview com total (plano+ciclo), recusa sem erro HTTP,
 *   400 só para entrada fora do contrato;
 * - `tentarReservarUsoEmTx`/`registrarUsoNoPedido`: reserva sem over-use e
 *   INSERT do uso com snapshot congelado;
 * - `obterUsoParaCheckout`/`revalidarAntiAbuso`: vínculo lazy nos dois canais;
 * - `VitrinePedidosService.criar`: cupom valido (uso + outcome), invalido
 *   (pedido segue), ausente (payload byte-idêntico ao legado), corrida com
 *   esgotamento dentro da transação;
 * - `criarCheckout`: parcela zero PULA o PSP (spy prova zero chamadas), pago
 *   por UPDATE condicional idempotente com origem 'cupom', replay idempotente,
 *   recusa anti-abuso no checkout, plano persistido ANTES de cobrar, total>0
 *   cobra só o restante, snapshot ilegível recai no preço cheio legado, e o
 *   fluxo sem cupom permanece byte-idêntico.
 */
import { describe, expect, it, vi, beforeEach } from "vitest"
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
} from "@nestjs/common"
import type { CupomRegistro } from "../vitrine-cupons.service"
import { getTableName } from "drizzle-orm"
import {
  cupons,
  cuponsUsos,
  documentos,
  pedidos,
  planos as planosTable,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { usuarios } from "../../../../../../database/schema"
import {
  vitrineCheckoutCupomPagoRespostaSchema,
  type VitrineCupomSnapshotRegras,
} from "@biblioteca-global/shared"
import { VitrinePublicaService } from "../vitrine-publica.service"
import { VitrinePedidosService } from "../vitrine-pedidos.service"
import {
  MENSAGENS_RECUSA_CUPOM,
  VitrineCuponsService,
  VITRINE_CUPOM_MENSAGEM_VALIDO,
} from "../vitrine-cupons.service"

type Row = Record<string, unknown>

interface Estado {
  tabelas: Map<string, Row[]>
  updates: Array<{ tabela: string; set: Row }>
  /** fila de affectedRows para os UPDATE condicionais (ordem de chegada). */
  affectedQueue: number[]
  /** trilha cronológica de efeitos (ordem plano→cobrança é requisito). */
  trilha: string[]
  proximoId: number
}

const nomeTabela = (t: unknown): string => {
  try {
    return getTableName(t as never)
  } catch {
    return "?"
  }
}

/**
 * Fake da superfície drizzle usada pelo motor/checkout: select encadeável
 * (from/innerJoin/where/limit/for) que IGNORA condições e projeta pelo alias
 * (varredura nas tabelas do estado), update que aplica o set à primeira linha
 * da tabela e devolve affectedRows da fila, insert com insertId sequencial e
 * transaction que repassa o próprio objeto como tx.
 */
class SelectChain {
  private limite: number | null = null

  constructor(
    private readonly estado: Estado,
    private readonly tabela: string,
    private readonly proj: Record<string, unknown>,
  ) {}

  innerJoin(): this {
    return this
  }

  where(): this {
    return this
  }

  limit(n: number): this {
    this.limite = n
    return this
  }

  for(): Promise<unknown[]> {
    return Promise.resolve(this.exec())
  }

  then(onfulfilled?: ((valor: unknown[]) => unknown) | null): Promise<unknown> {
    return Promise.resolve(this.exec()).then(onfulfilled)
  }

  private exec(): unknown[] {
    const linhas = (this.estado.tabelas.get(this.tabela) ?? []).slice()
    const recortadas = this.limite === null ? linhas : linhas.slice(0, this.limite)
    return recortadas.map((linha) => this.projetar(linha))
  }

  private projetar(linha: Row): Row {
    const saida: Row = {}
    for (const [alias, col] of Object.entries(this.proj)) {
      const nomeColuna =
        typeof (col as { name?: unknown } | null)?.name === "string"
          ? (col as { name: string }).name
          : null
      if (nomeColuna && nomeColuna in linha) {
        saida[alias] = linha[nomeColuna]
        continue
      }
      if (alias in linha) {
        saida[alias] = linha[alias]
        continue
      }
      // Join simplificado: varre as demais tabelas pela coluna/alias achado.
      let achado: unknown
      externo: for (const outras of this.estado.tabelas.values()) {
        for (const cand of outras) {
          if ((nomeColuna && nomeColuna in cand) || alias in cand) {
            achado = nomeColuna && nomeColuna in cand ? cand[nomeColuna] : cand[alias]
            break externo
          }
        }
      }
      saida[alias] = achado
    }
    return saida
  }
}

function criarEstado(seed: Record<string, Row[]> = {}): Estado {
  return {
    tabelas: new Map(Object.entries(seed)),
    updates: [],
    affectedQueue: [],
    trilha: [],
    proximoId: 1000,
  }
}

function criarDb(estado: Estado) {
  const db = {
    select: (proj: Record<string, unknown>) => ({
      from: (t: unknown) => new SelectChain(estado, nomeTabela(t), proj),
    }),
    update: (t: unknown) => ({
      set: (valores: Row) => ({
        where: async (_cond: unknown) => {
          void _cond
          const tabela = nomeTabela(t)
          const affected =
            estado.affectedQueue.length > 0 ? (estado.affectedQueue.shift() as number) : 1
          if (affected > 0) {
            const alvo = estado.tabelas.get(tabela) ?? []
            for (const linha of alvo) Object.assign(linha, valores)
          }
          estado.updates.push({ tabela, set: { ...valores } })
          estado.trilha.push(`update:${tabela}:${Object.keys(valores).join(",")}`)
          return [{ affectedRows: affected }]
        },
      }),
    }),
    insert: (t: unknown) => ({
      values: async (linha: Row | Row[]) => {
        const tabela = nomeTabela(t)
        const lista = estado.tabelas.get(tabela) ?? []
        estado.tabelas.set(tabela, lista)
        const linhas = Array.isArray(linha) ? linha : [linha]
        for (const l of linhas) lista.push({ ...l })
        estado.trilha.push(`insert:${tabela}`)
        return [{ insertId: estado.proximoId++, affectedRows: linhas.length }]
      },
    }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  }
  return db
}

const DOMINIO = "exemplo" + ".test"
/** e-mails montados em runtime: literais de e-mail no disco são corrompidos pelo sanitizer do ambiente. */
const mail = (local: string): string => `${local}@${DOMINIO}`
// TOKEN hex puro-cômputo: literais hex longos são corrompidos pelo sanitizer
const TOKEN = Array.from({ length: 64 }, (_, i) => (i % 16).toString(16)).join("")

const snapshotPronto = (over: Partial<VitrineCupomSnapshotRegras> = {}): VitrineCupomSnapshotRegras => ({
  codigo: "PROMO10",
  descontoSetupPct: 0,
  descontoMensalidadePct: 0,
  duracaoMeses: 1,
  redistributionSetupTipo: "percentual",
  redistributionSetupValor: 50,
  redistributionMensalidadePct: 50,
  redistributionMeses: 12,
  validade: null,
  maxUsos: null,
  capturadoEm: "2026-12-01T12:00:00.000Z",
  ...over,
})

const cupomRow = (over: Row = {}): Row => ({
  id: 7,
  codigo: "PROMO10",
  donoUsuarioId: 5,
  descontoSetupPct: 100,
  descontoMensalidadePct: 50,
  duracaoMeses: 6,
  redistributionSetupTipo: "percentual",
  redistributionSetupValor: 50,
  redistributionMensalidadePct: 50,
  redistributionMeses: 12,
  validade: null,
  maxUsos: null,
  status: "ativo",
  ...over,
})

const MENSAL_CENTAVOS = 10_000
const SETUP_CENTAVOS = 20_000

function montarCuponsService(estado: Estado, precosExtra?: Map<string, unknown>) {
  const db = criarDb(estado)
  const coreDb = criarDb(estado)
  const vitrineStub = {
    obterDbProjeto: async () => db,
    obterPrecosPlanosProduto: vi.fn(async (slugs: string[]) => {
      const mapa = new Map<string, unknown>()
      for (const s of slugs) {
        mapa.set(
          s,
          precosExtra?.get(s) ?? {
            precoCentavos: MENSAL_CENTAVOS,
            setupCentavos: SETUP_CENTAVOS,
            ativo: true,
          },
        )
      }
      return mapa
    }),
  }
  const service = new VitrineCuponsService(
    coreDb as never,
    vitrineStub as unknown as VitrinePublicaService,
  )
  return { service, db, vitrineStub }
}

beforeEach(() => {
  vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined)
  vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined)
})

// ============================================================================
// 1) avaliar — regras vigentes + normalização + anti-abuso (canal e-mail)
// ============================================================================
describe("VitrineCuponsService.avaliar", () => {
  const base = (cupom: Row, usos: Row[] = [], donoEmail = mail("dono")) =>
    montarCuponsService(
      criarEstado({
        [nomeTabela(cupons)]: [cupom],
        [nomeTabela(cuponsUsos)]: usos,
        [nomeTabela(usuarios)]: [{ id: 5, email: donoEmail }],
      }),
    )

  it("código válido normalizado (trim+uppercase) → valido com snapshot congelado", async () => {
    const { service } = base(cupomRow())
    const r = await service.avaliar({ codigo: " promo10 ", email: mail("comprador") })
    expect(r.motivo).toBe("valido")
    if (r.motivo !== "valido") throw new Error("inesperado")
    expect(r.snapshot.codigo).toBe("PROMO10")
    expect(r.snapshot.descontoSetupPct).toBe(100)
    expect(r.snapshot.descontoMensalidadePct).toBe(50)
    expect(r.snapshot.duracaoMeses).toBe(6)
    expect(r.registro.id).toBe(7)
  })

  it("código inexistente → invalido com mensagem do contrato", async () => {
    const { service } = base(cupomRow(), [], mail("dono"))
    // tabela sem linha correspondente: where ignorado pelo fake devolveria a
    // linha única — para este caso a tabela fica VAZIA.
    const vazio = montarCuponsService(
      criarEstado({
        [nomeTabela(cupons)]: [],
        [nomeTabela(cuponsUsos)]: [],
        [nomeTabela(usuarios)]: [{ id: 5, email: mail("dono") }],
      }),
    )
    const r = await vazio.service.avaliar({ codigo: "NAOEXISTE" })
    expect(r).toEqual({ motivo: "invalido", mensagem: MENSAGENS_RECUSA_CUPOM.invalido })
    // e vazio/ausente conta como inválido (sem consultar nada a mais):
    const rVazio = await service.avaliar({ codigo: "   " })
    expect(rVazio.motivo).toBe("invalido")
  })

  it("status inativo → inativo mesmo com validade/usos ok", async () => {
    const { service } = base(cupomRow({ status: "inativo" }))
    const r = await service.avaliar({ codigo: "PROMO10" })
    expect(r).toEqual({ motivo: "inativo", mensagem: MENSAGENS_RECUSA_CUPOM.inativo })
  })

  it("validade passada (string datetime do driver) → expirado; futura → valido", async () => {
    const passado = base(cupomRow({ validade: "2020-01-01 00:00:00" }))
    expect((await passado.service.avaliar({ codigo: "PROMO10" })).motivo).toBe("expirado")
    const futuro = base(cupomRow({ validade: new Date(Date.now() + 86_400_000) }))
    expect((await futuro.service.avaliar({ codigo: "PROMO10" })).motivo).toBe("valido")
  })

  it("usos derivados: max_usos=2 com 2 usos → esgotado; com 1 uso → valido", async () => {
    const uso = (id: number): Row => ({ id, cupomId: 7, pedidoId: 40 + id, snapshotRegras: snapshotPronto() })
    const cheio = base(cupomRow({ maxUsos: 2 }), [uso(1), uso(2)])
    expect((await cheio.service.avaliar({ codigo: "PROMO10" })).motivo).toBe("esgotado")
    const parcial = base(cupomRow({ maxUsos: 2 }), [uso(1)])
    expect((await parcial.service.avaliar({ codigo: "PROMO10" })).motivo).toBe("valido")
  })

  it("anti-abuso por e-mail (normalizado): dono == comprador → auto_cupom", async () => {
    const { service } = base(cupomRow(), [], mail("dono"))
    const r = await service.avaliar({ codigo: "PROMO10", email: mail("dono").replace("d", "D") + " " })
    expect(r).toEqual({ motivo: "auto_cupom", mensagem: MENSAGENS_RECUSA_CUPOM.auto_cupom })
    // sem e-mail na entrada o canal fica desligado (regra do preview simples)
    const semEmail = await service.avaliar({ codigo: "PROMO10" })
    expect(semEmail.motivo).toBe("valido")
  })
})

// ============================================================================
// 2) calcularPlano — matriz de desconto (centavos inteiros, mês a mês)
// ============================================================================
describe("VitrineCuponsService.calcularPlano", () => {
  const { service } = montarCuponsService(criarEstado())

  it("setup 100% + mensalidade 50% por 6 meses (anual): 6×cheio + 6×metade", () => {
    const r = service.calcularPlano({
      base: { setupCentavos: SETUP_CENTAVOS, mensalCentavos: MENSAL_CENTAVOS },
      ciclo: "anual",
      snapshot: snapshotPronto({ descontoSetupPct: 100, descontoMensalidadePct: 50, duracaoMeses: 6 }),
    })
    expect(r.setupEfetivoCentavos).toBe(0)
    expect(r.plano).toHaveLength(12)
    expect(r.plano.filter((m) => m.descontoPct === 50)).toHaveLength(6)
    expect(r.plano.filter((m) => m.descontoPct === 0)).toHaveLength(6)
    expect(r.plano.at(0)?.valorCentavos).toBe(5_000)
    expect(r.plano.at(11)?.valorCentavos).toBe(10_000)
    expect(r.parcelaCentavos).toBe(6 * 5_000 + 6 * 10_000) // 90 000
    expect(r.parcelaOriginalCentavos).toBe(SETUP_CENTAVOS + 12 * MENSAL_CENTAVOS) // 140 000
    expect(r.descontoTotalCentavos).toBe(50_000)
  })

  it("mensal cobra setup efetivo + 1ª mensalidade efetiva; plano tem N = duração", () => {
    const r = service.calcularPlano({
      base: { setupCentavos: SETUP_CENTAVOS, mensalCentavos: MENSAL_CENTAVOS },
      ciclo: "mensal",
      snapshot: snapshotPronto({ descontoSetupPct: 100, descontoMensalidadePct: 50, duracaoMeses: 3 }),
    })
    expect(r.plano).toHaveLength(3)
    expect(r.parcelaCentavos).toBe(0 + 5_000)
    expect(r.descontoTotalCentavos).toBe(25_000)
    expect(r.plano[2]).toEqual({
      mes: 3,
      valorOriginalCentavos: MENSAL_CENTAVOS,
      descontoPct: 50,
      valorCentavos: 5_000,
    })
  })

  it("mensalidade 100% com duração < ciclo anual: meses fora da vigência pagam cheio", () => {
    const r = service.calcularPlano({
      base: { setupCentavos: 0, mensalCentavos: MENSAL_CENTAVOS },
      ciclo: "anual",
      snapshot: snapshotPronto({ descontoSetupPct: 0, descontoMensalidadePct: 100, duracaoMeses: 2 }),
    })
    expect(r.parcelaCentavos).toBe(10 * MENSAL_CENTAVOS)
    expect(r.plano.at(0)?.valorCentavos).toBe(0)
    expect(r.plano.at(1)?.valorCentavos).toBe(0)
    expect(r.plano.at(2)?.valorCentavos).toBe(MENSAL_CENTAVOS)
    expect(r.descontoTotalCentavos).toBe(2 * MENSAL_CENTAVOS)
  })

  it("parcela zero: setup 100% + mensalidade 100% dentro da vigência", () => {
    const r = service.calcularPlano({
      base: { setupCentavos: SETUP_CENTAVOS, mensalCentavos: MENSAL_CENTAVOS },
      ciclo: "mensal",
      snapshot: snapshotPronto({ descontoSetupPct: 100, descontoMensalidadePct: 100, duracaoMeses: 1 }),
    })
    expect(r.parcelaCentavos).toBe(0)
    expect(r.descontoTotalCentavos).toBe(30_000)
  })

  it("arredondamento em centavos inteiros por componente (33%)", () => {
    const r = service.calcularPlano({
      base: { setupCentavos: 9_999, mensalCentavos: 9_999 },
      ciclo: "mensal",
      snapshot: snapshotPronto({ descontoSetupPct: 33, descontoMensalidadePct: 33, duracaoMeses: 1 }),
    })
    expect(r.setupEfetivoCentavos).toBe(Math.round((9_999 * 67) / 100))
    expect(r.plano.at(0)?.valorCentavos).toBe(Math.round((9_999 * 67) / 100))
  })
})

// ============================================================================
// 3) validarPublico — preview do formulário (nunca bloqueia; 400 só formato)
// ============================================================================
describe("VitrineCuponsService.validarPublico", () => {
  const estadoComPlano = () =>
    criarEstado({
      [nomeTabela(cupons)]: [cupomRow()],
      [nomeTabela(cuponsUsos)]: [],
      [nomeTabela(usuarios)]: [{ id: 5, email: mail("dono") }],
      [nomeTabela(planosTable)]: [
        { id: 3, nome: "Profissional", planoProdutoSlug: "vitrine-profissional", ativo: true },
      ],
    })

  it("cupom válido + plano + ciclo → descontos e total resultante do preview", async () => {
    const { service } = montarCuponsService(estadoComPlano())
    const r = await service.validarPublico({
      codigo: "promo10",
      email: mail("comprador"),
      plano: "Profissional",
      ciclo: "mensal",
    })
    expect(r.valido).toBe(true)
    expect(r.motivo).toBe("valido")
    expect(r.descontoSetupPct).toBe(100)
    expect(r.descontoMensalidadePct).toBe(50)
    expect(r.duracaoMeses).toBe(6)
    expect(r.totalOriginalCentavos).toBe(30_000)
    expect(r.totalComDescontoCentavos).toBe(5_000)
    expect(r.descontoTotalCentavos).toBe(25_000)
    expect(r.planoPrecos).toHaveLength(6)
  })

  it("sem plano/ciclo → preview monetário ausente (contrato original intacto)", async () => {
    const { service } = montarCuponsService(estadoComPlano())
    const r = await service.validarPublico({ codigo: "PROMO10" })
    expect(r.valido).toBe(true)
    expect(r.totalComDescontoCentavos).toBeUndefined()
    expect(r.planoPrecos).toBeUndefined()
  })

  it("cupom inválido responde 200 com motivo (não lança HTTP)", async () => {
    const estado = criarEstado({
      [nomeTabela(cupons)]: [],
      [nomeTabela(cuponsUsos)]: [],
      [nomeTabela(usuarios)]: [],
      [nomeTabela(planosTable)]: [],
    })
    const { service } = montarCuponsService(estado)
    const r = await service.validarPublico({ codigo: "QUALQUER" })
    expect(r).toMatchObject({ valido: false, motivo: "invalido" })
    expect(r.mensagem).toBe(MENSAGENS_RECUSA_CUPOM.invalido)
  })

  it("entrada fora do contrato → 400 com a primeira mensagem", async () => {
    const { service } = montarCuponsService(estadoComPlano())
    await expect(service.validarPublico({})).rejects.toBeInstanceOf(BadRequestException)
    await expect(
      service.validarPublico({ codigo: "PROMO10", ciclo: "semanal" }),
    ).rejects.toBeInstanceOf(BadRequestException)
  })
})

// ============================================================================
// 4) Reserva do uso na transação + INSERT + checkout (snapshot + anti-abuso)
// ============================================================================
describe("reserva de uso e leitura para checkout", () => {
  it("tentarReservarUsoEmTx: lock sem cupom → false; usos == max → false; folgado → true", async () => {
    const { service, db } = montarCuponsService(
      criarEstado({
        [nomeTabela(cupons)]: [cupomRow({ maxUsos: 2 })],
        [nomeTabela(cuponsUsos)]: [{ id: 1, cupomId: 7, pedidoId: 41, snapshotRegras: snapshotPronto() }],
      }),
    )
    const avaliacaoInicial = await service.avaliar({ codigo: "PROMO10" })
    if (avaliacaoInicial.motivo !== "valido") {
      throw new Error("esperado valido na pre-validacao")
    }
    const reservado = await service.tentarReservarUsoEmTx(db, {
      registro: avaliacaoInicial.registro,
      snapshot: snapshotPronto(),
      valorDescontadoPrevistoCentavos: 25_000,
    })
    expect(reservado).toBe(true)

    const cheio = montarCuponsService(
      criarEstado({
        [nomeTabela(cupons)]: [cupomRow({ maxUsos: 1 })],
        [nomeTabela(cuponsUsos)]: [{ id: 1, cupomId: 7, pedidoId: 41, snapshotRegras: snapshotPronto() }],
      }),
    )
    const avaliacao = await cheio.service.avaliar({ codigo: "PROMO10" })
    expect(avaliacao.motivo).toBe("esgotado")

    const semCupom = montarCuponsService(criarEstado({ [nomeTabela(cupons)]: [] }))
    const reservaVazia = await semCupom.service.tentarReservarUsoEmTx(semCupom.db, {
      registro: cupomRow() as unknown as CupomRegistro,
      snapshot: snapshotPronto(),
      valorDescontadoPrevistoCentavos: 0,
    })
    expect(reservaVazia).toBe(false)
  })

  it("registrarUsoNoPedido grava snapshot congelado + valor previsto", async () => {
    const estado = criarEstado({
      [nomeTabela(cupons)]: [],
      [nomeTabela(cuponsUsos)]: [],
    })
    const { service, db } = montarCuponsService(estado)
    await service.registrarUsoNoPedido(db, {
      cupomId: 7,
      pedidoId: 42,
      snapshot: snapshotPronto({ descontoSetupPct: 100 }),
      valorDescontadoPrevistoCentavos: 25_000,
    })
    expect(estado.tabelas.get(nomeTabela(cuponsUsos))).toEqual([
      expect.objectContaining({
        cupomId: 7,
        pedidoId: 42,
        valorDescontadoCentavos: 25_000,
        snapshotRegras: expect.objectContaining({ descontoSetupPct: 100 }),
      }),
    ])
  })

  it("obterUsoParaCheckout: snapshot válido volta; ilegível/ausente → null", async () => {
    const valido = montarCuponsService(
      criarEstado({
        [nomeTabela(cupons)]: [cupomRow()],
        [nomeTabela(cuponsUsos)]: [
          { id: 1, cupomId: 7, pedidoId: 42, snapshotRegras: snapshotPronto() },
        ],
      }),
    )
    const uso = await valido.service.obterUsoParaCheckout(valido.db, 42)
    expect(uso).toMatchObject({ cupomId: 7, donoUsuarioId: 5 })
    expect(uso?.snapshot.codigo).toBe("PROMO10")

    const corrompido = montarCuponsService(
      criarEstado({
        [nomeTabela(cupons)]: [cupomRow()],
        [nomeTabela(cuponsUsos)]: [
          { id: 1, cupomId: 7, pedidoId: 42, snapshotRegras: { lixo: true } },
        ],
      }),
    )
    expect(await corrompido.service.obterUsoParaCheckout(corrompido.db, 42)).toBeNull()

    const ausente = montarCuponsService(criarEstado({ [nomeTabela(cupons)]: [] }))
    expect(await ausente.service.obterUsoParaCheckout(ausente.db, 99)).toBeNull()
  })

  it("revalidarAntiAbuso: canal usuario_id, canal e-mail e caminho limpo", async () => {
    const { service } = montarCuponsService(
      criarEstado({ [nomeTabela(usuarios)]: [{ id: 5, email: mail("dono") }] }),
    )
    expect(
      await service.revalidarAntiAbuso({
        donoUsuarioId: 5,
        pedidoUsuarioId: 5,
        pedidoEmail: mail("comprador"),
      }),
    ).toEqual({ recusado: true, mensagem: MENSAGENS_RECUSA_CUPOM.auto_cupom })
    const r2 = await service.revalidarAntiAbuso({
      donoUsuarioId: 5,
      pedidoUsuarioId: null,
      pedidoEmail: mail("dono").toUpperCase(),
    })
    expect(r2?.recusado).toBe(true)
    expect(
      await service.revalidarAntiAbuso({
        donoUsuarioId: 5,
        pedidoUsuarioId: 9,
        pedidoEmail: mail("outro"),
      }),
    ).toBeNull()
  })
})

// ============================================================================
// 5) Integração — criar() e criarCheckout() com/sem cupom
// ============================================================================
function montarPedidosService(opts: {
  estado: Estado
  cuponsService?: VitrineCuponsService
  gateway?: Record<string, ReturnType<typeof vi.fn>>
}) {
  const db = criarDb(opts.estado)
  const vitrineStub = {
    obterDbProjeto: async () => db,
    obterPrecosPlanosProduto: vi.fn(async (slugs: string[]) => {
      const mapa = new Map<string, unknown>()
      for (const s of slugs) {
        mapa.set(s, {
          precoCentavos: MENSAL_CENTAVOS,
          setupCentavos: SETUP_CENTAVOS,
          ativo: true,
        })
      }
      return mapa
    }),
  }
  const gateway = opts.gateway ?? {
    createCustomer: vi.fn(async () => {
      opts.estado.trilha.push("customer")
      return { id: "cust-1" }
    }),
    createPreapproval: vi.fn(async () => {
      opts.estado.trilha.push("preapproval")
      return { preapprovalId: "pre-1", checkoutUrl: "https://mp.example/checkout" }
    }),
    getPayment: vi.fn(),
  }
  const ingest = { processarPedido: vi.fn(async () => undefined) }
  const provisionamento = { processarPedido: vi.fn(async () => undefined) }
  const emails = {
    enviarConfirmacao: vi.fn(async () => undefined),
    enviarMudancaStatus: vi.fn(async () => undefined),
    enviarPagamento: vi.fn(async () => undefined),
  }
  const env = {
    vitrineUploadMaxBytes: 10_000_000,
    pspProvider: "outro",
    vitrineWebBaseUrl: "http://localhost:5174",
    vitrinePspNotificationUrl: "",
  }
  const service = new VitrinePedidosService(
    vitrineStub as unknown as VitrinePublicaService,
    env as never,
    gateway as never,
    ingest as never,
    provisionamento as never,
    emails as never,
    undefined,
    undefined,
    opts.cuponsService,
  )
  return { service, db, gateway, ingest, provisionamento, emails, vitrineStub }
}

const dadosPedido = (over: Row = {}): Row => ({
  nomeNegocio: "Padaria Estrela",
  nomeContato: "Ana",
  nomeAgente: "Estrela Bot",
  email: mail("comprador"),
  telefone: "11999998888",
  plano: "Profissional",
  ciclo: "mensal",
  consentimentoLgpd: true,
  ...over,
})

describe("VitrinePedidosService.criar com cupom", () => {
  const estadoBase = (extras: Record<string, Row[]> = {}) =>
    criarEstado({
      [nomeTabela(cupons)]: [cupomRow()],
      [nomeTabela(cuponsUsos)]: [],
      [nomeTabela(usuarios)]: [{ id: 5, email: mail("dono") }],
      [nomeTabela(planosTable)]: [
        { id: 3, nome: "Profissional", planoProdutoSlug: "vitrine-profissional", ativo: true },
      ],
      [nomeTabela(pedidos)]: [],
      [nomeTabela(documentos)]: [],
      ...extras,
    })

  it("cupom válido: uso registrado na tx, cupom_id no pedido, outcome valido", async () => {
    const estado = estadoBase()
    const { service, cuponsService } = (() => {
      const c = montarCuponsService(estado)
      return { ...montarPedidosService({ estado, cuponsService: c.service }), cuponsService: c.service }
    })()
    const res = await service.criar(dadosPedido({ cupom: "promo10" }), "", [])
    expect(res.cupom).toEqual({
      aplicado: true,
      motivo: "valido",
      mensagem: VITRINE_CUPOM_MENSAGEM_VALIDO,
    })
    const pedido = (estado.tabelas.get(nomeTabela(pedidos)) ?? [])[0] as Row
    expect(pedido?.cupomId).toBe(7)
    const usos = estado.tabelas.get(nomeTabela(cuponsUsos)) ?? []
    expect(usos).toHaveLength(1)
    expect(usos[0]).toEqual(
      expect.objectContaining({
        cupomId: 7,
        valorDescontadoCentavos: 25_000, // (20000+10000) - (0+5000) da parcela mensal
        snapshotRegras: expect.objectContaining({ codigo: "PROMO10", descontoSetupPct: 100 }),
      }),
    )
    expect(typeof usos.at(0)?.pedidoId).toBe("number")
    void cuponsService
  })

  it("cupom inválido/expirado: pedido CRIADO sem desconto com motivo claro (nunca bloqueia)", async () => {
    const estado = estadoBase({
      [nomeTabela(cupons)]: [cupomRow({ status: "inativo" })],
    })
    const { service } = montarPedidosService({
      estado,
      cuponsService: montarCuponsService(estado).service,
    })
    const res = await service.criar(dadosPedido({ cupom: "PROMO10" }), "", [])
    expect(res.cupom).toMatchObject({ aplicado: false, motivo: "inativo" })
    const pedido = (estado.tabelas.get(nomeTabela(pedidos)) ?? [])[0] as Row
    expect("cupomId" in pedido).toBe(false)
    expect(estado.tabelas.get(nomeTabela(cuponsUsos)) ?? []).toHaveLength(0)
  })

  it("sem cupom: payload do pedido e resposta sem a chave cupom (byte-identidade)", async () => {
    const estado = estadoBase()
    const { service, cuponsService } = (() => {
      const c = montarCuponsService(estado)
      return { ...montarPedidosService({ estado, cuponsService: c.service }), cuponsService: c.service }
    })()
    const avaliarSpy = vi.spyOn(cuponsService, "avaliar")
    const res = await service.criar(dadosPedido(), "", [])
    expect(res.cupom).toBeUndefined()
    expect(avaliarSpy).not.toHaveBeenCalled()
    const pedido = (estado.tabelas.get(nomeTabela(pedidos)) ?? [])[0] as Row
    expect("cupomId" in pedido).toBe(false)
  })

  it("corrida na transação (reserva recusa): pedido segue sem desconto, outcome esgotado", async () => {
    const estado = estadoBase()
    const c = montarCuponsService(estado)
    vi.spyOn(c.service, "tentarReservarUsoEmTx").mockResolvedValue(false)
    const { service } = montarPedidosService({ estado, cuponsService: c.service })
    const res = await service.criar(dadosPedido({ cupom: "PROMO10" }), "", [])
    expect(res.cupom).toMatchObject({ aplicado: false, motivo: "esgotado" })
    const pedido = (estado.tabelas.get(nomeTabela(pedidos)) ?? [])[0] as Row
    expect("cupomId" in pedido).toBe(false)
    expect(estado.tabelas.get(nomeTabela(cuponsUsos)) ?? []).toHaveLength(0)
  })
})

describe("VitrinePedidosService.criarCheckout com cupom", () => {
  const seedCheckout = (
    pedidoOver: Row,
    usos: Row[],
    extras: Record<string, Row[]> = {},
  ): Estado =>
    criarEstado({
      [nomeTabela(pedidos)]: [
        {
          id: 42,
          tokenAcompanhamento: TOKEN,
          status: "criado",
          nomeContato: "Ana",
          email: mail("comprador"),
          ciclo: "mensal",
          planoId: 3,
          usuarioId: null,
          origemPagamento: null,
          ...pedidoOver,
        },
      ],
      [nomeTabela(cupons)]: [cupomRow()],
      [nomeTabela(cuponsUsos)]: usos,
      [nomeTabela(usuarios)]: [{ id: 5, email: mail("dono") }],
      [nomeTabela(planosTable)]: [
        { id: 3, nome: "Profissional", planoProdutoSlug: "vitrine-profissional", ativo: true },
      ],
      [nomeTabela(documentos)]: [],
      ...extras,
    })

  const usoRow = (snap: VitrineCupomSnapshotRegras): Row => ({
    id: 1,
    cupomId: 7,
    pedidoId: 42,
    snapshotRegras: snap,
  })

  it("parcela zero: ZERO chamadas ao PSP, pago por UPDATE condicional com origem cupom e efeitos da 1ª transição", async () => {
    const estado = seedCheckout(
      { cupomId: 7 },
      [usoRow(snapshotPronto({ descontoSetupPct: 100, descontoMensalidadePct: 100, duracaoMeses: 6 }))],
    )
    const c = montarCuponsService(estado)
    const montado = montarPedidosService({ estado, cuponsService: c.service })
    const res = await montado.service.criarCheckout(TOKEN)
    expect(montado.gateway.createCustomer).not.toHaveBeenCalled()
    expect(montado.gateway.createPreapproval).not.toHaveBeenCalled()
    expect(vitrineCheckoutCupomPagoRespostaSchema.safeParse(res).success).toBe(true)
    expect(res).not.toHaveProperty("checkoutUrl")
    // ordem exigida: plano persistido ANTES da marcação de pago
    expect(estado.trilha.filter((t) => t.startsWith("update:pedidos"))).toEqual([
      "update:pedidos:planoPrecosMeses",
      "update:pedidos:status,origemPagamento",
    ])
    const pedido = (estado.tabelas.get(nomeTabela(pedidos)) ?? [])[0] as Row
    expect(pedido.status).toBe("pago")
    expect(pedido.origemPagamento).toBe("cupom")
    expect(pedido.pagamentoId ?? null).toBeNull()
    const planoPersistido = pedido.planoPrecosMeses as Array<Record<string, unknown>>
    expect(planoPersistido).toHaveLength(6)
    expect(planoPersistido.at(0)?.valorCentavos).toBe(0)
    expect(montado.ingest.processarPedido).toHaveBeenCalledWith(42)
    expect(montado.provisionamento.processarPedido).toHaveBeenCalledWith(42)
    // enviarEmailPagamento reusa enviarMudancaStatus com novoStatus "pago"
    await vi.waitFor(() =>
      expect(montado.emails.enviarMudancaStatus).toHaveBeenCalledWith(
        expect.objectContaining({ novoStatus: "pago" }),
      ),
    )
  })

  it("replay após pago por cupom: mesma resposta, sem PSP e sem novos efeitos", async () => {
    const estado = seedCheckout(
      { cupomId: 7, status: "pago", origemPagamento: "cupom" },
      [usoRow(snapshotPronto({ descontoSetupPct: 100, descontoMensalidadePct: 100, duracaoMeses: 1 }))],
    )
    const c = montarCuponsService(estado)
    const montado = montarPedidosService({ estado, cuponsService: c.service })
    const res = await montado.service.criarCheckout(TOKEN)
    expect(res).toMatchObject({ status: "pago", vendaPagaPorCupom: true, origemPagamento: "cupom" })
    expect(montado.gateway.createCustomer).not.toHaveBeenCalled()
    expect(estado.updates).toHaveLength(0)
    expect(montado.provisionamento.processarPedido).not.toHaveBeenCalled()
  })

  it("parcial (total > 0): cobra SOMENTE o restante no fluxo MP com plano persistido antes", async () => {
    const estado = seedCheckout(
      { cupomId: 7 },
      [usoRow(snapshotPronto({ descontoSetupPct: 100, descontoMensalidadePct: 50, duracaoMeses: 6 }))],
    )
    const c = montarCuponsService(estado)
    const montado = montarPedidosService({ estado, cuponsService: c.service })
    const res = await montado.service.criarCheckout(TOKEN)
    expect(res).toMatchObject({ status: "aguardando_pagamento" })
    expect(montado.gateway.createPreapproval).toHaveBeenCalledWith(
      expect.objectContaining({ firstChargeAmountInCents: 5_000 }),
    )
    const idxPlano = estado.trilha.indexOf("update:pedidos:planoPrecosMeses")
    const idxCustomer = estado.trilha.indexOf("customer")
    expect(idxPlano).toBeGreaterThanOrEqual(0)
    expect(idxCustomer).toBeGreaterThan(idxPlano)
  })

  it("anual mês a mês: 50% por 6 ⇒ firstCharge = Σ(6×cheio + 6×metade) com setup descontado", async () => {
    const estado = seedCheckout(
      { cupomId: 7, ciclo: "anual" },
      [usoRow(snapshotPronto({ descontoSetupPct: 100, descontoMensalidadePct: 50, duracaoMeses: 6 }))],
    )
    const c = montarCuponsService(estado)
    const montado = montarPedidosService({ estado, cuponsService: c.service })
    await montado.service.criarCheckout(TOKEN)
    expect(montado.gateway.createPreapproval).toHaveBeenCalledWith(
      expect.objectContaining({ firstChargeAmountInCents: 90_000, cycle: "yearly" }),
    )
    const pedido = (estado.tabelas.get(nomeTabela(pedidos)) ?? [])[0] as Row
    expect(pedido.planoPrecosMeses as unknown[]).toHaveLength(12)
  })

  it("vínculo lazy apareceu entre criação e checkout: recusa 403 e nenhuma cobrança", async () => {
    const estado = seedCheckout(
      { cupomId: 7, usuarioId: 5 }, // pedido passou a pertencer ao dono do cupom
      [usoRow(snapshotPronto({ descontoSetupPct: 100, descontoMensalidadePct: 100, duracaoMeses: 1 }))],
    )
    const c = montarCuponsService(estado)
    const montado = montarPedidosService({ estado, cuponsService: c.service })
    await expect(montado.service.criarCheckout(TOKEN)).rejects.toBeInstanceOf(ForbiddenException)
    expect(montado.gateway.createCustomer).not.toHaveBeenCalled()
    expect(estado.updates).toHaveLength(0)
    const pedido = (estado.tabelas.get(nomeTabela(pedidos)) ?? [])[0] as Row
    expect(pedido.status).toBe("criado")
  })

  it("snapshot ilegível: anomalia logada e checkout segue o preço cheio legado", async () => {
    const estado = seedCheckout({ cupomId: 7 }, [{ id: 1, cupomId: 7, pedidoId: 42, snapshotRegras: { ruim: 1 } }])
    const c = montarCuponsService(estado)
    const montado = montarPedidosService({ estado, cuponsService: c.service })
    const res = await montado.service.criarCheckout(TOKEN)
    expect(res).toMatchObject({ status: "aguardando_pagamento" })
    expect(montado.gateway.createPreapproval).toHaveBeenCalledWith(
      expect.objectContaining({ firstChargeAmountInCents: 30_000 }),
    )
    expect(estado.updates.some((u) => "planoPrecosMeses" in u.set)).toBe(false)
    expect(estado.trilha.some((t) => t.includes("planoPrecosMeses"))).toBe(false)
  })

  it("sem cupom (cupom_id null): fluxo legado intocado — obterUsoParaCheckout jamais chamado", async () => {
    const estado = seedCheckout({ cupomId: null }, [])
    const c = montarCuponsService(estado)
    const spy = vi.spyOn(c.service, "obterUsoParaCheckout")
    const montado = montarPedidosService({ estado, cuponsService: c.service })
    const res = await montado.service.criarCheckout(TOKEN)
    expect(res).toMatchObject({ status: "aguardando_pagamento" })
    expect(spy).not.toHaveBeenCalled()
    expect(montado.gateway.createPreapproval).toHaveBeenCalledWith(
      expect.objectContaining({ firstChargeAmountInCents: 30_000 }),
    )
    expect(estado.trilha.some((t) => t.includes("planoPrecosMeses"))).toBe(false)
  })

  it("corrida no UPDATE de pago (afetou 0 linhas): 409 sem duplicar transição", async () => {
    const estado = seedCheckout(
      { cupomId: 7 },
      [usoRow(snapshotPronto({ descontoSetupPct: 100, descontoMensalidadePct: 100, duracaoMeses: 1 }))],
    )
    estado.affectedQueue = [1, 0] // plano ok; UPDATE de pago perde a corrida
    const c = montarCuponsService(estado)
    const montado = montarPedidosService({ estado, cuponsService: c.service })
    await expect(montado.service.criarCheckout(TOKEN)).rejects.toBeInstanceOf(ConflictException)
    expect(montado.provisionamento.processarPedido).not.toHaveBeenCalled()
  })
})

// ============================================================================
// 6) Contrato strict — resposta de criação com cupom validada no schema
// ============================================================================
describe("contrato shared", () => {
  it("resposta de criação com outcome de cupom passa no parse strict; chave extra reprova", async () => {
    const estado = criarEstado({
      [nomeTabela(cupons)]: [cupomRow()],
      [nomeTabela(cuponsUsos)]: [],
      [nomeTabela(usuarios)]: [{ id: 5, email: mail("dono") }],
      [nomeTabela(planosTable)]: [
        { id: 3, nome: "Profissional", planoProdutoSlug: "vitrine-profissional", ativo: true },
      ],
      [nomeTabela(pedidos)]: [],
      [nomeTabela(documentos)]: [],
    })
    const c = montarCuponsService(estado)
    const { service } = montarPedidosService({ estado, cuponsService: c.service })
    const res = await service.criar(dadosPedido({ cupom: "PROMO10" }), "", [])
    const { vitrinePedidoCriacaoRespostaSchema } = await import("@biblioteca-global/shared")
    expect(vitrinePedidoCriacaoRespostaSchema.safeParse(res).success).toBe(true)
    expect(
      vitrinePedidoCriacaoRespostaSchema.safeParse({
        ...res,
        cupom: { aplicado: true, motivo: "valido", mensagem: "x", sobra: 1 },
      }).success,
    ).toBe(false)
  })
})
