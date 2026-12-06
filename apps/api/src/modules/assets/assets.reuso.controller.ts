/**
 * AssetsReusoController — rotas de reuso e remix da biblioteca (macro #11,
 * "Biblioteca de assets", subtarefa 4 — REQ-F-034).
 *
 * `POST /api/:slug/assets/:id/referenciar` — corpo OPCIONAL `{briefId}`;
 * `POST /api/:slug/assets/:id/remixar` — corpo `{url, tema?, tags?,
 * campanhaId?, pecaOrigemId?}`; `GET /api/:slug/assets/:id/cadeia`.
 *
 * Tríade de guards da biblioteca (mesma de `AssetsController`):
 * `JwtAuthGuard + ProjectScopeGuard + RolesGuard`, com
 * `@Roles("admin","gerente","operador")` — a biblioteca é o fluxo de
 * trabalho do produtor; visualizador não referencia nem remixar. Tenancy vem
 * DO TOKEN (`slug !== projeto.slug` → 404, precedente `OcorrenciasController`).
 *
 * Anti-shadowing: as três rotas têm 4 segmentos sob `:slug`
 * (`:slug/assets/:id/<ação>`); o catch-all do CRUD vai no máximo a 3
 * segmentos (`:slug/:resource/:id`), e nenhuma rota de extensão usa o 2º
 * segmento literal `assets` com 4 segmentos. Ainda assim, a garantia
 * estrutural é a MESMA da busca e da escrita: `AssetsModule` registrado
 * ANTES de HelpDesk/Crud no `app.module.ts` (ordem pinada em
 * `assets/__tests__/assets.spec.ts`; controller registrado no MESMO módulo).
 *
 * `id` degenerado → 404 (mesma regra do CRUD/escrita); remix → 201 (recurso
 * novo criado); referenciar → 200 (operação de uso/merge, não criação de
 * asset); cadeia → 200.
 */
import {
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from "@nestjs/common"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"

import { CurrentProject, CurrentUser } from "../../common/decorators/current.decorator"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { SLUG_BIBLIOTECA } from "./assets.controller"
import { AssetsReusoService } from "./assets.reuso.service"
import type { ContextoReusoAsset, ResultadoCadeiaAssets } from "./assets.reuso.service"
import type { AssetNaBiblioteca } from "./assets.service"

/**
 * Ator da sessão para auditoria — MESMA fonte textual de
 * `assets.escrita.controller.ts` (duplicação local de propósito: importar o
 * helper de outro controller criaria aresta de carga entre subtarefas).
 */
function atorDaSessao(usuario: UsuarioAutenticado | null | undefined): string {
  if (!usuario) return "usuario:desconhecido"
  const nome = typeof usuario.nome === "string" ? usuario.nome.trim() : ""
  return nome || usuario.username || usuario.email || `usuario:${String(usuario.id)}`
}

/** `:id` da rota → inteiro positivo ou 404 (mesma regra da escrita). */
function idDaRota(idRaw: string): number {
  const id = Number(idRaw)
  if (!Number.isInteger(id) || id < 1) {
    throw new NotFoundException("Registro não encontrado")
  }
  return id
}

@Controller()
@UseGuards(JwtAuthGuard, ProjectScopeGuard, RolesGuard)
@Roles("admin", "gerente", "operador")
export class AssetsReusoController {
  constructor(private readonly service: AssetsReusoService) {}

  /** 200: contexto reutilizável (+ anexo ao brief quando `briefId` vem). */
  @Post(":slug/assets/:id/referenciar")
  @HttpCode(200)
  async referenciar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param("slug") slug: string,
    @Param("id") idRaw: string,
    @Body() corpo: Record<string, unknown> | undefined,
  ): Promise<ContextoReusoAsset> {
    if (slug !== projeto.slug || slug !== SLUG_BIBLIOTECA) {
      throw new NotFoundException("Projeto não encontrado")
    }
    return this.service.referenciar({
      projetoId: projeto.id,
      ator: atorDaSessao(usuario),
      assetId: idDaRota(idRaw),
      corpo,
    })
  }

  /** 201: asset derivado criado (origem intocada; nenhum job/peça). */
  @Post(":slug/assets/:id/remixar")
  async remixar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param("slug") slug: string,
    @Param("id") idRaw: string,
    @Body() corpo: Record<string, unknown>,
  ): Promise<AssetNaBiblioteca> {
    if (slug !== projeto.slug || slug !== SLUG_BIBLIOTECA) {
      throw new NotFoundException("Projeto não encontrado")
    }
    return this.service.remixar({
      projetoId: projeto.id,
      ator: atorDaSessao(usuario),
      assetId: idDaRota(idRaw),
      corpo,
    })
  }

  /** 200: cadeia origem→...→asset com guardas de ciclo/teto. */
  @Get(":slug/assets/:id/cadeia")
  async cadeia(
    @CurrentProject() projeto: ProjetoResumo,
    @Param("slug") slug: string,
    @Param("id") idRaw: string,
  ): Promise<ResultadoCadeiaAssets> {
    if (slug !== projeto.slug || slug !== SLUG_BIBLIOTECA) {
      throw new NotFoundException("Projeto não encontrado")
    }
    return this.service.cadeia({
      projetoId: projeto.id,
      assetId: idDaRota(idRaw),
    })
  }
}
