/**
 * FluxoModule — máquina de estados do Marketing Global (macro #11, tarefa
 * "Painel de produção", subtarefa 1).
 *
 * Provider-only, SEM controller: `MaquinaFluxoService` é função pura
 * (nenhum repositório, nenhuma conexão) consumida por injeção pelo kanban
 * `/producao` (subtarefa seguinte, transições server-side auditadas) e pelos
 * pipelines. Por não expor rotas, a ordem no `app.module.ts` é irrelevante
 * para o stack Express — nada sombreia o padrão `:slug/:resource` do
 * CrudModule (mesma regra documentada do OrquestradorModule).
 */
import { Module } from "@nestjs/common"
import { MaquinaFluxoService } from "./maquina-fluxo.service"

@Module({
  providers: [MaquinaFluxoService],
  exports: [MaquinaFluxoService],
})
export class FluxoModule {}
