/**
 * VitrineCuponsCreditoService — ledger de créditos ao dono do cupom
 * (tarefa 1269/S3 — C5/C6). Regras vigentes:
 *
 * - **Saldo SEMPRE derivado** de `cupons_creditos`/`cupons_resgates`: nenhuma
 *   coluna mutável de saldo existe ou é tocada aqui. As linhas do ledger são
 *   a única fonte (decisão da modelagem S1).
 * - **Base de cálculo = receita EFETIVA** após descontos (interpretação
 *   registrada de "redistribuição de receita", não reabrir): cupom 100% não
 *   gera crédito sobre valor não pago; `redistribution_setup` fixo é limitado
 *   ao setup efetivamente pago (min); percentual incide sobre o valor pago.
 * - **Vesting**: `liberado_em = data da venda + VITRINE_CUPOM_VESTING_DIAS`
 *   (env lida POR CHAMADA via EnvService — RF-22; default 30; inválida/vazia
 *   lança erro NOMEANDO a variável).
 * - **Idempotência**: geração pré-verifica lançamento existente por
 *   (pedido, tipo, mês) QUALQUER status (inclusive cancelado) — estorno
 *   jamais é regerado; o gancho do webhook roda só na primeira transição
 *   (UPDATE condicional de `marcarPedidoPago` é o guard estrutural).
 * - **Estorno/cancelamento**: UPDATE condicional `status='ativo'` →
 *   `'cancelado'` com motivo (redelivery afeta 0 linhas). Cancela lançamentos
 *   mesmo já liberados (a receita deixou de existir), mas resgates pagos NÃO
 *   são revertidos automaticamente (ajuste manual do admin — decisão). Pedido
 *   estornado não gera novos créditos (pré-checagem de linha cancelada).
 * - **Valores nunca inventados**: sem base resolvível (pricing-ssot ausente)
 *   o lançamento correspondente é pulado com log de erro — mesmo doutrinal de
 *   `registrarRenovacaoAssinatura` (S5).
 *
 * Sem HTTP aqui: o controller admin de estorno delega a
 * `estornarPedidoPorAdmin`; `VitrinePedidosService` chama
 * `gerarCreditosPrimeiraVenda` nos dois caminhos de primeira transição paga
 * (webhook PSP e parcela-zero por cupom). `gerarCreditosRenovacao` fica
 * documentada e pronta para a tarefa de recorrência — SEM job/timer nesta
 * base. `obterSaldoCupom`/`listarExtratoCupom` são as leituras reutilizáveis
 * das subtarefas 4 (área do dono) e 5 (tela administrativa).
 */
