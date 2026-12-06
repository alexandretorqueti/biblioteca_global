/**
 * Repositório da ingestão de métricas YT Analytics (macro #11, tarefa 13 —
 * subtarefa 5; REQ-F-029). Leitura de publicações publicadas com
 * `youtube_video_id` + escrita condicional de status da conta (aviso de
 * credencial expirada) — MESMO padrão transacional do
 * `youtube-uploader.repositorio.ts` (pool mysql2 do banco do projeto via
 * resolvedor, sem nenhuma tabela/coluna nova).
 *
 * Semântica de ingestão (critério da subtarefa): o worker chama o serviço
 * de ingestão do módulo analytics (`AnalyticsService.ingerir`) com
 * `fonte='youtube'` — a escrita em `publicacoes.metrics/contatos` é
 * EXCLUSIVAMENTE do repositório de analytics (regra canônica t9: valor
 * ABSOLUTO, substituição por fonte, nunca soma). Este repositório só LÊ a
 * matéria-prima e grava o status da conta no aviso de expiração.
 */
import type { Pool as MySqlPool, RowDataPacket } from "mysql2/promise"

import type { ProjectDbFactory } from "../../crud/project-db.factory"

export const YOUTUBE_ANALYTICS_REPOSITORIO_RESOLVEDOR = Symbol(
  "YOUTUBE_ANALYTICS_REPOSITORIO_RESOLVEDOR",
)

/** Publicação elegível para ingestão de métricas do YouTube. */
export interface PublicacaoIngestaoAnalytics {
  id: number
  pecaId: number
  canalId: number
  youtubeVideoId: string
  /** Data efetiva de publicação (audit `publicacao_marcada_publicada`). */
  publicadaEm: Date | null
}

export interface RepositorioAnalyticsYouTube {
  /**
   * Publicações `status='publicada'` com `youtube_video_id` preenchido, por
   * ordem determinística (`id ASC`), lote limitado. Só `publicada`: métrica
   * de publicação não-publicada não tem vídeo no YouTube.
   */
  listarPublicacoesParaIngestao(limite: number): Promise<PublicacaoIngestaoAnalytics[]>
  /**
   * Vínculo canal→conta (`canais.conta_id`) para resolver a credencial da
   * publicação. `null` quando o canal não existe ou não tem conta vinculada.
   */
  obterContaIdDoCanal(canalId: number): Promise<number | null>
  /**
   * UPDATE condicional do status da conta para `expirada` — só quando o
   * status atual é `conectada` (corrida com o worker de expiração: quem
   * perder a corrida não sobrescreve). Retorna `gravado` para o worker logar
   * o aviso UMA vez.
   */
  marcarContaExpirada(contaId: number): Promise<boolean>
}

// ============================================================================
// Utilitários de leitura (mesma semântica dos repositórios vizinhos)
// ============================================================================

function comoTexto(v: unknown): string | null {
  return typeof v === "string" ? v : v == null ? null : String(v)
}

function comoData(v: unknown): Date | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v
  if (typeof v === "string" || typeof v === "number") {
    const d = new Date(v)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

// ============================================================================
// MySQL (produção)
// ============================================================================

export class RepositorioAnalyticsYouTubeMySql implements RepositorioAnalyticsYouTube {
  constructor(private readonly pool: MySqlPool) {}

  async listarPublicacoesParaIngestao(
    limite: number,
  ): Promise<PublicacaoIngestaoAnalytics[]> {
    const [linhas] = await this.pool.execute<RowDataPacket[]>(
      `SELECT pub.id, pub.peca_id, pub.canal_id, pub.youtube_video_id,
              (SELECT MIN(a.em) FROM audit_log a
                WHERE a.entidade = 'publicacoes'
                  AND a.acao = 'publicacao_marcada_publicada'
                  AND a.entidade_id = pub.id) AS publicada_em
         FROM publicacoes pub
        WHERE pub.status = 'publicada'
          AND pub.youtube_video_id IS NOT NULL
          AND pub.youtube_video_id <> ''
        ORDER BY pub.id ASC
        LIMIT ?`,
      [limite],
    )
    return (linhas as Record<string, unknown>[]).map((bruto) => ({
      id: Number(bruto.id),
      pecaId: Number(bruto.peca_id),
      canalId: Number(bruto.canal_id),
      youtubeVideoId: comoTexto(bruto.youtube_video_id) ?? "",
      publicadaEm: comoData(bruto.publicada_em),
    }))
  }

  async obterContaIdDoCanal(canalId: number): Promise<number | null> {
    const [linhas] = await this.pool.execute<RowDataPacket[]>(
      `SELECT conta_id FROM canais WHERE id = ? LIMIT 1`,
      [canalId],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto || bruto.conta_id == null) return null
    const contaId = Number(bruto.conta_id)
    return Number.isSafeInteger(contaId) ? contaId : null
  }

  async marcarContaExpirada(contaId: number): Promise<boolean> {
    const [upd] = await this.pool.execute(
      `UPDATE contas SET status_credencial = 'expirada', verificado_em = NOW()
        WHERE id = ? AND status_credencial = 'conectada'`,
      [contaId],
    )
    const afetadas =
      typeof upd === "object" && upd !== null && "affectedRows" in upd
        ? Number((upd as { affectedRows?: unknown }).affectedRows ?? 0)
        : 0
    return afetadas === 1
  }
}

// ============================================================================
// Resolvedores (produção por projeto)
// ============================================================================

export interface ResolvedorDeRepositorioAnalyticsYouTube {
  paraProjeto(projetoId: number): Promise<RepositorioAnalyticsYouTube>
}

/** Extrai o pool mysql2 da connection drizzle do projeto (mesma rotina do uploader). */
function poolDoDb(db: unknown): MySqlPool {
  const bruto = db as { $client?: unknown; promise?: () => unknown } | null
  const c = bruto?.$client as { query?: unknown; getConnection?: unknown } | null
  if (typeof c?.query === "function" && typeof c.getConnection === "function") {
    return c as unknown as MySqlPool
  }
  if (typeof bruto?.promise === "function") {
    const p = bruto.promise() as { query?: unknown; getConnection?: unknown } | null
    if (typeof p?.query === "function" && typeof p.getConnection === "function") {
      return p as unknown as MySqlPool
    }
  }
  throw new Error("Conexão do projeto sem pool mysql2 para a ingestão de analytics")
}

export class ResolvedorAnalyticsYouTubeProjectDb
  implements ResolvedorDeRepositorioAnalyticsYouTube
{
  constructor(private readonly factory: { obter(projeto: { id: number }): Promise<unknown> }) {}

  async paraProjeto(projetoId: number): Promise<RepositorioAnalyticsYouTube> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error(`projetoId inválido para a ingestão de analytics: ${String(projetoId)}`)
    }
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioAnalyticsYouTubeMySql(poolDoDb(db))
  }
}

export function criarResolvedorAnalyticsYouTubePadrao(
  factory: ProjectDbFactory,
): ResolvedorDeRepositorioAnalyticsYouTube {
  return new ResolvedorAnalyticsYouTubeProjectDb(
    factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
  )
}
