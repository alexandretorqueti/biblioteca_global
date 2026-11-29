/**
 * VitrinePlanosAdminModule — superfície admin do pricing single-source
 * (tarefa pricing-ssot, R3 — subtarefa 3): CRUD de `core.planos_produto` +
 * vínculo `plano_produto_slug` das `planos` da vitrine.
 *
 * `CORE_DB` é global (DatabaseModule) — injetado direto. `AuthModule` fornece
 * `AUTH_REPOSITORY` ao `ProjectScopeGuard` e o `JwtModule` ao `JwtAuthGuard`
 * (mesmo wiring do VendasModule para o aceite de pedido). O db físico do
 * projeto é resolvido via `VitrinePublicaService` (sem duplicar a resolução
 * slug→id→factory); direção única vitrine-planos-admin → vitrine-publica.
 */
import { Module } from "@nestjs/common"
import { AuthModule } from "../auth/auth.module"
import { VitrinePublicaModule } from "../vitrine-publica/vitrine-publica.module"
import {
  PlanosProdutoAdminController,
  VitrinePlanosVinculoController,
} from "./planos-produto-admin.controller"
import { PlanosProdutoAdminService } from "./planos-produto-admin.service"

@Module({
  imports: [AuthModule, VitrinePublicaModule],
  controllers: [PlanosProdutoAdminController, VitrinePlanosVinculoController],
  providers: [PlanosProdutoAdminService],
})
export class VitrinePlanosAdminModule {}
