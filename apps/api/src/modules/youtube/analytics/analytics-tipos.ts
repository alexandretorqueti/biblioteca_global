/**
 * Tipos e erros da ingestão de métricas do YouTube Analytics (macro #11,
 * tarefa 13 — subtarefa 5; REQ-F-029/YT Analytics alimentando /analytics).
 *
 * Código PURE (sem Nest, sem fetch): o contrato do transporte é o MESMO
 * `TransporteHttpYouTube`/`YOUTUBE_TRANSPORTE` do fluxo OAuth — `getJson`
 * autenticado resolve o relatório; os specs injetam fake, nenhuma chamada
 * real a googleapis.com na suíte.
 *
 * Disponibilidade por escopo (documentada — critério da subtarefa):
 *  - métricas pedidas no escopo: `views`, `estimatedMinutesWatched`,
 *    `averageViewDuration`, `likes`, `dislikes`, `comments` — todas
 *    cobertas pelo escopo `youtube.analytics.readonly` (incluído no
 *    consent da subtarefa 1); `cardClickRate` NÃO é ingerida: só é
 *    devolvida para vídeos com cards e não é contador canônico do funil
 *    (registrada como limitação conhecida); `shares` também não é pedida
 *    (disponibilidade irregular por país/escopo — se o Google não a
 *    devolver, a linha sai sem o campo e a ingestão segue).
 *  - o relatório é POR PUBLICAÇÃO (`?ids=channel==MINE,video==<id>` +
 *    `startDate=endDate=<dia UTC da publicação>`): um valor absoluto por
 *    vídeo — exatamente a semântica de valor ABSOLUTO idempotente do
 *    contrato t9 (`mesclarIngestao` substitui o slot da fonte, nunca soma).
 *
 * Invariantes de segurança: token jamais sai do servidor (o transporte só o
 * recebe como header); erros têm mensagem ESTÁTICA — nunca ecoam corpo,
 * status da API nem causa (padrão cofre/youtube-tipos).
 */
import type { RespostaHttpYouTube } from "../youtube-tipos"

// ────────────────────────────── relatório ───────────────────────────────

/**
 * Métricas solicitadas no `GET youtubeAnalytics/v2/reports` (ordem fixa —
 * determinística para o spec de URL). `shares` fica FORA da lista fixa por
 * disponibilidade irregular (ver cabeçalho); quando o Google a devolve,
 * `parseRelatorioAnalyticsYouTube` a captura em `brutos`.
 */
export const METRICAS_ANALYTICS_YOUTUBE = [
  "views",
  "estimatedMinutesWatched",
  "averageViewDuration",
  "likes",
  "dislikes",
  "comments",
] as const

/** Métrica opcional capturada quando presente (não bloqueia a ingestão). */
export const METRICA_OPCIONAL_SHARES = "shares"

/** Endpoint do relatório (v2, dimensão `day` não é necessária — total do vídeo). */
export const API_URL_RELATORIO_ANALYTICS = "https://youtubeanalytics.googleapis.com/v2/reports"

/** Contadores canônicos do contrato t9 que a ingestão YT preenche. */
export const CAMPOS_CONTADOR_T9 = ["views", "curtidas", "comentarios", "contatos"] as const

/** Valores absolutos mapeados do relatório para o contrato t9. */
export type ValoresIngestaoYouTube = Partial<Record<(typeof CAMPOS_CONTADOR_T9)[number], number>>

/** Métricas brutas decodificadas (números reais + opcionais). */
export interface MetricasAnalyticsYouTube {
  values: ValoresIngestaoYouTube
  /**
   * Métricas NÃO canônicas capturadas quando presentes (`shares`,
   * `estimatedMinutesWatched`, `averageViewDuration`, `dislikes`) — o
   * contrato t9 não tem slot para elas: hoje são descartadas pelo worker
   * (limitação documentada no cabeçalho do serviço), capturadas apenas para
   * diagnóstico/spec.
   */
  extras: Record<string, number>
}

// ─────────────────────────── parsing puro ───────────────────────────────

/**
 * Lê o corpo do relatório (`{ columnHeaders, rows }`) e devolve os valores
 * ABSOLUTOS da primeira linha. Regras:
 *  - alinhamento da linha: a API real NÃO devolve `columnIndex` (a posição
 *    em `columnHeaders` é que indexa a linha); `columnIndex` explícito é
 *    honrado quando presente (fixtures/normalizados), senão cai na posição;
 *  - `rows` vazia/ausente → `null` (vídeo <24h sem dados → skip silencioso);
 *  - coluna inexistente → campo fica `undefined` (não zera contador algum —
 *    ausência ≠ zero; o merge t9 só substitui campos PRESENTES);
 *  - número em string é aceito (o Analytics devolve `"123"`); não-finite →
 *    campo omitido;
 *  - likes/dislikes/comments/views são truncados para inteiro (contadores);
 *    minutes/duration/shares mantêm o número real.
 */
