/**
 * Repositório do shortlink público (macro #11, "Agenda editorial", subtarefa 5;
 * UC-04/REQ-F-025/REQ-I-007).
 *
 * Só leitura do alvo do redirect + um writer atômico de clique. Resolução
 * 100% pela base de `agenda`:
 *  - `publicacoes.short_code` (formato `p{pecaId}` / `p{pecaId}-{canalId}` da
 *    st1) é o lookup canônico (único por constraint);
 *  - fallback: o shortlink gravado por `montarUtmArte` é `{base}/p/{pecaId}` —
 *    o segmento da rota é o id NUMÉRICO da peça; resolve então a publicação
 *    mais recente NÃO-cancelada da peça (`ORDER BY id DESC`, autoincremento =
 *    ordem de criação, determinístico).
 *
 * O JOIN traz canal (nome/tipo → `slugCanal` dentro de `montarUtmArte`) e a
 * cadeia peça → brief → campanha (`utm_campaign`) — exatamente os mesmos
 * insumos do agendamento, para o redirect carregar as MESMAS 3 UTMs.
 *
 * Clique: UM único `UPDATE publicacoes SET cliques = COALESCE(cliques,0)+1` —
 * statement atômico no InnoDB com connection própria do pool (transação
 * própria); deliberadamente NÃO é SELECT+escrita em JS (perderia updates sob
 * concorrência). O service chama em best-effort: falha de contagem jamais
 * bloqueia nem derruba o redirect.
 */
import type {
  Pool as MySqlPool,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise"

/** Alvo resolvido do shortlink: publicação + contexto para as 3 UTMs. */
export interface ShortlinkAlvo {
  publicacaoId: number
  pecaId: number
  canalId: number
  canalNome: string
  canalTipo: string
  /** `campanhas.utm_campaign`; `null` sem campanha na cadeia do brief. */
  utmCampaign: string | null
  urlPublicada: string | null
}

/** SELECT canônico compartilhado pelos dois lookups (só muda o WHERE). */
const SELECT_ALVO =
  `SELECT p.id AS publicacao_id, p.peca_id, p.canal_id, p.url_publicada,\n` +
  `              c.nome AS canal_nome, c.tipo AS canal_tipo,\n` +
  `              camp.utm_campaign AS utm_campaign\n` +
  `         FROM publicacoes p\n` +
  `         JOIN canais c ON c.id = p.canal_id\n` +
  `         LEFT JOIN pecas pc ON pc.id = p.peca_id\n` +
  `         LEFT JOIN briefs b ON b.id = pc.brief_id\n` +
  `         LEFT JOIN campanhas camp ON camp.id = b.campanha_id`

function comoTexto(v: unknown): string | null {
  return typeof v === "string" ? v : v == null ? null : String(v)
}

/** Linha do JOIN → projeção; linha incompleta (FK furada) tratada como ausente. */
function linhaParaAlvo(bruto: Record<string, unknown> | undefined): ShortlinkAlvo | null {
  if (!bruto) return null
  const publicacaoId = Number(bruto.publicacao_id)
  const pecaId = Number(bruto.peca_id)
  const canalId = Number(bruto.canal_id)
  if (
    !Number.isSafeInteger(publicacaoId) ||
    publicacaoId < 1 ||
    !Number.isSafeInteger(pecaId) ||
    pecaId < 1 ||
    !Number.isSafeInteger(canalId) ||
    canalId < 1
  ) {
    return null
  }
  return {
    publicacaoId,
    pecaId,
    canalId,
    canalNome: comoTexto(bruto.canal_nome) ?? "",
    canalTipo: comoTexto(bruto.canal_tipo) ?? "",
    utmCampaign: comoTexto(bruto.utm_campaign),
    urlPublicada: comoTexto(bruto.url_publicada),
  }
}

export class RepositorioShortlinkMySql {
  constructor(private readonly pool: MySqlPool) {}

  /** Lookup por `publicacoes.short_code` (coluna única — 0 ou 1 linha). */
  async porShortCode(code: string): Promise<ShortlinkAlvo | null> {
    const [linhas] = await this.pool.execute<RowDataPacket[]>(
      `${SELECT_ALVO} WHERE p.short_code = ? LIMIT 1`,
      [code],
    )
    return linhaParaAlvo(linhas[0])
  }

  /**
   * Fallback por peça: publicação mais recente não-cancelada. `status` é
   * enum não-nulo na prática (st1 sempre grava 'agendada'), mas a guarda é
   * null-safe: `NULL` não é `cancelada` e entra.
   */
  async porPeca(pecaId: number): Promise<ShortlinkAlvo | null> {
    const [linhas] = await this.pool.execute<RowDataPacket[]>(
      `${SELECT_ALVO} WHERE p.peca_id = ? AND (p.status IS NULL OR p.status <> 'cancelada') ORDER BY p.id DESC LIMIT 1`,
      [pecaId],
    )
    return linhaParaAlvo(linhas[0])
  }

  /**
   * +1 clique, statement único atômico (transação implícita do UPDATE na
   * connection própria do pool). `false` = publicação inexistente; nunca lança
   * erro de domínio — exceções de conexão propagam para o chamador tratar em
   * best-effort.
   */
  async contarClique(publicacaoId: number): Promise<boolean> {
    const [resultado] = await this.pool.execute<ResultSetHeader>(
      `UPDATE publicacoes SET cliques = COALESCE(cliques, 0) + 1 WHERE id = ?`,
      [publicacaoId],
    )
    return Number(resultado?.affectedRows ?? 0) >= 1
  }
}
