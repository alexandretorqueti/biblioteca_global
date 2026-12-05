/**
 * Repositório de APROVAÇÃO (macro #11, subtarefa 6 — UC-03, REQ-F-016/017/018).
 *
 * Este é o caminho de escrita do gate humano: transições `pronta/em_revisao →
 * aprovada` (unitária ou em lote), `→ cancelado` na recusa, peça DERIVADA
 * rev+1 (`peca_origem_id` aponta para a anterior — rev nunca sobrescrita),
 * `comentarios_peca` e a trilha append-only em `audit_log` (helper canônico
 * de `common/logs/audit-sql.ts`, extraído de `guardrails-worker.ts`). Nada
 * aqui UPDATEa ou DELETEa `audit_log` — correção é sempre nova linha
 * (REQ-NF-006).
 *
 * Máquina de estados (docs/marketing-global.md): quem PODE entrar no gate é
 * `ESTADOS_GATE` (`pronta`, `em_revisao`); toda transição SQL é CONDICIONAL
 * (`WHERE status IN (...)`) — escrita de estado nunca depende de leitura
 * anterior sem guard. A aprovação em lote usa UM único UPDATE atômico para
 * todas as peças, depois N INSERTs de auditoria (1 por peça).
 *
 * Como nos demais módulos: produção usa o banco do projeto via
 * `PROJECT_DB_FACTORY` (mesmo `executorDoDb` do cofre/jobs/arte); em teste o
 * token é sobrescrito pela implementação em memória
 * (padrão `jobs-orquestrador.repositorio.ts`).
 */
import { inserirAuditLog, type EventoAuditoriaLog } from "../../common/logs/audit-sql"
import type { ProjectDbFactory } from "../crud/project-db.factory"
import { executorDoDb, type ExecutorSql } from "../cofre/cofre-repositorio"

export const APROVACAO_RESOLVEDOR = Symbol("APROVACAO_RESOLVEDOR")

/** Estados da peça que o gate humano aceita (UC-03: coluna `pronta` do kanban). */
export const ESTADOS_GATE = ["pronta", "em_revisao"] as const
export type EstadoGate = (typeof ESTADOS_GATE)[number]

/** Ações canônicas de auditoria deste módulo (append-only). */
export const ACAO_PECA_APROVADA = "peca_aprovada"
export const ACAO_PECA_RECUSADA = "peca_recusada"
export const ACAO_AUTO_PUBLISH_ALTERADO = "auto_publish_alterado"
export const ENTIDADE_PECAS = "pecas"

/** Projeção da linha `pecas` que o gate lê (colunas do schema.ts). */
export interface LinhaPecaAprovacao {
  id: number
  briefId: number
  rev: number
  formato: string
  status: string
  canalId: number | null
  artefinalUrl: string | null
  metadados: Record<string, unknown> | null
  autoPublishAllowed: boolean
  pecaOrigemId: number | null
}

export interface NovaPecaDerivada {
  briefId: number
  rev: number
  formato: string
  canalId: number | null
  metadados: Record<string, unknown>
  pecaOrigemId: number
}

export interface NovoComentarioPeca {
  pecaId: number
  autor: string
  texto: string
}

export type { EventoAuditoriaLog }

export interface RepositorioAprovacao {
  /** Lê o subconjunto pedido preservando a ordem de `ids` (só existentes). */
  listarPecas(ids: number[]): Promise<LinhaPecaAprovacao[]>
  obterPeca(id: number): Promise<LinhaPecaAprovacao | null>
  /**
   * Aprovação em lote ATÔMICA: um único UPDATE condicional
   * (`status IN ESTADOS_GATE`) para todas as ids. Retorna quantas linhas
   * transicionaram (divergência do pedido ⇒ corrida de estado).
   */
  aprovarLote(ids: number[]): Promise<number>
  /** INSERT da peça derivada rev+1; `auto_publish_allowed` nasce false. */
  criarPecaDerivada(input: NovaPecaDerivada): Promise<number>
  /** `pronta/em_revisao → cancelado` condicional; false se o estado mudou. */
  marcarCancelada(pecaId: number): Promise<boolean>
  /** Transição condicional genérica usada no aborto da recusa (derivada→falho). */
  marcarFalhoDerivada(pecaId: number, motivo: string): Promise<void>
  /** INSERT em `comentarios_peca` (criado_em = defaultNow da coluna). */
  inserirComentario(comentario: NovoComentarioPeca): Promise<void>
  /** UPDATE de `auto_publish_allowed` (existência garantida pelo serviço). */
  definirAutoPublish(pecaId: number, ativo: boolean): Promise<void>
  /** INSERT append-only em `audit_log` (helper canônico compartilhado). */
  registrarAudit(evento: EventoAuditoriaLog): Promise<void>
}

// ============================================================================
// MySQL (produção)
// ============================================================================

function comoTexto(v: unknown): string | null {
  return typeof v === "string" ? v : v == null ? null : String(v)
}

function comoInteiro(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN
  return Number.isSafeInteger(n) ? n : null
}

