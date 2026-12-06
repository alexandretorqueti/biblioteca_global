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
 * pack nas chaves canônicas do storage. O `RealtimeModule` entra pelo
 * `RealtimeService` consumido pelo `AgendadorPublicacaoService` (subtarefa 3:
 * notificação in-app do pack pronto, com fallback `audit_log` — o worker não
 * publica nada, v1 é manual). `CORE_DB` chega via DatabaseModule @Global.
 *
 * Ordem no `app.module.ts`: registrado ANTES do CrudModule para as rotas
 * `agenda/*` vencerem o catch-all `:slug/:resource` (3 segmentos; mesma regra
 * documentada de Fluxo/Orquestrador). Desde a subtarefa 5 vale também para a
 * rota PÚBLICA `p/:code` (2 segmentos, `ShortlinkController`): o módulo já é
 * importado antes do HelpDesk (primeiro importador do CrudModule), então a
 * estática `p/:code` registra antes do padrão `:slug/:resource` no Express.
 */
import { Module } from "@nestjs/common"

import { AuthModule } from "../auth/auth.module"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { CORE_DB, type CoreDb } from "../../database/database.module"
import { ContasModule } from "../contas/contas.module"
import { FluxoModule } from "../fluxo/fluxo.module"
import { RealtimeModule } from "../realtime/realtime.module"
import { StorageModule } from "../storage/storage.module"
import { YoutubeModule } from "../youtube/youtube.module"
import { AgendaController } from "./agenda.controller"
import { ShortlinkController } from "./shortlink.controller"
import { ShortlinkService } from "./shortlink.service"
import {
  AGENDA_REPOSITORIO_RESOLVEDOR,
  criarResolvedorAgendaPadrao,
  type ResolvedorDeRepositorioAgenda,
} from "./agenda.repositorio"
import {
  AGENDA_PROJETOS_LISTEIRO,
  AgendadorPublicacaoService,
  criarListadorProjetosAgendaPadrao,
  type ListadorDeProjetosAgenda,
} from "./agendador-publicacao.worker"
import { AgendaService } from "./agenda.service"
import { PackService } from "./pack.service"

@Module({
  imports: [AuthModule, FluxoModule, StorageModule, RealtimeModule, ContasModule, YoutubeModule],
  controllers: [AgendaController, ShortlinkController],
  providers: [
    AgendaService,
    PackService,
    // Subtarefa 5: shortlink público (GET /api/p/:code) — resolve projeto pelo
    // slug fixo no core (mesma porta do worker) e conta cliques best-effort.
    ShortlinkService,
    // Subtarefa 3: worker "na hora" — instancia junto do módulo (eager como
    // BillingReconciler); onModuleInit liga o setInterval(.unref()).
    AgendadorPublicacaoService,
    {
      provide: AGENDA_REPOSITORIO_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeRepositorioAgenda =>
        criarResolvedorAgendaPadrao(factory),
    },
    {
      provide: AGENDA_PROJETOS_LISTEIRO,
      inject: [CORE_DB],
      useFactory: (coreDb: CoreDb): ListadorDeProjetosAgenda =>
        criarListadorProjetosAgendaPadrao(coreDb),
    },
  ],
  exports: [AgendaService, PackService, AGENDA_REPOSITORIO_RESOLVEDOR],
})
export class AgendaModule {}
