/**
 * VitrineClienteCuponsService — área do DONO de cupons (tarefa 1269/S4 — C6).
 * Superfície autenticada do cliente (mesma direção do restante do módulo:
 * vitrine-cliente → vitrine-publica, sem ciclo).
 *
 * Regras vigentes (não reabrir):
 * - **Identidade SEMPRE do token**: o `usuarioId` entra somente a partir de
 *   `authClaims.sub` (controller); TODO where filtra `dono_usuario_id = sub`.
 *   Nenhum campo de identidade do payload tem caminho até aqui — os contratos
 *   strict do shared sequer possuem tal campo (forgar body não troca dono).
 * - **Cupom alheio é 404** ("Cupom não encontrado") — a existência de id de
 *   outra pessoa jamais é confirmada ou negada separadamente.
 * - **Saldo/extrato SEMPRE derivados** (st3 é a autoridade das fórmulas): a
 *   leitura de saldo/extrato delega a `VitrineCuponsCreditoService`
 *   (`obterSaldoCupom`/`listarExtratoCupom`) — nenhuma fórmula própria,
 *   nenhuma coluna materializada. `usosCount` deriva de `cupons_usos`.
 * - **Resgate com guarda transacional**: a solicitação roda DENTRO de
 *   `db.transaction` com `FOR UPDATE` na linha do cupom e RE-CHECK do saldo
 *   derivado no MESMO tx — duas solicitações concorrentes não excedem o
 *   disponível (a segunda só enxerga a primeira após commit da trava).
 *   Exige chave PIX cadastrada (400 claro); recusado nunca debita (fórmula
 *   da st3).
 * - Banco físico `projeto_<id>` resolvido do TOKEN via `obterDbProjeto()`
 *   (slug fixo → CORE_DB → ProjectDbFactory), nunca do payload.
 */
