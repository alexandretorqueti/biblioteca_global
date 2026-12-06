/**
 * Repositório de séries programáticas (UC-06 — subtarefa 4, plano #11).
 *
 * MySQL: pool do banco do projeto via `PROJECT_DB_FACTORY` (mesma conexão do
 * CRUD — `poolDoDb` compartilhado de `agenda.repositorio`; nunca abre pool
 * próprio). A materialização da série é a única escrita atômica: N INSERTs em
 * `briefs` (com `serie_id`) + `UPDATE series SET status='gerada' WHERE
 * status='rascunho'` (affectedRows ≠ 1 ⇒ ROLLBACK — guarda de concorrência
 * contra dobradinha do mesmo botão) + `audit_log` via helper canônico
 * (INSERT-only — a suíte de imutabilidade de audit_log continua válida).
 *
 * Memória: espelho fiel (incluindo o guard de status) para o spec HTTP —
 * nenhum MySQL na suíte unitária.
 */
import type {
  Pool as MySqlPool,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise"
import type { ProjectDbFactory } from "../crud/project-db.factory"
import { poolDoDb } from "../agenda/agenda.repositorio"
import { inserirAuditLog, type ExecutorAuditSql } from "../../common/logs/audit-sql"
import { ENTIDADE_SERIES, ACAO_SERIE_VARIACOES_GERADAS } from "./series-tipos"
import type {
  BriefSerieCriado,
  LinhaBriefOrigem,
  NovaBriefSerie,
  RegistroJobVariacoes,
  RepositorioSeries,
  ResolvedorDeRepositorioSeries,
} from "./series-tipos"
import { SerieJaGeradaError } from "./series-tipos"

// ============================================================================
// SQL canônico (extraído literalmente do schema — mesma convenção dos pares)
// ============================================================================

export const SQL_BUSCAR_BRIEF_ORIGEM = `
  SELECT id, titulo, tema, objetivo, formato, campanha_id, canal_id
    FROM briefs
   WHERE id = ?
   LIMIT 1`

export const SQL_CRIAR_SERIE = `
  INSERT INTO series (tema_mestre, n_briefs, brief_origem_id, status)
  VALUES (?, ?, ?, 'rascunho')`

export const SQL_REGISTRAR_JOB_VARIOES = `
  INSERT INTO jobs
    (brief_id, tipo, provider, modelo, prompt, prompt_final, status, attempt,
     rev, custo_estimado_centavos, custo_real_centavos, tokens_usados,
     duracao_segundos, inicio, fim, logs)
  VALUES (?, 'roteiro', ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?)`

export const SQL_INSERIR_BRIEF_SERIE = `
  INSERT INTO briefs
    (titulo, tema, objetivo, formato, campanha_id, canal_id, serie_id,
     status, criado_por)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'rascunho', ?)`

export const SQL_MARCAR_SERIE_GERADA = `
  UPDATE series SET status = 'gerada' WHERE id = ? AND status = 'rascunho'`

// ============================================================================
// Coercões defensivas (meses padrões dos repositórios irmãos)
// ============================================================================

function comoTexto(v: unknown): string | null {
  return typeof v === "string" ? v : v == null ? null : String(v)
}
function comoNumero(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v)
  return null
}
function comoInteiroPositivo(v: unknown): number | null {
  const n = comoNumero(v)
  return n !== null && Number.isSafeInteger(n) && n > 0 ? n : null
}

// ============================================================================
// Implementação MySQL
// ============================================================================

export class RepositorioSeriesMySql implements RepositorioSeries {
  constructor(private readonly pool: MySqlPool) {}

  async buscarBriefOrigem(briefId: number): Promise<LinhaBriefOrigem | null> {
    const [linhas] = await this.pool.execute<RowDataPacket[]>(SQL_BUSCAR_BRIEF_ORIGEM, [
      briefId,
    ])
    const bruto = linhas[0]
    if (!bruto) return null
    const id = comoInteiroPositivo(bruto.id)
    const titulo = comoTexto(bruto.titulo) ?? ""
    const tema = comoTexto(bruto.tema) ?? ""
    if (id === null || !titulo || !tema) return null
    return {
      id,
      titulo,
      tema,
      objetivo: comoTexto(bruto.objetivo) ?? "atrair",
      formato: comoTexto(bruto.formato) ?? "video_60s",
      campanhaId: comoInteiroPositivo(bruto.campanha_id),
      canalId: comoInteiroPositivo(bruto.canal_id),
    }
  }

