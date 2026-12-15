/**
 * YoutubeOAuthService — OAuth2 real do YouTube (macro #11, posição 13/14,
 * subtarefa 1 — REQ-F-022/REQ-F-024/REQ-I-001).
 *
 * Fluxo completo, sem nenhuma tabela/coluna nova (reuso de `contas` +
 * `cofre`):
 *
 * 1. `urlAutorizacao` monta o consentimento do Google com os escopos da spec
 *    (upload + analytics.readonly + readonly), `access_type=offline` +
 *    `prompt=consent` (o Google só emiti refresh_token nesse par — é o que
 *    torna o refresh sem intervenção possível) e `state` CSRF ASSINADO:
 *    HMAC-SHA256 com raiz em `JWT_SECRET` e domínio separado
 *    ("youtube-oauth-state"), carregando {conta, projeto, ator, nonce, exp}.
 * 2. `concluirAutorizacao` (callback público) valida assinatura + expiração
 *    do state ANTES de qualquer efeito, troca o code por tokens via POST no
 *    endpoint de token (camada fetch injetável — `YOUTUBE_TRANSPORTE`), lê o
 *    channel_id best-effort e persiste o payload JSON
 *    {access_token, refresh_token, expires_at, scope, channel_id} CIFRADO no
 *    cofre (chave canônica `conta/<id>/oauth` — REQ-I-006/REQ-D-010). A
 *    conta recebe apenas o PONTEIRO + statusCredencial='conectada' +
 *    verificadoEm=now (mesmo trio do fluxo manual de contas).
 * 3. `getValidAccessToken` é a única via de consumo: resolve o segredo
 *    server-side, devolve o access_token vivo e faz REFRESH PREVENTIVO
 *    (expirado ou a menos de `MARGEM_REFRESH_MS` do fim → refresh →
 *    repersiste a cifra no cofre, inclusive refresh_token ROTACIONADO se o
 *    Google devolver um novo). HTTP 400/`invalid_grant` →
 *    statusCredencial='expirada' + erro de domínio CLARO e tipado
 *    (`ErroCredencialExpirada`) — quem consome (upload, subtarefa 2) trata
 *    sem travar fila; falha transitória (rede/5xx) NÃO altera status.
 *
 * Higiene de segredo (criterião): token algum aparece em resposta, log ou
 * auditoria — os valores recebidos são registrados na redação global
 * (`registrarSegredoConhecido`) e toda mensagem de erro é estática. O único
 * retorno público do callback são metadados (`ResultadoConexaoOAuth`).
 *
 * Dependências por token (espelham contas.module): `CofreService` (cifra),
 * `CONTAS_REPOSITORIO_RESOLVEDOR` (ponteiro/status/audit por projeto) e
 * `YOUTUBE_TRANSPORTE` (fetch injetável — specs usam fake, zero rede).
 */
import { Inject, Injectable, Logger } from "@nestjs/common"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

import { registrarSegredoConhecido } from "../../common/logs/redacao"
import { EnvService } from "../../config/env.service"
import { CofreService } from "../cofre/cofre.service"
import { SegredoNaoEncontradoError } from "../cofre/cofre-tipos"
import {
  CONTAS_REPOSITORIO_RESOLVEDOR,
  ENTIDADE_CONTAS,
  STATUS_CREDENCIAL_CONECTADA,
  STATUS_CREDENCIAL_EXPIRADA,
  type ResolvedorDeRepositorioContas,
} from "../contas/contas.repositorio"
import { ErroContaNaoEncontrada, ErroCorridaEstado } from "../contas/contas.service"
import {
  API_URL_CANAL_PROPRIO,
  COFRE_CHAVE_CLIENT_SECRET,
  ESCOPOS_OAUTH_YOUTUBE,
  ErroClientSecretAusente,
  ErroCredencialExpirada,
  ErroConsentimentoRecusado,
  ErroEstadoInvalido,
  ErroSemConexaoYoutube,
  ErroContaNaoYoutube,
  ErroTransporteYoutube,
  ErroTrocaCode,
  MARGEM_REFRESH_MS,
  normalizaExpiraEm,
  OAUTH_URL_AUTORIZACAO,
  OAUTH_URL_TOKEN,
  STATE_TTL_MS,
  textoOuNulo,
  YOUTUBE_TRANSPORTE,
  type PayloadOAuthYouTube,
  type ResultadoConexaoOAuth,
  type TransporteHttpYouTube,
} from "./youtube-tipos"

