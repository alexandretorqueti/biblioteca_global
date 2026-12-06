/**
 * Repositório de transição auditada (macro #11, "Painel de produção",
 * subtarefa 2).
 *
 * Único caminho de ESCRITA de `pecas.status`/`briefs.status` pelo painel:
 * cada transição aceita executa, numa ÚNICA transação MySQL
 * (`pool.getConnection()` + BEGIN/COMMIT — mesmo padrão de
 * `common/fila/fila-mysql.ts`):
 *  1. `UPDATE ... SET status = ? WHERE id = ? AND status = ?` — o
 *     `affectedRows` é o guarda de concorrência: se outra mão (orquestrador,
 *     outra request) mudou o estado entre a leitura e a escrita, nada é
 *     gravado e a operação é reportada como perdida (`gravado: false`);
 *  2. custo acumulado da peça (`SUM` de `jobs` por brief+rev, mesma regra
 *     conservadora de `GeracaoService.statusConsolidado`: real quando > 0,
 *     senão estimado) — entra no payload da auditoria e na resposta;
 *  3. `INSERT INTO audit_log (ator, acao, entidade, entidade_id, payload)` —
 *     `em` é `DEFAULT CURRENT_TIMESTAMP` da coluna (momento da transação).
 *
 * Barreiras preservadas: o CRUD genérico continua vetando escrita em
 * `pecas`/`audit_log` (`crud/escopo/marketingglobal.escopo.ts`); este
 * repositório é a surface do módulo `fluxo`, não uma rota CRUD. Escritas
 * do orquestrador (pipelines/fila) seguem pelo caminho próprio dele — a
 * máquina de estados (`MaquinaFluxoService`) valida ANTES de qualquer
 * escrita, e transição recusada jamais chega a este módulo.
 *
 * Produção: pool do banco do projeto via `PROJECT_DB_FACTORY` (CrudModule é
 * @Global — mesmo padrão de `orquestrador/fila-resolvedor.ts`). Spec: pool
 * fake em memória de transações (o teste exercita ESTA implementação SQL,
 * não um stub).
 */
