/**
 * LgpdPedidosController — rotas de autodeterminação do titular sobre pedidos
 * da vitrine (macro #10, posição 10/11 — subtarefa 1).
 *
 * `GET    /api/lgpd/pedidos/:token/export` — pacote JSON (dados pessoais +
 * documentos + agente);
 * `PUT    /api/lgpd/pedidos/:token/dados`  — retificação da allow-list Zod;
 * `DELETE /api/lgpd/pedidos/:token/dados`  — eliminação por anonimização.
 *
 * `:token` é o token de acompanhamento (prova de posse do titular; o id
 * interno nunca é endereço). Autenticação/escopo igual ao LgpdController de
 * `usuarios/:id/...` (JwtAuthGuard + ProjectScopeGuard); a autorização por
 * contexto (admin Global) e a auditoria `tipoDado: "pedido"` ficam no
 * service via `registrarAcesso`. O `AcessoDadosInterceptor` é reaproveitado
 * no controller (é no-op nestas rotas — não há param `:id` numérico — e
 * mantém a paridade de defesa com o controller de usuários).
 *
 * Sem colisão: prefixo estático `lgpd/` registrado antes do CrudModule
 * (`/api/:slug/:resource`); a API pública de `usuarios/:id/...` é intocada.
 */
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Put,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common"
import { CurrentProject, CurrentUser } from "../../common/decorators/current.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import type { ProjectScope } from "../../common/types"
import { AcessoDadosInterceptor } from "./acesso-dados.interceptor"
import { LgpdPedidosService } from "./lgpd-pedidos.service"

@Controller("lgpd/pedidos")
@UseGuards(JwtAuthGuard, ProjectScopeGuard)
@UseInterceptors(AcessoDadosInterceptor)
export class LgpdPedidosController {
  constructor(private readonly service: LgpdPedidosService) {}

  @Get(":token/export")
  exportar(
    @CurrentUser() usuario: ProjectScope["usuario"],
    @CurrentProject() projeto: ProjectScope["projeto"],
    @Param("token") token: string,
    @Headers("x-forwarded-for") forwardedFor: string | undefined,
  ) {
    return this.service.exportar(
      { usuario, projeto },
      token,
      forwardedFor?.split(",")[0]?.trim() ?? null,
    )
  }

  @Put(":token/dados")
  retificar(
    @CurrentUser() usuario: ProjectScope["usuario"],
    @CurrentProject() projeto: ProjectScope["projeto"],
    @Param("token") token: string,
    @Body() dados: unknown,
    @Headers("x-forwarded-for") forwardedFor: string | undefined,
  ) {
    return this.service.retificar(
      { usuario, projeto },
      token,
      dados,
      forwardedFor?.split(",")[0]?.trim() ?? null,
    )
  }

  @Delete(":token/dados")
  excluir(
    @CurrentUser() usuario: ProjectScope["usuario"],
    @CurrentProject() projeto: ProjectScope["projeto"],
    @Param("token") token: string,
    @Headers("x-forwarded-for") forwardedFor: string | undefined,
  ) {
    return this.service.excluir(
      { usuario, projeto },
      token,
      forwardedFor?.split(",")[0]?.trim() ?? null,
    )
  }
}
