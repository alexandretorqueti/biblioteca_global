/**
 * PlanosProdutoAdminController — superfície admin do pricing single-source
 * (tarefa pricing-ssot, R3 — subtarefa 3).
 *
 * Duas controladoras no mesmo arquivo de rota por prefixo:
 * - `@Controller("vitrine/planos-produto")` — CRUD de `core.planos_produto`
 *   (GET lista, POST cria, PUT/:id edita, DELETE/:id remove);
 * - `@Controller("vitrine/planos")` — listagem das `planos` da vitrine com o
 *   vínculo atual (GET) e SET/UNSET do `plano_produto_slug` (PUT/:id/vinculo).
 *
 * Autorização idêntica ao aceite de pedido (`POST /vendas/pedidos/:id/aceite`
 * — padrão canônico de rota admin da vitrine): `JwtAuthGuard` +
 * `ProjectScopeGuard` (pivot revalidada; token SEM escopo de projeto não
 * passa) + `RolesGuard` com `@Roles("admin")`. Adicionalmente o service exige
 * que o projeto do token seja o da vitrine (catálogo global de preço).
 *
 * Ordem de rotas: o módulo é registrado no AppModule ANTES do CrudModule
 * (`/api/:slug/:resource`), então os prefixos estáticos `vitrine/...` vencem
 * o padrão parametrizado (mesma lição do VitrinePublicaModule — manter).
 *
 * Corpo SEMPRE `unknown` → validado no contrato Zod compartilhado pelo
 * service (fonte única shared↔api, sem DTO paralelo).
 */
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Req,
  UseGuards,
} from "@nestjs/common"
import type {
  PlanoProduto,
  PlanoProdutoEscritaResposta,
  PlanoVitrineAdmin,
  AtualizarVinculoResposta,
} from "@biblioteca-global/shared"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { Roles } from "../../common/decorators/roles.decorator"
import type { ApiRequest } from "../../common/types"
import { PlanosProdutoAdminService } from "./planos-produto-admin.service"

/** Extrai o projeto do token (garantido numérico pelo ProjectScopeGuard). */
function projetoDoToken(request: ApiRequest): number {
  const projetoId = request.authClaims?.projetoId
  if (typeof projetoId !== "number") {
    throw new BadRequestException("Token sem escopo de projeto")
  }
  return projetoId
}

/** Converte `:id` em inteiro positivo (mesma validação do aceite). */
function idRota(id: string): number {
  const n = Number(id)
  if (!Number.isSafeInteger(n) || n <= 0) throw new BadRequestException("id inválido")
  return n
}

const GUARDS = [JwtAuthGuard, ProjectScopeGuard, RolesGuard] as const

@Controller("vitrine/planos-produto")
@UseGuards(...GUARDS)
@Roles("admin")
export class PlanosProdutoAdminController {
  constructor(private readonly service: PlanosProdutoAdminService) {}

  @Get()
  listar(@Req() request: ApiRequest): Promise<PlanoProduto[]> {
    return this.service.listarPlanosProduto(projetoDoToken(request))
  }

  @Post()
  criar(
    @Req() request: ApiRequest,
    @Body() corpo: unknown,
  ): Promise<PlanoProdutoEscritaResposta> {
    return this.service.criarPlanoProduto(projetoDoToken(request), corpo)
  }

  @Put(":id")
  atualizar(
    @Req() request: ApiRequest,
    @Param("id") id: string,
    @Body() corpo: unknown,
  ): Promise<PlanoProdutoEscritaResposta> {
    return this.service.atualizarPlanoProduto(projetoDoToken(request), idRota(id), corpo)
  }

  @Delete(":id")
  remover(
    @Req() request: ApiRequest,
    @Param("id") id: string,
  ): Promise<{ ok: true; slug: string }> {
    return this.service.removerPlanoProduto(projetoDoToken(request), idRota(id))
  }
}

@Controller("vitrine/planos")
@UseGuards(...GUARDS)
@Roles("admin")
export class VitrinePlanosVinculoController {
  constructor(private readonly service: PlanosProdutoAdminService) {}

  @Get()
  listar(@Req() request: ApiRequest): Promise<PlanoVitrineAdmin[]> {
    return this.service.listarPlanosVitrine(projetoDoToken(request))
  }

  @Put(":id/vinculo")
  vinculo(
    @Req() request: ApiRequest,
    @Param("id") id: string,
    @Body() corpo: unknown,
  ): Promise<AtualizarVinculoResposta> {
    return this.service.atualizarVinculoPlano(projetoDoToken(request), idRota(id), corpo)
  }
}
