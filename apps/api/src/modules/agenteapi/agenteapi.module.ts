/**
 * AgenteApiModule — API de agentes (facade do papel Produtor): macro #11,
 * posição 12/14, subtarefa 2 (UC-10/REQ-F-003/REQ-NF-007).
 *
 * Wiring:
 * - `ApiKeysModule` importa o `APIKEYS_REPOSITORIO_RESOLVEDOR` (o ApiKeyGuard
 *   autentica via `api_keys.token_hash` no banco do projeto pinado) e o
 *   módulo já traz Cofre/Auth no grafo — nada daqui redeclara.
 * - `FluxoModule` fornece `MaquinaFluxoService` (gate da aresta
 *   gerando→pronta + checklist §11) e `FluxoService` (escrita canônica da
 *   transição de peça, com auditoria atômica).
 * - `StorageModule` fornece `StorageService` (leitura de artefatos — a facade
 *   só expõe GETs).
 * - `PROJECT_DB_FACTORY` chega via CrudModule @Global (não se importa:
 *   importar CrudModule aqui reordenaria rotas — a factory é global).
 * - `AGENTEAPI_REPOSITORIO_RESOLVEDOR` default: banco do projeto via factory;
 *   spec sobrescreve o token com `ResolvedorAgenteApiMemoria` — zero MySQL.
 *
 * Ordem no app.module: ANTES do HelpDeskModule (primeiro importador do
 * CrudModule) — `GET /api/jobs/:id` tem 2 segmentos e o padrão
 * `:slug/:resource` do CRUD sombrearia a facade registrada depois
 * (mesma lição pinada de cofre/apikeys/analytics).
 */
import { Module } from "@nestjs/common"

import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { ApiKeysModule } from "../apikeys/apikeys.module"
import { FluxoModule } from "../fluxo/fluxo.module"
import { StorageModule } from "../storage/storage.module"
import { AgenteApiController } from "./agenteapi.controller"
import { AgenteApiService } from "./agenteapi.service"
import {
  AGENTEAPI_REPOSITORIO_RESOLVEDOR,
  criarResolvedorAgenteApiPadrao,
} from "./agenteapi.repositorio"
import type { ResolvedorDeRepositorioAgenteApi } from "./agenteapi-tipos"
import { ApiKeyGuard } from "./apikey.guard"
import { PrincipalProdutorGuard } from "./principal-produtor.guard"
import { ProjetoFixoService } from "./projeto-fixo.service"

@Module({
  imports: [ApiKeysModule, FluxoModule, StorageModule],
  controllers: [AgenteApiController],
  providers: [
    AgenteApiService,
    ProjetoFixoService,
    ApiKeyGuard,
    PrincipalProdutorGuard,
    {
      provide: AGENTEAPI_REPOSITORIO_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeRepositorioAgenteApi =>
        criarResolvedorAgenteApiPadrao(factory),
    },
  ],
  // Subtarefa 3 (séries programáticas) consume a facade pelo service; o
  // resolvedor fica exportável para specs de integração do mesmo projeto.
  exports: [AgenteApiService, AGENTEAPI_REPOSITORIO_RESOLVEDOR],
})
export class AgenteApiModule {}
