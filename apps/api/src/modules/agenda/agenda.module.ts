/**
 * AgendaModule — agenda editorial do Marketing Global (macro #11,
 * "Agenda editorial", subtarefa 1).
 *
 * Espelha o `FluxoModule`: `AuthModule` para a tríade de guards (JwtService +
 * AUTH_REPOSITORY) e `MaquinaFluxoService` importado do `FluxoModule` — a
 * máquina §10 é UMA só no sistema (reuso exigido pela subtarefa; validar a
 * aresta `aprovada → agendada` com cópia local seria derivar verdade em duas
 * fontes). `PROJECT_DB_FACTORY` chega via CrudModule @Global (não se importa).
 * O `StorageModule` entra pelo `StorageService` consumido pelo `PackService`
 * (ManualPack — subtarefa 2): leitura de artefatos e gravação imutável do
 * pack nas chaves canônicas do storage.
 *
 * Ordem no `app.module.ts`: registrado ANTES do CrudModule para as rotas
 * `agenda/*` vencerem o catch-all `:slug/:resource` (3 segmentos; mesma regra
 * documentada de Fluxo/Orquestrador).
 */
import { Module } from "@nestjs/common"

import { AuthModule } from "../auth/auth.module"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { FluxoModule } from "../fluxo/fluxo.module"
import { StorageModule } from "../storage/storage.module"
import { AgendaController } from "./agenda.controller"
import {
  AGENDA_REPOSITORIO_RESOLVEDOR,
  criarResolvedorAgendaPadrao,
  type ResolvedorDeRepositorioAgenda,
} from "./agenda.repositorio"
import { AgendaService } from "./agenda.service"
import { PackService } from "./pack.service"

@Module({
  imports: [AuthModule, FluxoModule, StorageModule],
  controllers: [AgendaController],
  providers: [
    AgendaService,
    PackService,
    {
      provide: AGENDA_REPOSITORIO_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeRepositorioAgenda =>
        criarResolvedorAgendaPadrao(factory),
    },
  ],
  exports: [AgendaService, PackService, AGENDA_REPOSITORIO_RESOLVEDOR],
})
export class AgendaModule {}