function comoObjeto(v: unknown): Record<string, unknown> | null {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>
  if (typeof v === "string" && v.trim()) {
    try {
      const parsed = JSON.parse(v)
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
  return null
}

function comoBooleansinho(v: unknown): boolean {
  return v === 1 || v === true || v === "1"
}

const COLUNAS_PECA =
  "id, brief_id, rev, formato, status, canal_id, artefinal_url, metadados, auto_publish_allowed, peca_origem_id"

function projecaPeca(bruto: Record<string, unknown>): LinhaPecaAprovacao {
  return {
    id: Number(bruto.id),
    briefId: Number(bruto.brief_id),
    rev: comoInteiro(bruto.rev) ?? 1,
    formato: comoTexto(bruto.formato) ?? "arte",
    status: comoTexto(bruto.status) ?? "fila",
    canalId: comoInteiro(bruto.canal_id),
    artefinalUrl: comoTexto(bruto.artefinal_url),
    metadados: comoObjeto(bruto.metadados),
    autoPublishAllowed: comoBooleansinho(bruto.auto_publish_allowed),
    pecaOrigemId: comoInteiro(bruto.peca_origem_id),
  }
}

export class RepositorioAprovacaoMySql implements RepositorioAprovacao {
  constructor(private readonly executor: ExecutorSql) {}

  async listarPecas(ids: number[]): Promise<LinhaPecaAprovacao[]> {
    if (ids.length === 0) return []
    const marcadores = ids.map(() => "?").join(", ")
    const [linhas] = await this.executor.execute(
      `SELECT ${COLUNAS_PECA} FROM pecas WHERE id IN (${marcadores})`,
      ids,
    )
    return (linhas as Record<string, unknown>[]).map(projecaPeca)
  }

  async obterPeca(id: number): Promise<LinhaPecaAprovacao | null> {
    const [linhas] = await this.executor.execute(
      `SELECT ${COLUNAS_PECA} FROM pecas WHERE id = ?`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    return bruto ? projecaPeca(bruto) : null
  }

  async aprovarLote(ids: number[]): Promise<number> {
    if (ids.length === 0) return 0
    const marcadores = ids.map(() => "?").join(", ")
    const guards = ESTADOS_GATE.map(() => "?").join(", ")
    const [res] = await this.executor.execute(
      `UPDATE pecas SET status = 'aprovada'
        WHERE id IN (${marcadores}) AND status IN (${guards})`,
      [...ids, ...ESTADOS_GATE],
    )
    return Number((res as { affectedRows?: number }).affectedRows ?? 0)
  }

  async criarPecaDerivada(input: NovaPecaDerivada): Promise<number> {
    // `auto_publish_allowed` false EXPLÍCITO: liberação de auto-publish é
    // decisão administrativa separada (REQ-D-006), nunca herda da anterior.
    const [res] = await this.executor.execute(
      `INSERT INTO pecas
         (brief_id, rev, formato, status, canal_id, metadados, auto_publish_allowed, peca_origem_id)
       VALUES (?, ?, ?, 'fila', ?, ?, false, ?)`,
      [
        input.briefId,
        input.rev,
        input.formato,
        input.canalId,
        JSON.stringify(input.metadados),
        input.pecaOrigemId,
      ],
    )
    return Number((res as { insertId?: number }).insertId)
  }

  async marcarCancelada(pecaId: number): Promise<boolean> {
    const guards = ESTADOS_GATE.map(() => "?").join(", ")
    const [res] = await this.executor.execute(
      `UPDATE pecas SET status = 'cancelado' WHERE id = ? AND status IN (${guards})`,
      [pecaId, ...ESTADOS_GATE],
    )
    return Number((res as { affectedRows?: number }).affectedRows ?? 0) > 0
  }

  async marcarFalhoDerivada(pecaId: number, motivo: string): Promise<void> {
    await this.executor.execute(
      `UPDATE pecas
          SET status = 'falho',
              metadados = JSON_MERGE_PATCH(COALESCE(metadados, JSON_OBJECT()), ?)
        WHERE id = ? AND status = 'fila'`,
      [JSON.stringify({ falha: { motivo, etapa: "recusa_enfileirar_regen" } }), pecaId],
    )
  }

  async inserirComentario(c: NovoComentarioPeca): Promise<void> {
    await this.executor.execute(
      `INSERT INTO comentarios_peca (peca_id, autor, texto) VALUES (?, ?, ?)`,
      [c.pecaId, c.autor, c.texto],
    )
  }

  async definirAutoPublish(pecaId: number, ativo: boolean): Promise<void> {
    await this.executor.execute(
      `UPDATE pecas SET auto_publish_allowed = ? WHERE id = ?`,
      [ativo ? 1 : 0, pecaId],
    )
  }

  async registrarAudit(evento: EventoAuditoriaLog): Promise<void> {
    await inserirAuditLog(this.executor, evento)
  }
}

// ============================================================================
// Memória (specs)
// ============================================================================

export class RepositorioAprovacaoMemoria implements RepositorioAprovacao {
  readonly pecas = new Map<number, LinhaPecaAprovacao>()
  /** Trilha append-only — só empilha; sem API de update/delete de linha. */
  readonly auditoria: EventoAuditoriaLog[] = []
  readonly comentarios: Array<NovoComentarioPeca & { id: number; criadoEm: Date }> = []
  private proximoIdPeca = 1000
  private proximoIdComentario = 1

  constructor(seed: LinhaPecaAprovacao[] = []) {
    for (const p of seed) {
      this.pecas.set(p.id, { ...p })
      if (p.id >= this.proximoIdPeca) this.proximoIdPeca = p.id + 1
    }
  }

  /** Leitura defensiva — teste nunca muta o estado interno por referência. */
  async listarPecas(ids: number[]): Promise<LinhaPecaAprovacao[]> {
    const out: LinhaPecaAprovacao[] = []
    for (const id of ids) {
      const p = this.pecas.get(id)
      if (p) out.push({ ...p, metadados: p.metadados ? { ...p.metadados } : null })
    }
    return out
  }

  async obterPeca(id: number): Promise<LinhaPecaAprovacao | null> {
    const p = this.pecas.get(id)
    if (!p) return null
    return { ...p, metadados: p.metadados ? { ...p.metadados } : null }
  }

  async aprovarLote(ids: number[]): Promise<number> {
    // Mesma atomicidade do UPDATE único do MySQL: valida tudo, aplica nada
    // se algum id sumiu/saiu do gate entre a pré-validação e aqui.
    const alvo = ids.map((id) => this.pecas.get(id))
    if (alvo.some((p) => !p || !ESTADOS_GATE.includes(p.status as EstadoGate))) return 0
    let n = 0
    for (const p of alvo) {
      if (p) {
        p.status = "aprovada"
        n += 1
      }
    }
    return n
  }

  async criarPecaDerivada(input: NovaPecaDerivada): Promise<number> {
    const id = this.proximoIdPeca++
    this.pecas.set(id, {
      id,
      briefId: input.briefId,
      rev: input.rev,
      formato: input.formato,
      status: "fila",
      canalId: input.canalId,
      artefinalUrl: null,
      metadados: { ...input.metadados },
      autoPublishAllowed: false, // default do schema, replicado na memória
      pecaOrigemId: input.pecaOrigemId,
    })
    return id
  }

  async marcarCancelada(pecaId: number): Promise<boolean> {
    const p = this.pecas.get(pecaId)
    if (!p || !ESTADOS_GATE.includes(p.status as EstadoGate)) return false
    p.status = "cancelado"
    return true
  }

  async marcarFalhoDerivada(pecaId: number, motivo: string): Promise<void> {
    const p = this.pecas.get(pecaId)
    if (!p || p.status !== "fila") return
    p.status = "falho"
    p.metadados = {
      ...(p.metadados ?? {}),
      falha: { motivo, etapa: "recusa_enfileirar_regen" },
    }
  }

  async inserirComentario(c: NovoComentarioPeca): Promise<void> {
    this.comentarios.push({ ...c, id: this.proximoIdComentario++, criadoEm: new Date() })
  }

  async definirAutoPublish(pecaId: number, ativo: boolean): Promise<void> {
    const p = this.pecas.get(pecaId)
    if (p) p.autoPublishAllowed = ativo
  }

  async registrarAudit(evento: EventoAuditoriaLog): Promise<void> {
    this.auditoria.push({ ...evento, payload: evento.payload ? { ...evento.payload } : undefined })
  }
}

// ============================================================================
// Resolvedores (produção por projeto / spec em memória)
// ============================================================================

export interface ResolvedorDeAprovacao {
  paraProjeto(projetoId: number): Promise<RepositorioAprovacao>
}

export class ResolvedorAprovacaoProjectDb implements ResolvedorDeAprovacao {
  constructor(private readonly factory: { obter(projeto: { id: number }): Promise<unknown> }) {}

  async paraProjeto(projetoId: number): Promise<RepositorioAprovacao> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error(`projetoId inválido para aprovação: ${String(projetoId)}`)
    }
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioAprovacaoMySql(executorDoDb(db))
  }
}

export function criarResolvedorAprovacaoPadrao(factory: ProjectDbFactory): ResolvedorDeAprovacao {
  return new ResolvedorAprovacaoProjectDb(
    factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
  )
}

/** Spec: mesmo repositório em memória para todos os projetos (ou por id). */
export class ResolvedorAprovacaoMemoria implements ResolvedorDeAprovacao {
  private readonly porProjeto = new Map<number, RepositorioAprovacaoMemoria>()

  constructor(private readonly compartilhado?: RepositorioAprovacaoMemoria) {}

  async paraProjeto(projetoId: number): Promise<RepositorioAprovacao> {
    if (this.compartilhado) return this.compartilhado
    const existente = this.porProjeto.get(projetoId)
    if (existente) return existente
    const criado = new RepositorioAprovacaoMemoria()
    this.porProjeto.set(projetoId, criado)
    return criado
  }
}
