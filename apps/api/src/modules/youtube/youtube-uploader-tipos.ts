/**
 * Tipos e erros do upload automático do YouTube (macro #13, tarefa 13 —
 * subtarefa 3, REQ-F-026/REQ-F-029). Código PURE (sem Nest, sem fetch):
 * o contrato do transporte resumável é injetável (`YOUTUBE_UPLOAD_TRANSPORTE`)
 * — os specs simulam youtube.googleapis.com com fake, nenhuma chamada real
 * na suíte (mesma regra de `youtube-tipos.ts`).
 *
 * Invariantes:
 * - Access/refresh token NUNCA aparecem fora do header Authorization da
 *   chamada HTTP (mensagens de erro são estáticas — padrão do cofre);
 * - `videos.insert`/`thumbnails.set`/`playlistItems.insert` consomem 1600/
 *   50/50 unidades de quota (custo de `videos.insert` já nomeado em
 *   `youtube-tipos.ts`);
 * - `private`/`playlistId` são honrados; thumbnail e playlist são
 *   best-effort (falha parcial vira aviso, jamais reverte `publicada`).
 */

// ───────────────────────────── transporte ───────────────────────────────

/** Token de DI do transporte resumável do upload — specs injetam fake. */
export const YOUTUBE_UPLOAD_TRANSPORTE = Symbol("YOUTUBE_UPLOAD_TRANSPORTE")

/** Resposta normalizada do transporte (mesma forma de `RespostaHttpYouTube`). */
export interface RespostaUploadYouTube {
  status: number
  corpo: unknown
  /** Cabeçalhos minúsculo-canônicos (quota: `x-youtube-quota-remaining`). */
  headers?: Record<string, string>
}

/** Bytes do vídeo a publicar (buffer do storage; O(1) por referência). */
export type BytesVideo = Uint8Array | Buffer

/**
 * Fluxo resumable contra `youtube/v3/videos` (init → upload → finalize).
 * `bytes` é o conteúdo íntegro do artefato — o transporte é a camada que
 * fragmenta; a implementação de produção usa upload resumável real com
 * `content-length`/`content-range`, os specs fakeiam a resposta inteira.
 */
export interface TransporteUploadYouTube {
  uploadVideo(params: {
    url: string
    accessToken: string
    metadata: Record<string, unknown>
    bytes: BytesVideo
    contentType: string
  }): Promise<RespostaUploadYouTube>
  /** POST/PUT/DELETE JSON autenticado (thumbnail, playlist, quota). */
  requestJson(params: {
    method: "POST" | "PATCH" | "PUT" | "DELETE"
    url: string
    accessToken: string
    body?: unknown
  }): Promise<RespostaUploadYouTube>
  /** GET JSON autenticado (leitura de quota restante antes do upload). */
  getJson(params: { url: string; accessToken: string }): Promise<RespostaUploadYouTube>
}

// ─────────────────────────── endpoints e quotas ─────────────────────────

/** Upload resumável da Data API v3. */
export const API_URL_VIDEOS_INSERT = "https://www.googleapis.com/upload/youtube/v3/videos"

/** PATCH de metadados (thumbnailDefault é aplicada via snippets/set aqui). */
export const API_URL_VIDEOS_UPDATE = "https://www.googleapis.com/youtube/v3/videos"

/** Upload de thumbnail customizada (multipart não é exigido pela spec v1). */
export const API_URL_THUMBNAILS_SET =
  "https://www.googleapis.com/upload/youtube/v3/thumbnails/set"

/** Adição de vídeo a playlist. */
export const API_URL_PLAYLIST_ITEMS_INSERT =
  "https://www.googleapis.com/youtube/v3/playlistItems"

/** Leitura do canal autenticado (para playlist padrão e diagnóstico). */
export const API_URL_CANAL_OAUTH =
  "https://www.googleapis.com/youtube/v3/channels?part=contentDetails&mine=true"

/** Custo de `videos.insert` (1600) — limiar mínimo de quota antes do upload. */
export const CUSTO_MINIMO_UPLOAD = 1600
/** Custo somado de `thumbnails.set` (50) + `playlistItems.insert` (50). */
export const CUSTO_BEST_EFFORT_POS_PUBLICACAO = 100

/** Vocabulário de `privacyStatus` honrado pelo upload (spec UC-05). */
export const PRIVACY_STATUS_PERMITIDOS = ["public", "private", "unlisted"] as const
export type PrivacyStatus = (typeof PRIVACY_STATUS_PERMITIDOS)[number]

/** Ações de auditoria do uploader (linhas só com metadados). */
export const ACAO_PUBLICACAO_YOUTUBE_PUBLICADA = "publicacao_youtube_publicada"
export const ACAO_PUBLICACAO_YOUTUBE_FALHOU = "publicacao_youtube_falhou"
export const ATOR_UPLOADER_YOUTUBE = "uploader_youtube"

// ─────────────────────────── payload do upload ───────────────────────────

/**
 * Corpo `videos.insert` montado a partir de `pecas.metadados` — os mesmos
 * campos que o `metadadosParaPostMd` lê (título/descrição/tags). `snippet`
 * sai com os limites da Data API (título ≤100, descrição ≤5000, ≤15 tags)
 * e `status.privacyStatus` default `public` (UC-05) ou `private` quando a
 * peça trouxe (upload antecipado).
 */
