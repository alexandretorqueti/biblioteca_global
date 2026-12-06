/**
 * ContasModule — gestão de contas de publicação sobre o cofre (macro #11,
 * "Contas e canais", subtarefa 1 — REQ-F-027/REQ-F-028/REQ-NF-001).
 *
 * Espelha `AprovacaoModule`/`AgendaModule`:
 * - `AuthModule` nos imports: JwtAuthGuard/ProjectScopeGuard precisam de
 *   `JwtService`/`AUTH_REPOSITORY` no grafo — sem isso o boot quebra e o
 *   app-module-di.spec falha em "JwtAuthGuard (?, Reflector)" (lição do gate
 *   DI; mesma exigência documentada em aprovacao.module).
 * - `CofreModule` fornece o `CofreService` exportado — única via de gravação
 *   do segredo (cifrado, chave canônica `conta/<id>/oauth`). O ponteiro vai
 *   para `contas.credencial_ref`; o valor nunca sai do cofre (REQ-I-006).
 * - `PROJECT_DB_FACTORY` chega via CrudModule @Global (não se importa — não
 *   importar CrudModule também preserva a ordem de rotas).
 * - `CONTAS_REPOSITORIO_RESOLVEDOR` default: banco do projeto; em teste
 *   sobrescreve-se o token com `ResolvedorContasMemoria` — nenhum MySQL na
 *   suíte unitária.
 *
 * Ordem no `app.module.ts`: registrado ANTES do CrudModule (na prática, antes
 * do HelpDeskModule, primeiro importador do CRUD) para as rotas `contas/*`
 * vencerem o padrão `:slug/:resource` — mesma lição de agenda/cofre/aprovacao.
 *
 * Teste de conexão (subtarefa 2): `TESTADORES_CONEXAO` é token
 * multi-provider — cada testador registrado entra na lista injetada no
 * registry (um por canalTipo; o curinga `tipos: "*"` do TesterCredencial
 * cobre os 4 tipos hoje). A t13 (OAuth YouTube real) só adiciona aqui mais um
 * `{ provide: TESTADORES_CONEXAO, useExisting: ... }` com `tipos: ["youtube"]`
 * — nenhuma refatoração. `TesteConexaoController` compartilha o prefixo
 * `contas` (padrão agenda/shortlink de dois controllers por módulo).
 *
 * Worker de expiração (subtarefa 3): `ExpiraCredenciaisWorkerService` é
 * provider eager do módulo (mesmo padrão do `AgendadorPublicacaoService`:
 * `onModuleInit` liga `setInterval(.unref())`, `onModuleDestroy` limpa). Ele
 * consome o MESMO `RegistryDeTestadoresConexao` da subtarefa 2 — a decisão de
 * expiração vive num único lugar. `CORE_DB` chega via DatabaseModule @Global
 * (não se importa); o listador de projetos usa o mesmo slug do agendador.
 */
import { Module } from "@nestjs/common"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { CORE_DB, type CoreDb } from "../../database/database.module"
import { AuthModule } from "../auth/auth.module"
import { CofreModule } from "../cofre/cofre.module"
import { ContasController } from "./contas.controller"
import { ContasService } from "./contas.service"
import {
  CONTAS_REPOSITORIO_RESOLVEDOR,
  criarResolvedorContasPadrao,
  type ResolvedorDeRepositorioContas,
} from "./contas.repositorio"
import {
  CONTAS_PROJETOS_LISTEIRO,
  criarListadorProjetosContasPadrao,
  ExpiraCredenciaisWorkerService,
  type ListadorDeProjetosContas,
} from "./expira-credenciais.worker"
import { TesteConexaoController } from "./teste-conexao.controller"
import { TesteConexaoService } from "./teste-conexao.service"
import {
  RegistryDeTestadoresConexao,
  TESTADORES_CONEXAO,
} from "./testadores/testador-conexao"
import { TesterCredencial } from "./testadores/tester-credencial"

@Module({
  imports: [AuthModule, CofreModule],
  controllers: [ContasController, TesteConexaoController],
  providers: [
    ContasService,
    {
      provide: CONTAS_REPOSITORIO_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeRepositorioContas =>
        criarResolvedorContasPadrao(factory),
    },
    // ── teste de conexão (subtarefa 2) ─────────────────────────────────
    TesterCredencial,
    // Multi-provider: a t13 pluga o testador real do YouTube por
    // AUTO-REGISTRO (`registry.adicionar(this)` no construtor de
    // TestadorYoutubeOAuth, fornecido em YoutubeModule) — evita import
    // circular entre os módulos e mantém o curinga para os outros canais.
    { provide: TESTADORES_CONEXAO, useExisting: TesterCredencial },
    RegistryDeTestadoresConexao,
    TesteConexaoService,
    // ── worker de expiração (subtarefa 3) ────────────────────────────────
    ExpiraCredenciaisWorkerService,
    {
      provide: CONTAS_PROJETOS_LISTEIRO,
      inject: [CORE_DB],
      useFactory: (coreDb: CoreDb): ListadorDeProjetosContas =>
        criarListadorProjetosContasPadrao(coreDb),
    },
  ],
  exports: [ContasService, CONTAS_REPOSITORIO_RESOLVEDOR, RegistryDeTestadoresConexao],
})
export class ContasModule {}