import { BadRequestException, Injectable, Logger, NotFoundException } from "@nestjs/common"
import { and, eq } from "drizzle-orm"
import { z } from "zod"
import {
  vitrineCupomExtratoItemSchema,
  vitrineCupomPlanoPrecosSchema,
  vitrineCupomSaldoSchema,
  type VitrineCupomCreditoTipo,
  type VitrineCupomExtratoItem,
  type VitrineCupomSaldo,
} from "@biblioteca-global/shared"
import {
  cupons,
  cuponsCreditos,
  cuponsResgates,
  pedidos,
  planos as planosTable,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { EnvService } from "../../config/env.service"
import {
  VitrinePublicaService,
  ehSlugDeTeste,
} from "./vitrine-publica.service"
import {
  VitrineCuponsService,
  type BasePrecosCentavos,
} from "./vitrine-cupons.service"

/** Status da geração — trilha para log/teste (nunca persistido). */
export type StatusGeracaoCreditos =
  | "gerado"
  | "sem-cupom"
  | "sem-receita-efetiva"
  | "ja-lancado"
  | "estornado"
  | "pedido-inexistente"

export interface ResultadoGeracaoCreditos {
  status: StatusGeracaoCreditos
  /** Linhas realmente inseridas nesta chamada (idempotência ⇒ []). */
  insertidos: Array<{
    tipo: VitrineCupomCreditoTipo
    mesReferencia: number | null
    valorCentavos: number
  }>
}

export interface ResultadoEstorno {
  cancelados: number
}

/** Corpo do estorno administrativo (contrato local — st5 consome). */
const corpoEstornoSchema = z
  .object({
    motivo: z
      .string()
      .trim()
      .min(1, "motivo deve ter ao menos 1 caractere")
      .max(200, "motivo deve ter no máximo 200 caracteres")
      .optional(),
  })
  .strict()

/** Linha de `cupons_creditos` como a derivação a enxerga. */
interface LinhaCredito {
  id: number
  valorCentavos: number
  liberadoEm: string | Date | null
  status: string
}

/** Linha de `cupons_resgates` para a derivação de saldo. */
interface LinhaResgate {
  id: number
  valorCentavos: number
  status: string
}

/** Cast de conexão: mesma abordagem `TxLike` do motor de cupons (S2). */
interface Filtro<T> extends PromiseLike<T[]> {
  limit: (n: number) => PromiseLike<T[]>
}
interface DbLike {
  select: (proj: Record<string, unknown>) => {
    from: (tabela: unknown) => {
      innerJoin: (tabela: unknown, on: unknown) => {
        where: (cond: unknown) => Filtro<Record<string, unknown>>
      }
      where: (cond: unknown) => Filtro<Record<string, unknown>>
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
}

/** `round(base × pct / 100)` em centavos inteiros (0 ≤ pct ≤ 100). */
function arredondarPercentual(centavos: number, pct: number): number {
  return Math.round((centavos * pct) / 100)
}

/** Date + N dias calendar-safe (mês com mesma hora; DST não desloca dia). */
function somarDias(data: Date, dias: number): Date {
  const resultado = new Date(data.getTime())
  resultado.setDate(resultado.getDate() + dias)
  return resultado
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

/** Inteiro ≥ 0 defensivo (JSON persistido pode ter qualquer coisa). */
function centavosValidos(valor: unknown): number | null {
  const numero = Number(valor)
  return Number.isInteger(numero) && numero >= 0 ? numero : null
}

@Injectable()
export class VitrineCuponsCreditoService {
  private readonly logger = new Logger(VitrineCuponsCreditoService.name)

  constructor(
    private readonly vitrine: VitrinePublicaService,
    private readonly env: EnvService,
    private readonly cupons: VitrineCuponsService,
  ) {}

  // ==========================================================================
  // (1)+(2) Geração na primeira transição paga (webhook e parcela-zero)
  // ==========================================================================

  /**
   * Lançamentos `origem='venda'` de um pedido fechado com cupom:
   * - `tipo='setup'`: percentual ⇒ `pct × setup_efetivo_pago`; fixo ⇒
   *   `min(valor_fixo, setup_efetivo_pago)` — nunca acima do pago;
   * - `tipo='mensalidade'`, `mes_referencia=1`: `pct × valor efetivo do mês 1`,
   *   lido de `pedidos.plano_precos_meses` (registro C4 é o valor que o
   *   comprador de fato paga); fallback recomposição pelo motor S2.
   *
   * Chamar apenas na PRIMEIRA transição paga — o guard estrutural é o UPDATE
   * condicional do chamador; ainda assim a função é idempotente (pré-verifica
   * lançamento existente por pedido+tipo+mês, qualquer status: linha
   * cancelada por estorno BLOQUEIA regeração).
   *
   * @param params.pedidoId pedido recém-pago (com ou sem cupom — sem uso
   *   registrado é no-op `sem-cupom`).
   * @param params.dataVenda data da venda para o vesting (webhook passa
   *   `dateApproved` reconfirmado pelo PSP; default = agora).
   * @param params.db transação/conexão do projeto; default `obterDbProjeto()`.
   */
  async gerarCreditosPrimeiraVenda(params: {
    pedidoId: number
    dataVenda?: Date
    db?: unknown
  }): Promise<ResultadoGeracaoCreditos> {
    const db = (params.db as DbLike | undefined) ?? ((await this.vitrine.obterDbProjeto()) as unknown as DbLike)
    const vazio: ResultadoGeracaoCreditos = { status: "gerado", insertidos: [] }

    const uso = await this.cupons.obterUsoParaCheckout(db as unknown, params.pedidoId)
    if (!uso) return { status: "sem-cupom", insertidos: [] }
    if (await this.pedidoEstornado(db, params.pedidoId)) {
      this.logger.warn(
        `Pedido ${params.pedidoId} estornado — nenhum crédito de cupom é gerado (C5).`,
      )
      return { status: "estornado", insertidos: [] }
    }
    const pedido = await this.lerPedidoComPlano(db, params.pedidoId)
    if (!pedido) return { status: "pedido-inexistente", insertidos: [] }

    // Vesting lido por chamada (RF-22). Env inválida LANÇA nomeando a
    // variável — o chamador (gancho do webhook/checkout) isola e loga.
    const liberadoEm = somarDias(
      params.dataVenda ?? new Date(),
      this.env.vitrineCupomVestingDias,
    )

    const plano = this.lerPlanoPersistido(pedido.planoPrecosMeses)
    const base = await this.lerBaseCore(pedido.planoProdutoSlug)
    // setup_efetivo vem do motor S2 sobre a base pricing-ssot (mesma
    // composição do valor cobrado). Sem base resolvível não há como saber o
    // que foi pago — lançamento setup é pulado com erro (nunca inventado).
    const resultado = base
      ? this.cupons.calcularPlano({
          base,
          ciclo: pedido.ciclo,
          snapshot: uso.snapshot,
        })
      : null

    const insertidos: ResultadoGeracaoCreditos["insertidos"] = []

    // --- lançamento setup (ganho único por venda) --------------------------
    if (resultado) {
      const setupEfetivo = resultado.setupEfetivoCentavos
      const valor =
        uso.snapshot.redistributionSetupTipo === "fixo"
          ? Math.min(uso.snapshot.redistributionSetupValor, setupEfetivo)
          : arredondarPercentual(setupEfetivo, uso.snapshot.redistributionSetupValor)
      if (valor > 0 && !(await this.existeLancamento(db, params.pedidoId, "setup", null))) {
        await this.inserirCredito(db, {
          cupomId: uso.cupomId,
          pedidoId: params.pedidoId,
          tipo: "setup",
          mesReferencia: null,
          valorCentavos: valor,
          liberadoEm,
          origem: "venda",
        })
        insertidos.push({ tipo: "setup", mesReferencia: null, valorCentavos: valor })
      }
    } else {
      this.logger.error(
        `Pedido ${params.pedidoId}: base pricing-ssot não resolvida para o cupom — crédito de setup NÃO gerado (sem inventar valor; recuperação humana).`,
      )
    }

    // --- lançamento 1ª mensalidade -----------------------------------------
    const valorMes1 =
      plano?.[0]?.valorCentavos ?? resultado?.plano[0]?.valorCentavos ?? null
    if (valorMes1 != null) {
      const valor = arredondarPercentual(
        valorMes1,
        uso.snapshot.redistributionMensalidadePct,
      )
      if (valor > 0 && !(await this.existeLancamento(db, params.pedidoId, "mensalidade", 1))) {
        await this.inserirCredito(db, {
          cupomId: uso.cupomId,
          pedidoId: params.pedidoId,
          tipo: "mensalidade",
          mesReferencia: 1,
          valorCentavos: valor,
          liberadoEm,
          origem: "venda",
        })
        insertidos.push({ tipo: "mensalidade", mesReferencia: 1, valorCentavos: valor })
      }
    }

    if (insertidos.length === 0) {
      // Cupom 100%/parcela zero ⇒ receita efetiva 0 ⇒ crédito zero
      // (interpretação registrada da decisão — testada, não reabrir).
      const algumExiste =
        (await this.existeLancamento(db, params.pedidoId, "setup", null)) ||
        (await this.existeLancamento(db, params.pedidoId, "mensalidade", 1))
      return algumExiste
        ? { ...vazio, status: "ja-lancado" }
        : { ...vazio, status: "sem-receita-efetiva" }
    }
    this.logger.log(
      `Cupom ${uso.cupomId}: ${insertidos.length} lançamento(s) de crédito ao dono gerados para o pedido ${params.pedidoId} (liberam em ${liberadoEm.toISOString()}).`,
    )
    return { ...vazio, status: "gerado", insertidos }
  }

  // ==========================================================================
  // (3) Gancho de renovação — pronta para a tarefa de recorrência
  // ==========================================================================

  /**
   * Crédito mensal de renovação (C5 "renovações futuras"), para a tarefa de
   * pagamento recorrente chamar no lançamento aprovado de cada ciclo:
   * - só gera quando `mes <= snapshot.redistributionMeses` (contados do uso,
   *   independentemente da vigência do desconto);
   * - base = **valor efetivo do mês** em `pedidos.plano_precos_meses`; mês
   *   além do plano registrado (desconto expirado) recai no valor ORIGINAL do
   *   próprio plano, e na ausência dele na base mensal do core — nunca em
   *   valor inventado;
   * - idempotente por (pedido, mês, tipo): lançamento existente — de QUALQUER
   *   origem/status, inclusive `venda` mês 1 — bloqueia duplicidade;
   * - pedido estornado não gera crédito novo;
   * - `liberado_em = dataRenovacao + VITRINE_CUPOM_VESTING_DIAS`.
   *
   * SEM job/timer/agendamento nesta tarefa (a recorrência não existe na
   * base) — este é o ponto de entrada documentado para ela.
   */
  async gerarCreditosRenovacao(
    pedidoId: number,
    mes: number,
    params: { dataRenovacao?: Date; db?: unknown } = {},
  ): Promise<ResultadoGeracaoCreditos> {
    if (!Number.isInteger(mes) || mes < 1) {
      throw new Error(
        `gerarCreditosRenovacao: mes deve ser inteiro >= 1 (recebido ${String(mes)})`,
      )
    }
    const db = (params.db as DbLike | undefined) ?? ((await this.vitrine.obterDbProjeto()) as unknown as DbLike)

    const uso = await this.cupons.obterUsoParaCheckout(db as unknown, pedidoId)
    if (!uso) return { status: "sem-cupom", insertidos: [] }
    if (await this.pedidoEstornado(db, pedidoId)) {
      return { status: "estornado", insertidos: [] }
    }
    if (mes > uso.snapshot.redistributionMeses) {
      return { status: "sem-receita-efetiva", insertidos: [] }
    }
    if (await this.existeLancamento(db, pedidoId, "mensalidade", mes)) {
      return { status: "ja-lancado", insertidos: [] }
    }

    const pedido = await this.lerPedidoComPlano(db, pedidoId)
    if (!pedido) return { status: "pedido-inexistente", insertidos: [] }

    const plano = this.lerPlanoPersistido(pedido.planoPrecosMeses)
    let valorEfetivoMes: number | null =
      plano?.find((m) => m.mes === mes)?.valorCentavos ?? null
    if (valorEfetivoMes == null) {
      // Mês além do plano registrado: desconto expirou ⇒ valor cheio. A
      // referência de cheio é o `valorOriginalCentavos` do próprio plano;
      // sem plano, a base mensal do core (pricing-ssot). Nada inventado.
      valorEfetivoMes = plano?.[0]?.valorOriginalCentavos ?? null
      if (valorEfetivoMes == null) {
        const base = await this.lerBaseCore(pedido.planoProdutoSlug)
        valorEfetivoMes = base ? Math.max(0, Math.round(base.mensalCentavos)) : null
      }
    }
    if (valorEfetivoMes == null) {
      this.logger.error(
        `Pedido ${pedidoId}: sem base efetiva para a renovação do mês ${mes} — crédito NÃO gerado (nunca inventar valor).`,
      )
      return { status: "sem-receita-efetiva", insertidos: [] }
    }

    const valor = arredondarPercentual(
      valorEfetivoMes,
      uso.snapshot.redistributionMensalidadePct,
    )
    if (valor <= 0) return { status: "sem-receita-efetiva", insertidos: [] }

    const liberadoEm = somarDias(
      params.dataRenovacao ?? new Date(),
      this.env.vitrineCupomVestingDias,
    )
    await this.inserirCredito(db, {
      cupomId: uso.cupomId,
      pedidoId,
      tipo: "mensalidade",
      mesReferencia: mes,
      valorCentavos: valor,
      liberadoEm,
      origem: "renovacao",
    })
    return {
      status: "gerado",
      insertidos: [{ tipo: "mensalidade", mesReferencia: mes, valorCentavos: valor }],
    }
  }

  // ==========================================================================
  // (5) Estorno/cancelamento
  // ==========================================================================

  /**
   * Cancela TODOS os lançamentos ativos do pedido (venda e renovações) com
   * UPDATE condicional `status='ativo'` — redelivery/webhook duplicado afeta
   * 0 linhas (idempotência estrutural; o ledger registra, nunca apaga).
   *
   * Decisão registrada: lançamento já LIBERADO também é cancelado (a receita
   * deixou de existir); resgates pagos NÃO são revertidos automaticamente —
   * ajuste manual do admin fora deste método (nada aqui toca
   * `cupons_resgates`). Linhas de resgate pendente/aprovado continuam
   * debitando o saldo derivado até o admin tratá-las.
   */
  async estornarCreditosPedido(params: {
    pedidoId: number
    motivo: string
    db?: unknown
  }): Promise<ResultadoEstorno> {
    const db = (params.db as DbLike | undefined) ?? ((await this.vitrine.obterDbProjeto()) as unknown as DbLike)
    const motivoFinal = String(params.motivo).slice(0, 255)
    const resultado = await db
      .update(cuponsCreditos)
      .set({ status: "cancelado", motivoCancelamento: motivoFinal })
      .where(
        and(
          eq(cuponsCreditos.pedidoId, params.pedidoId),
          eq(cuponsCreditos.status, "ativo"),
        ),
      )
    const cancelados = Number(
      (
        (await Promise.resolve(resultado)) as unknown as Array<
          { affectedRows?: number } | number
        >
      )
        .map((linha) =>
          typeof linha === "object" && linha !== null
            ? Number((linha as { affectedRows?: number }).affectedRows ?? 0)
            : Number(linha ?? 0),
        )
        .reduce((acc, n) => acc + n, 0),
    )
    return { cancelados }
  }

  /**
   * Estorno disparado pelo endpoint admin (`POST /vitrine/admin/pedidos/:id/
   * estorno`). Identidade do operador vem do TOKEN (nunca do payload); o
   * corpo é opcional e strict (`{ motivo? }`). Pedido inexistente ⇒ 404.
   */
  async estornarPedidoPorAdmin(params: {
    pedidoIdBruto: string
    corpoBruto: unknown
    operadorId: number
  }): Promise<{ ok: true; pedidoId: number; cancelados: number; motivo: string }> {
    if (!/^\d+$/.test(params.pedidoIdBruto) || Number(params.pedidoIdBruto) < 1) {
      throw new NotFoundException("Pedido não encontrado.")
    }
    const pedidoId = Number(params.pedidoIdBruto)
    const parsed = corpoEstornoSchema.safeParse(params.corpoBruto ?? {})
    if (!parsed.success) {
      throw new BadRequestException(
        `Corpo de estorno inválido: ${parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "payload"}: ${issue.message}`)
          .join("; ")}`,
      )
    }
    const db = (await this.vitrine.obterDbProjeto()) as unknown as DbLike
    const existe = await db
      .select({ id: pedidos.id })
      .from(pedidos)
      .where(eq(pedidos.id, pedidoId))
      .limit(1)
    if (!existe.at(0)) {
      throw new NotFoundException("Pedido não encontrado.")
    }
    const motivo = `${parsed.data.motivo ?? "Estorno registrado pelo painel administrativo"} (admin usuário ${params.operadorId})`
    const { cancelados } = await this.estornarCreditosPedido({ pedidoId, motivo, db })
    this.logger.log(
      `Estorno admin: pedido ${pedidoId} por usuário ${params.operadorId} — ${cancelados} crédito(s) cancelado(s).`,
    )
    return { ok: true, pedidoId, cancelados, motivo }
  }

  // ==========================================================================
  // (4) Leitura derivada — saldo/extrato reutilizáveis por st4/st5
  // ==========================================================================

  /**
   * Saldo SEMPRE derivado (C5/C6) de créditos ATIVOS e resgates:
   * - disponível = Σ ativos com `liberado_em <= agora` − Σ resgates
   *   {pendente,aprovado,pago};
   * - total = Σ ativos (liberados ou não) − os MESMOS resgates;
   * - aVencer = Σ ativos ainda não liberados (a previsão por data sai de
   *   `listarPrevisaoLiberacao`);
   * - resgate `recusado` NÃO debita (jamais entra na subtração).
   *
   * Clamp a 0: o contrato é nonnegative; disponível menor que zero indicaria
   * resgate acima do liberado (bloqueado na solicitação pelas telas) e é
   * reportado como 0 aqui, com os valores brutos logados para auditoria.
   * Retorna `null` quando o cupom não existe (a tela decide o erro).
   *
   * `excluirResgateId` (st5 — recheck da aprovação): computa o saldo COMO SE
   * o resgate informado não existisse (nem debita nem soma em pendentes).
   * Necessário porque a fórmula já debita resgates `pendente`: na aprovação
   * o próprio resgate ainda é pendente e o recheck «valor ≤ disponível» sem
   * exclusão contaria o valor duas vezes. Ausente = comportamento legado
   * byte-idêntico.
   */
  async obterSaldoCupom(
    cupomId: number,
    params: { agora?: Date; db?: unknown; excluirResgateId?: number } = {},
  ): Promise<VitrineCupomSaldo | null> {
    const db = (params.db as DbLike | undefined) ?? ((await this.vitrine.obterDbProjeto()) as unknown as DbLike)
    const agora = params.agora ?? new Date()
    const linhasCupom = await db
      .select({ id: cupons.id, codigo: cupons.codigo, chavePix: cupons.chavePix })
      .from(cupons)
      .where(eq(cupons.id, cupomId))
      .limit(1)
    const cupom = linhasCupom.at(0) as
      | { id: unknown; codigo: unknown; chavePix: unknown }
      | undefined
    if (!cupom) return null

    const [creditos, resgates] = await Promise.all([
      this.lerCreditosAtivos(db, cupomId),
      this.lerResgates(db, cupomId),
    ])

    let totalAtivo = 0
    let liberados = 0
    for (const linha of creditos) {
      const valor = centavosValidos(linha.valorCentavos) ?? 0
      totalAtivo += valor
      const iso = paraIso(linha.liberadoEm)
      const dataLiberacao = iso ? new Date(iso) : null
      if (dataLiberacao && dataLiberacao.getTime() <= agora.getTime()) {
        liberados += valor
      }
    }
    let debitados = 0
    let pendentes = 0
    for (const linha of resgates) {
      if (linha.status === "recusado") continue
      if (
        params.excluirResgateId !== undefined &&
        Number(linha.id) === params.excluirResgateId
      ) {
        continue
      }
      const valor = centavosValidos(linha.valorCentavos) ?? 0
      debitados += valor
      if (linha.status === "pendente") pendentes += valor
    }

    if (liberados - debitados < 0 || totalAtivo - debitados < 0) {
      this.logger.warn(
        `Cupom ${cupomId}: resgates ({pendente,aprovado,pago}) somam ${debitados} acima dos créditos ${totalAtivo}/${liberados} — saldo clamp a 0 (auditar fila de resgates).`,
      )
    }

    const aVencer = creditos
      .map((l) => ({ iso: paraIso(l.liberadoEm), valor: centavosValidos(l.valorCentavos) ?? 0 }))
      .filter((l): l is { iso: string; valor: number } => l.iso !== null && new Date(l.iso).getTime() > agora.getTime())
      .reduce((acc, l) => acc + l.valor, 0)
    const proxima = aVencerIso(creditos, agora)

    return vitrineCupomSaldoSchema.parse({
      cupomId,
      codigoCupom: String(cupom.codigo),
      saldoTotalCentavos: Math.max(0, totalAtivo - debitados),
      saldoDisponivelCentavos: Math.max(0, liberados - debitados),
      saldoAVencerCentavos: aVencer,
      resgatesPendentesCentavos: pendentes,
      proximaLiberacaoEm: proxima,
      chavePix: cupom.chavePix == null ? null : String(cupom.chavePix),
    })
  }

  /**
   * Extrato do ledger (C6): créditos do cupom com código, tipo, mês, valor,
   * liberação e trilha de cancelamento — ordenado do mais recente ao mais
   * antigo. `filtroStatus` opcional (`ativo`/`cancelado`; default todos).
   */
  async listarExtratoCupom(
    cupomId: number,
    params: {
      status?: "ativo" | "cancelado"
      agora?: Date
      db?: unknown
    } = {},
  ): Promise<VitrineCupomExtratoItem[]> {
    const db = (params.db as DbLike | undefined) ?? ((await this.vitrine.obterDbProjeto()) as unknown as DbLike)
    const condicoes = [eq(cuponsCreditos.cupomId, cupomId)]
    if (params.status) condicoes.push(eq(cuponsCreditos.status, params.status))
    const linhas = (await db
      .select({
        id: cuponsCreditos.id,
        cupomId: cuponsCreditos.cupomId,
        codigoCupom: cupons.codigo,
        pedidoId: cuponsCreditos.pedidoId,
        tipo: cuponsCreditos.tipo,
        mesReferencia: cuponsCreditos.mesReferencia,
        valorCentavos: cuponsCreditos.valorCentavos,
        status: cuponsCreditos.status,
        origem: cuponsCreditos.origem,
        criadoEm: cuponsCreditos.criadoEm,
        liberadoEm: cuponsCreditos.liberadoEm,
        motivoCancelamento: cuponsCreditos.motivoCancelamento,
      })
      .from(cuponsCreditos)
      .innerJoin(cupons, eq(cupons.id, cuponsCreditos.cupomId))
      .where(and(...condicoes))) as unknown as Record<string, unknown>[]

    const itens = linhas
      .map((linha) => {
        const criadoEm = paraIso(linha.criadoEm)
        const liberadoEm = paraIso(linha.liberadoEm)
        if (criadoEm === null || liberadoEm === null) return null
        return vitrineCupomExtratoItemSchema.safeParse({
          creditoId: Number(linha.id),
          cupomId: Number(linha.cupomId),
          codigoCupom: String(linha.codigoCupom),
          pedidoId: Number(linha.pedidoId),
          tipo: String(linha.tipo),
          mesReferencia: linha.mesReferencia == null ? null : Number(linha.mesReferencia),
          valorCentavos: Number(linha.valorCentavos),
          origem: String(linha.origem),
          status: String(linha.status),
          criadoEm,
          liberadoEm,
          motivoCancelamento:
            linha.motivoCancelamento == null ? null : String(linha.motivoCancelamento),
        }).data ?? null
      })
      .filter((item): item is VitrineCupomExtratoItem => item !== null)
    itens.sort((a, b) => {
      const delta = new Date(b.criadoEm).getTime() - new Date(a.criadoEm).getTime()
      return delta !== 0 ? delta : b.creditoId - a.creditoId
    })
    return itens
  }

  /**
   * Previsão de liberação (C6): créditos ativos ainda não liberados agrupados
   * por `liberado_em`, do mais próximo ao mais distante. Derivada — jamais um
   * registro materializado.
   */
  async listarPrevisaoLiberacao(
    cupomId: number,
    params: { agora?: Date; db?: unknown } = {},
  ): Promise<Array<{ liberadoEm: string; valorCentavos: number }>> {
    const db = (params.db as DbLike | undefined) ?? ((await this.vitrine.obterDbProjeto()) as unknown as DbLike)
    const agora = params.agora ?? new Date()
    const creditos = await this.lerCreditosAtivos(db, cupomId)
    const grupos = new Map<string, number>()
    for (const linha of creditos) {
      const iso = paraIso(linha.liberadoEm)
      if (iso === null || new Date(iso).getTime() <= agora.getTime()) continue
      grupos.set(iso, (grupos.get(iso) ?? 0) + (centavosValidos(linha.valorCentavos) ?? 0))
    }
    return [...grupos.entries()]
      .map(([liberadoEm, valorCentavos]) => ({ liberadoEm, valorCentavos }))
      .sort((a, b) => new Date(a.liberadoEm).getTime() - new Date(b.liberadoEm).getTime())
  }

  // ==========================================================================
  // Internos
  // ==========================================================================

  /** Há lançamento (qualquer status/origem) p/ pedido+tipo+mês? */
  private async existeLancamento(
    db: DbLike,
    pedidoId: number,
    tipo: VitrineCupomCreditoTipo,
    mesReferencia: number | null,
  ): Promise<boolean> {
    const condicoes = [
      eq(cuponsCreditos.pedidoId, pedidoId),
      eq(cuponsCreditos.tipo, tipo),
    ]
    if (mesReferencia !== null) condicoes.push(eq(cuponsCreditos.mesReferencia, mesReferencia))
    const linhas = await db
      .select({ id: cuponsCreditos.id })
      .from(cuponsCreditos)
      .where(and(...condicoes))
      .limit(1)
    return linhas.length > 0
  }

  /**
   * Pedido estornado = alguma linha do ledger `cancelado` (só estorno
   * produz esse estado hoje). Trava de "pedido estornado não gera créditos".
   */
  private async pedidoEstornado(db: DbLike, pedidoId: number): Promise<boolean> {
    const linhas = await db
      .select({ id: cuponsCreditos.id })
      .from(cuponsCreditos)
      .where(
        and(
          eq(cuponsCreditos.pedidoId, pedidoId),
          eq(cuponsCreditos.status, "cancelado"),
        ),
      )
      .limit(1)
    return linhas.length > 0
  }

  /** Pedido + slug do plano (base core) + plano de preços C4 persistido. */
  private async lerPedidoComPlano(
    db: DbLike,
    pedidoId: number,
  ): Promise<{
    pedidoId: number
    ciclo: "mensal" | "anual"
    planoProdutoSlug: string | null
    planoPrecosMeses: unknown
  } | null> {
    const linhas = await db
      .select({
        id: pedidos.id,
        ciclo: pedidos.ciclo,
        planoProdutoSlug: planosTable.planoProdutoSlug,
        planoPrecosMeses: pedidos.planoPrecosMeses,
      })
      .from(pedidos)
      .innerJoin(planosTable, eq(pedidos.planoId, planosTable.id))
      .where(eq(pedidos.id, pedidoId))
      .limit(1)
    const linha = linhas.at(0) as Record<string, unknown> | undefined
    if (!linha) return null
    const ciclo = String(linha.ciclo) === "anual" ? "anual" : "mensal"
    return {
      pedidoId: Number(linha.id),
      ciclo,
      planoProdutoSlug:
        linha.planoProdutoSlug == null ? null : String(linha.planoProdutoSlug),
      planoPrecosMeses: linha.planoPrecosMeses,
    }
  }

  /** `plano_precos_meses` (C4) validado pelo contrato; inválido ⇒ null. */
  private lerPlanoPersistido(bruto: unknown) {
    if (bruto == null) return null
    const parse = vitrineCupomPlanoPrecosSchema.safeParse(
      typeof bruto === "string" ? safeJsonParse(bruto) : bruto,
    )
    return parse.success ? parse.data : null
  }

  /** Base pricing-ssot do core (mesma semântica de `baseDoPlanoEmCentavos`). */
  private async lerBaseCore(
    slug: string | null,
  ): Promise<BasePrecosCentavos | null> {
    if (slug === null || ehSlugDeTeste(slug)) return null
    try {
      const mapa = await this.vitrine.obterPrecosPlanosProduto([slug])
      const preco = mapa.get(slug)
      if (preco == null || !preco.ativo || !Number.isFinite(preco.precoCentavos)) {
        return null
      }
      return {
        setupCentavos: preco.setupCentavos ?? 0,
        mensalCentavos: preco.precoCentavos,
      }
    } catch {
      return null
    }
  }

  private async inserirCredito(
    db: DbLike,
    params: {
      cupomId: number
      pedidoId: number
      tipo: VitrineCupomCreditoTipo
      mesReferencia: number | null
      valorCentavos: number
      liberadoEm: Date
      origem: "venda" | "renovacao"
    },
  ): Promise<void> {
    await db.insert(cuponsCreditos).values({
      cupomId: params.cupomId,
      pedidoId: params.pedidoId,
      tipo: params.tipo,
      mesReferencia: params.mesReferencia,
      valorCentavos: params.valorCentavos,
      liberadoEm: params.liberadoEm,
      status: "ativo",
      origem: params.origem,
      criadoEm: new Date(),
    })
  }

  private async lerCreditosAtivos(db: DbLike, cupomId: number): Promise<LinhaCredito[]> {
    const linhas = (await db
      .select({
        id: cuponsCreditos.id,
        valorCentavos: cuponsCreditos.valorCentavos,
        liberadoEm: cuponsCreditos.liberadoEm,
        status: cuponsCreditos.status,
      })
      .from(cuponsCreditos)
      .where(
        and(
          eq(cuponsCreditos.cupomId, cupomId),
          eq(cuponsCreditos.status, "ativo"),
        ),
      )) as unknown as LinhaCredito[]
    return linhas
  }

  private async lerResgates(db: DbLike, cupomId: number): Promise<LinhaResgate[]> {
    const linhas = (await db
      .select({
        id: cuponsResgates.id,
        valorCentavos: cuponsResgates.valorCentavos,
        status: cuponsResgates.status,
      })
      .from(cuponsResgates)
      .where(eq(cuponsResgates.cupomId, cupomId))) as unknown as LinhaResgate[]
    return linhas
  }
}

/** JSON.parse defensivo (coluna json pode chegar como string textual). */
function safeJsonParse(bruto: string): unknown {
  try {
    return JSON.parse(bruto)
  } catch {
    return null
  }
}

/** ISO da liberação ativa mais distante no futuro ainda não vencida. */
function aVencerIso(creditos: LinhaCredito[], agora: Date): string | null {
  let melhor: string | null = null
  for (const linha of creditos) {
    const iso = paraIso(linha.liberadoEm)
    if (iso === null || new Date(iso).getTime() <= agora.getTime()) continue
    if (melhor === null || new Date(iso).getTime() < new Date(melhor).getTime()) {
      melhor = iso
    }
  }
  return melhor
}
