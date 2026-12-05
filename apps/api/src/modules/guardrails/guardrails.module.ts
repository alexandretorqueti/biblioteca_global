/**
 * GuardrailsModule — wiring Nest do módulo de guard-rails (macro #11,
 * guard-rails, subtarefa 3).
 *
 * MÓDULO PROVIDER-ONLY, SEM CONTROLLER: é a postura documentada do repo após
 * o incidente de DI de 2026-11-18 (PainelTenantModule — guard importado sem
 * AuthModule derrubando o boot) e o motivo pelo qual `termos-bloqueados.ts`
 * e `orcamento.service.ts` nasceram sem módulo próprio. Sem controller não
 * há rota para sombrear nem guard órfão; o módulo entra no grafo via
 * `imports` do `OrquestradorModule`, que consome os três tokens para montar
 * os ganchos pré-geração (`ganchos.ts`).
 *
 * Tokens fornecidos (todos factories lazy — nenhum MySQL no compile do
 * grafo, mesmo padrão dos resolvedores do orquestrador):
 *  - `RESOLVEDOR_TERMOS_BLOQUEADOS` (t1): slug → leitor de
 *    `configuracoes.termos_bloqueados` do banco do projeto (via
 *    `PROJECT_DB_FACTORY` @Global do CrudModule + `CORE_DB` @Global).
 *  - `RESOLVEDOR_EXECUTOR_GUARDRAILS`: `projetoId` → `ExecutorSql` do banco
 *    do projeto (auditoria dos bloqueios e consulta de confirmação; mesmo
 *    resolvedor do t2, `ResolvedorExecutorOrcamentoProjectDb`).
 *  - `ORCAMENTO_SEMANAL_SERVICE` (t2): orçamento semanal com push do alerta
 *    de 80% via `RealtimeService` (best-effort; admin-alvo cai no env
 *    `ORQUESTRADOR_ADMIN_USUARIO_ID` default do serviço).
 */
import { Module } from "@nestjs/common"
import { CORE_DB, type CoreDb } from "../../database/database.module"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { RealtimeModule } from "../realtime/realtime.module"
import { RealtimeService } from "../realtime/realtime.service"
import type { RealtimeNotificacoesPort } from "../orquestrador/notificador-falha"
import { criarResolvedorTermosBloqueadosPadrao, RESOLVEDOR_TERMOS_BLOQUEADOS } from "./termos-bloqueados"
import {
  ORCAMENTO_SEMANAL_SERVICE,
  ResolvedorExecutorOrcamentoProjectDb,
  criarOrcamentoSemanalPadrao,
  type ResolvedorExecutorOrcamento,
} from "./orcamento.service"

/** `projetoId` → executor SQL do banco do projeto (auditoria dos ganchos). */
export const RESOLVEDOR_EXECUTOR_GUARDRAILS = Symbol("RESOLVEDOR_EXECUTOR_GUARDRAILS")

@Module({
  imports: [RealtimeModule],
  providers: [
    {
      provide: RESOLVEDOR_TERMOS_BLOQUEADOS,
      inject: [PROJECT_DB_FACTORY, CORE_DB],
      useFactory: (factory: ProjectDbFactory, coreDb: CoreDb) =>
        criarResolvedorTermosBloqueadosPadrao(factory, coreDb),
    },
    {
      provide: RESOLVEDOR_EXECUTOR_GUARDRAILS,
      inject: [PROJECT_DB_FACTORY],
      useFactory: (factory: ProjectDbFactory): ResolvedorExecutorOrcamento =>
        new ResolvedorExecutorOrcamentoProjectDb(
          factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
        ),
    },
    {
      provide: ORCAMENTO_SEMANAL_SERVICE,
      inject: [PROJECT_DB_FACTORY, RealtimeService],
      useFactory: (factory: ProjectDbFactory, realtime: RealtimeService) =>
        criarOrcamentoSemanalPadrao(factory, {
          realtime: realtime as unknown as RealtimeNotificacoesPort,
        }),
    },
  ],
  exports: [
    RESOLVEDOR_TERMOS_BLOQUEADOS,
    RESOLVEDOR_EXECUTOR_GUARDRAILS,
    ORCAMENTO_SEMANAL_SERVICE,
  ],
})
export class GuardrailsModule {}
