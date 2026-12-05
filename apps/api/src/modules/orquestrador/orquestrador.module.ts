/**
 * OrquestradorModule — motor de geração do Marketing Global (macro #11,
 * subtarefa 1: contrato de adapter plugável + registry dinâmico).
 *
 * - NÃO expõe rotas próprias (sem controller): o consumo do `ProvedorRegistry`
 *   é server-side, por injeção, pelo executor de jobs (subtarefa seguinte).
 *   Por isso a ordem no `app.module.ts` é irrelevante — nada sombreia o
 *   padrão `:slug/:resource` do CrudModule.
 * - `ORQUESTRADOR_REPOSITORIO_RESOLVER` default: lê `provedores_modelos` do
 *   banco do projeto via `PROJECT_DB_FACTORY` (CrudModule é @Global — mesmo
 *   padrão do CofreModule). Em teste sobrescreve-se o token com
 *   `RepositorioProvedoresModelosMemoria`; nenhum MySQL na suíte unitária.
 * - `ORQUESTRADOR_CREDENCIAIS`: porta estrutural para
 *   `CofreService.resolverPonteiro` — a chave é resolvida em tempo de
 *   execução e jamais devolvida por qualquer método do registry.
 */
import { Module } from "@nestjs/common"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { CofreModule } from "../cofre/cofre.module"
import { CofreService } from "../cofre/cofre.service"
import {
  ORQUESTRADOR_CREDENCIAIS,
  ORQUESTRADOR_REPOSITORIO_RESOLVER,
  ProvedorRegistry,
  criarResolvedorProvedoresPadrao,
} from "./adapters/registry"

@Module({
  imports: [CofreModule],
  providers: [
    {
      provide: ORQUESTRADOR_REPOSITORIO_RESOLVER,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory) => criarResolvedorProvedoresPadrao(factory),
    },
    {
      provide: ORQUESTRADOR_CREDENCIAIS,
      useExisting: CofreService,
    },
    ProvedorRegistry,
  ],
  exports: [ProvedorRegistry],
})
export class OrquestradorModule {}
