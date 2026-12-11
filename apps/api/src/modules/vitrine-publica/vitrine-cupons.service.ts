/**
 * VitrineCuponsService — motor de cupons no checkout público
 * (tarefa 1269/S2 — C3/C4/R6). Sem HTTP aqui: o controller `POST
 * /vitrine/cupons/validar` delega a `validarPublico`; `VitrinePedidosService`
 * consome `avaliar` (criação com código digitado), `tentarReservarUsoEmTx`
 * (contador derivado dentro da transação), `obterUsoParaCheckout` (snapshot
 * congelado) e `calcularPlano` (descontos mês a mês).
 *
 * Invariantes do motor:
 * - **Normalização**: trim+uppercase via `normalizarCodigoCupom` (shared) —
 *   a busca é SEMPRE pelo código normalizado (coluna `cupons.codigo` já é).
 * - **Contadores derivados**: usos = COUNT(`cupons_usos`) do cupom; nenhum
 *   campo materializado em `cupons` (decisão da modelagem S1).
 * - **Anti-abuso (dois canais)**: e-mail normalizado do comprador == e-mail
 *   do dono em `core.usuarios`, E `pedidos.usuario_id` vinculado ==
 *   `cupons.dono_usuario_id`. O vínculo é lazy, por isso o checkout
 *   revalida (a ligação pode ter aparecido depois da criação).
 * - **Snapshot é a lei do checkout**: expiração/inativação/usos posteriores
 *   jamais alteram um pedido já criado com uso registrado (a revalidação no
 *   checkout é SÓ de identidade — anti-abuso).
 * - **pricing-ssot**: o preço-base vem SEMPRE de `core.planos_produto`
 *   (resolvido por quem chama, via `VitrinePublicaService.
 *   obterPrecosPlanosProduto`); este service só aplica percentuais do
 *   snapshot sobre a base recebida. Nada aqui lê preço da tabela do projeto.
 * - **Arredondamento**: centavos inteiros, `Math.round(base × (100−pct) / 100)`
 *   por componente (setup e cada mês) — nunca sobre o total acumulado.
 */