export function parseRelatorioAnalyticsYouTube(
  corpo: unknown,
): { values: ValoresIngestaoYouTube; extras: Record<string, number> } | null {
  if (!corpo || typeof corpo !== "object" || Array.isArray(corpo)) return null
  const obj = corpo as Record<string, unknown>
  const headers = Array.isArray(obj.columnHeaders) ? (obj.columnHeaders as unknown[]) : []
  const rows = Array.isArray(obj.rows) ? (obj.rows as unknown[]) : []
  if (rows.length === 0) return null

  const colunas: Record<string, number> = {}
  headers.forEach((h, posicao) => {
    if (!h || typeof h !== "object" || Array.isArray(h)) return
    const nome = (h as Record<string, unknown>).name
    if (typeof nome !== "string" || nome.length === 0) return
    const bruto = (h as Record<string, unknown>).columnIndex
    // API real: sem `columnIndex` — a posição em `columnHeaders` é o índice
    // da célula em `rows`. Índice explícito só vale quando é número finito.
    const idx = typeof bruto === "number" && Number.isFinite(bruto) ? bruto : posicao
    colunas[nome] = idx
  })

  const linha = rows[0] as unknown
  if (!Array.isArray(linha)) return null

  function celula(nome: string): number | undefined {
    const idx = colunas[nome]
    if (idx === undefined) return undefined
    const bruto = (linha as unknown[])[idx]
    const n = typeof bruto === "number" ? bruto : typeof bruto === "string" ? Number(bruto) : NaN
    return Number.isFinite(n) ? n : undefined
  }

  const values: ValoresIngestaoYouTube = {}
  const views = celula("views")
  if (views !== undefined) values.views = Math.max(0, Math.trunc(views))
  const likes = celula("likes")
  if (likes !== undefined) values.curtidas = Math.max(0, Math.trunc(likes))
  const comments = celula("comments")
  if (comments !== undefined) values.comentarios = Math.max(0, Math.trunc(comments))

  const extras: Record<string, number> = {}
  for (const nome of [
    "estimatedMinutesWatched",
    "averageViewDuration",
    "dislikes",
    METRICA_OPCIONAL_SHARES,
  ]) {
    const v = celula(nome)
    if (v !== undefined) extras[nome] = v
  }

  // `contatos` canônico NÃO vem do Analytics (é do shortlink/manual): a
  // ingestão YT só reporta views/curtidas/comentarios — `contatos` fica
  // fora dos `values` de propósito (o merge t9 preserva o que a outra fonte
  // já gravou).
  if (Object.keys(values).length === 0 && Object.keys(extras).length === 0) return null
  return { values, extras }
}

// ────────────────────────────── erros ───────────────────────────────────

/**
 * Falha de domínio da ingestão — SEMPRE capturada pelo worker: log +
 * próximo tick. Nunca vira `falha_publish` (métrica não bloqueia
 * publicação — critério da subtarefa).
 */
export class ErroIngestaoAnalyticsYouTube extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ErroIngestaoAnalyticsYouTube"
  }
}

/** Publicação sem `youtube_video_id` (nunca publicada via upload automático). */
export class ErroSemVideoYouTube extends Error {
  constructor(message = "Publicação sem youtubeVideoId; métricas do YouTube não se aplicam") {
    super(message)
    this.name = "ErroSemVideoYouTube"
  }
}

/** A resposta do Analytics não é um relatório parseável (corpo inesperado). */
export class ErroRelatorioAnalyticsYouTube extends Error {
  constructor(
    message = "O YouTube Analytics devolveu um relatório não parseável",
    readonly httpStatus?: number,
  ) {
    super(message)
    this.name = "ErroRelatorioAnalyticsYouTube"
  }
}

// ────────────────────────────── transporte ──────────────────────────────

/** Reexport do contrato de resposta para o transporte de analytics. */
export type { RespostaHttpYouTube }

/** Params do `GET /v2/reports` para UMA publicação (tudo string). */
export interface ParamsRelatorioAnalytics {
  ids: string
  metrics: string
  startDate: string
  endDate: string
  /** Dimensão mínima do relatório (não pedida — total do vídeo no período). */
  dimensions?: string
}

/** Monta a query string canônica do relatório (determinística). */
export function montaQueryRelatorio(params: ParamsRelatorioAnalytics): string {
  const q = new URLSearchParams()
  q.set("ids", params.ids)
  q.set("metrics", params.metrics)
  q.set("startDate", params.startDate)
  q.set("endDate", params.endDate)
  if (params.dimensions) q.set("dimensions", params.dimensions)
  return q.toString()
}
