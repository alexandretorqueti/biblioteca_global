/**
 * AssetsController — rota de busca da biblioteca (macro #11, "Biblioteca de
 * assets", subtarefa 2 — REQ-F-033).
 *
 * `GET /api/:slug/assets/busca` — autenticada pela MESMA tríade dos módulos
 * do projeto (JwtAuthGuard + ProjectScopeGuard + RolesGuard, `@Roles("admin")`
 * — precedente `analytics.controller.ts`/`agenda.controller.ts`; tenancy vem
 * DO TOKEN, nunca do body).
 *
 * Validação de slug (dupla, por contrato da subtarefa):
 *  - `slug !== projeto.slug` → 404 (precedente `OcorrenciasController`:
 *    projeto de outro token não existe aqui);
 *  - `slug !== "marketingglobal"` → 404: a biblioteca de assets é a entidade
 *    do projeto Marketing Global; para os demais projetos gerados pelo motor
 *    a rota não existe (o CRUD genérico segue servindo `:slug/assets`).
 *
 * Porque a rota começa com `:slug`, ela colide com o catch-all do CRUD:
 * `GET :slug/:resource/:id` casaria `marketingglobal/assets/busca` como
 * `resource=assets, id=busca`. A proteção é a ORDEM no `app.module.ts` —
 * AssetsModule registrado ANTES do HelpDeskModule (primeiro importador
 * estático do CrudModule), mesmo precedente pinado de
 * Agenda/Analytics/Contas. Um spec estático pina essa ordem na fonte do
 * AppModule (lesson-learned macro-9: manter a posição estável — depois de
 * ContasModule, antes de HelpDeskModule/CrudModule — para os indexOf das
 * specs vizinhas não mudarem de significado).
 *
 * Query aceita (todas opcionais, combináveis em AND): `tags` (a,b — o asset
 * precisa conter todas), `tema` (LIKE), `tipo` (enum), `campanhaId`,
 * `inicio`/`fim` (intervalo sobre `assets.criado_em`), `agenteId`
 * (assets→jobs→briefs), `search` (url/tema/tags), `page` (default 1),
 * `pageSize` (default 20, máx 100) e `orderBy` ("campo:asc|desc", default
 * `criado_em:desc`; campo simples sem direção — ex.: "id" — é tolerado como
 * campo:asc). Resposta: `{ itens, total, page, pageSize }`.
 * Filtro/paginação/orderBy inválidos → 400 (mensagens casadas com o
 * CrudService; validação em `montarFiltroAssets`, função pura).
 */
import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
  UseGuards,
} from "@nestjs/common"
import type { ProjetoResumo } from "@biblioteca-global/shared"

import { CurrentProject } from "../../common/decorators/current.decorator"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { AssetsService } from "./assets.service"

/** Único projeto com biblioteca de assets nesta fase (produto interno). */
export const SLUG_BIBLIOTECA = "marketingglobal"

@Controller()
@UseGuards(JwtAuthGuard, ProjectScopeGuard, RolesGuard)
@Roles("admin")
export class AssetsController {
  constructor(private readonly service: AssetsService) {}

  @Get(":slug/assets/busca")
  async busca(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("slug") slug: string,
    @Query() query: Record<string, string>,
  ) {
    if (slug !== projeto.slug || slug !== SLUG_BIBLIOTECA) {
      throw new NotFoundException("Projeto não encontrado")
    }
    return this.service.buscar(projeto.id, query ?? {})
  }
}
