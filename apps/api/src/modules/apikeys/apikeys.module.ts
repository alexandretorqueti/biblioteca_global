/**
 * ApiKeysModule — modelo de API key de serviço: tabela `api_keys`, cofre e
 * gestão administrativa (tarefa macro #11, posição 12/14, subtarefa 1 —
 * UC-10/REQ-NF-007/REQ-F-003).
 *
 * Espelha `ContasModule`/`CofreModule`:
 * - `AuthModule` nos imports: JwtAuthGuard/ProjectScopeGuard precisam de
 *   `JwtService`/`AUTH_REPOSITORY` no grafo (lição do gate DI — mesma
 *   exigência documentada em aprovacao/contas).
 * - `CofreModule` fornece o `CofreService` exportado — única via de gravação
 *   da cópia cifrada do token (chave canônica `apikey/<id>/token`). O
 *   ponteiro vai para `api_keys.chave_ref`; o texto puro nunca é persistido
 *   (REQ-NF-005/REQ-I-006).
 * - `PROJECT_DB_FACTORY` chega via CrudModule @Global (não se importa —
 *   não importar CrudModule também preserva a ordem de rotas).
 * - `APIKEYS_REPOSITORIO_RESOLVEDOR` default: banco do projeto; em teste
 *   sobrescreve-se o token com `ResolvedorApiKeysMemoria` — nenhum MySQL na
 *   suíte unitária.
 *
 * Ordem no `app.module.ts`: registrado ANTES do CrudModule (mesma lição de
 * cofre/contas/aprovacao) para as rotas `apikeys/*` vencerem o padrão
 * `:slug/:resource`; o CRUD genérico é vetado para `api_keys` na extensão de
 * escopo do marketingglobal.
 */
import { Module } from "@nestjs/common"
import { AuthModule } from "../auth/auth.module"
import { CofreModule } from "../cofre/cofre.module"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { ApiKeysController } from "./apikeys.controller"
import { ApiKeysService } from "./apikeys.service"
import {
  APIKEYS_REPOSITORIO_RESOLVEDOR,
  criarResolvedorApiKeysPadrao,
  type ResolvedorDeRepositorioApiKeys,
} from "./apikeys.repositorio"

@Module({
  imports: [AuthModule, CofreModule],
  controllers: [ApiKeysController],
  providers: [
    ApiKeysService,
    {
      provide: APIKEYS_REPOSITORIO_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeRepositorioApiKeys =>
        criarResolvedorApiKeysPadrao(factory),
    },
  ],
  exports: [ApiKeysService, APIKEYS_REPOSITORIO_RESOLVEDOR],
})
export class ApiKeysModule {}
