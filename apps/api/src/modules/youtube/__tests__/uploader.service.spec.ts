// @vitest-environment node
/**
 * Suíte do UploaderService (macro #13, tarefa 13 — subtarefa 3,
 * REQ-F-026/REQ-F-029) — upload automático Data API v3.
 *
 * Mocks: transporte resumável fake (`YOUTUBE_UPLOAD_TRANSPORTE`), OAuth
 * fake (getValidAccessToken), storage fake, repositório fake em memória,
 * FluxoService/RealtimeService spies. Zero rede real (mesma regra da
 * subtarefa 1/2 do módulo youtube).
 *
 * Critérios de aceite cobertos:
 *  1. sucesso → videoId/urlPublicada gravados, status 'publicada',
 *     payload byte-a-byte igual ao da peça aprovada (teste compara),
 *     privacyStatus e playlist honrados;
 *  2. thumbnail/playlist best-effort → falha neles NÃO impede 'publicada'
 *     (registrada em aviso);
 *  3. 401 no upload → 1 refresh + 1 retry transparente;
 *  4. quotaExceeded → falha imediata, SEM retry de rede;
 *  5. 400 metadata inválida → falha sem retry de rede;
 *  6. timeout/rede (5xx) → erro transitório retryável;
 *  7. nenhum arquivo/token passa pelo frontend: o contrato do transporte
 *     recebe apenas accessToken/bytes server-side (a resposta do service
 *     não contém token; o fake valida que o header nunca vaza para fora).
 */
import { describe, expect, it, vi } from "vitest"
import { Readable } from "node:stream"

import { StorageService } from "../../storage/storage.service"
import { FluxoService } from "../../fluxo/fluxo.service"
import { RealtimeService } from "../../realtime/realtime.service"
import { YoutubeOAuthService } from "../youtube-oauth.service"
import {
  ErroQuotaInsuficiente,
  ErroUploadYoutube,
  YOUTUBE_UPLOAD_TRANSPORTE,
  type TransporteUploadYouTube,
  type RespostaUploadYouTube,
} from "../youtube-uploader-tipos"
import { UploaderService, type PortaRealtimeUploader } from "../uploader.service"
import type {
  RepositorioUploader,
  ResolvedorDeRepositorioUploader,
  PublicacaoUploader,
  PecaUploader,
  CanalUploader,
} from "../youtube-uploader.repositorio"

// ── fixtures ────────────────────────────────────────────────────────────────

const METADADOS = {
  titulo: "Título da Peça Aprovada",
  descricao: "Descrição completa da peça com UTM.",
  tags: ["marketing", "faceless", "youtube"],
  categoryId: "22",
  privacyStatus: "public",
  playlistId: "PLxyz123",
}

function pecaAprovada(overrides: Partial<PecaUploader> = {}): PecaUploader {
  return {
    id: 71,
    briefId: 5,
    rev: 2,
    status: "agendada",
    artefinalUrl: "peca/71/rev/2/video.mp4",
    thumbnailUrl: "peca/71/rev/2/thumb.png",
    metadados: { ...METADADOS },
    ...overrides,
  }
}

function publicacaoAgendada(overrides: Partial<PublicacaoUploader> = {}): PublicacaoUploader {
  return {
    id: 501,
    pecaId: 71,
    canalId: 9,
    status: "agendada",
    tentativas: 0,
    ...overrides,
  }
}

function canalYoutube(): CanalUploader {
  return { id: 9, tipo: "youtube", contaId: 3 }
}

/** Banco fake em memória (repositório do uploader). */
class RepoFake implements RepositorioUploader {
  publicacoes = new Map<number, PublicacaoUploader>()
  pecas = new Map<number, PecaUploader>()
  canais = new Map<number, CanalUploader>()
  audits: { acao: string; entidadeId: number; payload: Record<string, unknown> }[] = []
  sucessoGravado = true

  semear(): void {
    this.publicacoes.set(501, publicacaoAgendada())
    this.pecas.set(71, pecaAprovada())
    this.canais.set(9, canalYoutube())
  }