  async criarSerie(args: {
    temaMestre: string
    nBriefs: number
    briefOrigemId: number
  }): Promise<{ id: number }> {
    const [resultado] = await this.pool.execute<ResultSetHeader>(SQL_CRIAR_SERIE, [
      args.temaMestre,
      args.nBriefs,
      args.briefOrigemId,
    ])
    const id = comoInteiroPositivo(resultado?.insertId)
    if (id === null) throw new Error("series: INSERT sem insertId válido")
    return { id }
  }

  async registrarJobVariacoes(job: RegistroJobVariacoes): Promise<{ id: number }> {
    const [resultado] = await this.pool.execute<ResultSetHeader>(SQL_REGISTRAR_JOB_VARIOES, [
      job.briefId,
      job.provider,
      job.modelo,
      job.prompt,
      job.promptFinal,
      job.status,
      job.custoEstimadoCentavos,
      job.custoRealCentavos,
      job.tokensUsados,
      job.duracaoSegundos,
      job.inicio,
      job.fim,
      JSON.stringify(job.logs ?? {}),
    ])
    const id = comoInteiroPositivo(resultado?.insertId)
    if (id === null) throw new Error("jobs: INSERT do job de variações sem insertId")
    return { id }
  }

  async materializarSerie(args: {
    serieId: number
    ator: string
    briefs: NovaBriefSerie[]
    payloadAuditoria: Record<string, unknown>
  }): Promise<BriefSerieCriado[]> {
    const conexao = await this.pool.getConnection()
    try {
      await conexao.query("BEGIN")

      // Guarda de concorrência primeiro: só se materializa série em rascunho.
      const [upd] = await conexao.query<ResultSetHeader>(SQL_MARCAR_SERIE_GERADA, [args.serieId])
      if (Number(upd?.affectedRows ?? 0) !== 1) {
        await conexao.query("ROLLBACK")
        throw new SerieJaGeradaError(args.serieId)
      }

      const criados: BriefSerieCriado[] = []
      for (const brief of args.briefs) {
        const [ins] = await conexao.query<ResultSetHeader>(SQL_INSERIR_BRIEF_SERIE, [
          brief.titulo,
          brief.tema,
          brief.objetivo,
          brief.formato,
          brief.campanhaId,
          brief.canalId,
          brief.serieId,
          brief.criadoPor,
        ])
        const id = comoInteiroPositivo(ins?.insertId)
        if (id === null) throw new Error("briefs: INSERT de variação sem insertId")
        criados.push({ id, titulo: brief.titulo, tema: brief.tema, status: "rascunho" })
      }

      await inserirAuditLog(conexao as unknown as ExecutorAuditSql, {
        ator: args.ator,
        acao: ACAO_SERIE_VARIACOES_GERADAS,
        entidade: ENTIDADE_SERIES,
        entidadeId: args.serieId,
        payload: args.payloadAuditoria,
      })

      await conexao.query("COMMIT")
      return criados
    } catch (erro) {
      await conexao.query("ROLLBACK").catch(() => undefined)
      throw erro
    } finally {
      conexao.release()
    }
  }
}

// ============================================================================
// Implementação em memória (spec)
// ============================================================================

export interface LinhaBriefMemoria {
  id: number
  titulo: string
  tema: string
  objetivo: string
  formato: string
  campanhaId: number | null
  canalId: number | null
  serieId: number | null
  status: string
  criadoPor: string | null
}

export interface SementeBriefMemoria {
  id: number
  titulo: string
  tema: string
  objetivo: string
  formato: string
  campanhaId?: number | null
  canalId?: number | null
  status?: string
  criadoPor?: string | null
}

export interface LinhaJobMemoria extends RegistroJobVariacoes {
  id: number
  /** O SQL canônico fixa tipo='roteiro' no job de variações (UC-06). */
  tipo: "roteiro"
}

/**
 * Espelho do comportamento MySQL — inclusive o guard `status='rascunho'` da
 * materialização e o ` SerieJaGeradaError`. Captura tudo o que o spec precisa
 * verificar: linhas de series, briefs e jobs, e o evento de auditoria.
 */
