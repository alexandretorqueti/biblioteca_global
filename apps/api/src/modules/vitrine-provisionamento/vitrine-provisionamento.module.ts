/**
 * VitrineProvisionamentoModule — bridge do OpenClaw Console + worker de
 * provisionamento pós-pagamento dos agentes da vitrine (macro #10, posição
 * 7/11 — subtarefa 1: bridge; subtarefa 2: worker/orquestração).
 * REQ-F-016, REQ-F-017, REQ-F-020, REQ-I-002.
 *
 * Sem controllers de provisionamento: o gatilho é interno (kick no webhook de
 * `VitrinePedidosService`) e a reconciliação periódica. A exceção é
 * `VitrineAlertasController` (posição 10/11 — subtarefa 2): GET administrativo
 * `vitrine/admin/alertas`, somente-leitura, guardado a admin Global — expõe os
 * alertas de falha que o worker persiste antes de notificar. O transporte HTTP é vinculado ao token
 * `OPENCLAW_CONSOLE_TRANSPORTE` (classe `HttpOpenClawConsoleTransporte`),
 * permitindo substituição em teste sem rede.
 *
 * Direção do grafo (mesma decisão de `vitrine-ingest.module.ts`):
 * vitrine-publica → vitrine-provisionamento, NUNCA o contrário. Este módulo
 * NÃO importa `VitrinePublicaModule` nem `BillingModule`:
 * - `PROVISIONAMENTO_DB` é proxy LAZY que resolve `VitrinePublicaService`
 *   via `ModuleRef` (`strict: false`) — reuso do `obterDbProjeto()` canônico
 *   (database nunca vem de payload);
 * - `PROVISIONAMENTO_ALERTAS` resolve o `BILLING_ALERT_SENDER` exported do
 *   BillingModule no momento do envio (mesma técnica; alerta à Global usa o
 *   Telegram já configurado, sem duplicar o provider).
 *
 * `EnvModule` fornece o `EnvService` (RF-22). `AuthModule` é importado para as
 * dependências dos guards da rota administrativa (JwtService + `AUTH_REPOSITORY`
 * do `ProjectScopeGuard`) e, desde a task-p16-1262, também para o cadastro do
 * cliente na entrega (o worker usa `AUTH_REPOSITORY`/`USUARIOS_REPOSITORY` como
 * dependências opcionais — grafo de auth/usuarios independente da vitrine, sem
 * ciclo). O módulo registra apenas `VitrineAlertasController`.
 */
import { Module } from "@nestjs/common"
import { ModuleRef } from "@nestjs/core"
import { EnvModule } from "../../config/env.module"
import { AuthModule } from "../auth/auth.module"
import type { BillingAlertSender } from "../billing/billing-reconciler"
import { VitrineIngestModule } from "../vitrine-ingest/vitrine-ingest.module"
import { VitrinePersonalidadeModule } from "../vitrine-personalidade/vitrine-personalidade.module"
import { VitrinePedidosEmailModule } from "../vitrine-publica/vitrine-pedidos-email.module"
import { VitrinePublicaService } from "../vitrine-publica/vitrine-publica.service"
import { UsuariosModule } from "../usuarios/usuarios.module"
import { VitrineAlertasController } from "./vitrine-alertas.controller"
import { VitrineAlertasService } from "./vitrine-alertas.service"
import { HttpOpenClawConsoleTransporte } from "./provisionamento.bridge"
import { VitrineProvisionamentoService } from "./provisionamento.service"
import { OPENCLAW_CONSOLE_TRANSPORTE } from "./provisionamento.tipos"
import {
  PROVISIONAMENTO_ALERTAS,
  PROVISIONAMENTO_DB,
  VitrineProvisionamentoWorker,
  type ProvisionamentoDb,
} from "./provisionamento.worker"

@Module({
  imports: [EnvModule, AuthModule, UsuariosModule, VitrineIngestModule, VitrinePersonalidadeModule, VitrinePedidosEmailModule],
  controllers: [VitrineAlertasController],
  providers: [
    VitrineProvisionamentoService,
    VitrineAlertasService,
    { provide: OPENCLAW_CONSOLE_TRANSPORTE, useClass: HttpOpenClawConsoleTransporte },
    VitrineProvisionamentoWorker,
    {
      provide: PROVISIONAMENTO_DB,
      inject: [ModuleRef],
      useFactory: (moduleRef: ModuleRef): ProvisionamentoDb => {
        // Mesma resolução lazy do serviço canônico (sem importar o módulo):
        // `obterDbProjeto()` para o banco do projeto e `obterProjetoId()`
        // para o vínculo do cliente no core (task-p16-1262).
        const obterVitrine = (): VitrinePublicaService => {
          const vitrine = moduleRef.get(VitrinePublicaService, {
            strict: false,
          }) as VitrinePublicaService | undefined
          if (!vitrine) {
            throw new Error(
              "VitrinePublicaService indisponível — provisionamento não resolveu o banco do projeto",
            )
          }
          return vitrine
        }
        return {
          obterDbProjeto: async () => obterVitrine().obterDbProjeto(),
          obterProjetoId: async () => obterVitrine().obterProjetoId(),
        }
      },
    },
    {
      provide: PROVISIONAMENTO_ALERTAS,
      inject: [ModuleRef],
      useFactory: (moduleRef: ModuleRef): BillingAlertSender => ({
        send: async (texto: string) => {
          let sender: BillingAlertSender | undefined
          try {
            sender = moduleRef.get<BillingAlertSender>("BILLING_ALERT_SENDER", {
              strict: false,
            })
          } catch {
            sender = undefined
          }
          if (!sender) {
            throw new Error("BILLING_ALERT_SENDER indisponível — alerta não entregue")
          }
          await sender.send(texto)
        },
      }),
    },
  ],
  exports: [
    VitrineProvisionamentoService,
    VitrineAlertasService,
    OPENCLAW_CONSOLE_TRANSPORTE,
    VitrineProvisionamentoWorker,
    PROVISIONAMENTO_DB,
    PROVISIONAMENTO_ALERTAS,
  ],
})
export class VitrineProvisionamentoModule {}
