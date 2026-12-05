/**
 * FluxoModule — máquina de estados + transições auditadas do Marketing
 * Global (macro #11, tarefa "Painel de produção", subtarefas 1 e 2).
 *
 * `MaquinaFluxoService` (seq 1) é função pura consumida pelos pipelines e
 * por este módulo; `FluxoService`/`FluxoController` (seq 2) expõem
 * `POST /fluxo/peca/transicao` e `POST /fluxo/brief/status` — o único
 * caminho HTTP de mudança de status pelo painel (recusa segue exclusiva de
 * `POST /geracao/revisao`; entrada em `publicando` bloqueada em v1).
 *
 * Ordem no `app.module.ts`: registrado ANTES do CrudModule para as rotas
 * `fluxo/*` vencerem o padrão catch-all `:slug/:resource` do CRUD (3
 * segmentos; mesma regra documentada do OrquestradorModule). AuthModule
 * entra igual ao OrquestradorModule: JwtService (via JwtModule) e
 * AUTH_REPOSITORY para a tríade de guards — destravou o gate DI no macro-4.
 * `PROJECT_DB_FACTORY` chega via CrudModule @Global (não se importa aqui).
 */
import { Module } from "@nestjs/common"

import { AuthModule } from "../auth/auth.module"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { FluxoController } from "./fluxo.controller"
import {
  criarResolvedorFluxoPadrao,
  FLUXO_REPOSITORIO_RESOLVEDOR,
  type ResolvedorDeRepositorioFluxo,
} from "./fluxo.repositorio"
import { FluxoService } from "./fluxo.service"
import { MaquinaFluxoService } from "./maquina-fluxo.service"

@Module({
  imports: [AuthModule],
  controllers: [FluxoController],
  providers: [
    MaquinaFluxoService,
    FluxoService,
    {
      provide: FLUXO_REPOSITORIO_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeRepositorioFluxo =>
        criarResolvedorFluxoPadrao(factory),
    },
  ],
  exports: [MaquinaFluxoService, FluxoService, FLUXO_REPOSITORIO_RESOLVEDOR],
})
export class FluxoModule {}