import { BadRequestException, Inject, Injectable, Logger } from "@nestjs/common"
import { eq } from "drizzle-orm"
import { ZodError } from "zod"
import {
  normalizarCodigoCupom,
  vitrineCupomPlanoPrecosSchema,
  vitrineCupomSnapshotRegrasSchema,
  vitrineCupomValidacaoInputSchema,
  vitrineCupomValidacaoRespostaSchema,
  type VitrineCupomMotivoValidacao,
  type VitrineCupomPlanoPrecos,
  type VitrineCupomSnapshotRegras,
  type VitrineCupomValidacaoInput,
  type VitrineCupomValidacaoResposta,
} from "@biblioteca-global/shared"
import {
  cupons,
  cuponsUsos,
  planos as planosTable,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { usuarios } from "../../../../../database/schema"
import { CORE_DB, type CoreDb } from "../../database/database.module"
import { VitrinePublicaService, ehSlugDeTeste } from "./vitrine-publica.service"

/** Linha de `cupons` como o motor a enxerga (allow-list de campos). */
export interface CupomRegistro {
  id: number
  codigo: string
  donoUsuarioId: number
  descontoSetupPct: number
  descontoMensalidadePct: number
  duracaoMeses: number
  redistributionSetupTipo: "percentual" | "fixo"
  redistributionSetupValor: number
  redistributionMensalidadePct: number
  redistributionMeses: number
  validade: Date | null
  maxUsos: number | null
  status: "ativo" | "inativo"
}

/**
 * Resultado da avaliação de um código para uso em pedido. `valido` traz o
 * registro + o snapshot já congelado (mesmo objeto persistido em
 * `cupons_usos.snapshot_regras`); recusa traz motivo enumerado + mensagem de
 * exibição direta (contrato shared — nunca texto livre fora do mapa).
 */
export type AvaliacaoCupom =
  | { motivo: "valido"; registro: CupomRegistro; snapshot: VitrineCupomSnapshotRegras }
  | { motivo: Exclude<VitrineCupomMotivoValidacao, "valido">; mensagem: string }

/** Base do plano em centavos (core.planos_produto), resolvida por quem chama. */
export interface BasePrecosCentavos {
  setupCentavos: number
  mensalCentavos: number
}

/** Resultado do cálculo mês a mês do plano com descontos do snapshot. */
export interface ResultadoPlanoCupom {
  /** Array validado no contrato shared (persistível em pedidos.plano_precos_meses). */
  plano: VitrineCupomPlanoPrecos
  setupOriginalCentavos: number
  setupEfetivoCentavos: number
  /** Total cobrado AGORA (setup efetivo + mensalidades efetivas da parcela). */
  parcelaCentavos: number
  /** Mesma parcela sem desconto (referência para valor_descontado). */
  parcelaOriginalCentavos: number
  /** parcelaOriginal − parcela efetiva (≥ 0 por construção). */
  descontoTotalCentavos: number
}

/** Uso congelado recuperado para o checkout (snapshot + dono p/ revalidação). */
export interface UsoParaCheckout {
  cupomId: number
  donoUsuarioId: number
  snapshot: VitrineCupomSnapshotRegras
}

/** Mensagens fixas por motivo (enum do contrato — exibição direta no form). */
export const MENSAGENS_RECUSA_CUPOM: Record<
  Exclude<VitrineCupomMotivoValidacao, "valido">,
  string
> = {
  invalido: "Código de cupom desconhecido. Confira o código e tente novamente.",
  inativo: "Este cupom está inativo no momento.",
  expirado: "Este cupom expirou e não pode mais ser utilizado.",
  esgotado: "Este cupom atingiu o limite de usos.",
  auto_cupom: "Não é possível aplicar um cupom do próprio comprador.",
}

export const VITRINE_CUPOM_MENSAGEM_VALIDO =
  "Cupom aplicado: desconto registrado no pedido."

/** Recusada dentro da transação (corrida com esgotamento após avaliação ok). */
export const VITRINE_CUPOM_MENSAGEM_CORRIDA_ESGOTADO =
  "Este cupom atingiu o limite de usos antes da confirmação do pedido."

const normalizarEmail = (valor: string): string => valor.trim().toLowerCase()

@Injectable()
export class VitrineCuponsService {
  private readonly logger = new Logger(VitrineCuponsService.name)

  constructor(
    @Inject(CORE_DB) private readonly coreDb: CoreDb,
    private readonly vitrine: VitrinePublicaService,
  ) {}

  // ==========================================================================
  // Avaliação do código (regras: ativo + validade + usos derivados + anti-abuso)
  // ==========================================================================

  /**
   * Avalia um código digitado. `email` (quando informado) liga o canal de
   * e-mail do anti-abuso; o canal `usuario_id` é do checkout (vínculo lazy).
   * Ordem das recusas: inexistente → inativo → expirado → esgotado →
   * auto-cupom (o que acabar primeiro barra; motivos são enumerados).
   */
  async avaliar(params: { codigo: string; email?: string }): Promise<AvaliacaoCupom> {
    const codigo = normalizarCodigoCupom(params.codigo ?? "")
    if (codigo === "") return this.recusa("invalido")

    const db = await this.vitrine.obterDbProjeto()
    const registro = await this.buscarCupom(db as unknown as TxLike, codigo)
    if (!registro) return this.recusa("invalido")
    if (registro.status !== "ativo") return this.recusa("inativo")
    if (registro.validade !== null && registro.validade.getTime() < Date.now()) {
      return this.recusa("expirado")
    }
    if (registro.maxUsos !== null) {
      // Contador DERIVADO: conta até maxUsos linhas — existência de `maxUsos`
      // registros significa esgotado (sem COUNT materializado).
      const usos = await (db as unknown as TxLike)
        .select({ id: cuponsUsos.id })
        .from(cuponsUsos)
        .where(eq(cuponsUsos.cupomId, registro.id))
        .limit(registro.maxUsos)
      if (usos.length >= Number(registro.maxUsos)) return this.recusa("esgotado")
    }
    if (params.email) {
      const emailDono = await this.emailDoDono(registro.donoUsuarioId)
      if (emailDono !== null && normalizarEmail(emailDono) === normalizarEmail(params.email)) {
        return this.recusa("auto_cupom")
      }
    }
    return { motivo: "valido", registro, snapshot: this.montarSnapshot(registro) }
  }

  private recusa(motivo: Exclude<VitrineCupomMotivoValidacao, "valido">): AvaliacaoCupom {
    return { motivo, mensagem: MENSAGENS_RECUSA_CUPOM[motivo] }
  }

  /** Busca pelo código normalizado (UNIQUE `cupons.codigo`). `tx` permite reuso dentro da transação. */
  private async buscarCupom(tx: TxLike, codigo: string): Promise<CupomRegistro | null> {
    const linhas = await tx
      .select({
        id: cupons.id,
        codigo: cupons.codigo,
        donoUsuarioId: cupons.donoUsuarioId,
        descontoSetupPct: cupons.descontoSetupPct,
        descontoMensalidadePct: cupons.descontoMensalidadePct,
        duracaoMeses: cupons.duracaoMeses,
        redistributionSetupTipo: cupons.redistributionSetupTipo,
        redistributionSetupValor: cupons.redistributionSetupValor,
        redistributionMensalidadePct: cupons.redistributionMensalidadePct,
        redistributionMeses: cupons.redistributionMeses,
        validade: cupons.validade,
        maxUsos: cupons.maxUsos,
        status: cupons.status,
      })
      .from(cupons)
      .where(eq(cupons.codigo, codigo))
      .limit(1)
    const linha = (linhas as unknown as Array<Record<string, unknown>>).at(0)
    if (!linha) return null
    // `datetime` sem `mode` no drizzle MySQL chega como string — normalizado
    // para Date|undefined-a-nulo aqui (única fronteira de leitura da coluna).
    return {
      id: Number(linha.id),
      codigo: String(linha.codigo),
      donoUsuarioId: Number(linha.donoUsuarioId),
      descontoSetupPct: Number(linha.descontoSetupPct),
      descontoMensalidadePct: Number(linha.descontoMensalidadePct),
      duracaoMeses: Number(linha.duracaoMeses),
      redistributionSetupTipo:
        linha.redistributionSetupTipo === "fixo" ? "fixo" : "percentual",
      redistributionSetupValor: Number(linha.redistributionSetupValor),
      redistributionMensalidadePct: Number(linha.redistributionMensalidadePct),
      redistributionMeses: Number(linha.redistributionMeses),
      validade: this.normalizarData(linha.validade),
      maxUsos: linha.maxUsos === null || linha.maxUsos === undefined ? null : Number(linha.maxUsos),
      status: linha.status === "inativo" ? "inativo" : "ativo",
    }
  }

  /** Date|ISO/datetime-string → Date|null (NaN/ausente = null). */
  private normalizarData(valor: unknown): Date | null {
    if (valor instanceof Date) return Number.isNaN(valor.getTime()) ? null : valor
    if (typeof valor === "string" && valor !== "") {
      const data = new Date(valor.replace(" ", "T"))
      return Number.isNaN(data.getTime()) ? null : data
    }
    return null
  }

  /** E-mail do dono em `core.usuarios` (canal de e-mail do anti-abuso). */
  private async emailDoDono(donoUsuarioId: number): Promise<string | null> {
    const linhas = await this.coreDb
      .select({ email: usuarios.email })
      .from(usuarios)
      .where(eq(usuarios.id, donoUsuarioId))
      .limit(1)
    const email = (linhas.at(0) as { email: string | null } | undefined)?.email
    return typeof email === "string" && email !== "" ? email : null
  }

  /** Snapshot congelado das regras vigentes (contrato shared strict). */
  private montarSnapshot(registro: CupomRegistro): VitrineCupomSnapshotRegras {
    return vitrineCupomSnapshotRegrasSchema.parse({
      codigo: registro.codigo,
      descontoSetupPct: registro.descontoSetupPct,
      descontoMensalidadePct: registro.descontoMensalidadePct,
      duracaoMeses: registro.duracaoMeses,
      redistributionSetupTipo: registro.redistributionSetupTipo,
      redistributionSetupValor: registro.redistributionSetupValor,
      redistributionMensalidadePct: registro.redistributionMensalidadePct,
      redistributionMeses: registro.redistributionMeses,
      validade: registro.validade instanceof Date ? registro.validade.toISOString() : null,
      maxUsos: registro.maxUsos,
      capturadoEm: new Date().toISOString(),
    })
  }

  // ==========================================================================
  // Registro do uso na criação do pedido (contador derivado sem over-use)
  // ==========================================================================

  /**
   * Reserva o uso DENTRO da transação de criação do pedido: tranca a linha do
   * cupom (`FOR UPDATE`) e reconta usos derivados — `false` = corrida (cupom
   * sumiu ou esgotou entre a avaliação e a transação), e a chamada então cria
   * o pedido SEM desconto (nunca se bloqueia a compra). A INSERT de
   * `cupons_usos` é feita em seguida por `registrarUsoNoPedido`, no MESMO tx,
   * quando o id do pedido já existe; `UNIQUE cupons_usos.pedido_id` garante um
   * uso por pedido.
   */
  async tentarReservarUsoEmTx(
    tx: unknown,
    params: {
      registro: CupomRegistro
      snapshot: VitrineCupomSnapshotRegras
      valorDescontadoPrevistoCentavos: number
    },
  ): Promise<boolean> {
    const txDb = tx as TxLike
    const travadas = await txDb
      .select({ id: cupons.id })
      .from(cupons)
      .where(eq(cupons.id, params.registro.id))
      .limit(1)
      .for("update")
    if ((travadas as unknown as unknown[]).length === 0) return false
    if (params.registro.maxUsos !== null) {
      const usos = await txDb
        .select({ id: cuponsUsos.id })
        .from(cuponsUsos)
        .where(eq(cuponsUsos.cupomId, params.registro.id))
        .limit(params.registro.maxUsos)
      if ((usos as unknown as unknown[]).length >= Number(params.registro.maxUsos)) return false
    }
    return true
  }

  /**
   * INSERT definitiva de `cupons_usos` já com o `pedidoId` retornado pelo
   * insert do pedido (mesma transação). Mantida separada de
   * `tentarReservarUsoEmTx` porque o id do pedido nasce durante a transação.
   */
  async registrarUsoNoPedido(
    tx: unknown,
    params: {
      cupomId: number
      pedidoId: number
      snapshot: VitrineCupomSnapshotRegras
      valorDescontadoPrevistoCentavos: number
    },
  ): Promise<void> {
    await (tx as TxLike).insert(cuponsUsos).values({
      cupomId: params.cupomId,
      pedidoId: params.pedidoId,
      valorDescontadoCentavos: params.valorDescontadoPrevistoCentavos,
      snapshotRegras: params.snapshot,
    })
  }

  // ==========================================================================
  // Checkout — snapshot congelado + revalidação anti-abuso (vínculo lazy)
  // ==========================================================================

  /**
   * Uso do pedido para o checkout: `cupons_usos` por `pedido_id` (Unique) +
   * `cupons` vivo para o dono atual (canal usuario_id da revalidação).
   * `null` = sem uso ou snapshot ilegível (anomalia registrada em log — o
   * checkout então segue o fluxo legado de preço cheio, nunca trava a
   * compra por dado inconsistente).
   */
  async obterUsoParaCheckout(db: unknown, pedidoId: number): Promise<UsoParaCheckout | null> {
    const linhas = await (db as TxLike)
      .select({
        snapshotRegras: cuponsUsos.snapshotRegras,
        cupomId: cuponsUsos.cupomId,
        donoUsuarioId: cupons.donoUsuarioId,
      })
      .from(cuponsUsos)
      .innerJoin(cupons, eq(cupons.id, cuponsUsos.cupomId))
      .where(eq(cuponsUsos.pedidoId, pedidoId))
      .limit(1)
    const linha = linhas.at(0) as
      | { snapshotRegras: unknown; cupomId: unknown; donoUsuarioId: unknown }
      | undefined
    if (!linha) return null
    const parse = vitrineCupomSnapshotRegrasSchema.safeParse(linha.snapshotRegras)
    if (!parse.success) {
      this.logger.error(
        `Pedido ${pedidoId}: snapshot_regras do cupom ${String(linha.cupomId)} fora do contrato — checkout segue sem desconto.`,
      )
      return null
    }
    return {
      cupomId: Number(linha.cupomId),
      donoUsuarioId: Number(linha.donoUsuarioId),
      snapshot: parse.data,
    }
  }

  /**
   * Revalidação anti-abuso no checkout (vínculo `usuario_id` é lazy — pode
   * ter aparecido entre a criação e o checkout). Canal usuario_id SEMPRE;
   * canal e-mail recai sobre o dono atual. `true` = auto-cupom (recusa com a
   * mensagem enumerada do contrato).
   */
  async revalidarAntiAbuso(params: {
    donoUsuarioId: number
    pedidoUsuarioId: number | null
    pedidoEmail: string
  }): Promise<{ recusado: true; mensagem: string } | null> {
    if (params.pedidoUsuarioId !== null && params.pedidoUsuarioId === params.donoUsuarioId) {
      return { recusado: true, mensagem: MENSAGENS_RECUSA_CUPOM.auto_cupom }
    }
    const emailDono = await this.emailDoDono(params.donoUsuarioId)
    if (
      emailDono !== null &&
      normalizarEmail(emailDono) === normalizarEmail(params.pedidoEmail)
    ) {
      return { recusado: true, mensagem: MENSAGENS_RECUSA_CUPOM.auto_cupom }
    }
    return null
  }

  // ==========================================================================
  // Cálculo do plano de preços (mês a mês, C4) — centavos inteiros
  // ==========================================================================

  /**
   * Aplica o snapshot sobre a base (core.planos_produto):
   * - setup_efetivo = round(setup × (1 − pct_setup/100));
   * - mês m: pct = descontoMensalidadePct se m ≤ duracaoMeses, senão 0
   *   (ex.: 50% por 6 meses = 6×cheio + 6×metade no anual);
   * - parcela (o que é cobrado AGORA): anual = setup_efetivo + Σ meses
   *   1..12; mensal = setup_efetivo + mês 1 efetivo;
   * - plano persistido: N = 12 (anual) ou N = duracaoMeses (mensal) — o
   *   contrato shared (strict + contínuo a partir de 1) valida na saída.
   */
  calcularPlano(params: {
    base: BasePrecosCentavos
    ciclo: "mensal" | "anual"
    snapshot: VitrineCupomSnapshotRegras
  }): ResultadoPlanoCupom {
    const { base, ciclo, snapshot } = params
    const setupOriginal = Math.max(0, Math.round(base.setupCentavos))
    const mensalOriginal = Math.max(0, Math.round(base.mensalCentavos))
    const setupEfetivo = aplicarPercentual(setupOriginal, snapshot.descontoSetupPct)
    const mesesPlano = ciclo === "anual" ? 12 : Math.max(1, snapshot.duracaoMeses)

    const plano: VitrineCupomPlanoPrecos = []
    for (let mes = 1; mes <= mesesPlano; mes++) {
      const pct = mes <= snapshot.duracaoMeses ? snapshot.descontoMensalidadePct : 0
      const valor = aplicarPercentual(mensalOriginal, pct)
      plano.push({
        mes,
        valorOriginalCentavos: mensalOriginal,
        descontoPct: pct,
        valorCentavos: valor,
      })
    }

    // Parcela de AGORA: anual cobra o ano inteiro (Σ 1..12); mensal cobra só
    // o mês 1 (o resto do plano registrado é da tarefa de recorrência).
    const mesesNaParcela = ciclo === "anual" ? mesesPlano : 1
    const originalParcela = setupOriginal + mensalOriginal * mesesNaParcela
    const efetivoParcela =
      setupEfetivo + plano.slice(0, mesesNaParcela).reduce((acc, m) => acc + m.valorCentavos, 0)

    return {
      plano: vitrineCupomPlanoPrecosSchema.parse(plano),
      setupOriginalCentavos: setupOriginal,
      setupEfetivoCentavos: setupEfetivo,
      parcelaCentavos: efetivoParcela,
      parcelaOriginalCentavos: originalParcela,
      descontoTotalCentavos: originalParcela - efetivoParcela,
    }
  }

  // ==========================================================================
  // Endpoint público de validação (preview do formulário — C3)
  // ==========================================================================

  /**
   * `POST /vitrine/cupons/validar`: valida o código e devolve o preview
   * (descontos, duração e — com `plano`+`ciclo` na entrada — o total
   * resultante). Nunca lança por cupom inválido: responde `valido=false` com
   * motivo enumerado; o formulário segue sem cupom. Só 400 é entrada fora do
   * contrato.
   */
  async validarPublico(inputBruto: unknown): Promise<VitrineCupomValidacaoResposta> {
    const entrada = this.parseInput(inputBruto)
    const avaliacao = await this.avaliar({
      codigo: entrada.codigo,
      ...(entrada.email ? { email: entrada.email } : {}),
    })

    if (avaliacao.motivo !== "valido") {
      return vitrineCupomValidacaoRespostaSchema.parse({
        valido: false,
        motivo: avaliacao.motivo,
        mensagem: avaliacao.mensagem,
        descontoSetupPct: null,
        descontoMensalidadePct: null,
        duracaoMeses: null,
      })
    }

    const base: VitrineCupomValidacaoResposta = {
      valido: true,
      motivo: "valido",
      mensagem: VITRINE_CUPOM_MENSAGEM_VALIDO,
      descontoSetupPct: avaliacao.registro.descontoSetupPct,
      descontoMensalidadePct: avaliacao.registro.descontoMensalidadePct,
      duracaoMeses: avaliacao.registro.duracaoMeses,
    }
    // Preview monetário só com contexto de plano/ciclo (mesma resolução de
    // preço do criar: nome → planos.ativo → plano_produto_slug → core).
    if (!entrada.plano || !entrada.ciclo) {
      return vitrineCupomValidacaoRespostaSchema.parse(base)
    }
    const resultado = await this.previewTotal({
      planoNome: entrada.plano,
      ciclo: entrada.ciclo,
      snapshot: avaliacao.snapshot,
    })
    return vitrineCupomValidacaoRespostaSchema.parse({ ...base, ...resultado })
  }

  /**
   * Resolve a base em core.planos_produto (pricing-ssot; slug de teste nunca
   * vira preço) e aplica o snapshot. Sem vínculo/preço válido: preview com
   * campos `null` (motivo continua valido — o total aparece quando o plano
   * resolve, igual ao card público).
   */
  private async previewTotal(params: {
    planoNome: string
    ciclo: "mensal" | "anual"
    snapshot: VitrineCupomSnapshotRegras
  }): Promise<Pick<
    VitrineCupomValidacaoResposta,
    | "precoSetupCentavos"
    | "precoMensalCentavos"
    | "totalOriginalCentavos"
    | "totalComDescontoCentavos"
    | "descontoTotalCentavos"
    | "planoPrecos"
  >> {
    const semPreview = {
      precoSetupCentavos: null,
      precoMensalCentavos: null,
      totalOriginalCentavos: null,
      totalComDescontoCentavos: null,
      descontoTotalCentavos: null,
      planoPrecos: null,
    }
    const db = await this.vitrine.obterDbProjeto()
    const plano = (
      await (db as unknown as TxLike)
        .select({
          planoProdutoSlug: planosTable.planoProdutoSlug,
        })
        .from(planosTable)
        .where(
          // eq simples já basta: o lookup de criação usa nome+ativo; aqui a
          // inexistência apenas cancela o preview (não bloqueia nada).
          eq(planosTable.nome, params.planoNome),
        )
        .limit(1)
    ).at(0) as { planoProdutoSlug: unknown } | undefined

    const slug =
      typeof plano?.planoProdutoSlug === "string" && plano.planoProdutoSlug !== ""
        ? plano.planoProdutoSlug
        : null
    if (slug === null || ehSlugDeTeste(slug)) return semPreview
    const preco = (await this.vitrine.obterPrecosPlanosProduto([slug])).get(slug)
    if (!preco || !preco.ativo || !Number.isFinite(preco.precoCentavos)) return semPreview

    const calculo = this.calcularPlano({
      base: { setupCentavos: preco.setupCentavos ?? 0, mensalCentavos: preco.precoCentavos },
      ciclo: params.ciclo,
      snapshot: params.snapshot,
    })
    return {
      precoSetupCentavos: calculo.setupOriginalCentavos,
      precoMensalCentavos: calculo.plano[0]?.valorOriginalCentavos ?? 0,
      totalOriginalCentavos: calculo.parcelaOriginalCentavos,
      totalComDescontoCentavos: calculo.parcelaCentavos,
      descontoTotalCentavos: calculo.descontoTotalCentavos,
      planoPrecos: calculo.plano,
    }
  }

  /** Erro de entrada do preview (formato) — 400 com a primeira mensagem. */
  private parseInput(inputBruto: unknown): VitrineCupomValidacaoInput {
    try {
      return vitrineCupomValidacaoInputSchema.parse(inputBruto)
    } catch (erro) {
      if (erro instanceof ZodError) {
        throw new BadRequestException(erro.issues.at(0)?.message ?? "Entrada inválida")
      }
      throw erro
    }
  }
}

/**
 * Subconjunto da superfície drizzle que o motor usa (select/insert encadeados
 * com where/limit/for) — tipagem local mínima porque o `tx` da transação do
 * pedido chega como `unknown` (mesmo padrão de `VitrinePedidosService.criar`).
 */
interface TxLike {
  select: (proj: Record<string, unknown>) => {
    from: (tabela: unknown) => {
      innerJoin: (
        tabela: unknown,
        cond: unknown,
      ) => {
        where: (cond: unknown) => {
          limit: (n: number) => ThenableRows
        }
      }
      where: (cond: unknown) => {
        limit: (n: number) => ThenableRows
      }
    }
  }
  insert: (tabela: unknown) => { values: (linha: unknown) => Promise<unknown> }
}

/** Query drizzle: awaitável (thenable) e encadeável em `.for("update")`. */
interface ThenableRows extends PromiseLike<unknown[]> {
  for: (modo: "update") => Promise<unknown[]>
}

/** round(base × (100 − pct) / 100) em centavos inteiros (0 ≤ pct ≤ 100). */
function aplicarPercentual(centavos: number, pct: number): number {
  return Math.round((centavos * (100 - pct)) / 100)
}
