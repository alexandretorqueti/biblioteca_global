/**
 * AnalyticsModule — métricas por peça, ranking tema×formato e ingestão de
 * contatos (macro #11, "Analytics", subtarefa 1; UC-07/REQ-F-030/REQ-F-031/
 * REQ-F-032).
 *
 * Espelha o `AgendaModule`: `AuthModule` para a tríade de guards e
 * `PROJECT_DB_FACTORY` via CrudModule @Global (não se importa). Sem
 * dependência de fluxo/agenda: analytics DERIVA do estado gravado por eles
 * (publicações, shortlink/cliques), nunca reescreve — uma leitura e a
 * transação própria de ingestão em `publicacoes.metrics/contatos`.
 *
 * Ordem no `app.module.ts`: registrado ANTES do HelpDeskModule (primeiro
 * importador do CrudModule) para as rotas estáticas `analytics/*` (2
 * segmentos) vencerem o catch-all `:slug/:resource` — mesma regra
 * documentada de Agenda/Shortlink (precedente `p/:code`). O spec pin a
 * ordem na fonte do AppModule.
 */
import { Module } from "@nestjs/common"

import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { AuthModule } from "../auth/auth.module"
import { AnalyticsController } from "./analytics.controller"
import { AnalyticsService } from "./analytics.service"
import {
  ANALYTICS_REPOSITORIO_RESOLVEDOR,
  criarResolvedorAnalyticsPadrao,
  type ResolvedorDeRepositorioAnalytics,
} from "./analytics.repositorio"

@Module({
  imports: [AuthModule],
  controllers: [AnalyticsController],
  providers: [
    AnalyticsService,
    {
      provide: ANALYTICS_REPOSITORIO_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeRepositorioAnalytics =>
        criarResolvedorAnalyticsPadrao(factory),
    },
  ],
  exports: [AnalyticsService, ANALYTICS_REPOSITORIO_RESOLVEDOR],
})
export class AnalyticsModule {}
