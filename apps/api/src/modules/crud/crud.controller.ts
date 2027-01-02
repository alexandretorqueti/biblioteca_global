/**
 * CrudController — rotas genéricas /api/:slug/:resource (PoC §6.2).
 * Registrado por ÚLTIMO no AppModule: rotas específicas (auth, usuarios,
 * projetos) têm precedência; resources reservados são bloqueados no service.
 * Escrita exige perfil admin/gerente/operador; visualizador só lê (na CRIAÇÃO
 * a regra é avaliada no service, onde extensões de escopo podem liberar
 * perfis adicionais por resource — ver `CrudController.criar`).
 *
 * Rotas namespaced: /api/<slug>/<resource> (ex.: /api/taqui/tarefas).
 * O slug é validado contra o schema registry; resource contra a whitelist
 * do projeto. Rotas antigas /api/:resource foram removidas.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common"
import {
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiSecurity,
  ApiTags,
} from "@nestjs/swagger"
import type { ProjetoResumo } from "@biblioteca-global/shared"
import type { RequisicaoComEscopoOrganizacao } from "../../../../../projects/gestao-de-tarefas-global/src/tenancy/tipos"
import { CurrentProject } from "../../common/decorators/current.decorator"
import { SCHEME_JWT } from "../../openapi"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { EscopoOrganizacaoPorSlugGuard } from "./escopo/escopo-organizacao-por-slug.guard"
import {
  CrudService,
  type CrudListParams,
  VIRTUAL_RESOURCE_OPENCLAW_AGENTES,
} from "./crud.service"
import { parsearOrderBy } from "./order-by.parser"

@ApiTags("CRUD genérico (config por projeto)")
@ApiSecurity(SCHEME_JWT)
@Controller()
@UseGuards(JwtAuthGuard, ProjectScopeGuard, EscopoOrganizacaoPorSlugGuard)
export class CrudController {
  constructor(@Inject(CrudService) private readonly service: CrudService) {
    console.log("[CrudController] Instanciado!")
  }

  /**
   * Query sem DTO tipado de propósito: além de page/pageSize/search, as demais
   * chaves são filtros por coluna, validados no service contra a tabela.
   * `search` é especial: busca textual (OR LIKE) nas colunas de texto —
   * enviada pelo front (entity-client/ProjectContext), aplicada no service.
   * `orderBy` é opcional: formato "campo:asc,campo:desc"; campo simples
   * (sem direção) é tolerado como asc. Parse compartilhado em order-by.parser.
   */
  @ApiOperation({
    summary: "Listar registros de um resource do projeto",
    description:
      "Paginação (`page`, `pageSize`), busca textual (`search`), ordenação " +
      "(`orderBy` = \"campo:asc,campo:desc\"; campo simples sem direção, ex.: \"id\", é tolerado como campo:asc) " +
      "e filtros por coluna: demais chaves da query são validadas no service contra a tabela do schema do projeto.",
  })
  @ApiParam({ name: "slug", description: "Slug do projeto (ex.: marketingglobal)." })
  @ApiParam({ name: "resource", description: "Resource do schema do projeto (ex.: briefs, jobs, pecas)." })
  @ApiQuery({ name: "page", required: false, schema: { type: "integer" } })
  @ApiQuery({ name: "pageSize", required: false, schema: { type: "integer" } })
  @ApiQuery({
    name: "limit",
    required: false,
    schema: { type: "integer" },
    description:
      "Alias educativo de pageSize (idioma REST limit/offset); o contrato canônico é page/pageSize. Ignorado como alias quando a tabela possui coluna 'limit' real.",
  })
  @ApiQuery({
    name: "offset",
    required: false,
    schema: { type: "integer" },
    description:
      "Alias educativo com derivação de page = floor(offset/pageSize)+1; o contrato canônico é page/pageSize. Ignorado como alias quando a tabela possui coluna 'offset' real.",
  })
  @ApiQuery({ name: "search", required: false, schema: { type: "string" } })
  @ApiQuery({
    name: "orderBy",
    required: false,
    schema: {
      type: "string",
      description:
        'Ordenação "campo:asc|desc[,v1|v2]" separada por vírgula. Campo simples sem direção (ex.: "id") é interpretado como campo:asc.',
    },
  })
  @Get(":slug/:resource")
  listar(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("slug") slug: string,
    @Param("resource") resource: string,
    @Query() query: Record<string, string>,
    @Req() req: RequisicaoComEscopoOrganizacao,
  ) {
    // Valida que o slug do projeto corresponde ao projeto do token
    if (slug !== projeto.slug) {
      throw new NotFoundException("Projeto não encontrado")
    }
    const { page, pageSize, search, orderBy: orderByRaw, ...filters } = query
    const params: CrudListParams = {
      page: page !== undefined ? Number(page) : undefined,
      pageSize: pageSize !== undefined ? Number(pageSize) : undefined,
      search: search || undefined,
      filters,
    }
    // Parse orderBy via fonte única compartilhada (order-by.parser.ts):
    // "campo[:asc|desc][:v1|v2]", separando múltiplos campos por vírgula.
    // Campo simples sem direção é tolerado como campo:asc. Validação de coluna
    // contra a tabela do projeto continua no CrudService.listar.
    if (orderByRaw) {
      params.orderBy = parsearOrderBy(orderByRaw)
    }
    if (resource === VIRTUAL_RESOURCE_OPENCLAW_AGENTES) {
      return this.service.listarVirtual(projeto, resource, params)
    }
    return this.service.listar(projeto, resource, params, req.escopoOrganizacao)
  }

  @ApiOperation({ summary: "Obter um registro por id" })
  @ApiParam({ name: "slug", description: "Slug do projeto." })
  @ApiParam({ name: "resource", description: "Resource do schema do projeto." })
  @ApiParam({ name: "id", schema: { type: "integer" } })
  @Get(":slug/:resource/:id")
  detalhar(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("slug") slug: string,
    @Param("resource") resource: string,
    @Param("id") idRaw: string,
    @Req() req: RequisicaoComEscopoOrganizacao,
  ) {
    if (slug !== projeto.slug) {
      throw new NotFoundException("Projeto não encontrado")
    }
    if (resource === VIRTUAL_RESOURCE_OPENCLAW_AGENTES) {
      return this.service.detalharVirtual(projeto, resource, idRaw)
    }
    return this.service.detalhar(projeto, resource, Number(idRaw), req.escopoOrganizacao)
  }

  /**
   * Criação: a regra de perfil é aplicada no CrudService (e não via @Roles)
   * porque extensões de escopo por projeto podem liberar criação a perfis
   * adicionais — ex.: "qualquer usuário cria tarefa" no
   * gestao-de-tarefas-global abre POST ao perfil visualizador do escopo.
   * Sem extensão, o service mantém exatamente a regra padrão
   * (admin/gerente/operador).
   */
  @ApiOperation({
    summary: "Criar registro",
    description:
      "Payload conforme o schema do resource (validado no service). Regra de " +
      "perfil aplicada no CrudService (extensões de escopo podem liberar criação).",
  })
  @ApiParam({ name: "slug", description: "Slug do projeto." })
  @ApiParam({ name: "resource", description: "Resource do schema do projeto." })
  @ApiBody({ schema: { type: "object", additionalProperties: true } })
  @Post(":slug/:resource")
  criar(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("slug") slug: string,
    @Param("resource") resource: string,
    @Body() corpo: Record<string, unknown>,
    @Req() req: RequisicaoComEscopoOrganizacao,
  ) {
    console.log(`[CrudController] criar: slug=${slug}, resource=${resource}, projeto.slug=${projeto.slug}, projeto.id=${projeto.id}`)
    // Valida que o slug do projeto corresponde ao projeto do token
    if (slug !== projeto.slug) {
      console.log(`[CrudController] SLUG MISMATCH: slug da URL (${slug}) != projeto.slug do token (${projeto.slug})`)
      throw new NotFoundException("Projeto não encontrado")
    }
    if (resource === VIRTUAL_RESOURCE_OPENCLAW_AGENTES) {
      throw new NotFoundException("Resource não encontrado")
    }
    return this.service.criar(projeto, resource, corpo, req.escopoOrganizacao)
  }

  @ApiOperation({ summary: "Atualizar registro (perfis admin/gerente/operador)" })
  @ApiParam({ name: "slug", description: "Slug do projeto." })
  @ApiParam({ name: "resource", description: "Resource do schema do projeto." })
  @ApiParam({ name: "id", schema: { type: "integer" } })
  @ApiBody({ schema: { type: "object", additionalProperties: true } })
  @Put(":slug/:resource/:id")
  @UseGuards(RolesGuard)
  @Roles("admin", "gerente", "operador")
  atualizar(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("slug") slug: string,
    @Param("resource") resource: string,
    @Param("id") idRaw: string,
    @Body() corpo: Record<string, unknown>,
    @Req() req: RequisicaoComEscopoOrganizacao,
  ) {
    if (slug !== projeto.slug) {
      throw new NotFoundException("Projeto não encontrado")
    }
    if (resource === VIRTUAL_RESOURCE_OPENCLAW_AGENTES) {
      throw new NotFoundException("Resource não encontrado")
    }
    return this.service.atualizar(projeto, resource, Number(idRaw), corpo, req.escopoOrganizacao)
  }

  @ApiOperation({ summary: "Remover registro (perfis admin/gerente/operador)" })
  @ApiParam({ name: "slug", description: "Slug do projeto." })
  @ApiParam({ name: "resource", description: "Resource do schema do projeto." })
  @ApiParam({ name: "id", schema: { type: "integer" } })
  @Delete(":slug/:resource/:id")
  @UseGuards(RolesGuard)
  @Roles("admin", "gerente", "operador")
  async remover(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("slug") slug: string,
    @Param("resource") resource: string,
    @Param("id") idRaw: string,
    @Req() req: RequisicaoComEscopoOrganizacao,
  ): Promise<{ ok: boolean }> {
    if (slug !== projeto.slug) {
      throw new NotFoundException("Projeto não encontrado")
    }
    if (resource === VIRTUAL_RESOURCE_OPENCLAW_AGENTES) {
      throw new NotFoundException("Resource não encontrado")
    }
    const id = Number(idRaw)
    if (!Number.isInteger(id) || id < 1) {
      throw new NotFoundException("Registro não encontrado")
    }
    await this.service.remover(projeto, resource, id, req.escopoOrganizacao)
    return { ok: true }
  }
}