import type {
  Pool as MySqlPool,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise"
import type { ProjectDbFactory } from "../crud/project-db.factory"

export const FLUXO_REPOSITORIO_RESOLVEDOR = Symbol("FLUXO_REPOSITORIO_RESOLVEDOR")

// ============================================================================
// Vocabulário de auditoria (fixado nos critérios da subtarefa 2)
// ============================================================================

/** `audit_log.entidade` canônica (mesma string lida pelo CRUD de leitura). */
export const ENTIDADE_PECAS = "pecas"
export const ENTIDADE_BRIEFS = "briefs"

/** `audit_log.acao` das transições do painel. */
export const ACAO_PECA_TRANSICAO = "peca_transicao"
export const ACAO_BRIEF_STATUS = "brief_status"

// ============================================================================
// Projeções e portas
// ============================================================================

export interface PecaFluxo {
  id: number
  briefId: number
  rev: number
  status: string
  /** `pecas.metadados` — alimenta o guard de checklist §11 (`→ pronta`). */
  metadados: Record<string, unknown> | null
}

export interface BriefFluxo {
  id: number
  status: string
}

export interface EscritaTransicaoPeca {
  pecaId: number
  /** Estado esperado no momento da escrita (guard otimista condicional). */
  de: string
  para: string
  ator: string | null
  /** Motivo digitado pelo usuário (opcional; vai para `payload.motivo`). */
  motivo: string | null
  /** Base da query de custo acumulado (jobs por brief+rev da peça). */
  briefId: number
  rev: number
}

export interface EscritaTransicaoBrief {
  briefId: number
  de: string
  para: string
  ator: string | null
}

/**
 * Args da transação do PUBLICADOR (agenda st4, UC-04): a cadeia completa
 * `agendada → publicando → publicada` cabe numa ÚNICA transação — os dois
 * UPDATEs condicionais e as duas linhas de `audit_log` são tudo-ou-nada.
 * `de` é o estado lido na validação (guard otimista da primeira aresta);
 * a segunda aresta parte sempre de `publicando` escrito por ESTA transação.
 */
export interface EscritaTransicaoPublicador {
  pecaId: number
  /** Estado esperado no momento da escrita (ex.: `agendada`/`falha_publish`). */
  de: string
  ator: string | null
  motivo: string | null
  briefId: number
  rev: number
}

/**
 * Args do CLAIM do publicador (macro #13, subtarefa 4 — UC-05): a primeira
 * aresta sozinha (`de → publicando`). O agendador marca a peça ANTES de
 * chamar o uploader — a trava condicionada `WHERE status = ?` garante que
 * dois ticks concorrentes publicam o mesmo id UMA vez só (a segunda não
 * casa e o claim é perdido). `gravado:false` = corrida, nada a desfazer.
 */
export interface EscritaClaimPublicando {
  pecaId: number
  /** Estado esperado no momento do claim (ex.: `agendada`). */
  de: string
  ator: string | null
  motivo: string | null
  briefId: number
  rev: number
}

export interface ResultadoEscritaPeca {
  /** `false` = UPDATE condicionado não casou (estado mudou em paralelo). */
  gravado: boolean
  /** Presente quando `gravado` (centavos; real > 0, senão estimado). */
  custoAcumuladoCentavos?: number
}

export interface ResultadoEscritaBrief {
  gravado: boolean
}

export interface RepositorioFluxo {
  /** `null` = peça inexistente OU de outro projeto (banco é por projeto). */
  obterPeca(id: number): Promise<PecaFluxo | null>
  obterBrief(id: number): Promise<BriefFluxo | null>
  /** Transação: UPDATE condicionado + custo + INSERT audit_log (tudo-or-nada). */
  aplicarTransicaoPeca(args: EscritaTransicaoPeca): Promise<ResultadoEscritaPeca>
  aplicarTransicaoBrief(args: EscritaTransicaoBrief): Promise<ResultadoEscritaBrief>
  /**
   * Transação do publicador (agenda st4): `de → publicando → publicada` com
   * uma auditoria por aresta, tudo na MESMA transação. `gravado:false` =
   * qualquer guarda condicional não casou (estado mudou em paralelo) —
   * ROLLBACK integral, nenhuma linha de auditoria sobrevive.
   */
  aplicarTransicaoPublicador(args: EscritaTransicaoPublicador): Promise<ResultadoEscritaPeca>
  /**
   * CLAIM do publicador (macro #13 st4): `de → publicando` na MESMA
   * transação, com auditoria. Diferente de `aplicarTransicaoPublicador`
   * (cadeia completa até `publicada`), para aqui na primeira aresta — o
   * upload (st3) conclui depois com `publicando → publicada`.
   * `gravado:false` = UPDATE condicionado não casou (corrida) — ROLLBACK.
   */
  claimPublicando(args: EscritaClaimPublicando): Promise<ResultadoEscritaPeca>
}

// ============================================================================
// MySQL (produção)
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

/** Payload da auditoria de peça: `{de, para, motivo?, custoAcumuladoCentavos?}`. */
export function montarPayloadAuditPeca(
  de: string,
  para: string,
  motivo: string | null,
  custoAcumuladoCentavos: number | null,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { de, para }
  if (motivo) payload.motivo = motivo
  if (custoAcumuladoCentavos !== null) {
    payload.custoAcumuladoCentavos = custoAcumuladoCentavos
  }
  return payload
}

/** Payload da auditoria de brief: `{de, para, motivo?}` (sem custo). */
export function montarPayloadAuditBrief(
  de: string,
  para: string,
  motivo: string | null,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { de, para }
  if (motivo) payload.motivo = motivo
  return payload
}

export class RepositorioFluxoMySql implements RepositorioFluxo {
  constructor(private readonly pool: MySqlPool) {}

  async obterPeca(id: number): Promise<PecaFluxo | null> {
    const [linhas] = await this.pool.execute(
      `SELECT id, brief_id, rev, status, metadados FROM pecas WHERE id = ? LIMIT 1`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return {
      id: Number(bruto.id),
      briefId: Number(bruto.brief_id),
      rev: comoNumero(bruto.rev) ?? 1,
      status: comoTexto(bruto.status) ?? "",
      metadados: comoObjeto(bruto.metadados),
    }
  }

  async obterBrief(id: number): Promise<BriefFluxo | null> {
    const [linhas] = await this.pool.execute(
      `SELECT id, status FROM briefs WHERE id = ? LIMIT 1`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return { id: Number(bruto.id), status: comoTexto(bruto.status) ?? "" }
  }

  async aplicarTransicaoPeca(args: EscritaTransicaoPeca): Promise<ResultadoEscritaPeca> {
    const conexao = await this.pool.getConnection()
    try {
      await conexao.query("BEGIN")
      const [upd] = await conexao.query<ResultSetHeader>(
        `UPDATE pecas SET status = ? WHERE id = ? AND status = ?`,
        [args.para, args.pecaId, args.de],
      )
      if (Number(upd?.affectedRows ?? 0) !== 1) {
        await conexao.query("ROLLBACK")
        return { gravado: false }
      }

      // Custo acumulado na MESMA transação (instantâneo auditable da peça).
      const [custos] = await conexao.query<RowDataPacket[]>(
        `SELECT COALESCE(SUM(custo_real_centavos), 0) AS real_centavos,
                COALESCE(SUM(custo_estimado_centavos), 0) AS estimado_centavos
           FROM jobs WHERE brief_id = ? AND rev = ?`,
        [args.briefId, args.rev],
      )
      const linhaCusto = custos[0]
      const real = comoNumero(linhaCusto?.real_centavos) ?? 0
      const estimado = comoNumero(linhaCusto?.estimado_centavos) ?? 0
      const custoAcumulado = real > 0 ? real : estimado

      await conexao.query(
        `INSERT INTO audit_log (ator, acao, entidade, entidade_id, payload)
         VALUES (?, ?, ?, ?, ?)`,
        [
          args.ator,
          ACAO_PECA_TRANSICAO,
          ENTIDADE_PECAS,
          args.pecaId,
          JSON.stringify(
            montarPayloadAuditPeca(args.de, args.para, args.motivo, custoAcumulado),
          ),
        ],
      )
      await conexao.query("COMMIT")
      return { gravado: true, custoAcumuladoCentavos: custoAcumulado }
    } catch (erro) {
      await conexao.query("ROLLBACK").catch(() => undefined)
      throw erro
    } finally {
      conexao.release()
    }
  }

  async aplicarTransicaoPublicador(
    args: EscritaTransicaoPublicador,
  ): Promise<ResultadoEscritaPeca> {
    const conexao = await this.pool.getConnection()
    try {
      await conexao.query("BEGIN")
      // 1) `de → publicando` (arestas validadas na máquina ANTES, no serviço;
      //    o WHERE condicionado é a guarda de concorrência da primeira).
      const [upd1] = await conexao.query<ResultSetHeader>(
        `UPDATE pecas SET status = ? WHERE id = ? AND status = ?`,
        ["publicando", args.pecaId, args.de],
      )
      if (Number(upd1?.affectedRows ?? 0) !== 1) {
        await conexao.query("ROLLBACK")
        return { gravado: false }
      }

      // Custo acumulado da peça (mesma regra conservadora de aplicarTransicaoPeca).
      const [custos] = await conexao.query<RowDataPacket[]>(
        `SELECT COALESCE(SUM(custo_real_centavos), 0) AS real_centavos,
                COALESCE(SUM(custo_estimado_centavos), 0) AS estimado_centavos
           FROM jobs WHERE brief_id = ? AND rev = ?`,
        [args.briefId, args.rev],
      )
      const linhaCusto = custos[0]
      const real = comoNumero(linhaCusto?.real_centavos) ?? 0
      const estimado = comoNumero(linhaCusto?.estimado_centavos) ?? 0
      const custoAcumulado = real > 0 ? real : estimado

      // 2) auditoria da primeira aresta (vocabulário canônico do kanban).
      await conexao.query(
        `INSERT INTO audit_log (ator, acao, entidade, entidade_id, payload)
         VALUES (?, ?, ?, ?, ?)`,
        [
          args.ator,
          ACAO_PECA_TRANSICAO,
          ENTIDADE_PECAS,
          args.pecaId,
          JSON.stringify(
            montarPayloadAuditPeca(args.de, "publicando", args.motivo, custoAcumulado),
          ),
        ],
      )

      // 3) `publicando → publicada` (condicionada ao estado escrito por ESTA
      //    transação — sempre casa; a guarda existe para falhas lógicas).
      const [upd2] = await conexao.query<ResultSetHeader>(
        `UPDATE pecas SET status = ? WHERE id = ? AND status = ?`,
        ["publicada", args.pecaId, "publicando"],
      )
      if (Number(upd2?.affectedRows ?? 0) !== 1) {
        await conexao.query("ROLLBACK")
        return { gravado: false }
      }

      // 4) auditoria da segunda aresta.
      await conexao.query(
        `INSERT INTO audit_log (ator, acao, entidade, entidade_id, payload)
         VALUES (?, ?, ?, ?, ?)`,
        [
          args.ator,
          ACAO_PECA_TRANSICAO,
          ENTIDADE_PECAS,
          args.pecaId,
          JSON.stringify(
            montarPayloadAuditPeca("publicando", "publicada", args.motivo, custoAcumulado),
          ),
        ],
      )

      await conexao.query("COMMIT")
      return { gravado: true, custoAcumuladoCentavos: custoAcumulado }
    } catch (erro) {
      await conexao.query("ROLLBACK").catch(() => undefined)
      throw erro
    } finally {
      conexao.release()
    }
  }

  async claimPublicando(args: EscritaClaimPublicando): Promise<ResultadoEscritaPeca> {
    const conexao = await this.pool.getConnection()
    try {
      await conexao.query("BEGIN")
      // Trava de idempotência do tick automático (macro #13 st4): só quem
      // casou o `de` ganha o claim para `publicando`.
      const [upd] = await conexao.query<ResultSetHeader>(
        `UPDATE pecas SET status = ? WHERE id = ? AND status = ?`,
        ["publicando", args.pecaId, args.de],
      )
      if (Number(upd?.affectedRows ?? 0) !== 1) {
        await conexao.query("ROLLBACK")
        return { gravado: false }
      }

      // Custo acumulado da peça (mesma regra conservadora das demais arestas).
      const [custos] = await conexao.query<RowDataPacket[]>(
        `SELECT COALESCE(SUM(custo_real_centavos), 0) AS real_centavos,
                COALESCE(SUM(custo_estimado_centavos), 0) AS estimado_centavos
           FROM jobs WHERE brief_id = ? AND rev = ?`,
        [args.briefId, args.rev],
      )
      const linhaCusto = custos[0]
      const real = comoNumero(linhaCusto?.real_centavos) ?? 0
      const estimado = comoNumero(linhaCusto?.estimado_centavos) ?? 0
      const custoAcumulado = real > 0 ? real : estimado

      await conexao.query(
        `INSERT INTO audit_log (ator, acao, entidade, entidade_id, payload)
         VALUES (?, ?, ?, ?, ?)`,
        [
          args.ator,
          ACAO_PECA_TRANSICAO,
          ENTIDADE_PECAS,
          args.pecaId,
          JSON.stringify(
            montarPayloadAuditPeca(args.de, "publicando", args.motivo, custoAcumulado),
          ),
        ],
      )
      await conexao.query("COMMIT")
      return { gravado: true, custoAcumuladoCentavos: custoAcumulado }
    } catch (erro) {
      await conexao.query("ROLLBACK").catch(() => undefined)
      throw erro
    } finally {
      conexao.release()
    }
  }

  async aplicarTransicaoBrief(args: EscritaTransicaoBrief): Promise<ResultadoEscritaBrief> {
    const conexao = await this.pool.getConnection()
    try {
      await conexao.query("BEGIN")
      const [upd] = await conexao.query<ResultSetHeader>(
        `UPDATE briefs SET status = ? WHERE id = ? AND status = ?`,
        [args.para, args.briefId, args.de],
      )
      if (Number(upd?.affectedRows ?? 0) !== 1) {
        await conexao.query("ROLLBACK")
        return { gravado: false }
      }
      await conexao.query(
        `INSERT INTO audit_log (ator, acao, entidade, entidade_id, payload)
         VALUES (?, ?, ?, ?, ?)`,
        [args.ator, ACAO_BRIEF_STATUS, ENTIDADE_BRIEFS, args.briefId,
         JSON.stringify(montarPayloadAuditBrief(args.de, args.para, null))],
      )
      await conexao.query("COMMIT")
      return { gravado: true }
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

/** Port: repositório de transições do banco de cada projeto. */
export interface ResolvedorDeRepositorioFluxo {
  paraProjeto(projetoId: number): Promise<RepositorioFluxo>
}

/** True quando o objeto tem a superfície mínima de pool mysql2/promise. */
function ehPoolMysql2(cand: unknown): boolean {
  const c = cand as { query?: unknown; getConnection?: unknown } | null
  return typeof c?.query === "function" && typeof c.getConnection === "function"
}

/** Extrai o pool mysql2 da connection drizzle do projeto (nunca abre um próprio). */
function poolDoDb(db: unknown): MySqlPool {
  const bruto = db as { $client?: unknown; promise?: () => unknown } | null
  if (ehPoolMysql2(bruto?.$client)) return bruto?.$client as MySqlPool
  if (typeof bruto?.promise === "function" && ehPoolMysql2(bruto.promise())) {
    return bruto.promise() as MySqlPool
  }
  // Sem pool (apenas `execute` solto) não há transação possível — falha
  // explícita: transição sem BEGIN/COMMIT violaria o critério tudo-ou-nada.
  throw new Error("Conexão do projeto sem pool mysql2 para a transação de fluxo")
}

/** Produção: pool do banco do projeto via `PROJECT_DB_FACTORY` (factory do CRUD). */
export class ResolvedorFluxoProjectDb implements ResolvedorDeRepositorioFluxo {
  constructor(
    private readonly factory: { obter(projeto: { id: number }): Promise<unknown> },
  ) {}

  async paraProjeto(projetoId: number): Promise<RepositorioFluxo> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error(`projetoId inválido para o fluxo: ${String(projetoId)}`)
    }
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioFluxoMySql(poolDoDb(db))
  }
}

export function criarResolvedorFluxoPadrao(
  factory: ProjectDbFactory,
): ResolvedorDeRepositorioFluxo {
  return new ResolvedorFluxoProjectDb(
    factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
  )
}
