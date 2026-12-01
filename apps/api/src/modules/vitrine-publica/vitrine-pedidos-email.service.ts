/**
 * VitrinePedidosEmailService — e-mails de confirmação e mudança de status
 * dos pedidos da Vitrine IA (tarefa 1158, subtarefa 1; R1/R3).
 *
 * Contrato (registros da análise da tarefa):
 * - GATE EXPLÍCITO POR ENV: com `VITRINE_EMAIL_PEDIDOS_ENABLED` ausente ou
 *   falso o serviço NÃO instancia transporte e NÃO faz nenhuma chamada de
 *   rede (zero efeito colateral) — o disparo é um no-op logado em debug.
 * - TRANSPORTE PRÓPRIO (nodemailer ^9 já em apps/api): criado a partir dos
 *   getters `SMTP_*` do EnvService — MESMO padrão do `SmtpTransbordoAdapter`
 *   de `transbordo.notifier.ts` (sem importar AuthModule; ConfigService
 *   injetado via EnvModule global).
 * - DISPARO ASSÍNCRONO: `enviarConfirmacao`/`enviarMudancaStatus` são
 *   fire-and-forget — nunca bloqueiam a resposta HTTP do pedido (R1 < 60s:
 *   o envio sai imediatamente após o commit; o tempo de entrega é do SMTP).
 * - RETRY INTERNO LIMITADO: 3 tentativas com backoff exponencial
 *   (250ms/500ms) sobre falha do transporte; falha final SÓ LOGA.
 * - NUNCA LANÇA: qualquer falha (SMTP ausente, timeout, transporte
 *   rejeitando) termina em log — o fluxo do pedido continua íntegro (R3).
 *
 * O transporte é injetável via token `VITRINE_PEDIDOS_EMAIL_TRANSPORTE`
 * (definido em `vitrine-pedidos-email.module.ts`): override em specs (vi.fn
 * sem rede); em runtime o provider do módulo aplica o gate do env e entrega
 * `null` quando fechado — o serviço trata ausente como no-op.
 */
import { Injectable, Logger, Optional } from "@nestjs/common"
import type { Transporter } from "nodemailer"
import nodemailer from "nodemailer"
import { EnvService } from "../../config/env.service"
import {
  assuntoConfirmacaoPedido,
  assuntoMudancaStatus,
  renderConfirmacaoPedido,
  renderMudancaStatus,
  textoPlanoConfirmacaoPedido,
  textoPlanoMudancaStatus,
  type DadosMudancaStatusEmail,
  type DadosPedidoEmail,
} from "./vitrine-pedidos-email.template"

/** Interface mínima do transporte (subconjunto de nodemailer Transporter). */
export interface VitrinePedidosEmailTransporte {
  sendMail(opcoes: {
    from: string
    to: string
    subject: string
    html: string
    text: string
  }): Promise<unknown>
}

/**
 * Configuração do transporte real (nodemailer) a partir dos envs SMTP_*.
 * Exportado para o provider do módulo (factory com gate).
 */
export function montarTransporteReal(env: EnvService): Transporter {
  return nodemailer.createTransport({
    host: env.smtpHost,
    port: env.smtpPort,
    secure: env.smtpPort === 465,
    auth: { user: env.smtpUser, pass: env.smtpPassword },
  })
}

/**
 * Tenta enviar com retry limitado (3 tentativas, backoff exponencial).
 * Retorna `true` se o envio teve sucesso na 1ª, 2ª ou 3ª tentativa;
 * `false` se todas falharam (o chamador reporta `{ enviado: false }`
 * e loga — o fluxo do pedido jamais é quebrado, R3).
 */
