/**
 * GestaoOrganizacoesModule — endpoints HTTP de administração de
 * organizações e colaboradores do gestao-de-tarefas-global (macro #10,
 * subtarefa 1). O service existe desde a macro #2 (subtarefa 3) mas nunca
 * foi ligado: este módulo registra controller + service e expõe as rotas
 * `:slug/admin/...`.
 *
 * Registro: importado em apps/api/src/app.module.ts ANTES do HelpDeskModule —
 * que é o primeiro importador estático de CrudModule no grafo. O scanner do
 * Nest insere CrudModule no grafo quando percorre as dependências do módulo
 * que o importa (DFS) e o RoutesScanner registra controllers na ordem de
 * inserção; logo, só aparece antes do `CrudModule,` na lista de imports do
 * AppModule quem NÃO importa CrudModule (direta ou transitivamente) antes
 * de si. As rotas `:slug/admin/...` (3+ segmentos, literal `admin`) precisam
 * ser casadas antes do CRUD `:slug/:resource/:id`, que interpretaria `admin`
 * como resource (lição 2026-11-27: a ordem de registro define o
 * sombreamento de rotas do projeto). Rotas de 2 segmentos do CRUD
 * (`:slug/colaboradores`, `:slug/notificacoes`, ...) seguem intactas — os
 * caminhos não se sobrepõem.
 *
 * Dependências:
 * - AuthModule: JwtService (via JwtModule) para o JwtAuthGuard;
 * - PROJECT_DB_FACTORY (@Global via CrudModule) — banco projeto_<id> — e
 *   EscopoOrganizacaoGuard (@Global via CrudModule) — delegação do
 *   EscopoGestaoOrganizacoesPorSlugGuard (tenancy intra-projeto, macro #2).
 *   NÃO importamos CrudModule aqui: a importação posicionaria CrudModule no
 *   grafo ANTES deste módulo e o CrudController sombrearia as rotas
 *   `:slug/admin/...` (evidência 2026-12-02: stack Express — CRUD nas
 *   camadas ~170, módulos que o importam depois). Providers @Global são
 *   resolvidos sem import estático — mesmo padrão de encomendas-registro,
 *   ocorrencias e painel-portaria;
 * - DatabaseModule (@Global): CORE_DB — validação de usuário global e
 *   elevação de perfil no pivot projetos_usuarios (frontier MASTER do service);
 * - Sem migrations: tabelas organizacoes/colaboradores já existem.
 */
import { Module } from "@nestjs/common"
import { AuthModule } from "../auth/auth.module"
import { GestaoOrganizacoesController } from "./gestao-organizacoes.controller"
import { GestãoOrganizacoesService } from "./gestao-organizacoes.service"

@Module({
  imports: [AuthModule],
  controllers: [GestaoOrganizacoesController],
  providers: [GestãoOrganizacoesService],
  exports: [GestãoOrganizacoesService],
})
export class GestaoOrganizacoesModule {}