export interface CorpoVideoInsert {
  snippet: {
    title: string
    description: string
    tags: string[]
    categoryId: string
  }
  status: {
    privacyStatus: PrivacyStatus
    /** Presente somente quando a peça/canal definiu playlist. */
    selfDeclaredMadeForKids?: boolean
  }
}

// ───────────────────────────── erros domínio ────────────────────────────
// Mensagens estáticas: nenhum eco de corpo, token ou causa interna.

/** `metadados` sem título — payload inválido, falha SEM retry de rede. */
export class ErroMetadadosInvalidos extends Error {
  constructor() {
    super("Metadados da peça inválidos para publicação (título obrigatório); upload não realizado")
    this.name = "ErroMetadadosInvalidos"
  }
}

/** Quota diária restante < 1600 antes do upload — falha imediata, sem retry. */
export class ErroQuotaInsuficiente extends Error {
  constructor() {
    super("Quota da Data API do YouTube insuficiente para publicar; tente novamente no próximo dia")
    this.name = "ErroQuotaInsuficiente"
  }
}

/**
 * Falha definitiva do upload (rede/timeout/5xx esgotados). O worker decide
 * retry com backoff a partir do tipo `retryavel` — credencial expirada e
 * quota NÃO são retryáveis.
 */
export class ErroUploadYoutube extends Error {
  readonly retryavel: boolean
  constructor(motivo: "credencial" | "quota" | "rede" | "payload", retryavel: boolean) {
    super(
      motivo === "credencial"
        ? "Credencial do YouTube recusada no upload; reconecte a conta"
        : motivo === "quota"
          ? "Quota da Data API do YouTube excedida; upload não concluído"
          : motivo === "payload"
            ? "A Data API do YouTube recusou o payload; upload não concluído"
            : "O serviço de upload do YouTube não pôde ser contatado; tente novamente",
    )
    this.name = "ErroUploadYoutube"
    this.retryavel = retryavel
  }
}

// ───────────────────────────── helpers pure ─────────────────────────────

/** Limites da Data API v3 para `snippet` (documentados no insert). */
export const LIMITE_TITULO = 100
export const LIMITE_DESCRICAO = 5000
export const LIMITE_TAGS = 15
export const LIMITE_TAG = 30
export const CATEGORY_ID_PADRAO = "22" // People & Blogs — default seguro do projeto

/** String limpa truncada nos limites da API (nunca rejeita por tamanho). */
export function limitaTexto(v: unknown, max: number): string {
  if (typeof v !== "string") return ""
  return v.trim().slice(0, max)
}

/**
 * Extrai `tags[]` de `metadados.tags` tolerante (array ou CSV — mesma
 * semântica do `metadadosParaPostMd` da agenda), sanitiza e limita.
 */
export function extraiTags(bruto: unknown): string[] {
  const brutas: string[] = Array.isArray(bruto)
    ? bruto.map((t) => (typeof t === "string" ? t : String(t ?? "")))
    : typeof bruto === "string"
      ? bruto.split(",")
      : []
  return brutas
    .map((t) => t.trim().slice(0, LIMITE_TAG))
    .filter((t) => t.length > 0)
    .slice(0, LIMITE_TAGS)
}

/**
 * Lê o `privacyStatus` do metadado da peça: `private`/`unlisted` quando a
 * peça trouxe (upload antecipado), default `public` (UC-05). Valor fora do
 * vocabulário cai no default — payload nunca rejeita por privacidade.
 */
export function privacyStatusDaPeca(metadados: Record<string, unknown> | null): PrivacyStatus {
  const bruto = metadados && typeof metadados.privacyStatus === "string"
    ? metadados.privacyStatus.trim().toLowerCase()
    : ""
  return (PRIVACY_STATUS_PERMITIDOS as readonly string[]).includes(bruto)
    ? (bruto as PrivacyStatus)
    : "public"
}

/**
 * `playlistId` quando definido: precede `metadados.playlistId` da peça;
 * a playlist do canal (configuração adicional futura) entra depois.
 */
export function playlistIdDaPublicacao(
  metadados: Record<string, unknown> | null,
  playlistDoCanal?: string | null,
): string | null {
  const daPeca =
    metadados && typeof metadados.playlistId === "string" ? metadados.playlistId.trim() : ""
  if (daPeca) return daPeca.slice(0, 64)
  const doCanal = typeof playlistDoCanal === "string" ? playlistDoCanal.trim() : ""
  return doCanal ? doCanal.slice(0, 64) : null
}

/**
 * Monta o corpo `videos.insert` byte-a-byte determinístico a partir dos
 * metadados da peça aprovada (critério: o teste compara payload).
 */
export function montaCorpoVideoInsert(args: {
  metadados: Record<string, unknown> | null
  privacyStatus?: PrivacyStatus
}): CorpoVideoInsert {
  const meta = args.metadados ?? {}
  const titulo = limitaTexto(meta.titulo, LIMITE_TITULO)
  if (!titulo) throw new ErroMetadadosInvalidos()
  return {
    snippet: {
      title: titulo,
      description: limitaTexto(meta.descricao, LIMITE_DESCRICAO),
      tags: extraiTags(meta.tags),
      categoryId:
        typeof meta.categoryId === "string" && meta.categoryId.trim()
          ? meta.categoryId.trim().slice(0, 16)
          : CATEGORY_ID_PADRAO,
    },
    status: {
      privacyStatus: args.privacyStatus ?? privacyStatusDaPeca(args.metadados),
    },
  }
}
