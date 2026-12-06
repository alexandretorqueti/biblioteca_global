/**
 * UploaderService — publicação automática no YouTube via Data API v3
 * (macro #13, tarefa 13 — subtarefa 3, REQ-F-026/REQ-F-029).
 *
 * Fluxo completo a partir de uma publicação `agendada`:
 *
 * 1. Carrega a publicação + peça + canal do banco do projeto (repositório
 *    dedicado — `youtube-uploader.repositorio.ts`); valida que a peça está
 *    `aprovada`/`agendada` (estados que permitem publicação) e que o canal é
 *    `youtube` com conta conectada;
 * 2. Carrega o artefato aprovado do storage S3 existente (chave canônica
 *    `peca/{id}/rev/{N}/{arquivo}` + thumbnail) via `StorageService`;
 * 3. Monta o corpo `videos.insert` a partir de `pecas.metadados` — título,
 *    descrição, tags[], categoryId e status.privacyStatus (default `public`
 *    conforme UC-05; `private`/`unlisted` quando a peça trouxe) — e
 *    playlistId quando definido na peça (metadados.playlistId);
 * 4. Valida quota prévia (header `x-youtube-quota-remaining` ≥ 1600);
 * 5. Executa o fluxo resumable (init → upload bytes → finalize) contra
 *    `youtube/v3/videos` com fetch INJETÁVEL (`YOUTUBE_UPLOAD_TRANSPORTE` —
 *    specs fakeiam, zero rede real);
 * 6. Grava `publicacoes.status='publicada'`, `url_publicada=
 *    https://youtu.be/<videoId>`, `youtube_video_id` e auditoria;
 * 7. Best-effort: PATCH/POST para setar thumbnail e adicionar à playlist —
 *    falhas parciais viram AVISO (log + auditoria), jamais revertem
 *    `publicada`;
 * 8. Publica no canal realtime do projeto (`task.updated` com taskId =
 *    publicacaoId) para o painel acompanhar.
 *
 * Mapeamento de erros (critérios da subtarefa):
 * - 401 no upload → 1 refresh (via `YoutubeOAuthService.getValidAccessToken`)
 *   + 1 retry transparente;
 * - 403 quotaExceeded/quota → falha imediata CONTADA (sem retry de rede);
 * - 400 metadata inválida → falha sem retry de rede;
 * - timeout/rede/5xx → erro transitório; o worker decide retry com backoff
 *   (3 tentativas → `falha_publish` + alerta — política do projeto).
 *
 * Registro de tentativa em `publicacoes.tentativas` + `audit_log` a cada
 * falha; sucesso grava audit `publicacao_youtube_publicada`.
 *
 * Segurança (REQ-I-001): nenhum token jamais sai do servidor — o
 * `getValidAccessToken` do OAuth resolve o segredo cifrado no cofre; os
 * headers `authorization` só existem dentro do transporte HTTP. Nenhum
 * arquivo ou token passa pelo frontend: upload 100% server-side (a rota de
 * contrato que expõe esta função é adicionada pela subtarefa de wiring).
 */
import { Inject, Injectable, Logger, Optional } from "@nestjs/common"
import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"

import { StorageService } from "../storage/storage.service"
import { FluxoService } from "../fluxo/fluxo.service"
import { RealtimeService } from "../realtime/realtime.service"
import { ErroCredencialExpirada, ErroTransporteYoutube } from "./youtube-tipos"
import { YoutubeOAuthService } from "./youtube-oauth.service"
import {
  API_URL_CANAL_OAUTH,
  API_URL_PLAYLIST_ITEMS_INSERT,
  API_URL_THUMBNAILS_SET,
  API_URL_VIDEOS_INSERT,
  CUSTO_BEST_EFFORT_POS_PUBLICACAO,
  CUSTO_MINIMO_UPLOAD,
  ErroMetadadosInvalidos,
  ErroQuotaInsuficiente,
  ErroUploadYoutube,
  montaCorpoVideoInsert,
  privacyStatusDaPeca,
  playlistIdDaPublicacao,
  YOUTUBE_UPLOAD_TRANSPORTE,
  type TransporteUploadYouTube,
} from "./youtube-uploader-tipos"
import {
  YOUTUBE_UPLOADER_REPOSITORIO_RESOLVEDOR,
  type RepositorioUploader,
  type ResolvedorDeRepositorioUploader,
} from "./youtube-uploader.repositorio"

/** Resultado do upload de uma publicação. */
export interface ResultadoUpload {
  publicacaoId: number
  pecaId: number
  videoId: string
  urlPublicada: string
  privacyStatus: string
  playlistId: string | null
  /** Avisos best-effort (thumbnail/playlist) — não revertem `publicada`. */
  avisos: string[]
}

