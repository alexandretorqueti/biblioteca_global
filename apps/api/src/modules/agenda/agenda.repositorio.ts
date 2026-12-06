/**
 * Repositório da agenda (macro #11, "Agenda editorial", subtarefa 1).
 *
 * Escrita do agendamento (UC-04/FR-05.1/FR-05.2): uma ÚNICA transação MySQL
 * (`pool.getConnection()` + BEGIN/COMMIT — mesmo padrão de
 * `fluxo/fluxo.repositorio.ts`) grava, tudo-ou-nada:
 *  1. `UPDATE pecas SET status='agendada' WHERE id=? AND status='aprovada'`
 *     — o `affectedRows` é o guarda de concorrência (estado mudou em
 *     paralelo ⇒ nada é gravado);
 *  2. `INSERT INTO audit_log` com o MESMO vocabulário da transição do kanban
 *     (`peca_transicao`/`pecas`, payload `{de,para,motivo,custo…}` —
 *     Helpers reexportados de `fluxo/fluxo.repositorio`; a auditoria de
 *     agendamento é indistinguível da de `POST /fluxo/peca/transicao`);
 *  3. `INSERT INTO publicacoes` (`status='agendada'`, `short_code` único,
 *     `shortlink` com as 3 UTMs).
 *
 * Reagendamento: transação própria com `UPDATE publicacoes` condicionado a
 * `status='agendada'` + auditoria `publicacao_reagendada` em `publicacoes`.
 * A peça PERMANECE `agendada` — nenhuma escrita em `pecas` aqui.
 *
 * Barreiras preservadas: o CRUD genérico continua vetando `pecas`
 * (`crud/escopo/marketingglobal.escopo.ts`, inalterado) e a config congela
 * `publicacoes.status/shortCode/shortlink` (insertable/editable false); este
 * repositório é a surface do módulo `agenda`, não uma rota CRUD.
 *
 * Produção: pool do banco do projeto via `PROJECT_DB_FACTORY` (CrudModule é
 * @Global — mesmo padrão dos módulos fluxo/orquestrador). Spec: pool fake
 * em memória com semântica de transação.
 */
