/**
 * AnalyticsSyncController — rota "sincronizar agora" da ingestão de métricas
 * do YouTube Analytics (macro #11, tarefa 13 — subtarefa 5; REQ-F-029).
 *
 * `POST /api/analytics/sincronizar` — restrita a ADMIN (mesma tríade de
 * guards do AnalyticsController: JwtAuthGuard + ProjectScopeGuard +
 * RolesGuard `admin`; tenancy vem do token, nunca do body). Dispara um tick
 * de ingestão IMEDIATO do projeto da sessão e devolve o resumo do que foi
 * processado — metadados puros, jamais token.
 *
 * Regras do contrato (critérios da subtarefa):
 *  - o tick é o MESMO do worker periódico (`service.tick()` — cadência
 *    configurável continua valendo para o automático; esta rota é o gatilho
 *    manual);
 *  - erro de API durante a sincronização NUNCA vira 5xx para o admin nem
 *    altera status de publicação: o tick captura falha por publicação e o
 *    resumo devolve `{ ok, falhas }` (contagem) — 200 mesmo com falhas
 *    parciais (a rota informa, não decide);
 *  - credencial expirada → resumo com aviso estático (a reconexão é do
 *    fluxo OAuth, fora daqui).
 *
 * Ordem no Express: `analytics/sincronizar` é 2 segmentos estáticos sob o
 * prefixo `analytics` — o AnalyticsModule já é registrado no app.module
 * ANTES do HelpDeskModule (primeiro importador do CrudModule), então vence
 * o catch-all `:slug/:resource` (mesma regra documentada das demais rotas
 * `analytics/*`; o spec da subtarefa 1 pin a ordem na fonte do AppModule).
 */
import { Body, Controller, Post, UseGuards } from "@nestjs/common"
import type { ProjetoResumo } from "@biblioteca-global/shared"

import { CurrentProject } from "../../../common/decorators/current.decorator"
import { Roles } from "../../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import { RolesGuard } from "../../../common/guards/roles.guard"
import {
  IngestaoAnalyticsYouTubeService,
  type ResumoSincronizacao,
} from "./ingestao-analytics-youtube.service"

interface BodySincronizar {
  /** Opcional: força re-ingestão ignorando o skip por idade (default false). */
  forcado?: unknown
}

@Controller("analytics")
@UseGuards(JwtAuthGuard, ProjectScopeGuard, RolesGuard)
@Roles("admin")
export class AnalyticsSyncController {
  constructor(
    private readonly ingestao: IngestaoAnalyticsYouTubeService,
  ) {}

  /**
   * Botão "sincronizar agora": dispara a ingestão do projeto da sessão e
   * devolve o resumo. O corpo é opcional e tolerante (qualquer JSON);
   * `forcado` é aceito mas hoje não muda comportamento (a ingestão é
   * idempotente por construção — re-sincronizar é sempre seguro).
   */
  @Post("sincronizar")
  async sincronizar(
    @CurrentProject() projeto: ProjetoResumo,
    @Body() _body: BodySincronizar,
  ): Promise<ResumoSincronizacao> {
    void _body
    return this.ingestao.sincronizarProjeto(projeto.id)
  }
}
