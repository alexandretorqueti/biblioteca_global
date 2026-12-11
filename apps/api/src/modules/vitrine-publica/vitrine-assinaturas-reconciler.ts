/**
 * VitrineAssinaturasReconciler — resgate de webhooks de renovação perdidos
 * (tarefa 1268 — R4, subtarefa 5). Padrão `BillingReconciler` do módulo
 * billing: job periódico com `setInterval` + `unref` (OnModuleInit/
 * OnModuleDestroy), trava `rodando` contra ciclos sobrepostos, batchSize e
 * relógio injetável (`now`) e alerta Telegram reutilizando o
 * `BillingAlertSender` (token "BILLING_ALERT_SENDER", exportado pelo
 * BillingModule que este módulo já importa).
 *
 * Varre pedidos com `assinatura_id` e `status_assinatura` em
 * ('ativa', 'inadimplente') e, para cada um:
 * 1. **Lançamentos ausentes** — `listPaymentsByPreapproval` no PSP; cada
 *    payment 'approved' ainda ausente no razão `pagamentos_pedido` é
 *    RECONFIRMADO individualmente via `getPayment` (a lista não traz valor/
 *    datas) e lançado por `VitrinePedidosService.lancarCicloAssinatura-
 *    Reconciliado` (origem 'reconciler', idempotente pela UNIQUE
 *    `payment_id_mp`: executar 2× ≡ 1×). `meses_pagos`/`proxima_cobranca`
 *    saem recalculados de cada lançamento. Um payment sem reconfirmação
 *    'approved' no getPayment JAMAIS vira lançamento — dinheiro nunca se
 *    inventa.
 * 2. **Caducidade no PSP** — `getPreapprovalState` 'cancelled'/'ended' sem
 *    cancelamento local → `status_assinatura` 'expirada' (UPDATE condicional
 *    que só sai de 'ativa'/'inadimplente': 'cancelada' é intocável e o 2× do
 *    ciclo é no-op) + alerta à Global. Consulta que falha não decide nada.
 *
 * Invariantes (R4/R9): o reconciliador nunca cria payment inexistente no
 * PSP, nunca toca `pedidos.status` (provisionamento intacto), nunca reativa
 * assinatura 'cancelada' e não re-regride o selo do webhook — o caminho de
 * lançamento é o MESMO do webhook de renovação (S4), mudando só a origem.
 * A inadimplência/suspensão (R5) NÃO é decidida aqui — pertence à máquina de
 * estado `VitrineAssinaturasInadimplenciaService` (S6), que este ciclo apenas
 * ACORRENTA no fim da varredura (@Optional; trava própria; falha de um não
 * derruba o outro). Nada aqui suspende ou reativa atendente.
 */
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from "@nestjs/common"
import { and, eq, inArray } from "drizzle-orm"
import {
  pagamentosPedido,
  pedidos,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { EnvService } from "../../config/env.service"
import {
  PSP_BILLING_GATEWAY,
  type BillingPayment,
  type BillingPreapprovalState,
  type PspBillingGateway,
} from "../billing/psp-billing.gateway"
import type { BillingAlertSender } from "../billing/billing-reconciler"
import type { ProjetoDb } from "../crud/project-db.factory"
import { VitrinePublicaService } from "./vitrine-publica.service"
import { VitrinePedidosService } from "./vitrine-pedidos.service"
import { VitrineAssinaturasInadimplenciaService } from "./vitrine-assinaturas-inadimplencia.service"

export interface VitrineAssinaturasReconcilerOptions {
  intervalMs?: number
  batchSize?: number
  now?: () => Date
}

/** Batch padrão do ciclo (paridade com o `batchSize` do BillingReconciler). */
const BATCH_PADRAO = 50

/** Status do preapproval no PSP que encerram a assinatura sem cancelamento local. */
const PREAPPROVAL_ENCERRADAS = new Set(["cancelled", "ended"])

/** Competência do lançamento reconfirmado (date_approved → date_created). */
function msDaCompetencia(payment: BillingPayment): number {
  const bruta = payment.dateApproved ?? payment.dateCreated
  const ms = bruta ? Date.parse(bruta) : Number.NaN
  return Number.isNaN(ms) ? 0 : ms
}

function resumoDoErro(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}
function affectedRowsDe(resultado: unknown): number {
  const bruto = resultado as { affectedRows?: number } | undefined
  return Number(bruto?.affectedRows ?? 0)
}

interface AlvoReconciliacao {
  id: number
  assinaturaId: string | null
  statusAssinatura: "ativa" | "inadimplente" | "cancelada" | "expirada" | null
}

@Injectable()
export class VitrineAssinaturasReconciler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VitrineAssinaturasReconciler.name)
  private timer: NodeJS.Timeout | null = null
  private rodando = false
  private readonly options: Required<VitrineAssinaturasReconcilerOptions>

  constructor(
    @Inject(VitrinePublicaService) private readonly vitrine: VitrinePublicaService,
    @Inject(VitrinePedidosService) private readonly pedidosService: VitrinePedidosService,
    @Inject(PSP_BILLING_GATEWAY) private readonly gateway: PspBillingGateway,
    @Inject(EnvService) private readonly env: EnvService,
    // Alerta-Global: o MESMO sender do billing (createBillingAlertSender /
    // Telegram). @Optional mantém construções posicionais de specs; em
    // runtime o provider vem do BillingModule (exporta BILLING_ALERT_SENDER).
    @Optional() @Inject("BILLING_ALERT_SENDER")
    private readonly alertas?: BillingAlertSender,
    @Optional() optionsInput: VitrineAssinaturasReconcilerOptions = {},
    // Encadeamento S6 (R5): o ciclo de inadimplência roda no fim de cada
    // reconciliação (@Optional + parâmetro por último para não deslocar as
    // construções posicionais dos specs; a máquina tem trava/idempotência
    // próprias — a chamada aqui é só um segundo gatilho do mesmo job).
    @Optional() @Inject(VitrineAssinaturasInadimplenciaService)
    private readonly inadimplencia?: VitrineAssinaturasInadimplenciaService,
  ) {
    this.options = {
      intervalMs: optionsInput.intervalMs ?? env.vitrineAssinaturasReconcileIntervaloMs,
      batchSize: optionsInput.batchSize ?? BATCH_PADRAO,
      now: optionsInput.now ?? (() => new Date()),
    }
  }

  onModuleInit(): void {
    if (this.timer) return
    void this.reconciliar()
    this.timer = setInterval(() => {
      void this.reconciliar()
    }, this.options.intervalMs)
    this.timer.unref()
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Varre pedidos com assinatura viva; um erro por pedido não para o ciclo. */
  async reconciliar(): Promise<void> {
    if (this.rodando) return
    this.rodando = true
    try {
      const db = await this.vitrine.obterDbProjeto()
      const alvos = await this.listarAlvos(db)
      for (const linha of alvos) {
        try {
          await this.reconciliarPedido(db, linha)
        } catch (erro) {
          this.logger.warn(
            `falha reconciliando assinatura do pedido ${String(linha.id)}: ${resumoDoErro(erro)}`,
          )
        }
      }
      // R5/S6: após o resgate/caducidade, varre a inadimplência no mesmo
      // tick. `avaliarCiclo` nunca lança (trava própria + catches internos);
      // o guarda-chuva abaixo é só para defeito de estruturação futura — a
      // reconciliação já concluída não é desfeita por falha alheia.
      try {
        await this.inadimplencia?.avaliarCiclo()
      } catch (erro) {
        this.logger.warn(`ciclo de inadimplência encadeado falhou: ${resumoDoErro(erro)}`)
      }
    } catch (erro) {
      this.logger.error(`falha no ciclo de reconciliação de assinaturas: ${resumoDoErro(erro)}`)
    } finally {
      this.rodando = false
    }
  }

  private async listarAlvos(db: ProjetoDb): Promise<AlvoReconciliacao[]> {
    const linhas = await db
      .select({
        id: pedidos.id,
        assinaturaId: pedidos.assinaturaId,
        statusAssinatura: pedidos.statusAssinatura,
      })
      .from(pedidos)
      .where(inArray(pedidos.statusAssinatura, ["ativa", "inadimplente"]))
      .limit(this.options.batchSize)
    // 'cancelada'/'expirada' jamais entram (o WHERE já garante); sem
    // assinatura_id não há o que reconciliar (legado/avulso).
    return linhas
      .map((l) => ({
        id: Number(l.id),
        assinaturaId: typeof l.assinaturaId === "string" && l.assinaturaId !== "" ? l.assinaturaId : null,
        statusAssinatura: l.statusAssinatura,
      }))
      .filter((l): l is AlvoReconciliacao => l.assinaturaId !== null)
  }

  private async reconciliarPedido(
    db: ProjetoDb,
    linha: AlvoReconciliacao,
  ): Promise<void> {
    const pedidoId = linha.id
    const assinaturaId = linha.assinaturaId as string

    // 1) Resgate primeiro: havendo ciclo aprovado no PSP com webhook perdido,
    //    ele entra no razão mesmo que a consulta de estado caia depois; o
    //    caminho inverso também vale — as duas etapas são independentes.
    try {
      await this.resgatarLancamentos(db, pedidoId, assinaturaId)
    } catch (erro) {
      // Lista/razão fora do ar não cega a caducidade: o resgate perdido volta
      // no próximo ciclo (o job é periódico e idempotente por payment_id).
      this.logger.warn(
        `reconciliador: resgate de lançamentos falhou (pedido ${String(pedidoId)}): ${resumoDoErro(erro)}`,
      )
    }

    // 2) Caducidade: só se decide com o estado CONFIRMADO no PSP; consulta
    //    que falha (ou PSP sem recorrência) não transiciona nada.
    let estado: BillingPreapprovalState | undefined
    try {
      estado = await this.gateway.getPreapprovalState?.(assinaturaId)
    } catch (erro) {
      this.logger.warn(
        `reconciliador: getPreapprovalState(${assinaturaId}) falhou (pedido ${String(pedidoId)}): ${resumoDoErro(erro)}`,
      )
      return
    }
    if (estado && PREAPPROVAL_ENCERRADAS.has(estado.status)) {
      await this.marcarExpirada(db, pedidoId, assinaturaId, estado.status)
    }
  }

  /**
   * Insere os ciclos 'approved' do PSP ainda ausentes no razão (idempotente
   * por payment_id_mp, origem 'reconciler'). Sem `listPaymentsByPreapproval`
   * no gateway (PSP sem recorrência — stub legado) ou sem pagamento
   * aprovado, nenhum lançamento é escrito.
   */
  private async resgatarLancamentos(
    db: ProjetoDb,
    pedidoId: number,
    assinaturaId: string,
  ): Promise<void> {
    if (!this.gateway.listPaymentsByPreapproval) return
    const pagamentos = await this.gateway.listPaymentsByPreapproval(assinaturaId)
    const aprovados = pagamentos.filter((p) => p.status === "approved")
    if (aprovados.length === 0) return

    const existentes = await db
      .select({ paymentIdMp: pagamentosPedido.paymentIdMp })
      .from(pagamentosPedido)
      .where(eq(pagamentosPedido.pedidoId, pedidoId))
      .limit(1000)
    const conhecidos = new Set(
      existentes.map((l) => String(l.paymentIdMp ?? "")).filter((v) => v !== ""),
    )

    const ausentes: BillingPayment[] = []
    const jaEnfileirados = new Set<string>()
    for (const pagamento of aprovados) {
      const paymentId = String(pagamento.id ?? "")
      if (paymentId === "" || conhecidos.has(paymentId) || jaEnfileirados.has(paymentId)) continue
      jaEnfileirados.add(paymentId)
      ausentes.push(pagamento)
    }
    if (ausentes.length === 0) return

    // Reconfirmação individual: a lista do PSP não traz valor nem datas — só
    // o getPayment é fonte do lançamento (regra do webhook S4, preservada).
    const reconfirmados: BillingPayment[] = []
    for (const pagamento of ausentes) {
      let payment: BillingPayment
      try {
        payment = await this.gateway.getPayment(String(pagamento.id))
      } catch (erro) {
        this.logger.warn(
          `reconciliador: getPayment(${String(pagamento.id)}) falhou (pedido ${String(pedidoId)}) — lançamento adiado: ${resumoDoErro(erro)}`,
        )
        continue
      }
      if (payment.status !== "approved") continue
      if (payment.preapprovalId && payment.preapprovalId !== assinaturaId) continue
      // Competência determinística com relógio injetável: payment sem data
      // reconfirmada (anomalia rara) usa o `now` do job — nunca `new Date()`
      // solto dentro do lançamento.
      if (!payment.dateApproved && !payment.dateCreated) {
        payment = { ...payment, dateApproved: this.options.now().toISOString() }
      }
      reconfirmados.push(payment)
    }

    // Ordem de competência (crescente) para o instalamento seguir a linha do
    // tempo, não a ordem devolvida pelo PSP.
    reconfirmados.sort(
      (a, b) =>
        msDaCompetencia(a) - msDaCompetencia(b) ||
        String(a.id).localeCompare(String(b.id)),
    )

    for (const payment of reconfirmados) {
      const resultado = await this.pedidosService.lancarCicloAssinaturaReconciliado(
        pedidoId,
        payment,
      )
      if (resultado === "lancado") {
        this.logger.log(
          `Pedido ${String(pedidoId)}: ciclo da assinatura resgatado pelo reconciliador (payment ${String(payment.id)})`,
        )
      }
    }
  }

  /**
   * 'cancelled'/'ended' no PSP sem cancelamento local ⇒ 'expirada'. UPDATE
   * condicional: só sai de 'ativa'/'inadimplente' — 'cancelada' é intocável
   * (jamais reativa/coberta) e 'expirada' repetido é no-op (2× ≡ 1×).
   */
  private async marcarExpirada(
    db: ProjetoDb,
    pedidoId: number,
    assinaturaId: string,
    statusPsp: string,
  ): Promise<void> {
    const [resultado] = await db
      .update(pedidos)
      .set({ statusAssinatura: "expirada" })
      .where(
        and(
          eq(pedidos.id, pedidoId),
          inArray(pedidos.statusAssinatura, ["ativa", "inadimplente"]),
        ),
      )
    if (affectedRowsDe(resultado) === 0) return
    this.logger.warn(
      `Pedido ${String(pedidoId)}: assinatura ${assinaturaId} encerrada no PSP (${statusPsp}) sem cancelamento local — status_assinatura 'expirada'`,
    )
    const mensagem =
      `🚨 Vitrine: assinatura ${assinaturaId} (pedido ${String(pedidoId)}) terminou no PSP ` +
      `(status ${statusPsp}) sem cancelamento local — marcada como expirada; renovações encerradas.`
    try {
      await this.alertas?.send(mensagem)
    } catch (erro) {
      this.logger.error(
        `falha no alerta-Global de expiração (pedido ${String(pedidoId)}): ${resumoDoErro(erro)}`,
      )
    }
  }
}
