/**
 * YoutubeCallbackController — GET /api/youtube/oauth/callback (público por
 * natureza: o browser do admin volta do Google sem sessão da API; macro #11,
 * posição 13/14, subtarefa 1 — REQ-F-022).
 *
 * A proteção NÃO é a sessão, é o `state` CSRF ASSINADO emitido pelo
 * authorize (10 min, vínculo conta/projeto/ator embutido e assinado com
 * HMAC). Sem state válido: zero efeito colateral (nada lido, nada escrito)
 * e mensagem estática. A conta-alvo vem do state — nunca de parâmetro.
 *
 * Resposta: apenas metadados (`ResultadoConexaoOAuth`) — conta, ponteiro do
 * cofre, status e channel_id. access/refresh token NUNCA saem daqui (nem em
 * log, nem em erro; padrão do cofre). Rota de 3 segmentos (`youtube/oauth/
 * callback`) registrada ANTES do CrudModule no app.module — senão o
 * catch-all `:slug/:resource/:id` sombreia (lição Agenda/Analytics/Contas).
 */
import {
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  HttpException,
  Inject,
  Logger,
  NotFoundException,
  Query,
} from "@nestjs/common"

import { Public } from "../../common/decorators/public.decorator"
import { ErroContaNaoEncontrada, ErroCorridaEstado } from "../contas/contas.service"
import { YoutubeOAuthService } from "./youtube-oauth.service"
import {
  ErroClientSecretAusente,
  ErroConsentimentoRecusado,
  ErroContaNaoYoutube,
  ErroEstadoInvalido,
  ErroTransporteYoutube,
  ErroTrocaCode,
  type ResultadoConexaoOAuth,
} from "./youtube-tipos"

/**
 * Sem guards de sessão (precedente `ShortlinkController`): o redirect do
 * Google chega sem JWT — a proteção é o state assinado, e o ThrottlerGuard
 * global continua valendo. ProjectScopeGuard NÃO entra: não há sessão no
 * redirect — o escopo vem assinado do state.
 */
@Controller("youtube")
export class YoutubeCallbackController {
  private readonly logger = new Logger(YoutubeCallbackController.name)

  // @Inject explícito: funciona sem emitDecoratorMetadata (tsx/esbuild).
  constructor(@Inject(YoutubeOAuthService) private readonly service: YoutubeOAuthService) {}

  /** Erros de domínio → HTTP com mensagem estática (zero material de segredo). */
  private paraHttp(erro: unknown): HttpException {
    if (
      erro instanceof ErroEstadoInvalido ||
      erro instanceof ErroTrocaCode ||
      erro instanceof ErroConsentimentoRecusado ||
      erro instanceof ErroContaNaoYoutube
    ) {
      return new BadRequestException(erro.message)
    }
    if (erro instanceof ErroContaNaoEncontrada) return new NotFoundException(erro.message)
    if (
      erro instanceof ErroCorridaEstado ||
      erro instanceof ErroTransporteYoutube ||
      erro instanceof ErroClientSecretAusente
    ) {
      return new ConflictException(erro.message)
    }
    throw erro
  }

  /**
   * Conclusão do OAuth: valida state, troca o code e persiste cifrado. O
   * corpo da resposta é fixado em `{ ok, ...metadados }` — nenhum campo
   * ecoa query params nem resposta do Google.
   */
  @Public()
  @Get("oauth/callback")
  async callback(
    @Query("code") code: unknown,
    @Query("state") state: unknown,
    @Query("error") error: unknown,
  ): Promise<{ ok: true } & ResultadoConexaoOAuth> {
    try {
      const resultado = await this.service.concluirAutorizacao({ code, state, error })
      return { ok: true, ...resultado }
    } catch (erro) {
      // Log só do NOME do erro (mensagens são estáticas por construção):
      // nenhum query param atravessa para o log.
      this.logger.warn(
        `youtube-oauth: callback recusado (${erro instanceof Error ? erro.name : "erro"})`,
      )
      throw this.paraHttp(erro)
    }
  }
}