/** Vocabulário de auditoria do fluxo OAuth (linhas só com metadados). */
export const ACAO_CONTA_OAUTH_CONECTADA = "conta_oauth_conectada"
export const ACAO_CONTA_OAUTH_EXPIRADA = "conta_oauth_expirada"
export const ACAO_CONTA_OAUTH_TROCA_RECUSADA = "conta_oauth_troca_recusada"

/** Prefixo de domínio do HMAC do state — nunca reusa o assinador de JWT. */
const ESTADO_DOMINIO = "youtube-oauth-state"
const ESTADO_VERSAO = "v1"

interface ConteudoEstado {
  contaId: number
  projetoId: number
  ator: string
}

/** Code de erro OAuth do corpo Google, sanitizado para auditoria. */
function codigoDeErro(corpo: unknown): string {
  const bruto =
    corpo && typeof corpo === "object"
      ? (corpo as Record<string, unknown>).error
      : undefined
  const texto = typeof bruto === "string" ? bruto : typeof bruto === "object" && bruto
    ? (bruto as Record<string, unknown>).code
    : null
  const limpo = (typeof texto === "string" ? texto : "").trim().toLowerCase().slice(0, 64)
  return /^[a-z0-9_]+$/.test(limpo) ? limpo : "desconhecido"
}

@Injectable()
export class YoutubeOAuthService {
  private readonly logger = new Logger(YoutubeOAuthService.name)

