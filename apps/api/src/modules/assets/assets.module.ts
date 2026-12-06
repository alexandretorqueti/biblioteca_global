/**
 * AssetsModule — biblioteca de assets: busca facetada paginada (macro #11,
 * "Biblioteca de assets", subtarefa 2; REQ-F-033).
 *
 * Espelha `AnalyticsModule`/`AprovacaoModule`:
 *  - `AuthModule` nos imports: JwtAuthGuard/ProjectScopeGuard precisam de
 *    `JwtService`/`AUTH_REPOSITORY` no grafo — sem isso o boot quebra e o
 *    app-module-di.spec falha em "JwtAuthGuard (?, Reflector)" (lição do
 *    gate DI);
 *  - NÃO importa CrudModule: `PROJECT_DB_FACTORY` chega via @Global (o
 *    import mudaria o DFS e empurraria o CrudController no stack —
 *    precedente GestaoOrganizacoesModule);
 *  - `ASSETS_REPOSITORIO_RESOLVEDOR` default: banco do projeto via
 *    PROJECT_DB_FACTORY; em teste sobrescreve-se o token com
 *    `ResolvedorAssetsMemoria` — nenhum MySQL na suíte unitária.
 *
 * Ordem no `app.module.ts`: ANTES do HelpDeskModule (primeiro importador do
 * CrudModule) — a rota `:slug/assets/busca` (3 segmentos começando em
 * `:slug`) é sombreada pelo catch-all `:slug/:resource/:id` do CRUD se
 * registrada depois. Posição estável: logo após ContasModule (lição
 * macro-9: specs vizinhas usam indexOf na fonte do AppModule). O próprio
 * spec deste módulo pina a ordem (anti-shadowing).
 *
 * Subtarefa 3 (dedup + exclusão segura): `AssetsEscritaController` sombreada
 * `POST :slug/assets` e `DELETE :slug/assets/:id` no MESMO módulo (mesma
 * garantia de ordem). `CrudService` é injetado no service de escrita via
 * @Global do CrudModule (precedente `PROJECT_DB_FACTORY` em
 * `agenda.module.ts` — NÃO se importa CrudModule aqui: o import mudaria o
 * DFS do grafo e o posicionamento anti-shadow das specs vizinhas). O leitor
 * de conteúdo resolve `StorageService` TARDE via ModuleRef (lazy) para não
 * adicionar aresta de grafo na ordem de inicialização.
 */
import { Module } from "@nestjs/common"
import { ModuleRef } from "@nestjs/core"

import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { StorageService } from "../storage/storage.service"
import { AuthModule } from "../auth/auth.module"
import { AssetsController } from "./assets.controller"
import { AssetsService } from "./assets.service"
import { AssetsEscritaController } from "./assets.escrita.controller"
import { AssetsEscritaService } from "./assets.escrita.service"
import {
  ASSETS_ESCRITA_RESOLVEDOR,
  ASSETS_LEITOR_CONTEUDO,
  criarLeitorConteudoStorage,
  criarResolvedorEscritaAssetsPadrao,
  type LeitorDeConteudoAssets,
  type ResolvedorDeEscritaAssets,
} from "./assets.escrita"
import {
  ASSETS_REPOSITORIO_RESOLVEDOR,
  criarResolvedorAssetsPadrao,
  type ResolvedorDeRepositorioAssets,
} from "./assets.repositorio"

@Module({
  imports: [AuthModule],
  controllers: [AssetsController, AssetsEscritaController],
  providers: [
    AssetsService,
    AssetsEscritaService,
    {
      provide: ASSETS_REPOSITORIO_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeRepositorioAssets =>
        criarResolvedorAssetsPadrao(factory),
    },
    {
      provide: ASSETS_ESCRITA_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeEscritaAssets =>
        criarResolvedorEscritaAssetsPadrao(factory),
    },
    {
      // StorageService resolvido TARDE (no primeiro hash calculado): evita
      // aresta nova no grafo de módulos e a ordem DFS de StorageModule.
      provide: ASSETS_LEITOR_CONTEUDO,
      inject: [ModuleRef],
      useFactory: (moduleRef: ModuleRef): LeitorDeConteudoAssets =>
        criarLeitorConteudoStorage(() =>
          // Precedente literal: vitrine-ia.escopo.ts (storage sem aresta de
          // módulo) — mesma resolução tardia pelo container inteiro.
          moduleRef.get(StorageService, { strict: false }),
        ),
    },
  ],
  exports: [
    AssetsService,
    AssetsEscritaService,
    ASSETS_REPOSITORIO_RESOLVEDOR,
    ASSETS_ESCRITA_RESOLVEDOR,
    ASSETS_LEITOR_CONTEUDO,
  ],
})
export class AssetsModule {}
