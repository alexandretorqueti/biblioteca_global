/**
 * VitrinePedidosEmailModule — e-mails de confirmação e mudança de status
 * dos pedidos da Vitrine IA (tarefa 1158, subtarefa 1).
 *
 * - `EnvModule` fornece o `EnvService` (gate `VITRINE_EMAIL_PEDIDOS_ENABLED`
 *   + getters `SMTP_*`);
 * - GATE SEM REDE: o provider do transporte só CRIA o nodemailer quando o
 *   gate está aberto E `SMTP_HOST`/`SMTP_USER` existem; caso contrário
 *   entrega `null` — com o gate off (default) nenhuma referência de
 *   transporte existe em memória (critério da subtarefa);
 * - o serviço recebe o transporte por factory (pode ser `null` = no-op).
 *
 * `VITRINE_PEDIDOS_EMAIL_TRANSPORTE` é exportado para override em specs
 * (vi.fn sem rede) e reuso por quem injetar o transporte diretamente.
 *
 * Direção do grafo: este módulo NÃO importa nada da vitrine — é importado
 * por VitrinePublicaModule/VitrineProvisionamentoModule (sem ciclo).
 */
import { Module } from "@nestjs/common"
import { EnvModule } from "../../config/env.module"
import { EnvService } from "../../config/env.service"
import {
  montarTransporteReal,
  VitrinePedidosEmailService,
  type VitrinePedidosEmailTransporte,
} from "./vitrine-pedidos-email.service"
import { VitrinePedidosEmailServiceFactory } from "./vitrine-pedidos-email.factories"

export const VITRINE_PEDIDOS_EMAIL_TRANSPORTE = "VITRINE_PEDIDOS_EMAIL_TRANSPORTE"

@Module({
  imports: [EnvModule],
  providers: [
    {
      provide: VITRINE_PEDIDOS_EMAIL_TRANSPORTE,
      useFactory: (env: EnvService): VitrinePedidosEmailTransporte | null =>
        env.vitrineEmailPedidosEnabled && env.smtpHost && env.smtpUser
          ? (montarTransporteReal(env) as unknown as VitrinePedidosEmailTransporte)
          : null,
      inject: [EnvService],
    },
    {
      provide: VitrinePedidosEmailService,
      useFactory: VitrinePedidosEmailServiceFactory,
      inject: [EnvService, VITRINE_PEDIDOS_EMAIL_TRANSPORTE],
    },
  ],
  exports: [VitrinePedidosEmailService, VITRINE_PEDIDOS_EMAIL_TRANSPORTE],
})
export class VitrinePedidosEmailModule {}
