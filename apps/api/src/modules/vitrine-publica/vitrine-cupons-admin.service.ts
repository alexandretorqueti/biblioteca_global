/**
 * VitrineCuponsAdminService — fila de resgates e visão de usos pelo admin
 * (tarefa "Vitrine IA — Cupons de desconto com redistribuição e resgate",
 * subtarefa 5 — C7).
 *
 * Rotas dedicadas sob `/api/vitrine/admin/cupons/*` (o CRUD de cupons em si
 * vive no resource genérico `cupons` — extensão `VitrineIaEscopo`). Aqui:
 * - GET fila de resgates (todos os cupons, filtro por status, paginada);
 * - POST aprovar  — `pendente → aprovado`, `aprovado_por` = sub do TOKEN
 *   (nunca do payload) e RECHECK do saldo disponível derivado no momento da
 *   aprovação (fórmula st3 via `VitrineCuponsCreditoService.obterSaldoCupom`
 *   com `excluirResgateId` — o próprio resgate pendente já debita a fórmula;
 *   sem exclusão o valor seria contado duas vezes). Insuficiente ⇒ 409.
 * - POST recusar  — `pendente → recusado`, motivo OBRIGATÓRIO (contrato
 *   shared strict); resgate recusado NÃO debita o saldo (fórmula st3).
 * - POST marcar-pago — `aprovado → pago`, comprovante OBRIGATÓRIO: o asset
 *   precisa existir na tabela `assets` DESTE projeto (o database vem do
 *   token — existência no `projeto_<id>` = pertence ao projeto).
 * - GET usos por cupom — `cupons_usos ⋈ pedidos` paginado com o snapshot de
 *   regras congelado no uso e o status atual do pedido consumidor
 *   (contrato `vitrineCupomUsoListaSchema`).
 *
 * Máquina de estados ESTRITA: transição fora do permitido ⇒ 409 claro com o
 * status atual; resgate inexistente ⇒ 404. Cada mutação roda em transação
 * com `SELECT ... FOR UPDATE` na linha do CUPOM (mesma trava da solicitação
 * do dono — serializa solicitação/aprovação/recusa concorrentes) + UPDATE
 * condicional por status (pré-checagem explícita pela PK antes do UPDATE —
 * lição b5296: `CLIENT_FOUND_ROWS` do mysql2 torna `affectedRows` ambíguo
 * como único guard de idempotência).
 *
 * Corpos validados pelos contratos strict do shared ANTES de tocar o banco
 * (`aprovadoPor`/identidade jamais vêm do payload — strict rejeita a chave).
 */
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common"
import { and, desc, eq, sql } from "drizzle-orm"
import {
  vitrineCupomResgateAprovacaoSchema,
  vitrineCupomResgateFilaSchema,
  vitrineCupomResgateItemSchema,
  vitrineCupomResgatePagamentoSchema,
  vitrineCupomResgateRecusaSchema,
  vitrineCupomResgateStatusSchema,
  vitrineCupomUsoItemSchema,
  vitrineCupomUsoListaSchema,
  type VitrineCupomResgateFila,
  type VitrineCupomResgateItem,
  type VitrineCupomResgateStatus,
  type VitrineCupomUsoLista,
} from "@biblioteca-global/shared"
import {
  assets,
  cupons,
  cuponsResgates,
  cuponsUsos,
  pedidos,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { VitrinePublicaService } from "./vitrine-publica.service"
import { VitrineCuponsCreditoService } from "./vitrine-cupons-credito.service"

type Registro = Record<string, unknown>

/** Cast estrutural da conexão/transação (mesma abordagem dos irmãos S3/S4). */
interface QueryLike extends PromiseLike<Registro[]> {
  orderBy: (...colunas: unknown[]) => QueryLike
  limit: (n: number) => QueryLike
  offset: (n: number) => QueryLike
  for: (modo: "update" | "share") => PromiseLike<Registro[]>
}
interface DbLike {
  select: (proj: Record<string, unknown>) => {
    from: (tabela: unknown) => {
      innerJoin: (tabela: unknown, on: unknown) => {
        where: (cond?: unknown) => QueryLike
      }
      where: (cond?: unknown) => QueryLike
    }
  }
  update: (tabela: unknown) => {
    set: (valores: Record<string, unknown>) => {
      where: (cond: unknown) => PromiseLike<unknown>
    }
  }
  transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown>
}

/** `datetime`/`timestamp` chegam Date OU string conforme driver — ISO único. */
function paraIso(valor: unknown): string | null {
  if (valor == null) return null
  if (valor instanceof Date) {
    return Number.isNaN(valor.getTime()) ? null : valor.toISOString()
  }
  const data = new Date(String(valor))
  return Number.isNaN(data.getTime()) ? null : data.toISOString()
}

/** Inteiro positivo de rota/query — fora disso o recurso não existe/é inválido. */
function comoIdPositivo(bruto: unknown): number | null {
  if (typeof bruto === "number") {
    return Number.isSafeInteger(bruto) && bruto >= 1 ? bruto : null
  }
  const texto = typeof bruto === "string" ? bruto.trim() : ""
  if (!/^\d+$/.test(texto)) return null
  const numero = Number(texto)
  return Number.isSafeInteger(numero) && numero >= 1 ? numero : null
}

/** Paginação no padrão do CRUD genérico: page ≥ 1, 1 ≤ pageSize ≤ 100. */
function paginacao(
  pageBruto: unknown,
  pageSizeBruto: unknown,
): { page: number; pageSize: number } {
  const page = pageBruto == null || pageBruto === "" ? 1 : comoIdPositivo(pageBruto)
  const pageSize =
    pageSizeBruto == null || pageSizeBruto === "" ? 20 : comoIdPositivo(pageSizeBruto)
  if (page === null || pageSize === null || pageSize > 100) {
    throw new BadRequestException("Paginação inválida")
  }
  return { page, pageSize }
}

/** 400 com os problemas do contrato strict (mesma forma dos irmãos). */
function erroDeContrato(
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>,
): BadRequestException {
  return new BadRequestException(
    `Dados inválidos: ${issues
      .map((issue) => `${issue.path.join(".") || "payload"}: ${issue.message}`)
      .join("; ")}`,
  )
}

@Injectable()
export class VitrineCuponsAdminService {
  private readonly logger = new Logger(VitrineCuponsAdminService.name)

  constructor(
    private readonly vitrine: VitrinePublicaService,
    private readonly creditos: VitrineCuponsCreditoService,
  ) {}

  private async db(): Promise<DbLike> {
    return (await this.vitrine.obterDbProjeto()) as unknown as DbLike
  }

  // ==========================================================================
  // GET /vitrine/admin/cupons/resgates — fila administrativa
  // ==========================================================================

  /**
   * Fila de resgates de TODOS os cupons do projeto (join `cupons_resgates ⋈
   * cupons` para o código), filtro opcional por status, mais recentes
   * primeiro. `aprovadoPor` é visível aqui (auditoria admin) — a visão do
   * dono projeta sem ele (st4).
   */
  async listarFilaResgates(params: {
    status?: string
    page?: string
    pageSize?: string
  }): Promise<VitrineCupomResgateFila> {
    let status: VitrineCupomResgateStatus | undefined
    if (params.status != null && params.status !== "") {
      const parse = vitrineCupomResgateStatusSchema.safeParse(params.status)
      if (!parse.success) {
        throw new BadRequestException(
          "status inválido: use pendente, aprovado, pago ou recusado",
        )
      }
      status = parse.data
    }
    const { page, pageSize } = paginacao(params.page, params.pageSize)
    const db = await this.db()
    const condicao = status ? eq(cuponsResgates.status, status) : undefined
    const totalLinhas = (await db
      .select({ quantidade: sql<number>`count(*)` })
      .from(cuponsResgates)
      .where(condicao)) as unknown as Registro[]
    const total = Number(totalLinhas.at(0)?.quantidade ?? 0)
    const linhas = (await db
      .select({
        resgateId: cuponsResgates.id,
        cupomId: cuponsResgates.cupomId,
        codigoCupom: cupons.codigo,
        valorCentavos: cuponsResgates.valorCentavos,
        status: cuponsResgates.status,
        solicitadoEm: cuponsResgates.criadoEm,
        atualizadoEm: cuponsResgates.emAtualizacao,
        aprovadoPor: cuponsResgates.aprovadoPor,
        comprovanteAssetId: cuponsResgates.comprovanteAssetId,
        motivoRecusa: cuponsResgates.motivoRecusa,
      })
      .from(cuponsResgates)
      .innerJoin(cupons, eq(cuponsResgates.cupomId, cupons.id))
      .where(condicao)
      .orderBy(desc(cuponsResgates.criadoEm), desc(cuponsResgates.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize)) as unknown as Registro[]
    return vitrineCupomResgateFilaSchema.parse({
      itens: linhas.map((linha) => this.paraItemResgate(linha)),
      total,
      page,
      pageSize,
    })
  }

  // ==========================================================================
  // POST aprovar / recusar / marcar-pago — máquina de estados estrita
  // ==========================================================================

  /**
   * `pendente → aprovado`. Recheck do saldo disponível derivado DENTRO da
   * transação (créditos podem ter sido estornados após a solicitação): o
   * próprio resgate pendente já debita a fórmula st3, então o recheck usa
   * `excluirResgateId` para não contar o valor duas vezes. Insuficiente ⇒
   * 409 claro. `aprovado_por` = sub do token do admin (nunca do payload).
   */
  async aprovarResgate(
    corpoBruto: unknown,
    operadorId: number,
  ): Promise<VitrineCupomResgateItem> {
    const parse = vitrineCupomResgateAprovacaoSchema.safeParse(corpoBruto)
    if (!parse.success) throw erroDeContrato(parse.error.issues)
    const { resgateId } = parse.data
    return this.transicionarResgate(resgateId, async (tx, resgate, cupom, agora) => {
      if (resgate.status !== "pendente") {
        throw new ConflictException(
          `Resgate ${resgateId} não está pendente (status atual: ${resgate.status}) — apenas resgates pendentes podem ser aprovados`,
        )
      }
      const saldo = await this.creditos.obterSaldoCupom(Number(resgate.cupomId), {
        db: tx,
        agora,
        excluirResgateId: resgateId,
      })
      if (!saldo) {
        throw new NotFoundException("Cupom não encontrado")
      }
      const valor = Number(resgate.valorCentavos)
      if (valor > saldo.saldoDisponivelCentavos) {
        throw new ConflictException(
          `Saldo disponível insuficiente para aprovar o resgate ${resgateId}: ` +
            `disponível ${saldo.saldoDisponivelCentavos} centavos, resgate ${valor} centavos`,
        )
      }
      const afetadas = await this.updateCondicional(tx, resgateId, "pendente", {
        status: "aprovado",
        aprovadoPor: operadorId,
        emAtualizacao: agora,
      })
      if (afetadas !== 1) {
        throw new ConflictException(
          `Resgate ${resgateId} mudou de estado durante a aprovação — recarregue a fila`,
        )
      }
      this.logger.log(
        `Resgate ${resgateId} aprovado pelo admin ${operadorId} (cupom ${String(cupom.codigo)}, ${valor} centavos).`,
      )
      return { status: "aprovado", aprovadoPor: operadorId, comprovanteAssetId: null, motivoRecusa: null }
    })
  }

  /**
   * `pendente → recusado` com motivo OBRIGATÓRIO (3–255 caracteres, contrato
   * strict — visível ao dono). Recusa NÃO debita o saldo (fórmula st3 ignora
   * `recusado`): o valor volta a ficar disponível imediatamente.
   */
  async recusarResgate(
    corpoBruto: unknown,
    operadorId: number,
  ): Promise<VitrineCupomResgateItem> {
    const parse = vitrineCupomResgateRecusaSchema.safeParse(corpoBruto)
    if (!parse.success) throw erroDeContrato(parse.error.issues)
    const { resgateId, motivo } = parse.data
    return this.transicionarResgate(resgateId, async (tx, resgate, cupom, agora) => {
      if (resgate.status !== "pendente") {
        throw new ConflictException(
          `Resgate ${resgateId} não está pendente (status atual: ${resgate.status}) — apenas resgates pendentes podem ser recusados`,
        )
      }
      const afetadas = await this.updateCondicional(tx, resgateId, "pendente", {
        status: "recusado",
        motivoRecusa: motivo,
        aprovadoPor: operadorId,
        emAtualizacao: agora,
      })
      if (afetadas !== 1) {
        throw new ConflictException(
          `Resgate ${resgateId} mudou de estado durante a recusa — recarregue a fila`,
        )
      }
      this.logger.log(
        `Resgate ${resgateId} recusado pelo admin ${operadorId} (cupom ${String(cupom.codigo)}): ${motivo}`,
      )
      return { status: "recusado", aprovadoPor: operadorId, comprovanteAssetId: null, motivoRecusa: motivo }
    })
  }

  /**
   * `aprovado → pago` anexando o comprovante do PIX manual. O asset precisa
   * existir na tabela `assets` DESTE projeto (database do token — existência
   * = pertence ao projeto); ausente ⇒ 400 claro. Transição inválida ⇒ 409.
   */
  async marcarResgatePago(
    corpoBruto: unknown,
    operadorId: number,
  ): Promise<VitrineCupomResgateItem> {
    const parse = vitrineCupomResgatePagamentoSchema.safeParse(corpoBruto)
    if (!parse.success) throw erroDeContrato(parse.error.issues)
    const { resgateId, assetComprovanteId } = parse.data
    const db = await this.db()
    const assetLinhas = (await db
      .select({ id: assets.id })
      .from(assets)
      .where(eq(assets.id, assetComprovanteId))
      .limit(1)) as unknown as Registro[]
    if (assetLinhas.length === 0) {
      throw new BadRequestException(
        `Comprovante inválido: o asset ${assetComprovanteId} não existe neste projeto — faça o upload do comprovante antes de marcar como pago`,
      )
    }
    return this.transicionarResgate(resgateId, async (tx, resgate, cupom, agora) => {
      if (resgate.status !== "aprovado") {
        throw new ConflictException(
          `Resgate ${resgateId} não está aprovado (status atual: ${resgate.status}) — apenas resgates aprovados podem ser marcados como pagos`,
        )
      }
      const afetadas = await this.updateCondicional(tx, resgateId, "aprovado", {
        status: "pago",
        comprovanteAssetId: assetComprovanteId,
        aprovadoPor: operadorId,
        emAtualizacao: agora,
      })
      if (afetadas !== 1) {
        throw new ConflictException(
          `Resgate ${resgateId} mudou de estado durante o pagamento — recarregue a fila`,
        )
      }
      this.logger.log(
        `Resgate ${resgateId} marcado como pago pelo admin ${operadorId} (cupom ${String(cupom.codigo)}, comprovante asset ${assetComprovanteId}).`,
      )
      return { status: "pago", aprovadoPor: operadorId, comprovanteAssetId: assetComprovanteId, motivoRecusa: null }
    })
  }

  // ==========================================================================
  // GET /vitrine/admin/cupons/:id/usos — visão de usos por cupom
  // ==========================================================================

  /**
   * Usos do cupom (`cupons_usos ⋈ pedidos`), mais recentes primeiro, com o
   * snapshot de regras congelado no uso, o `pedidoId` e o status atual do
   * pedido que consumiu o desconto (critério C7 — a join é segura: a FK
   * física `cupons_usos.pedido_id → pedidos.id` garante o par). Cupom
   * inexistente ⇒ 404.
   */
  async listarUsos(params: {
    cupomIdBruto: unknown
    page?: string
    pageSize?: string
  }): Promise<VitrineCupomUsoLista> {
    const cupomId = comoIdPositivo(params.cupomIdBruto)
    if (cupomId === null) {
      throw new BadRequestException("cupomId deve ser um inteiro positivo")
    }
    const { page, pageSize } = paginacao(params.page, params.pageSize)
    const db = await this.db()
    const cupomLinhas = (await db
      .select({ id: cupons.id })
      .from(cupons)
      .where(eq(cupons.id, cupomId))
      .limit(1)) as unknown as Registro[]
    if (cupomLinhas.length === 0) {
      throw new NotFoundException("Cupom não encontrado")
    }
    const totalLinhas = (await db
      .select({ quantidade: sql<number>`count(*)` })
      .from(cuponsUsos)
      .where(eq(cuponsUsos.cupomId, cupomId))) as unknown as Registro[]
    const total = Number(totalLinhas.at(0)?.quantidade ?? 0)
    const linhas = (await db
      .select({
        usoId: cuponsUsos.id,
        cupomId: cuponsUsos.cupomId,
        pedidoId: cuponsUsos.pedidoId,
        valorDescontadoCentavos: cuponsUsos.valorDescontadoCentavos,
        snapshotRegras: cuponsUsos.snapshotRegras,
        criadoEm: cuponsUsos.criadoEm,
        statusPedido: pedidos.status,
      })
      .from(cuponsUsos)
      .innerJoin(pedidos, eq(cuponsUsos.pedidoId, pedidos.id))
      .where(eq(cuponsUsos.cupomId, cupomId))
      .orderBy(desc(cuponsUsos.criadoEm), desc(cuponsUsos.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize)) as unknown as Registro[]
    return vitrineCupomUsoListaSchema.parse({
      itens: linhas.map((linha) =>
        vitrineCupomUsoItemSchema.parse({
          usoId: Number(linha.usoId),
          cupomId: Number(linha.cupomId),
          pedidoId: Number(linha.pedidoId),
          valorDescontadoCentavos: Number(linha.valorDescontadoCentavos),
          snapshotRegras:
            typeof linha.snapshotRegras === "string"
              ? JSON.parse(linha.snapshotRegras)
              : linha.snapshotRegras,
          criadoEm: paraIso(linha.criadoEm) ?? new Date(0).toISOString(),
          ...(linha.statusPedido != null
            ? { statusPedido: String(linha.statusPedido) }
            : {}),
        }),
      ),
      total,
      page,
      pageSize,
    })
  }

  // ==========================================================================
  // Núcleo transacional compartilhado pelas três transições
  // ==========================================================================

  /**
   * Transação com a MESMA trava da solicitação do dono (st4): `FOR UPDATE`
   * na linha do cupom serializa solicitação/aprovação/recusa/pagamento
   * concorrentes do mesmo cupom. Pré-checagem explícita da existência e do
   * estado pela PK antes do UPDATE condicional (lição b5296 —
   * `CLIENT_FOUND_ROWS` torna `affectedRows` ambíguo como único guard).
   */
  private async transicionarResgate(
    resgateId: number,
    transicao: (
      tx: DbLike,
      resgate: Registro,
      cupom: Registro,
      agora: Date,
    ) => Promise<{
      status: string
      aprovadoPor: number | null
      comprovanteAssetId: number | null
      motivoRecusa: string | null
    }>,
  ): Promise<VitrineCupomResgateItem> {
    const db = await this.db()
    return (await db.transaction(async (txBruto) => {
      const tx = txBruto as DbLike
      const resgateLinhas = (await tx
        .select({
          id: cuponsResgates.id,
          cupomId: cuponsResgates.cupomId,
          valorCentavos: cuponsResgates.valorCentavos,
          status: cuponsResgates.status,
          solicitadoEm: cuponsResgates.criadoEm,
          atualizadoEm: cuponsResgates.emAtualizacao,
        })
        .from(cuponsResgates)
        .where(eq(cuponsResgates.id, resgateId))
        .limit(1)) as unknown as Registro[]
      const resgatePre = resgateLinhas.at(0)
      if (!resgatePre) {
        throw new NotFoundException(`Resgate ${resgateId} não encontrado`)
      }
      // Trava a linha do cupom (mesma ordem de aquisição da st4 — sem deadlock).
      const cupomLinhas = (await tx
        .select({ id: cupons.id, codigo: cupons.codigo })
        .from(cupons)
        .where(eq(cupons.id, Number(resgatePre.cupomId)))
        .for("update")) as unknown as Registro[]
      const cupom = cupomLinhas.at(0)
      if (!cupom) {
        throw new NotFoundException("Cupom não encontrado")
      }
      // RE-LEITURA sob a trava: o estado lido antes do FOR UPDATE pode estar
      // obsoleto (outra transição concluiu enquanto esperávamos a trava).
      const resgateAtual = (await tx
        .select({
          id: cuponsResgates.id,
          cupomId: cuponsResgates.cupomId,
          valorCentavos: cuponsResgates.valorCentavos,
          status: cuponsResgates.status,
          solicitadoEm: cuponsResgates.criadoEm,
          atualizadoEm: cuponsResgates.emAtualizacao,
        })
        .from(cuponsResgates)
        .where(eq(cuponsResgates.id, resgateId))
        .limit(1)) as unknown as Registro[]
      const resgate = resgateAtual.at(0)
      if (!resgate) {
        throw new NotFoundException(`Resgate ${resgateId} não encontrado`)
      }
      const agora = new Date()
      const resultado = await transicao(tx, resgate, cupom, agora)
      return vitrineCupomResgateItemSchema.parse({
        resgateId,
        cupomId: Number(resgate.cupomId),
        codigoCupom: String(cupom.codigo),
        valorCentavos: Number(resgate.valorCentavos),
        status: resultado.status,
        solicitadoEm: paraIso(resgate.solicitadoEm) ?? agora.toISOString(),
        atualizadoEm: agora.toISOString(),
        aprovadoPor: resultado.aprovadoPor,
        comprovanteAssetId: resultado.comprovanteAssetId,
        motivoRecusa: resultado.motivoRecusa,
      })
    })) as VitrineCupomResgateItem
  }

  /** UPDATE condicional por status; devolve `affectedRows` (0 = não aplicado). */
  private async updateCondicional(
    tx: DbLike,
    resgateId: number,
    statusEsperado: "pendente" | "aprovado",
    valores: Record<string, unknown>,
  ): Promise<number> {
    const resultado = (await tx
      .update(cuponsResgates)
      .set(valores)
      .where(
        and(
          eq(cuponsResgates.id, resgateId),
          eq(cuponsResgates.status, statusEsperado),
        ),
      )) as unknown as Array<Record<string, unknown>>
    return Number(resultado[0]?.affectedRows ?? 0)
  }

  /** Linha da fila → contrato strict do item (datas ISO, ids numéricos). */
  private paraItemResgate(linha: Registro): VitrineCupomResgateItem {
    return vitrineCupomResgateItemSchema.parse({
      resgateId: Number(linha.resgateId),
      cupomId: Number(linha.cupomId),
      codigoCupom: String(linha.codigoCupom),
      valorCentavos: Number(linha.valorCentavos),
      status: linha.status,
      solicitadoEm: paraIso(linha.solicitadoEm) ?? new Date(0).toISOString(),
      atualizadoEm: paraIso(linha.atualizadoEm) ?? new Date(0).toISOString(),
      aprovadoPor: linha.aprovadoPor == null ? null : Number(linha.aprovadoPor),
      comprovanteAssetId:
        linha.comprovanteAssetId == null ? null : Number(linha.comprovanteAssetId),
      motivoRecusa: linha.motivoRecusa == null ? null : String(linha.motivoRecusa),
    })
  }
}