export class RepositorioSeriesMemoria implements RepositorioSeries {
  readonly series: Array<{
    id: number
    temaMestre: string
    nBriefs: number
    briefOrigemId: number
    status: "rascunho" | "gerada" | "concluida"
  }> = []
  readonly briefs: LinhaBriefMemoria[] = []
  readonly jobs: LinhaJobMemoria[] = []
  readonly auditoria: Array<{ ator: string; acao: string; entidade: string; entidadeId: number; payload: Record<string, unknown> }> = []

  private proximoIdSerie = 1
  private proximoIdBrief = 1000
  private proximoIdJob = 500

  constructor(semente: SementeBriefMemoria[] = []) {
    for (const b of semente) {
      this.briefs.push({
        campanhaId: null,
        canalId: null,
        status: "rascunho",
        criadoPor: null,
        ...b,
        serieId: null,
      })
      if (b.id >= this.proximoIdBrief) this.proximoIdBrief = b.id + 1
    }
  }

  async buscarBriefOrigem(briefId: number): Promise<LinhaBriefOrigem | null> {
    const b = this.briefs.find((x) => x.id === briefId)
    if (!b) return null
    return {
      id: b.id,
      titulo: b.titulo,
      tema: b.tema,
      objetivo: b.objetivo,
      formato: b.formato,
      campanhaId: b.campanhaId ?? null,
      canalId: b.canalId ?? null,
    }
  }

  async criarSerie(args: {
    temaMestre: string
    nBriefs: number
    briefOrigemId: number
  }): Promise<{ id: number }> {
    const id = this.proximoIdSerie++
    this.series.push({
      id,
      temaMestre: args.temaMestre,
      nBriefs: args.nBriefs,
      briefOrigemId: args.briefOrigemId,
      status: "rascunho",
    })
    return { id }
  }

  async registrarJobVariacoes(job: RegistroJobVariacoes): Promise<{ id: number }> {
    const id = this.proximoIdJob++
    this.jobs.push({ ...job, id, tipo: "roteiro" })
    return { id }
  }

  async materializarSerie(args: {
    serieId: number
    ator: string
    briefs: NovaBriefSerie[]
    payloadAuditoria: Record<string, unknown>
  }): Promise<BriefSerieCriado[]> {
    const serie = this.series.find((s) => s.id === args.serieId)
    if (!serie || serie.status !== "rascunho") {
      throw new SerieJaGeradaError(args.serieId)
    }
    // Atômico por construção (memória single-thread): tudo-ou-nada como o BEGIN/COMMIT.
    const criados: BriefSerieCriado[] = []
    for (const brief of args.briefs) {
      const id = this.proximoIdBrief++
      this.briefs.push({
        id,
        titulo: brief.titulo,
        tema: brief.tema,
        objetivo: brief.objetivo,
        formato: brief.formato,
        campanhaId: brief.campanhaId,
        canalId: brief.canalId,
        serieId: brief.serieId,
        // O SQL fixa status='rascunho' e guarda criado_por — espelho exato.
        status: "rascunho",
        criadoPor: brief.criadoPor,
      })
      criados.push({ id, titulo: brief.titulo, tema: brief.tema, status: "rascunho" })
    }
    serie.status = "gerada"
    this.auditoria.push({
      ator: args.ator,
      acao: ACAO_SERIE_VARIACOES_GERADAS,
      entidade: ENTIDADE_SERIES,
      entidadeId: args.serieId,
      payload: args.payloadAuditoria,
    })
    return criados
  }
}

// ============================================================================
// Factory padrão (produção)
// ============================================================================

export class ResolvedorSeriesProjectDb implements ResolvedorDeRepositorioSeries {
  constructor(
    private readonly factory: { obter(projeto: { id: number }): Promise<unknown> },
  ) {}

  async paraProjeto(projetoId: number): Promise<RepositorioSeries> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error(`projetoId inválido para a série: ${String(projetoId)}`)
    }
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioSeriesMySql(poolDoDb(db))
  }
}

export function criarResolvedorSeriesPadrao(
  factory: ProjectDbFactory,
): ResolvedorDeRepositorioSeries {
  return new ResolvedorSeriesProjectDb(
    factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
  )
}
