/**
 * VitrineWhatsappModule — canal WhatsApp da vitrine (macro #10, posição
 * 8/11 — subtarefa 1): pareamento QR (gerar/regerar/poll) e alcance com
 * propagação ao agente. REQ-F-018, REQ-F-019, REQ-I-004, REQ-D-009.
 *
 * Rotas públicas sob `vitrine/pedidos/:token/whatsapp*` (controller próprio
 * com `@Public()`). Grafo de dependências SEM ciclos:
 * - vitrine-whatsapp → vitrine-publica: reuso do `obterDbProjeto()` canônico
 *   (database nunca vem do payload) — direção única (vitrine-publica não
 *   importa este módulo);
 * - vitrine-whatsapp → vitrine-provisionamento: reuso da bridge do OpenClaw
 *   Console (`escreverArquivosContexto` — PUT files aditivo por arquivo);
 * - o transporte do BFF de WhatsApp é vinculado ao token
 *   `WHATSAPP_VITRINE_TRANSPORTE` (classe `HttpWhatsappVitrineTransporte`,
 *   padrão personalidade/provisionamento) — substituível em teste sem rede;
 * - o módulo canais-whatsapp (tenants) NÃO é importado nem alterado: os
 *   contratos de gateway vêm apenas de `@biblioteca-global/shared`.
 *
 * Consumido pelo CRUD do painel via hook `posEscrita` da VitrineIaEscopo —
 * o crud.module resolve o serviço por `ModuleRef` (lazy, strict:false),
 * portanto NÃO há import estático CrudModule ↔ vitrine-whatsapp.
 *
 * `EnvModule` fornece o `EnvService` (RF-22 — upstream/token lidos por
 * chamada). Registro no AppModule logo após VitrinePublicaModule e ANTES do
 * CrudModule (lição da ordem das rotas: `vitrine/...` vence `:slug/:resource`).
 */
import { Module } from "@nestjs/common"
import { EnvModule } from "../../config/env.module"
import { VitrinePublicaModule } from "../vitrine-publica/vitrine-publica.module"
import { VitrineProvisionamentoModule } from "../vitrine-provisionamento/vitrine-provisionamento.module"
import { HttpWhatsappVitrineTransporte } from "./whatsapp.bridge"
import { WHATSAPP_VITRINE_TRANSPORTE } from "./whatsapp.tipos"
import { VitrineWhatsappController } from "./vitrine-whatsapp.controller"
import { VitrineWhatsappService } from "./vitrine-whatsapp.service"

@Module({
  imports: [EnvModule, VitrinePublicaModule, VitrineProvisionamentoModule],
  controllers: [VitrineWhatsappController],
  providers: [
    VitrineWhatsappService,
    { provide: WHATSAPP_VITRINE_TRANSPORTE, useClass: HttpWhatsappVitrineTransporte },
  ],
  exports: [VitrineWhatsappService, WHATSAPP_VITRINE_TRANSPORTE],
})
export class VitrineWhatsappModule {}
