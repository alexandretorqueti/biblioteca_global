/**
 * VitrineProvisionamentoModule — bridge do OpenClaw Console para
 * provisionamento dos agentes da vitrine (macro #10, posição 7/11 —
 * subtarefa 1). REQ-F-016, REQ-I-002.
 *
 * Sem controllers: worker/orquestração (subtarefa 2) injeta o serviço —
 * expor rota aqui anteciparia escopo. O transporte HTTP é vinculado ao
 * token `OPENCLAW_CONSOLE_TRANSPORTE` (classe `HttpOpenClawConsoleTransporte`),
 * permitindo substituição em teste sem rede.
 *
 * Importa `EnvModule` (mesmo padrão de `VitrinePersonalidadeModule`). O
 * módulo não registra rotas, então sua posição no array de imports do
 * AppModule é irrelevante para o stack do Express.
 */
import { Module } from "@nestjs/common"
import { EnvModule } from "../../config/env.module"
import { HttpOpenClawConsoleTransporte } from "./provisionamento.bridge"
import { VitrineProvisionamentoService } from "./provisionamento.service"
import { OPENCLAW_CONSOLE_TRANSPORTE } from "./provisionamento.tipos"

@Module({
  imports: [EnvModule],
  providers: [
    VitrineProvisionamentoService,
    { provide: OPENCLAW_CONSOLE_TRANSPORTE, useClass: HttpOpenClawConsoleTransporte },
  ],
  exports: [VitrineProvisionamentoService, OPENCLAW_CONSOLE_TRANSPORTE],
})
export class VitrineProvisionamentoModule {}
