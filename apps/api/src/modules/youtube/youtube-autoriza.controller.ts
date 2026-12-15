/**
 * YoutubeAutorizaController — GET/POST /api/contas/:id/youtube/authorize
 * (admin; macro #11, posição 13/14, subtarefa 1 — REQ-F-022, UC-08).
 *
 * Controller separado no prefixo `contas` (padrão TesteConexaoController da
 * subtarefa 2): não toca no contrato nem no construtor de ContasController.
 * Mesmo trio de guards (JwtAuthGuard + ProjectScopeGuard + RolesGuard) com
 * `@Roles("admin")`; o projeto vem da SESSÃO (CurrentProject), nunca do body.
 *
 * - `GET :id/youtube/authorize` — padrão: JSON `{ url }` (o painel abre o
 *   consentimento); com `?redirect=1` responde 302 direto para Google.
 * - `POST :id/youtube/authorize` — mesma URL em JSON (criterião "POST
 *   authorize gera URL com client_id, escopos e redirect_uri").
 *
 * A rota tem 4 segmentos (`contas/:id/youtube/authorize`), mas o módulo é
 * registrado ANTES do HelpDesk/CrudModule de qualquer forma — a irmã
 * `youtube/oauth/callback` tem 3 e é sombreada pelo catch-all do CRUD.
 * Nenhum token passa por aqui: a resposta é só a URL de consentimento.
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpException,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common"
import type { Response } from "express"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"

import { CurrentProject, CurrentUser } from "../../common/decorators/current.decorator"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { ErroContaNaoEncontrada, ErroCorridaEstado } from "../contas/contas.service"
import { YoutubeOAuthService } from "./youtube-oauth.service"
import {
  ErroClientSecretAusente,
  ErroContaNaoYoutube,
  ErroCredencialExpirada,
  ErroSemConexaoYoutube,
  ErroTransporteYoutube,
} from "./youtube-tipos"

const GUARDS = [JwtAuthGuard, ProjectScopeGuard, RolesGuard] as const

function inteiroPositivo(valor: unknown, campo: string): number {
  const n = typeof valor === "string" ? Number(valor) : valor
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

/** Ator da sessão para auditoria (mesma fonte textual de contas/conectar). */
function atorDaSessao(usuario: UsuarioAutenticado | null | undefined): string {
  if (!usuario) return "usuario:desconhecido"
  const nome = typeof usuario.nome === "string" ? usuario.nome.trim() : ""
  return nome || usuario.username || usuario.email || `usuario:${String(usuario.id)}`
}

/** Erros de domínio → HTTP com mensagem estática (zero material de segredo). */
function paraHttp(erro: unknown): HttpException {
  if (erro instanceof ErroContaNaoYoutube || erro instanceof ErroSemConexaoYoutube) {
    return new BadRequestException(erro.message)
  }
  if (erro instanceof ErroContaNaoEncontrada) return new NotFoundException(erro.message)
  if (
    erro instanceof ErroCorridaEstado ||
    erro instanceof ErroCredencialExpirada ||
    erro instanceof ErroTransporteYoutube
  ) {
    return new ConflictException(erro.message)
  }
  // Segredo da plataforma ausente no cofre E no env: estado de configuração,
  // não erro do cliente — 409 com mensagem estática (zero material de segredo).
  if (erro instanceof ErroClientSecretAusente) return new ConflictException(erro.message)
  throw erro
}

/** `?redirect=1|true` → 302; ausente/`0` → JSON (API clients e specs). */
function querRedirect(bruto: unknown): boolean {
  const v = typeof bruto === "string" ? bruto.trim().toLowerCase() : ""
  return v === "1" || v === "true"
}

@Controller("contas")
@UseGuards(...GUARDS)
@Roles("admin")
export class YoutubeAutorizaController {
  // @Inject explícito: funciona sem emitDecoratorMetadata (tsx/esbuild).
  constructor(@Inject(YoutubeOAuthService) private readonly service: YoutubeOAuthService) {}

  /** GET: retorna a URL de consentimento (JSON) ou redireciona (?redirect). */
  @Get(":id/youtube/authorize")
  @Roles("admin")
  async authorizeGet(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param("id") idRaw: string,
    @Query("redirect") redirectRaw: unknown,
    @Res() res: Response,
  ): Promise<void> {
    let url: string
    try {
      const contaId = inteiroPositivo(idRaw, "id")
      url = await this.service.urlAutorizacao({
        projetoId: projeto.id,
        contaId,
        ator: atorDaSessao(usuario),
      })
    } catch (erro) {
      throw paraHttp(erro)
    }
    if (querRedirect(redirectRaw)) {
      res.redirect(302, url)
      return
    }
    res.json({ url })
  }

  /** POST: mesma URL em JSON (corpo vazio é aceito; nada ecoado). */
  @Post(":id/youtube/authorize")
  @Roles("admin")
  async authorizePost(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Param("id") idRaw: string,
    @Body() _corpo: unknown,
  ): Promise<{ url: string }> {
    try {
      const contaId = inteiroPositivo(idRaw, "id")
      const url = await this.service.urlAutorizacao({
        projetoId: projeto.id,
        contaId,
        ator: atorDaSessao(usuario),
      })
      return { url }
    } catch (erro) {
      throw paraHttp(erro)
    }
  }
}