import type {
  Pool as MySqlPool,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise"

import {
  ACAO_PECA_TRANSICAO,
  ENTIDADE_PECAS,
  montarPayloadAuditPeca,
} from "../fluxo/fluxo.repositorio"
import {
  inserirAuditLog,
  type ExecutorAuditSql,
  type EventoAuditoriaLog,
} from "../../common/logs/audit-sql"
import type { ProjectDbFactory } from "../crud/project-db.factory"

export const AGENDA_REPOSITORIO_RESOLVEDOR = Symbol("AGENDA_REPOSITORIO_RESOLVEDOR")

/** Vocabulário de auditoria específico da agenda (publicação). */
export const ENTIDADE_PUBLICACOES = "publicacoes"
export const ACAO_PUBLICACAO_REAGENDADA = "publicacao_reagendada"
/** Audit da st4: marcar-publicado concluído (URL gravada, status 'publicada'). */
export const ACAO_PUBLICACAO_MARCADA_PUBLICADA = "publicacao_marcada_publicada"

/**
 * Estados de publicação que o marcar-publicado aceita (st4): `agendada`
 * (fluxo normal), `manual_pendente` (pack gerado, subir manual no Studio —
 * o caso principal do UC-04 v1) e `falha_publish` (retry de publicação
 * manual — critério de aceite). `publicada` é IMUTÁVEL (qualquer tentativa
 * posterior → 409) e `publicando` pertence ao worker de publicação
 * automática (t13, fora de v1) — nenhum dos dois é marcável aqui.
 */
export const STATUS_PUBLICACAO_MARCAVEL = [
  "agendada",
  "manual_pendente",
  "falha_publish",
] as const

/** Estado de publicação ativa: impede duplicação no lote (FR-05.2). */
export const STATUS_PUBLICACAO_ATIVA = [
  "agendada",
  "publicando",
  "falha_publish",
  "manual_pendente",
] as const

/**
 * Estados da peça que carregam a aprovação do gate (§10: `aprovada` e tudo
 * que só se alcança POR ela). A rev corrente da linhagem do ManualPack é a
 * MAIOR `rev` neste conjunto (subtarefa 2 — "a linha DA PEÇA APROVADA").
 */
export const STATUS_APROVADAS_LINHAGEM = [
  "aprovada",
  "agendada",
  "publicando",
  "publicada",
] as const

// ============================================================================
// Projeções e portas
// ============================================================================

export interface PecaAgenda {
  id: number
  briefId: number
  rev: number
  status: string
  canalId: number | null
}

export interface CanalAgenda {
  id: number
  tipo: string
  nome: string
  janelaPadrao: string | null
}

export interface PublicacaoAgenda {
  id: number
  pecaId: number
  canalId: number
  status: string
  agendadoPara: Date | null
}

export interface CampanhaUtm {
  id: number
  utmCampaign: string
}

/** Projeção da peça para o ManualPack (metadados + artefatos da rev). */
export interface PecaPack {
  id: number
  briefId: number
  rev: number
  status: string
  artefinalUrl: string | null
  thumbnailUrl: string | null
  metadados: Record<string, unknown> | null
  pecaOrigemId: number | null
}

/** Projeção da publicação para o ManualPack (shortlink do post.md). */
export interface PublicacaoPack {
  id: number
  pecaId: number
  canalId: number
  status: string
  shortlink: string | null
  shortCode: string | null
  /** URL gravada na publicação (st4) — usada pela mensagem de imutabilidade. */
  urlPublicada: string | null
}

/** Args da transação de agendamento (peça aprovada → agendada + publicação). */
export interface EscritaAgendamento {
  pecaId: number
  /** Estado lido na validação (guard otimista do UPDATE condicionado). */
  de: string
  briefId: number
  rev: number
  canalId: number
  agendadoPara: Date
  shortCode: string
  shortlink: string | null
  ator: string | null
  /** Motivo textual da auditoria (ex.: "agendada via /agenda para …"). */
  motivo: string | null
}

export interface ResultadoAgendamento {
  /** `false` = UPDATE condicionado não casou (estado mudou em paralelo). */
  gravado: boolean
  publicacaoId: number | null
}

export interface EscritaReagendamento {
  publicacaoId: number
  pecaId: number
  canalId: number
  agendadoParaNovo: Date
  ator: string | null
}

export interface ResultadoReagendamento {
  gravado: boolean
  /** `agendado_para` anterior (para payload da auditoria). */
  agendadoParaAnterior: Date | null
}

/**
 * Args da transação de marcar-publicado (st4): `publicacoes.status →
 * 'publicada'` + `url_publicada` + audit_log, tudo-ou-nada. SHORTLINK e
 * SHORT_CODE NÃO SÃO TOCADOS — nascem no agendamento (st1) e a publicação
 * apenas os referencia; regravá-los quebraria a rastreabilidade histórica
 * (REQ-F-025). A transição da PEÇA é transação à parte (método interno do
 * FluxoService), orquestrada pelo AgendaService.
 */
export interface EscritaMarcarPublicado {
  publicacaoId: number
  pecaId: number
  canalId: number
  urlPublicada: string
  ator: string | null
}

export interface ResultadoMarcarPublicado {
  /** `false` = a publicação não estava mais em estado marcável. */
  gravado: boolean
  /** Status lido dentro da transação (payload da auditoria). */
  statusAnterior: string | null
}

/**
 * Publicação vencida para o tick do agendador (subtarefa 3): linha de
 * `publicacoes` `status='agendada'` com `agendado_para <= agora` e
 * tentativas abaixo do limite. Projeção mínima — o pack reconsulta a
 * verdade completa via `PackService` (st2).
 */
export interface PublicacaoVencida {
  id: number
  pecaId: number
  canalId: number
  status: string
  tentativas: number
  agendadoPara: Date | null
  /** `pecas.auto_publish_allowed` (gate do caminho automático — st4). */
  autoPublishAllowed: boolean
}

export interface ResultadoTentativaFalha {
  /** `false` = a publicação não era mais `agendada` (concorrência). */
  gravado: boolean
  /** Valor de `tentativas` após o incremento (`null` quando não gravado). */
  tentativas: number | null
  /** `true` = limite atingido e flip `falha_publish` gravado nesta chamada. */
  esgotada: boolean
}

/**
 * Leitura do gate da publicação automática (macro #13, st4 — UC-05): a peça
 * e o canal/vínculo da conta. `contaId`/`statusCredencial` vêm de
 * `canais.conta_id → contas.status_credencial` (NULL quando não há vínculo).
 */
export interface GatePublicacaoAuto {
  pecaStatus: string | null
  autoPublishAllowed: boolean
  canalTipo: string | null
  contaId: number | null
  statusCredencial: string | null
}

export interface RepositorioAgenda {
  /** `null` = peça inexistente OU de outro projeto (banco é por projeto). */
  obterPeca(id: number): Promise<PecaAgenda | null>
  obterCanal(id: number): Promise<CanalAgenda | null>
  obterPublicacao(id: number): Promise<PublicacaoAgenda | null>
  /** `briefs.campanha_id` (cadeia peça → brief → campanha p/ UTM). */
  obterCampanhaDoBrief(briefId: number): Promise<CampanhaUtm | null>
  /** `configuracoes` chave `shortlink.base` → `{ base }` ou null. */
  obterBaseShortlink(): Promise<string | null>
  shortCodeEmUso(codigo: string): Promise<boolean>
  /** Transação: UPDATE pecas condicionado + audit_log + INSERT publicacoes. */
  aplicarAgendamento(args: EscritaAgendamento): Promise<ResultadoAgendamento>
  /** Transação: UPDATE publicacoes condicionado + audit_log. */
  aplicarReagendamento(args: EscritaReagendamento): Promise<ResultadoReagendamento>
  /** Transação st4: status 'publicada' + url_publicada + audit_log. */
  aplicarMarcarPublicado(args: EscritaMarcarPublicado): Promise<ResultadoMarcarPublicado>
  /** Peças `status='aprovada'` do canal (lote FR-05.2), ordem determinística. */
  listarPecasAprovadasPorCanal(canalId: number): Promise<PecaAgenda[]>
  /** Ids de peças do canal com publicação ATIVA (idempotência do lote). */
  idsComPublicacaoAtiva(canalId: number): Promise<Set<number>>
  /** Leituras do ManualPack (subtarefa 2) — só SELECT, sem transação. */
  obterPublicacaoPack(id: number): Promise<PublicacaoPack | null>
  obterPecaPack(id: number): Promise<PecaPack | null>
  /**
   * Maior `rev` da linhagem (brief) em estado aprovado-ou-posterior
   * (`STATUS_APROVADAS_LINHAGEM`); `null` quando a linhagem não tem nenhuma
   * peça aprovada corrente.
   */
  revAprovadaCorrenteDaLinhagem(briefId: number): Promise<number | null>
  /**
   * Tick do agendador de publicação (subtarefa 3): vencidas `agendada` com
   * `agendado_para <= agora` e `COALESCE(tentativas,0) < maxTentativas`,
   * ordem determinística (`agendado_para, id`), lote limitado. Projeção já
   * inclui `pecas.auto_publish_allowed` (gate do caminho automático — st4).
   */
  listarPublicacoesVencidas(
    agora: Date,
    maxTentativas: number,
    limite?: number,
  ): Promise<PublicacaoVencida[]>
  /**
   * `agendada → manual_pendente` condicionado a `status='agendada'`:
   * `false` = estado mudou em paralelo (guarda de idempotência do tick —
   * quem não ganhou a corrida não notifica).
   */
  marcarManualPendente(publicacaoId: number): Promise<boolean>
  /**
   * Falha transitória: `tentativas++` condicionado a `agendada` (transação);
   * ao esgotar `maxTentativas`, flip atômico para `falha_publish` na mesma
   * transação (FR-05.5). Sem mudança de schema: só as colunas existentes.
   */
  registrarTentativaFalha(
    publicacaoId: number,
    maxTentativas: number,
  ): Promise<ResultadoTentativaFalha>
  /**
   * Trava atômica do caminho automático (macro #13 st4): `agendada →
   * publicando` condicionado a `status='agendada'`. `false` = outro tick
   * venceu a corrida (idempotência: dois ticks nunca publicam o mesmo id).
   */
  marcarPublicando(publicacaoId: number): Promise<boolean>
  /**
   * Desfaz o claim da publicação quando o claim da PEÇA falhou (peça mudou
   * de estado entre o gate e o tick): `publicando → agendada` condicionado.
   * Best-effort — se não casar (ex.: outra mão já moveu), o próximo tick
   * revarre e decide de novo.
   */
  desfazerClaimPublicando(publicacaoId: number): Promise<boolean>
  /**
   * Falha no caminho automático: `tentativas++` condicionado a
   * `status='publicando'` (o claim já foi ganho); ao esgotar
   * `maxTentativas`, flip para `falha_publish` na mesma transação
   * (FR-05.5). Sem mudança de schema: só as colunas existentes.
   */
  registrarTentativaFalhaPublicando(
    publicacaoId: number,
    maxTentativas: number,
  ): Promise<ResultadoTentativaFalha>
  /**
   * Leitura do gate automático (st4): peça + canal/conta da publicação.
   * `null` = publicação inexistente. Só SELECT — nenhuma escrita.
   */
  obterGatePublicacaoAuto(publicacaoId: number): Promise<GatePublicacaoAuto | null>
  /**
   * Auditoria de NOTIFICAÇÃO do agendador (fallback do push in-app).
   * Cobertura: pack pronto (v1 manual), alerta `falha_publish` e sucesso da
   * publicação automática (st4).
   */
  registrarAudit(evento: EventoAuditoriaLog): Promise<void>
}

// ============================================================================
// Utilitários de leitura (mesma semântica do repositório de fluxo)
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

/** Date (mysql2) | string SQL | ISO → Date; inválido → null. */
export function comoDate(v: unknown): Date | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v
  if (typeof v === "string" && v.trim()) {
    const d = new Date(v.includes("T") ? v : `${v.replace(" ", "T")}Z`)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

/** `datetime` mysql2-friendly (mesma regra do orquestrador: UTC sem fuso). */
export function paraMysqlDateTime(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ")
}

// ============================================================================
// MySQL (produção)
// ============================================================================

export class RepositorioAgendaMySql implements RepositorioAgenda {
  constructor(private readonly pool: MySqlPool) {}

  async obterPeca(id: number): Promise<PecaAgenda | null> {
    const [linhas] = await this.pool.execute(
      `SELECT id, brief_id, rev, status, canal_id FROM pecas WHERE id = ? LIMIT 1`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    const canalId = comoNumero(bruto.canal_id)
    return {
      id: Number(bruto.id),
      briefId: Number(bruto.brief_id),
      rev: comoNumero(bruto.rev) ?? 1,
      status: comoTexto(bruto.status) ?? "",
      canalId: canalId === null || bruto.canal_id == null ? null : canalId,
    }
  }

  async obterCanal(id: number): Promise<CanalAgenda | null> {
    const [linhas] = await this.pool.execute(
      `SELECT id, tipo, nome, janela_padrao FROM canais WHERE id = ? LIMIT 1`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return {
      id: Number(bruto.id),
      tipo: comoTexto(bruto.tipo) ?? "",
      nome: comoTexto(bruto.nome) ?? "",
      janelaPadrao: comoTexto(bruto.janela_padrao),
    }
  }

  async obterPublicacao(id: number): Promise<PublicacaoAgenda | null> {
    const [linhas] = await this.pool.execute(
      `SELECT id, peca_id, canal_id, status, agendado_para FROM publicacoes WHERE id = ? LIMIT 1`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return {
      id: Number(bruto.id),
      pecaId: Number(bruto.peca_id),
      canalId: Number(bruto.canal_id),
      status: comoTexto(bruto.status) ?? "",
      agendadoPara: comoDate(bruto.agendado_para),
    }
  }

  async obterCampanhaDoBrief(briefId: number): Promise<CampanhaUtm | null> {
    const [linhas] = await this.pool.execute(
      `SELECT c.id, c.utm_campaign
         FROM briefs b
         JOIN campanhas c ON c.id = b.campanha_id
        WHERE b.id = ? LIMIT 1`,
      [briefId],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return {
      id: Number(bruto.id),
      utmCampaign: comoTexto(bruto.utm_campaign) ?? "",
    }
  }

  async obterBaseShortlink(): Promise<string | null> {
    const [linhas] = await this.pool.execute(
      `SELECT valor FROM configuracoes WHERE chave = ? LIMIT 1`,
      ["shortlink.base"],
    )
    const bruto = (linhas as { valor?: unknown }[])[0]
    const valor = comoObjeto(bruto?.valor)
    const base = valor ? comoTexto(valor.base) : null
    return base && base.trim() ? base.trim() : null
  }

  async shortCodeEmUso(codigo: string): Promise<boolean> {
    const [linhas] = await this.pool.execute(
      `SELECT id FROM publicacoes WHERE short_code = ? LIMIT 1`,
      [codigo],
    )
    return (linhas as unknown[]).length > 0
  }

  async listarPecasAprovadasPorCanal(canalId: number): Promise<PecaAgenda[]> {
    const [linhas] = await this.pool.execute(
      `SELECT id, brief_id, rev, status, canal_id
         FROM pecas
        WHERE status = 'aprovada' AND canal_id = ?
        ORDER BY id`,
      [canalId],
    )
    return (linhas as Record<string, unknown>[]).map((bruto) => ({
      id: Number(bruto.id),
      briefId: Number(bruto.brief_id),
      rev: comoNumero(bruto.rev) ?? 1,
      status: comoTexto(bruto.status) ?? "",
      canalId: comoNumero(bruto.canal_id),
    }))
  }

  async idsComPublicacaoAtiva(canalId: number): Promise<Set<number>> {
    const [linhas] = await this.pool.execute(
      `SELECT peca_id FROM publicacoes WHERE canal_id = ? AND status IN (?, ?, ?, ?)`,
      [canalId, ...STATUS_PUBLICACAO_ATIVA],
    )
    return new Set((linhas as Record<string, unknown>[]).map((l) => Number(l.peca_id)))
  }

  async obterPublicacaoPack(id: number): Promise<PublicacaoPack | null> {
    const [linhas] = await this.pool.execute(
      `SELECT id, peca_id, canal_id, status, shortlink, short_code, url_publicada
         FROM publicacoes WHERE id = ? LIMIT 1`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return {
      id: Number(bruto.id),
      pecaId: Number(bruto.peca_id),
      canalId: Number(bruto.canal_id),
      status: comoTexto(bruto.status) ?? "",
      shortlink: comoTexto(bruto.shortlink),
      shortCode: comoTexto(bruto.short_code),
      urlPublicada: comoTexto(bruto.url_publicada),
    }
  }

  async obterPecaPack(id: number): Promise<PecaPack | null> {
    const [linhas] = await this.pool.execute(
      `SELECT id, brief_id, rev, status, artefinal_url, thumbnail_url, metadados,
              peca_origem_id
         FROM pecas WHERE id = ? LIMIT 1`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    const origem = comoNumero(bruto.peca_origem_id)
    return {
      id: Number(bruto.id),
      briefId: Number(bruto.brief_id),
      rev: comoNumero(bruto.rev) ?? 1,
      status: comoTexto(bruto.status) ?? "",
      artefinalUrl: comoTexto(bruto.artefinal_url),
      thumbnailUrl: comoTexto(bruto.thumbnail_url),
      metadados: comoObjeto(bruto.metadados),
      pecaOrigemId: bruto.peca_origem_id == null ? null : origem,
    }
  }

  async revAprovadaCorrenteDaLinhagem(briefId: number): Promise<number | null> {
    const [linhas] = await this.pool.execute(
      `SELECT MAX(rev) AS rev FROM pecas
        WHERE brief_id = ? AND status IN (?, ?, ?, ?)`,
      [briefId, ...STATUS_APROVADAS_LINHAGEM],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    const rev = comoNumero(bruto.rev)
    return bruto.rev == null || rev === null ? null : rev
  }

  async aplicarAgendamento(args: EscritaAgendamento): Promise<ResultadoAgendamento> {
    const conexao = await this.pool.getConnection()
    try {
      await conexao.query("BEGIN")
      // 1) Guarda de concorrência + transição aprovada→agendada (máquina §10
      //    validada ANTES no serviço; a aresta só existe de `aprovada`).
      const [upd] = await conexao.query<ResultSetHeader>(
        `UPDATE pecas SET status = ? WHERE id = ? AND status = ?`,
        ["agendada", args.pecaId, args.de],
      )
      if (Number(upd?.affectedRows ?? 0) !== 1) {
        await conexao.query("ROLLBACK")
        return { gravado: false, publicacaoId: null }
      }

      // 2) Custo acumulado na MESMA transação (instantâneo auditável — mesma
      //    regra conservadora do repositório de fluxo: real > 0, senão est.).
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
            montarPayloadAuditPeca(args.de, "agendada", args.motivo, custoAcumulado),
          ),
        ],
      )

      // 3) Publicação agendada com shortlink único (UC-04).
      const [ins] = await conexao.query<ResultSetHeader>(
        `INSERT INTO publicacoes
           (peca_id, canal_id, agendado_para, tentativas, status, shortlink,
            short_code, cliques, contatos)
         VALUES (?, ?, ?, 0, 'agendada', ?, ?, 0, 0)`,
        [
          args.pecaId,
          args.canalId,
          paraMysqlDateTime(args.agendadoPara),
          args.shortlink,
          args.shortCode,
        ],
      )
      await conexao.query("COMMIT")
      const publicacaoId = Number(ins?.insertId ?? 0) || null
      return { gravado: true, publicacaoId }
    } catch (erro) {
      await conexao.query("ROLLBACK").catch(() => undefined)
      throw erro
    } finally {
      conexao.release()
    }
  }

  async aplicarReagendamento(args: EscritaReagendamento): Promise<ResultadoReagendamento> {
    const conexao = await this.pool.getConnection()
    try {
      await conexao.query("BEGIN")
      const [atuais] = await conexao.query<RowDataPacket[]>(
        `SELECT agendado_para FROM publicacoes WHERE id = ? AND status = 'agendada' LIMIT 1`,
        [args.publicacaoId],
      )
      const anterior = comoDate(atuais[0]?.agendado_para)
      if (!atuais.length) {
        await conexao.query("ROLLBACK")
        return { gravado: false, agendadoParaAnterior: anterior }
      }
      const [upd] = await conexao.query<ResultSetHeader>(
        `UPDATE publicacoes SET agendado_para = ? WHERE id = ? AND status = 'agendada'`,
        [paraMysqlDateTime(args.agendadoParaNovo), args.publicacaoId],
      )
      if (Number(upd?.affectedRows ?? 0) !== 1) {
        await conexao.query("ROLLBACK")
        return { gravado: false, agendadoParaAnterior: anterior }
      }
      await conexao.query(
        `INSERT INTO audit_log (ator, acao, entidade, entidade_id, payload)
         VALUES (?, ?, ?, ?, ?)`,
        [
          args.ator,
          ACAO_PUBLICACAO_REAGENDADA,
          ENTIDADE_PUBLICACOES,
          args.publicacaoId,
          JSON.stringify({
            pecaId: args.pecaId,
            canalId: args.canalId,
            agendadoParaDe: anterior ? anterior.toISOString() : null,
            agendadoParaNovo: args.agendadoParaNovo.toISOString(),
          }),
        ],
      )
      await conexao.query("COMMIT")
      return { gravado: true, agendadoParaAnterior: anterior }
    } catch (erro) {
      await conexao.query("ROLLBACK").catch(() => undefined)
      throw erro
    } finally {
      conexao.release()
    }
  }

  /**
   * Transação do marcar-publicado (st4): grava `status='publicada'` +
   * `url_publicada` condicionados ao estado marcável lido DENTRO da
   * transação (guard de concorrência — duas mãos não publicam a mesma
   * linha), e a auditoria na mesma transação. `shortlink`/`short_code`/demais
   * colunas ficam intactos (imutabilidade da origem do clique).
   */
  async aplicarMarcarPublicado(
    args: EscritaMarcarPublicado,
  ): Promise<ResultadoMarcarPublicado> {
    const conexao = await this.pool.getConnection()
    try {
      await conexao.query("BEGIN")
      const [atuais] = await conexao.query<RowDataPacket[]>(
        `SELECT status FROM publicacoes WHERE id = ? LIMIT 1`,
        [args.publicacaoId],
      )
      const statusAnterior =
        typeof atuais[0]?.status === "string" ? atuais[0].status : null
      if (!statusAnterior) {
        await conexao.query("ROLLBACK")
        return { gravado: false, statusAnterior }
      }
      const [upd] = await conexao.query<ResultSetHeader>(
        `UPDATE publicacoes SET status = 'publicada', url_publicada = ?
          WHERE id = ? AND status IN (?, ?, ?)`,
        [
          args.urlPublicada,
          args.publicacaoId,
          STATUS_PUBLICACAO_MARCAVEL[0],
          STATUS_PUBLICACAO_MARCAVEL[1],
          STATUS_PUBLICACAO_MARCAVEL[2],
        ],
      )
      if (Number(upd?.affectedRows ?? 0) !== 1) {
        await conexao.query("ROLLBACK")
        return { gravado: false, statusAnterior }
      }
      await conexao.query(
        `INSERT INTO audit_log (ator, acao, entidade, entidade_id, payload)
         VALUES (?, ?, ?, ?, ?)`,
        [
          args.ator,
          ACAO_PUBLICACAO_MARCADA_PUBLICADA,
          ENTIDADE_PUBLICACOES,
          args.publicacaoId,
          JSON.stringify({
            pecaId: args.pecaId,
            canalId: args.canalId,
            de: statusAnterior,
            para: "publicada",
            urlPublicada: args.urlPublicada,
          }),
        ],
      )
      await conexao.query("COMMIT")
      return { gravado: true, statusAnterior }
    } catch (erro) {
      await conexao.query("ROLLBACK").catch(() => undefined)
      throw erro
    } finally {
      conexao.release()
    }
  }

  // ==========================================================================
  // Agendador de publicação (subtarefa 3; caminho automático — st4)
  //
  // Leituras de vencidas e escritas condicionais de `publicacoes`
  // (`manual_pendente`, `publicando`, `publicando → falha_publish`,
  // `tentativas`) + audit de NOTIFICAÇÃO (fallback do push). O caminho
  // manual (v1) continua sem tocar `pecas`; a peça em `publicando` é
  // escrita pelo CLAIM da publicação (st4 — `marcarPublicando` condicionado
  // a `status='agendada'`) antes de chamar o uploader.
  // ==========================================================================

  async listarPublicacoesVencidas(
    agora: Date,
    maxTentativas: number,
    limite = 50,
  ): Promise<PublicacaoVencida[]> {
    // `limite` é inteiros saneados in-line (LIMIT não é parametrizável em
    // todo driver); o guard do worker sempre passa lote pequeno.
    const lote = Math.min(Math.max(1, Math.trunc(limite) || 1), 200)
    const tentativasMax = Math.max(1, Math.trunc(maxTentativas) || 1)
    const [linhas] = await this.pool.execute(
      `SELECT pub.id, pub.peca_id, pub.canal_id, pub.status, pub.tentativas, pub.agendado_para,
              COALESCE(peca.auto_publish_allowed, 0) AS auto_publish_allowed
         FROM publicacoes pub
         LEFT JOIN pecas peca ON peca.id = pub.peca_id
        WHERE pub.status = 'agendada' AND pub.agendado_para IS NOT NULL
          AND pub.agendado_para <= ? AND COALESCE(pub.tentativas, 0) < ?
        ORDER BY pub.agendado_para, pub.id
        LIMIT ${String(lote)}`,
      [paraMysqlDateTime(agora), tentativasMax],
    )
    return (linhas as Record<string, unknown>[]).map((bruto) => ({
      id: Number(bruto.id),
      pecaId: Number(bruto.peca_id),
      canalId: Number(bruto.canal_id),
      status: comoTexto(bruto.status) ?? "",
      tentativas: comoNumero(bruto.tentativas) ?? 0,
      agendadoPara: comoDate(bruto.agendado_para),
      autoPublishAllowed: bruto.auto_publish_allowed === 1 || bruto.auto_publish_allowed === true,
    }))
  }

  async marcarManualPendente(publicacaoId: number): Promise<boolean> {
    const [upd] = await this.pool.execute<ResultSetHeader>(
      `UPDATE publicacoes SET status = 'manual_pendente'
        WHERE id = ? AND status = 'agendada'`,
      [publicacaoId],
    )
    return Number(upd?.affectedRows ?? 0) === 1
  }

  async marcarPublicando(publicacaoId: number): Promise<boolean> {
    const [upd] = await this.pool.execute<ResultSetHeader>(
      `UPDATE publicacoes SET status = 'publicando'
        WHERE id = ? AND status = 'agendada'`,
      [publicacaoId],
    )
    return Number(upd?.affectedRows ?? 0) === 1
  }

  async desfazerClaimPublicando(publicacaoId: number): Promise<boolean> {
    const [upd] = await this.pool.execute<ResultSetHeader>(
      `UPDATE publicacoes SET status = 'agendada'
        WHERE id = ? AND status = 'publicando'`,
      [publicacaoId],
    )
    return Number(upd?.affectedRows ?? 0) === 1
  }

  async registrarTentativaFalha(
    publicacaoId: number,
    maxTentativas: number,
  ): Promise<ResultadoTentativaFalha> {
    const alvo = Math.max(1, Math.trunc(maxTentativas) || 1)
    const conexao = await this.pool.getConnection()
    try {
      await conexao.query("BEGIN")
      const [upd] = await conexao.query<ResultSetHeader>(
        `UPDATE publicacoes SET tentativas = COALESCE(tentativas, 0) + 1
          WHERE id = ? AND status = 'agendada'`,
        [publicacaoId],
      )
      if (Number(upd?.affectedRows ?? 0) !== 1) {
        await conexao.query("ROLLBACK")
        return { gravado: false, tentativas: null, esgotada: false }
      }
      const [linhas] = await conexao.query<RowDataPacket[]>(
        `SELECT tentativas FROM publicacoes WHERE id = ? LIMIT 1`,
        [publicacaoId],
      )
      const tentativas = comoNumero(linhas[0]?.tentativas) ?? 0
      let esgotada = false
      if (tentativas >= alvo) {
        const [flip] = await conexao.query<ResultSetHeader>(
          `UPDATE publicacoes SET status = 'falha_publish'
            WHERE id = ? AND status = 'agendada'`,
          [publicacaoId],
        )
        esgotada = Number(flip?.affectedRows ?? 0) === 1
      }
      await conexao.query("COMMIT")
      return { gravado: true, tentativas, esgotada }
    } catch (erro) {
      await conexao.query("ROLLBACK").catch(() => undefined)
      throw erro
    } finally {
      conexao.release()
    }
  }

  async registrarTentativaFalhaPublicando(
    publicacaoId: number,
    maxTentativas: number,
  ): Promise<ResultadoTentativaFalha> {
    const alvo = Math.max(1, Math.trunc(maxTentativas) || 1)
    const conexao = await this.pool.getConnection()
    try {
      await conexao.query("BEGIN")
      // Caminho automático (st4): a publicação está em `publicando` (o claim
      // foi ganho antes do upload); a falha incrementa a MESMA coluna de
      // tentativas e, esgotado o limite, faz o flip para `falha_publish`.
      const [upd] = await conexao.query<ResultSetHeader>(
        `UPDATE publicacoes SET tentativas = COALESCE(tentativas, 0) + 1
          WHERE id = ? AND status = 'publicando'`,
        [publicacaoId],
      )
      if (Number(upd?.affectedRows ?? 0) !== 1) {
        await conexao.query("ROLLBACK")
        return { gravado: false, tentativas: null, esgotada: false }
      }
      const [linhas] = await conexao.query<RowDataPacket[]>(
        `SELECT tentativas FROM publicacoes WHERE id = ? LIMIT 1`,
        [publicacaoId],
      )
      const tentativas = comoNumero(linhas[0]?.tentativas) ?? 0
      let esgotada = false
      if (tentativas >= alvo) {
        const [flip] = await conexao.query<ResultSetHeader>(
          `UPDATE publicacoes SET status = 'falha_publish'
            WHERE id = ? AND status = 'publicando'`,
          [publicacaoId],
        )
        esgotada = Number(flip?.affectedRows ?? 0) === 1
      }
      await conexao.query("COMMIT")
      return { gravado: true, tentativas, esgotada }
    } catch (erro) {
      await conexao.query("ROLLBACK").catch(() => undefined)
      throw erro
    } finally {
      conexao.release()
    }
  }

  async obterGatePublicacaoAuto(publicacaoId: number): Promise<GatePublicacaoAuto | null> {
    const [linhas] = await this.pool.execute(
      `SELECT peca.status AS peca_status, peca.auto_publish_allowed AS auto_publish_allowed,
              canal.tipo AS canal_tipo, canal.conta_id AS conta_id,
              conta.status_credencial AS status_credencial
         FROM publicacoes pub
         JOIN pecas peca ON peca.id = pub.peca_id
         JOIN canais canal ON canal.id = pub.canal_id
         LEFT JOIN contas conta ON conta.id = canal.conta_id
        WHERE pub.id = ?
        LIMIT 1`,
      [publicacaoId],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    const contaId = comoNumero(bruto.conta_id)
    return {
      pecaStatus: comoTexto(bruto.peca_status),
      autoPublishAllowed: bruto.auto_publish_allowed === 1 || bruto.auto_publish_allowed === true,
      canalTipo: comoTexto(bruto.canal_tipo),
      contaId: contaId !== null ? contaId : null,
      statusCredencial: comoTexto(bruto.status_credencial),
    }
  }

  async registrarAudit(evento: EventoAuditoriaLog): Promise<void> {
    await inserirAuditLog(this.pool as unknown as ExecutorAuditSql, evento)
  }
}

// ============================================================================
// Resolvedores (produção por projeto)
// ============================================================================

/** Port: repositório de agenda do banco de cada projeto. */
export interface ResolvedorDeRepositorioAgenda {
  paraProjeto(projetoId: number): Promise<RepositorioAgenda>
}

// True quando o objeto tem a superfície mínima de pool mysql2/promise.
function ehPoolMysql2(cand: unknown): boolean {
  const c = cand as { query?: unknown; getConnection?: unknown } | null
  return typeof c?.query === "function" && typeof c.getConnection === "function"
}

// Extrai o pool mysql2 da connection drizzle do projeto (mesma rotina de
// `fluxo/fluxo.repositorio.ts`; nunca abre pool próprio). Exportado para o
// repositório do shortlink público (st5) — mesma conexão do projeto, um pool só.
export function poolDoDb(db: unknown): MySqlPool {
  const bruto = db as { $client?: unknown; promise?: () => unknown } | null
  if (ehPoolMysql2(bruto?.$client)) return bruto?.$client as MySqlPool
  if (typeof bruto?.promise === "function" && ehPoolMysql2(bruto.promise())) {
    return bruto.promise() as MySqlPool
  }
  throw new Error("Conexão do projeto sem pool mysql2 para a transação de agenda")
}

/** Produção: pool do banco do projeto via `PROJECT_DB_FACTORY` (factory do CRUD). */
export class ResolvedorAgendaProjectDb implements ResolvedorDeRepositorioAgenda {
  constructor(
    private readonly factory: { obter(projeto: { id: number }): Promise<unknown> },
  ) {}

  async paraProjeto(projetoId: number): Promise<RepositorioAgenda> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error(`projetoId inválido para a agenda: ${String(projetoId)}`)
    }
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioAgendaMySql(poolDoDb(db))
  }
}

export function criarResolvedorAgendaPadrao(
  factory: ProjectDbFactory,
): ResolvedorDeRepositorioAgenda {
  return new ResolvedorAgendaProjectDb(
    factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
  )
}