async function enviarComRetry(
  transporte: VitrinePedidosEmailTransporte,
  opcoes: { from: string; to: string; subject: string; html: string; text: string },
  logger: Logger,
  contexto: string,
): Promise<boolean> {
  const TENTATIVAS_MAX = 3
  for (let tentativa = 1; tentativa <= TENTATIVAS_MAX; tentativa += 1) {
    try {
      await transporte.sendMail(opcoes)
      return true
    } catch (erro) {
      const descricao = erro instanceof Error ? erro.name : "erro"
      if (tentativa < TENTATIVAS_MAX) {
        const esperaMs = 250 * 2 ** (tentativa - 1)
        logger.warn(
          `E-mail de pedido (${contexto}) falhou na tentativa ${tentativa}/${TENTATIVAS_MAX} (${descricao}) — nova tentativa em ${esperaMs}ms`,
        )
        await new Promise((resolve) => setTimeout(resolve, esperaMs))
        continue
      }
      // Falha final: SÓ LOGA — o fluxo do pedido jamais é quebrado (R3).
      logger.error(
        `E-mail de pedido (${contexto}) não foi enviado após ${TENTATIVAS_MAX} tentativas (${descricao}) — o cliente continua acompanhando pelo link`,
      )
      return false
    }
  }
  return false
}

@Injectable()
export class VitrinePedidosEmailService {
  private readonly logger = new Logger(VitrinePedidosEmailService.name)

  constructor(
    private readonly env: EnvService,
    @Optional()
    private readonly transporte?: VitrinePedidosEmailTransporte | null,
  ) {}

  /**
   * Gate (R3): com o env ausente/false, NÃO há transporte, NÃO há rede —
   * todo disparo vira no-op. O transporte é criativo apenas quando o gate
   * está aberto (e com host+user configurados).
   */
  private obterTransporte(): VitrinePedidosEmailTransporte | null {
    if (!this.env.vitrineEmailPedidosEnabled) return null
    if (this.transporte) return this.transporte
    const host = this.env.smtpHost
    const user = this.env.smtpUser
    if (!host || !user) {
      this.logger.warn("Gate de e-mails de pedido aberto, mas SMTP_HOST/SMTP_USER ausentes — sem envio")
      return null
    }
    return montarTransporteReal(this.env) as unknown as VitrinePedidosEmailTransporte
  }

  private fromPadrao(): string {
    return this.env.smtpFrom || this.env.smtpUser || "vitrine@globaltecnologia.net"
  }

  /**
   * E-mail de CONFIRMAÇÃO (R1): disparado pelo `VitrinePedidosService.criar`
   * após o commit da transação (1 por criação). Fire-and-forget: retorna o
   * resultado sem lançar (o chamador pode `void` sem .catch).
   */
  async enviarConfirmacao(dados: DadosPedidoEmail): Promise<{ enviado: boolean }> {
    try {
      const transporte = this.obterTransporte()
      if (!transporte) return { enviado: false }
      const enviado = await enviarComRetry(
        transporte,
        {
          from: this.fromPadrao(),
          to: dados.email,
          subject: assuntoConfirmacaoPedido(),
          html: renderConfirmacaoPedido(dados),
          text: textoPlanoConfirmacaoPedido(dados),
        },
        this.logger,
        `confirmação do pedido de ${dados.email}`,
      )
      return { enviado }
    } catch (erro) {
      // Contrato "nunca lança" (R3): qualquer surpresa vira log.
      this.logger.error(
        `E-mail de confirmação do pedido de ${dados.email} falhou de forma inesperada: ${erro instanceof Error ? erro.name : "erro"}`,
      )
      return { enviado: false }
    }
  }

  /**
   * E-mail de MUDANÇA DE STATUS (R2): disparado SOMENTE quando o UPDATE
   * condicional de fato moveu a linha (affectedRows=1) — o chamador é
   * responsável pela idempotência; aqui o disparo é 1:1 com o evento.
   * Fire-and-forget, nunca lança (R3).
   */
  async enviarMudancaStatus(dados: DadosMudancaStatusEmail): Promise<{ enviado: boolean }> {
    try {
      const transporte = this.obterTransporte()
      if (!transporte) return { enviado: false }
      const enviado = await enviarComRetry(
        transporte,
        {
          from: this.fromPadrao(),
          to: dados.email,
          subject: assuntoMudancaStatus(dados.novoStatus),
          html: renderMudancaStatus(dados),
          text: textoPlanoMudancaStatus(dados),
        },
        this.logger,
        `status ${dados.novoStatus} do pedido de ${dados.email}`,
      )
      return { enviado }
    } catch (erro) {
      this.logger.error(
        `E-mail de mudança de status do pedido de ${dados.email} falhou de forma inesperada: ${erro instanceof Error ? erro.name : "erro"}`,
      )
      return { enviado: false }
    }
  }
}
