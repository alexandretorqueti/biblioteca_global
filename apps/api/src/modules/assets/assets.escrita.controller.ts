/**
 * AssetsEscritaController — shadow das rotas de escrita de assets
 * (macro #11, "Biblioteca de assets", subtarefa 3 — REQ-F-035).
 *
 * `POST /api/:slug/assets` e `DELETE /api/:slug/assets/:id` sombrenam o
 * catch-all do CRUD (`:slug/:resource`, `:slug/:resource/:id`) pela MESMA
 * razão da busca facetada: o AssetsModule é registrado ANTES do
 * HelpDeskModule/CrudModule no `app.module.ts` (ordem pinada em
 * `assets.spec.ts`; spec estático `assets-ordem.spec.ts` cobre as rotas de
 * escrita também).
 *
 * Guarda espelhada de `CrudController` (NÃO de `AssetsController`, que é
 * `@Roles("admin")` só para a leitura da busca):
 *  - classe: `JwtAuthGuard + ProjectScopeGuard + EscopoOrganizacaoPorSlugGuard`
 *    — tenancy vem DO TOKEN; o guard de organização vale para os slugs com
 *    extensão (gestao-de-tarefas-global) exatamente como no CRUD;
 *  - DELETE: `RolesGuard` + `@Roles("admin","gerente","operador")` no método
 *    (idêntico a `CrudController.remover`);
 *  - POST: SEM `@Roles` — no caminho de delegação a regra de perfil é do
 *    `CrudService` (extensões podem liberar criação por projeto); no caminho
 *    marketingglobal o service aplica o default da plataforma. Mensagens e
 *    códigos 403 ficam idênticos aos do CRUD nos dois caminhos.
 *
 * `slug !== projeto.slug` → 404 (mesma validação do CRUD). Para
 * `slug !== "marketingglobal"` o service DELEGA ao CrudService — comportamento
 * dos demais projetos byte-a-byte preservado. Para marketingglobal: criação
 * com dedup por hash (200 + `deduplicado: true` na colisão, 201 no sucesso) e
 * exclusão segura (409 + audit quando há peça publicada vinculada; arquivo de
 * storage nunca é apagado).
 */
import {
  Body,
  Controller,
  Delete,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common"
import type { Response } from "express"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"
import type { RequisicaoComEscopoOrganizacao } from "../../../../../projects/gestao-de-tarefas-global/src/tenancy/tipos"

import {
  CurrentProject,
  CurrentUser,
} from "../../common/decorators/current.decorator"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { EscopoOrganizacaoPorSlugGuard } from "../crud/escopo/escopo-organizacao-por-slug.guard"
import { AssetsEscritaService } from "./assets.escrita.service"

/** Ator da sessão para auditoria (mesma fonte textual de contas/aprovacao). */
function atorDaSessao(usuario: UsuarioAutenticado | null | undefined): string {
  if (!usuario) return "usuario:desconhecido"
  const nome = typeof usuario.nome === "string" ? usuario.nome.trim() : ""
  return nome || usuario.username || usuario.email || `usuario:${String(usuario.id)}`
}

@Controller()
@UseGuards(JwtAuthGuard, ProjectScopeGuard, EscopoOrganizacaoPorSlugGuard)
export class AssetsEscritaController {
  constructor(private readonly service: AssetsEscritaService) {}

  /** Criação com dedup: 201 novo registro, 200 colisão (nada criado). */
  @Post(":slug/assets")
  async criar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param("slug") slug: string,
    @Body() corpo: Record<string, unknown>,
    @Req() req: RequisicaoComEscopoOrganizacao,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (slug !== projeto.slug) {
      throw new NotFoundException("Projeto não encontrado")
    }
    const resposta = await this.service.criar({
      projeto,
      ator: atorDaSessao(usuario),
      corpo,
      escopoOrganizacao: req.escopoOrganizacao,
    })
    res.status(resposta.status)
    return resposta.corpo
  }

  /** Exclusão segura: 409 + audit quando peça publicada vincula o asset. */
  @Delete(":slug/assets/:id")
  @UseGuards(RolesGuard)
  @Roles("admin", "gerente", "operador")
  async remover(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param("slug") slug: string,
    @Param("id") idRaw: string,
    @Req() req: RequisicaoComEscopoOrganizacao,
  ): Promise<{ ok: boolean }> {
    if (slug !== projeto.slug) {
      throw new NotFoundException("Projeto não encontrado")
    }
    const id = Number(idRaw)
    if (!Number.isInteger(id) || id < 1) {
      throw new NotFoundException("Registro não encontrado")
    }
    return this.service.excluir({
      projeto,
      ator: atorDaSessao(usuario),
      id,
      escopoOrganizacao: req.escopoOrganizacao,
    })
  }
}
