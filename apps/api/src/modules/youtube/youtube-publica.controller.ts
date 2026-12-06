/**
 * YoutubePublicaController — POST /api/youtube/publicar (macro #13, tarefa
 * 13 — subtarefa 3, REQ-F-026/REQ-F-029).
 *
 * Contrato de rota do upload automático: o admin (ou o orquestrador, com
 * chave de API rejeitada por ChaveApiKeyNegadaGuard — mesmo padrão da
 * Agenda) dispara a publicação de UMA publicação agendada. O corpo traz
 * SOMENTE `publicacaoId` — nenhum arquivo, nenhum token, nenhum metadado:
 * tudo é resolvido server-side a partir do banco do projeto e do storage
 * (critério "nenhum arquivo ou token passa pelo frontend").
 *
 * Resposta: `ResultadoUpload` (videoId, urlPublicada, privacyStatus,
 * playlistId, avisos best-effort) — metadados puros, jamais segredo.
 *
 * Guards idênticos à Agenda (JwtAuthGuard + ProjectScopeGuard + RolesGuard
 * admin + ChaveApiKeyNegadaGuard). Erros de domínio mapeados para HTTP com
 * mensagem estática (400/404/409) — padrão da casa.
 */
import {
  BadRequestException,
  Body,
  Controller,
  HttpException,
  Inject,
  NotFoundException,
  Post,
  UseGuards,
} from "@nestjs/common"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"

import { CurrentProject, CurrentUser } from "../../common/decorators/current.decorator"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ChaveApiKeyNegadaGuard } from "../../common/guards/chave-api-key-negada.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { ErroQuotaInsuficiente, ErroUploadYoutube } from "./youtube-uploader-tipos"
import { UploaderService, type ResultadoUpload } from "./uploader.service"

interface BodyPublicar {
  publicacaoId?: unknown
}

function inteiroPositivo(valor: unknown, campo: string): number {
  const n = typeof valor === "string" ? Number(valor) : valor
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new BadRequestException(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

function atorDaSessao(usuario: UsuarioAutenticado | null | undefined): string | undefined {
  if (!usuario) return undefined
  const nome = typeof usuario.nome === "string" ? usuario.nome.trim() : ""
  return nome || usuario.username || usuario.email || `usuario:${String(usuario.id)}`
}

@Controller("youtube")
@UseGuards(ChaveApiKeyNegadaGuard, JwtAuthGuard, ProjectScopeGuard, RolesGuard)
@Roles("admin")
export class YoutubePublicaController {
  constructor(@Inject(UploaderService) private readonly uploader: UploaderService) {}

  /**
   * Dispara o upload automático de uma publicação agendada. Só `agendada`
   * publica (o service valida); corrida/estado inválido → 409; quota
   * insuficiente → 429 (falha imediata contada, sem retry de rede).
   */
  @Post("publicar")
  async publicar(
    @CurrentProject() projeto: ProjetoResumo,
    @CurrentUser() usuario: UsuarioAutenticado,
    @Body() body: BodyPublicar,
  ): Promise<ResultadoUpload> {
    const publicacaoId = inteiroPositivo(body?.publicacaoId, "publicacaoId")
    try {
      return await this.uploader.publicarPublicacaoAgendada({
        projetoId: projeto.id,
        publicacaoId,
        ator: atorDaSessao(usuario) ?? "admin",
      })
    } catch (erro) {
      throw erroParaHttp(erro)
    }
  }
}

/** Projeção HTTP dos erros do uploader — mensagens estáticas, zero segredo. */
function erroParaHttp(erro: unknown): HttpException {
  if (erro instanceof ErroQuotaInsuficiente) {
    return new HttpException(
      { message: erro.message, codigo: "quota_insuficiente" },
      429,
    )
  }
  if (erro instanceof ErroUploadYoutube) {
    const codigo = erro.retryavel ? "transitorio" : "definitivo"
    return new HttpException({ message: erro.message, codigo }, 502)
  }
  const mensagem = erro instanceof Error ? erro.message : String(erro)
  if (/não existe no escopo deste projeto/.test(mensagem)) {
    return new NotFoundException({ message: mensagem, codigo: "nao_encontrado" })
  }
  if (/está em "/.test(mensagem) || /não é youtube conectado/.test(mensagem)) {
    return new HttpException({ message: mensagem, codigo: "estado_invalido" }, 409)
  }
  return new HttpException({ message: mensagem, codigo: "erro_interno" }, 500)
}
