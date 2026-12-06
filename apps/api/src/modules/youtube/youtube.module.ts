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
import { YoutubeAutorizaController } from "./youtube-autoriza.controller"
import { YoutubeCallbackController } from "./youtube-callback.controller"
import { YoutubeOAuthService } from "./youtube-oauth.service"
import { HttpTransporteYouTube } from "./youtube-transporte"
import { TestadorYoutubeOAuth } from "./testador-conexao-youtube"
import { YOUTUBE_TRANSPORTE } from "./youtube-tipos"

@Module({
  imports: [AuthModule, CofreModule, ContasModule],
  controllers: [YoutubeAutorizaController, YoutubeCallbackController],
  providers: [
    YoutubeOAuthService,
    { provide: YOUTUBE_TRANSPORTE, useClass: HttpTransporteYouTube },
    // Teste de conexão real (UC-08, subtarefa 2): instancia-se no bootstrap
    // e se auto-registra no RegistryDeTestadoresConexao (exportado por
    // ContasModule) — sem import circular entre os módulos.
    TestadorYoutubeOAuth,
  ],
  exports: [YoutubeOAuthService, YOUTUBE_TRANSPORTE],
})
export class YoutubeModule {}
