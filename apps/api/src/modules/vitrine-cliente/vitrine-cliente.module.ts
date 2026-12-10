/**
 * VitrineClienteModule — endpoints autenticados do cliente da vitrine
 * (tarefa "Ambiente Administrativo do Cliente" — subtarefa 1).
 *
 * `AuthModule` fornece `AUTH_REPOSITORY` (ProjectScopeGuard) e `JwtModule`
 * (JwtAuthGuard) — mesmo wiring do VitrinePlanosAdminModule. O banco físico
 * do projeto é resolvido via `VitrinePublicaService` (slug fixo → CORE_DB →
 * ProjectDbFactory), sem duplicar a resolução; direção única
 * vitrine-cliente → vitrine-publica (sem ciclo).
 *
 * Registro: ANTES do CrudModule no AppModule (rotas estáticas sob `vitrine/`
 * vencem o padrão `:slug/:resource` — lição mantida desde a macro #10).
 *
 * Subtarefa 4 (tela "Treinamento"): o empurrão dos arquivos de contexto usa o
 * `VitrineProvisionamentoService` (validação de contrato + bridge do console)
 * — direção única vitrine-cliente → vitrine-provisionamento (sem ciclo: o
 * módulo de provisionamento não importa vitrine-cliente nem vitrine-publica).
 *
 * Subtarefa 4 da tarefa "Associação ao WhatsApp" (canal do cliente): o
 * pareamento QR/alcance autenticado reusa o `VitrineWhatsappService` pelas
 * superfícies `*PorAgente` (agente resolvido por sub+e-mail, nunca token) —
 * `VitrineWhatsappModule` já exporta o serviço; direção única
 * vitrine-cliente → vitrine-whatsapp (o módulo de whatsapp não importa
 * vitrine-cliente), então não há ciclo.
 */
import { Module } from "@nestjs/common"
import { AuthModule } from "../auth/auth.module"
import { VitrinePublicaModule } from "../vitrine-publica/vitrine-publica.module"
import { VitrineProvisionamentoModule } from "../vitrine-provisionamento/vitrine-provisionamento.module"
import { VitrineWhatsappModule } from "../vitrine-whatsapp/vitrine-whatsapp.module"
import { VitrineClienteController } from "./vitrine-cliente.controller"
import { VitrineClienteService } from "./vitrine-cliente.service"
import { VitrineClienteTreinamentoController } from "./vitrine-cliente-treinamento.controller"
import { VitrineClienteTreinamentoService } from "./vitrine-cliente-treinamento.service"
import { VitrineClienteWhatsappController } from "./vitrine-cliente-whatsapp.controller"
import { VitrineClienteWhatsappService } from "./vitrine-cliente-whatsapp.service"

@Module({
  imports: [AuthModule, VitrinePublicaModule, VitrineProvisionamentoModule, VitrineWhatsappModule],
  controllers: [
    VitrineClienteController,
    VitrineClienteTreinamentoController,
    VitrineClienteWhatsappController,
  ],
  providers: [VitrineClienteService, VitrineClienteTreinamentoService, VitrineClienteWhatsappService],
})
export class VitrineClienteModule {}