import { BadRequestException, Injectable, Logger, NotFoundException } from "@nestjs/common"
import { and, eq } from "drizzle-orm"
import {
  vitrineCupomChavePixAtualizacaoSchema,
  vitrineCupomExtratoSchema,
  vitrineCupomMinhaListaSchema,
  vitrineCupomMeuItemSchema,
  vitrineCupomResgateHistoricoSchema,
  vitrineCupomResgateItemSchema,
  vitrineCupomResgateSolicitacaoSchema,
  type VitrineCupomExtrato,
  type VitrineCupomExtratoItem,
  type VitrineCupomMeuItem,
  type VitrineCupomMinhaLista,
  type VitrineCupomResgateHistorico,
  type VitrineCupomResgateItem,
  type VitrineCupomSaldo,
} from "@biblioteca-global/shared"
import {
  cupons,
  cuponsResgates,
  cuponsUsos,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import {
  VitrineCuponsCreditoService,
} from "../vitrine-publica/vitrine-cupons-credito.service"
import { VitrinePublicaService } from "../vitrine-publica/vitrine-publica.service"

/**
 * Tipagem local mínima da conexão drizzle do projeto (mesma abordagem
 * `TxLike`/`DbLike` de `vitrine-cupons.service.ts` e
 * `vitrine-cupons-credito.service.ts` — o objeto real é mais amplo).
 */
interface QueryLike extends PromiseLike<unknown[]> {
  limit: (n: number) => PromiseLike<unknown[]>
  for: (modo: "update") => PromiseLike<unknown[]>
}interface DbLike {
  select: (proj: Record<string, unknown>) => {
    from: (tabela: unknown) => {
      innerJoin: (tabela: unknown, on: unknown) => {
        where: (cond: unknown) => QueryLike
      }
      where: (cond: unknown) => QueryLike
    }
  }
  insert: (tabela: unknown) => {
    values: (linha: Record<string, unknown>) => PromiseLike<unknown>
  }
  update: (tabela: unknown) => {
    set: (valores: Record<string, unknown>) => {
      where: (cond: unknown) => PromiseLike<unknown>
    }
  }
  transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown>
}

type Registro = Record<string, unknown>

/** `datetime`/`timestamp` chegam Date OU string conforme driver — ISO único. */
function paraIso(valor: unknown): string | null {
  if (valor == null) return null
  if (valor instanceof Date) {
    return Number.isNaN(valor.getTime()) ? null : valor.toISOString()
  }
  const data = new Date(String(valor))
  return Number.isNaN(data.getTime()) ? null : data.toISOString()
}

/** `id` de rota/query precisa ser inteiro positivo — fora disso o recurso NÃO EXISTE. */
function comoIdPositivo(bruto: unknown): number | null {
  const texto = typeof bruto === "string" ? bruto.trim() : ""
  if (!/^\d+$/.test(texto)) return null
  const numero = Number(texto)
  return Number.isSafeInteger(numero) && numero >= 1 ? numero : null
}

/** Inteiro de query-string com faixa; ausente usa default; inválido ⇒ null. */
function comoInteiroQuery(
  bruto: string | undefined,
  padrao: number,
  min: number,
  max: number,
): number | null {
  if (bruto === undefined || bruto === "") return padrao
  if (!/^\d+$/.test(bruto.trim())) return null
  const numero = Number(bruto)
  return numero >= min && numero <= max ? numero : null
}

@Injectable()
export class VitrineClienteCuponsService {
  private readonly logger = new Logger(VitrineClienteCuponsService.name)

  constructor(
    private readonly vitrine: VitrinePublicaService,
    private readonly creditos: VitrineCuponsCreditoService,
  ) {}

  private async db(): Promise<DbLike> {
    return (await this.vitrine.obterDbProjeto()) as unknown as DbLike
  }

  // ==========================================================================
  // GET /vitrine/cliente/cupons — meus cupons com contadores derivados
  // ==========================================================================

  /**
   * Lista os cupons do dono (`dono_usuario_id = sub`). `usosCount` deriva de
   * `cupons_usos` e os saldos derivam do ledger via fórmulas da st3 — nada
   * materializado é lido (contadores materializados não existem no schema).
   */
  async listarMeusCupons(usuarioId: number): Promise<VitrineCupomMinhaLista> {
    const db = await this.db()
    const linhas = (await db
      .select({
        id: cupons.id,
        codigo: cupons.codigo,
        status: cupons.status,
        descontoSetupPct: cupons.descontoSetupPct,
        descontoMensalidadePct: cupons.descontoMensalidadePct,
        duracaoMeses: cupons.duracaoMeses,
        redistributionSetupTipo: cupons.redistributionSetupTipo,
        redistributionSetupValor: cupons.redistributionSetupValor,
        redistributionMensalidadePct: cupons.redistributionMensalidadePct,
        redistributionMeses: cupons.redistributionMeses,
        chavePix: cupons.chavePix,
        validade: cupons.validade,
        maxUsos: cupons.maxUsos,
        criadoEm: cupons.criadoEm,
      })
      .from(cupons)
      .where(eq(cupons.donoUsuarioId, usuarioId))) as unknown as Registro[]

    const itens: VitrineCupomMeuItem[] = []
    for (const linha of linhas.sort((a, b) => Number(a.id) - Number(b.id))) {
      const item = await this.montarMeuItem(db, linha)
      if (item) itens.push(item)
    }
    return vitrineCupomMinhaListaSchema.parse({ itens, total: itens.length })
  }

  /**
   * Projeção de um cupom (linha já filtrada por dono) com contadores
   * derivados; `null` com log apenas diante de dado corrompido (coluna
   * obrigatória ilegível) — a lista segue servindo os demais cupons.
   */
  private async montarMeuItem(
    db: DbLike,
    linha: Registro,
  ): Promise<VitrineCupomMeuItem | null> {
    const cupomId = Number(linha.id)
    const criadoEm = paraIso(linha.criadoEm)
    if (!Number.isInteger(cupomId) || criadoEm === null) {
      this.logger.error(
        `Cupom ${String(linha.id)}: linha ilegível na área do dono (criado_em inválido) — item omitido do resultado.`,
      )
      return null
    }
    const usos = (await db
      .select({ id: cuponsUsos.id })
      .from(cuponsUsos)
      .where(eq(cuponsUsos.cupomId, cupomId))) as unknown as Registro[]
    const saldo = await this.obterSaldoDerivado(db, cupomId)
    return vitrineCupomMeuItemSchema.parse({
      cupomId,
      codigo: String(linha.codigo),
      status: String(linha.status),
      descontoSetupPct: Number(linha.descontoSetupPct),
      descontoMensalidadePct: Number(linha.descontoMensalidadePct),
      duracaoMeses: Number(linha.duracaoMeses),
      redistributionSetupTipo: String(linha.redistributionSetupTipo),
      redistributionSetupValor: Number(linha.redistributionSetupValor),
      redistributionMensalidadePct: Number(linha.redistributionMensalidadePct),
      redistributionMeses: Number(linha.redistributionMeses),
      chavePix: linha.chavePix == null ? null : String(linha.chavePix),
      validade: paraIso(linha.validade),
      maxUsos: linha.maxUsos == null ? null : Number(linha.maxUsos),
      usosCount: usos.length,
      saldoDisponivelCentavos: saldo?.saldoDisponivelCentavos ?? 0,
      saldoTotalCentavos: saldo?.saldoTotalCentavos ?? 0,
      criadoEm,
    })
  }

  // ==========================================================================
  // GET /vitrine/cliente/cupons/saldo — st3 é a autoridade da fórmula
  // ==========================================================================

  /**
   * Saldo derivado de UM cupom do dono. `null` quando o cupom sumiu entre a
   * guarda e a derivação (o chamador responde 404).
   */
  private async obterSaldoDerivado(
    db: DbLike,
    cupomId: number,
    params: { agora?: Date; tx?: unknown } = {},
  ): Promise<VitrineCupomSaldo | null> {
    return this.creditos.obterSaldoCupom(cupomId, {
      agora: params.agora,
      db: params.tx ?? (db as unknown),
    })
  }

  /** Guarda de propriedade: `true` quando o cupom pertence ao sub do token. */
  private async cupomDoDono(
    db: DbLike,
    cupomId: number,
    usuarioId: number,
  ): Promise<boolean> {
    const linhas = (await db
      .select({ id: cupons.id })
      .from(cupons)
      .where(and(eq(cupons.id, cupomId), eq(cupons.donoUsuarioId, usuarioId)))
      .limit(1)) as unknown as Registro[]
    return linhas.length > 0
  }

  async obterSaldo(usuarioId: number, cupomIdBruto: unknown): Promise<VitrineCupomSaldo> {
    const cupomId = comoIdPositivo(cupomIdBruto)
    if (cupomId === null) {
      throw new NotFoundException("Cupom não encontrado")
    }
    const db = await this.db()
    if (!(await this.cupomDoDono(db, cupomId, usuarioId))) {
      throw new NotFoundException("Cupom não encontrado")
    }
    const saldo = await this.obterSaldoDerivado(db, cupomId)
    if (!saldo) throw new NotFoundException("Cupom não encontrado")
    return saldo
  }

  // ==========================================================================
  // GET /vitrine/cliente/cupons/extrato — ledger paginado do dono
  // ==========================================================================

  /**
   * Extrato detalhado (venda geradora, tipo, mês, valor, liberação, trilha
   * de cancelamento) dos lançamentos dos cupons do dono. `query.cupomId`
   * opcional restringe a um cupom (404 se alheio); paginação server-side
   * sobre a derivação ordenada do mais recente ao mais antigo.
   */
  async listarExtrato(
    usuarioId: number,
    query: Record<string, string | undefined>,
  ): Promise<VitrineCupomExtrato> {
    const page = comoInteiroQuery(query.page, 1, 1, 1_000_000)
    const pageSize = comoInteiroQuery(query.pageSize, 20, 1, 100)
    if (page === null) {
      throw new BadRequestException("page deve ser um inteiro ≥ 1")
    }
    if (pageSize === null) {
      throw new BadRequestException("pageSize deve ser um inteiro entre 1 e 100")
    }
    const statusBruto = query.status
    let status: "ativo" | "cancelado" | undefined
    if (statusBruto !== undefined && statusBruto !== "") {
      if (statusBruto !== "ativo" && statusBruto !== "cancelado") {
        throw new BadRequestException(
          "status deve ser \"ativo\" ou \"cancelado\"",
        )
      }
      status = statusBruto
    }

    const db = await this.db()
    let cupomIds: number[]
    if (query.cupomId !== undefined && query.cupomId !== "") {
      const cupomId = comoIdPositivo(query.cupomId)
      if (cupomId === null || !(await this.cupomDoDono(db, cupomId, usuarioId))) {
        throw new NotFoundException("Cupom não encontrado")
      }
      cupomIds = [cupomId]
    } else {
      const linhas = (await db
        .select({ id: cupons.id })
        .from(cupons)
        .where(eq(cupons.donoUsuarioId, usuarioId))) as unknown as Registro[]
      cupomIds = linhas.map((l) => Number(l.id))
    }

    const agregado: VitrineCupomExtratoItem[] = []
    for (const cupomId of cupomIds) {
      agregado.push(...(await this.creditos.listarExtratoCupom(cupomId, { db, status })))
    }
    agregado.sort((a, b) => {
      const delta = new Date(b.criadoEm).getTime() - new Date(a.criadoEm).getTime()
      return delta !== 0 ? delta : b.creditoId - a.creditoId
    })
    const inicio = (page - 1) * pageSize
    return vitrineCupomExtratoSchema.parse({
      itens: agregado.slice(inicio, inicio + pageSize),
      total: agregado.length,
      page,
      pageSize,
    })
  }

  // ==========================================================================
  // PUT /vitrine/cliente/cupons/:id/chave-pix
  // ==========================================================================

  /**
   * Atualiza (ou remove com `null`) a chave PIX de cupom do próprio dono.
   * A UPDATE carrega `dono_usuario_id = sub` na condição — mesmo com o
   * precheck aprovado por corrida de exclusão, nunca se escreve cupom alheio.
   * Resposta: o item completo atualizado (mesma forma de "meus cupons").
   */
  async atualizarChavePix(
    usuarioId: number,
    cupomIdBruto: unknown,
    corpoBruto: unknown,
  ): Promise<VitrineCupomMeuItem> {
    const parsed = vitrineCupomChavePixAtualizacaoSchema.safeParse(corpoBruto)
    if (!parsed.success) {
      throw new BadRequestException(
        `Dados inválidos: ${parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "payload"}: ${issue.message}`)
          .join("; ")}`,
      )
    }
    const cupomId = comoIdPositivo(cupomIdBruto)
    if (cupomId === null) {
      throw new NotFoundException("Cupom não encontrado")
    }
    const db = await this.db()
    if (!(await this.cupomDoDono(db, cupomId, usuarioId))) {
      throw new NotFoundException("Cupom não encontrado")
    }
    const resultado = (await db
      .update(cupons)
      .set({ chavePix: parsed.data.chavePix })
      .where(and(eq(cupons.id, cupomId), eq(cupons.donoUsuarioId, usuarioId)))) as unknown as Array<
      Record<string, unknown>
    >
    const afetadas = Number(resultado[0]?.affectedRows ?? 0)
    if (afetadas !== 1) {
      // Sumiu entre a guarda e a escrita — mesma resposta, sem vazar nada.
      throw new NotFoundException("Cupom não encontrado")
    }
    const linhas = (await db
      .select({
        id: cupons.id,
        codigo: cupons.codigo,
        status: cupons.status,
        descontoSetupPct: cupons.descontoSetupPct,
        descontoMensalidadePct: cupons.descontoMensalidadePct,
        duracaoMeses: cupons.duracaoMeses,
        redistributionSetupTipo: cupons.redistributionSetupTipo,
        redistributionSetupValor: cupons.redistributionSetupValor,
        redistributionMensalidadePct: cupons.redistributionMensalidadePct,
        redistributionMeses: cupons.redistributionMeses,
        chavePix: cupons.chavePix,
        validade: cupons.validade,
        maxUsos: cupons.maxUsos,
        criadoEm: cupons.criadoEm,
      })
      .from(cupons)
      .where(and(eq(cupons.id, cupomId), eq(cupons.donoUsuarioId, usuarioId)))
      .limit(1)) as unknown as Registro[]
    const linha = linhas.at(0)
    if (!linha) throw new NotFoundException("Cupom não encontrado")
    const item = await this.montarMeuItem(db, linha)
    if (!item) {
      throw new NotFoundException("Cupom não encontrado")
    }
    this.logger.log(
      `Cupom ${cupomId}: chave PIX ${parsed.data.chavePix === null ? "removida" : "atualizada"} pelo dono ${usuarioId}.`,
    )
    return item
  }

  // ==========================================================================
  // POST /vitrine/cliente/cupons/resgates — guarda transacional anti-corrida
  // ==========================================================================

  /**
   * Solicita resgate do saldo disponível de um cupom do próprio dono.
   * Executa DENTRO de transação: `SELECT ... FOR UPDATE` trava a linha do
   * cupom (serializa solicitações concorrentes do mesmo cupom), o saldo
   * disponível é RE-CALCULADO a partir dos registros no MESMO tx (fórmula
   * st3, já descontando resgates `pendente`/`aprovado`/`pago` — `recusado`
   * nunca debita) e só então a linha `pendente` é inserida. Duas chamadas
   * simultâneas jamais somam acima do disponível: a segunda enxerga a
   * primeira quando adquire a trava.
   */
  async solicitarResgate(
    usuarioId: number,
    corpoBruto: unknown,
  ): Promise<VitrineCupomResgateItem> {
    const parsed = vitrineCupomResgateSolicitacaoSchema.safeParse(corpoBruto)
    if (!parsed.success) {
      throw new BadRequestException(
        `Dados inválidos: ${parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "payload"}: ${issue.message}`)
          .join("; ")}`,
      )
    }
    const { cupomId, valorCentavos } = parsed.data
    const db = await this.db()
    return (await db.transaction(async (txBruto) => {
      const tx = txBruto as DbLike
      // Trava + posse: o WHERE com dono_usuario_id = sub faz de cupom alheio
      // um 404 honesto sem confirmar que o id existe.
      const travadas = (await tx
        .select({
          id: cupons.id,
          codigo: cupons.codigo,
          chavePix: cupons.chavePix,
        })
        .from(cupons)
        .where(and(eq(cupons.id, cupomId), eq(cupons.donoUsuarioId, usuarioId)))
        .for("update")) as unknown as Registro[]
      const cupom = travadas.at(0)
      if (!cupom) {
        throw new NotFoundException("Cupom não encontrado")
      }
      const chavePix =
        typeof cupom.chavePix === "string" && cupom.chavePix.trim() !== ""
          ? cupom.chavePix.trim()
          : null
      if (chavePix === null) {
        throw new BadRequestException(
          "Cadastre a chave PIX do cupom antes de solicitar resgate",
        )
      }
      const agora = new Date()
      const saldo = await this.obterSaldoDerivado(tx as unknown as DbLike, cupomId, {
        agora,
        tx: txBruto,
      })
      if (!saldo) {
        throw new NotFoundException("Cupom não encontrado")
      }
      if (valorCentavos > saldo.saldoDisponivelCentavos) {
        throw new BadRequestException(
          `Valor do resgate excede o saldo disponível (${saldo.saldoDisponivelCentavos} centavos)`,
        )
      }
      const inserido = (await tx
        .insert(cuponsResgates)
        .values({
          cupomId,
          valorCentavos,
          status: "pendente",
          criadoEm: agora,
          emAtualizacao: agora,
        })) as unknown as Array<Record<string, unknown>>
      const resgateId = Number(inserido[0]?.insertId ?? 0)
      this.logger.log(
        `Resgate solicitado: cupom ${cupomId} (dono ${usuarioId}) — ${valorCentavos} centavos, pendente na fila administrativa.`,
      )
      return vitrineCupomResgateItemSchema.parse({
        resgateId,
        cupomId,
        codigoCupom: String(cupom.codigo),
        valorCentavos,
        status: "pendente",
        solicitadoEm: agora.toISOString(),
        atualizadoEm: agora.toISOString(),
        aprovadoPor: null,
        comprovanteAssetId: null,
        motivoRecusa: null,
      })
    })) as VitrineCupomResgateItem
  }

  // ==========================================================================
  // GET /vitrine/cliente/cupons/resgates — histórico do dono
  // ==========================================================================

  /**
   * Histórico completo dos resgates dos cupons do dono (join lógico
   * `cupons_resgates ⋈ cupons` filtrado por `dono_usuario_id = sub`).
   * Projeção da visão do dono: `aprovadoPor` sempre `null` (identidade do
   * admin não é exposta), `comprovanteAssetId` só quando `status='pago'`
   * (download pelo módulo de assets do projeto — `GET /:slug/assets/:id`) e
   * `motivoRecusa` só quando `status='recusado'`.
   */
  async listarMeusResgates(usuarioId: number): Promise<VitrineCupomResgateHistorico> {
    const db = await this.db()
    const linhas = (await db
      .select({
        id: cuponsResgates.id,
        cupomId: cuponsResgates.cupomId,
        codigoCupom: cupons.codigo,
        valorCentavos: cuponsResgates.valorCentavos,
        status: cuponsResgates.status,
        criadoEm: cuponsResgates.criadoEm,
        emAtualizacao: cuponsResgates.emAtualizacao,
        comprovanteAssetId: cuponsResgates.comprovanteAssetId,
        motivoRecusa: cuponsResgates.motivoRecusa,
      })
      .from(cuponsResgates)
      .innerJoin(cupons, eq(cupons.id, cuponsResgates.cupomId))
      .where(eq(cupons.donoUsuarioId, usuarioId))) as unknown as Registro[]

    const itens: VitrineCupomResgateItem[] = []
    for (const linha of linhas) {
      const solicitadoEm = paraIso(linha.criadoEm)
      const atualizadoEm = paraIso(linha.emAtualizacao) ?? solicitadoEm
      const status = String(linha.status)
      if (solicitadoEm === null) {
        this.logger.error(
          `Resgate ${String(linha.id)}: criado_em ilegível — item omitido do histórico.`,
        )
        continue
      }
      const item = vitrineCupomResgateItemSchema.safeParse({
        resgateId: Number(linha.id),
        cupomId: Number(linha.cupomId),
        codigoCupom: String(linha.codigoCupom),
        valorCentavos: Number(linha.valorCentavos),
        status,
        solicitadoEm,
        atualizadoEm: atualizadoEm ?? new Date(0).toISOString(),
        aprovadoPor: null,
        comprovanteAssetId:
          status === "pago" && linha.comprovanteAssetId != null
            ? Number(linha.comprovanteAssetId)
            : null,
        motivoRecusa:
          status === "recusado" && linha.motivoRecusa != null
            ? String(linha.motivoRecusa)
            : null,
      })
      if (item.success) itens.push(item.data)
    }
    itens.sort((a, b) => {
      const delta =
        new Date(b.solicitadoEm).getTime() - new Date(a.solicitadoEm).getTime()
      return delta !== 0 ? delta : b.resgateId - a.resgateId
    })
    return vitrineCupomResgateHistoricoSchema.parse({ itens, total: itens.length })
  }
}
