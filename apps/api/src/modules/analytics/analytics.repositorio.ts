/**
 * Repositório de analytics (macro #11, "Analytics", subtarefa 1;
 * UC-07/FR-07.1/FR-07.2/REQ-F-030/REQ-F-031/REQ-F-032).
 *
 * Só lê/escreve entidades existentes de `projects/marketingglobal/schema.ts`
 * (publicacoes ⋈ pecas ⋈ briefs ⋈ campanhas ⋈ canais) — NENHUMA tabela nova.
 * Padrão de acesso do módulo `agenda`: pool mysql2 do banco do projeto via
 * `PROJECT_DB_FACTORY` (mesma rotina `poolDoDb` de agenda/fluxo/orquestrador,
 * duplicada aqui de propósito para não acoplar módulos).
 *
 * Superfície:
 *  - `listarPublicacoesAtivas()`: SELECT único com os JOINs canônicos
 *    (peça → brief → campanha; publicação → canal) e a data efetiva de
 *    publicação derivada da trilha de auditoria (subtarefa 2 — export CSV:
 *    `MIN(audit_log.em)` da ação `publicacao_marcada_publicada`, lida só,
 *    nunca escrita aqui; `agendado_para` NÃO é data de publicação). O
 *    agenda grava status+audit na MESMA transação, então `publicada` sempre
 *    tem auditoria; `cancelada` fica de
 *    fora — métricas de publicação cancelada não contam no ranking nem no
 *    resumo (mesma semântica do fallback de shortcode em `shortlink.
 *    repositorio.ts`, que ignora cancelada). As agregações
 *    (pecas/ranking/resumo) são derivadas em JS no service — funções puras
 *    testáveis; o MySQL só entrega a matéria-prima.
 *  - `mesclarPublicacao()`: ingestão de métricas em UMA transação
 *    (`BEGIN` + `SELECT ... FOR UPDATE` + `UPDATE` + `COMMIT` — mesmo padrão
 *    de `registrarTentativaFalha` de agenda). A regra de merge (MAX por
 *    fonte, nunca soma) vem do callback puro do service; o `FOR UPDATE`
 *    fecha a janela entre ler e gravar, então duas ingestões concorrentes
 *    não perdem escrita nem divergem do estado lido.
 *
 * Invariantes que este repositório protege:
 *  - `publicacoes.contatos` é o CONTADOR CANÔNICO de contatos; `metrics`
 *    carrega a origem por fonte (`metrics.fontes.<fonte>`) — a regravação é
 *    sempre `{metrics, contatos?}` juntos, nunca `+delta`;
 *  - `publicacoes.cliques` NÃO é tocado aqui: pertence ao contador atômico
 *    do shortlink (`RepositorioShortlinkMySql.contarClique`);
 *  - o CRUD genérico não edita `metrics/contatos/cliques` (config.ts congela
 *    `insertable/editable false`); este repositório é a única surface de
 *    escrita, não uma rota CRUD.
 */
