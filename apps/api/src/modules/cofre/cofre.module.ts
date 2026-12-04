/**
 * CofreModule — cofre cifrado server-side (macro #11 "Fundação", subtarefa 4
 * — REQ-NF-005/REQ-I-006/REQ-F-027).
 *
 * Wiring:
 * - `COFRE_REPOSITORIO_RESOLVER` default: resolve o repositório `cofre` do
 *   banco do projeto via `PROJECT_DB_FACTORY` (CrudModule é @Global — o
 *   token chega sem import explícito, e NÃO importar CrudModule preserva a
 *   ordem de rotas: as estáticas `cofre/...` precisam nascer ANTES do padrão
 *   `:slug/:resource` no stack do Express — lição GestaoOrganizacoes).
 * - Em teste, sobrescreve-se o token com `RepositorioCofreMemoria`
 *   (`overrideProvider`) — nenhum MySQL é necessário na suíte unitária.
 * - `CofreService` é exportado: o consumo por ponteiro
 *   (`contas.credencial_ref`, `provedores_modelos.chave_ref`) acontece
 *   server-side, por injeção — nunca por rota.
 */
import { Module } from "@nestjs/common"
import { EnvModule } from "../../config/env.module"
import { AuthModule } from "../auth/auth.module"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { CofreCrypto } from "./cofre-crypto"
import { CofreService } from "./cofre.service"
import { CofreController } from "./cofre.controller"
import { criarResolvedorPadrao } from "./cofre-repositorio"
import { COFRE_REPOSITORIO_RESOLVER } from "./cofre-tipos"

@Module({
  imports: [EnvModule, AuthModule],
  controllers: [CofreController],
  providers: [
    CofreCrypto,
    CofreService,
    {
      provide: COFRE_REPOSITORIO_RESOLVER,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory) => criarResolvedorPadrao(factory),
    },
  ],
  exports: [CofreService, CofreCrypto],
})
export class CofreModule {}