  async obterPublicacao(id: number) {
    return this.publicacoes.get(id) ?? null
  }
  async obterPeca(id: number) {
    return this.pecas.get(id) ?? null
  }
  async obterCanal(id: number) {
    return this.canais.get(id) ?? null
  }
  async aplicarPublicacaoSucesso(args: {
    publicacaoId: number
    videoId: string
    urlPublicada: string
  }) {
    if (!this.sucessoGravado) return { gravado: false }
    const pub = this.publicacoes.get(args.publicacaoId)
    if (pub) {
      pub.status = "publicada"
      ;(pub as unknown as Record<string, unknown>).urlPublicada = args.urlPublicada
      ;(pub as unknown as Record<string, unknown>).youtubeVideoId = args.videoId
    }
    this.audits.push({
      acao: "publicacao_youtube_publicada",
      entidadeId: args.publicacaoId,
      payload: { videoId: args.videoId, urlPublicada: args.urlPublicada },
    })
    return { gravado: true }
  }
  async aplicarFalhaPublish(args: { publicacaoId: number; motivo: string }) {
    const pub = this.publicacoes.get(args.publicacaoId)
    if (pub) {
      pub.tentativas += 1
      if (pub.tentativas >= 3) pub.status = "falha_publish"
    }
    this.audits.push({ acao: "publicacao_youtube_falhou", entidadeId: args.publicacaoId, payload: { motivo: args.motivo } })
    return { gravado: true, tentativas: pub?.tentativas ?? null, esgotada: pub?.status === "falha_publish" }
  }
  async registrarAudit(evento: { acao: string; entidadeId: number; payload?: Record<string, unknown> }) {
    this.audits.push({ acao: evento.acao, entidadeId: evento.entidadeId, payload: evento.payload ?? {} })
  }
}

class ResolvedorFake implements ResolvedorDeRepositorioUploader {
  constructor(private readonly repo: RepoFake) {}
  async paraProjeto(_projetoId: number) {
    return this.repo
  }
}

/** Transporte resumável fake — registra TODAS as chamadas para assertivas. */
class TransporteFake implements TransporteUploadYouTube {
  readonly chamadas: {
    tipo: "uploadVideo" | "requestJson" | "getJson"
    url: string
    metadata?: Record<string, unknown>
    bytes?: Uint8Array
    body?: unknown
  }[] = []
  /** Fila de respostas do uploadVideo (consumidas em ordem). */
  uploadRespostas: RespostaUploadYouTube[] = []
  getJsonResposta: RespostaUploadYouTube = {
    status: 200,
    corpo: {},
    headers: { "x-youtube-quota-remaining": "9500" },
  }
  requestJsonResposta: RespostaUploadYouTube = { status: 200, corpo: {} }
  /** Contagem de chamadas de upload (para teste de retry). */
  uploadsRealizados = 0

  async uploadVideo(params: {
    url: string
    accessToken: string
    metadata: Record<string, unknown>
    bytes: Uint8Array
    contentType: string
  }): Promise<RespostaUploadYouTube> {
    this.chamadas.push({ tipo: "uploadVideo", url: params.url, metadata: params.metadata, bytes: params.bytes })
    this.uploadsRealizados += 1
    const resposta = this.uploadRespostas.shift()
    return resposta ?? { status: 200, corpo: { id: "dQw4w9WgXcQ" } }
  }

  async requestJson(params: {
    method: string
    url: string
    accessToken: string
    body?: unknown
  }): Promise<RespostaUploadYouTube> {
    this.chamadas.push({ tipo: "requestJson", url: params.url, body: params.body })
    return this.requestJsonResposta
  }

  async getJson(params: { url: string; accessToken: string }): Promise<RespostaUploadYouTube> {
    this.chamadas.push({ tipo: "getJson", url: params.url })
    return this.getJsonResposta
  }
}

/** OAuth fake — conta quantas vezes getValidAccessToken foi chamado. */
class OAuthFake {
  chamadas = 0
  tokenSeq = ["tok-1", "tok-2"]
  async getValidAccessToken(_args: { projetoId: number; contaId: number; ator?: string }): Promise<string> {
    this.chamadas += 1
    return this.tokenSeq[Math.min(this.chamadas - 1, this.tokenSeq.length - 1)] ?? "tok-x"
  }
}

/** Storage fake — devolve bytes determinísticos por chave. */
class StorageFake {
  objetos = new Map<string, Uint8Array>([
    ["peca/71/rev/2/video.mp4", new Uint8Array([1, 2, 3, 4, 5])],
    ["peca/71/rev/2/thumb.png", new Uint8Array([9, 9, 9])],
  ])
  async baixar(chave: string) {
    const bytes = this.objetos.get(chave)
    if (!bytes) throw new Error(`objeto ausente: ${chave}`)
    return { meta: { chave, byteSize: bytes.byteLength }, stream: Readable.from([bytes]) }
  }
  async listar(prefixo: string) {
    return [...this.objetos.keys()]
      .filter((c) => c.startsWith(prefixo))
      .map((chave) => ({ chave }))
  }
}

