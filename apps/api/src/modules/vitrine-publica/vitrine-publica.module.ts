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
 * Registra o VitrineAssinaturasInadimplenciaService (tarefa 1268/S6 — R5):
 * máquina de estado da inadimplência — ciclo periódico próprio (mesmo padrão
 * OnModuleInit/OnModuleDestroy + setInterval unref do reconciler) que
 * suspende/reativa o atendente no OpenClaw Console e é encadeado no fim da
 * reconciliação S5 (injeção @Optional; trava/idempotência próprias — falha de
 * um não derruba o outro). Injeta VitrineProvisionamentoService (exportado
 * pelo VitrineProvisionamentoModule acima) para ler/escrever os arquivos de
 * contexto; suspensão JAMAIS exclui agente (R5). Cancelamento (R6) e tela
 * admin (R7) são de outras subtarefas — nenhuma rota nova aqui.
 *
 * Registro: PRIMEIRO import do AppModule — rotas estáticas sob `vitrine/`
 * precisam ser descobertas antes de `:slug/:resource` do CrudModule
 * (lição verificada na subtarefa 1 da posição 2/11; manter).
 *
 * Registra o VitrineCuponsCreditoService + o controller admin de estorno
 * (tarefa 1269/S3 — C5): ledger derivado de créditos ao dono (geração na
 * primeira transição paga pelo `VitrinePedidosService`, gancho documentado de
 * renovação para a tarefa de recorrência, saldo/extrato reutilizáveis pelas
 * subtarefas 4/5 e cancelamento por estorno via endpoint admin + eventos
 * refund/chargeback do webhook). Nenhuma rota nova além de
 * `POST /vitrine/admin/pedidos/:id/estorno`; nenhum job/timer. `AuthModule`
 * é importado para o `JwtAuthGuard` do controller admin de estorno (mesma
 * necessidade do `VitrineProvisionamentoModule` para o controller de alertas;
 * o `BillingModule` importa mas não reexporta o `AuthModule`).
 *
 * Registra o VitrineCuponsAdminService + o controller admin de cupons
 * (tarefa 1269/S5 — C7): fila de resgates (aprovar/recusar/marcar-pago,
 * perfil admin) e visão de usos por cupom sob `vitrine/admin/cupons/*`.
 * O CRUD de cupons vive no resource genérico (extensão VitrineIaEscopo).
 * Nenhuma importação nova: o service injeta VitrinePublicaService +
 * VitrineCuponsCreditoService, ambos já providers deste módulo.
 */
import { Module } from "@nestjs/common"
import { AuthModule } from "../auth/auth.module"
import { BillingModule } from "../billing/billing.module"
import { VitrineIngestModule } from "../vitrine-ingest/vitrine-ingest.module"
import { VitrineProvisionamentoModule } from "../vitrine-provisionamento/vitrine-provisionamento.module"
import { VitrineAssinaturasReconciler } from "./vitrine-assinaturas-reconciler"
import { VitrineAssinaturasInadimplenciaService } from "./vitrine-assinaturas-inadimplencia.service"
import { VitrineCuponsService } from "./vitrine-cupons.service"
import { VitrineCuponsCreditoService } from "./vitrine-cupons-credito.service"
import { VitrineCuponsAdminService } from "./vitrine-cupons-admin.service"
import { VitrineCuponsAdminController } from "./vitrine-cupons-admin.controller"
import { VitrineCuponsEstornoController } from "./vitrine-cupons-estorno.controller"
import { VitrinePedidosEmailModule } from "./vitrine-pedidos-email.module"
import { VitrinePublicaController } from "./vitrine-publica.controller"
import { VitrinePublicaService } from "./vitrine-publica.service"
import { VitrinePedidosService } from "./vitrine-pedidos.service"

@Module({
  imports: [AuthModule, BillingModule, VitrineIngestModule, VitrineProvisionamentoModule, VitrinePedidosEmailModule],
  controllers: [VitrinePublicaController, VitrineCuponsEstornoController, VitrineCuponsAdminController],
  providers: [VitrinePublicaService, VitrinePedidosService, VitrineAssinaturasReconciler, VitrineAssinaturasInadimplenciaService, VitrineCuponsService, VitrineCuponsCreditoService, VitrineCuponsAdminService],
  exports: [VitrinePublicaService, VitrinePedidosService, VitrineAssinaturasInadimplenciaService, VitrineCuponsService, VitrineCuponsCreditoService],
})
export class VitrinePublicaModule {}
