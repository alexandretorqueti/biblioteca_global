/**
 * AprovacaoModule — gate humano de aprovação (macro #11, subtarefa 6).
 *
 * - `POST /api/aprovacao/*` (aprovar lote, recusar com rev+1, auto-publish
 *   admin-only). O módulo é registrado ANTES do CrudModule no app.module —
 *   rotas estáticas sob `aprovacao` vencem o padrão `:slug/:resource`
 *   (mesma lição de `geracao`/`cofre`/`storage`).
 * - `AuthModule` nos imports: JwtAuthGuard/ProjectScopeGuard precisam de
 *   `JwtService`/`AUTH_REPOSITORY` no grafo — sem isso o boot quebra e o
 *   app-module-di.spec falha em "JwtAuthGuard (?, Reflector)" (lição do
 *   gate DI; ver GeracaoController no orquestrador).
 * - `OrquestradorModule` fornece o `EnfileiradorService` exportado — a
 *   recusa enfileira a regeneração pelo mesmo caminho canônico da geração
 *   (custo estimado ANTES da fila, chave job+rev preservada).
 * - `APROVACAO_RESOLVEDOR` default: banco do projeto via PROJECT_DB_FACTORY
 *   (CrudModule é @Global); em teste sobrescreve-se o token com
 *   `ResolvedorAprovacaoMemoria` — nenhum MySQL na suíte unitária.
 */
import { Module } from "@nestjs/common"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { AuthModule } from "../auth/auth.module"
import { OrquestradorModule } from "../orquestrador/orquestrador.module"
import { AprovacaoController } from "./aprovacao.controller"
import { AprovacaoService } from "./aprovacao.service"
import {
  APROVACAO_RESOLVEDOR,
  criarResolvedorAprovacaoPadrao,
  type ResolvedorDeAprovacao,
} from "./aprovacao.repositorio"

@Module({
  imports: [AuthModule, OrquestradorModule],
  controllers: [AprovacaoController],
  providers: [
    {
      provide: APROVACAO_RESOLVEDOR,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorDeAprovacao =>
        criarResolvedorAprovacaoPadrao(factory),
    },
    AprovacaoService,
  ],
  exports: [AprovacaoService, APROVACAO_RESOLVEDOR],
})
export class AprovacaoModule {}