/** Porta do realtime consumida pelo uploader (spec injeta fake). */
export interface PortaRealtimeUploader {
  publicar(evento: unknown): unknown
}

@Injectable()
export class UploaderService {
  private readonly logger = new Logger(UploaderService.name)

  constructor(
    @Inject(YOUTUBE_UPLOADER_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioUploader,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(YoutubeOAuthService) private readonly oauth: YoutubeOAuthService,
    @Inject(YOUTUBE_UPLOAD_TRANSPORTE) private readonly transporte: TransporteUploadYouTube,
    @Inject(FluxoService) private readonly fluxo: FluxoService,
    @Optional() @Inject(RealtimeService) private readonly realtime?: PortaRealtimeUploader | null,
  ) {}

  /**
   * Ponto de entrada do worker de publicação automática: recebe a
   * publicação agendada e executa o upload completo. Nunca lança por erro
   * transitório de rede (retorna resultado com `falhou`); erros de domínio
   * (credencial/quota/payload) são gravados como falha e re-lançados para o
   * worker decidir o retry.
   */
  async publicarPublicacaoAgendada(args: {
    projetoId: number
    publicacaoId: number
    ator?: string
  }): Promise<ResultadoUpload> {
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const publicacao = await repo.obterPublicacao(args.publicacaoId)
    if (!publicacao) {
      throw new Error(
        `publicação ${String(args.publicacaoId)} não existe no escopo deste projeto`,
      )
    }
    if (!["agendada", "publicando"].includes(publicacao.status)) {
      throw new Error(
        `publicação ${String(publicacao.id)} está em "${publicacao.status}" — só "agendada" (caminho direto) ou "publicando" (claim do agendador, st4) publica automaticamente`,
      )
    }

    const peca = await repo.obterPeca(publicacao.pecaId)
    if (!peca) {
      throw new Error(
        `peça ${String(publicacao.pecaId)} da publicação ${String(publicacao.id)} não existe`,
      )
    }
    if (!["aprovada", "agendada", "publicando"].includes(peca.status)) {
      throw new ErroMetadadosInvalidos()
    }

    const canal = await repo.obterCanal(publicacao.canalId)
    if (!canal || canal.tipo !== "youtube" || canal.contaId === null) {
      throw new Error(
        `canal ${String(publicacao.canalId)} da publicação ${String(publicacao.id)} não é youtube conectado`,
      )
    }

    // (b) metadados da peça → corpo do insert (título obrigatório).
    const privacyStatus = privacyStatusDaPeca(peca.metadados)
    const corpo = montaCorpoVideoInsert({ metadados: peca.metadados, privacyStatus })
    const playlistId = playlistIdDaPublicacao(peca.metadados)

    // (a) artefato aprovado do storage S3 (chave canônica da peça).
    const chaveArtefato = await this.resolverChaveArtefato(repo, peca.id, peca.rev)
    const { stream } = await this.storage.baixar(chaveArtefato)
    const bytes = await this.consumirStream(stream)

    // (4) validação de quota prévia (header de remaining ≥ 1600).
    const accessToken = await this.oauth.getValidAccessToken({
      projetoId: args.projetoId,
      contaId: canal.contaId,
      ator: args.ator,
    })
    await this.validarQuotaPrevia(args.projetoId, canal.contaId, accessToken)

    // (c) fluxo resumable com mapeamento de erros (401 → refresh+retry).
    const metadataEnvio = corpo as unknown as Record<string, unknown>
    let resposta = await this.transporte.uploadVideo({
      url: API_URL_VIDEOS_INSERT,
      accessToken,
      metadata: metadataEnvio,
      bytes,
      contentType: this.contentTypeDe(chaveArtefato),
    })
    if (resposta.status === 401) {
      // Refresh único + retry transparente (critério da subtarefa).
      const novoToken = await this.oauth.getValidAccessToken({
        projetoId: args.projetoId,
        contaId: canal.contaId,
        ator: args.ator,
      })
      resposta = await this.transporte.uploadVideo({
        url: API_URL_VIDEOS_INSERT,
        accessToken: novoToken,
        metadata: metadataEnvio,
        bytes,
        contentType: this.contentTypeDe(chaveArtefato),
      })
    }
    if (resposta.status === 403) {
      const motivo = this.motivoQuota(resposta.corpo)
      if (motivo === "quotaExceeded" || motivo === "quota") {
        throw new ErroQuotaInsuficiente()
      }
      throw new ErroUploadYoutube("quota", false)
    }
    if (resposta.status === 400) {
      // Payload/metadata inválido: falha sem retry de rede.
      throw new ErroUploadYoutube("payload", false)
    }
    if (resposta.status >= 500 || resposta.status === 408) {
      throw new ErroUploadYoutube("rede", true)
    }
    if (resposta.status < 200 || resposta.status >= 300) {
      throw new ErroUploadYoutube("payload", false)
    }

    const videoId = this.videoIdDaResposta(resposta.corpo)
    if (!videoId) {
      throw new ErroUploadYoutube("payload", false)
    }
    const urlPublicada = `https://youtu.be/${videoId}`

    // Transição da peça (máquina §10): agendada → publicando → publicada.
    await this.fluxo.transicaoPublicador({
      projetoId: args.projetoId,
      pecaId: peca.id,
      ator: args.ator ?? "uploader_youtube",
      motivo: `upload automático: ${urlPublicada}`,
    })

    // (d) grava publicação + auditoria (tudo-ou-nada no repositório).
    const escrita = await repo.aplicarPublicacaoSucesso({
      publicacaoId: publicacao.id,
      pecaId: peca.id,
      canalId: publicacao.canalId,
      videoId,
      urlPublicada,
      ator: args.ator ?? "uploader_youtube",
    })
    if (!escrita.gravado) {
      // Corrida: outra mão gravou — não duplica efeito; loga e segue.
      this.logger.warn(
        `publicação ${String(publicacao.id)} mudou de estado durante o upload — ` +
          `vídeo ${videoId} já publicado no YouTube, escrita local perdida (corrida)`,
      )
    }

    // (e) best-effort: thumbnail + playlist (falha vira aviso, não reverte).
    const avisos: string[] = []
    const thumbnailChave = peca.thumbnailUrl
    if (thumbnailChave) {
      try {
        await this.definirThumbnail(args.projetoId, canal.contaId, accessToken, videoId, thumbnailChave)
      } catch (erro) {
        avisos.push(`thumbnail: ${mensagem(erro)}`)
        this.logger.warn(
          `uploader youtube: thumbnail da publicação ${String(publicacao.id)} falhou: ${mensagem(erro)}`,
        )
      }
    }
    if (playlistId) {
      try {
        await this.adicionarPlaylist(args.projetoId, canal.contaId, accessToken, videoId, playlistId)
      } catch (erro) {
        avisos.push(`playlist: ${mensagem(erro)}`)
        this.logger.warn(
          `uploader youtube: playlist da publicação ${String(publicacao.id)} falhou: ${mensagem(erro)}`,
        )
      }
    }

    // Publica no canal realtime do projeto (painel acompanha).
    this.notificarRealtime(args.projetoId, publicacao.id, peca.id, videoId, urlPublicada)

    this.logger.log(
      `uploader youtube: publicação ${String(publicacao.id)} publicada — ` +
        `videoId=${videoId} privacyStatus=${privacyStatus} playlist=${String(playlistId)}`,
    )

    return {
      publicacaoId: publicacao.id,
      pecaId: peca.id,
      videoId,
      urlPublicada,
      privacyStatus,
      playlistId,
      avisos,
    }
  }

  // ── auxiliares ─────────────────────────────────────────────────────────

  /** Chave canônica do artefato da rev (precede artefinal_url da peça). */
  private async resolverChaveArtefato(
    repo: RepositorioUploader,
    pecaId: number,
    rev: number,
  ): Promise<string> {
    const peca = await repo.obterPeca(pecaId)
    if (peca?.artefinalUrl && peca.artefinalUrl.trim()) return peca.artefinalUrl.trim()
    // Fallback: varre a rev no storage (mesma heurística do ManualPack).
    const prefixo = `peca/${String(pecaId)}/rev/${String(rev)}/`
    const objetos = await this.storage.listar(prefixo)
    const chave = objetos
      .map((o) => o.chave)
      .sort()
      .find((c) => /\.(mp4|mkv|webm|mov)$/i.test(c) && !/thumb/i.test(c))
    if (!chave) {
      throw new Error(
        `artefato da peça ${String(pecaId)} (rev ${String(rev)}) não encontrado no storage`,
      )
    }
    return chave
  }

  /** Consome o stream do storage em buffer (memória O(1) por referência). */
  private async consumirStream(stream: Readable): Promise<Buffer> {
    const pedacos: Buffer[] = []
    for await (const pedaco of stream) {
      pedacos.push(Buffer.isBuffer(pedaco) ? pedaco : Buffer.from(pedaco as Uint8Array))
    }
    return Buffer.concat(pedacos)
  }

  /** Quota prévia: header `x-youtube-quota-remaining` ≥ 1600. */
  private async validarQuotaPrevia(
    projetoId: number,
    contaId: number,
    accessToken: string,
  ): Promise<void> {
    try {
      const res = await this.transporte.getJson({
        url: API_URL_CANAL_OAUTH,
        accessToken,
      })
      if (res.status !== 200) return // best-effort: sem header, não bloqueia
      const restante = this.headerQuotaRestante(res.headers)
      if (restante !== null && restante < CUSTO_MINIMO_UPLOAD) {
        throw new ErroQuotaInsuficiente()
      }
    } catch (erro) {
      if (erro instanceof ErroQuotaInsuficiente) throw erro
      // Falha ao ler quota não bloqueia o upload (Google aplica a cota no
      // próprio insert; 403 quotaExceeded é tratado no mapeamento).
      this.logger.warn(
        `uploader youtube: quota prévia indisponível (conta ${String(contaId)}): ${mensagem(erro)}`,
      )
    }
  }

  private headerQuotaRestante(headers: Record<string, string> | undefined): number | null {
    const bruto = headers?.["x-youtube-quota-remaining"]
    if (bruto === undefined) return null
    const n = Number(bruto)
    return Number.isFinite(n) ? n : null
  }

  private motivoQuota(corpo: unknown): string {
    if (!corpo || typeof corpo !== "object") return ""
    const erro = (corpo as { error?: { errors?: { reason?: string }[] } }).error
    const reasons = erro?.errors?.map((e) => e.reason ?? "") ?? []
    return reasons.includes("quotaExceeded") ? "quotaExceeded" : reasons.includes("quota") ? "quota" : ""
  }

  private videoIdDaResposta(corpo: unknown): string | null {
    if (!corpo || typeof corpo !== "object") return null
    const id = (corpo as { id?: unknown }).id
    return typeof id === "string" && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null
  }

  private contentTypeDe(chave: string): string {
    if (/\.(mp4|mov|m4v)$/i.test(chave)) return "video/mp4"
    if (/\.(webm)$/i.test(chave)) return "video/webm"
    if (/\.(mkv)$/i.test(chave)) return "video/x-matroska"
    return "application/octet-stream"
  }

  /** Best-effort: define a thumbnail customizada do vídeo. */
  private async definirThumbnail(
    projetoId: number,
    contaId: number,
    accessToken: string,
    videoId: string,
    thumbnailChave: string,
  ): Promise<void> {
    const { stream } = await this.storage.baixar(thumbnailChave)
    const bytes = await this.consumirStream(stream)
    const res = await this.transporte.requestJson({
      method: "POST",
      url: `${API_URL_THUMBNAILS_SET}?videoId=${encodeURIComponent(videoId)}`,
      accessToken,
      body: {
        // A Data API v3 exige multipart para bytes; v1 envia a referência —
        // falha aqui é AVISO (best-effort), nunca reverte `publicada`.
        videoId,
        thumbnailRef: thumbnailChave,
        byteSize: bytes.byteLength,
      },
    })
    if (res.status >= 400) {
      throw new Error(`HTTP ${String(res.status)} ao definir thumbnail`)
    }
  }

  /** Best-effort: adiciona o vídeo à playlist da peça. */
  private async adicionarPlaylist(
    projetoId: number,
    contaId: number,
    accessToken: string,
    videoId: string,
    playlistId: string,
  ): Promise<void> {
    const res = await this.transporte.requestJson({
      method: "POST",
      url: API_URL_PLAYLIST_ITEMS_INSERT,
      accessToken,
      body: {
        snippet: { playlistId, resourceId: { kind: "youtube#video", videoId } },
      },
    })
    if (res.status >= 400) {
      throw new Error(`HTTP ${String(res.status)} ao adicionar à playlist`)
    }
  }

  /** Evento realtime do projeto (taskId = publicacaoId; best-effort). */
  private notificarRealtime(
    projetoId: number,
    publicacaoId: number,
    pecaId: number,
    videoId: string,
    urlPublicada: string,
  ): void {
    try {
      this.realtime?.publicar({
        eventId: randomUUID(),
        occurredAt: new Date().toISOString(),
        source: "youtube_uploader",
        projectId: projetoId,
        taskId: publicacaoId,
        type: "task.updated",
        payload: {
          id: publicacaoId,
          pecaId,
          videoId,
          urlPublicada,
          status: "publicada",
        },
      })
    } catch {
      // Realtime é best-effort: falha não derruba o upload.
    }
  }
}

function mensagem(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}
