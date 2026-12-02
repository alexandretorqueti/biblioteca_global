/**
 * GestaoOrganizacoesModule — endpoints HTTP de administração de
 * organizações e colaboradores do gestao-de-tarefas-global (macro #10,
 * subtarefa 1). O service existe desde a macro #2 (subtarefa 3) mas nunca
 * foi ligado: este módulo registra controller + service e expõe as rotas
 * `:slug/admin/...`.
 *
 * Registro: importado em apps/api/src/app.module.ts ANTES do CrudModule —
 * as rotas `:slug/admin/...` (3+ segmentos, literal `admin`) precisam ser
 * casadas antes do CRUD `:slug/:resource/:id`, que interpretaria `admin`
 * como resource (lição 2026-11-27: a ordem de registro define o
 * sombreamento de rotas do projeto). Rotas de 2 segmentos do CRUD
 * (`:slug/colaboradores`, `:slug/notificacoes`, ...) seguem intactas — os
 * caminhos não se sobrepõem.
 *
 * Dependências:
 * - AuthModule: JwtService (via JwtModule) para o JwtAuthGuard;
 * - CrudModule: PROJECT_DB_FACTORY (@Global) — banco projeto_<id> — e
 *   EscopoOrganizacaoGuard (@Global) — delegação do
 *   EscopoGestaoOrganizacoesPorSlugGuard (tenancy intra-projeto, macro #2);
 * - DatabaseModule (@Global): CORE_DB — validação de usuário global e
 *   elevação de perfil no pivot projetos_usuarios (frontier MASTER do service);
 * - Sem migrations: tabelas organizacoes/colaboradores já existem.
 */
import { Module } from "@nestjs/common"
import { AuthModule } from "../auth/auth.module"
import { CrudModule } from "../crud/crud.module"
import { GestaoOrganizacoesController } from "./gestao-organizacoes.controller"
import { GestãoOrganizacoesService } from "./gestao-organizacoes.service"

@Module({
  imports: [AuthModule, CrudModule],
  controllers: [GestaoOrganizacoesController],
  providers: [GestãoOrganizacoesService],
  exports: [GestãoOrganizacoesService],
})
export class GestaoOrganizacoesModule {}
