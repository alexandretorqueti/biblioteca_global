/**
 * Repositório do uploader YouTube (macro #13, tarefa 13 — subtarefa 3,
 * REQ-F-026/REQ-F-029). Escritas SQL condicionais em `publicacoes` + leitura
 * do canal — MESMO padrão transacional do `agenda.repositorio.ts`
 * (`pool.getConnection()` + BEGIN/COMMIT, guarda de concorrência por
 * `affectedRows`).
 *
 * Sem mudança de schema: `publicacoes.youtube_video_id` é coluna ADITIVA
 * (migration própria); `url_publicada`/`status`/`tentativas` já existem.
 *
 * Vocabulário de auditoria fixado nos critérios:
 * - `ACAO_PUBLICACAO_YOUTUBE_PUBLICADA` — upload concluído (tudo-ou-nada);
 * - `ACAO_PUBLICACAO_YOUTUBE_FALHOU` — falha definitiva (retry esgotado).
 */
import type { Pool as MySqlPool, ResultSetHeader, RowDataPacket } from "mysql2/promise"

import { inserirAuditLog, type ExecutorAuditSql, type EventoAuditoriaLog } from "../../common/logs/audit-sql"

export const YOUTUBE_UPLOADER_REPOSITORIO_RESOLVEDOR = Symbol("YOUTUBE_UPLOADER_REPOSITORIO_RESOLVEDOR")

/** Projeção da publicação para o uploader (colunas mínimas). */
export interface PublicacaoUploader {
  id: number
  pecaId: number
  canalId: number
  status: string
  tentativas: number
}

/** Projeção da peça para o uploader (metadados + artefatos). */
export interface PecaUploader {
  id: number
  briefId: number
  rev: number
  status: string
  artefinalUrl: string | null
  thumbnailUrl: string | null
  metadados: Record<string, unknown> | null
}

/** Projeção do canal (vínculo conta ↔ canal). */
export interface CanalUploader {
  id: number
  tipo: string
  contaId: number | null
}

/** Resultado da escrita de sucesso (publicada + url + videoId). */
export interface EscritaPublicacaoSucesso {
  publicacaoId: number
  pecaId: number
  canalId: number
  videoId: string
  urlPublicada: string
  ator: string | null
}

/** Resultado da escrita de falha (falha_publish + tentativas). */
export interface EscritaFalhaPublish {
  publicacaoId: number
  pecaId: number
  motivo: string
  ator: string | null
}

export interface ResultadoEscritaSucesso {
  gravado: boolean
}

export interface ResultadoEscritaFalha {
  gravado: boolean
  tentativas: number | null
  esgotada: boolean
}

export interface RepositorioUploader {
  obterPublicacao(id: number): Promise<PublicacaoUploader | null>
  obterPeca(id: number): Promise<PecaUploader | null>
  obterCanal(id: number): Promise<CanalUploader | null>
  /**
   * Transação tudo-ou-nada: `status='publicada'` + `url_publicada` +
   * `youtube_video_id` + audit_log. Guarda: `status='agendada'` (ou
   * `publicando` quando o worker já marcou). `gravado:false` = corrida.
   */
  aplicarPublicacaoSucesso(args: EscritaPublicacaoSucesso): Promise<ResultadoEscritaSucesso>
  /**
   * Transação: `tentativas++` + flip `falha_publish` quando esgotado +
   * audit_log. Guarda: `status='agendada'`. `gravado:false` = corrida.
   */
  aplicarFalhaPublish(args: EscritaFalhaPublish): Promise<ResultadoEscritaFalha>
  registrarAudit(evento: EventoAuditoriaLog): Promise<void>
}

// ============================================================================
// Utilitários de leitura (mesma semântica do repositório de agenda)
// ============================================================================

function comoTexto(v: unknown): string | null {
  return typeof v === "string" ? v : v == null ? null : String(v)
}

