/**
 * VitrinePublicaModule — endpoints públicos da vitrine (macro #10):
 * conteúdo (`GET /vitrine/conteudo`), pedidos (`POST/GET
 * /vitrine/pedidos[...]`, posição 3/11) e checkout MP + webhook público
 * (`POST /vitrine/pedidos/:token/checkout`, `POST /vitrine/pagamentos/webhook`,
 * posição 4/11 — subtarefa 1).
 *
 * Sem imports de auth: as rotas são públicas por construção (sem guard no
 * controller; ThrottlerGuard global protege). `CORE_DB` e
 * `PROJECT_DB_FACTORY` são globais (exportados por DatabaseModule e
 * CrudModule @Global), então o service os injeta diretamente — mesmo padrão
 * de OcorrenciasModule/HelpdeskModule. `EnvService` é provider global
 * (EnvModule) — usado pelo service de pedidos (VITRINE_DOCUMENTOS_DIR /
 * VITRINE_UPLOAD_MAX_BYTES / VITRINE_WEB_BASE_URL).
 *
 * Importa BillingModule para injetar PSP_BILLING_GATEWAY (MercadoPagoAdapter)
 * no checkout e validação de webhook — SEM modificar o adaptador nem as rotas
 * do billing do motor (`/api/billing/*` intactas).
 *
 * Importa VitrineIngestModule (posição 6/11 — subtarefa 1) para injetar o
 * gatilho pós-pagamento em `VitrinePedidosService.receberWebhook`. Direção
 * única vitrine-publica → vitrine-ingest (sem ciclo de módulos).
 *
 * Importa VitrineProvisionamentoModule (posição 7/11 — subtarefa 2) para o
 * kick do worker no MESMO ponto do gatilho de ingest (primeira transição a
 * 'pago'). Direção única vitrine-publica → vitrine-provisionamento; o
 * worker resolve o banco por proxy lazy (padrão VITRINE_INGEST_DB), nunca
 * importa este módulo de volta.
 *
 * Registra o VitrineAssinaturasReconciler (tarefa 1268/S5 — R4): job
 * periódico no MESMO padrão de ciclo de vida do worker de provisionamento
 * (OnModuleInit/OnModuleDestroy + setInterval unref). Reconcilia assinaturas
 * da vitrine (resgate de webhooks de renovação via PSP) usando o
 * PSP_BILLING_GATEWAY e o BILLING_ALERT_SENDER já exportados pelo
 * BillingModule importado acima — nenhuma rota nova e nenhuma mudança no
 * billing do motor.
 *
 * Registro: PRIMEIRO import do AppModule — rotas estáticas sob `vitrine/`
 * precisam ser descobertas antes de `:slug/:resource` do CrudModule
 * (lição verificada na subtarefa 1 da posição 2/11; manter).
 */
import { Module } from "@nestjs/common"
import { BillingModule } from "../billing/billing.module"
import { VitrineIngestModule } from "../vitrine-ingest/vitrine-ingest.module"
import { VitrineProvisionamentoModule } from "../vitrine-provisionamento/vitrine-provisionamento.module"
import { VitrineAssinaturasReconciler } from "./vitrine-assinaturas-reconciler"
import { VitrinePedidosEmailModule } from "./vitrine-pedidos-email.module"
import { VitrinePublicaController } from "./vitrine-publica.controller"
import { VitrinePublicaService } from "./vitrine-publica.service"
import { VitrinePedidosService } from "./vitrine-pedidos.service"

@Module({
  imports: [BillingModule, VitrineIngestModule, VitrineProvisionamentoModule, VitrinePedidosEmailModule],
  controllers: [VitrinePublicaController],
  providers: [VitrinePublicaService, VitrinePedidosService, VitrineAssinaturasReconciler],
  exports: [VitrinePublicaService, VitrinePedidosService],
})
export class VitrinePublicaModule {}
