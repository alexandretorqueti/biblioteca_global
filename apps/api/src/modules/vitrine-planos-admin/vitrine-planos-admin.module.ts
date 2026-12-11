/**
 * VitrinePlanosAdminModule — superfície admin do pricing single-source
 * (tarefa pricing-ssot, R3 — subtarefa 3): CRUD de `core.planos_produto` +
 * vínculo `plano_produto_slug` das `planos` da vitrine.
 *
 * Registra também o `VitrineAssinaturasAdminController` (tarefa 1268/S7 —
 * R6): cancelamento de assinatura pelo painel sob os mesmos guards admin, no
 * MESMO módulo porque a direção de dependência já existe
 * (vitrine-planos-admin → vitrine-publica, que exporta o
 * `VitrinePedidosService` dono do fluxo de cancelamento).
 *
 * `CORE_DB` é global (DatabaseModule) — injetado direto. `AuthModule` fornece
 * `AUTH_REPOSITORY` ao `ProjectScopeGuard` e o `JwtModule` ao `JwtAuthGuard`
 * (mesmo wiring do VendasModule para o aceite de pedido). O db físico do
 * projeto é resolvido via `VitrinePublicaService` (sem duplicar a resolução
 * slug→id→factory); direção única vitrine-planos-admin → vitrine-publica.
 *
 * Na S8 (R7) o mesmo módulo ganha o `VitrineAssinaturasAdminService` — tela
 * de assinaturas (lista, lançamento manual de PIX avulso e comprovantes).
 * Dependenças novas entram por imports já existentes: o service de
 * inadimplência é exportado pelo VitrinePublicaModule (reativação sem PSP,
 * R5) e o `StorageService` pelo StorageModule (binário do comprovante no
 * storage canônico `asset/<id>/<arquivo>`, módulo de assets macro #11).
 */
import { Module } from "@nestjs/common"
import { AuthModule } from "../auth/auth.module"
import { StorageModule } from "../storage/storage.module"
import { VitrinePublicaModule } from "../vitrine-publica/vitrine-publica.module"
import {
  PlanosProdutoAdminController,
  VitrinePlanosVinculoController,
} from "./planos-produto-admin.controller"
import { VitrineAssinaturasAdminController } from "./vitrine-assinaturas-admin.controller"
import { VitrineAssinaturasAdminService } from "./vitrine-assinaturas-admin.service"
import { PlanosProdutoAdminService } from "./planos-produto-admin.service"

@Module({
  imports: [AuthModule, StorageModule, VitrinePublicaModule],
  controllers: [PlanosProdutoAdminController, VitrinePlanosVinculoController, VitrineAssinaturasAdminController],
  providers: [PlanosProdutoAdminService, VitrineAssinaturasAdminService],
})
export class VitrinePlanosAdminModule {}