  constructor(
    // @Inject explícito: funciona mesmo sem emitDecoratorMetadata (tsx/esbuild).
    @Inject(CofreService) private readonly cofre: CofreService,
    @Inject(CONTAS_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedorContas: ResolvedorDeRepositorioContas,
    @Inject(YOUTUBE_TRANSPORTE) private readonly transporte: TransporteHttpYouTube,
    @Inject(EnvService) private readonly env: EnvService,
  ) {}

  // ── (a)+(b) authorize: URL de consentimento + state CSRF assinado ──────

  /**
   * Monta a URL de consentimento da conta (escopos da spec + redirect_uri e
   * client_id vindos SÓ do ambiente da API). Valida a conta antes: inexistente
   * → `ErroContaNaoEncontrada`; tipo ≠ youtube → `ErroContaNaoYoutube`.
   */
  async urlAutorizacao(entrada: {
    projetoId: number
    contaId: number
    ator: string
  }): Promise<string> {
    const clientId = this.env.youtubeClientId
    const redirectUri = this.env.youtubeOauthRedirectUrl

    const repo = await this.resolvedorContas.paraProjeto(entrada.projetoId)
    const conta = await repo.obterConta(entrada.contaId)
    if (!conta) throw new ErroContaNaoEncontrada()
    if (conta.canalTipo !== "youtube") throw new ErroContaNaoYoutube()

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: ESCOPOS_OAUTH_YOUTUBE.join(" "),
      // offline + consent: única combinação que garante refresh_token novo
      // em toda re-autorização (base do refresh sem intervenção — critério).
      access_type: "offline",
      include_granted_scopes: "true",
      prompt: "consent",
      state: this.assinarEstado({
        contaId: conta.id,
        projetoId: entrada.projetoId,
        ator: entrada.ator,
      }),
    })
    return `${OAUTH_URL_AUTORIZACAO}?${params.toString()}`
  }

  /**
   * Resolve o client_secret COFRE-FIRST (migração herança 14/12, 3b):
   * (a) chave canônica `youtube/oauth/client_secret` presente no cofre →
   * usa o cofre (fonte canônica); (b) ausente no cofre → fallback para env
   * `YOUTUBE_CLIENT_SECRET` (compatibilidade com projetos sem migração);
   * (c) ambos ausentes → `ErroClientSecretAusente` (erro CLARO só no fluxo
   * de uso — o boot nunca lê segredos de OAuth, em nenhum cenário).
   * O valor resolvido é registrado na redação global (defesa em profundidade:
   * se qualquer log ecoar, sai [REDACTED]) e nunca é logado/respondido.
   */
  private async resolverClientSecret(projetoId?: number): Promise<string> {
    // Escopo-plataforma: a chave canônica mora no banco do projeto alvo do
    // fluxo (estado assinado / entrada do consumo). Sem projeto conhecido não
    // há como ler o cofre — cai direto para o fallback de env.
    if (typeof projetoId === "number" && Number.isSafeInteger(projetoId) && projetoId > 0) {
      try {
        const valor = await this.cofre.obter(projetoId, COFRE_CHAVE_CLIENT_SECRET)
        if (typeof valor === "string" && valor.length > 0) {
          registrarSegredoConhecido(valor)
          return valor
        }
      } catch (erro) {
        if (!(erro instanceof SegredoNaoEncontradoError)) throw erro
      }
    }
    if (this.env.youtubeClientSecretDefinido) {
      const valor = this.env.youtubeClientSecret
      registrarSegredoConhecido(valor)
      return valor
    }
    throw new ErroClientSecretAusente()
  }

  /** `state` = `v1.<b64url(payload)>.<b64url(HMAC-SHA256)>`. */
  private assinarEstado(conteudo: ConteudoEstado & { exp?: number }): string {
    const payload = {
      c: conteudo.contaId,
      p: conteudo.projetoId,
      a: conteudo.ator.slice(0, 120),
      n: randomBytes(12).toString("hex"),
      exp: conteudo.exp ?? Date.now() + STATE_TTL_MS,
    }
    const corpo = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
    return `${ESTADO_VERSAO}.${corpo}.${this.macEstado(corpo)}`
  }

  private macEstado(corpoB64: string): string {
    return createHmac("sha256", this.env.jwtSecret)
      .update(`${ESTADO_DOMINIO}|${ESTADO_VERSAO}.${corpoB64}`)
      .digest("base64url")
  }

  /**
   * Valida assinatura, integridade e expiração do state. Qualquer desvio →
   * `ErroEstadoInvalido` (CSRF recusado sem efeito colateral nenhum).
   */
  private validarEstado(bruto: unknown): ConteudoEstado {
    if (typeof bruto !== "string") throw new ErroEstadoInvalido()
    const partes = bruto.split(".")
    if (partes.length !== 3 || partes[0] !== ESTADO_VERSAO) throw new ErroEstadoInvalido()
    const corpo = partes[1] ?? ""
    const mac = partes[2] ?? ""
    let esperado: string
    try {
      esperado = this.macEstado(corpo)
    } catch {
      throw new ErroEstadoInvalido()
    }
    const a = Buffer.from(mac, "base64url")
    const b = Buffer.from(esperado, "base64url")
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new ErroEstadoInvalido()

    let payload: Record<string, unknown>
    try {
      const json = Buffer.from(corpo, "base64url").toString("utf8")
      const bruto = JSON.parse(json) as unknown
      if (typeof bruto !== "object" || bruto === null || Array.isArray(bruto)) {
        throw new Error()
      }
      payload = bruto as Record<string, unknown>
    } catch {
      throw new ErroEstadoInvalido()
    }
    if (
      typeof payload.exp !== "number" ||
      !Number.isSafeInteger(payload.exp) ||
      payload.exp <= Date.now()
    ) {
      throw new ErroEstadoInvalido()
    }
    const contaId = payload.c
    const projetoId = payload.p
    if (
      typeof contaId !== "number" ||
      !Number.isSafeInteger(contaId) ||
      contaId <= 0 ||
      typeof projetoId !== "number" ||
      !Number.isSafeInteger(projetoId) ||
      projetoId <= 0
    ) {
      throw new ErroEstadoInvalido()
    }
    const ator =
      typeof payload.a === "string" && payload.a.trim().length > 0
        ? payload.a.trim().slice(0, 120)
        : "oauth:youtube"
    return { contaId, projetoId, ator }
  }

  // ── (c) callback: valida state, troca code→tokens, persiste cifrado ────

  /**
   * Conclui o fluxo: state → code no endpoint de token (POST form via
   * transporte injetável) → payload JSON cifrado no cofre → conta aponta o
   * ponteiro com status `conectada`. Recusa (query `error`) e troca inválida
   * NÃO gravam nada e NÃO alteram status da conta.
   */
  async concluirAutorizacao(entrada: {
    code: unknown
    state: unknown
    error: unknown
  }): Promise<ResultadoConexaoOAuth> {
    if (typeof entrada.error === "string" && entrada.error.trim().length > 0) {
      // `error=access_denied` etc. do Google: mensagem estática, zero efeito.
      throw new ErroConsentimentoRecusado()
    }
    const estado = this.validarEstado(entrada.state)
    const code = textoOuNulo(entrada.code, 4096)
    if (!code) throw new ErroTrocaCode()

    const repo = await this.resolvedorContas.paraProjeto(estado.projetoId)
    const conta = await repo.obterConta(estado.contaId)
    if (!conta) throw new ErroContaNaoEncontrada()
    if (conta.canalTipo !== "youtube") throw new ErroContaNaoYoutube()

    // Cofre-first (herança 14/12, 3b): segredo da plataforma vem do cofre
    // quando a chave canônica existe no escopo do projeto do state; env é
    // fallback, não mais fonte única.
    const clientSecret = await this.resolverClientSecret(estado.projetoId)
    const troca = await this.transporte.postForm(OAUTH_URL_TOKEN, {
      code,
      client_id: this.env.youtubeClientId,
      client_secret: clientSecret,
      redirect_uri: this.env.youtubeOauthRedirectUrl,
      grant_type: "authorization_code",
    })
    if (troca.status !== 200) {
      // Code usado/expirado/recusado: nada é persistido; auditoria só do
      // código de erro da API (string canônica do Google, sem corpo).
      await this.audarRecusa(repo, estado, "troca", troca.status)
      if (troca.status >= 500) throw new ErroTransporteYoutube()
      throw new ErroTrocaCode()
    }

    const corpo = (
      troca.corpo && typeof troca.corpo === "object" ? troca.corpo : {}
    ) as Record<string, unknown>
    const accessToken = textoOuNulo(corpo.access_token, 4096)
    if (!accessToken) {
      await this.audarRecusa(repo, estado, "troca", 200)
      throw new ErroTrocaCode()
    }
    const refreshToken = textoOuNulo(corpo.refresh_token, 4096)
    const scope = textoOuNulo(corpo.scope, 2048)
    // Defesa em profundidade: registra os plaintexts na redação global — se
    // qualquer código alheio os ecoar em log, sai [REDACTED].
    registrarSegredoConhecido(accessToken)
    if (refreshToken) registrarSegredoConhecido(refreshToken)

    const canal = await this.resolverCanal(accessToken)
    const payload: PayloadOAuthYouTube = {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_at: Date.now() + normalizaExpiraEm(corpo.expires_in) * 1000,
      scope,
      channel_id: canal,
    }

    const chave = CofreService.chaveCredencialConta(conta.id)
    const segredo = await this.cofre.colocar(
      estado.projetoId,
      chave,
      JSON.stringify(payload),
    )

    const agora = new Date()
    const gravado = await repo.gravarCredencial({
      contaId: conta.id,
      statusCredencial: STATUS_CREDENCIAL_CONECTADA,
      credencialRef: segredo.chave, // ponteiro — nunca o payload
      verificadoEm: agora,
    })
    if (!gravado) {
      // Corrida (conta sumiu entre ler e gravar): a entrada órfã no cofre
      // permanece — mesma decisão documentada de contas/conectar.
      throw new ErroCorridaEstado()
    }

    await repo.registrarAudit({
      ator: estado.ator,
      acao: ACAO_CONTA_OAUTH_CONECTADA,
      entidade: ENTIDADE_CONTAS,
      entidadeId: conta.id,
      // Só metadados: ponteiro, estado, versão da cifra e o canal público.
      payload: {
        credencial_ref: segredo.chave,
        status_credencial: STATUS_CREDENCIAL_CONECTADA,
        algoritmo: segredo.algoritmo,
        versao: segredo.versao,
        channel_id: canal,
        tem_refresh_token: refreshToken !== null,
      },
    })
    this.logger.log(
      `youtube-oauth: conta ${String(conta.id)} conectada chave=${segredo.chave} ` +
        `versao=${String(segredo.versao)} refresh=${String(refreshToken !== null)}`,
    )

    return {
      contaId: conta.id,
      projetoId: estado.projetoId,
      statusCredencial: STATUS_CREDENCIAL_CONECTADA,
      credencialRef: segredo.chave,
      verificadoEm: agora,
      channel_id: canal,
      temRefreshToken: refreshToken !== null,
    }
  }

  /** Channel autenticado (best-effort): falha vira null, nunca recusa. */
  private async resolverCanal(accessToken: string): Promise<string | null> {
    try {
      const res = await this.transporte.getJson(API_URL_CANAL_PROPRIO, {
        authorization: `Bearer ${accessToken}`,
      })
      if (res.status !== 200) return null
      const corpo = res.corpo as { items?: { id?: unknown }[] } | null
      const id = corpo?.items?.[0]?.id
      return typeof id === "string" && id.length <= 128 ? id : null
    } catch {
      return null
    }
  }

  private async audarRecusa(
    repo: Awaited<ReturnType<ResolvedorDeRepositorioContas["paraProjeto"]>>,
    estado: ConteudoEstado,
    etapa: string,
    status: number,
  ): Promise<void> {
    try {
      await repo.registrarAudit({
        ator: estado.ator,
        acao: ACAO_CONTA_OAUTH_TROCA_RECUSADA,
        entidade: ENTIDADE_CONTAS,
        entidadeId: estado.contaId,
        payload: { etapa, http_status: status },
      })
    } catch {
      // Auditoria best-effort: a recusa já está decidida.
    }
  }

  // ── (d) consumo: access token vivo com refresh preventivo ──────────────

  /**
   * Único caminho para o access_token (consumido pela subtarefa de upload).
   * Expirado OU a menos de `MARGEM_REFRESH_MS` do fim → refresh automático,
   * repersistindo a cifra no cofre (novo refresh_token incluído quando o
   * Google rotaciona). `invalid_grant`/400 → conta `expirada` + erro claro;
   * rede/5xx → erro transitório SEM tocar status (fila segue).
   */
  async getValidAccessToken(entrada: {
    projetoId: number
    contaId: number
    ator?: string
  }): Promise<string> {
    const chave = CofreService.chaveCredencialConta(entrada.contaId)
    let texto: string
    try {
      texto = await this.cofre.obter(entrada.projetoId, chave)
    } catch (erro) {
      if (erro instanceof SegredoNaoEncontradoError) throw new ErroSemConexaoYoutube()
      throw erro
    }

    const payload = this.lerPayload(texto)
    if (payload.expires_at - Date.now() > MARGEM_REFRESH_MS) {
      return payload.access_token
    }
    if (!payload.refresh_token) {
      // Sem refresh_token não há renovação possível: mesma ponta do
      // invalid_grant (status 'expirada' + erro claro).
      await this.marcarExpirada(entrada, "sem_refresh_token")
      throw new ErroCredencialExpirada()
    }

    // Cofre-first (herança 14/12, 3b): refresh usa a mesma resolução do
    // client_secret da troca de code (escopo = projeto da entrada).
    const clientSecret = await this.resolverClientSecret(entrada.projetoId)
    const res = await this.transporte.postForm(OAUTH_URL_TOKEN, {
      grant_type: "refresh_token",
      refresh_token: payload.refresh_token,
      client_id: this.env.youtubeClientId,
      client_secret: clientSecret,
    })
    const erroOAuth = codigoDeErro(res.corpo)
    if (res.status === 400 || (res.status >= 400 && erroOAuth === "invalid_grant")) {
      // Refresh token revogado/expirado (mapeamento exigido pela spec):
      // conta vai a 'expirada'; o upload falha com ErroCredencialExpirada.
      await this.marcarExpirada(entrada, erroOAuth === "desconhecido" ? "http_400" : erroOAuth)
      throw new ErroCredencialExpirada()
    }
    if (res.status !== 200) {
      throw new ErroTransporteYoutube()
    }

    const corpo = (res.corpo && typeof res.corpo === "object" ? res.corpo : {}) as Record<
      string,
      unknown
    >
    const novoAccess = textoOuNulo(corpo.access_token, 4096)
    if (!novoAccess) throw new ErroTransporteYoutube()
    registrarSegredoConhecido(novoAccess)

    // Rotação: o Google EM GERAL não devolve refresh_token no refresh, mas
    // quando devolve o anterior morre — o novo DEVE ser persistido.
    const rotacionado = textoOuNulo(corpo.refresh_token, 4096)
    const novoPayload: PayloadOAuthYouTube = {
      access_token: novoAccess,
      refresh_token: rotacionado ?? payload.refresh_token,
      expires_at: Date.now() + normalizaExpiraEm(corpo.expires_in) * 1000,
      scope: textoOuNulo(corpo.scope, 2048) ?? payload.scope,
      channel_id: payload.channel_id,
    }
    const segredo = await this.cofre.colocar(
      entrada.projetoId,
      chave,
      JSON.stringify(novoPayload),
    )
    this.logger.log(
      `youtube-oauth: token da conta ${String(entrada.contaId)} renovado ` +
        `chave=${segredo.chave} versao=${String(segredo.versao)} ` +
        `rotacionou=${String(rotacionado !== null)}`,
    )
    return novoAccess
  }

  /**
   * Lê o payload cifrado com compatibilidade v1: JSON OAuth → campos;
   * string simples (credencial manual de contas/conectar) → token tratado
   * como vigente (sem expiração conhecida, sem refresh).
   */
  private lerPayload(texto: string): PayloadOAuthYouTube {
    let bruto: unknown
    try {
      bruto = JSON.parse(texto) as unknown
    } catch {
      const simples = texto.trim()
      if (simples.length === 0) throw new ErroSemConexaoYoutube()
      return {
        access_token: simples,
        refresh_token: null,
        expires_at: Number.MAX_SAFE_INTEGER,
        scope: null,
        channel_id: null,
      }
    }
    if (typeof bruto !== "object" || bruto === null || Array.isArray(bruto)) {
      throw new ErroSemConexaoYoutube()
    }
    const obj = bruto as Record<string, unknown>
    const access = textoOuNulo(obj.access_token, 4096)
    if (!access) throw new ErroSemConexaoYoutube()
    const exp = typeof obj.expires_at === "number" ? obj.expires_at : Number(obj.expires_at)
    return {
      access_token: access,
      refresh_token: textoOuNulo(obj.refresh_token, 4096),
      expires_at: Number.isFinite(exp) ? exp : 0,
      scope: textoOuNulo(obj.scope, 2048),
      channel_id: textoOuNulo(obj.channel_id, 128),
    }
  }

  /** Flip de status do invalid_grant: só status+verificadoEm (padrão teste). */
  private async marcarExpirada(
    entrada: { projetoId: number; contaId: number; ator?: string },
    motivo: string,
  ): Promise<void> {
    try {
      const repo = await this.resolvedorContas.paraProjeto(entrada.projetoId)
      const gravado = await repo.gravarStatus({
        contaId: entrada.contaId,
        statusCredencial: STATUS_CREDENCIAL_EXPIRADA,
        verificadoEm: new Date(),
      })
      if (gravado) {
        await repo.registrarAudit({
          ator: entrada.ator ?? "oauth_youtube_refresh",
          acao: ACAO_CONTA_OAUTH_EXPIRADA,
          entidade: ENTIDADE_CONTAS,
          entidadeId: entrada.contaId,
          // Motivo do vocabulário do transportador (jamais um token).
          payload: { status_credencial: STATUS_CREDENCIAL_EXPIRADA, motivo },
        })
      }
      this.logger.warn(
        `youtube-oauth: credencial da conta ${String(entrada.contaId)} expirada (${motivo})`,
      )
    } catch {
      // O flip é consequência; o erro de domínio já foi decidido pelo caller.
    }
  }
}