function comoNumero(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

function comoObjeto(v: unknown): Record<string, unknown> | null {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>
  if (typeof v === "string" && v.trim()) {
    try {
      const parsed = JSON.parse(v)
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return null
}

// ============================================================================
// MySQL (produção)
// ============================================================================

export class RepositorioUploaderMySql implements RepositorioUploader {
  constructor(private readonly pool: MySqlPool) {}

  async obterPublicacao(id: number): Promise<PublicacaoUploader | null> {
    const [linhas] = await this.pool.execute(
      `SELECT id, peca_id, canal_id, status, tentativas FROM publicacoes WHERE id = ? LIMIT 1`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return {
      id: Number(bruto.id),
      pecaId: Number(bruto.peca_id),
      canalId: Number(bruto.canal_id),
      status: comoTexto(bruto.status) ?? "",
      tentativas: comoNumero(bruto.tentativas) ?? 0,
    }
  }

  async obterPeca(id: number): Promise<PecaUploader | null> {
    const [linhas] = await this.pool.execute(
      `SELECT id, brief_id, rev, status, artefinal_url, thumbnail_url, metadados
         FROM pecas WHERE id = ? LIMIT 1`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return {
      id: Number(bruto.id),
      briefId: Number(bruto.brief_id),
      rev: comoNumero(bruto.rev) ?? 1,
      status: comoTexto(bruto.status) ?? "",
      artefinalUrl: comoTexto(bruto.artefinal_url),
      thumbnailUrl: comoTexto(bruto.thumbnail_url),
      metadados: comoObjeto(bruto.metadados),
    }
  }

  async obterCanal(id: number): Promise<CanalUploader | null> {
    const [linhas] = await this.pool.execute(
      `SELECT id, tipo, conta_id FROM canais WHERE id = ? LIMIT 1`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    const contaId = comoNumero(bruto.conta_id)
    return {
      id: Number(bruto.id),
      tipo: comoTexto(bruto.tipo) ?? "",
      contaId: bruto.conta_id == null || contaId === null ? null : contaId,
    }
  }

  async aplicarPublicacaoSucesso(args: EscritaPublicacaoSucesso): Promise<ResultadoEscritaSucesso> {
    const conexao = await this.pool.getConnection()
    try {
      await conexao.query("BEGIN")
      // Guarda de concorrência: só quem tem `agendada` (ou `publicando` —
      // worker marcou antes do upload) grava `publicada`.
      const [upd] = await conexao.query<ResultSetHeader>(
        `UPDATE publicacoes
            SET status = 'publicada', url_publicada = ?, youtube_video_id = ?
          WHERE id = ? AND status IN ('agendada', 'publicando')`,
        [args.urlPublicada, args.videoId, args.publicacaoId],
      )
      if (Number(upd?.affectedRows ?? 0) !== 1) {
        await conexao.query("ROLLBACK")
        return { gravado: false }
      }
      await inserirAuditLog(conexao as unknown as ExecutorAuditSql, {
        ator: args.ator ?? "uploader_youtube",
        acao: "publicacao_youtube_publicada",
        entidade: "publicacoes",
        entidadeId: args.publicacaoId,
        payload: {
          pecaId: args.pecaId,
          canalId: args.canalId,
          videoId: args.videoId,
          urlPublicada: args.urlPublicada,
        },
      })
      await conexao.query("COMMIT")
      return { gravado: true }
    } catch (erro) {
      await conexao.query("ROLLBACK").catch(() => undefined)
      throw erro
    } finally {
      conexao.release()
    }
  }

  async aplicarFalhaPublish(args: EscritaFalhaPublish): Promise<ResultadoEscritaFalha> {
    const conexao = await this.pool.getConnection()
    try {
      await conexao.query("BEGIN")
      const [upd] = await conexao.query<ResultSetHeader>(
        `UPDATE publicacoes SET tentativas = COALESCE(tentativas, 0) + 1
          WHERE id = ? AND status = 'agendada'`,
        [args.publicacaoId],
      )
      if (Number(upd?.affectedRows ?? 0) !== 1) {
        await conexao.query("ROLLBACK")
        return { gravado: false, tentativas: null, esgotada: false }
      }
      const [linhas] = await conexao.query<RowDataPacket[]>(
        `SELECT tentativas FROM publicacoes WHERE id = ? LIMIT 1`,
        [args.publicacaoId],
      )
      const tentativas = comoNumero(linhas[0]?.tentativas) ?? 0
      let esgotada = false
      if (tentativas >= 3) {
        const [flip] = await conexao.query<ResultSetHeader>(
          `UPDATE publicacoes SET status = 'falha_publish'
            WHERE id = ? AND status = 'agendada'`,
          [args.publicacaoId],
        )
        esgotada = Number(flip?.affectedRows ?? 0) === 1
      }
      await inserirAuditLog(conexao as unknown as ExecutorAuditSql, {
        ator: args.ator ?? "uploader_youtube",
        acao: "publicacao_youtube_falhou",
        entidade: "publicacoes",
        entidadeId: args.publicacaoId,
        payload: {
          pecaId: args.pecaId,
          motivo: args.motivo,
          tentativas,
          esgotada,
        },
      })
      await conexao.query("COMMIT")
      return { gravado: true, tentativas, esgotada }
    } catch (erro) {
      await conexao.query("ROLLBACK").catch(() => undefined)
      throw erro
    } finally {
      conexao.release()
    }
  }

  async registrarAudit(evento: EventoAuditoriaLog): Promise<void> {
    await inserirAuditLog(this.pool as unknown as ExecutorAuditSql, evento)
  }
}

// ============================================================================
// Resolvedores (produção por projeto)
// ============================================================================

export interface ResolvedorDeRepositorioUploader {
  paraProjeto(projetoId: number): Promise<RepositorioUploader>
}

/** Extrai o pool mysql2 da connection drizzle do projeto (mesma rotina da agenda). */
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
  throw new Error("Conexão do projeto sem pool mysql2 para o uploader YouTube")
}

export class ResolvedorUploaderProjectDb implements ResolvedorDeRepositorioUploader {
  constructor(private readonly factory: { obter(projeto: { id: number }): Promise<unknown> }) {}

  async paraProjeto(projetoId: number): Promise<RepositorioUploader> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error(`projetoId inválido para o uploader: ${String(projetoId)}`)
    }
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioUploaderMySql(poolDoDb(db))
  }
}
