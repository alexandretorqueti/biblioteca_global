/**
 * SeriesModule — série programática UC-06 (macro #11 pos. 12/14, subtarefa 4).
 *
 * - `POST /api/series` (JWT admin/gerente): tema-mestre → N (2..50) variações
 *   via adapter LLM vigente → N briefs `rascunho` numerados vinculados à série
 *   (`briefs.serie_id`, lacuna registrada na ESPEC-CRUD + migration 0004) →
 *   `series.status` rascunho→gerada. Custo da geração registrado em `jobs`
 *   sem exceção. NADA enfileira: aprovação Admin pelo fluxo existente continua
 *   sendo o único portão para a fila.
 * - Registrado ANTES do HelpDeskModule/CrudModule no app.module: rotas
 *   estáticas sob `series` vencem o catch-all `:slug/:resource` do CRUD
 *   (mesma lição de geracao/cofre/storage/agenteapi).
 * - `AuthModule` nos imports: JwtAuthGuard/ProjectScopeGuard precisam de
 *   `JwtService`/`AUTH_REPOSITORY` no grafo (lição do gate DI — app-module-di).
 * - `OrquestradorModule` fornece `ProvedorRegistry` (adapter llm vigente).
 * - Tokens `SERIES_REPOSITORIO_RESOLVEDOR`/`SERIES_LLM_PORTA` sobrescritos em
 *   teste: `RepositorioSeriesMemoria` + fake de LLM — nenhum MySQL e nenhum
 *   provedor real na suíte (custo zero nos testes).
 */
import { Module } from "@nestjs/common"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { AuthModule } from "../auth/auth.module"
import { OrquestradorModule } from "../orquestrador/orquestrador.module"
import { ProvedorRegistry } from "../orquestrador/adapters/registry"
import { SeriesController } from "./series.controller"
import { SeriesService } from "./series.service"
import { PortaLlmSerieRegistry } from "./series.llm"
import {
  SERIES_LLM_PORTA,
  SERIES_REPOSITORIO_RESOLVEDOR,
  type PortaLlmSerie,
  type ResolvedorDeRepositorioSeries,
} from "./series-tipos"
import { criarResolvedorSeriesPadrao } from "./series.repositorio"

@Module({
  imports: [AuthModule, OrquestradorModule],
  controllers: [SeriesController],
  providers: [
    {
      provide: SERIES_REPOSITORIO_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeRepositorioSeries =>
        criarResolvedorSeriesPadrao(factory),
    },
    {
      provide: SERIES_LLM_PORTA,
      inject: [ProvedorRegistry],
      useFactory: (registry: ProvedorRegistry): PortaLlmSerie => new PortaLlmSerieRegistry(registry),
    },
    SeriesService,
  ],
  exports: [SeriesService, SERIES_REPOSITORIO_RESOLVEDOR, SERIES_LLM_PORTA],
})
export class SeriesModule {}