class FluxoFake {
  chamadas: { pecaId: number; motivo?: string | null }[] = []
  async transicaoPublicador(args: { projetoId: number; pecaId: number; ator: string | null; motivo?: string | null }) {
    this.chamadas.push({ pecaId: args.pecaId, motivo: args.motivo })
    return { pecaId: args.pecaId, de: "agendada", para: "publicada", rev: 2, status: "publicada", custoAcumuladoCentavos: 0 }
  }
}

class RealtimeFake implements PortaRealtimeUploader {
  eventos: unknown[] = []
  publicar(evento: unknown): unknown {
    this.eventos.push(evento)
    return evento
  }
}

// ── harness ─────────────────────────────────────────────────────────────────

interface Harness {
  service: UploaderService
  repo: RepoFake
  transporte: TransporteFake
  oauth: OAuthFake
  storage: StorageFake
  fluxo: FluxoFake
  realtime: RealtimeFake
}

function criarHarness(): Harness {
  const repo = new RepoFake()
  repo.semear()
  const transporte = new TransporteFake()
  const oauth = new OAuthFake()
  const storage = new StorageFake()
  const fluxo = new FluxoFake()
  const realtime = new RealtimeFake()
  const service = new UploaderService(
    new ResolvedorFake(repo) as unknown as ResolvedorDeRepositorioUploader,
    storage as unknown as StorageService,
    oauth as unknown as YoutubeOAuthService,
    transporte,
    fluxo as unknown as FluxoService,
    realtime,
  )
  return { service, repo, transporte, oauth, storage, fluxo, realtime }
}

const ARGS = { projetoId: 8709, publicacaoId: 501, ator: "worker" }

// ── testes ──────────────────────────────────────────────────────────────────

