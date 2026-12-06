/**
 * YoutubeModule — OAuth2 real do YouTube sobre o cofre (macro #11, posição
 * 13/14, subtarefa 1 — REQ-F-022/REQ-F-024/REQ-I-001).
 *
 * Wiring (mesmos padrões de contas.module):
 * - `AuthModule` nos imports: JwtAuthGuard/ProjectScopeGuard precisam de
 *   `JwtService`/`AUTH_REPOSITORY` no grafo (gate do app-module-di.spec).
 * - `CofreModule` fornece o `CofreService` exportado — única via de
 *   gravação/leitura do segredo OAuth (cifrado, chave canônica
 *   `conta/<id>/oauth`); o valor nunca sai do servidor (REQ-I-006).
 * - `ContasModule` exporta `CONTAS_REPOSITORIO_RESOLVEDOR` — o trio
 *   credencialRef/statusCredencial/verificadoEm é escrito por este ponteiro
 *   canônico (colunas congeladas no CRUD genérico).
 * - `YOUTUBE_TRANSPORTE` default: `HttpTransporteYouTube` (fetch real com
 *   timeout). Em SPEC sobrescreve-se com fake — nenhuma chamada real a
 *   googleapis.com na suíte.
 * - Sem novas tabelas/colunas: reuso integral de `contas` + `cofre`.
 *
 * Ordem no `app.module.ts`: registrado ANTES do HelpDeskModule (primeiro
 * importador do CrudModule) — `youtube/oauth/callback` tem 3 segmentos e o
 * catch-all `:slug/:resource/:id` sombrearia a rota (lição
 * Agenda/Analytics/Contas/Assets, dump 2026-12-05). Posição estável: logo
 * após ContasModule, antes de AssetsModule (specs vizinhas pinam a ordem).
 *
 * Consome deste módulo a subtarefa 2 (upload via Data API —
 * `getValidAccessToken` + erro de credencial sem travar fila) e a de
 * teste de conexão (UC-08); nada disso exige refatorar aqui.
 */
import { Module } from "@nestjs/common"

import { CofreModule } from "../cofre/cofre.module"
import { ContasModule } from "../contas/contas.module"
import { AuthModule } from "../auth/auth.module"
import { FluxoModule } from "../fluxo/fluxo.module"
import { StorageModule } from "../storage/storage.module"
import { RealtimeModule } from "../realtime/realtime.module"
import { CORE_DB, type CoreDb } from "../../database/database.module"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { YoutubeAutorizaController } from "./youtube-autoriza.controller"
import { YoutubeCallbackController } from "./youtube-callback.controller"
import { YoutubePublicaController } from "./youtube-publica.controller"
import { YoutubeOAuthService } from "./youtube-oauth.service"
import { HttpTransporteYouTube } from "./youtube-transporte"
import { TestadorYoutubeOAuth } from "./testador-conexao-youtube"
import { YOUTUBE_TRANSPORTE } from "./youtube-tipos"
import { UploaderService } from "./uploader.service"
import { HttpTransporteUploadYouTube } from "./youtube-upload-transporte"
import { YOUTUBE_UPLOAD_TRANSPORTE } from "./youtube-uploader-tipos"
import {
  YOUTUBE_UPLOADER_REPOSITORIO_RESOLVEDOR,
  ResolvedorUploaderProjectDb,
  type ResolvedorDeRepositorioUploader,
} from "./youtube-uploader.repositorio"
import {
  ANALYTICS_YT_PROJETOS_LISTEIRO,
  criarListadorProjetosAnalyticsYouTubePadrao,
  IngestaoAnalyticsYouTubeService,
  type ListadorDeProjetosAnalyticsYouTube,
} from "./analytics/ingestao-analytics-youtube.service"
import { AnalyticsSyncController } from "./analytics/analytics-sync.controller"
import {
  YOUTUBE_ANALYTICS_REPOSITORIO_RESOLVEDOR,
  criarResolvedorAnalyticsYouTubePadrao,
  type ResolvedorDeRepositorioAnalyticsYouTube,
} from "./analytics/analytics.repositorio"
import { AnalyticsModule } from "../analytics/analytics.module"

@Module({
  imports: [
    AuthModule,
    CofreModule,
    ContasModule,
    FluxoModule,
    StorageModule,
    RealtimeModule,
    // St5 (ingestão YT Analytics): o worker consome o `AnalyticsService`
    // exportado pelo AnalyticsModule (ingestão `fonte=youtube` via contrato
    // t9 — mesma instância do módulo analytics; Nest deduplica).
    AnalyticsModule,
  ],
  controllers: [
    YoutubeAutorizaController,
    YoutubeCallbackController,
    YoutubePublicaController,
    // St5: POST /api/analytics/sincronizar — "sincronizar agora" (admin).
    // 2 segmentos estáticos sob `analytics`; o AnalyticsModule já é
    // registrado no app.module ANTES do HelpDeskModule, então a estática
    // vence o catch-all `:slug/:resource` (mesma regra das demais rotas
    // analytics/*; ordem pinada no spec da st1).
    AnalyticsSyncController,
  ],
  providers: [
    YoutubeOAuthService,
    { provide: YOUTUBE_TRANSPORTE, useClass: HttpTransporteYouTube },
    // Teste de conexão real (UC-08, subtarefa 2): instancia-se no bootstrap
    // e se auto-registra no RegistryDeTestadoresConexao (exportado por
    // ContasModule) — sem import circular entre os módulos.
    TestadorYoutubeOAuth,
    // Upload automático Data API v3 (macro #13, subtarefa 3 — REQ-F-026):
    // transporte resumável injetável + repositório de publicações por projeto.
    UploaderService,
    { provide: YOUTUBE_UPLOAD_TRANSPORTE, useClass: HttpTransporteUploadYouTube },
    {
      provide: YOUTUBE_UPLOADER_REPOSITORIO_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeRepositorioUploader =>
        new ResolvedorUploaderProjectDb(factory),
    },
    // St5 (ingestão de métricas YT Analytics — REQ-F-029): worker periódico
    // (onModuleInit liga o setInterval(.unref()), cadência via env
    // YOUTUBE_ANALYTICS_INTERVALO_MS, default 6h) + repositório de leitura
    // por projeto + listador de projetos pelo slug no core.
    IngestaoAnalyticsYouTubeService,
    {
      provide: YOUTUBE_ANALYTICS_REPOSITORIO_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeRepositorioAnalyticsYouTube =>
        criarResolvedorAnalyticsYouTubePadrao(factory),
    },
    {
      provide: ANALYTICS_YT_PROJETOS_LISTEIRO,
      inject: [CORE_DB],
      useFactory: (coreDb: CoreDb): ListadorDeProjetosAnalyticsYouTube =>
        criarListadorProjetosAnalyticsYouTubePadrao(coreDb),
    },
  ],
  exports: [YoutubeOAuthService, YOUTUBE_TRANSPORTE, UploaderService, YOUTUBE_UPLOAD_TRANSPORTE],
})
export class YoutubeModule {}
