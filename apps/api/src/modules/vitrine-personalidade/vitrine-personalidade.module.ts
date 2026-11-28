/**
 * VitrinePersonalidadeModule — consumidor interno do contrato do gerador de
 * personalidades (macro #10, posição 5/11 — subtarefa 2).
 *
 * Sem controllers: provisionamento e endpoints são de outras subtarefas;
 * expor rota aqui anteciparia escopo. O serviço fica pronto para ser
 * injetado por quem for persistir `agentes_provisionados.personalidade`.
 *
 * Importa `EnvModule` (mesmo padrão de `ForjadorModule`). O transporte HTTP
 * é vinculado ao token `PERSONALIDADE_TRANSPORTE` (classe
 * `HttpPersonalidadeTransporte`), permitindo substituição em teste e por
 * provedores futuros sem tocar no cliente tipado.
 *
 * O módulo não registra rotas, então sua posição no array de imports do
 * AppModule é irrelevante para o stack do Express (a lição da ordem —
 * rotas estáticas antes de `:slug/:resource` — vale só para controllers).
 */
import { Module } from "@nestjs/common"
import { EnvModule } from "../../config/env.module"
import { HttpPersonalidadeTransporte } from "./personalidade.bridge"
import { VitrinePersonalidadeService } from "./personalidade.service"
import { PERSONALIDADE_TRANSPORTE } from "./personalidade.tipos"

@Module({
  imports: [EnvModule],
  providers: [
    VitrinePersonalidadeService,
    { provide: PERSONALIDADE_TRANSPORTE, useClass: HttpPersonalidadeTransporte },
  ],
  exports: [VitrinePersonalidadeService, PERSONALIDADE_TRANSPORTE],
})
export class VitrinePersonalidadeModule {}
