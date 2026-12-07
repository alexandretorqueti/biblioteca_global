/**
 * VitrinePersonalidadeModule — consumidor interno do contrato do gerador de
 * personalidades (macro #10, posição 5/11 — subtarefa 2; D3 — 2026-12-07).
 *
 * Sem controllers: provisionamento e endpoints são de outras subtarefas;
 * expor rota aqui anteciparia escopo. O serviço fica pronto para ser
 * injetado por quem for persistir `agentes_provisionados.personalidade`.
 *
 * Importa `EnvModule` e `ForjadorModule` (mesmo padrão de composição de
 * providers internos). DECISÃO DO ALEXANDRE (2026-12-07, GAP D3 do E2E):
 * o binding padrão do token `PERSONALIDADE_TRANSPORTE` é o
 * `PersonalidadeForjadorAdapter` — chama `ForjadorService.forjarPersona()`
 * por injeção de dependência (SEM HTTP externo; nenhum
 * `VITRINE_PERSONALIDADE_BFF_UPSTREAM` é exigido para provisionar). O
 * transporte HTTP (`HttpPersonalidadeTransporte`) permanece exportado do
 * arquivo original (`personalidade.bridge.ts`) como API pública — apenas
 * sai do binding do módulo.
 *
 * O módulo não registra rotas, então sua posição no array de imports do
 * AppModule é irrelevante para o stack do Express (a lição da ordem —
 * rotas estáticas antes de `:slug/:resource` — vale só para controllers).
 */
import { Module } from "@nestjs/common"
import { EnvModule } from "../../config/env.module"
import { ForjadorModule } from "../forjador/forjador.module"
import { PersonalidadeForjadorAdapter } from "./personalidade.forjador.adapter"
import { VitrinePersonalidadeService } from "./personalidade.service"
import { PERSONALIDADE_TRANSPORTE } from "./personalidade.tipos"

@Module({
  imports: [EnvModule, ForjadorModule],
  providers: [
    VitrinePersonalidadeService,
    { provide: PERSONALIDADE_TRANSPORTE, useClass: PersonalidadeForjadorAdapter },
  ],
  exports: [VitrinePersonalidadeService, PERSONALIDADE_TRANSPORTE],
})
export class VitrinePersonalidadeModule {}