import type {
  Pool as MySqlPool,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise"

import type { ProjectDbFactory } from "../crud/project-db.factory"

export const ANALYTICS_REPOSITORIO_RESOLVEDOR = Symbol(
  "ANALYTICS_REPOSITORIO_RESOLVEDOR",
)

// ============================================================================
// Projeções
// ============================================================================

/** Matéria-prima de todas as agregações: uma linha por publicação ativa. */
export interface LinhaAnalyticsPublicacao {
  publicacaoId: number
  pecaId: number
  pecaRev: number
  pecaStatus: string
  publicacaoStatus: string
  urlPublicada: string | null
  shortlink: string | null
  shortCode: string | null
  /** Coluna canônica de cliques (contador do shortlink; nunca regravado aqui). */
  cliques: number
  /** Coluna canônica de contatos (MAX entre fontes; ver service). */
  contatos: number
  /**
   * Momento real de publicação (audit `publicacao_marcada_publicada`,
   * ISO-8601; subtarefa 2 — export CSV). `null` quando a publicação nunca
   * foi marcada publicada — a linha sai sem data e fica FORA do agrupamento
   * semanal do export (critério da subtarefa 2). Opcional por retrocompatibilidade
   * com projeções semeadas em teste (subtarefa 1).
   */
  publicadaEm?: string | null
  metrics: Record<string, unknown> | null
  /** Dimensões do ranking: tema/formato/objetivo do BRIEF de origem. */
  briefId: number
  tema: string
  formato: string
  objetivo: string
  /** Formato da própria peça (rev pode divergir do brief em derivações). */
  pecaFormato: string
  campanhaId: number | null
  campanhaNome: string | null
  utmCampaign: string | null
  canalId: number
  canalNome: string
  canalTipo: string
}

/** Estado lido dentro da transação de ingestão. */
export interface PublicacaoMetricasAtual {
  /** `null` = coluna nunca preenchida (tratar como 0 no merge). */
  contatos: number | null
  metrics: Record<string, unknown> | null
}

/** Escrita resultante do merge (service decide; repositório só persiste). */
export interface EscritaMetricas {
  metrics: Record<string, unknown>
  /** `null` = nenhuma fonte reportou contatos → coluna intocada. */
  contatos: number | null
}

export interface ResultadoMerge {
  /** `false` = publicação inexistente no banco do projeto (404 no HTTP). */
  gravado: boolean
  /** Escrita efetivada (também disponível para a resposta HTTP). */
  escrita: EscritaMetricas | null
}

export interface RepositorioAnalytics {
  /** Publicações com `status <> 'cancelada'` e cadeia peça→brief intacta. */
  listarPublicacoesAtivas(): Promise<LinhaAnalyticsPublicacao[]>
  /**
   * Transação de ingestão: bloqueia a linha (`FOR UPDATE`), aplica o merge
   * puro retornado por `calcular`, grava `{metrics, contatos?}`. Retorno
   * `gravado:false` = linha inexistente (zero escrita).
   */
  mesclarPublicacao(
    publicacaoId: number,
    calcular: (atual: PublicacaoMetricasAtual) => EscritaMetricas,
  ): Promise<ResultadoMerge>
}

// ============================================================================
// Utilitários de leitura (mesma semântica dos repositórios agenda/fluxo)
// ============================================================================

function comoTexto(v: unknown): string | null {
  return typeof v === "string" ? v : v == null ? null : String(v)
}

function comoNumero(v: unknown): number | null {
  if (v == null) return null
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * Data do MySQL (`Date` do driver) ou string ISO → string ISO normalizada;
 * `null` para ausente/inválida. Usado em `publicada_em` (subtarefa 2).
 */
function comoDataIso(v: unknown): string | null {
  if (v == null) return null
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString()
  const t = Date.parse(String(v))
  return Number.isNaN(t) ? null : new Date(t).toISOString()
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

/**
 * SELECT canônico compartilhado pelas agregações. INNER JOIN em
 * pecas/briefs/canais: linha sem cadeia intacta (FK furada) não entra na
 * contagem — peça SEM publicação fica fora por construção (o driving table
 * é `publicacoes`). Campanha é LEFT JOIN (brief pode nascer sem campanha).
 */
const SELECT_PUBLICACOES_ATIVAS =
  `SELECT pub.id AS publicacao_id, pub.peca_id, pub.status AS publicacao_status,\n` +
  `              pub.url_publicada, pub.shortlink, pub.short_code,\n` +
  `              (SELECT MIN(a.em) FROM audit_log a\n` +
  `                 WHERE a.entidade = 'publicacoes'\n` +
  `                   AND a.acao = 'publicacao_marcada_publicada'\n` +
  `                   AND a.entidade_id = pub.id) AS publicada_em,\n` +
  `              pub.cliques, pub.contatos, pub.metrics,\n` +
  `              pc.rev AS peca_rev, pc.status AS peca_status, pc.formato AS peca_formato,\n` +
  `              b.id AS brief_id, b.tema, b.formato, b.objetivo,\n` +
  `              camp.id AS campanha_id, camp.nome AS campanha_nome, camp.utm_campaign,\n` +
  `              c.id AS canal_id, c.nome AS canal_nome, c.tipo AS canal_tipo\n` +
  `         FROM publicacoes pub\n` +
  `         JOIN pecas pc ON pc.id = pub.peca_id\n` +
  `         JOIN briefs b ON b.id = pc.brief_id\n` +
  `         LEFT JOIN campanhas camp ON camp.id = b.campanha_id\n` +
  `         JOIN canais c ON c.id = pub.canal_id\n` +
  `        WHERE (pub.status IS NULL OR pub.status <> 'cancelada')\n` +
  `        ORDER BY pub.id ASC`

function linhaParaPublicacao(bruto: Record<string, unknown>): LinhaAnalyticsPublicacao {
  const campanhaId = comoNumero(bruto.campanha_id)
  return {
    publicacaoId: Number(bruto.publicacao_id),
    pecaId: Number(bruto.peca_id),
    pecaRev: comoNumero(bruto.peca_rev) ?? 1,
    pecaStatus: comoTexto(bruto.peca_status) ?? "",
    publicacaoStatus: comoTexto(bruto.publicacao_status) ?? "",
    urlPublicada: comoTexto(bruto.url_publicada),
    shortlink: comoTexto(bruto.shortlink),
    shortCode: comoTexto(bruto.short_code),
    cliques: comoNumero(bruto.cliques) ?? 0,
    contatos: comoNumero(bruto.contatos) ?? 0,
    publicadaEm: comoDataIso(bruto.publicada_em),
    metrics: comoObjeto(bruto.metrics),
    briefId: Number(bruto.brief_id),
    tema: comoTexto(bruto.tema) ?? "",
    formato: comoTexto(bruto.formato) ?? "",
    objetivo: comoTexto(bruto.objetivo) ?? "",
    pecaFormato: comoTexto(bruto.peca_formato) ?? "",
    campanhaId: bruto.campanha_id == null ? null : campanhaId,
    campanhaNome: comoTexto(bruto.campanha_nome),
    utmCampaign: comoTexto(bruto.utm_campaign),
    canalId: Number(bruto.canal_id),
    canalNome: comoTexto(bruto.canal_nome) ?? "",
    canalTipo: comoTexto(bruto.canal_tipo) ?? "",
  }
}

export class RepositorioAnalyticsMySql implements RepositorioAnalytics {
  constructor(private readonly pool: MySqlPool) {}

  async listarPublicacoesAtivas(): Promise<LinhaAnalyticsPublicacao[]> {
    const [linhas] = await this.pool.execute<RowDataPacket[]>(SELECT_PUBLICACOES_ATIVAS)
    return (linhas as Record<string, unknown>[]).map(linhaParaPublicacao)
  }

  async mesclarPublicacao(
    publicacaoId: number,
    calcular: (atual: PublicacaoMetricasAtual) => EscritaMetricas,
  ): Promise<ResultadoMerge> {
    const conexao = await this.pool.getConnection()
    try {
      await conexao.query("BEGIN")
      const [linhas] = await conexao.query<RowDataPacket[]>(
        `SELECT contatos, metrics FROM publicacoes WHERE id = ? LIMIT 1 FOR UPDATE`,
        [publicacaoId],
      )
      const bruto = linhas[0] as Record<string, unknown> | undefined
      if (!bruto) {
        await conexao.query("ROLLBACK")
        return { gravado: false, escrita: null }
      }
      const atual: PublicacaoMetricasAtual = {
        contatos: bruto.contatos == null ? null : comoNumero(bruto.contatos),
        metrics: comoObjeto(bruto.metrics),
      }
      const escrita = calcular(atual)
      // Uma UPDATE por ingestão: `metrics` sempre; `contatos` só quando o
      // merge produziu valor canônico (fonte sem contatos não zera coluna).
      if (escrita.contatos === null) {
        await conexao.query<ResultSetHeader>(
          `UPDATE publicacoes SET metrics = ? WHERE id = ?`,
          [JSON.stringify(escrita.metrics), publicacaoId],
        )
      } else {
        await conexao.query<ResultSetHeader>(
          `UPDATE publicacoes SET metrics = ?, contatos = ? WHERE id = ?`,
          [JSON.stringify(escrita.metrics), escrita.contatos, publicacaoId],
        )
      }
      await conexao.query("COMMIT")
      return { gravado: true, escrita }
    } catch (erro) {
      await conexao.query("ROLLBACK").catch(() => undefined)
      throw erro
    } finally {
      conexao.release()
    }
  }
}

// ============================================================================
// Resolvedores (produção por projeto)
// ============================================================================

/** Port: repositório de analytics do banco de cada projeto. */
export interface ResolvedorDeRepositorioAnalytics {
  paraProjeto(projetoId: number): Promise<RepositorioAnalytics>
}

// True quando o objeto tem a superfície mínima de pool mysql2/promise
// (mesma rotina de `agenda/agenda.repositorio.ts` / `orquestrador/
// fila-resolvedor.ts` — um pool só por conexão de projeto).
function ehPoolMysql2(cand: unknown): boolean {
  const c = cand as { query?: unknown; getConnection?: unknown } | null
  return typeof c?.query === "function" && typeof c.getConnection === "function"
}

function poolDoDb(db: unknown): MySqlPool {
  const bruto = db as { $client?: unknown; promise?: () => unknown } | null
  if (ehPoolMysql2(bruto?.$client)) return bruto?.$client as MySqlPool
  if (typeof bruto?.promise === "function" && ehPoolMysql2(bruto.promise())) {
    return bruto.promise() as MySqlPool
  }
  throw new Error("Conexão do projeto sem pool mysql2 para a transação de analytics")
}

/** Produção: pool do banco do projeto via `PROJECT_DB_FACTORY` (factory do CRUD). */
export class ResolvedorAnalyticsProjectDb implements ResolvedorDeRepositorioAnalytics {
  constructor(
    private readonly factory: { obter(projeto: { id: number }): Promise<unknown> },
  ) {}

  async paraProjeto(projetoId: number): Promise<RepositorioAnalytics> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error(`projetoId inválido para o analytics: ${String(projetoId)}`)
    }
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioAnalyticsMySql(poolDoDb(db))
  }
}

export function criarResolvedorAnalyticsPadrao(
  factory: ProjectDbFactory,
): ResolvedorDeRepositorioAnalytics {
  return new ResolvedorAnalyticsProjectDb(
    factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
  )
}