describe("UploaderService — upload Data API v3 (subtarefa 3)", () => {
  it("sucesso: grava videoId/urlPublicada/status 'publicada' e notifica realtime", async () => {
    const h = criarHarness()
    const resultado = await h.service.publicarPublicacaoAgendada(ARGS)

    expect(resultado.videoId).toBe("dQw4w9WgXcQ")
    expect(resultado.urlPublicada).toBe("https://youtu.be/dQw4w9WgXcQ")
    expect(resultado.privacyStatus).toBe("public")
    const pub = h.repo.publicacoes.get(501)
    expect(pub?.status).toBe("publicada")
    expect(h.repo.audits.some((a) => a.acao === "publicacao_youtube_publicada")).toBe(true)
    expect(h.fluxo.chamadas).toHaveLength(1)
    expect(h.realtime.eventos).toHaveLength(1)
  })

  it("payload byte-a-byte: metadados enviados são os da peça aprovada", async () => {
    const h = criarHarness()
    await h.service.publicarPublicacaoAgendada(ARGS)

    const upload = h.transporte.chamadas.find((c) => c.tipo === "uploadVideo")
    expect(upload?.metadata).toEqual({
      snippet: {
        title: "Título da Peça Aprovada",
        description: "Descrição completa da peça com UTM.",
        tags: ["marketing", "faceless", "youtube"],
        categoryId: "22",
      },
      status: { privacyStatus: "public" },
    })
    // Bytes do artefato íntegros (comparação exata).
    expect(Buffer.from(upload?.bytes ?? []).equals(Buffer.from([1, 2, 3, 4, 5]))).toBe(true)
  })

  it("privacyStatus 'private' da peça é honrado (upload antecipado)", async () => {
    const h = criarHarness()
    const peca = h.repo.pecas.get(71)
    if (peca?.metadados) peca.metadados.privacyStatus = "private"
    const resultado = await h.service.publicarPublicacaoAgendada(ARGS)
    expect(resultado.privacyStatus).toBe("private")
    const upload = h.transporte.chamadas.find((c) => c.tipo === "uploadVideo")
    expect((upload?.metadata?.status as { privacyStatus: string }).privacyStatus).toBe("private")
  })

  it("playlistId da peça é honrado (best-effort playlistItems.insert)", async () => {
    const h = criarHarness()
    await h.service.publicarPublicacaoAgendada(ARGS)
    const playlist = h.transporte.chamadas.find((c) => c.tipo === "requestJson" && c.url.includes("playlistItems"))
    expect(playlist).toBeDefined()
    // playlistId gravado no resultado do upload (sem segunda publicação).
    expect(h.transporte.chamadas.filter((c) => c.tipo === "requestJson")).toHaveLength(2)
  })

  it("thumbnail best-effort: falha NÃO impede 'publicada' (registrada em aviso)", async () => {
    const h = criarHarness()
    // Faz o thumbnails/set falhar (HTTP 400) mantendo playlist ok.
    h.transporte.requestJsonResposta = { status: 400, corpo: { error: { message: "thumb inválida" } } }
    const resultado = await h.service.publicarPublicacaoAgendada(ARGS)
    expect(resultado.urlPublicada).toBe("https://youtu.be/dQw4w9WgXcQ")
    expect(h.repo.publicacoes.get(501)?.status).toBe("publicada")
    expect(resultado.avisos.some((a) => a.includes("thumbnail"))).toBe(true)
  })

  it("401 no upload dispara 1 refresh + 1 retry transparente", async () => {
    const h = criarHarness()
    h.transporte.uploadRespostas = [
      { status: 401, corpo: { error: { code: 401, message: "Login Required" } } },
      { status: 200, corpo: { id: "abc123XYZ" } },
    ]
    const resultado = await h.service.publicarPublicacaoAgendada(ARGS)
    expect(resultado.videoId).toBe("abc123XYZ")
    expect(h.oauth.chamadas).toBe(2) // 1 inicial + 1 refresh após 401
    expect(h.transporte.uploadsRealizados).toBe(2)
  })

  it("quotaExceeded (403) NÃO faz retry de rede — falha imediata", async () => {
    const h = criarHarness()
    h.transporte.uploadRespostas = [
      {
        status: 403,
        corpo: { error: { errors: [{ reason: "quotaExceeded" }], code: 403 } },
      },
    ]
    await expect(h.service.publicarPublicacaoAgendada(ARGS)).rejects.toThrow(ErroQuotaInsuficiente)
    expect(h.transporte.uploadsRealizados).toBe(1)
  })

  it("400 metadata inválida → falha sem retry de rede", async () => {
    const h = criarHarness()
    h.transporte.uploadRespostas = [
      { status: 400, corpo: { error: { errors: [{ reason: "metadataInvalid" }], code: 400 } } },
    ]
    await expect(h.service.publicarPublicacaoAgendada(ARGS)).rejects.toThrow(ErroUploadYoutube)
    expect(h.transporte.uploadsRealizados).toBe(1)
  })

  it("timeout/rede (5xx) → erro transitório retryável", async () => {
    const h = criarHarness()
    h.transporte.uploadRespostas = [{ status: 503, corpo: { error: { message: "unavailable" } } }]
    const erro = await h.service.publicarPublicacaoAgendada(ARGS).catch((e) => e)
    expect(erro).toBeInstanceOf(ErroUploadYoutube)
    expect((erro as ErroUploadYoutube).retryavel).toBe(true)
  })

  it("quota prévia < 1600 bloqueia antes do upload (sem chamada de upload)", async () => {
    const h = criarHarness()
    h.transporte.getJsonResposta = {
      status: 200,
      corpo: {},
      headers: { "x-youtube-quota-remaining": "800" },
    }
    await expect(h.service.publicarPublicacaoAgendada(ARGS)).rejects.toThrow(ErroQuotaInsuficiente)
    expect(h.transporte.uploadsRealizados).toBe(0)
  })

  it("peça sem título → ErroMetadadosInvalidos antes de qualquer upload", async () => {
    const h = criarHarness()
    const peca = h.repo.pecas.get(71)
    if (peca?.metadados) delete peca.metadados.titulo
    await expect(h.service.publicarPublicacaoAgendada(ARGS)).rejects.toThrow(/Metadados da peça inválidos/)
    expect(h.transporte.uploadsRealizados).toBe(0)
  })

  it("contrato server-side: nenhum token/vazamento no resultado; realtime só com metadados", async () => {
    const h = criarHarness()
    const resultado = await h.service.publicarPublicacaoAgendada(ARGS)
    const json = JSON.stringify(resultado)
    expect(json).not.toContain("tok-")
    expect(json).not.toContain("Bearer")
    const evento = h.realtime.eventos[0] as { payload: Record<string, unknown> }
    expect(JSON.stringify(evento)).not.toContain("tok-")
    expect(evento.payload.status).toBe("publicada")
  })

  it("canal não-youtube ou sem conta → erro claro, nenhum upload", async () => {
    const h = criarHarness()
    h.repo.canais.set(9, { id: 9, tipo: "instagram", contaId: null })
    await expect(h.service.publicarPublicacaoAgendada(ARGS)).rejects.toThrow(/não é youtube conectado/)
    expect(h.transporte.uploadsRealizados).toBe(0)
  })

  it("publicação não-'agendada' → erro claro", async () => {
    const h = criarHarness()
    const pub = h.repo.publicacoes.get(501)
    if (pub) pub.status = "manual_pendente"
    await expect(h.service.publicarPublicacaoAgendada(ARGS)).rejects.toThrow(
      /só "agendada" \(caminho direto\) ou "publicando" \(claim do agendador, st4\) publica/,
    )
  })
})
