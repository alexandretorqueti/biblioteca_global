import { Module, OnModuleInit } from '@nestjs/common';
import { GerenteAgentesController } from './gerenteagentes.controller';
import { GerenteAgentesService } from './gerenteagentes.service';
import { TaskStatusPollerService } from './task-status-poller.service';
import { GitInspectorService } from './git-inspector.service';
import { AuthModule } from '../../../apps/api/src/modules/auth/auth.module';
import { ProvisionModule } from '../../../apps/api/src/modules/provision/provision.module';
import { VendasModule } from '../../../apps/api/src/modules/vendas/vendas.module';
import { IsaChatController, IsaChatService, IsaChatBridgeService } from './isa-chat';
import { MotorIngestController } from './motor-ingest.controller';
import { RealtimeModule } from '../../../apps/api/src/modules/realtime/realtime.module';
import { RealtimeGateway } from '../../../apps/api/src/modules/realtime/realtime.gateway';
import { OperationalFeedService } from './operational-feed';
import { RealtimeMutationBoundaryService } from './realtime-mutation-boundary.service';
import { ReversionsRegistradaService } from './reversoes-registrada.service';
import { ReversoesRegistradasController } from './reversoes-registradas.controller';

@Module({
  imports: [AuthModule, ProvisionModule, VendasModule, RealtimeModule],
  controllers: [GerenteAgentesController, IsaChatController, MotorIngestController, ReversoesRegistradasController],
  providers: [
    GerenteAgentesService,
    TaskStatusPollerService,
    GitInspectorService,
    IsaChatService,
    IsaChatBridgeService,
    OperationalFeedService,
    RealtimeMutationBoundaryService,
    ReversionsRegistradaService,
  ],
  exports: [
    GerenteAgentesService,
    TaskStatusPollerService,
    GitInspectorService,
    IsaChatService,
    IsaChatBridgeService,
    OperationalFeedService,
    RealtimeMutationBoundaryService,
  ],
})
export class GerenteAgentesModule implements OnModuleInit {
  constructor(
    private readonly poller: TaskStatusPollerService,
    private readonly service: GerenteAgentesService,
    private readonly realtimeGateway: RealtimeGateway,
  ) {}

  onModuleInit() {
    // Inicia polling do motor DEV como fallback de reconciliação (30s)
    // O caminho principal de atualização agora é o WebSocket via eventos
    this.poller.startPolling(30000);
    // Registra o provider de snapshot do mapa para o canal WebSocket 'map'
    this.realtimeGateway.setMapSnapshotProvider((projectId) =>
      this.service.construirSnapshotMapa(projectId)
    );
    // task-p2-1298/2212 (B5): provider de snapshot de detalhe para o canal
    // WebSocket 'task' — task_snapshot no subscribe (contrato §4.2).
    this.realtimeGateway.setTaskDetailSnapshotProvider(({ projectId, taskId }) =>
      this.service.snapshotDetalheTarefa(projectId, taskId)
    );
  }
}
