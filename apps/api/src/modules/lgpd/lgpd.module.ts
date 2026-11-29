import { Module } from "@nestjs/common"
import { AuthModule } from "../auth/auth.module"
import { VitrinePublicaModule } from "../vitrine-publica/vitrine-publica.module"
import { VitrinePublicaService } from "../vitrine-publica/vitrine-publica.service"
import { LgpdController } from "./lgpd.controller"
import { LgpdService } from "./lgpd.service"
import { LgpdPedidosController } from "./lgpd-pedidos.controller"
import { LgpdPedidosService } from "./lgpd-pedidos.service"
import {
  DrizzleLgpdPedidosRepository,
  LGPD_PEDIDOS_DB,
  LGPD_PEDIDOS_REPOSITORY,
} from "./lgpd-pedidos.repository"
import { AcessoDadosController } from "./acesso-dados.controller"
import { AcessoDadosService } from "./acesso-dados.service"
import { AcessoDadosInterceptor } from "./acesso-dados.interceptor"
import { RetencaoController } from "./retencao.controller"
import { RetencaoService } from "./retencao.service"
import { DrizzleRetencaoRepository, RETENCAO_REPOSITORY } from "./retencao.repository"
import {
  DrizzleLgpdRepository,
  LGPD_REPOSITORY,
} from "./lgpd.repository"

@Module({
  // VitrinePublicaService é exportado pelo módulo e faz a resolução
  // server-side do database físico do projeto (slug fixo → core → factory).
  // Direção única lgpd → vitrine-publica (vitrine-publica não importa Lgpd,
  // então não há ciclo).
  imports: [AuthModule, VitrinePublicaModule],
  controllers: [LgpdController, LgpdPedidosController, AcessoDadosController, RetencaoController],
  providers: [
    LgpdService,
    LgpdPedidosService,
    AcessoDadosService,
    AcessoDadosInterceptor,
    RetencaoService,
    { provide: RETENCAO_REPOSITORY, useClass: DrizzleRetencaoRepository },
    { provide: LGPD_REPOSITORY, useClass: DrizzleLgpdRepository },
    {
      provide: LGPD_PEDIDOS_DB,
      inject: [VitrinePublicaService],
      useFactory: (vitrine: VitrinePublicaService) => ({
        obter: () => vitrine.obterDbProjeto(),
      }),
    },
    { provide: LGPD_PEDIDOS_REPOSITORY, useClass: DrizzleLgpdPedidosRepository },
  ],
})
export class LgpdModule {}
